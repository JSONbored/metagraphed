import type { PgTransaction } from "./pg-pool.ts";

/**
 * The most a native transaction waits for one lock, and the most it may sit
 * idle between its own statements, before PostgreSQL ends it.
 *
 * A waiter holds a pool slot for as long as it waits. Under the pool's
 * statement timeout alone (30 s) one transaction holding a hot lock -- the
 * queue's capacity row, the cron policy row, a rate-limit key -- let every
 * waiter behind it keep its slot for 30 s, until the pool was full and every
 * data route answered "at capacity" (2026-12-01, 08:09 to 09:15Z). Bounded
 * here, a waiter fails in a few seconds and frees its slot, and a holder whose
 * process stops issuing statements (an event-loop stall mid-transaction) is
 * ended by the server instead of holding the lock while it waits.
 */
export const NATIVE_LOCK_TIMEOUT_MS = 3000;
export const NATIVE_IDLE_IN_TRANSACTION_MS = 10000;

/** Bound this transaction's lock waits and idle time; local to it. */
export const BOUND_LOCK_WAITS_SQL =
  "SELECT set_config('lock_timeout', ?, true) AS lock_timeout, " +
  "set_config('idle_in_transaction_session_timeout', ?, true) AS idle_timeout";

export const BOUND_LOCK_WAITS_VALUES: readonly string[] = Object.freeze([
  `${NATIVE_LOCK_TIMEOUT_MS}ms`,
  `${NATIVE_IDLE_IN_TRANSACTION_MS}ms`,
]);

export async function boundLockWaits(tx: PgTransaction): Promise<void> {
  await tx.query(BOUND_LOCK_WAITS_SQL, [...BOUND_LOCK_WAITS_VALUES]);
}
