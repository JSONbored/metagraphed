// Migration 0119 on TimescaleDB itself: the extrinsics' day rollups kept by
// the trigger and the fill over the columnstore, the chain/activity and
// chain/fees cards read through them, and the chain core's concurrent writes
// meeting one day's rows.
//
// A synthetic extrinsics table shaped like finney's (three extrinsics a
// block, a fifth unsigned, the rest among 500 signers), over 8 chunks of
// 5,040 blocks (a tenth of the fleet's chunk), all but the newest compressed
// as chain.compress_covered_chunks would, BEFORE 0119 exists. Blocks are 16 s
// apart, so the 7-day window starts late in a day inside the oldest,
// compressed chunk. Then:
//
// - 0119's own cost on that table, and the writer's fill of it, a slice at a
//   time; the rollups must equal what the rows fold to;
// - chain-activity and chain-fees computed by the lanes through the rollups
//   and through the rows (a pending fill forces the rows): the same cards;
// - the chain core's 16-block writes timed with no trigger, with the trigger
//   and a fill slice, and with the trigger alone;
// - a write into a day another open transaction has written does not wait
//   for it (the parts fold at commit), and the same write against a fold run
//   in its statement waits into its lock timeout;
// - four transactions at once, each writing both sides of one midnight in
//   opposite block orders: none deadlocks or times out, and the rollups stay
//   the rows' fold.
//
// The run prints one `chain-core-extrinsic-days:` line with what it measured.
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
const PER_BLOCK = 3;
const STEP_S = 16;
const T0 = 1_795_000_000;
const NOW = (T0 + (BLOCKS - 1) * STEP_S + 1) * 1000;
const SIGNERS = 500;

const measured: Record<string, unknown> = {};

/** One insert of `count` blocks from `first`, as the writer sends them: a
 * block's rows together, in order. Every fee and tip is whole TAO, so every
 * sum is exact in a float; some of each are unknown. `index` offsets the
 * extrinsic indexes, so a later write can add rows to a block held. */
function batch(first: number, count: number, index = 0, order = "ASC") {
  return `
    INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, signer, success,
      fee_rao, tip_rao)
    SELECT 'finney', b, ${index} + i,
      CASE WHEN (b + i) % 5 = 0 THEN NULL ELSE 1 + abs(hashtext(b::text || ':' || i)) % ${SIGNERS} END,
      CASE (b + i) % 4 WHEN 0 THEN NULL WHEN 1 THEN false ELSE true END,
      CASE WHEN (b + i) % 6 = 0 THEN NULL ELSE ((b + i) % 3 + 1)::bigint * 1000000000 END,
      CASE WHEN (b * 3 + i) % 4 = 0 THEN NULL ELSE i::bigint * 1000000000 END
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${PER_BLOCK - 1}) i
    ORDER BY b ${order}, i ${order}
    ON CONFLICT DO NOTHING`;
}

async function time(sql: string): Promise<number> {
  const started = process.hrtime.bigint();
  await client.query(sql);
  return Number(process.hrtime.bigint() - started) / 1e6;
}

/** `count` of the chain core's 16-block writes from block offset `from`:
 * the mean time of one, in ms. */
async function writes(from: number, count: number): Promise<number> {
  let ms = 0;
  for (let at = 0; at < count; at += 1)
    ms += await time(batch(BASE + from + at * 16, 16));
  return ms / count;
}

/** Whether the rollups hold exactly what the rows fold to, and no part is
 * left unfolded. */
