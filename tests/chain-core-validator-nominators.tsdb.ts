// Migration 0109 on TimescaleDB itself: a validator's nominators from the
// stake spans, against the same window folded from the rows (the read that
// answered 503 history_unavailable for busy validators after 3.6 to 5.2 s on
// 2026-12-03), in the engine the fleet runs.
//
// A synthetic account index shaped like finney's (10 account events a block:
// 5 fee withdrawals, a busy validator's stake and unstake from one of 1,000
// nominators each, a stake and an unstake on one of 300 other validators, and
// a transfer), over 8 chunks of 5,040 blocks (a tenth of the fleet's chunk),
// all but the newest compressed as chain.compress_covered_chunks would, with
// 0068's keys kept, BEFORE 0109 exists. The busy validator holds about 70,000
// stake events in the window read, past the 50,000 any fold of rows may read.
// Then:
//
// - 0109's own cost on that table, and the writer's fill of it, a slice at a
//   time; the spans must equal what the rows fold to;
// - a quiet validator's nominators through the spans and through the rows'
//   fold (a pending fill forces the rows): the same page and count, from a
//   fraction of the pages;
// - the busy validator's: the rows' fold answers 503, the spans answer every
//   nominator as the rows' own GROUP BY gives it, from a fraction of the
//   pages the 503 cost;
// - four transactions at once writing stakes over the same keys in opposite
//   block orders: none deadlocks, the spans stay the rows' fold, and the same
//   upsert with its locks in each write's own row order deadlocks.
//
// The run prints one `chain-core-validator-nominators:` line with what it
// measured, and the spans read's plan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadChainCoreValidatorNominators } from "../src/chain-core-validator-nominators.ts";
import { loadIndexedValidatorNominators } from "../src/validator-nominators-indexed.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { RetainedHistoryUnavailableError } from "../src/retained-history-store.ts";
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
const STEP_S = 12;
const T0 = 1_795_000_000;
const KIND = { Withdraw: 1, StakeAdded: 2, StakeRemoved: 3, Transfer: 4 };
/** Ids: nominators 1-1,000, signers 1,001-2,500, validators 3,001-3,300
 * (the busy one first), recipients 4,001-9,000. */
const BUSY = 3001;
const QUIET = 3002;
const ACCOUNTS = 9000;
/** The window read: its newest 35,000 blocks. */
const FIRST = BASE + BLOCKS - 35_000;
const blockMs = (block: number) => (T0 + (block - BASE) * STEP_S) * 1000;
const ss58 = (id: number) =>
  "5" + String(id).padStart(47, "A").replace(/0/g, "z");
const measured: Record<string, unknown> = {};

/** One insert of `count` blocks from `first`, as the writer sends them: a
 * block's rows together, in order. Amounts are halves of a TAO, so every sum
 * is exact in a float; every 41st unstake has none. */
