import type { ChainNetworkId } from "./chain-network.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { recordOrNull } from "./read-store.ts";
import { timed, TIMING_CORE } from "./request-timing.ts";
import { recordIndexedHistoryFailure } from "./indexed-history-status.ts";

/** A read-only query handle over the chain core's views (migration 0058). */
export interface ChainViewsStore {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<Row[]>;
}

/**
 * The chain core's read-only views (the `chain_views` native source), where
 * the native application binds them, or null. A reader that gets null keeps
 * the source it had before the chain core existed.
 */
function isChainViewsStore(value: unknown): value is ChainViewsStore {
  return (
    typeof value === "object" &&
    value !== null &&
    "query" in value &&
    typeof value.query === "function"
  );
}

// One timed handle per bound store, so a reader that keys a memo on the handle
// (the blocks summary's per-store card) still finds it on the next request.
let timedStores = new WeakMap<ChainViewsStore, ChainViewsStore>();
registerModuleStateReset("src/chain-core-read.ts", () => {
  timedStores = new WeakMap();
});

export function chainViewsStore(env: unknown): ChainViewsStore | null {
  const store = recordOrNull(recordOrNull(env)?.NATIVE_CHAIN_READ_STORE)?.store;
  if (!isChainViewsStore(store)) return null;
  // Every read is timed under `core` in the response's Server-Timing, so a
  // slow chain-core route says where its time went, as an archive read does.
  // A failed read is counted, so whatever the route answers instead is
  // labelled degraded and kept out of the edge cache.
  let timedStore = timedStores.get(store);
  if (!timedStore) {
    timedStore = {
      query: async (text, values) => {
        try {
          return await timed(TIMING_CORE, () => store.query(text, values));
        } catch (error) {
          recordIndexedHistoryFailure();
          throw error;
        }
      },
    };
    timedStores.set(store, timedStore);
  }
  return timedStore;
}

/** The chain core keys a network by its chain's own name. */
export function chainCoreNetwork(network: ChainNetworkId): string {
  return network === "mainnet" ? "finney" : network;
}

/** The block store leg's row (blocks-cold-tier.ts), from the chain core's
 * view (ADR 0029 phase 1b). The parent hash and author are the header's
 * (migration 0067): a block stored before them renders its previous block's
 * hash, and its author once the producer's header repair has posted it.
 * Every block the core holds is fully decoded, so its status is its
 * economics' completeness. */
const BLOCK_SELECT =
  "block_number, block_hash, parent_hash, extrinsic_count, " +
  "observed_at, author, spec_version, chain_event_count AS event_count, " +
  "CASE WHEN economics_complete THEN 'complete' ELSE 'unavailable' END AS decode_status, " +
  "native_transfer_tao, stake_flow_tao, economic_activity_tao, fee_tao, tip_tao, " +
  "issuance_tao, subnet_ids";

export function chainCoreBlockFeedSql(
  where: readonly string[],
  observedOrder: boolean,
  requireAuthorCoverage = false,
): string {
  const order = observedOrder
    ? "observed_at DESC, block_number DESC"
    : "block_number DESC";
  const page =
    `SELECT ${BLOCK_SELECT} FROM chain.block_rows WHERE ${where.join(" AND ")} ` +
    `ORDER BY ${order} LIMIT ?`;
  if (!requireAuthorCoverage) return page;

  // Verify contiguous headers and attribution in the same snapshot as the
  // filtered page. The height primary key makes each row count once; genesis
  // has no Aura author. The left join distinguishes a covered empty page from
  // missing coverage without using a second query.
  return (
    "SELECT covered.complete AS author_coverage_complete, feed.* FROM (" +
    "SELECT COUNT(*) FILTER (WHERE author IS NOT NULL OR block_number = 0) = ? AS complete " +
    "FROM chain.blocks WHERE network_id = ? AND block_number BETWEEN ? AND ?" +
    `) covered LEFT JOIN LATERAL (${page}) feed ON covered.complete ORDER BY ${order}`
  );
}

/** Page a known author after checking the indexed interval for missing rows
 * and missing attribution. Binds: lower height, upper height (null: the held
 * head), cursor ceiling (null: none), network, author, limit. One statement, so
 * a block inserted after the coverage check cannot join the page. The page is
 * an index-ordered seek on blocks_by_author (migration 0127) capped by LIMIT. */
export const CHAIN_CORE_INDEXED_AUTHOR_FEED = `WITH bounds AS MATERIALIZED (
    SELECT c.network_id, c.complete_from, c.complete_through, ?::bigint AS requested_from,
      LEAST(COALESCE(?::bigint, (SELECT MAX(b.block_number) FROM chain.blocks b
        WHERE b.network_id = c.network_id)), ?::bigint) AS requested_through
    FROM chain.coverage c WHERE c.network_id = ? AND c.family = 'blocks'
  ), covered AS MATERIALIZED (
    SELECT r.*, r.requested_through IS NOT NULL AND (
      r.requested_from > r.requested_through OR (
        r.requested_from >= r.complete_from AND r.requested_through <= r.complete_through
        AND NOT EXISTS (SELECT FROM chain.blocks pending WHERE pending.network_id = r.network_id
          AND pending.block_number BETWEEN r.requested_from AND r.requested_through
          AND pending.block_number > 0 AND pending.author IS NULL)
      )) AS complete FROM bounds r
  )
  SELECT covered.complete AS author_coverage_complete, feed.* FROM covered
  LEFT JOIN LATERAL (
    SELECT ${BLOCK_SELECT} FROM (
      SELECT b.block_number AS candidate_number FROM chain.blocks b
      WHERE covered.complete AND b.network_id = covered.network_id
        AND b.block_number BETWEEN covered.requested_from AND covered.requested_through
        AND b.block_number > 0 AND b.author = (SELECT a.account FROM chain.accounts a WHERE a.ss58 = ?)
      ORDER BY b.block_number DESC LIMIT ?
    ) keys CROSS JOIN LATERAL (
      SELECT * FROM chain.block_rows r WHERE r.network_id = covered.network_id
        AND r.block_number = keys.candidate_number LIMIT 1
    ) detail
  ) feed ON covered.complete ORDER BY block_number DESC`;

