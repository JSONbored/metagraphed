// GET /api/v1/chain/baskets and /api/v1/validators/{hotkey}/basket (#13163;
// #13161, epic #13142). The Root basket capture family
// (app.root_basket_captures / fund_snapshots / holdings / targets, migrations
// 0020/0021/0046) has been stored but unserved: these artifacts serve the
// newest completed finney capture through the ROOT_BASKET_STORE seam. No
// store bound -- or no completed capture yet -- is the schema-stable decline
// below. Quantities stay the canonical decimal text the capture lane stores
// (u64 rao / alpha atomic; Q64.64 bits as u128), never rounded through a
// float.
import { z } from "zod";
import { BASKET_BENCHMARK_RANKINGS } from "../route-queries.ts";
import { FieldSourcesSchema } from "../shared.ts";

const count = (description: string) => z.int().min(0).describe(description);

export const BasketCaptureReceiptSchema = z
  .object({
    funds_expected: count(
      "Funds BetaBasketRuntimeApi.get_all_validator_baskets listed at the capture block.",
    ),
    funds_received: count(
      "Fund samples the capture wrote, in the same transaction as its holdings.",
    ),
    funds_priced: count(
      "Funds get_all_beta_pricing's pages carried a pricing mark for.",
    ),
    holdings_expected: count("Holdings the funds' summaries listed."),
    holdings_received: count("Holding rows the capture wrote."),
    pricing_pages: count(
      "get_all_beta_pricing pages followed to the end of the cursor chain.",
    ),
    complete: z
      .boolean()
      .describe(
        "True when every listed fund and holding was written: received equals expected for both.",
      ),
  })
  .strict()
  .describe(
    "What one basket capture read beside what it wrote, recorded in the capture's own transaction (#12019).",
  );

export const BasketCaptureSchema = z
  .object({
    finalized_block: z
      .string()
      .describe(
        "The finalized block height the capture observed, as a u64 decimal string.",
      ),
    finalized_block_hash: z.string(),
    runtime_spec_version: z
      .int()
      .min(0)
      .describe(
        "The node-subtensor specVersion the capture was decoded under (454 for the audited legacy decoder; 490-era captures land with the engine's decoder).",
      ),
    decoder_version: z.string(),
    accepted_at: z
      .string()
      .nullable()
      .describe(
        "When the receiver accepted the completed capture. Null when the acceptance stamp did not cross as a readable time.",
      ),
    newest_chain_block: z
      .string()
      .nullable()
      .describe(
        "The newest finalized block the chain sampler has recorded, as a u64 decimal string. Null when the serving store keeps no chain samples.",
      ),
    stale: z
      .boolean()
      .nullable()
      .describe(
        "True when the served capture is more than 600 blocks (two hourly basket samples) behind newest_chain_block: a newer capture did not read whole, so the previous complete one is still served. Null when newest_chain_block is null.",
      ),
    receipt: BasketCaptureReceiptSchema.nullable().describe(
      "The capture's receipt: expected and received fund and holding counts and the pricing pages followed. Null for a capture that recorded none (taken before receipts existed, or served from the capture receiver's tables).",
    ),
  })
  .strict()
  .describe(
    "The completed Root basket capture an artifact was served from: its finalized source block, runtime era and acceptance stamp.",
  );

export const ValidatorBasketSchema = z
  .object({
    hotkey: z
      .string()
      .nullable()
      .describe(
        "The hotkey this fund belongs to, as a finney SS58 address. Null only when the stored account id could not be re-encoded.",
      ),
    account_id: z
      .string()
      .describe(
        "The hotkey this fund belongs to, as the raw 0x account-id hex.",
      ),
    shares_atomic: z.string().nullable(),
    spot_nav_rao: z
      .string()
      .nullable()
      .describe("Spot net asset value in rao, as a u64 decimal string."),
    realizable_nav_rao: z.string().nullable(),
    deposited_rao: z.string().nullable(),
    redeemed_rao: z.string().nullable(),
    display_price_q64_bits: z
      .string()
      .nullable()
      .describe(
        "Display share price as raw Q64.64 bits (u128 decimal string) -- divide by 2^64 for the human price. Served as bits so no precision is invented.",
      ),
    stake_price_q64_bits: z.string().nullable(),
    staker_twr_q64_bits: z
      .string()
      .nullable()
      .describe(
        "The runtime's staker time-weighted-return mark as raw Q64.64 bits. A mark, not an annualized return.",
      ),
    pending_entitlement_q64_bits: z.string().nullable(),
    provisional: z
      .boolean()
      .nullable()
      .describe(
        "Whether the fund's pricing baseline is still provisional (no first_block stamped yet).",
      ),
    first_block: z
      .string()
      .nullable()
      .describe(
        "The baseline's first block as a u64 decimal string; null while the baseline is provisional.",
      ),
    holdings_count: z.int().min(0).nullable(),
    targets_count: z.int().min(0).nullable(),
  })
  .strict()
  .describe(
    "One validator's Root basket fund at the served capture: shares, NAV, deposit/redemption watermarks, pricing marks and baseline state.",
  );

