/** Blocks, chain events and EVM transactions. */
import { queryOptions, infiniteQueryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult, type QueryParams } from "../client";
import { chainHistoryFetch } from "../chain-history-network";
import { blockRefPathSegment } from "../blocks";
import { MAX_CHAIN_EVENT_GROUPS } from "../types";
import type {
  Block,
  ChainEventsStats,
  ChainEventsStatsEntry,
  Extrinsic,
  BlockEvent,
  BlockEvents,
  BlockChainEvents,
  ChainEvent,
  ChainEventsFeed,
  BlockExtrinsics,
  BlockTimeStats,
  BlockThroughput,
  BlocksSummary,
  EvmTransactionDetail,
  EvmTransactionRow,
} from "../types";
import { normalizeConcentrationMetricsOrNull } from "./concentration";
import { sanitizeExtrinsicValue, normalizeExtrinsic } from "./extrinsics";
import {
  STALE_SHORT,
  STALE_MED,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  fetchList,
  isRecord,
  firstString,
  firstFiniteNumber,
  normalizeChainRows,
  eventCount,
  type InfinitePage,
  getNextPageParam,
  validateFeedNextCursor,
} from "./shared";

const DEFAULT_CHAIN_EVENT_BLOCKS = 1000;

// Block explorer (chain-direct event poller). The list is offset-paginated and
// returns newest-first; the detail accepts a numeric block_number OR a 0x hash.
function normalizeBlock(raw: unknown): Block | null {
  if (!isRecord(raw)) return null;
  if (raw.block === null) return null;
  const wrapped = isRecord(raw.block) ? (raw.block as Record<string, unknown>) : null;
  const blockData = wrapped ?? raw;

  const blockNumber = firstFiniteNumber(blockData.block_number);
  const blockHash = firstString(blockData.block_hash);
  // A row is only meaningful with at least a number or a hash to key/link on.
  if (blockNumber == null && !blockHash) return null;

  const prevBlock = firstFiniteNumber(raw.prev_block_number);
  const nextBlock = firstFiniteNumber(raw.next_block_number);
  const subnetIds = Array.isArray(blockData.subnet_ids)
    ? [
        ...new Set(
          blockData.subnet_ids.flatMap((value) => {
            const netuid = firstFiniteNumber(value);
            return netuid == null || netuid < 0 ? [] : [netuid];
          }),
        ),
      ].sort((left, right) => left - right)
    : [];
  return {
    ...(blockData as object),
    block_number: blockNumber ?? (raw.block_number as number),
    block_hash: blockHash ?? "",
    parent_hash: firstString(blockData.parent_hash),
    author: typeof blockData.author === "string" ? blockData.author : null,
    extrinsic_count:
      blockData.extrinsic_count === null ? null : firstFiniteNumber(blockData.extrinsic_count),
    event_count: blockData.event_count === null ? null : firstFiniteNumber(blockData.event_count),
    observed_at: firstString(blockData.observed_at),
    prev_block_number: typeof prevBlock === "number" ? prevBlock : null,
    next_block_number: typeof nextBlock === "number" ? nextBlock : null,
    decode_status:
      blockData.decode_status === "pending" || blockData.decode_status === "complete"
        ? blockData.decode_status
        : "unavailable",
    native_transfer_tao: firstFiniteNumber(blockData.native_transfer_tao),
    stake_flow_tao: firstFiniteNumber(blockData.stake_flow_tao),
    economic_activity_tao: firstFiniteNumber(blockData.economic_activity_tao),
    fee_tao: firstFiniteNumber(blockData.fee_tao),
    tip_tao: firstFiniteNumber(blockData.tip_tao),
    issuance_tao: firstFiniteNumber(blockData.issuance_tao),
    subnet_ids: subnetIds,
    economic_activity_usd: firstFiniteNumber(blockData.economic_activity_usd),
    usd_per_tao: firstFiniteNumber(blockData.usd_per_tao),
    tao_usd_block: firstFiniteNumber(blockData.tao_usd_block),
    tao_usd_observed_at: firstString(blockData.tao_usd_observed_at),
    tao_usd_basis: firstString(blockData.tao_usd_basis),
    tao_usd_unavailable: firstString(blockData.tao_usd_unavailable),
  } as Block;
}

function normalizeBlockExtrinsic(raw: unknown): Extrinsic | null {
  return normalizeExtrinsic(raw);
}

