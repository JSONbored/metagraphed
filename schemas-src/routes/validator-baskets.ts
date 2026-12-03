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
        "The runtime's canonical staker TWR index as raw Q64.64 bits: a level, whose ratio between two samples of one fund life is the staker's interval return.",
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
    window: z.enum(["1d", "7d", "30d"]),
    window_blocks: z
      .int()
      .min(1)
      .describe("The window's length in blocks (7,200 a day)."),
    status: z
      .enum([
        "served",
        "no_samples",
        "insufficient_history",
        "unstamped_fund_life",
        "fund_life_changed",
      ])
      .describe(
        "served: both returns are computed (each still null where its start mark is unread or zero). no_samples: the store holds no sample of this fund. insufficient_history: no sample lies within the baseline tolerance at or before end minus the window. unstamped_fund_life: an end has no stamped first_block, so no life can be matched. fund_life_changed: the ends belong to different fund lives, which are never stitched.",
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
      .describe("The fund's newest sample's block, which ends every window."),
    end_observed_at: z.string().nullable(),
    fund_first_block: z
      .string()
      .nullable()
      .describe("The end sample's fund life (its first_block)."),
    staker_twr_start_q64_bits: z.string().nullable(),
    staker_twr_end_q64_bits: z.string().nullable(),
    display_price_start_q64_bits: z.string().nullable(),
    display_price_end_q64_bits: z.string().nullable(),
    staker_return: z
      .string()
      .nullable()
      .describe(
        "The root staker's interval return: staker_twr_end / staker_twr_start - 1, exact, as a decimal string of methodology.return_decimals places. Null unless status is served and both marks are read and the start is non-zero.",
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
        "The 1d, 7d and 30d windows, in that order, all ending at the fund's newest sample. Empty with a null capture.",
      ),
    field_sources: FieldSourcesSchema,
  })
  .strict()
  .describe(
    "One validator's Root basket history and comparable returns (#12020): hourly samples and the 1d/7d/30d staker TWR and display-price returns, each served only where two samples of one fund life bracket its window. Mirrors GET /api/v1/validators/{hotkey}/basket/history.",
  );