function batch(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  return `
    INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
      coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
    SELECT 'finney', b, i, i,
      CASE WHEN i < 5 THEN ${KIND.Withdraw} WHEN i IN (5, 7) THEN ${KIND.StakeAdded}
        WHEN i IN (6, 8) THEN ${KIND.StakeRemoved} ELSE ${KIND.Transfer} END,
      CASE WHEN i BETWEEN 5 AND 8 THEN 1 + ${h("n")} % 1000 WHEN i = 9 THEN 4001 + ${h("r")} % 5000
        ELSE 1001 + ${h("c")} % 1500 END,
      CASE WHEN i IN (5, 6) THEN ${BUSY} WHEN i IN (7, 8) THEN ${QUIET} + ${h("v")} % 299
        WHEN i = 9 THEN 1001 + ${h("s")} % 1500 END,
      CASE WHEN i BETWEEN 5 AND 8 THEN ${h("u")} % 16 END, NULL,
      CASE WHEN i = 6 AND b % 41 = 0 THEN NULL ELSE 500000000::bigint * (1 + ${h("a")} % 6) END,
      CASE WHEN i BETWEEN 5 AND 8 THEN 1000000000 END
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

/** Whether the spans hold exactly what the stake rows fold to. */
async function spansMatchRows() {
  const { rows } = await client.query<{ missing: number; extra: number }>(`
    WITH folded AS (SELECT network_id, hotkey, (block_number / 1000)::integer AS span, coldkey, kind,
        count(*)::integer AS events, sum(amount_rao) AS amount_rao, min(block_number) AS first_block,
        max(block_number) AS last_block
      FROM chain.account_events WHERE kind IN (${KIND.StakeAdded}, ${KIND.StakeRemoved})
        AND hotkey IS NOT NULL GROUP BY 1, 2, 3, 4, 5),
    held AS (SELECT network_id, hotkey, span, coldkey, kind, events, amount_rao, first_block,
        last_block FROM chain.stake_nominator_spans)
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

/** The route's reads over this database, each statement explained as it
 * runs: the native deployment, the core bound, no archive. */
function explainedEnv() {
  const sent: { text: string; values: unknown[]; pages: number; ms: number }[] =
    [];
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: {
      tables: ["account_event_rows"],
      store: {
        query: async (text: string, values: unknown[] = []) => {
          sent.push({ text, values, ...(await explain(text, values)) });
          return (await client.query(toPositionalPlaceholders(text), values))
            .rows;
        },
      },
    },
  };
  const spent = () => ({
    pages: sent.reduce((sum, one) => sum + one.pages, 0),
    ms: Math.round(sent.reduce((sum, one) => sum + one.ms, 0)),
    statements: sent.length,
  });
  return { env, sent, spent };
}

/** A read with the fill forced pending over every block, so the route
 * folds the rows. */
async function folding<T>(read: () => Promise<T>): Promise<T> {
  await client.query(
    "UPDATE chain.stake_nominator_fill SET pending_through = last_block WHERE network_id = 'finney'",
  );
  try {
    return await read();
  } finally {
    await client.query(
      "UPDATE chain.stake_nominator_fill SET pending_through = first_block - 1 WHERE network_id = 'finney'",
    );
  }
}

const QUERY = { coldkey: null, sort: "net_staked", limit: 25, offset: 0 };

