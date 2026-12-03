// The durable record of every watchdog verdict (#9330, #9340).
//
// Every staleness watchdog in this repo reported through exactly one channel:
// `recordExceptionEvent` -> PostHog `$exception`. PostHog drops `$exception` silently
// once the free-tier quota is exhausted, and this project runs at roughly 1M events/day.
// So the failure mode is precise and has now happened three times: the lane stops, the
// watchdog runs on schedule, computes the correct verdict, and its only output is
// discarded.
//
// Measured on the 2026-08-03 chain-detail outage (#9316): the lane wrote nothing for
// ~4 hours against a 20-minute threshold on a `14,29,44,59 * * * *` cron, so the
// watchdog returned a stale verdict roughly ten times. Nothing surfaced. The outage was
// found by a routine sweep of published routes.
//
// ## Why D1 and not a second notifier
//
// #9340 asks for a sink "that cannot be dropped by someone else's quota". A second
// notification channel would still be a notification -- it answers "did anyone get
// paged", not "was anything stale overnight". A row per tick answers the second
// question directly, is a few bytes, and is queryable without any external service:
//
//     SELECT * FROM lane_health WHERE verdict = 'stale' ORDER BY checked_at DESC
//
// PostHog stays as the NOTIFICATION path. What changes is that it is no longer the
// RECORD.
//
// ## Writing here can never break a tick
//
// D1 migrations in this repo are applied BY HAND -- merging a migration does not create
// the table. So `recordLaneVerdict` treats every failure, including "no such table", as
// a no-op that returns false rather than throwing. A watchdog whose alarm-recording
// broke its alarm would be worse than the bug being fixed.

import {
  LANE_VERDICTS,
  type SelfHealthLane,
} from "../schemas-src/routes/self-health.ts";
import { safeIntOrNull } from "./read-store.ts";
import {
  classifyLaneHealthWriteError,
  type LaneHealthWriteFailure,
} from "./lane-health-write-diagnostics.ts";

/**
 * How long a verdict is kept.
 *
 * The serving read only ever wants the newest row per lane; everything older exists
 * for triage ("was anything stale overnight", "when did this lane last recover").
 * 90 days matches the window the self-health card already reports its component
 * uptime over, so the two halves of that card describe the same span of history.
 *
 * Without this the table grows by one row per lane per tick forever. That is only a
 * few MB a year today, which is exactly why an unbounded table would survive review
 * and then quietly become someone's problem years later.
 */
