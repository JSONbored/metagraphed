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
// AT MOST ONCE. The height is saved before anything is returned to be sent, so
// a restart in between loses those alerts and never repeats them.
//
// WHOLE BLOCKS ONLY. The index's newest range starts again above a gap, so its
// end alone does not say every block below it is stored. The height moves on
// only where the range reaches down to it: a gap is waited for until its
// blocks are too old to alert on, then passed over and counted.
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

export const ALERT_EVENT_MAX_AGE_MS = 10 * 60_000;
/** The most rows one statement returns. */
export const ALERT_EVENT_ROWS_MAX = 5_000;
/** The most statements spent on one block that fills the first by itself. */
export const ALERT_EVENT_BLOCK_READS = 4;
/** The most events one message carries; `event_count` counts every one. */
export const ALERT_EVENT_LIST_MAX = 20;
const RECORD_KEY = "alerts:account-events";
const RECORD_TTL_SECONDS = 90 * 86_400;

type Store = Pick<AppKv, "get" | "put">;

/** The daily limit per alert, which also switches the alerts on: anything but
 * a whole number from 1 is off. */
export function accountEventDailyLimit(setting: unknown): number | null {
  return typeof setting === "string" && /^[1-9]\d{0,4}$/.test(setting)
    ? Number(setting)
    : null;
}

async function readRecord(kv: Store): Promise<AlertEventRecord | null> {
  const parsed = AlertEventRecordSchema.safeParse(
    await kv.get(RECORD_KEY, "json"),
  );
  return parsed.success ? parsed.data : null;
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

let claiming = false;

/** Claim what every active alert is owed by the blocks since the last claim.
 * What is returned is never returned again. */
export async function claimAccountEvents(
  env: unknown,
  kv: Store,
  alertRows: readonly AlertTriggerRow[],
  dailyLimit: number,
  nowMs: number,
): Promise<DueAccountEvents[]> {
  // An evaluator that gave up waiting asks again while the first read still
  // runs, and both would claim the same blocks.
  if (claiming) return [];
  claiming = true;
  try {
    return await claim(env, kv, alertRows, dailyLimit, nowMs);
  } finally {
    claiming = false;
  }
}

async function claim(
  env: unknown,
  kv: Store,
  alertRows: readonly AlertTriggerRow[],
  dailyLimit: number,
  nowMs: number,
): Promise<DueAccountEvents[]> {
  const store = selectedAlertEventStore(env);
  if (!store) throw new Error("no account-event store is bound");
  const reach = await store.reach(nowMs - ALERT_EVENT_MAX_AGE_MS);
  if (!reach) return [];
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const record = await readRecord(kv);
  if (!record) {
    // The first claim: alerts begin with the next block.
    await writeRecord(kv, { through: reach.high, day, sent: {} });
    return [];
  }
  const from = Math.max(record.through + 1, reach.fresh ?? reach.high + 1);
  // Nothing new, or a gap between here and the range: its blocks may yet come.
  if (from > reach.high || from < reach.low) return [];
  const passed = from - record.through - 1;
  if (passed > 0)
    console.warn(
      JSON.stringify({
        event: "account-event-alerts-passed-over",
        blocks: passed,
        first: record.through + 1,
        last: from - 1,
      }),
    );

  const alerts = alertRows.flatMap((row) => {
    const trigger = evaluatorAlertTriggerView(row)!;
    return takesAccountEvents(trigger)
      ? [{ trigger, created: Number(row.created_at) }]
      : [];
  });
  const read =
    alerts.length === 0
      ? { rows: [], to: reach.high, exact: true }
      : await readWhole(
          store,
          from,
          reach.high,
          alerts.map(({ trigger }) => ({
            kind: trigger.eventKind,
            netuid: trigger.netuid,
            account: trigger.account,
            minAmountTao: trigger.minAmountTao,
          })),
        );
  const events = read.rows.map((row) => ({ ms: row.ms, event: eventOf(row) }));
  const sent = record.day === day ? { ...record.sent } : {};
  const due: DueAccountEvents[] = [];
  for (const { trigger, created } of alerts) {
    const matched = events.filter(
      ({ ms, event }) =>
        ms >= created &&
        triggerMatchesEvent(trigger, { table: "account_events", ...event }),
    );
    const before = sent[trigger.id] ?? 0;
    if (matched.length === 0 || before >= dailyLimit) continue;
    sent[trigger.id] = before + 1;
    due.push({
      trigger: trigger as DueAccountEvents["trigger"],
      from_block: from,
      to_block: read.to,
      event_count: matched.length,
      count_exact: read.exact,
      events: matched.slice(0, ALERT_EVENT_LIST_MAX).map(({ event }) => event),
      last_today: before + 1 === dailyLimit,
    });
  }
  // Another process that claimed meanwhile has these blocks.
  if ((await readRecord(kv))?.through !== record.through) return [];
  await writeRecord(kv, { through: read.to, day, sent });
  return due;
}
