// The subnet-history family (src/db/state-sync-history.ts, migration 0128)
// against a real PostgreSQL engine (PGlite): a walk's rows land before each
// netuid's floor and never touch the forward lanes' rows, a rerun replaces
// what the earlier walk wrote, and the lifecycle read dates a registration
// from the block times the walk recorded.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { createSubnetHistoryReads } from "../src/db/subnet-history-state.ts";
import { createPgSubnetStateStore } from "../src/db/subnet-state.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { buildSubnetOwnershipHistory } from "../src/subnet-ownership-history.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { createPgLaneHealth } from "../src/lane-health-pg.ts";
import { loadLatestLaneHealth } from "../src/lane-health.ts";
import { laneExpectsAnotherVerdict } from "../src/lane-alarm.ts";
import type {
  StateSyncQuery,
  StateSyncStore,
} from "../src/state-sync-store.ts";
import { withRegistrations } from "./helpers/registration-events.ts";

const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const HASH = `0x${"ab".repeat(32)}`;
const T0 = Date.UTC(2026, 11, 1, 23, 0, 0);
const whole = { from: null, to: null };

const read = (block: number) => ({
  block_number: block,
  block_hash: HASH,
  block_time: T0,
  chunk: { index: 0, count: 1 },
});

const subnet = (
  netuid: number,
  registered: number,
  owner: number,
  hotkey: number | null = owner,
) => ({
  netuid,
  registered_at_block: registered,
  owner_hotkey: hotkey === null ? null : k(hotkey),
  owner_coldkey: k(owner + 100),
  token_name: null,
  token_symbol: null,
});

const identity = (netuid: number, name: string) => ({
  netuid,
  subnet_name: name,
  github_repo: null,
  subnet_contact: null,
  subnet_url: null,
  discord: null,
  description: null,
  logo_url: null,
  additional: null,
});

const span = (valid_from: number, valid_to: number | null) => ({
  valid_from,
  valid_to,
});

/** The walk the tests post: netuid 1 registered twice and renamed, netuid 3
 * registered and gone before the forward lanes began. */
const walk = (block: number, overrides: Record<string, unknown> = {}) => ({
  family: "subnet-history",
  ...read(block),
  range: whole,
  complete_from: 0,
  exact_from: null,
  subnets: [
    { ...subnet(1, 10, 5, null), ...span(10, 500) },
    { ...subnet(1, 500, 6), ...span(500, null) },
    { ...subnet(3, 5, 9), ...span(5, 300) },
  ],
  identities: [
    { ...identity(1, "first team"), ...span(20, 500) },
    { ...identity(1, "second team"), ...span(600, null) },
  ],
  block_times: [
    { block_number: 10, block_time: T0 - 100_000 },
    { block_number: 500, block_time: T0 - 50_000 },
  ],
  ...overrides,
});

describe("the subnet-history contract", () => {
  const refused = (body: unknown) =>
    assert.equal(StateSyncSchema.safeParse(body).success, false);

  test("a walk parses, and one that contradicts itself is refused", () => {
    assert.equal(StateSyncSchema.safeParse(walk(2500)).success, true);
    refused(walk(2500, { complete_from: 2600 }));
    refused(walk(2500, { exact_from: 2600 }));
    refused(
      walk(2500, { subnets: [{ ...subnet(1, 10, 5), ...span(400, 400) }] }),
    );
    refused(
      walk(2500, { subnets: [{ ...subnet(1, 450, 5), ...span(400, 500) }] }),
    );
    refused(
      walk(2500, { subnets: [{ ...subnet(1, 10, 5), ...span(10, 2600) }] }),
    );
    refused(
      walk(2500, {
        complete_from: 100,
        identities: [{ ...identity(1, "x"), ...span(20, 500) }],
      }),
    );
  });
});

