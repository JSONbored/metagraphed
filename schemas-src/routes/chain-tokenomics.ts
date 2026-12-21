// GET /api/v1/chain/tokenomics: TAO's supply, emission and halving schedule,
// and reserve breakdown. Modeled from src/chain-tokenomics.ts's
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
        "SubtensorModule.TotalIssuance at `block` determines the halving schedule. Since runtime 508, TAO destroyed under burn mode stays counted here even after a switch to recycle mode. Recycling reduces issuance.",
      ),
    tao_removal: TaoRemovalSchema.nullable().describe(
      "The current removal mode and cumulative amounts burned and recycled since runtime 508. The last-block counters refer to the block before this capture. The signed accounting gap was frozen at migration. Mode changes leave the cumulative counters intact. Null when the capture lacks removal accounting.",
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
            "Total issuance less subnet and root reserves. This residual includes cumulative burns still counted as issued and any signed IssuanceAccountingGap between Subtensor and Balances at the accounting upgrade. Account balances cannot be inferred from it.",
          ),
        subnet_count: z
          .int()
          .min(0)
          .describe("Subnets summed into subnet_reserves_tao (root excluded)."),
      })
      .strict()
      .nullable()
      .describe(
        "Pool reserves and the remaining issuance sum to total_issuance_tao. Null if the capture lacks a root or reserve, has invalid or duplicate subnet IDs, or the reserves exceed issuance.",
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
      .describe(
        "Total issuance times the TAO/USD price, including burns still counted in issuance. Null without a price.",
      ),
  })
  .strict()
  .describe(
    "TAO issuance, block emission, halving schedule, earliest date of the next halving and reserve breakdown at one block. Mirrors GET /api/v1/chain/tokenomics.",
  );

export type ChainTokenomicsArtifact = z.infer<
  typeof ChainTokenomicsArtifactSchema
>;
export type ChainTokenomicsHalving = z.infer<
  typeof ChainTokenomicsHalvingSchema
>;
