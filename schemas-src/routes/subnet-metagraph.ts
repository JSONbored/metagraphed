// GET /api/v1/subnets/{netuid}/metagraph + .../neurons/{uid} +
// .../neurons/{uid}/history + .../validators (types-epic B batch 3, #8057).
// Live neurons/neuron_daily-tier data -- no static file. Modeled from
// src/metagraph-neurons.ts's formatNeuron()/buildSubnetMetagraph()/
// buildNeuronDetail()/buildSubnetValidators() and src/neuron-history.ts,
// cross-checked against the hand-edited SubnetMetagraphArtifact/
// NeuronDetailArtifact/SubnetValidatorsArtifact/NeuronHistoryArtifact
// components they replace, and against live get_subnet_metagraph/get_neuron/
// list_subnet_validators/get_neuron_history responses for subnet 1.
//
// Real finding (bucket b): formatNeuron() only emits immunity_expires_at_block/
// immunity_expires_at when the caller passes a resolved immunityPeriod AND the
// row is currently in its immunity window -- confirmed live (uid 0's is_immunity_
// period:true row on subnet 1 carries both fields; every other row omits them).
// The hand-edited Neuron component already declared both as optional, so this
// is a compatibility confirmation, not a correction.
//
// The Neuron shape is intentionally NOT registered as a shared component here
// (matching subnet-concentration.ts's ConcentrationLensSchema precedent) --
// SubnetMetagraphArtifact/NeuronDetailArtifact/SubnetValidatorsArtifact are its
// only three referrers anywhere in schemas/components/*.schema.json (verified
// via repo-wide $ref grep), and all three are converted together in this same
// batch, so the hand-edited Neuron component key becomes fully orphaned.
import { z } from "zod";
import { ObservedHistoryWindowFields } from "../shared.ts";