/** One block by height: (network, height). */
export const CHAIN_CORE_BLOCK_BY_HEIGHT = `SELECT ${BLOCK_SELECT} FROM chain.block_rows WHERE network_id = ? AND block_number = ? LIMIT 1`;

/** (network, height - 1, height + 1): which of a block's two neighbours the
 * core holds, through the base table's primary key. */
export const CHAIN_CORE_BLOCK_NEIGHBOURS =
  "SELECT block_number FROM chain.blocks WHERE network_id = ? AND block_number IN (?, ?)";

/** One block by hash: (network, network, hex without 0x). The hash resolves
 * through the base table's own index; the view renders it as text, which no
 * index of it can answer. */
export const CHAIN_CORE_BLOCK_BY_HASH =
  `SELECT ${BLOCK_SELECT} FROM chain.block_rows WHERE network_id = ? AND block_number = ` +
  `(SELECT block_number FROM chain.blocks WHERE network_id = ? AND block_hash = decode(?, 'hex')) LIMIT 1`;

/** The detail families whose complete ranges bound the block-detail hot tier. */
const DETAIL_FAMILIES = "('extrinsics', 'events', 'account_events')";

/** A block is covered for detail only inside every detail family's complete
 * range: its header is kept for all of history, its detail is not. Correlated
 * on the outer `b` (a chain.blocks row). */
const COVERED =
  "(SELECT COUNT(*) FROM chain.coverage c WHERE c.network_id = b.network_id " +
  `AND c.family IN ${DETAIL_FAMILIES} ` +
  "AND b.block_number BETWEEN c.complete_from AND c.complete_through) = 3";

/** A column list qualified by a table alias, for reads that join. */
function qualified(columns: string, alias: string): string {
  return columns
    .split(", ")
    .map((column) => `${alias}.${column}`)
    .join(", ");
}

/**
 * The block-detail hot tier's statements over the chain core (ADR 0029 phase
 * 1b), one per D1-era statement in src/chain-core-detail.ts, which binds
 * them. Every one takes the network first. `columns` is the caller's own
 * column list, so both stores hand the formatters the identical shape.
 *
 * Feeds order by (block, index) -- the partition key and the order every index
 * holds -- and their rows' `observed_at` is the block's own time (0059), so
 * that order is the feed's time order too.
 */
/** One row of `CHAIN_CORE_DETAIL.newestBlocks`. */
export type ChainCoreNewestBlockRow = {
  block_number: unknown;
  author: unknown;
  extrinsic_count: unknown;
  event_count: unknown;
  spec_version: unknown;
  observed_at: unknown;
};

