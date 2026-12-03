// A validator's nominators from the chain core's stake spans (migration
// 0110).
//
// /validators/{hotkey}/nominators folds a window's StakeAdded and
// StakeRemoved events of one hotkey by their coldkey
// (src/validator-nominators-indexed.ts). Read from the account index, that is
// every one of the hotkey's stake rows rendered, at most 50,000 of them: a
// busy validator holds more in its 30-day window, so the route read and
// rendered 50,001 rows and answered 503 history_unavailable (3.6 to 5.2 s,
// 2026-12-03). chain.stake_nominator_spans keeps each (hotkey, span, coldkey,
// kind)'s events, rao and newest block per 1,000-block span, so a window is
// its whole spans plus the blocks outside them at each end (at most 999 at
// each), read from the account index with constant bounds and the same fold.
// The nominators are grouped, counted and ranked in SQL on ids, and only the
// page's coldkeys are rendered as addresses.
//
// THE SAME ANSWER. The window's blocks are the ones the rows' read takes
// (chainCoreSelectorBlocks, src/chain-core-account-spans.ts): from the first
// block at or after the cutoff through the core's head. A group's TAO is its
// rao summed exactly and read as TAO once, where the fold sums each row's TAO
// as a float: the two agree to the float's last place or better. A group's
// newest reading is its last block's time (block times only rise), and the
// ranking keeps every tie at the page's edge before ordering it by address
// as the fold does (a NULL sum first, a NULL coldkey last).
//
// The spans answer only where they hold the window whole: the core holds its
// account events from at or before the window's first block, and the writer's
// fill has folded every block from it on (the fill walks newest first, so
// recent windows answer before it is done). Otherwise this returns undefined
// and the route folds the rows as before; a failed read is logged and does
// the same.
import { CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS } from "./chain-core-account-feed.ts";
import { chainCoreSelectorBlocks } from "./chain-core-account-spans.ts";
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainViewsStore } from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";

/** Blocks per row of chain.stake_nominator_spans (migration 0110). */
export const CHAIN_CORE_STAKE_SPAN = 1000;

/** A nominator's cells, as foldValidatorNominators returns them. */
export interface ChainCoreNominatorGroup extends Record<string, unknown> {
  coldkey: string | null;
  staked_tao: number;
  unstaked_tao: number;
  net_staked_tao: number | null;
  gross_staked_tao: number | null;
  event_count: number;
  last_observed: number;
}

export interface ChainCoreNominatorsQuery {
  coldkey?: string | null;
  sort: string;
  limit: number;
  offset: number;
}

/** (hotkey ss58, coldkey ss58, network): the core's account window, the
 * fill's pending block (NULL once done), the floor block's time, and the
 * ids the read filters by. */
const WINDOW_SQL =
  "SELECT c.complete_from AS floor, c.complete_through AS head, " +
  "chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS floor_ms, " +
  "(SELECT f.pending_through FROM chain.stake_nominator_fill f WHERE f.network_id = c.network_id " +
  "AND f.pending_through >= f.first_block) AS pending, " +
  "(SELECT account FROM chain.accounts WHERE ss58 = ?)::text AS hotkey, " +
  "(SELECT account FROM chain.accounts WHERE ss58 = ?)::text AS coldkey, " +
  "(SELECT string_agg(kind::text, ',' ORDER BY kind) FROM chain.event_kinds " +
  "WHERE name IN ('StakeAdded', 'StakeRemoved')) AS kinds " +
  "FROM chain.coverage c JOIN chain.blocks b ON b.network_id = c.network_id " +
  "AND b.block_number = c.complete_from " +
  "WHERE c.network_id = ? AND c.family = 'account_events'";

/** Each sort's key: the column a nominator ranks by, descending. */
const SORT_KEYS: Record<string, string> = {
  net_staked: "net_rao",
  gross_staked: "gross_rao",
  last_activity: "last_block",
};
/** The fold's own name for each sort's cell. */
const SORT_CELLS: Record<string, keyof ChainCoreNominatorGroup> = {
  net_staked: "net_staked_tao",
  gross_staked: "gross_staked_tao",
  last_activity: "last_observed",
};

/**
 * The window's statement: every nominator's group from the whole spans
 * `[firstSpan, lastSpan]` and the account index's blocks in `edges`, then
 * the total and the page's ranked rows, rendered. At most
 * CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS + 1 span and edge rows enter the
 * grouping, and the total says how many did, so the read declines past the
 * bound the rows' fold (loadIndexedAccountFeedAggregate) declines past: a span
 * row holds at least one event, so every window the fold answered, this
 * answers, and no request makes it group a validator's whole history.
 */