// Exported so the surfaces that serve these rows can derive `fields=`'s
// allowed set from the CONTRACT rather than from a second list (#9082) --
// see src/metagraph-neurons.ts's NEURON_PROJECTABLE_FIELDS.
export const NeuronSchema = z
  .object({
    uid: z.int().min(0),
    // #13162: the mechanism (sub-subnet) dimension. Present only on a
    // mechanism-scoped response (`?mechid=`); absent on an unscoped one,
    // whose rows are mechanism 0's.
    mechid: z
      .int()
      .min(0)
      .optional()
      .describe(
        "The mechanism (sub-subnet) this row belongs to. Present only when the request scoped a mechanism via `mechid=`; an unscoped row is mechanism 0's. Under a mechanism, incentive and rank are that mechanism's own and every other field is the subnet's, as the runtime's own mechagraph serves them (#13162).",
      ),
    hotkey: z.string().nullable(),
    coldkey: z.string().nullable(),
    active: z.boolean(),
    validator_permit: z.boolean(),
    rank: z
      .number()
      .nullable()
      .optional()
      .describe(
        "1-based position by incentive, descending. dTAO has no chain rank storage, " +
          "so this is DERIVED by the producer and assigned only to neurons with " +
          "non-zero incentive -- null for the whole incentive == 0 population, which " +
          "is most validators. Verified on netuid 64: non-null on exactly the 16 UIDs " +
          "with incentive > 0. Null means unranked, not rank-last (#9541).",
      ),
    trust: z.number().nullable().optional(),
    validator_trust: z.number().nullable().optional(),
    consensus: z.number().nullable().optional(),
    incentive: z.number().nullable().optional(),
    dividends: z.number().nullable().optional(),
    // #13162: a mechanism-scoped row's Weights and Bonds, as the chain
    // stores them at the mechanism's storage index (netuid + mechid * 4096).
    weight_targets: z
      .array(z.int().min(0).max(65535))
      .nullable()
      .optional()
      .describe(
        "The UIDs this neuron set weights on in the scoped mechanism (SubtensorModule.Weights), parallel to `weights`. Present only under `mechid=`; empty when it set none; null when weights were not captured (#13162).",
      ),
    weights: z
      .array(z.int().min(0).max(65535))
      .nullable()
      .optional()
      .describe(
        "The chain's u16 weight on each of `weight_targets`, as stored (not normalized). Present only under `mechid=` (#13162).",
      ),
    bond_targets: z
      .array(z.int().min(0).max(65535))
      .nullable()
      .optional()
      .describe(
        "The UIDs this neuron holds bonds on in the scoped mechanism at its newest epoch (SubtensorModule.Bonds), parallel to `bonds`. Present only under `mechid=`; empty when it holds none; null when bonds were not captured (#13162).",
      ),
    bonds: z
      .array(z.int().min(0).max(65535))
      .nullable()
      .optional()
      .describe(
        "The chain's u16 bond on each of `bond_targets`, as stored. Present only under `mechid=` (#13162).",
      ),
    emission_tao: z
      .number()
      .nullable()
      .optional()
      .describe(
        "This row's emission in the subnet named by the sibling `netuid`, alpha-denominated for the same reason as the sibling stake field and under the same deliberate on-chain naming (#2550/#8945). netuid 0 (root) is genuine TAO. The RATE PERIOD is one TEMPO -- the subnet's `tempo` hyperparameter, 360 blocks (~20 tempos/day) on effectively every subnet -- not one day: multiply by tempos/day before deriving a daily figure.",
      ),
    stake_tao: z
      .number()
      .nullable()
      .optional()
      .describe(
        "Observed metagraph voting weight for this membership, retained under the legacy stake_tao name. It combines alpha with a weighted root contribution (alpha + tao_weight * root); the root component can appear in several subnet memberships. This is not independently measured principal, a pure alpha holding, or a TAO valuation. Do not price it as alpha, sum it across subnets, or use it as an investment-yield denominator.",
      ),
    registered_at_block: z.int().nullable().optional(),
    is_immunity_period: z.boolean().optional(),
    // registered_at_block+immunity_period; present only while is_immunity_period
    // is true and both inputs are known (#6640) -- omitted, not null, otherwise.
    immunity_expires_at_block: z
      .int()
      .optional()
      .describe(
        "The block immunity ends (registered_at_block + the subnet's live immunity_period); only present while is_immunity_period is true (#6640).",
      ),
    // Wall-clock ETA for immunity_expires_at_block, extrapolated at ~12s/block;
    // only present alongside immunity_expires_at_block.
    immunity_expires_at: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Estimated wall-clock ETA for immunity_expires_at_block, extrapolated from this snapshot's own block/timestamp at ~12s/block; null if that anchor is unavailable (#6640).",
      ),
    axon: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The neuron's announced serving endpoint (ip:port), emitted only when the " +
          "on-chain axon IP is non-zero. Null means NOT SERVING, which is the normal " +
          "state for a validator -- so validator-scoped views read null throughout " +
          "while miner rows on the same table carry a value. There is no alternate " +
          "carrier: AxonServed stores only [netuid, hotkey] (#9541).",
      ),
    axon_routable: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "Whether `axon` points somewhere on the public internet. FALSE means the " +
          "neuron announced an address nobody can reach -- RFC 5737 documentation " +
          "space, RFC 1918 private space, loopback, or 0.0.0.0/8 -- which is NOT the " +
          "same as not announcing, and is why this is a separate field rather than a " +
          "null axon. Measured 2026-08-16: 5.3% of announced axons are unroutable and " +
          "246 of those miners earn incentive; on SN33, 247 of 251 announcements are " +
          "192.0.2.1 and take 99.82% of the subnet's incentive while the four routable " +
          "ones earn nothing (#11373). Null when `axon` itself is null, because " +
          "'not announcing' has no routability to report.",
      ),
    // Only present on SubnetValidatorsArtifact rows (a real Set is always
    // passed there); omitted (not false) on metagraph/neuron-detail rows.
    featured: z.boolean().optional(),
    // Validator take/commission (#2548), global per-hotkey. Null if the
    // hotkey had no Delegates entry at capture time.
    take: z
      .number()
      .nullable()
      .optional()
      .describe(
        "Validator take/commission (0..1) from SubtensorModule::Delegates; null when no Delegates entry at capture.",
      ),
    is_burn_uid: z
      .boolean()
      .optional()
      .describe(
        "True when this UID is a BURN UID (#11094, #13609): its hotkey is `SubtensorModule.SubnetOwnerHotkey` or is owned by the `SubtensorModule.SubnetOwner` account -- the set subtensor's `get_owner_hotkeys` returns -- so the runtime recycles or burns its miner incentive instead of paying it (`SubtensorModule.MinerBurned` records the fraction withheld). A subnet can hold several. Exclude them before deriving any per-miner statistic; an owner validator's dividends are still paid. False for every other UID; absent when the serving tier did not resolve the subnet owner.",
      ),
  })
  .strict()
  .describe(
    "One UID's live metagraph state within a subnet (hot/cold keys, scores, stake/emission, axon, take).",
  );

/**
 * Whether the miners this subnet PAYS are the miners that can be REACHED.
 *
 * Describes the whole subnet, never the response: these counts are computed
 * over every neuron before any `limit`/`sort`/filter narrows `neurons`, so a
 * paged request reports the subnet's figures rather than the page's.
 *
 * ABSENT when the snapshot carried no neurons at all. That is not the same as
 * "pays nobody" -- it is also what a declined cold tier looks like, and a row
 * of zeroes would be a measurement of a subnet nothing was read for.
 */
