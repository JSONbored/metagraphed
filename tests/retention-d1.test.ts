import assert from "node:assert/strict";
import { afterAll, beforeAll, beforeEach, test, vi } from "vitest";
import { Miniflare } from "miniflare";
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);
import { runNeonPrune, NEON_PRUNE_PLANS } from "../src/neon-prune.ts";

const runtime = new Miniflare({
  modules: true,
  script: "export default {fetch(){return new Response('test')}}",
  compatibilityDate: "2026-06-06",
  d1Databases: ["DB"],
});
let db: D1Database;
const ctx = { waitUntil() {} };
const hyperdrive = {
  connectionString: "postgresql://test:test@example.com/test",
};
const env = () => ({ D1_STATE: db, HYPERDRIVE: hyperdrive });

beforeAll(async () => {
  db = await runtime.getD1Database("DB");
});
afterAll(async () => runtime.dispose());
beforeEach(() => {
  pg.control.connects = 0;
  pg.control.queries.length = 0;
  pg.control.rows = [{ doomed: 2, survivors: 3 }];
});

test("fully migrated rolling windows skip Neon while still recording a healthy handoff", async () => {
  const verdicts: unknown[][] = [];
  const laneHealthDb = {
    async query() {
      return [];
    },
    async run(sql: string, values: unknown[] = []) {
      if (sql.startsWith("INSERT")) verdicts.push(values);
      return { changes: 1 };
    },
  };
  const owned = {
    ...env(),
    D1_STATE_TABLES: Object.keys(NEON_PRUNE_PLANS).join(","),
  };
  const expected = { attempted: false, outcomes: [] };
  assert.deepEqual(
    await runNeonPrune(owned, ctx, { laneHealthDb, now: () => 123 }),
    expected,
  );
  assert.deepEqual(
    await runNeonPrune({ ...owned, HYPERDRIVE: undefined }, ctx, {
      laneHealthDb,
    }),
    expected,
  );
  assert.equal(verdicts.length, 2);
  assert.equal(verdicts[0]![1], "ok");
  assert.equal(verdicts[0]![3], "retention owned by D1 capture lanes");
  assert.equal(pg.control.connects, 0);
});

test("mixed window ownership prunes only Neon tables and unbound D1 fails closed", async () => {
  const owned = { ...env(), D1_STATE_TABLES: "surface_checks" };
  const out = await runNeonPrune(owned, ctx);
  assert.equal(out.attempted, true);
  assert.deepEqual(
    out.outcomes?.map((item) => item.table),
    ["subnet_burn_history"],
  );
  assert.ok(
    pg.control.queries.some((q) =>
      q.text.startsWith("DELETE FROM subnet_burn_history"),
    ),
  );
  assert.ok(!pg.control.queries.some((q) => q.text.includes("surface_checks")));
  const connections = pg.control.connects;
  await assert.rejects(
    runNeonPrune({ ...owned, D1_STATE: undefined }, ctx),
    /unbound/,
  );
  assert.equal(pg.control.connects, connections);
});
