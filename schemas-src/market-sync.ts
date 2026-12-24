// The producer's market samples at a past block (ADR 0029 phase 4): the
// private poller reads each sampled block's storage from an archive node and
// posts it here, so market.pool_samples, market.chain_samples and
// market.basket_samples reach back beyond the first live capture. The live
// capture writes the same tables at the head; a re-sent block changes nothing.
import { z } from "zod";
import { SS58_PATTERN } from "./query-params.ts";

/** BasketTradePriceReferenceMode's variants, in declaration order. Held here,
 * not with the route, so the sync schema's readers do not import the route's
 * schemas. */
export const PRICE_REFERENCE_MODES = [
  "SpotOnly",
  "StrictestEmaAndSpot",
] as const;

export const MARKET_SYNC_FAMILIES = [
  "pool-samples",
  "chain-samples",
  "basket-samples",
] as const;
export type MarketSyncFamily = (typeof MARKET_SYNC_FAMILIES)[number];

/** A subnet or fund count with headroom: about 130 subnets today, and one
 * basket per validator that runs one. */
const MARKET_SYNC_MAX_ROWS = 4_096;

/** An integer's decimal text within [min, max]; anything else is refused
 * (BigInt is asked only of text that is an integer). */
const integer = (min: bigint, max: bigint) =>
  z
    .string()
    .refine(
      (value) =>
        /^-?(0|[1-9][0-9]*)$/.test(value) &&
        BigInt(value) >= min &&
        BigInt(value) <= max,
      "out of range",
    )
    .nullable()
    .default(null);
const unsigned = (max: bigint) => integer(0n, max);
const U63 = 9_223_372_036_854_775_807n;
const U64 = 18_446_744_073_709_551_615n;
const U128 = 340_282_366_920_938_463_463_374_607_431_768_211_455n;
const rao = unsigned(U63);
const signed = integer(-(U63 + 1n), U63);
/** A fixed-point value's exact decimal text. */
const decimal = z
  .string()
  .regex(/^-?(0|[1-9][0-9]*)(\.[0-9]*[1-9])?$/)
  .max(200)
  .nullable()
  .default(null);
const flag = z.boolean().nullable().default(null);

/** Where the read was taken: a finalized block, its hash and its time. */
const Read = {
  block_number: z.int().min(0),
  block_hash: z.string().regex(/^0x[0-9a-f]{64}$/),
  observed_at: z.int().min(1_000_000_000_000),
};

const PoolSampleRowSchema = z.strictObject({
  netuid: z.int().min(0).max(65_535),
  tao_in: rao,
  alpha_in: rao,
  alpha_out: rao,
  price: rao,
  moving_price: decimal,
  balancer_tao: rao,
  balancer_alpha: rao,
  fee_rate: z.int().min(0).max(65_535).nullable().default(null),
  alpha_issuance: rao,
  alpha_burned: rao,
  alpha_recycled: rao,
  gamma_enabled: flag,
  gamma_price: unsigned(U128),
  gamma_pending: rao,
  gamma_unconverted: rao,
  gamma_whitelisted: flag,
  volume: unsigned(U128),
  tao_in_emission: rao,
  alpha_in_emission: rao,
  alpha_out_emission: rao,
  excess_tao: rao,
  root_sell_tao: rao,
  protocol_alpha: rao,
  tao_flow: signed,
  protocol_flow: signed,
  ema_tao_flow: decimal,
  ema_tao_flow_block: rao,
  ema_protocol_flow: decimal,
  ema_protocol_flow_block: rao,
  pending_server_emission: rao,
  pending_validator_emission: rao,
  pending_root_alpha_divs: rao,
  pending_owner_cut: rao,
  owner_cut_accrued: rao,
  miner_burned: decimal,
  root_prop: decimal,
  fast_moving_price: decimal,
  locked: rao,
  recycled_for_registration: rao,
  balancer_quote: unsigned(1_000_000_000_000_000_000n),
  scrap_alpha: rao,
  // Migration 0143; a producer that does not read them sends none.
  burn: unsigned(U64),
  slots: z.int().min(0).max(65_535).nullable().default(null),
  network_added: flag,
  mechanism_count: z.int().min(0).max(255).nullable().default(null),
  mechanism_split: z
    .array(z.int().min(0).max(65_535))
    .max(256)
    .nullable()
    .default(null),
  absent_items: z
    .array(
      z.enum([
        "alpha_out_emission",
        "burn",
        "mechanism_count",
        "mechanism_split",
      ]),
    )
    .max(4)
    .nullable()
    .default(null),
});