function normalizeBlockExtrinsics(raw: unknown): BlockExtrinsics {
  const d = isRecord(raw) ? raw : {};
  const rows = Array.isArray(d.extrinsics)
    ? d.extrinsics.flatMap((x) => {
        const normalized = normalizeBlockExtrinsic(x);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    ...(d as object),
    ref: firstString(d.ref),
    block_number: firstFiniteNumber(d.block_number) ?? null,
    extrinsic_count: firstFiniteNumber(d.extrinsic_count) ?? rows.length,
    limit: firstFiniteNumber(d.limit) ?? null,
    offset: firstFiniteNumber(d.offset) ?? null,
    extrinsics: rows,
  } satisfies BlockExtrinsics;
}

export function normalizeBlockEvent(raw: unknown): BlockEvent | null {
  if (!isRecord(raw)) return null;
  return {
    ...(raw as object),
    block_number: firstFiniteNumber(raw.block_number) ?? null,
    event_index: firstFiniteNumber(raw.event_index) ?? null,
    event_kind: firstString(raw.event_kind) ?? null,
    hotkey: firstString(raw.hotkey),
    coldkey: firstString(raw.coldkey),
    netuid: firstFiniteNumber(raw.netuid),
    uid: firstFiniteNumber(raw.uid),
    amount_tao: firstFiniteNumber(raw.amount_tao) ?? firstFiniteNumber(raw.amount) ?? null,
    observed_at: firstString(raw.observed_at),
    extrinsic_index: firstFiniteNumber(raw.extrinsic_index),
    alpha_amount: firstFiniteNumber(raw.alpha_amount) ?? null,
  };
}

function normalizeBlockEvents(raw: unknown): BlockEvents {
  const d = isRecord(raw) ? raw : {};
  const rows = Array.isArray(d.events)
    ? d.events.flatMap((x) => {
        const normalized = normalizeBlockEvent(x);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    ...(d as object),
    ref: firstString(d.ref),
    block_number: firstFiniteNumber(d.block_number) ?? null,
    event_count: firstFiniteNumber(d.event_count) ?? rows.length,
    limit: firstFiniteNumber(d.limit) ?? null,
    offset: firstFiniteNumber(d.offset) ?? null,
    events: rows,
  } satisfies BlockEvents;
}

// Deliberately tolerant of both wire shapes for the bigint-ish fields
// (block_number, event_index, observed_at). The Postgres-era all-events tier
// serialized them as JSON strings and omitted the (redundant) block_number on
// each row of the per-block route; the lakehouse tier serving it today sends
// numbers and includes block_number — verified against a live response. Both
// are accepted rather than pinned to the current one, hence coerceFiniteNumber
// (not firstFiniteNumber) and the fallback below.
function normalizeChainEvent(raw: unknown, fallbackBlockNumber: number | null): ChainEvent | null {
  if (!isRecord(raw)) return null;
  const observedAtMs = coerceFiniteNumber(raw.observed_at);
  return {
    ...(raw as object),
    block_number: coerceFiniteNumber(raw.block_number) ?? fallbackBlockNumber,
    event_index: coerceFiniteNumber(raw.event_index) ?? null,
    pallet: firstString(raw.pallet) ?? null,
    method: firstString(raw.method) ?? null,
    args: raw.args === undefined ? null : sanitizeExtrinsicValue(raw.args),
    phase: firstString(raw.phase) ?? null,
    extrinsic_index: coerceFiniteNumber(raw.extrinsic_index) ?? null,
    observed_at: observedAtMs != null ? (epochMsToIso(observedAtMs) ?? null) : null,
  } satisfies ChainEvent;
}

function normalizeBlockChainEvents(raw: unknown): BlockChainEvents {
  const d = isRecord(raw) ? raw : {};
  const blockNumber = coerceFiniteNumber(d.block_number) ?? null;
  const rows = Array.isArray(d.events)
    ? d.events.flatMap((x) => {
        const normalized = normalizeChainEvent(x, blockNumber);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    ...(d as object),
    block_number: blockNumber,
    count: coerceFiniteNumber(d.count) ?? rows.length,
    events: rows,
  } satisfies BlockChainEvents;
}

function normalizeChainEventsFeed(raw: unknown): ChainEventsFeed {
  const d = isRecord(raw) ? raw : {};
  const rows = Array.isArray(d.events)
    ? d.events.flatMap((x) => {
        const normalized = normalizeChainEvent(x, null);
        return normalized ? [normalized] : [];
      })
    : [];
  const nextCursor = firstString(d.next_cursor);
  return {
    ...(d as object),
    count: coerceFiniteNumber(d.count) ?? rows.length,
    next_cursor: nextCursor ?? null,
    next_before: coerceFiniteNumber(d.next_before) ?? null,
    events: rows,
  } satisfies ChainEventsFeed;
}

/** Recent blocks feed — newest first, offset-paginated (limit ≤ 100). */
export const blocksQuery = (params?: QueryParams) =>
  queryOptions({
    queryKey: k("blocks", params ?? {}),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>("/api/v1/blocks", "blocks", params, signal);
      const data = res.data.flatMap((row) => {
        const b = normalizeBlock(row);
        return b ? [b] : [];
      });
      return { ...res, data } as ApiResult<Block[]>;
    },
    // Blocks turn over fast once the poller is live — keep this short.
    staleTime: STALE_SHORT,
  });

/** Single block by numeric block_number or 0x block_hash. `null` when unknown/cold. */
export const blockQuery = (ref: string) =>
  queryOptions({
    queryKey: k("block", ref),
    queryFn: async ({ signal }) => {
      const res = await chainHistoryFetch<unknown>(`/api/v1/blocks/${blockRefPathSegment(ref)}`, {
        signal,
      });
      return { ...res, data: normalizeBlock(res.data) } as ApiResult<Block | null>;
    },
    staleTime: STALE_SHORT,
  });

/**
 * Offset-paginated extrinsics for one immutable block.
 *
 * A block can contain more than the endpoint's 100-row page ceiling. The
 * detail route used to issue one `limit=100` request and silently stop there,
 * even when the block header reported a larger exact count. Keep the first
 * request byte-for-byte compatible with the existing cache key (no explicit
 * `offset=0`), then walk subsequent pages by the exact number already shown.
 */
export const blockExtrinsicsInfiniteQuery = (
  ref: string,
  pageSize = 100,
  knownTotal?: number | null,
) =>
  infiniteQueryOptions({
    // `knownTotal` only improves termination; it does not identify different
    // data. Keeping it out of the key lets an intent-prefetched first page be
    // reused when the block record later supplies its exact count.
    queryKey: k("block-extrinsics-infinite", ref, pageSize),
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const offset = pageParam as number;
      const params: QueryParams = {
        limit: pageSize,
        ...(offset > 0 ? { offset } : {}),
      };
      const res = await chainHistoryFetch<unknown>(
        `/api/v1/blocks/${blockRefPathSegment(ref)}/extrinsics`,
        {
          params,
          signal,
        },
      );
      return {
        ...res,
        data: normalizeBlockExtrinsics(res.data),
      } as ApiResult<BlockExtrinsics>;
    },
    getNextPageParam: (last, pages) => {
      const shown = pages.reduce((count, page) => count + page.data.extrinsics.length, 0);
      if (last.data.extrinsics.length < pageSize) return undefined;
      // The subresource's `extrinsic_count` is the number in THIS PAGE (100,
      // then 62 for a 162-call block), not the block total. Only the header's
      // count can terminate an exactly-full page without an extra empty read.
      if (typeof knownTotal === "number" && Number.isFinite(knownTotal) && shown >= knownTotal) {
        return undefined;
      }
      return shown;
    },
    staleTime: STALE_SHORT,
  });

/** Lossless, offset-paginated account-attributed effects for one block. */
export const blockEventsInfiniteQuery = (ref: string, pageSize = 100) =>
  infiniteQueryOptions({
    queryKey: k("block-events-infinite", ref, pageSize),
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const offset = pageParam as number;
      const res = await chainHistoryFetch<unknown>(
        `/api/v1/blocks/${blockRefPathSegment(ref)}/events`,
        {
          params: { limit: pageSize, ...(offset > 0 ? { offset } : {}) },
          signal,
        },
      );
      return { ...res, data: normalizeBlockEvents(res.data) } as ApiResult<BlockEvents>;
    },
    getNextPageParam: (last, pages) => {
      if (last.data.events.length < pageSize) return undefined;
      return pages.reduce((count, page) => count + page.data.events.length, 0);
    },
    staleTime: STALE_SHORT,
  });

