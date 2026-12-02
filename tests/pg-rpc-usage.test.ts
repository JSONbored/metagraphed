import { expect, test, vi } from "vitest";
import type { PgStoreRuntime } from "../src/pg-store-runtime.ts";
import type { RpcUsageEvent } from "../src/rpc-usage-capture.ts";
import { recordRpcUsageEvent } from "../src/rpc-usage-capture.ts";
import {
  createPgRpcUsageStore,
  type PgRpcUsageOptions,
} from "../src/pg-rpc-usage.ts";
import {
  createPgRpcUsageLatestReader,
  createPgRpcUsageReader,
} from "../src/pg-rpc-usage-reader.ts";
import { RPC_USAGE_STALENESS_LOOKBACK_MS } from "../src/rpc-usage-store.ts";
import { loadRpcUsageHotTier } from "../src/rpc-usage-hot-tier.ts";
import { apiEnv } from "./helpers/worker-env.ts";

const stamp = 1_790_000_000_000;
const event: RpcUsageEvent = {
  pool: "public",
  network: "finney",
  endpointId: "node",
  provider: "provider",
  ok: true,
  status: 200,
  attempts: 1,
  latencyMs: 12.5,
  cache: "miss",
};
const options: PgRpcUsageOptions = {
  maxPending: 3,
  maxPendingBytes: 4096,
  batchSize: 2,
  retentionDays: 31,
  executionTimeoutMillis: 1000,
  drainTimeoutMillis: 1000,
  now: () => stamp,
};
function fixture(overrides: Partial<PgRpcUsageOptions> = {}) {
  const batches: unknown[][] = [];
  let fail = false;
  let wait: Promise<void> | undefined;
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(fn) {
      const result = await fn({
        async run(_text, values) {
          batches.push(values ?? []);
          if (wait) await wait;
          return { changes: 1 };
        },
        async query<Row>(sql: string) {
          return (sql.includes("AS removed") ? [{ removed: 0 }] : []) as Row[];
        },
        async first() {
          return null;
        },
      });
      if (fail) throw new Error("uncertain commit");
      return result;
    },
  };
  const selectedOptions = { ...options, ...overrides };
  const store = createPgRpcUsageStore(runtime, selectedOptions);
  return {
    store,
    batches,
    runtime,
    selectedOptions,
    fail(value: boolean) {
      fail = value;
    },
    wait(value: Promise<void>) {
      wait = value;
    },
  };
}

test("capture snapshots normalized events without awaiting a database and retains replay identity", async () => {
  const f = fixture();
  const input = {
    ...event,
    network: "finney",
    latencyMs: -1,
    attempts: NaN,
  };
  expect(f.store.record(input)).toBe(true);
  input.network = "changed";
  expect(f.batches).toHaveLength(0);
  f.fail(true);
  await expect(f.store.flush()).rejects.toThrow("uncertain commit");
  expect(f.store.stats()).toMatchObject({
    accepted: 1,
    persisted: 0,
    pending: 1,
    failures: 1,
  });
  f.fail(false);
  expect(await f.store.flush()).toBe(1);
  expect(f.batches[0]).toEqual(f.batches[1]);
  // Identities are bound as the text they are, no longer JSON-quoted.
  expect(f.batches[0].slice(1)).toEqual([
    String(stamp),
    "public",
    "finney",
    "node",
    "provider",
    "miss",
    true,
    0,
    0,
    200,
    "1",
  ]);
  expect(f.store.stats()).toMatchObject({
    persisted: 1,
    pending: 0,
    pendingBytes: 0,
  });
  expect(await f.store.flush()).toBe(0);
  await f.store.close();
});

