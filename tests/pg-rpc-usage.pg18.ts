import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createPgRpcUsageStore } from "../src/pg-rpc-usage.ts";
import { createPgRpcUsageReader } from "../src/pg-rpc-usage-reader.ts";
import type { RpcUsageEvent } from "../src/rpc-usage-capture.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";

// Its own database: the typed table arrives with migration 0081, which moves
// the account state's alert tables too, so it needs them beside it.
const url = pg18FixtureUrl();
const database = "rpc_usage_" + randomUUID().replaceAll("-", "");
const target = new URL(url);
target.pathname = "/" + database;
const connectionString = target.toString();
const admin = new Client({
  connectionString: url.toString(),
  statement_timeout: 5000,
  connectionTimeoutMillis: 2000,
});
const control = new Client({
  connectionString,
  statement_timeout: 5000,
  connectionTimeoutMillis: 2000,
});
const runtime = createPgStoreRuntime({
  connectionString,
  maxConnections: 1,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 1000,
  statementTimeoutMillis: 5000,
  onIdleError() {},
});
const stamp = 1790000000000;
const options = {
  maxPending: 20,
  maxPendingBytes: 16384,
  batchSize: 2,
  retentionDays: 31,
  executionTimeoutMillis: 5000,
  drainTimeoutMillis: 5000,
  now: () => stamp,
};
const event: RpcUsageEvent = {
  pool: "public",
  network: "finney",
  endpointId: "node-\ud83d\ude00",
  provider: null,
  ok: true,
  status: 200,
  attempts: 1,
  latencyMs: 10,
  cache: "miss",
};
let created = false;

