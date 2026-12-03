// Migration 0104 on TimescaleDB itself: the transfer projections' 7-day
// window from the transfer spans, against the same window read from the rows
// (the whole-window statements that ran into the 30 s statement timeout on
// 2026-12-03), in the engine the fleet runs.
//
// A synthetic account index shaped like finney's (10 account events a block,
// one a transfer from one of 1,500 senders to one of 500 recipients), over 8
// chunks of 5,040 blocks (a tenth of the fleet's chunk), all but the newest
// compressed as chain.compress_covered_chunks would, BEFORE 0104 exists.
// Blocks are 16 s apart, so the 7-day window starts inside the oldest,
// compressed chunk and part-way through a span. Then:
//
// - 0104's own cost on that table, and the writer's fill of it, a slice at a
//   time; the spans must equal what the rows fold to;
// - chain-transfers and chain-transfer-pairs computed by the lanes through the
//   spans and through the rows (a pending fill forces the rows): the same
//   cards, from a fraction of the pages;
// - the chain core's 16-block writes timed with no trigger, with the trigger
//   and a fill slice, and with the trigger alone;
// - four transactions at once writing transfers over the same keys in
//   opposite block orders: none deadlocks, the spans stay the rows' fold, and
//   the same upsert with its locks in each write's own row order deadlocks.
//
// The run prints one `chain-core-transfers:` line with what it measured, and
// the spans read's plan.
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
const PER_BLOCK = 10;
const STEP_S = 16;
const T0 = 1_795_000_000;
const NOW = (T0 + (BLOCKS - 1) * STEP_S + 1) * 1000;
/** Kinds: 1 a Withdraw, 2 a StakeAdded, 3 the Transfer. */
const TRANSFER = 3;
/** Ids: senders 1-1,500, recipients 2,001-2,500, validators 3,001-3,300. */
const ACCOUNTS = 3300;

const measured: Record<string, unknown> = {};

/** One insert of `count` blocks from `first`, as the writer sends them: a
 * block's rows together, in order. Every transfer's amount is a half TAO or
 * a whole one, so every sum is exact in a float; every 97th has none. */
