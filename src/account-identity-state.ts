// An account's on-chain identity from the state schema (ADR 0029 phase 5,
// migration 0076): the store contract the identity routes read first, and
// the loaders that build each route's artifact from it with the builders
// the routes always used (buildAccountIdentity, buildAccountIdentityHistory),
// so REST, GraphQL, MCP and the data tier answer alike.
//
// CURRENT IDENTITY: state.identities' current rows, the producer's complete
// reads of SubtensorModule.IdentitiesV2. With the `identities` observation
// present, an account with no current row has no identity (has_identity
// false); with no observation nothing has been read, which is the cold
// decline, never a claimed absence. storage_version is 2: IdentitiesV2 is the
// map the producer reads, and its github_repo is served as `github`.
//
// HISTORY: the identities each ChainIdentitySet's extrinsic set, as the
// chain core holds them, newest first, a run of identical sets collapsed into
// its oldest (the set that changed something). Each entry's identity_hash is
// the one the retired sync writer computed (account-identity-history.ts
// identityHash over the seven fields), so a hash it recorded still names the
// same identity. With no event coverage for the network the history is cold.
//
// A key ABSENT from the env means "no store" (the loaders return null and the
// caller keeps its own path); a key present with the wrong shape is a
// configuration error worth throwing on.
import {
  type AccountIdentityResult,
  buildAccountIdentity,
  IDENTITY_FIELDS,
} from "./account-identity.ts";
import {
  type AccountIdentityHistoryResult,
  buildAccountIdentityHistory,
  identityHash,
} from "./account-identity-history.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { finneyKeyHex } from "./state-account-keys.ts";
import {
  clampLimit,
  clampOffset,
  FEED_PAGINATION,
} from "../workers/request-params.ts";

/** The identity map the producer reads: SubtensorModule.IdentitiesV2. */
export const IDENTITY_STORAGE_VERSION = 2;

/** One identity as the stores hand it over, in the routes' field names:
 * `account` the coldkey's address, `captured_at` epoch-ms as text. */
export interface AccountIdentityStateRow {
  account: string;
  name: string | null;
  url: string | null;
  github: string | null;
  image: string | null;
  discord: string | null;
  description: string | null;
  additional: string | null;
  captured_at: string;
}

/** One history entry before its hash: `observed_at` the event block's time,
 * epoch-ms as text, and the (block, index) the page's cursor seeks on. */
export interface AccountIdentityHistoryStateRow {
  block_number: string;
  event_index: number;
  observed_at: string | null;
  name: string | null;
  url: string | null;
  github: string | null;
  image: string | null;
  discord: string | null;
  description: string | null;
  additional: string | null;
}

export interface AccountIdentityStateStore {
  /** The coldkey's current identity (`publicKey` hex, no 0x): null when the
   * identities have never been read, `{ row: null }` when they have and the
   * coldkey holds none. A null key asks only whether they have been read. */
  current(
    publicKey: string | null,
  ): Promise<{ row: AccountIdentityStateRow | null } | null>;
  /** Every current identity, for the validator joins; empty when the
   * identities have never been read. */
  all(): Promise<AccountIdentityStateRow[]>;
  /** One page of the coldkey's identity changes, newest first, or null when
   * the chain core holds no event coverage for the network. A null key asks
   * only for the coverage, and is answered with no rows. */
  history(
    publicKey: string | null,
    page: {
      limit: number;
      offset: number;
      before: { block: number; index: number } | null;
    },
  ): Promise<AccountIdentityHistoryStateRow[] | null>;
}

export function selectedAccountIdentityStateStore(
  env: unknown,
): AccountIdentityStateStore | null {
  if (
    !env ||
    typeof env !== "object" ||
    !("ACCOUNT_IDENTITY_STATE_STORE" in env)
  )
    return null;
  const store = (env as Record<string, unknown>).ACCOUNT_IDENTITY_STATE_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    ["current", "all", "history"].some(
      (method) =>
        typeof (store as Record<string, unknown>)[method] !== "function",
    )
  )
    throw new TypeError("Invalid native account identity state store");
  return store as AccountIdentityStateStore;
}

/** What a state read answered: the artifact, the cold decline (nothing read
 * yet), or a failed read. */
export type AccountIdentityStateAnswer<T> =
  | { status: "served"; data: T }
  | { status: "cold" }
  | { status: "failed"; error: unknown };

