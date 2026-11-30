// Block reads for a world with no self-hosted Postgres.
//
// TWO COLD SOURCES, ONE SEAM. The verified history lives in the R2 lakehouse
// (Iceberg, row-count-verified against the box before it was wiped) and stops
// at a known height. Everything after that height exists only in the store's
// `blocks_head`, written by the firehose head poller. The seam between them is
// that height -- a constant, not a guess:
//
//   block_number <= seam   -> R2 SQL (authoritative, full column set)
//   block_number >  seam   -> D1 blocks_head (live, reduced column set)
//
// A SEAM RATHER THAN A MERGE is the important choice. The two sources overlap
// in range (the poller was running before the export was cut), so stitching by
// "whatever D1 had" would serve observer-copied rows in a range where verified
// rows exist, silently downgrading columns for blocks we hold good data for.
// Routing on a single height makes each block come from exactly one source, so
// the boundary is reproducible instead of depending on what the poller
// happened to retain.
//
// THE HEIGHT IS RESOLVED, NOT PINNED. It used to be a wrangler var, and that
// made the seam a thing only a human could move: the decode lane extended the
// lakehouse hourly while the Worker kept routing against a constant from the
// last deploy, so every recently-decoded block served reduced columns forever
// (measured in production 2026-08-03 -- see src/decode-watermark.ts's header).
// The seam now comes from the watermark the decoder itself publishes, with the
// configured constant as a FLOOR beneath it. It is still ONE height per
// request -- resolved once and threaded through both legs -- so the "exactly
// one source per block" property is unchanged; only who chooses it moved.
//
// COLUMN COVERAGE IS NOT UNIFORM, and this module does not pretend otherwise.
// `blocks_head` carries block_number, block_hash, parent_hash, extrinsic_count
// and observed_at, plus event_count (#9417) and author (#9455) read by the
// poller itself; `spec_version` arrives via the chain_detail_blocks join below.
// Those three are READABLE above the seam but still not FILTERABLE, so a FILTER
// on them cannot be honoured here.
// Rather than answer such a filter with rows that ignore it, the store leg is
// skipped entirely for those queries and only the lakehouse range is served --
// an incomplete answer is recoverable, a wrong one is not. See
// `storeCanServe` for the exact predicate.

import {
  CHAIN_CORE_BLOCK_BY_HASH,
  CHAIN_CORE_BLOCK_BY_HEIGHT,
  CHAIN_CORE_BLOCK_NEIGHBOURS,
  chainCoreBlockFeedSql,
  chainCoreNetwork,
  chainViewsStore,
  type ChainViewsStore,
} from "./chain-core-read.ts";
import { buildBlock, buildBlockFeed, declineBlock } from "./blocks.ts";
import {
  fetchBlockRowsFromR2Sql,
  loadBlockWithEconomicsFromR2Sql,
  type BlockFeedQuery,
} from "./r2-sql-blocks.ts";
import { safeBlockNumber, safeHexLiteral } from "./history-readers.ts";
import type { BlocksHead, ChainDetailBlocks } from "../generated/db/types.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import {
  decodeBlockFeedCursor,
  encodeBlockFeedCursor,
  type BlockFeedCursor,
} from "./block-feed-cursor.ts";
import { readStore, recordOrNull } from "./read-store.ts";
import type { HistoryReadEnv } from "./history-readers.ts";
import {
  resolveArchiveBlocksSeam,
  resolveReadBlocksSeam,
} from "./blocks-seam.ts";
export {
  DEFAULT_BLOCKS_SEAM,
  blocksSeamFloor,
  resolveBlocksSeam,
} from "./blocks-seam.ts";

