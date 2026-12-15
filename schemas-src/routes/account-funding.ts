// GET /api/v1/accounts/{ss58}/funding: who first sent one account TAO, and
// how many accounts it sent TAO to over the last 30 days, from the chain
// core's transfer spans. Modeled from src/chain-core-account-funding.ts's builder.
//
// Every count is NULLABLE for one reason: with no chain store bound, or
// before the chain core holds account-event coverage, the route declines
// rather than answers, and a decline carries empty lists with the counts
// null -- so 0 is a MEASURED zero.
import { z } from "zod";

const block = z.int().min(0);
const rao = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .nullable()
  .describe(
    "TAO over every transfer read, in rao as decimal text; null when a transfer read carried no amount.",
  );

export const AccountFundingCoverageSchema = z
  .object({
    transfers_from: block.describe(
      "The lowest block whose transfers the spans hold: the account-event floor, or above it while older blocks are still being folded.",
    ),
    transfers_through: block,
    transfers_folded: z
      .boolean()
      .describe("False while older blocks' transfers are still being folded."),
  })
  .strict()
  .describe("The block range the transfer reads are complete over.");

export const AccountFirstFunderSchema = z
  .object({
    address: z.string(),
    first_block: block.describe("The block of its first transfer read."),
    event_index: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The first transfer's index in its block; null when it could not be found there.",
      ),
    source_url: z
      .string()
      .describe(
        "The first transfer's explorer page, or its block's when the event was not found.",
      ),
    observed_at: z
      .string()
      .nullable()
      .describe(
        "The first transfer's block time; null when the block is not held.",
      ),
    last_block: block.describe(
      "The newest transfer of the first span read from this sender.",
    ),
    transfers: z.int().min(1).describe("Transfers in that first span."),
    amount_rao: rao,
  })
  .strict()
  .describe("One of the first accounts to send this account TAO.");

export const AccountFundingRecipientSchema = z
  .object({
    address: z.string(),
    first_block: block,
    last_block: block,
    transfers: z.int().min(1),
    amount_rao: rao,
  })
  .strict()
  .describe("One account this account sent TAO to in the window.");

export const AccountFundingArtifactSchema = z
  .object({
    schema_version: z.int(),
    address: z.string(),
    first_seen_block: block
      .nullable()
      .describe(
        "Earliest Finney block observed for this account in indexed events, transfers, signatures, block authorship or its original Finney record. Null when no evidence is available. This does not establish when the account was created.",
      ),
    coverage: AccountFundingCoverageSchema.nullable(),
    coverage_limited: z
      .boolean()
      .nullable()
      .describe(
        "True when the account may predate what the spans hold (its first block is at or below coverage.transfers_from, or unknown), so an earlier funder may exist. Null on the decline.",
      ),
    first_funders: z
      .array(AccountFirstFunderSchema)
      .describe("The first five distinct senders, oldest first."),
    window_blocks: z
      .int()
      .min(1)
      .describe("The outbound window: 216,000 blocks, about 30 days."),
    window_from_block: block.nullable(),
    recipient_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Distinct accounts this account sent TAO to in the window; a floor when recipients_capped. Null on the decline.",
      ),
    recipients_capped: z.boolean().nullable(),
    hub: z
      .boolean()
      .nullable()
      .describe(
        "True when recipient_count is 25 or more: the attribution method does not follow a funding path through such an account. Describes fan-out only.",
      ),
    recipients: z
      .array(AccountFundingRecipientSchema)
      .describe("The recipients, the newest transfer first (at most 100)."),
    cannot_see: z
      .array(z.string())
      .describe("What the reads behind this route do not reach."),
  })
  .strict()
  .describe(
    "Who first funded one account and how widely it funds others, from the chain core's transfer spans.",
  );
