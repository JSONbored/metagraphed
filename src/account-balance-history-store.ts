// The account balance-history store contract -- the native seam
// /accounts/{ss58}/balance/history reads through. Same shape discipline as
// selectedAccountLocksStore: a key ABSENT from the env means "no store",
// which the builder renders as the schema-stable decline; a key present with
// the wrong shape is a configuration error worth throwing on.
//
// Its PostgreSQL implementation is src/db/state-balance-days.ts, over
// state.balance_days (migration 0070): one row per account per UTC day the
// balance changed, free/reserved/frozen in rao.

/** One stored day, the amounts in rao as decimal text (bigint columns). */
export interface BalanceDayRow {
  day: string;
  free: string;
  reserved: string;
  frozen: string;
  block_number: string;
  /** True for the newest row before the window, carried in. */
  carried: boolean;
}

export interface BalanceHistoryRead {
  /** The carried row (when one exists) first, then the window's rows,
   * oldest first. */
  rows: BalanceDayRow[];
  /** The earliest day the table holds for any account, or null when it
   * holds none. */
  captured_from: string | null;
}

export interface BalanceHistoryStore {
  /** One account's days from `since` through `through` (UTC dates,
   * inclusive), with the newest row before `since`. */
  read(
    account: string,
    since: string,
    through: string,
  ): Promise<BalanceHistoryRead>;
}

export function selectedBalanceHistoryStore(
  env: unknown,
): BalanceHistoryStore | null {
  if (!env || typeof env !== "object" || !("BALANCE_HISTORY_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).BALANCE_HISTORY_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).read !== "function"
  )
    throw new TypeError("Invalid native balance history store");
  return store as BalanceHistoryStore;
}