export const CHAIN_CORE_DETAIL = Object.freeze({
  /** (network): the newest block the core holds, through the base table's
   * primary key -- the chain-detail lane's resume point. */
  head: "SELECT MAX(block_number) AS head FROM chain.blocks WHERE network_id = ?",
  /** (network, network): the window every detail family holds, and its head's time. */
  coverage:
    "SELECT w.floor, w.head, (SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) " +
    "FROM chain.blocks b WHERE b.network_id = ? AND b.block_number = w.head) AS observed " +
    "FROM (SELECT MAX(complete_from) AS floor, MIN(complete_through) AS head, COUNT(*) AS families " +
    `FROM chain.coverage WHERE network_id = ? AND family IN ${DETAIL_FAMILIES}) w ` +
    "WHERE w.families = 3 AND w.floor <= w.head",
  /** (network): the block range the events family holds completely -- the
   * window every chain-events read (feed, stats, one block) may answer from. */
  eventsCoverage:
    "SELECT complete_from AS floor, complete_through AS head FROM chain.coverage " +
    "WHERE network_id = ? AND family = 'events'",
  /** (network, height): a row only when the block is covered. */
  coveredHeight: `SELECT b.block_number FROM chain.blocks b WHERE b.network_id = ? AND b.block_number = ? AND ${COVERED} LIMIT 1`,
  /** (network, hash hex without 0x): the height a hash names, through the base
   * table's own index, and whether it is covered. */
  coveredHash: `SELECT b.block_number, ${COVERED} AS covered FROM chain.blocks b WHERE b.network_id = ? AND b.block_hash = decode(?, 'hex') LIMIT 1`,
  /** (network, limit): the newest blocks, newest first, in the read shape of
   * the blocks-summary card (src/blocks-summary.ts), through the base table's
   * primary key, each with its author (migration 0067). */
  newestBlocks:
    "SELECT block_number, author, extrinsic_count, " +
    "chain_event_count AS event_count, spec_version, observed_at " +
    "FROM chain.block_rows WHERE network_id = ? " +
    "ORDER BY block_number DESC LIMIT ?",
  /** (network): the block range the account index holds completely -- the
   * window an account timeline read may answer from (src/chain-core-account-feed.ts). */
  accountEventsCoverage:
    "SELECT c.complete_from AS floor, c.complete_through AS head, " +
    // Whether migration 0068's keys hold every row the window does: its fill
    // has passed the first block of the range held before its trigger.
    "NOT EXISTS (SELECT FROM chain.account_event_fill f WHERE f.network_id = c.network_id " +
    "AND f.pending_through >= f.first_block) AS keyed " +
    "FROM chain.coverage c WHERE c.network_id = ? AND c.family = 'account_events'",
  /** (network): the time of the first block the account index holds completely. */
  accountEventsFloor:
    "SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS floor_ms FROM chain.coverage c " +
    "JOIN chain.blocks b ON b.network_id = c.network_id AND b.block_number = c.complete_from " +
    "WHERE c.network_id = ? AND c.family = 'account_events'",
  /** (ss58, network, limit, network, limit, network, limit): an account's
   * newest account events. The address resolves to its account once; each
   * side of the disjunction reads its own ordered index (coldkey or hotkey,
   * block descending) and stops at the page, so a busy validator's thousands
   * of rows are never sorted to find the newest few. */
  accountEvents: (columns: string) =>
    "WITH me AS (SELECT account FROM chain.accounts WHERE ss58 = ?), hits AS (" +
    "(SELECT e.block_number, e.event_index FROM chain.account_events e JOIN me ON e.coldkey = me.account " +
    "WHERE e.network_id = ? ORDER BY e.block_number DESC, e.event_index DESC LIMIT ?) UNION " +
    "(SELECT e.block_number, e.event_index FROM chain.account_events e JOIN me ON e.hotkey = me.account " +
    "WHERE e.network_id = ? ORDER BY e.block_number DESC, e.event_index DESC LIMIT ?)) " +
    `SELECT ${qualified(columns, "r")} FROM chain.account_event_rows r ` +
    "JOIN hits h ON h.block_number = r.block_number AND h.event_index = r.event_index " +
    "WHERE r.network_id = ? ORDER BY r.block_number DESC, r.event_index DESC LIMIT ?",
  /** (network, ss58, ss58, limit): an account's events of the listed kinds,
   * which the caller passes as quoted literals from a fixed in-repo list. */
  accountKindEvents: (columns: string, kinds: string) =>
    `SELECT ${columns} FROM chain.account_event_rows ` +
    "WHERE network_id = ? AND (coldkey_account = (SELECT account FROM chain.accounts WHERE ss58 = ?) " +
    "OR hotkey_account = (SELECT account FROM chain.accounts WHERE ss58 = ?)) " +
    `AND event_kind IN (${kinds}) ORDER BY block_number DESC, event_index DESC LIMIT ?`,
  /** (network, height, limit, offset). */
  blockExtrinsics: (columns: string) =>
    `SELECT ${columns} FROM chain.extrinsic_rows ` +
    "WHERE network_id = ? AND block_number = ? ORDER BY extrinsic_index ASC LIMIT ? OFFSET ?",
  /** (network, height, limit, offset). */
  blockAccountEvents: (columns: string) =>
    `SELECT ${columns} FROM chain.account_event_rows ` +
    "WHERE network_id = ? AND block_number = ? ORDER BY event_index ASC LIMIT ? OFFSET ?",
  /** (network, height): the rows the account index holds for the block -- the
   * set the page reads, since pallet accounts' fee and emission bookkeeping is
   * not indexed (those events stay in the chain events). */
  blockAccountEventCount:
    "SELECT COUNT(*)::integer AS account_event_count FROM chain.account_events " +
    "WHERE network_id = ? AND block_number = ?",
  /** (network, ...the where's own values, limit). */
  chainEventFeed: (columns: string, where: readonly string[]) =>
    `SELECT ${columns} FROM chain.chain_event_rows WHERE ` +
    ["network_id = ?", ...where].join(" AND ") +
    " ORDER BY block_number DESC, event_index DESC LIMIT ?",
  /** (...the names given): the ids of the event kinds a feed's filters name. */
  chainEventKinds: (names: readonly ("pallet" | "name")[]) =>
    "SELECT kind FROM chain.event_kinds WHERE " +
    names.map((name) => `${name} = ?`).join(" AND "),
  /** (network, kind or kinds, ...the where's own values, limit): the feed
   * filtered by pallet or method, chain_event_rows' own rows. The view finds a
   * kind by joining its name, which no index of the events can answer: the
   * plan walked every event of the window, a million and more on finney, to
   * find a rare one (6.9 s, 2026-12-23). By its id the page is read from the
   * events' own kind index, newest first, and only its rows are rendered. */
  chainEventKindFeed: (
    columns: string,
    kinds: number,
    where: readonly string[],
  ) =>
    `SELECT ${columns} FROM (SELECT e.block_number, e.event_index, k.pallet, ` +
    "k.name AS method, e.args::text AS args, CASE e.phase WHEN 0 THEN 'Initialization' " +
    "WHEN 1 THEN 'ApplyExtrinsic' ELSE 'Finalization' END AS phase, e.extrinsic_index, " +
    "b.observed_at FROM (SELECT * FROM chain.events WHERE " +
    [
      "network_id = ?",
      kinds === 1 ? "kind = ?::smallint" : "kind = ANY(?::smallint[])",
      ...where,
    ].join(" AND ") +
    " ORDER BY block_number DESC, event_index DESC LIMIT ?) e " +
    "CROSS JOIN LATERAL (SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at " +
    "FROM chain.blocks b WHERE b.network_id = e.network_id AND b.block_number = e.block_number LIMIT 1) b " +
    "JOIN chain.event_kinds k ON k.kind = e.kind) r " +
    "ORDER BY block_number DESC, event_index DESC",
  /** (network, first, last): the pallet.method distribution over a block window, busiest first. Grouped on the base
   * table's event kind before the join, so the aggregate counts one integer a row instead of rendering each through
   * chain_event_rows. */
  chainEventStats:
    "SELECT k.pallet, k.name AS method, s.count FROM (SELECT kind, COUNT(*)::integer AS count FROM chain.events " +
    "WHERE network_id = ? AND block_number BETWEEN ? AND ? GROUP BY kind) s " +
    "JOIN chain.event_kinds k ON k.kind = s.kind ORDER BY s.count DESC, k.pallet, k.name",
  /** (network, height). */
  blockChainEvents: (columns: string) =>
    `SELECT ${columns} FROM chain.chain_event_rows ` +
    "WHERE network_id = ? AND block_number = ? ORDER BY event_index ASC",
  /** (network, height, index). */
  extrinsicAt: (columns: string) =>
    `SELECT ${columns} FROM chain.extrinsic_rows ` +
    "WHERE network_id = ? AND block_number = ? AND extrinsic_index = ? LIMIT 1",
  /** (network, height, index, limit): the account events one extrinsic emitted. */
  extrinsicAccountEvents: (columns: string) =>
    `SELECT ${columns} FROM chain.account_event_rows ` +
    "WHERE network_id = ? AND block_number = ? AND extrinsic_index = ? " +
    "ORDER BY event_index ASC LIMIT ?",
  /** (network, height, index, limit): every chain event one extrinsic emitted. */
  extrinsicChainEvents: (columns: string) =>
    `SELECT ${columns} FROM chain.chain_event_rows ` +
    "WHERE network_id = ? AND block_number = ? AND extrinsic_index = ? " +
    "ORDER BY event_index ASC LIMIT ?",
});

