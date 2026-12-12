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
    .describe(`${what} balance in TAO (rao / 1e9), at rao precision.`);

export const AccountBalanceHistoryPointSchema = z
  .object({
    day: z.string().describe("The UTC day, YYYY-MM-DD."),
    free_tao: tao("Free"),
    reserved_tao: tao("Reserved"),
    frozen_tao: tao("Frozen"),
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
    captured_from: z
      .string()
      .nullable()
      .describe(
        "The earliest UTC day the balance table holds for any account: when the series begins. A day before it is unmeasured, not a zero balance; null when the table holds no rows or the read declined.",
      ),
    window_truncated: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "True when the balance table's earliest day is later than the requested window start. Null when this read cannot determine whether the whole window was observed.",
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
