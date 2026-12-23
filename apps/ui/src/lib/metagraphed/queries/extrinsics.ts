/** Extrinsics and their decoded arguments. */
import { queryOptions } from "@tanstack/react-query";
import type { ApiResult, QueryParams } from "../client";
import { chainHistoryFetch } from "../chain-history-network";
import { extrinsicHashPathSegment } from "../extrinsics";
import type { AccountEvent, Extrinsic, ExtrinsicCallArg } from "../types";
import {
  STALE_SHORT,
  metagraphedQueryKey as k,
  fetchList,
  isRecord,
  firstString,
  firstFiniteNumber,
} from "./shared";

const MAX_EXTRINSIC_CALL_ARGS = 64;
const MAX_EXTRINSIC_EVENTS = 100;
const MAX_EXTRINSIC_VALUE_DEPTH = 8;
const MAX_EXTRINSIC_COLLECTION_ENTRIES = 64;
const MAX_EXTRINSIC_STRING_LENGTH = 2_000;

function countExtrinsicCallArgs(raw: unknown): number | null {
  if (Array.isArray(raw)) return raw.length;
  if (isRecord(raw)) return Object.keys(raw).length;
  return null;
}

function normalizeExtrinsicCallArgs(raw: unknown): Extrinsic["call_args"] {
  if (Array.isArray(raw)) {
    return raw
      .slice(0, MAX_EXTRINSIC_CALL_ARGS)
      .filter(isRecord)
      .map(
        (arg) =>
          ({
            name: truncateString(firstString(arg.name)),
            type: truncateString(firstString(arg.type)),
            value: sanitizeExtrinsicValue(arg.value),
          }) as ExtrinsicCallArg,
      );
  }

  if (isRecord(raw)) {
    return Object.fromEntries(
      Object.entries(raw)
        .slice(0, MAX_EXTRINSIC_CALL_ARGS)
        .map(([key, value]) => [truncateString(key) ?? key, sanitizeExtrinsicValue(value)]),
    );
  }

  return null;
}

export function sanitizeExtrinsicValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value === "string") return truncateString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value);

  if (seen.has(value)) return "[Circular]";
  if (depth >= MAX_EXTRINSIC_VALUE_DEPTH) return "[Max depth exceeded]";

  seen.add(value);

  if (Array.isArray(value)) {
    const out = value
      .slice(0, MAX_EXTRINSIC_COLLECTION_ENTRIES)
      .map((entry) => sanitizeExtrinsicValue(entry, depth + 1, seen));
    if (value.length > MAX_EXTRINSIC_COLLECTION_ENTRIES) out.push("[Truncated]");
    seen.delete(value);
    return out;
  }

  const out = Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, MAX_EXTRINSIC_COLLECTION_ENTRIES)
      .map(([key, entry]) => [
        truncateString(key) ?? key,
        sanitizeExtrinsicValue(entry, depth + 1, seen),
      ]),
  );
  if (Object.keys(value as Record<string, unknown>).length > MAX_EXTRINSIC_COLLECTION_ENTRIES) {
    out.__truncated = true;
  }
  seen.delete(value);
  return out;
}