/** An account's id, from its address: the base tables' indexes and Bloom
 * filters are on the id, never on the address a view renders by a join. */
export const CHAIN_CORE_ACCOUNT_ID =
  "(SELECT account FROM chain.accounts WHERE ss58 = ?)";

/** The filters an extrinsic feed page takes, every one optional but the page. */
export interface ChainCoreExtrinsicFeed {
  network: string;
  limit: number;
  blockStart?: number | null;
  blockEnd?: number | null;
  block?: number | null;
  floorObservedAt?: number | null;
  ceilingObservedAt?: number | null;
  /** Strictly below this (block, index). */
  cursor?: readonly [number, number] | null;
  signer?: string | null;
  module?: string | null;
  callFunction?: string | null;
  success?: boolean | null;
}

/** The base table's ids for a feed's address and call filters. */
export interface ChainCoreExtrinsicIds {
  /** The signer's account id, when the feed names a signer. */
  signer: string | null;
  /** Every `chain.calls` id the module and call name select, when it names either. */
  calls: readonly number[] | null;
}

/**
 * The one read that turns a feed's address and call filters into the ids the
 * base table holds, or null when it names neither. Read before the page, so
 * each id reaches the page's plan as a constant: a constant signer or call
 * set is what the planner weighs against its statistics and what the
 * columnstore turns into one Bloom check per compressed batch. Both come back
 * as text, so no driver's array or bigint parsing decides what they are.
 */
export function chainCoreExtrinsicIdsQuery(
  feed: ChainCoreExtrinsicFeed,
): { sql: string; params: unknown[] } | null {
  const calls: string[] = [];
  const params: unknown[] = [];
  if (feed.signer != null) params.push(feed.signer);
  if (feed.module != null) {
    calls.push("pallet = ?");
    params.push(feed.module);
  }
  if (feed.callFunction != null) {
    calls.push("name = ?");
    params.push(feed.callFunction);
  }
  if (feed.signer == null && calls.length === 0) return null;
  return {
    sql:
      "SELECT " +
      (feed.signer != null ? `${CHAIN_CORE_ACCOUNT_ID}::text` : "NULL::text") +
      " AS signer, " +
      (calls.length
        ? "(SELECT string_agg(call::text, ',' ORDER BY call) FROM chain.calls " +
          `WHERE ${calls.join(" AND ")})`
        : "NULL::text") +
      " AS calls",
    params,
  };
}

/**
 * The ids `chainCoreExtrinsicIdsQuery` read, or null when no extrinsic in the
 * core can match: an address the core has never seen, or a call it has never
 * decoded, holds no row, so the page is empty without a scan.
 */