/**
 * Single block by numeric block_number or 0x block_hash, with every raw
 * pallet-level chain event from the lakehouse all-events tier — a
 * broader, decoded-args view than {@link blockEventsQuery}'s curated,
 * account-attributed stream. Takes no query params (the route accepts none).
 */
export const blockChainEventsQuery = (ref: string) =>
  queryOptions({
    queryKey: k("block-chain-events", ref),
    queryFn: async ({ signal }) => {
      const res = await chainHistoryFetch<unknown>(
        `/api/v1/blocks/${blockRefPathSegment(ref)}/chain-events`,
        { signal },
      );
      return {
        ...res,
        data: normalizeBlockChainEvents(res.data),
      } as ApiResult<BlockChainEvents>;
    },
    staleTime: STALE_SHORT,
  });

// Block-production summary (#3488): aggregate health of the recent-blocks window —
// inter-block time distribution, extrinsic/event throughput, block-author
// decentralization, and the runtime spec-version spread. Null-safe: a cold/absent
// store degrades to a schema-stable zeroed card (block_count 0, nested objects
// null), never a throw or 404.
function normalizeBlockTimeStats(raw: unknown): BlockTimeStats | null {
  if (!isRecord(raw)) return null;
  const count = coerceFiniteNumber(raw.count);
  // No interval to measure (< 2 consecutive blocks) → the whole block collapses.
  if (count == null || count === 0) return null;
  return {
    count,
    mean_ms: coerceFiniteNumber(raw.mean_ms) ?? 0,
    min_ms: coerceFiniteNumber(raw.min_ms) ?? 0,
    max_ms: coerceFiniteNumber(raw.max_ms) ?? 0,
    p50_ms: coerceFiniteNumber(raw.p50_ms) ?? 0,
    p90_ms: coerceFiniteNumber(raw.p90_ms) ?? 0,
  };
}

