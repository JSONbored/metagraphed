/**
 * The candle intervals /ohlc serves and the windows the chart offers. Their
 * own module because the route's search schema reads them, and a route
 * definition loads with the global entry.
 */
import { QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL } from "@jsonbored/metagraphed";

/** Every candle width the route serves, from its published enum. */
export const CHART_INTERVALS = QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL;
export type ChartInterval = (typeof CHART_INTERVALS)[number];

export const CHART_RANGES = ["1d", "3d", "7d", "14d", "30d", "60d", "90d", "365d"] as const;
export type ChartRange = (typeof CHART_RANGES)[number];

/** The price unit: TAO per alpha, or US dollars at each candle's own TAO/USD rate. */
export const CHART_UNITS = ["tao", "usd"] as const;
export type ChartUnit = (typeof CHART_UNITS)[number];