const PoolSamplesSyncSchema = z.strictObject({
  family: z.literal("pool-samples"),
  ...Read,
  rows: z.array(PoolSampleRowSchema).min(1).max(MARKET_SYNC_MAX_ROWS),
});

const ChainSampleSyncSchema = z.strictObject({
  family: z.literal("chain-samples"),
  ...Read,
  sample: z.strictObject({
    spec_version: z.int().min(0).nullable().default(null),
    total_issuance: rao,
    total_stake: rao,
    block_emission: rao,
    tao_weight: unsigned(U64),
    moving_alpha: decimal,
    root_basket_nav: rao,
    bag_index: decimal,
    stake_index: decimal,
    basket_trading_enabled: flag,
    // Migration 0081; a producer that does not read them sends none.
    network_registration_cost: rao,
    network_min_lock_cost: rao,
    network_last_lock_cost: rao,
    network_lock_reduction_interval: rao,
    // Migration 0088; a producer that does not read them sends none.
    tao_flow_cutoff: decimal,
    flow_norm_exponent: decimal,
    flow_ema_smoothing_factor: unsigned(U64),
    emission_bar_rank: unsigned(65_535n),
    subnet_emission_weights_rate_limit: rao,
    tao_in_refund_deployment_block: rao,
    basket_trade_max_slippage_bps: unsigned(65_535n),
    basket_trade_refill_blocks: rao,
    basket_trade_price_reference_mode: z
      .enum(PRICE_REFERENCE_MODES)
      .nullable()
      .default(null),
    next_subnet_lease_id: unsigned(4_294_967_295n),
    // Migration 0143; a producer that does not read it sends none.
    total_networks: unsigned(65_535n),
  }),
});

/** A value every basket holds: required, never the producer's NULL. */
const held = (max: bigint) =>
  z
    .string()
    .refine(
      (value) => /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= max,
      "out of range",
    );

/** One validator's fund at the block (market.basket_samples, migration
 * 0078): BetaBasketRuntimeApi.get_all_validator_baskets' summary, its
 * get_all_beta_pricing marks (all null where the runtime has no pricing for
 * the fund yet) and whether BasketTradingFrozen holds it. */
const BasketSampleRowSchema = z.strictObject({
  hotkey: z.string().regex(SS58_PATTERN),
  nav_tao: held(U63),
  spot_nav_tao: held(U63),
  shares: held(U64),
  deposited_tao: held(U63),
  redeemed_tao: held(U63),
  holdings_count: z.int().min(0).max(65_536),
  // BasketSummary.weights' length where the runtime carries it (to spec
  // 448); absent or null where it does not.
  targets_count: z.int().min(0).max(65_536).nullable().default(null),
  spot_price: decimal,
  display_price: decimal,
  stake_price: decimal,
  staker_yield: decimal,
  staker_twr: decimal,
  display_shares: decimal,
  first_block: rao,
  provisional: flag,
  trading_frozen: z.boolean(),
});

/** Every fund at one block. The store keeps one sample an hour, so a block
 * within BASKET_SAMPLE_SPACING after a held one writes nothing. */
export const BasketSamplesSyncSchema = z.strictObject({
  family: z.literal("basket-samples"),
  ...Read,
  rows: z.array(BasketSampleRowSchema).min(1).max(MARKET_SYNC_MAX_ROWS),
});

// Enrichment cannot insert an incomplete observation. All five keys are
// required, with explicit nulls for APIs absent at the target block.
const indexLevel = decimal
  .removeDefault()
  .refine((value) => !value?.startsWith("-"));
export const MarketMarksSchema = z.strictObject({
  family: z.literal("chain-samples"),
  fill_missing: z.literal(true),
  ...Read,
  sample: z
    .strictObject({
      spec_version: z.int().positive().max(2_147_483_647),
      root_basket_nav: rao.removeDefault(),
      bag_index: indexLevel,
      stake_index: indexLevel,
      basket_trading_enabled: flag.removeDefault(),
    })
    .refine(
      (sample) => (sample.bag_index === null) === (sample.stake_index === null),
    ),
});
export type MarketMarks = z.infer<typeof MarketMarksSchema>;

export const MarketSyncSchema = z.union([
  MarketMarksSchema,
  z.discriminatedUnion("family", [
    PoolSamplesSyncSchema,
    ChainSampleSyncSchema,
    BasketSamplesSyncSchema,
  ]),
]);
