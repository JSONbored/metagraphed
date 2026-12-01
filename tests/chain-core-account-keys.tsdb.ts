// Migration 0068 on TimescaleDB itself (ADR 0033): an account's event spans
// and a hotkey's day rollup beside the compressed account index, measured in
// the engine the fleet runs.
//
// A synthetic account index shaped like finney's head (15 account events a
// block: 6 fee withdrawals by about 1,500 signers, 4 stakes onto 300
// validators, 4 emissions to 3,000 neurons on 128 subnets, 1 transfer to one
// of 50,000 recipients) fills 8 chunks, the oldest 6 compressed as
// chain.compress_covered_chunks would, BEFORE 0068 exists: the rows the
// writer's fill must fold. Then:
//
// - 0068's own cost on that table, and the writer's cost per inserted event
//   with no trigger, with the trigger, and with the trigger and a fill slice;
// - the fill's rate, a slice at a time, and two writers inserting at once
//   while it runs, after which the keys must equal what the rows derive;
// - a sparse account's page and a busy one's, through the Bloom walk and
//   through the spans: the same rows, and the pages each touched;
// - a validator's day series, folded from its rows and read from the rollup:
//   the same groups, and the pages each touched.
//
// The run prints one `chain-core-account-keys:` line with what it measured,
// and each lookup's plan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadIndexedAccountFeedPage } from "../src/indexed-account-feeds.ts";
import { loadIndexedAccountHistoryRows } from "../src/account-history-indexed.ts";
import { loadChainCoreAccountDays } from "../src/chain-core-account-days.ts";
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
const PER_BLOCK = 15;
/** Ids: signers 1-1,500, owners 1,501-4,500, recipients 5,001-55,000,
 * validators 55,001-55,300, neurons 56,001-59,000, and one sparse account. */
const VALIDATOR = 55_001;
const SPARSE = 60_001;
const SPARSE_BLOCKS = [BASE + 700, BASE + BLOCKS / 2 + 3, BASE + BLOCKS - 900];
const T0 = 1_795_000_000;

const ss58 = (id: number) =>
  "5" + String(id).padStart(47, "A").replace(/0/g, "z");
const measured: Record<string, unknown> = {};

/** One insert of `count` blocks from `first`, as the writer sends them. */
function batch(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  return `
    INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
      coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
    SELECT 'finney', b, i, i,
      CASE WHEN i < 6 THEN 1 WHEN i < 10 THEN 2 WHEN i < 14 THEN 3 ELSE 4 END,
      CASE WHEN i = 14 AND b IN (${SPARSE_BLOCKS.join(", ")}) THEN ${SPARSE}
        WHEN i < 10 THEN 1 + ${h("c")} % 1500
        WHEN i < 14 THEN 1501 + ${h("o")} % 3000
        ELSE 5001 + ${h("r")} % 50000 END,
      CASE WHEN i < 6 THEN NULL
        WHEN i < 10 THEN 55001 + ${h("v")} % 300
        WHEN i < 14 THEN 56001 + ${h("n")} % 3000
        ELSE 1 + ${h("s")} % 1500 END,
      CASE WHEN i BETWEEN 6 AND 13 THEN ${h("u")} % 128 END,
      NULL, 1000000 + i, CASE WHEN i BETWEEN 6 AND 13 THEN 2000000 END
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${PER_BLOCK - 1}) i
    ON CONFLICT DO NOTHING`;
}

async function time(sql: string): Promise<number> {
  const started = process.hrtime.bigint();
  await client.query(sql);
  return Number(process.hrtime.bigint() - started) / 1e6;
}

