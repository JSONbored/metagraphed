// Usage counters on PostgreSQL (migrations/postgres/0083_users_and_usage.sql):
// each user's requests per day and route (app.usage_daily), and every
// request's route family and cost shape per day (app.route_usage_daily) with
// the receipts that make a replayed batch land once (app.route_usage_receipts).
// Counters are bigint and their arithmetic is the database's.

import { createHash, randomUUID } from "node:crypto";
import { boundLockWaits } from "./pg-lock-bounds.ts";
import { isPgConnectionError as connectionFailure } from "./pg-connection-error.ts";
import { PgRuntimeAtCapacityError } from "./pg-admission.ts";
import { asAccountKind, type AccountKind } from "./account-kind.ts";
import { shiftIsoDate } from "./iso-date-window.ts";
import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import type { PgTransaction } from "./pg-pool.ts";
import type { UsageRollupBucket } from "./usage-rollup.ts";

/** How long a batch's receipt is honoured: a replay after it is refused. */
const RECEIPT_TTL_MS = 600_000;

/**
 * How long a rollup refused at admission waits before its one retry: 1 to 2 s.
 *
 * A refusal ran no statement, so the retry cannot double a count. The pool is
 * full in bursts every 20 minutes that each last a few seconds, held by chain
 * writes of 0.5 to 2 s (2026-12-03), so a retry a second or two later usually
 * finds a slot; the fire-and-forget caller is never held more than 2 s for it.
 */
