// The subnet state seam (ADR 0029 phase 2): what the subnet routes and their
// readers ask the state schema's subnet families for -- hyperparameters,
// identities, owners, the registration cost, registrations and the
// deregistration inputs -- in the row shapes the app tables they replace
// served. Its PostgreSQL implementation is src/db/subnet-state.ts, kept out of
// the routes' graph by this seam.
//
// Every read answers null until the producer has observed its family, so a
// caller keeps the app table's answer until the state schema holds one: a
// deployment ahead of its first pass serves what it served before.

import type { BurnOwner } from "./burn-uids.ts";

type Row = Record<string, unknown>;

/** A page of a per-subnet history, newest first: `before` is the keyset
 * cursor's block (exclusive), and `offset` applies only without one. */
export interface SubnetStatePage {
  limit: number;
  offset: number;
  before: number | null;
}

export interface DeregistrationClose {
  day: string;
  block: number;
  hash: string;
  producedAt: number;
  registrations: Map<number, number>;
}

export interface SubnetStateStore {
  /** One subnet's hyperparameters now, as one subnet_hyperparams row (the
   * API's fields in its units, `block_number`, `captured_at`); `row` is null
   * for a netuid holding none. */
  hyperparams(netuid: number): Promise<{ row: Row | null } | null>;
  /** Every subnet's hyperparameters now, one row each. */
  allHyperparams(): Promise<Row[] | null>;
  /** One subnet's hyperparameter history: one row per block a served value
   * changed at, with every value held there, `observed_at` (the block's
   * time) and `hyperparams_hash`, as subnet_hyperparams_history rows. */
  hyperparamsHistory(
    netuid: number,
    page: SubnetStatePage,
  ): Promise<Row[] | null>;
  /** One API field's value from each block it changed at, oldest first:
   * `{observed_at, value}`. */
  hyperparamChanges(netuid: number, field: string): Promise<Row[] | null>;
  /** One subnet's identity revisions, newest first, as
   * subnet_identity_history rows. */
  identityHistory(netuid: number, page: SubnetStatePage): Promise<Row[] | null>;
  /** Every subnet's identity revisions, newest first, each with its netuid. */
  identityChanges(limit: number): Promise<Row[] | null>;
  /** One subnet's owner now, as SS58 keys; `owner` is null for a netuid the
   * chain does not hold. */
  owner(
    netuid: number,
  ): Promise<{ owner: { hotkey: string; coldkey: string } | null } | null>;
  /** Every subnet's owning coldkey now, and when that was observed. */
  owners(): Promise<{
    rows: { netuid: number; owner_coldkey: string }[];
    captured_at: string;
  } | null>;
  /** One subnet's owning coldkey from each block it was observed changed,
   * oldest first, closed by the newest observation of the current owner:
   * `{owner_coldkey, captured_at}`. */
  ownerObservations(netuid: number): Promise<Row[] | null>;
  /** The subnet owner's keys (SubnetOwnerHotkey, SubnetOwner), which decide
   * its burn UIDs (src/burn-uids.ts); `owner` null for a subnet not held. */
  burnOwner(netuid: number): Promise<{ owner: BurnOwner | null } | null>;
  /** Every current subnet's owner keys. */
  burnOwners(): Promise<({ netuid: number } & BurnOwner)[] | null>;
  /** One subnet's registration cost since `sinceMs`, newest first and at
   * most `limit`, as subnet_burn_history rows: `{observed_at, burn_tao}`
   * (epoch ms, TAO). */
  burnHistory(
    netuid: number,
    sinceMs: number,
    limit: number,
    beforeMs?: number,
  ): Promise<Row[] | null>;
  /** Every subnet's registration cost now: `{netuid, burn_tao}`. */
  latestBurns(): Promise<Row[] | null>;
  /** Registrations and deregistrations, newest first, as subnet_lifecycle
   * rows: `{netuid, event, block_number, observed_at, predates_capture}`.
   * One subnet's, or (netuid null) every subnet's since `sinceMs`. */
  lifecycle(
    netuid: number | null,
    page: { limit: number; offset: number; sinceMs?: number | null },
  ): Promise<Row[] | null>;
  /** One complete network observation per UTC date, oldest first. Dates
   * are inclusive at sinceDay and exclusive at beforeDay. */
  deregistrationDays(
    sinceDay: string,
    beforeDay?: string,
  ): Promise<Row[] | null>;
  /** Newest missing day, pinned to its last block and the active registrations. */
  missingDeregistrationClose?(
    since: string,
    before: string,
  ): Promise<DeregistrationClose | null>;
  /** Most recent earlier UTC day with stored network inputs, if any. */
  priorDeregistrationDay?(sinceDay: string): Promise<string | null>;
  /** Every state.subnets and state.subnet_identities row of one netuid,
   * oldest first, with the history walk's completeness and each boundary
   * block's time (src/subnet-timeline.ts builds the entries). Optional, so
   * a store built before the timeline declines it. */
  timeline?(netuid: number): Promise<SubnetTimelineRead | null>;
  /** How each registration of one netuid entered the chain, oldest first
   * (src/db/subnet-opening.ts). Null before the subnets family is observed. */
  openings?(netuid: number): Promise<SubnetOpening[] | null>;
  /** The held registrations that disagree with the chain's own ordered add
   * and remove events at the same block, one line each. Null where the events
   * do not cover the window compared. */
  receiptMismatches?(): Promise<string[] | null>;
  /** Every current registration and declared identity at one observation,
   * for comparing the published registry with the chain. */
  registry?(): Promise<SubnetRegistryRead | null>;
  /** All subnet timelines at the common observation of both state families. */
  timelines?(): Promise<{
    observed_block: number;
    observed_ms: number;
    reads: Map<number, SubnetTimelineRead>;
  } | null>;
}

