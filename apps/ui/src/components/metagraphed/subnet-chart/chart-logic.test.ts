import { describe, expect, it } from "vitest";
import { QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL } from "@jsonbored/metagraphed";
import type { SubnetOhlcCandle } from "@/lib/metagraphed/types";
import {
  RANGES_FOR,
  candleTime,
  chartCandles,
  defaultRange,
  rangeDays,
  resolveRange,
} from "./chart-logic";
import { CHART_INTERVALS, CHART_RANGES } from "./chart-intervals";

const candle = (t: number, o: number, h: number, l: number, c: number): SubnetOhlcCandle => ({
  bucket_start: t,
  bucket_start_iso: new Date(t).toISOString(),
  open: o,
  high: h,
  low: l,
  close: c,
  volume_alpha: 10,
  volume_tao: 1,
  event_count: 3,
});

describe("the windows each interval offers", () => {
  it("offers exactly the widths the route publishes", () => {
    expect([...CHART_INTERVALS]).toEqual([...QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL]);
  });

  it("are windows the route admits, with a default among them", () => {
    for (const interval of CHART_INTERVALS) {
      for (const range of RANGES_FOR[interval]) expect(CHART_RANGES).toContain(range);
      expect(RANGES_FOR[interval]).toContain(defaultRange(interval));
    }
    expect(defaultRange("4h")).toBe("30d");
    expect(defaultRange("1w")).toBe("90d");
  });

  it("keep a window the interval offers and replace one it does not", () => {
    expect(resolveRange("1h", "7d")).toBe("7d");
    expect(resolveRange("1h", "365d")).toBe("7d");
    expect(resolveRange("1d", undefined)).toBe("90d");
  });

  it("stay within one read's 2000 candles", () => {
    const perDay = { "5m": 288, "15m": 96, "1h": 24, "4h": 6, "1d": 1, "1w": 1 / 7 } as const;
    for (const interval of CHART_INTERVALS) {
      for (const range of RANGES_FOR[interval]) {
        expect(rangeDays(range) * perDay[interval]).toBeLessThanOrEqual(2000);
      }
    }
  });
});

describe("chartCandles", () => {
  it("in USD draws each candle's own dollar twin, and leaves out one with no rate", () => {
    const priced = {
      ...candle(2_000, 1, 2, 0.5, 1.5),
      open_usd: 100,
      high_usd: 200,
      low_usd: 50,
      close_usd: 150,
      volume_usd: 99,
      usd_per_tao: 100,
    };
    const unpriced = {
      ...candle(1_000, 1, 1.2, 0.9, 1.1),
      open_usd: null,
      high_usd: null,
      low_usd: null,
      close_usd: null,
      volume_usd: null,
      usd_per_tao: null,
    };
    const usd = chartCandles([priced, unpriced], "usd");
    expect(usd).toEqual([{ t: 2_000, open: 100, high: 200, low: 50, close: 150, volume: 99 }]);
    // The same series in TAO keeps both.
    expect(chartCandles([priced, unpriced]).map((c) => c.t)).toEqual([1_000, 2_000]);
  });

  it("sorts oldest first and drops a candle whose prices are out of order", () => {
    const out = chartCandles([
      candle(2_000, 1, 2, 0.5, 1.5),
      candle(1_000, 1, 1.2, 0.9, 1.1),
      candle(3_000, 1, 0.8, 0.5, 0.9), // high under the open
    ]);
    expect(out.map((c) => c.t)).toEqual([1_000, 2_000]);
    expect(out[0]!.volume).toBe(1);
  });
});

describe("candleTime", () => {
  it("names the day for daily and weekly candles", () => {
    const t = Date.UTC(2026, 11, 1);
    expect(candleTime(t, "1d")).toBe("2026-12-01");
    expect(candleTime(t, "1w")).toBe("2026-12-01");
    expect(candleTime(t, "1h")).not.toBe("2026-12-01");
  });
});
