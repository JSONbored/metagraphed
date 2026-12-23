// GET /api/v1/subnets/{netuid}/ownership-history (types-epic B batch 2,
// #8056). Live chain_events-tier decode -- no static file. Modeled from
// src/subnet-ownership-history.ts's buildSubnetOwnershipHistory(),
// cross-checked against the hand-edited SubnetOwnershipHistoryArtifact/
// SubnetOwnershipChange components it replaces. No query params (verified:
// the DATA_API route reads only the netuid path segment).
import { z } from "zod";
import { EventStreamDegradedSchema } from "./event-stream-honesty.ts";

const block = z.int().min(0);

const SubnetOpeningRequestSchema = z
  .object({
    block_number: block,
    extrinsic_index: z.int().min(0),
    event_index: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The NetworkRegistrationQueued event for a registration that waited for a free netuid; null for one applied by its own extrinsic.",
      ),
    signer: z
      .string()
      .nullable()
      .describe(
        "The account that signed the extrinsic. For a multisig it is one approver and for a proxy the delegate, not the registrant.",
      ),
    via: z
      .array(z.string())
      .describe(
        "The wrapping calls, outermost first; empty for a direct call.",
      ),
    effective_coldkey: z
      .string()
      .nullable()
      .describe(
        "The account the registration call ran as; null when it could not be read.",
      ),
  })
  .strict();

const SubnetOpeningSchema = z
  .object({
    registered_at_block: block,
    block_hash: z.string().nullable(),
    observed_at: z.iso.datetime().nullable(),
    owner_coldkey: z.string(),
    owner_hotkey: z.string().nullable(),
    status: z
      .enum(["confirmed", "unresolved", "not-held"])
      .describe(
        "`confirmed`: the account the registration call ran as is the first owner the chain state held for the registration. `unresolved`: the registration's event is held but that account could not be read or does not agree; `reason` says which. `not-held`: no NetworkAdded event is held for it.",
      ),
    reason: z.string().nullable(),
    added_event_index: z
      .int()
      .min(0)
      .nullable()
      .describe("The NetworkAdded event at registered_at_block."),
    request: SubnetOpeningRequestSchema.nullable(),
  })
  .strict()
  .describe(
    "The owner one registration opened with. It is not a change of owner.",
  );

// objectItems-equivalent looseness: no field required at the item level,
// matching the hand-written original exactly.
const SubnetOwnershipChangeSchema = z
  .object({
    netuid: z.int().min(0).max(65535).nullable().optional(),
    old_coldkey: z.string().nullable().optional(),
    new_coldkey: z.string().nullable().optional(),
    block_number: z.int().nullable().optional(),
    observed_at: z.iso.datetime().nullable().optional(),
    // Which store established this transfer (#9312). "chain-event" records are
    // decoded from the SubnetOwnerChanged stream and carry the block that
    // emitted them; "owner-observation" records are inferred from two
    // consecutive owner captures, so `observed_at` is when the change was
    // NOTICED and `block_number` is null, unless the subnet-history walk
    // recorded the change, whose blocks are exact; "registration" records are
    // the owner a re-registration of the netuid installed, at the
    // registration's block, which no SubnetOwnerChanged event describes. A
    // caller that cannot tell them apart would read a capture lag as a
    // transfer time.
    source: z
      .enum([
        "chain-event",
        "owner-observation",
        "registration",
        "coldkey-swap",
      ])
      .nullable()
      .optional(),
    event_method: z.string().nullable().optional(),
    event_index: z.int().min(0).nullable().optional(),
    extrinsic_index: z
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe(
        "The extrinsic that emitted the matched event; null when the runtime emitted it outside any extrinsic.",
      ),
  })
  .strict();

// Real finding (bucket b): the hand-written schema left event_pallet/
// event_method out of its required set even though
// buildSubnetOwnershipHistory() (src/subnet-ownership-history.ts) always
// sets both unconditionally -- both are module constants (EVENT_PALLET,
// OWNERSHIP_CHANGE_EVENT_METHOD), never input-dependent. Modeled here as
// required, matching real behavior.
export const SubnetOwnershipHistoryArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    event_pallet: z
      .string()
      .describe(
        "The chain_events pallet the authoritative records are decoded from.",
      ),
    event_method: z
      .string()
      .describe(
        "The chain_events method the authoritative records are decoded from.",
      ),
    count: z.int().min(0),
    ownership_changes: z
      .array(SubnetOwnershipChangeSchema)
      .describe(
        "Each record carries a source: chain-event (SubnetOwnerChanged), coldkey-swap (ColdkeySwapped matched on both keys within one registration), owner-observation (inferred from two consecutive owner captures, so observed_at is when the change was NOTICED and block_number is null, unless the subnet-history walk recorded it at its exact block) or registration (the owner a re-registration of the netuid installed, at the registration's block; no SubnetOwnerChanged event describes it).",
      ),
    // How far the owner-observation source covers this subnet at all (#9312),
    // ISO-8601. Optional because the DATA_API tier does not read that source;
    // null when it was read and holds nothing for this netuid. It is what makes
    // "watched, never changed hands" distinguishable from "not watched since",
    // which an empty ownership_changes array on its own cannot say.
    observed_through: z.iso
      .datetime()
      .nullable()
      .optional()
      .describe(
        "The newest owner observation for this subnet, ISO-8601 -- how far the observation source covers it at all, so watched-but-never-changed-hands is distinguishable from not-watched-since. Null when no observations were read.",
      ),
    registrations: z
      .array(SubnetOpeningSchema)
      .nullable()
      .optional()
      .describe(
        "Every registration of the netuid, oldest first, with the owner it opened with and the finalized evidence for it. An empty ownership_changes with a registration here is a subnet whose owner has not changed. Null when the openings could not be read.",
      ),
    degraded: EventStreamDegradedSchema.nullable()
      .optional()
      .describe(
        "Present ONLY when the tier could not answer. All three surfaces publish the SAME marked empty for this route (#11423); an empty result WITHOUT it is a measurement.",
      ),
  })
  .strict()
  .describe(
    "One subnet’s owner changes from registrations, transfers and observed changes of keys. Mirrors GET /api/v1/subnets/{netuid}/ownership-history.",
  );
export type SubnetOwnershipHistoryArtifact = z.infer<
  typeof SubnetOwnershipHistoryArtifactSchema
>;
