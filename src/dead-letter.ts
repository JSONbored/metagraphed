// Dead letters are reported separately from successful producer deliveries.
// Sync payloads are preserved before acknowledgment so operators can
// recover them after repairing the original write failure (#12270). Other
// queue families keep their existing acknowledgment policy. No dead letter is
// automatically replayed into its failed business operation.

import { recordLaneVerdict, type LaneHealthDb } from "./lane-health.ts";
import { ProbeJobTypeSchema } from "../schemas-src/probe-jobs.ts";
import {
  preserveSyncDeadLetter,
  SYNC_DEAD_LETTER_MAX_BODY_BYTES,
  type SyncDeadLetterStore,
} from "./sync-dead-letter-store.ts";

/** The two dead-letter queues, and the lane each reports under.
 *
 * Named for the QUEUE rather than for the producer, because that is what
 * `batch.queue` carries and a mapping keyed on anything else would need a
 * second place to stay correct. */
export const DEAD_LETTER_LANES: Readonly<Record<string, string>> = {
  "sync-batches-dlq": "sync-batches-dlq",
  "webhook-deliveries-dlq": "webhook-deliveries-dlq",
  // ONE DLQ FOR ALL FOUR PROBE LANES (#10894). It replaced
  // `attribution-sweeps-dlq`, `origin-reachability-dlq`, `revenue-probes-dlq`
  // and `compute-declarations-dlq`.
  //
  // THE FOURTH WAS NEVER IN THIS MAP, which is the defect the collapse also
  // fixes. `compute-declarations-dlq` was declared as a consumer in
  // wrangler.jsonc and omitted here, so `isDeadLetterQueue` returned false for
  // it, every branch below missed it, and its dead letters fell through to the
  // WEBHOOK handler -- deliveries POSTed at subscribers from a queue that has
  // nothing to do with them. A per-queue list that must be extended by hand
  // every time a lane is added is a list that eventually is not, which is the
  // argument for one queue rather than a better list.
  //
  // #10709/#10715 established why these lanes need a dead letter at all: a
  // target that keeps failing used to produce an `unreachable` row forever with
  // nothing saying the LANE was struggling. It now exhausts its retries and
  // lands here as a verdict.
  "probe-jobs-dlq": "probe-jobs-dlq",
};

/**
 * The LANE names a dead-letter queue reports under, as a set.
 *
 * Derived from the mapping above rather than re-listed, so a queue added there
 * is recognised here without a second edit. `laneAlarmSummary` reads this to
 * tell a DLQ lane from a producer: their durations mean different things, and
 * labelling one with the other's cadence is how a lost message got triaged as
 * a missed cycle (#10809's lesson, in the other direction).
 */
export const DEAD_LETTER_LANE_NAMES: ReadonlySet<string> = new Set(
  Object.values(DEAD_LETTER_LANES),
);

/** Whether a delivered batch came from a dead-letter queue.
 *
 * THE FIRST THING EITHER HANDLER MUST ASK. Both Workers bind their DLQ to the
 * same `queue()` export as the live queue, so without this check a dead letter
 * would be handed to the normal path and RE-PROCESSED — writing rows that
 * already failed, or re-POSTing a delivery a subscriber has already refused
 * eight times. The branch is not a nicety; it is what makes binding the DLQ to
 * the same handler safe at all. */
export function isDeadLetterQueue(name: unknown): boolean {
  return typeof name === "string" && name in DEAD_LETTER_LANES;
}

/**
 * The field naming a message's SUBJECT, per queue family — first match wins.
 *
 * ONE LIST, CHECKED IN ORDER, because a summariser with a per-queue branch is
 * a summariser that silently stops naming the next queue somebody adds. That
 * is exactly what happened: this read `lane ?? subscription_id`, which covers
 * `sync-batches` and `webhook-deliveries` and nothing else, and #10715/#10739
 * then added three more queues whose bodies carry none of them. All three
 * reported `(unidentified)` — a dead-letter verdict that says something was
 * lost and cannot say what, which is most of the value of having one.
 *
 * Measured 2026-08-11: `2 dead-lettered message(s) on revenue-probes-dlq
 * (unidentified)`, with the two `surface_id`s sitting unread in the bodies.
 *
 * The keys, and the queue each belongs to:
 *
 *   lane            sync-batches          the producer lane
 *   subscription_id webhook-deliveries    the subscriber
 *   surface_id      revenue-probes        the surface being probed
 *   origin          origin-reachability   the origin being checked
 *   netuid          attribution-sweeps    the subnet being swept
 *
 * A new queue whose body carries none of these still reports `unidentified`,
 * which is the honest answer — but the fix is one entry here rather than a
 * branch, and tests/dead-letter.test.ts asserts every live queue is covered so
 * the next omission fails rather than degrading quietly.
 */
