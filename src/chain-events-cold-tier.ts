// The all-events feed and its stats, served from the chain core (#9146, ADR
// 0033).
//
// `chain.events` is the COMPLETE event stream -- every pallet and method, from
// genesis to the head -- as opposed to `chain.account_events`, which keeps only
// the variants with an account to index. The chain core holds the events
// family whole over the range its `chain.coverage` record names, and every
// read here answers from that one database and from nothing else.
//
// COVERAGE IS THE COMPLETENESS CLAIM. A page whose block window lies inside
// the events coverage is the whole answer for that window, short or not: an
// empty page there is a measurement ("no event matches"), and the caller is
// handed a continuation to the next window. A window the coverage does not
// span is a read this tier cannot make whole, so it DECLINES (null), and the
// route answers its marked degraded empty ("could not look") instead of an
// empty that reads as measured. The two must never be confused: a sparse
// filter (`NetworkAdded`) leaves almost every window empty, and each of those
// is a real answer.
//
// A BOUNDED BLOCK WINDOW PER PAGE. Each page reads at most
// CHAIN_EVENTS_BLOCK_WINDOW blocks below its ceiling, so a filter that matches
// nothing costs one bounded index range per request rather than a scan of all
// history. The next page's ceiling is this page's floor, so a page that does
// not fill still emits `next_before` and the walk continues to genesis, where
// it ends (`next_before: null`).
//
// `block=` needs no window: one block's events are read whole, filtered, and
// paged by event index.

import {
  type ChainEventApi,
  chainEventsCoverage,
  formatChainEvent,
  loadBlockChainEventsHotTier,
  loadChainEventsHeadHotTier,
  loadChainEventsStatsHotTier,
} from "./chain-core-detail.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { safeBlockNumber, safeNameLiteral } from "./history-readers.ts";
import type { HistoryReadEnv } from "./history-readers.ts";
import { loadNativeLeasePresence } from "./lease-presence-native.ts";
import { readNextSubnetLeaseId } from "./lease-counter.ts";
import type { ArtifactStoreEnv } from "./projection-store.ts";

/**
 * How many blocks one page may scan: ~16.7 hours of chain at 12 s a block.
 * One feed page is one index range scan of at most this many blocks, so a
 * filter that matches nothing still answers in bounded time.
 */
export const CHAIN_EVENTS_BLOCK_WINDOW = 5_000;

/** data-api's 3-part key for this feed. */
const CURSOR_ARITY = 3;

export interface ChainEventsQuery {
  limit: number;
  pallet?: unknown;
  method?: unknown;
  pool_tax_netuid?: unknown;
  block?: unknown;
  extrinsic?: unknown;
  cursor?: unknown;
  before?: unknown;
}

export interface ChainEventsPage {
  count: number;
  next_before: number | null;
  next_cursor: string | null;
  events: Record<string, unknown>[];
}

/**
 * One block's already formatted events as a feed page: the same filters,
 * newest-first event order and event-index cursor the feed applies to its
 * rows, and no `before`, since an exact block has no older window.
 */
function exactBlockPage(
  events: ChainEventApi[],
  filter: {
    limit: number;
    extrinsic: number | null;
    pallet: unknown;
    method: unknown;
    cursorIndex: number | null;
  },
): ChainEventsPage {
  const rows = events
    .filter(
      (event) =>
        (filter.pallet == null || event.pallet === filter.pallet) &&
        (filter.method == null || event.method === filter.method) &&
        (filter.extrinsic === null ||
          event.extrinsic_index === filter.extrinsic) &&
        (filter.cursorIndex === null ||
          (event.event_index !== null &&
            event.event_index < filter.cursorIndex)),
    )
    .sort((a, b) => (b.event_index ?? -1) - (a.event_index ?? -1))
    .slice(0, filter.limit);
  const last = rows.length === filter.limit ? rows[rows.length - 1] : null;
  return {
    count: rows.length,
    next_before: null,
    next_cursor: last
      ? encodeCursor([
          safeBlockNumber(last.observed_at),
          safeBlockNumber(last.block_number),
          safeBlockNumber(last.event_index),
        ])
      : null,
    // A spread is an anonymous object type, which carries the implicit index
    // signature the interface itself does not.
    events: rows.map((row) => ({ ...row })),
  };
}

