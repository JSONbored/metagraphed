import { formatAbsoluteTime } from "@/lib/metagraphed/format";
import type { SubnetOhlcCandle } from "@/lib/metagraphed/types";
import { cleanCandle, type Candle } from "./candle-geometry";
import type { ChartInterval, ChartRange, ChartUnit } from "./chart-intervals";

/**
 * The windows each interval offers, so a chart holds between about two dozen
 * and a few hundred candles: enough to read a trend, few enough that each
 * candle stays wide enough to see and point at. The middle one is the default.
 */
export const RANGES_FOR: Record<ChartInterval, readonly ChartRange[]> = {
  "5m": ["1d", "3d"],
  "15m": ["1d", "3d", "7d"],
  "1h": ["1d", "7d", "14d"],
  "4h": ["7d", "30d", "60d"],
  "1d": ["30d", "90d", "365d"],
  "1w": ["90d", "365d"],
};

/** The interval's own default window. */
export function defaultRange(interval: ChartInterval): ChartRange {
  const ranges = RANGES_FOR[interval];
  return ranges[Math.floor((ranges.length - 1) / 2)]!;
}

/** The window to read: the one asked for when the interval offers it, else its default. */
export function resolveRange(interval: ChartInterval, range: ChartRange | undefined): ChartRange {
  return range && RANGES_FOR[interval].includes(range) ? range : defaultRange(interval);
}

/** A window's length in days, as `?days=` takes it. */
export function rangeDays(range: ChartRange): number {
  return Number(range.slice(0, -1));
}

/**
 * One served candle in the chart's unit. In USD it is its own `_usd` twin,
 * priced by one TAO/USD reading from the candle's own bucket; a candle older
 * than the USD index has none, and is left out rather than converted at a rate
 * from another time.
 */
export function unitCandle(candle: SubnetOhlcCandle, unit: ChartUnit) {
  if (unit === "tao") return candle;
  const prices = [candle.open_usd, candle.high_usd, candle.low_usd, candle.close_usd];
  // Number(null) is 0, a price; an unpriced candle is no candle.
  if (prices.some((price) => typeof price !== "number")) return null;
  return {
    bucket_start: candle.bucket_start,
    open: candle.open_usd,
    high: candle.high_usd,
    low: candle.low_usd,
    close: candle.close_usd,
    volume_tao: candle.volume_usd,
  };
}

/** The served candles the chart can draw, oldest first, in the unit; a malformed or unpriced one is dropped. */
export function chartCandles(
  candles: readonly SubnetOhlcCandle[],
  unit: ChartUnit = "tao",
): Candle[] {
  return candles
    .map((candle) => {
      const inUnit = unitCandle(candle, unit);
      return inUnit ? cleanCandle(inUnit) : null;
    })
    .filter((candle): candle is Candle => candle != null)
    .sort((a, b) => a.t - b.t);
}

/** A candle's bucket start: the day for daily and weekly candles, the minute otherwise. */
export function candleTime(t: number, interval: ChartInterval): string {
  const iso = new Date(t).toISOString();
  if (interval === "1d" || interval === "1w") return iso.slice(0, 10);
  return formatAbsoluteTime(iso) ?? iso;
}
