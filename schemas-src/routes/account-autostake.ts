// GET /api/v1/accounts/{ss58}/autostake: where one account's mining incentive
// is staked as it is paid, the coldkeys that autostake into it, and its
// AutoStakeAdded events. Modeled from src/account-autostake.ts's builder.
//
// The counts are NULLABLE for one reason: before the producer has read the
// autostake maps the route declines rather than answers, and a decline
// carries empty lists with the counts null -- so 0 is a MEASURED zero.
import { z } from "zod";
import { AccountEventSchema } from "./subnet-events.ts";

export const AutostakeDestinationSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    hotkey: z
      .string()
      .describe(
        "The hotkey the account's mining incentive on this subnet is staked to as it is paid (SubtensorModule.AutoStakeDestination).",
      ),
  })
  .strict()
  .describe(
    "One subnet's autostake destination, set by the account as a coldkey.",
  );

export const AutostakeIncomingSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    coldkeys: z
      .array(z.string())
      .describe(
        "The coldkeys autostaking to this account as a hotkey on this subnet, as the chain lists them (SubtensorModule.AutoStakeDestinationColdkeys), at most 1,000.",
      ),
    coldkey_count: z
      .int()
      .min(1)
      .describe("Every coldkey the chain lists, past the returned cap."),
  })
  .strict()
  .describe(
    "The coldkeys autostaking into the account, as a hotkey, on one subnet.",
  );

export const AutostakeHistorySchema = z
  .object({
    events: z
      .array(AccountEventSchema)
      .describe(
        "This account's newest AutoStakeAdded events, newest first, at most 100 -- a card, not a second paged feed (/accounts/{ss58}/events remains the paged surface).",
      ),
    event_count: z
      .int()
      .min(0)
      .describe(
        "`events.length` -- the returned page, capped at 100, not a lifetime total.",
      ),
    covered_since: z
      .string()
      .nullable()
      .describe(
        "The event store's own coverage floor: events before this instant are not visible to this card. Null when the floor could not be read.",
      ),
  })
  .strict()
  .describe(
    "The autostake payouts this account was party to, from the ingested event stream.",
  );

export const AccountAutostakeArtifactSchema = z
  .object({
    schema_version: z.int(),
    ss58: z.string(),
    observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The block the producer last read both autostake maps whole at. Null until it has.",
      ),
    destination_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The subnets the account set a destination on. Null until the producer has read the autostake maps.",
      ),
    destinations: z.array(AutostakeDestinationSchema),
    incoming_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The subnets on which some coldkey autostakes to the account as a hotkey. Null until the producer has read the autostake maps.",
      ),
    incoming: z.array(AutostakeIncomingSchema),
    history: AutostakeHistorySchema.nullable().describe(
      "Null when the event store is unbound or its read failed; an empty list over covered_since is a measurement.",
    ),
  })
  .strict()
  .describe(
    "One account's autostake: the destination hotkey per subnet it set as a coldkey, the coldkeys that autostake into it as a hotkey, and its newest AutoStakeAdded events. Mirrors GET /api/v1/accounts/{ss58}/autostake.",
  );
export type AccountAutostakeArtifact = z.infer<
  typeof AccountAutostakeArtifactSchema
>;
