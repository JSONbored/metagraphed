import assert from "node:assert/strict";
import { test } from "vitest";
import { readStore, type ReadStoreDb } from "../src/read-store.ts";
import { loadTaoUsdSeries } from "../src/tao-usd-series.ts";

test("native selection routes an existing reader through the supplied process capability", async () => {
  const calls: string[] = [];
  const store: ReadStoreDb = {
    async query<Row>(text: string) {
      calls.push(text);
      return [
        {
          block_number: 10,
          observed_at: 1000000000000,
          usd_per_tao: 25,
          price_basis: "native",
          eth_usd: null,
          pool_count: 1,
          pools: "[]",
        },
      ] as Row[];
    },
    async first<Row>() {
      return null as Row | null;
    },
  };
  const env = {
    NATIVE_READ_STORE: { tables: ["tao_usd_index"], store },
    D1_STATE_TABLES: "tao_usd_index",
    D1_STATE: {
      prepare() {
        throw new Error("legacy store selected");
      },
    },
    HYPERDRIVE: { connectionString: "postgresql://legacy.invalid/db" },
  };
  const selected = readStore(env, ["tao_usd_index"]);
  assert.equal(selected, store);
  const rows = await loadTaoUsdSeries(selected!, {
    windowHours: 1,
    now: () => 1000000000100,
  });
  assert.equal(rows?.[0]?.usd_per_tao, 25);
  assert.ok(calls.some((text) => text.includes("tao_usd_index")));
});

test("native ownership is all-or-none and an invalid selection cannot fall back", () => {
  const store: ReadStoreDb = { query: async () => [], first: async () => null };
  const env = { NATIVE_READ_STORE: { tables: ["owned"], store } };
  assert.equal(readStore(env, []), undefined);
  assert.equal(readStore(env, ["owned", "owned"]), store);
  assert.throws(() => readStore(env, ["owned", "missing"]), /does not own/);
  assert.throws(() => readStore(env, ["missing"]), /does not own/);
  for (const value of [
    null,
    1,
    {},
    { tables: "owned", store },
    { tables: [1], store },
    { tables: [], store: {} },
    { tables: [], store: { query() {} } },
  ]) {
    assert.throws(
      () => readStore({ NATIVE_READ_STORE: value }, ["owned"]),
      /invalid/,
    );
  }
  assert.equal(readStore({ NATIVE_READ_STORE: null }, ["owned"], store), store);
  assert.equal(readStore({}, ["owned"]), undefined);
});

test("the market store answers for the tables it owns whole, before the app store", () => {
  const app: ReadStoreDb = { query: async () => [], first: async () => null };
  const market: ReadStoreDb = {
    query: async () => [],
    first: async () => null,
  };
  const env = {
    NATIVE_READ_STORE: { tables: ["tao_usd_index", "subnets"], store: app },
    NATIVE_MARKET_READ_STORE: {
      tables: ["tao_usd_index", "tao_usd"],
      store: market,
    },
  };
  // Both own the index: the typed series answers (migration 0079).
  assert.equal(readStore(env, ["tao_usd_index"]), market);
  // A set the market store does not own whole is the app store's rule.
  assert.equal(readStore(env, ["subnets"]), app);
  assert.equal(readStore(env, ["tao_usd_index", "subnets"]), app);
  assert.throws(() => readStore(env, ["tao_usd", "subnets"]), /does not own/);
  assert.equal(readStore(env, []), undefined);
  for (const value of [
    null,
    {},
    { tables: [1], store: market },
    { tables: [], store: {} },
  ])
    assert.throws(
      () => readStore({ ...env, NATIVE_MARKET_READ_STORE: value }, ["subnets"]),
      /market read store is invalid/,
    );
});

test("the ops store answers a read naming a probe view, with the app relations beside it", () => {
  const app: ReadStoreDb = { query: async () => [], first: async () => null };
  const ops: ReadStoreDb = { query: async () => [], first: async () => null };
  const env = {
    NATIVE_READ_STORE: {
      tables: ["surface_checks", "surfaces", "generated_artifacts"],
      store: app,
    },
    NATIVE_OPS_READ_STORE: {
      tables: ["surface_checks"],
      beside: ["surfaces"],
      store: ops,
    },
  };
  // Migration 0098: a probe view and the app tables it joins read together.
  assert.equal(readStore(env, ["surface_checks"]), ops);
  assert.equal(readStore(env, ["surface_checks", "surfaces"]), ops);
  // A read naming no probe view is the app store's.
  assert.equal(readStore(env, ["surfaces", "generated_artifacts"]), app);
  // A name an ops relation shadows never rides with a probe view.
  assert.throws(
    () => readStore(env, ["surface_checks", "generated_artifacts"]),
    /does not reach every requested table/,
  );
  for (const value of [
    null,
    {},
    { tables: ["surface_checks"], store: ops },
    { tables: [1], beside: [], store: ops },
    { tables: [], beside: [2], store: ops },
    { tables: [], beside: [], store: {} },
    { tables: [], beside: [], store: { query() {} } },
  ])
    assert.throws(
      () => readStore({ ...env, NATIVE_OPS_READ_STORE: value }, ["surfaces"]),
      /ops read store is invalid/,
    );
});