export const BasketHoldingSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    quantity_atomic: z.string().nullable(),
    quantity_unit: z
      .enum(["rao", "alpha_atomic"])
      .nullable()
      .describe(
        "rao for the netuid-0 cash leg; alpha_atomic for every subnet holding.",
      ),
    spot_value_rao: z.string().nullable(),
    realizable_value_rao: z.string().nullable(),
  })
  .strict()
  .describe("One holding leg of a validator's basket at the served capture.");

export const BasketTargetSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    weight: z.int().min(0).max(65535),
  })
  .strict()
  .describe("One target-allocation entry of a validator's basket.");

export const ValidatorBasketsArtifactSchema = z
  .object({
    schema_version: z.int(),
    /**
     * NULL capture IS the decline. A completed capture is a verified complete
     * enumeration of every fund, so with a capture present `fund_count: 0`
     * would be a real measurement -- but with no capture (store unbound, or
     * the capture lane has not completed one) a zero would be fabricated.
     */
    capture: BasketCaptureSchema.nullable(),
    fund_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "How many funds the served capture holds -- `baskets.length`. NULL when no completed capture is available to serve (store unbound, or none accepted yet); 0 only as a real measurement from a completed capture.",
      ),
    baskets: z
      .array(ValidatorBasketSchema)
      .describe("The capture's funds, largest spot NAV first."),
  })
  .strict()
  .describe(
    "Every validator's Root basket fund at the newest completed capture (#13163). Empty with a null capture until the capture lane has completed one. Mirrors GET /api/v1/chain/baskets.",
  );

export const ValidatorBasketArtifactSchema = z
  .object({
    schema_version: z.int(),
    hotkey: z.string().describe("The requested hotkey (SS58)."),
    capture: BasketCaptureSchema.nullable(),
    /**
     * basket null with a NON-null capture is a measurement: the completed
     * capture enumerates every fund, and this hotkey holds none. basket null
     * with a null capture is the decline.
     */
    basket: ValidatorBasketSchema.nullable(),
    holdings: z
      .array(BasketHoldingSchema)
      .describe("The basket's holding legs, ordered by netuid."),
    targets: z
      .array(BasketTargetSchema)
      .describe("The basket's target allocations, ordered by netuid."),
  })
  .strict()
  .describe(
    "One validator's Root basket fund with its holdings and target allocations at the newest completed capture (#13163). basket is null with a present capture when the capture holds no fund for the hotkey (a measurement), and null with a null capture when there is nothing to serve (the decline). Mirrors GET /api/v1/validators/{hotkey}/basket.",
  );