// `blocks_head` carries only the core columns (block_number, block_hash,
// parent_hash, extrinsic_count, observed_at). `spec_version` and the per-block
// event count live in the live-follow hot tier's coverage register
// (`chain_detail_blocks`, #9240) -- the SAME D1 database, keyed by the same
// block_number -- so reading blocks_head alone published `event_count: null`
// for every block above the seam even though the count was sitting one join
// away. The UI renders that null as `0`, so a block with 320 events showed
// "Events 0" while the same page's pallet breakdown (fed by /chain-events off
// the hot tier) said 320.
//
// LEFT, never INNER: the hot tier keeps a SHORTER window than blocks_head
// (measured 2026-08-04: chain_detail_blocks 8,769,690-8,771,490 vs blocks_head
// 8,755,245-8,771,492). A block the hot tier has pruned past must still return
// its core columns with an honest null count -- null means "not known here",
// which is exactly what it meant before, just no longer for blocks the register
// does hold.
//
// `event_count` is the RAW pallet-event count, matching what the lakehouse
// column of that name means below the seam: verified on block 8,771,000, where
// the lakehouse reports 268 and /chain-events counts 268. That is
// `chain_event_count`, NOT `account_event_count` (the curated subset).
const STORE_SELECT =
  "b.block_number, b.block_hash, b.parent_hash, b.extrinsic_count, " +
  "b.observed_at, b.author, c.spec_version AS spec_version, " +
  // COALESCE, indexer first (#9417): chain_detail_blocks' count comes from a
  // full SCALE decode of every event, blocks_head's from the Vec length prefix
  // the head poller reads. Both are exact and they agree; the decode is
  // preferred purely because it is the same number the rest of the detail
  // surface is built from. The poller's copy is what covers the seconds
  // between a block being seen and being decoded -- the window that used to
  // publish null and render "Events 0".
  "COALESCE(c.chain_event_count, b.event_count) AS event_count, " +
  // Both current schemas carry these columns. Keep the projection portable:
  // D1 executes SQLite directly and cannot evaluate Postgres row-to-JSON.
  "CASE " +
  // The cutoff is bound by each caller. Keeping wall-clock arithmetic out of
  // SQL preserves this reader across both supported stores and makes the
  // five-minute pending window deterministic in tests.
  "WHEN c.block_number IS NULL AND b.observed_at >= ? THEN 'pending' " +
  "WHEN c.block_number IS NULL THEN 'unavailable' " +
  "WHEN c.economics_complete = TRUE THEN 'complete' " +
  "ELSE 'unavailable' END AS decode_status, " +
  "CAST(c.native_transfer_tao AS TEXT) AS native_transfer_tao, " +
  "CAST(c.stake_flow_tao AS TEXT) AS stake_flow_tao, " +
  "CAST(c.economic_activity_tao AS TEXT) AS economic_activity_tao, " +
  "CAST(c.fee_tao AS TEXT) AS fee_tao, " +
  "CAST(c.tip_tao AS TEXT) AS tip_tao, " +
  "CAST(c.issuance_tao AS TEXT) AS issuance_tao, " +
  "c.subnet_ids AS subnet_ids";
/**
 * What STORE_SELECT returns: a JOIN projection, not either table.
 *
 * Every field takes its type by INDEXED ACCESS from the generated table it
 * actually comes from, so a renamed or retyped column on either side of the
 * join is a compile error here (#10261). Written as its own interface rather
 * than `Pick<BlocksHead, ...> & { ... }` deliberately: an alias-and-widen of a
 * generated type is what validate:type-duplicates exists to refuse, and it is
 * right to -- a field a PRODUCER adds belongs in the schema. This adds none:
 * it is the shape of a query over two tables, which is a third thing.
 */
interface BlockSeamRow {
  block_number: BlocksHead["block_number"];
  block_hash: BlocksHead["block_hash"];
  parent_hash: BlocksHead["parent_hash"];
  extrinsic_count: BlocksHead["extrinsic_count"];
  observed_at: BlocksHead["observed_at"];
  author: BlocksHead["author"];
  /** COALESCE(c.chain_event_count, b.event_count) -- either side answers. */
  event_count:
    ChainDetailBlocks["chain_event_count"] | BlocksHead["event_count"];
  spec_version: ChainDetailBlocks["spec_version"];
  decode_status: "pending" | "complete" | "unavailable";
  native_transfer_tao: string | null;
  stake_flow_tao: string | null;
  economic_activity_tao: string | null;
  fee_tao: string | null;
  tip_tao: string | null;
  issuance_tao: string | null;
  subnet_ids: unknown;
}