/** The /identity artifact from the state store, or null when none is bound.
 * The address must already have been shaped by the route; one that is not a
 * finney address has no identity to read and is answered as none. */
export async function loadAccountIdentityState(
  env: unknown,
  ss58: string,
): Promise<AccountIdentityStateAnswer<AccountIdentityResult> | null> {
  const store = selectedAccountIdentityStateStore(env);
  if (!store) return null;
  try {
    const found = await store.current(finneyKeyHex(ss58));
    if (found === null) return { status: "cold" };
    const row =
      found.row === null
        ? null
        : { ...found.row, storage_version: IDENTITY_STORAGE_VERSION };
    return { status: "served", data: buildAccountIdentity(row, ss58) };
  } catch (error) {
    return { status: "failed", error };
  }
}

/** The /identity-history artifact from the state store, or null when none is
 * bound. limit/offset/cursor are the routes' raw values, clamped here as the
 * routes clamp them (FEED_PAGINATION); a cursor page carries no offset. */
export async function loadAccountIdentityHistoryState(
  env: unknown,
  ss58: string,
  query: {
    limit?: number | string | null;
    offset?: number | string | null;
    cursor?: unknown;
  },
): Promise<AccountIdentityStateAnswer<AccountIdentityHistoryResult> | null> {
  const store = selectedAccountIdentityStateStore(env);
  if (!store) return null;
  const limit = clampLimit(query.limit, FEED_PAGINATION);
  const offset = clampOffset(query.offset);
  const cursor = decodeCursor(query.cursor, 2);
  try {
    const entries = await store.history(finneyKeyHex(ss58), {
      limit,
      offset: cursor ? 0 : offset,
      before: cursor ? { block: cursor[0]!, index: cursor[1]! } : null,
    });
    if (entries === null) return { status: "cold" };
    const last = entries.length === limit ? entries[entries.length - 1] : null;
    return {
      status: "served",
      data: buildAccountIdentityHistory(
        await Promise.all(entries.map(historyEntry)),
        ss58,
        {
          limit,
          offset,
          nextCursor: last
            ? encodeCursor([last.block_number, last.event_index])
            : null,
        },
      ),
    };
  } catch (error) {
    return { status: "failed", error };
  }
}

/** A history row as the entry formatter reads it, hashed as the retired
 * writer hashed: the seven fields, raw, under the route's field names. */
async function historyEntry(
  row: AccountIdentityHistoryStateRow,
): Promise<Record<string, unknown>> {
  const snapshot: Record<string, unknown> = {};
  for (const field of IDENTITY_FIELDS) snapshot[field] = row[field] ?? null;
  return {
    ...snapshot,
    observed_at: row.observed_at,
    storage_version: IDENTITY_STORAGE_VERSION,
    identity_hash: await identityHash(snapshot),
  };
}

/** For the surfaces that answer an identity themselves (REST, GraphQL, MCP):
 * the state store's artifact, or -- when nothing has been read yet or the
 * read failed -- the no-identity shape those surfaces answer whenever the
 * data tier declines. Null when no store is bound, which leaves the surface
 * to its own tiers. */
export async function accountIdentityFromState(
  env: unknown,
  ss58: string,
): Promise<AccountIdentityResult | null> {
  const answer = await loadAccountIdentityState(env, ss58);
  if (answer === null) return null;
  if (answer.status === "served") return answer.data;
  if (answer.status === "failed")
    console.error("account identity state read failed:", answer.error);
  return buildAccountIdentity(null, ss58);
}

/** The history twin of accountIdentityFromState: the declined answer is an
 * empty page echoing the clamped limit and offset. */
export async function accountIdentityHistoryFromState(
  env: unknown,
  ss58: string,
  query: {
    limit?: number | string | null;
    offset?: number | string | null;
    cursor?: unknown;
  },
): Promise<AccountIdentityHistoryResult | null> {
  const answer = await loadAccountIdentityHistoryState(env, ss58, query);
  if (answer === null) return null;
  if (answer.status === "served") return answer.data;
  if (answer.status === "failed")
    console.error("account identity history state read failed:", answer.error);
  return buildAccountIdentityHistory([], ss58, {
    limit: clampLimit(query.limit, FEED_PAGINATION),
    offset: clampOffset(query.offset),
    nextCursor: null,
  });
}
