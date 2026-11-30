// An account's timeline from the chain core (ADR 0029 phase 1b).
//
// Every account feed -- an account's events, transfers, registrations, stake
// moves, its counterparties and its activity summary -- reads the retained
// copy's indexed segments first (src/indexed-account-feeds.ts). On the native
// deployment that copy selects nothing, so every one of those routes answered
// 503 history_unavailable (measured 2026-11-28), while the chain core held the
// account index whole for the window it has written.
//
// This is the read the block routes gained in #13301, for the account index:
// the chain core's own coverage record (`chain.coverage`, family
// `account_events`) is the boundary, and nothing is routed past it into a gap.
//
// - A page of the newest rows is answered when the core fills it inside its
//   window: those rows are the account's newest whatever lies below the floor.
// - A page the window cannot fill is answered whole when the request itself
//   starts inside the window, by block or by time. One reaching below the floor
//   is answered with the rows the window holds and recorded
//   (src/chain-core-window.ts), so the response is labelled degraded rather
//   than claiming there is nothing older, which the core cannot know. Declining
//   it instead answered 503 for every account whose history reaches past the
//   window: the explorer's account page, its events, extrinsics and transfers.
// - An aggregate (counterparties, an activity fold) reads every matching row,
//   so it is answered only for a request wholly inside the window, by block or
//   by time, and only when the rows fit the aggregate's bound.
//
// A read that declines returns undefined, which the caller turns into
// history_unavailable: the honest answer for an aggregate the window cannot
// hold whole, or a request wholly below the floor.
//
// The core is asked FIRST (src/indexed-account-feeds.ts), in its complete
// mode: a page it fills, or a request inside its window, is answered from it
// alone and the archive is never opened. Only what reaches below its floor
// goes to the archive, which then reads just the blocks below that floor
// (src/archive-account-feeds.ts), so a block both hold is always the core's.
// Measured 2026-11-30 before this: an account's events for 9,440,000 to
// 9,460,000, all inside the core's window, took 6.5 s and 128 archive reads.
import type { ChainNetworkId } from "./chain-network.ts";
import {
  CHAIN_CORE_DETAIL,
  chainCoreNetwork,
  chainViewsStore,
} from "./chain-core-read.ts";
import { ACCOUNT_EVENTS_COLUMNS } from "../generated/lakehouse/types.ts";
import { AccountEventsRowSchema } from "../schemas-src/lakehouse.ts";
import { feedOrder } from "./history-feed-tree.ts";
import {
  hotAccountPredicate,
  hotHistoryNumbers,
} from "./history-feed-hot-bridge.ts";
import type {
  AccountFeedSelector,
  IndexedAccountFeedEntry,
} from "./history-account-feed.ts";
import type { AccountFeedGroup } from "./history-account-feed-groups.ts";
import { safeBlockNumber } from "./history-readers.ts";
import { recordChainCoreWindowAnswer } from "./chain-core-window.ts";
import { numberOrNull } from "./read-store.ts";

/** The most rows an aggregate reads whole from the core. One more is the
 * sentinel that says the fold would not have been whole. */
export const CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS = 50_000;
/** The most (kind, subnet) groups a total holds, the fold's own bound
 * (src/history-account-feed-groups.ts). */
const CHAIN_CORE_ACCOUNT_GROUPS = 4096;

/** The core's handle, its name for the network, and the block range its
 * account index holds whole; null when no core is bound or it holds none. */
async function accountWindow(env: unknown, network: ChainNetworkId) {
  const store = chainViewsStore(env);
  if (!store) return null;
  const core = chainCoreNetwork(network);
  const [coverage] = await store.query<{ floor?: unknown; head?: unknown }>(
    CHAIN_CORE_DETAIL.accountEventsCoverage,
    [core],
  );
  const floor = safeBlockNumber(coverage?.floor);
  const head = safeBlockNumber(coverage?.head);
  if (floor === null || head === null || floor > head) return null;
  return { store, core, floor, head };
}

/** The lowest block the core's account index holds whole, or null: below it
 * an account's history is the archive's, at and above it the core's. */
export async function chainCoreAccountFloor(
  env: unknown,
  network: ChainNetworkId,
): Promise<number | null> {
  return (await accountWindow(env, network))?.floor ?? null;
}