// GET /api/v1/validators/{hotkey}/basket/history (#12020): one validator's
// hourly basket samples (market.basket_samples) over the longest return
// window, and the 1d/7d/30d returns read off them. A return is served only
// where two samples of one fund life bracket its window; otherwise its
// status says why and both returns are null.
export const BasketHistoryPointSchema = z
  .object({
    block_number: z
      .string()
      .describe("The capture block of this sample, as a u64 decimal string."),
    observed_at: z
      .string()
      .nullable()
      .describe("When the capture observed the block (ISO 8601)."),
    shares_atomic: z.string().nullable(),
    spot_nav_rao: z
      .string()
      .nullable()
      .describe("Spot net asset value in rao, as a u64 decimal string."),
    realizable_nav_rao: z.string().nullable(),
    deposited_rao: z
      .string()
      .nullable()
      .describe(
        "Lifetime TAO deposited into the fund in rao: an external flow, kept apart from the price marks.",
      ),
    redeemed_rao: z
      .string()
      .nullable()
      .describe(
        "Lifetime TAO redeemed from the fund in rao: an external flow, kept apart from the price marks.",
      ),
    display_price_q64_bits: z
      .string()
      .nullable()
      .describe(
        "Display share price as raw Q64.64 bits (u128 decimal string); divide by 2^64 for the price.",
      ),
    stake_price_q64_bits: z.string().nullable(),
    staker_twr_q64_bits: z
      .string()
      .nullable()
      .describe(
        "The runtime's staker TWR index as raw Q64.64 bits. Only an inline dividend mint compounds it, so a fund paid through deferred conversions shows it flat while its stakers earn; root_staker_return reads BasketRate instead.",
      ),
    spot_price_q64_bits: z
      .string()
      .nullable()
      .describe(
        "The raw spot share price (spot NAV / shares) as Q64.64 bits, the price the pending-entitlement mark is valued at.",
      ),
    pending_entitlement_q64_bits: z
      .string()
      .nullable()
      .describe(
        "The pending-entitlement mark (BetaPricing.staker_yield = (BasketRate - rate0) * spot_price) as Q64.64 bits. Divided by spot_price_q64_bits it is BasketRate less the fund life's fixed rate0.",
      ),
    first_block: z
      .string()
      .nullable()
      .describe(
        "The fund life's first block (u64 decimal string), which identifies the life; null while the baseline is provisional.",
      ),
    provisional: z.boolean().nullable(),
    trading_frozen: z
      .boolean()
      .nullable()
      .describe("Whether BasketTradingFrozen held the fund at this block."),
    holdings_count: z.int().min(0).nullable(),
  })
  .strict()
  .describe("One hourly sample of a validator's basket fund.");

export const BasketReturnWindowSchema = z
  .object({
    window: z
      .enum(["1d", "7d", "30d", "custom"])
      .describe(
        "1d, 7d and 30d end at the fund's newest sample; custom is the caller's block_start/block_end, under the same rules.",
      ),
    window_blocks: z
      .int()
      .min(0)
      .describe(
        "The window's length in blocks (7,200 a day): target_end_block minus target_start_block. 0 only for a custom window whose start is not before its end.",
      ),
    target_start_block: z
      .string()
      .nullable()
      .describe(
        "The block the baseline answers for: the end minus window_blocks, or a custom window's block_start. start_block is the newest sample at or before it, within the tolerance.",
      ),
    target_end_block: z
      .string()
      .nullable()
      .describe(
        "The block the end answers for: the fund's newest sample for 1d/7d/30d, or a custom window's block_end (its newest sample when none is named).",
      ),
    status: z
      .enum([
        "served",
        "no_samples",
        "insufficient_history",
        "unstamped_fund_life",
        "fund_life_changed",
      ])
      .describe(
        "served: both returns are computed (each still null where its start mark is unread or zero). no_samples: the store holds no sample of this fund. insufficient_history: no sample lies within the baseline tolerance at or before a target (the start's, or a custom end's), or the start is not before the end. unstamped_fund_life: an end has no stamped first_block, so no life can be matched. fund_life_changed: the ends belong to different fund lives, which are never stitched.",
      ),
    start_block: z
      .string()
      .nullable()
      .describe(
        "The baseline sample's block: the newest at or before end_block minus window_blocks. Null when none lies within the tolerance.",
      ),
    start_observed_at: z.string().nullable(),
    end_block: z
      .string()
      .nullable()
      .describe(
        "The end sample's block: the fund's newest for 1d/7d/30d, or a custom window's newest sample at or before target_end_block.",
      ),
    end_observed_at: z.string().nullable(),
    fund_first_block: z
      .string()
      .nullable()
      .describe("The end sample's fund life (its first_block)."),
    staker_twr_start_q64_bits: z.string().nullable(),
    staker_twr_end_q64_bits: z.string().nullable(),
    display_price_start_q64_bits: z.string().nullable(),
    display_price_end_q64_bits: z.string().nullable(),
    pending_entitlement_start_q64_bits: z.string().nullable(),
    pending_entitlement_end_q64_bits: z.string().nullable(),
    staker_return: z
      .string()
      .nullable()
      .describe(
        "staker_twr_end / staker_twr_start - 1, exact, as a decimal string of methodology.return_decimals places. Null unless status is served and both marks are read and the start is non-zero. Understates a fund paid through deferred conversions, which never compound the TWR; root_staker_return is the staker's return.",
      ),
    root_staker_return: z
      .string()
      .nullable()
      .describe(
        "The root staker's interval return: the basket shares one staked TAO earned between the samples (BasketRate_end - BasketRate_start, read as pending_entitlement / spot_price at each end) times the end's realizable NAV per share, exact, as a decimal string of methodology.return_decimals places. Null unless status is served and every mark is read.",
      ),
    root_staker_apy: z
      .string()
      .nullable()
      .describe(
        "root_staker_return compounded to a 365-day year over the seconds between the samples, (1 + r)^(year / seconds) - 1, a float as a decimal string of 12 places. Null with root_staker_return or without both sample times.",
      ),
    display_price_return: z
      .string()
      .nullable()
      .describe(
        "The basket holder's return on the display share price: display_price_end / display_price_start - 1, same precision and nulls as staker_return. Not position P&L: deposits and redemptions move NAV, not this price.",
      ),
    provisional: z
      .boolean()
      .nullable()
      .describe(
        "True when either end's pricing baseline is provisional; null when neither end says.",
      ),
  })
  .strict()
  .describe("One comparable return window over a validator's basket samples.");