function truncateString(value: string | null | undefined, limit = MAX_EXTRINSIC_STRING_LENGTH) {
  if (value == null) return value;
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

// Extrinsic (transaction) explorer — the block explorer's sibling feed. The list
// is offset-paginated and newest-first; the detail is keyed by 0x extrinsic_hash.
export function normalizeExtrinsic(raw: unknown, rawEvents?: unknown): Extrinsic | null {
  if (!isRecord(raw)) return null;
  const blockNumber = firstFiniteNumber(raw.block_number);
  const extrinsicHash = firstString(raw.extrinsic_hash);
  // A row needs at least a hash or a (block, index) coordinate to key/link on.
  const extrinsicIndex = firstFiniteNumber(raw.extrinsic_index);
  if (!extrinsicHash && (blockNumber == null || extrinsicIndex == null)) {
    return null;
  }

  const callArgs = normalizeExtrinsicCallArgs(raw.call_args);
  const callArgsTotal = countExtrinsicCallArgs(raw.call_args);

  const eventsSource = Array.isArray(rawEvents)
    ? rawEvents
    : Array.isArray(raw.events)
      ? raw.events
      : [];

  const eventsTotal = eventsSource.length;

  const events = Array.isArray(eventsSource)
    ? eventsSource
        .slice(0, MAX_EXTRINSIC_EVENTS)
        .filter(isRecord)
        .map((event) => {
          return {
            block_number: firstFiniteNumber(event.block_number) ?? null,
            event_index: firstFiniteNumber(event.event_index) ?? null,
            event_kind: truncateString(firstString(event.event_kind)),
            hotkey: truncateString(firstString(event.hotkey)),
            coldkey: truncateString(firstString(event.coldkey)),
            netuid: firstFiniteNumber(event.netuid),
            uid: firstFiniteNumber(event.uid),
            amount_tao: firstFiniteNumber(event.amount_tao) ?? null,
            alpha_amount: firstFiniteNumber(event.alpha_amount) ?? null,
            extrinsic_index: firstFiniteNumber(event.extrinsic_index) ?? null,
            observed_at: truncateString(firstString(event.observed_at)),
          } as AccountEvent;
        })
    : [];

  return {
    ...(raw as object),
    block_number: blockNumber ?? null,
    extrinsic_index: extrinsicIndex ?? null,
    extrinsic_hash: extrinsicHash ?? null,
    signer: firstString(raw.signer) ?? null,
    call_module: firstString(raw.call_module) ?? null,
    call_function: firstString(raw.call_function) ?? null,
    summary: truncateString(firstString(raw.summary)?.trim()) || null,
    fee_tao: firstFiniteNumber(raw.fee_tao),
    tip_tao: firstFiniteNumber(raw.tip_tao),
    call_args: callArgs,
    call_args_total: callArgsTotal,
    events,
    events_total: eventsTotal,
    success: typeof raw.success === "boolean" ? raw.success : null,
    observed_at: firstString(raw.observed_at),
  } as Extrinsic;
}

/** Recent extrinsics feed — newest first, offset-paginated (limit ≤ 100). */
export const extrinsicsQuery = (params?: QueryParams) =>
  queryOptions({
    queryKey: k("extrinsics", params ?? {}),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>("/api/v1/extrinsics", "extrinsics", params, signal);
      const data = res.data.flatMap((row) => {
        const x = normalizeExtrinsic(row);
        return x ? [x] : [];
      });
      return { ...res, data } as ApiResult<Extrinsic[]>;
    },
    // Extrinsics turn over with every block once the poller is live.
    staleTime: STALE_SHORT,
  });

/** Single extrinsic by 0x extrinsic_hash. `null` when unknown/cold. */
export const extrinsicQuery = (hash: string) =>
  queryOptions({
    queryKey: k("extrinsic", hash),
    queryFn: async ({ signal }) => {
      const res = await chainHistoryFetch<unknown>(
        `/api/v1/extrinsics/${extrinsicHashPathSegment(hash)}`,
        {
          signal,
        },
      );
      const payload = res.data as unknown;
      const payloadRecord = isRecord(payload) ? payload : {};
      const rawExtrinsic =
        payloadRecord.extrinsic === null
          ? null
          : isRecord(payloadRecord.extrinsic)
            ? (payloadRecord.extrinsic as Record<string, unknown>)
            : payloadRecord;
      const events = Array.isArray(payloadRecord.events) ? payloadRecord.events : undefined;
      return {
        ...res,
        data: normalizeExtrinsic(rawExtrinsic, events),
      } as ApiResult<Extrinsic | null>;
    },
    staleTime: STALE_SHORT,
  });
