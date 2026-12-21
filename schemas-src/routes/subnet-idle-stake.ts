// GET /api/v1/subnets/{netuid}/idle-stake (types-epic B batch 1, #8055).
// Live neurons-tier scorecard -- no static file. Modeled from
// src/subnet-idle-stake.ts's buildSubnetIdleStake() (every field always
// set), cross-checked against the hand-edited SubnetIdleStakeArtifact
// component it replaces.
import { z } from "zod";
import {
  IDLE_NEURON_COUNT_DESCRIPTION,
  IDLE_WEIGHT_DESCRIPTION,
  SUBNET_IDLE_STAKE_DESCRIPTION,
} from "../concentration-descriptions.ts";

export const SubnetIdleStakeArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    captured_at: z.string().nullable().optional(),
    neuron_count: z.int().min(0),
    idle_neuron_count: z.int().min(0).describe(IDLE_NEURON_COUNT_DESCRIPTION),
    idle_stake_alpha: z.number().min(0).describe(IDLE_WEIGHT_DESCRIPTION),
  })
  .strict()
  .describe(SUBNET_IDLE_STAKE_DESCRIPTION);
export type SubnetIdleStakeArtifact = z.infer<
  typeof SubnetIdleStakeArtifactSchema
>;
