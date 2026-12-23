// Subnet-change alerts: which changes each `subnet_change` trigger is still
// owed, and what is remembered once they are sent.
//
// The evaluator (workers/alerter-hub.ts) asks for what is due, sends it, and
// reports back. What it has sent lives here, in the control store, so a
// restart, a failed delivery or hours without an evaluator resume where the
// last delivery ended.
//
// - EVENTS (a registration, an owner, a large movement) are read from the last
//   instant every event source had reached, less OVERLAP_MS: a change can be
//   observed after its block. The ids already sent in that overlap are kept,
//   so none is sent twice.
// - MEASURED changes (net flow, liquidity, emission) are judged once for each
//   whole UTC day, so a condition that stays true does not repeat.
// - A delivery that fails is tried again on the next pass, with whatever has
//   been added. After MAX_ATTEMPTS it is dropped, and the trigger's delivery
//   log shows each failure.
//
// Delivery is at least once. Every change carries its stable id, which a
// receiver can use to ignore a repeat.
import type { AppKv } from "./app-kv-types.ts";
import {
  AlertChangeRecordSchema,
  type AlertChangeCursor,
  type AlertChangeRecord,
} from "../schemas-src/internal-wire.ts";
import type { AlertTriggerRow } from "./alert-state-pg.ts";
import {
  isSubnetChangeCondition,
  type SubnetChangeCondition,
} from "./alert-triggers.ts";
import {
  DEFAULT_MIN_CHANGE_PCT,
  DEFAULT_MIN_FLOW_TAO,
  DEFAULT_MIN_MOVE_TAO,
  WATCH_RANGE_DAYS_MAX,
} from "./watch-change-limits.ts";
import {
  readWatchChanges,
  selectWatchChanges,
  WATCH_MEASURED_KINDS,
  type WatchChange,
  type WatchFilter,
  type WatchRead,
} from "./watch-changes.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** How late a change may be observed after its block and still be sent. */
export const ALERT_CHANGE_OVERLAP_MS = 4 * HOUR_MS;
/** How long after midnight a UTC day is judged, for its sources to close. */
export const ALERT_CHANGE_DAY_DELAY_MS = 2 * HOUR_MS;
export const ALERT_CHANGE_MAX_ATTEMPTS = 8;
/** The most changes one delivery lists; `change_count` counts every one. */
export const ALERT_CHANGE_LIST_MAX = 50;
/** The most sent ids remembered for one trigger. */
export const ALERT_CHANGE_SEEN_MAX = 1_000;
const RECORD_TTL_SECONDS = 90 * 86_400;

type Store = Pick<AppKv, "get" | "put">;

export interface DueSubnetChanges {
  trigger_id: string;
  since: string;
  until: string;
  change_count: number;
  changes: WatchChange[];
  /** Time no longer readable when the evaluator came back, or null. */
  missed: { from: string; to: string } | null;
}

const recordKey = (id: string) => `alerts:subnet-changes:${id}`;
const dayOf = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
const iso = (ms: number) => new Date(ms).toISOString();

async function readRecord(
  kv: Store,
  id: string,
): Promise<AlertChangeRecord | null> {
  const parsed = AlertChangeRecordSchema.safeParse(
    await kv.get(recordKey(id), "json"),
  );
  return parsed.success ? parsed.data : null;
}

const writeRecord = (kv: Store, id: string, record: AlertChangeRecord) =>
  kv.put(recordKey(id), JSON.stringify(record), {
    expirationTtl: RECORD_TTL_SECONDS,
  });

/** The filter a condition asks for, over one range. */
function filterOf(
  condition: SubnetChangeCondition,
  sinceMs: number,
  untilMs: number,
): WatchFilter {
  return {
    netuids: condition.netuids,
    kinds: condition.kinds ?? null,
    min_flow_tao: condition.min_flow_tao ?? DEFAULT_MIN_FLOW_TAO,
    min_move_tao: condition.min_move_tao ?? DEFAULT_MIN_MOVE_TAO,
    min_change_pct: condition.min_change_pct ?? DEFAULT_MIN_CHANGE_PCT,
    sinceMs,
    untilMs,
  };
}

/** The earliest instant every named source reached; null when one was not
 * read, so nothing past it is taken as seen. */
function reached(read: WatchRead, names: readonly string[]): number | null {
  const marks = read.sources
    .filter((source) => names.includes(source.source))
    .map((source) => source.through);
  return marks.includes(null)
    ? null
    : Math.min(...marks.map((through) => Date.parse(through!)));
}

/** What every active `subnet_change` trigger is owed now. A trigger owed
 * nothing moves on at once; one owed something waits for settleSubnetChanges. */