export const BasketReturnMethodologySchema = z
  .object({
    version: z
      .int()
      .min(1)
      .describe(
        "The return arithmetic's version, bumped whenever a formula, the baseline rule or the rounding changes.",
      ),
    span_blocks: z
      .int()
      .min(1)
      .describe(
        "How many blocks before the fund's newest sample the points reach: the longest window plus the baseline tolerance.",
      ),
    baseline_tolerance_blocks: z
      .int()
      .min(0)
      .describe(
        "How far before a window's target block its baseline sample may lie (two hourly sample spacings).",
      ),
    return_decimals: z
      .int()
      .min(1)
      .describe("A return's decimal places, rounded half away from zero."),
  })
  .strict()
  .describe("The rule every return in this answer was computed under.");

export const BasketGapSchema = z
  .object({
    after_block: z
      .string()
      .describe("The last sample before the hole (u64 decimal string)."),
    before_block: z
      .string()
      .describe("The first sample after the hole (u64 decimal string)."),
    gap_blocks: z
      .string()
      .describe(
        "before_block minus after_block: more than gap_threshold_blocks, so a window whose target falls inside cannot be served.",
      ),
  })
  .strict()
  .describe(
    "A hole in a basket history: two consecutive samples too far apart.",
  );

export const BasketFundLifeSchema = z
  .object({
    fund_first_block: z
      .string()
      .nullable()
      .describe(
        "The life's stamped first block, which names it; null groups the samples taken while the baseline was provisional.",
      ),
    first_sample_block: z.string(),
    last_sample_block: z.string(),
    sample_count: z.int().min(0),
  })
  .strict()
  .describe(
    "One fund life as the store holds it. A revived fund starts a new life at par; returns never span two.",
  );

export const BasketFundCoverageSchema = z
  .object({
    gap_threshold_blocks: z
      .int()
      .min(1)
      .describe(
        "Consecutive samples further apart than this are a hole: the return baseline tolerance.",
      ),
    span_from_block: z
      .string()
      .nullable()
      .describe(
        "The first block the counts, lives and holes below look at: the points' span (the longest window plus the baseline tolerance) before this fund's newest sample. Null when the store holds none.",
      ),
    sample_count: z
      .int()
      .min(0)
      .describe("This fund's samples from span_from_block, all lives."),
    first_sample_block: z
      .string()
      .nullable()
      .describe(
        "How far back this fund's history reaches: its oldest sample ever, which may precede span_from_block. Null when the store holds none.",
      ),
    first_sample_observed_at: z.string().nullable(),
    newest_sample_block: z.string().nullable(),
    life_count: z.int().min(0),
    lives: z
      .array(BasketFundLifeSchema)
      .describe(
        "The lives sampled from span_from_block, oldest first, at most 64; life_count is whole.",
      ),
    gap_count: z.int().min(0),
    largest_gap_blocks: z.string().nullable(),
    gaps: z
      .array(BasketGapSchema)
      .describe(
        "Holes between this fund's samples from span_from_block, newest first, at most 64; gap_count is whole.",
      ),
  })
  .strict()
  .describe(
    "This fund's coverage (#12020's backfill report, per fund): its oldest sample ever, and over the points' span its lives and holes. Bounded by the span, so a request costs the same for a fund of any age.",
  );

