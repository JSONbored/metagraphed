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
//   by time, and only when the rows fit the aggregate's bound. An account's
//   (kind, subnet) groups -- its summary and its windowed footprints -- sum
//   the day rollup instead (migration 0093), so no bound on its rows applies,
//   and still only for a request wholly inside the window.
//
// A read that declines returns undefined, which the caller turns into
// history_unavailable: the honest answer for an aggregate the window cannot
// hold whole, or a request wholly below the floor.
//
// The core is asked FIRST (src/indexed-account-feeds.ts), in its complete
// mode: a page it fills, or a request inside its window, is answered from it
// alone. Only what reaches below its floor goes to the indexed segments, so a
// block both hold is always the core's. With the core's coverage at genesis,
// every account read is the core's.
import type { ChainNetworkId } from "./chain-network.ts";
import {
  CHAIN_CORE_DETAIL,
  chainCoreNetwork,
  chainViewsStore,
} from "./chain-core-read.ts";
import {
  ACCOUNT_EVENTS_COLUMNS,
  type AccountEventsRow,
} from "../generated/lakehouse/types.ts";
import { AccountEventsRowSchema } from "../schemas-src/lakehouse.ts";
import { feedOrder } from "./history-feed-tree.ts";
import { hotHistoryNumbers } from "./history-feed-hot-bridge.ts";
import type {
  AccountFeedSelector,
  IndexedAccountFeedEntry,
} from "./history-account-feed.ts";
import type { AccountFeedGroup } from "./history-account-feed-groups.ts";
import { safeBlockNumber } from "./history-readers.ts";
import { recordChainCoreWindowAnswer } from "./chain-core-window.ts";
import {
  readChainCoreAccountRows,
  type SpanRow,
} from "./chain-core-account-spans.ts";
import {
  readAccountRollupGroups,
  type AccountRollupRequest,
  type AccountRollupSide,
} from "./chain-core-account-rollups.ts";

/** The most rows an aggregate reads whole from the core. One more is the
 * sentinel that says the fold would not have been whole. An aggregate the
 * day rollup answers (migration 0093) reads no such rows, and has no bound
 * but the fold's groups. */
export const CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS = 50_000;

/** The core's handle, its name for the network, and the block range its
 * account index holds whole; null when no core is bound or it holds none. */
async function accountWindow(env: unknown, network: ChainNetworkId) {
  const store = chainViewsStore(env);
  if (!store) return null;
  const core = chainCoreNetwork(network);
  const [coverage] = await store.query<{
    floor?: unknown;
    head?: unknown;
    keyed?: unknown;
  }>(CHAIN_CORE_DETAIL.accountEventsCoverage, [core]);
  const floor = safeBlockNumber(coverage?.floor);
  const head = safeBlockNumber(coverage?.head);
  if (floor === null || head === null || floor > head) return null;
  return { store, core, floor, head, keyed: coverage?.keyed === true };
}

/**
 * The selectors' rows in blocks `from` to `through`, newest first, at most
 * `limit`, from the base table (src/chain-core-account-spans.ts). One named
 * account's side reads through its own spans (migration 0068) once the keys
 * hold the whole window, so a sparse account costs its rows and never the
 * window; anything else, or an aggregate over an account busy across the
 * window, is one ordered walk of its block range, its kind and account by id
 * and its time window as blocks.
 */
async function readAccountRows(
  window: NonNullable<Awaited<ReturnType<typeof accountWindow>>>,
  selectors: readonly AccountFeedSelector[],
  from: number,
  through: number,
  limit: number,
  aggregate: boolean,
): Promise<ChainCoreAccountEventRecord[]> {
  const { store, core, keyed } = window;
  return readChainCoreAccountRows(
    store,
    core,
    selectors,
    from,
    through,
    limit,
    aggregate,
    keyed,
  );
}

/** The block range the core's account index holds whole, or null: below its
 * floor an account's history is the indexed segments', from it up the core's. */
