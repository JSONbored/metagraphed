// Account-event alerts: which new events each alert on an account, an event
// kind, a subnet or an amount is owed.
//
// The evaluator (workers/alerter-hub.ts) asks once a minute. The block writer
// takes no part: it neither waits for an alert nor learns that one failed.
//
// AN ALERT IS ONLY EVER ABOUT A NEW BLOCK. Two rules, both of the block and
// neither of who wrote it, so a refill, a replay or a block sent again can
// never send one:
// - its height is above the height read so far, which only moves up;
// - it was produced at most ALERT_EVENT_MAX_AGE_MS ago.
//
// AT MOST ONCE. A claim takes the saved height out of the store, reads, and
// saves the new one before it returns anything to be sent. Two claims cannot
// both hold it, and a process that dies holding it leaves none: the next claim
// starts again at the head, with the day's counts at nothing. Either way
// alerts are lost and never repeated.
//
// WHOLE BLOCKS ONLY. A claim reads on from the height while each block is
// stored with every event it declares. A missing or partly written block is
// waited for up to ALERT_EVENT_GAP_WAIT_MS, then passed over and counted.
// The index's coverage record does not say this: it starts again above a gap.
import {
  AlertEventRecordSchema,
  type AlertEvent,
  type AlertEventRecord,
  type DueAccountEvents,
} from "../schemas-src/alert-event-wire.ts";
import {
  selectedAlertEventStore,
  type AlertEventFilter,
  type AlertEventRow,
  type AlertEventStore,
} from "./alert-event-store.ts";
import type { AlertTriggerRow } from "./alert-state-pg.ts";
import {
  evaluatorAlertTriggerView,
  takesAccountEvents,
  triggerMatchesEvent,
} from "./alert-triggers.ts";
import type { AppKv } from "./app-kv-types.ts";
import { consumeKvText } from "./app-kv.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";

export const ALERT_EVENT_MAX_AGE_MS = 10 * 60_000;
/** How old a block that is not whole may grow before the alerts go on without
 * it: less than ALERT_EVENT_MAX_AGE_MS by more than the time between two
 * claims, so the whole blocks after it are not too old by then. */
export const ALERT_EVENT_GAP_WAIT_MS = 8 * 60_000;
/** The most rows one statement returns. */
export const ALERT_EVENT_ROWS_MAX = 5_000;
/** The most statements spent on one block that fills the first by itself. */
export const ALERT_EVENT_BLOCK_READS = 4;
/** The most events one message carries; `event_count` counts every one. */
export const ALERT_EVENT_LIST_MAX = 20;
/** The most blocks one claim reads: more than ALERT_EVENT_MAX_AGE_MS holds. */
export const ALERT_EVENT_BLOCKS_MAX = 100;
/** A claim older than this, from its request's arrival, is given up unsaved
 * before the evaluator stops waiting for it (ACCOUNT_EVENT_READ_TIMEOUT_MS):
 * saved after that, it would be claimed and never sent. */
export const ALERT_EVENT_CLAIM_MAX_MS = 8_000;
/** The latest a claim that failed gives its height back. Another process that
 * found none has begun at the head, and claims from there a minute later
 * (ACCOUNT_EVENT_SWEEP_INTERVAL_MS): a height given back after that would be
 * claimed from twice. */
export const ALERT_EVENT_RESTORE_MAX_MS = 20_000;
/** The most bytes of claims one answer carries, under what the evaluator
 * accepts (maxInternalResponseBytes, 2 MiB): a larger one is refused whole. */
export const ALERT_EVENT_ANSWER_BYTES = 1_500_000;
const RECORD_KEY = "alerts:account-events";
const RECORD_TTL_SECONDS = 90 * 86_400;

type Store = Pick<AppKv, "get" | "put" | "delete" | "consume">;

/** The daily limit per alert, which also switches the alerts on: anything but
 * a whole number from 1 is off. */