test("capture writes the typed table: epoch ms to timestamptz, no endpoint or provider as NULL, whole-number measurements", async () => {
  const f = fixture();
  let text = "";
  const transaction = f.runtime.transaction;
  f.runtime.transaction = (fn, config) =>
    transaction(
      (scope) =>
        fn({
          ...scope,
          run(sql, values) {
            text = sql;
            return scope.run(sql, values);
          },
        }),
      config,
    );
  expect(f.store.record({ ...event, latencyMs: 12.5, endpointId: null })).toBe(
    true,
  );
  await f.store.flush();
  expect(text).toContain("INSERT INTO app.rpc_requests");
  expect(text).toContain("to_timestamp(occurred_at::bigint / 1000.0)");
  expect(text).toContain("nullif(endpoint_id,''),nullif(provider,'')");
  expect(text).toContain(
    "attempts::integer,latency_ms::integer,status::smallint",
  );
  // A reading is kept to the millisecond: 12.5 rounds to 13.
  expect(f.batches[0].slice(4, 6)).toEqual(["", "provider"]);
  expect(f.batches[0].slice(8, 11)).toEqual([1, 13, 200]);
  await f.store.close();
});

test("capture refuses what the typed table cannot hold, one event at a time", async () => {
  const f = fixture({ maxPending: 10 });
  // Text with a NUL or a lone surrogate, in any identity.
  expect(f.store.record({ ...event, network: "a\0b" })).toBe(false);
  expect(f.store.record({ ...event, endpointId: "a\ud800" })).toBe(false);
  expect(f.store.record({ ...event, provider: "\udc00" })).toBe(false);
  // Attempts and status that are not whole numbers in range.
  expect(f.store.record({ ...event, attempts: 1.5 })).toBe(false);
  expect(f.store.record({ ...event, attempts: -1 })).toBe(false);
  expect(f.store.record({ ...event, attempts: 2 ** 31 })).toBe(false);
  expect(f.store.record({ ...event, status: 200.5 })).toBe(false);
  expect(f.store.record({ ...event, status: 1000 })).toBe(false);
  // A latency past what an integer column holds.
  expect(f.store.record({ ...event, latencyMs: 2 ** 31 })).toBe(false);
  // A surrogate PAIR is ordinary text, and the limits themselves are allowed.
  expect(
    f.store.record({
      ...event,
      provider: "\ud83d\ude00",
      attempts: 2147483647,
      status: 999,
      latencyMs: 2147483647,
    }),
  ).toBe(true);
  expect(f.store.stats()).toMatchObject({ accepted: 1, rejected: 9 });
  await f.store.close();
});

test("finite admission, bounded batches and shutdown retain explicit loss counts", async () => {
  const f = fixture();
  expect([1, 2, 3, 4].map(() => f.store.record(event))).toEqual([
    true,
    true,
    true,
    false,
  ]);
  expect(await f.store.flush()).toBe(2);
  expect(f.batches[0]).toHaveLength(24);
  await f.store.close();
  expect(f.store.record(event)).toBe(false);
  expect(f.store.stats()).toMatchObject({
    accepted: 3,
    persisted: 3,
    rejected: 2,
    pending: 0,
  });
});

