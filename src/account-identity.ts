// Personal (coldkey) chain identity (#4324/5.1) — one row per account, latest
// only. Distinct from subnet identity (SubtensorModule::SubnetIdentitiesV3,
// src/subnet-identity-history.ts / src/chain-identity-history.ts) — this is
// the identity a coldkey attaches to itself. Field mapping documented in
// apps/indexer-rs/src/bin/poller/jobs/account_identity.rs and
// migrations/0039_account_identity.sql. Mirrors NEURON_INSERT_COLUMNS's role
// in src/metagraph-neurons.ts — the full column set once written by the
// retired staged-load path (loadStagedAccountIdentity, removed in the
// D1→Postgres cutover #4772 — see workers/api.ts's staged-loader note).
//
// Read/format/build functions land here with the serving route (#4328/5.4).

import {
  nativeContactHandle,
  sanitizeIdentityHistoryLink,
  sanitizeIdentityHistoryText,
} from "./chain-identity-sanitize.ts";

export const ACCOUNT_IDENTITY_INSERT_COLUMNS = [
  "account",
  "name",
  "url",
  "github",
  "image",
  "discord",
  "description",
  "additional",
  "captured_at",
  // `as const` so the column list is also a TYPE: the row these columns select
  // is `Pick<AccountIdentity, (typeof ACCOUNT_IDENTITY_INSERT_COLUMNS)[number]>`,
  // derived from the very array that builds the SQL text rather than restated
  // beside it. Add a column here and every reader's row type gains it.
] as const;

/** One insert column, as a literal — the array is the only place they are listed. */
export type AccountIdentityColumn =
  (typeof ACCOUNT_IDENTITY_INSERT_COLUMNS)[number];

/**
 * The 7 identity fields, excluding the account key + captured_at timestamp —
 * same derivation account-identity-history.ts's IDENTITY_FIELDS uses.
 *
 * The cast says what `.slice(1, -1)` does and TypeScript cannot: slicing a
 * readonly tuple keeps the WHOLE element union, so without it the type claims
 * `account` and `captured_at` are identity fields. They are exactly the two
 * this slice drops, and `Exclude` names them rather than restating the other
 * seven — add an identity field to the array and it appears here for free.
 */
export const IDENTITY_FIELDS = ACCOUNT_IDENTITY_INSERT_COLUMNS.slice(
  1,
  -1,
) as readonly Exclude<AccountIdentityColumn, "account" | "captured_at">[];

function toIso(ms: unknown): string | null {
  if (ms == null) return null;
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  const date = new Date(n);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * The identity storage-version label (#13166): which SubtensorModule identity
 * map the capture decoded the row from (2 = IdentitiesV2, the live v490 map).
 * NULL for a row the unlabelled capture wrote -- the engine's labelled decode
 * is what writes the column (migration 0052), so today's rows truthfully
 * carry no version and anything that is not a positive integer stays null
 * rather than fabricating a label.
 */
export function identityStorageVersion(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

// account_identity is operator-controlled untrusted chain data, same as
// subnet identity — sanitize at serve time with the same primitives
// src/subnet-identity-history.ts's sanitizeIdentityHistoryFields uses
// (src/chain-identity-sanitize.ts), mapped onto this table's field names
// (url/github/image are links; discord is a contact handle; name/description/
// additional are free text). Applied only when SERVING — the diff-tracking
// hash (#4326) is computed over the raw staged values and is unaffected.
export function sanitizeAccountIdentityFields(
  fields: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!fields || typeof fields !== "object") return fields;
  return {
    ...fields,
    name: sanitizeIdentityHistoryText(fields.name),
    description: sanitizeIdentityHistoryText(fields.description),
    additional: sanitizeIdentityHistoryText(fields.additional),
    url: sanitizeIdentityHistoryLink(fields.url),
    github: sanitizeIdentityHistoryLink(fields.github),
    image: sanitizeIdentityHistoryLink(fields.image),
    discord: nativeContactHandle(fields.discord),
  };
}

export interface AccountIdentityResult {
  schema_version: 1;
  account: string;
  has_identity: boolean;
  captured_at: string | null;
  [key: string]: unknown;
}

/**
 * Shape the latest-only account_identity row into the /identity artifact.
 * has_identity is false (and every field null) when the account has never
 * called set_identity — most accounts, so this is the common case, not an
 * error (#4324/5.4, matching the capture pipeline's own "scoped to accounts
 * that actually have an identity set" coverage note).
 */
export function buildAccountIdentity(
  row: Record<string, unknown> | null,
  account: string,
): AccountIdentityResult {
  const identity =
    row && typeof row === "object" ? sanitizeAccountIdentityFields(row) : null;
  const out: AccountIdentityResult = {
    schema_version: 1,
    account,
    has_identity: Boolean(identity),
    captured_at: null,
  };
  for (const field of IDENTITY_FIELDS) {
    out[field] = identity ? (identity[field] ?? null) : null;
  }
  // #13166: the storage-version label rides the row when the engine's
  // labelled IdentitiesV2 decode has written it (migration 0052). Today's
  // rows carry no label -- the column is not in ACCOUNT_IDENTITY_INSERT_
  // COLUMNS, which the deployed sync write path still binds against stores
  // that predate it -- so this is NULL everywhere until the engine lands.
  out.storage_version = identity
    ? identityStorageVersion(row?.storage_version)
    : null;
  out.captured_at = identity ? toIso(row?.captured_at) : null;
  return out;
}

export async function loadAccountIdentity(
  runner: (
    sql: string,
    params: unknown[],
  ) => Promise<Record<string, unknown>[]>,
  account: string,
): Promise<AccountIdentityResult> {
  const rows = await runner(
    `SELECT ${ACCOUNT_IDENTITY_INSERT_COLUMNS.join(", ")} FROM account_identity WHERE account = ?`,
    [account],
  );
  return buildAccountIdentity(rows?.[0] ?? null, account);
}

/**
 * Every identity row keyed by account, for the bulk coldkey_identity join on
 * the /validators leaderboard and detail. The whole table is read on purpose:
 * it holds one row per account that ever called set_identity (a few hundred),
 * so an unfiltered SELECT beats a per-coldkey IN list that would trip the store's
 * 100-parameter bind cap on a full leaderboard.
 *
 * Never throws: the join is an enhancement, and a failed read degrades every
 * row to the same schema-stable has_identity:false shape the leaderboard
 * served while the join was missing — not a dead route.
 *
 * Where the native validator enrichment store is bound, the runner is its
 * identities() and ignores the statement: every current IdentitiesV2 row of
 * the state schema (ADR 0029 phase 5), keyed by the coldkey's address in this
 * same row shape (src/pg-validator-enrichment.ts).
 */
export async function loadIdentityByColdkeyMap(
  runner: (
    sql: string,
    params: unknown[],
  ) => Promise<Record<string, unknown>[]>,
): Promise<Map<string, Record<string, unknown>>> {
  const map = new Map<string, Record<string, unknown>>();
  try {
    const rows = await runner(
      `SELECT ${ACCOUNT_IDENTITY_INSERT_COLUMNS.join(", ")} FROM account_identity`,
      [],
    );
    for (const row of rows ?? []) {
      if (row && typeof row.account === "string" && row.account) {
        map.set(row.account, row);
      }
    }
  } catch {
    // Degraded join, served as "no identity" on every row.
  }
  return map;
}
