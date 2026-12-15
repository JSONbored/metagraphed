// MCP tool `get_account_balance_history`. Mirrors GET
// /api/v1/accounts/{ss58}/balance/history; the output schema is the route's
// own.
import { z } from "zod";
import { ss58Schema } from "./shared.ts";
import { balanceHistoryBeforeSchema } from "../query-params.ts";
import { AccountBalanceHistoryArtifactSchema } from "../routes/account-balance-history.ts";
import {
  BALANCE_HISTORY_WINDOWS,
  DEFAULT_BALANCE_HISTORY_WINDOW,
} from "../../src/route-limits.ts";

export const GetAccountBalanceHistoryInputSchema = z
  .object({
    ss58: ss58Schema(),
    before: balanceHistoryBeforeSchema.optional(),
    window: z
      .enum(BALANCE_HISTORY_WINDOWS as [string, ...string[]])
      .optional()
      .describe("UTC lookback ending today or on the day before the cursor.")
      .meta({
        default: DEFAULT_BALANCE_HISTORY_WINDOW,
        examples: [DEFAULT_BALANCE_HISTORY_WINDOW],
      }),
  })
  .strict();

export const GetAccountBalanceHistoryOutputSchema =
  AccountBalanceHistoryArtifactSchema;