export async function dueSubnetChanges(
  env: unknown,
  kv: Store,
  rows: readonly AlertTriggerRow[],
  nowMs: number,
): Promise<DueSubnetChanges[]> {
  const oldest = nowMs - WATCH_RANGE_DAYS_MAX * DAY_MS;
  const watches = await Promise.all(
    rows.flatMap((row) => {
      const { condition } = row;
      if (!isSubnetChangeCondition(condition)) return [];
      const id = String(row.id);
      const created = Number(row.created_at);
      return [
        readRecord(kv, id).then((record) => {
          const cursor: AlertChangeCursor = record?.cursor ?? {
            since: created,
            day: dayOf(created) - DAY_MS,
            seen: [],
          };
          // The next whole day to judge, never one too old to read.
          const day = Math.max(cursor.day + DAY_MS, dayOf(oldest) + DAY_MS);
          return {
            id,
            condition,
            record,
            cursor,
            day,
            dayDue: nowMs >= day + DAY_MS + ALERT_CHANGE_DAY_DELAY_MS,
            lower: Math.max(
              created,
              cursor.since - ALERT_CHANGE_OVERLAP_MS,
              oldest,
            ),
          };
        }),
      ];
    }),
  );
  if (watches.length === 0) return [];
  const range = (group: typeof watches) => ({
    netuids: [...new Set(group.flatMap((watch) => watch.condition.netuids))],
    minMoveTao: Math.min(
      ...group.map(
        (watch) => watch.condition.min_move_tao ?? DEFAULT_MIN_MOVE_TAO,
      ),
    ),
  });
  const events = await readWatchChanges(env, {
    ...range(watches),
    sinceMs: Math.min(...watches.map((watch) => watch.lower)),
    untilMs: nowMs,
    only: "events",
  });
  const eventsReached = reached(events, [
    "registry",
    "stake_events",
    "validator_takes",
  ]);
  const days = new Map<number, WatchRead>();
  for (const watch of watches)
    if (watch.dayDue && !days.has(watch.day))
      days.set(
        watch.day,
        await readWatchChanges(env, {
          ...range(watches.filter((other) => other.day === watch.day)),
          sinceMs: watch.day,
          untilMs: watch.day + DAY_MS,
          only: "measured",
        }),
      );

  const due: DueSubnetChanges[] = [];
  for (const watch of watches) {
    const { id, condition, cursor, record } = watch;
    const seen = new Set(cursor.seen);
    const fresh = selectWatchChanges(
      events.entries,
      filterOf(condition, watch.lower, nowMs),
    ).filter((change) => !seen.has(change.id));
    const next: AlertChangeCursor = {
      since: Math.max(cursor.since, eventsReached ?? 0),
      day: cursor.day,
      seen: [...fresh.map((change) => change.id), ...cursor.seen].slice(
        0,
        ALERT_CHANGE_SEEN_MAX,
      ),
    };
    const changes = [...fresh];
    const measured = watch.dayDue ? days.get(watch.day)! : null;
    // A day whose sources could not be read is judged on a later pass.
    if (
      measured &&
      reached(measured, ["stake_flows", "daily_pools"]) !== null
    ) {
      next.day = watch.day;
      changes.unshift(
        ...selectWatchChanges(
          measured.entries,
          filterOf(condition, watch.day, watch.day + DAY_MS),
        ).filter((change) => WATCH_MEASURED_KINDS.has(change.kind)),
      );
    }
    if (changes.length === 0) {
      await writeRecord(kv, id, { cursor: next, pending: null, attempts: 0 });
      continue;
    }
    await writeRecord(kv, id, {
      cursor,
      pending: next,
      attempts: record?.attempts ?? 0,
    });
    due.push({
      trigger_id: id,
      since: iso(cursor.since),
      until: iso(nowMs),
      change_count: changes.length,
      changes: changes.slice(0, ALERT_CHANGE_LIST_MAX),
      missed:
        cursor.since < oldest
          ? { from: iso(cursor.since), to: iso(oldest) }
          : null,
    });
  }
  return due;
}

/** Record one delivery's outcome: sent moves the trigger on, failed leaves it
 * owed until the last attempt. */
export async function settleSubnetChanges(
  kv: Store,
  id: string,
  delivered: boolean,
): Promise<void> {
  const record = await readRecord(kv, id);
  if (!record?.pending) return;
  const attempts = record.attempts + 1;
  await writeRecord(
    kv,
    id,
    delivered || attempts >= ALERT_CHANGE_MAX_ATTEMPTS
      ? { cursor: record.pending, pending: null, attempts: 0 }
      : { ...record, attempts },
  );
}