function normalizeBlockThroughput(raw: unknown): BlockThroughput | null {
  if (!isRecord(raw)) return null;
  const totalExtrinsics = coerceFiniteNumber(raw.total_extrinsics);
  const totalEvents = coerceFiniteNumber(raw.total_events);
  // Backend emits null on a cold store; a malformed all-null object collapses too.
  if (totalExtrinsics == null && totalEvents == null) return null;
  return {
    total_extrinsics: totalExtrinsics ?? 0,
    total_events: totalEvents ?? 0,
    mean_extrinsics_per_block: coerceFiniteNumber(raw.mean_extrinsics_per_block) ?? 0,
    mean_events_per_block: coerceFiniteNumber(raw.mean_events_per_block) ?? 0,
    max_extrinsics_in_block: coerceFiniteNumber(raw.max_extrinsics_in_block) ?? 0,
  };
}

export function normalizeBlocksSummary(raw: unknown): BlocksSummary {
  const d = isRecord(raw) ? raw : {};
  return {
    schema_version: coerceFiniteNumber(d.schema_version) ?? 1,
    block_count: coerceFiniteNumber(d.block_count) ?? 0,
    first_block: coerceFiniteNumber(d.first_block) ?? null,
    last_block: coerceFiniteNumber(d.last_block) ?? null,
    first_observed_at: coerceString(d.first_observed_at) ?? null,
    last_observed_at: coerceString(d.last_observed_at) ?? null,
    block_time: normalizeBlockTimeStats(d.block_time),
    throughput: normalizeBlockThroughput(d.throughput),
    distinct_authors: coerceFiniteNumber(d.distinct_authors) ?? 0,
    author_concentration: normalizeConcentrationMetricsOrNull(d.author_concentration),
    distinct_spec_versions: coerceFiniteNumber(d.distinct_spec_versions) ?? 0,
    latest_spec_version: coerceFiniteNumber(d.latest_spec_version) ?? null,
  };
}

/**
 * Block-production summary (#3488) — inter-block time, throughput, and
 * block-author decentralization over the recent-blocks window. Schema-stable
 * zeroed card on a cold store (never 404/throws).
 */
export const blocksSummaryQuery = () =>
  queryOptions({
    queryKey: k("blocks-summary"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/blocks/summary", { signal });
      return { ...res, data: normalizeBlocksSummary(res.data) } as ApiResult<BlocksSummary>;
    },
    // Block summary tracks the fast-moving blocks feed — keep this short.
    staleTime: STALE_SHORT,
  });

function normalizeChainEventsStatsEntry(raw: unknown): ChainEventsStatsEntry | null {
  if (!isRecord(raw)) return null;
  const pallet = firstString(raw.pallet);
  const count = eventCount(raw.count);
  if (!pallet || count == null) return null;
  return {
    pallet,
    method: firstString(raw.method) ?? null,
    count,
  };
}

