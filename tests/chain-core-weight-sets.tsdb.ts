// Migration 0079 on TimescaleDB itself (ADR 0033): every WeightsSet event's
// subnet, uid and block time beside the compressed events, measured in the
// engine the fleet runs.
//
// Synthetic events shaped like finney's head, a tenth as many a block (150: 20
// WeightsSet across 128 subnets and 256 uids, in the decoder's bare and newtype
// argument shapes, and 130 others) on two-minute blocks, so a week is 5,040
// blocks. 8 chunks, the oldest 6 compressed as chain.compress_covered_chunks
// would, BEFORE 0079 exists: the events the writer's fill must key. Then:
//
// - 0079's own cost on that table, and the writer's cost per inserted event
//   with no trigger, with the trigger, and with the trigger and a fill slice;
// - the fill's rate, a slice at a time, and two writers inserting at once
//   while it runs, after which the keys must equal what the events derive
//   through the projection's own derived table;
// - chain-weights' and chain-weight-setters' 7-day windows, through the
//   lakehouse-shaped statements the lanes ran and through the keys: the same
//   answer, and the pages and time each spent.
//
// The run prints one `chain-core-weight-sets:` line with what it measured, and
// each read's plan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import {
  chainCoreLakeTable,
  chainCoreProjectionReader,
  readChainCoreLakeFloors,
} from "../src/chain-core-projection.ts";
import {
  CHAIN_WEIGHTS_ROLLUP,
  loadChainEventIdentityRollup,
  loadChainEventRollup,
} from "../src/chain-event-rollup-cold-tier.ts";
import type { HistoricalQueryReader } from "../src/history-readers.ts";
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

const BASE = 9_400_000;
/** A tenth of the fleet's 50,400-block chunk at a tenth of its blocks. */
const CHUNK = 1260;
const CHUNKS = 8;
const BLOCKS = CHUNK * CHUNKS;
const SETS = 20;
const OTHERS = 130;
const PER_BLOCK = SETS + OTHERS;
const ACCOUNT_EVENTS = 10;
/** Two minutes a block, so a week is 5,040 blocks. */
const BLOCK_SECONDS = 120;
const T0 = 1_794_000_000;
const WEEK_DAYS = 7;

const measured: Record<string, unknown> = {};

/** One insert of `count` blocks' events from `first`, as the writer sends
 * them. Kinds: 1 WeightsSet, 2 ExtrinsicSuccess, 3 Withdraw. */
function events(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  return `
    INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
    SELECT 'finney', b, i, CASE WHEN i < ${SETS} THEN 1 ELSE 2 END, 1, i,
      CASE WHEN i >= ${SETS} THEN '[]'::jsonb
        WHEN i % 4 = 0 THEN jsonb_build_array(jsonb_build_array(${h("n")} % 128), jsonb_build_array(${h("u")} % 256))
        WHEN i % 4 = 1 THEN jsonb_build_array(jsonb_build_array(${h("n")} % 128), ${h("u")} % 256)
        WHEN i = 2 AND b % 50 = 0 THEN jsonb_build_array(4000 + b % 100, 3)
        ELSE jsonb_build_array(${h("n")} % 128, ${h("u")} % 256) END
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${PER_BLOCK - 1}) i
    ON CONFLICT DO NOTHING`;
}

