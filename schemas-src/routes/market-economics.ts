// GET /api/v1/subnets/{netuid}/pool, GET /api/v1/chain/economics and
// GET /api/v1/subnets/{netuid}/weight-delegates. A subnet's pool and emission
// storage, the chain's economics and a subnet's mechanism weight delegates, as
// the gamma capture and the producer's archive walk sample them into the
// typed tables (market.pool_samples, market.chain_samples,
// state.mech_weight_delegates). Every amount is the runtime's own integer as a
// decimal string, and every fixed-point value its exact decimal, so nothing is
// rounded on the way out. A value the block did not hold is null.
import { z } from "zod";
import { TREND_WINDOWS } from "../../src/route-limits.ts";
import { PRICE_REFERENCE_MODES } from "../market-sync.ts";

const text = (description: string) =>
  z.string().nullable().describe(description);

/** Each pool column the samples hold as text, and what it is on chain. */
const POOL_TEXT = {
  tao_in: "SubnetTAO: the pool's TAO reserve, in rao.",
  alpha_in:
    "SubnetAlphaIn: the pool's alpha reserve, in raw alpha (10^9 to one alpha).",
  alpha_out:
    "SubnetAlphaOut: the alpha outstanding outside the pool, in raw alpha.",
  price:
    "The swap's spot price at the block (SwapRuntimeApi), in rao per alpha.",
  moving_price: "SubnetMovingPrice (I96F32), exact, in TAO per alpha.",
  fast_moving_price:
    "SubnetFastMovingPrice (U64F64), exact. Null where the runtime holds none.",
  volume:
    "SubnetVolume: the TAO traded through the pool in all, in rao (u128).",
  balancer_tao: "Swap.BalancerTaoReservoir, in rao.",
  balancer_alpha: "Swap.BalancerAlphaReservoir, in raw alpha.",
  balancer_quote:
    "Swap.SwapBalancer's quote weight, in Perquintill parts of 10^18 (one half by default).",
  scrap_alpha: "Swap.ScrapReservoirAlpha, in raw alpha.",
  alpha_issuance: "AlphaAssets.TotalAlphaIssuance, in raw alpha.",
  alpha_burned: "AlphaAssets.AlphaBurned, in raw alpha.",
  alpha_recycled: "AlphaAssets.AlphaRecycled, in raw alpha.",
  tao_in_emission:
    "SubnetTaoInEmission: the TAO injected into the pool per block, in rao.",
  alpha_in_emission:
    "SubnetAlphaInEmission: the alpha injected into the pool per block, in raw alpha.",
  alpha_out_emission:
    "SubnetAlphaOutEmission: the alpha emitted to participants per block, in raw alpha.",
  excess_tao: "SubnetExcessTao, in rao.",
  root_sell_tao: "SubnetRootSellTao, in rao.",
  protocol_alpha: "SubnetProtocolAlpha, in raw alpha.",
  tao_flow:
    "SubnetTaoFlow: the net TAO staked into the subnet since the last epoch, in rao (signed).",
  protocol_flow: "SubnetProtocolFlow, in rao (signed).",
  ema_tao_flow: "SubnetEmaTaoFlow's average (I64F64), exact, in rao.",
  ema_tao_flow_block:
    "The block SubnetEmaTaoFlow's average was last updated at.",
  ema_protocol_flow: "SubnetEmaProtocolFlow's average (I64F64), exact, in rao.",
  ema_protocol_flow_block:
    "The block SubnetEmaProtocolFlow's average was last updated at.",
  pending_server_emission:
    "PendingServerEmission: the miners' emission accrued toward the next epoch, in raw alpha.",
  pending_validator_emission: "PendingValidatorEmission, in raw alpha.",
  pending_root_alpha_divs: "PendingRootAlphaDivs, in raw alpha.",
  pending_owner_cut: "PendingOwnerCut, in raw alpha.",
  owner_cut_accrued: "SubnetOwnerCutAccrued, in raw alpha.",
  miner_burned: "MinerBurned (U96F32), exact.",
  root_prop:
    "RootProp (U96F32), exact: the root proportion of the subnet's validator emission.",
  locked: "SubnetLocked: the TAO locked at registration, in rao.",
  recycled_for_registration: "RAORecycledForRegistration, in rao.",
  gamma_price: "SubnetGammaPrice's raw U64F64 bits, as a decimal string.",
  gamma_pending: "PendingGammaEmission, in raw alpha.",
  gamma_unconverted:
    "The subnet's UnconvertedGammaEmission across its targets, in raw alpha.",
} as const;

