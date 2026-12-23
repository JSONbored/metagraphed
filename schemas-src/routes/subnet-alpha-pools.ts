// GET /api/v1/subnets/{netuid}/alpha-pools, .../alpha-pools/{hotkey} and
// .../alpha-pools/{hotkey}/history: a subnet's hotkey alpha pools, one pool's
// holders and one pool's share history. Modeled from src/alpha-pools.ts's
// builders.
//
// Every count is NULLABLE for one reason: before the producer has observed
// the stake families the routes decline rather than answer, and a decline
// carries an empty list with the count null -- so 0 is a MEASURED zero.
import { z } from "zod";

const u64Text = (what: string) =>
  z
    .string()
    .regex(/^(0|[1-9][0-9]*)$/)
    .describe(`${what}, u64 alpha atomic units (rao) as decimal text.`);

const sharesText = (what: string) =>
  z
    .string()
    .regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/)
    .describe(
      `${what}: an exact decimal, as the chain stores it (a SafeFloat, mantissa x 10^exponent).`,
    );

const alphaPerShare = z
  .number()
  .min(0)
  .nullable()
  .describe(
    "The pool's alpha over its shares: what one share is worth in alpha atomic units. It rises only as an epoch's emission enters the pool. Null when the pool holds no shares.",
  );

/** Which of a netuid's registrations an answer is about. */
export const registrationShape = {
  registered_at_block: z
    .int()
    .min(0)
    .nullable()
    .describe(
      "Block of the registration this answer is about. A netuid can be reused. Null when no registration is recorded for it.",
    ),
  registration_ended_at_block: z
    .int()
    .min(0)
    .nullable()
    .describe(
      "First block that registration was seen gone at. The subnet no longer exists and these are its last readings. Null while it is active.",
    ),
};

export const SubnetAlphaPoolSchema = z
  .object({
    hotkey: z.string(),
    alpha: u64Text("The pool's alpha (SubtensorModule.TotalHotkeyAlpha)"),
    shares: sharesText(
      "The pool's shares (SubtensorModule.TotalHotkeySharesV2)",
    ),
    alpha_per_share: alphaPerShare,
    share_of_subnet: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe(
        "This pool's alpha over every pool's alpha on the subnet. Null when the subnet's pools hold no alpha.",
      ),
    holder_count: z
      .int()
      .min(0)
      .describe(
        "Accounts holding shares of this pool (current AlphaV2 rows), from the newest stake-shares pass.",
      ),
  })
  .strict()
  .describe(
    "One hotkey's alpha pool on a subnet: its alpha, its shares and how many accounts hold them.",
  );

export const SubnetAlphaPoolsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe("The block of the epoch row the pools were read at."),
    epoch_block: z
      .int()
      .min(0)
      .nullable()
      .describe("The subnet's epoch (LastMechansimStepBlock) at that row."),
    captured_at: z.string().nullable(),
    ...registrationShape,
    pool_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Every pool on the subnet, past the returned cap of 1,024. Null until the producer has observed the stake families.",
      ),
    subnet_alpha: u64Text("Every pool's alpha summed").nullable(),
    pools: z.array(SubnetAlphaPoolSchema),
  })
  .strict()
  .describe(
    "A subnet's hotkey alpha pools at its newest epoch, the most alpha first (at most 1,024).",
  );

export const AlphaPoolSummarySchema = z
  .object({
    alpha: u64Text("The pool's alpha (SubtensorModule.TotalHotkeyAlpha)"),
    shares: sharesText(
      "The pool's shares (SubtensorModule.TotalHotkeySharesV2)",
    ),
    alpha_per_share: alphaPerShare,
  })
  .strict()
  .describe("One hotkey's alpha pool on a subnet at the newest epoch.");

export const AlphaPoolHolderSchema = z
  .object({
    coldkey: z.string(),
    shares: sharesText("The holder's shares (SubtensorModule.AlphaV2)"),
    alpha: u64Text(
      "The holder's alpha: shares x pool alpha / pool shares, floored",
    ),
    share_of_pool: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe("The holder's shares over the pool's shares."),
    since_block: z
      .int()
      .min(0)
      .describe(
        "The block the holder's current share count was first observed at.",
      ),
  })
  .strict()
  .describe("One account's shares of a hotkey's alpha pool.");

export const AlphaPoolHoldersArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    hotkey: z.string(),
    observed_block: z.int().min(0).nullable(),
    captured_at: z.string().nullable(),
    ...registrationShape,
    pool: AlphaPoolSummarySchema.nullable().describe(
      "The pool at the newest epoch; null when that epoch holds no pool for the hotkey or before the producer has observed the stake families.",
    ),
    holder_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Every current holder of the pool, past the returned cap of 1,000. Null until the producer has observed the stake families.",
      ),
    holders: z.array(AlphaPoolHolderSchema),
  })
  .strict()
  .describe(
    "Each account's share of one hotkey's alpha pool on a subnet, the most shares first (at most 1,000).",
  );

