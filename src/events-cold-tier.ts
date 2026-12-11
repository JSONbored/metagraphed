// Native account and raw-event readers preserve the shared formatters, filters
// and cursor contracts. Missing or invalid coverage declines the whole read.
import { buildAccountEvents, buildSubnetEvents } from "./account-events.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { type ChainNetworkId } from "./chain-network.ts";
interface FeedKeyed {
  observed_at?: unknown;
  block_number?: unknown;
  event_index?: unknown;
}
import {
  safeBlockNumber,
  safeNameLiteral,
  safeSs58Literal,
} from "./history-readers.ts";
import { offsetBeyondEmulationCap } from "./cold-tier-offset.ts";
import type { HistoryReadEnv } from "./history-readers.ts";
import { loadIndexedAccountFeedPage } from "./indexed-account-feeds.ts";
import type { AccountFeedSelector } from "./history-account-feed.ts";

/** The 3-part key the account-events feed pages on, mirroring data-api. */
const CURSOR_ARITY = 3;

export interface AccountEventsQuery {
  limit: number;
  offset?: number | null;
  cursor?: unknown;
  kind?: unknown;
  netuid?: unknown;
  blockStart?: unknown;
  blockEnd?: unknown;
}

/** Called after the route's existing literal validation and cursor decoder. */
function indexedEventFilters(
  query: AccountEventsQuery,
  cursor: number[] | null,
): Pick<
  AccountFeedSelector,
  "kind" | "netuid" | "blockStart" | "blockEnd" | "cursor"
> {
  return {
    kind: query.kind == null ? null : String(query.kind),
    netuid: query.netuid == null ? null : Number(query.netuid),
    blockStart: query.blockStart == null ? undefined : Number(query.blockStart),
    blockEnd: query.blockEnd == null ? undefined : Number(query.blockEnd),
    cursor: cursor ? [cursor[0], cursor[1], cursor[2]] : null,
  };
}

export async function loadAccountEventsColdTier(
  env: HistoryReadEnv | null | undefined,
  ss58: string,
  query: AccountEventsQuery,
  /** Which chain's lakehouse namespace to read (#8700). */
  network?: ChainNetworkId,
): Promise<ReturnType<typeof buildAccountEvents> | null> {
  const limit = safeBlockNumber(query.limit);
  const offset = safeBlockNumber(query.offset ?? 0);
  if (limit === null || offset === null || limit <= 0) return null;
  if (offsetBeyondEmulationCap(offset)) return null;

  // An unusable address is a decline, not an unfiltered scan of every account.
  const addr = safeSs58Literal(ss58);
  if (addr === null) return null;

  if (query.kind != null) {
    const kind = safeNameLiteral(query.kind);
    if (kind === null) return null;
  }
  for (const [value] of [
    [query.netuid, "netuid ="],
    [query.blockStart, "block_number >="],
    [query.blockEnd, "block_number <="],
  ] as [unknown, string][]) {
    if (value == null) continue;
    const n = safeBlockNumber(value);
    if (n === null) return null;
  }
  const cursor = decodeCursor(query.cursor, CURSOR_ARITY);

  const paged = cursor ? 0 : offset;
  const filters = indexedEventFilters(query, cursor);
  const indexed = await loadIndexedAccountFeedPage(
    env,
    [
      { ...filters, side: "hotkey", account: ss58 },
      { ...filters, side: "coldkey", account: ss58 },
    ],
    limit,
    paged,
    network,
  );
  return indexed == null ? null : pageOf(indexed, ss58, limit, offset);
}

/** The native reader has already applied offset and cursor selection. */
function pageOf<Row extends FeedKeyed & Record<string, unknown>>(
  rows: Row[],
  ss58: string,
  limit: number,
  offset: number,
): ReturnType<typeof buildAccountEvents> {
  const page = rows;
  const last = page.length === limit ? page[page.length - 1] : null;
  const nextCursor = last
    ? encodeCursor([
        safeBlockNumber(last.observed_at),
        safeBlockNumber(last.block_number),
        safeBlockNumber(last.event_index),
      ])
    : null;
  return buildAccountEvents(page, ss58, { limit, offset, nextCursor });
}

export interface SubnetEventsQuery {
  limit: number;
  offset?: number | null;
  cursor?: unknown;
  kind?: unknown;
  blockStart?: unknown;
  blockEnd?: unknown;
}

/**
 * One subnet's events, newest first.
 *
 * NOT A PORT OF A POSTGRES QUERY — there was nothing to port. data-api never
 * registered `/api/v1/subnets/:netuid/events`, so this route's
 * tryDataApiTier call has always missed and the handler has always fallen
 * through to buildSubnetEvents([]) — the feed read empty even while the box
 * was alive. Live proof of the gap: /subnets/1/events reported event_count 0
 * while /subnets/1/stake-flow counted 1,142 stake events over the same subnet
 * and window, both derived from this one stream.
 *
 * The shape is therefore taken from the account feed above rather than from a
 * prior query: same table, same SELECT list, same newest-first ordering, and
 * the SAME 3-part (observed_at, block_number, event_index) cursor token — so a
 * client paging this feed uses tokens interchangeable with the account feed's,
 * and both hand rows to formatters that share formatAccountEvent.
 *
 * Verified against the live engine before shipping (2026-08-03): netuid = 1
 * returns real rows newest-first, `event_kind` + block-range filters compose
 * (861 rows for StakeAdded over blocks 8,700,000-8,759,336), and the tuple
 * seek continues correctly past its cursor.
 */
export async function loadSubnetEventsColdTier(
  env: HistoryReadEnv | null | undefined,
  netuid: number,
  query: SubnetEventsQuery,
  /** Which chain's lakehouse namespace to read (#8700). */
  network?: ChainNetworkId,
): Promise<ReturnType<typeof buildSubnetEvents> | null> {
  const limit = safeBlockNumber(query.limit);
  const offset = safeBlockNumber(query.offset ?? 0);
  if (limit === null || offset === null || limit <= 0) return null;
  if (offsetBeyondEmulationCap(offset)) return null;

  // An unusable netuid is a decline, not an unfiltered scan of every subnet.
  const subnet = safeBlockNumber(netuid);
  if (subnet === null) return null;

  if (query.kind != null) {
    const kind = safeNameLiteral(query.kind);
    if (kind === null) return null;
  }
  for (const [value] of [
    [query.blockStart, "block_number >="],
    [query.blockEnd, "block_number <="],
  ] as [unknown, string][]) {
    if (value == null) continue;
    const n = safeBlockNumber(value);
    if (n === null) return null;
  }
  const cursor = decodeCursor(query.cursor, CURSOR_ARITY);

  // Cursor pages never carry an offset, mirroring the account feed.
  const paged = cursor ? 0 : offset;
  const indexed = await loadIndexedAccountFeedPage(
    env,
    [
      {
        ...indexedEventFilters(query, cursor),
        netuid: subnet,
        side: "all",
        account: "*",
      },
    ],
    limit,
    paged,
    network,
  );
  if (indexed == null) return null;
  const page = indexed;
  const last = page.length === limit ? page[page.length - 1] : null;
  const nextCursor = last
    ? encodeCursor([
        safeBlockNumber(last.observed_at),
        safeBlockNumber(last.block_number),
        safeBlockNumber(last.event_index),
      ])
    : null;
  return buildSubnetEvents(page, subnet, { limit, offset, nextCursor });
}