/**
 * Chain-core rows -> the published event shape, through THE SAME formatter
 * `/blocks/{n}/chain-events` uses, so a caller cannot tell which read
 * answered. Cursor fields are read off the RAW rows, not these: the formatter
 * is free to null `observed_at`, which would break paging at exactly the rows
 * it cannot format.
 */
function formatEvents(rows: Record<string, unknown>[]) {
  return rows.map((row) => formatChainEvent(row) ?? row) as Record<
    string,
    unknown
  >[];
}

/**
 * The parameter whose VALUE this tier cannot express, or null when the query is
 * usable.
 *
 * Split out because `loadChainEventsColdTier` returns null for two unrelated
 * reasons -- an unusable filter (the CALLER's error) and an unreachable tier
 * (ours) -- and collapsing them costs real fidelity: MCP surfaces the first as
 * `invalid_params` and GraphQL as BAD_USER_INPUT. Reading it from the same
 * guards the reader uses is what keeps the two from drifting apart.
 */
export function chainEventsQueryError(query: ChainEventsQuery): string | null {
  const limit = safeBlockNumber(query.limit);
  if (limit === null || limit <= 0) return "limit";
  for (const [value, name] of [
    [query.pallet, "pallet"],
    [query.method, "method"],
  ] as [unknown, string][]) {
    if (value != null && safeNameLiteral(value) === null) return name;
  }
  for (const [value, name] of [
    [query.block, "block"],
    [query.extrinsic, "extrinsic"],
  ] as [unknown, string][]) {
    if (value != null && safeBlockNumber(value) === null) return name;
  }
  // An extrinsic index is local to one block. The head feed has no such
  // filter, so accepting an index alone would silently return unrelated rows.
  if (query.extrinsic != null && query.block == null) return "extrinsic";
  if (query.pool_tax_netuid != null) {
    const id = safeBlockNumber(query.pool_tax_netuid);
    if (
      id === null ||
      id < 1 ||
      id > 65535 ||
      (query.pallet != null && query.pallet !== "SubtensorModule") ||
      (query.method != null && query.method !== "PoolLiquidityTaxed")
    )
      return "pool_tax_netuid";
  }
  // `before` is only read when no cursor supersedes it, so an unusable one is
  // inert -- and rejecting it there would break a caller paging by cursor who
  // still echoes its old `before`.
  if (
    query.before != null &&
    !decodeCursor(query.cursor, CURSOR_ARITY) &&
    safeBlockNumber(query.before) === null
  ) {
    return "before";
  }
  return null;
}

/**
 * One page of the all-events feed from the chain core, or null when it cannot
 * answer faithfully (an unusable query, no chain core, a failed read, or a
 * window the events coverage does not span), so the caller keeps its marked
 * schema-stable empty.
 */