function accountEvents(first: number, count: number): string {
  return `
    INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
      coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
    SELECT 'finney', b, ${PER_BLOCK} + i, i, 3, 1 + (b + i) % 50, NULL, NULL, NULL, 1000, NULL
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${ACCOUNT_EVENTS - 1}) i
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
    console.log(`chain-core-weight-sets-plan ${name}: ${row["QUERY PLAN"]}`);
}

/** A chain-core store whose every statement is costed as it runs. */
function costedStore() {
  const spent = {
    pages: 0,
    ms: 0,
    statements: 0,
    costliest: { ms: 0, sql: "", params: [] as unknown[] },
  };
  const store = {
    query: async (text: string, values: unknown[] = []) => {
      const one = await cost(text, values);
      spent.pages += one.pages;
      spent.ms += one.ms;
      spent.statements += 1;
      if (one.ms > spent.costliest.ms)
        spent.costliest = { ms: one.ms, sql: text, params: values };
      return (await client.query(toPositionalPlaceholders(text), values))
        .rows as never[];
    },
  };
  return { store, spent };
}

const keyedEnv = (store: unknown) => ({
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_CHAIN_READ_STORE: { tables: ["account_event_rows"], store },
});

/** The keys' difference from what the events derive, through the projection's
 * own derived table (its TypeScript decoder rule), both ways. */
async function keysMatchEvents() {
  const derived = chainCoreLakeTable("account_events", "mainnet");
  const { rows } = await client.query<Record<string, number>>(`
    SELECT
      (SELECT count(*)::int FROM (
         SELECT block_number, event_index, netuid, uid, observed_at FROM ${derived} d WHERE event_kind = 'WeightsSet'
         EXCEPT SELECT block_number, event_index, netuid, uid, observed_ms FROM chain.weight_sets) s) AS missing,
      (SELECT count(*)::int FROM (
         SELECT block_number, event_index, netuid, uid, observed_ms FROM chain.weight_sets
         EXCEPT SELECT block_number, event_index, netuid, uid, observed_at FROM ${derived} d
           WHERE event_kind = 'WeightsSet') s) AS extra,
      (SELECT count(*)::int FROM chain.weight_sets) AS keys`);
  return rows[0]!;
}

function numbers<T>(value: T): T {
  if (Array.isArray(value)) return value.map(numbers) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, cell]) => [key, numbers(cell)]),
    ) as T;
  if (typeof value === "string" && /^-?\d+$/.test(value))
    return Number(value) as T;
  return value;
}

const byKey = (rows: Record<string, unknown>[]) =>
  [...rows].sort((a, b) =>
    `${a.netuid},${a.uid}`.localeCompare(`${b.netuid},${b.uid}`),
  );

let newest = BASE + BLOCKS - 1;

describe("the chain core's WeightsSet keys on TimescaleDB", () => {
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
    for (const table of ["chain.events", "chain.account_events"])
      await client.query(
        `SELECT set_chunk_time_interval('${table}', ${CHUNK})`,
      );
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'), 'finney', ${BASE}
      FROM generate_series(1, 50) g;
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('SubtensorModule', 'WeightsSet'), ('System', 'ExtrinsicSuccess'), ('Balances', 'Withdraw');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${BLOCK_SECONDS}), 1, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS + 400}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    // The window as it stood before 0079: written, then compressed but the
    // newest two chunks.
    let bare = 0;
    for (let at = 0; at < BLOCKS; at += 252) {
      bare += await time(events(BASE + at, 252));
      await client.query(accountEvents(BASE + at, 252));
    }
    for (const table of ["chain.events", "chain.account_events"])
      await client.query(`
        SELECT compress_chunk(c, true) FROM (
          SELECT c FROM show_chunks('${table}') c ORDER BY 1 LIMIT ${CHUNKS - 2}) s`);
    await client.query("ANALYZE");
    // The follower's shape, one block an insert, with no trigger yet.
    let single = 0;
    for (let at = 200; at < 220; at += 1)
      single += await time(events(BASE + BLOCKS + at, 1));
    const keys = await time(migration("0079_chain_core_weight_sets.sql"));
    measured.migration = { ms: keys };
    measured.writer = {
      us_per_event_bulk_without_trigger: (bare * 1000) / (BLOCKS * PER_BLOCK),
      us_per_event_without_trigger: (single * 1000) / (20 * PER_BLOCK),
    };
  });

  after(async () => {
    console.log(`chain-core-weight-sets: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("keys the events held before it, a slice per insert, exactly, with two writers inserting at once", async () => {
    const fill = await client.query<{
      first_block: string;
      last_block: string;
      pending_through: string;
    }>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.weight_set_fill",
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
      withSlice += await time(events(BASE + BLOCKS + at, 1));
    // Two writers at once while the fill runs: the fill's record is skipped,
    // never waited for, and nothing is keyed twice.
    const second = new Client({
      connectionString: url,
      connectionTimeoutMillis: 5000,
    });
    await second.connect();
    try {
      await Promise.all([
        (async () => {
          for (let at = 20; at < 120; at += 2)
            await client.query(events(BASE + BLOCKS + at, 1));
        })(),
        (async () => {
          for (let at = 21; at < 120; at += 2)
            await second.query(events(BASE + BLOCKS + at, 1));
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
        "SELECT count(*)::int AS n FROM chain.weight_set_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT chain.fill_weight_sets()");
      slices += 1;
      assert.ok(slices < 200, "the fill does not finish");
    }
    let keyed = 0;
    for (let at = 120; at < 140; at += 1)
      keyed += await time(events(BASE + BLOCKS + at, 1));
    newest = BASE + BLOCKS + 219;
    measured.writer = {
      ...(measured.writer as object),
      us_per_event_with_trigger_and_slice:
        (withSlice * 1000) / (20 * PER_BLOCK),
      us_per_event_with_trigger: (keyed * 1000) / (20 * PER_BLOCK),
    };
    measured.fill = {
      slices,
      ms_per_slice: sliceMs / Math.max(slices, 1),
      events_per_second: (BLOCKS * PER_BLOCK) / ((sliceMs + withSlice) / 1000),
    };
    // The writer moves coverage with the rows it writes; so does this run,
    // through the newest block it wrote.
    await client.query(
      `UPDATE chain.coverage SET complete_through = ${newest} WHERE network_id = 'finney'`,
    );
    const matched = await keysMatchEvents();
    assert.equal(matched.missing, 0);
    assert.equal(matched.extra, 0);
    assert.ok(matched.keys! > BLOCKS * SETS);
    measured.keys_match = matched;
  });

  it("measures what the keys cost beside the columnstore", async () => {
    const { rows } = await client.query<Record<string, string>>(`
      SELECT (SELECT sum(after_compression_total_bytes)::bigint FROM chunk_columnstore_stats('chain.events')) AS compressed,
        (SELECT count(*) FROM chain.weight_sets) AS keys,
        pg_total_relation_size('chain.weight_sets') AS key_bytes`);
    const r = Object.fromEntries(
      Object.entries(rows[0]!).map(([k, v]) => [k, Number(v)]),
    );
    measured.bytes = {
      columnstore_per_event: r.compressed! / (CHUNK * (CHUNKS - 2) * PER_BLOCK),
      per_key: r.key_bytes! / r.keys!,
      keys: r.keys,
    };
  });

  it("answers both 7-day rollups from the keys with the statements' answer, from a fraction of their pages", async () => {
    // As autovacuum leaves it on the fleet: the window's keys all-visible, so
    // a read of the time index never visits the table.
    await client.query("VACUUM ANALYZE chain.weight_sets");
    const now = (T0 + (newest - BASE + 1) * BLOCK_SECONDS) * 1000;
    // The lakehouse-shaped statements the lanes ran: the chain core's reader
    // as the query, no key table in the env.
    const old = costedStore();
    const floors = {
      mainnet: await readChainCoreLakeFloors(old.store as never, "mainnet"),
    };
    const query = chainCoreProjectionReader(old.store as never, floors);
    const fresh = costedStore();
    const read = async (
      label: string,
      load: (
        env: unknown,
        query?: HistoricalQueryReader,
      ) => Promise<{ kind: string; rollup?: unknown }>,
    ) => {
      const startedOld = { ...old.spent };
      const before = await load({}, query);
      const oldSpent = {
        pages: old.spent.pages - startedOld.pages,
        ms: old.spent.ms - startedOld.ms,
        statements: old.spent.statements - startedOld.statements,
      };
      const startedNew = { ...fresh.spent };
      const after = await load(keyedEnv(fresh.store));
      const newSpent = {
        pages: fresh.spent.pages - startedNew.pages,
        ms: fresh.spent.ms - startedNew.ms,
        statements: fresh.spent.statements - startedNew.statements,
      };
      assert.equal(before.kind, "answer", `${label} statements`);
      assert.equal(after.kind, "answer", `${label} keys`);
      measured[label] = { statements: oldSpent, keys: newSpent };
      assert.ok(
        newSpent.pages * 10 < oldSpent.pages,
        `${label}: keys ${newSpent.pages} pages, statements ${oldSpent.pages}`,
      );
      return { before: numbers(before.rollup), after: after.rollup };
    };

    const weights = await read("weights_7d", (env, q) =>
      loadChainEventRollup(env as never, CHAIN_WEIGHTS_ROLLUP, {
        windowDays: WEEK_DAYS,
        now,
        query: q,
      }),
    );
    const was = weights.before as {
      rows: never[];
      networkDistinct: unknown;
      subnetCount: unknown;
    };
    const is = weights.after as {
      rows: never[];
      networkDistinct: unknown;
      subnetCount: unknown;
    };
    assert.deepEqual(byKey(is.rows), byKey(was.rows));
    assert.deepEqual(is.networkDistinct, was.networkDistinct);
    assert.equal(is.subnetCount, was.subnetCount);
    assert.equal(is.rows.length, 128);

    const setters = await read("weight_setters_7d", (env, q) =>
      loadChainEventIdentityRollup(env as never, CHAIN_WEIGHTS_ROLLUP, {
        windowDays: WEEK_DAYS,
        now,
        limit: 1000,
        query: q,
      }),
    );
    const wasSetters = setters.before as { rows: never[]; totals: unknown };
    const isSetters = setters.after as { rows: never[]; totals: unknown };
    assert.deepEqual(isSetters.totals, wasSetters.totals);
    // The page is the 1000 most active of ~32,000 pairs, whose ties the
    // statement leaves to the planner: the counts must agree, rank for rank.
    assert.deepEqual(
      isSetters.rows.map((row: Record<string, unknown>) =>
        Number(row.weight_sets),
      ),
      wasSetters.rows.map((row: Record<string, unknown>) =>
        Number(row.weight_sets),
      ),
    );

    await plan("keys", fresh.spent.costliest.sql, fresh.spent.costliest.params);
    await plan(
      "statements",
      old.spent.costliest.sql,
      old.spent.costliest.params,
    );
  });
});
