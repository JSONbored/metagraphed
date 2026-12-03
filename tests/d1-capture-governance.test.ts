import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, test } from "vitest";
import { Miniflare } from "miniflare";
import { apiEnv } from "./helpers/worker-env.ts";
import { handleRequest } from "../workers/api.ts";
import { loadEmissionChanges } from "../src/emission-gate-changes.ts";
import { createD1Store } from "../src/d1-store.ts";
const runtime = new Miniflare({
  modules: true,
  script: "export default { fetch() { return new Response('test'); } }",
  compatibilityDate: "2026-06-06",
  d1Databases: ["DB"],
});
let db: D1Database;
const stamp = 1790090000000;
beforeAll(async () => {
  db = await runtime.getD1Database("DB");
  for (const sql of readFileSync(
    new URL("../migrations/d1/0006_capture_governance.sql", import.meta.url),
    "utf8",
  ).split("-- statement-breakpoint"))
    if (sql.trim()) await db.prepare(sql).run();
});
afterAll(async () => {
  await runtime.dispose();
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
        // history tables and no Hyperdrive or D1 is bound beside it.
        NATIVE_PRODUCER_STORE: {
          tables: [
            "emission_gate_param_history",
            "subnet_emission_enabled_history",
            "emission_flow_watch",
          ],
          store: createD1Store(db),
        },
        HYPERDRIVE: undefined,
        EMISSION_GATE_SYNC_SECRET: "fixture",
      }),
      {},
    );
  const first = await post();
  assert.equal(first.status, 200, await first.text());
  const before = await db
    .prepare("SELECT COUNT(*) AS n FROM emission_gate_param_history")
    .first("n");
  assert.equal(before, 4);
  const second = await post();
  assert.equal(second.status, 200, await second.text());
  assert.equal(
    await db
      .prepare("SELECT COUNT(*) AS n FROM emission_gate_param_history")
      .first("n"),
    before,
  );
  const changes = await loadEmissionChanges(createD1Store(db), {});
  assert.ok(changes);
});