// #3489: raw all-events tier pallet.method distribution from
// /api/v1/chain-events/stats — the raw-tier sibling of chainCallsQuery's store
// /chain/calls aggregate. Takes a block window (default 1000, capped 5000
// server-side). The totals cover the window even when activity is capped.
export const chainEventsStatsQuery = (blocks: number = DEFAULT_CHAIN_EVENT_BLOCKS) =>
  queryOptions({
    queryKey: k("chain-events-stats", blocks),
    queryFn: async ({ signal }) => {
      const res = await chainHistoryFetch<unknown>("/api/v1/chain-events/stats", {
        params: { blocks },
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const activity = normalizeChainRows(
        d.activity,
        MAX_CHAIN_EVENT_GROUPS,
        normalizeChainEventsStatsEntry,
      );
      return {
        data: {
          window_blocks: firstFiniteNumber(d.window_blocks) ?? blocks,
          groups: eventCount(d.groups) ?? activity.length,
          total_events: eventCount(d.total_events),
          total_groups: eventCount(d.total_groups),
          activity,
        } satisfies ChainEventsStats,
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainEventsStats>;
    },
    staleTime: STALE_SHORT,
  });

function evmTransactionRow(raw: unknown): EvmTransactionRow | null {
  if (!isRecord(raw) || typeof raw.hash !== "string") return null;
  const block = raw.block_number;
  const index = raw.event_index;
  if (!Number.isSafeInteger(block) || !Number.isSafeInteger(index)) return null;
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    hash: raw.hash,
    block_number: block as number,
    event_index: index as number,
    observed_at: Number.isSafeInteger(raw.observed_at) ? (raw.observed_at as number) : null,
    from: text(raw.from),
    to: text(raw.to),
    status: text(raw.status),
  };
}

/** The newest EVM transactions (`/api/v1/evm/transactions`), first page. */
export const evmTransactionsQuery = (limit = 10) =>
  queryOptions({
    queryKey: k("evm-transactions", limit),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/evm/transactions`, {
        signal,
        params: { limit },
      });
      const d = isRecord(res.data) ? res.data : {};
      const rows = (Array.isArray(d.transactions) ? d.transactions : [])
        .map(evmTransactionRow)
        .filter((row): row is EvmTransactionRow => row !== null);
      return { data: rows, meta: res.meta, url: res.url } as ApiResult<EvmTransactionRow[]>;
    },
    staleTime: STALE_MED,
  });

/** One EVM transaction by hash (`/api/v1/evm/transactions/{hash}`). */
export const evmTransactionQuery = (hash: string) =>
  queryOptions({
    queryKey: k("evm-transaction", hash),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/evm/transactions/${encodeURIComponent(hash)}`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const row = evmTransactionRow(d);
      const text = (value: unknown) => (typeof value === "string" ? value : null);
      const data: EvmTransactionDetail | null = row
        ? {
            ...row,
            value: text(d.value),
            nonce: text(d.nonce),
            contract_address: text(d.contract_address),
            gas_used: Number.isSafeInteger(d.gas_used) ? (d.gas_used as number) : null,
            log_count: Number.isSafeInteger(d.log_count) ? (d.log_count as number) : 0,
          }
        : null;
      return { data, meta: res.meta, url: res.url } as ApiResult<EvmTransactionDetail | null>;
    },
    staleTime: STALE_MED,
  });

function epochMsToIso(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}

async function fetchChainEventsInfinitePage(
  baseParams: QueryParams,
  pageParam: string,
  signal?: AbortSignal,
): Promise<InfinitePage<ChainEvent>> {
  const params: QueryParams = { ...baseParams, limit: baseParams.limit ?? 50 };
  // An empty window can still have older matches. Keep the two continuation
  // types distinct so an event cursor always wins over a block boundary.
  const before = /^before:(\d+)$/.exec(pageParam);
  if (before) params.before = Number(before[1]);
  else if (pageParam) params.cursor = pageParam;
  const res = await chainHistoryFetch<unknown>("/api/v1/chain-events", { params, signal });
  const feed = normalizeChainEventsFeed(res.data);
  const older = feed.next_before;
  const boundary =
    typeof older === "number" &&
    Number.isSafeInteger(older) &&
    older > 0 &&
    (!before || older < Number(before[1]))
      ? `before:${older}`
      : null;
  const v = validateFeedNextCursor(feed.next_cursor ?? boundary, pageParam || undefined);
  const meta = { ...(res.meta ?? {}), _next_cursor: v.cursor };
  return { data: feed.events, meta, url: res.url, cursorInvalid: v.invalid };
}

/** Cursor-paginated all-events feed — newest block/event first. */
export const chainEventsInfiniteQuery = (baseParams: QueryParams = {}, initialCursor = "") =>
  infiniteQueryOptions({
    queryKey: k("chain-events-infinite", baseParams, initialCursor),
    initialPageParam: initialCursor,
    queryFn: async ({ pageParam, signal }) =>
      fetchChainEventsInfinitePage(baseParams, pageParam as string, signal),
    getNextPageParam,
    staleTime: STALE_SHORT,
  });
