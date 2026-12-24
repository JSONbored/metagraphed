// GET /api/v1/accounts/{ss58}/performance: how and why one account's value
// changed over a window, from its public chain records. Modeled from
// src/account-performance.ts's builder, which types itself from here.
//
// NULL IS "NOT KNOWN", NEVER ZERO. A read that cannot be made whole answers
// status "unavailable" with a reason; a mark that cannot be valued keeps its
// block and time and says what was missing; a gain without a complete basis is
// null beside its reason.
import { z } from "zod";

const block = z.int().min(0);
const netuid = z.int().min(0).max(65535);
const tao = z.number();
const at = z.iso.datetime();

export const PERFORMANCE_UNAVAILABLE = [
  "store_unavailable",
  "read_failed",
  "busy",
  "history_incomplete",
  "too_many_positions",
  "too_many_events",
  "no_valued_marks",
] as const;

export const PERFORMANCE_MARK_GAPS = [
  "balance_ahead_of_events",
  "pool_observation_missing",
  "price_missing",
] as const;

export const PERFORMANCE_GAIN_GAPS = [
  "root_is_tao",
  "history_unavailable",
  "too_many_stake_events",
  "keys_were_swapped",
  "received_stake_basis_unknown",
  "purchase_amount_unknown",
  "history_exceeds_holding",
] as const;

export const PERFORMANCE_TRANSACTION_KINDS = [
  "deposit",
  "withdrawal",
  "buy",
  "sell",
  "move_in",
  "move_out",
  "stake_received",
  "stake_sent",
  "stake_burned",
  "root_claim",
  "protocol_payment",
  "fee",
  "credit",
] as const;

export const PERFORMANCE_REWARD_KINDS = [
  "pool_growth",
  "root_claim",
  "own_hotkey",
] as const;

export const AccountPerformanceCoverageSchema = z
  .object({
    requested_from: at.describe("Where the requested window starts."),
    from_block: block,
    from: at,
    to_block: block,
    to: at,
    truncated: z
      .boolean()
      .describe(
        "True when the measured range starts after the requested one, because an earlier mark is not held or could not be valued.",
      ),
    stake_history_from_block: block
      .nullable()
      .describe(
        "First block whose stake shares are held. No earlier mark is measured.",
      ),
    events_through_block: block.describe(
      "The account's events are complete through this block.",
    ),
    oldest_pool_block: block
      .nullable()
      .describe(
        "The oldest stake-pool observation the ending value rests on. Null when the account holds no stake.",
      ),
    event_count: z.int().min(0).describe("Account events read."),
  })
  .strict()
  .describe("The measured range and what it rests on.");

export const AccountPerformancePointSchema = z
  .object({
    block,
    at,
    value_tao: tao
      .nullable()
      .describe(
        "Free and reserved TAO plus the account's own stake at the pool's spot price in this block.",
      ),
    tao_usd: tao
      .nullable()
      .describe(
        "The TAO/USD index at or up to two hours before this block; null without one.",
      ),
    value_usd: tao.nullable(),
    balance_tao: tao.nullable(),
    root_tao: tao.nullable(),
    alpha_tao: tao.nullable(),
    subnet_count: z.int().min(0).nullable(),
    largest_netuid: netuid
      .nullable()
      .describe("The subnet holding the most value, root excluded."),
    largest_share: z.number().min(0).max(1).nullable(),
    hhi: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe(
        "Herfindahl index of the value across the TAO balance, root and each subnet: 1 is a single holding.",
      ),
    unavailable: z
      .enum(PERFORMANCE_MARK_GAPS)
      .nullable()
      .describe("What kept this mark from being valued."),
  })
  .strict()
  .describe("The account's value and exposure at one historical block.");

