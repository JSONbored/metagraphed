// GET /api/v1/subnets/{netuid}/yield + .../yield/history (types-epic B
// batch 2, #8056). Live neurons/neuron_daily-tier stats -- no static file.
// Modeled from src/subnet-yield.ts's buildSubnetYield()/
// buildSubnetYieldHistory(), cross-checked against the hand-edited
// SubnetYieldArtifact/SubnetYieldHistoryArtifact components they replace.
import { z } from "zod";
import {
  DailyHistoryCoverageSchema,
  subnetHistoryArtifactSchema,
} from "../shared.ts";
import { YIELD_SPREAD_FLOOR_NOTE } from "../../src/yield-stake-floor.ts";

/** #13736: the per-UID spread fields share one stated floor. */
const spread = (what: string) =>
  `${what} of the per-UID emission/stake yields. ${YIELD_SPREAD_FLOOR_NOTE}`;

/** This route's own vocabulary, owned here so its MCP tool imports rather than restates it (#9799). */
export const SUBNET_YIELD_WINDOW_VALUES = ["7d", "30d", "90d"] as const;

const SubnetYieldNeuronSchema = z
  .object({
    uid: z.int().min(0),
    hotkey: z.string().nullable(),
    role: z.enum(["validator", "miner"]),
    stake_tao: z
      .number()
      .describe(
        "This row's stake in the subnet named by the sibling `netuid`. ALPHA for non-root subnets -- a non-root neuron's stake is that subnet's own alpha token, not TAO (#2550); netuid 0 (root) stake is genuine TAO. Comparable within one subnet, never summable across subnets: the cross-subnet totals that ARE safe to read as TAO convert through each subnet's alpha price first (#9051/#8803). Kept under the on-chain column name deliberately (#8945).",
      ),
    emission_tao: z
      .number()
      .nullable()
      .describe(
        "This row's emission in the subnet named by the sibling `netuid`, alpha-denominated for the same reason as the sibling stake field and under the same deliberate on-chain naming (#2550/#8945). netuid 0 (root) is genuine TAO. The RATE PERIOD is one TEMPO -- the subnet's `tempo` hyperparameter, 360 blocks (~20 tempos/day) on effectively every subnet -- not one day: multiply by tempos/day before deriving a daily figure.",
      ),
    yield: z.number().nullable(),
    vs_median: z.enum(["above", "below", "at"]).nullable(),
  })
  .strict()
  .describe(
    "One UID's emission-per-stake yield within a subnet's current metagraph snapshot.",
  );

export const SubnetYieldArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    captured_at: z.iso.datetime().nullable(),
    block_number: z.int().nullable(),
    neuron_count: z.int().min(0),
    validator_count: z.int().min(0),
    miner_count: z.int().min(0),
    total_stake_alpha: z.number(),
    total_emission_alpha: z.number(),
    subnet_yield: z.number().nullable(),
    mean_yield: z.number().nullable().describe(spread("Unweighted mean")),
    median_yield: z.number().nullable().describe(spread("Median")),
    p25_yield: z.number().nullable().describe(spread("25th percentile")),
    p75_yield: z.number().nullable().describe(spread("75th percentile")),
    p90_yield: z.number().nullable().describe(spread("90th percentile")),
    neurons: z.array(SubnetYieldNeuronSchema),
  })
  .strict();
export type SubnetYieldArtifact = z.infer<typeof SubnetYieldArtifactSchema>;

const SubnetYieldHistoryPointSchema = z
  .object({
    snapshot_date: z.string(),
    neuron_count: z.int().min(0).optional(),
    validator_count: z.int().min(0).optional(),
    yield_count: z
      .int()
      .min(0)
      .optional()
      .describe(spread("How many UIDs enter the spread")),
    subnet_yield: z.number().nullable().optional(),
    mean_yield: z
      .number()
      .nullable()
      .optional()
      .describe(spread("Unweighted mean")),
    median_yield: z.number().nullable().optional().describe(spread("Median")),
    p25_yield: z
      .number()
      .nullable()
      .optional()
      .describe(spread("25th percentile")),
    p75_yield: z
      .number()
      .nullable()
      .optional()
      .describe(spread("75th percentile")),
    p90_yield: z
      .number()
      .nullable()
      .optional()
      .describe(spread("90th percentile")),
  })
  .strict();

export const SubnetYieldHistoryArtifactSchema = subnetHistoryArtifactSchema(
  SubnetYieldHistoryPointSchema,
)
  .extend(DailyHistoryCoverageSchema.partial().shape)
  .describe(
    "Per-day emission-yield distribution trend for one subnet (newest first) over a 7d/30d/90d window: the subnet-wide return plus the mean/median/p25/p75/p90 of the per-UID emission-per-stake yields. The return-rate twin of /concentration/history and the time-series companion to the /yield snapshot — the per-UID yield distribution (median/percentiles) is not reconstructable from the stake+emission totals in /history. Computed live from the neuron_daily rollup. Coverage gives the oldest and newest returned snapshot dates and counts the distinct days present. An empty series has zero returned days.",
  );
export type SubnetYieldHistoryArtifact = z.infer<
  typeof SubnetYieldHistoryArtifactSchema
>;
