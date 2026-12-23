// GET /api/v1/chain/concentration/subnets (#9717). Live neurons store-tier data --
// no static file, the same read its /chain/concentration sibling performs, kept
// grouped by netuid instead of collapsed into one aggregate.
//
// The row is a FLATTENED scorecard rather than the nested ConcentrationMetrics
// block the sibling uses, and deliberately so: this route serves ONE lens per
// response so that a caller can sort and project it. `?sort=gini` acting on
// `row.gini` is the whole point; `row.emission.gini` would need a path syntax
// no other list surface here has.
import { z } from "zod";
import {
  CONCENTRATION_FIELD_DESCRIPTIONS,
  CONCENTRATION_LENS_DESCRIPTION,
  ENTITY_COUNT_DESCRIPTION,
  UIDS_PER_ENTITY_DESCRIPTION,
} from "../concentration-descriptions.ts";
import { QUERY_ENUMS } from "../query-enums.ts";

// Derived from the vocabulary owner rather than restated (#10987): this file
// and src/concentration.ts each declared both lists, and nothing compared them.
export const CONCENTRATION_LENSES = QUERY_ENUMS.concentrationLens;
export const CONCENTRATION_RANKING_SORTS = QUERY_ENUMS.concentrationRankingSort;

// Every metric is nullable together: a subnet whose chosen lens has no positive
// distribution carries nulls across the board and says so via `unmeasured`,
// rather than carrying zeros that would read as a perfectly equal subnet.
export const SubnetConcentrationRowSchema = z
  .object({
    netuid: z.int().min(0),
    neuron_count: z.int().min(0),
    entity_count: z.int().min(0).describe(ENTITY_COUNT_DESCRIPTION),
    uids_per_entity: z
      .number()
      .nullable()
      .describe(UIDS_PER_ENTITY_DESCRIPTION),
    miner_uid_count: z.int().min(0).optional().meta({
      description:
        "Miner UIDs on this subnet's current metagraph: every UID paid miner incentive, whatever permit it holds, and every UID paid nothing that holds no validator permit. The UIDs the subnet owner's keys hold are excluded, because the runtime withholds their incentive (#11094/#11098). Close to the number every leaderboard calls 'miners'.",
    }),
    earning_miner_count: z.int().min(0).optional().meta({
      description:
        "How many of them are paid miner incentive right now; 0 where the subnet's split gives miners nothing. Against miner_uid_count this is the screening fact a count alone hides -- and this bulk row is the LIVE grain, read off the current snapshot. The windowed answer is /subnets/{netuid}/emission-split/history -- per day on each point, and over the whole window in `miner_earnings.earning_miner_count` -- and it is the larger number, because it counts miners that earned earlier in the window and do not now.",
    }),
    holders: z
      .int()
      .min(0)
      .nullable()
      .describe(CONCENTRATION_FIELD_DESCRIPTIONS.holders),
    total: z
      .number()
      .nullable()
      .describe(
        "Sum for the selected lens in voting weight units or one tempo of emission (TAO on Root, each subnet's own alpha elsewhere). Compare shares across subnets instead of summing these totals.",
      ),
    gini: z.number().nullable().describe(CONCENTRATION_FIELD_DESCRIPTIONS.gini),
    hhi: z.number().nullable(),
    hhi_normalized: z.number().nullable(),
    nakamoto_coefficient: z
      .int()
      .min(0)
      .nullable()
      .describe(CONCENTRATION_FIELD_DESCRIPTIONS.nakamoto_coefficient),
    top_1pct_share: z.number().nullable(),
    top_5pct_share: z.number().nullable(),
    top_10pct_share: z.number().nullable(),
    top_20pct_share: z.number().nullable(),
    entropy: z
      .number()
      .nullable()
      .describe(CONCENTRATION_FIELD_DESCRIPTIONS.entropy),
    entropy_normalized: z
      .number()
      .nullable()
      .describe(CONCENTRATION_FIELD_DESCRIPTIONS.entropy_normalized),
    unmeasured: z.boolean(),
  })
  .strict();

export const ChainConcentrationSubnetsArtifactSchema = z
  .object({
    schema_version: z.int(),
    lens: z.enum(CONCENTRATION_LENSES).describe(CONCENTRATION_LENS_DESCRIPTION),
    sort: z.enum(CONCENTRATION_RANKING_SORTS),
    order: z.enum(["asc", "desc"]),
    subnet_count: z.int().min(0),
    measured_subnet_count: z.int().min(0),
    returned: z.int().min(0),
    limit: z.int().min(1),
    neuron_count: z.int().min(0),
    captured_at: z.string().nullable(),
    // Dimension-free facts only. A median of a ratio compares across subnets;
    // a SUM of per-subnet alpha does not, because each subnet's alpha is a
    // different token -- the rule /chain/holders already states.
    network: z
      .object({
        median_gini: z.number().nullable(),
        median_nakamoto_coefficient: z.number().nullable(),
        median_top_1pct_share: z.number().nullable(),
        single_holder_subnet_count: z.int().min(0),
      })
      .strict(),
    subnets: z.array(SubnetConcentrationRowSchema),
  })
  .strict();
export type ChainConcentrationSubnetsArtifact = z.infer<
  typeof ChainConcentrationSubnetsArtifactSchema
>;
