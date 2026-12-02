import assert from "node:assert/strict";
import { test } from "vitest";
import type { PgTransaction } from "../src/pg-pool.ts";
import {
  SURFACE_HEALTH_SEARCH_PATH,
  createPgSurfaceHealthReads,
  pruneTypedProbes,
  rollupTypedUptime,
  writeTypedProbes,
} from "../src/surface-health-pg.ts";

type Call = { text: string; values?: unknown[] };

function recorder() {
  const calls: Call[] = [];
  return {
    calls,
    sql: {
      async unsafe(text: string, values?: unknown[]) {
        calls.push({ text, values });
        return [];
      },
    },
  };
}

test("each read widens the search path in its own transaction before the statement", async () => {
  const calls: Call[] = [];
  let transactions = 0;
  const scope: PgTransaction = {
    async query<T>(text: string, values?: unknown[]) {
      calls.push({ text, values });
      return [{ n: 1 }] as T[];
    },
    async first<T>(text: string, values?: unknown[]) {
      calls.push({ text, values });
      return { n: 2 } as T;
    },
    async run(text: string, values?: unknown[]) {
      calls.push({ text, values });
      return { changes: 0 };
    },
  };
  const store = createPgSurfaceHealthReads({
    transaction: async (run) => {
      transactions += 1;
      return run(scope);
    },
  });
  const rows = await store.query("SELECT 1 FROM surface_checks", [7]);
  const row = await store.first("SELECT 2 FROM surface_status");
  assert.deepEqual(rows, [{ n: 1 }]);
  assert.deepEqual(row, { n: 2 });
  assert.equal(transactions, 2);
  assert.deepEqual(calls, [
    {
      text: "SELECT pg_catalog.set_config('search_path', $1, true)",
      values: [SURFACE_HEALTH_SEARCH_PATH],
    },
    { text: "SELECT 1 FROM surface_checks", values: [7] },
    {
      text: "SELECT pg_catalog.set_config('search_path', $1, true)",
      values: [SURFACE_HEALTH_SEARCH_PATH],
    },
    { text: "SELECT 2 FROM surface_status", values: undefined },
  ]);
  assert.equal(SURFACE_HEALTH_SEARCH_PATH, "pg_catalog, ops, app, pg_temp");
});

test("a keyed probe writes its history row and upserts on the stable key", async () => {
  const { calls, sql } = recorder();
  await writeTypedProbes(
    sql,
    [
      {
        surface_id: "sn1:rpc",
        surface_key: "k1",
        netuid: 1,
        kind: "rpc",
        url: "https://example.test",
        provider: "p",
        status: "ok",
        classification: "healthy",
        latency_ms: 120,
        status_code: 200,
        checked_at_ms: 1000,
        last_ok_ms: 1000,
        consecutive_failures: 0,
      },
    ],
    2000,
  );
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.text, /^INSERT INTO ops\.surface_probes/);
  assert.match(
    calls[0]!.text,
    /ON CONFLICT \(surface_id, checked_at\) DO NOTHING/,
  );
  assert.deepEqual(calls[0]!.values, [
    "sn1:rpc",
    "k1",
    1,
    "rpc",
    "ok",
    "healthy",
    120,
    200,
    true,
    1000,
  ]);
  assert.match(calls[1]!.text, /^INSERT INTO ops\.surface_latest/);
  assert.match(
    calls[1]!.text,
    /ON CONFLICT \(surface_key\) WHERE surface_key IS NOT NULL DO UPDATE/,
  );
  assert.match(
    calls[1]!.text,
    /last_ok = GREATEST\(excluded\.last_ok, s\.last_ok\)/,
  );
  assert.deepEqual(calls[1]!.values, [
    "sn1:rpc",
    "k1",
    1,
    "rpc",
    "https://example.test",
    "p",
    "ok",
    "healthy",
    120,
    200,
    1000,
    1000,
    0,
    2000,
  ]);
});

test("a keyless probe upserts on its display id, with absent fields as nulls", async () => {
  const { calls, sql } = recorder();
  await writeTypedProbes(
    sql,
    [{ surface_id: "legacy", status: "failed", checked_at_ms: 5 }],
    9,
  );
  assert.deepEqual(calls[0]!.values, [
    "legacy",
    null,
    null,
    null,
    "failed",
    null,
    null,
    null,
    false,
    5,
  ]);
  assert.match(calls[1]!.text, /ON CONFLICT \(surface_id\) DO UPDATE/);
  assert.deepEqual(calls[1]!.values, [
    "legacy",
    null,
    null,
    null,
    null,
    null,
    "failed",
    null,
    null,
    null,
    5,
    null,
    0,
    9,
  ]);
  await writeTypedProbes(sql, [], 9);
  assert.equal(calls.length, 2, "an empty sweep writes nothing");
  // A probe with no status is not ok, and writes its status as null.
  await writeTypedProbes(sql, [{ surface_id: "bare", checked_at_ms: 6 }], 9);
  assert.equal(calls[2]!.values?.[4], null);
  assert.equal(calls[2]!.values?.[8], false);
  assert.equal(calls[3]!.values?.[6], null);
});

test("a day's rollup replaces only a day with probes, from the typed tables", async () => {
  const { calls, sql } = recorder();
  await rollupTypedUptime(
    sql,
    [
      { date: "2026-12-01", start: 100, end: 200 },
      { date: "2026-12-02", start: 200, end: 300 },
    ],
    400,
  );
  assert.equal(calls.length, 4);
  const [deleteOne, insertOne, deleteTwo, insertTwo] = calls;
  assert.match(
    deleteOne!.text,
    /^DELETE FROM ops\.surface_days WHERE day = \$3::date AND EXISTS/,
  );
  assert.match(
    deleteOne!.text,
    /FROM ops\.surface_probes WHERE checked_at >= ops\.ms_instant\(\$1::bigint\)/,
  );
  assert.deepEqual(deleteOne!.values, [100, 200, "2026-12-01"]);
  assert.match(insertOne!.text, /INSERT INTO ops\.surface_days/);
  assert.match(insertOne!.text, /LEFT JOIN ops\.surface_latest s/);
  assert.match(insertOne!.text, /ceil\(0\.95 \* lat_cnt\)/);
  assert.deepEqual(insertOne!.values, [100, 200, "2026-12-01", 400]);
  assert.deepEqual(deleteTwo!.values, [200, 300, "2026-12-02"]);
  assert.deepEqual(insertTwo!.values, [200, 300, "2026-12-02", 400]);
});

test("the prune deletes the probes older than the cutoff", async () => {
  const { calls, sql } = recorder();
  await pruneTypedProbes(sql, 12345);
  assert.deepEqual(calls, [
    {
      text: "DELETE FROM ops.surface_probes WHERE checked_at < ops.ms_instant($1::bigint)",
      values: [12345],
    },
  ]);
});