export async function loadChainEventsColdTier(
  env: HistoryReadEnv | null | undefined,
  query: ChainEventsQuery,
  /** Which chain's core records to read (#8700). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ChainEventsPage | null> {
  return (await loadChainEventsPage(env, query, network))?.page ?? null;
}

/**
 * A feed page and whether its whole window is final.
 *
 * The chain core writes finalized blocks only, so a window that lies at or
 * below the coverage's head can never gain or lose a row: one block, and any
 * page a cursor or `before` pins below the head. Page 1 reads down from the
 * head itself, which moves, so it is never final.
 */
export interface FinalityPage {
  page: ChainEventsPage;
  final: boolean;
}

/** `loadChainEventsColdTier`, with the page's finality. */
export async function loadChainEventsPage(
  env: HistoryReadEnv | null | undefined,
  query: ChainEventsQuery,
  /** Which chain's core records to read (#8700). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<FinalityPage | null> {
  // A filter that cannot be expressed safely DECLINES rather than being
  // dropped -- silently widening a filtered feed to everything would be a
  // wrong answer that looks like a working one.
  if (chainEventsQueryError(query) !== null) return null;
  if (query.pool_tax_netuid != null) {
    // Pool reports have no account. Bound the raw read even on old runtimes
    // with an event per pool per block. Keep its continuation on sparse pages
    // so callers can advance even when this batch has no matching subnet.
    const batch = await loadChainEventsPage(
      env,
      {
        ...query,
        pool_tax_netuid: undefined,
        pallet: "SubtensorModule",
        method: "PoolLiquidityTaxed",
        limit: 200,
      },
      network,
    );
    if (!batch) return null;
    const netuid = safeBlockNumber(query.pool_tax_netuid);
    const events = batch.page.events.filter((event) => {
      const raw = (event.args as { netuid?: unknown } | null)?.netuid;
      const value = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
      return safeBlockNumber(value) === netuid;
    });
    if (events.length > query.limit) {
      events.length = query.limit;
      const tail = events[query.limit - 1]!;
      batch.page.next_cursor = encodeCursor([
        safeBlockNumber(tail.observed_at),
        safeBlockNumber(tail.block_number),
        safeBlockNumber(tail.event_index),
      ]);
      batch.page.next_before = null;
    }
    return {
      final: batch.final,
      page: { ...batch.page, events, count: events.length },
    };
  }
  const limit = safeBlockNumber(query.limit)!;
  const block = query.block == null ? null : safeBlockNumber(query.block);
  const extrinsic =
    query.extrinsic == null ? null : safeBlockNumber(query.extrinsic);
  const cursor = decodeCursor(query.cursor, CURSOR_ARITY);
  const before =
    cursor || query.before == null ? null : safeBlockNumber(query.before);
  const pallet = typeof query.pallet === "string" ? query.pallet : null;
  const method = typeof query.method === "string" ? query.method : null;

  const coverage = await chainEventsCoverage(env, network);
  if (!coverage) return null;

  if (block !== null) {
    // One block, read whole: inside the coverage an empty block is a quiet
    // block; outside it nothing can say so.
    if (block < coverage.floor || block > coverage.head) return null;
    const core = await loadBlockChainEventsHotTier(env, block, network);
    if (!core) return null;
    return {
      page: exactBlockPage(core.events, {
        limit,
        extrinsic,
        pallet,
        method,
        cursorIndex: cursor ? cursor[2]! : null,
      }),
      final: true,
    };
  }

  // The ceiling this page reads down from: strictly below the cursor's row,
  // below `before` (block-exclusive), or from the coverage's head on page 1.
  const top = cursor
    ? cursor[1]!
    : before !== null
      ? before - 1
      : coverage.head;
  // `before=0` asks for what lies below genesis: the feed has ended.
  if (top < 0)
    return {
      page: { count: 0, next_before: null, next_cursor: null, events: [] },
      final: true,
    };
  // Pinned at or below the head, the window holds finalized blocks only.
  const final = (cursor !== null || before !== null) && top <= coverage.head;
  // Above the head there is nothing held yet, so the read starts at the head;
  // a cursor's own block is then above the window, and its event index no
  // longer narrows it.
  const ceiling = Math.min(top, coverage.head);
  // Below the coverage's floor the core cannot make a window whole.
  if (ceiling < coverage.floor) return null;
  const floor = Math.max(coverage.floor, ceiling - CHAIN_EVENTS_BLOCK_WINDOW);
  const rows = await loadChainEventsHeadHotTier(
    env,
    {
      limit,
      ceiling,
      floor,
      cursorEventIndex: cursor && cursor[1]! <= ceiling ? cursor[2]! : null,
      pallet,
      method,
    },
    network,
  );
  if (rows === null) return null;

  if (rows.length === limit) {
    const tail = rows[rows.length - 1]!;
    return {
      page: {
        count: rows.length,
        next_before: safeBlockNumber(tail.block_number),
        next_cursor: encodeCursor([
          safeBlockNumber(tail.observed_at),
          safeBlockNumber(tail.block_number),
          safeBlockNumber(tail.event_index),
        ]),
        events: formatEvents(rows),
      },
      final,
    };
  }

  // A SHORT PAGE IS NOT THE END OF THE FEED. The window holds no more matches,
  // and older ones can exist below it: hand back a `before` at the floor so
  // the caller walks to the next window. Only genesis ends the feed.
  return {
    page: {
      count: rows.length,
      next_before: floor > 0 ? floor : null,
      next_cursor: null,
      events: formatEvents(rows),
    },
    final,
  };
}

/** The `?blocks=` window: default 1000, clamped to 1-5000, so a stray value
 * cannot widen the aggregate. */
export const CHAIN_EVENTS_STATS_BLOCKS_DEFAULT = 1_000;
export const CHAIN_EVENTS_STATS_BLOCKS_MAX = 5_000;
/** The published cap on `activity` (busiest first). */
const CHAIN_EVENTS_STATS_GROUPS_MAX = 100;

export interface ChainEventsStats {
  window_blocks: number;
  groups: number;
  total_groups: number;
  total_events: number;
  activity: Record<string, unknown>[];
}

/** The complete pallet.method distribution over the most recent N blocks the
 * chain core holds, or null when it cannot answer that window whole. */
export async function loadChainEventsStatsColdTier(
  env: HistoryReadEnv | null | undefined,
  blocks?: unknown,
  /** Which chain's core records to read (#8700). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ChainEventsStats | null> {
  const requested = blocks == null ? null : safeBlockNumber(blocks);
  if (blocks != null && requested === null) return null;
  const window =
    requested === null || requested < 1
      ? CHAIN_EVENTS_STATS_BLOCKS_DEFAULT
      : Math.min(requested, CHAIN_EVENTS_STATS_BLOCKS_MAX);
  const stats = await loadChainEventsStatsHotTier(env, window, network);
  if (!stats) return null;
  const activity = stats.groups
    .slice(0, CHAIN_EVENTS_STATS_GROUPS_MAX)
    .map((group) => ({ ...group }));
  // "groups" continues to describe the returned rows. The core already
  // counted every kind, so the complete totals need no second query.
  return {
    window_blocks: window,
    groups: activity.length,
    total_groups: stats.groups.length,
    total_events: stats.groups.reduce((sum, group) => sum + group.count, 0),
    activity,
  };
}

/** A complete absence proof permits a truthful empty lease history: the native
 * census, or, where no census was published, the chain's own lease counter at
 * 0, which only rises and so proves no lease was ever opened. If lease events
 * exist, decline until a per-subnet decoder can attribute them. */
export async function loadSubnetLeaseHistoryColdTier(
  env: HistoryReadEnv | null | undefined,
  netuid: number,
  /** Which chain's lakehouse namespace to read (#8700). */
  network?: ChainNetworkId,
): Promise<{ rows: Record<string, unknown>[] } | null> {
  const subnet = safeBlockNumber(netuid);
  if (subnet === null) return null;
  const native = await loadNativeLeasePresence(
    env as ArtifactStoreEnv | null | undefined,
    network ?? DEFAULT_CHAIN_NETWORK,
  );
  if (native === false) return { rows: [] };
  if (native !== undefined) return null;
  const opened = await readNextSubnetLeaseId(network ?? DEFAULT_CHAIN_NETWORK);
  return opened === 0 ? { rows: [] } : null;
}
