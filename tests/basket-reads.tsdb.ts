// The basket history's reads (#12020) on TimescaleDB itself: every statement
// the custom-window history, the shared benchmark and the backfill report
// send, run through createPgMarketStore against a synthetic store shaped like
// mainnet's, each explained as it runs.
//
// The store: 200 funds sampled hourly (every 300 blocks) over 2,000 sample
// blocks, about 300,000 rows of market.basket_samples, the table the fund count times
// the sample count grows without bound. A capture-wide hole (four samples
// missed), one fund with its own hole, one revived mid-history, and funds
// born at ten different blocks, so every read has something to find. Then
// each read's plan: no statement may read basket_samples by a sequential
// scan, the shape that turns a read of one fund (or of two blocks) into a
// read of the whole table as the store grows. Each answer is checked against
// the fixture, and the run prints one `basket-reads:` line with what each
// read cost.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { createPgMarketStore, type MarketDatabase } from "../src/pg-market.ts";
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

const FUNDS = 200;
const SAMPLES = 2000;
const SPACING = 300;
const BASE = 9_000_000;
const END = BASE + (SAMPLES - 1) * SPACING;
/** The capture-wide hole: samples 1,000 to 1,003 missed. */
const HOLE = [1000, 1003] as const;
/** Fund 1's own hole: samples 500 to 509. */
const OWN_HOLE = [500, 509] as const;
/** Fund 2 revives at sample 1,500. */
const REVIVAL = 1500;
/** A statement this store answers well inside, on CI's fixture. */
const STATEMENT_MS = 2000;

const hex = (fund: number) => fund.toString(16).padStart(64, "0");
const measured: Record<string, unknown> = {};

type Explained = {
  text: string;
  ms: number;
  pages: number;
  seqScans: string[];
};

/** Every relation a plan reads by a sequential scan. */
function seqScans(node: Record<string, unknown>, into: string[] = []) {
  if (node["Node Type"] === "Seq Scan")
    into.push(String(node["Relation Name"]));
  for (const child of (node.Plans as Record<string, unknown>[]) ?? [])
    seqScans(child, into);
  return into;
}

/** A MarketDatabase over the fixture whose every read is explained first. */
function explainedDatabase() {
  const sent: Explained[] = [];
  const database: MarketDatabase = {
    transaction: () => {
      throw new Error("the reads under test write nothing");
    },
    read: {
      async query<T>(text: string, values: unknown[] = []) {
        const sql = toPositionalPlaceholders(text);
        const { rows: plans } = await client.query<{ "QUERY PLAN": unknown }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
          values,
        );
        const [plan] = plans[0]!["QUERY PLAN"] as {
          Plan: Record<string, unknown>;
          "Execution Time": number;
        }[];
        sent.push({
          text,
          ms: plan!["Execution Time"],
          pages:
            Number(plan!.Plan["Shared Hit Blocks"] ?? 0) +
            Number(plan!.Plan["Shared Read Blocks"] ?? 0),
          seqScans: seqScans(plan!.Plan),
        });
        return (await client.query(sql, values)).rows as T[];
      },
    },
  };
  return { database, sent };
}

/** Each statement's plan held to the rule, and its cost recorded. */
function judge(name: string, sent: Explained[]) {
  assert.ok(sent.length > 0, name);
  for (const one of sent) {
    assert.ok(
      !one.seqScans.includes("basket_samples"),
      `${name}: a sequential scan of basket_samples in\n${one.text}`,
    );
    assert.ok(one.ms < STATEMENT_MS, `${name}: ${one.ms} ms for\n${one.text}`);
  }
  measured[name] = {
    statements: sent.length,
    ms: Math.round(sent.reduce((sum, one) => sum + one.ms, 0) * 100) / 100,
    pages: sent.reduce((sum, one) => sum + one.pages, 0),
  };
}

