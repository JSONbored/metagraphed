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
//   the day rollup instead (migration 0076), so no bound on its rows applies,
//   and still only for a request wholly inside the window.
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
  CHAIN_CORE_ACCOUNT_ID,
  CHAIN_CORE_DETAIL,
  chainCoreNetwork,
  chainViewsStore,
} from "./chain-core-read.ts";
import { ACCOUNT_EVENTS_COLUMNS } from "../generated/lakehouse/types.ts";
import { AccountEventsRowSchema } from "../schemas-src/lakehouse.ts";
import { feedOrder } from "./history-feed-tree.ts";
import {
  feedRangeClauses,
  hotHistoryNumbers,
} from "./history-feed-hot-bridge.ts";
import type {
  AccountFeedSelector,
  IndexedAccountFeedEntry,
} from "./history-account-feed.ts";
import type { AccountFeedGroup } from "./history-account-feed-groups.ts";
import { safeBlockNumber } from "./history-readers.ts";
import { recordChainCoreWindowAnswer } from "./chain-core-window.ts";
import {
  readAccountRowsThroughSpans,
  spanSelectors,
} from "./chain-core-account-spans.ts";
import {
  accountGroup,
  CHAIN_CORE_ACCOUNT_GROUPS,
  readAccountRollupGroups,
  type AccountGroupRow,
  type AccountRollupRequest,
  type AccountRollupSide,
} from "./chain-core-account-rollups.ts";

/** The most rows an aggregate reads whole from the core. One more is the
 * sentinel that says the fold would not have been whole. An aggregate the
 * day rollup answers (migration 0076) reads no such rows, and has no bound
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
 * `limit`. One named account's side each reads through its own spans
 * (migration 0068) once the keys hold the whole window, so a sparse account
 * costs its rows and never the window; anything else, or an aggregate over
 * an account busy across the window, is one ordered walk of each selector.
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
  const spans = keyed ? spanSelectors(selectors) : null;
  if (spans) {
    const rows = await readAccountRowsThroughSpans(
      store,
      core,
      spans,
      from,
      through,
      limit,
      aggregate,
    );
    if (rows !== undefined) return rows;
  }
  const read = accountRowsQuery(selectors, core, from, through, limit);
  return store.query<ChainCoreAccountEventRecord>(read.text, read.values);
}

/** The block range the core's account index holds whole, or null: below its
 * floor an account's history is the archive's, from it up the core's. */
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

/** An account's id, from its address (src/chain-core-read.ts). */
const ACCOUNT_ID = CHAIN_CORE_ACCOUNT_ID;

/**
 * One selector's predicate over `chain.account_event_rows`, its account named
 * by id so the read walks that side's (account, block) index. A predicate on
 * the rendered address (`hotkey = ?`) is a join output no index answers: an
 * account with no rows in a 20,000-block range took 1.6 to 3.2 s to say so
 * (measured 2026-11-30), every account's rows in the range being read.
 */
function selectorPredicate(selector: AccountFeedSelector) {
  const { clauses, values } = feedRangeClauses(selector);
  const other = selector.side === "hotkey" ? "coldkey" : "hotkey";
  for (const [clause, value] of [
    [
      `${selector.side}_account = ${ACCOUNT_ID}`,
      selector.side === "all" ? null : selector.account,
    ],
    [`${other}_account = ${ACCOUNT_ID}`, selector.counterparty],
    ["event_kind = ?", selector.kind],
    ["netuid = ?", selector.netuid],
  ] as const) {
    if (value == null) continue;
    clauses.push(clause);
    values.push(value);
  }
  if (selector.cursor) {
    clauses.push("(observed_at, block_number, event_index) < (?, ?, ?)");
    values.push(...selector.cursor);
  }
  return { text: clauses.join(" AND "), values };
}

/**
 * The selectors' rows in blocks `from` to `through`, newest first, at most
 * `limit`: each selector's own newest `limit` through its index, then merged.
 * The feed's time order is the block's (0059), so newest by block is newest
 * by time.
 */
