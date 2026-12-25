// MCP tool `get_account_balances`.
// Mirrors GET /api/v1/accounts/balances. The output IS the route's own
// schema; the input carries the addresses as the list JSON has, where the
// route takes them comma-joined.
import { z } from "zod";
import { ss58Schema } from "./shared.ts";
import { ACCOUNT_BALANCES_MAX } from "../../src/route-limits.ts";
import { AccountBalancesArtifactSchema } from "../routes/account-balances.ts";

export const GetAccountBalancesInputSchema = z
  .object({
    accounts: z
      .array(ss58Schema())
      .min(1)
      .max(ACCOUNT_BALANCES_MAX)
      .describe(
        "SS58 account addresses to read, as an array. A repeat is answered once.",
      )
      .meta({
        examples: [["5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F"]],
      }),
  })
  .strict();
export type GetAccountBalancesInput = z.infer<
  typeof GetAccountBalancesInputSchema
>;

export const GetAccountBalancesOutputSchema = AccountBalancesArtifactSchema;
export type GetAccountBalancesOutput = z.infer<
  typeof GetAccountBalancesOutputSchema
>;
