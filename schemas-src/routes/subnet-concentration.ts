// GET /api/v1/subnets/{netuid}/concentration + .../concentration/history
// (types-epic B batch 2, #8056). Live neurons/neuron_daily-tier stats -- no
// static file. Modeled from src/concentration.ts's buildConcentration()/
// buildConcentrationHistory(), cross-checked against the hand-edited
// SubnetConcentrationArtifact/SubnetConcentrationHistoryArtifact components
// they replace.
//
// The five lenses USE the shared ConcentrationMetrics component (#10214).
// They held a local copy of it, on the reasoning that the hand-written
// artifact never $ref'd it either and converting it was out of #8056's batch.
// Both reasons were about migration order, not about the shape: the copy was
// byte-identical to the shared one, and being unregistered it inlined five
// more times -- so the published GraphQL schema grew five anonymous twins of
// a type it already had a name for.
import { z } from "zod";
import {
  EMISSION_UNIT_DESCRIPTION,
  ENTITY_COUNT_DESCRIPTION,
  SUBNET_CONCENTRATION_DESCRIPTION,
  SUBNET_CONCENTRATION_HISTORY_DESCRIPTION,
  UIDS_PER_ENTITY_DESCRIPTION,
  VOTING_WEIGHT_DESCRIPTION,
} from "../concentration-descriptions.ts";
import {
  ConcentrationMetricsSchema,
  DailyHistoryWindowFields,
  subnetHistoryArtifactSchema,
} from "../shared.ts";

/** This route's own vocabulary, owned here so its MCP tool imports rather than restates it (#9799). */
export const SUBNET_CONCENTRATION_WINDOW_VALUES = ["7d", "30d", "90d"] as const;

export const SubnetConcentrationArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    neuron_count: z.int().min(0),
    entity_count: z.int().min(0).describe(ENTITY_COUNT_DESCRIPTION),
    uids_per_entity: z
      .number()
      .nullable()
      .optional()
      .describe(UIDS_PER_ENTITY_DESCRIPTION),
    captured_at: z.string().nullable().optional(),
    stake: ConcentrationMetricsSchema.nullable().describe(
      "Per UID. " + VOTING_WEIGHT_DESCRIPTION,
    ),
    emission: ConcentrationMetricsSchema.nullable().describe(
      "Per UID. " + EMISSION_UNIT_DESCRIPTION,
    ),
    entity_stake: ConcentrationMetricsSchema.nullable()
      .optional()
      .describe(
        "Summed across UIDs with matching coldkeys. " +
          VOTING_WEIGHT_DESCRIPTION,
      ),
    entity_emission: ConcentrationMetricsSchema.nullable()
      .optional()
      .describe(
        "Summed across UIDs with matching coldkeys. " +
          EMISSION_UNIT_DESCRIPTION,
      ),
    validator_stake: ConcentrationMetricsSchema.nullable()
      .optional()
      .describe(
        "Per UID with a validator permit. " + VOTING_WEIGHT_DESCRIPTION,
      ),
  })
  .strict()
  .describe(SUBNET_CONCENTRATION_DESCRIPTION);
export type SubnetConcentrationArtifact = z.infer<
  typeof SubnetConcentrationArtifactSchema
>;

const SubnetConcentrationHistoryPointSchema = z
  .object({
    snapshot_date: z.string(),
    neuron_count: z.int().min(0).optional(),
    stake_gini: z.number().nullable().optional(),
    stake_nakamoto_coefficient: z.int().nullable().optional(),
    stake_top_10pct_share: z.number().nullable().optional(),
    emission_gini: z.number().nullable().optional(),
    emission_nakamoto_coefficient: z.int().nullable().optional(),
    emission_top_10pct_share: z.number().nullable().optional(),
  })
  .strict();

export const SubnetConcentrationHistoryArtifactSchema =
  subnetHistoryArtifactSchema(SubnetConcentrationHistoryPointSchema)
    .extend(DailyHistoryWindowFields)
    .describe(SUBNET_CONCENTRATION_HISTORY_DESCRIPTION);
export type SubnetConcentrationHistoryArtifact = z.infer<
  typeof SubnetConcentrationHistoryArtifactSchema
>;
