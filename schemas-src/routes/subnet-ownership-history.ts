// GET /api/v1/subnets/{netuid}/ownership-history (types-epic B batch 2,
// #8056). Live chain_events-tier decode -- no static file. Modeled from
// src/subnet-ownership-history.ts's buildSubnetOwnershipHistory(),
// cross-checked against the hand-edited SubnetOwnershipHistoryArtifact/
// SubnetOwnershipChange components it replaces. No query params (verified:
// the DATA_API route reads only the netuid path segment).
import { z } from "zod";
import { EventStreamDegradedSchema } from "./event-stream-honesty.ts";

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
