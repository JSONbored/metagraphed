/** One OHLC candle as the chart reads it; `t` is the bucket start in epoch-ms. */
export interface Candle {
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** TAO traded in the bucket; null when the source did not say. */
  volume: number | null;
}

export interface PlacedCandle extends Candle {
  /** Centre of the candle's slot, in viewBox units. */
  x: number;
  /** Body width, in viewBox units. */
  width: number;
  yHigh: number;
  yLow: number;
  /** Top and bottom of the body; equal for a candle that opened at its close. */
  yTop: number;
  yBottom: number;
  /** Height of the volume bar under the price plot, in viewBox units. */
  volumeHeight: number;
  rising: boolean;
}

export interface CandleBox {
  width: number;
  /** Height of the price plot. */
  height: number;
  /** Height of the volume strip under it. */
  volume: number;
}

export const CANDLE_VIEWBOX: CandleBox = { width: 1000, height: 260, volume: 56 };

/** The share of a slot the body fills, so neighbouring candles never touch. */
const BODY_SHARE = 0.64;
/** Headroom above the highest high and below the lowest low. */
const PAD_SHARE = 0.06;

/** A candle whose prices are finite and ordered (low ≤ open, close ≤ high), or null. */
export function cleanCandle(raw: {
  bucket_start?: unknown;
  open?: unknown;
  high?: unknown;
  low?: unknown;
  close?: unknown;
  volume_tao?: unknown;
}): Candle | null {
  const nums = [raw.bucket_start, raw.open, raw.high, raw.low, raw.close].map(Number);
  if (!nums.every(Number.isFinite)) return null;
  const [t, open, high, low, close] = nums as [number, number, number, number, number];
  if (low > Math.min(open, close) || high < Math.max(open, close) || low < 0) return null;
  const volume = Number(raw.volume_tao);
  return {
    t,
    open,
    high,
    low,
    close,
    volume: Number.isFinite(volume) && volume >= 0 ? volume : null,
  };
}

/**
 * Candles laid out left to right in time order, each in an equal slot: a
 * bucket with no trade is no candle, so the slots are the candles the source
 * has, never the calendar's buckets. Prices share one linear scale over the
 * lowest low and highest high; volume bars share their own from zero.
 */
export function placeCandles(
  candles: readonly Candle[],
  box: CandleBox = CANDLE_VIEWBOX,
): PlacedCandle[] {
  if (candles.length === 0) return [];
  const sorted = [...candles].sort((a, b) => a.t - b.t);
  let lo = Infinity;
  let hi = -Infinity;
  let maxVolume = 0;
  for (const c of sorted) {
    lo = Math.min(lo, c.low);
    hi = Math.max(hi, c.high);
    maxVolume = Math.max(maxVolume, c.volume ?? 0);
  }
  // A flat series still needs a band to draw in: centre it.
  const span = hi - lo || Math.abs(hi) || 1;
  const top = hi + span * PAD_SHARE;
  const bottom = Math.max(0, lo - span * PAD_SHARE);
  const scale = (v: number) => ((top - v) / (top - bottom || 1)) * box.height;
  const slot = box.width / sorted.length;
  return sorted.map((c, i) => {
    const yOpen = scale(c.open);
    const yClose = scale(c.close);
    return {
      ...c,
      x: slot * i + slot / 2,
      width: Math.max(slot * BODY_SHARE, 0.5),
      yHigh: scale(c.high),
      yLow: scale(c.low),
      yTop: Math.min(yOpen, yClose),
      yBottom: Math.max(yOpen, yClose),
      volumeHeight: maxVolume > 0 && c.volume != null ? (c.volume / maxVolume) * box.volume : 0,
      rising: c.close >= c.open,
    };
  });
}

/** The first open and last close of the series, and the change between. */
export function seriesChange(candles: readonly Candle[]) {
  if (candles.length === 0) return null;
  const sorted = [...candles].sort((a, b) => a.t - b.t);
  const open = sorted[0]!.open;
  const close = sorted[sorted.length - 1]!.close;
  return {
    open,
    close,
    high: Math.max(...sorted.map((c) => c.high)),
    low: Math.min(...sorted.map((c) => c.low)),
    change: open > 0 ? (close - open) / open : null,
    volume: sorted.reduce((sum, c) => sum + (c.volume ?? 0), 0),
  };
}