export function accountEventDailyLimit(setting: unknown): number | null {
  return typeof setting === "string" && /^[1-9]\d{0,4}$/.test(setting)
    ? Number(setting)
    : null;
}

/** Take the record out of the store: whoever has it, nobody else does. */
async function takeRecord(kv: Store): Promise<AlertEventRecord | null> {
  const text = await consumeKvText(kv, RECORD_KEY);
  if (text === null) return null;
  try {
    return AlertEventRecordSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

const writeRecord = (kv: Store, record: AlertEventRecord) =>
  kv.put(RECORD_KEY, JSON.stringify(record), {
    expirationTtl: RECORD_TTL_SECONDS,
  });

/** The rows of the whole blocks from `from`, the last of those blocks, and
 * whether every match in them was read. A page that fills up ends at the block
 * before the one it broke off in; a block that fills a page alone is read on by
 * itself, so no block can hold the alerts back for good. */
async function readWhole(
  store: AlertEventStore,
  from: number,
  to: number,
  filters: readonly AlertEventFilter[],
): Promise<{ rows: AlertEventRow[]; to: number; exact: boolean }> {
  const rows = await store.events({ from, to }, filters, ALERT_EVENT_ROWS_MAX);
  if (rows.length < ALERT_EVENT_ROWS_MAX) return { rows, to, exact: true };
  const { block } = rows.at(-1)!;
  if (rows[0]!.block < block)
    return {
      rows: rows.filter((row) => row.block < block),
      to: block - 1,
      exact: true,
    };
  for (let read = 1; read < ALERT_EVENT_BLOCK_READS; read += 1) {
    const more = await store.events(
      { from: block, to: block, after: rows.at(-1)!.event },
      filters,
      ALERT_EVENT_ROWS_MAX,
    );
    rows.push(...more);
    if (more.length < ALERT_EVENT_ROWS_MAX)
      return { rows, to: block, exact: true };
  }
  return { rows, to: block, exact: false };
}

const eventOf = (row: AlertEventRow): AlertEvent => ({
  block_number: row.block,
  event_index: row.event,
  extrinsic_index: row.extrinsic,
  observed_at: new Date(row.ms).toISOString(),
  pallet: row.pallet,
  event_kind: row.kind,
  hotkey: row.hotkey,
  coldkey: row.coldkey,
  netuid: row.netuid,
  amount_tao: row.tao,
  alpha_amount: row.alpha,
});

/** What fits in one answer: shorter lists first, then fewer alerts. */
function fitted(due: DueAccountEvents[]): DueAccountEvents[] {
  const encoder = new TextEncoder();
  const bytes = (one: DueAccountEvents) =>
    encoder.encode(JSON.stringify(one)).length + 1;
  let fits = due;
  for (const most of [ALERT_EVENT_LIST_MAX, 5, 1]) {
    fits = due.map((one) => ({ ...one, events: one.events.slice(0, most) }));
    let total = 0;
    const end = fits.findIndex(
      (one) => (total += bytes(one)) > ALERT_EVENT_ANSWER_BYTES,
    );
    if (end === -1) return fits;
    if (most === 1) fits = fits.slice(0, end);
  }
  console.warn(
    JSON.stringify({
      event: "account-event-alerts-over-budget",
      alerts: due.length - fits.length,
    }),
  );
  return fits;
}

let claiming = false;
registerModuleStateReset("src/alert-events.ts", () => {
  claiming = false;
});

/** Claim what every active alert is owed by the blocks since the last claim.
 * What is returned is never returned again. */
export async function claimAccountEvents(
  env: unknown,
  kv: Store,
  alertRows: readonly AlertTriggerRow[],
  dailyLimit: number,
  now: () => number = Date.now,
  startedAt = now(),
): Promise<DueAccountEvents[]> {
  // An evaluator that gave up waiting asks again while the first claim still
  // holds the height: this one would find none and start again at the head.
  if (claiming) return [];
  claiming = true;
  try {
    const day = new Date(startedAt).toISOString().slice(0, 10);
    const store = selectedAlertEventStore(env);
    if (!store) throw new Error("no account-event store is bound");
    const held = await takeRecord(kv);
    if (!held) {
      // The first claim: alerts begin with the next block. The head is read
      // after the record was looked for, so it is past any height another
      // process has claimed.
      const reach = await store.reach(startedAt);
      if (reach) await writeRecord(kv, { through: reach.head, day, sent: {} });
      return [];
    }
    let claimed: { record: AlertEventRecord; due: DueAccountEvents[] };
    try {
      claimed = await readClaim(
        store,
        held,
        alertRows,
        dailyLimit,
        day,
        startedAt,
      );
      if (now() - startedAt > ALERT_EVENT_CLAIM_MAX_MS)
        throw new Error("the account-event claim took too long");
    } catch (error) {
      if (now() - startedAt <= ALERT_EVENT_RESTORE_MAX_MS)
        await writeRecord(kv, held);
      throw error;
    }
    await writeRecord(kv, claimed.record);
    return claimed.due;
  } finally {
    claiming = false;
  }
}

async function readClaim(
  store: AlertEventStore,
  held: AlertEventRecord,
  alertRows: readonly AlertTriggerRow[],
  dailyLimit: number,
  day: string,
  nowMs: number,
): Promise<{ record: AlertEventRecord; due: DueAccountEvents[] }> {
  const nothing = { record: held, due: [] };
  const reach = await store.reach(nowMs - ALERT_EVENT_MAX_AGE_MS);
  if (!reach || reach.fresh === null) return nothing;
  const next = Math.max(held.through + 1, reach.fresh);
  if (next > reach.head) return nothing;
  const run = await store.wholeRun(
    next,
    Math.min(reach.head, next + ALERT_EVENT_BLOCKS_MAX - 1),
  );
  // A block before the run may yet be written, until the run itself is old.
  if (!run || (run.from > next && run.ms > nowMs - ALERT_EVENT_GAP_WAIT_MS))
    return nothing;
  const { from, to: whole } = run;
  const passed = from - held.through - 1;
  if (passed > 0)
    console.warn(
      JSON.stringify({
        event: "account-event-alerts-passed-over",
        blocks: passed,
        first: held.through + 1,
        last: from - 1,
      }),
    );

  const alerts = alertRows.flatMap((row) => {
    const trigger = evaluatorAlertTriggerView(row)!;
    // Events from before it was made, resumed or given its filter are not its.
    const since = Math.max(Number(row.created_at), Number(row.updated_at));
    return takesAccountEvents(trigger) ? [{ trigger, since }] : [];
  });
  const read =
    alerts.length === 0
      ? { rows: [], to: whole, exact: true }
      : await readWhole(
          store,
          from,
          whole,
          alerts.map(({ trigger }) => ({
            kind: trigger.eventKind,
            netuid: trigger.netuid,
            account: trigger.account,
            minAmountTao: trigger.minAmountTao,
          })),
        );
  const events = read.rows.map((row) => ({ ms: row.ms, event: eventOf(row) }));
  const sent = held.day === day ? { ...held.sent } : {};
  const due = fitted(
    alerts.flatMap(({ trigger, since }) => {
      const before = sent[trigger.id] ?? 0;
      if (before >= dailyLimit) return [];
      const matched = events.filter(
        ({ ms, event }) =>
          ms >= since &&
          triggerMatchesEvent(trigger, { table: "account_events", ...event }),
      );
      return matched.length === 0
        ? []
        : [
            {
              trigger: trigger as DueAccountEvents["trigger"],
              from_block: from,
              to_block: read.to,
              event_count: matched.length,
              count_exact: read.exact,
              events: matched
                .slice(0, ALERT_EVENT_LIST_MAX)
                .map(({ event }) => event),
              last_today: before + 1 === dailyLimit,
            },
          ];
    }),
  );
  for (const { trigger } of due) sent[trigger.id] = (sent[trigger.id] ?? 0) + 1;
  return { record: { through: read.to, day, sent }, due };
}
