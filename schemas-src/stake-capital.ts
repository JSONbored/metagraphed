// The stake capital fields (MET-7467) the portfolio and validator routes share:
// capital from the stake state's own pools, never metagraph voting weight.
// The meanings are src/stake-capital-store.ts's.
import { z } from "zod";
import { YIELD_UNAVAILABLE_REASONS } from "../src/stake-capital-store.ts";

export const STAKE_CAPITAL_PROVENANCE = {
  capital_source: z
    .enum(["stake_pools"])
    .nullable()
    .describe(
      "stake_pools when the capital fields come from the stake state's own pools (each staking account's AlphaV2 shares, each pool's TotalHotkeyAlpha and TotalHotkeySharesV2); null when they are unavailable, which leaves every capital field null, never zero.",
    ),
  stake_captured_at: z
    .string()
    .nullable()
    .describe("The newest hotkey-alpha epoch the pools rest on."),
  stake_priced_at: z
    .string()
    .nullable()
    .describe(
      "The oldest pool price the TAO values use: the observation time of a subnet's newest daily market.pool_days row. Null when nothing was priced (root is TAO).",
    ),
  yield_window_days: z
    .int()
    .min(1)
    .describe(
      "The window a yield's value-per-share growth is measured over, in days.",
    ),
};

/** The same fields, optional: a body built before the seam (cached, or from
 * an older image) carries none of them, and its capital is null. */
export const STAKE_CAPITAL_PROVENANCE_OPTIONAL = {
  capital_source: STAKE_CAPITAL_PROVENANCE.capital_source.optional(),
  stake_captured_at: STAKE_CAPITAL_PROVENANCE.stake_captured_at.optional(),
  stake_priced_at: STAKE_CAPITAL_PROVENANCE.stake_priced_at.optional(),
  yield_window_days: STAKE_CAPITAL_PROVENANCE.yield_window_days.optional(),
};

export const VALIDATOR_TOTAL_STAKE_DESCRIPTION =
  "TAO staked to this validator's hotkey across every subnet: TotalHotkeyAlpha on each subnet valued at that subnet's newest daily pool price (stamped by stake_priced_at), root's in TAO. Everything every nominator and the owner holds in its pools, not metagraph voting weight. Null when any of its subnets has no price, or when capital_source is null.";
export const VALIDATOR_ROOT_STAKE_DESCRIPTION =
  "The root (netuid 0) part of total_stake_tao, in TAO. Null when capital_source is null.";
export const VALIDATOR_ALPHA_STAKE_DESCRIPTION =
  "The non-root part of total_stake_tao, in TAO. Null when any non-root subnet has no price, or when capital_source is null.";
export const YIELD_DESCRIPTION =
  "A pool's own value-per-share growth (TotalHotkeyAlpha / TotalHotkeySharesV2) from the subnet's newest epoch against its newest epoch at least yield_window_days earlier, compounded to a year: what a holder's alpha earned after the validator's take, in alpha, with price moves left out. Null when the subnet's epochs do not yet reach back a whole window or the pool did not exist at its start, and when compounding would be more than half of the yearly figure (growth above about 2.5% a week), because no pool repeats such a week for a year.";
export const VALIDATOR_APY_DESCRIPTION =
  "The TAO-weighted mean of this validator's pools' yields. Pools without one are left out: yield_coverage says how much of the measured value remains, and below half of it this is null. " +
  YIELD_DESCRIPTION.replace("A pool's own", "Each pool's own");
export const VALIDATOR_APY_COUNT_DESCRIPTION =
  "The pools with both a yield and a priced value that apy_estimate averages; 0 when capital_source is null.";
export const VALIDATOR_DOMINANCE_DESCRIPTION =
  "total_stake_tao over every validator pool's TAO on the same basis (the newest epoch's pools on priced subnets and root). Null when total_stake_tao is null.";

/** What stands beside a yearly figure: the growth it was made from, and what
 * it leaves out. Absent from a body whose capital is unavailable. */
export const YIELD_EVIDENCE = {
  pool_growth_7d: z
    .number()
    .nullable()
    .optional()
    .describe(
      "The measured growth of value per share over yield_window_days, a fraction, TAO-weighted over every pool it was measured for, those without a yearly figure included. Null when none was measured.",
    ),
  yield_coverage: z
    .number()
    .min(0)
    .max(1)
    .nullable()
    .optional()
    .describe(
      "The share of the measured pools' TAO value that have a yearly figure. Below 1 the yearly figure leaves out the pools that grew too fast to annualize. Null when no growth was measured.",
    ),
  yield_unavailable_reason: z
    .enum(YIELD_UNAVAILABLE_REASONS)
    .nullable()
    .optional()
    .describe(
      "Why the yearly figure is null. growth_not_measured: no pool has a whole window. growth_too_fast_to_annualize: the pools that grew too fast hold more than half of the measured value.",
    ),
};
