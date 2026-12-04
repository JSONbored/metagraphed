// Migrations 0092 and 0113 on TimescaleDB itself: the weights projections' 7-day
// window from the WeightsSet spans, against the same window read from the
// rows, in the engine the fleet runs.
//
// A synthetic event table shaped like finney's WeightsSet traffic: 8,192
// setters (128 subnets of 64 uids) each setting weights about once a tempo,
// so 23 WeightsSet events a block, among 40 events a block, over 8 chunks of
// 5,040 blocks (a tenth of the fleet's chunk), the oldest 6 compressed as
// chain.compress_covered_chunks would, BEFORE 0092 exists. Blocks are 16 s
// apart, so the 7-day window starts inside the oldest, compressed chunk and
// part-way through a span. Then:
//
// - 0092's own cost on that table, and the writer's fill of it, a slice at a
//   time; the spans must equal what the rows fold to;
// - 0113's re-cut and its refill of what 0092 folded, a slice at a time,
//   which the lanes wait for before they read the spans;
// - chain-weights and chain-weight-setters computed by the lanes through the
//   spans and through the rows (a pending fill forces the rows): the same
//   cards, each way's time recorded, and the spans' held to a bound well
//   inside the 30 s statement timeout. Time is the one thing measured here
//   that a runner's load moves, so only the spans' side is asserted, with
//   room; the rows' side is recorded.
//
// The setter population, and so the spans a window reads, is finney's; the
// events a window holds are about a thirty-fifth of finney's 70 million, so
// the rows' time here is far below the fleet's while the spans' is not.
//
// The run prints one `chain-core-weight-sets:` line with what it measured,
// and the spans read's plan.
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
/** WeightsSet events a block: 8,192 setters each once a tempo of 360 blocks. */
const WEIGHT_SETS = 23;
const SETTERS = 8192;
const STEP_S = 16;
const T0 = 1_795_000_000;
const NOW = (T0 + (BLOCKS - 1) * STEP_S + 1) * 1000;
const DAY = 86_400_000;
/** What a lane may spend through the spans: well inside the 30 s statement
 * timeout the rows ran into, with the fleet's setter population. */
const SPANS_BOUND_MS = 3000;

const measured: Record<string, unknown> = {};

/** One insert of `count` blocks from `first`, as the writer sends them:
 * kind 1 is a Withdraw, kind 2 a WeightsSet whose setter cycles through all
 * 8,192 every 356 blocks; every seventh carries its subnet as a newtype. */
function batch(first: number, count: number): string {
  return `
    INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
    SELECT 'finney', b, i, CASE WHEN i < ${WEIGHT_SETS} THEN 2 ELSE 1 END, 1, i,
      CASE WHEN i >= ${WEIGHT_SETS} THEN '[]'::jsonb
        WHEN s % 7 = 0 THEN jsonb_build_array(jsonb_build_array(1 + s / 64), s % 64)
        ELSE jsonb_build_array(1 + s / 64, s % 64) END
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${PER_BLOCK - 1}) i,
      LATERAL (SELECT ((b * ${WEIGHT_SETS} + i) % ${SETTERS})::int AS s) x
    ON CONFLICT DO NOTHING`;
}

