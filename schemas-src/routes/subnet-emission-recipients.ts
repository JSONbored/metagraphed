// GET /api/v1/subnets/{netuid}/emission-recipients: where the subnet's
// emission goes, from the split's slots down to the accounts paid from them.
// Modeled from src/emission-recipients.ts's builder.
//
// The words here are the public claim, so they follow the attribution method:
// a treasury only where a reviewed record names one, an owner relation only
// as the event that was observed, and what nobody was seen to be paid as
// `not_attributed`.
import { z } from "zod";
import {
  RECIPIENT_PART_IDS,
  RECIPIENT_WINDOWS,
} from "../../src/emission-recipients-store.ts";
import { OwnerLinkSchema } from "./subnet-owner-links.ts";

const block = z.int().min(0);
const share = (what: string) =>
  z.number().min(0).describe(`${what} A fraction of the whole emission.`);
const alphaDay = z
  .number()
  .min(0)
  .nullable()
  .describe(
    "Mean alpha a day over the window. Null when the subnet's emission rate is not recorded.",
  );

const partSchema = z
  .enum(RECIPIENT_PART_IDS)
  .describe(
    "The slots are `owner`, `validators`, `miners`, `burned`, `recycled` and `gamma` (converted into other subnets' gamma). `owner_validators` is what validators the owner's keys hold were paid with their stakers. `treasury` is miner pay to a hotkey that a reviewed record of the subnet's published policy names. `same_owner` is an account linked to the owner's by a coldkey swap. `paid_by_owner` is an account the owner's account sent TAO or stake directly; a transfer proves only itself and can be an ordinary payment. `largest_miners` are the three best paid other miners and `other_miners` the rest. `withheld` is miner incentive on UIDs the owner's keys hold, which the runtime burns or recycles. The `not_attributed` parts are what no registered account was seen to be paid.",
  );

export const RecipientSplitSchema = z
  .object({
    valid_from: block.describe("The first block the split held from."),
    owner: share("The owner's slot."),
    validators: share("The validators' slot."),
    miners: share("The miners' slot."),
    burned: share("The burn slot."),
    recycled: share("The recycle slot."),
    gamma: share("The part converted into other subnets' gamma."),
  })
  .strict()
  .describe("One split the subnet declared on chain. Its slots sum to one.");

export const RecipientShareSchema = z
  .object({
    part: partSchema,
    of: z
      .enum(["miners", "validators"])
      .nullable()
      .describe("The slot this part divides; null for a slot itself."),
    share: share("The part's mean share over the window."),
    alpha_day: alphaDay,
  })
  .strict()
  .describe(
    "One part of the emission. The slots sum to one, and the parts of a slot sum to it.",
  );

export const RecipientOwnerLinkSchema = OwnerLinkSchema.extend({
  source_url: z
    .string()
    .describe(
      "The explorer page of the event, or of its block when the event was not found in it.",
    ),
  observed_at: z
    .string()
    .nullable()
    .describe("The time of the event's block; null when it is not held."),
})
  .strict()
  .describe(
    "One on-chain event between the owner's account and this one, directly. No path through a third account is read.",
  );

export const RecipientAccountSchema = z
  .object({
    part: partSchema,
    coldkey: z.string(),
    uids: z
      .array(z.int().min(0))
      .describe("The UIDs it was paid at in the window."),
    hotkeys: z.array(z.string()),
    share: share("The account's mean share over the window."),
    alpha_day: alphaDay,
    links: z
      .array(RecipientOwnerLinkSchema)
      .describe(
        "For `same_owner` and `paid_by_owner`, the events observed, newest first. Empty for every other part.",
      ),
  })
  .strict()
  .describe("One account paid under a named part.");

export const RecipientPriceSchema = z
  .object({
    block_number: block,
    observed_at: z.string(),
    alpha_price_tao: z
      .number()
      .min(0)
      .describe("The alpha pool's spot price in TAO."),
    tao_usd: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "USD per TAO; null when the newest index reading is more than two hours older than the pool's, or has no quorum.",
      ),
  })
  .strict()
  .describe("The newest prices, to value an amount of alpha now.");

export const OwnerValidatorSplitSchema = z
  .object({
    take: share("Paid to the owner's validators as their take."),
    own_stake: share("Paid to the owner's own stake behind them."),
    stakers: share("Paid to everybody else staked behind them."),
  })
  .strict()
  .describe(
    "How `owner_validators` divides, by each validator's take and stake now.",
  );

export const RecipientPointPartSchema = z
  .object({ part: partSchema, share: share("The part's share that day.") })
  .strict();

export const RecipientPointSchema = z
  .object({
    day: z.string(),
    epochs: z.int().min(1).describe("Epochs read on this UTC day."),
    alpha_day: alphaDay,
    parts: z.array(RecipientPointPartSchema),
  })
  .strict()
  .describe(
    "One UTC day. `largest_miners` is not in it: `other_miners` holds every miner no other part names.",
  );

export const RecipientEpochsSchema = z
  .object({
    count: z.int().min(1),
    first_block: block,
    last_block: block,
  })
  .strict()
  .describe(
    "The epochs every share is a mean of. An epoch from an earlier registration, or from before the subnet's split was first captured, is not read.",
  );

export const SubnetEmissionRecipientsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    window: z.enum(RECIPIENT_WINDOWS),
    window_days: z.int().positive(),
    observed_block: block
      .nullable()
      .describe(
        "The block the newest epoch was read at. Null when no epoch could be read.",
      ),
    captured_at: z.string().nullable(),
    epochs: RecipientEpochsSchema.nullable(),
    owner_coldkey: z.string().nullable(),
    treasury_label: z
      .string()
      .nullable()
      .describe(
        "The word the subnet's own source uses for the recipient its published policy names, or `treasury` where the reviewed record holds none. Null without a reviewed record for this registration, even while no miner pay reaches it.",
      ),
    owner_links_read: z
      .boolean()
      .describe(
        "False when the owner's links could not be read, so `same_owner` and `paid_by_owner` miners are among the others.",
      ),
    miners_paid: z
      .int()
      .min(0)
      .nullable()
      .describe("Accounts paid miner incentive, the owner's excluded."),
    paid_beside_many: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Miners the owner's account paid directly in a period of 30 days in which it paid 25 accounts or more. Such a transfer says nothing about one of them, so they are counted among the other miners.",
      ),
    alpha_day: alphaDay,
    price: RecipientPriceSchema.nullable(),
    splits: z
      .array(RecipientSplitSchema)
      .describe(
        "The splits in force during the epochs read, newest first. The first is in force now.",
      ),
    parts: z.array(RecipientShareSchema),
    accounts: z
      .array(RecipientAccountSchema)
      .describe(
        "The accounts under each named part, best paid first, at most 20 a part.",
      ),
    owner_validator_split: OwnerValidatorSplitSchema.nullable().describe(
      "Null when the owner's keys hold no paid validator, or when one's take or stake is not recorded.",
    ),
    points: z.array(RecipientPointSchema).describe("Newest day first."),
  })
  .strict()
  .describe(
    "Where one subnet's emission goes over a window: the split's slots, and the parts of the miner and validator slots by who was paid. Every UID's pay is counted once.",
  );