export const AccountPerformanceReconciliationSchema = z
  .object({
    begin_tao: tao,
    deposits_tao: tao.describe("TAO received from other accounts."),
    withdrawals_tao: tao.describe("TAO sent to other accounts, negative."),
    stake_received_tao: tao.describe(
      "Stake another account transferred in, at the TAO value the chain recorded.",
    ),
    stake_sent_tao: tao.describe(
      "Stake transferred to another account, negative, at the chain's recorded value.",
    ),
    stake_burned_tao: tao.describe(
      "The account's own stake burned or recycled, negative, at the spot price. Minting gamma from stake burns it.",
    ),
    pool_growth_tao: tao.describe(
      "Rewards from staking: growth in alpha per share of the pools the account held.",
    ),
    root_claims_tao: tao.describe("Root rewards claimed into root stake."),
    own_hotkey_tao: tao.describe(
      "Alpha credited to hotkeys this account owns beyond pool growth and recorded stake events: miner incentive, validator take or owner cut. Measured by difference, since the chain credits it without a stake event.",
    ),
    auto_staked_tao: tao.describe(
      "Miner emission staked to other hotkeys, bounded by the AutoStakeAdded events.",
    ),
    market_tao: tao.describe(
      "Price change on stake held, and on stake traded from its execution price.",
    ),
    swap_fees_tao: tao.describe("Pool fees paid on swaps, negative."),
    transaction_fees_tao: tao.describe(
      "Withdrawn less returned TAO in the account's transactions, negative. Transaction fees, and any charge the chain takes the same way.",
    ),
    other_credits_tao: tao.describe(
      "TAO credited without a transfer, such as the fees a block author collects.",
    ),
    protocol_payments_tao: tao.describe(
      "TAO exchanged with subnet accounts without a stake event, such as a registration or a removed subnet's refund.",
    ),
    removed_subnets_tao: tao.describe(
      "Stake lost with a subnet that was deregistered between two marks, negative, at its last mark.",
    ),
    residual_tao: tao.describe(
      "Ending value less everything above: what the records do not explain.",
    ),
    end_tao: tao,
    residual_share: z
      .number()
      .nullable()
      .describe(
        "Absolute residual over the larger of the beginning and ending value; null when both are 0.",
      ),
  })
  .strict()
  .describe(
    "Beginning value plus every signed component, residual included, equals ending value.",
  );

export const AccountPerformanceBenchmarkSchema = z
  .object({
    held_tao: tao.describe(
      "Beginning value held as TAO, plus the same external TAO and stake flows.",
    ),
    difference_tao: tao.describe("Ending value less held_tao."),
    held_usd: tao.nullable(),
    difference_usd: tao.nullable(),
    time_weighted_return: z
      .number()
      .nullable()
      .describe(
        "TAO return chained across marks with external flows removed at each mark. Null when a mark held nothing.",
      ),
  })
  .strict()
  .describe("The account against holding TAO over the same range.");

export const AccountPerformancePositionSchema = z
  .object({
    netuid,
    hotkey: z.string(),
    own_hotkey: z
      .boolean()
      .describe("Whether this account owns the hotkey now."),
    begin_alpha: tao,
    begin_tao: tao,
    end_alpha: tao,
    end_tao: tao,
    net_flow_tao: tao.describe(
      "Stake added less removed, moves included, at execution value.",
    ),
    rewards_alpha: tao,
    rewards_tao: tao,
    market_tao: tao,
    swap_fees_tao: tao,
    unattributed_tao: tao.describe(
      "Change no pool growth, claim or stake event explains, including emission auto-staked to this hotkey.",
    ),
  })
  .strict()
  .describe(
    "The account's own stake with one validator on one subnet. Stake others delegated to that validator is never included.",
  );

export const AccountPerformanceTransactionSchema = z
  .object({
    block,
    event_index: z.int().min(0),
    extrinsic_index: z.int().min(0).nullable(),
    at,
    kind: z.enum(PERFORMANCE_TRANSACTION_KINDS),
    netuid: netuid.nullable(),
    hotkey: z.string().nullable(),
    counterparty: z.string().nullable(),
    tao: tao.describe(
      "Signed effect in TAO on the balance, or on the stake for a claim, move, burn or stake transfer.",
    ),
    alpha: tao.nullable().describe("Signed change in stake, in alpha."),
    source_url: z.string(),
  })
  .strict()
  .describe("One recorded movement of the account's TAO or stake.");

export const AccountPerformanceRewardSchema = z
  .object({
    from_block: block,
    to_block: block,
    to: at,
    kind: z.enum(PERFORMANCE_REWARD_KINDS),
    netuid,
    hotkey: z.string(),
    alpha: tao,
    tao: tao.describe("At the spot price in to_block."),
  })
  .strict()
  .describe("One reward measured between two consecutive marks.");

