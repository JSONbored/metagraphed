// GET /api/v1/subnets/{netuid}/ohlc from market.candles (migration 0074, ADR
// 0029 phase 4): the hourly candles the market build makes from the chain
// core's StakeAdded and StakeRemoved rows, rolled up to the interval in SQL;
// and the 5m and 15m widths from market.candles_5m (migration 0125).
// A leaf of its own, so the answer's other tier and its dependencies stay out
// of whatever imports this one.

import type { MarketStore } from "./pg-market.ts";
import type {
  SubnetOhlcColdTierResult,
  SubnetOhlcQuery,
} from "./subnet-ohlc-cold-tier.ts";
import {
  buildSubnetOhlcFromBuckets,
  MAX_CANDLES,
  MAX_OHLC_WINDOW_DAYS,
  OHLC_INTERVALS,
  ohlcBucketOrigin,
  ohlcWindow,
  type OhlcBucket,
} from "./subnet-ohlc.ts";

const HOUR_MS = 3_600_000;
const RAO_PER_TAO = 1e9;

/**
 * One subnet's candles from market.candles (migration 0074): the hourly
 * candles the market build makes from the chain core's trades, rolled up to
 * the interval in SQL. The same three answers as the cold tier: `miss` for an
 * input it cannot use and for root, `gap` when the table covers no hours or
 * the read fails, and an answer otherwise.
 *
 * The window is whole only where the build's coverage reaches back to its
 * start: before that, an hour with no row would read as an hour with no
 * trade, so a window reaching past the coverage is a floor
 * (`window_truncated`), the flag the cold tier raised for a page it cut.
 * `generatedAt` is the end of the newest whole hour the build holds.
 */
export async function loadSubnetOhlcFromMarket(
  market: Pick<MarketStore, "coverage" | "candles">,
  netuid: number,
  query: SubnetOhlcQuery = {},
  now: () => number = Date.now,
): Promise<SubnetOhlcColdTierResult> {
  if (!Number.isInteger(netuid) || netuid <= 0 || netuid > 65535)
    return { kind: "miss" };
  const interval = query.interval;
  if (typeof interval !== "string" || !Object.hasOwn(OHLC_INTERVALS, interval))
    return { kind: "miss" };
  const days = Number(query.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_OHLC_WINDOW_DAYS)
    return { kind: "miss" };
  const bucketMs = OHLC_INTERVALS[interval];
  const { start, until } = ohlcWindow(query.before, days, bucketMs, now);
  try {
    // A width under an hour is built from the five-minute table (migration
    // 0125). Its historical build can be at a different point from the
    // hourly build, so check coverage for the requested grain.
    const coverage = await market.coverage(
      bucketMs < HOUR_MS ? "candles_5m" : "candles",
    );
    if (!coverage || coverage.from_ms === null || coverage.until_ms === null)
      return { kind: "gap" };
    const rows = await market.candles(netuid, {
      bucketMs,
      originMs: ohlcBucketOrigin(bucketMs),
      sinceMs: start,
      untilMs: Math.min(until, coverage.until_ms),
      limit: MAX_CANDLES + 1,
    });
    const cut = rows.length > MAX_CANDLES;
    const buckets = new Map<number, OhlcBucket>();
    for (const row of cut ? rows.slice(0, MAX_CANDLES) : rows)
      buckets.set(row.bucket_start, {
        open: Number(row.open),
        high: Number(row.high),
        low: Number(row.low),
        close: Number(row.close),
        volumeAlpha: Number(row.volume_alpha) / RAO_PER_TAO,
        volumeTao: Number(row.volume_tao) / RAO_PER_TAO,
        eventCount: row.event_count,
      });
    return {
      kind: "answer",
      data: buildSubnetOhlcFromBuckets(buckets, netuid, {
        interval,
        limit: query.limit,
        windowTruncated: cut || coverage.from_ms > start,
        page: {
          start,
          from: coverage.from_ms,
          until: coverage.until_ms,
          cut,
        },
      }),
      generatedAt: new Date(coverage.until_ms).toISOString(),
    };
  } catch {
    return { kind: "gap" };
  }
}