async function rollupsMatchRows() {
  const { rows } = await client.query<Record<string, number>>(`
    WITH r AS (SELECT x.*, (chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000)::integer AS day
      FROM chain.extrinsics x JOIN chain.blocks b USING (network_id, block_number)),
    folded AS (SELECT network_id, day, count(*) AS extrinsics, count(*) FILTER (WHERE success) AS successful,
        count(signer) AS signed, sum(COALESCE(fee_rao, 0)) AS fee_rao, sum(COALESCE(tip_rao, 0)) AS tip_rao
      FROM r GROUP BY 1, 2),
    held AS (SELECT network_id, day, extrinsics, successful, signed, fee_rao, tip_rao FROM chain.extrinsic_days),
    signed AS (SELECT DISTINCT network_id, day, signer FROM r WHERE signer IS NOT NULL),
    kept AS (SELECT network_id, day, signer FROM chain.extrinsic_signer_days)
    SELECT (SELECT count(*)::int FROM (SELECT * FROM folded EXCEPT SELECT * FROM held) m) AS missing,
      (SELECT count(*)::int FROM (SELECT * FROM held EXCEPT SELECT * FROM folded) x) AS extra,
      (SELECT count(*)::int FROM (SELECT * FROM signed EXCEPT SELECT * FROM kept) m) AS missing_signers,
      (SELECT count(*)::int FROM (SELECT * FROM kept EXCEPT SELECT * FROM signed) x) AS extra_signers,
      (SELECT count(*)::int FROM chain.extrinsic_day_parts) AS parts`);
  assert.deepEqual(rows[0], {
    missing: 0,
    extra: 0,
    missing_signers: 0,
    extra_signers: 0,
    parts: 0,
  });
}

