// Migration 0109 on TimescaleDB itself: a subnet's event summary from the
// subnet spans and participants, against the same window folded from the
// rows (the read that took 4 to 14 s a subnet, and answered subnet 0 with 503
// history_unavailable after 6.6 to 9.9 s, on 2026-12-03), in the engine the
// fleet runs.
//
// A synthetic account index shaped like finney's (10 account events a block:
// 4 fee withdrawals, a UID's serving event on one of 16 subnets every 4th
// block or a fifth withdrawal, a stake and an unstake on subnet 0, a stake
// and an unstake on one of subnets 1 to 16, and a transfer; and subnet 99's
// three events), over 8 chunks of 5,040 blocks (a tenth of the fleet's
// chunk), all but the newest compressed as chain.compress_covered_chunks
// would, with 0068's keys kept, BEFORE 0109 exists. Subnet 0 holds 70,000
// events in the window read, past the 50,000 any fold of rows may read. Then:
//
// - 0109's own cost on that table, and the writer's fill of it, a slice at a
//   time; the spans and participants must equal what the rows fold to;
// - subnet 1's and subnet 99's summaries through the spans and through the
//   rows' fold (a pending fill forces the rows): the same kinds and recent
//   events, from a fraction of the pages;
// - subnet 0's: the rows' fold answers 503, the spans answer every kind as
//   the rows' own GROUP BY gives it, and the newest events, from a fraction
//   of the pages the 503 cost;
// - four transactions at once writing events over the same keys in opposite
//   block orders: none deadlocks, the spans stay the rows' fold, and the
//   same upsert with its locks in each write's own row order deadlocks.
//
// The run prints one `chain-core-subnet-event-summary:` line with what it
// measured, and the kinds read's plan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadIndexedSubnetEventSummaryRows } from "../src/subnet-indexed-aggregates.ts";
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
const HEAD = BASE + BLOCKS - 1;
const PER_BLOCK = 10;
const STEP_S = 12;
const T0 = 1_795_000_000;
const KIND = {
  Withdraw: 1,
  StakeAdded: 2,
  StakeRemoved: 3,
  Transfer: 4,
  AxonServed: 5,
};
/** Ids: signers 1-1,500, validators 2,001-2,300, recipients 3,001-8,000. */
const ACCOUNTS = 8000;
/** The window read: its newest 35,000 blocks. */
const FIRST = BASE + BLOCKS - 35_000;
/** Subnet 99's three events, the newest in the head's own span. */
const SPARSE = 99;
const SPARSE_BLOCKS = [BASE + 9_123, BASE + 30_456, HEAD - 100];
const blockMs = (block: number) => (T0 + (block - BASE) * STEP_S) * 1000;
const measured: Record<string, unknown> = {};

/** One insert of `count` blocks from `first`, as the writer sends them: a
 * block's rows together, in order. Amounts are halves of a TAO, so every sum
 * is exact in a float; every 41st unstake has none. */
