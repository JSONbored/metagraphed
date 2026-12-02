// Migration 0093 on TimescaleDB itself (ADR 0033): each account's day totals
// beside the compressed account index, measured in the engine the fleet runs.
//
// A synthetic account index fills 8 chunks, the oldest 6 compressed as
// chain.compress_covered_chunks would, BEFORE 0093 exists: the rows the
// writer's fill must fold. A block every 36 s, so the run spans 16.8 days and
// a chunk about two. Each block holds 6 account events: a busy validator's
// stake and unstake from 2,000 nominators across 32 subnets (and, every
// 100th block, its own stake as its own coldkey), a fee withdrawal by one of
// 1,500 signers, a transfer between two of 20,000 accounts, and a stake onto
// one of 300 other validators on 128 subnets. The busy validator holds
// about 81,000 events, past the 50,000 any fold of rows may read. Then:
//
// - 0093's own cost on that table, and the writer's cost per inserted event
//   with no trigger, with the trigger and a fill slice, and with the trigger;
// - the fill's rate, a slice at a time, with two writers inserting at once
//   while it runs, after which the rollup must equal what the rows derive;
// - the busy validator's 7-day stake flow from the rows' fold and from the
//   rollup: the same groups, and the pages each touched;
// - its 14-day stake flow and its summary's totals, past the fold's bound:
//   the rollup's groups equal the rows' own GROUP BY, where the fold declines;
// - a sparse account's 7-day footprint both ways.
//
// The run prints one `chain-core-account-rollups:` line with what it
// measured, and each read's plan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadIndexedAccountFeedGroups } from "../src/indexed-account-feeds.ts";
import { loadChainCoreAccountTotals } from "../src/chain-core-account-feed.ts";
import type { AccountFeedGroup } from "../src/history-account-feed-groups.ts";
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
const PER_BLOCK = 6;
/** Seconds a block: a day is 2,400 blocks. */
const BLOCK_SECONDS = 36;
const DAY_MS = 86_400_000;
/** Ids: nominators 1-2,000, signers 2,001-3,500, accounts 3,501-23,500,
 * other validators 23,501-23,800, the busy validator and a sparse account. */
const VALIDATOR = 30_000;
const SPARSE = 30_001;
const SPARSE_BLOCKS = [BASE + 900, BASE + BLOCKS / 2 + 3, BASE + BLOCKS - 700];
/** Half past midnight UTC, 2026-11-01. */
const T0 = 1_793_493_000;
const blockMs = (block: number) => (T0 + (block - BASE) * BLOCK_SECONDS) * 1000;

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
      CASE i WHEN 1 THEN 3 WHEN 2 THEN 1 WHEN 3 THEN 4 ELSE 2 END,
      CASE WHEN i = 5 AND b % 100 = 0 THEN ${VALIDATOR}
        WHEN i = 3 AND b IN (${SPARSE_BLOCKS.join(", ")}) THEN ${SPARSE}
        WHEN i IN (0, 1, 4, 5) THEN 1 + ${h("n")} % 2000
        WHEN i = 2 THEN 2001 + ${h("s")} % 1500
        ELSE 3501 + ${h("t")} % 20000 END,
      CASE WHEN i IN (0, 1) OR (i = 5 AND b % 100 = 0) THEN ${VALIDATOR}
        WHEN i IN (4, 5) THEN 23501 + ${h("v")} % 300
        WHEN i = 3 THEN 3501 + ${h("f")} % 20000 END,
      CASE WHEN i = 0 THEN b % 32 WHEN i = 1 THEN (b + 1) % 32
        WHEN i = 5 AND b % 100 = 0 THEN 7 WHEN i IN (4, 5) THEN ${h("u")} % 128 END,
      NULL,
      CASE i WHEN 0 THEN 1000000000 + b % 1000 WHEN 1 THEN 500000000 WHEN 2 THEN 1000000
        WHEN 3 THEN 3000000000 ELSE 1000000000 END,
      CASE WHEN i = 0 THEN 2000000000 END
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
    console.log(
      `chain-core-account-rollups-plan ${name}: ${row["QUERY PLAN"]}`,
    );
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

const summary = (spent: ReturnType<typeof costedEnv>["spent"]) => ({
  pages: spent.pages,
  ms: Math.round(spent.ms * 10) / 10,
  statements: spent.statements,
});

/** The rollup's fill forced pending over every block it holds, so a read
 * takes the rows' fold. */