function nominatorsSql(key: string, edges: number, coldkey: boolean): string {
  const narrow = (alias: string) =>
    coldkey ? ` AND ${alias}.coldkey = ?::bigint` : "";
  const edge =
    "SELECT e.coldkey, 1::bigint, e.kind, e.amount_rao, e.block_number FROM chain.account_events e " +
    "WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ? AND e.hotkey = ?::bigint " +
    `AND e.kind = ANY(?::smallint[])${narrow("e")}`;
  return (
    "WITH spans_read AS (" +
    [
      "SELECT s.coldkey, s.events::bigint AS n, s.kind, s.amount_rao AS rao, s.last_block " +
        "FROM chain.stake_nominator_spans s WHERE s.network_id = ? AND s.hotkey = ?::bigint " +
        `AND s.span BETWEEN ? AND ?${narrow("s")}`,
      ...Array.from({ length: edges }, () => edge),
    ].join(" UNION ALL ") +
    " LIMIT ?), " +
    "g AS (SELECT p.coldkey, sum(p.n)::bigint AS n, " +
    "sum(CASE WHEN k.name = 'StakeAdded' THEN p.rao END) AS added_rao, " +
    "sum(CASE WHEN k.name = 'StakeAdded' THEN NULL ELSE p.rao END) AS removed_rao, " +
    "max(p.last_block) AS last_block " +
    "FROM spans_read p JOIN chain.event_kinds k ON k.kind = p.kind GROUP BY p.coldkey), " +
    "cells AS (SELECT g.*, CASE WHEN added_rao IS NULL AND removed_rao IS NULL THEN NULL " +
    "ELSE COALESCE(added_rao, 0) - COALESCE(removed_rao, 0) END AS net_rao, " +
    "CASE WHEN added_rao IS NULL AND removed_rao IS NULL THEN NULL " +
    "ELSE COALESCE(added_rao, 0) + COALESCE(removed_rao, 0) END AS gross_rao FROM g), " +
    `ranked AS (SELECT *, rank() OVER (ORDER BY ${key} DESC NULLS FIRST) AS place FROM cells), ` +
    "placed AS (SELECT r.*, a.ss58, row_number() OVER (ORDER BY " +
    `r.${key} DESC NULLS FIRST, a.ss58 COLLATE "C" NULLS LAST) AS place_named ` +
    "FROM ranked r LEFT JOIN chain.accounts a ON a.account = r.coldkey WHERE r.place <= ?) " +
    "SELECT 'total' AS part, NULL::text AS coldkey, count(*)::bigint AS event_count, " +
    "NULL::float8 AS staked_tao, NULL::float8 AS unstaked_tao, NULL::float8 AS net_staked_tao, " +
    "NULL::float8 AS gross_staked_tao, NULL::bigint AS last_observed, " +
    "(SELECT count(*) FROM spans_read)::bigint AS read_rows FROM g " +
    "UNION ALL SELECT 'row', p.ss58, p.n, (p.added_rao / 1000000000)::float8, " +
    "(p.removed_rao / 1000000000)::float8, (p.net_rao / 1000000000)::float8, " +
    "(p.gross_rao / 1000000000)::float8, " +
    "(SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) FROM chain.blocks b " +
    "WHERE b.network_id = ? AND b.block_number = p.last_block), NULL::bigint " +
    "FROM placed p WHERE p.place_named <= ?"
  );
}

/** A non-negative integer the driver returned, or null: an absent value is
 * never read as zero. */
const wholeNumber = (value: unknown): number | null => {
  if (value == null) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/** A sum's TAO, or null where every amount summed was NULL. */
const tao = (value: unknown): number | null => {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n))
    throw new Error("Validator nominator aggregate exceeds numeric range");
  return n;
};

/** SQL DESC puts null cells first; a null coldkey sorts last. Addresses
 * compare by code point, as foldValidatorNominators orders them. */
function pageOrder(cell: keyof ChainCoreNominatorGroup) {
  // A NULL cell ranks above every number, and a NULL coldkey after every
  // address (an address is base58, so below U+FFFF).
  const value = (group: ChainCoreNominatorGroup) =>
    (group[cell] as number | null) ?? Infinity;
  const address = (group: ChainCoreNominatorGroup) => group.coldkey ?? "\uffff";
  return (a: ChainCoreNominatorGroup, b: ChainCoreNominatorGroup): number => {
    const [x, y] = [value(a), value(b)];
    if (x !== y) return y - x;
    return address(a) < address(b) ? -1 : 1;
  };
}

/** One row of the spans read: the total's count, or one page row's cells,
 * each as the driver hands it (a bigint or numeric arrives as text). */
type NominatorPartRow = {
  part: "total" | "row";
  coldkey: string | null;
  staked_tao: string | number | null;
  unstaked_tao: string | number | null;
  net_staked_tao: string | number | null;
  gross_staked_tao: string | number | null;
  event_count: string | number | null;
  last_observed: string | number | null;
  /** The total's count of the span and edge rows grouped; null on a row. */
  read_rows: string | number | null;
};

/** The read itself, on a bound store; undefined where the spans cannot
 * answer the window whole. */
