// The account-storage store contract -- the native seam two account answers
// read raw storage through: what holds an account's balance
// (/accounts/{ss58}/balance) and the proxy calls announced for or by it
// (/accounts/{ss58}/proxies). Same shape discipline as selectedAutostakeStore:
// a key ABSENT from the env means "no store", which the loaders render as
// null; a key present with the wrong shape is a configuration error worth
// throwing on.

/** One Balances item's newest whole read for one account: the block, and the
 * stored list as the producer decoded it (null when the account has none). */
export interface BalanceReasonsRead {
  block_number: number;
  value: unknown;
}

export interface BalanceHoldsRead {
  /** Null when no completed pass has read the item. */
  holds: BalanceReasonsRead | null;
  freezes: BalanceReasonsRead | null;
}

export interface ProxyAnnouncementsRead {
  block_number: number;
  /** One entry per delegate with announcements: its key parts and its value. */
  entries: Array<{ key: unknown; value: unknown }>;
}

export interface AccountStorageStore {
  holds(ss58: string): Promise<BalanceHoldsRead>;
  /** The entries that name the account, or null before the item's first read. */
  announcements(ss58: string): Promise<ProxyAnnouncementsRead | null>;
}

export function selectedAccountStorageStore(
  env: unknown,
): AccountStorageStore | null {
  if (!env || typeof env !== "object" || !("ACCOUNT_STORAGE_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).ACCOUNT_STORAGE_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).holds !== "function" ||
    typeof (store as Record<string, unknown>).announcements !== "function"
  )
    throw new TypeError("Invalid native account storage store");
  return store as AccountStorageStore;
}
