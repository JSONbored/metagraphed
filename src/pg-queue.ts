import { createNativeWorkGroup } from "./native-work-group.ts";
import { randomUUID } from "node:crypto";
import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import type { PgTransaction } from "./pg-pool.ts";
import { BOUND_LOCK_WAITS_VALUES } from "./pg-lock-bounds.ts";
import {
  queueDelaySeconds,
  queueDelivery,
  type QueueDecision,
} from "./queue-delivery.ts";

export const PG_QUEUE_NAMES = [
  "probe-jobs",
  "webhook-deliveries",
  "sync-batches",
  "probe-jobs-dlq",
  "webhook-deliveries-dlq",
  "sync-batches-dlq",
] as const;
export type PgQueueName = (typeof PG_QUEUE_NAMES)[number];
type ContentType = "json" | "text" | "bytes";
export interface PgQueueSendOptions {
  contentType?: ContentType | "v8";
  delaySeconds?: number;
}
export interface PgQueueSendRequest extends PgQueueSendOptions {
  body: unknown;
}
export interface PgQueueLimits {
  maxMessages: number;
  maxBytes: number;
  leaseMilliseconds: number;
  executionTimeoutMillis: number;
  drainTimeoutMillis: number;
}
interface Policy {
  name: PgQueueName;
  max_batch_size: number;
  max_batch_timeout: number;
  max_retries: number;
  max_concurrency: number;
  retry_delay: number;
  dead_letter_queue: PgQueueName | null;
}
interface StoredMessage {
  id: string;
  body: Uint8Array;
  content_type: ContentType;
  created_at_ms: string | number;
  available_at_ms: string | number;
  attempts: number;
}
export interface PgQueueRunResult {
  status: "empty" | "waiting" | "capacity" | "delivered";
  acknowledged: number;
  retried: number;
  deadLettered: number;
  parked: number;
}
const policyValues = {
  "probe-jobs": [5, 15, 3, 2, 0, "probe-jobs-dlq"],
  "webhook-deliveries": [10, 5, 8, 4, 0, "webhook-deliveries-dlq"],
  "sync-batches": [10, 5, 5, 2, 0, "sync-batches-dlq"],
  "probe-jobs-dlq": [100, 30, 0, 1, 0, null],
  "webhook-deliveries-dlq": [100, 30, 0, 1, 0, null],
  "sync-batches-dlq": [100, 30, 100, 1, 600, null],
} as const;
/** Worker counts use the same reviewed concurrency as durable queue custody. */
export const PG_QUEUE_CONCURRENCY = Object.freeze(
  Object.fromEntries(
    PG_QUEUE_NAMES.map((name) => [name, policyValues[name][3]]),
  ) as Record<PgQueueName, number>,
);
const emptyResult = (status: PgQueueRunResult["status"]): PgQueueRunResult => ({
  status,
  acknowledged: 0,
  retried: 0,
  deadLettered: 0,
  parked: 0,
});
const nowSql =
  "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now";
const readySql = `SELECT COUNT(*) = 2 AND bool_and(tgenabled IN ('O','A')) AS ready
 FROM pg_catalog.pg_trigger WHERE tgrelid = to_regclass('jobs.messages') AND NOT tgisinternal
 AND tgname IN ('queue_payload_capacity','queue_payload_immutable')`;

/** One message and one batch on the native queue. Cloudflare Queues cap a message at
 * 128 KB and a batch at 256 KB; a message here is a PostgreSQL row, so the bound
 * is the queue's own capacity (limits.maxBytes), and these leave a single
 * indivisible sync group room to grow: nominator-positions' largest coldkey
 * reached 1,338 positions, 228 KB, on 2026-11-27. jobs.messages holds the same
 * cap (migration 0062): a body this accepts, the table must not refuse. */
export const NATIVE_QUEUE_MESSAGE_MAX_BYTES = 1024 * 1024;
export const NATIVE_QUEUE_BATCH_MAX_BYTES = 8 * 1024 * 1024;