async function readNominators(
  store: ChainViewsStore,
  core: string,
  hotkey: string,
  cutoff: number,
  query: ChainCoreNominatorsQuery,
): Promise<
  { rows: ChainCoreNominatorGroup[]; totalCount: number } | undefined
> {
  const key = SORT_KEYS[query.sort];
  const cell = SORT_CELLS[query.sort];
  if (!key || !cell) return undefined;
  const [window] = await store.query<{
    floor?: unknown;
    head?: unknown;
    floor_ms?: unknown;
    pending?: unknown;
    hotkey?: unknown;
    coldkey?: unknown;
    kinds?: unknown;
  }>(WINDOW_SQL, [hotkey, query.coldkey ?? null, core]);
  const floor = wholeNumber(window?.floor);
  const head = wholeNumber(window?.head);
  const floorMs = Number(window?.floor_ms);
  if (floor === null || head === null || floor > head) return undefined;
  // A window starting before the core's floor is the archive's to answer.
  if (!Number.isFinite(floorMs) || cutoff < floorMs) return undefined;
  const empty = { rows: [], totalCount: 0 };
  if (
    window!.hotkey == null ||
    window!.kinds == null ||
    (query.coldkey != null && window!.coldkey == null)
  )
    return empty;
  const { low, high } = await chainCoreSelectorBlocks(
    store,
    core,
    { side: "hotkey", account: hotkey, observedStart: cutoff },
    floor,
    head,
  );
  if (window!.pending != null) {
    const pending = wholeNumber(window!.pending);
    if (pending === null || pending >= low) return undefined;
  }
  if (low > high) return empty;
  // Whole spans lie inside [low, high]; the blocks outside them at each end
  // are read from the account index.
  const firstSpan = Math.ceil(low / CHAIN_CORE_STAKE_SPAN);
  const lastSpan = Math.floor((high + 1) / CHAIN_CORE_STAKE_SPAN) - 1;
  const edges: [number, number][] =
    firstSpan > lastSpan
      ? [[low, high]]
      : ([
          [low, firstSpan * CHAIN_CORE_STAKE_SPAN - 1],
          [(lastSpan + 1) * CHAIN_CORE_STAKE_SPAN, high],
        ].filter(([first, last]) => first! <= last!) as [number, number][]);
  const ids = String(window!.hotkey);
  const narrow = query.coldkey != null ? [String(window!.coldkey)] : [];
  const kinds = `{${String(window!.kinds)}}`;
  const pageRows = query.limit + query.offset;
  const parts = await store.query<NominatorPartRow>(
    nominatorsSql(key, edges.length, query.coldkey != null),
    [
      core,
      ids,
      firstSpan,
      lastSpan,
      ...narrow,
      ...edges.flatMap(([first, last]) => [
        core,
        first,
        last,
        ids,
        kinds,
        ...narrow,
      ]),
      CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS + 1,
      pageRows,
      core,
      pageRows,
    ],
  );
  const total = parts.find((row) => row.part === "total");
  const totalCount = wholeNumber(total?.event_count);
  const read = wholeNumber(total?.read_rows);
  if (totalCount === null || read === null)
    throw new Error("Nominator total unreadable");
  // Past the fold's bound: the rows' fold declines it the same way.
  if (read > CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS) return undefined;
  const rows = parts
    .filter((row) => row.part === "row")
    .map((row): ChainCoreNominatorGroup => {
      const eventCount = wholeNumber(row.event_count);
      const lastObserved = wholeNumber(row.last_observed);
      if (eventCount === null || lastObserved === null)
        throw new Error("Nominator group unreadable");
      return {
        coldkey: row.coldkey == null ? null : String(row.coldkey),
        staked_tao: tao(row.staked_tao) ?? 0,
        unstaked_tao: tao(row.unstaked_tao) ?? 0,
        net_staked_tao: tao(row.net_staked_tao),
        gross_staked_tao: tao(row.gross_staked_tao),
        event_count: eventCount,
        last_observed: lastObserved,
      };
    })
    .sort(pageOrder(cell))
    .slice(0, pageRows);
  return { rows, totalCount };
}

/**
 * A validator's nominators over the window from `cutoff` to the core's head,
 * ranked and paged as foldValidatorNominators ranks the rows' fold, with the
 * count of every nominator; undefined where the spans cannot answer it whole
 * or their read failed, so the caller folds the rows as before.
 */
export async function loadChainCoreValidatorNominators(
  env: unknown,
  hotkey: string,
  cutoff: number,
  query: ChainCoreNominatorsQuery,
  network: ChainNetworkId = "mainnet",
): Promise<
  { rows: ChainCoreNominatorGroup[]; totalCount: number } | undefined
> {
  const store = chainViewsStore(env);
  if (!store || !(cutoff > 0)) return undefined;
  try {
    return await readNominators(
      store,
      chainCoreNetwork(network),
      hotkey,
      cutoff,
      query,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        event: "chain-core-validator-nominators",
        ok: false,
        reason: reason.slice(0, 300),
      }),
    );
    return undefined;
  }
}
