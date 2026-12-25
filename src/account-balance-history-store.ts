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
  frozen: string | null;
  misc_frozen?: string | null;
  fee_frozen?: string | null;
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
  /** Bounds of stored changes for this account, independent of the page. */
  account_first_day?: string | null;
  account_last_day?: string | null;
  /** A full historical seed and every UTC close through this page. */
  verified_closes?: true;
  /** Raw block-zero balance fields. Null for an absent key in a verified
   * ledger, omitted while that snapshot is unavailable. */
  genesis_data?: string | null;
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

// ---------------------------------------------------------------------------
// The current balance: /accounts/{ss58}/balance on mainnet reads through
// this seam (state.balances, the same producer pass). Same discipline: a key
// ABSENT from the env means "no store", a key present with the wrong shape
// throws.
// ---------------------------------------------------------------------------

/** One account's current balance, amounts in rao as decimal text, with the
 * newest whole observation of the balances family it was read at. */
export interface CurrentBalanceRead {
  /** Null when the producer's newest pass holds no row for the account
   * (never funded, or reaped): a measured zero balance. */
  free: string | null;
  reserved: string | null;
  frozen: string | null;
  /** The newest whole balances observation: its block and wall time (ms). */
  observed_block: string;
  observed_ms: string;
}

/** Several accounts' current balances, all read against one observation of
 * the balances family in one statement. */
export interface CurrentBalancesRead {
  observed_block: string;
  observed_ms: string;
  /** One entry per account asked for, in the order asked. An account the
   * pass holds no row for has null amounts: a measured zero balance. */
  balances: Array<Pick<CurrentBalanceRead, "free" | "reserved" | "frozen">>;
}

export interface BalanceStore {
  /** The account's balance as of the newest whole balances observation, or
   * null while the producer has observed no whole pass. */
  current(account: string): Promise<CurrentBalanceRead | null>;
  /** The same read for several accounts at one observation, or null while
   * the producer has observed no whole pass. */
  currentMany(accounts: readonly string[]): Promise<CurrentBalancesRead | null>;
}

export function selectedBalanceStore(env: unknown): BalanceStore | null {
  if (!env || typeof env !== "object" || !("BALANCE_STORE" in env)) return null;
  const store = (env as Record<string, unknown>).BALANCE_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).current !== "function"
  )
    throw new TypeError("Invalid native balance store");
  return store as BalanceStore;
}
