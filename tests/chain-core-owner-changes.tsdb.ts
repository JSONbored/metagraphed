// Migration 0100 on TimescaleDB itself: the chain-ownership lane's
// SubnetOwnerChanged stream from the table 0100's trigger keeps, against the
// same stream read from the events by kind, in the engine the fleet runs.
//
// A synthetic event table shaped like finney's: 40 events a block over 8
// chunks of 5,040 blocks (a tenth of the fleet's chunk), the oldest 6
// compressed as chain.compress_covered_chunks would, BEFORE 0100 exists, with
// a SubnetOwnerChanged in a handful of blocks (compressed and not) and another
// pallet's event of the same name beside some. Then:
//
// - 0100's own cost on that table, and the writer's fill of it, a slice at a
//   time; the table must hold exactly the events the kind names;
// - the lane computed through the table: the events' rows, a plan that never
//   reads chain.events, held to a bound well inside the 30 s statement
//   timeout. The by-kind read of the events is timed beside it, for the
//   record: it is what grows with the backfill toward genesis;
// - an insert after 0100 whose batch holds a change: the trigger's row.
//
// The run prints one `chain-core-owner-changes:` line with what it measured,
// and the table read's plan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { chainCoreProjectionEnv } from "../src/chain-core-projection.ts";
import { PROJECTION_LANES } from "../src/projection-lanes.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { tsdbFixtureUrl } from "./helpers/pg18-fixture.ts";