describe("native RPC usage on PostgreSQL 18", { concurrency: false }, () => {
  before(async () => {
    await admin.connect();
    assert.equal(
      (await admin.query("SHOW server_version_num")).rows[0].server_version_num,
      "180006",
    );
    await admin.query(`CREATE DATABASE ${database}`);
    created = true;
    await control.connect();
    for (const name of [
      "0010_account_state.sql",
      "0038_rpc_usage.sql",
      "0042_rpc_usage_archive.sql",
      "0043_rpc_usage_archive_prune.sql",
      "0081_alerts_push_rpc_usage.sql",
    ]) {
      // One transaction per file, as the deployment applies them.
      await control.query("BEGIN");
      try {
        await control.query(
          readFileSync(
            new URL(`../migrations/postgres/${name}`, import.meta.url),
            "utf8",
          ),
        );
        await control.query("COMMIT");
      } catch (error) {
        await control.query("ROLLBACK");
        throw error;
      }
    }
  });
  after(async () => {
    await runtime.close();
    await control.end();
    if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
    await admin.end();
  });

  it("preserves weighted latency, exact identities, and public/fullnode separation", async () => {
    const store = createPgRpcUsageStore(runtime, options);
    assert.equal(store.record(event), true);
    assert.equal(
      store.record({
        ...event,
        latencyMs: 30,
        ok: false,
        attempts: 2,
        cache: "hit",
      }),
      true,
    );
    assert.equal(
      store.record({ ...event, pool: "fullnode", latencyMs: 10000 }),
      true,
    );
    await store.close();
    await control.query(
      "UPDATE app.rpc_requests SET sample_weight=2 WHERE pool='public'",
    );
    const result = await store.load("7d", stamp);
    assert.deepEqual(result?.summary, {
      total_requests: 4,
      ok_requests: 2,
      error_requests: 2,
      error_rate: 0.5,
      failover_requests: 2,
      failover_rate: 0.5,
      cache_hits: 2,
      cache_hit_rate: 0.5,
      latency_ms: { p50: 20, p95: 30, avg: 20 },
    });
    assert.deepEqual(result?.endpoints, [
      {
        rank: 1,
        endpoint_id: event.endpointId,
        provider: null,
        requests: 4,
        ok_requests: 2,
        error_rate: 0.5,
        avg_latency_ms: 20,
      },
    ]);
    assert.equal(await store.load("7d", stamp - 1), null);
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS count FROM app.rpc_requests",
        )
      ).rows[0].count,
      3,
    );
  });

  it("replays an uncertain committed batch without duplicating rows", async () => {
    await control.query("TRUNCATE app.rpc_requests");
    let fail = true;
    const store = createPgRpcUsageStore(
      {
        transaction: async (fn, config) => {
          const result = await runtime.transaction(fn, config);
          if (fail) {
            fail = false;
            throw new Error("simulated commit acknowledgement loss");
          }
          return result;
        },
      },
      options,
    );
    store.record(event);
    store.record(event);
    await assert.rejects(store.flush(), /acknowledgement loss/);
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS count FROM app.rpc_requests",
        )
      ).rows[0].count,
      2,
    );
    await store.flush();
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS count FROM app.rpc_requests",
        )
      ).rows[0].count,
      2,
    );
    assert.equal(store.stats().persisted, 2);
    await store.close();
  });

  it("rolls back partial writes and preserves the queue for a later flush", async () => {
    await control.query("TRUNCATE app.rpc_requests");
    let fail = true;
    const store = createPgRpcUsageStore(
      {
        transaction: (fn, config) =>
          runtime.transaction(async (scope) => {
            const result = await fn(scope);
            if (fail) throw new Error("late write failure");
            return result;
          }, config),
      },
      options,
    );
    store.record(event);
    await assert.rejects(store.flush(), /late write failure/);
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS count FROM app.rpc_requests",
        )
      ).rows[0].count,
      0,
    );
    assert.equal(store.stats().pending, 1);
    fail = false;
    await store.close();
    assert.equal((await store.load("7d", stamp))?.observed_at, stamp);
  });

  it("prunes every pool by age alone, oldest first and bounded, and types every measurement", async () => {
    await control.query("TRUNCATE app.rpc_requests");
    const old = createPgRpcUsageStore(runtime, {
      ...options,
      now: () => stamp - 32 * 86400000,
    });
    old.record({ ...event, endpointId: "node" });
    old.record({ ...event, pool: "fullnode" });
    await old.close();
    const fresh = createPgRpcUsageStore(runtime, options);
    fresh.record({ ...event, endpointId: null, latencyMs: 12.5 });
    await fresh.flush();
    // No archive keeps a copy, so neither pool waits on a receipt.
    assert.equal(await fresh.prune(), 2);
    assert.equal(await fresh.prune(), 0);
    assert.deepEqual(
      (
        await control.query(
          `SELECT pool, network, endpoint_id, provider, attempts, latency_ms,
             status, (extract(epoch FROM occurred_at) * 1000)::bigint::text AS at
           FROM app.rpc_requests`,
        )
      ).rows,
      [
        {
          pool: "public",
          network: "finney",
          endpoint_id: null,
          provider: null,
          attempts: 1,
          latency_ms: 13,
          status: 200,
          at: String(stamp),
        },
      ],
    );
    await assert.rejects(
      control.query("UPDATE app.rpc_requests SET latency_ms='NaN'"),
    );
    await assert.rejects(
      control.query("UPDATE app.rpc_requests SET sample_weight=0"),
    );
    await assert.rejects(
      control.query("UPDATE app.rpc_requests SET endpoint_id=''"),
    );
    assert.equal((await fresh.load("30d", stamp))?.observed_at, stamp);
    assert.equal(await fresh.latest(stamp), stamp);
    await fresh.close();
  });

  it("all rollups share one snapshot while another connection commits a new event", async () => {
    await control.query("TRUNCATE app.rpc_requests");
    const store = createPgRpcUsageStore(runtime, options);
    store.record(event);
    await store.flush();
    let insert = true;
    const read = createPgRpcUsageReader({
      transaction: (fn, config) =>
        runtime.transaction(
          (scope) =>
            fn({
              ...scope,
              async first<Row>(sql: string, values?: unknown[]) {
                const row = await scope.first<Row>(sql, values);
                if (insert) {
                  insert = false;
                  await control.query(
                    `INSERT INTO app.rpc_requests SELECT gen_random_uuid(),occurred_at,pool,network,endpoint_id,provider,cache,ok,attempts,latency_ms,status,sample_weight FROM app.rpc_requests`,
                  );
                }
                return row;
              },
            }),
          config,
        ),
    });
    const concurrent = await read("7d", stamp);
    assert.equal(
      (concurrent?.summary as { total_requests: number }).total_requests,
      1,
    );
    // A fresh reader includes both; the first reader above completed without a
    // latency census mismatch despite the insert between its first two queries.
    assert.equal(
      ((await store.load("7d", stamp))?.summary as { total_requests: number })
        .total_requests,
      2,
    );
    await store.close();
  });
});