function accountRowsQuery(
  selectors: readonly AccountFeedSelector[],
  core: string,
  from: number,
  through: number,
  limit: number,
) {
  const columns = ACCOUNT_EVENTS_COLUMNS.join(", ");
  const parts = selectors.map(selectorPredicate);
  return {
    text:
      `SELECT ${columns} FROM (` +
      parts
        .map(
          (part) =>
            `(SELECT ${columns} FROM chain.account_event_rows ` +
            "WHERE network_id = ? AND block_number >= ? AND block_number <= ? " +
            `AND ${part.text} ` +
            "ORDER BY block_number DESC, event_index DESC LIMIT ?)",
        )
        .join(" UNION ") +
      ") selected ORDER BY observed_at DESC, block_number DESC, event_index DESC LIMIT ?",
    values: [
      ...parts.flatMap((part) => [core, from, through, ...part.values, limit]),
      limit,
    ],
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
  const rows = await readAccountRows(
    window,
    selectors,
    floor,
    requestedEnd,
    aggregate ? limit + 1 : limit,
    aggregate,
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
  const { head } = window;
  const requestedEnd = Math.min(
    head,
    Math.max(...selectors.map((selector) => selector.blockEnd ?? head)),
  );
  if (requestedEnd <= above) return [];
  const limit = aggregate
    ? CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS
    : (pageSize ?? CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS);
  const rows = await readAccountRows(
    window,
    selectors,
    above + 1,
    requestedEnd,
    aggregate ? limit + 1 : limit,
    aggregate,
  );
  if (aggregate && rows.length > limit) return undefined;
  return rows.map((record) => entry({ ...record }));
}

/** The selectors a total reads: sides of one account, with no other bound. */
function accountSides(
  selectors: readonly AccountFeedSelector[],
): { column: "hotkey" | "coldkey"; account: string }[] | null {
  const sides = [];
  for (const selector of selectors) {
    const { side, account, ...rest } = selector;
    if (
      (side !== "hotkey" && side !== "coldkey") ||
      Object.values(rest).some((value) => value != null)
    )
      return null;
    sides.push({ column: side, account });
  }
  return sides;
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

/** The rollup's answer, or undefined when it has none or its read failed. */
async function rollupGroups(
  store: NonNullable<ReturnType<typeof chainViewsStore>>,
  core: string,
  request: AccountRollupRequest,
): Promise<AccountFeedGroup[] | undefined> {
  try {
    return await readAccountRollupGroups(store, core, request);
  } catch (error) {
    return rollupDeclined(error);
  }
}

/**
 * The core's (kind, subnet) totals above `above`, through its head: the
 * account summary's fold (src/history-account-feed-groups.ts).
 *
 * From the day rollup (migration 0076) once its fill has folded every block
 * above `above`, whatever the account's rows
 * (src/chain-core-account-rollups.ts).
 * Until then, or for selectors naming more than one account, as one grouped
 * read of the base table, its account named by id on each side's index, the
 * view's renderings (the kind's name, the TAO text, the block's time) applied
 * once a group rather than once a row. Bounded like any aggregate it reads:
 * at most CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS rows enter the grouping, and one
 * more declines, so no caller can make it scan an account's whole history.
 * Undefined for selectors other than one account's sides, when the core does
 * not reach down to `above + 1`, or when the rows or groups exceed their
 * bounds.
 */
export async function loadChainCoreAccountTotals(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  above: number,
): Promise<AccountFeedGroup[] | undefined> {
  const sides = accountSides(selectors);
  if (!sides?.length) return undefined;
  const window = await accountWindow(env, network);
  if (!window || window.floor > above + 1) return undefined;
  const { store, core, head } = window;
  if (head <= above) return [];
  const accounts = new Set(sides.map(({ account }) => account));
  if (accounts.size === 1) {
    const rolled = await rollupGroups(store, core, {
      account: sides[0]!.account,
      sides: new Set(sides.map(({ column }) => column)),
      kinds: null,
      low: above + 1,
      head,
    });
    if (rolled) return rolled;
  }
  const rows = await store.query<AccountGroupRow>(
    "SELECT t.event_kind, t.netuid, t.event_count, t.total_tao, t.total_alpha, " +
      "t.first_block, t.last_block, " +
      "chain.epoch_ms(COALESCE(f.produced_at, f.observed_at)) AS first_observed, " +
      "chain.epoch_ms(COALESCE(l.produced_at, l.observed_at)) AS last_observed " +
      "FROM (SELECT k.name AS event_kind, g.netuid, SUM(g.n)::integer AS event_count, " +
      "(SUM(g.tao) / 1000000000)::text AS total_tao, " +
      "(SUM(g.alpha) / 1000000000)::text AS total_alpha, " +
      "MIN(g.first_block) AS first_block, MAX(g.last_block) AS last_block " +
      "FROM (SELECT kind, netuid, COUNT(*) AS n, SUM(amount_rao) AS tao, SUM(alpha_rao) AS alpha, " +
      "MIN(block_number) AS first_block, MAX(block_number) AS last_block " +
      "FROM (SELECT kind, netuid, amount_rao, alpha_rao, block_number FROM chain.account_events " +
      "WHERE network_id = ? AND block_number > ? AND block_number <= ? AND (" +
      sides.map(({ column }) => `${column} = ${ACCOUNT_ID}`).join(" OR ") +
      ") LIMIT ?) e GROUP BY kind, netuid) g " +
      "JOIN chain.event_kinds k ON k.kind = g.kind GROUP BY k.name, g.netuid) t " +
      "JOIN chain.blocks f ON f.network_id = ? AND f.block_number = t.first_block " +
      "JOIN chain.blocks l ON l.network_id = ? AND l.block_number = t.last_block LIMIT ?",
    [
      core,
      above,
      head,
      ...sides.map(({ account }) => account),
      CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS + 1,
      core,
      core,
      CHAIN_CORE_ACCOUNT_GROUPS + 1,
    ],
  );
  if (
    rows.length > CHAIN_CORE_ACCOUNT_GROUPS ||
    rows.reduce((sum, row) => sum + Number(row.event_count), 0) >
      CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS
  )
    return undefined;
  return rows.map(accountGroup);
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
 * (migration 0076), whatever the account's rows. Undefined wherever the rows'
 * fold (loadChainCoreAccountFeed with `aggregate`) would not answer whole, for
 * selections the rollup does not hold, while its fill has blocks of the
 * window still to fold, and on a failed read: the caller then folds the rows
 * as before.
 */
export async function loadChainCoreAccountGroups(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
): Promise<AccountFeedGroup[] | undefined> {
  const request = rollupRequest(selectors);
  if (!request) return undefined;
  try {
    const window = await accountWindow(env, network);
    if (!window) return undefined;
    const { store, core, floor, head } = window;
    if (!(await insideWindow(store, core, selectors, floor))) return undefined;
    return await readAccountRollupGroups(store, core, {
      ...request,
      low: floor,
      head,
    });
  } catch (error) {
    return rollupDeclined(error);
  }
}