const STORE_FROM =
  "blocks_head b LEFT JOIN chain_detail_blocks c " +
  "ON c.block_number = b.block_number";

/** Both tables STORE_FROM joins. D1 owns them together or the read stays where
 *  it is: a LEFT JOIN with one side in the other store returns rows with every
 *  `c.` column null, which reads exactly like a block the hot lane never
 *  wrote -- a wrong answer with a valid shape. */
const BLOCKS_SEAM_TABLES = ["blocks_head", "chain_detail_blocks"] as const;

/** Rows above the seam from the chain core, newest first: the store leg's
 * filters and cursor, plus the spec version and event floor it can answer
 * because it holds them. The caller never sends it an author filter, which it
 * cannot answer and leaves to the lakehouse rather than answering empty. */
async function chainCoreHeadRows(
  core: ChainViewsStore,
  query: BlockFeedQuery,
  cursor: BlockFeedCursor | null,
  seam: number,
  want: number,
): Promise<Record<string, unknown>[] | null> {
  const where: string[] = ["network_id = ?", "block_number > ?"];
  const params: unknown[] = [chainCoreNetwork(DEFAULT_CHAIN_NETWORK), seam];
  if (cursor) {
    if (cursor.mode === "observed") {
      where.push("(observed_at, block_number) < (?, ?)");
      params.push(cursor.observed, cursor.height);
    } else if (cursor.height === null) {
      return [];
    } else {
      where.push("block_number < ?");
      params.push(cursor.height);
    }
  }
  for (const [value, clause] of [
    [query.blockStart, "block_number >= ?"],
    [query.blockEnd, "block_number <= ?"],
    [query.from, "observed_at >= ?"],
    [query.to, "observed_at <= ?"],
    [query.minExtrinsics, "extrinsic_count >= ?"],
    [query.specVersion, "spec_version = ?"],
    [query.minEvents, "chain_event_count >= ?"],
  ] as [unknown, string][]) {
    if (value == null) continue;
    const n = safeBlockNumber(value);
    if (n === null) return null;
    where.push(clause);
    params.push(n);
  }
  try {
    const rows = await core.query<BlockSeamRow>(
      chainCoreBlockFeedSql(where, cursor?.mode === "observed"),
      [...params, want],
    );
    return rows.map((row) => ({ ...row }));
  } catch {
    return null;
  }
}

/**
 * Whether the store leg can honour this query at all. Filters over columns the
 * leg cannot evaluate for EVERY row in its range must NOT be silently
 * dropped, so their presence disqualifies the leg rather than being ignored.
 *
 * `spec_version` and `event_count` are now READABLE via the
 * chain_detail_blocks join above, but they are still not FILTERABLE here: the
 * hot tier's window is shorter than blocks_head's range, so a block outside it
 * joins to null and would be silently excluded by `spec_version = ?` or
 * `event_count >= ?` -- dropping rows the caller never excluded. Being able to
 * report a value is not the same as being able to filter on it.
 *
 * `author` (#9455) is now readable here too, and stays non-filterable for the
 * same class of reason: rows written before the poller began deriving it hold
 * null, so `author = ?` would silently drop blocks whose producer simply was
 * not recorded yet rather than blocks with a different producer. The lakehouse
 * leg answers author filters completely for all decoded history; the only
 * blocks it cannot cover are the ~10-20 minutes above the seam, and an
 * incomplete answer is recoverable where a wrong one is not.
 */
export function storeCanServe(query: BlockFeedQuery): boolean {
  return (
    query.author == null && query.specVersion == null && query.minEvents == null
  );
}

/** Rows above the seam, newest first. Bound parameters throughout — D1 had
 * them, so unlike the R2 SQL leg there is no literal-building here. */