/** The pool columns served as text, in the order the schema lists them. */
export const POOL_TEXT_COLUMNS = Object.freeze(
  Object.keys(POOL_TEXT),
) as readonly (keyof typeof POOL_TEXT)[];

export const PoolSampleSchema = z
  .object({
    block_number: z.int().min(0),
    observed_at: z.string(),
    ...(Object.fromEntries(
      Object.entries(POOL_TEXT).map(([column, description]) => [
        column,
        text(description),
      ]),
    ) as Record<keyof typeof POOL_TEXT, z.ZodNullable<z.ZodString>>),
    fee_rate: z
      .int()
      .min(0)
      .max(65535)
      .nullable()
      .describe(
        "The swap fee in parts of 65,535: the subnet's own Swap.FeeRate, or the chain-wide default (Swap.DefaultFeeRateStore from runtime 601, 33 before it) for a subnet with none.",
      ),
    gamma_enabled: z.boolean().nullable().describe("SubnetGammaEnabled."),
    gamma_whitelisted: z
      .boolean()
      .nullable()
      .describe("SubnetGammaEmissionWhitelisted."),
  })
  .strict()
  .describe("One subnet's pool and emission storage at one block.");

const observation = {
  window: z.enum(TREND_WINDOWS as [string, ...string[]]),
  resolution: z.enum(["300_blocks", "utc_day"]),
  captured_from: z.string().nullable(),
  captured_to: z.string().nullable(),
  point_count: z.int().min(0),
  window_truncated: z
    .boolean()
    .nullable()
    .describe("True if any interval is missing. Null without observations."),
};

export const SubnetPoolArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    ...observation,
    latest: PoolSampleSchema.nullable().describe(
      "The newest sample. Null until one is held.",
    ),
    history: z
      .array(PoolSampleSchema)
      .describe(
        "Newest block per 300 blocks (7d) or UTC day (30d/90d), newest first. Missing intervals are omitted.",
      ),
  })
  .strict()
  .describe(
    "One subnet's pool, emission, flow and gamma storage as sampled at chain blocks. Mirrors GET /api/v1/subnets/{netuid}/pool.",
  );

