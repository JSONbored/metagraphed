/**
 * The candle intervals /ohlc serves and the windows the chart offers. Their
 * own module because the route's search schema reads them, and a route
 * definition loads with the global entry.
 */
export const CHART_INTERVALS = ["1h", "4h", "1d", "1w"] as const;
export type ChartInterval = (typeof CHART_INTERVALS)[number];

export const CHART_RANGES = ["1d", "7d", "14d", "30d", "60d", "90d", "365d"] as const;
export type ChartRange = (typeof CHART_RANGES)[number];
