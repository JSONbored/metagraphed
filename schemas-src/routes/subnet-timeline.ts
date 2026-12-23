// GET /api/v1/subnets/{netuid}/timeline: one netuid's whole record, oldest
// first. Modeled from src/subnet-timeline.ts's builder.
//
// `entry_count` is NULLABLE for one reason: before the producer has observed
// the subnets family the route declines rather than answers, and a decline
// carries an empty list with the count null -- so 0 is a MEASURED zero.
import { z } from "zod";
import {
  TIMELINE_CAUSES,
  TIMELINE_IDENTITY_FIELDS,
  TIMELINE_KINDS,
} from "../../src/subnet-timeline.ts";

const block = z.int().min(0);

export const SubnetTimelineChangeSchema = z
  .object({
    field: z.enum(TIMELINE_IDENTITY_FIELDS),
    from: z.string().nullable(),
    to: z.string().nullable(),
  })
  .strict()
  .describe("One identity field's value before and after the change.");

export const SubnetTimelineEntrySchema = z
  .object({
    kind: z
      .enum(TIMELINE_KINDS)
      .describe(
        "`registered`: the netuid was registered (NetworkRegisteredAt). `deregistered`: that registration ended. `owner_changed`: the owner coldkey or hotkey changed. `token_changed`: the token symbol changed. `identity_changed`: the identity's fields changed, listed in `changes`.",
      ),
    first_observed_block: block
      .optional()
      .describe("The state pass that first observed a confirmed change."),
    event_method: z.string().optional(),
    event_index: z.int().min(0).optional(),
    extrinsic_index: z
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe(
        "The extrinsic that emitted the matched event; null when the runtime emitted it outside any extrinsic.",
      ),
    block_number: block.describe(
      "The entry's block: where a registration began, a matching finalized event, or where the state row began or ended.",
    ),
    observed_at: z.iso
      .datetime()
      .nullable()
      .describe("The block's time; null when no time for it is held."),
    block_exact: z
      .boolean()
      .describe(
        "True when the block is the change's own: a registration, a registration pruned by the next, a change the history walk recorded, or a uniquely matched finalized event. False when it is the state lane pass that first saw the change, which the change precedes.",
      ),
    predates_capture: z
      .boolean()
      .describe(
        "True when the entry lies before complete_from, so the record before it is not held.",
      ),
    registered_at_block: block
      .nullable()
      .describe(
        "The block the registration the entry belongs to began at; null for an identity change while the netuid was not registered. It differs from NetworkRegisteredAt where a runtime upgrade rewrote that value under a living subnet, which is no registration.",
      ),
    cause: z
      .enum(TIMELINE_CAUSES)
      .nullable()
      .describe(
        "What made an owner or token change; null for every other kind. `registration`: a new registration of the netuid. Within one registration, the matched event: `coldkey-swap` (ColdkeySwapped: the owner account moved to a new coldkey), `owner-hotkey-set` (SubnetOwnerHotkeySet with the owner unchanged), `owner-reassigned` (SubnetOwnerChanged: the runtime gave the subnet another owner) or `symbol-updated` (SymbolUpdated). `unmatched`: the state changed and no single matching event was found. None of them says why, or that anything was sold.",
      ),
    owner_coldkey: z
      .string()
      .nullable()
      .describe("The owner coldkey (SubnetOwner) the entry leaves in place."),
    owner_hotkey: z
      .string()
      .nullable()
      .describe(
        "The owner hotkey (SubnetOwnerHotkey); null before that storage item existed.",
      ),
    previous_owner_coldkey: z.string().nullable(),
    previous_owner_hotkey: z.string().nullable(),
    token_symbol: z.string().nullable(),
    previous_token_symbol: z.string().nullable(),
    changes: z
      .array(SubnetTimelineChangeSchema)
      .describe(
        "An identity change's fields, each from and to; empty for every other kind.",
      ),
  })
  .strict()
  .describe(
    "One registration, deregistration, owner, token or identity change.",
  );

export const SubnetTimelineArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    observed_block: block
      .nullable()
      .describe("The newest block the subnets family was observed at."),
    captured_at: z.iso.datetime().nullable(),
    complete_from: block
      .nullable()
      .describe(
        "The first block the record is whole from: the history walk's first block once a walk has landed, else the first block the state lanes hold for the netuid.",
      ),
    exact_from: block
      .nullable()
      .describe(
        "The first block from which the walk read its change blocks from the chain's events, so a change undone within the walk's sampling interval is still listed; null when none are.",
      ),
    walked: z
      .boolean()
      .nullable()
      .describe(
        "Whether the subnet-history walk has landed for the netuid; null on the decline.",
      ),
    entry_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Every entry, past the returned cap of 2,000. Null until the producer has observed the subnets family.",
      ),
    entries: z
      .array(SubnetTimelineEntrySchema)
      .describe("Oldest first; at one block a deregistration comes first."),
  })
  .strict()
  .describe(
    "One netuid's registrations, deregistrations, owner, token and identity changes since genesis, oldest first. Mirrors GET /api/v1/subnets/{netuid}/timeline.",
  );