export function chainCoreExtrinsicIds(
  feed: ChainCoreExtrinsicFeed,
  row: { signer?: unknown; calls?: unknown } | undefined,
): ChainCoreExtrinsicIds | null {
  const signer = row?.signer == null ? null : String(row.signer);
  const calls =
    row?.calls == null ? [] : String(row.calls).split(",").map(Number);
  if (feed.signer != null && signer === null) return null;
  const callFilter = feed.module != null || feed.callFunction != null;
  if (callFilter && calls.length === 0) return null;
  return { signer, calls: callFilter ? calls : null };
}

/** A page's keys: (block, index), newest first. */
export type ChainCoreExtrinsicKey = readonly [number, number];

/** The blocks a call span covers (migration 0064's extrinsic_call_spans). */
export const CHAIN_CORE_CALL_SPAN = 100;

/** The spans one span read returns, and the most spans one page query walks:
 * a page asks the newest span, then the next two, four and so on, so a common
 * call fills from one span and a rare one reaches its 25 rows in five reads. */
const CALL_SPANS_PER_READ = 64;

/** A block's own time, the feed's `observed_at`, for the row `alias` names. */
const blockTime = (alias: string) =>
  "(SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) FROM chain.blocks b " +
  `WHERE b.network_id = ${alias}.network_id AND b.block_number = ${alias}.block_number)`;

/** A feed's window, cursor and time filters on the row `alias` names. */
function windowPredicates(
  alias: string,
  feed: ChainCoreExtrinsicFeed,
): { preds: string[]; values: unknown[] } {
  const preds: string[] = [];
  const values: unknown[] = [];
  const add = (pred: string, ...value: unknown[]) => {
    preds.push(pred);
    values.push(...value);
  };
  if (feed.blockStart != null)
    add(`${alias}.block_number >= ?`, feed.blockStart);
  if (feed.blockEnd != null) add(`${alias}.block_number <= ?`, feed.blockEnd);
  if (feed.block != null) add(`${alias}.block_number = ?`, feed.block);
  if (feed.cursor)
    add(
      `(${alias}.block_number, ${alias}.extrinsic_index) < (?, ?)`,
      ...feed.cursor,
    );
  if (feed.floorObservedAt != null)
    add(`${blockTime(alias)} >= ?`, feed.floorObservedAt);
  if (feed.ceilingObservedAt != null)
    add(`${blockTime(alias)} <= ?`, feed.ceilingObservedAt);
  return { preds, values };
}

/** A key list in the driver's text form: no driver's parsing decides it. */
const idArray = (ids: readonly number[]) => `{${ids.join(",")}}`;

/**
 * A page of extrinsics' keys, newest first, with no signer or call filter:
 * one ordered walk of the base table, stopping at the page;
 * `chainCoreExtrinsicRows` renders them.
 */
export function chainCoreExtrinsicFeed(feed: ChainCoreExtrinsicFeed): {
  sql: string;
  params: unknown[];
} {
  const window = windowPredicates("x", feed);
  const preds = ["x.network_id = ?", ...window.preds];
  const values: unknown[] = [feed.network, ...window.values];
  if (feed.success != null) {
    preds.push("x.success = ?");
    values.push(feed.success);
  }
  return {
    sql:
      "SELECT x.block_number, x.extrinsic_index FROM chain.extrinsics x " +
      `WHERE ${preds.join(" AND ")} ` +
      "ORDER BY x.block_number DESC, x.extrinsic_index DESC LIMIT ?",
    params: [...values, feed.limit],
  };
}

/**
 * A signer's page: its own keys in extrinsic_signers (migration 0064), newest
 * first through the table's primary key, so it costs the page and never the
 * window. A call or outcome filter beside it is checked on each candidate's
 * own row, so the walk is bounded by what the signer signed.
 */
export function chainCoreSignerPage(
  feed: ChainCoreExtrinsicFeed,
  ids: ChainCoreExtrinsicIds & { signer: string },
): { sql: string; params: unknown[] } {
  const window = windowPredicates("s", feed);
  const own: string[] = [];
  const ownValues: unknown[] = [];
  if (ids.calls !== null) {
    own.push("x.call = ANY(?::smallint[])");
    ownValues.push(idArray(ids.calls));
  }
  if (feed.success != null) {
    own.push("x.success = ?");
    ownValues.push(feed.success);
  }
  const preds = [
    "s.network_id = ?",
    "s.signer = ?::bigint",
    ...window.preds,
    ...(own.length
      ? [
          "EXISTS (SELECT FROM chain.extrinsics x WHERE x.network_id = s.network_id " +
            "AND x.block_number = s.block_number AND x.extrinsic_index = s.extrinsic_index " +
            `AND ${own.join(" AND ")})`,
        ]
      : []),
  ];
  return {
    sql:
      "SELECT s.block_number, s.extrinsic_index FROM chain.extrinsic_signers s " +
      `WHERE ${preds.join(" AND ")} ` +
      "ORDER BY s.block_number DESC, s.extrinsic_index DESC LIMIT ?",
    params: [
      feed.network,
      ids.signer,
      ...window.values,
      ...ownValues,
      feed.limit,
    ],
  };
}

