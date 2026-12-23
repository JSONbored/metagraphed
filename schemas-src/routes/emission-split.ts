// GET /api/v1/subnets/{netuid}/emission-split/history (#10928).
//
// The served shape of src/emission-split.ts. THE ONE SCHEMA -- REST publishes
// it through openapi.json, the MCP tool's outputSchema IS this artifact schema
// by identity (schemas-src/mcp-tools/get-subnet-emission-split-history.ts), and
// the GraphQL type is generated from it. A field renamed here is a compile
// error on all three surfaces rather than a drift nobody notices.
//
// Two things the schema has to carry that a naive response would drop:
//
//   1. WHAT IS MEASURED. Which UIDs were paid as miners and which as
//      validators is read from their incentive and dividends, never from the
//      validator permit (src/uid-pay.ts). What each side was paid is the slot
//      of the split `split_source` names: the runtime default before runtime
//      497, the subnet's own declared split since (MET-7385). `field_sources`
//      states it per field, and the descriptions here say it in prose so a
//      reader of the OpenAPI alone cannot miss it.
//   2. THE DENOMINATION. `*_alpha` is alpha for every non-root subnet despite
//      the `_tao` suffix the underlying column carries. Within one subnet a
//      share is dimensionless and safe; across subnets it is not, and a caller
//      summing alpha across subnets is adding different units.
import { z } from "zod";
import {
  DailyHistoryWindowFields,
  FieldSourcesSchema,
  subnetHistoryArtifactSchema,
} from "../shared.ts";

/** Where a day's split comes from (MET-7385): owned here, imported by every
 * per-day surface that names one. */
export const SPLIT_SOURCE_VALUES = [
  "runtime_default",
  "declared",
  "first_observed",
  "unobserved",
] as const;