export const ValidatorBasketHistoryArtifactSchema = z
  .object({
    schema_version: z.int(),
    hotkey: z.string().describe("The requested hotkey (SS58)."),
    capture: BasketCaptureSchema.nullable().describe(
      "The newest basket capture: the as-of snapshot. NULL is the decline (no market store bound, or no capture yet).",
    ),
    methodology: BasketReturnMethodologySchema,
    point_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "points.length. NULL with a null capture (the decline); 0 with a capture is a measurement: the store holds no sample of this hotkey.",
      ),
    points: z
      .array(BasketHistoryPointSchema)
      .describe(
        "The fund's samples over methodology.span_blocks ending at its newest, oldest first, at most 1,500.",
      ),
    returns: z
      .array(BasketReturnWindowSchema)
      .describe(
        "The 1d, 7d and 30d windows, in that order, all ending at the fund's newest sample, then the custom window when block_start was given. Empty with a null capture.",
      ),
    coverage: BasketFundCoverageSchema.nullable().describe(
      "The fund's whole stored history: its reach, lives and holes. Null with a null capture.",
    ),
    field_sources: FieldSourcesSchema,
  })
  .strict()
  .describe(
    "One validator's Root basket history and comparable returns (#12020): hourly samples, the 1d/7d/30d staker TWR and display-price returns and an optional custom window, each served only where two samples of one fund life bracket it, and the fund's whole-history coverage. Mirrors GET /api/v1/validators/{hotkey}/basket/history.",
  );

// GET /api/v1/chain/baskets/returns (#12020): every fund's return over one
// shared period, so funds compare over identical start and end blocks.
export const BasketBenchmarkSchema = z
  .object({
    window: z
      .enum(["1d", "7d", "30d", "custom"])
      .describe("The requested window, or custom for block_start."),
    window_blocks: z.int().min(0),
    target_start_block: z.string().nullable(),
    target_end_block: z
      .string()
      .nullable()
      .describe("block_end, or the newest capture's block when none is named."),
    start_block: z
      .string()
      .nullable()
      .describe(
        "The shared start: the newest sample block at or before target_start_block, within the tolerance. Every fund's return starts here.",
      ),
    start_observed_at: z.string().nullable(),
    end_block: z
      .string()
      .nullable()
      .describe(
        "The shared end: the newest sample block at or before target_end_block. Every fund's return ends here.",
      ),
    end_observed_at: z.string().nullable(),
    status: z
      .enum(["served", "no_samples", "insufficient_history"])
      .describe(
        "served: both shared blocks exist within the tolerance. no_samples: the store holds no sample. insufficient_history: no sample block lies within the tolerance of a target, or the start is not before the end.",
      ),
  })
  .strict()
  .describe("The one period every fund's return in this answer covers.");

export const BasketBenchmarkFundSchema = z
  .object({
    rank: z
      .int()
      .min(1)
      .nullable()
      .describe(
        "1 is the best return on the rank_by series. Served returns on stamped, non-provisional ends rank first, provisional ones after them; a fund with no return never ranks.",
      ),
    hotkey: z.string().nullable(),
    account_id: z.string(),
    status: z
      .enum([
        "served",
        "not_sampled_at_start",
        "not_sampled_at_end",
        "unstamped_fund_life",
        "fund_life_changed",
      ])
      .describe(
        "served: one stamped fund life holds both shared blocks. not_sampled_at_start: the fund has no sample at the shared start (younger, or a hole), so it is never given a shorter period. not_sampled_at_end: no sample at the shared end (retired). unstamped_fund_life and fund_life_changed: as on the history route.",
      ),
    fund_first_block: z.string().nullable(),
    provisional: z.boolean().nullable(),
    staker_twr_start_q64_bits: z.string().nullable(),
    staker_twr_end_q64_bits: z.string().nullable(),
    display_price_start_q64_bits: z.string().nullable(),
    display_price_end_q64_bits: z.string().nullable(),
    pending_entitlement_start_q64_bits: z.string().nullable(),
    pending_entitlement_end_q64_bits: z.string().nullable(),
    staker_return: z
      .string()
      .nullable()
      .describe(
        "staker_twr_end / staker_twr_start - 1 over the shared period; flat for a fund paid through deferred conversions.",
      ),
    display_price_return: z
      .string()
      .nullable()
      .describe(
        "display_price_end / display_price_start - 1 over the shared period.",
      ),
    root_staker_return: z
      .string()
      .nullable()
      .describe(
        "The basket shares one staked TAO earned over the shared period, valued at the end's realizable NAV per share.",
      ),
    root_staker_apy: z
      .string()
      .nullable()
      .describe(
        "root_staker_return compounded to a 365-day year over the period's seconds.",
      ),
  })
  .strict()
  .describe("One fund's return over the shared period.");