export const AlphaPoolHistoryPointSchema = z
  .object({
    block_number: z.int().min(0),
    epoch_block: z.int().min(0),
    captured_at: z.string().nullable(),
    alpha: u64Text("The pool's alpha at this epoch").nullable(),
    shares: sharesText("The pool's shares at this epoch").nullable(),
    alpha_per_share: alphaPerShare,
  })
  .strict()
  .describe(
    "One epoch's reading of a hotkey's alpha pool; null amounts when that epoch held no pool for the hotkey.",
  );

export const PoolPerformanceSampleSchema = z
  .object({
    days_ago: z.int().min(0).max(90),
    block_number: z.int().min(0),
    epoch_block: z.int().min(0),
    captured_at: z.string(),
    alpha: u64Text("Total alpha").nullable(),
    shares: sharesText("Total shares").nullable(),
    generation: z
      .string()
      .nullable()
      .describe(
        "AlphaSharePoolEpoch at this block, the pool's count of resets, from the census there or from an equal one before and after it. Null without that evidence.",
      ),
    spot_block: z.int().min(0).nullable(),
    spot_at: z.string().nullable(),
    rao_per_alpha: z.string().nullable(),
    eth_block: z.int().min(0).nullable(),
    usd_at: z.string().nullable(),
    usd_per_tao: z.string().nullable(),
  })
  .strict()
  .describe(
    "Finalized observation at or up to eight hours before a daily target, or less than a day where the subnet's epochs are that far apart. Marks are at or before that observation and at most two hours old. An index reading without quorum has no USD price.",
  );

export const PoolDailyRiskSchema = z
  .object({
    max_drawdown: z.number(),
    volatility: z.number(),
    downside_deviation: z.number(),
  })
  .strict()
  .describe(
    "Sampled constant-share TAO value. Maximum peak-to-trough loss as a nonpositive fraction, population standard deviation of daily simple returns and root mean square of their negative parts. No annualization. Requires all daily marks and at least two returns.",
  );

export const PoolReturnWindowSchema = z
  .object({
    days: z.int().positive(),
    samples_observed: z.int().min(1),
    start_block: z.int().min(0).nullable(),
    start_early_hours: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "How many hours before the asked start the first observation lies. A 1-day window that starts 11 hours early measures 35 hours. It is under 8, or under 24 for a subnet whose epochs are up to a day apart. Null without a start.",
      ),
    end_block: z.int().min(0),
    alpha_return: z.number().nullable(),
    alpha_price_return: z.number().nullable(),
    tao_return: z.number().nullable(),
    tao_usd_return: z.number().nullable(),
    usd_return: z.number().nullable(),
    excess_usd_return: z
      .number()
      .nullable()
      .describe("USD return less the USD return from holding TAO."),
    daily_tao_risk: PoolDailyRiskSchema.nullable(),
    reasons: z.array(z.string()),
  })
  .strict()
  .describe(
    "Fractional changes (0.01 means 1%). Alpha per share compounds with the alpha spot price in TAO and then USD per TAO. Match the start and end blocks to samples for actual UTC times.",
  );

export const PoolPerformanceSchema = z
  .object({
    registered_at_block: z.int().min(0).nullable(),
    samples: z.array(PoolPerformanceSampleSchema),
    windows: z.array(PoolReturnWindowSchema),
  })
  .strict()
  .describe(
    "Optional constant-share spot performance through the newest row on this page. Validator take is reflected in the observed share price. Excludes exit fees, slippage and wallet cash flows. These figures cannot establish realized gains.",
  );

export const SubnetRegistrationSchema = z
  .object({
    registered_at_block: z.int().min(0),
    ended_at_block: z
      .int()
      .min(0)
      .nullable()
      .describe("First block it was seen gone at. Null while it is active."),
  })
  .strict()
  .describe("One registration of a netuid.");

export const AlphaPoolHistoryArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    hotkey: z.string(),
    limit: z.int().positive().nullable(),
    ...registrationShape,
    registrations: z
      .array(SubnetRegistrationSchema)
      .describe(
        "Every recorded registration of this netuid, newest first. Pass a registered_at_block as registration to read that subnet's history.",
      ),
    observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe("Last completed finalized hotkey alpha pass."),
    oldest_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Earliest stored observation block for this registration, including epochs without this hotkey. Storage bounds do not certify continuous coverage.",
      ),
    newest_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Latest stored observation block for this registration across all pages.",
      ),
    next_before: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Use as before to continue. Null on the last page or an unavailable read.",
      ),
    epoch_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Epochs in this page. Null until the producer has observed the hotkey-alpha family.",
      ),
    captured_at: z.string().nullable(),
    history: z.array(AlphaPoolHistoryPointSchema),
    performance: PoolPerformanceSchema.nullable().describe(
      "Null unless requested and available.",
    ),
  })
  .strict()
  .describe(
    "The recorded epochs of one registration of a subnet for one hotkey, paged newest first. Each row reports alpha, shares and alpha per share.",
  );
