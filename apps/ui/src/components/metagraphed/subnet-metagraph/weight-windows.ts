/**
 * The windows /weights/setters serves; the route refuses any other. Its own
 * module because the route's search schema reads it, and a route definition
 * loads with the global entry.
 */
export const WEIGHT_WINDOWS = ["7d", "30d"] as const;
export type WeightWindow = (typeof WEIGHT_WINDOWS)[number];
