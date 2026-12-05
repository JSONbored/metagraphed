import { describe, expect, it } from "vitest";
import { CANDLE_VIEWBOX, cleanCandle, placeCandles, seriesChange } from "./candle-geometry";

const candle = (t: number, open: number, high: number, low: number, close: number, volume = 1) => ({
  t,
  open,
  high,
  low,
  close,
  volume,
});

describe("cleanCandle", () => {
  it("reads a well-formed row", () => {
    expect(
      cleanCandle({ bucket_start: 10, open: 2, high: 3, low: 1, close: 2.5, volume_tao: 7 }),
    ).toEqual({ t: 10, open: 2, high: 3, low: 1, close: 2.5, volume: 7 });
  });

  it("refuses a row whose high or low does not bound its open and close", () => {
    expect(cleanCandle({ bucket_start: 1, open: 2, high: 1.5, low: 1, close: 1.2 })).toBeNull();
    expect(cleanCandle({ bucket_start: 1, open: 2, high: 3, low: 2.1, close: 2.5 })).toBeNull();
    expect(cleanCandle({ bucket_start: 1, open: "x", high: 3, low: 1, close: 2 })).toBeNull();
  });

  it("keeps the candle when only its volume is unreadable", () => {
    expect(cleanCandle({ bucket_start: 1, open: 2, high: 3, low: 1, close: 2 })?.volume).toBeNull();
  });
});

describe("placeCandles", () => {
  const placed = placeCandles([
    candle(2, 12, 14, 11, 13, 4),
    candle(1, 10, 12, 9, 11.5, 2),
    candle(3, 13, 13.5, 8, 9, 1),
  ]);

  it("lays the candles out in time order, one equal slot each", () => {
    expect(placed.map((c) => c.t)).toEqual([1, 2, 3]);
    const slot = CANDLE_VIEWBOX.width / 3;
    expect(placed.map((c) => c.x)).toEqual([slot / 2, slot * 1.5, slot * 2.5]);
    expect(placed[0]!.width).toBeLessThan(slot);
  });

  it("draws higher prices higher, the wick around the body", () => {
    for (const c of placed) {
      expect(c.yHigh).toBeLessThanOrEqual(c.yTop);
      expect(c.yTop).toBeLessThanOrEqual(c.yBottom);
      expect(c.yBottom).toBeLessThanOrEqual(c.yLow);
    }
    // The highest high (14) sits nearest the top; the lowest low (8) nearest the bottom.
    expect(Math.min(...placed.map((c) => c.yHigh))).toBe(placed[1]!.yHigh);
    expect(Math.max(...placed.map((c) => c.yLow))).toBe(placed[2]!.yLow);
    expect(placed[1]!.yHigh).toBeGreaterThan(0);
    expect(placed[2]!.yLow).toBeLessThan(CANDLE_VIEWBOX.height);
  });

  it("marks a candle rising when it closed at or above its open", () => {
    expect(placed.map((c) => c.rising)).toEqual([true, true, false]);
  });

  it("scales volume bars to the largest", () => {
    expect(placed[1]!.volumeHeight).toBe(CANDLE_VIEWBOX.volume);
    expect(placed[0]!.volumeHeight).toBe(CANDLE_VIEWBOX.volume / 2);
  });

  it("draws a flat series inside the plot rather than at an edge", () => {
    const [flat] = placeCandles([candle(1, 5, 5, 5, 5)]);
    expect(flat!.yHigh).toBeGreaterThan(0);
    expect(flat!.yLow).toBeLessThan(CANDLE_VIEWBOX.height);
  });

  it("places nothing for no candles", () => {
    expect(placeCandles([])).toEqual([]);
  });
});

describe("seriesChange", () => {
  it("measures from the first open to the last close", () => {
    const change = seriesChange([candle(2, 12, 14, 11, 13, 4), candle(1, 10, 12, 9, 11, 2)]);
    expect(change).toMatchObject({ open: 10, close: 13, high: 14, low: 9, volume: 6 });
    expect(change?.change).toBeCloseTo(0.3, 12);
    expect(seriesChange([])).toBeNull();
  });
});
