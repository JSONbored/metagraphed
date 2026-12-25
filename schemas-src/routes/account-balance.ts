// GET /api/v1/accounts/{ss58}/balance (types-epic B batch 4, #8058). Mainnet
// reads the producer's System.Account pass from typed state; testnet reads the
// chain at request time, 60s KV-cached -- no static file. Modeled from
// src/account-balance.ts's loadAccountBalance() / AccountBalanceResult,
// cross-checked against the hand-edited
// AccountBalanceArtifact component it replaces, and against real (mocked-
// RPC) loadAccountBalance() output -- see tests/account-balance-loader.test.ts
// for the same fetch-mock pattern this batch's ground-truth test reuses.
//
// Bucket (c): `queried_at` drops format:date-time in favor of plain
// z.string().nullable(), matching this epic's established convention.
import { z } from "zod";
import { FieldSourcesSchema } from "../shared.ts";

export const BalanceReasonSchema = z
  .object({
    pallet: z
      .string()
      .describe("The runtime pallet that placed it, such as Preimage."),
    reason: z
      .string()
      .nullable()
      .describe("That pallet's own reason; null when it states none."),
    amount_tao: z.number().describe("The amount in TAO (rao / 1e9)."),
  })
  .strict()
  .describe("One amount of an account's balance a pallet holds or freezes.");

export const AccountBalanceArtifactSchema = z
  .object({
    schema_version: z.int(),
    ss58: z.string(),
    balance_tao: z.number().nullable().optional(),
    // AccountData's parts from the same System.Account read. Optional because
    // a body cached before they existed lacks them for its 60s TTL.
    free_tao: z
      .number()
      .nullable()
      .optional()
      .describe("Free balance in TAO (rao / 1e9), at rao precision."),
    reserved_tao: z
      .number()
      .nullable()
      .optional()
      .describe("Reserved balance in TAO (rao / 1e9), at rao precision."),
    frozen_tao: z
      .number()
      .nullable()
      .optional()
      .describe(
        "Frozen balance in TAO (rao / 1e9): the amount locks and freezes hold, which overlaps free and reserved rather than adding to them. Null when the storage layout carries no frozen field.",
      ),
    queried_at: z.string().nullable().optional(),
    // Optional because a body cached before it existed lacks it for its TTL.
    queried_at_block: z
      .int()
      .nullable()
      .optional()
      .describe(
        "Block of the System.Account pass the amounts were read at. Null where the chain is read at request time without a pinned block, and when no pass could be read.",
      ),
    // Optional: a body built before they existed lacks them.
    holds: z
      .array(BalanceReasonSchema)
      .nullable()
      .optional()
      .describe(
        "What holds the reserved balance, by reason. Empty when nothing does; null when it could not be read, and on testnet.",
      ),
    freezes: z
      .array(BalanceReasonSchema)
      .nullable()
      .optional()
      .describe(
        "What freezes the balance, by reason. Freezes overlap one another, so they do not sum. Empty when nothing does; null when it could not be read, and on testnet.",
      ),
    holds_block: z
      .int()
      .nullable()
      .optional()
      .describe(
        "Block the holds and freezes were read at, which is not the amounts' own.",
      ),
    // #9108. Required: attached outside the KV cache on every read, so no
    // response shape legitimately lacks it.
    field_sources: FieldSourcesSchema,
  })
  .strict()
  .describe(
    "Live free+reserved balance in TAO for one Finney ss58 account, with its free, reserved and frozen parts, read directly from chain via RPC (KV-cached). balance_tao and the parts are null on RPC failure (schema-stable, never a GraphQL error). Mirrors GET /api/v1/accounts/{ss58}/balance.",
  );
export type AccountBalanceArtifact = z.infer<
  typeof AccountBalanceArtifactSchema
>;
