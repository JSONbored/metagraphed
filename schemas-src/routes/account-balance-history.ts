// GET /api/v1/accounts/{ss58}/balance/history: one account's TAO balance by
// UTC day. Modeled from src/account-balance-history.ts's
// buildAccountBalanceHistory().
//
// state.balance_days holds a row only on a day the balance changed, so the
// series is sparse: the balance on a day without a point is the newest point
// before it. The newest row before the window rides first, at the window's
// first day and flagged `carried`, so a chart starts at the right level.
import { z } from "zod";
import { UnavailableDegradedSchema } from "./event-stream-honesty.ts";

const tao = (what: string) =>
  z
    .number()
    .min(0)
    .describe(`${what} balance in TAO. Use the rao string for exact amounts.`);

const rao = z.string().regex(/^\d+$/);

export const AccountBalanceHistoryPointSchema = z
  .object({
    day: z.string().describe("The UTC day, YYYY-MM-DD."),
    source_day: z
      .string()
      .describe("UTC day the balance was recorded, including for a carry."),
    free_rao: rao,
    reserved_rao: rao,
    frozen_rao: rao.nullable().describe("Null before the single-lock layout."),
    misc_frozen_rao: rao
      .optional()
      .describe("Legacy miscellaneous lock in rao, when present on chain."),
    fee_frozen_rao: rao
      .optional()
      .describe("Legacy fee lock in rao, when present on chain."),
    total_rao: rao.describe("Exact free plus reserved balance in rao."),
    free_tao: tao("Free"),
    reserved_tao: tao("Reserved"),
    frozen_tao: tao("Frozen").nullable(),
    total_tao: z
      .number()
      .min(0)
      .describe(
        "free_tao plus reserved_tao, summed in rao: the figure GET /api/v1/accounts/{ss58}/balance reports as balance_tao.",
      ),
    block_number: z
      .int()
      .min(0)
      .describe("The block the day's balance was observed at."),
    carried: z
      .boolean()
      .describe(
        "True only on the first point when it is the newest row from before the window, placed at the window's first day; every other point is false.",
      ),
  })
  .strict();

export const AccountBalanceHistoryArtifactSchema = z
  .object({
    schema_version: z.int(),
    ss58: z.string(),
    window: z.string().nullable(),
    since: z.string().nullable().describe("Inclusive UTC page start."),
    through: z.string().nullable().describe("Inclusive UTC page end."),
    next_before: z
      .string()
      .nullable()
      .describe(
        "Pass as before for earlier records. Skips days with no changes. Null at the oldest page or on a declined read.",
      ),
    account_first_day: z
      .string()
      .nullable()
      .describe("Earliest stored change for this account, across all pages."),
    account_last_day: z
      .string()
      .nullable()
      .describe("Latest stored change for this account, across all pages."),
    captured_from: z
      .string()
      .nullable()
      .describe(
        "The earliest UTC day stored for any account. Earlier days are unmeasured. This does not certify continuous coverage. Null if empty or unavailable.",
      ),
    window_truncated: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "True when the earliest stored day is later than the window start. False only with a full historical account snapshot at or before the start and a verified close for every day from that snapshot through the window end. Null when complete coverage is unknown.",
      ),
    point_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Points returned, the carried point included; null on a decline.",
      ),
    oldest_day: z.string().nullable(),
    newest_day: z.string().nullable(),
    genesis: z
      .object({
        block_number: z.int().min(0).max(0),
        block_hash: z.string().regex(/^0x[0-9a-f]{64}$/),
        balance: z
          .object({
            free_rao: rao,
            reserved_rao: rao,
            misc_frozen_rao: rao,
            fee_frozen_rao: rao,
            total_rao: rao,
          })
          .strict()
          .nullable()
          .describe("Null when System.Account had no entry for this key."),
      })
      .strict()
      .optional()
      .describe(
        "Finney block zero, independent of this UTC page. Omitted until the full untimed ledger is verified. Total is free plus reserved.",
      ),
    points: z.array(AccountBalanceHistoryPointSchema),
    degraded: UnavailableDegradedSchema.optional(),
  })
  .strict()
  .describe(
    "An account's free, reserved and frozen TAO by UTC day, one point per day the balance changed, with the balance carried in from before the window.",
  );
export type AccountBalanceHistoryArtifact = z.infer<
  typeof AccountBalanceHistoryArtifactSchema
>;
export type AccountBalanceHistoryPoint = z.infer<
  typeof AccountBalanceHistoryPointSchema
>;
