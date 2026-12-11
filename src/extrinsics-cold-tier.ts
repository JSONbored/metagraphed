import { recordChainCoreWindowAnswer } from "./chain-core-window.ts";
import {
  hasRetainedHistoryStore,
  RetainedHistoryUnavailableError,
} from "./retained-history-store.ts";
// The extrinsic feeds from the chain core, through the canonical formatters.
// A request it cannot answer whole declines; only measured absence is empty.

import { buildAccountExtrinsics, buildExtrinsicFeed } from "./extrinsics.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import {
  chainDetailCoverage,
  loadExtrinsicsHeadHotTier,
} from "./chain-core-detail.ts";
import {
  safeBlockNumber,
  safeNameLiteral,
  safeSs58Literal,
} from "./history-readers.ts";
import { offsetBeyondEmulationCap } from "./cold-tier-offset.ts";
import type { HistoryReadEnv } from "./history-readers.ts";

export interface ExtrinsicFeedQuery {
  limit: number;
  offset?: number | null;
  /** The raw ?cursor token. Decoded with the SAME codec and arity the
   * Postgres tier uses, so tokens round-trip across tiers. */
  cursor?: unknown;
  signer?: unknown;
  module?: unknown;
  callFunction?: unknown;
  success?: unknown;
  block?: unknown;
  blockStart?: unknown;
  blockEnd?: unknown;
  from?: unknown;
  to?: unknown;
}

/** The cursor tuple every extrinsic feed pages on, mirroring data-api. */
const CURSOR_ARITY = 3;

/** Preserve public input validation before selecting either native owner. */
function validFeedQuery(query: ExtrinsicFeedQuery): boolean {
  if (query.signer != null && safeSs58Literal(query.signer) === null)
    return false;
  for (const value of [query.module, query.callFunction])
    if (value != null && safeNameLiteral(value) === null) return false;
  for (const value of [
    query.block,
    query.blockStart,
    query.blockEnd,
    query.from,
    query.to,
  ])
    if (value != null && safeBlockNumber(value) === null) return false;
  return query.success == null || typeof query.success === "boolean";
}

/** Rows for a feed-shaped query, offset emulated by over-fetch + slice. */
async function feedRows(
  env: HistoryReadEnv | null | undefined,
  query: ExtrinsicFeedQuery,
  /** Network identity of the retained history. */
  network?: ChainNetworkId,
): Promise<{
  rows: Record<string, unknown>[];
  limit: number;
  offset: number;
  nextCursor: string | null;
} | null> {
  const limit = safeBlockNumber(query.limit);
  const offset = safeBlockNumber(query.offset ?? 0);
  if (limit === null || offset === null || limit <= 0) return null;
  // Keep the published offset ceiling and its explicit decline marker.
  if (offsetBeyondEmulationCap(offset)) return null;

  if (!validFeedQuery(query)) return null;

  // The chain core holds the mainnet chain alone; no other network's
  // extrinsics are served.
  if (network !== undefined && network !== DEFAULT_CHAIN_NETWORK) return null;
  // Cursor pages never carry an offset -- the cursor already narrows past
  // prior pages -- mirroring data-api's `OFFSET only when no cursor`. An
  // offset page reads `limit + offset` rows and keeps the last `limit`.
  const cursorToken = decodeCursor(query.cursor, CURSOR_ARITY);
  const paged = cursorToken ? 0 : offset;
  const [hot, coverage] = await Promise.all([
    loadExtrinsicsHeadHotTier(env, {
      limit: limit + paged,
      ceilingObservedAt: query.to == null ? null : safeBlockNumber(query.to),
      floorObservedAt: query.from == null ? null : safeBlockNumber(query.from),
      block: query.block == null ? null : safeBlockNumber(query.block),
      cursor: cursorToken as [number, number, number] | null,
      signer: typeof query.signer === "string" ? query.signer : null,
      module: typeof query.module === "string" ? query.module : null,
      callFunction:
        typeof query.callFunction === "string" ? query.callFunction : null,
      success: typeof query.success === "boolean" ? query.success : null,
      blockStart:
        query.blockStart == null ? null : safeBlockNumber(query.blockStart),
      blockEnd: query.blockEnd == null ? null : safeBlockNumber(query.blockEnd),
    }),
    chainDetailCoverage(env),
  ]);
  // No core, or a read that failed: nothing can say what the page holds.
  if (hot === null || coverage === null) {
    if (hasRetainedHistoryStore(env))
      throw new RetainedHistoryUnavailableError();
    return null;
  }
  const floor = coverage.floor;
  // A row below the floor sits in a range the core does not hold whole.
  const windowRows = hot.filter(
    (row) => safeBlockNumber(row.block_number)! >= floor,
  );
  const rows = windowRows.slice(paged);
  // A full page, or a request starting inside the window (the whole chain
  // once the core's floor is genesis), is the whole answer.
  const start = query.block ?? query.blockStart;
  const inside =
    floor === 0 || (start != null && safeBlockNumber(start)! >= floor);
  if (inside || windowRows.length === limit + paged)
    return pageOf(rows, limit, offset);
  // A short page reaching below the floor is the window's newest rows,
  // labelled as a window answer and never presented as the whole history, as
  // an account page is (src/chain-core-account-feed.ts).
  recordChainCoreWindowAnswer();
  return { rows, limit, offset, nextCursor: null };
}

/** A page of rows, with the cursor past its last row when it is full. */
function pageOf(
  rows: Record<string, unknown>[],
  limit: number,
  offset: number,
): {
  rows: Record<string, unknown>[];
  limit: number;
  offset: number;
  nextCursor: string | null;
} {
  const tail = rows.length === limit ? rows.at(-1)! : null;
  return {
    rows,
    limit,
    offset,
    nextCursor: tail
      ? encodeCursor([
          safeBlockNumber(tail.observed_at),
          safeBlockNumber(tail.block_number),
          safeBlockNumber(tail.extrinsic_index),
        ])
      : null,
  };
}

/** The recent-extrinsic feed, and the filtered variants built on it. */
export async function loadExtrinsicFeedColdTier(
  env: HistoryReadEnv | null | undefined,
  query: ExtrinsicFeedQuery,
  /** Network identity of the retained history. */
  network?: ChainNetworkId,
): Promise<ReturnType<typeof buildExtrinsicFeed> | null> {
  const page = await feedRows(env, query, network);
  if (page === null) return null;
  return buildExtrinsicFeed(page.rows, {
    limit: page.limit,
    offset: page.offset,
    nextCursor: page.nextCursor,
  });
}

/** Signer history uses its own index, never an account-event-derived floor. */
export async function loadAccountExtrinsicsColdTier(
  env: HistoryReadEnv | null | undefined,
  ss58: string,
  page: {
    limit: number;
    offset?: number | null;
    cursor?: unknown;
    blockStart?: unknown;
    blockEnd?: unknown;
  },
  /** Network identity of the retained history. */
  network?: ChainNetworkId,
): Promise<ReturnType<typeof buildAccountExtrinsics> | null> {
  // An unusable address is a decline, not an unfiltered scan of every signer.
  if (safeSs58Literal(ss58) === null) return null;
  const rows = await feedRows(
    env,
    {
      limit: page.limit,
      offset: page.offset ?? 0,
      cursor: page.cursor,
      signer: ss58,
      blockStart: page.blockStart,
      blockEnd: page.blockEnd,
    },
    network,
  );
  if (rows === null) return null;
  return buildAccountExtrinsics(rows.rows, ss58, {
    limit: rows.limit,
    offset: rows.offset,
    nextCursor: rows.nextCursor,
  });
}