test("overlapping flushes share one commit and accept later events into a later batch", async () => {
  const f = fixture();
  let release!: () => void;
  f.wait(
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  f.store.record(event);
  const first = f.store.flush();
  expect(f.store.flush()).toBe(first);
  f.store.record(event);
  release();
  expect(await first).toBe(1);
  expect(f.store.stats().pending).toBe(1);
  await f.store.close();
});

test("invalid options, clocks, identities, dimensions and byte budgets fail explicitly", async () => {
  for (const values of [
    { maxPending: 0 },
    { maxPendingBytes: 1 },
    { batchSize: 501 },
    { retentionDays: 30 },
    { executionTimeoutMillis: 0 },
    { drainTimeoutMillis: 0 },
  ])
    expect(() => fixture(values)).toThrow();
  for (const values of [{ now: () => NaN }, { id: () => "invalid" }]) {
    const f = fixture(values);
    expect(f.store.record(event)).toBe(false);
    await f.store.close();
  }
  const clock = fixture({ now: undefined });
  expect(clock.store.record(event)).toBe(true);
  await clock.store.close();
  const f = fixture({ maxPending: 10, maxPendingBytes: 1024 });
  expect(f.store.record({ ...event, provider: "x".repeat(20000) })).toBe(false);
  expect(f.store.record({ ...event, endpointId: "x".repeat(800) })).toBe(false);
  expect(
    f.store.record({ ...event, pool: "wrong" as RpcUsageEvent["pool"] }),
  ).toBe(false);
  expect(
    f.store.record({ ...event, cache: "wrong" as RpcUsageEvent["cache"] }),
  ).toBe(false);
  expect(f.store.record({ ...event, endpointId: 7 as unknown as string })).toBe(
    false,
  );
  expect(
    f.store.record({ ...event, network: "", provider: null, endpointId: null }),
  ).toBe(true);
  expect(f.store.record({ ...event, provider: "x".repeat(600) })).toBe(false);
  await f.store.close();
});

test("selected native capture and read paths never call Analytics Engine", async () => {
  const dataset = { writeDataPoint: vi.fn() };
  const record = vi.fn(() => false),
    load = vi.fn(async () => null),
    latest = vi.fn(async () => null);
  const native = { record, load, latest };
  expect(recordRpcUsageEvent(dataset, event, native)).toBe(false);
  expect(dataset.writeDataPoint).not.toHaveBeenCalled();
  record.mockImplementation(() => {
    throw new Error("offline");
  });
  expect(recordRpcUsageEvent(dataset, event, native)).toBe(false);
  expect(dataset.writeDataPoint).not.toHaveBeenCalled();
  expect(await loadRpcUsageHotTier(apiEnv({ RPC_USAGE_STORE: native }))).toBe(
    null,
  );
  expect(load).toHaveBeenCalledWith("7d", expect.any(Number));
});

test("prune is bounded and uses the configured retention cutoff", async () => {
  const calls: unknown[][] = [];
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(fn) {
      return fn({
        async run() {
          return { changes: 0 };
        },
        async first() {
          return null;
        },
        async query<Row>(sql: string, values: unknown[]) {
          // Every pool by age, at most 10,000 rows a call, oldest first.
          expect(sql).toContain("DELETE FROM app.rpc_requests");
          expect(sql).toContain(
            "WHERE occurred_at < to_timestamp($1::bigint / 1000.0)",
          );
          expect(sql).toContain("ORDER BY occurred_at LIMIT 10000");
          expect(sql).not.toContain("pool");
          calls.push(values);
          return [{ removed: 1 }] as Row[];
        },
      });
    },
  };
  const store = createPgRpcUsageStore(runtime, options);
  expect(await store.prune()).toBe(1);
  expect(calls).toEqual([[String(stamp - 31 * 86400000)]]);
  await expect(store.prune(0)).rejects.toThrow("timestamp");
  await store.close();
});

function readerFixture() {
  const calls: { sql: string; values?: unknown[] }[] = [];
  let totals: Record<string, unknown> | null = {
    requests: "4",
    ok_count: "3",
    avg_latency_ms: 20,
    failover: "1",
    hits: "1",
    first: String(stamp - 1000),
    last: String(stamp),
  };
  let latencies: { latency: unknown; weight: unknown }[] = [
    { latency: 10, weight: "2" },
    { latency: 30, weight: "2" },
  ];
  let endpoint: unknown = "node-a";
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(fn, config) {
      expect(config?.isolation).toBe("repeatable read");
      return fn({
        async run(sql) {
          expect(sql).toBe("SET TRANSACTION READ ONLY");
          return { changes: 0 };
        },
        async first<Row>(sql: string, values?: unknown[]) {
          calls.push({ sql, values });
          return totals as Row | null;
        },
        async query<Row>(sql: string, values?: unknown[]) {
          calls.push({ sql, values });
          const rows = sql.includes("GROUP BY latency_ms")
            ? latencies
            : sql.includes("GROUP BY ts")
              ? [
                  {
                    requests: "4",
                    ok_count: "3",
                    avg_latency_ms: 20,
                    ts: stamp - (stamp % 3600000),
                  },
                ]
              : [
                  {
                    requests: "4",
                    ok_count: "3",
                    avg_latency_ms: 20,
                    network: "finney",
                    endpoint_id: endpoint,
                    provider: null,
                  },
                ];
          return rows as Row[];
        },
      });
    },
  };
  return {
    load: createPgRpcUsageReader(runtime),
    calls,
    totals(value: typeof totals) {
      totals = value;
    },
    latencies(value: typeof latencies) {
      latencies = value;
    },
    endpoint(value: unknown) {
      endpoint = value;
    },
  };
}