async function explain(sql: string, params: unknown[]) {
  const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${toPositionalPlaceholders(sql)}`,
    params,
  );
  const [plan] = rows[0]!["QUERY PLAN"] as {
    Plan: Record<string, number>;
    "Execution Time": number;
  }[];
  return {
    pages:
      (plan!.Plan["Shared Hit Blocks"] ?? 0) +
      (plan!.Plan["Shared Read Blocks"] ?? 0),
    ms: plan!["Execution Time"],
  };
}

/** The lanes' reads over this database, each statement explained as it runs. */
const spent = {
  statements: [] as { text: string; pages: number; ms: number }[],
};
const env = {
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_CHAIN_READ_STORE: {
    tables: [],
    store: {
      query: async (text: string, values: unknown[] = []) => {
        spent.statements.push({ text, ...(await explain(text, values)) });
        return (await client.query(toPositionalPlaceholders(text), values))
          .rows;
      },
    },
  },
};

const lane = (name: string) =>
  PROJECTION_LANES.find((candidate) => candidate.name === name)!;

/** The statements that read a window's day counts: the rollups' own, or the
 * lanes' statements over the derived table. */
const rolled = (text: string) => text.includes("chain.extrinsic_day");
const counted = (text: string) =>
  !rolled(text) &&
  /AS (successful_extrinsics|unique_signers|signed_extrinsic_count)/.test(text);

/** A card with every day-keyed list in day order: the rows' GROUP BY gives
 * its days in no order. */
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(ordered);
    return items.every(
      (item) => item && typeof item === "object" && "day" in item,
    )
      ? [...items].sort((a, b) =>
          String((a as { day: unknown }).day).localeCompare(
            String((b as { day: unknown }).day),
          ),
        )
      : items;
  }
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, ordered(item)]),
    );
  return value;
}

/** One lane's card through the rollups, then through the rows, each costed. */
async function bothWays(name: string) {
  const scoped = await chainCoreProjectionEnv(
    env as unknown as Env,
    ["mainnet"],
    NOW,
  );
  const run = async () => {
    spent.statements = [];
    const card = await lane(name).compute(scoped!, "mainnet");
    const sum = (pick: (text: string) => boolean) =>
      spent.statements
        .filter(({ text }) => pick(text))
        .reduce(
          (total, one) => ({
            pages: total.pages + one.pages,
            ms: total.ms + one.ms,
          }),
          { pages: 0, ms: 0 },
        );
    return {
      card,
      rolled: sum(rolled),
      counted: sum(counted),
      days: spent.statements.some(({ text }) =>
        text.includes("FROM chain.extrinsic_days d"),
      ),
    };
  };
  const rollups = await run();
  await client.query(
    "UPDATE chain.extrinsic_day_fill SET pending_through = last_block WHERE network_id = 'finney'",
  );
  try {
    return { rollups, rows: await run() };
  } finally {
    await client.query(
      "UPDATE chain.extrinsic_day_fill SET pending_through = first_block - 1 WHERE network_id = 'finney'",
    );
  }
}

/** A writer's own connection. */
async function writer() {
  const one = new Client({
    connectionString: url,
    connectionTimeoutMillis: 5000,
  });
  await one.connect();
  return one;
}

const code = (error: unknown) =>
  error instanceof Error && "code" in error ? error.code : undefined;

describe("the chain core's extrinsic day rollups on TimescaleDB", () => {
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
      `SELECT set_chunk_time_interval('chain.extrinsics', ${CHUNK})`,
    );
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'), 'finney', ${BASE}
      FROM generate_series(1, ${SIGNERS}) g;
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), ${PER_BLOCK}, 5, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS - 1}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    // The table as it stood before 0119: written, then compressed but the
    // newest chunk, then the chain core's 16-block writes with no trigger
    // yet, timed. The newest blocks arrive after it, through its trigger.
    for (let at = 0; at < BLOCKS - 504; at += 504)
      await client.query(batch(BASE + at, 504));
    await client.query(`
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.extrinsics') c ORDER BY 1 LIMIT ${CHUNKS - 1}) s`);
    await client.query("ANALYZE");
    measured.writer = {
      ms_per_16_block_write_without_trigger: await writes(BLOCKS - 504, 10),
    };
    measured.migration = {
      ms: await time(migration("0119_chain_core_extrinsic_days.sql")),
    };
  });

  after(async () => {
    console.log(`chain-core-extrinsic-days: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("folds the rows held before it, a slice at a time, and keeps the later inserts, into exactly the rows' own days", async () => {
    // The writes that carry a slice of the fill each.
    const withSlice = await writes(BLOCKS - 344, 10);
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chain.extrinsic_day_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_extrinsic_days()");
      slices += 1;
      assert.ok(slices < 400, "the fill does not finish");
    }
    // The writes once the fill is done: the trigger's own rows alone.
    const keyed = await writes(BLOCKS - 184, 10);
    await client.query(batch(BASE + BLOCKS - 24, 24));
    await rollupsMatchRows();
    const without = (measured.writer as Record<string, number>)
      .ms_per_16_block_write_without_trigger!;
    measured.writer = {
      ms_per_16_block_write_without_trigger: without,
      ms_per_16_block_write_with_trigger_and_slice: withSlice,
      ms_per_16_block_write_with_trigger: keyed,
      trigger_ms_per_16_block_write: keyed - without,
    };
    const days = await client.query<{ days: number; signers: number }>(
      "SELECT (SELECT count(*)::int FROM chain.extrinsic_days) AS days, " +
        "(SELECT count(*)::int FROM chain.extrinsic_signer_days) AS signers",
    );
    measured.fill = {
      slices,
      ms_per_slice: sliceMs / slices,
      ...days.rows[0],
      extrinsics: BLOCKS * PER_BLOCK,
    };
  });

  for (const name of ["chain-activity", "chain-fees"])
    it(`${name}: the rollups give the rows' card from fewer pages in a tenth of the time`, async () => {
      const { rollups, rows } = await bothWays(name);
      assert.ok(rollups.card, `${name} gave no card`);
      assert.deepEqual(ordered(rollups.card), ordered(rows.card));
      const windows = rollups.card.windows as Record<string, unknown>;
      assert.deepEqual(Object.keys(windows), ["7d"]);
      // Each read its day counts its own way, and only so: the rows' run
      // reads the fill's record, declines, and reads no rollup.
      assert.ok(rollups.rolled.pages > 0 && rollups.counted.pages === 0);
      assert.ok(rows.counted.pages > 0 && !rows.days);
      measured[name] = { rollups: rollups.rolled, rows: rows.counted };
      // Pages count buffer hits, and the rollups' partial first day still
      // touches its compressed chunk's batches: measured 1,944 against 5,805
      // (activity) and 3,271 (fees). The time is what they save: 4.4 ms
      // against 558 ms and 288 ms, so a tenth leaves an order of margin.
      assert.ok(
        rollups.rolled.pages < rows.counted.pages,
        `rollups ${rollups.rolled.pages} pages, rows ${rows.counted.pages}`,
      );
      assert.ok(
        rollups.rolled.ms * 10 < rows.counted.ms,
        `rollups ${rollups.rolled.ms} ms, rows ${rows.counted.ms} ms`,
      );
    });

  it("a write into a day another open write holds waits for nothing, where a fold in the statement holds the day to its commit", async () => {
    const EXTRA = BASE + BLOCKS;
    await client.query(`
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), ${PER_BLOCK}, 5, 0, 0, now()
      FROM generate_series(${EXTRA}, ${EXTRA + 63}) b`);
    const [a, b] = [await writer(), await writer()];
    try {
      await b.query("SET lock_timeout = '1s'");
      // Two writes into one day, the first open across the second.
      await a.query("BEGIN");
      await a.query(batch(EXTRA, 16));
      const started = process.hrtime.bigint();
      await b.query("BEGIN");
      await b.query(batch(EXTRA + 16, 16));
      await b.query("COMMIT");
      const unheld = Number(process.hrtime.bigint() - started) / 1e6;
      await a.query("COMMIT");
      await rollupsMatchRows();

      // The guard's proof: the first write's fold run in its statement holds
      // the day's row from there to its commit, and the second write's fold
      // waits on it into the lock timeout.
      await a.query("BEGIN");
      await a.query("SET CONSTRAINTS chain.fold_extrinsic_day_parts IMMEDIATE");
      await a.query(batch(EXTRA + 32, 16));
      await b.query("BEGIN");
      await b.query(batch(EXTRA + 48, 16));
      let refused: unknown;
      try {
        await b.query("COMMIT");
      } catch (error) {
        refused = code(error);
      }
      await a.query("COMMIT");
      assert.equal(refused, "55P03", "a fold in the statement held nothing");
      // The refused write left nothing behind.
      await rollupsMatchRows();
      measured.held_day = { ms_to_commit_beside_an_open_write: unheld };
      assert.ok(unheld < 1000, `the second write waited ${unheld} ms`);
    } finally {
      await Promise.all([a.end(), b.end()]);
    }
  });

  it("concurrent writes over both sides of one midnight in opposite block orders neither deadlock nor wait out a timeout, and the rollups stay the rows' fold", async () => {
    // The first midnight past the blocks written so far, and 64 blocks
    // either side of it.
    const head = BASE + BLOCKS + 64;
    const at = (block: number) => T0 + (block - BASE) * STEP_S;
    const midnight = (Math.floor(at(head) / 86_400) + 1) * 86_400;
    const first = BASE + Math.ceil((midnight - T0) / STEP_S) - 64;
    assert.ok(first >= head, "the midnight is not past the head");
    await client.query(`
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), ${PER_BLOCK}, 5, 0, 0, now()
      FROM generate_series(${head}, ${first + 127}) b`);
    const days = await client.query<{ days: number }>(
      `SELECT count(DISTINCT (chain.epoch_ms(produced_at) / 86400000))::int AS days
       FROM chain.blocks WHERE block_number BETWEEN ${first} AND ${first + 127}`,
    );
    assert.equal(days.rows[0]!.days, 2, "the blocks do not span a midnight");
    const writers = await Promise.all([0, 1, 2, 3].map(() => writer()));
    try {
      await Promise.all(
        writers.map((one) => one.query("SET lock_timeout = '5s'")),
      );
      let refused = 0;
      let slowest = 0;
      for (let round = 0; round < 6; round += 1) {
        const outcomes = await Promise.all(
          writers.map(async (one, w) => {
            const started = process.hrtime.bigint();
            await one.query("BEGIN");
            try {
              // Every writer writes every block of both days, at its own
              // extrinsic indexes, then holds its transaction open a while
              // as the writer's later families would.
              await one.query(
                batch(
                  first,
                  128,
                  10 + (round * 4 + w) * PER_BLOCK,
                  w % 2 === 0 ? "ASC" : "DESC",
                ),
              );
              await one.query("SELECT pg_sleep(0.05)");
              await one.query("COMMIT");
              return Number(process.hrtime.bigint() - started) / 1e6;
            } catch (error) {
              await one.query("ROLLBACK");
              if (code(error) === "40P01" || code(error) === "55P03") return -1;
              throw error;
            }
          }),
        );
        refused += outcomes.filter((ms) => ms < 0).length;
        slowest = Math.max(slowest, ...outcomes);
      }
      assert.equal(refused, 0, "a write deadlocked or timed out");
      await rollupsMatchRows();
      measured.concurrency = {
        writers: writers.length,
        rounds: 6,
        refused,
        slowest_write_ms: slowest,
      };
    } finally {
      await Promise.all(writers.map((one) => one.end()));
    }
  });
});
