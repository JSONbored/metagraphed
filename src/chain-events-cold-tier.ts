// The all-events feed served from the lakehouse (#9146).
//
// `chain.chain_events` is the COMPLETE event stream -- every pallet and method,
// 895,485,314 rows from block 1 up to wherever the decode lane has reached
// (8,759,336 when this was written; the ledger moves it, which is why the
// ceiling below is read rather than assumed) -- as opposed to
// `chain.account_events`, which decode.rs curates down to three pallets and
// only the variants with an `extract()` arm. The complete stream remains the
// source of record, including events outside that curated projection.
//
// A BOUNDED BLOCK WINDOW, AND THAT IS THE WHOLE DESIGN.
//
// The deleted Postgres handler ordered `observed_at` first because
// `chain_events` was a TimescaleDB hypertable partitioned on `observed_at` --
// its own comment says so, and on that engine the ordering let ChunkAppend
// prune to the live head chunk. The lakehouse prunes on `block_number`
// instead, so that ordering is exactly inverted here. Measured 2026-08-03:
//
//   default page, ORDER BY observed_at DESC   1.93 GB
//   ORDER BY block_number DESC, no floor      1.20 GB
//   WHERE block_number >= head-1000             15.8 MB
//   WHERE block_number >= head-5000             18.6 MB
//   WHERE block_number = N (block detail)        1.55 MB
//
// A straight port would therefore ship a ~2 GB scan on every request, against
// shipped cold-tier readers that live at 47-392 MB. The floor is what makes
// this route affordable at all.
//
// COMPLETENESS IS PRESERVED BY THE CURSOR, not by scanning everything. Each
// page reads one window below its ceiling; the next page's ceiling is the
// previous page's floor. A page that does not fill still emits `next_before`
// so a caller can keep walking backwards -- otherwise a sparse
// pallet/method filter would look exhausted after one window when matches
// exist deeper. Paging stops only at block 0.
//
// `block=` needs no window: selected history reads its block index and applies
// the same filters and cursor before handing rows to the shared formatter.

import {
  type ChainEventApi,
  formatChainEvent,
  loadBlockChainEventsHotTier,
  loadChainEventsHeadHotTier,
  loadChainEventsStatsHotTier,
} from "./chain-core-detail.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { safeBlockNumber, safeNameLiteral } from "./history-readers.ts";
import type { ChainEventsRow } from "../generated/lakehouse/types.ts";
import { lakehouseHeadBlock } from "./blocks-seam.ts";
import { readSelectedHistoryBlock } from "./indexed-history-store.ts";
import {
  loadIndexedChainWindow,
  loadIndexedChainWindowStats,
} from "./indexed-chain-windows.ts";
import { ChainEventsRowSchema } from "../schemas-src/lakehouse.ts";
import type { HistoryReadEnv } from "./history-readers.ts";
import { loadNativeLeasePresence } from "./lease-presence-native.ts";
import { readNextSubnetLeaseId } from "./lease-counter.ts";
import type { ArtifactStoreEnv } from "./projection-store.ts";

/**
 * How many blocks one page may scan. ~16.7 hours of chain at 12s/block, and
 * 18.6 MB measured unfiltered -- the same order as the extrinsics feed (240 MB)
 * and blocks feed (47 MB) already in production. Widening this is a linear
 * cost: 20,000 blocks measured 72.2 MB.
 */
export const CHAIN_EVENTS_BLOCK_WINDOW = 5_000;

/** data-api's 3-part key for this feed. */
const CURSOR_ARITY = 3;

