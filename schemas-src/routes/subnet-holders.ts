// GET /api/v1/subnets/{netuid}/holders (#9557): the per-subnet alpha holder
// leaderboard. Modeled from src/subnet-holders.ts's buildSubnetHolders().
//
// Every aggregate here is NULLABLE for one reason: the route declines rather
// than answering when it cannot prove its inputs (no complete hotkey_alpha pass)
// or when the question has no holder set (netuid 0, which the Alpha map does not
// cover). A declined read carries `holders: []` with `degraded.reason` set and
// every count null -- so `0` in any of these fields is a MEASURED zero, and the
// schema must not let a decline masquerade as one.
import { z } from "zod";
import { registrationShape } from "./subnet-alpha-pools.ts";

export const SubnetHolderSchema = z
  .object({
    coldkey: z.string(),
    // Alpha, not TAO. Within one subnet alpha is already a common unit, so the
    // ranking needs no price join -- and carries none of the price-staleness
    // caveats the chain-wide holdings columns must.
    alpha: z
      .number()
      .min(0)
      .describe(
        "ALPHA, not TAO. Within one subnet alpha is already a common unit, so there is no price conversion and none of its staleness -- multiply by the subnet's alpha_price_tao for TAO.",
      ),
    // This holder's alpha over the subnet's FULL measured total, so it means the
    // same thing at ?limit=5 and ?limit=100. Null when the total is zero: with
    // nothing measured there is no share to state.
    share_of_total: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe(
        "This holder's alpha over the subnet's FULL measured total, so it means the same thing at limit 5 and limit 100. Null when the total is zero.",
      ),
    // Distinct hotkeys this coldkey holds the subnet's alpha through --
    // registered on it or not, which is the part reading off `neurons` misses.
    hotkey_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Distinct hotkeys this `coldkey` holds the subnet's alpha through -- registered on it or not, which is the part a neurons-sourced view misses.",
      ),
  })
  .strict()
  .describe(
    "One `coldkey`'s holding of a subnet's alpha, including alpha staked to hotkeys that hold no UID on that subnet.",
  );

export const SubnetHoldersConcentrationSchema = z
  .object({
    // Each is summed over the top N of the FULL holder set, never over the
    // returned page. Null when there is no total to divide by.
    top5_share: z.number().min(0).max(1).nullable(),
    top10_share: z.number().min(0).max(1).nullable(),
    top20_share: z.number().min(0).max(1).nullable(),
  })
  .strict()
  .describe(
    "Concentration of a subnet's alpha, each rank summed over the top N of the FULL holder set rather than the returned page.",
  );

export const SubnetHoldersDegradedSchema = z
  .object({
    reason: z.enum([
      // No hotkey_alpha pass has completed, so pool totals cannot be trusted to
      // rank anything -- a partial ledger underprices rather than visibly
      // dropping rows, which is why this declines instead of serving.
      "pool_totals_unproven",
      // netuid 0: SubtensorModule::Alpha carries no root data at all, so there
      // is no holder set here rather than an empty one.
      "root_not_in_alpha_map",
      // No D1 binding, or the read failed.
      "unavailable",
    ]),
  })
  .strict()
  .describe(
    "A field's own statement that its zero is not a measurement (#9307): the stream it reads is uncurated or was never emitted, or the derivation behind it could not answer this request. Absent on every trustworthy answer.",
  );

export const SubnetHoldersArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    limit: z.int().min(1).nullable(),
    // Distinct coldkeys holding this subnet's alpha -- the whole set, not the
    // returned page's length.
    holder_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Distinct coldkeys holding this subnet's alpha -- the whole set, never the returned page's length.",
      ),
    total_alpha: z.number().min(0).nullable(),
    concentration: SubnetHoldersConcentrationSchema,
    // The one block every row and aggregate was read at: the shares and the
    // pool totals both, so no position is valued against totals read at
    // another block.
    observed_block: z
      .int()
      .min(1)
      .nullable()
      .describe(
        "The block this answer was read at: the subnet's newest epoch observation at or before the newest whole stake-shares pass. The shares (SubtensorModule.AlphaV2) and the pools (TotalHotkeyAlpha, TotalHotkeySharesV2) are both read at this block, so each alpha here is AlphaV2 x TotalHotkeyAlpha / TotalHotkeySharesV2 in chain storage there. Null on a decline, and when the subnet has no epoch observation to read at.",
      ),
    ...registrationShape,
    captured_at: z.iso
      .datetime()
      .nullable()
      .describe("The time of observed_block, which every row was valued at."),
    // Kept for the callers that read it: the shares are now read at the pool's
    // block, so it is the same time as captured_at.
    positions_captured_at: z.iso
      .datetime()
      .nullable()
      .describe(
        "The time the shares were read at: observed_block's, the same as captured_at, since the shares and the pool totals are read at one block. Null when no holder was measured.",
      ),
    holders: z.array(SubnetHolderSchema),
    // Present ONLY on a decline. Its absence is what says the ranking is real.
    degraded: SubnetHoldersDegradedSchema.optional().describe(
      "Present ONLY on a decline. Its absence is what says the ranking is real -- an empty holders list with no degraded block means the subnet genuinely has no measured holders.",
    ),
  })
  .strict();
export type SubnetHoldersArtifact = z.infer<typeof SubnetHoldersArtifactSchema>;