/** The span range a feed's block filters allow, inclusive; null for no bound. */
function spanRange(feed: ChainCoreExtrinsicFeed): {
  low: number | null;
  high: number | null;
} {
  const span = (block: number) => Math.floor(block / CHAIN_CORE_CALL_SPAN);
  const lows = [feed.blockStart, feed.block].filter((v) => v != null);
  const highs = [feed.blockEnd, feed.block, feed.cursor?.[0]].filter(
    (v) => v != null,
  );
  return {
    low: lows.length ? span(Math.max(...lows)) : null,
    high: highs.length ? span(Math.min(...highs)) : null,
  };
}

/**
 * The newest spans below `high` that hold any of a feed's calls: each call's
 * own newest spans through extrinsic_call_spans' primary key, merged.
 */
export function chainCoreCallSpans(
  network: string,
  calls: readonly number[],
  low: number | null,
  high: number | null,
): { sql: string; params: unknown[] } {
  const bounds: string[] = [];
  const values: unknown[] = [];
  if (low !== null) {
    bounds.push("s.span >= ?");
    values.push(low);
  }
  if (high !== null) {
    bounds.push("s.span <= ?");
    values.push(high);
  }
  const where = ["s.network_id = ?", "s.call = c.id", ...bounds].join(" AND ");
  return {
    sql:
      "SELECT DISTINCT k.span FROM unnest(?::smallint[]) AS c(id) CROSS JOIN LATERAL " +
      `(SELECT s.span FROM chain.extrinsic_call_spans s WHERE ${where} ` +
      "ORDER BY s.span DESC LIMIT ?) k ORDER BY k.span DESC LIMIT ?",
    params: [
      idArray(calls),
      network,
      ...values,
      CALL_SPANS_PER_READ,
      CALL_SPANS_PER_READ,
    ],
  };
}

/**
 * The page's keys inside some spans: one ordered walk per span, each bounded
 * to its own 100 blocks as constants, so the columnstore opens only the
 * batches those blocks are in.
 */
export function chainCoreCallSpanPage(
  feed: ChainCoreExtrinsicFeed,
  calls: readonly number[],
  spans: readonly number[],
  limit: number,
): { sql: string; params: unknown[] } {
  const window = windowPredicates("x", feed);
  const own = feed.success != null ? ["x.success = ?"] : [];
  const ownValues = feed.success != null ? [feed.success] : [];
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const span of spans) {
    parts.push(
      "(SELECT x.block_number, x.extrinsic_index FROM chain.extrinsics x " +
        "WHERE x.network_id = ? AND x.block_number BETWEEN ? AND ? " +
        `AND x.call = ANY(?::smallint[]) ${[...window.preds, ...own]
          .map((pred) => `AND ${pred} `)
          .join("")}` +
        "ORDER BY x.block_number DESC, x.extrinsic_index DESC LIMIT ?)",
    );
    params.push(
      feed.network,
      span * CHAIN_CORE_CALL_SPAN,
      span * CHAIN_CORE_CALL_SPAN + CHAIN_CORE_CALL_SPAN - 1,
      idArray(calls),
      ...window.values,
      ...ownValues,
      limit,
    );
  }
  return {
    sql:
      `SELECT block_number, extrinsic_index FROM (${parts.join(" UNION ALL ")}) k ` +
      "ORDER BY block_number DESC, extrinsic_index DESC LIMIT ?",
    params: [...params, limit],
  };
}

const asKeys = (rows: { block_number: unknown; extrinsic_index: unknown }[]) =>
  rows.map(
    (row) => [Number(row.block_number), Number(row.extrinsic_index)] as const,
  );

/**
 * One extrinsic feed page's keys, newest first, each filter answered by the
 * cheapest owner of it: a signer by its own keys, a call by the spans that
 * hold it, and anything else by one ordered walk that stops at the page.
 *
 * A signer or call filter walked the columnstore before, checking a Bloom
 * filter on every compressed batch: a value rare in the window read the whole
 * window, from TOAST, and an account's extrinsics and the governance changes
 * ran 3 to 13 s warm and into the 30 s statement timeout cold (2026-12-01).
 */
export async function chainCoreExtrinsicKeys(
  store: ChainViewsStore,
  feed: ChainCoreExtrinsicFeed,
): Promise<ChainCoreExtrinsicKey[]> {
  type KeyRow = { block_number: unknown; extrinsic_index: unknown };
  const lookup = chainCoreExtrinsicIdsQuery(feed);
  if (lookup === null) {
    const page = chainCoreExtrinsicFeed(feed);
    return asKeys(await store.query<KeyRow>(page.sql, page.params));
  }
  const [row] = await store.query<{ signer: unknown; calls: unknown }>(
    lookup.sql,
    lookup.params,
  );
  const ids = chainCoreExtrinsicIds(feed, row);
  if (ids === null) return [];
  if (ids.signer !== null) {
    const page = chainCoreSignerPage(feed, { ...ids, signer: ids.signer });
    return asKeys(await store.query<KeyRow>(page.sql, page.params));
  }
  const calls = ids.calls!;
  const keys: ChainCoreExtrinsicKey[] = [];
  const { low, high: top } = spanRange(feed);
  let high = top;
  while (keys.length < feed.limit) {
    const read = chainCoreCallSpans(feed.network, calls, low, high);
    const spans = (
      await store.query<{ span: unknown }>(read.sql, read.params)
    ).map((span) => Number(span.span));
    for (let at = 0, size = 1; at < spans.length; at += size, size *= 2) {
      const page = chainCoreCallSpanPage(
        feed,
        calls,
        spans.slice(at, at + size),
        feed.limit - keys.length,
      );
      keys.push(...asKeys(await store.query<KeyRow>(page.sql, page.params)));
      if (keys.length >= feed.limit) return keys;
    }
    if (spans.length < CALL_SPANS_PER_READ) break;
    high = spans.at(-1)! - 1;
  }
  return keys;
}

