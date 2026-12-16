// Block reads served from the chain core (ADR 0033), which holds finalized
// blocks from genesis. A single block is read by height or hash, with its
// neighbours, and the feed pages the core's block view. What the core cannot
// answer declines with a labelled reason rather than reading another source.

import {
  CHAIN_CORE_INDEXED_AUTHOR_FEED,
  chainCoreBlockFeedSql,
  chainCoreNetwork,
  chainViewsStore,
  type ChainViewsStore,
} from "./chain-core-read.ts";
import { buildBlock, buildBlockFeed, declineBlock } from "./blocks.ts";
import {
  blockFeedQueryIsExpressible,
  safeAuthorLiteral,
  type BlockFeedQuery,
} from "./block-feed-query.ts";
import { safeBlockNumber, safeHexLiteral } from "./history-readers.ts";
import {
  hasRetainedHistoryStore,
  requireRetainedHistoryAnswer,
} from "./retained-history-store.ts";
import { offsetBeyondEmulationCap } from "./cold-tier-offset.ts";
import type { BlocksHead, ChainDetailBlocks } from "../generated/db/types.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import {
  decodeBlockFeedCursor,
  encodeBlockFeedCursor,
  type BlockFeedCursor,
} from "./block-feed-cursor.ts";
import type { HistoryReadEnv } from "./history-readers.ts";
import { resolveReadBlocksSeam } from "./blocks-seam.ts";
import { readChainCoreBlock } from "./chain-core-block.ts";
export { DEFAULT_BLOCKS_SEAM, resolveBlocksSeam } from "./blocks-seam.ts";

/**
 * What the chain core's block read returns (chain.block_rows, src/chain-core-read.ts).
 *
 * Every field takes its type by INDEXED ACCESS from the generated table that
 * first carried it, so a renamed or retyped column is a compile error here
 * (#10261). Written as its own interface rather than an alias-and-widen of a
 * generated type, which validate:type-duplicates exists to refuse.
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

// Small, explicit ranges can prove coverage independently of the watermark.
const MAX_AUTHOR_SCAN_BLOCKS = 1_024;

type BlockAuthorFeedRow = BlockSeamRow & { author_coverage_complete?: boolean };

function coveredAuthorRows(rows: BlockAuthorFeedRow[]) {
  if (!rows[0]?.author_coverage_complete) return null;
  return rows[0].block_number === null ? [] : rows.map((row) => ({ ...row }));
}

function blockFeedFilters(
  query: BlockFeedQuery,
  observedAt: string,
  eventCount: string,
) {
  const where: string[] = [];
  const params: number[] = [];
  // Exclude the untimed genesis block before applying the page limit.
  if (query.from != null || query.to != null) where.push("block_number > 0");
  for (const [value, clause] of [
    [query.blockStart, "block_number >= ?"],
    [query.blockEnd, "block_number <= ?"],
    [query.from, `${observedAt} >= ?`],
    [query.to, `${observedAt} <= ?`],
    [query.minExtrinsics, "extrinsic_count >= ?"],
    [query.specVersion, "spec_version = ?"],
    [query.minEvents, `${eventCount} >= ?`],
  ] as const) {
    if (value == null) continue;
    const n = safeBlockNumber(value);
    if (n === null) return null;
    where.push(clause);
    params.push(n);
  }
  return { where, params };
}

/** Rows from the chain core, newest first. An author scan has its own bounds
 * and must prove coverage for the whole interval before it can serve a page. */
async function chainCoreHeadRows(
  core: ChainViewsStore,
  query: BlockFeedQuery,
  cursor: BlockFeedCursor | null,
  seam: number,
  want: number,
  authorScan?: { author: string; from: number; through: number },
): Promise<Record<string, unknown>[] | null> {
  const where: string[] = ["network_id = ?", "block_number > ?"];
  const network = chainCoreNetwork(DEFAULT_CHAIN_NETWORK);
  const params: unknown[] = [network, seam];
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
  const filters = blockFeedFilters(query, "observed_at", "chain_event_count");
  if (!filters) return null;
  where.push(...filters.where);
  params.push(...filters.params);
  if (authorScan) {
    where.push("author = ?");
    params.push(authorScan.author);
    const { from, through } = authorScan;
    params.unshift(through - from + 1, network, from, through);
  }
  try {
    const rows = await core.query<BlockAuthorFeedRow>(
      chainCoreBlockFeedSql(where, cursor?.mode === "observed", !!authorScan),
      [...params, want],
    );
    return authorScan
      ? coveredAuthorRows(rows)
      : rows.map((row) => ({ ...row }));
  } catch {
    return null;
  }
}

/** Only the author, height bounds and a height cursor reach the index: each
 * is part of its key order, so a page costs the coverage check plus `want`
 * index entries. Any other filter or an observed-time order could walk the
 * author's whole history, and keeps the route's previous answer. */
function indexedAuthorQuery(
  query: BlockFeedQuery,
  cursor: BlockFeedCursor | null,
) {
  if (cursor && (cursor.mode === "observed" || cursor.height == null))
    return false;
  return (
    query.from == null &&
    query.to == null &&
    query.minExtrinsics == null &&
    query.specVersion == null &&
    query.minEvents == null
  );
}

