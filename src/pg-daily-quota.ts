// Daily quota on PostgreSQL (app.quota_daily,
// migrations/postgres/0083_users_and_usage.sql): cost units a user spent in a
// UTC day. Every cost is a whole number of units (src/route-cost-weights.ts),
// so the counter is a bigint and the arithmetic is exact.

import { asAccountKind, type AccountKind } from "./account-kind.ts";
import { boundLockWaits } from "./pg-lock-bounds.ts";
import { applyQuotaSpend, utcDayKey } from "./daily-quota.ts";
import type { DailyQuotaStore } from "./daily-quota-store.ts";
import type { PgKvRuntime } from "./pg-kv.ts";

export interface PgDailyQuotaStore extends DailyQuotaStore {
  /** The units a user has spent on a UTC day (`YYYY-MM-DD`). */
  spent(
    accountKind: AccountKind,
    accountId: number,
    day: string,
  ): Promise<number>;
}

/** A spend is one guarded upsert: it lands only while the day's total stays
 * within the limit, so a refused spend costs nothing. */
export function createPgDailyQuota(
  runtime: Pick<PgKvRuntime, "transaction">,
): PgDailyQuotaStore {
  return {
    async spend({ accountId, accountKind, cost, limit, nowMs }) {
      if (
        !Number.isSafeInteger(accountId) ||
        accountId <= 0 ||
        !asAccountKind(accountKind) ||
        !Number.isSafeInteger(cost) ||
        cost < 0 ||
        !Number.isSafeInteger(limit) ||
        limit <= 0
      ) {
        throw new TypeError("Invalid daily quota input");
      }
      const day = utcDayKey(nowMs);
      if (cost > limit) return applyQuotaSpend(0, cost, limit, nowMs);
      return runtime.transaction(async (tx) => {
        // A key's lock is waited for a few seconds at most (src/pg-lock-bounds.ts).
        await boundLockWaits(tx);
        // The same lock the previous release took for this row, so while both
        // serve, the two never write it in opposite orders.
        await tx.query(
          "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(?,0))",
          [
            JSON.stringify([
              "metagraphed:daily-quota",
              accountKind,
              String(accountId),
              day,
            ]),
          ],
        );
        const spent = await tx.first<{ units_spent: string }>(
          "INSERT INTO app.quota_daily (user_kind, user_id, day, units_spent, updated_at) " +
            "VALUES (?, ?, ?::date, ?, ?) " +
            "ON CONFLICT (user_kind, user_id, day) DO UPDATE " +
            "SET units_spent = quota_daily.units_spent + EXCLUDED.units_spent, " +
            "updated_at = EXCLUDED.updated_at " +
            "WHERE quota_daily.units_spent + EXCLUDED.units_spent <= ? " +
            "RETURNING units_spent::text AS units_spent",
          [accountKind, accountId, day, cost, new Date(nowMs), limit],
        );
        if (spent)
          return applyQuotaSpend(
            Number(spent.units_spent) - cost,
            cost,
            limit,
            nowMs,
          );
        // Over the limit: the counter stands, and the refusal reports it. A
        // refused upsert has a row to refuse on, so a missing one is a store
        // that answered nothing, never a balance of zero.
        const current = await tx.first<{ units_spent: string }>(
          "SELECT units_spent::text AS units_spent FROM app.quota_daily " +
            "WHERE user_kind = ? AND user_id = ? AND day = ?::date",
          [accountKind, accountId, day],
        );
        if (!current)
          throw new Error(
            "the quota store answered neither a spend nor a balance",
          );
        return applyQuotaSpend(Number(current.units_spent), cost, limit, nowMs);
      });
    },

    async spent(accountKind, accountId, day) {
      const row = await runtime.transaction((tx) =>
        tx.first<{ units_spent: string }>(
          "SELECT units_spent::text AS units_spent FROM app.quota_daily " +
            "WHERE user_kind = ? AND user_id = ? AND day = ?::date",
          [accountKind, accountId, day],
        ),
      );
      return Number(row?.units_spent ?? 0);
    },
  };
}