describe("the chain core's stake spans on TimescaleDB", () => {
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
      // Before any row, so its trigger keeps the keys and no fill is pending.
      "0068_chain_core_account_keys.sql",
    ])
      await client.query(migration(name));
    await client.query(
      `SELECT set_chunk_time_interval('chain.account_events', ${CHUNK})`,
    );
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'), 'finney', ${BASE}
      FROM generate_series(1, ${ACCOUNTS}) g;
      INSERT INTO chain.event_kinds (kind, pallet, name) OVERRIDING SYSTEM VALUE VALUES
        (${KIND.Withdraw}, 'Balances', 'Withdraw'), (${KIND.StakeAdded}, 'SubtensorModule', 'StakeAdded'),
        (${KIND.StakeRemoved}, 'SubtensorModule', 'StakeRemoved'), (${KIND.Transfer}, 'Balances', 'Transfer');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), 1, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS + 4000 - 1}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    // The window as it stood before 0109: written, then compressed but the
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
      ms: await time(migration("0109_chain_core_stake_nominator_spans.sql")),
    };
  });

  after(async () => {
    console.log(`chain-core-validator-nominators: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("folds the rows held before it, a slice at a time, and keeps the later inserts, into exactly the rows' own spans", async () => {
    const withSlice = await writes(BLOCKS - 344, 10);
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chain.stake_nominator_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_stake_nominators()");
      slices += 1;
      assert.ok(slices < 400, "the fill does not finish");
    }
    const keyed = await writes(BLOCKS - 184, 10);
    await client.query(batch(BASE + BLOCKS - 24, 24));
    await client.query("ANALYZE chain.stake_nominator_spans");
    await spansMatchRows();
    const without = (measured.writer as Record<string, number>)
      .ms_per_16_block_write_without_trigger!;
    measured.writer = {
      ms_per_16_block_write_without_trigger: without,
      ms_per_16_block_write_with_trigger_and_slice: withSlice,
      ms_per_16_block_write_with_trigger: keyed,
      trigger_ms_per_16_block_write: keyed - without,
    };
    const spans = await client.query<{ n: number; busy: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE hotkey = ${BUSY})::int AS busy
       FROM chain.stake_nominator_spans`,
    );
    measured.fill = {
      slices,
      ms_per_slice: sliceMs / slices,
      span_rows: spans.rows[0]!.n,
      busy_span_rows: spans.rows[0]!.busy,
      stake_events: BLOCKS * 4,
    };
  });

  it("a quiet validator's nominators: the spans give the rows' page and count from a fraction of their pages", async () => {
    const cutoff = blockMs(FIRST);
    for (const sort of ["net_staked", "gross_staked", "last_activity"]) {
      const query = { ...QUERY, sort, offset: 5 };
      const spans = explainedEnv();
      const fromSpans = await loadIndexedValidatorNominators(
        spans.env,
        ss58(QUIET),
        cutoff,
        query,
      );
      const rows = explainedEnv();
      const fromRows = await folding(() =>
        loadIndexedValidatorNominators(rows.env, ss58(QUIET), cutoff, query),
      );
      assert.ok(fromRows && fromRows.totalCount > 30, sort);
      assert.deepEqual(fromSpans, fromRows, sort);
      assert.ok(
        spans.sent.some(({ text }) =>
          text.includes("FROM chain.stake_nominator_spans"),
        ),
      );
      const [after, before] = [spans.spent(), rows.spent()];
      measured[`quiet_${sort}`] = { before, after };
      assert.ok(
        after.pages * 2 < before.pages,
        `${sort}: spans ${after.pages} pages, rows ${before.pages}`,
      );
    }
  });

  it("a busy validator's nominators: the rows' fold answers 503, the spans every nominator as the rows group them", async () => {
    const cutoff = blockMs(FIRST);
    const rows = explainedEnv();
    await assert.rejects(
      folding(() =>
        loadIndexedValidatorNominators(rows.env, ss58(BUSY), cutoff, QUERY),
      ),
      RetainedHistoryUnavailableError,
    );
    const spans = explainedEnv();
    const page = await loadIndexedValidatorNominators(
      spans.env,
      ss58(BUSY),
      cutoff,
      QUERY,
    );
    const [after, before] = [spans.spent(), rows.spent()];
    measured.busy = { before, after };
    const truth = await client.query<{
      coldkey: string;
      event_count: number;
      staked_tao: number;
      unstaked_tao: number;
      net_staked_tao: number;
      gross_staked_tao: number;
      last_observed: number;
    }>(
      `SELECT a.ss58 AS coldkey, count(*)::int AS event_count,
         COALESCE((sum(e.amount_rao) FILTER (WHERE e.kind = ${KIND.StakeAdded}) / 1e9)::float8, 0) AS staked_tao,
         COALESCE((sum(e.amount_rao) FILTER (WHERE e.kind = ${KIND.StakeRemoved}) / 1e9)::float8, 0) AS unstaked_tao,
         ((COALESCE(sum(e.amount_rao) FILTER (WHERE e.kind = ${KIND.StakeAdded}), 0)
           - COALESCE(sum(e.amount_rao) FILTER (WHERE e.kind = ${KIND.StakeRemoved}), 0)) / 1e9)::float8 AS net_staked_tao,
         (sum(e.amount_rao) / 1e9)::float8 AS gross_staked_tao,
         max(chain.epoch_ms(b.produced_at))::float8 AS last_observed
       FROM chain.account_events e
       JOIN chain.accounts a ON a.account = e.coldkey
       JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
       WHERE e.network_id = 'finney' AND e.hotkey = ${BUSY}
         AND e.kind IN (${KIND.StakeAdded}, ${KIND.StakeRemoved})
         AND e.block_number BETWEEN ${FIRST} AND ${BASE + BLOCKS - 1}
       GROUP BY a.ss58`,
    );
    const events = truth.rows.reduce((sum, row) => sum + row.event_count, 0);
    assert.ok(events > 50_000, `${events} stake events`);
    assert.equal(page!.totalCount, truth.rows.length);
    const every = await loadChainCoreValidatorNominators(
      spans.env,
      ss58(BUSY),
      cutoff,
      { ...QUERY, limit: truth.rows.length },
    );
    const byKey = (list: Record<string, unknown>[]) =>
      list.map((row) => JSON.stringify(row, Object.keys(row).sort())).sort();
    assert.deepEqual(byKey(every!.rows), byKey(truth.rows));
    assert.deepEqual(page!.rows, every!.rows.slice(0, QUERY.limit));
    const read = spans.sent.find(({ text }) =>
      text.includes("FROM chain.stake_nominator_spans"),
    )!;
    const plan = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(read.text)}`,
      read.values,
    );
    for (const row of plan.rows)
      console.log(`chain-core-validator-nominators-plan: ${row["QUERY PLAN"]}`);
    assert.ok(
      after.pages * 10 < before.pages,
      `spans ${after.pages} pages, rows ${before.pages}`,
    );
  });

  // Concurrent core writes: four transactions at once, as the chain core runs
  // the head, the re-post and two backfill writes, each inserting one
  // statement of stakes over the same (hotkey, span, coldkey, kind) keys, two
  // with their blocks ascending and two descending.
  const EXTRA = BASE + BLOCKS;
  const NOMINATED = 1000;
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
            SELECT 'finney', b, 100 + ${w * NOMINATED} + p, 0, ${KIND.StakeAdded}, 1 + p, ${BUSY}, 0, NULL,
              500000000, 1000000000
            FROM unnest(ARRAY[${blocks.join(", ")}]::bigint[]) b, generate_series(0, ${NOMINATED - 1}) p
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
    // The writes meet 0109's keys alone: 0068's day keys, which every one of
    // these writes shares, would queue them before they reached 0109's.
    await client.query(
      "DROP TRIGGER index_account_events ON chain.account_events",
    );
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
      const ordered = migration("0109_chain_core_stake_nominator_spans.sql");
      const trigger = ordered.slice(
        ordered.indexOf("CREATE FUNCTION chain.index_stake_nominators()"),
        ordered.indexOf(
          "REVOKE ALL ON FUNCTION chain.index_stake_nominators()",
        ),
      );
      await client.query(`
        CREATE OR REPLACE FUNCTION chain.index_stake_nominators() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, chain, pg_temp
        AS $$
        BEGIN
          INSERT INTO chain.stake_nominator_spans AS s
            (network_id, hotkey, span, coldkey, kind, events, amount_rao, first_block, last_block)
          SELECT i.network_id, i.hotkey, (i.block_number / 1000)::integer, i.coldkey, i.kind,
            count(*), sum(i.amount_rao), min(i.block_number), max(i.block_number)
          FROM (SELECT *, row_number() OVER () AS seq FROM inserted) i
          WHERE i.kind = ANY(chain.stake_kinds()) AND i.hotkey IS NOT NULL
          GROUP BY 1, 2, 3, 4, 5
          ORDER BY min(i.seq)
          ON CONFLICT ON CONSTRAINT stake_nominator_spans_key DO UPDATE SET
            events = s.events + excluded.events,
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
        keys_per_write: SPANS * NOMINATED,
        ordered_deadlocks: deadlocks,
        unordered_deadlocks: unordered,
      };
    } finally {
      await Promise.all(writers.map((writer) => writer.end()));
    }
  });
});
