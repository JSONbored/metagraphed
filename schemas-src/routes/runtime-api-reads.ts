// GET /api/v1/subnets/{netuid}/swap-quote, GET /api/v1/chain/stake-fee,
// GET /api/v1/accounts/{ss58}/baskets and
// GET /api/v1/validators/{hotkey}/basket/live: the runtime's own answers
// (SwapRuntimeApi, StakeInfoRuntimeApi.get_stake_fee, BetaBasketRuntimeApi) at
// the finalized head, read live through src/runtime-api-reads.ts. Every
// amount is the runtime's u64 as a decimal string and every U64F64 its exact
// decimal, so nothing is rounded on the way out.
//
// One answer is one block: with block_number null the read failed or did not
// decode and every value is null (the decline); with it set, a null optional
// value is the runtime's own None.
import { z } from "zod";
import { SWAP_DIRECTIONS } from "../route-queries.ts";

const amount = (description: string) => z.string().describe(description);
const fixed = (description: string) => z.string().describe(description);

export const READ_FIELDS = {
  block_number: z
    .int()
    .min(0)
    .nullable()
    .describe(
      "The finalized block every call of this answer was made at; null when the read failed or did not decode, and then every value is null.",
    ),
  block_hash: z
    .string()
    .nullable()
    .describe("That block's hash; null with block_number."),
  queried_at: z.string().describe("When the chain was asked (ISO 8601)."),
};

export const SwapQuoteSchema = z
  .object({
    tao_amount: amount("TAO in rao on the swap's TAO side."),
    alpha_amount: amount(
      "Alpha in raw units (10^9 to one alpha) on its alpha side.",
    ),
    tao_fee: amount("The fee taken in TAO, in rao."),
    alpha_fee: amount("The fee taken in alpha, in raw units."),
    tao_slippage: amount("TAO slippage against the spot price, in rao."),
    alpha_slippage: amount(
      "Alpha slippage against the spot price, in raw units.",
    ),
  })
  .strict()
  .describe(
    "SwapRuntimeApi's SimSwapResult: what the swap would fetch and cost at the block, simulated, never submitted.",
  );

export const SwapQuoteArtifactSchema = z
  .object({
    schema_version: z.literal(1),
    netuid: z.int().min(0).max(65535),
    direction: z
      .enum(SWAP_DIRECTIONS)
      .describe(
        "tao_for_alpha stakes `amount` rao of TAO into the pool (sim_swap_tao_for_alpha); alpha_for_tao unstakes `amount` raw alpha (sim_swap_alpha_for_tao).",
      ),
    amount: amount("The input amount: rao of TAO, or raw alpha."),
    ...READ_FIELDS,
    spot_price: amount(
      "SwapRuntimeApi.current_alpha_price: the pool's spot price in rao of TAO per alpha.",
    ).nullable(),
    quote: SwapQuoteSchema.nullable(),
  })
  .strict()
  .describe(
    "A simulated swap on one subnet's pool at the finalized head, from SwapRuntimeApi (runtime spec 497). Read-only; nothing is submitted. Mainnet only.",
  );

export const StakeEndpointSchema = z
  .object({
    hotkey: z.string(),
    netuid: z.int().min(0).max(65535),
  })
  .strict()
  .describe("A stake position: the hotkey staked to and the subnet.");

export const StakeFeeArtifactSchema = z
  .object({
    schema_version: z.literal(1),
    amount: amount(
      "The amount moved, in rao (or raw alpha when it leaves a subnet).",
    ),
    origin: StakeEndpointSchema.nullable().describe(
      "Where the stake comes from; null when it is new stake from the account's free TAO.",
    ),
    origin_coldkey: z.string(),
    destination: StakeEndpointSchema.nullable().describe(
      "Where the stake goes; null when it is unstaked to the account's free TAO.",
    ),
    destination_coldkey: z.string(),
    ...READ_FIELDS,
    fee: amount(
      "StakeInfoRuntimeApi.get_stake_fee: the fee the runtime would charge the move, in rao.",
    ).nullable(),
  })
  .strict()
  .describe(
    "The fee the runtime would charge one stake move (add, remove, move or transfer) at the finalized head, from StakeInfoRuntimeApi.get_stake_fee (runtime spec 497). Read-only. Mainnet only.",
  );

export const BasketPositionSchema = z
  .object({
    hotkey: z
      .string()
      .describe("The validator whose basket the position is in."),
    beta: amount("The account's basket shares."),
    beta_total: amount("The basket's total shares."),
    nav_tao: amount("The basket's NAV, in rao."),
    value_tao: amount("The position's value at NAV, in rao."),
    spot_value_tao: amount("The position's value at spot, in rao."),
  })
  .strict()
  .describe("One Root basket position (BetaBasketRuntimeApi BasketPosition).");

export const BetaPositionSchema = z
  .object({
    hotkey: z.string(),
    beta: amount("The account's beta shares."),
    display_beta: fixed("The shares at display scale (U64F64), exact."),
    display_price: fixed("The display price per share (U64F64), exact."),
    value_tao: amount("The position's value, in rao."),
    spot_value_tao: amount("The position's value at spot, in rao."),
    provisional: z
      .boolean()
      .describe("Whether the basket's pricing is still provisional."),
  })
  .strict()
  .describe("One beta position (BetaBasketRuntimeApi BetaPosition).");