async function time(sql: string): Promise<number> {
  const started = process.hrtime.bigint();
  await client.query(sql);
  return Number(process.hrtime.bigint() - started) / 1e6;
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

const lane = (name: string) =>
  PROJECTION_LANES.find((candidate) => candidate.name === name)!;

type Row = Record<string, unknown>;
type Card = { windows: Record<string, { rows: Row[]; totals?: Row }> };

/** One lane's card through the spans, then through the rows, each timed. */
async function bothWays(name: string) {
  const scoped = await chainCoreProjectionEnv(
    env as unknown as Env,
    ["mainnet"],
    NOW,
  );
  statements.length = 0;
  let started = process.hrtime.bigint();
  const spans = (await lane(name).compute(scoped!, "mainnet")) as Card | null;
  const spansMs = Number(process.hrtime.bigint() - started) / 1e6;
  const spanReads = [...statements];
  await client.query(
    "UPDATE chain.weight_set_fill SET pending_through = first_block WHERE network_id = 'finney'",
  );
  statements.length = 0;
  started = process.hrtime.bigint();
  let rows: Card | null;
  try {
    rows = (await lane(name).compute(scoped!, "mainnet")) as Card | null;
  } finally {
    await client.query(
      "UPDATE chain.weight_set_fill SET pending_through = first_block - 1 WHERE network_id = 'finney'",
    );
  }
  const rowsMs = Number(process.hrtime.bigint() - started) / 1e6;
  return { spans, rows, spansMs, rowsMs, spanReads };
}

const byCount = (a: Row, b: Row) =>
  Number(b.weight_sets) - Number(a.weight_sets) ||
  Number(a.netuid ?? -1) - Number(b.netuid ?? -1) ||
  Number(a.uid ?? -1) - Number(b.uid ?? -1);

describe("the chain core's WeightsSet spans on TimescaleDB", () => {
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
        ('Balances', 'Withdraw'), ('SubtensorModule', 'WeightsSet');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), 1, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS - 1}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    // The window as it stood before 0092: written, then compressed but the
    // newest two chunks.
    let written = 0;
    for (let at = 0; at < BLOCKS; at += 504)
      written += await time(batch(BASE + at, 504));
    await client.query(`
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.events') c ORDER BY 1 LIMIT ${CHUNKS - 2}) s`);
    await client.query("ANALYZE");
    const spans = await time(migration("0092_chain_core_weight_spans.sql"));
    measured.migration = { ms: spans };
    measured.writer = {
      us_per_event_bulk_without_trigger:
        (written * 1000) / (BLOCKS * PER_BLOCK),
    };
  });

  after(async () => {
    console.log(`chain-core-weight-sets: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("folds the rows held before it, a slice at a time, into exactly the rows' own spans", async () => {
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chain.weight_set_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_weight_sets()");
      slices += 1;
      assert.ok(slices < 400, "the fill does not finish");
    }
    const { rows } = await client.query<Record<string, number>>(`
      WITH fold AS (
        SELECT network_id, (block_number / 1000)::integer AS span, chain.weight_set_netuid(args) AS netuid,
          chain.weight_set_position(args, 1) AS uid, count(*)::integer AS events,
          min(block_number) AS first_block, max(block_number) AS last_block
        FROM chain.events WHERE kind = 2 GROUP BY 1, 2, 3, 4),
      held AS (SELECT network_id, span, netuid, uid, events, first_block, last_block FROM chain.weight_set_spans)
      SELECT (SELECT count(*)::int FROM (SELECT * FROM fold EXCEPT SELECT * FROM held) d) AS missing,
        (SELECT count(*)::int FROM (SELECT * FROM held EXCEPT SELECT * FROM fold) d) AS extra,
        (SELECT count(*)::int FROM held) AS span_rows,
        (SELECT count(*)::int FROM chain.events WHERE kind = 2) AS weight_sets`);
    assert.equal(rows[0]!.missing, 0);
    assert.equal(rows[0]!.extra, 0);
    measured.fill = {
      slices,
      ms_per_slice: sliceMs / slices,
      events_per_second: (BLOCKS * PER_BLOCK) / (sliceMs / 1000),
    };
    measured.spans = {
      rows: rows[0]!.span_rows,
      weight_sets: rows[0]!.weight_sets,
      weight_sets_per_row: rows[0]!.weight_sets! / rows[0]!.span_rows!,
    };
  });

  it("0113 re-cuts the spans and refills what 0092 folded, a slice at a time, to the same spans", async () => {
    const recut = await time(
      migration("0113_chain_core_weight_set_mechanisms.sql"),
    );
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chain.weight_set_refill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_weight_set_refill()");
      slices += 1;
      assert.ok(slices < 400, "the refill does not finish");
    }
    // Every set here names a subnet below 1024, so 0092's decode and 0113's
    // agree: the refill finds nothing to fold again, and the spans stay
    // exactly what the rows fold to.
    const { rows } = await client.query<Record<string, number>>(`
      WITH fold AS (
        SELECT network_id, (block_number / 1000)::integer AS span, chain.weight_set_netuid(args) AS netuid,
          chain.weight_set_position(args, 1) AS uid, count(*)::integer AS events,
          min(block_number) AS first_block, max(block_number) AS last_block
        FROM chain.events WHERE kind = 2 GROUP BY 1, 2, 3, 4),
      held AS (SELECT network_id, span, netuid, uid, events, first_block, last_block FROM chain.weight_set_spans)
      SELECT (SELECT count(*)::int FROM (SELECT * FROM fold EXCEPT SELECT * FROM held) d) AS missing,
        (SELECT count(*)::int FROM (SELECT * FROM held EXCEPT SELECT * FROM fold) d) AS extra`);
    assert.equal(rows[0]!.missing, 0);
    assert.equal(rows[0]!.extra, 0);
    measured.refill = {
      migration_ms: recut,
      slices,
      ms_per_slice: slices ? sliceMs / slices : 0,
    };
  });

  it("answers chain-weights' 7-day window from the spans with the rows' card, inside its bound", async () => {
    const { spans, rows, spansMs, rowsMs, spanReads } =
      await bothWays("chain-weights");
    assert.ok(spans && rows);
    assert.deepEqual(Object.keys(spans.windows), ["7d"]);
    for (const card of [spans, rows])
      card.windows["7d"]!.rows = [...card.windows["7d"]!.rows].sort(byCount);
    assert.deepEqual(spans, rows);
    assert.equal(spans.windows["7d"]!.rows.length, 128);
    assert.ok(
      spanReads.every((text) => !text.includes("FROM chain.account_events")),
    );
    measured.chain_weights = { spans_ms: spansMs, rows_ms: rowsMs };
    assert.ok(
      spansMs < SPANS_BOUND_MS,
      `spans ${spansMs} ms against ${SPANS_BOUND_MS}`,
    );
    // The spans read's plan, for the record.
    const pairs = spanReads.find((text) => text.includes("weight_set_spans"))!;
    const window = await client.query<{ first_block: string }>(
      "SELECT min(block_number)::text AS first_block FROM chain.blocks WHERE produced_at >= to_timestamp($1::float8 / 1000)",
      [NOW - 7 * DAY],
    );
    const first = Number(window.rows[0]!.first_block);
    const span = Math.ceil(first / 1000);
    const kind = 2;
    const plan = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(pairs)}`,
      ["finney", span, "finney", first, span * 1000, kind, "finney", "finney"],
    );
    for (const row of plan.rows)
      console.log(`chain-core-weight-sets-plan: ${row["QUERY PLAN"]}`);
    measured.window = { first_block: first, edge_blocks: span * 1000 - first };
  });

  it("answers chain-weight-setters' 7-day window from the spans with the rows' totals and leaderboard, inside its bound", async () => {
    const { spans, rows, spansMs, rowsMs } = await bothWays(
      "chain-weight-setters",
    );
    assert.ok(spans && rows);
    const mine = spans.windows["7d"]!;
    const theirs = rows.windows["7d"]!;
    assert.deepEqual(mine.totals, theirs.totals);
    assert.equal(Number(mine.totals!.distinct_setters), SETTERS);
    // The leaderboard is the whole population, past the 1,000 the network
    // outgrew: every one of the 8,192 setters, the same counts as the rows',
    // and each pair the spans name holds exactly the rows' count and readings.
    assert.equal(mine.rows.length, SETTERS);
    assert.equal(theirs.rows.length, SETTERS);
    assert.deepEqual(
      mine.rows.map((row) => String(row.weight_sets)),
      [...theirs.rows].sort(byCount).map((row) => String(row.weight_sets)),
    );
    const cutoff = NOW - 7 * DAY;
    const fold = await client.query<Row>(
      `SELECT chain.weight_set_netuid(e.args) AS netuid, chain.weight_set_position(e.args, 1) AS uid,
         count(*) AS weight_sets, min(chain.epoch_ms(b.produced_at)) AS first_set,
         max(chain.epoch_ms(b.produced_at)) AS last_set
       FROM chain.events e JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
       WHERE e.kind = 2 AND b.produced_at >= to_timestamp($1::float8 / 1000) GROUP BY 1, 2`,
      [cutoff],
    );
    const byPair = new Map(
      fold.rows.map((row) => [`${row.netuid},${row.uid}`, row]),
    );
    for (const row of mine.rows)
      assert.deepEqual(row, byPair.get(`${row.netuid},${row.uid}`));
    measured.chain_weight_setters = { spans_ms: spansMs, rows_ms: rowsMs };
    assert.ok(
      spansMs < SPANS_BOUND_MS,
      `spans ${spansMs} ms against ${SPANS_BOUND_MS}`,
    );
  });
});