async function cost(sql: string, params: unknown[] = []) {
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

async function plan(name: string, sql: string, params: unknown[] = []) {
  const { rows } = await client.query<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(sql)}`,
    params,
  );
  for (const row of rows)
    console.log(`chain-core-account-plan ${name}: ${row["QUERY PLAN"]}`);
}

/** The API's own reads over this database, each statement costed as it runs. */
function costedEnv() {
  const spent = {
    pages: 0,
    ms: 0,
    statements: 0,
    costliest: { pages: 0, sql: "", params: [] as unknown[] },
  };
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: {
      tables: ["account_event_rows"],
      store: {
        query: async (text: string, values: unknown[] = []) => {
          const one = await cost(text, values);
          spent.pages += one.pages;
          spent.ms += one.ms;
          spent.statements += 1;
          if (one.pages > spent.costliest.pages)
            spent.costliest = { pages: one.pages, sql: text, params: values };
          return (await client.query(toPositionalPlaceholders(text), values))
            .rows;
        },
      },
    },
  };
  return { env, spent };
}

/** The keys' fill forced pending, so a read takes the Bloom walk. */
async function walking<T>(read: () => Promise<T>): Promise<T> {
  // The migration's own record, put back as it was after the read.
  await client.query(
    "UPDATE chain.account_event_fill SET pending_through = first_block WHERE network_id = 'finney'",
  );
  try {
    return await read();
  } finally {
    await client.query(
      "UPDATE chain.account_event_fill SET pending_through = first_block - 1 WHERE network_id = 'finney'",
    );
  }
}

async function keysMatchRows() {
  const { rows } = await client.query<Record<string, number>>(`
    SELECT
      (SELECT count(*)::int FROM (
         SELECT network_id, coldkey, 1, block_number / 100 FROM chain.account_events WHERE coldkey IS NOT NULL
         UNION SELECT network_id, hotkey, 2, block_number / 100 FROM chain.account_events WHERE hotkey IS NOT NULL
         EXCEPT SELECT network_id, account, side, span FROM chain.account_event_spans) s) AS spans_missing,
      (SELECT count(*)::int FROM (
         SELECT network_id, account, side, span FROM chain.account_event_spans
         EXCEPT (SELECT network_id, coldkey, 1, block_number / 100 FROM chain.account_events WHERE coldkey IS NOT NULL
           UNION SELECT network_id, hotkey, 2, block_number / 100 FROM chain.account_events WHERE hotkey IS NOT NULL)) s)
        AS spans_extra,
      (SELECT count(*)::int FROM (
         (SELECT e.network_id, e.hotkey, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date AS day,
            e.netuid, count(*)::int, min(e.block_number), max(e.block_number), array_agg(DISTINCT e.kind ORDER BY e.kind)
          FROM chain.account_events e JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
          WHERE e.hotkey IS NOT NULL AND e.netuid IS NOT NULL GROUP BY 1, 2, 3, 4)
         EXCEPT SELECT network_id, hotkey, day, netuid, events, first_block, last_block, kinds FROM chain.account_event_days) d)
        AS days_missing,
      (SELECT count(*)::int FROM chain.account_event_days) AS days`);
  return rows[0]!;
}

describe("the chain core's account keys on TimescaleDB", () => {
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
      FROM generate_series(1, ${SPARSE}) g;
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('Balances', 'Withdraw'), ('SubtensorModule', 'StakeAdded'),
        ('SubtensorModule', 'AutoStakeAdded'), ('Balances', 'Transfer');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * 12), 1, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS + 400}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    // The window as it stood before 0068: written, then compressed but the
    // newest two chunks.
    let bare = 0;
    for (let at = 0; at < BLOCKS; at += 504)
      bare += await time(batch(BASE + at, 504));
    await client.query(`
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.account_events') c ORDER BY 1 LIMIT ${CHUNKS - 2}) s`);
    await client.query("ANALYZE");
    // The follower's shape, one block an insert, with no trigger yet: the
    // same statements timed again below with the trigger.
    let single = 0;
    for (let at = 200; at < 220; at += 1)
      single += await time(batch(BASE + BLOCKS + at, 1));
    const keys = await time(migration("0068_chain_core_account_keys.sql"));
    measured.migration = { ms: keys };
    measured.writer = {
      us_per_event_bulk_without_trigger: (bare * 1000) / (BLOCKS * PER_BLOCK),
      us_per_event_without_trigger: (single * 1000) / (20 * PER_BLOCK),
    };
  });

  after(async () => {
    console.log(`chain-core-account-keys: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("folds the rows held before it, a slice per insert, exactly, with two writers inserting at once", async () => {
    const fill = await client.query<{
      first_block: string;
      last_block: string;
      pending_through: string;
    }>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.account_event_fill",
    );
    assert.deepEqual(fill.rows, [
      {
        first_block: String(BASE),
        last_block: String(BASE + BLOCKS + 400),
        pending_through: String(BASE + BLOCKS + 400),
      },
    ]);
    // The follower's next blocks, one insert a block: its own keys plus a
    // fill slice each.
    let withSlice = 0;
    for (let at = 0; at < 20; at += 1)
      withSlice += await time(batch(BASE + BLOCKS + at, 1));
    // Two writers at once while the fill runs: no wait on each other beyond
    // the fill's turn, and nothing counted twice.
    const second = new Client({
      connectionString: url,
      connectionTimeoutMillis: 5000,
    });
    await second.connect();
    try {
      await Promise.all([
        (async () => {
          for (let at = 20; at < 120; at += 2)
            await client.query(batch(BASE + BLOCKS + at, 1));
        })(),
        (async () => {
          for (let at = 21; at < 120; at += 2)
            await second.query(batch(BASE + BLOCKS + at, 1));
        })(),
      ]);
    } finally {
      await second.end();
    }
    // The rest of the fill a slice a call, timed as the writer's share.
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chain.account_event_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_account_events()");
      slices += 1;
      assert.ok(slices < 200, "the fill does not finish");
    }
    let keyed = 0;
    for (let at = 120; at < 140; at += 1)
      keyed += await time(batch(BASE + BLOCKS + at, 1));
    const rows = BLOCKS * PER_BLOCK;
    measured.writer = {
      ...(measured.writer as object),
      us_per_event_with_trigger_and_slice:
        (withSlice * 1000) / (20 * PER_BLOCK),
      us_per_event_with_trigger: (keyed * 1000) / (20 * PER_BLOCK),
    };
    measured.fill = {
      slices,
      ms_per_slice: sliceMs / slices,
      events_per_second: rows / ((sliceMs + withSlice) / 1000),
    };
    const matched = await keysMatchRows();
    assert.equal(matched.spans_missing, 0);
    assert.equal(matched.spans_extra, 0);
    assert.equal(matched.days_missing, 0);
    measured.keys_match = matched;
    // The writer moves coverage with the rows it writes; so does this run,
    // through the newest block it wrote (the last single-block timing).
    await client.query(
      `UPDATE chain.coverage SET complete_through = ${BASE + BLOCKS + 219} WHERE network_id = 'finney'`,
    );
  });

  it("measures what the keys cost beside the columnstore", async () => {
    const { rows } = await client.query<Record<string, string>>(`
      SELECT (SELECT sum(after_compression_total_bytes)::bigint FROM chunk_columnstore_stats('chain.account_events')) AS compressed,
        (SELECT count(*) FROM chain.account_events) AS events,
        pg_total_relation_size('chain.account_event_spans') AS spans,
        pg_total_relation_size('chain.account_event_days') AS days,
        (SELECT count(*) FROM chain.account_event_spans) AS span_rows,
        (SELECT count(*) FROM chain.account_event_days) AS day_rows`);
    const r = Object.fromEntries(
      Object.entries(rows[0]!).map(([k, v]) => [k, Number(v)]),
    );
    const compressedRows = CHUNK * (CHUNKS - 2) * PER_BLOCK;
    measured.bytes = {
      columnstore_per_event: r.compressed! / compressedRows,
      spans_per_event: r.spans! / r.events!,
      days_per_event: r.days! / r.events!,
      span_rows: r.span_rows,
      day_rows: r.day_rows,
      events: r.events,
    };
  });

  it("answers a sparse account's page through its spans with the walk's rows, from a fraction of its pages", async () => {
    const selectors = (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: ss58(SPARSE),
    }));
    const walk = costedEnv();
    const walked = await walking(() =>
      loadIndexedAccountFeedPage(walk.env, selectors, 25),
    );
    const keys = costedEnv();
    const keyed = await loadIndexedAccountFeedPage(keys.env, selectors, 25);
    assert.deepEqual(keyed, walked);
    assert.deepEqual(
      keyed!.map((row) => row.block_number),
      [...SPARSE_BLOCKS].reverse(),
    );
    measured.sparse_account = {
      walk: {
        pages: walk.spent.pages,
        ms: walk.spent.ms,
        statements: walk.spent.statements,
      },
      spans: {
        pages: keys.spent.pages,
        ms: keys.spent.ms,
        statements: keys.spent.statements,
      },
    };
    await plan(
      "sparse-walk",
      walk.spent.costliest.sql,
      walk.spent.costliest.params,
    );
    await plan(
      "sparse-spans",
      keys.spent.costliest.sql,
      keys.spent.costliest.params,
    );
    assert.ok(
      keys.spent.pages * 10 < walk.spent.pages,
      `spans ${keys.spent.pages} pages, walk ${walk.spent.pages}`,
    );
    // A transfer recipient seen once or twice in the window, as most are.
    const recipient = (
      await client.query<{ coldkey: string }>(
        `SELECT coldkey::text FROM chain.account_events WHERE kind = 4 AND coldkey <> ${SPARSE}
         GROUP BY coldkey HAVING count(*) = 1 ORDER BY coldkey LIMIT 1`,
      )
    ).rows[0]!.coldkey;
    const one = (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: ss58(Number(recipient)),
    }));
    const oneWalk = costedEnv();
    const oneWalked = await walking(() =>
      loadIndexedAccountFeedPage(oneWalk.env, one, 25),
    );
    const oneKeys = costedEnv();
    assert.deepEqual(
      await loadIndexedAccountFeedPage(oneKeys.env, one, 25),
      oneWalked,
    );
    measured.one_transfer_account = {
      walk: { pages: oneWalk.spent.pages, ms: oneWalk.spent.ms },
      spans: { pages: oneKeys.spent.pages, ms: oneKeys.spent.ms },
    };
  });

  it("answers a busy account's page from its newest span, as the walk does", async () => {
    const selectors = (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: ss58(7),
    }));
    const walk = costedEnv();
    const walked = await walking(() =>
      loadIndexedAccountFeedPage(walk.env, selectors, 25),
    );
    const keys = costedEnv();
    assert.deepEqual(
      await loadIndexedAccountFeedPage(keys.env, selectors, 25),
      walked,
    );
    measured.busy_account = {
      walk: { pages: walk.spent.pages, ms: walk.spent.ms },
      spans: {
        pages: keys.spent.pages,
        ms: keys.spent.ms,
        statements: keys.spent.statements,
      },
    };
  });

  it("answers a validator's days from the rollup with its rows' fold, from a fraction of the pages", async () => {
    // From the first whole day the window holds, so both answer the same days.
    const start = Date.parse(
      new Date((T0 + 86_400) * 1000).toISOString().slice(0, 10),
    );
    const fold = costedEnv();
    const folded = await walking(() =>
      loadIndexedAccountHistoryRows(
        fold.env,
        ss58(VALIDATOR),
        { observedStart: start },
        200,
      ),
    );
    const rollup = costedEnv();
    const days = await loadChainCoreAccountDays(rollup.env, ss58(VALIDATOR), {
      startMs: start,
      need: 200,
    });
    assert.equal(days!.olderThanMs, null);
    assert.deepEqual(days!.rows, folded);
    assert.ok(days!.rows.length > 50, `${days!.rows.length} groups`);
    measured.validator_history = {
      groups: days!.rows.length,
      fold: {
        pages: fold.spent.pages,
        ms: fold.spent.ms,
        statements: fold.spent.statements,
      },
      rollup: {
        pages: rollup.spent.pages,
        ms: rollup.spent.ms,
        statements: rollup.spent.statements,
      },
    };
    await plan(
      "history-fold",
      fold.spent.costliest.sql,
      fold.spent.costliest.params,
    );
    await plan(
      "history-rollup",
      rollup.spent.costliest.sql,
      rollup.spent.costliest.params,
    );
    assert.ok(
      rollup.spent.pages * 10 < fold.spent.pages,
      `rollup ${rollup.spent.pages} pages, fold ${fold.spent.pages}`,
    );
  });
});
