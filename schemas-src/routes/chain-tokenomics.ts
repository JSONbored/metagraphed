// GET /api/v1/chain/tokenomics: TAO's supply, emission and halving schedule,
// and where the issued supply is held. Modeled from src/chain-tokenomics.ts's
// buildChainTokenomics().
import { z } from "zod";
import { TaoRemovalSchema } from "../shared.ts";

export const ChainTokenomicsHalvingSchema = z
  .object({
    halving: z
      .int()
      .min(0)
      .describe("The halving's number: 0 is the start, before any halving."),
    starts_at_issuance_tao: z
      .number()
      .min(0)
      .describe(
        "The total issuance at which this halving begins: 21,000,000 x (1 - 2^-halving) TAO, the runtime's own rule.",
      ),
    block_emission_tao: z
      .number()
      .min(0)
      .describe("TAO emitted per block from this halving on: 1 / 2^halving."),
    daily_emission_tao: z
      .number()
      .min(0)
      .describe("block_emission_tao over a day of 12-second blocks (7,200)."),
    reached: z
      .boolean()
      .describe("True when the chain's issuance has reached this halving."),
  })
  .strict()
  .describe("One step of TAO's halving schedule.");

export const ChainTokenomicsArtifactSchema = z
  .object({
    schema_version: z.int().describe("The artifact's schema version."),
    block: z
      .number()
      .int()
      .min(0)
      .describe("The block every chain figure here was read at."),
    captured_at: z
      .string()
      .nullable()
      .describe(
        "When the economics capture was read; null when it carries no time.",
      ),
    max_supply_tao: z
      .number()
      .describe(
        "The supply the halving curve approaches: the runtime constant 2 x 10,500,000 TAO.",
      ),
    total_issuance_tao: z
      .number()
      .min(0)
      .describe(
        "SubtensorModule.TotalIssuance at `block`: every TAO issued, less what has been recycled. Since runtime 508 a burn under the chain's burn mode stays counted here (see tao_removal); earlier burns and recycles are already excluded.",
      ),
    tao_removal: TaoRemovalSchema.nullable().describe(
      "How the chain destroys TAO at `block` and the running burned and recycled totals. Under burn mode, total_issuance_tao less burned_tao is the issued TAO that has not been burned since the count began. Null when the capture predates runtime 508.",
    ),
    unissued_tao: z
      .number()
      .min(0)
      .describe("max_supply_tao less total_issuance_tao."),
    issued_fraction: z
      .number()
      .min(0)
      .max(1)
      .describe("total_issuance_tao / max_supply_tao."),
    halvings: z
      .int()
      .min(0)
      .describe(
        "Halvings the chain has passed, derived from total issuance by the runtime's rule (never the stale BlockEmission storage item).",
      ),
    block_emission_tao: z
      .number()
      .min(0)
      .describe("TAO emitted per block at the current halving."),
    daily_emission_tao: z
      .number()
      .min(0)
      .describe("block_emission_tao over a day of 12-second blocks (7,200)."),
    next_halving: z
      .object({
        halving: z.int().min(1).describe("The next halving's number."),
        starts_at_issuance_tao: z
          .number()
          .min(0)
          .describe("The total issuance at which it begins."),
        remaining_tao: z
          .number()
          .min(0)
          .describe("TAO still to be issued before it begins."),
        blocks_at_current_rate: z
          .int()
          .min(0)
          .nullable()
          .describe(
            "Blocks until it begins if every block issues the current block emission; null when the emission is zero.",
          ),
        earliest_at: z
          .string()
          .nullable()
          .describe(
            "captured_at plus blocks_at_current_rate 12-second blocks. Recycled TAO leaves the issuance, so the halving comes no earlier than this and usually later. Null when either input is.",
          ),
      })
      .strict()
      .describe("The next halving and the earliest it can begin."),
    schedule: z
      .array(ChainTokenomicsHalvingSchema)
      .describe(
        "The halving schedule from the start (halving 0) through halving 8, oldest first.",
      ),
    holdings: z
      .object({
        subnet_reserves_tao: z
          .number()
          .min(0)
          .describe(
            "TAO held in the subnets' pool reserves: SubtensorModule.SubnetTAO summed over every netuid but root, at `block`.",
          ),
        root_reserve_tao: z
          .number()
          .min(0)
          .describe("Root's reserve: SubnetTAO for netuid 0 at `block`."),
        outside_reserves_tao: z
          .number()
          .min(0)
          .describe(
            "Issued TAO in no reserve: total_issuance_tao less both reserves. Free and reserved balances and all other account-held TAO.",
          ),
        subnet_count: z
          .int()
          .min(0)
          .describe("Subnets summed into subnet_reserves_tao (root excluded)."),
      })
      .strict()
      .nullable()
      .describe(
        "Where the issued TAO is held, the three parts summing to total_issuance_tao. Null when a subnet's reserve is missing from the capture or the reserves exceed the issuance: a partial sum would misplace that TAO.",
      ),
    root_stake_tao: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "TAO staked on root, as the economics summary totals it; reported beside root_reserve_tao, which is the reserve the pallet holds for it. Null when the capture has no summary.",
      ),
    usd_per_tao: z
      .number()
      .positive()
      .nullable()
      .describe("The capture's TAO/USD price; null when it carries none."),
    issued_value_usd: z
      .number()
      .min(0)
      .nullable()
      .describe("total_issuance_tao x usd_per_tao; null without a price."),
  })
  .strict()
  .describe(
    "TAO's supply, block emission, halving schedule and the earliest date of the next halving, and where the issued supply is held, all read at one block. Mirrors GET /api/v1/chain/tokenomics.",
  );

export type ChainTokenomicsArtifact = z.infer<
  typeof ChainTokenomicsArtifactSchema
>;
export type ChainTokenomicsHalving = z.infer<
  typeof ChainTokenomicsHalvingSchema
>;
