/**
 * The daily series the statistics page can chart, one per URL value. Its own
 * module because the route's search schema reads it, and a route definition
 * loads with the global entry.
 */
export const STAT_METRICS = [
  "stake",
  "emission",
  "validators",
  "active",
  "alpha_price",
  "tao_in_pool",
  "emission_share",
  "incentive_gini",
  "dividends_gini",
  "top_incentive",
  "median_yield",
  "permit_floor",
] as const;
export type StatMetric = (typeof STAT_METRICS)[number];
