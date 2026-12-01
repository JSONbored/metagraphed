import { randomUUID } from "node:crypto";
import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import type { RpcUsageEvent } from "./rpc-usage-capture.ts";
import { usageDataPoint } from "./rpc-usage-capture.ts";
import { createNativeWorkGroup } from "./native-work-group.ts";
import {
  createPgRpcUsageLatestReader,
  createPgRpcUsageReader,
} from "./pg-rpc-usage-reader.ts";
import { RPC_USAGE_STALENESS_LOOKBACK_MS } from "./rpc-usage-store.ts";
import { isPgExceptionalTextKey } from "./pg-sql.ts";

export interface PgRpcUsageOptions {
  maxPending: number;
  maxPendingBytes: number;
  batchSize: number;
  retentionDays: number;
  executionTimeoutMillis: number;
  drainTimeoutMillis: number;
  now?: () => number;
  id?: () => string;
}
type Pending = { values: unknown[]; bytes: number };
const day = 86400000;
function bounded(value: number, min: number, max: number, name: string) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError(`Invalid native RPC ${name}`);
}

/** A finite in-memory handoff. Accepted rows become durable only after flush. */
export function createPgRpcUsageStore(
  runtime: Pick<PgStoreRuntime, "transaction">,
  options: PgRpcUsageOptions,
) {
  bounded(options.maxPending, 1, 100000, "pending count");
  bounded(options.maxPendingBytes, 1024, 64 * 1024 * 1024, "pending bytes");
  bounded(options.batchSize, 1, 500, "batch size");
  bounded(options.retentionDays, 31, 93, "retention");
  const maxPending = options.maxPending,
    maxBytes = options.maxPendingBytes;
  const batchSize = options.batchSize,
    retention = options.retentionDays * day;
  const drainTimeout = options.drainTimeoutMillis;
  const now = options.now ?? Date.now,
    id = options.id ?? randomUUID;
  const work = createNativeWorkGroup({ name: "Native RPC usage", ...options });
  const pending: Pending[] = [];
  let bytes = 0,
    open = true,
    accepted = 0,
    persisted = 0,
    rejected = 0,
    failures = 0;
  let flushing: Promise<number> | undefined;
  let closing: Promise<void> | undefined;
  const stats = () => ({
    accepted,
    persisted,
    rejected,
    failures,
    pending: pending.length,
    pendingBytes: bytes,
  });
  const flush = (): Promise<number> => {
    if (flushing) return flushing;
    if (!pending.length) return Promise.resolve(0);
    const batch = pending.slice(0, batchSize);
    flushing = work
      .run(
        "flush",
        1,
        () => 0,
        (scope) =>
          scope.invoke(async () => {
            const values = batch.flatMap((entry) => entry.values);
            const tuples = batch.map(
              (_, i) =>
                `(${Array.from({ length: 12 }, (_, j) => `$${i * 12 + j + 1}`).join(",")})`,
            );
            await runtime.transaction(async (transaction) => {
              await transaction.run(
                `INSERT INTO app.rpc_requests
          (event_id,occurred_at,pool,network,endpoint_id,provider,cache,ok,attempts,latency_ms,status,sample_weight)
          SELECT event_id::uuid,to_timestamp(occurred_at::bigint / 1000.0),pool,network,nullif(endpoint_id,''),nullif(provider,''),cache,ok::boolean,attempts::integer,latency_ms::integer,status::smallint,sample_weight::bigint
          FROM (VALUES ${tuples.join(",")}) AS incoming(event_id,occurred_at,pool,network,endpoint_id,provider,cache,ok,attempts,latency_ms,status,sample_weight)
          ON CONFLICT (event_id) DO NOTHING`,
                values,
              );
            });
            pending.splice(0, batch.length);
            bytes -= batch.reduce((sum, entry) => sum + entry.bytes, 0);
            persisted += batch.length;
            return batch.length;
          }),
      )
      .catch((error) => {
        failures++;
        throw error;
      })
      .finally(() => {
        flushing = undefined;
      });
    return flushing;
  };
  return {
    load: createPgRpcUsageReader(runtime),
    latest: createPgRpcUsageLatestReader(
      runtime,
      RPC_USAGE_STALENESS_LOOKBACK_MS,
    ),
    stats,
    record(event: RpcUsageEvent): boolean {
      try {
        if (!open || pending.length >= maxPending)
          throw new Error("RPC admission closed");
        if (
          !["public", "fullnode"].includes(event.pool) ||
          !["hit", "miss", "bypass"].includes(event.cache)
        )
          throw new Error("Invalid RPC dimensions");
        const stamp = now();
        bounded(stamp, 0, Number.MAX_SAFE_INTEGER, "timestamp");
        const point = usageDataPoint(event);
        // Identities are text: one PostgreSQL text cannot hold (a NUL or a
        // lone surrogate) is refused here rather than failing its batch.
        const keys = point.blobs.slice(1, 4).map((value) => {
          if (typeof value !== "string" || isPgExceptionalTextKey(value))
            throw new TypeError("Invalid RPC identity");
          return value;
        });
        // Attempts and status are whole numbers by construction; a latency
        // reading is kept to the millisecond.
        const [, attempts, latency, status] = point.doubles as [
          number,
          number,
          number,
          number,
        ];
        bounded(attempts, 0, 2147483647, "attempts");
        bounded(status, 0, 999, "status");
        const latencyMs = Math.round(latency);
        bounded(latencyMs, 0, 2147483647, "latency");
        const size = new TextEncoder().encode(keys.join("")).length + 256;
        if (size > 16384 || bytes + size > maxBytes)
          throw new Error("RPC byte budget exceeded");
        const eventId = id();
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            eventId,
          )
        )
          throw new Error("Invalid native RPC id");
        pending.push({
          bytes: size,
          values: [
            eventId,
            String(stamp),
            event.pool,
            ...keys,
            event.cache,
            point.doubles[0] === 1,
            attempts,
            latencyMs,
            status,
            "1",
          ],
        });
        bytes += size;
        accepted++;
        return true;
      } catch {
        rejected++;
        return false;
      }
    },
    flush,
    async prune(stamp = now()): Promise<number> {
      bounded(stamp, retention, Number.MAX_SAFE_INTEGER, "retention timestamp");
      return work.run(
        "prune",
        1,
        () => 0,
        (scope) =>
          scope.invoke(() =>
            runtime.transaction(async (transaction) => {
              // Every pool by age: no archive keeps a copy to wait for.
              const rows = await transaction.query<{ removed: number }>(
                `WITH gone AS (DELETE FROM app.rpc_requests WHERE event_id IN (
                   SELECT event_id FROM app.rpc_requests
                   WHERE occurred_at < to_timestamp($1::bigint / 1000.0)
                   ORDER BY occurred_at LIMIT 10000) RETURNING 1)
                 SELECT count(*)::int AS removed FROM gone`,
                [String(stamp - retention)],
              );
              if (
                rows.length !== 1 ||
                !Number.isInteger(rows[0].removed) ||
                rows[0].removed < 0 ||
                rows[0].removed > 10000
              )
                throw new Error("Invalid native RPC retention receipt");
              return rows[0].removed;
            }),
          ),
      );
    },
    close(): Promise<void> {
      open = false;
      if (closing) return closing;
      let expired = false;
      let timer: ReturnType<typeof setTimeout>;
      const drain = (async () => {
        while (pending.length) {
          if (expired) throw new Error("Native RPC drain deadline exceeded");
          if ((await flush()) === 0 && pending.length)
            throw new Error("Native RPC flush remains in flight");
        }
        await work.close();
      })();
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(
            new Error(
              "Native RPC drain deadline exceeded; pending rows retained",
            ),
          );
        }, drainTimeout);
      });
      closing = Promise.race([drain, deadline]).finally(() =>
        clearTimeout(timer),
      );
      void drain
        .catch(() => {})
        .finally(() => {
          if (expired) closing = undefined;
        });
      void closing.catch(() => {
        if (!expired) closing = undefined;
      });
      return closing;
    },
  };
}
