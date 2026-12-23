// Where one subnet's emission goes: from the split's slots down to the
// accounts paid from them, over the epochs of a window. REST, GraphQL and MCP
// share this one builder, and the subnet page draws it.
//
// EVERY UID'S PAY IS COUNTED ONCE. The parts under a slot sum to the slot, and
// a part of it no registered account was paid is `not_attributed`: it is never
// spread over the others.
//
// WHAT NAMES A PART, IN THE ORDER A UID IS TESTED:
//
//   withheld        the owner's keys hold the UID. The runtime burns or
//                   recycles its miner incentive (src/burn-uids.ts)
//   treasury        a reviewed record names the hotkey as a recipient of the
//                   subnet's published policy (src/treasury-reviewed-sources.ts).
//                   The chain does not label a treasury, so nothing else does
//   same_owner      a coldkey swap links the account to the owner's
//   paid_by_owner   the owner's account sent the account TAO or stake directly
//   largest, other  every other miner, the three best paid named
//
// A TRANSFER PROVES ONLY ITSELF. `paid_by_owner` says what was observed and
// carries the transfers. It never follows a second hop, and an owner's
// account that pays many accounts around the same time groups nobody: the
// attribution method's own bar for a hub (FUNDING_HUB_RECIPIENTS in 30 days).
// Such a miner stays among the others, and the answer counts how many did.
//
// VALIDATOR PAY IS MOSTLY ITS STAKERS'. What an owner's validators were paid
// is divided by the take and stake held now into what they keep and what
// their other stakers receive.
import type { z } from "zod";
import type { SubnetEmissionRecipientsArtifactSchema } from "../schemas-src/routes/subnet-emission-recipients.ts";
import { FUNDING_HUB_RECIPIENTS } from "./chain-core-account-funding.ts";
import {
  DEFAULT_RECIPIENT_WINDOW,
  RECIPIENT_PART_IDS,
  RECIPIENT_PARTS,
  RECIPIENT_WINDOW_DAYS,
  selectedEmissionRecipientsStore,
  type EmissionRecipientsRead,
  type RecipientPart,
  type RecipientWindow,
  type RecipientsPaid,
  type SplitSlots,
} from "./emission-recipients-store.ts";
import { round9 } from "./lib/rao.ts";
import { loadSubnetOwnerLinks, ownerLinkSourceUrl } from "./owner-links.ts";
import type {
  OwnerLinkedAccount,
  OwnerLinkEvent,
  OwnerLinksRead,
} from "./owner-links-store.ts";
import {
  REVIEWED_TREASURY_SOURCES,
  type ReviewedTreasurySource,
} from "./treasury-reviewed-sources.ts";

/** The independent miners named one by one. */
const LARGEST = 3;
/** The most accounts listed under one part. */
const ACCOUNT_CAP = 20;
/** Parts whose accounts are listed. */
const LISTED = new Set<RecipientPart>([
  "owner_validators",
  "treasury",
  "same_owner",
  "paid_by_owner",
  "largest_miners",
  "withheld",
]);

/** What of a slot can be left by adding floats up, not by an unpaid part. */
const ROUNDING = 1e-9;

type EmissionRecipients = z.infer<
  typeof SubnetEmissionRecipientsArtifactSchema
>;

type Relation = "same_owner" | "paid_by_owner";
interface Link {
  relation: Relation;
  events: OwnerLinkEvent[];
}

const isSwap = (event: OwnerLinkEvent) =>
  event.relation === "successor" || event.relation === "predecessor";

/** Which linked accounts are grouped, and how many the owner paid too many
 * others beside to group. */
function groupLinks(accounts: readonly OwnerLinkedAccount[]) {
  const links = new Map<string, Link>();
  const ungrouped = new Set<string>();
  for (const account of accounts) {
    const swaps = account.links.filter(isSwap);
    if (swaps.length > 0)
      links.set(account.coldkey, { relation: "same_owner", events: swaps });
    else if ((account.payees ?? 0) >= FUNDING_HUB_RECIPIENTS)
      ungrouped.add(account.coldkey);
    else
      links.set(account.coldkey, {
        relation: "paid_by_owner",
        events: account.links,
      });
  }
  return { links, ungrouped };
}

/** The reviewed record of this registration, and the hotkeys it names. */
function treasuryOf(
  netuid: number,
  registeredAt: number,
  sources: readonly ReviewedTreasurySource[],
) {
  const records = sources.filter(
    (source) =>
      source.netuid === netuid && source.registered_at_block === registeredAt,
  );
  return {
    label: records[0]?.source_label ?? (records.length > 0 ? "treasury" : null),
    hotkeys: new Set(
      records.flatMap((source) => [
        ...(source.recipients ?? []).map((recipient) => recipient.hotkey),
        ...(source.treasury_address === null ? [] : [source.treasury_address]),
      ]),
    ),
  };
}

type Account = {
  coldkey: string;
  part: RecipientPart;
  amount: number;
  uids: Set<number>;
  hotkeys: Set<string>;
};

