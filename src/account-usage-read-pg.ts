// Usage reads on PostgreSQL (migrations/postgres/0083_users_and_usage.sql).
// Each list is in its natural key's order, and a sum is the database's own
// over bigint counters.

import type { AccountKind } from "./account-kind.ts";
import type { PgStoreRuntime } from "./pg-store-runtime.ts";

/** One of a user's days on one route. */
export interface AccountUsageRow {
  day: string;
  route: string;
  request_count: number;
  rejected_count: number;
}

/** One user's day on one route, for the review queue. */
export interface AccountAnomalyRow {
  account_id: number;
  account_kind: AccountKind;
  day: string;
  route: string;
  request_count: number;
}

/** Requests by cost shape, or by route family and cost shape. */
export interface AccountRollupRow {
  route_family?: string;
  cost_shape: string;
  request_count: number;
  keyed_count: number;
}

/** The family readout's row bound. */
const FAMILY_ROWS = 500;

export function createPgAccountUsageReaders(
  runtime: Pick<PgStoreRuntime, "transaction">,
) {
  return {
    async accountRows(
      accountId: number,
      since: string,
      kind: AccountKind,
    ): Promise<AccountUsageRow[]> {
      // #11573's collision class: github id N and rpc id N share the numeric
      // range, so an account's own dashboard must never read across kinds.
      const rows = await runtime.transaction((tx) =>
        tx.query<{
          day: string;
          route: string;
          requests: string;
          rejected: string;
        }>(
          "SELECT to_char(day, 'YYYY-MM-DD') AS day, route, " +
            "request_count::text AS requests, rejected_count::text AS rejected " +
            "FROM app.usage_daily WHERE user_kind = ? AND user_id = ? AND day >= ?::date " +
            "ORDER BY day DESC, route",
          [kind, accountId, since],
        ),
      );
      return rows.map((row) => ({
        day: row.day,
        route: row.route,
        request_count: Number(row.requests),
        rejected_count: Number(row.rejected),
      }));
    },

    async anomalyRows(since: string): Promise<AccountAnomalyRow[]> {
      const rows = await runtime.transaction((tx) =>
        tx.query<{
          account: string;
          kind: AccountKind;
          day: string;
          route: string;
          requests: string;
        }>(
          "SELECT user_id::text AS account, user_kind AS kind, " +
            "to_char(day, 'YYYY-MM-DD') AS day, route, request_count::text AS requests " +
            "FROM app.usage_daily WHERE day >= ?::date " +
            "ORDER BY user_kind, user_id, day, route",
          [since],
        ),
      );
      return rows.map((row) => ({
        account_id: Number(row.account),
        account_kind: row.kind,
        day: row.day,
        route: row.route,
        request_count: Number(row.requests),
      }));
    },

    async rollupRows(
      since: string,
      groupBy: "family" | "shape",
    ): Promise<AccountRollupRow[]> {
      const shape = groupBy === "shape";
      // Largest first; a tie keeps its key's order.
      const rows = await runtime.transaction((tx) =>
        tx.query<{
          route_family?: string;
          cost_shape: string;
          requests: string;
          keyed: string;
        }>(
          shape
            ? "SELECT cost_shape, sum(request_count)::text AS requests, " +
                "sum(keyed_count)::text AS keyed FROM app.route_usage_daily " +
                "WHERE day >= ?::date GROUP BY cost_shape " +
                "ORDER BY sum(request_count) DESC, cost_shape"
            : "SELECT route_family, cost_shape, sum(request_count)::text AS requests, " +
                "sum(keyed_count)::text AS keyed FROM app.route_usage_daily " +
                "WHERE day >= ?::date GROUP BY route_family, cost_shape " +
                `ORDER BY sum(request_count) DESC, route_family, cost_shape LIMIT ${FAMILY_ROWS}`,
          [since],
        ),
      );
      return rows.map((row) => ({
        ...(shape ? {} : { route_family: row.route_family }),
        cost_shape: row.cost_shape,
        request_count: Number(row.requests),
        keyed_count: Number(row.keyed),
      }));
    },
  };
}