test("reader keeps the common payload, weighted measurements, exact identities and public isolation", async () => {
  const f = readerFixture();
  const result = await f.load("unknown", stamp);
  expect(result).toMatchObject({
    window: "7d",
    observed_at: stamp,
    source: "rpc-proxy",
    coverage: {
      segments: [{ source: "postgresql", start: stamp - 1000, end: stamp }],
    },
    summary: {
      total_requests: 4,
      ok_requests: 3,
      error_requests: 1,
      failover_requests: 1,
      cache_hits: 1,
      latency_ms: { p50: 20, p95: 30, avg: 20 },
    },
    endpoints: [{ endpoint_id: "node-a", provider: null, requests: 4 }],
    networks: [{ network: "finney", requests: 4 }],
    buckets: [{ requests: 4, errors: 1 }],
  });
  expect(f.calls).toHaveLength(5);
  expect(f.calls.every(({ sql }) => sql.includes("pool='public'"))).toBe(true);
  expect(
    f.calls.every(({ sql }) => sql.includes("FROM app.rpc_requests")),
  ).toBe(true);
  // The bounds are epoch ms, compared as the timestamptz they name, and every
  // time the reader answers is epoch ms again.
  expect(f.calls[0].sql).toContain(
    "occurred_at > to_timestamp($1::bigint / 1000.0)",
  );
  expect(f.calls[0].sql).toContain(
    "floor(extract(epoch FROM max(occurred_at)) * 1000)::bigint::text AS last",
  );
  expect(f.calls[0].values).toEqual([stamp - 7 * 86400000, stamp]);
  expect(f.calls[1].sql).toContain(
    'endpoint_id COLLATE "C" NULLS FIRST,provider COLLATE "C" NULLS FIRST',
  );
  expect(await f.load("7d", 0)).toBe(null);
});

test("reader declines empty windows and refuses corrupt or incomplete measurements", async () => {
  const f = readerFixture();
  f.totals(null);
  expect(await f.load("7d", stamp)).toBe(null);
  f.totals({ requests: null });
  expect(await f.load("7d", stamp)).toBe(null);
  f.totals({ requests: "9007199254740992" });
  await expect(f.load("7d", stamp)).rejects.toThrow("exact numeric");
  f.totals({ requests: "4", ok_count: "3", avg_latency_ms: Infinity });
  await expect(f.load("7d", stamp)).rejects.toThrow("aggregate");
  const valid = readerFixture();
  valid.latencies([{ latency: 10, weight: "3" }]);
  await expect(valid.load("7d", stamp)).rejects.toThrow("census");
  valid.latencies(
    Array.from({ length: 100001 }, () => ({ latency: 1, weight: "1" })),
  );
  await expect(valid.load("7d", stamp)).rejects.toThrow("budget");
  const invalidIdentity = readerFixture();
  invalidIdentity.endpoint(7);
  await expect(invalidIdentity.load("7d", stamp)).rejects.toThrow();
  const noEndpoint = readerFixture();
  noEndpoint.endpoint(null);
  expect((await noEndpoint.load("7d", stamp))?.endpoints).toMatchObject([
    { endpoint_id: null },
  ]);
});

test("close rejects on failed commits, retains rows and can be retried after recovery", async () => {
  const f = fixture();
  f.store.record(event);
  f.fail(true);
  await expect(f.store.close()).rejects.toThrow("uncertain commit");
  expect(f.store.stats().pending).toBe(1);
  f.fail(false);
  await f.store.close();
  expect(f.store.stats().pending).toBe(0);
});

test("execution timeout retains its slot until a late commit, without duplicate flush or close spinning", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture({ executionTimeoutMillis: 10, drainTimeoutMillis: 50 });
    let release!: () => void;
    f.wait(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    f.store.record(event);
    const flushing = expect(f.store.flush()).rejects.toThrow(
      "execution deadline",
    );
    await vi.advanceTimersByTimeAsync(11);
    await flushing;
    expect(await f.store.flush()).toBe(0);
    await expect(f.store.close()).rejects.toThrow("remains in flight");
    expect(f.store.stats().pending).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.store.stats().pending).toBe(0);
    expect(f.batches).toHaveLength(1);
    await f.store.close();
  } finally {
    vi.useRealTimers();
  }
});