async function folding<T>(read: () => Promise<T>): Promise<T> {
  await client.query(
    "UPDATE chain.account_event_rollup_fill SET pending_through = last_block WHERE network_id = 'finney'",
  );
  try {
    return await read();
  } finally {
    await client.query(
      "UPDATE chain.account_event_rollup_fill SET pending_through = first_block - 1 WHERE network_id = 'finney'",
    );
  }
}

/** A group's comparable form: amounts to the rao. */
const normal = (groups: AccountFeedGroup[] | null | undefined) =>
  (groups ?? [])
    .map((g) =>
      JSON.stringify([
        g.event_kind,
        g.netuid,
        Number(g.event_count),
        Number(g.first_block),
        Number(g.last_block),
        Number(g.first_observed),
        Number(g.last_observed),
        g.total_tao == null ? null : Number(Number(g.total_tao).toFixed(9)),
        g.total_alpha == null ? null : Number(Number(g.total_alpha).toFixed(9)),
      ]),
    )
    .sort();

/** The rows' own GROUP BY for an account's events at or after `fromMs`. */
async function truth(account: number, fromMs: number) {
  const { rows } = await client.query<AccountFeedGroup>(
    `SELECT k.name AS event_kind, e.netuid, count(*)::int AS event_count,
       (sum(e.amount_rao) / 1000000000)::float8 AS total_tao,
       (sum(e.alpha_rao) / 1000000000)::float8 AS total_alpha,
       min(e.block_number)::int AS first_block, max(e.block_number)::int AS last_block,
       min(chain.epoch_ms(b.produced_at))::float8 AS first_observed,
       max(chain.epoch_ms(b.produced_at))::float8 AS last_observed
     FROM chain.account_events e
     JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
     JOIN chain.event_kinds k ON k.kind = e.kind
     WHERE e.network_id = 'finney' AND (e.hotkey = $1 OR e.coldkey = $1)
       AND chain.epoch_ms(b.produced_at) >= $2
       AND e.block_number <= (SELECT complete_through FROM chain.coverage
         WHERE network_id = 'finney' AND family = 'account_events')
     GROUP BY k.name, e.netuid`,
    [account, fromMs],
  );
  return rows;
}

async function rollupMatchesRows() {
  const { rows } = await client.query<Record<string, number>>(`
    WITH derived AS (
      SELECT e.network_id, s.account, s.side, (b.produced_at AT TIME ZONE 'UTC')::date AS day, e.kind,
        COALESCE(e.netuid, -1) AS netuid, count(*)::int AS events, sum(e.amount_rao) AS amount_rao,
        sum(e.alpha_rao) AS alpha_rao, min(e.block_number) AS first_block, max(e.block_number) AS last_block
      FROM chain.account_events e
      JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
      CROSS JOIN LATERAL (
        SELECT e.coldkey AS account, CASE WHEN e.coldkey = e.hotkey THEN 3 ELSE 1 END AS side
        WHERE e.coldkey IS NOT NULL
        UNION ALL SELECT e.hotkey, 2 WHERE e.hotkey IS NOT NULL AND e.hotkey IS DISTINCT FROM e.coldkey) s
      GROUP BY 1, 2, 3, 4, 5, 6),
    held AS (
      SELECT network_id, account, side::int, day, kind, netuid, events, amount_rao, alpha_rao,
        first_block, last_block FROM chain.account_event_rollups)
    SELECT
      (SELECT count(*)::int FROM (SELECT * FROM derived EXCEPT SELECT * FROM held) d) AS missing,
      (SELECT count(*)::int FROM (SELECT * FROM held EXCEPT SELECT * FROM derived) d) AS extra,
      (SELECT count(*)::int FROM held) AS rows,
      (SELECT count(*)::int FROM held WHERE side = 3) AS both_sides`);
  return rows[0]!;
}

