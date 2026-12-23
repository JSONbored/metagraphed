// The emission-recipients store contract -- the native seam
// /subnets/{netuid}/emission-recipients reads through, beside the owner-links
// store it is joined with. A key ABSENT from the env means "no store", which
// the builder renders as the schema-stable decline.
//
// A read holds what the chain paid, not who anybody is: each day's split and
// each UID's part of the miner and validator slots, over every epoch of the
// window. Naming a recipient is src/emission-recipients.ts's job.

export const RECIPIENT_WINDOW_DAYS = { "1d": 1, "7d": 7, "30d": 30 } as const;
export type RecipientWindow = keyof typeof RECIPIENT_WINDOW_DAYS;
export const RECIPIENT_WINDOWS = Object.keys(RECIPIENT_WINDOW_DAYS) as [
  RecipientWindow,
  ...RecipientWindow[],
];
export const DEFAULT_RECIPIENT_WINDOW: RecipientWindow = "7d";

/** Every part, with the part it divides, in the order a slot is drawn: what
 * touches the owner stands together, after the miners nothing else names. */
export const RECIPIENT_PARTS = {
  owner: null,
  validators: null,
  miners: null,
  burned: null,
  recycled: null,
  gamma: null,
  owner_validators: "validators",
  other_validators: "validators",
  validators_not_attributed: "validators",
  treasury: "miners",
  largest_miners: "miners",
  other_miners: "miners",
  same_owner: "miners",
  paid_by_owner: "miners",
  withheld: "miners",
  miners_not_attributed: "miners",
} as const;
export type RecipientPart = keyof typeof RECIPIENT_PARTS;
export const RECIPIENT_PART_IDS = Object.keys(RECIPIENT_PARTS) as [
  RecipientPart,
  ...RecipientPart[],
];

/** The six slots of an emission split, as fractions that sum to one. */
export interface SplitSlots {
  owner: number;
  validators: number;
  miners: number;
  burned: number;
  recycled: number;
  /** Converted into other subnets' gamma. */
  gamma: number;
}

/** One UTC day's epochs. Each slot is summed over them. */
export interface RecipientsDay {
  day: string;
  epochs: number;
  first_block: number;
  last_block: number;
  slots: SplitSlots;
}

/** One account's UID on one day: its part of the day's slot, summed over the
 * day's epochs like the slots. */
export interface RecipientsPaid {
  day: string;
  side: "miner" | "validator";
  uid: number;
  hotkey: string;
  coldkey: string;
  /** Whether the subnet's owner keys held the UID at those epochs. */
  owner_held: boolean;
  part: number;
}

export interface EmissionRecipientsRead {
  registered_at_block: number;
  /** The newest epoch read: its observation's block and time. */
  block_number: number;
  captured_ms: number;
  /** Newest first. */
  days: RecipientsDay[];
  paid: RecipientsPaid[];
  /** The splits in force during the window, newest first. */
  splits: (SplitSlots & { valid_from: number })[];
  /** Alpha emitted a day, by UTC day, newest first. */
  alpha: { day: string; alpha_day: number }[];
  price: {
    block_number: number;
    observed_ms: number;
    alpha_price_tao: number;
    /** Null when the newest index reading is stale or unpriced. */
    tao_usd: number | null;
  } | null;
  /** What the owner's validators keep now, by hotkey. Null fields are not
   * held: a hotkey with no delegate record, or no stake positions. */
  owner_validators: {
    hotkey: string;
    take: number | null;
    own_stake: number | null;
  }[];
}

export interface EmissionRecipientsStore {
  /** Null before the producer has observed the families the read rests on,
   * and for a subnet with no epoch in the window. */
  recipients(
    netuid: number,
    days: number,
  ): Promise<EmissionRecipientsRead | null>;
}

export function selectedEmissionRecipientsStore(
  env: unknown,
): EmissionRecipientsStore | null {
  if (!env || typeof env !== "object" || !("EMISSION_RECIPIENTS_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).EMISSION_RECIPIENTS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).recipients !== "function"
  )
    throw new TypeError("Invalid native emission recipients store");
  return store as EmissionRecipientsStore;
}
