// GET /api/v1/chain/delegation-returns: constant-share returns side by side,
// by validator within a subnet or by subnet for one hotkey. Modeled from
// src/delegation-returns.ts.
import { z } from "zod";
import { RETURN_WINDOWS } from "../../src/delegation-returns.ts";
import {
  PoolDailyRiskSchema,
  PoolPerformanceSampleSchema,
} from "./subnet-alpha-pools.ts";

const alphaText = (what: string) =>
  PoolPerformanceSampleSchema.shape.alpha.describe(
    `${what}, u64 alpha atomic units as decimal text.`,
  );
const sharesText = (what: string) =>
  PoolPerformanceSampleSchema.shape.shares.describe(
    `${what}, an exact decimal.`,
  );
const change = (what: string) =>
  z.number().nullable().describe(`${what} A fraction, 0.01 meaning 1%.`);

export const DelegationMarkSchema = PoolPerformanceSampleSchema.omit({
  alpha: true,
  shares: true,
  generation: true,
}).describe(
  "One finalized subnet epoch and the prices at or before it. The epoch is at most eight hours before its daily target, or less than a day where the subnet's epochs are that far apart, and each price at most two hours older. An index reading without quorum has no USD price.",
);

export const SubnetDelegationReturnSchema = z
  .object({
    validators: z
      .int()
      .min(0)
      .describe("Hotkeys holding a validator permit on the subnet now."),
    validators_measured: z.int().min(0),
    alpha_coverage: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe(
        "Alpha now in the measured validators' pools over the alpha in every permitted validator's pool.",
      ),
    alpha_return: change(
      "Mean alpha return of the measured validators, each weighted by its pool's alpha at the start of the window.",
    ),
    median_alpha_return: change(
      "Median alpha return of the measured validators.",
    ),
    tao_return: change("alpha_return compounded with alpha_price_return."),
    usd_return: change("tao_return compounded with tao_usd_return."),
  })
  .strict()
  .describe(
    "How the validators' returns aggregate to their subnet. A validator that lost its permit during the window is not in it.",
  );

export const DelegationSubnetSchema = z
  .object({
    netuid: z.int().min(1),
    registered_at_block: z.int().min(0),
    start: DelegationMarkSchema.nullable().describe(
      "The window's first observation. Null when none was recorded near the target or it belongs to an earlier registration of this netuid.",
    ),
    start_early_hours: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "How many hours before the asked start the first observation lies. A 1-day window that starts 11 hours early measures 35 hours. It is under 8, or under 24 for a subnet whose epochs are up to a day apart. Null without a start.",
      ),
    end: DelegationMarkSchema.describe(
      "The newest epoch whose pools and pool resets are both recorded. A later epoch can exist whose resets are not recorded yet.",
    ),
    samples_observed: z
      .int()
      .min(1)
      .describe("Subnet epochs read for this window."),
    alpha_price_return: change("Change in the alpha spot price in TAO."),
    tao_usd_return: change("Change in USD per TAO."),
    validators: SubnetDelegationReturnSchema.nullable().describe(
      "Null when one hotkey was asked for.",
    ),
  })
  .strict()
  .describe("The bounds and prices every return on one subnet shares.");

export const DelegationReturnSchema = z
  .object({
    netuid: z.int().min(1),
    hotkey: z.string(),
    validator_permit: z
      .boolean()
      .nullable()
      .describe(
        "Whether the hotkey holds a validator permit now. Null when the subnet's permits are not recorded.",
      ),
    start_alpha: alphaText("Pool alpha at the start"),
    start_shares: sharesText("Pool shares at the start"),
    end_alpha: alphaText("Pool alpha at the end"),
    end_shares: sharesText("Pool shares at the end"),
    alpha_return: change(
      "Change in alpha per share, after validator take. Deposits, withdrawals and stake moves do not enter it.",
    ),
    tao_return: change(
      "alpha_return compounded with the alpha spot price in TAO. This is also the performance against holding TAO.",
    ),
    usd_return: change("tao_return compounded with USD per TAO."),
    excess_usd_return: change("usd_return less the USD return of holding TAO."),
    daily_tao_risk: PoolDailyRiskSchema.nullable(),
    samples_observed: z
      .int()
      .min(0)
      .describe("Observations in the window that hold this pool."),
    reasons: z
      .array(z.string())
      .describe(
        "Why a figure is null: missing_start, registration_unconfirmed, empty_or_absent_pool, generation_unknown, generation_changed, spot_unavailable, usd_unavailable, insufficient_daily_marks or daily_marks_not_read.",
      ),
  })
  .strict()
  .describe(
    "One pool's constant-share return at spot prices. It excludes exit fees and slippage and is not a wallet's realized gain.",
  );

export const DelegationReturnsArtifactSchema = z
  .object({
    schema_version: z.int(),
    window: z.enum(RETURN_WINDOWS),
    window_days: z.int().positive(),
    netuid: z.int().min(0).nullable(),
    hotkey: z.string().nullable(),
    observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe("Newest finalized subnet epoch in this response."),
    captured_at: z.string().nullable(),
    sampling: z
      .enum(["daily", "window_ends"])
      .describe(
        "daily reads every day of the window and supports daily_tao_risk. window_ends reads only the first and last observations, for a read across subnets.",
      ),
    count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Returns in this response. Zero without netuid and hotkey, when subnets carries the comparison. Null when the read is unavailable.",
      ),
    subnets: z.array(DelegationSubnetSchema),
    returns: z.array(DelegationReturnSchema),
  })
  .strict()
  .describe(
    "Constant-share delegation returns, best TAO return first and unmeasured pools last. With netuid, every validator holding a permit on the subnet. With hotkey, every subnet where it holds a pool. With neither, no returns and every subnet's aggregate.",
  );
