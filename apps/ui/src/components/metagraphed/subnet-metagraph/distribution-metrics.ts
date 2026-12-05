/**
 * The neuron fields the distribution page bins. Their own module because the
 * route's search schema reads them, and a route definition loads with the
 * global entry.
 */
export const DISTRIBUTION_METRICS = [
  "stake",
  "emission",
  "incentive",
  "dividends",
  "trust",
  "consensus",
] as const;
export type DistributionMetric = (typeof DISTRIBUTION_METRICS)[number];