/** The request that led to a registration. */
export interface SubnetOpeningRequest {
  block_number: number;
  extrinsic_index: number;
  /** The queued registration's event; null for one applied at once. */
  event_index: number | null;
  /** The account that signed the extrinsic, which for a multisig or a proxy
   * is not the account the call ran as. */
  signer: string | null;
  /** The wrapping calls, outermost first; empty for a direct call. */
  via: string[];
  /** The account the call ran as; null when it could not be read. */
  effective_coldkey: string | null;
}

/** One registration's opening owner, with the finalized evidence for it. */
export interface SubnetOpening {
  registered_at_block: number;
  block_hash: string | null;
  observed_at: string | null;
  owner_coldkey: string;
  owner_hotkey: string | null;
  /** `confirmed`: the call's effective origin is the owner the chain held.
   * `unresolved`: the registration's event is held, but its origin could not
   * be read or does not agree. `not-held`: no event is held for it. */
  status: "confirmed" | "unresolved" | "not-held";
  reason: string | null;
  added_event_index: number | null;
  request: SubnetOpeningRequest | null;
}

/** The current registrations and identities at one observed block. */
export interface SubnetRegistryRead {
  observed_block: number;
  observed_ms: number;
  /** The identities' own observation, which can trail the registrations'. */
  identities_block: number | null;
  subnets: {
    netuid: number;
    registered_at_block: number;
    token_symbol: string | null;
  }[];
  identities: { netuid: number; since_block: number; name: string | null }[];
}

/** One state.subnets row of a netuid: its owner keys (SS58; the hotkey is
 * null before SubnetOwnerHotkey existed) and token symbol, valid from
 * `valid_from` until `valid_to` (exclusive; null while it holds). */
export interface SubnetTimelineSubnetRow {
  valid_from: number;
  valid_to: number | null;
  registered_at_block: number;
  owner_coldkey: string;
  owner_hotkey: string | null;
  token_symbol: string | null;
}

/** One state.subnet_identities row of a netuid: the identity's fields as
 * the chain declared them, valid over the same kind of range. */
export interface SubnetTimelineIdentityRow {
  valid_from: number;
  valid_to: number | null;
  fields: Record<string, string | null>;
}

/** A finalized change matched to a state change. `first_observed_block` is
 * absent where the state already held the change's own block. */
export interface SubnetConfirmation {
  block_number: number;
  first_observed_block?: number;
  event_index: number;
  /** Null for an event the runtime emitted outside any extrinsic. */
  extrinsic_index?: number | null;
  event_method: string;
}

/** What one subnet's timeline rests on. `walk` is the subnet-history walk's
 * record for the netuid (migration 0128), including a verified empty
 * prefix for a first allocation after a complete keyspace walk. The rows
 * before a floor are the walk's, the rest the forward lanes'. `times` maps
 * each boundary block the read knows the time of to epoch ms. */
export interface SubnetTimelineRead {
  observed_block: number;
  observed_ms: number;
  walk: {
    complete_from: number;
    exact_from: number | null;
    subnets_floor: number;
    identities_floor: number;
  } | null;
  subnets: SubnetTimelineSubnetRow[];
  identities: SubnetTimelineIdentityRow[];
  times: Record<number, number>;
  confirmations?: Map<string, SubnetConfirmation>;
}

const METHODS = [
  "hyperparams",
  "allHyperparams",
  "hyperparamsHistory",
  "hyperparamChanges",
  "identityHistory",
  "identityChanges",
  "owner",
  "owners",
  "ownerObservations",
  "burnOwner",
  "burnOwners",
  "burnHistory",
  "latestBurns",
  "lifecycle",
  "deregistrationDays",
] as const;

/** The bound store, or null where none is bound. A key present with the
 * wrong shape is a configuration error worth throwing on. */
export function selectedSubnetStateStore(
  env: unknown,
): SubnetStateStore | null {
  if (!env || typeof env !== "object" || !("SUBNET_STATE_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).SUBNET_STATE_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    !METHODS.every(
      (name) => typeof (store as Record<string, unknown>)[name] === "function",
    )
  )
    throw new TypeError("Invalid native subnet state store");
  return store as SubnetStateStore;
}
