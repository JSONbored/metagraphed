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
import { safeBlockNumber } from "./history-readers.ts";
import { recordChainCoreWindowAnswer } from "./chain-core-window.ts";

/** The most rows an aggregate reads whole from the core. One more is the
 * sentinel that says the fold would not have been whole. */
export const CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS = 50_000;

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
 * aggregate passes none and reads the whole selection.
 */
export async function loadChainCoreAccountFeed<T>(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  aggregate: boolean,
  consume: (streams: AsyncGenerator<IndexedAccountFeedEntry>[]) => Promise<T>,
  pageSize?: number,
): Promise<T | undefined> {
  const store = chainViewsStore(env);
  if (!store) return undefined;
  const core = chainCoreNetwork(network);
  const [coverage] = await store.query<{ floor?: unknown; head?: unknown }>(
    CHAIN_CORE_DETAIL.accountEventsCoverage,
    [core],
  );
  const floor = safeBlockNumber(coverage?.floor);
  const head = safeBlockNumber(coverage?.head);
  if (floor === null || head === null || floor > head) return undefined;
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
  // window holds, labelled, never presented as the account's whole history.
  if (!aggregate && rows.length < limit && !whole)
    recordChainCoreWindowAnswer();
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
  const store = chainViewsStore(env);
  if (!store) return undefined;
  const core = chainCoreNetwork(network);
  const [coverage] = await store.query<{ floor?: unknown; head?: unknown }>(
    CHAIN_CORE_DETAIL.accountEventsCoverage,
    [core],
  );
  const floor = safeBlockNumber(coverage?.floor);
  const head = safeBlockNumber(coverage?.head);
  if (floor === null || head === null || floor > above + 1) return undefined;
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