const url = tsdbFixtureUrl().toString();
const client = new Client({
  connectionString: url,
  connectionTimeoutMillis: 5000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const BASE = 9_000_000;
/** A tenth of the fleet's 50,400-block chunk, so 8 chunks load in CI. */
const CHUNK = 5040;
const CHUNKS = 8;
const BLOCKS = CHUNK * CHUNKS;
const PER_BLOCK = 40;
const STEP_S = 12;
const T0 = 1_795_000_000;
const NOW = (T0 + BLOCKS * STEP_S + 1) * 1000;
/** Kinds: 1 a Withdraw, 2 the SubnetOwnerChanged, 3 another pallet's event
 * of the same name, which is not the stream. */
const OWNER = 2;
const OTHER = 3;
/** Blocks (offsets from BASE) holding a SubnetOwnerChanged: in the oldest
 * compressed chunk, mid-history, and in the newest, uncompressed chunk. */
const CHANGES = [7, 5039, 5040, 20_000, 33_333, BLOCKS - 3];
/** The floor the coverage states: the change at block 7, below it, is held
 * but not served. */
const FLOOR = 10;
/** What the lane may spend through the table. */
const TABLE_BOUND_MS = 1000;

const measured: Record<string, unknown> = {};

async function time(sql: string): Promise<number> {
  const started = process.hrtime.bigint();
  await client.query(sql);
  return Number(process.hrtime.bigint() - started) / 1e6;
}

/** One insert of `count` blocks from `first`, as the writer sends them. */
function batch(first: number, count: number): string {
  const changes = CHANGES.map((c) => BASE + c).join(", ");
  return `
    INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
    SELECT 'finney', b, i,
      CASE WHEN i = ${PER_BLOCK - 1} AND b IN (${changes}) THEN ${OWNER}
        WHEN i = ${PER_BLOCK - 2} AND b % 997 = 0 THEN ${OTHER} ELSE 1 END,
      1, i,
      CASE WHEN i = ${PER_BLOCK - 1} AND b IN (${changes})
        THEN jsonb_build_array(b % 128, 'old' || b, 'new' || b) ELSE '[]'::jsonb END
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${PER_BLOCK - 1}) i
    ON CONFLICT DO NOTHING`;
}

const statements: string[] = [];
const env = {
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_CHAIN_READ_STORE: {
    tables: [],
    store: {
      query: async (text: string, values: unknown[] = []) => {
        statements.push(text);
        return (await client.query(toPositionalPlaceholders(text), values))
          .rows;
      },
    },
  },
};

const lane = PROJECTION_LANES.find((l) => l.name === "chain-ownership")!;

type Body = { row_count: number; rows: { block_number: unknown }[] };

describe("the chain core's SubnetOwnerChanged table on TimescaleDB", () => {
  before(async () => {
    await client.connect();
    await client.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
    // The suite's files share one database: each starts and ends with no
    // chain schema of its own.
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    for (const name of [
      "0057_chain_core.sql",
      "0058_chain_core_reads.sql",
      "0059_chain_core_block_time.sql",
      "0063_chain_core_columnstore.sql",
      "0064_chain_core_extrinsic_keys.sql",
      "0067_chain_core_block_headers.sql",
    ])
      await client.query(migration(name));
    await client.query(
      `SELECT set_chunk_time_interval('chain.events', ${CHUNK})`,
    );
    await client.query(`
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('Balances', 'Withdraw'), ('SubtensorModule', 'SubnetOwnerChanged'), ('Other', 'SubnetOwnerChanged');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), 1, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS - 1}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE + FLOOR}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    const kinds = await client.query<{ kind: number; pallet: string }>(
      "SELECT kind, pallet FROM chain.event_kinds WHERE name = 'SubnetOwnerChanged' ORDER BY kind",
    );
    assert.deepEqual(
      kinds.rows.map((row) => [row.kind, row.pallet]),
      [
        [OWNER, "SubtensorModule"],
        [OTHER, "Other"],
      ],
    );
    // The table as it stood before 0100: written, then compressed but the
    // newest two chunks.
    for (let at = 0; at < BLOCKS; at += 504)
      await client.query(batch(BASE + at, 504));
    await client.query(`
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.events') c ORDER BY 1 LIMIT ${CHUNKS - 2}) s`);
    await client.query("ANALYZE");
    measured.migration = {
      ms: await time(migration("0100_chain_core_owner_changes.sql")),
    };
  });

  after(async () => {
    console.log(`chain-core-owner-changes: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("declines while the fill is pending, then holds exactly the kind's events, a slice at a time", async () => {
    const scoped = await chainCoreProjectionEnv(
      env as unknown as Env,
      ["mainnet"],
      NOW,
    );
    assert.equal(await lane.compute(scoped!, "mainnet"), null);
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chain.subnet_owner_change_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_subnet_owner_changes()");
      slices += 1;
      assert.ok(slices < 400, "the fill does not finish");
    }
    assert.equal(slices, Math.ceil(BLOCKS / 250));
    const { rows } = await client.query<Record<string, number>>(`
      WITH events AS (
        SELECT network_id, block_number, event_index, kind, args FROM chain.events WHERE kind = ${OWNER}),
      held AS (SELECT network_id, block_number, event_index, kind, args FROM chain.subnet_owner_changes)
      SELECT (SELECT count(*)::int FROM (SELECT * FROM events EXCEPT SELECT * FROM held) d) AS missing,
        (SELECT count(*)::int FROM (SELECT * FROM held EXCEPT SELECT * FROM events) d) AS extra,
        (SELECT count(*)::int FROM held) AS held`);
    assert.deepEqual(rows[0], { missing: 0, extra: 0, held: CHANGES.length });
    measured.fill = { slices, ms_per_slice: sliceMs / slices };
  });

  it("answers the lane from the table with the events' rows, inside its bound and never reading chain.events", async () => {
    const scoped = await chainCoreProjectionEnv(
      env as unknown as Env,
      ["mainnet"],
      NOW,
    );
    statements.length = 0;
    const started = process.hrtime.bigint();
    const body = (await lane.compute(scoped!, "mainnet")) as Body | null;
    const tableMs = Number(process.hrtime.bigint() - started) / 1e6;
    const reads = [...statements];
    assert.ok(body);
    // Every change at or past the floor, oldest first; block 7's is below it.
    assert.deepEqual(
      body.rows.map((row) => Number(row.block_number)),
      CHANGES.filter((c) => c >= FLOOR).map((c) => BASE + c),
    );
    assert.ok(reads.every((text) => !text.includes("chain.events")));
    measured.lane = { table_ms: tableMs };
    assert.ok(
      tableMs < TABLE_BOUND_MS,
      `table ${tableMs} ms against ${TABLE_BOUND_MS}`,
    );

    // The read 0100 replaces, for the record: by kind over every chunk.
    measured.by_kind_ms = await time(`
      SELECT e.block_number, k.pallet, k.name AS method, e.args::text AS args,
        chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at
      FROM chain.events e JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
      JOIN chain.event_kinds k ON k.kind = e.kind
      WHERE e.network_id = 'finney' AND e.block_number >= ${BASE + FLOOR} AND e.kind = ${OWNER}
      ORDER BY e.block_number ASC, e.event_index ASC`);

    // The table read's plan: no chunk of chain.events in it.
    const read = reads.find((text) =>
      text.includes("FROM chain.subnet_owner_changes o"),
    )!;
    const plan = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(read)}`,
      ["finney", BASE + FLOOR],
    );
    const lines = plan.rows.map((row) => row["QUERY PLAN"]);
    for (const line of lines)
      console.log(`chain-core-owner-changes-plan: ${line}`);
    assert.ok(lines.every((line) => !/_hyper_|compress_hyper/.test(line)));
  });

  it("keeps a change a later insert carries, through the trigger", async () => {
    const at = BASE + BLOCKS;
    await client.query(`
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      VALUES ('finney', ${at}, decode(lpad(to_hex(${at}), 64, '0'), 'hex'), 497,
        to_timestamp(${T0 + BLOCKS * STEP_S}), 1, 2, 0, 0, now());
      INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
      VALUES ('finney', ${at}, 0, ${OTHER}, 1, 0, '[1, 2, 3]'),
        ('finney', ${at}, 1, ${OWNER}, 1, 0, '[9, "old", "new"]');`);
    const { rows } = await client.query<{ block_number: string }>(
      `SELECT block_number::text FROM chain.subnet_owner_changes WHERE block_number = ${at}`,
    );
    assert.deepEqual(rows, [{ block_number: String(at) }]);
  });
});