export const DEAD_LETTER_SUBJECT_KEYS = [
  "lane",
  "subscription_id",
  "surface_id",
  "origin",
  "netuid",
] as const;

/**
 * How many distinct subjects the summary will name before counting the rest.
 *
 * A DLQ batch is up to 100 messages and this string lands in a log line and a
 * `lane_health.detail` column. Naming a hundred netuids there is the dump this
 * function exists to avoid; naming a dozen is the shape a reader needs, and
 * "+N more" keeps the total honest.
 */
export const DEAD_LETTER_MAX_NAMED_SUBJECTS = 12;

/** The subject a body names, or null when it names none of them. */
function subjectKeyOf(body: Record<string, unknown>): string | null {
  for (const key of DEAD_LETTER_SUBJECT_KEYS) {
    const value = body[key];
    // Numbers count -- `netuid` is one, and rejecting it would have left the
    // sweep queue unidentified for the same reason the string-only check left
    // all three. NaN and Infinity do not: neither names a subject.
    if (typeof value === "number" && Number.isFinite(value)) {
      return `${key}=${value}`;
    }
    if (typeof value === "string" && value) return value;
  }
  return null;
}

/**
 * What was lost, and -- since one queue serves four lanes -- WHICH LANE lost it.
 *
 * ONE QUEUE MADE THE SUBJECT AMBIGUOUS. Before #10894 the queue name was the
 * lane, so `netuid=29` on `attribution-sweeps-dlq` needed no qualifier. Now
 * every probe lane produces to `probe-jobs` and both `SweepMessage` and
 * `ComputeDeclarationMessage` carry `netuid` and nothing else this function
 * recognises -- so an identical `netuid=29` can come from either, and the
 * verdict a maintainer reads cannot say which.
 *
 * Measured 2026-08-15: `probe-jobs-dlq` reported
 * `2 dead-lettered message(s) on probe-jobs-dlq (netuid=108,netuid=29)`. Those
 * were compute-declaration reads, not attribution sweeps -- I read them as
 * sweeps, and the only way to tell was to notice the pair matched the two
 * subnets whose `compute_declarations` rows were missing.
 *
 * The discriminator was already on every message: #10894 put `job_type` there
 * precisely because a batch may mix lanes freely. This reads it.
 *
 * VALIDATED AGAINST THE VOCABULARY, not passed through. The body is a message
 * from a queue -- untrusted input that lands in a log line and a
 * `lane_health.detail` column -- so only a declared job type is echoed, and an
 * unrecognised one is dropped rather than printed. `declineUnknownProbeJobs`
 * already reports that case as its own finding.
 */
function subjectOf(body: Record<string, unknown>): string | null {
  const subject = subjectKeyOf(body);
  if (subject === null) return null;
  const jobType = ProbeJobTypeSchema.safeParse(body.job_type);
  return jobType.success ? `${jobType.data} ${subject}` : subject;
}

/**
 * One line describing what landed, for the log and the lane verdict.
 *
 * SUMMARISED, NOT DUMPED. A dead-lettered `sync-batches` message can carry
 * 5,000 rows and a `webhook-deliveries` one carries a whole event body; neither
 * belongs in a log line or a `lane_health.detail` column. What is worth keeping
 * is the shape — how many, and which subjects — because that is what tells a
 * reader whether one producer broke or the database did.
 *
 * Pure, so the summary is testable without a queue.
 */
export function summarizeDeadLetterBatch(
  queueName: string,
  messages: readonly { readonly body: unknown }[],
): string {
  const keys = new Set<string>();
  for (const message of messages) {
    const body = message?.body as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      keys.add("unparseable");
      continue;
    }
    keys.add(subjectOf(body) ?? "unidentified");
  }
  const sorted = [...keys].sort();
  const shown = sorted.slice(0, DEAD_LETTER_MAX_NAMED_SUBJECTS);
  const named =
    sorted.length > shown.length
      ? `${shown.join(",")},+${sorted.length - shown.length} more`
      : shown.join(",");
  return `${messages.length} dead-lettered message(s) on ${queueName} (${named})`;
}

