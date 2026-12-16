import { queryOptions } from "@tanstack/react-query";
import { QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL } from "@jsonbored/metagraphed";
import { apiFetch } from "./client";
import { historyCursor } from "./history-cursor";
import {
  coerceFiniteNumber,
  firstFiniteNumber,
  firstString,
  isRecord,
  metagraphedQueryKey as k,
  STALE_MED,
} from "./queries";
import type { SubnetOhlc, SubnetOhlcCandle } from "./types";

// A finite candle field, or 0 -- matches normalizeSubnetAlphaVolume's own
// "0 is a real value" convention for volume/count fields (unlike
// sentiment_ratio/vol_mcap_ratio, which stay null to distinguish "no data"
// from "genuinely zero").
export function normalizeSubnetOhlcCandle(raw: unknown): SubnetOhlcCandle | null {
  if (!isRecord(raw)) return null;
  const bucketStart = firstFiniteNumber(raw.bucket_start);
  if (bucketStart == null) return null;
  return {
    bucket_start: bucketStart,
    bucket_start_iso: firstString(raw.bucket_start_iso) ?? new Date(bucketStart).toISOString(),
    open: coerceFiniteNumber(raw.open) ?? 0,
    high: coerceFiniteNumber(raw.high) ?? 0,
    low: coerceFiniteNumber(raw.low) ?? 0,
    close: coerceFiniteNumber(raw.close) ?? 0,
    volume_alpha: coerceFiniteNumber(raw.volume_alpha) ?? 0,
    volume_tao: coerceFiniteNumber(raw.volume_tao) ?? 0,
    event_count: firstFiniteNumber(raw.event_count) ?? 0,
    // The USD twins ride along only where the server priced the candle: an
    // older candle's null stays absent, never a $0 price.
    ...Object.fromEntries(
      OHLC_USD_FIELDS.flatMap((field) => {
        const value = firstFiniteNumber(raw[field]);
        return value == null ? [] : [[field, value]];
      }),
    ),
  };
}

/** A candle's USD fields, each priced at the candle's own TAO/USD rate. */
const OHLC_USD_FIELDS = [
  "open_usd",
  "high_usd",
  "low_usd",
  "close_usd",
  "volume_usd",
  "usd_per_tao",
] as const;

// Cold/absent store, an empty window, or root (netuid 0) all yield a
// schema-stable empty candles array -- never throws. A malformed individual
// candle row is dropped rather than poisoning the whole series.
/** The candle widths /ohlc serves: the route's own published enum. */
const OHLC_INTERVALS = QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL;

export function normalizeSubnetOhlc(netuid: number, _interval: string, raw: unknown): SubnetOhlc {
  const d = isRecord(raw) ? raw : {};
  const candles = Array.isArray(d.candles)
    ? d.candles.map(normalizeSubnetOhlcCandle).filter((c): c is SubnetOhlcCandle => c != null)
    : [];
  const normalizedInterval = OHLC_INTERVALS.find((name) => name === d.interval) ?? "1h";
  return {
    schema_version: firstFiniteNumber(d.schema_version) ?? 1,
    netuid: firstFiniteNumber(d.netuid) ?? netuid,
    interval: normalizedInterval,
    candles,
    next_before: historyCursor.parse(d.next_before) || null,
    coverage_from: historyCursor.parse(d.coverage_from) || null,
    coverage_until: historyCursor.parse(d.coverage_until) || null,
    root_excluded: d.root_excluded === true || netuid === 0,
    candle_count: firstFiniteNumber(d.candle_count) ?? null,
    window_truncated: d.window_truncated === true,
    declined: isRecord(d.degraded),
  };
}

export interface SubnetOhlcParams {
  interval?: SubnetOhlc["interval"];
  before?: string;
  /** Lookback window in days (server clamps to [1, 365], default 90). */
  days?: number;
}

// GET /api/v1/subnets/{netuid}/ohlc (#5655): open/high/low/close/volume
// candles from the same account_events stream /volume reads, bucketed by
// ?interval=. Root (netuid 0) always normalizes to root_excluded:true with
// an empty series, matching the server's own short-circuit.
export const subnetOhlcQuery = (netuid: number, params: SubnetOhlcParams = {}) => {
  const interval = params.interval ?? "1h";
  return queryOptions({
    queryKey: k("subnet-ohlc", netuid, interval, params.days ?? null, params.before ?? null),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetOhlc>>(`/api/v1/subnets/${netuid}/ohlc`, {
        params: { interval, days: params.days, before: params.before },
        signal,
      });
      return {
        data: normalizeSubnetOhlc(netuid, interval, res.data),
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });
};
