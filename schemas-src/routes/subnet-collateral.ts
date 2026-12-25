// GET /api/v1/subnets/{netuid}/collateral: the registration collateral miners
// hold on one subnet, from SubtensorModule.MinerCollateral as the producer's
// storage pass read it whole.
import { z } from "zod";

export const MinerCollateralSchema = z
  .object({
    hotkey: z.string().describe("The miner's hotkey (ss58)."),
    coldkey: z
      .string()
      .describe("The account that owns the locked stake (ss58)."),
    locked_alpha: z
      .number()
      .min(0)
      .describe(
        "Alpha still locked: real stake on the hotkey that cannot be withdrawn.",
      ),
    min_locked_alpha: z
      .number()
      .min(0)
      .describe(
        "The floor the miner set: nothing is released below it, and emission tops the lock up to it. 0 is no floor.",
      ),
    earned_alpha: z
      .number()
      .min(0)
      .describe(
        "Emission the hotkey has earned while this entry has existed, incentive and dividends.",
      ),
    drain_ratio: z
      .number()
      .min(0)
      .describe(
        "Alpha released for each alpha of emission earned, fixed at the miner's last registration.",
      ),
  })
  .strict()
  .describe("One miner's locked registration collateral on a subnet.");

export const SubnetCollateralArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe("Block the collateral was read at; null when it was not read."),
    entry_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Miners holding collateral, all of them. 0 is measured; null when it was not read.",
      ),
    total_locked_alpha: z
      .number()
      .min(0)
      .nullable()
      .describe("Alpha locked across all of them; null when it was not read."),
    entries: z
      .array(MinerCollateralSchema)
      .describe("The largest locks first, at most 1,024."),
  })
  .strict()
  .describe(
    "The registration collateral miners hold on one subnet. A lock outlives deregistration, so a listed hotkey need not hold a UID. Mirrors GET /api/v1/subnets/{netuid}/collateral.",
  );
