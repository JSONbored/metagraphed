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
// linked; the funders are account funding's own read
// (src/account-funding.ts), so the two cannot disagree on who funded whom.

import type { FirstFunderOf } from "./chain-core-account-funding.ts";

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
  /** Whether this registration of the UID was first paid within the two
   * epochs after it. Null when those epochs are not held, and for a UID paid
   * nothing on the day. */
  paid_on_arrival?: boolean | null;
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
  /** Each current UID coldkey's and recent registrant's first funder, as
   * account funding reads it; null when the chain core's account events are
   * not covered, so no funder can be read. */
  funders: FirstFunderOf[] | null;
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

/** The owner-linked set's stake events on the subnet, summed over its
 * coldkeys, for one UTC day and kind. */
export interface InsiderStakeDay {
  day: string;
  kind: "StakeAdded" | "StakeRemoved";
  /** Alpha and TAO in rao, as floats; null when an event's amount was
   * unstated. */
  alpha: number | null;
  tao: number | null;
  first_block: number;
  last_block: number;
}

/** One owner-linked stake lock on the subnet: its locked alpha now and at
 * the start of the lock window, in rao. */
export interface InsiderLock {
  coldkey: string;
  hotkey: string;
  locked_now: number;
  locked_before: number;
}

/** TAO the owner-linked set sent one outside account in the outflow
 * window. */
export interface InsiderOutflow {
  recipient: string;
  /** Rao as a float; null when a transfer read carried no amount. */
  tao: number | null;
  /** The recipient received from INSIDER_HUB_RECIPIENTS or more distinct
   * senders over its newest spans: an exchange or a service. */
  hub: boolean;
}

/** One successful admin call made on the subnet with its owner's authority:
 * signed by an owner-linked coldkey, or an AdminUtils call of the subnet that
 * did not come through Sudo. The runtime takes those from the owner alone, so
 * one signed by a delegate ran through the owner's proxy or multisig. */
export interface InsiderAdminAction {
  block_number: number;
  extrinsic_index: number;
  signer: string;
  call: string;
}

/** One change of a parameter that prices or limits entry, with the owner's
 * call that made it. */
export interface InsiderEntryChange {
  /** The call's block, not the later pass that first read the new value. */
  block_number: number;
  extrinsic_index: number;
  /** The runtime's parameter name: min_burn, burn_half_life, ... */
  param: string;
  /** Raw runtime values. */
  before: number;
  after: number;
}

/** The subnet's emission split, each recipient's parts as a float. */
export interface InsiderSplit {
  owner: number;
  validator: number;
  miner: number;
  burn: number;
  recycle: number;
}

/** One change of the subnet's ownership in the lever window. */
export interface InsiderOwnerEvent {
  block_number: number;
  /** owner-coldkey-changed, owner-hotkey-changed, or the coldkey-swap
   * event naming the owner coldkey. */
  event: string;
}

/** What a levers read is asked about: the owner-linked set and the newest
 * epoch the signal inputs were read at. */
export interface InsiderLeversQuery {
  owner_coldkey: string;
  coldkeys: string[];
  /** The owner-linked set's UIDs at the newest epoch: the only emission the
   * exit signals read. */
  uids: number[];
  block_number: number;
  /** The newest epoch's UTC day, YYYY-MM-DD. */
  day: string;
}

export interface InsiderLeversRead {
  /** The set's alpha on the subnet now, in rao; null before the stake and
   * hotkey-alpha families are observed. */
  holdings_alpha: number | null;
  /** Each asked UID's emission over the 7- and 30-day windows, alpha in
   * rao. */
  emission: { uid: number; alpha_7d: number; alpha_30d: number }[];
  /** Null while the account rollups cannot answer. */
  stake_days: InsiderStakeDay[] | null;
  /** The first UTC day whose account events the chain core holds whole. */
  stake_days_from: string | null;
  /** Null before the stake-locks family is observed. */
  locks: InsiderLock[] | null;
  /** The set's coldkeys whose locks decay now, and since when; null before
   * the stake-locks family is observed. */
  decaying: { coldkey: string; since_block: number }[] | null;
  /** Null when the chain core's account events are not covered. */
  outflows: InsiderOutflow[] | null;
  /** True when more recipients were paid than INSIDER_OUTFLOW_CAP. */
  outflows_capped: boolean;
  /** Null when the relation derivation is not covered. */
  actions: InsiderAdminAction[] | null;
  /** The entry parameters the owner changed in the lever window, newest
   * first. Null when the calls or the hyperparameters are not observed. */
  entry_changes: InsiderEntryChange[] | null;
  /** The current split and the one held a lever window ago; null when not
   * captured. */
  split: InsiderSplit | null;
  split_before: InsiderSplit | null;
  /** Each day's burned miner fraction over the epoch window, oldest
   * first. */
  burned_fractions: number[];
  /** Null when the relation derivation is not covered. */
  owner_events: InsiderOwnerEvent[] | null;
}

/** The UTC day `days` before a YYYY-MM-DD day. */
export const dayBefore = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) - days * 86_400_000)
    .toISOString()
    .slice(0, 10);

/** The exit window E1 nets unstaking over, in days. */
export const INSIDER_EXIT_DAYS = 7;
/** The lever window, in days: admin calls, sell proximity and ownership
 * events. */
export const INSIDER_LEVER_DAYS = 90;
export const INSIDER_LEVER_WINDOW_BLOCKS =
  INSIDER_LEVER_DAYS * INSIDER_BLOCKS_PER_DAY;
/** The most parameter changes one read takes, newest first. */
export const INSIDER_ENTRY_CHANGE_CAP = 500;
/** The lock and outflow window, in days. */
export const INSIDER_LOCK_DAYS = 30;
export const INSIDER_LOCK_WINDOW_BLOCKS =
  INSIDER_LOCK_DAYS * INSIDER_BLOCKS_PER_DAY;
/** The most epochs one emission read sums, newest first: five months of a
 * standard 360-block tempo, so the 30-day window is the bound that binds for
 * every subnet at that tempo and the cap only bounds a pathological one. */
export const INSIDER_EMISSION_EPOCH_CAP = 3000;
/** The most outside recipients one outflow read lists, largest first. */
export const INSIDER_OUTFLOW_CAP = 200;
/** The newest window spans each listed recipient's sender count reads:
 * four times the hub threshold, enough to show a hub's distinct senders, and
 * with INSIDER_OUTFLOW_CAP it bounds one outflow read to about 20,000 spans. */
export const INSIDER_HUB_SPAN_CAP = 100;
/** The most admin calls one read takes, newest first. */
export const INSIDER_ACTION_CAP = 500;

export interface InsiderSignalsStore {
  /** The subnet's signal inputs, or null before the producer has observed
   * the families a read rests on. */
  inputs(netuid: number): Promise<InsiderSignalsRead | null>;
  /** The exit, lever and ownership inputs for the owner-linked set. */
  levers(netuid: number, query: InsiderLeversQuery): Promise<InsiderLeversRead>;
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
    typeof (store as Record<string, unknown>).inputs !== "function" ||
    typeof (store as Record<string, unknown>).levers !== "function"
  )
    throw new TypeError("Invalid native insider signals store");
  return store as InsiderSignalsStore;
}
