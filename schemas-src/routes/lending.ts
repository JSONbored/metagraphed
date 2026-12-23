// GET /api/v1/subnets/{netuid}/lending and GET /api/v1/accounts/{ss58}/lending:
// what a Lending position costs now, read live from the runtime's own
// LendingRuntimeApi at the finalized head through src/lending-rates.ts.
//
// Three rates are kept apart: the configured floor and cap, the subnet rate
// every position of a side starts from, and the rate one position accrues at.
import { z } from "zod";
import {
  LendingLongPositionSchema,
  LendingShortPositionSchema,
} from "./account-locks.ts";
import { READ_FIELDS } from "./runtime-api-reads.ts";

const rao = (description: string) =>
  z
    .string()
    .regex(/^(0|[1-9][0-9]*)$/)
    .describe(description);
const bps = (description: string) =>
  z.int().min(0).max(4_294_967_295).describe(description);

export const SubnetShortMarketSchema = z
  .object({
    enabled: z.boolean().describe("Whether shorts may open on Finney."),
    staker_yield_bps: bps(
      "The measured yearly staker yield, or the short yield multiplier times the root proportion until a yield is measured.",
    ),
    base_rate_bps: bps(
      "The rate of an empty book: the staker yield, up to the cap. Shorts have no APR floor since runtime 508. From runtime 509 a holder who closes a short before its minimum interest period ends also pays this rate for the blocks left, if the short has a flow clock (short_opened_u64f64_bits on the account's locks). The period is chain_state.flow_params.short_min_hold on /api/v1/chain/emission-pipeline.",
    ),
    rate_bps: bps(
      "The subnet rate: base_rate_bps raised toward the cap in proportion to open_interest_rao over open_interest_limit_rao. A position whose alpha debt is worth more than its collateral and proceeds at the slow price pays more.",
    ),
    rate_cap_bps: bps("The most any short pays."),
    open_interest_rao: rao(
      "TAO in rao counted against the limit: the open shorts' interest bases and lifted TAO, and shorts closed in this block. Null when this decomposition does not reproduce rate_bps.",
    ).nullable(),
    open_interest_limit_rao: rao(
      "The pool share shorts may use, in rao of TAO, at the lesser of the pool's TAO at the start of the block and now. Null with open_interest_rao.",
    ).nullable(),
    room_rao: rao(
      "The largest principal in rao one more short can add. It also leaves room for short covers that are still maturing.",
    ),
  })
  .strict()
  .describe("What shorts cost on one subnet.");

export const SubnetLongMarketSchema = z
  .object({
    enabled: z.boolean().describe("Whether longs may open on Finney."),
    buy_longs_enabled: z
      .boolean()
      .describe("Whether buy longs may open on Finney."),
    apr_floor_bps: bps("The configured APR floor."),
    staker_yield_bps: bps(
      "The long yield multiplier times the subnet's root proportion.",
    ),
    rate_bps: bps(
      "The subnet rate: the greater of the floor and the staker yield, up to the cap. Utilization does not change it. A position whose collateral would sell for less than its lifted TAO pays more.",
    ),
    rate_cap_bps: bps("The most any long or buy long pays."),
    lifted_tao_rao: rao("TAO lifted by open longs and buy longs, in rao."),
    room_rao: rao("The most TAO in rao one more long can lift."),
  })
  .strict()
  .describe("What longs and buy longs cost on one subnet.");

export const SubnetLendingMarketSchema = z
  .object({
    dissolving: z
      .boolean()
      .describe("Whether the subnet is being dissolved. Its positions settle."),
    pool_tao_rao: rao("The pool's TAO, in rao."),
    pool_alpha_rao: rao("The pool's alpha, in raw units."),
    shorts: SubnetShortMarketSchema,
    longs: SubnetLongMarketSchema,
  })
  .strict()
  .describe("One subnet's Lending market.");

export const SubnetLendingArtifactSchema = z
  .object({
    schema_version: z.literal(1),
    netuid: z.int().min(0).max(65535),
    ...READ_FIELDS,
    market: SubnetLendingMarketSchema.nullable().describe(
      "Null with the block set means the subnet does not exist.",
    ),
  })
  .strict()
  .describe(
    "What borrowing costs on one subnet at the finalized head, from LendingRuntimeApi (runtime 508+). Rates are yearly, in basis points. Mainnet only.",
  );

const rateFields = {
  rate_bps: bps("The yearly rate this position accrues at now."),
  subnet_rate_bps: bps(
    "The subnet rate the position starts from, at the same block. Null when it could not be read, and for positions past the account's first 32 subnets.",
  ).nullable(),
  ends_from_block: z
    .int()
    .min(0)
    .describe(
      "First block of the end window under the maximum duration in force. The chain ends the position at a random block of that window.",
    ),
  ends_by_block: z
    .int()
    .min(0)
    .describe("Last block of the end window under the duration in force."),
};

export const LendingShortRateSchema = LendingShortPositionSchema.extend({
  ...rateFields,
  rate_bps: bps(
    "The yearly rate this short accrues at now: the subnet rate times the owed alpha's worth over collateral and proceeds when that is above one, up to the cap. The chain values the alpha at its slow price, a moving average with a half-life of 25 blocks, not at spot.",
  ),
  debt_value_tao_rao: rao(
    "What the owed alpha is worth at spot, in rao. The rate uses the slow price instead.",
  ),
  interest_due_tao_rao: rao(
    "Interest charged that the collateral could not pay, in rao.",
  ),
})
  .strict()
  .describe("One open short and the rate it accrues at.");

export const LendingLongRateSchema = LendingLongPositionSchema.extend({
  ...rateFields,
  sale_value_tao_rao: rao("What the pool would pay for the collateral now."),
})
  .strict()
  .describe("One open long or buy long and the rate it accrues at.");

export const AccountLendingRatesArtifactSchema = z
  .object({
    schema_version: z.literal(1),
    ss58: z.string().describe("The account asked about."),
    ...READ_FIELDS,
    shorts: z.array(LendingShortRateSchema).nullable(),
    longs: z
      .array(LendingLongRateSchema)
      .nullable()
      .describe("The holder receives the lifted TAO."),
    buy_longs: z
      .array(LendingLongRateSchema)
      .nullable()
      .describe(
        "The lifted TAO buys alpha that is locked with the holder's collateral.",
      ),
  })
  .strict()
  .describe(
    "One account's open Lending positions at the finalized head with the yearly rate each accrues at, from LendingRuntimeApi (runtime 508+). Empty lists with the block set mean no open position. Mainnet only.",
  );