export const ChainSampleSchema = z
  .object({
    block_number: z.int().min(0),
    observed_at: z.string(),
    spec_version: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Runtime version in the block's post-state. Null when the version was not captured.",
      ),
    total_issuance: text("TotalIssuance, in rao."),
    total_stake: text("TotalStake, in rao."),
    block_emission: text("BlockEmission, in rao."),
    tao_weight: text("TaoWeight, in parts of u64::MAX."),
    moving_alpha: text("SubnetMovingAlpha (I96F32), exact."),
    root_basket_nav: text(
      "The beta baskets' root NAV (BetaBasketRuntimeApi get_root_basket_total_nav), in rao.",
    ),
    bag_index: text("The beta index's bag level (get_beta_index), exact."),
    stake_index: text("The beta index's stake level (get_beta_index), exact."),
    basket_trading_enabled: z
      .boolean()
      .nullable()
      .describe("BasketTradingEnabled."),
    network_registration_cost: text(
      "What registering a subnet would lock at this block (SubnetRegistrationRuntimeApi get_network_registration_cost), in rao.",
    ),
    network_min_lock_cost: text(
      "NetworkMinLockCost, the floor the registration lock decays to, in rao.",
    ),
    network_last_lock_cost: text(
      "NetworkLastLockCost, the last registration's lock, in rao.",
    ),
    network_lock_reduction_interval: text(
      "NetworkLockReductionInterval, the blocks over which the last lock decays.",
    ),
    tao_flow_cutoff: text(
      "TaoFlowCutoff (I64F64), exact: the net TAO flow below which a subnet's flow share is cut to zero.",
    ),
    flow_norm_exponent: text(
      "FlowNormExponent (U64F64), exact: the exponent the subnets' flow shares are normalised with.",
    ),
    flow_ema_smoothing_factor: text(
      "FlowEmaSmoothingFactor: the smoothing of the subnets' TAO-flow EMAs (u64).",
    ),
    emission_bar_rank: text(
      "EmissionBarRank selects the share used to set the price gate bar. A positive value chooses the Nth largest positive share. Zero selects cumulative mass. Null means no reading.",
    ),
    subnet_emission_weights_rate_limit: text(
      "SubnetEmissionWeightsRateLimit: the blocks between an owner's emission-split changes.",
    ),
    tao_in_refund_deployment_block: text(
      "TaoInRefundDeploymentBlock: the block the TAO-in refund was deployed at.",
    ),
    basket_trade_max_slippage_bps: text(
      "BasketTradeMaxSlippageBps: the most a basket trade may slip, in basis points.",
    ),
    basket_trade_refill_blocks: text(
      "BasketTradeRefillBlocks: the blocks over which a basket's trading budget refills.",
    ),
    basket_trade_price_reference_mode: z
      .enum(PRICE_REFERENCE_MODES)
      .nullable()
      .describe(
        "BasketTradePriceReferenceMode: the price a basket trade is checked against.",
      ),
    next_subnet_lease_id: text(
      "NextSubnetLeaseId: the id the next subnet lease takes, so the leases ever opened.",
    ),
  })
  .strict()
  .describe("The chain's economics at one block.");

export const ChainEconomicsArtifactSchema = z
  .object({
    schema_version: z.int(),
    ...observation,
    latest: ChainSampleSchema.nullable().describe(
      "The newest sample. Null until one is held.",
    ),
    history: z
      .array(ChainSampleSchema)
      .describe(
        "Newest block per 300 blocks (7d) or UTC day (30d/90d), newest first. Missing intervals are omitted.",
      ),
  })
  .strict()
  .describe(
    "The chain's issuance, stake, block emission, TAO weight, moving alpha and beta basket index as sampled at chain blocks. Mirrors GET /api/v1/chain/economics.",
  );

export const WeightDelegateSchema = z
  .object({
    mechanism: z
      .int()
      .min(0)
      .describe("The subnet's mechanism, 0 for its first."),
    hotkey: z
      .string()
      .describe("The validator (ss58) whose weights are delegated."),
    delegate: z
      .string()
      .describe(
        "The hotkey (ss58) that sets the validator's weights on this mechanism.",
      ),
    since_block: z
      .int()
      .min(0)
      .describe("The capture block this delegation was first observed at."),
  })
  .strict()
  .describe(
    "One validator's weight delegate on one mechanism (MechWeightDelegate).",
  );

export const SubnetWeightDelegatesArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The block MechWeightDelegate was last read whole at. Null before its first capture.",
      ),
    captured_at: z.string().nullable(),
    delegate_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "How many delegations the subnet holds. Null before the first capture; after it, 0 is a measurement.",
      ),
    delegates: z
      .array(WeightDelegateSchema)
      .describe("Ordered by mechanism, then validator."),
  })
  .strict()
  .describe(
    "Every validator on one subnet that has delegated its weights, per mechanism (SubtensorModule.MechWeightDelegate). Mirrors GET /api/v1/subnets/{netuid}/weight-delegates.",
  );