async function chainCoreIndexedAuthorRows(
  core: ChainViewsStore,
  cursor: BlockFeedCursor | null,
  bounds: { author: string; from: number; through: number | null },
  want: number,
) {
  try {
    const rows = await core.query<BlockAuthorFeedRow>(
      CHAIN_CORE_INDEXED_AUTHOR_FEED,
      [
        bounds.from,
        bounds.through,
        cursor ? cursor.height! - 1 : null,
        chainCoreNetwork(DEFAULT_CHAIN_NETWORK),
        bounds.author,
        want,
      ],
    );
    return coveredAuthorRows(rows);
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
 * not recorded yet rather than blocks with a different producer. An author
 * filter is answered by the chain core's author index or declines; an
 * incomplete answer is recoverable where a wrong one is not. A bounded
 * native scan can independently prove attribution for its requested span.
 */
export function storeCanServe(query: BlockFeedQuery): boolean {
  return (
    query.author == null && query.specVersion == null && query.minEvents == null
  );
}

/** Rows above the seam, newest first, from the chain core; null without one. */
async function storeHeadRows(
  env: HistoryReadEnv | null | undefined,
  query: BlockFeedQuery,
  cursor: BlockFeedCursor | null,
  seam: number,
  want: number,
): Promise<Record<string, unknown>[] | null> {
  const core = chainViewsStore(env);
  return core ? chainCoreHeadRows(core, query, cursor, seam, want) : null;
}

function formatBlockFeedPage(
  rows: Record<string, unknown>[],
  limit: number,
  offset: number,
  cursor: BlockFeedCursor | null,
): ReturnType<typeof buildBlockFeed> {
  const page = !cursor && offset > 0 ? rows.slice(offset) : rows;
  const last = page.length === limit ? page[page.length - 1] : null;
  const nextCursor = last ? encodeBlockFeedCursor(last, cursor) : null;
  return buildBlockFeed(page, { limit, offset, nextCursor });
}

/**
 * The block feed from the chain core. A configured history owner
 * must answer or raise history_unavailable; missing history is not an empty feed.
 */
export async function loadBlockFeedColdTier(
  env: HistoryReadEnv | null | undefined,
  query: BlockFeedQuery,
  /** Which chain to read (#8700). Off mainnet the chain core holds nothing,
   * so the feed declines. */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ReturnType<typeof buildBlockFeed> | null> {
  const limit = safeBlockNumber(query.limit);
  const offset = safeBlockNumber(query.offset ?? 0);
  if (limit === null || offset === null || limit <= 0) return null;
  if (!blockFeedQueryIsExpressible(query)) return null;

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

  // Cursor pages never carry an offset; the cursor already seeks past the
  // last row. For an offset, fetch enough to slice once after the sources join.
  const want = limit + (cursor ? 0 : offset);
  const mainnet = network === DEFAULT_CHAIN_NETWORK;
  const author = safeAuthorLiteral(query.author);
  if (mainnet && author) {
    const core = chainViewsStore(env);
    if (
      core &&
      lo !== null &&
      hi !== null &&
      hi - lo < MAX_AUTHOR_SCAN_BLOCKS
    ) {
      const rows = await chainCoreHeadRows(
        core,
        query,
        cursor,
        -1,
        Math.min(want, hi - lo + 1),
        { author, from: lo, through: hi },
      );
      if (rows !== null)
        return formatBlockFeedPage(rows, limit, offset, cursor);
    }
    if (
      core &&
      indexedAuthorQuery(query, cursor) &&
      (cursor || !offsetBeyondEmulationCap(offset))
    ) {
      const rows = await chainCoreIndexedAuthorRows(
        core,
        cursor,
        { author, from: lo ?? 0, through: hi },
        want,
      );
      if (rows !== null)
        return formatBlockFeedPage(rows, limit, offset, cursor);
    }
  }

  // The chain core is the feed's one source: the archive's block feed had no
  // writer and is gone. A filter the core leg cannot answer, a core that is
  // absent or failed, or a page that runs below the core's floor has nothing
  // else to read, so a configured history owner says history_unavailable
  // rather than answering a short page that would read as the end of the
  // chain.
  const unavailable = async () => {
    await requireRetainedHistoryAnswer(env, Promise.resolve(null));
    return null;
  };
  const storeAnswers =
    storeCanServe(query) ||
    (chainViewsStore(env) !== null && query.author == null);
  if (!mainnet || !storeAnswers) return unavailable();
  // One seam for the whole page, bounded by the range's own top: a range
  // inside the default floor asks only the chain core's floor, never the
  // watermark (src/blocks-seam.ts).
  const seam = await resolveReadBlocksSeam(env, {}, network, hi);
  if (hi !== null && hi <= seam) return unavailable();
  const rows = await storeHeadRows(env, query, cursor, seam, want);
  if (rows === null) return unavailable();
  if (rows.length < want && seam >= 0 && (lo === null || lo <= seam)) {
    // The rest of the page lies below the core's floor. With no history owner
    // configured the core's rows are all there is to serve.
    await requireRetainedHistoryAnswer(env, Promise.resolve(null));
    if (rows.length === 0) return null;
  }
  return formatBlockFeedPage(rows, limit, offset, cursor);
}

/**
 * One block by height or hash, from the chain core, which keeps every block's
 * header from genesis (ADR 0033). A ref it does not hold is a genuine miss; a
 * failed read declines rather than reading as absence. Off mainnet no chain
 * core holds blocks, so a ref there declines.
 */
export async function loadBlockColdTier(
  env: HistoryReadEnv | null | undefined,
  ref: string,
  /** Which chain to read (#8700). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ReturnType<typeof buildBlock> | null> {
  const asNumber = safeBlockNumber(ref);
  const asHash = asNumber === null ? safeHexLiteral(ref) : null;
  // A hash shorter than a block hash names no block.
  if (asNumber === null && !/^0x[0-9a-f]{64}$/.test(asHash ?? "")) return null;
  let found;
  try {
    found = await readChainCoreBlock(env, network, asNumber ?? asHash!);
  } catch {
    return declineBlock(ref);
  }
  if (found === undefined)
    return hasRetainedHistoryStore(env) ? declineBlock(ref) : null;
  if (found === null) return buildBlock(undefined, ref);
  return buildBlock(found.row, ref, found.neighbours);
}