export const BasketReturnsArtifactSchema = z
  .object({
    schema_version: z.int(),
    capture: BasketCaptureSchema.nullable().describe(
      "The newest basket capture. NULL is the decline.",
    ),
    methodology: BasketReturnMethodologySchema,
    rank_by: z
      .enum(BASKET_BENCHMARK_RANKINGS)
      .describe(
        "The return series the funds rank on; root_staker_return unless the request names another.",
      ),
    benchmark: BasketBenchmarkSchema.nullable().describe(
      "The shared period. Null with a null capture.",
    ),
    fund_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "funds.length: every fund sampled at either shared block. Null when no period is served.",
      ),
    ranked_count: z.int().min(0).nullable(),
    funds: z
      .array(BasketBenchmarkFundSchema)
      .describe(
        "Ranked funds first, by rank; then the rest, by status and account id.",
      ),
    field_sources: FieldSourcesSchema,
  })
  .strict()
  .describe(
    "Every Root basket fund's staker and display-price return over one shared period (#12020): identical start and end sample blocks for all, so funds compare. Mirrors GET /api/v1/chain/baskets/returns.",
  );

// GET /api/v1/chain/baskets/coverage (#12020): the basket store's backfill
// report -- how far its history reaches and where it has holes.
export const BasketStoreCoverageSchema = z
  .object({
    first_sample_block: z
      .string()
      .describe("The oldest block the store sampled any fund at."),
    first_sample_observed_at: z.string().nullable(),
    span_from_block: z
      .string()
      .nullable()
      .describe(
        "The first block the count and holes below look at: the history span (the longest window plus the baseline tolerance) before the newest capture.",
      ),
    newest_sample_block: z.string().nullable(),
    sample_block_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "How many blocks the store sampled from span_from_block (one per capture).",
      ),
    gap_count: z.int().min(0).nullable(),
    largest_gap_blocks: z.string().nullable(),
    gaps: z
      .array(BasketGapSchema)
      .describe(
        "Holes between consecutive sampled blocks from span_from_block, newest first, at most 64; gap_count is whole.",
      ),
  })
  .strict()
  .describe(
    "The basket store's sampled blocks: its reach, and over the history span its count and holes.",
  );

export const BasketCoverageFundSchema = z
  .object({
    hotkey: z.string().nullable(),
    account_id: z.string(),
    first_sample_block: z
      .string()
      .describe("How far back this fund's history reaches: its oldest sample."),
    first_sample_observed_at: z.string().nullable(),
    fund_first_block: z
      .string()
      .nullable()
      .describe(
        "The fund's current life at the newest capture (null while provisional). Its own lives and holes are on /validators/{hotkey}/basket/history.",
      ),
  })
  .strict()
  .describe("One fund at the newest capture, with its history's reach.");

export const BasketCoverageArtifactSchema = z
  .object({
    schema_version: z.int(),
    capture: BasketCaptureSchema.nullable().describe(
      "The newest basket capture. NULL is the decline.",
    ),
    gap_threshold_blocks: z
      .int()
      .min(1)
      .describe(
        "Consecutive sampled blocks further apart than this are a hole: the return baseline tolerance.",
      ),
    store: BasketStoreCoverageSchema.nullable().describe(
      "Null with a null capture.",
    ),
    fund_count: z.int().min(0).nullable(),
    funds: z
      .array(BasketCoverageFundSchema)
      .describe("Oldest history first, then by account id."),
    field_sources: FieldSourcesSchema,
  })
  .strict()
  .describe(
    "The Root basket history's backfill report (#12020): how far the store's samples reach, its holes, and each current fund's oldest sample. Mirrors GET /api/v1/chain/baskets/coverage.",
  );