describe("the basket history's reads on TimescaleDB", () => {
  before(async () => {
    await client.connect();
    // The suite's files share one database: each starts and ends with no
    // schema of its own.
    for (const schema of ["market", "state", "app"])
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.query("CREATE SCHEMA app");
    // The app table migration 0080 copies its pool half from.
    const table = migration("0022_closed_day_revisions.sql").match(
      /CREATE TABLE app\.subnet_snapshots \([\s\S]*?\n\);/,
    );
    assert.ok(table);
    await client.query(table[0]);
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0074_market.sql",
      "0078_market_economics.sql",
      "0080_market_pool_days.sql",
      "0081_market_registration_cost.sql",
      "0088_market_chain_params.sql",
      "0103_basket_holdings_subnet_index.sql",
      "0104_basket_capture_receipts.sql",
    ])
      await client.query(migration(name));
    await client.query("SET search_path TO pg_catalog, market, pg_temp");
    // Fund f is born at sample (f % 10) * 100; every fund misses the
    // capture-wide hole, fund 1 its own, and fund 2 is a new life from
    // REVIVAL on. Written a block's funds together, as the capture writes.
    await client.query(`
      INSERT INTO market.basket_samples (hotkey, block_number, observed_at,
        nav_tao, spot_nav_tao, shares, deposited_tao, redeemed_tao,
        holdings_count, display_price, stake_price, staker_twr, first_block,
        provisional, trading_frozen)
      SELECT decode(lpad(to_hex(f), 64, '0'), 'hex'), ${BASE} + k * ${SPACING},
        to_timestamp(1795000000 + k * 3600), 1000 + k, 1000 + k, 1000, 0, 0, 3,
        0.5 + k::numeric / 100000, 1 + k::numeric / 200000,
        1 + k::numeric / 200000,
        CASE WHEN f = 2 AND k >= ${REVIVAL} THEN ${BASE + REVIVAL * SPACING}
          ELSE ${BASE} + (f % 10) * 100 * ${SPACING} END,
        false, false
      FROM generate_series(0, ${SAMPLES - 1}) k, generate_series(1, ${FUNDS}) f
      WHERE k >= (f % 10) * 100
        AND k NOT BETWEEN ${HOLE[0]} AND ${HOLE[1]}
        AND NOT (f = 1 AND k BETWEEN ${OWN_HOLE[0]} AND ${OWN_HOLE[1]})
      ORDER BY k, f`);
    await client.query(`
      INSERT INTO market.chain_samples (block_number, block_hash, spec_version, observed_at)
      VALUES (${END}, decode('${"ab".repeat(32)}', 'hex'), 497,
        to_timestamp(1795000000 + ${(SAMPLES - 1) * 3600}))`);
    await client.query("ANALYZE market.basket_samples");
    await client.query("ANALYZE market.chain_samples");
    const { rows } = await client.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM market.basket_samples",
    );
    const count = Number(rows[0]!.n);
    measured.rows = count;
    // 20 funds at each of ten births, less the holes: 309,190 rows.
    assert.equal(count, 309_190);
  });

  after(async () => {
    console.log(`basket-reads: ${JSON.stringify(measured)}`);
    for (const schema of ["market", "state", "app"])
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  });

  it("reads one fund's span, lives, holes and custom window by its own key", async () => {
    const { database, sent } = explainedDatabase();
    const market = createPgMarketStore(database);
    const fund = await market.basketHistory(`0x${hex(1)}`, {
      start: BASE + 400 * SPACING + 100,
      end: BASE + 1500 * SPACING,
    });
    judge("history", sent);
    assert.equal(fund?.capture.finalized_block, String(END));
    assert.equal(fund?.points.at(-1)?.block_number, String(END));
    assert.equal(
      fund?.range?.start?.block_number,
      String(BASE + 400 * SPACING),
    );
    assert.equal(fund?.range?.end?.block_number, String(BASE + 1500 * SPACING));
    // Fund 1 is born at sample 100; its own hole and the capture-wide one.
    assert.equal(fund?.coverage?.lives.length, 1);
    assert.equal(
      fund?.coverage?.lives[0]?.first_sample_block,
      String(BASE + 100 * SPACING),
    );
    assert.deepEqual(
      fund?.coverage?.gaps.map((gap) => [gap.after_block, gap.before_block]),
      [
        [
          String(BASE + (HOLE[0] - 1) * SPACING),
          String(BASE + (HOLE[1] + 1) * SPACING),
        ],
        [
          String(BASE + (OWN_HOLE[0] - 1) * SPACING),
          String(BASE + (OWN_HOLE[1] + 1) * SPACING),
        ],
      ],
    );
    // The revived fund's two lives.
    const revived = await market.basketHistory(`0x${hex(2)}`);
    assert.deepEqual(
      revived?.coverage?.lives.map((life) => life.first_block),
      [String(BASE + 200 * SPACING), String(BASE + REVIVAL * SPACING)],
    );
  });

  it("reads a shared period's two blocks, not every fund's history", async () => {
    const { database, sent } = explainedDatabase();
    const market = createPgMarketStore(database);
    const month = await market.basketBenchmark({
      blockEnd: null,
      blockStart: null,
      windowBlocks: 216_000,
    });
    // 720 samples back from the newest; every fund born by then.
    const start = END - 216_000;
    assert.equal(month?.start_block, String(start));
    assert.equal(month?.rows.length, 2 * FUNDS);
    const custom = await market.basketBenchmark({
      blockEnd: BASE + 1002 * SPACING,
      blockStart: BASE + 150 * SPACING + 1,
      windowBlocks: null,
    });
    judge("benchmark", sent);
    // The end target falls in the capture-wide hole: the block before it.
    assert.equal(custom?.end_block, String(BASE + 999 * SPACING));
    assert.equal(custom?.start_block, String(BASE + 150 * SPACING));
    // The funds born by sample 150 (f % 10 <= 1) at the start, all at the end.
    assert.equal(custom?.rows.length, FUNDS / 5 + FUNDS);
  });

  it("walks the store's sampled blocks and each fund's first sample by index", async () => {
    const { database, sent } = explainedDatabase();
    const market = createPgMarketStore(database);
    const report = await market.basketCoverage();
    judge("coverage", sent);
    assert.deepEqual(report?.store, {
      first_sample_block: String(BASE),
      newest_sample_block: String(END),
      sample_block_count: SAMPLES - (HOLE[1] - HOLE[0] + 1),
      gap_count: 1,
      largest_gap_blocks: String((HOLE[1] - HOLE[0] + 2) * SPACING),
      first_sample_observed_at_ms: String(1_795_000_000_000),
    });
    assert.equal(report?.gaps.length, 1);
    assert.equal(report?.funds.length, FUNDS);
    // Oldest history first: the ten funds born at sample 0 (f % 10 = 0).
    assert.equal(report?.funds[0]?.first_sample_block, String(BASE));
    assert.equal(
      report?.funds.at(-1)?.first_sample_block,
      String(BASE + 900 * SPACING),
    );
  });
});