async function storeHeadRows(
  env: HistoryReadEnv | null | undefined,
  query: BlockFeedQuery,
  cursor: BlockFeedCursor | null,
  seam: number,
  want: number,
): Promise<Record<string, unknown>[] | null> {
  const core = chainViewsStore(env);
  if (core) return chainCoreHeadRows(core, query, cursor, seam, want);
  const db = readStore(env, BLOCKS_SEAM_TABLES);
  if (!db?.query || want <= 0) return null;

  // Every predicate is qualified to `b`: block_number, observed_at and
  // extrinsic_count all exist on BOTH sides of the join, so an unqualified
  // reference is an "ambiguous column name" error, not a silent wrong answer.
  const where: string[] = ["b.block_number > ?"];
  const params: unknown[] = [seam];
  if (cursor) {
    if (cursor.mode === "observed") {
      where.push("(b.observed_at, b.block_number) < (?, ?)");
      params.push(cursor.observed, cursor.height);
    } else if (cursor.height === null) {
      return [];
    } else {
      where.push("b.block_number < ?");
      params.push(cursor.height);
    }
  }
  for (const [value, clause] of [
    [query.blockStart, "b.block_number >= ?"],
    [query.blockEnd, "b.block_number <= ?"],
    [query.from, "b.observed_at >= ?"],
    [query.to, "b.observed_at <= ?"],
    [query.minExtrinsics, "b.extrinsic_count >= ?"],
  ] as [unknown, string][]) {
    if (value == null) continue;
    const n = safeBlockNumber(value);
    // Decline the leg rather than drop an unparseable filter: dropping it
    // would return rows the caller explicitly excluded.
    if (n === null) return null;
    where.push(clause);
    params.push(n);
  }

  try {
    return (await db.query(
      `SELECT ${STORE_SELECT} FROM ${STORE_FROM} WHERE ${where.join(" AND ")}
       ORDER BY ${cursor?.mode === "observed" ? "b.observed_at DESC, b.block_number DESC" : "b.block_number DESC"} LIMIT ?`,
      [Date.now() - 300_000, ...params, want],
    )) as Record<string, unknown>[];
  } catch {
    // A cold or unbound D1 must not fail the request: the lakehouse leg below
    // still has every block up to the seam.
    return null;
  }
}

/**
 * The block feed, stitched across both sources. A configured history owner
 * must answer or raise history_unavailable; missing history is not an empty feed.
 */