export const AccountPerformanceGainSchema = z
  .object({
    netuid,
    realized_tao: tao
      .nullable()
      .describe(
        "Proceeds less cost of purchased alpha sold in the measured range.",
      ),
    unrealized_tao: tao
      .nullable()
      .describe("Ending value less cost of the purchased alpha still held."),
    cost_tao: tao
      .nullable()
      .describe("TAO paid for the purchased alpha still held."),
    purchased_alpha: tao.nullable(),
    unpurchased_alpha: tao
      .nullable()
      .describe(
        "Alpha held beyond the purchased lots, such as rewards. It has no cost here and is left out of both gains.",
      ),
    unavailable: z.enum(PERFORMANCE_GAIN_GAPS).nullable(),
  })
  .strict()
  .describe("Gains on one subnet's purchased alpha, first in, first out.");

export const AccountPerformanceGainsSchema = z
  .object({
    lot_method: z
      .literal("fifo_purchased_first")
      .describe(
        "Sales consume purchased lots oldest first, across the account's hotkeys on a subnet. A move within a subnet is not a sale. Alpha sold past the last lot is outside the gain.",
      ),
    realized_tao: tao
      .nullable()
      .describe("Sum over the subnets, null when any of them is unknown."),
    unrealized_tao: tao.nullable(),
    subnets: z.array(AccountPerformanceGainSchema),
  })
  .strict();

export const AccountPerformanceExitSchema = z
  .object({
    value_tao: tao
      .nullable()
      .describe(
        "TAO balance, root stake and every alpha holding sold into its pool now. Null when a pool cannot fill its sale.",
      ),
    value_usd: tao.nullable(),
    price_impact_tao: tao
      .nullable()
      .describe("value_tao less the ending value at historical marks."),
    pools_observed_at: at
      .nullable()
      .describe("The oldest pool reading used; null without alpha."),
    basis: z
      .literal("constant_product_pool")
      .describe(
        "One sale a subnet against the pool's newest reserves, after its fee. An estimate, not a quote.",
      ),
  })
  .strict()
  .describe("What selling now might return, apart from the historical marks.");

export const AccountPerformanceDelegatedSchema = z
  .object({
    hotkey_count: z
      .int()
      .min(0)
      .describe("Hotkeys counted: this address and those it owns."),
    delegated_tao: tao
      .nullable()
      .describe(
        "Stake other accounts hold with those hotkeys, at the daily pool price. Null when a pool has no price.",
      ),
    captured_at: at.nullable(),
  })
  .strict()
  .describe(
    "Stake delegated by others. It is not the account's and is in no other figure here.",
  );

export const AccountPerformanceArtifactSchema = z
  .object({
    schema_version: z.int(),
    ss58: z.string(),
    window: z.string(),
    status: z.enum(["measured", "unavailable"]),
    reason: z
      .enum(PERFORMANCE_UNAVAILABLE)
      .nullable()
      .describe("Why nothing could be measured; null when measured."),
    coverage: AccountPerformanceCoverageSchema.nullable(),
    begin: AccountPerformancePointSchema.nullable(),
    end: AccountPerformancePointSchema.nullable(),
    reconciliation: AccountPerformanceReconciliationSchema.nullable(),
    benchmark: AccountPerformanceBenchmarkSchema.nullable(),
    gains: AccountPerformanceGainsSchema.nullable(),
    exit_estimate: AccountPerformanceExitSchema.nullable(),
    delegated_by_others: AccountPerformanceDelegatedSchema.nullable(),
    points: z
      .array(AccountPerformancePointSchema)
      .describe("Marks at UTC day closes and the newest block, oldest first."),
    position_count: z.int().min(0).nullable(),
    positions: z.array(AccountPerformancePositionSchema),
    transaction_count: z
      .int()
      .min(0)
      .nullable()
      .describe("Every movement in the measured range, listed or not."),
    transactions: z
      .array(AccountPerformanceTransactionSchema)
      .describe("Newest first, at most 1,000."),
    reward_count: z.int().min(0).nullable(),
    rewards: z
      .array(AccountPerformanceRewardSchema)
      .describe("Newest first, at most 1,000."),
  })
  .strict()
  .describe(
    "How and why one account's value changed, reconciled from beginning to ending value with the unexplained residual shown.",
  );
