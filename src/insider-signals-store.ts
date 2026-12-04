// The insider-signals store contract -- the native seam
// /subnets/{netuid}/insider-signals reads through, beside the owner-links
// store it is joined with. Same shape discipline as selectedOwnerLinksStore:
// a key ABSENT from the env means "no store", which the builder renders as
// the schema-stable decline; a key present with the wrong shape is a
// configuration error worth throwing on.
//
// A read holds the subnet's measured inputs, not a judgement: each day's
// last epoch (who held a permit, stake, dividends and incentive at which
// UID), the weights set now, the coldkeys that registered recently, and the
// first account each of those coldkeys received TAO from. Which of them are
// the owner's is the owner-links read's answer, joined in
// src/insider-signals.ts, so the two routes cannot disagree on who is
// linked.

/** One UID at one epoch, keys as finney addresses. */
export interface InsiderNeuron {
  uid: number;
  hotkey: string;
  coldkey: string;
  validator_permit: boolean;
  /** Total stake (alpha plus weighted TAO), in rao, as a float. */
  stake: number;
  /** u16 shares of the epoch's dividends and incentive. */
  dividends: number;
  incentive: number;
}

/** One UTC day's last epoch. */
export interface InsiderDay {
  /** YYYY-MM-DD. */
  day: string;
  block_number: number;
  neurons: InsiderNeuron[];
}

/** One UID's current weights: target UIDs and their u16 values. */
export interface InsiderWeights {
  uid: number;
  targets: number[];
  weights: number[];
}

/** One registration on the subnet inside the registrant window. */
export interface InsiderRegistrant {
  uid: number;
  hotkey: string;
  coldkey: string;
  block_number: number;
}

/** The first account a coldkey received TAO from, as the transfer spans
 * hold it, and how many accounts that funder paid in the hub window. */
export interface InsiderFunder {
  coldkey: string;
  /** Null when the spans hold no inbound transfer for the coldkey. */
  funder: string | null;
  first_block: number | null;
  /** The funder's distinct recipients over its newest spans in the hub
   * window, counted up to the span cap; null with no funder. */
  funder_recipients: number | null;
}

export interface InsiderSignalsRead {
  /** The newest epoch read: its block and time. */
  block_number: number;
  captured_ms: number;
  /** The current registration's block, from state.subnets; null when the
   * subnet row is missing. */
  registered_at_block: number | null;
  /** Each day's last epoch over the window, newest first. */
  days: InsiderDay[];
  /** Null before the weights family is observed. */
  weights: InsiderWeights[] | null;
  /** Registrations since block_number - INSIDER_REGISTRANT_WINDOW_BLOCKS. */
  registrants: InsiderRegistrant[];
  /** True when the registrant read reached INSIDER_REGISTRANT_CAP. */
  registrants_capped: boolean;
  /** Null when the chain core's account events are not covered, so no
   * funder can be read. */
  funders: InsiderFunder[] | null;
  /** The lowest block the funder read is complete from; null with no
   * coverage. */
  funders_from: number | null;
}

/** Blocks a day: 12-second blocks. */
export const INSIDER_BLOCKS_PER_DAY = 7200;
/** The epoch window: 30 days of each day's last epoch. */
export const INSIDER_DAYS = 30;
/** The registrant window: 90 days. */
export const INSIDER_REGISTRANT_WINDOW_BLOCKS = 90 * INSIDER_BLOCKS_PER_DAY;
/** The most registrations one read takes, oldest first. */
export const INSIDER_REGISTRANT_CAP = 5000;
/** The most coldkeys whose funder one read looks up. */
export const INSIDER_FUNDER_CAP = 1000;
/** The window a funder's recipients are counted over: 30 days. */
export const INSIDER_HUB_WINDOW_BLOCKS = 30 * INSIDER_BLOCKS_PER_DAY;
/** A funder paying this many distinct accounts in the hub window is a hub
 * (an exchange, a faucet, a payroll), whose payment groups nobody. */
export const INSIDER_HUB_RECIPIENTS = 25;

export interface InsiderSignalsStore {
  /** The subnet's signal inputs, or null before the producer has observed
   * the families a read rests on. */
  inputs(netuid: number): Promise<InsiderSignalsRead | null>;
}

export function selectedInsiderSignalsStore(
  env: unknown,
): InsiderSignalsStore | null {
  if (!env || typeof env !== "object" || !("INSIDER_SIGNALS_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).INSIDER_SIGNALS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).inputs !== "function"
  )
    throw new TypeError("Invalid native insider signals store");
  return store as InsiderSignalsStore;
}
