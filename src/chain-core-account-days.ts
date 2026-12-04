// An account's day series from the chain core's day rollup (migration 0068).
//
// /accounts/{ss58}/history is a hotkey's (UTC day, subnet) groups: the events
// it held, its first and last block and the event kinds. The route folded
// every row of the hotkey in its window to build them, about 7 s for a busy
// validator. chain.account_event_days keeps the fold as rows arrive, so a
// page is one walk of the hotkey's own day rows, newest first.
//
// The rollup answers the days the chain core holds whole: every day after
// the day of its account index's first block (that day too, at genesis),
// through its head. A request inside those days is answered from it alone. A
// page it fills is the hotkey's newest groups whatever lies below. A request
// that reaches below them and that the rollup cannot fill is answered with
// its groups and the point below which the caller reads the older days from
// the rows, as before.
import { safeBlockNumber } from "./history-readers.ts";
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";

const MS_PER_DAY = 86_400_000;

/** A `YYYY-MM-DD` day as its midnight UTC in epoch ms. */
const dayStart = (day: string) => Date.parse(`${day}T00:00:00.000Z`);
/** The UTC day an epoch ms falls in. */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The day after `day`. */
const nextDay = (day: string) => dayOf(dayStart(day) + MS_PER_DAY);

export interface ChainCoreAccountDaysQuery {
  netuid?: number;
  /** Midnight UTC of the first requested day (0 for no start). */
  startMs: number;
  /** The last millisecond of the last requested day, or none. */
  endMs?: number;
  /** The groups a page needs. */
  need: number;
}

export interface ChainCoreAccountDays {
  /** Groups newest first, in the fold's row shape, at most `need`. */
  rows: Record<string, unknown>[];
  /** Null when `rows` answer the request whole; otherwise the midnight below
   * which the request's older days are still to be read. */
  olderThanMs: number | null;
}

/**
 * The hotkey's day groups the rollup answers, or undefined when it cannot
 * answer at all: no chain core bound, no whole window, or the rollup still
 * filling the rows held before it.
 */
export async function loadChainCoreAccountDays(
  env: unknown,
  hotkey: string,
  query: ChainCoreAccountDaysQuery,
  network: ChainNetworkId = "mainnet",
): Promise<ChainCoreAccountDays | undefined> {
  const store = chainViewsStore(env);
  if (!store) return undefined;
  const core = chainCoreNetwork(network);
  const [window] = await store.query<{
    floor?: unknown;
    keyed?: unknown;
    floor_day?: unknown;
    head_day?: unknown;
  }>(
    "SELECT c.complete_from AS floor, " +
      "NOT EXISTS (SELECT FROM chain.account_event_fill f WHERE f.network_id = c.network_id " +
      "AND f.pending_through >= f.first_block) AS keyed, " +
      "(SELECT (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date::text FROM chain.blocks b " +
      "WHERE b.network_id = c.network_id AND b.block_number = c.complete_from) AS floor_day, " +
      "(SELECT (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date::text FROM chain.blocks b " +
      "WHERE b.network_id = c.network_id AND b.block_number = c.complete_through) AS head_day " +
      "FROM chain.coverage c WHERE c.network_id = ? AND c.family = 'account_events'",
    [core],
  );
  const floor = safeBlockNumber(window?.floor);
  if (
    floor === null ||
    window?.keyed !== true ||
    typeof window.floor_day !== "string" ||
    typeof window.head_day !== "string"
  )
    return undefined;
  // The floor's own day is whole only at genesis: blocks of it lie below.
  const firstWhole = floor === 0 ? window.floor_day : nextDay(window.floor_day);
  const startDay = dayOf(query.startMs);
  const endDay =
    query.endMs === undefined ? window.head_day : dayOf(query.endMs);
  const low = startDay > firstWhole ? startDay : firstWhole;
  const high = endDay < window.head_day ? endDay : window.head_day;
  // From genesis nothing lies below the window, so every request is whole.
  const whole = floor === 0 || startDay >= firstWhole;
  if (low > high)
    return {
      rows: [],
      olderThanMs: whole ? null : dayStart(firstWhole),
    };
  const rows = await store.query<{
    day: unknown;
    netuid: unknown;
    event_count: unknown;
    first_block: unknown;
    last_block: unknown;
    event_kinds: unknown;
  }>(
    "SELECT d.day::text AS day, d.netuid, d.events AS event_count, d.first_block, d.last_block, " +
      "(SELECT string_agg(DISTINCT k.name, ',' ORDER BY k.name) FROM chain.event_kinds k " +
      "WHERE k.kind = ANY(d.kinds)) AS event_kinds " +
      "FROM chain.account_event_days d WHERE d.network_id = ? " +
      "AND d.hotkey = (SELECT account FROM chain.accounts WHERE ss58 = ?) " +
      "AND d.day >= ?::date AND d.day <= ?::date" +
      (query.netuid === undefined ? "" : " AND d.netuid = ?") +
      " ORDER BY d.day DESC, d.netuid DESC LIMIT ?",
    [
      core,
      hotkey,
      low,
      high,
      ...(query.netuid === undefined ? [] : [query.netuid]),
      query.need,
    ],
  );
  const groups = rows.map((row) => ({
    day: String(row.day),
    netuid: Number(row.netuid),
    event_count: Number(row.event_count),
    first_block: Number(row.first_block),
    last_block: Number(row.last_block),
    // Never empty: a group exists because at least one event of a kind did.
    event_kinds: String(row.event_kinds),
  }));
  return {
    rows: groups,
    olderThanMs:
      whole || groups.length >= query.need ? null : dayStart(firstWhole),
  };
}

/**
 * The core's own time for one block -- the time the feed stamps a row in it
 * with (its observed_at), as an ISO instant -- or null when no core is bound,
 * the core holds no such block, or the read fails. The history route's
 * freshness (a mainnet route): its newest group's last block, dated as the
 * event feed dates its newest row.
 */
export async function loadChainCoreBlockTime(
  env: unknown,
  block: number,
): Promise<string | null> {
  const store = chainViewsStore(env);
  if (!store) return null;
  try {
    const [row] = await store.query<{ at?: unknown }>(
      "SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS at " +
        "FROM chain.blocks b WHERE b.network_id = ? AND b.block_number = ?",
      [chainCoreNetwork("mainnet"), block],
    );
    // No row reads as NaN and a null time as 0: neither is a time.
    const ms = Number(row?.at);
    return ms > 0 ? new Date(ms).toISOString() : null;
  } catch {
    // A stamp the core cannot read this time is no stamp, never a failed page.
    return null;
  }
}
