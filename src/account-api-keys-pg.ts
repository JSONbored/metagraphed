// The API key store on PostgreSQL (migrations/postgres/0066_account_api_keys.sql),
// a key owned by its wallet user in app.users (0070_users_and_usage.sql).
//
// Every call is one short transaction on the application's pool, and every
// failure -- the pool at capacity, a statement timeout, a lost connection --
// is thrown to the caller, which answers it as a verifier that could not
// answer and never as a key that verified.

import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import {
  ACCOUNT_API_KEY_LIMIT,
  ACCOUNT_API_KEY_SCOPE,
  accountApiKeyDigest,
  accountApiKeySecretMatches,
  generateAccountApiKey,
  isAccountApiKeyId,
  type AccountApiKeyStore,
} from "./account-api-keys.ts";

/** The most keys one list returns: the live limit and a bounded tail of
 * revoked ones, newest first. */
const LIST_LIMIT = 100;

function epochMs(value: unknown): number | null {
  if (value == null) return null;
  const time =
    value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  return Number.isFinite(time) ? time : null;
}

/** An account's tier as stored, or the column's own default. */
function tierOf(value: unknown): string {
  return typeof value === "string" && value ? value : "free";
}

function isAccountId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function createPgAccountApiKeys(
  runtime: Pick<PgStoreRuntime, "transaction">,
): AccountApiKeyStore {
  return {
    async mint(accountId) {
      if (!isAccountId(accountId)) return { ok: false, reason: "no_account" };
      const { keyId, secret, key } = generateAccountApiKey();
      const digest = await accountApiKeyDigest(secret);
      return runtime.transaction(async (tx) => {
        // The user row's lock orders this account's mints, so two at once
        // cannot both pass the count below.
        const account = await tx.first<{ tier: unknown }>(
          "SELECT tier FROM app.users WHERE kind = 'rpc' AND id = ? FOR UPDATE",
          [accountId],
        );
        if (!account) return { ok: false, reason: "no_account" } as const;
        const live = await tx.first<{ n: unknown }>(
          "SELECT count(*)::int AS n FROM app.account_api_keys " +
            "WHERE account_id = ? AND revoked_at IS NULL",
          [accountId],
        );
        if (Number(live?.n ?? 0) >= ACCOUNT_API_KEY_LIMIT)
          return { ok: false, reason: "limit" } as const;
        const row = await tx.first<{ created_at: unknown }>(
          "INSERT INTO app.account_api_keys " +
            "(prefix, secret_sha256, account_id, scopes) " +
            "VALUES (?, decode(?, 'hex'), ?, ARRAY[?]::text[]) RETURNING created_at",
          [keyId, digest, accountId, ACCOUNT_API_KEY_SCOPE],
        );
        const createdAt = epochMs(row?.created_at);
        if (createdAt === null)
          throw new Error("the key store answered no creation time");
        return {
          ok: true,
          key,
          keyId,
          tier: tierOf(account.tier),
          createdAt,
        } as const;
      });
    },

    async list(accountId) {
      if (!isAccountId(accountId)) return [];
      const rows = await runtime.transaction((tx) =>
        tx.query<{
          prefix: unknown;
          tier: unknown;
          created_at: unknown;
          last_used_at: unknown;
          revoked_at: unknown;
        }>(
          "SELECT k.prefix, a.tier, k.created_at, k.last_used_at, k.revoked_at " +
            "FROM app.account_api_keys k " +
            "JOIN app.users a ON a.kind = k.account_kind AND a.id = k.account_id " +
            "WHERE k.account_kind = 'rpc' AND k.account_id = ? " +
            "ORDER BY k.created_at DESC, k.prefix LIMIT ?",
          [accountId, LIST_LIMIT],
        ),
      );
      return rows.flatMap((row) => {
        const createdAt = epochMs(row.created_at);
        if (!isAccountApiKeyId(row.prefix) || createdAt === null) return [];
        return [
          {
            keyId: row.prefix,
            tier: tierOf(row.tier),
            createdAt,
            lastUsedAt: epochMs(row.last_used_at),
            revokedAt: epochMs(row.revoked_at),
          },
        ];
      });
    },

    async revoke(accountId, keyId) {
      if (!isAccountId(accountId) || !isAccountApiKeyId(keyId)) return false;
      const row = await runtime.transaction((tx) =>
        tx.first(
          "UPDATE app.account_api_keys SET revoked_at = COALESCE(revoked_at, now()) " +
            "WHERE prefix = ? AND account_id = ? RETURNING prefix",
          [keyId, accountId],
        ),
      );
      return row !== null;
    },

    async authenticate({ keyId, secret }) {
      return runtime.transaction(async (tx) => {
        const row = await tx.first<{
          digest: unknown;
          revoked: unknown;
          account_id: unknown;
          tier: unknown;
          stale: unknown;
        }>(
          "SELECT encode(k.secret_sha256, 'hex') AS digest, " +
            "k.revoked_at IS NOT NULL AS revoked, k.account_id::text AS account_id, a.tier, " +
            "(k.last_used_at IS NULL OR k.last_used_at < now() - interval '1 minute') AS stale " +
            "FROM app.account_api_keys k " +
            "JOIN app.users a ON a.kind = k.account_kind AND a.id = k.account_id " +
            "WHERE k.prefix = ? AND ? = ANY (k.scopes)",
          [keyId, ACCOUNT_API_KEY_SCOPE],
        );
        // The secret is checked before anything else is said about the key, so
        // a prefix alone (it is public) learns nothing, not even revocation.
        if (!row || !(await accountApiKeySecretMatches(secret, row.digest)))
          return { status: "invalid" } as const;
        if (row.revoked !== false) return { status: "revoked" } as const;
        const accountId = Number(row.account_id);
        if (!isAccountId(accountId)) return { status: "invalid" } as const;
        // Last use is kept to the minute: at most one write a minute per key,
        // and only for a key that just verified.
        if (row.stale === true)
          await tx.run(
            "UPDATE app.account_api_keys SET last_used_at = now() " +
              "WHERE prefix = ? AND revoked_at IS NULL " +
              "AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')",
            [keyId],
          );
        return {
          status: "valid",
          keyId,
          accountId,
          tier: tierOf(row.tier),
        } as const;
      });
    },
  };
}
