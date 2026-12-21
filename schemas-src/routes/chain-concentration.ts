// GET /api/v1/chain/concentration (types-epic B batch 6, #8060). Live
// neurons store-tier data -- no static file. Modeled from src/concentration.ts's
// buildChainConcentration() (which reuses computeConcentration(), the exact
// function ConcentrationMetricsSchema in shared.ts models, from types-epic B
// batch 3/#8057), cross-checked against the hand-edited
// ChainConcentrationArtifact component it replaces.
import { z } from "zod";
import {
  ENTITY_COUNT_DESCRIPTION,
  NETWORK_CONCENTRATION_DESCRIPTION,
  NETWORK_EMISSION_DESCRIPTION,
  UIDS_PER_ENTITY_DESCRIPTION,
  VOTING_WEIGHT_DESCRIPTION,
} from "../concentration-descriptions.ts";
import { ConcentrationMetricsSchema } from "../shared.ts";

export const ChainConcentrationArtifactSchema = z
  .object({
    schema_version: z.int(),
    subnet_count: z
      .int()
      .min(0)
      .describe("Distinct subnets the snapshot spans."),
    neuron_count: z.int().min(0),
    entity_count: z.int().min(0).describe(ENTITY_COUNT_DESCRIPTION),
    uids_per_entity: z
      .number()
      .nullable()
      .describe(UIDS_PER_ENTITY_DESCRIPTION),
    captured_at: z.string().nullable(),
    // NULLABLE, and this card's own description already said so -- "Metric
    // blocks are null on a cold/empty store" -- while all five promised
    // non-null (#10786).
    //
    // The PRODUCER is right. `computeConcentration` (src/concentration.ts)
    // returns `ConcentrationScorecard | null` and answers null when no value in
    // the population is positive, so a cold store or an all-zero network has no
    // scorecard to report. The HISTORY variant of this same card
    // (chain-concentration-history.ts) has carried `.nullable()` on all five
    // since it was written -- one shape, two schemas, and only one of them
    // true.
    stake: ConcentrationMetricsSchema.nullable().describe(
      "Per UID. " + VOTING_WEIGHT_DESCRIPTION,
    ),
    emission: ConcentrationMetricsSchema.nullable().describe(
      "Per UID. " + NETWORK_EMISSION_DESCRIPTION,
    ),
    entity_stake: ConcentrationMetricsSchema.nullable().describe(
      "Summed across UIDs with matching coldkeys. " + VOTING_WEIGHT_DESCRIPTION,
    ),
    entity_emission: ConcentrationMetricsSchema.nullable().describe(
      "Summed across UIDs with matching coldkeys. " +
        NETWORK_EMISSION_DESCRIPTION,
    ),
    validator_stake: ConcentrationMetricsSchema.nullable().describe(
      "Per UID with a validator permit. " + VOTING_WEIGHT_DESCRIPTION,
    ),
  })
  .strict()
  .describe(NETWORK_CONCENTRATION_DESCRIPTION);
export type ChainConcentrationArtifact = z.infer<
  typeof ChainConcentrationArtifactSchema
>;