const SubnetEmissionSplitPointSchema = z
  .object({
    snapshot_date: z.string(),
    neuron_count: z.int().min(0).optional().meta({
      description:
        "UIDs in `validator_count` or `miner_count`, each once: a UID paid for both is in both of those counts.",
    }),
    validator_count: z.int().min(0).optional().meta({
      description:
        "Validator UIDs on this day: every UID paid dividends, and every UID paid nothing that holds a validator permit.",
    }),
    miner_count: z.int().min(0).optional().meta({
      description:
        "Miner UIDs on this day: every UID paid miner incentive, whatever permit it holds, and every UID paid nothing that holds no validator permit. The UIDs the subnet owner's keys hold are excluded, because the runtime withholds their incentive.",
    }),
    earning_validator_count: z.int().min(0).optional().meta({
      description: "UIDs that were paid dividends on this day.",
    }),
    earning_miner_count: z.int().min(0).optional().meta({
      description:
        "UIDs that were paid miner incentive on this day, whether or not they hold a validator permit. 0 on a day whose split gives miners nothing. Against `miner_count` this is how many registered miners earned anything at all — the median subnet has almost none, and a miner count read alone overstates participation.",
    }),
    validator_alpha: z.number().nullable().optional().meta({
      description:
        "Alpha paid as dividends over ONE TEMPO (the subnet's `tempo` hyperparameter, +1 blocks), not the day's: `uid_alpha` x `validator_share_of_uid`. A day's validator leg is `validator_share` x `total_alpha`. Null when the day's split is unobserved. ALPHA-denominated for every non-root subnet — safe to compare within one subnet, never across subnets without the price join.",
    }),
    miner_alpha: z.number().nullable().optional().meta({
      description:
        "Alpha paid as miner incentive over ONE TEMPO, as `validator_alpha` is, without what the runtime withholds from the subnet owner's own UIDs (`burned_alpha`), so this is what miners actually receive. A UID with a validator permit that earns incentive is counted here. A day's miner leg is `miner_share` x `total_alpha`.",
    }),
    burned_alpha: z.number().nullable().optional().meta({
      description:
        "Miner incentive of UIDs the subnet owner's keys hold, over ONE TEMPO. The runtime burns or recycles it instead of paying it. An owner validator's dividends are paid and are in `validator_alpha`. 0 on a subnet whose owner UIDs earn no incentive.",
    }),
    uid_alpha: z.number().nullable().optional().meta({
      description:
        "Emission across the whole UID set over ONE TEMPO. This is NOT the day's total emission on two counts: it is one tempo of the day, and the subnet owner's cut is paid outside the UID set, so it is a tempo of the distributable remainder — see `total_alpha`.",
    }),
    validator_share_of_uid: z.number().nullable().optional().meta({
      description:
        "Validators' part of what the UID set was paid: the split's validator slot over its validator and miner slots, 0 where no UID earned dividends. Null when the day emitted nothing or its split is unobserved.",
    }),
    burned_share_of_uid: z.number().nullable().optional().meta({
      description:
        "The withheld part of what the UID set was paid. With `validator_share_of_uid` and `miner_share_of_uid` this sums to 1, less a slot that paid nobody; null as they are.",
    }),
    miner_share_of_uid: z.number().nullable().optional().meta({
      description:
        "Miners' part of what the UID set was paid: the split's miner slot over its validator and miner slots, times the part of that day's incentive that went to UIDs the owner's keys do not hold.",
    }),
    owner_cut: z.number().nullable().optional().meta({
      description:
        "The owner share applied to this day (MET-7385). Before runtime 497 (2026-11-26 on) every subnet's was the runtime default `SubnetOwnerCut`, 11796/65535 — 18%, not 1/6; since, it is the subnet's own SubnetEmissionWeights owner slot, from 0% to 33%. `split_source` says which. Null when the day's split is unobserved.",
    }),
    split_source: z.enum(SPLIT_SOURCE_VALUES).optional().meta({
      description:
        "Which split reconstructed this day: `runtime_default` (a day before runtime 497, paid under the global owner cut), `declared` (the subnet's SubnetEmissionWeights and SubnetGammaEmission in force at the day's end, from the state capture), `first_observed` (a day between the upgrade and the capture's first observation, carried back from the first observed split only where it cannot have differed: it is the default, or the day's UID emission per unit of alpha out matches it) or `unobserved` (no split is known, so every share of the day is null; the counts and `uid_alpha` are still published).",
    }),
    total_alpha: z.number().nullable().optional().meta({
      description:
        "The whole day's alpha emission: `alpha_out_emission x 7200 blocks`. RECONSTRUCTED. Null when the day's snapshot carries no `alpha_out_emission` — the `*_of_uid` shares are still published beside it, because how the UID set was paid is a real answer even when the day's total is not known.",
    }),
    owner_alpha: z.number().nullable().optional().meta({
      description:
        "The owner leg, `total_alpha x owner_cut`. RECONSTRUCTED. It is NOT summed from the rows — the owner cut is paid outside the UID set, so no per-UID row carries it.",
    }),
    owner_share: z.number().nullable().optional().meta({
      description:
        "Owner share of the whole day. Reconstructed. `owner_share + removed_share + gamma_share + validator_share + miner_share + burned_share` sums to 1 within rao precision, less a slot that paid nobody.",
    }),
    removed_share: z.number().nullable().optional().meta({
      description:
        "The day's burn and recycle slots together: alpha that left circulation rather than reaching anyone (MET-7385). 0 on every day paid under the runtime default. Reconstructed.",
    }),
    gamma_share: z.number().nullable().optional().meta({
      description:
        "The day's gamma shares together: alpha converted into other subnets' gamma for the owner hotkey (MET-7385). 0 on every day paid under the runtime default. Reconstructed.",
    }),
    removed_alpha: z.number().nullable().optional().meta({
      description: "`total_alpha x removed_share`. Reconstructed.",
    }),
    gamma_alpha: z.number().nullable().optional().meta({
      description: "`total_alpha x gamma_share`. Reconstructed.",
    }),
    validator_share: z.number().nullable().optional().meta({
      description:
        "Validator share of the WHOLE day: the day's validator slot, 0 where no UID earned dividends. Validators' stakers receive most of it. Reconstructed.",
    }),
    tao_usd: z.number().nullable().optional().meta({
      description:
        "The day's last PRICED usd_per_tao observation from the TAO/USD index (#9609) -- the rate every *_usd_day leg below used. Null before the series began (2026-08-02) or on an unpriceable day; the legs are null with it.",
    }),
    total_usd_day: z.number().nullable().optional().meta({
      description:
        "RECONSTRUCTED (#11095): total_alpha x alpha_price_tao x tao_usd. The whole chain of assumptions is visible in this point's own fields; null when any link is. Do not hand-roll this from an assumed split constant -- the shares here are measured.",
    }),
    owner_usd_day: z.number().nullable().optional().meta({
      description: "owner_alpha x alpha_price_tao x tao_usd; null as above.",
    }),
    removed_usd_day: z.number().nullable().optional().meta({
      description: "removed_alpha, priced the same way; null as above.",
    }),
    gamma_usd_day: z.number().nullable().optional().meta({
      description: "gamma_alpha, priced the same way; null as above.",
    }),
    validator_usd_day: z.number().nullable().optional().meta({
      description:
        "The distributable day total x validator_share_of_uid, priced. Null when any input is.",
    }),
    miner_usd_day: z.number().nullable().optional().meta({
      description:
        "What the subnet's miners collectively received that day in USD: the distributable day total x miner_share_of_uid (the owner UIDs' withheld incentive excluded), priced through the day's alpha price and TAO/USD rate. THE figure a revenue screen wants, derived from the subnet's own split rather than an assumed constant.",
    }),
    burned_usd_day: z.number().nullable().optional().meta({
      description:
        "The withheld leg, priced the same way: miner incentive the runtime burned or recycled instead of paying the owner's UIDs.",
    }),
    miner_share: z.number().nullable().optional().meta({
      description:
        "Miner share of the whole day: the day's miner slot, less what the runtime withheld from the owner's UIDs (`burned_share`). 0 when the split gives miners nothing. Reconstructed.",
    }),
    burned_share: z.number().nullable().optional().meta({
      description:
        "Share of the whole day withheld from the UIDs the subnet owner's keys hold and burned or recycled. Reconstructed.",
    }),
    alpha_price_tao: z.number().nullable().optional().meta({
      description:
        "The day's alpha price in TAO: the pool's spot (`tao_in_pool / alpha_in_pool`) from the same daily snapshot, 1 on root. Not `SubnetMovingPrice`, the chain's lagging emission-weighting average, which a young subnet trails by an order of magnitude. Null when the pool cannot support a price.",
    }),
    total_tao: z.number().nullable().optional().meta({
      description:
        "`total_alpha` priced through `alpha_price_tao`. Reconstructed, and null whenever either input is.",
    }),
  })
  .strict();

