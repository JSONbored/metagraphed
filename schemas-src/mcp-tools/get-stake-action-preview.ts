// MCP tool `get_stake_action_preview` (types-epic E batch 2, #8065). A
// Human-readable preview of a finalized runtime swap simulation, with an
// advisory and the exact amounts preserved as decimal text.
import { z } from "zod";
import { kindSchema, netuidSchema } from "./shared.ts";

const STAKE_QUOTE_DIRECTIONS = ["stake", "unstake"] as const;

export const GetStakeActionPreviewInputSchema = z
  .object({
    netuid: netuidSchema(),
    amount: z
      .number()
      .gt(0)
      .describe(
        "Amount to quote, in TAO when staking and in alpha when unstaking. Must be greater than 0.",
      )
      .meta({ examples: [10] }),
    direction: kindSchema(STAKE_QUOTE_DIRECTIONS).optional(),
  })
  .strict();
export type GetStakeActionPreviewInput = z.infer<
  typeof GetStakeActionPreviewInputSchema
>;

const EstimatedOutSchema = z
  .object({
    amount: z.number(),
    unit: z.string(),
  })
  .strict();

export const GetStakeActionPreviewOutputSchema = z
  .object({
    netuid: netuidSchema(),
    direction: z.string(),
    amount: z.number(),
    summary: z.string(),
    estimated_out: EstimatedOutSchema.optional(),
    estimated_out_atomic: z
      .string()
      .describe("Exact simulated output in rao or raw alpha.")
      .optional(),
    pool_fee_atomic: z
      .string()
      .describe(
        "Pool fee in the input asset's atomic units, included in the quoted input.",
      )
      .optional(),
    block_number: z
      .int()
      .nonnegative()
      .describe("Finalized block of the simulation.")
      .optional(),
    spot_price_tao: z.number().optional(),
    effective_price_tao: z.number().optional(),
    price_impact_pct: z.number().optional(),
    warnings: z.array(z.string()),
    ok: z.boolean(),
    disclaimer: z.string(),
  })
  .strict();
export type GetStakeActionPreviewOutput = z.infer<
  typeof GetStakeActionPreviewOutputSchema
>;
