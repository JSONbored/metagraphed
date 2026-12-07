/**
 * Validator capital provenance.
 *
 * The data API publishes capital only from each validator's own stake pools
 * and marks the response with `capital_source: "stake_pools"`. Any other
 * source, including an absent one or an older cache entry that priced voting
 * weight as principal, carries no capital the website may show.
 */
export const STAKE_POOLS_CAPITAL_SOURCE = "stake_pools";

/** Whether a response's capital comes from the stake state's pools. */
export function isPoolCapital(source: unknown): source is typeof STAKE_POOLS_CAPITAL_SOURCE {
  return source === STAKE_POOLS_CAPITAL_SOURCE;
}

/** A finite capital reading from a pool-backed response, otherwise null. */
export function poolValue(source: unknown, value: unknown): number | null {
  if (!isPoolCapital(source)) return null;
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return typeof value !== "boolean" && value !== "" && Number.isFinite(n) ? n : null;
}

/** Shared explanation for unavailable validator capital and yield metrics. */
export const VALIDATOR_PRINCIPAL_UNAVAILABLE =
  "Capital value, APY and capital rankings are unavailable. The source records voting weight (alpha + tao_weight × root), which does not establish delegated principal.";

/** What pool-backed validator capital is, and why its APY may still be blank. */
export const VALIDATOR_POOL_CAPITAL =
  "Stake is each validator's own capital in the stake pools: alpha on each subnet valued at that subnet's newest daily pool price, plus root in TAO. APY is its pools' 7-day value-per-share growth and stays blank until seven days of pool history exist. Realized returns are not published.";

/** The capital note that matches a response's capital source. */
export function validatorCapitalNote(source: unknown): string {
  return isPoolCapital(source) ? VALIDATOR_POOL_CAPITAL : VALIDATOR_PRINCIPAL_UNAVAILABLE;
}
