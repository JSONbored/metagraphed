import type { AccountUserStore } from "./account-users-pg.ts";
import type { AccountBlockLedger } from "./account-block-pg.ts";
import type { PgDailyQuotaStore } from "./pg-daily-quota.ts";
import type { createPgAccountUsage } from "./account-usage-pg.ts";
import type { createPgAccountUsageReaders } from "./account-usage-read-pg.ts";
import type { AccountApiKeyStore } from "./account-api-keys.ts";

/** The account family on the application's own database: users, their keys,
 * usage, quota and blocks, each a typed capability over the typed tables
 * (migrations/postgres/0076_users_and_usage.sql). No SQL crosses this seam. */
export interface AccountStateStore {
  users: AccountUserStore;
  usage: ReturnType<typeof createPgAccountUsage> &
    ReturnType<typeof createPgAccountUsageReaders>;
  quota: PgDailyQuotaStore;
  blocks: AccountBlockLedger;
  keys: AccountApiKeyStore;
}

/** Every capability and the methods each must carry. */
const CAPABILITIES: Readonly<
  Record<keyof AccountStateStore, readonly string[]>
> = Object.freeze({
  users: ["signInWallet", "signInGithub", "tier", "promote"],
  usage: [
    "increment",
    "writeRollup",
    "accountRows",
    "anomalyRows",
    "rollupRows",
  ],
  quota: ["spend", "spent"],
  blocks: ["read", "block", "unblock", "active", "current"],
  keys: ["mint", "list", "revoke", "authenticate"],
});

export function selectedAccountStateStore(
  env: unknown,
): AccountStateStore | null {
  if (!env || typeof env !== "object" || !("ACCOUNT_STATE_STORE" in env))
    return null;
  const store = env.ACCOUNT_STATE_STORE;
  if (!store || typeof store !== "object")
    throw new TypeError("Native account state capability is incomplete");
  for (const [name, methods] of Object.entries(CAPABILITIES)) {
    const capability: unknown = Reflect.get(store, name);
    if (
      !capability ||
      typeof capability !== "object" ||
      methods.some(
        (method) => typeof Reflect.get(capability, method) !== "function",
      )
    )
      throw new TypeError(`Native account ${name} capability is incomplete`);
  }
  return store as AccountStateStore;
}