function batch(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  const serves = "(i = 4 AND b % 4 = 0)";
  const sparse = `(i = 0 AND b IN (${SPARSE_BLOCKS.join(", ")}))`;
  return `
    INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
      coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
    SELECT 'finney', b, i, i,
      CASE WHEN ${sparse} THEN ${KIND.StakeAdded} WHEN ${serves} THEN ${KIND.AxonServed}
        WHEN i < 5 THEN ${KIND.Withdraw} WHEN i IN (5, 7) THEN ${KIND.StakeAdded}
        WHEN i IN (6, 8) THEN ${KIND.StakeRemoved} ELSE ${KIND.Transfer} END,
      CASE WHEN i = 9 THEN 3001 + ${h("r")} % 5000 ELSE 1 + ${h("c")} % 1500 END,
      CASE WHEN ${sparse} OR i BETWEEN 5 AND 8 THEN 2001 + ${h("v")} % 300
        WHEN i = 9 THEN 1 + ${h("s")} % 1500 END,
      CASE WHEN ${sparse} THEN ${SPARSE} WHEN i IN (5, 6) THEN 0
        WHEN i IN (7, 8) OR ${serves} THEN 1 + ${h("u")} % 16 END,
      CASE WHEN ${serves} THEN ${h("n")} % 256 END,
      CASE WHEN ${serves} OR (i = 6 AND b % 41 = 0) THEN NULL
        ELSE 500000000::bigint * (1 + ${h("a")} % 6) END,
      CASE WHEN ${sparse} OR i BETWEEN 5 AND 8 THEN 1000000000 END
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

/** Whether the spans and participants hold exactly what the rows fold to. */
async function spansMatchRows() {
  const { rows } = await client.query<Record<string, number>>(`
    WITH folded AS (SELECT network_id, netuid, (block_number / 1000)::integer AS span, kind,
        count(*)::integer AS events, sum(amount_rao) AS amount_rao, sum(alpha_rao) AS alpha_rao,
        min(block_number) AS first_block, max(block_number) AS last_block
      FROM chain.account_events WHERE netuid IS NOT NULL GROUP BY 1, 2, 3, 4),
    held AS (SELECT network_id, netuid, span, kind, events, amount_rao, alpha_rao, first_block,
        last_block FROM chain.subnet_event_spans),
    actors AS (SELECT network_id, netuid, kind, role, actor, max(block_number) AS last_block FROM (
        SELECT network_id, netuid, kind, 1::smallint AS role, hotkey AS actor, block_number
          FROM chain.account_events WHERE netuid IS NOT NULL AND hotkey IS NOT NULL
        UNION ALL SELECT network_id, netuid, kind, 2::smallint, uid::bigint, block_number
          FROM chain.account_events WHERE netuid IS NOT NULL AND hotkey IS NULL AND uid IS NOT NULL
        UNION ALL SELECT network_id, netuid, kind, 3::smallint, coldkey, block_number
          FROM chain.account_events WHERE netuid IS NOT NULL AND coldkey IS NOT NULL) p
      GROUP BY 1, 2, 3, 4, 5),
    kept AS (SELECT network_id, netuid, kind, role, actor, last_block FROM chain.subnet_event_actors)
    SELECT (SELECT count(*)::int FROM (SELECT * FROM folded EXCEPT SELECT * FROM held) m) AS missing,
      (SELECT count(*)::int FROM (SELECT * FROM held EXCEPT SELECT * FROM folded) x) AS extra,
      (SELECT count(*)::int FROM (SELECT * FROM actors EXCEPT SELECT * FROM kept) m) AS missing_actors,
      (SELECT count(*)::int FROM (SELECT * FROM kept EXCEPT SELECT * FROM actors) x) AS extra_actors`);
  assert.deepEqual(rows[0], {
    missing: 0,
    extra: 0,
    missing_actors: 0,
    extra_actors: 0,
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
    "UPDATE chain.subnet_event_fill SET pending_through = last_block WHERE network_id = 'finney'",
  );
  try {
    return await read();
  } finally {
    await client.query(
      "UPDATE chain.subnet_event_fill SET pending_through = first_block - 1 WHERE network_id = 'finney'",
    );
  }
}

/** A summary's kinds in name order (the fold keeps them in the order it met
 * them), and its recent events. */
const byName = (
  answer: Awaited<ReturnType<typeof loadIndexedSubnetEventSummaryRows>>,
) =>
  answer && {
    kinds: [...answer.kinds].sort((a, b) =>
      String(a.event_kind) < String(b.event_kind) ? -1 : 1,
    ),
    recent: answer.recent,
  };

const LIMIT = 10;

describe("the chain core's subnet spans on TimescaleDB", () => {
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
        (${KIND.StakeRemoved}, 'SubtensorModule', 'StakeRemoved'), (${KIND.Transfer}, 'Balances', 'Transfer'),
        (${KIND.AxonServed}, 'SubtensorModule', 'AxonServed');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), 1, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${BASE}, ${HEAD + 4000}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${HEAD}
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
      ms: await time(migration("0109_chain_core_subnet_event_spans.sql")),
    };
  });

  after(async () => {
    console.log(`chain-core-subnet-event-summary: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("folds the rows held before it, a slice at a time, and keeps the later inserts, into exactly the rows' own spans and participants", async () => {
    const withSlice = await writes(BLOCKS - 344, 10);
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chain.subnet_event_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_subnet_events()");
      slices += 1;
      assert.ok(slices < 400, "the fill does not finish");
    }
    const keyed = await writes(BLOCKS - 184, 10);
    await client.query(batch(BASE + BLOCKS - 24, 24));
    await client.query(
      "ANALYZE chain.subnet_event_spans, chain.subnet_event_actors",
    );
    await spansMatchRows();
    const without = (measured.writer as Record<string, number>)
      .ms_per_16_block_write_without_trigger!;
    measured.writer = {
      ms_per_16_block_write_without_trigger: without,
      ms_per_16_block_write_with_trigger_and_slice: withSlice,
      ms_per_16_block_write_with_trigger: keyed,
      trigger_ms_per_16_block_write: keyed - without,
    };
    const held = await client.query<{ spans: number; actors: number }>(
      "SELECT (SELECT count(*)::int FROM chain.subnet_event_spans) AS spans, " +
        "(SELECT count(*)::int FROM chain.subnet_event_actors) AS actors",
    );
    measured.fill = {
      slices,
      ms_per_slice: sliceMs / slices,
      span_rows: held.rows[0]!.spans,
      actor_rows: held.rows[0]!.actors,
      subnet_events: BLOCKS * 4 + BLOCKS / 4 + SPARSE_BLOCKS.length,
    };
  });

  for (const netuid of [1, SPARSE])
    it(`subnet ${netuid}: the spans give the rows' kinds and recent events from a fraction of their pages`, async () => {
      const cutoff = blockMs(FIRST);
      const spans = explainedEnv();
      const fromSpans = byName(
        await loadIndexedSubnetEventSummaryRows(
          spans.env,
          netuid,
          cutoff,
          LIMIT,
        ),
      );
      const rows = explainedEnv();
      const fromRows = byName(
        await folding(() =>
          loadIndexedSubnetEventSummaryRows(rows.env, netuid, cutoff, LIMIT),
        ),
      );
      assert.ok(fromRows && fromRows.kinds.length > 0);
      assert.deepEqual(fromSpans, fromRows);
      assert.ok(
        spans.sent.some(({ text }) =>
          text.includes("FROM chain.subnet_event_spans"),
        ),
      );
      const [after, before] = [spans.spent(), rows.spent()];
      measured[`subnet_${netuid}`] = {
        events: fromRows.kinds.reduce(
          (sum, row) => sum + Number(row.event_count),
          0,
        ),
        before,
        after,
      };
      assert.ok(
        after.pages * 3 < before.pages,
        `subnet ${netuid}: spans ${after.pages} pages, rows ${before.pages}`,
      );
    });

  it("subnet 0: the rows' fold answers 503, the spans every kind as the rows group them and the newest events", async () => {
    const cutoff = blockMs(FIRST);
    const rows = explainedEnv();
    await assert.rejects(
      folding(() =>
        loadIndexedSubnetEventSummaryRows(rows.env, 0, cutoff, LIMIT),
      ),
      RetainedHistoryUnavailableError,
    );
    const spans = explainedEnv();
    const summary = byName(
      await loadIndexedSubnetEventSummaryRows(spans.env, 0, cutoff, LIMIT),
    );
    const [after, before] = [spans.spent(), rows.spent()];
    measured.subnet_0 = { before, after };
    const truth = await client.query(
      `SELECT k.name AS event_kind, count(*)::int AS event_count,
         min(e.block_number)::int AS first_block, max(e.block_number)::int AS last_block,
         min(chain.epoch_ms(b.produced_at))::float8 AS first_observed_at,
         max(chain.epoch_ms(b.produced_at))::float8 AS last_observed_at,
         (sum(e.amount_rao) / 1e9)::float8 AS amount_tao,
         (sum(e.alpha_rao) / 1e9)::float8 AS alpha_amount,
         (count(DISTINCT e.hotkey) + count(DISTINCT e.uid) FILTER (WHERE e.hotkey IS NULL))::int AS hotkey_count,
         count(DISTINCT e.coldkey)::int AS coldkey_count
       FROM chain.account_events e
       JOIN chain.event_kinds k ON k.kind = e.kind
       JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
       WHERE e.network_id = 'finney' AND e.netuid = 0 AND e.block_number BETWEEN ${FIRST} AND ${HEAD}
       GROUP BY k.name ORDER BY k.name`,
    );
    const events = truth.rows.reduce(
      (sum, row) => sum + Number(row.event_count),
      0,
    );
    assert.ok(events > 50_000, `${events} subnet 0 events`);
    assert.deepEqual(summary!.kinds, truth.rows);
    const newest = await client.query<{
      block_number: string;
      event_index: number;
    }>(
      `SELECT block_number::int AS block_number, event_index FROM chain.account_events
       WHERE network_id = 'finney' AND netuid = 0 AND block_number BETWEEN ${FIRST} AND ${HEAD}
       ORDER BY block_number DESC, event_index DESC LIMIT ${LIMIT}`,
    );
    assert.deepEqual(
      summary!.recent.map((row) => [row.block_number, row.event_index]),
      newest.rows.map((row) => [row.block_number, row.event_index]),
    );
    const read = spans.sent.find(({ text }) => text.includes("WITH k AS"))!;
    const plan = await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(read.text)}`,
      read.values,
    );
    for (const row of plan.rows)
      console.log(`chain-core-subnet-event-summary-plan: ${row["QUERY PLAN"]}`);
    assert.ok(
      after.pages * 10 < before.pages,
      `spans ${after.pages} pages, rows ${before.pages}`,
    );
  });

  // Concurrent core writes: four transactions at once, as the chain core runs
  // the head, the re-post and two backfill writes, each inserting one
  // statement of stakes over the same (subnet, span, kind) and (subnet, kind,
  // participant) keys, two with their blocks ascending and two descending.
  const EXTRA = HEAD + 1;
  const SUBNETS = 64;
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
            SELECT 'finney', b, 100 + ${w * SUBNETS} + p, 0, ${KIND.StakeAdded}, 1 + p, 2001 + p, p, NULL,
              500000000, 1000000000
            FROM unnest(ARRAY[${blocks.join(", ")}]::bigint[]) b, generate_series(0, ${SUBNETS - 1}) p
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
      assert.equal(deadlocks, 0, "the ordered upserts deadlocked");
      await spansMatchRows();

      // The guard's proof: the same span upsert with its locks in each
      // write's own row order, as an unordered upsert may take them.
      // Opposite block orders then cycle, and the server breaks the cycle by
      // refusing a write.
      const ordered = migration("0109_chain_core_subnet_event_spans.sql");
      const trigger = ordered.slice(
        ordered.indexOf("CREATE FUNCTION chain.index_subnet_events()"),
        ordered.indexOf("REVOKE ALL ON FUNCTION chain.index_subnet_events()"),
      );
      await client.query(`
        CREATE OR REPLACE FUNCTION chain.index_subnet_events() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, chain, pg_temp
        AS $$
        BEGIN
          INSERT INTO chain.subnet_event_spans AS s
            (network_id, netuid, span, kind, events, amount_rao, alpha_rao, first_block, last_block)
          SELECT i.network_id, i.netuid, (i.block_number / 1000)::integer, i.kind, count(*),
            sum(i.amount_rao), sum(i.alpha_rao), min(i.block_number), max(i.block_number)
          FROM (SELECT *, row_number() OVER () AS seq FROM inserted) i
          WHERE i.netuid IS NOT NULL
          GROUP BY 1, 2, 3, 4
          ORDER BY min(i.seq)
          ON CONFLICT (network_id, netuid, span, kind) DO UPDATE SET
            events = s.events + excluded.events,
            amount_rao = s.amount_rao + excluded.amount_rao,
            alpha_rao = s.alpha_rao + excluded.alpha_rao,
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
      measured.concurrency = {
        writers: writers.length,
        span_keys_per_write: SPANS * SUBNETS,
        ordered_deadlocks: deadlocks,
        unordered_deadlocks: unordered,
      };
    } finally {
      await Promise.all(writers.map((writer) => writer.end()));
    }
  });
});