export const SubnetEmissionSplitHistoryArtifactSchema =
  subnetHistoryArtifactSchema(SubnetEmissionSplitPointSchema)
    .extend(DailyHistoryWindowFields)
    .extend({
      miner_earnings: z
        .object({
          earning_miner_count: z.int().min(0).meta({
            description:
              "Miner UIDs that were paid incentive on ANY day of the window. A WINDOW count, deliberately not a live one: /chain/concentration/subnets publishes an `earning_miner_count` of its own read off the current snapshot, so the two differ by the miners that earned earlier in the window and do not right now -- and the smaller live number is the one that describes today.",
          }),
          zero_miner_count: z.int().min(0).meta({
            description:
              "Miner UIDs seen in the window that were never paid -- published beside the percentiles because on the median subnet this is most of them, and a distribution over earners alone reads as universal income.",
          }),
          p50_alpha_day: z.number().nullable().meta({
            description:
              "The MEDIAN earning miner's alpha per day: their share of the window's summed miner pay (dividends and the owner UIDs' withheld incentive excluded) x the basis point's miner_alpha_day. Nearest-rank, so it is a real miner's figure and not an interpolation.",
          }),
          p75_alpha_day: z.number().nullable().meta({
            description:
              "The 75th-percentile earning miner's alpha per day, same derivation as p50.",
          }),
          p90_alpha_day: z.number().nullable().meta({
            description:
              "The 90th-percentile earning miner's alpha per day, same derivation as p50.",
          }),
          top_alpha_day: z.number().nullable().meta({
            description:
              "The single largest earning miner's alpha per day. A ceiling, never a typical figure -- on a concentrated subnet it is multiples of p90.",
          }),
          p50_usd_day: z.number().nullable().meta({
            description:
              "What the MEDIAN earning miner makes per day in USD -- each UID's share of the window's summed miner pay (dividends and the owner UIDs' withheld incentive excluded) x the newest point's miner_usd_day. Null when that point's USD chain is (no priced tao-usd day, unknown alpha price).",
          }),
          p75_usd_day: z.number().nullable().meta({
            description:
              "The 75th-percentile earning miner's USD per day, same derivation as p50_usd_day.",
          }),
          p90_usd_day: z.number().nullable().meta({
            description:
              "The 90th-percentile earning miner's USD per day, same derivation as p50_usd_day.",
          }),
          top_usd_day: z.number().nullable().meta({
            description:
              "The single largest earning miner's USD per day. A ceiling, never a typical figure.",
          }),
          basis_date: z.string().nullable().meta({
            description:
              "The point whose per-day legs priced these figures -- the newest in the window.",
          }),
        })
        .strict()
        .nullable()
        .optional()
        .meta({
          description:
            "THE MINER INCOME DISTRIBUTION (#11096): what a miner here actually makes, per day, at p50/p75/p90 and the top earner, in alpha and USD -- shares measured from the window's per-UID miner pay, priced through the newest point's own legs. Null when the window holds no miner UIDs.",
        }),
      field_sources: FieldSourcesSchema.optional(),
    })
    .describe(
      "Per-day split of one subnet's emission by recipient class — owner, validators, miners — over a 7d/30d/90d window, newest first. Each side's share is the subnet's own split; which UIDs were paid as miners and which as validators is MEASURED from their incentive and dividends in the per-UID neuron_daily rollup, never from the validator permit. The owner leg and every absolute figure are RECONSTRUCTED, because the owner's cut is paid outside the UID set. A subnet with no daily rollup resolves to a schema-stable empty series (point_count 0), never null. Mirrors GET /api/v1/subnets/{netuid}/emission-split/history.",
    );
