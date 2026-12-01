// Users on PostgreSQL (migrations/postgres/0070_users_and_usage.sql): one row
// a user in app.users, keyed (kind, id). A wallet signs in as kind `rpc`, a
// GitHub account as kind `github`, and each kind keeps its own id sequence --
// the sequence its sign-in table has always drawn from, so an id this store
// allocates is one no earlier sign-in ever held.
//
// Every call is one short transaction on the application's pool; a failure is
// thrown to the caller, which answers it as a store that could not answer.

import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import type { AccountKind } from "./account-kind.ts";
import type { ApiTier } from "./api-tiers.ts";

export interface WalletUser {
  id: number;
  ss58: string;
  tier: string;
}

export interface GithubUser {
  id: number;
  github_login: string;
  tier: string;
}

export interface AccountUserStore {
  /** The wallet's user, created on its first sign-in; every sign-in stamps
   * its last login. */
  signInWallet(ss58: string, nowMs: number): Promise<WalletUser>;
  /** The GitHub account's user, created on its first sign-in; every sign-in
   * stamps its login name and last login. */
  signInGithub(
    githubUserId: number,
    githubLogin: string,
    nowMs: number,
  ): Promise<GithubUser>;
  /** The user's current tier, or null for no such user. */
  tier(kind: AccountKind, id: number): Promise<string | null>;
  /** Move a wallet user to a tier; the count of its live keys, which carry
   * the account's tier and so move with it, or null for no such user. */
  promote(ss58: string, tier: ApiTier): Promise<number | null>;
}

/** The sequence each kind's ids are drawn from (see the file header). */
const ID_SEQUENCE: Readonly<Record<AccountKind, string>> = Object.freeze({
  rpc: "app.rpc_accounts_id_seq",
  github: "app.github_accounts_id_seq",
});

function userId(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new TypeError("the user store answered no user id");
  return id;
}

export function createPgAccountUsers(
  runtime: Pick<PgStoreRuntime, "transaction">,
): AccountUserStore {
  return {
    async signInWallet(ss58, nowMs) {
      const at = new Date(nowMs);
      const row = await runtime.transaction((tx) =>
        tx.first<{ id: unknown; ss58: string; tier: string }>(
          "INSERT INTO app.users (kind, id, ss58, created_at, last_login_at) " +
            `VALUES ('rpc', nextval('${ID_SEQUENCE.rpc}'), ?, ?, ?) ` +
            "ON CONFLICT (ss58) DO UPDATE SET last_login_at = EXCLUDED.last_login_at " +
            "RETURNING id::text AS id, ss58, tier",
          [ss58, at, at],
        ),
      );
      if (!row) throw new Error("the user store answered no user");
      return { id: userId(row.id), ss58: row.ss58, tier: row.tier };
    },

    async signInGithub(githubUserId, githubLogin, nowMs) {
      const at = new Date(nowMs);
      const row = await runtime.transaction((tx) =>
        tx.first<{ id: unknown; github_login: string; tier: string }>(
          "INSERT INTO app.users " +
            "(kind, id, github_user_id, github_login, created_at, last_login_at) " +
            `VALUES ('github', nextval('${ID_SEQUENCE.github}'), ?, ?, ?, ?) ` +
            "ON CONFLICT (github_user_id) DO UPDATE " +
            "SET github_login = EXCLUDED.github_login, last_login_at = EXCLUDED.last_login_at " +
            "RETURNING id::text AS id, github_login, tier",
          [githubUserId, githubLogin, at, at],
        ),
      );
      if (!row) throw new Error("the user store answered no user");
      return {
        id: userId(row.id),
        github_login: row.github_login,
        tier: row.tier,
      };
    },

    async tier(kind, id) {
      const row = await runtime.transaction((tx) =>
        tx.first<{ tier: string }>(
          "SELECT tier FROM app.users WHERE kind = ? AND id = ?",
          [kind, id],
        ),
      );
      return row ? row.tier : null;
    },

    async promote(ss58, tier) {
      return runtime.transaction(async (tx) => {
        const user = await tx.first<{ id: unknown }>(
          "UPDATE app.users SET tier = ? WHERE kind = 'rpc' AND ss58 = ? " +
            "RETURNING id::text AS id",
          [tier, ss58],
        );
        if (!user) return null;
        const live = await tx.first<{ n: unknown }>(
          "SELECT count(*)::int AS n FROM app.account_api_keys " +
            "WHERE account_kind = 'rpc' AND account_id = ? AND revoked_at IS NULL",
          [userId(user.id)],
        );
        return Number(live?.n ?? 0);
      });
    },
  };
}