export const AxonEarningSchema = z
  .object({
    earning_miners: z.int().min(0).meta({
      description:
        "How many neurons earn a non-zero incentive. Incentive is the miner signal (validators are paid dividends), so this is the count of miners this subnet actually pays. Excludes the burn UID when `burn_excluded` is true.",
    }),
    announcing_earners: z.int().min(0).meta({
      description:
        "How many of `earning_miners` publish an axon that points somewhere ROUTABLE. Stricter than 'announces an axon': an address in a private, loopback or reserved range is announced and unreachable, which is 5.3% of announced axons network-wide. Compare against `earning_miners` to read whether being reachable has anything to do with being paid on this subnet -- on roughly half of the subnets that pay miners at all, this is zero.",
    }),
    incentive_share_to_announcers: z.number().min(0).max(1).nullable().meta({
      description:
        "The fraction of this subnet's miner incentive that reaches miners publishing a routable endpoint, 0..1. NULL when no neuron earns incentive -- a subnet paying no miners has no share to report, which is a different answer from 0 ('pays miners, none reachable'). Incentive normalizes to 1.0 within a subnet, so this is a within-subnet proportion and is NOT comparable across subnets as a magnitude.",
    }),
    burn_excluded: z.boolean().meta({
      description:
        "Whether the burn UID was identified and removed from the figures above. Burn earns incentive and is not a miner, so including it dilutes the share. It can only be excluded when the burn hotkey was resolvable from chain state for this request; when false, the figures include burn and should be read as an upper bound on `earning_miners` and a lower bound on the share.",
    }),
  })
  .strict();

export const SubnetMetagraphArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    // #13162: echo of the request's `mechid=` scope -- present exactly when
    // the caller passed one, so an unscoped response stays byte-identical.
    mechid: z
      .int()
      .min(0)
      .optional()
      .describe(
        "The mechanism (sub-subnet) this snapshot is scoped to, echoed from the request's `mechid=`. Absent when the request did not scope a mechanism (#13162).",
      ),
    neuron_count: z.int().min(0),
    captured_at: z.string().nullable().optional(),
    block_number: z.int().nullable().optional(),
    // Optional because it is ABSENT on an empty snapshot -- see the schema's
    // own header for why zeroes would be a claim rather than an answer.
    axon_earning: AxonEarningSchema.optional(),
    neurons: z.array(NeuronSchema),
  })
  .strict();
export type SubnetMetagraphArtifact = z.infer<
  typeof SubnetMetagraphArtifactSchema
>;

export const NeuronDetailArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    // #13162: echo of the request's `mechid=` scope -- present exactly when
    // the caller passed one, so an unscoped response stays byte-identical.
    mechid: z
      .int()
      .min(0)
      .optional()
      .describe(
        "The mechanism (sub-subnet) this card is scoped to, echoed from the request's `mechid=`. Absent when the request did not scope a mechanism (#13162).",
      ),
    captured_at: z.string().nullable().optional(),
    block_number: z.int().nullable().optional(),
    neuron: NeuronSchema.nullable().describe(
      "The UID's live metagraph row; null when absent from the latest snapshot.",
    ),
  })
  .strict()
  .describe(
    "One neuron's live metagraph detail card (#5900). Mirrors GET /api/v1/subnets/{netuid}/neurons/{uid}: neuron is null when that UID is absent from the latest snapshot.",
  );
export type NeuronDetailArtifact = z.infer<typeof NeuronDetailArtifactSchema>;

export const SubnetValidatorsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    validator_count: z.int().min(0),
    captured_at: z.string().nullable().optional(),
    block_number: z.int().nullable().optional(),
    validators: z
      .array(NeuronSchema)
      .describe(
        "Each permitted validator's live metagraph row -- the same NeuronState shape the neuron field returns.",
      ),
  })
  .strict()
  .describe(
    "One subnet's current validator set (#6979). Mirrors GET /api/v1/subnets/{netuid}/validators' data envelope.",
  );
export type SubnetValidatorsArtifact = z.infer<
  typeof SubnetValidatorsArtifactSchema
>;

// Per-day neuron_daily rollup point: a Neuron's state on one snapshot_date
// (every Neuron field, always present per the live neuron_daily rollup query,
// plus the per-point stamp fields) -- confirmed live via get_neuron_history.
const NeuronHistoryPointSchema = z
  .object({
    snapshot_date: z.string(),
    captured_at: z.string().nullable().optional(),
    block_number: z.int().nullable().optional(),
  })
  .extend(NeuronSchema.shape)
  .strict()
  .describe(
    "One day's metagraph state for a single UID (NeuronState fields plus snapshot_date/captured_at/block_number).",
  );

export const NeuronHistoryArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    uid: z.int().min(0),
    window: z.string().nullable().optional(),
    point_count: z.int().min(0),
    /**
     * WHAT THE RESPONSE ACTUALLY COVERED, beside what was asked for (#10788).
     *
     * `window` echoes the REQUEST -- ask for `1y` and this says `1y` -- so
     * without these a consumer receiving 33 points could not tell "that is all
     * that happened" from "that is all we hold". Same reasoning, and the same
     * shape, as /health/failure-reasons: depth counted from the ROWS rather
     * than the requested window.
     *
     * `days_covered` counts DISTINCT days present rather than the span, so a
     * gap in the middle is visible instead of implied away by oldest/newest.
     */
    oldest_day: z.string().nullable(),
    newest_day: z.string().nullable(),
    days_covered: z.int().min(0),
    ...ObservedHistoryWindowFields,
    points: z.array(NeuronHistoryPointSchema),
  })
  .strict()
  .describe(
    "One neuron's per-day metagraph history. Mirrors GET /api/v1/subnets/{netuid}/neurons/{uid}/history.",
  );
export type NeuronHistoryArtifact = z.infer<typeof NeuronHistoryArtifactSchema>;
