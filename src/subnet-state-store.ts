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
  /** Every subnet's deregistration inputs at the end of each UTC day from
   * `sinceDay` (YYYY-MM-DD), oldest day first, as subnet_deregistration_daily
   * rows. */
  deregistrationDays(sinceDay: string): Promise<Row[] | null>;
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