/** Every numeric column of the row, which PostgreSQL may hand back as text. */
const NUMERIC_COLUMNS = [
  "block_number",
  "event_index",
  "extrinsic_index",
  "netuid",
  "uid",
  "amount_tao",
  "alpha_amount",
  "observed_at",
] as const;

/** A row of `chain.account_event_rows` as the driver returns it: every column
 * the retained table has, numbers possibly as text until `entry` parses them. */
type ChainCoreAccountEventRecord = {
  [Column in (typeof ACCOUNT_EVENTS_COLUMNS)[number]]: unknown;
};

/** The same feed token the hot tail mints (src/indexed-account-feeds.ts), so
 * the merge orders a core row exactly where a retained one would sit. */
function entry(record: ChainCoreAccountEventRecord): IndexedAccountFeedEntry {
  const row = AccountEventsRowSchema.required().parse(
    hotHistoryNumbers(record, NUMERIC_COLUMNS),
  );
  if (
    row.observed_at === null ||
    row.block_number === null ||
    row.event_index === null
  )
    throw new Error("Chain core account row lacks its feed order");
  return {
    token:
      "0".repeat(64) +
      feedOrder(row.observed_at, row.block_number, row.event_index) +
      "0".repeat(72),
    row,
  };
}

/**
 * Whether every selector starts inside the window: at or above the floor by
 * block, or at or after the floor block's own time by `observedStart` (a
 * windowed aggregate's cutoff, which names no block). The floor's time is read
 * only when some selector needs it.
 */
async function insideWindow(
  store: NonNullable<ReturnType<typeof chainViewsStore>>,
  core: string,
  selectors: readonly AccountFeedSelector[],
  floor: number,
): Promise<boolean> {
  const byBlock = (selector: AccountFeedSelector) =>
    (selector.blockStart ?? 0) >= floor;
  const pending = selectors.filter((selector) => !byBlock(selector));
  if (pending.length === 0) return true;
  if (pending.some((selector) => selector.observedStart == null)) return false;
  const [row] = await store.query<{ floor_ms?: unknown }>(
    CHAIN_CORE_DETAIL.accountEventsFloor,
    [core],
  );
  const floorMs = Number(row?.floor_ms);
  return (
    Number.isFinite(floorMs) &&
    pending.every((selector) => (selector.observedStart as number) >= floorMs)
  );
}

/**
 * The account feed from the chain core's window, or undefined when the core
 * is absent, holds no whole window, or cannot answer this request completely.
 *
 * `pageSize` is the rows the page needs (its limit plus its offset); an
 * aggregate passes none and reads the whole selection. `complete` declines
 * the short page of a request reaching below the floor instead of answering
 * it labelled, so the caller can read the rest from the archive.
 */
export async function loadChainCoreAccountFeed<T>(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  aggregate: boolean,
  consume: (streams: AsyncGenerator<IndexedAccountFeedEntry>[]) => Promise<T>,
  pageSize?: number,
  complete = false,
): Promise<T | undefined> {
  const window = await accountWindow(env, network);
  if (!window) return undefined;
  const { store, core, floor, head } = window;
  const requestedEnd = Math.min(
    head,
    Math.max(...selectors.map((selector) => selector.blockEnd ?? head)),
  );
  // Wholly below what the core holds: the retained owner's, and it cannot answer.
  if (requestedEnd < floor) return undefined;
  const whole = await insideWindow(store, core, selectors, floor);
  if (aggregate && !whole) return undefined;
  const limit = aggregate
    ? CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS
    : (pageSize ?? CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS);
  const predicate = hotAccountPredicate(selectors);
  const rows = await store.query<ChainCoreAccountEventRecord>(
    `SELECT ${ACCOUNT_EVENTS_COLUMNS.join(", ")} FROM chain.account_event_rows ` +
      "WHERE network_id = ? AND block_number >= ? AND block_number <= ? " +
      `AND (${predicate.text}) ` +
      "ORDER BY observed_at DESC, block_number DESC, event_index DESC LIMIT ?",
    [
      core,
      floor,
      requestedEnd,
      ...predicate.values,
      aggregate ? limit + 1 : limit,
    ],
  );
  if (aggregate && rows.length > limit) return undefined;
  // A short page for a request reaching below the floor: the newest rows the
  // window holds, labelled, never presented as the account's whole history --
  // or, asked for a complete answer, none.
  if (!aggregate && rows.length < limit && !whole) {
    if (complete) return undefined;
    recordChainCoreWindowAnswer();
  }
  const entries = rows.map((record) => entry({ ...record }));
  return consume([
    (async function* () {
      yield* entries;
    })(),
  ]);
}

