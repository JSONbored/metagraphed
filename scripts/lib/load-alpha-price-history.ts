/** How far back the live economics refresh reads daily alpha prices. The longest
 * change window is 30 days; the rest is slack for days with no sample. */
export const ALPHA_PRICE_HISTORY_LOOKBACK_DAYS = 40;

/** The oldest UTC day that read includes, as YYYY-MM-DD. */
export function alphaPriceHistoryCutoff(
  lookbackDays: number = ALPHA_PRICE_HISTORY_LOOKBACK_DAYS,
  now: () => number = Date.now,
): string {
  const cutoff = now() - Math.trunc(lookbackDays) * 86_400_000;
  return new Date(cutoff).toISOString().slice(0, 10);
}