describe("the subnet-history writer (PGlite)", () => {
  let db: PGlite;
  let store: StateSyncStore;
  const run =
    (runner: PGlite | { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
  const empty: StateSyncQuery = { query: async <T>() => [] as T[] };
  const sql = <T = Record<string, unknown>>(text: string) => run(db)<T>(text);
  const migration = (name: string) =>
    readFileSync(
      new URL(`../migrations/postgres/${name}`, import.meta.url),
      "utf8",
    );
  const write = (body: unknown) => store.write(StateSyncSchema.parse(body));

  const subnets = () =>
    sql(
      "SELECT netuid, valid_from::text AS f, valid_to::text AS t, " +
        "registered_at_block::text AS r, owner_hotkey IS NULL AS no_hotkey " +
        "FROM subnets ORDER BY netuid, valid_from",
    );
  const identities = () =>
    sql(
      "SELECT netuid, valid_from::text AS f, valid_to::text AS t, subnet_name AS name " +
        "FROM subnet_identities ORDER BY netuid, valid_from",
    );

  beforeEach(async () => {
    db = new PGlite();
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0128_state_subnet_history.sql",
      "0148_state_registration_rewrites.sql",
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
      // The walk's second registration of netuid 1 was announced.
      withRegistrations(empty, [[1, 500]]),
    );
    // The forward lanes: netuid 1 from block 1000, its owner moving at 2000;
    // netuid 2 from 1000; netuid 1's identity from 1000.
    for (const [block, owner] of [
      [1000, 6],
      [2000, 7],
    ])
      await write({
        family: "subnets",
        ...read(block),
        range: whole,
        rows: [subnet(1, 500, owner), subnet(2, 900, 8)],
      });
    await write({
      family: "subnet-identities",
      ...read(1000),
      range: whole,
      rows: [identity(1, "second team")],
    });
  });

  test("a completion belongs to one exact walk and poller", async () => {
    const lane = "subnet-history-backfill";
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
    await write(walk(2500, { exact_from: 0 }));
    await db.exec(`
      CREATE SCHEMA ops;
      CREATE FUNCTION ops.ms_instant(bigint) RETURNS timestamptz LANGUAGE SQL
        AS 'SELECT to_timestamp($1 / 1000.0)';
      CREATE TABLE ops.lane_verdicts (lane text, verdict text, checked_at timestamptz);
      UPDATE walks SET started_at = ops.ms_instant(${T0 - 2000}),
        completed_at = ops.ms_instant(${T0 - 1000}) WHERE family = 'subnet_history';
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
    assert.match(done.detail!, /through #2500/);
    assert.ok(!laneExpectsAnotherVerdict(done));
    await sql("UPDATE subnet_history SET exact_from = NULL WHERE netuid = 1");
    assert.ok(await active(), "one sampled subnet");
    await sql("UPDATE subnet_history SET exact_from = 0");
    const setChunks = "UPDATE walks SET received = $1 WHERE family = $2";
    const received = (list: string) =>
      db.query(setChunks, [list, "subnet_history"]);
    await received("{}");
    assert.ok(await active(), "missing chunk");
    await received("{0}");
    assert.ok(!(await active()));
    await start(T0 - 500);
    assert.ok(await active(), "a new crawl cannot inherit the earlier walk");
  });

  test("a walk lands before each floor and leaves the forward rows alone", async () => {
    const receipt = await write(walk(2500));
    assert.deepEqual(
      [receipt.applied, receipt.complete, receipt.opened, receipt.closed],
      [true, true, 5, 0],
    );
    assert.deepEqual(await subnets(), [
      { netuid: 1, f: "10", t: "500", r: "10", no_hotkey: true },
      // Held at the walk's block: closed at the floor, where the forward
      // lane's own row begins.
      { netuid: 1, f: "500", t: "1000", r: "500", no_hotkey: false },
      { netuid: 1, f: "1000", t: "2000", r: "500", no_hotkey: false },
      { netuid: 1, f: "2000", t: null, r: "500", no_hotkey: false },
      { netuid: 2, f: "1000", t: null, r: "900", no_hotkey: false },
      { netuid: 3, f: "5", t: "300", r: "5", no_hotkey: false },
    ]);
    assert.deepEqual(await identities(), [
      { netuid: 1, f: "20", t: "500", name: "first team" },
      { netuid: 1, f: "600", t: "1000", name: "second team" },
      { netuid: 1, f: "1000", t: null, name: "second team" },
    ]);
    // Netuid 3 has no forward row: its floor is the forward lanes' newest
    // observation, since the walk's block is later.
    assert.deepEqual(
      await sql(
        "SELECT netuid, subnets_floor::text AS s, identities_floor::text AS i, " +
          "complete_from::text AS c, block_number::text AS b FROM subnet_history ORDER BY netuid",
      ),
      [
        { netuid: 1, s: "1000", i: "1000", c: "0", b: "2500" },
        { netuid: 2, s: "1000", i: "1000", c: "0", b: "2500" },
        { netuid: 3, s: "2000", i: "1000", c: "0", b: "2500" },
      ],
    );
    assert.deepEqual(
      await sql(
        "SELECT family, block_number::text AS b FROM observations " +
          "WHERE family = 'subnet_history'",
      ),
      [{ family: "subnet_history", b: "2500" }],
    );
  });

  test("a later walk replaces the earlier one's range, and a replay is a no-op", async () => {
    await write(walk(2500));
    const replay = await write(walk(2500));
    assert.equal(replay.applied, false);
    const again = await write(
      walk(2600, {
        subnets: [{ ...subnet(1, 500, 6), ...span(500, null) }],
        identities: [],
        block_times: [],
      }),
    );
    assert.deepEqual([again.opened, again.closed], [1, 5]);
    assert.deepEqual(await subnets(), [
      { netuid: 1, f: "500", t: "1000", r: "500", no_hotkey: false },
      { netuid: 1, f: "1000", t: "2000", r: "500", no_hotkey: false },
      { netuid: 1, f: "2000", t: null, r: "500", no_hotkey: false },
      { netuid: 2, f: "1000", t: null, r: "900", no_hotkey: false },
    ]);
    assert.deepEqual(await identities(), [
      { netuid: 1, f: "1000", t: null, name: "second team" },
    ]);
    // The floors were fixed by the first walk.
    assert.deepEqual(
      await sql(
        "SELECT subnets_floor::text AS s FROM subnet_history WHERE netuid = 3",
      ),
      [{ s: "2000" }],
    );
  });

  test("the forward lane carries on over a history", async () => {
    await write(walk(2500));
    const next = await write({
      family: "subnets",
      ...read(3000),
      range: whole,
      rows: [subnet(2, 900, 8)],
    });
    assert.deepEqual([next.opened, next.closed], [0, 1]);
    assert.deepEqual(
      (await subnets()).filter((row) => row.netuid === 1).map((row) => row.t),
      ["500", "1000", "2000", "3000"],
    );
  });

  test("a walk that ends before a floor, or names a row twice, is refused", async () => {
    await assert.rejects(
      write(
        walk(900, {
          subnets: [{ ...subnet(1, 500, 6), ...span(500, null) }],
          identities: [],
          block_times: [],
        }),
      ),
      /the walk ends at 900, before subnet 1's floor 1000/,
    );
    await assert.rejects(
      write(
        walk(2500, {
          subnets: [
            { ...subnet(1, 10, 5), ...span(10, 600) },
            { ...subnet(1, 500, 6), ...span(500, null) },
          ],
        }),
      ),
      /subnets rows of subnet 1 overlap at 500/,
    );
    await assert.rejects(
      write(
        walk(2500, {
          block_times: [
            { block_number: 10, block_time: T0 },
            { block_number: 10, block_time: T0 },
          ],
        }),
      ),
      /block_times names a block twice/,
    );
    await assert.rejects(
      write(walk(2500, { range: { from: 2, to: 3 } })),
      /subnets row 0 is outside its range/,
    );
    // Nothing of a refused walk landed.
    assert.deepEqual(await sql("SELECT netuid FROM subnet_history"), []);
  });

  test("only a closed row may hold no owner hotkey", async () => {
    await assert.rejects(
      sql(
        "INSERT INTO subnets (netuid, valid_from, registered_at_block, owner_coldkey) " +
          "VALUES (9, 1, 1, decode(repeat('00', 32), 'hex'))",
      ),
      /subnets_current_owner_hotkey/,
    );
  });

  test("the lifecycle dates a registration before the chain core from the walk's block times", async () => {
    await write(walk(2500));
    const reads = createSubnetHistoryReads(
      { query: run(db) },
      { query: async <T>() => [] as T[] },
      async () => ({ block: 2500, ms: T0 }),
    );
    const events = await reads.lifecycle(1, { limit: 10, offset: 0 });
    const first = events?.find(
      (event) => event.event === "registered" && event.block_number === 10,
    );
    assert.deepEqual(first, {
      netuid: 1,
      event: "registered",
      block_number: 10,
      observed_at: T0 - 100_000,
      predates_capture: false,
    });
    assert.ok(
      events?.some(
        (event) => event.event === "deregistered" && event.block_number === 500,
      ),
      "the first registration ends where the second began",
    );
  });

  test("the owner ledger names a re-registration's owner at its block", async () => {
    await write(walk(2500));
    const ledger = await createPgSubnetStateStore(
      { query: run(db) },
      { query: async <T>() => [] as T[] },
    ).ownerObservations(1);
    // The walk's rows begin at exact blocks; the forward rows at a pass.
    assert.deepEqual(
      ledger?.map((row) => [row.block_number, row.registered_at_block]),
      [
        [10, 10],
        [500, 500],
        [null, 500],
        [null, 500],
        [null, 500],
      ],
    );
    const ss58 = (n: number) =>
      encodeAccountId32(Uint8Array.from(Buffer.from(k(n).slice(2), "hex")));
    const history = buildSubnetOwnershipHistory([], 1, {
      observations: ledger,
    });
    assert.deepEqual(
      (history.ownership_changes as Record<string, unknown>[]).map((change) => [
        change.source,
        change.block_number,
        change.new_coldkey,
      ]),
      [
        ["registration", 500, ss58(106)],
        ["owner-observation", null, ss58(107)],
      ],
    );
  });
});
