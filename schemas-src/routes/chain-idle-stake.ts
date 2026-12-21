// GET /api/v1/chain/idle-stake (types-epic B batch 6, #8060). Live neurons
// store-tier data -- no static file. Modeled from src/subnet-idle-stake.ts's
// buildChainIdleStake(), cross-checked against the hand-edited
// ChainIdleStakeArtifact component it replaces.
import { z } from "zod";
import {
  IDLE_NEURON_COUNT_DESCRIPTION,
  IDLE_WEIGHT_DESCRIPTION,
  NETWORK_IDLE_STAKE_DESCRIPTION,
  NETWORK_IDLE_WEIGHT_DESCRIPTION,
} from "../concentration-descriptions.ts";

export const ChainIdleStakeArtifactSchema = z
  .object({
    schema_version: z.int(),
    captured_at: z.string().nullable().optional(),
    subnet_count: z.int().min(0),
    total_idle_stake_alpha: z
      .number()
      .min(0)
      .describe(NETWORK_IDLE_WEIGHT_DESCRIPTION),
    subnets: z.array(
      z
        .object({
          netuid: z.int().min(0),
          neuron_count: z.int().min(0),
          idle_neuron_count: z
            .int()
            .min(0)
            .describe(IDLE_NEURON_COUNT_DESCRIPTION),
          idle_stake_alpha: z.number().min(0).describe(IDLE_WEIGHT_DESCRIPTION),
        })
        .strict()
        .describe(
          "Voting weight on one subnet for UIDs with a zero dividends score.",
        ),
    ),
  })
  .strict()
  .describe(NETWORK_IDLE_STAKE_DESCRIPTION);
export type ChainIdleStakeArtifact = z.infer<
  typeof ChainIdleStakeArtifactSchema
>;