describe("the chain core's account rollup on TimescaleDB", () => {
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
        ('SubtensorModule', 'StakeRemoved'), ('Balances', 'Transfer');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${BLOCK_SECONDS}), 1, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS + 400}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    // The window as it stood before 0093: written, then compressed but the
    // newest two chunks.
    for (let at = 0; at < BLOCKS; at += 504)
      await client.query(batch(BASE + at, 504));
    await client.query(`
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.account_events') c ORDER BY 1 LIMIT ${CHUNKS - 2}) s`);
    // 0068's keys exist on the fleet, and the account reads name their fill.
    // Their own trigger is dropped and their fill left pending, so this run
    // measures 0093's trigger alone and the rows' fold walks the window.
    await client.query(migration("0068_chain_core_account_keys.sql"));
    await client.query(
      "DROP TRIGGER index_account_events ON chain.account_events",
    );
    await client.query("ANALYZE");
    // The follower's shape, one block an insert, with no trigger yet.
    let single = 0;
    for (let at = 200; at < 220; at += 1)
      single += await time(batch(BASE + BLOCKS + at, 1));
    const ms = await time(migration("0093_chain_core_account_rollups.sql"));
    measured.migration = { ms };
    measured.writer = {
      us_per_event_without_trigger: (single * 1000) / (20 * PER_BLOCK),
    };
  });

  after(async () => {
    console.log(`chain-core-account-rollups: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("folds the rows held before it, a slice per insert, exactly, with two writers inserting at once", async () => {
    const fill = await client.query<Record<string, string>>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.account_event_rollup_fill",
    );
    assert.deepEqual(fill.rows, [
      {
        first_block: String(BASE),
        last_block: String(BASE + BLOCKS + 400),
        pending_through: String(BASE + BLOCKS + 400),
      },
    ]);
    // The follower's next blocks, one insert a block: its own totals plus a
    // fill slice each.
    let withSlice = 0;
    for (let at = 0; at < 20; at += 1)
      withSlice += await time(batch(BASE + BLOCKS + at, 1));
    // Two writers at once while the fill runs: nothing counted twice.
    const second = new Client({
      connectionString: url,
      connectionTimeoutMillis: 5000,
    });
    await second.connect();
    const writersStarted = process.hrtime.bigint();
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
    const writersMs = Number(process.hrtime.bigint() - writersStarted) / 1e6;
    // The rest of the fill a slice a call, timed as the writer's share.
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM chain.account_event_rollup_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_account_event_rollups()");
      slices += 1;
      assert.ok(slices < 300, "the fill does not finish");
    }
    let rolled = 0;
    for (let at = 120; at < 140; at += 1)
      rolled += await time(batch(BASE + BLOCKS + at, 1));
    measured.writer = {
      ...(measured.writer as object),
      us_per_event_with_trigger_and_slice:
        (withSlice * 1000) / (20 * PER_BLOCK),
      us_per_event_with_trigger: (rolled * 1000) / (20 * PER_BLOCK),
    };
    measured.fill = {
      slices,
      ms_per_slice: sliceMs / slices,
      events_per_second: (BLOCKS * PER_BLOCK) / ((sliceMs + withSlice) / 1000),
      two_writers_ms: writersMs,
    };
    const matchStarted = process.hrtime.bigint();
    const matched = await rollupMatchesRows();
    assert.equal(matched.missing, 0);
    assert.equal(matched.extra, 0);
    assert.ok(matched.both_sides > 0);
    measured.rollup_match = {
      ...matched,
      ms: Number(process.hrtime.bigint() - matchStarted) / 1e6,
    };
    // The writer moves coverage with the rows it writes; so does this run,
    // through the newest block it wrote (the last single-block timing).
    await client.query(
      `UPDATE chain.coverage SET complete_through = ${BASE + BLOCKS + 219} WHERE network_id = 'finney'`,
    );
    await client.query("ANALYZE");
  });

  it("measures what the rollup costs beside the columnstore", async () => {
    const { rows } = await client.query<Record<string, string>>(`
      SELECT (SELECT sum(after_compression_total_bytes)::bigint FROM chunk_columnstore_stats('chain.account_events')) AS compressed,
        (SELECT count(*) FROM chain.account_events) AS events,
        pg_total_relation_size('chain.account_event_rollups') AS rollup,
        (SELECT count(*) FROM chain.account_event_rollups) AS rollup_rows,
        (SELECT count(*) FROM chain.account_event_rollups WHERE account = ${VALIDATOR}) AS validator_rows`);
    const r = Object.fromEntries(
      Object.entries(rows[0]!).map(([k, v]) => [k, Number(v)]),
    );
    measured.bytes = {
      columnstore_per_event: r.compressed! / (CHUNK * (CHUNKS - 2) * PER_BLOCK),
      rollup_per_event: r.rollup! / r.events!,
      rollup_rows: r.rollup_rows,
      validator_rollup_rows: r.validator_rows,
      events: r.events,
    };
  });

  const head = BASE + BLOCKS + 219;
  const both = (account: number, kinds: string[], fromMs: number) =>
    kinds.flatMap((kind) =>
      (["hotkey", "coldkey"] as const).map((side) => ({
        side,
        account: ss58(account),
        kind,
        observedStart: fromMs,
      })),
    );
  const STAKES = ["StakeAdded", "StakeRemoved"];

  it("answers a busy validator's 7-day stake flow from the rollup with the fold's groups, from a fraction of its pages", async () => {
    const from = blockMs(head) - 7 * DAY_MS - 5 * 3_600_000;
    const selectors = both(VALIDATOR, STAKES, from);
    const fold = costedEnv();
    const folded = await folding(() =>
      loadIndexedAccountFeedGroups(fold.env, selectors),
    );
    const rollup = costedEnv();
    const rolled = await loadIndexedAccountFeedGroups(rollup.env, selectors);
    assert.ok(folded && folded.length > 0);
    assert.deepEqual(normal(rolled), normal(folded));
    assert.deepEqual(normal(rolled), normal(await truth(VALIDATOR, from)));
    measured.validator_stake_flow_7d = {
      events: rolled!.reduce((sum, g) => sum + g.event_count, 0),
      groups: rolled!.length,
      fold: summary(fold.spent),
      rollup: summary(rollup.spent),
    };
    await plan(
      "stake-flow-fold",
      fold.spent.costliest.sql,
      fold.spent.costliest.params,
    );
    await plan(
      "stake-flow-rollup",
      rollup.spent.costliest.sql,
      rollup.spent.costliest.params,
    );
    assert.ok(
      rollup.spent.pages * 5 < fold.spent.pages,
      `rollup ${rollup.spent.pages} pages, fold ${fold.spent.pages}`,
    );
  });

  it("answers its 14-day stake flow and its summary past the fold's bound, as the rows group them", async () => {
    const from = blockMs(head) - 14 * DAY_MS - 9 * 3_600_000;
    const selectors = both(VALIDATOR, STAKES, from);
    const rollup = costedEnv();
    const rolled = await loadIndexedAccountFeedGroups(rollup.env, selectors);
    const events = rolled!.reduce((sum, g) => sum + g.event_count, 0);
    assert.ok(events > 50_000, `${events} events`);
    assert.deepEqual(normal(rolled), normal(await truth(VALIDATOR, from)));
    const fold = costedEnv();
    const folded = await folding(() =>
      loadIndexedAccountFeedGroups(fold.env, selectors),
    );
    assert.equal(folded, undefined);
    measured.validator_stake_flow_14d = {
      events,
      rollup: summary(rollup.spent),
      fold_declined_after: summary(fold.spent),
    };
    const sides = (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: ss58(VALIDATOR),
    }));
    const totals = costedEnv();
    const lifetime = await loadChainCoreAccountTotals(
      totals.env,
      sides,
      "mainnet",
      BASE - 1,
    );
    assert.deepEqual(normal(lifetime), normal(await truth(VALIDATOR, 0)));
    const rows = costedEnv();
    assert.equal(
      await folding(() =>
        loadChainCoreAccountTotals(rows.env, sides, "mainnet", BASE - 1),
      ),
      undefined,
    );
    measured.validator_summary = {
      events: lifetime!.reduce((sum, g) => sum + g.event_count, 0),
      groups: lifetime!.length,
      rollup: summary(totals.spent),
      rows_declined_after: summary(rows.spent),
    };
    await plan(
      "summary-rollup",
      totals.spent.costliest.sql,
      totals.spent.costliest.params,
    );
  });

  it("answers a sparse account's 7-day footprint as the fold does", async () => {
    const from = blockMs(head) - 7 * DAY_MS;
    const selectors = (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: ss58(SPARSE),
      observedStart: from,
    }));
    const fold = costedEnv();
    const folded = await folding(() =>
      loadIndexedAccountFeedGroups(fold.env, selectors),
    );
    const rollup = costedEnv();
    const rolled = await loadIndexedAccountFeedGroups(rollup.env, selectors);
    assert.deepEqual(normal(rolled), normal(folded));
    assert.equal(
      rolled!.reduce((sum, g) => sum + g.event_count, 0),
      SPARSE_BLOCKS.filter((block) => blockMs(block) >= from).length,
    );
    measured.sparse_account_7d = {
      fold: summary(fold.spent),
      rollup: summary(rollup.spent),
    };
  });
});