/** The day's amounts by part, before they are divided by the day's epochs. */
type Amounts = Partial<Record<RecipientPart, number>>;

const add = (amounts: Amounts, part: RecipientPart, amount: number) => {
  amounts[part] = (amounts[part] ?? 0) + amount;
};

const linkOf = (event: OwnerLinkEvent) => ({
  relation: event.relation,
  method: event.method,
  block_number: event.block_number,
  event_index: event.event_index,
  last_block: event.last_block,
  transfers: event.transfers,
  amount_rao: event.amount_rao,
  source_url: ownerLinkSourceUrl(event),
  observed_at:
    event.produced_ms === null
      ? null
      : new Date(event.produced_ms).toISOString(),
});

/** What the owner's validators keep of what they were paid, by the take and
 * stake held now; null where one of them has neither on record. */
function ownerValidatorSplit(
  paid: readonly RecipientsPaid[],
  read: EmissionRecipientsRead,
  weight: (row: RecipientsPaid) => number,
) {
  const keeps = new Map(read.owner_validators.map((row) => [row.hotkey, row]));
  let take = 0;
  let own_stake = 0;
  let stakers = 0;
  for (const row of paid) {
    const kept = keeps.get(row.hotkey);
    if (kept?.take == null || kept.own_stake === null) return null;
    const amount = weight(row);
    const staked = amount * (1 - kept.take);
    take += amount * kept.take;
    own_stake += staked * kept.own_stake;
    stakers += staked * (1 - kept.own_stake);
  }
  return paid.length === 0
    ? null
    : {
        take: round9(take),
        own_stake: round9(own_stake),
        stakers: round9(stakers),
      };
}

const slotRow = (slots: SplitSlots) => ({
  owner: round9(slots.owner),
  validators: round9(slots.validators),
  miners: round9(slots.miners),
  burned: round9(slots.burned),
  recycled: round9(slots.recycled),
  gamma: round9(slots.gamma),
});