export async function chainCoreAccountWindow(
  env: unknown,
  network: ChainNetworkId,
): Promise<{ floor: number; head: number } | null> {
  const window = await accountWindow(env, network);
  return window && { floor: window.floor, head: window.head };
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
export type ChainCoreAccountEventRecord = {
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

/** A rendered row of the core's account index (spanRowsQuery's), typed and
 * checked as every feed row is: the subnet summary's recent events
 * (src/chain-core-subnet-event-summary.ts). */
export function chainCoreAccountEventRow(record: SpanRow): AccountEventsRow {
  return entry({ ...record }).row;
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

/** What the core read for a feed: its rows, and whether they are a short
 * page of a request reaching below the floor (`partial`), which only a
 * labelled answer may serve. */
export interface ChainCoreAccountFeedRead {
  rows: ChainCoreAccountEventRecord[];
  partial: boolean;
}

/**
 * The core's rows for a feed, read once, or undefined when the core is
 * absent, holds no whole window, or cannot answer this request in any mode:
 * a request wholly below its floor, an aggregate reaching below it, or one
 * whose rows exceed the aggregate's bound.
 *
 * `pageSize` is the rows the page needs (its limit plus its offset); an
 * aggregate passes none and reads the whole selection.
 */
export async function readChainCoreAccountFeed(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  aggregate: boolean,
  pageSize?: number,
): Promise<ChainCoreAccountFeedRead | undefined> {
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
  const rows = await readAccountRows(
    window,
    selectors,
    floor,
    requestedEnd,
    aggregate ? limit + 1 : limit,
    aggregate,
  );
  if (aggregate && rows.length > limit) return undefined;
  return { rows, partial: !aggregate && rows.length < limit && !whole };
}

/**
 * A read's answer. A short page for a request reaching below the floor is the
 * newest rows the window holds, labelled, never presented as the account's
 * whole history -- or, asked for a `complete` answer, none, so the caller can
 * read the rest from the indexed segments and come back to this same read,
 * rather than read the core twice.
 */
export function answerChainCoreAccountFeed<T>(
  read: ChainCoreAccountFeedRead | undefined,
  consume: (streams: AsyncGenerator<IndexedAccountFeedEntry>[]) => Promise<T>,
  complete: boolean,
): Promise<T> | undefined {
  if (!read) return undefined;
  if (read.partial) {
    if (complete) return undefined;
    recordChainCoreWindowAnswer();
  }
  const entries = read.rows.map((record) => entry({ ...record }));
  return consume([
    (async function* () {
      yield* entries;
    })(),
  ]);
}

/**
 * The account feed from the chain core's window, or undefined when the core
 * is absent, holds no whole window, or cannot answer this request completely.
 * `complete` declines the short page of a request reaching below the floor
 * instead of answering it labelled.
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
  return answerChainCoreAccountFeed(
    await readChainCoreAccountFeed(
      env,
      selectors,
      network,
      aggregate,
      pageSize,
    ),
    consume,
    complete,
  );
}

/** A failed rollup read, logged: the caller reads as it did before. */
function rollupDeclined(error: unknown): undefined {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(
    JSON.stringify({
      event: "chain-core-account-rollup",
      ok: false,
      reason: reason.slice(0, 300),
    }),
  );
  return undefined;
}

/**
 * What a windowed fold asks of the rollup: one account's sides crossed with
 * its kinds (every side with every kind, each once), all from one start time
 * or none, with no other bound. Null for any other selection, which the rows
 * answer as before.
 */
function rollupRequest(
  selectors: readonly AccountFeedSelector[],
): Omit<AccountRollupRequest, "low" | "head"> | null {
  const [first] = selectors;
  if (!first) return null;
  const sides = new Set<AccountRollupSide>();
  const kinds = new Set<string | null>();
  const pairs = new Set<string>();
  for (const selector of selectors) {
    const { side, account, kind, observedStart, ...rest } = selector;
    if (
      (side !== "hotkey" && side !== "coldkey") ||
      account !== first.account ||
      observedStart !== first.observedStart ||
      Object.values(rest).some((value) => value != null)
    )
      return null;
    sides.add(side);
    kinds.add(kind ?? null);
    pairs.add(JSON.stringify([side, kind ?? null]));
  }
  if (
    pairs.size !== selectors.length ||
    pairs.size !== sides.size * kinds.size ||
    (kinds.has(null) && kinds.size > 1)
  )
    return null;
  return {
    account: first.account,
    sides,
    kinds: kinds.has(null) ? null : [...kinds].map(String),
    observedStart: first.observedStart,
  };
}

/**
 * An account's (kind, subnet) groups over a request wholly inside the core's
 * window -- a windowed footprint's (stake flow, stake moves, registrations,
 * serving, prometheus) or a summary's above its fold -- from the day rollup
 * (migration 0093), whatever the account's rows. Undefined wherever the rows'
 * fold (loadChainCoreAccountFeed with `aggregate`) would not answer whole, for
 * selections the rollup does not hold, while its fill has blocks of the
 * window still to fold, and on a failed read: the caller then folds the rows
 * as before.
 */
export async function loadChainCoreAccountGroups(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  registration?: { netuid: number; blockStart: number },
): Promise<AccountFeedGroup[] | undefined> {
  const request = rollupRequest(selectors);
  if (!request) return undefined;
  try {
    const window = await accountWindow(env, network);
    if (!window) return undefined;
    const { store, core, floor, head } = window;
    // The registration can start halfway through a UTC day. Let the
    // existing edge-day query apply both the block and the time cutoff.
    // A registration ahead of the indexed head has no measured window.
    const start = registration?.blockStart ?? 0;
    if (start > head) return undefined;
    if (start < floor && !(await insideWindow(store, core, selectors, floor)))
      return undefined;
    const groups = await readAccountRollupGroups(store, core, {
      ...request,
      low: Math.max(floor, start),
      head,
    });
    // The rollup already groups each subnet separately.
    return registration
      ? groups?.filter((row) => row.netuid === registration.netuid)
      : groups;
  } catch (error) {
    return rollupDeclined(error);
  }
}