/**
 * The core's rows above `above`, the newest block the archive's account index
 * holds (src/archive-account-feeds.ts), through the request's end: newest
 * first, as many as a page needs, or every one for an aggregate. Undefined
 * when the core does not reach down to `above + 1`, so a block between the
 * two would go unread, or when an aggregate's rows exceed its bound.
 */
export async function loadChainCoreAccountTail(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  above: number,
  aggregate: boolean,
  pageSize?: number,
): Promise<IndexedAccountFeedEntry[] | undefined> {
  const window = await accountWindow(env, network);
  if (!window || window.floor > above + 1) return undefined;
  const { store, core, head } = window;
  const requestedEnd = Math.min(
    head,
    Math.max(...selectors.map((selector) => selector.blockEnd ?? head)),
  );
  if (requestedEnd <= above) return [];
  const limit = aggregate
    ? CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS
    : (pageSize ?? CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS);
  const predicate = hotAccountPredicate(selectors);
  const rows = await store.query<ChainCoreAccountEventRecord>(
    `SELECT ${ACCOUNT_EVENTS_COLUMNS.join(", ")} FROM chain.account_event_rows ` +
      "WHERE network_id = ? AND block_number > ? AND block_number <= ? " +
      `AND (${predicate.text}) ` +
      "ORDER BY observed_at DESC, block_number DESC, event_index DESC LIMIT ?",
    [
      core,
      above,
      requestedEnd,
      ...predicate.values,
      aggregate ? limit + 1 : limit,
    ],
  );
  if (aggregate && rows.length > limit) return undefined;
  return rows.map((record) => entry({ ...record }));
}

/**
 * The core's (kind, subnet) totals above `above`, through its head: the
 * account summary's fold (src/history-account-feed-groups.ts) as one grouped
 * read, so no row bound applies however busy the account. Undefined when the
 * core does not reach down to `above + 1`, or the groups exceed the fold's
 * own bound.
 */
export async function loadChainCoreAccountTotals(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  above: number,
): Promise<AccountFeedGroup[] | undefined> {
  const window = await accountWindow(env, network);
  if (!window || window.floor > above + 1) return undefined;
  const { store, core, head } = window;
  if (head <= above) return [];
  const predicate = hotAccountPredicate(selectors);
  const rows = await store.query<Record<string, unknown>>(
    "SELECT event_kind, netuid, COUNT(*)::integer AS event_count, " +
      "SUM(amount_tao::numeric)::text AS total_tao, " +
      "SUM(alpha_amount::numeric)::text AS total_alpha, " +
      "MIN(block_number) AS first_block, MAX(block_number) AS last_block, " +
      "MIN(observed_at) AS first_observed, MAX(observed_at) AS last_observed " +
      "FROM chain.account_event_rows " +
      "WHERE network_id = ? AND block_number > ? AND block_number <= ? " +
      `AND (${predicate.text}) GROUP BY event_kind, netuid LIMIT ?`,
    [core, above, head, ...predicate.values, CHAIN_CORE_ACCOUNT_GROUPS + 1],
  );
  if (rows.length > CHAIN_CORE_ACCOUNT_GROUPS) return undefined;
  return rows.map((row) => ({
    event_kind: typeof row.event_kind === "string" ? row.event_kind : null,
    netuid: numberOrNull(row.netuid),
    event_count: Number(row.event_count),
    total_tao: numberOrNull(row.total_tao),
    total_alpha: numberOrNull(row.total_alpha),
    first_block: Number(row.first_block),
    last_block: Number(row.last_block),
    first_observed: Number(row.first_observed),
    last_observed: Number(row.last_observed),
  }));
}
