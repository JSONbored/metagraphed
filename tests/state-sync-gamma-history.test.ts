// The gamma-network-history family (src/db/state-sync-gamma-history.ts,
// migration 0134) against a real PostgreSQL engine (PGlite): a walk's rows
// land before the floor and never touch the gamma capture's rows, a rerun
// replaces what the earlier walk wrote, and a walk that ends before the floor
// is refused.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { createPgLaneHealth } from "../src/lane-health-pg.ts";
import { loadLatestLaneHealth } from "../src/lane-health.ts";
import { laneExpectsAnotherVerdict } from "../src/lane-alarm.ts";
import type {
  StateSyncQuery,
  StateSyncStore,
} from "../src/state-sync-store.ts";

const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const HASH = `0x${"ab".repeat(32)}`;
const T0 = Date.UTC(2026, 11, 1, 23, 0, 0);

const row = (
  valid_from: number,
  valid_to: number | null,
  enabled: boolean,
  oracle: number | null = null,
) => ({
  valid_from,
  valid_to,
  enabled,
  oracle: oracle === null ? null : k(oracle),
});

/** The walk the tests post: Gamma off from 100, switched on with an oracle
 * at 400, still on at the walk's block. */
const walk = (block: number, overrides: Record<string, unknown> = {}) => ({
  family: "gamma-network-history",
  block_number: block,
  block_hash: HASH,
  block_time: T0,
  chunk: { index: 0, count: 1 },
  complete_from: 100,
  rows: [row(100, 400, false), row(400, null, true, 1)],
  block_times: [
    { block_number: 100, block_time: T0 - 100_000 },
    { block_number: 400, block_time: T0 - 50_000 },
  ],
  ...overrides,
});

describe("the gamma-network-history contract", () => {
  const refused = (body: unknown) =>
    assert.equal(StateSyncSchema.safeParse(body).success, false);

  test("a walk parses, and one that contradicts itself is refused", () => {
    assert.equal(StateSyncSchema.safeParse(walk(2500)).success, true);
    refused(walk(2500, { complete_from: 2600 }));
    // A row before the walk began, or past its block.
    refused(walk(2500, { rows: [row(50, 400, false)] }));
    refused(walk(2500, { rows: [row(100, 2600, false)] }));
    // An empty span, and rows that overlap or follow an open one.
    refused(walk(2500, { rows: [row(400, 400, false)] }));
    refused(walk(2500, { rows: [row(100, 500, false), row(400, null, true)] }));
    refused(
      walk(2500, { rows: [row(100, null, false), row(400, null, true)] }),
    );
  });
});