function encode(body: unknown, type: ContentType): Buffer {
  let result: Buffer;
  if (type === "json") {
    const text = JSON.stringify(body);
    if (text === undefined)
      throw new TypeError("Queue body must be JSON serializable");
    result = Buffer.from(text, "utf8");
  } else if (type === "text") {
    if (typeof body !== "string")
      throw new TypeError("Text queue bodies must be strings");
    result = Buffer.from(body, "utf8");
  } else if (type === "bytes" && body instanceof ArrayBuffer) {
    result = Buffer.from(new Uint8Array(body));
  } else throw new TypeError("Queue content type does not match its body");
  if (result.length > NATIVE_QUEUE_MESSAGE_MAX_BYTES)
    throw new RangeError("Queue body exceeds 1 MiB");
  return result;
}
function decode(row: StoredMessage): unknown {
  if (row.content_type === "json")
    return JSON.parse(Buffer.from(row.body).toString("utf8"));
  if (row.content_type === "text")
    return Buffer.from(row.body).toString("utf8");
  return Uint8Array.from(row.body).buffer;
}

/** Durable transport only: callers provide the existing application queue handler. */
export async function createPgQueueTransport(
  runtime: Pick<PgStoreRuntime, "transaction">,
  limits: PgQueueLimits,
) {
  for (const [name, value, ceiling] of [
    ["maxMessages", limits.maxMessages, 100000],
    ["maxBytes", limits.maxBytes, 1073741824],
    ["leaseMilliseconds", limits.leaseMilliseconds, 3600000],
    ["executionTimeoutMillis", limits.executionTimeoutMillis, 3600000],
    ["drainTimeoutMillis", limits.drainTimeoutMillis, 3600000],
  ] as const)
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling)
      throw new RangeError(`Invalid queue ${name}`);
  if (limits.executionTimeoutMillis >= limits.leaseMilliseconds)
    throw new RangeError("Queue execution deadline must precede lease expiry");
  // No transaction takes a queue-wide lock up front. The capacity row is the
  // one row every enqueue and acknowledgement must update (jobs.count_payload),
  // so it is locked by the statement that inserts or deletes messages, and that
  // statement is each transaction's last before COMMIT: the row is held for one
  // statement, never across the transaction's other work or its round trips.
  // Holding it from the first statement serialized every enqueue, claim,
  // acknowledgement and metrics read behind whichever transaction was slowest,
  // until the pool filled (2026-12-01). The configuration and activation checks
  // read without a lock; every lock wait is bounded (src/pg-lock-bounds.ts).
  // A claim is serialized per queue instead, on its own jobs.queues row
  // (FOR NO KEY UPDATE, which a message's foreign-key check does not wait on),
  // so a queue's declared concurrency still holds across processes.
  const transact = <T>(operation: (tx: PgTransaction) => Promise<T>) =>
    runtime.transaction(
      async (tx) => {
        const guard = await tx.first<{
          max_messages: string | number | null;
          max_bytes: string | number | null;
          ready: boolean;
        }>(
          "SELECT set_config('lock_timeout', ?, true) AS lock_timeout, " +
            "set_config('idle_in_transaction_session_timeout', ?, true) AS idle_timeout, " +
            "(SELECT max_messages FROM jobs.capacity WHERE singleton) AS max_messages, " +
            "(SELECT max_bytes FROM jobs.capacity WHERE singleton) AS max_bytes, " +
            `(${readySql}) AS ready`,
          [...BOUND_LOCK_WAITS_VALUES],
        );
        if (
          guard?.max_messages == null ||
          Number(guard.max_messages) !== limits.maxMessages ||
          Number(guard.max_bytes) !== limits.maxBytes
        )
          throw new Error("Native queue capacity configuration differs");
        if (!guard.ready)
          throw new Error("Native queue schema is not activated");
        return operation(tx);
      },
      { isolation: "read committed" },
    );
  const policies = await runtime.transaction(async (tx) => {
    if (!(await tx.first<{ ready: boolean }>(readySql))?.ready)
      throw new Error("Native queue schema is not activated");
    await tx.run(
      "INSERT INTO jobs.capacity(singleton,max_messages,max_bytes) VALUES (true,?,?) ON CONFLICT(singleton) DO NOTHING",
      [limits.maxMessages, limits.maxBytes],
    );
    const capacity = await tx.first<{
      max_messages: string | number;
      max_bytes: string | number;
    }>("SELECT max_messages,max_bytes FROM jobs.capacity WHERE singleton");
    if (
      !capacity ||
      Number(capacity.max_messages) !== limits.maxMessages ||
      Number(capacity.max_bytes) !== limits.maxBytes
    )
      throw new Error("Native queue capacity configuration differs");
    const rows = await tx.query<Policy>(
      "SELECT * FROM jobs.queues ORDER BY name",
    );
    if (
      rows.length !== PG_QUEUE_NAMES.length ||
      rows.some(
        (row) =>
          !PG_QUEUE_NAMES.includes(row.name) ||
          JSON.stringify([
            row.max_batch_size,
            row.max_batch_timeout,
            row.max_retries,
            row.max_concurrency,
            row.retry_delay,
            row.dead_letter_queue,
          ]) !== JSON.stringify(policyValues[row.name]),
      )
    )
      throw new Error("Native queue policy inventory differs");
    return new Map(rows.map((row) => [row.name, row]));
  });
  const work = createNativeWorkGroup({
    name: "Native queue",
    executionTimeoutMillis: limits.executionTimeoutMillis,
    drainTimeoutMillis: limits.drainTimeoutMillis,
  });
  const admit = work.track;
  const policyFor = (queue: PgQueueName): Policy => {
    const policy = policies.get(queue);
    if (!policy) throw new Error("Unknown native queue");
    return policy;
  };
  const clock = async (tx: PgTransaction) =>
    Number((await tx.first<{ now: string | number }>(nowSql))!.now);
  const metrics = async (tx: PgTransaction, queue: PgQueueName) => {
    const now = await clock(tx);
    const row = await tx.first<{
      count: string;
      bytes: string;
      oldest: string | null;
    }>(
      `SELECT count(*)::text AS count,coalesce(sum(octet_length(m.body)),0)::text AS bytes,min(m.created_at_ms)::text AS oldest
       FROM jobs.messages m LEFT JOIN jobs.deliveries d ON d.id=m.delivery_id
       WHERE m.queue=? AND m.state='pending' AND m.available_at_ms<=?
         AND (d.id IS NULL OR d.expires_at_ms<=?)`,
      [queue, now, now],
    );
    return {
      backlogCount: Number(row!.count),
      backlogBytes: Number(row!.bytes),
      ...(row!.oldest === null
        ? {}
        : { oldestMessageTimestamp: new Date(Number(row!.oldest)) }),
    };
  };
  const enqueue = (
    queue: PgQueueName,
    input: Iterable<PgQueueSendRequest>,
    options?: { delaySeconds?: number },
  ) =>
    admit(async () => {
      policyFor(queue);
      const batchDelay = queueDelaySeconds(options?.delaySeconds);
      const rows: {
        id: string;
        body: Buffer;
        type: ContentType;
        delay: number;
      }[] = [];
      let size = 0;
      for (const message of input) {
        if (rows.length === 100)
          throw new RangeError("Queue sendBatch exceeds 100 messages");
        const type = message.contentType ?? "json";
        if (type === "v8")
          throw new TypeError(
            "Native queues accept JSON, text or bytes bodies",
          );
        const body = encode(message.body, type);
        size += body.length;
        if (size > NATIVE_QUEUE_BATCH_MAX_BYTES)
          throw new RangeError("Queue sendBatch exceeds 8 MiB");
        rows.push({
          id: randomUUID(),
          body,
          type,
          delay: queueDelaySeconds(message.delaySeconds, batchDelay),
        });
      }
      if (rows.length > 0)
        await transact((tx) =>
          // One statement, the transaction's last: its rows' capacity updates
          // hold the capacity row from here to COMMIT and no longer.
          tx.run(
            "INSERT INTO jobs.messages(id,queue,original_queue,content_type,body,created_at_ms,available_at_ms) " +
              "SELECT v.id,?,?,v.content_type,v.body,n.now,n.now+v.delay*1000 FROM (VALUES " +
              rows.map(() => "(?::uuid,?::text,?::bytea,?::bigint)").join(",") +
              `) AS v(id,content_type,body,delay) CROSS JOIN (${nowSql}) n`,
            [
              queue,
              queue,
              ...rows.flatMap((row) => [row.id, row.type, row.body, row.delay]),
            ],
          ),
        );
      // The backlog after this send, read with no lock held.
      return {
        metadata: { metrics: await transact((tx) => metrics(tx, queue)) },
      };
    });
  async function exhausted(
    tx: PgTransaction,
    policy: Policy,
    row: Pick<StoredMessage, "id" | "attempts">,
    now: number,
  ) {
    if (policy.dead_letter_queue) {
      await tx.run(
        "UPDATE jobs.messages SET queue=?,original_attempts=attempts,attempts=0,delivery_id=NULL,available_at_ms=? WHERE id=?",
        [policy.dead_letter_queue, now, row.id],
      );
      return "deadLettered" as const;
    }
    await tx.run(
      "UPDATE jobs.messages SET state='parked',parked_at_ms=?,delivery_id=NULL WHERE id=?",
      [now, row.id],
    );
    return "parked" as const;
  }
  const cleanup = (tx: PgTransaction) =>
    tx.run(
      "DELETE FROM jobs.deliveries d WHERE NOT EXISTS (SELECT 1 FROM jobs.messages m WHERE m.delivery_id=d.id)",
    );
  async function claim(policy: Policy) {
    return transact(async (tx) => {
      // Claims of one queue take turns; other queues, sends and
      // acknowledgements do not wait on it.
      await tx.first(
        "SELECT name FROM jobs.queues WHERE name=? FOR NO KEY UPDATE",
        [policy.name],
      );
      const now = await clock(tx);
      const abandoned = await tx.query<Pick<StoredMessage, "id" | "attempts">>(
        "SELECT m.id,m.attempts FROM jobs.messages m JOIN jobs.deliveries d ON d.id=m.delivery_id WHERE m.queue=? AND d.expires_at_ms<=? AND m.attempts>? ORDER BY m.available_at_ms,m.id LIMIT ? FOR UPDATE OF m",
        [policy.name, now, policy.max_retries, policy.max_batch_size],
      );
      for (const row of abandoned) await exhausted(tx, policy, row, now);
      await cleanup(tx);
      const count = await tx.first<{ n: string }>(
        "SELECT count(*)::text AS n FROM jobs.deliveries WHERE queue=? AND expires_at_ms>?",
        [policy.name, now],
      );
      if (Number(count!.n) >= policy.max_concurrency)
        return { status: "capacity" as const };
      const rows = await tx.query<StoredMessage>(
        `SELECT m.id,m.body,m.content_type,m.created_at_ms,m.available_at_ms,m.attempts FROM jobs.messages m
         LEFT JOIN jobs.deliveries d ON d.id=m.delivery_id
         WHERE m.queue=? AND m.state='pending' AND m.available_at_ms<=? AND (d.id IS NULL OR d.expires_at_ms<=?)
         ORDER BY m.available_at_ms,m.created_at_ms,m.id LIMIT ? FOR UPDATE OF m SKIP LOCKED`,
        [policy.name, now, now, policy.max_batch_size],
      );
      if (!rows.length) return { status: "empty" as const };
      if (
        rows.length < policy.max_batch_size &&
        now - Number(rows[0]!.available_at_ms) < policy.max_batch_timeout * 1000
      )
        return { status: "waiting" as const };
      const id = randomUUID();
      await tx.run(
        "INSERT INTO jobs.deliveries(id,queue,expires_at_ms) VALUES (?,?,?)",
        [id, policy.name, now + limits.leaseMilliseconds],
      );
      await tx.run(
        "UPDATE jobs.messages SET delivery_id=?,attempts=attempts+1 WHERE id=ANY(?::uuid[])",
        [id, rows.map((row) => row.id)],
      );
      return {
        status: "claimed" as const,
        metrics: await metrics(tx, policy.name),
        id,
        rows: rows.map((row) => ({ ...row, attempts: row.attempts + 1 })),
      };
    });
  }
  async function settle(
    policy: Policy,
    id: string,
    rows: StoredMessage[],
    decisions: readonly QueueDecision[],
  ) {
    return transact(async (tx) => {
      const now = await clock(tx);
      const owned = await tx.first<{
        queue: string;
        expires_at_ms: string | number;
      }>(
        "SELECT queue,expires_at_ms FROM jobs.deliveries WHERE id=? FOR UPDATE",
        [id],
      );
      if (
        !owned ||
        owned.queue !== policy.name ||
        Number(owned.expires_at_ms) <= now
      )
        throw new Error("Native queue lease is no longer owned");
      const members = await tx.query<{ id: string }>(
        "SELECT id FROM jobs.messages WHERE delivery_id=? FOR UPDATE",
        [id],
      );
      if (
        members.length !== rows.length ||
        members.some((member) => !rows.some((row) => row.id === member.id))
      )
        throw new Error("Native queue lease membership differs");
      const result = emptyResult("delivered");
      const acknowledged: string[] = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        const decision = decisions[i]!;
        if (decision.action === "ack") {
          acknowledged.push(row.id);
        } else if (row.attempts > policy.max_retries) {
          result[await exhausted(tx, policy, row, now)] += 1;
        } else {
          await tx.run(
            "UPDATE jobs.messages SET delivery_id=NULL,available_at_ms=? WHERE id=? AND delivery_id=?",
            [
              now + (decision.delaySeconds ?? policy.retry_delay) * 1000,
              row.id,
              id,
            ],
          );
          result.retried += 1;
        }
      }
      // The acknowledged messages in one statement, last but for the lease
      // it releases: their capacity updates hold the capacity row from here to
      // COMMIT and no longer.
      if (acknowledged.length > 0)
        result.acknowledged = (
          await tx.run(
            "DELETE FROM jobs.messages WHERE delivery_id=? AND id=ANY(?::uuid[])",
            [id, acknowledged],
          )
        ).changes;
      await tx.run("DELETE FROM jobs.deliveries WHERE id=?", [id]);
      return result;
    });
  }
  return {
    binding(queue: PgQueueName) {
      policyFor(queue);
      return {
        // What one message may carry here, for a producer that packs to it
        // (sync-batch-queue.ts enqueueSyncBatch). Cloudflare's binding has no
        // such property, and its producers keep Cloudflare's 128 KB.
        maxMessageBytes: NATIVE_QUEUE_MESSAGE_MAX_BYTES,
        send: (body: unknown, options?: PgQueueSendOptions) =>
          enqueue(queue, [{ body, ...options }]),
        sendBatch: (
          messages: Iterable<PgQueueSendRequest>,
          options?: { delaySeconds?: number },
        ) => enqueue(queue, messages, options),
        metrics: () => admit(() => transact((tx) => metrics(tx, queue))),
      };
    },
    get state() {
      return work.state;
    },
    run(
      queue: PgQueueName,
      consume: (
        batch: MessageBatch<unknown>,
        signal: AbortSignal,
      ) => Promise<unknown>,
    ): Promise<PgQueueRunResult> {
      const policy = policyFor(queue);
      return work.run(
        queue,
        policy.max_concurrency,
        () => emptyResult("capacity"),
        async (scope) => {
          const batch = await claim(policy);
          if (batch.status !== "claimed") return emptyResult(batch.status);
          const delivery = queueDelivery(
            queue,
            batch.rows.map((row) => ({
              id: row.id,
              createdAtMs: Number(row.created_at_ms),
              attempts: row.attempts,
              body: decode(row),
            })),
            batch.metrics,
          );
          let frozen: readonly QueueDecision[] | undefined;
          let failure: { error: unknown } | undefined;
          try {
            await scope.invoke(
              (signal) => consume(delivery.batch, signal),
              () => {
                frozen = delivery.finish(true);
              },
            );
          } catch (error) {
            failure = { error };
          }
          const result = await settle(
            policy,
            batch.id,
            batch.rows,
            frozen ?? delivery.finish(Boolean(failure)),
          );
          if (failure) throw failure.error;
          return result;
        },
      );
    },
    close: work.close,
  };
}

/** Bind the existing main/data process consumers to their declared queue families. */
export function createPgQueueDispatcher(
  transport: Pick<Awaited<ReturnType<typeof createPgQueueTransport>>, "run">,
  consumers: {
    api: {
      queue(
        batch: MessageBatch<unknown>,
        signal?: AbortSignal,
      ): Promise<unknown>;
    };
    data: {
      queue(
        batch: MessageBatch<unknown>,
        signal?: AbortSignal,
      ): Promise<unknown>;
    };
  },
) {
  return {
    run(queue: PgQueueName) {
      const consumer =
        queue === "sync-batches" || queue === "sync-batches-dlq"
          ? consumers.data
          : consumers.api;
      return transport.run(queue, (batch, signal) =>
        consumer.queue(batch, signal),
      );
    },
  };
}
