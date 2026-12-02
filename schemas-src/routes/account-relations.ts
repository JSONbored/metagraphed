// GET /api/v1/accounts/{ss58}/relations and GET /api/v1/admin-actions (ADR
// 0029 phase 5): an account's relations over time and the chain's admin
// actions, derived from the chain core's events and extrinsics (migration
// 0094) and served by src/account-relations.ts's builders.
import { z } from "zod";
import { QUERY_ENUMS } from "../query-enums.ts";

// Owned by QUERY_ENUMS, the leaf every surface reads a filter's value set
// from, so the routes' `family` parameter can publish it without importing
// these schemas.
export const RELATION_FAMILY_VALUES = QUERY_ENUMS.relationFamily;

const coverage = z
  .object({
    complete_from: z.int().min(0),
    complete_through: z.int().min(0),
    derived: z
      .boolean()
      .describe(
        "True once every event the chain core holds over the range is derived. While false, events below the range's newest blocks may still be missing from the answer.",
      ),
  })
  .strict()
  .nullable()
  .describe(
    "The block range the chain core holds every event of. The answer is complete over it once `derived` is true, and holds nothing from outside it. Null when no store is bound: the response then carries no rows at all.",
  );

const page = {
  limit: z.int().min(1),
  next_cursor: z
    .string()
    .nullable()
    .describe(
      "Pass as `cursor` for the next, older page (`<block>.<index>`). Null on the last page.",
    ),
};

const identity = z
  .object({
    name: z.string().nullable(),
    url: z.string().nullable(),
    github_repo: z.string().nullable(),
    image: z.string().nullable(),
    discord: z.string().nullable(),
    description: z.string().nullable(),
    additional: z.string().nullable(),
  })
  .strict()
  .nullable()
  .describe(
    "For an identity event, the identity the extrinsic set: each field as UTF-8 text, null where the chain's bytes are not UTF-8. Null when the extrinsic does not show which identity it set.",
  );

const multisig = z
  .object({
    threshold: z.int().min(1),
    signatories: z.array(z.string().nullable()),
  })
  .strict()
  .nullable()
  .describe(
    "For a multisig event, the multisig's signatories (SS58, sorted by public key) and threshold, as the extrinsic named them and only where their Blake2 hash is the multisig account. Null otherwise.",
  );

export const AccountRelationEventSchema = z
  .object({
    block_number: z.int().min(0).nullable(),
    event_index: z.int().min(0),
    extrinsic_index: z.int().min(0).nullable(),
    observed_at: z
      .string()
      .nullable()
      .describe("The block's own time, as an ISO timestamp."),
    family: z.enum(RELATION_FAMILY_VALUES),
    pallet: z.string(),
    method: z.string(),
    role: z
      .enum(["account", "counterparty"])
      .describe(
        "Whether the queried account is the event's account (the delegator, multisig, swapped key, owner or contributor) or its counterparty (the delegate, approving signatory, new key, hotkey or service).",
      ),
    account: z.string().nullable(),
    counterparty: z.string().nullable(),
    netuid: z.int().min(0).max(65535).nullable(),
    item: z
      .string()
      .nullable()
      .describe(
        "What the event is about: an order id, call hash or EVM key as 0x hex, or a lease, crowdloan or liquidity position id as decimal text.",
      ),
    amount: z
      .string()
      .nullable()
      .describe(
        "The event's amount in the chain's own units (rao, alpha or gamma units), as decimal text.",
      ),
    args: z
      .unknown()
      .nullable()
      .describe(
        "The event's arguments, decoded; null where the chain core holds none.",
      ),
    identity,
    multisig,
  })
  .strict();

export const AccountRelationsArtifactSchema = z
  .object({
    schema_version: z.int(),
    account: z.string(),
    family: z.enum(RELATION_FAMILY_VALUES).nullable(),
    coverage,
    ...page,
    event_count: z
      .int()
      .min(0)
      .nullable()
      .describe("Events on this page. Null when no store is bound."),
    events: z.array(AccountRelationEventSchema).describe("Newest first."),
  })
  .strict()
  .describe(
    "An account's relations over time: identities set, proxies added and removed, multisig operations, key swaps, EVM keys, liquidity positions, limit orders, subnet leases, crowdloans, gamma deposits, hashed accounts, safe-mode deposits and contract deployments, each the chain event that made it. Mirrors GET /api/v1/accounts/{ss58}/relations.",
  );

export const AdminActionSchema = z
  .object({
    block_number: z.int().min(0).nullable(),
    extrinsic_index: z.int().min(0),
    observed_at: z.string().nullable(),
    signer: z
      .string()
      .nullable()
      .describe("The key that signed: the sudo key, or a subnet's owner."),
    via: z
      .string()
      .nullable()
      .describe(
        "The Sudo call that dispatched this call, or null for a call made directly.",
      ),
    pallet: z.string(),
    call: z.string(),
    netuid: z.int().min(0).max(65535).nullable(),
    success: z
      .boolean()
      .nullable()
      .describe(
        "Whether the call took effect: for a call made through Sudo, the dispatched call's own result.",
      ),
    args: z
      .unknown()
      .nullable()
      .describe(
        "The call's arguments, decoded; null where the chain core holds none.",
      ),
  })
  .strict();

export const AdminActionsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535).nullable(),
    coverage,
    ...page,
    action_count: z.int().min(0).nullable(),
    actions: z.array(AdminActionSchema).describe("Newest first."),
  })
  .strict()
  .describe(
    "Every AdminUtils call and every Sudo call, the call a Sudo call dispatched unwrapped, optionally for one subnet. Mirrors GET /api/v1/admin-actions.",
  );