export async function loadBlockFeedColdTier(
  env: HistoryReadEnv | null | undefined,
  query: BlockFeedQuery,
  /** Which chain to read (#8700). Off mainnet there is no hot tier, so the
   * whole feed comes from that network's lakehouse namespace. */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ReturnType<typeof buildBlockFeed> | null> {
  const limit = safeBlockNumber(query.limit);
  const offset = safeBlockNumber(query.offset ?? 0);
  if (limit === null || offset === null || limit <= 0) return null;

  const cursor = decodeBlockFeedCursor(query.cursor);

  // An inverted range matches nothing, at any height, in either source. Answer
  // it here rather than issuing two queries to prove an impossible result --
  // the same reason the D1-era handler short-circuited it, and the reason a
  // public caller cannot use one to amplify cost.
  const lo =
    query.blockStart == null ? null : safeBlockNumber(query.blockStart);
  const hi = query.blockEnd == null ? null : safeBlockNumber(query.blockEnd);
  if (lo !== null && hi !== null && lo > hi) {
    return buildBlockFeed([], { limit, offset, nextCursor: null });
  }

  // One seam for the whole page, bounded by the range's own top: a range
  // inside the configured floor asks only the chain core's floor, never the
  // watermark (src/blocks-seam.ts). A filter the store leg cannot answer (the
  // chain core holds no author) keeps the archive's own seam: the blocks
  // above the core's floor that the archive holds are still its to answer.
  const storeAnswers =
    storeCanServe(query) ||
    (chainViewsStore(env) !== null && query.author == null);
  const seam = storeAnswers
    ? await resolveReadBlocksSeam(env, {}, network, hi)
    : await resolveArchiveBlocksSeam(env, {}, network, hi);
  // Cursor pages never carry an offset (the cursor already narrows past prior
  // pages), mirroring data-api. Both legs are asked for the full window and
  // the slice happens once, after they are concatenated, because the rows an
  // offset skips may live in either source.
  const paged = cursor ? 0 : offset;
  const want = limit + paged;

  // The D1 leg is mainnet's alone: its rows have no network dimension, so
  // consulting it for another chain would splice mainnet blocks into that
  // chain's feed -- indistinguishable from real ones, since both are just
  // heights and hashes.
  const mainnet = network === DEFAULT_CHAIN_NETWORK;
  const stored =
    mainnet && (hi === null || hi > seam) && storeAnswers
      ? await storeHeadRows(env, query, cursor, seam, want)
      : [];

  let rows = stored ?? [];
  // A store leg that failed leaves the lake its own seam: the blocks above
  // the core's floor it holds are still its to serve, rather than a page
  // that stops at the floor.
  const lakeSeam =
    mainnet && stored === null
      ? await resolveArchiveBlocksSeam(env, {}, network, hi)
      : seam;
  // The lake leg holds nothing for a range starting above its seam, nor
  // anything at all under a seam below 0 (a chain core holding every block
  // from genesis). With the store leg failed too, nothing answered: decline.
  const lakeHolds =
    !mainnet || (lakeSeam >= 0 && (lo === null || lo <= lakeSeam));
  if (stored === null && !lakeHolds) return null;
  if (rows.length < want && lakeHolds) {
    // Continue strictly BELOW whatever the head leg returned so a block cannot
    // appear twice. With head rows, the continuation is the last row's OWN
    // cursor token -- the exact mechanism a client would use, already tighter
    // than any cursor the caller sent (the store leg consumed it). With none,
    // an exclusive block ceiling at the seam bounds the lake leg instead.
    const lastHead = rows.length ? rows[rows.length - 1]! : null;
    const continuation = lastHead
      ? encodeBlockFeedCursor(lastHead, cursor)
      : null;
    // RAW rows, deliberately: they are formatted once below, together with the
    // store rows, so both sources go through the formatter exactly the same way.
    const lake = await fetchBlockRowsFromR2Sql(
      env,
      {
        ...query,
        limit: want - rows.length,
        offset: 0,
        cursor: continuation ?? query.cursor,
        // The ceiling exists only to stop the lake leg re-serving rows the store leg
        // already covered. Off mainnet there IS no D1 leg, so there is nothing to
        // exclude and a ceiling would be actively wrong: the seam is 0 there, so
        // `block_number < seam + 1` would cap the whole feed at block 0.
        ceilingBlock:
          network !== DEFAULT_CHAIN_NETWORK ||
          (lastHead && cursor?.mode === "observed")
            ? null
            : lakeSeam + 1,
      },
      network,
    );
    if (lake === null && rows.length === 0) return null;
    if (lake) rows = rows.concat(lake.rows);
  }

  const page = paged > 0 ? rows.slice(paged) : rows;
  const last = page.length === limit ? page[page.length - 1] : null;
  const nextCursor = last ? encodeBlockFeedCursor(last, cursor) : null;
  return buildBlockFeed(page, { limit, offset, nextCursor });
}

/**
 * One block by height or hash, from whichever cold source owns it. A height
 * above the seam is the store's; at or below it is the lakehouse's. A hash could be
 * either, so D1 is asked first and the lakehouse answers if it misses.
 */
export async function loadBlockColdTier(
  env: HistoryReadEnv | null | undefined,
  ref: string,
  /** Which chain to read (#8700). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ReturnType<typeof buildBlock> | null> {
  const asNumber = safeBlockNumber(ref);
  const asHash = asNumber === null ? safeHexLiteral(ref) : null;
  if (asNumber === null && asHash === null) return null;

  // "Above the seam" means "the chain core or the hot store owns it, not the
  // lakehouse" -- a statement that is only true on mainnet, because only
  // mainnet HAS a store tier. Off mainnet the lakehouse is the sole source at
  // every height, so nothing is ever above the seam.
  //
  // Guarding on the network rather than on the seam VALUE, because the value
  // is 0 there (see resolveBlocksSeam) and `n > 0` is true for every real
  // block — which made every testnet block short-circuit to an empty result at
  // the `if (aboveSeam)` below, without ever reaching the lakehouse that had
  // it. The feed did not share the bug: it uses the seam as a ceiling, not as
  // a source switch, so the same 0 meant the right thing there.
  //
  // The seam is bounded by the height itself. The configured floor used to
  // send every height inside it straight to the lakehouse, chain core or not:
  // block 9,450,123 took 6.4 s and 59 archive reads while the core held it
  // (measured 2026-11-30). Now a height inside the floor asks the core's
  // floor alone -- still no watermark read -- and one above it the full
  // seam. Hashes have no seam decision at all: the hot store first, then the
  // lakehouse.
  const mainnet = network === DEFAULT_CHAIN_NETWORK;
  const aboveSeam =
    asNumber !== null &&
    mainnet &&
    asNumber > (await resolveReadBlocksSeam(env, {}, network, asNumber));
  if (asNumber !== null && !aboveSeam) {
    return loadBlockWithEconomicsFromR2Sql(env, ref, network);
  }

  // Mainnet-only, for the same reason the feed's head leg is.
  const db = mainnet ? readStore(env, BLOCKS_SEAM_TABLES) : undefined;
  const core = mainnet ? chainViewsStore(env) : null;
  if (
    core &&
    (aboveSeam || (asHash !== null && /^0x[0-9a-f]{64}$/.test(asHash)))
  ) {
    try {
      // A hash resolves through the base table's own index: the view renders
      // the hash as text, which no index of it can answer.
      const rows = await core.query<BlockSeamRow>(
        asNumber !== null
          ? CHAIN_CORE_BLOCK_BY_HEIGHT
          : CHAIN_CORE_BLOCK_BY_HASH,
        asNumber !== null
          ? [chainCoreNetwork(network), asNumber]
          : [
              chainCoreNetwork(network),
              chainCoreNetwork(network),
              asHash!.slice(2),
            ],
      );
      const row = rows[0];
      if (row)
        return buildBlock(
          recordOrNull(row),
          ref,
          await coreNeighbours(core, network, row.block_number),
        );
    } catch {
      // A failed read is no evidence of absence. A height the archive's own
      // seam covers is still its to answer; any other declines.
      if (aboveSeam) {
        const archived = await resolveArchiveBlocksSeam(
          env,
          {},
          network,
          asNumber,
        );
        return asNumber! <= archived
          ? loadBlockWithEconomicsFromR2Sql(env, ref, network)
          : declineBlock(ref);
      }
    }
    if (aboveSeam) return buildBlock(undefined, ref);
  }
  if (db?.query && (aboveSeam || asHash !== null)) {
    try {
      const predicate =
        asNumber !== null ? "b.block_number = ?" : "lower(b.block_hash) = ?";
      const value = asNumber !== null ? asNumber : asHash!;
      const rows = await db.query<BlockSeamRow>(
        `SELECT ${STORE_SELECT} FROM ${STORE_FROM} WHERE ${predicate} LIMIT 1`,
        [Date.now() - 300_000, value],
      );
      const row = rows[0];
      if (row) return buildBlock(recordOrNull(row), ref);
    } catch {
      // Only the hot store can answer above the seam. A failed read is not
      // evidence that the block is absent; keep that distinction observable.
      if (aboveSeam) return declineBlock(ref);
      // A hash may still belong to retained history.
    }
  }

  // A height above the seam that D1 did not have is a genuine miss, not a
  // reason to scan the lakehouse for a block it cannot contain.
  if (aboveSeam) return buildBlock(undefined, ref);
  return loadBlockWithEconomicsFromR2Sql(env, ref, network);
}

/** The heights either side of `height` the chain core holds, for the block
 * page's navigation, as the archive derives them from the heights it holds.
 * A failed read leaves them unknown rather than failing the block. */
async function coreNeighbours(
  core: ChainViewsStore,
  network: ChainNetworkId,
  height: unknown,
): Promise<{ prev?: number; next?: number }> {
  const n = safeBlockNumber(height);
  if (n === null) return {};
  try {
    const held = new Set(
      (
        await core.query<{ block_number: unknown }>(
          CHAIN_CORE_BLOCK_NEIGHBOURS,
          [chainCoreNetwork(network), n - 1, n + 1],
        )
      ).map((row) => safeBlockNumber(row.block_number)),
    );
    return {
      ...(held.has(n - 1) ? { prev: n - 1 } : {}),
      ...(held.has(n + 1) ? { next: n + 1 } : {}),
    };
  } catch {
    return {};
  }
}