export interface ChainEventsQuery {
  limit: number;
  pallet?: unknown;
  method?: unknown;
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
 * Lakehouse rows -> the published event shape.
 *
 * THE SAME FORMATTER the hot tier and `/blocks/{n}/chain-events` use, and
 * for the reason that module states: a caller must not be able to tell which
 * tier answered. Serving the raw rows instead was a live contract break --
 * `chain_events.args` is TEXT in Iceberg, so the feed published a JSON STRING
 * where `ChainEventsFeedArtifact` declares an object, and omitted `summary`
 * entirely while every sibling tier produced it.
 *
 * Cursor fields are read off the RAW rows below, not these: `observed_at` is
 * the cursor's first component and the formatter is free to null it, which
 * would break paging at exactly the rows it cannot format.
 */
/**
 * One block's already formatted events as a feed page: the same filters,
 * newest-first event order and event-index cursor the archive branch applies
 * to its rows, and no `before`, since an exact block has no older window.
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
 * (ours) -- and collapsing them costs real fidelity: MCP surfaced the first as
 * `invalid_params` and GraphQL as BAD_USER_INPUT while the feed still went
 * through a store that answered 400. Reading it from the same guards the query
 * builder uses is what keeps the two from drifting apart.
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
 * One page of the all-events feed, or null when the lakehouse cannot answer
 * faithfully so the caller keeps its schema-stable empty.
 */
export async function loadChainEventsColdTier(
  env: HistoryReadEnv | null | undefined,
  query: ChainEventsQuery,
  /** Which chain's lakehouse namespace to read (#8700). */
  network?: ChainNetworkId,
): Promise<ChainEventsPage | null> {
  const limit = safeBlockNumber(query.limit);
  if (limit === null || limit <= 0) return null;

  // A filter that cannot be expressed safely DECLINES rather than being
  // dropped -- silently widening a filtered feed to everything would be a
  // wrong answer that looks like a working one.
  for (const [value] of [
    [query.pallet, "pallet"],
    [query.method, "method"],
  ] as [unknown, string][]) {
    if (value == null) continue;
    const literal = safeNameLiteral(value);
    if (literal === null) return null;
  }

  const block = query.block == null ? null : safeBlockNumber(query.block);
  if (query.block != null && block === null) return null;
  const extrinsic =
    query.extrinsic == null ? null : safeBlockNumber(query.extrinsic);
  if (query.extrinsic != null && extrinsic === null) return null;

  const cursor = decodeCursor(query.cursor, CURSOR_ARITY);
  const before = cursor
    ? null
    : query.before == null
      ? null
      : safeBlockNumber(query.before);
  if (query.before != null && !cursor && before === null) return null;

  let floor = 0,
    ceiling = block ?? 0;
  if (block === null) {
    // The ceiling this page reads down from. A cursor seeks strictly below its
    // own row, `before` is the legacy block-exclusive form, and page 1 reads
    // down from the TOP OF THE LAKEHOUSE.
    //
    // That top is READ, not assumed. It used to be `blocksSeamFloor` -- a
    // CONSTANT -- which is what left this feed's newest event pinned at block
    // 8,759,336 while the decoder appended 7,200 blocks a day past it, and
    // which would have anchored testnet at 0. A network whose head is not
    // knowable DECLINES: no ceiling can be justified, and guessing one scans
    // the wrong window while looking perfectly healthy.
    const head = cursor
      ? (cursor[1] as number)
      : before !== null
        ? before - 1
        : await lakehouseHeadBlock(env, {}, network);
    if (head === null) return null;
    ceiling = head;
    if (!Number.isFinite(ceiling) || ceiling < 0) {
      return { count: 0, next_before: null, next_cursor: null, events: [] };
    }
    floor = Math.max(0, ceiling - CHAIN_EVENTS_BLOCK_WINDOW);
  }

  // THE HOT STORE FIRST, and it answers this feed's common case entirely.
  //
  // Measured live 2026-08-17 before this: `?limit=5` took 16.9s, returned ZERO
  // rows and set `x-metagraph-degraded` -- the lakehouse read hit its 15s
  // ceiling even though it was already windowed to 5,000 blocks. The same rows
  // in Neon answer in 0.030ms off the primary key, and they are NEWER: that
  // store tracks the chain head while the ceiling above is the decode seam,
  // ~50 minutes back.
  //
  // A SHORT PAGE FALLS THROUGH. The hot store is contiguous from its floor to
  // the head, so a FULL page is provably the newest `limit` at or below the
  // ceiling; a short one means the rest lies below that floor and only the
  // lakehouse has it. Serving the short page would truncate the feed silently,
  // and would also break the walk -- the cursor below is the same three-part
  // token this function's own pages emit, so falling through is what lets
  // pagination cross the seam instead of stopping at it.
  //
  // Only for the DEFAULT NETWORK: `chain_detail_*` is mainnet's hot tier and
  // carries no network column, so another chain's feed must not read it.
  if (
    block === null &&
    (network === undefined || network === DEFAULT_CHAIN_NETWORK)
  ) {
    const hot = await loadChainEventsHeadHotTier(env, {
      limit,
      ceiling: cursor
        ? (cursor[1] as number)
        : before !== null
          ? before - 1
          : null,
      floor,
      cursorEventIndex: cursor ? (cursor[2] as number) : null,
      pallet: typeof query.pallet === "string" ? query.pallet : null,
      method: typeof query.method === "string" ? query.method : null,
    });
    if (hot !== null && hot.length === limit) {
      const page = hot as ChainEventsRow[];
      const tail = page[page.length - 1]!;
      return {
        count: page.length,
        next_before: safeBlockNumber(tail.block_number),
        next_cursor: encodeCursor([
          safeBlockNumber(tail.observed_at),
          safeBlockNumber(tail.block_number),
          safeBlockNumber(tail.event_index),
        ]),
        events: formatEvents(page),
      };
    }
  }

  const selected =
    block === null
      ? undefined
      : await readSelectedHistoryBlock(env, "chain_events", block, network);
  if (selected === null) return null;
  // A BLOCK NEWER THAN THE ARCHIVE'S PINNED COVERAGE is the chain core's. The
  // archive's selection ends days behind the head, and declining every block
  // above it emptied the decoded events of every recent extrinsic while
  // `/blocks/{ref}/chain-events` answered the same block from the chain core.
  // An empty core answer is not proof of a quiet block (every block emits its
  // timestamp's ExtrinsicSuccess), so it declines like the miss it is.
  if (
    block !== null &&
    selected === undefined &&
    (network === undefined || network === DEFAULT_CHAIN_NETWORK)
  ) {
    const core = await loadBlockChainEventsHotTier(env, block);
    if (!core || core.events.length === 0) return null;
    return exactBlockPage(core.events, {
      limit,
      extrinsic,
      pallet: query.pallet,
      method: query.method,
      cursorIndex: cursor ? (cursor[2] as number) : null,
    });
  }
  const parsed =
    selected === undefined
      ? undefined
      : ChainEventsRowSchema.array().safeParse(selected);
  if (parsed && !parsed.success) return null;
  const indexed =
    block === null
      ? await loadIndexedChainWindow(
          env,
          {
            first: floor,
            last: ceiling,
            limit,
            pallet: typeof query.pallet === "string" ? query.pallet : undefined,
            method: typeof query.method === "string" ? query.method : undefined,
            cursor: cursor as number[] | undefined,
          },
          network,
        )
      : undefined;
  if (indexed === null) return null;
  const rows =
    indexed ??
    (parsed
      ? parsed.data
          .filter((row) => {
            const index = safeBlockNumber(row.event_index);
            return (
              (query.pallet == null || row.pallet === query.pallet) &&
              (query.method == null || row.method === query.method) &&
              (extrinsic === null ||
                safeBlockNumber(row.extrinsic_index) === extrinsic) &&
              (!cursor || (index !== null && index < (cursor[2] as number)))
            );
          })
          .sort(
            (a, b) =>
              (safeBlockNumber(b.event_index) ?? -1) -
              (safeBlockNumber(a.event_index) ?? -1),
          )
          .slice(0, limit)
      : null);
  if (rows === null) return null;

  const last = rows.length === limit ? rows[rows.length - 1] : null;
  if (last) {
    return {
      count: rows.length,
      // `before` moves a network-wide block window. An exact block lookup
      // has no older window to hand it, and publishing it here would invite a
      // legacy caller to repeat this same page; only the event cursor applies.
      next_before: block === null ? safeBlockNumber(last.block_number) : null,
      next_cursor: encodeCursor([
        safeBlockNumber(last.observed_at),
        safeBlockNumber(last.block_number),
        safeBlockNumber(last.event_index),
      ]),
      events: formatEvents(rows),
    };
  }

  // A SHORT PAGE IS NOT THE END OF THE FEED. The window may simply hold no
  // more matches; older ones can exist below it. Hand back a `before` anchored
  // at the floor so the caller walks to the next window instead of concluding
  // the feed is exhausted -- the difference between a slow filtered scan and a
  // silently truncated one. Only block 0 genuinely ends it, and a single-block
  // lookup has nothing below it to walk to.
  const exhausted = block !== null || floor <= 0;
  return {
    count: rows.length,
    next_before: exhausted ? null : floor,
    next_cursor: null,
    events: formatEvents(rows),
  };
}

/** The `?blocks=` window: default 1000, clamped to the 1-5000 bound the
 * deleted handler enforced, so a stray value cannot widen the scan. */
export const CHAIN_EVENTS_STATS_BLOCKS_DEFAULT = 1_000;
export const CHAIN_EVENTS_STATS_BLOCKS_MAX = 5_000;
/** The deleted handler's own output cap. */

export interface ChainEventsStats {
  window_blocks: number;
  groups: number;
  activity: Record<string, unknown>[];
}

/** The complete pallet.method distribution over the most recent N indexed blocks. */
export async function loadChainEventsStatsColdTier(
  env: HistoryReadEnv | null | undefined,
  blocks?: unknown,
  /** Which chain's lakehouse namespace to read (#8700). */
  network?: ChainNetworkId,
): Promise<ChainEventsStats | null> {
  return (
    (await loadChainEventsStatsAnswer(env, blocks, network))?.stats ?? null
  );
}

/** The same distribution, with the tier that answered it: the chain core
 * (`hot`) for a window it holds whole, else the lakehouse (`cold`), so a
 * response can name its source truthfully. */
export async function loadChainEventsStatsAnswer(
  env: HistoryReadEnv | null | undefined,
  blocks?: unknown,
  network?: ChainNetworkId,
): Promise<{ stats: ChainEventsStats; tier: "hot" | "cold" } | null> {
  const requested = blocks == null ? null : safeBlockNumber(blocks);
  if (blocks != null && requested === null) return null;
  const window =
    requested === null || requested < 1
      ? CHAIN_EVENTS_STATS_BLOCKS_DEFAULT
      : Math.min(requested, CHAIN_EVENTS_STATS_BLOCKS_MAX);

  // THE HOT STORE FIRST, as the feed above does: mainnet's chain core holds
  // the newest blocks whole and tracks the chain head, so the window it
  // answers is the recent one the route promises, and the aggregate is one
  // grouped read rather than a scan of the archive's segments. It declines a
  // window reaching below its floor, which falls through to the lakehouse.
  if (network === undefined || network === DEFAULT_CHAIN_NETWORK) {
    const hot = await loadChainEventsStatsHotTier(env, window);
    if (hot) {
      return {
        stats: {
          window_blocks: window,
          groups: hot.groups.length,
          activity: hot.groups.map((group) => ({ ...group })),
        },
        tier: "hot",
      };
    }
  }

  // "The most recent N blocks" means the most recent the LAKEHOUSE holds. The
  // seam floor is a constant, so this window used to recede further into
  // history every day while still being published as recent.
  const head = await lakehouseHeadBlock(env, {}, network);
  if (head === null) return null;
  const indexed = await loadIndexedChainWindowStats(
    env,
    Math.max(0, head - window + 1),
    head,
    network,
  );
  if (indexed == null) return null;
  const rows = indexed;
  return {
    stats: { window_blocks: window, groups: rows.length, activity: rows },
    tier: "cold",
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