export const LANE_HEALTH_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Lanes whose PRODUCER was deleted, so no future tick can ever revise them.
 *
 * A verdict is a statement about a lane as of `checked_at`, and the serving read
 * takes the newest row per lane with no liveness bound. That is right while a
 * producer exists -- the newest thing it said is the current truth. It stops being
 * right the moment the producer goes: the last thing a deleted lane ever said is
 * served forever, and if that was `stale` it is a permanent alarm nothing can clear.
 *
 * Live case this fixes (#10222). #10167 deleted the reconciler, the parity sweep and
 * the mirror-lag watchdog, correctly, because Neon is the sole store now. Their rows
 * stayed:
 *
 *   neon-parity  stale  "chain_detail_chain_events -169126, chain_detail_account_events -126582"
 *
 * `neon-parity` counted Neon against D1. D1 was deleted on 2026-08-08, so those
 * deficits are the size of the store, they only grow, and no pass will ever revise
 * them. `stale_lane_count` could not return to zero, on either
 * `GET /api/v1/self-health` or `get_self_health`.
 *
 * THIS IS NOT SUPPRESSION, and the distinction is the whole design. Suppressing a
 * watchdog means muting a lane that still runs. These lanes do not run. Serving their
 * last verdict is not vigilance, it is reporting a fact about the past as though it
 * were current -- and a stale count that can never reach zero teaches everyone to
 * ignore the number, which costs more than the one row.
 *
 * The entries are tied to deleted FILES, and tests/lane-health-retired.test.ts asserts
 * those files are still absent. So a lane cannot be quietly retired while its producer
 * lives, and resurrecting a producer fails the test until its name is removed here.
 */
export const RETIRED_LANES: readonly string[] = [
  // src/neon-parity.ts -- compared row counts against D1 (#10167).
  "neon-parity",
  // src/neon-mirror-lag.ts -- measured how far a mirror trailed its D1 source
  // (#10167). Reports `ok`, so it alarms nothing; it is equally a lie.
  "neon-mirror-lag",
  // The BARE spelling, not `neon:raw-capture-state` (which is live and stays
  // watched). Its producer was the pre-#10851 buffer flush, which filed
  // per-lane verdicts under the raw statement tag; #10851 put both writers on
  // neonLaneKey, so every verdict for this lane now lands under the `neon:`
  // prefix and the bare key's newest row is frozen at the #10851 deploy --
  // which is exactly when its silence alarm started counting (silent 20.9h,
  // alerted 2026-08-12). Unlike the poller lanes, nothing else ever wrote
  // this bare name: the watermark is worker-internal, so there is no
  // producer-side usage record to keep the old spelling alive. The retirement
  // test pins this to code rather than to a deleted file: the live writer
  // provably cannot produce the bare key.
  "raw-capture-state",
  // The SAME #10851 fossil, two more spellings (alerted 2026-08-12, "silent
  // 21.9h" apiece). Both stopped receiving verdicts at 2026-08-11T23:35Z --
  // the same instant as each other, which is the signature of a writer that
  // changed its key rather than of two lanes independently dying -- while
  // `neon:neurons` and `neon:tao-usd-index` were both `ok` on the same read
  // ("11 statement(s) flushed", "10 statement(s) flushed", 22:01Z the next
  // day). Since #10851 every verdict for these lanes lands under the
  // prefixed key, and nothing else writes the bare ones: unlike
  // `account-balances` and `validator-nominators`, whose bare names carry the
  // POLLER's own scan outcome ("558009 scanned, 366107 written") and are
  // therefore live, these two are written only from inside the Worker.
  "neurons",
  "tao-usd-index",
  // The SAME #10851 fossil, and the two the sweep above MISSED. Both stopped
  // at 2026-08-11T23:27Z and 23:35Z -- the same instant as the three names
  // above, which is the signature of a writer that changed its key rather than
  // of two lanes independently dying.
  //
  // WHY THEY WERE MISSED, which is the part worth keeping. The three above were
  // retired on 2026-08-12 because they had ALARMED by then. These two had not:
  // their producer polls DAILY, so their silence bound is 24h against the
  // sub-hourly bound the others carry, and they did not cross it until
  // 2026-08-15 -- three days after the list that should have contained them was
  // written. A fossil set enumerated from the alarms open at one moment is a
  // SAMPLE of itself, and the slow lanes are precisely what a sample misses.
  // tests/lane-health-retired.test.ts now DERIVES the set instead of listing it.
  //
  // Neither bare name ever carried a poller verdict. ONE poller writes both
  // tables and reports under `validator-nominators` ("120221 scanned, 130194
  // written, 0 error(s)", `ok` at 2026-08-14T11:40Z), which is why these two
  // spellings had no writer left once the flush moved onto `neonLaneKey` while
  // `account-balances` and `hotkey-alpha` -- buffered by the same flush -- kept
  // theirs. `neon:nominator-positions` ("403 statement(s) flushed") and
  // `neon:validator-nominator-counts` ("26 statement(s) flushed") were both `ok`
  // on the same production read that showed these two frozen, and stay watched.
  "nominator-positions",
  "validator-nominator-counts",
  // The DLQ whose QUEUE was deleted (#10894, merged as #11254). Four probe
  // dead letters collapsed into one `probe-jobs-dlq`, and `revenue-probes`
  // went with the account's queue list.
  //
  // `handleDeadLetterBatch` is the ONLY writer for a `*-dlq` lane and it keys
  // off `DEAD_LETTER_LANES`, so a queue no longer in that map can produce no
  // verdict at all -- which is this list's exact criterion, reached through
  // code rather than through a deleted file.
  //
  // Its last row is a real loss (`1 dead-lettered message(s) ... sn-51-lium-
  // revenue-for-validators`) and it is frozen: the alarm re-raised it at
  // 05:28Z on 2026-08-15 as #11267, twenty minutes after a human had closed
  // #11251 explaining that the queue no longer exists. Without this it would
  // re-file every half hour until the seven-day residue guard expired it.
  //
  // The loss itself is not dropped. The revenue producer re-reads its eligible
  // set every tick, so a surface that keeps failing dead-letters again on
  // `probe-jobs-dlq` and is reported there -- under a lane that has a writer.
  "revenue-probes-dlq",
  // The write-behind buffer is unbound in every deployed Worker. TAO/USD
  // now writes directly to selected D1, so neither flush verdict has a
  // producer. Its live watchdog still checks the durable price samples;
  // other neon:-prefixed writers continue reporting and stay monitored.
  "neon:buffer-flush",
  "neon:tao-usd-index",
  // The stake ledgers' lanes, retired whole with their sync routes (MET-7467):
  // the poller lanes that produced them stopped, and every reader answers from
  // the chain-derived state tables. Their last verdicts are frozen, so each
  // would otherwise be served (and alarmed on as silent) forever.
  //   The poller's own scan verdicts:
  "hotkey-alpha",
  "validator-nominators",
  "self-stake",
  //   The sync routes' Neon writes (the nominator-positions and self-stake
  //   writers, and the ledger mirror's hotkey-alpha and validator-nominator-counts
  //   plans):
  "neon:hotkey-alpha",
  "neon:hotkey-alpha-pass",
  "neon:validator-nominator-counts",
  "neon:validator-nominator-counts-pass",
  "neon:nominator-positions",
  "neon:nominator-positions-pass",
  "neon:nominator-positions-prune",
  "neon:self-stake",
  //   Their staleness watchdogs:
  "hotkey-alpha-staleness",
  "nominator-positions-staleness",
  "validator-nominator-counts-staleness",
];

/**
 * Retired lane FAMILIES, by prefix.
 *
 * `neon:backfill:<table>` was one lane per table reconciled, named at runtime from
 * NEON_BACKFILL_LANES. Both the flag and src/neon-backfill.ts are gone, and 24 of
 * these rows remain -- including `neon:backfill:tao_usd_index`, whose verdict says
 * `stale` while its own detail says "0 date(s) / 0 row(s) still behind". A prefix
 * rather than 24 names because the family is defined by its producer, not its members:
 * a table nobody ever named cannot come back.
 */
export const RETIRED_LANE_PREFIXES: readonly string[] = ["neon:backfill:"];

/** Whether `lane`'s producer has been deleted. */
export function isRetiredLane(lane: string): boolean {
  return (
    RETIRED_LANES.includes(lane) ||
    RETIRED_LANE_PREFIXES.some((prefix) => lane.startsWith(prefix))
  );
}

/** The minimal store surface these helpers use, so callers can inject a fake. */
/** The verdict store's surface, with OUR verbs (#10909) -- rows and change
 * counts, no D1 envelope. Structural so every watchdog test keeps handing in
 * a plain object.
 *
 * TWO SHAPES. A store that takes SQL (`query`/`run`) is handed the statements
 * below and in src/lane-alarm.ts, written against `lane_health`. A typed store
 * (the native one over ops.lane_verdicts, src/lane-health-pg.ts) owns its own
 * SQL and answers each operation by name instead; it takes no SQL at all, so
 * every reader and the writer prefer the named operation when it is there. */
export interface LaneHealthDb {
  /** Native identity used only inside one bounded retention statement. */
  historyRowId?: "rowid" | "ctid" | "source_row_id";
  /** D1 requires the repaired physical triggers before housekeeping can run. */
  retentionReady?(): Promise<boolean>;
  /** Write one verdict, returning the stored row in the generic insert's
   * RETURNING shape. A store that has this prunes in its own retention lane,
   * never on the write. */
  insert?(record: LaneHealthRecord): Promise<unknown[]>;
  /** A materialized latest-per-lane read, maintained atomically by the store. */
  latest?(): Promise<unknown[]>;
  /** Indexed equivalents of the history queries, when the store maintains them. */
  maxGaps?(sinceMs: number, minimumSamples: number): Promise<unknown[]>;
  verdictRuns?(verdict: string): Promise<unknown[]>;
  faultRates?(windowStartMs: number): Promise<unknown[]>;
  query?(text: string, values?: unknown[]): Promise<unknown[]>;
  run?(text: string, values?: unknown[]): Promise<{ changes: number }>;
}

/** A tick's outcome. `unknown` is for a watchdog that could not evaluate at all —
 * distinct from `ok`, because "we did not look" is not "we looked and it was fine".
 *
 * Derived from the published schema rather than restated, so the set of verdicts this
 * module can persist and the set the API documents cannot drift apart. */
export type LaneVerdict = SelfHealthLane["verdict"];

export interface LaneHealthRecord {
  lane: string;
  verdict: LaneVerdict;
  /** How far behind the lane was, when the watchdog could measure it. */
  age_ms: number | null;
  /** The watchdog's own reason string, kept verbatim for triage. */
  detail: string | null;
  checked_at: number;
}

/**
 * Persist one watchdog tick. Returns whether the row landed.
 *
 * Never throws. A missing binding, an unapplied migration, or a D1 error all return
 * false — the caller records its PostHog event and completes the tick either way.
 */
export async function recordLaneVerdict(
  db: LaneHealthDb | null | undefined,
  record: LaneHealthRecord,
  options: {
    confirm?: boolean;
    onFailure?: (reason: LaneHealthWriteFailure) => void;
  } = {},
): Promise<boolean> {
  const failed = (reason: LaneHealthWriteFailure): false => {
    try {
      options.onFailure?.(reason);
    } catch {
      // Optional diagnostics must not change the writer's never-throw contract.
    }
    return false;
  };
  if (!db?.insert && !db?.run) return failed("missing_store");
  try {
    const text =
      "INSERT INTO lane_health (lane, verdict, age_ms, detail, checked_at) " +
      "VALUES (?, ?, ?, ?, ?)";
    const values = [
      record.lane,
      record.verdict,
      record.age_ms,
      record.detail,
      record.checked_at,
    ];
    if (db.insert && !options.confirm) await db.insert(record);
    else if (options.confirm) {
      // The HTTP acknowledgement needs the inserted identity, not a resolved
      // run() with an assumed change count. Both D1 and PostgreSQL support this
      // existing RETURNING shape; pg may represent BIGINT values as strings.
      const rows = db.insert
        ? await db.insert(record)
        : await db.query!(
            text + " RETURNING lane, verdict, age_ms, detail, checked_at",
            values,
          );
      const inserted = rows[0] as Record<string, unknown> | undefined;
      if (rows.length !== 1) return failed("returned_count");
      if (
        !inserted ||
        !["lane", "verdict", "detail"].every(
          (key) => inserted[key] === record[key as keyof LaneHealthRecord],
        ) ||
        !["age_ms", "checked_at"].every((key) => {
          const value = record[key as "age_ms" | "checked_at"];
          return (
            inserted[key] === value ||
            (value !== null && inserted[key] === String(value))
          );
        })
      )
        return failed("returned_identity");
    } else await db.run!(text, values);
  } catch (error) {
    // A failed insert/confirmation is not an acknowledgement. An error can
    // follow commit, so this false result never authorizes replaying the row.
    return failed(classifyLaneHealthWriteError(error));
  } finally {
    try {
      // Main publishes Workers and DDL independently. Never clean up against
      // the old expensive triggers, or let this guard override the insert result.
      // A typed store (no `run`) is pruned by its retention lane instead.
      if (db.run && (!db.retentionReady || (await db.retentionReady()))) {
        // Independent housekeeping also runs after a refused/ambiguous insert.
        // Never replay the insert. Keep every latest-timestamp tie, so failure
        // cannot erase the last signal or change its severity. The native row
        // identity stays inside this statement; it is never a durable receipt.
        const rowId = db.historyRowId ?? "rowid";
        await db.run(
          `DELETE FROM lane_health WHERE ${rowId} IN (
            SELECT ${rowId} FROM lane_health WHERE lane = ? AND checked_at < (
              SELECT MIN(bound) FROM (
                SELECT ? AS bound UNION ALL
                SELECT MAX(checked_at) FROM lane_health WHERE lane = ?
              ) retention_bounds)
            ORDER BY checked_at LIMIT 20)`,
          [
            record.lane,
            record.checked_at - LANE_HEALTH_RETENTION_MS,
            record.lane,
          ],
        );
      }
    } catch {
      // Cleanup cannot change the insertion acknowledgement. Limit direct
      // deletions to 20 per tick: native 130k-history measurements exposed
      // substantial work in D1's existing projection triggers.
    }
  }
  return true;
}

/** Most recent verdict per lane, newest first. `{}` on any failure. */
export async function loadLatestLaneHealth(
  db: LaneHealthDb | null | undefined,
): Promise<Record<string, LaneHealthRecord>> {
  if (!db?.latest && !db?.query) return {};
  try {
    // One row per lane via a correlated MAX, rather than pulling the whole table and
    // reducing in the Worker: the table grows by one row per lane per tick forever, so
    // a full scan here would get slower every day this runs.
    const rows = (await (db.latest
      ? db.latest()
      : db.query!(
          "SELECT lane, verdict, age_ms, detail, checked_at FROM lane_health " +
            "WHERE (lane, checked_at) IN " +
            "(SELECT lane, MAX(checked_at) FROM lane_health GROUP BY lane)",
        ))) as Record<string, unknown>[];
    const out: Record<string, LaneHealthRecord> = {};
    for (const row of rows) {
      const lane = row.lane == null ? "" : String(row.lane);
      if (!lane) continue;
      // Filtered HERE rather than in the SQL so the rule is one testable
      // predicate shared by every caller, and so a row that outlives its
      // deletion is still visible to anyone querying the table directly.
      if (isRetiredLane(lane)) continue;
      const record: LaneHealthRecord = {
        lane,
        verdict: normalizeVerdict(row.verdict),
        age_ms: safeIntOrNull(row.age_ms),
        detail: row.detail == null ? null : String(row.detail),
        checked_at: safeIntOrNull(row.checked_at) ?? 0,
      };
      // TIES ARE REAL, AND THIS USED TO RESOLVE THEM BY ROW ORDER.
      //
      // The MAX above is not unique. `lane_health` has no key, recordLaneVerdict
      // INSERTs, and its prune deletes `checked_at < ?` -- strictly less -- so
      // two rows written at the SAME stamp both survive and both match. This
      // loop then assigned unconditionally, so "the newest verdict" was
      // whichever row the driver happened to yield last, which nothing orders.
      //
      // It is not hypothetical. Several lanes are stamped with the PRODUCER's
      // pass time rather than the check time, so the stamp freezes while the
      // producer is down and every later write lands on top of it -- a sync
      // flush writing `ok` ("127 statement(s) flushed") beside a staleness
      // watchdog writing `unknown` ("no verdict for 4597m"), same lane, same
      // millisecond.
      //
      // Measured 2026-08-15 03:58Z, on the first day the lane alarm could
      // write: it read the `ok` side of that tie for `nominator-positions` and
      // `validator-nominator-counts` and CLOSED both issues as recovered, while
      // /api/v1/self-health served `unknown` for the same lanes at the same
      // millisecond. Both had been dead for 76 hours. A false recovery is the
      // worst thing an alarm can report -- it is indistinguishable from the
      // outage being over.
      //
      // So a tie resolves to the WORST verdict, never the kindest. This is the
      // same rule migrations/neon/0006 states for the column itself -- that
      // collapsing `unknown` into `ok` "would report an unmeasured lane as a
      // healthy one" -- applied to the read. A genuine recovery is untouched:
      // the producer ran, so its stamp ADVANCES and its row is the unique max.
      // NEWER WINS; only a TIE is broken by severity. Both halves matter, and
      // ordering by severity alone would be a different bug: it would let an
      // older finding outrank a genuine recovery, which is the false-alarm
      // mirror of the false-recovery above. Written against `checked_at` rather
      // than trusting the SQL to have already reduced the set, so the reader is
      // correct on whatever it is handed.
      const seen = out[lane];
      const newer = !seen || record.checked_at > seen.checked_at;
      const worseAtTheSameInstant =
        seen !== undefined &&
        record.checked_at === seen.checked_at &&
        VERDICT_SEVERITY[record.verdict] > VERDICT_SEVERITY[seen.verdict];
      if (newer || worseAtTheSameInstant) out[lane] = record;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * How bad each verdict is, for the one question that needs them ordered: which
 * of two rows tied at the same `checked_at` is the lane's verdict.
 *
 * `Record<LaneVerdict, …>` rather than a lookup with a default, so a verdict
 * added to LANE_VERDICTS stops this compiling until somebody decides where it
 * sits. A default would silently rank a new verdict as the safest thing in the
 * table, which is the direction that loses findings.
 *
 * `stale` above `unknown` because it is the more specific claim: a breach was
 * measured, rather than a measurement failing to happen. Both are findings and
 * both alarm, so the ordering between them decides only which one a reader is
 * shown first -- whereas `ok` sitting at the bottom is the load-bearing part.
 */
const VERDICT_SEVERITY: Record<LaneVerdict, number> = {
  ok: 0,
  unknown: 1,
  stale: 2,
};

function normalizeVerdict(value: unknown): LaneVerdict {
  // Anything the schema does not name reads as `unknown` rather than being served
  // through: a verdict this build cannot interpret is precisely "we do not know".
  return (LANE_VERDICTS as readonly string[]).includes(value as string)
    ? (value as LaneVerdict)
    : "unknown";
}

/**
 * Which lanes are currently stale, oldest verdict first.
 *
 * A lane whose verdict is `unknown` is NOT reported as stale: the watchdog could not
 * evaluate it, and claiming staleness from an absence of measurement is the same
 * confident-wrong-answer this repo's null-safety convention exists to avoid. It is still
 * visible in the full map for anyone asking why a lane has no recent verdict.
 */
export function staleLanes(
  latest: Record<string, LaneHealthRecord>,
): LaneHealthRecord[] {
  return Object.values(latest)
    .filter((row) => row.verdict === "stale")
    .sort((a, b) => a.checked_at - b.checked_at);
}