/** How much of a preservation failure's own message one log line may carry. */
export const DEAD_LETTER_PRESERVATION_REASON_MAX = 200;

/** The bytes a dead letter's body would preserve, or null when unmeasurable.
 * Measured the way preservation measures it, and never thrown from: the line
 * this feeds exists because the failure it reports was otherwise silent. */
function deadLetterBodyBytes(body: unknown): number | null {
  if (body instanceof ArrayBuffer || body instanceof Uint8Array)
    return body.byteLength;
  try {
    const json = JSON.stringify(body);
    return json === undefined ? null : new TextEncoder().encode(json).length;
  } catch {
    return null;
  }
}

/**
 * One bounded line for a sync dead letter whose preservation failed (#13598).
 *
 * The failure retries the message until the dead-letter queue's retry budget
 * parks it. From 2026-12-02T09:11Z one nominator-positions message failed
 * preservation on each of its redeliveries for 22 hours, 101 observations in
 * all, and nothing said why. This names the message, its size against the
 * preservation limit, and the failure's own reason, truncated. Never the
 * payload: only the size is taken from the body.
 */
export function deadLetterPreservationLine(
  queue: string,
  message: {
    readonly id?: string;
    readonly body: unknown;
    readonly attempts?: number;
  },
  error: unknown,
): string {
  const id =
    typeof message.id === "string" ? message.id.slice(0, 64) : "unknown";
  const attempt = Number.isSafeInteger(message.attempts)
    ? String(message.attempts)
    : "unknown";
  const bytes = deadLetterBodyBytes(message.body);
  const raw = error instanceof Error ? error.message : String(error);
  const reason = raw
    .replace(/\s+/g, " ")
    .slice(0, DEAD_LETTER_PRESERVATION_REASON_MAX);
  return (
    `dead-letter: ${queue} message ${id} (attempt ${attempt}) was not preserved: ` +
    `${bytes === null ? "unmeasured" : bytes} byte(s) against a ` +
    `${SYNC_DEAD_LETTER_MAX_BODY_BYTES}-byte limit: ${reason}`
  );
}

/**
 * Preserve sync payloads before acknowledgment; never retry their business write.
 * Other queue families retain their existing acknowledgment policy.
 */
export async function handleDeadLetterBatch(
  batch: {
    readonly queue: string;
    readonly messages: readonly {
      readonly id?: string;
      readonly body: unknown;
      readonly timestamp?: Date;
      readonly attempts?: number;
      ack: () => void;
      retry: Message<unknown>["retry"];
    }[];
  },
  db: LaneHealthDb | undefined,
  nowMs: number = Date.now(),
  quarantine?: SyncDeadLetterStore,
): Promise<string> {
  const detail = summarizeDeadLetterBatch(batch.queue, batch.messages);
  console.error(`dead-letter: ${detail}`);
  const lane = DEAD_LETTER_LANES[batch.queue];
  if (lane && db) {
    // Record the incident even if quarantine persistence subsequently fails.
    await recordLaneVerdict(db, {
      lane,
      verdict: "stale",
      // This records failed delivery, not freshness. Sync payloads remain
      // quarantined until an operator verifies recovery.
      age_ms: null,
      detail,
      checked_at: nowMs,
    });
  }
  const retryFailures: Error[] = [];
  for (const message of batch.messages) {
    if (batch.queue !== "sync-batches-dlq") {
      message.ack();
      continue;
    }
    let preserved = false;
    try {
      await preserveSyncDeadLetter(quarantine, batch.queue, message);
      preserved = true;
      message.ack();
    } catch (error) {
      // Once per failed preservation, so a payload the retry budget parks
      // leaves its reason behind (#13598). A failed acknowledgment of a
      // preserved message is not a preservation failure and is not named one.
      if (!preserved)
        console.error(deadLetterPreservationLine(batch.queue, message, error));
      // An unconfirmed observation retries only its preservation. A failed
      // message must not consume the retry budget of its batch mates.
      try {
        message.retry();
      } catch {
        retryFailures.push(
          new Error("Sync dead letter retry was not registered"),
        );
      }
    }
  }
  // A failed retry registration must reject the invocation, preventing the
  // runtime from implicitly acknowledging an unconfirmed message on return.
  if (retryFailures.length)
    throw new AggregateError(
      retryFailures,
      "Sync dead letter retries could not be registered",
    );
  return detail;
}
