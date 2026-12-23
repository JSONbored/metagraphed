// GET /api/v1/accounts/{ss58} + .../subnets (types-epic B batch 4, #8058).
// Live account_events + neurons store-tier data -- no static file. Modeled from
// src/account-events.ts's buildAccountSummary()/buildAccountSubnets()/
// formatRegistration()/formatAccountEvent()/formatAccountActivity(), cross-
// checked against the hand-edited AccountSummaryArtifact/AccountSubnetsArtifact
// components they replace.
//
// Real finding (bucket b): the hand-edited AccountRegistration component
// only required `netuid`; formatRegistration() (account-events.ts) always
// returns all 5 keys (netuid/uid/stake_tao/validator_permit/active) --
// uid/stake_tao possibly null, but never omitted -- confirmed by reading the
// formatter. Fixed to required-but-nullable for uid/stake_tao, matching
// reality. Same reasoning applies to AccountActivity: the hand-edited
// component only required modules_called/tx_count, but
// formatAccountActivity() always returns all 5 keys; this file's
// AccountActivitySchema already modeled all 5 as required, so no change was
// needed there.
//
// Bucket (c): timestamp fields (first_seen_at/last_seen_at/last_tx_at) drop
// format:date-time in favor of plain z.string().nullable(), matching this
// epic's established convention; labels[].category is modeled as a nullable
// enum via Zod's `.nullable()` rather than the hand-edited schema's
// null-in-enum-array encoding -- same effective type, different JSON Schema
// representation.
//
// AccountRegistration is intentionally NOT registered as a shared component --
// AccountSummaryArtifact and AccountSubnetsArtifact are its only two referrers
// anywhere in schemas/components/*.schema.json (verified via repo-wide $ref
// grep), and both convert together in this same batch, so the hand-edited
// AccountRegistration component key becomes fully orphaned. AccountEventKindCount
// and AccountActivity are likewise orphaned (AccountSummaryArtifact is each
// one's only referrer).
//
// AccountEventSchema is REUSED from subnet-events.ts (types-epic B batch 1,
// #8055) rather than redefined here -- it's already a registered Zod component,
// and workers/request-handlers/entities.ts's handleAccount adds a `labels`
// field on top of buildAccountSummary()'s own output (joined from the
// entities.json artifact), which the hand-edited component's optional
// `labels` array already models.
import { z } from "zod";
import { votingWeightSchema } from "../voting-weight.ts";
import { EntityLabelSchema } from "./account-entities.ts";
import { AccountEventSchema } from "./subnet-events.ts";

const AccountRegistrationSchema = z
  .object({
    netuid: z.int().min(0),
    uid: z.int().nullable(),
    stake_tao: z
      .number()
      .nullable()
      .describe(
        "Legacy name for this registration's metagraph voting weight. It cannot establish an independent TAO holding.",
      ),
    voting_weight: votingWeightSchema(),
    validator_permit: z.boolean(),
    active: z.boolean(),
  })
  .strict();

const AccountEventKindCountSchema = z
  .object({
    kind: z.string(),
    count: z.int().min(0),
  })
  .strict();

export const AccountActivitySchema = z
  .object({
    tx_count: z.int().min(0),
    last_tx_block: z.int().nullable(),
    last_tx_at: z.string().nullable(),
    total_fee_tao: z.number().nullable(),
    modules_called: z.array(
      z
        .object({
          call_module: z.string().nullable(),
          count: z.int().min(0),
        })
        .strict(),
    ),
    modules_called_capped: z.boolean(),
    indexed_from_block: z.int().min(0).optional(),
    indexed_through_block: z.int().min(0).optional(),
    tx_count_capped: z.boolean().optional(),
  })
  .strict()
  .describe(
    "Signing activity matched by signer only. The block bounds `indexed_from_block` and `indexed_through_block` qualify `tx_count` and the latest signed transaction. `tx_count_capped` marks a lower bound inside that range. The signer index provides no fee or pallet data, so `total_fee_tao` is null and `modules_called_capped` marks an unavailable breakdown when the count is positive. When the block bounds are absent, this response carries no indexed signing measurement.",
  );

// EntityLabel is reused inline (not imported) -- it's still a shared component
// referenced by the not-yet-converted AccountEntitiesArtifact (GET /api/v1/
// accounts/{coldkey}/entities, outside this batch's 15 routes), so its
// hand-edited component key must stay registered rather than orphaned; this
// batch only needs its shape, not a new local export.

export const AccountSummaryArtifactSchema = z
  .object({
    schema_version: z.int(),
    ss58: z.string(),
    event_count: z.int().min(0),
    subnet_count: z.int().min(0).optional(),
    first_block: z.int().nullable().optional(),
    last_block: z.int().nullable().optional(),
    first_seen_at: z.string().nullable().optional(),
    last_seen_at: z.string().nullable().optional(),
    event_scan_capped: z
      .boolean()
      .optional()
      .describe(
        "True when this account has more events than the summary's scan window -- event_count/subnet_count/event_kinds are then a lower bound and first_block/first_seen_at are null. False means the totals are the account's complete history, at any magnitude: when the account-summary projection answers, the counts are running totals folded over the whole history rather than a scan of the newest N, so a large event_count here is exact rather than truncated.",
      ),
    event_kinds: z.array(AccountEventKindCountSchema).optional(),
    registrations: z
      .array(AccountRegistrationSchema)
      .describe(
        "Current subnet registrations where the queried address is the hotkey.",
      ),
    recent_events: z.array(AccountEventSchema).optional(),
    activity: AccountActivitySchema.optional().describe(
      "Extrinsics signed by the queried address.",
    ),
    labels: z.array(EntityLabelSchema).optional(),
  })
  .strict();
export type AccountSummaryArtifact = z.infer<
  typeof AccountSummaryArtifactSchema
>;

export const AccountSubnetsArtifactSchema = z
  .object({
    schema_version: z.int(),
    ss58: z.string(),
    subnet_count: z.int().min(0),
    subnets: z
      .array(AccountRegistrationSchema)
      .describe(
        "Where this hotkey is currently registered, ordered by netuid -- each an AccountRegistration (netuid/uid/stake/validator_permit/active).",
      ),
  })
  .strict()
  .describe(
    "One account's live cross-subnet registration footprint (the neurons snapshot), backing account_subnets. The lightweight sibling of AccountPortfolio -- registration facts only, no economics rollup.",
  );
export type AccountSubnetsArtifact = z.infer<
  typeof AccountSubnetsArtifactSchema
>;