describe("the gamma-network-history writer (PGlite)", () => {
  let db: PGlite;
  let store: StateSyncStore;
  const run =
    (runner: PGlite | { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
  const chain: StateSyncQuery = { query: async <T>() => [] as T[] };
  const sql = <T = Record<string, unknown>>(text: string) => run(db)<T>(text);
  const migration = (name: string) =>
    readFileSync(
      new URL(`../migrations/postgres/${name}`, import.meta.url),
      "utf8",
    );
  const write = (body: unknown) => store.write(StateSyncSchema.parse(body));

  const ranges = () =>
    sql(
      "SELECT valid_from::text AS f, valid_to::text AS t, enabled, " +
        "encode(oracle, 'hex') AS oracle FROM gamma_network ORDER BY valid_from",
    );
  const ORACLE = k(1).slice(2);

  beforeEach(async () => {
    db = new PGlite();
    for (const name of [
      "0057_chain_core.sql",
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0074_market.sql",
      "0089_state_param_scopes.sql",
      "0128_state_subnet_history.sql",
      "0134_state_gamma_network_history.sql",
    ])
      await db.exec(migration(name));
    await db.exec("SET search_path TO state");
    store = createPgStateSyncStore(
      {
        read: { query: run(db) },
        transaction: (callback) =>
          db.transaction((tx) =>
            callback({ query: run(tx as unknown as PGlite) }),
          ),
      },
      chain,
    );
  });

  /** The gamma capture: on with the oracle from block 1000, read whole at
   * 2000. */
  const captured = async () => {
    await db.query(
      "INSERT INTO state.gamma_network (valid_from, enabled, oracle) " +
        "VALUES (1000, true, $1::bytea)",
      [Uint8Array.from({ length: 32 }, (_, i) => (i === 31 ? 1 : 0))],
    );
    await db.exec(
      "INSERT INTO state.observations (family, block_number, observed_at) " +
        "VALUES ('gamma_network', 2000, now())",
    );
  };

  test("a completion belongs to one sampled Gamma walk and poller", async () => {
    const lane = "gamma-network-history-backfill";
    const tick = {
      lane,
      verdict: "ok",
      checked_at: String(T0),
      detail: "0 scanned, 0 written, 0 error(s)",
    };
    const reader = {
      async query<Row>() {
        return [{ ...tick }] as Row[];
      },
      async first<Row>(text: string, values: unknown[] = []) {
        const result = await db.query<Row>(text, values);
        return result.rows[0] ?? null;
      },
    };
    const health = createPgLaneHealth({
      read: reader,
      producer: {
        ...reader,
        async run() {
          throw new Error("read only");
        },
        async transaction() {
          throw new Error("read only");
        },
      },
    });
    const latest = async () => (await loadLatestLaneHealth(health))[lane]!;
    const active = async () => laneExpectsAnotherVerdict(await latest());
    await captured();
    await write(walk(2500));
    await db.exec(`
      CREATE SCHEMA ops;
      CREATE FUNCTION ops.ms_instant(bigint) RETURNS timestamptz LANGUAGE SQL
        AS 'SELECT to_timestamp($1 / 1000.0)';
      CREATE TABLE ops.lane_verdicts (lane text, verdict text, checked_at timestamptz);
      UPDATE walks SET started_at = ops.ms_instant(${T0 - 2000}),
        completed_at = ops.ms_instant(${T0 - 1000}) WHERE family = 'gamma_network_history';
    `);
    assert.ok(await active(), "no later poller start");
    const start = (at: number) =>
      db.query(
        "INSERT INTO ops.lane_verdicts VALUES ('poller-build', 'ok', ops.ms_instant($1))",
        [at],
      );
    await start(T0 + 1000);
    const done = await latest();
    assert.equal(done.completed_history_block, 2500);
    assert.equal(done.checked_at, T0);
    assert.match(done.detail!, /Sampled history through #2500/);
    assert.ok(!laneExpectsAnotherVerdict(done));
    await sql("UPDATE gamma_network SET valid_to = 399 WHERE valid_from = 100");
    assert.ok(await active(), "a gap before the capture floor");
    await sql("UPDATE gamma_network SET valid_to = 400 WHERE valid_from = 100");
    assert.ok(!(await active()));
    await start(T0 - 500);
    assert.ok(await active(), "a later walk cannot reuse a receipt");
  });

  test("a walk lands before the floor and leaves the capture's rows alone", async () => {
    await captured();
    const receipt = await write(walk(2500));
    assert.deepEqual(
      [receipt.applied, receipt.complete, receipt.opened, receipt.closed],
      [true, true, 2, 0],
    );
    assert.deepEqual(await ranges(), [
      { f: "100", t: "400", enabled: false, oracle: null },
      // Held at the walk's block: closed at the floor, where the capture's
      // own row begins.
      { f: "400", t: "1000", enabled: true, oracle: ORACLE },
      { f: "1000", t: null, enabled: true, oracle: ORACLE },
    ]);
    assert.deepEqual(
      await sql(
        "SELECT floor::text AS floor, complete_from::text AS c, " +
          "block_number::text AS b FROM gamma_network_history",
      ),
      [{ floor: "1000", c: "100", b: "2500" }],
    );
    assert.deepEqual(
      await sql(
        "SELECT block_number::text AS b FROM block_times ORDER BY block_number",
      ),
      [{ b: "100" }, { b: "400" }],
    );
  });

  test("a second walk replaces what the first wrote, and the floor stays", async () => {
    await captured();
    await write(walk(2500));
    const receipt = await write(
      walk(3000, { rows: [row(100, null, true)], block_times: [] }),
    );
    assert.deepEqual([receipt.opened, receipt.closed], [1, 2]);
    assert.deepEqual(await ranges(), [
      { f: "100", t: "1000", enabled: true, oracle: null },
      { f: "1000", t: null, enabled: true, oracle: ORACLE },
    ]);
  });

  test("a walk naming a block's time twice is refused, and nothing lands", async () => {
    await captured();
    await assert.rejects(
      write(
        walk(2500, {
          block_times: [
            { block_number: 100, block_time: T0 },
            { block_number: 100, block_time: T0 },
          ],
        }),
      ),
      /block_times names a block twice/,
    );
    assert.deepEqual(await ranges(), [
      { f: "1000", t: null, enabled: true, oracle: ORACLE },
    ]);
  });

  test("a walk that ends before the floor is refused, and nothing lands", async () => {
    await captured();
    await assert.rejects(
      write(walk(900, { rows: [row(100, 400, false)] })),
      /the walk ends at 900, before the gamma network's floor 1000/,
    );
    assert.deepEqual(await ranges(), [
      { f: "1000", t: null, enabled: true, oracle: ORACLE },
    ]);
    assert.deepEqual(await sql("SELECT * FROM gamma_network_history"), []);
  });

  test("with no capture yet, the floor is the walk's own block", async () => {
    const receipt = await write(walk(2500));
    assert.equal(receipt.opened, 2);
    assert.deepEqual(await ranges(), [
      { f: "100", t: "400", enabled: false, oracle: null },
      { f: "400", t: "2500", enabled: true, oracle: ORACLE },
    ]);
  });
});
