// GET /api/v1/subnets/{netuid}/owner-links: the subnet owner's own keys and
// the accounts one step from the owner account through an event the chain
// recorded (a key swap, or a transfer of TAO or stake to an account that
// participates in the subnet), each cited to that event. Modeled from src/owner-links.ts's
// builder.
//
// `account_count` is NULLABLE for one reason: before the producer has
// observed the families a read rests on the route declines rather than
// answers, and a decline carries an empty list with the count null -- so 0 is
// a MEASURED zero.
import { z } from "zod";
import { OWNER_LINK_RELATIONS } from "../../src/owner-links-store.ts";
import { attributedColdkeySchema } from "../attribution.ts";

const block = z.int().min(0);

export const OwnerLinkHotkeySchema = z
  .object({
    hotkey: z.string(),
    uids: z
      .array(z.int().min(0))
      .describe("The UIDs this hotkey holds on the subnet now; may be empty."),
  })
  .strict()
  .describe("One hotkey on the subnet and the UIDs it holds there now.");

export const OwnerLinkSchema = z
  .object({
    relation: z
      .enum(OWNER_LINK_RELATIONS)
      .describe(
        "`successor`: the owner account swapped to this account. `predecessor`: this account swapped to the owner account. `funded-by-owner`: the owner account sent this account TAO. `stake-from-owner`: the owner account transferred stake to this account, on any subnet.",
      ),
    method: z
      .string()
      .describe(
        "The chain event: ColdkeySwapped, AllBalanceUnstakedAndTransferredToNewColdkey, Transfer or StakeTransferred.",
      ),
    block_number: block.describe(
      "The event's block; for a funding or stake path, its first transfer read.",
    ),
    event_index: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The event's index in its block; null when a funding path's first transfer could not be found in its block.",
      ),
    last_block: block
      .nullable()
      .describe(
        "A funding or stake path's newest transfer read; null for a key swap.",
      ),
    transfers: z
      .int()
      .min(1)
      .nullable()
      .describe(
        "How many transfers the funding or stake path holds; null for a key swap.",
      ),
    amount_rao: z
      .string()
      .regex(/^(0|[1-9][0-9]*)$/)
      .nullable()
      .describe(
        "The funding path's TAO over every transfer read, in rao as decimal text; null for a key swap, for a stake path (whose transfers may be on different subnets), or when a transfer read carried no amount.",
      ),
  })
  .strict()
  .describe("One on-chain event linking an account to the owner account.");

export const OwnerChildKeySchema = z
  .object({
    parent: z.string().describe("The owner hotkey."),
    child: z.string(),
    proportion: z
      .string()
      .regex(/^(0|[1-9][0-9]*)$/)
      .describe(
        "The share of the parent's stake delegated to the child, a u64 proportion (of 2^64 - 1) as decimal text.",
      ),
    since_block: block.describe(
      "The block the current proportion was first observed at.",
    ),
  })
  .strict()
  .describe(
    "A child key of an owner hotkey on the subnet: stake the owner delegated, which says nothing about who operates the child.",
  );

export const OwnerLinksCoverageSchema = z
  .object({
    relations_from: block.nullable(),
    relations_through: block.nullable(),
    relations_derived: z
      .boolean()
      .describe(
        "False while the relation derivation is still filling or retrying, so a key swap may be missing.",
      ),
    stake_transfers_derived: z
      .boolean()
      .describe(
        "False while relations_derived is, or while stake transfers older than the stake relations (migration 0120) are still being derived, so a stake path may be missing.",
      ),
    transfers_from: block
      .nullable()
      .describe(
        "The lowest block whose transfers were read: the account-event floor, or above it while older blocks are still being folded.",
      ),
    transfers_through: block.nullable(),
    transfers_folded: z
      .boolean()
      .describe("False while older blocks' transfers are still being folded."),
  })
  .strict()
  .describe("The block ranges the link reads are complete over.");

// EXTENDED from the shared shape, not re-declared beside it, so a verdict
// above `unresolved` cannot serialise without an evidence object.
const OwnerLinkedAccountSchema = attributedColdkeySchema({
  hotkeys: z.array(OwnerLinkHotkeySchema),
  holds_uid: z.boolean(),
  holds_stake: z
    .boolean()
    .describe("Whether the account holds stake on the subnet now."),
  links: z.array(OwnerLinkSchema).describe("Its links, newest first."),
});

export const SubnetOwnerLinksArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    observed_block: block
      .nullable()
      .describe("The block of the subnets observation the owner was read at."),
    captured_at: z.string().nullable(),
    owner_coldkey: z
      .string()
      .nullable()
      .describe("SubtensorModule.SubnetOwner; null on the decline."),
    owner_hotkey: z
      .string()
      .nullable()
      .describe("SubtensorModule.SubnetOwnerHotkey; null on the decline."),
    owner_hotkeys: z
      .array(OwnerLinkHotkeySchema)
      .describe(
        "SubnetOwnerHotkey and every hotkey registered on the subnet under the owner account.",
      ),
    account_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Every linked account, past the returned cap of 500. Null until the producer has observed the families the read rests on.",
      ),
    accounts: z
      .array(OwnerLinkedAccountSchema)
      .describe(
        "The accounts one step from the owner account, the newest link first, each `affiliated` with an evidence entry per link. An account not listed is unresolved, which is not a finding.",
      ),
    owner_child_keys: z
      .array(OwnerChildKeySchema)
      .nullable()
      .describe(
        "The owner hotkeys' current child keys on the subnet; null before the child-key family is observed.",
      ),
    coverage: OwnerLinksCoverageSchema.nullable(),
    transfers_capped: z
      .boolean()
      .nullable()
      .describe(
        "True when the owner account's newest 5,000 transfer spans were all read, so older funding paths were not.",
      ),
    stake_transfers_capped: z
      .boolean()
      .nullable()
      .describe(
        "True when the owner account's newest 5,000 stake transfers were all read, so older stake paths were not.",
      ),
    cannot_see: z
      .array(z.string())
      .describe("What the reads behind this route do not reach."),
  })
  .strict()
  .describe(
    "A subnet owner's keys and the accounts one on-chain step from the owner account, each cited to its event.",
  );
