import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import { apiEnv } from "./helpers/worker-env.ts";
import { handleRequest } from "../workers/api.ts";
import { loadEmissionChanges } from "../src/emission-gate-changes.ts";
import {
  createProducerStore,
  type ProducerStore,
} from "../src/producer-store.ts";

// The production pool's INT8 parser (src/pg-sql.ts).
const pg = new PGlite({
  parsers: {
    20: (value: string) => {
      const asNumber = Number(value);
      return Number.isSafeInteger(asNumber) ? asNumber : value;
    },
  },
});
const createStore = (): ProducerStore =>
  createProducerStore("postgresql://example/db", {
    clientFactory: () => ({
      connect: async () => {},
      end: async () => {},
      query: async (text, values = []) => {
        const result = await pg.query(text, values);
        return { rows: result.rows, rowCount: result.affectedRows ?? 0 };
      },
    }),
  });
const stamp = 1790090000000;
const historyRows = async () =>
  (
    await pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM emission_gate_param_history",
    )
  ).rows[0]!.n;
beforeAll(async () => {
  await pg.exec(
    readFileSync(
      new URL(
        "../migrations/postgres/0012_economic_history.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  await pg.exec("SET search_path TO app");
});
afterAll(async () => {
  await pg.close();
});
test("governance diff and append runs on the native producer store and a repeated observation writes nothing", async () => {
  const body = {
    block_number: 8500000,
    observed_at: stamp,
    current: {
      emission_gate_bar: 0.42,
      emission_bar_quantile: 0.75,
      emission_gate_exponent: null,
      block_emission_halvings: 2,
    },
    current_enabled: [
      [1, true],
      [2, false],
    ],
    flow_observations: [
      { item: "net_tao_flow_enabled", raw: null },
      { item: "flow_norm_exponent", raw: null },
      { item: "tao_flow_cutoff", raw: null },
      { item: "flow_ema_smoothing_factor", raw: null },
    ],
    current_ema: [
      [1, { block: 8466530 }],
      [2, null],
    ],
  };
  const post = () =>
    handleRequest(
      new Request("https://example.com/api/v1/internal/emission-gate-sync", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-emission-gate-sync-token": "fixture",
        },
        body: JSON.stringify(body),
      }),
      apiEnv({
        // The native application's binding: its producer store owns the three
        // history tables and no Hyperdrive is bound beside it.
        NATIVE_PRODUCER_STORE: {
          tables: [
            "emission_gate_param_history",
            "subnet_emission_enabled_history",
            "emission_flow_watch",
          ],
          store: createStore(),
        },
        HYPERDRIVE: undefined,
        EMISSION_GATE_SYNC_SECRET: "fixture",
      }),
      {},
    );
  const first = await post();
  assert.equal(first.status, 200, await first.text());
  const before = await historyRows();
  assert.equal(before, 4);
  const second = await post();
  assert.equal(second.status, 200, await second.text());
  assert.equal(await historyRows(), before);
  const changes = await loadEmissionChanges(createStore(), {});
  assert.ok(changes);
});