function batch(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  return `
    INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
      coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
    SELECT 'finney', b, i, i,
      CASE WHEN i < 6 THEN 1 WHEN i < 9 THEN 2 ELSE ${TRANSFER} END,
      CASE WHEN i = 9 THEN 2001 + ${h("r")} % 500 ELSE 1 + ${h("c")} % 1500 END,
      CASE WHEN i BETWEEN 6 AND 8 THEN 3001 + ${h("v")} % 300 WHEN i = 9 THEN 1 + ${h("s")} % 1500 END,
      CASE WHEN i BETWEEN 6 AND 8 THEN ${h("u")} % 16 END, NULL,
      CASE WHEN i = 9 AND b % 97 = 0 THEN NULL ELSE 500000000::bigint * (1 + ${h("a")} % 6) END, NULL
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${PER_BLOCK - 1}) i
    ORDER BY b, i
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

/** Whether the spans hold exactly what the Transfer rows fold to. */
async function spansMatchRows() {
  const { rows } = await client.query<{ missing: number; extra: number }>(`
    WITH folded AS (SELECT network_id, (block_number / 1000)::integer AS span, hotkey AS sender,
        coldkey AS recipient, COALESCE(amount_rao >= 0, false) AS valued, count(*)::integer AS transfers,
        sum(amount_rao) AS amount_rao, min(block_number) AS first_block, max(block_number) AS last_block
      FROM chain.account_events WHERE kind = ${TRANSFER} GROUP BY 1, 2, 3, 4, 5),
    held AS (SELECT network_id, span, sender, recipient, valued, transfers, amount_rao, first_block,
        last_block FROM chain.transfer_pair_spans)
    SELECT (SELECT count(*)::int FROM (SELECT * FROM folded EXCEPT SELECT * FROM held) m) AS missing,
      (SELECT count(*)::int FROM (SELECT * FROM held EXCEPT SELECT * FROM folded) x) AS extra`);
  assert.deepEqual(rows[0], { missing: 0, extra: 0 });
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
  pages: 0,
  ms: 0,
  statements: [] as { text: string; values: unknown[] }[],
};
const env = {
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_CHAIN_READ_STORE: {
    tables: [],
    store: {
      query: async (text: string, values: unknown[] = []) => {
        const one = await explain(text, values);
        spent.pages += one.pages;
        spent.ms += one.ms;
        spent.statements.push({ text, values });
        return (await client.query(toPositionalPlaceholders(text), values))
          .rows;
      },
    },
  },
};

const lane = (name: string) =>
  PROJECTION_LANES.find((candidate) => candidate.name === name)!;

/** One lane's card through the spans, then through the rows, each costed. */
async function bothWays(name: string) {
  const scoped = await chainCoreProjectionEnv(
    env as unknown as Env,
    ["mainnet"],
    NOW,
  );
  const run = async () => {
    Object.assign(spent, { pages: 0, ms: 0, statements: [] });
    const card = await lane(name).compute(scoped!, "mainnet");
    return { card, pages: spent.pages, ms: spent.ms, reads: spent.statements };
  };
  const spans = await run();
  await client.query(
    "UPDATE chain.transfer_pair_fill SET pending_through = last_block WHERE network_id = 'finney'",
  );
  try {
    return { spans, rows: await run() };
  } finally {
    await client.query(
      "UPDATE chain.transfer_pair_fill SET pending_through = first_block - 1 WHERE network_id = 'finney'",
    );
  }
}

describe("the chain core's transfer spans on TimescaleDB", () => {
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
      `SELECT set_chunk_time_interval('chain.account_events', ${CHUNK})`,
    );
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'), 'finney', ${BASE}
      FROM generate_series(1, ${ACCOUNTS}) g;
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('Balances', 'Withdraw'), ('SubtensorModule', 'StakeAdded'), ('Balances', 'Transfer');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), 1, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS - 1}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    const kind = await client.query<{ kind: number }>(
      "SELECT kind FROM chain.event_kinds WHERE name = 'Transfer'",
    );
    assert.equal(kind.rows[0]!.kind, TRANSFER);
    // The window as it stood before 0104: written, then compressed but the
    // newest chunk, then the chain core's 16-block writes with no trigger
    // yet, timed. The newest blocks arrive after it, through its trigger.
    for (let at = 0; at < BLOCKS - 504; at += 504)
      await client.query(batch(BASE + at, 504));
    await client.query(`
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.account_events') c ORDER BY 1 LIMIT ${CHUNKS - 1}) s`);
    await client.query("ANALYZE");
    measured.writer = {
      ms_per_16_block_write_without_trigger: await writes(BLOCKS - 504, 10),
    };
    measured.migration = {
      ms: await time(migration("0104_chain_core_transfer_pairs.sql")),
    };
  });

  after(async () => {
    console.log(`chain-core-transfers: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("folds the rows held before it, a slice at a time, and keeps the later inserts, into exactly the rows' own spans", async () => {
    // The writes that carry a slice of the fill each.
    const withSlice = await writes(BLOCKS - 344, 10);
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chain.transfer_pair_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_transfer_pairs()");
      slices += 1;
      assert.ok(slices < 400, "the fill does not finish");
    }
    // The writes once the fill is done: the trigger's own rows alone.
    const keyed = await writes(BLOCKS - 184, 10);
    await client.query(batch(BASE + BLOCKS - 24, 24));
    await spansMatchRows();
    const without = (measured.writer as Record<string, number>)
      .ms_per_16_block_write_without_trigger!;
    measured.writer = {
      ms_per_16_block_write_without_trigger: without,
      ms_per_16_block_write_with_trigger_and_slice: withSlice,
      ms_per_16_block_write_with_trigger: keyed,
      trigger_ms_per_16_block_write: keyed - without,
    };
    const spans = await client.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chain.transfer_pair_spans",
    );
    measured.fill = {
      slices,
      ms_per_slice: sliceMs / slices,
      span_rows: spans.rows[0]!.n,
      transfers: BLOCKS,
    };
  });

  for (const name of ["chain-transfers", "chain-transfer-pairs"])
    it(`${name}: the spans give the rows' card from a fraction of their pages`, async () => {
      const { spans, rows } = await bothWays(name);
      assert.deepEqual(spans.card, rows.card);
      const windows = spans.card!.windows as Record<string, unknown>;
      assert.deepEqual(Object.keys(windows), ["7d"]);
      assert.ok(
        spans.reads.some(({ text }) =>
          text.includes("chain.transfer_pair_spans"),
        ),
      );
      assert.ok(
        rows.reads.every(
          ({ text }) => !text.includes("chain.transfer_pair_spans"),
        ),
      );
      measured[name] = {
        spans: { pages: spans.pages, ms: spans.ms },
        rows: { pages: rows.pages, ms: rows.ms },
      };
      if (name === "chain-transfer-pairs") {
        const read = spans.reads.find(({ text }) =>
          text.includes("chain.transfer_pair_spans"),
        )!;
        const plan = await client.query<{ "QUERY PLAN": string }>(
          `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(read.text)}`,
          read.values,
        );
        for (const row of plan.rows)
          console.log(`chain-core-transfers-plan: ${row["QUERY PLAN"]}`);
      }
      assert.ok(
        spans.pages * 4 < rows.pages,
        `spans ${spans.pages} pages, rows ${rows.pages}`,
      );
    });

  // Concurrent core writes: four transactions at once, as the chain core runs
  // the head, the re-post and two backfill writes, each inserting one
  // statement of transfers over the same (span, sender, recipient) keys, two
  // with their blocks ascending and two descending.
  const EXTRA = BASE + BLOCKS;
  const PAIRS = 1000;
  const SPANS = 4;

  /** One round: every writer's statement, at once; the deadlocks it met. */
  async function round(at: number, writers: Client[]): Promise<number> {
    const blocks = Array.from(
      { length: SPANS },
      (_, s) => EXTRA + s * 1000 + at,
    );
    const outcomes = await Promise.all(
      writers.map(async (writer, w) => {
        const order = w % 2 === 0 ? "ASC" : "DESC";
        await writer.query("BEGIN");
        try {
          await writer.query(`
            INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
              coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
            SELECT 'finney', b, 100 + ${w * PAIRS} + p, 0, ${TRANSFER}, 2001 + p, 1 + p, NULL, NULL,
              500000000, NULL
            FROM unnest(ARRAY[${blocks.join(", ")}]::bigint[]) b, generate_series(0, ${PAIRS - 1}) p
            ORDER BY b ${order}, p ${order}`);
          await writer.query("COMMIT");
          return 0;
        } catch (error) {
          await writer.query("ROLLBACK");
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "40P01"
          )
            return 1;
          throw error;
        }
      }),
    );
    return outcomes.filter((deadlocked) => deadlocked === 1).length;
  }

  it("concurrent writes over the same keys in opposite block orders queue rather than deadlock, and the spans stay the rows' fold", async () => {
    await client.query(`
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), 1, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${EXTRA}, ${EXTRA + SPANS * 1000 - 1}) b`);
    // The chunks the writes land in, made before they race.
    await client.query(batch(EXTRA, 1));
    for (let s = 1; s < SPANS; s += 1)
      await client.query(batch(EXTRA + s * 1000, 1));
    const writers = Array.from(
      { length: 4 },
      () =>
        new Client({ connectionString: url, connectionTimeoutMillis: 5000 }),
    );
    await Promise.all(writers.map((writer) => writer.connect()));
    try {
      let deadlocks = 0;
      for (let at = 1; at <= 6; at += 1) deadlocks += await round(at, writers);
      assert.equal(deadlocks, 0, "the ordered upsert deadlocked");
      await spansMatchRows();

      // The guard's proof: the same upsert with its locks in each write's
      // own row order, as an unordered upsert may take them. Opposite block
      // orders then cycle, and the server breaks the cycle by refusing a
      // write.
      const ordered = migration("0104_chain_core_transfer_pairs.sql");
      const trigger = ordered.slice(
        ordered.indexOf("CREATE FUNCTION chain.index_transfer_pairs()"),
        ordered.indexOf("REVOKE ALL ON FUNCTION chain.index_transfer_pairs()"),
      );
      await client.query(`
        CREATE OR REPLACE FUNCTION chain.index_transfer_pairs() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, chain, pg_temp
        AS $$
        BEGIN
          INSERT INTO chain.transfer_pair_spans AS s
            (network_id, span, sender, recipient, valued, transfers, amount_rao, first_block, last_block)
          SELECT i.network_id, (i.block_number / 1000)::integer, i.hotkey, i.coldkey,
            COALESCE(i.amount_rao >= 0, false), count(*), sum(i.amount_rao), min(i.block_number),
            max(i.block_number)
          FROM (SELECT *, row_number() OVER () AS seq FROM inserted) i
          WHERE i.kind = ANY(chain.transfer_kinds())
          GROUP BY 1, 2, 3, 4, 5
          ORDER BY min(i.seq)
          ON CONFLICT ON CONSTRAINT transfer_pair_spans_key DO UPDATE SET
            transfers = s.transfers + excluded.transfers,
            amount_rao = s.amount_rao + excluded.amount_rao,
            first_block = least(s.first_block, excluded.first_block),
            last_block = greatest(s.last_block, excluded.last_block);
          RETURN NULL;
        END $$`);
      let unordered = 0;
      try {
        for (let at = 7; at <= 26 && unordered === 0; at += 1)
          unordered += await round(at, writers);
      } finally {
        await client.query(
          trigger.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION"),
        );
      }
      assert.ok(unordered > 0, "an unordered upsert met no deadlock");
      // A refused write leaves nothing behind: the spans are still the fold.
      await spansMatchRows();
      measured.concurrency = {
        writers: writers.length,
        keys_per_write: SPANS * PAIRS,
        ordered_deadlocks: deadlocks,
        unordered_deadlocks: unordered,
      };
    } finally {
      await Promise.all(writers.map((writer) => writer.end()));
    }
  });
});