export function buildEmissionRecipients(
  netuid: number,
  window: RecipientWindow,
  read: EmissionRecipientsRead | null,
  owner: OwnerLinksRead | null,
  sources: readonly ReviewedTreasurySource[] = REVIEWED_TREASURY_SOURCES,
): EmissionRecipients {
  const shell = {
    schema_version: 1,
    netuid,
    window,
    window_days: RECIPIENT_WINDOW_DAYS[window],
  };
  if (read === null)
    return {
      ...shell,
      observed_block: null,
      captured_at: null,
      epochs: null,
      owner_coldkey: null,
      treasury_label: null,
      owner_links_read: false,
      miners_paid: null,
      paid_beside_many: null,
      alpha_day: null,
      price: null,
      splits: [],
      parts: [],
      accounts: [],
      owner_validator_split: null,
      points: [],
    };

  const { links, ungrouped } = groupLinks(owner?.accounts ?? []);
  const treasury = treasuryOf(netuid, read.registered_at_block, sources);
  const partOf = (row: RecipientsPaid): RecipientPart => {
    if (row.side === "validator")
      return row.owner_held ? "owner_validators" : "other_validators";
    if (row.owner_held) return "withheld";
    if (treasury.hotkeys.has(row.hotkey)) return "treasury";
    return links.get(row.coldkey)?.relation ?? "other_miners";
  };

  // Alpha emitted a day changes at a halving; a day without its own record
  // takes the last one before it.
  const alphaOn = (day: string) =>
    read.alpha.find((row) => row.day <= day)?.alpha_day ?? null;
  const epochs = read.days.reduce((sum, day) => sum + day.epochs, 0);
  const daily = read.days.map((day) => ({ ...day, alpha: alphaOn(day.day) }));
  const priced = daily.every((day) => day.alpha !== null);
  // The mean day: each epoch weighs what a day at its rate emits, so shares
  // and alpha are of one whole. Without every rate, each epoch weighs one.
  const weightOf = new Map(
    daily.map((day) => [day.day, priced ? day.alpha! : 1]),
  );
  const whole = daily.reduce(
    (sum, day) => sum + day.epochs * weightOf.get(day.day)!,
    0,
  );
  const weight = (row: RecipientsPaid) =>
    (row.part * weightOf.get(row.day)!) / whole;

  const totals: Amounts = {};
  const byDay = new Map<string, Amounts>();
  for (const day of daily) {
    const amounts: Amounts = {};
    for (const [slot, amount] of Object.entries(day.slots) as [
      keyof SplitSlots,
      number,
    ][]) {
      add(amounts, slot, amount);
      add(totals, slot, (amount * weightOf.get(day.day)!) / whole);
    }
    byDay.set(day.day, amounts);
  }
  const accounts = new Map<string, Account>();
  const miners = new Set<string>();
  for (const row of read.paid) {
    const part = partOf(row);
    add(byDay.get(row.day)!, part, row.part);
    const key = `${part}:${row.coldkey}`;
    const account = accounts.get(key) ?? {
      coldkey: row.coldkey,
      part,
      amount: 0,
      uids: new Set<number>(),
      hotkeys: new Set<string>(),
    };
    account.amount += weight(row);
    account.uids.add(row.uid);
    account.hotkeys.add(row.hotkey);
    accounts.set(key, account);
    if (row.side === "miner" && !row.owner_held) miners.add(row.coldkey);
  }

  const ranked = [...accounts.values()].sort(
    (a, b) => b.amount - a.amount || (a.coldkey < b.coldkey ? -1 : 1),
  );
  // The three best paid of the miners nothing above names.
  for (const account of ranked
    .filter(({ part }) => part === "other_miners")
    .slice(0, LARGEST))
    account.part = "largest_miners";
  for (const account of ranked) add(totals, account.part, account.amount);

  /** What of a slot no part of it explains. */
  const unattributed = (amounts: Amounts, slot: "miners" | "validators") => {
    let rest = amounts[slot]!;
    for (const [part, of] of Object.entries(RECIPIENT_PARTS))
      if (of === slot) rest -= amounts[part as RecipientPart] ?? 0;
    return rest > ROUNDING * amounts[slot]! ? rest : 0;
  };
  for (const amounts of [totals, ...byDay.values()])
    for (const slot of ["miners", "validators"] as const)
      amounts[`${slot}_not_attributed`] = unattributed(amounts, slot);

  const alphaDay = priced ? whole / epochs : null;
  const alphaOf = (share: number) =>
    alphaDay === null ? null : round9(share * alphaDay);
  const listed = new Map<RecipientPart, number>();
  return {
    ...shell,
    observed_block: read.block_number,
    captured_at: new Date(read.captured_ms).toISOString(),
    epochs: {
      count: epochs,
      first_block: Math.min(...read.days.map((day) => day.first_block)),
      last_block: Math.max(...read.days.map((day) => day.last_block)),
    },
    owner_coldkey: owner?.owner_coldkey ?? null,
    treasury_label: treasury.label,
    owner_links_read: owner !== null,
    miners_paid: miners.size,
    paid_beside_many: [...miners].filter((coldkey) => ungrouped.has(coldkey))
      .length,
    alpha_day: alphaDay === null ? null : round9(alphaDay),
    price: read.price && {
      block_number: read.price.block_number,
      observed_at: new Date(read.price.observed_ms).toISOString(),
      alpha_price_tao: read.price.alpha_price_tao,
      tao_usd: read.price.tao_usd,
    },
    splits: read.splits.map((split) => ({
      valid_from: split.valid_from,
      ...slotRow(split),
    })),
    parts: RECIPIENT_PART_IDS.map((part) => ({
      part,
      of: RECIPIENT_PARTS[part],
      share: round9(totals[part] ?? 0),
      alpha_day: alphaOf(totals[part] ?? 0),
    })),
    accounts: ranked
      .filter(({ part }) => {
        const count = (listed.get(part) ?? 0) + 1;
        listed.set(part, count);
        return LISTED.has(part) && count <= ACCOUNT_CAP;
      })
      .map((account) => ({
        part: account.part,
        coldkey: account.coldkey,
        uids: [...account.uids].sort((a, b) => a - b),
        hotkeys: [...account.hotkeys].sort(),
        share: round9(account.amount),
        alpha_day: alphaOf(account.amount),
        links: (account.part === "same_owner" ||
        account.part === "paid_by_owner"
          ? links.get(account.coldkey)!.events
          : []
        ).map(linkOf),
      })),
    owner_validator_split: ownerValidatorSplit(
      read.paid.filter((row) => row.owner_held && row.side === "validator"),
      read,
      weight,
    ),
    points: daily.map((day) => {
      const amounts = byDay.get(day.day)!;
      return {
        day: day.day,
        epochs: day.epochs,
        alpha_day: day.alpha === null ? null : round9(day.alpha),
        parts: RECIPIENT_PART_IDS.filter(
          (part) => part !== "largest_miners",
        ).map((part) => ({
          part,
          share: round9((amounts[part] ?? 0) / day.epochs),
        })),
      };
    }),
  };
}

/** The one read REST, GraphQL and MCP share. */
export async function emissionRecipients(
  env: unknown,
  netuid: number,
  window: RecipientWindow | null | undefined,
) {
  const label = window ?? DEFAULT_RECIPIENT_WINDOW;
  const store = selectedEmissionRecipientsStore(env);
  const [read, owner] = await Promise.all([
    store
      ? store
          .recipients(netuid, RECIPIENT_WINDOW_DAYS[label])
          .catch((error: unknown) => {
            console.error("Emission recipients read failed", error);
            return null;
          })
      : null,
    store ? loadSubnetOwnerLinks(env, netuid) : null,
  ]);
  return {
    data: buildEmissionRecipients(netuid, label, read, owner),
    available: read !== null,
  };
}
