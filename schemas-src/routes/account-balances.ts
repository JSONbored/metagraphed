// GET /api/v1/accounts/balances: several accounts' TAO balances in one
// answer, all read at one block.
//
// The single-account route answers each account at the newest System.Account
// pass. Asked once per account, a pass that completes between two requests
// leaves a caller summing balances from two different blocks. This route reads
// every requested account in one statement against one observation, so
// `queried_at_block` holds for the whole list.
//
// Mainnet only, and from the producer's pass alone: there is no chain read at
// request time here, so an answer with no pass declines every amount to null
// and names no block.
import { z } from "zod";
import { FieldSourcesSchema } from "../shared.ts";
import { ACCOUNT_BALANCES_MAX } from "../../src/route-limits.ts";

export const AccountBalancesEntrySchema = z
  .object({
    ss58: z.string(),
    balance_tao: z
      .number()
      .nullable()
      .describe(
        "Free plus reserved, in TAO (rao / 1e9), summed in rao. Zero for an account the pass holds no System.Account entry for. Null when no pass could be read.",
      ),
    free_tao: z.number().nullable(),
    reserved_tao: z.number().nullable(),
    frozen_tao: z
      .number()
      .nullable()
      .describe(
        "The amount locks and freezes hold, which overlaps free and reserved rather than adding to them.",
      ),
  })
  .strict();

export const AccountBalancesArtifactSchema = z
  .object({
    schema_version: z.int(),
    account_count: z
      .int()
      .min(1)
      .max(ACCOUNT_BALANCES_MAX)
      .describe("How many distinct accounts were asked for."),
    queried_at: z.iso
      .datetime()
      .nullable()
      .describe(
        "Time of queried_at_block. Null when no pass could be read, never the time of the request.",
      ),
    queried_at_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Block of the one System.Account pass every balance in this answer was read at. Null when no pass could be read.",
      ),
    balances: z
      .array(AccountBalancesEntrySchema)
      .describe("One entry per distinct account, in the order asked."),
    field_sources: FieldSourcesSchema,
  })
  .strict()
  .describe(
    "TAO balances for up to 25 Finney accounts, all read at one block of the producer's System.Account pass. Mirrors GET /api/v1/accounts/balances.",
  );
export type AccountBalancesArtifact = z.infer<
  typeof AccountBalancesArtifactSchema
>;