export const BasketClaimPreviewSchema = z
  .object({
    hotkey: z.string(),
    owed_shares: amount("Shares owed to the account."),
    accrued_tao: amount("TAO accrued, in rao."),
    redeemable_tao: amount("TAO a claim would redeem now, in rao."),
    forfeited_tao_est: amount("TAO estimated forfeited, in rao."),
    rows: z.int().min(0),
    rows_to_sell: z.int().min(0),
    dust_rows: z.int().min(0),
    swept: z.int().min(0),
    flushed_credits: z.int().min(0),
  })
  .strict()
  .describe(
    "What claiming one basket would do now (BetaBasketRuntimeApi BasketClaimPreview), simulated, never submitted.",
  );

export const AccountBasketsArtifactSchema = z
  .object({
    schema_version: z.literal(1),
    ss58: z.string().describe("The account asked about."),
    ...READ_FIELDS,
    owed_tao: amount(
      "get_root_basket_owed: TAO the Root baskets owe this account, in rao.",
    ).nullable(),
    positions: z
      .array(BasketPositionSchema)
      .nullable()
      .describe(
        "get_root_basket_portfolio: every basket position the account holds.",
      ),
    beta_positions: z
      .array(BetaPositionSchema)
      .nullable()
      .describe("get_beta_portfolio: every beta position the account holds."),
    claim_previews: z
      .array(BasketClaimPreviewSchema)
      .nullable()
      .describe(
        "get_root_basket_claim_previews: what claiming each would do now.",
      ),
    staking_hotkey_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "How many validators the account stakes to (SubtensorModule.StakingHotkeys) at the same block.",
      ),
    beta_positions_complete: z
      .boolean()
      .nullable()
      .describe(
        "False when the account stakes to more than 256 validators: get_beta_portfolio visits at most 256 staking relationships and has no continuation, so beta_positions may omit some. Holder positions are read live and never stored as a complete list.",
      ),
  })
  .strict()
  .describe(
    "One account's Root basket and beta positions, what it is owed and what claiming would do, from BetaBasketRuntimeApi at the finalized head (runtime spec 497). Read-only. Mainnet only.",
  );

export const BasketSummaryHoldingSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    alpha: amount("Alpha held, in raw units (TAO in rao on netuid 0)."),
    spot_tao: amount("Its value at spot, in rao."),
    realizable_tao: amount("What selling it would fetch, in rao."),
  })
  .strict();

export const LiveBasketSummarySchema = z
  .object({
    nav_tao: amount("The basket's NAV, in rao."),
    spot_nav_tao: amount("Its NAV at spot, in rao."),
    shares: amount("Shares outstanding."),
    deposited_tao: amount("TAO deposited in all, in rao."),
    redeemed_tao: amount("TAO redeemed in all, in rao."),
    holdings: z.array(BasketSummaryHoldingSchema),
  })
  .strict()
  .describe("get_validator_basket_summary: the fund and its holdings.");

export const BasketTradingStatusSchema = z
  .object({
    enabled: z.boolean(),
    frozen: z.boolean(),
    refill_blocks: amount("Blocks over which the trading budget refills."),
    tao_available: amount("TAO the basket may trade now, in rao."),
    budget_tao: amount("The trading budget, in rao."),
  })
  .strict()
  .describe(
    "get_basket_trading_status: whether and how much the basket may trade.",
  );

export const LiveBetaPricingSchema = z
  .object({
    spot_price: fixed("U64F64, exact."),
    display_price: fixed("U64F64, exact."),
    stake_price: fixed("U64F64, exact."),
    staker_yield: fixed("U64F64, exact."),
    staker_twr: fixed("The stakers' time-weighted return (U64F64), exact."),
    bag_index: fixed("U64F64, exact."),
    stake_index: fixed("U64F64, exact."),
    first_block: amount("The block the pricing baseline starts at."),
    provisional: z.boolean(),
    spot_nav_tao: amount("NAV at spot, in rao."),
    shares: amount("Shares outstanding."),
    display_shares: fixed("U64F64, exact."),
  })
  .strict()
  .describe("get_beta_pricing: the basket's beta marks.");

export const ValidatorBasketLiveArtifactSchema = z
  .object({
    schema_version: z.literal(1),
    hotkey: z.string().describe("The validator asked about."),
    ...READ_FIELDS,
    summary: LiveBasketSummarySchema.nullable(),
    trading: BasketTradingStatusSchema.nullable(),
    pricing: LiveBetaPricingSchema.nullable().describe(
      "get_beta_pricing: null with the block set is the runtime's None (no pricing yet).",
    ),
  })
  .strict()
  .describe(
    "One validator's Root basket at the finalized head, live from BetaBasketRuntimeApi (runtime spec 497): the fund, its trading status and its beta pricing. /api/v1/validators/{hotkey}/basket serves the hourly capture instead. Read-only. Mainnet only.",
  );
