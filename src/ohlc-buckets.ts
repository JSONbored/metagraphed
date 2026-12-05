// Candle bucket alignment, shared by every tier that buckets: the raw-row
// assembler and the indexed fold (subnet-ohlc.ts, subnet-indexed-aggregates.ts),
// the market build's SQL roll-up (pg-market.ts) and the TAO/USD rates
// (alpha-usd-history.ts). They must agree, or a rate and its candle land in
// different buckets. A leaf, so the rate reader takes no OHLC dependency.

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

// 1970-01-05T00:00:00Z, the first Monday after the epoch. Weeks start on
// Monday, as a market's weekly candle does; the epoch itself is a Thursday, so
// counting weeks from it would start each one mid-week.
const WEEK_ORIGIN_MS = 4 * DAY_MS;

/**
 * Where an interval's buckets start counting from, in epoch-ms: a Monday for
 * the week, the epoch for every width that divides a day.
 */
export function ohlcBucketOrigin(intervalMs: number): number {
  return intervalMs === WEEK_MS ? WEEK_ORIGIN_MS : 0;
}

/** The start of the bucket an instant falls in. */
export function ohlcBucketStart(at: number, intervalMs: number): number {
  const origin = ohlcBucketOrigin(intervalMs);
  return Math.floor((at - origin) / intervalMs) * intervalMs + origin;
}