/**
 * chain.extrinsic_rows' row (migration 0063) for an `x` its caller bounds,
 * each join a lookup on the row it renders. Through the view the planner
 * joined a compressed chunk's rows, which it estimates by the batch, to every
 * account and block by hash and merge: rendering 3 rows read the whole
 * accounts table and the blocks index, 1,181 pages, where the rows themselves
 * took 49 (TimescaleDB 2.32.1, tests/chain-core-columnstore.tsdb.ts). Each
 * lookup's `LIMIT 1` keeps the planner from flattening it back into that join.
 * Columns, names and types are the view's, which
 * tests/chain-core-extrinsic-keys.test.ts holds them to.
 */
export const CHAIN_CORE_EXTRINSIC_ROW =
  "SELECT x.network_id, x.block_number, x.extrinsic_index, " +
  "'0x' || encode(x.extrinsic_hash, 'hex') AS extrinsic_hash, a.ss58 AS signer, " +
  "c.pallet AS call_module, c.name AS call_function, x.success, " +
  "chain.tao_text(x.fee_rao) AS fee_tao, chain.tao_text(x.tip_rao) AS tip_tao, " +
  "x.args::text AS call_args, b.observed_at FROM chain.extrinsics x " +
  "CROSS JOIN LATERAL (SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at " +
  "FROM chain.blocks b WHERE b.network_id = x.network_id AND b.block_number = x.block_number LIMIT 1) b " +
  "LEFT JOIN LATERAL (SELECT a.ss58 FROM chain.accounts a WHERE a.account = x.signer LIMIT 1) a ON true " +
  "LEFT JOIN LATERAL (SELECT c.pallet, c.name FROM chain.calls c WHERE c.call = x.call LIMIT 1) c ON true";

/**
 * How far apart, in blocks, two of a page's keys may be and still be read by
 * one lookup. A compressed batch holds about a thousand extrinsics, which at
 * finney's head's 14 a block spans about 70 blocks, so a window this wide
 * reads one batch, or two at a boundary, and every key it holds shares that
 * one decompression. The window's waste is bounded by its width: a page's
 * runs cross at most one batch boundary each, and an open chunk pays the
 * span in buffer hits, paid back by reading the page in one statement.
 */
export const CHAIN_CORE_ROW_CLUSTER_BLOCKS = 64;

/** A page's keys, newest first, in runs whose blocks lie within
 * CHAIN_CORE_ROW_CLUSTER_BLOCKS of the run's newest. */
function keyClusters(
  keys: readonly (readonly [number, number])[],
): (readonly [number, number])[][] {
  const sorted = [...keys].sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  const runs: (readonly [number, number])[][] = [];
  for (const key of sorted) {
    const run = runs.at(-1);
    if (run && run[0]![0] - key[0] <= CHAIN_CORE_ROW_CLUSTER_BLOCKS)
      run.push(key);
    else runs.push([key]);
  }
  return runs;
}

/**
 * The rows for exactly the keys a page chose, newest first: one lookup a run
 * of nearby keys, addressed by the run's exact (block, index) tuples, so a
 * compressed chunk opens only the batches containing a key and decompresses
 * each once, and every chunk serves the whole run as one statement. One
 * lookup a key
 * decompressed the same batch once for every key in it: an owner's page of
 * 100 keys in bursts of adjacent blocks took 10.5 s (#13723, the plan logged
 * 2026-12-08). A key list under one block range instead opened every chunk
 * between the newest and the oldest key, which for a sparse account is the
 * window; joined to the page query, the planner hashed the whole view and
 * the plain feed timed out at 30 s (measured 2026-12-01). A run never spans
 * more than CHAIN_CORE_ROW_CLUSTER_BLOCKS.
 */