test("drain deadline is finite across batches and preserves the unfinished tail", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture({
      batchSize: 1,
      executionTimeoutMillis: 50,
      drainTimeoutMillis: 10,
    });
    f.selectedOptions.drainTimeoutMillis = 1000000;
    let release!: () => void;
    f.wait(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    f.store.record(event);
    f.store.record(event);
    const close = f.store.close();
    expect(f.store.close()).toBe(close);
    const failed = expect(close).rejects.toThrow("drain deadline");
    await vi.advanceTimersByTimeAsync(11);
    await failed;
    expect(f.store.stats().pending).toBe(2);
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.store.stats().pending).toBe(1);
    await f.store.close();
    expect(f.store.stats().pending).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("concurrent prune calls are bounded by one database task", async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture();
  const original = f.runtime.transaction;
  f.runtime.transaction = async (fn, config) => {
    await waiting;
    return original(fn, config);
  };
  const first = f.store.prune();
  expect(await f.store.prune()).toBe(0);
  release();
  await first;
  await f.store.close();
});

test("prune refuses missing, malformed and out-of-budget deletion receipts", async () => {
  for (const result of [
    [],
    [{ removed: -1 }],
    [{ removed: 10001 }],
    [{ removed: NaN }],
    [{ removed: 1.5 }],
    [{ removed: 1 }, { removed: 2 }],
  ]) {
    const f = fixture();
    f.runtime.transaction = async (fn) =>
      fn({
        async run() {
          return { changes: 0 };
        },
        async first() {
          return null;
        },
        async query<Row>() {
          return result as Row[];
        },
      });
    await expect(f.store.prune()).rejects.toThrow("retention receipt");
    await f.store.close();
  }
  const f = fixture();
  expect(await f.store.prune()).toBe(0);
  await f.store.close();
});

test("latest reads one bounded number: max(occurred_at) inside the lookback, every pool", async () => {
  const stamp = 1_785_600_000_000;
  const seen: { sql: string; values: unknown[]; readOnly: boolean }[] = [];
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(fn) {
      let readOnly = false;
      return fn({
        async run(sql: string) {
          if (sql === "SET TRANSACTION READ ONLY") readOnly = true;
          return { changes: 0 };
        },
        async first<Row>(sql: string, values: unknown[]) {
          seen.push({ sql, values, readOnly });
          return { latest: String(stamp - 60000) } as Row;
        },
        async query() {
          throw new Error("latest must be a single-row read");
        },
      });
    },
  };
  const latest = createPgRpcUsageLatestReader(
    runtime,
    RPC_USAGE_STALENESS_LOOKBACK_MS,
  );
  expect(await latest(stamp)).toBe(stamp - 60000);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.readOnly).toBe(true);
  expect(seen[0]!.sql).toContain("max(occurred_at)");
  expect(seen[0]!.sql).not.toContain("pool=");
  expect(seen[0]!.values).toEqual([stamp - RPC_USAGE_STALENESS_LOOKBACK_MS]);

  const empty = createPgRpcUsageLatestReader(
    {
      async transaction(fn) {
        return fn({
          async run() {
            return { changes: 0 };
          },
          async first<Row>() {
            return { latest: null } as Row;
          },
          async query() {
            throw new Error("unused");
          },
        });
      },
    },
    RPC_USAGE_STALENESS_LOOKBACK_MS,
  );
  expect(await empty(stamp)).toBe(null);
  expect(() => createPgRpcUsageLatestReader(runtime, 0)).toThrow("lookback");
});

test("the store exposes latest through the seam", async () => {
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(fn) {
      return fn({
        async run() {
          return { changes: 0 };
        },
        async first<Row>() {
          return { latest: "5" } as Row;
        },
        async query() {
          throw new Error("unused");
        },
      });
    },
  };
  const store = createPgRpcUsageStore(runtime, options);
  expect(await store.latest(RPC_USAGE_STALENESS_LOOKBACK_MS + 5)).toBe(5);
  await store.close();
});
