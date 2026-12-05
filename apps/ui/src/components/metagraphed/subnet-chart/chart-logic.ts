import { formatAbsoluteTime } from "@/lib/metagraphed/format";
import type { SubnetOhlcCandle } from "@/lib/metagraphed/types";
import { cleanCandle, type Candle } from "./candle-geometry";
import type { ChartInterval, ChartRange } from "./chart-intervals";

/**
 * The windows each interval offers, so a chart holds between about two dozen
 * and a few hundred candles: enough to read a trend, few enough that each
 * candle stays wide enough to see and point at. The middle one is the default.
 */
export const RANGES_FOR: Record<ChartInterval, readonly ChartRange[]> = {
  "1h": ["1d", "7d", "14d"],
  "4h": ["7d", "30d", "60d"],
  "1d": ["30d", "90d", "365d"],
  "1w": ["90d", "365d"],
};

export const DEFAULT_INTERVAL: ChartInterval = "4h";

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

/** The served candles the chart can draw, oldest first; a malformed one is dropped. */
export function chartCandles(candles: readonly SubnetOhlcCandle[]): Candle[] {
  return candles
    .map((candle) => cleanCandle(candle))
    .filter((candle): candle is Candle => candle != null)
    .sort((a, b) => a.t - b.t);
}

/** A candle's bucket start: the day for daily and weekly candles, the hour otherwise. */
export function candleTime(t: number, interval: ChartInterval): string {
  const iso = new Date(t).toISOString();
  if (interval === "1d" || interval === "1w") return iso.slice(0, 10);
  return formatAbsoluteTime(iso) ?? iso;
}