export function chainCoreExtrinsicRows(
  columns: string,
  network: string,
  keys: readonly (readonly [number, number])[],
  /** Only the row with this hash, hex without 0x. */
  hash: string | null = null,
): { sql: string; params: unknown[] } {
  const check = hash === null ? "" : " AND x.extrinsic_hash = decode(?, 'hex')";
  const runs = keyClusters(keys);
  const params: unknown[] = [];
  if (runs.length > 4) {
    // Sparse pages (root calls are the measured case): a UNION arm per key
    // made PostgreSQL plan and JIT hundreds of subqueries. Exact VALUES keys
    // keep every lookup primary-key bounded without opening the block window
    // between them. The key columns are named apart from the row's so the
    // caller's unqualified projection resolves to r alone: beside a k that
    // also exposed block_number, PostgreSQL failed the select as ambiguous
    // (#14212). The LIMIT keeps the lateral from being pulled up into a hash
    // join whose build side decompressed every chunk the key list spans
    // (#14213's run); the primary key holds at most one row a key, so it
    // reads the same rows one nested-loop probe each. The join pins r's key
    // to k's, so ordering by either is the same order.
    params.push(network);
    if (hash !== null) params.push(hash);
    const tuples = runs.flat().map(([block, index]) => `(${block}, ${index})`);
    return {
      sql:
        `SELECT ${columns} FROM (VALUES ${tuples.join(", ")}) AS k (key_block, key_index) ` +
        `CROSS JOIN LATERAL (${CHAIN_CORE_EXTRINSIC_ROW} WHERE x.network_id = ? ` +
        `AND x.block_number = k.key_block AND x.extrinsic_index = k.key_index${check} LIMIT 1) r ` +
        "ORDER BY k.key_block DESC, k.key_index DESC",
      params,
    };
  }
  const lookups = runs.map((run) => {
    if (run.length === 1) {
      params.push(network, run[0]![0], run[0]![1]);
      if (hash !== null) params.push(hash);
      return (
        `(${CHAIN_CORE_EXTRINSIC_ROW} WHERE x.network_id = ? AND x.block_number = ? ` +
        `AND x.extrinsic_index = ?${check})`
      );
    }
    // One disjunct of exact (block, index) equalities a key, under the
    // shared network: a compressed chunk reads this as its per-key batch
    // selections and decompresses each batch once. The planner serves an
    // open chunk from the block-number index whatever shape carries the
    // keys — a block range and this disjunct measured the same buffers —
    // so what an open chunk buys here is the one statement, not the pages.
    const probe = "(x.block_number = ? AND x.extrinsic_index = ?)";
    params.push(network, ...run.flat());
    if (hash !== null) params.push(hash);
    return (
      `(${CHAIN_CORE_EXTRINSIC_ROW} WHERE x.network_id = ? AND (` +
      run.map(() => probe).join(" OR ") +
      `)${check})`
    );
  });
  return {
    sql:
      `SELECT ${columns} FROM (` +
      lookups.join(" UNION ALL ") +
      ") r ORDER BY block_number DESC, extrinsic_index DESC",
    params,
  };
}

/** (network, hash hex without 0x): the keys whose hash starts as this one
 * does (migration 0064's extrinsic_hashes), newest first; the row render
 * confirms the whole hash. */
export const CHAIN_CORE_EXTRINSIC_HASH_KEYS =
  "SELECT block_number, extrinsic_index FROM chain.extrinsic_hashes " +
  "WHERE network_id = ? AND hash_prefix = chain.hash_prefix(decode(?, 'hex')) " +
  "ORDER BY block_number DESC, extrinsic_index DESC LIMIT 8";

/** (network): the newest block the chain core holds and its own time, through
 * the base table's primary key -- the chain-detail lane's heartbeat
 * (src/chain-detail-staleness-watchdog.ts). */
export const CHAIN_CORE_NEWEST_BLOCK_SQL =
  "SELECT block_number AS head, chain.epoch_ms(COALESCE(produced_at, observed_at)) AS latest " +
  "FROM chain.blocks WHERE network_id = ? ORDER BY block_number DESC LIMIT 1";

/**
 * The indexer-lag card (src/indexer-lag.ts) in one statement, over the newest
 * blocks the chain core holds (network, window), read newest first through
 * the primary key.
 *
 * Percentiles come from a ROW_NUMBER window rather than a sort-and-offset per
 * quantile: three `LIMIT 1 OFFSET n` subqueries would scan the window three
 * more times for numbers that all fall out of a single ranking. `MAX(CASE WHEN
 * rn <= k THEN l END)` is the value at rank k -- the largest lag among the k
 * smallest, which is the nearest-rank definition.
 *
 * The `(n * 95 + 99) / 100` form is integer arithmetic that rounds UP, so p95
 * on a short window names a real row rather than truncating toward p94. On a
 * single-row window every quantile is that row, which is correct.
 */
export const CHAIN_CORE_INDEXER_LAG_SQL =
  "WITH recent AS (" +
  "SELECT block_number, chain.epoch_ms(COALESCE(produced_at, observed_at)) AS observed, " +
  "chain.epoch_ms(synced_at) AS synced FROM chain.blocks " +
  "WHERE network_id = ? ORDER BY block_number DESC LIMIT ?" +
  "), lag AS (" +
  "SELECT synced - observed AS l FROM recent WHERE synced IS NOT NULL" +
  "), ranked AS (" +
  "SELECT l, ROW_NUMBER() OVER (ORDER BY l) AS rn, COUNT(*) OVER () AS n" +
  " FROM lag" +
  ") SELECT n AS block_count," +
  " MIN(l) AS min_ms, MAX(l) AS max_ms, AVG(l) AS mean_ms," +
  " MAX(CASE WHEN rn <= (n + 1) / 2 THEN l END) AS p50_ms," +
  " MAX(CASE WHEN rn <= (n * 95 + 99) / 100 THEN l END) AS p95_ms," +
  " MAX(CASE WHEN rn <= (n * 99 + 99) / 100 THEN l END) AS p99_ms," +
  " (SELECT MIN(block_number) FROM recent) AS oldest_block," +
  " (SELECT MAX(block_number) FROM recent) AS newest_block," +
  " (SELECT MIN(observed) FROM recent) AS oldest_observed_at," +
  " (SELECT MAX(observed) FROM recent) AS newest_observed_at" +
  " FROM ranked GROUP BY n";