export function capacityRetryMs(random: () => number = Math.random): number {
  return 1_000 + Math.floor(random() * 1_000);
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
/** The most buckets one batch may carry. */
const MAX_BATCH_BUCKETS = 10_000;

/** The same lock keys the previous release took for each row, so while both
 * serve, the two never write one row in opposite orders. */
async function lock(tx: PgTransaction, key: readonly unknown[]) {
  await tx.query<{ pg_advisory_xact_lock: null }>(
    "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(?,0))",
    [JSON.stringify(key)],
  );
}

/** A calendar day in `YYYY-MM-DD`, and no other string. */
export function isCalendarDay(value: unknown): value is string {
  return typeof value === "string" && shiftIsoDate(value, 0) === value;
}

/** A bucket a counter can hold: a calendar day, a positive whole count and a
 * whole keyed count. Any other is left out of its batch, never failing it. */
function storable(bucket: UsageRollupBucket): boolean {
  return (
    isCalendarDay(bucket.day) &&
    Number.isSafeInteger(bucket.request_count) &&
    bucket.request_count > 0 &&
    Number.isSafeInteger(bucket.keyed_count) &&
    bucket.keyed_count >= 0
  );
}

function bytes(value: string): Buffer {
  return Buffer.from(value);
}

export function createPgAccountUsage(
  runtime: Pick<PgStoreRuntime, "transaction">,
) {
  return {
    async increment(input: {
      accountKind: AccountKind;
      accountId: number;
      day: string;
      route: string;
      rejected: boolean;
    }): Promise<void> {
      if (
        !asAccountKind(input.accountKind) ||
        !Number.isSafeInteger(input.accountId) ||
        input.accountId <= 0 ||
        !isCalendarDay(input.day)
      )
        throw new TypeError("Invalid usage input");
      await runtime.transaction(async (tx) => {
        // Each key's lock is waited for a few seconds at most
        // (src/pg-lock-bounds.ts).
        await boundLockWaits(tx);
        await lock(tx, [
          "account-usage",
          input.accountKind,
          String(input.accountId),
          input.day,
          input.route,
        ]);
        await tx.run(
          "INSERT INTO app.usage_daily " +
            "(user_kind, user_id, day, route, request_count, rejected_count) " +
            "VALUES (?, ?, ?::date, ?, ?, ?) " +
            "ON CONFLICT (user_kind, user_id, day, route) DO UPDATE SET " +
            "request_count = usage_daily.request_count + EXCLUDED.request_count, " +
            "rejected_count = usage_daily.rejected_count + EXCLUDED.rejected_count",
          [
            input.accountKind,
            input.accountId,
            input.day,
            input.route,
            input.rejected ? 0 : 1,
            input.rejected ? 1 : 0,
          ],
        );
      });
    },

    async writeRollup(
      buckets: readonly UsageRollupBucket[],
      deps: {
        batchId?: string;
        now?: () => number;
        wait?: (ms: number) => Promise<void>;
      } = {},
    ): Promise<void> {
      if (buckets.length > MAX_BATCH_BUCKETS)
        throw new RangeError("Usage batch exceeds its bucket bound");
      const kept = buckets.filter(storable);
      if (kept.length === 0) return;
      const groups = new Map<
        string,
        { bucket: UsageRollupBucket; requests: bigint; keyed: bigint }
      >();
      for (const bucket of kept) {
        const key = JSON.stringify([
          bucket.day,
          bucket.family,
          bucket.cost_shape,
        ]);
        const group = groups.get(key) ?? {
          bucket,
          requests: 0n,
          keyed: 0n,
        };
        group.requests += BigInt(bucket.request_count);
        group.keyed += BigInt(bucket.keyed_count);
        groups.set(key, group);
      }
      // One order for every writer's row locks, so two batches never wait on
      // each other in a cycle.
      const values = [...groups.values()].sort(
        (a, b) =>
          Buffer.compare(bytes(a.bucket.day), bytes(b.bucket.day)) ||
          Buffer.compare(bytes(a.bucket.family), bytes(b.bucket.family)) ||
          Buffer.compare(
            bytes(a.bucket.cost_shape),
            bytes(b.bucket.cost_shape),
          ),
      );
      const batchId = deps.batchId ?? randomUUID();
      const digest = createHash("sha256")
        .update(JSON.stringify(kept))
        .digest("hex");
      const expiresAt = new Date((deps.now ?? Date.now)() + RECEIPT_TTL_MS);
      const apply = () =>
        runtime.transaction(async (tx) => {
          await boundLockWaits(tx);
          await lock(tx, ["usage-batch", batchId]);
          await tx.run(
            "WITH expired AS (SELECT batch_id FROM app.route_usage_receipts " +
              "WHERE expires_at < pg_catalog.clock_timestamp() ORDER BY expires_at LIMIT 200 " +
              "FOR UPDATE SKIP LOCKED) " +
              "DELETE FROM app.route_usage_receipts target USING expired " +
              "WHERE target.batch_id = expired.batch_id",
          );
          await tx.run(
            "INSERT INTO app.route_usage_receipts (batch_id, digest, expires_at, applied) " +
              "SELECT ?, decode(?, 'hex'), ?, false " +
              "WHERE ?::timestamptz >= pg_catalog.clock_timestamp() " +
              "ON CONFLICT (batch_id) DO NOTHING",
            [batchId, digest, expiresAt, expiresAt],
          );
          const receipt = await tx.first<{
            digest: string;
            applied: boolean;
            live: boolean;
          }>(
            "SELECT encode(digest, 'hex') AS digest, applied, " +
              "expires_at >= pg_catalog.clock_timestamp() AS live " +
              "FROM app.route_usage_receipts WHERE batch_id = ? FOR UPDATE",
            [batchId],
          );
          if (!receipt || receipt.digest !== digest)
            throw new Error("Usage rollup batch was not acknowledged");
          if (receipt.applied) return;
          if (!receipt.live) throw new Error("Usage rollup batch expired");
          for (const value of values) {
            await lock(tx, [
              "usage-rollup",
              value.bucket.day,
              value.bucket.family,
              value.bucket.cost_shape,
            ]);
            await tx.run(
              "INSERT INTO app.route_usage_daily " +
                "(day, route_family, cost_shape, request_count, keyed_count) " +
                "VALUES (?::date, ?, ?, ?, ?) " +
                "ON CONFLICT (day, route_family, cost_shape) DO UPDATE SET " +
                "request_count = route_usage_daily.request_count + EXCLUDED.request_count, " +
                "keyed_count = route_usage_daily.keyed_count + EXCLUDED.keyed_count",
              [
                value.bucket.day,
                value.bucket.family,
                value.bucket.cost_shape,
                value.requests.toString(),
                value.keyed.toString(),
              ],
            );
          }
          await tx.run(
            "UPDATE app.route_usage_receipts SET applied = true WHERE batch_id = ?",
            [batchId],
          );
        });
      try {
        await apply();
      } catch (error) {
        // This receipt-guarded operation is safe even when COMMIT succeeded
        // but its reply was lost. Every retry keeps the original ID, payload
        // hash and expiry; other account mutations never retry implicitly.
        // A refusal at admission reached nothing, and waits longer, for the
        // pool's holders to turn over. Either way the batch retries once.
        const refused = error instanceof PgRuntimeAtCapacityError;
        if (!refused && !connectionFailure(error)) throw error;
        await (deps.wait ?? sleep)(
          refused ? capacityRetryMs() : 250 + Math.floor(Math.random() * 250),
        );
        await apply();
      }
    },
  };
}
