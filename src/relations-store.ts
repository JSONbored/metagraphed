// The relations store contract (ADR 0029 phase 5): the native seam the
// account-relations and admin-actions routes read through. Same shape
// discipline as selectedCommitmentsStore: a key ABSENT from the env means "no
// store", which the builders render as the schema-stable decline; a key
// present with the wrong shape is a configuration error worth throwing on.

import { RELATION_FAMILY_VALUES } from "../schemas-src/routes/account-relations.ts";

/** The relation families migration 0095 derives, in its own spelling. */
export const RELATION_FAMILIES = RELATION_FAMILY_VALUES;
export type RelationFamily = (typeof RELATION_FAMILIES)[number];

/** An on-chain identity's fields, in one place: the columns state.identities
 * keeps as validity ranges (src/pg-relation-ranges.ts) and the fields an
 * identity event serves (src/account-relations.ts). */
export const IDENTITY_FIELDS = [
  "name",
  "url",
  "github_repo",
  "image",
  "discord",
  "description",
  "additional",
] as const;

/** The chain core's event coverage, and whether the relations a read asked
 * for are derived over all of it (the fill done, the asked families'
 * refills done, no derivation waiting on a retry). */
export interface RelationCoverage {
  complete_from: string;
  complete_through: string;
  derived: boolean;
}

/** One relation event as stored: keys as hex without 0x, numbers as text. */
export interface RelationEventRow {
  block_number: string;
  event_index: number;
  extrinsic_index: number | null;
  pallet: string;
  method: string;
  family: string;
  account: string | null;
  counterparty: string | null;
  netuid: number | null;
  item_hash: string | null;
  item_id: string | null;
  amount: string | null;
  args: unknown;
  detail: unknown;
  produced_at_ms: string | null;
}

/** One admin action as stored: the signer as its SS58 address. */
export interface AdminActionRow {
  block_number: string;
  extrinsic_index: number;
  signer: string | null;
  via: string | null;
  pallet: string;
  call: string;
  netuid: number | null;
  success: boolean | null;
  args: unknown;
  produced_at_ms: string | null;
}

export interface RelationsPage<Row> {
  coverage: RelationCoverage | null;
  rows: Row[];
}

export interface RelationsCursor {
  block: number;
  index: number;
}

/** An admin action page's filters. `root` narrows to the root calls: what
 * a Sudo call dispatched and the Sudo pallet's own calls (/api/v1/sudo);
 * the rest are that route's filters, each optional. */
export interface AdminActionsOptions {
  netuid: number | null;
  before: RelationsCursor | null;
  limit: number;
  root?: boolean;
  /** The action's call name (`call`), as /api/v1/sudo's ?call_function. */
  call?: string | null;
  success?: boolean | null;
  blockStart?: number | null;
  blockEnd?: number | null;
  /** The action's block time, epoch ms, inclusive. */
  fromMs?: number | null;
  toMs?: number | null;
}

export interface RelationsStore {
  coverage(): Promise<RelationCoverage | null>;
  /** `publicKey` is the 32-byte key as hex, no 0x; rows naming it as the
   * account or the counterparty, newest first. */
  account(
    publicKey: string,
    options: {
      family: RelationFamily | null;
      before: RelationsCursor | null;
      limit: number;
    },
  ): Promise<RelationsPage<RelationEventRow>>;
  adminActions(
    options: AdminActionsOptions,
  ): Promise<RelationsPage<AdminActionRow>>;
}

export function selectedRelationsStore(env: unknown): RelationsStore | null {
  if (!env || typeof env !== "object" || !("RELATIONS_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).RELATIONS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    ["coverage", "account", "adminActions"].some(
      (method) =>
        typeof (store as Record<string, unknown>)[method] !== "function",
    )
  )
    throw new TypeError("Invalid native relations store");
  return store as RelationsStore;
}
