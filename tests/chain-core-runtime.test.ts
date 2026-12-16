import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, test } from "vitest";
import {
  CHAIN_CORE_RUNTIME_TRANSITIONS_SQL,
  loadChainCoreRuntimeHistory,
} from "../src/chain-core-runtime.ts";
import { chainCoreLakeTable } from "../src/chain-core-projection.ts";
import { loadRuntimeVersionHistoryColdTier } from "../src/runtime-versions-cold-tier.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

// 100,000 blocks 12 s apart from genesis, on six runtimes. Two upgrades sit on
// adjacent blocks and the last lands on the newest block, the two places a
// bisection most easily drops one.
const COUNT = 100_000;
const UPGRADES: ReadonlyArray<readonly [number, number]> = [
  [0, 101],
  [12_345, 102],
  [12_346, 103],
  [70_000, 110],
  [70_001, 111],
  [COUNT - 1, 120],
];
const GENESIS_MS = Date.UTC(2023, 2, 20);
// Two well-formed SS58 strings (chain.accounts checks the alphabet and length).
const AUTHOR_A = "5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const AUTHOR_B = "5BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

let db: PGlite;
const statements: string[] = [];
const store = {
  query: async <Row>(text: string, values: unknown[] = []) => {
    statements.push(text);
    return (await db.query(toPositionalPlaceholders(text), values))
      .rows as Row[];
  },
};
const env = { NATIVE_CHAIN_READ_STORE: { tables: [], store } };

async function cover(from: number | null, through = COUNT - 1) {
  await db.exec("DELETE FROM chain.coverage");
  if (from !== null)
    await db.exec(
      `INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
       VALUES ('finney', 'blocks', ${from}, ${through})`,
    );
}

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0067_chain_core_block_headers.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      ),
    );
  const spec = UPGRADES.map(
    ([block, version]) => `WHEN g >= ${block} THEN ${version}`,
  )
    .reverse()
    .join(" ");
  await db.exec(`
    SELECT chain.ensure_partitions('finney', 0, ${COUNT});
    INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
    VALUES (decode(lpad('a1', 64, '0'), 'hex'), '5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'finney', 0),
           (decode(lpad('b2', 64, '0'), 'hex'), '5BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', 'finney', 0);
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
      produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
    SELECT 'finney', g, decode(lpad(to_hex(g), 64, '0'), 'hex'),
      CASE ${spec} END, to_timestamp((${GENESIS_MS} + g * 12000) / 1000.0), 1, 0, 0, 0, now()
    FROM generate_series(0, ${COUNT - 1}) g;`);
}, 120_000);

afterAll(async () => {
  await db.close();
});

describe("the runtime timeline from the chain core", () => {
  test("every upgrade over the covered range, at its own block and time", async () => {
    await cover(0);
    const history = await loadChainCoreRuntimeHistory(env);
    assert.ok(history);
    assert.deepEqual(
      history.transitions.map((t) => [t.block_number, t.spec_version]),
      UPGRADES,
    );
    assert.equal(
      history.transitions[1]!.observed_at,
      new Date(GENESIS_MS + 12_345 * 12000).toISOString(),
    );
    assert.equal(history.transition_count, UPGRADES.length);
    assert.equal(history.current_spec_version, 120);
    assert.equal(history.coverage_from_block, 0);
    assert.equal(history.coverage_from_at, null);
    assert.equal(history.transitions[0]!.observed_at, null);
    assert.equal(history.coverage_complete, true);
    assert.deepEqual(history.coverage_gaps, []);
  });

  test("a certified run can have a long stretch followed by skipped spec versions", async () => {
    const transitions = [
      { block_number: 0, spec_version: 101, observed_at: GENESIS_MS },
      { block_number: 806_974, spec_version: 127, observed_at: GENESIS_MS },
      { block_number: 1_404_225, spec_version: 133, observed_at: GENESIS_MS },
    ];
    const history = await loadChainCoreRuntimeHistory({
      NATIVE_CHAIN_READ_STORE: {
        store: { query: async () => transitions },
      },
    });
    assert.ok(history);
    assert.equal(history.coverage_complete, true);
    assert.deepEqual(history.coverage_gaps, []);
    assert.equal(history.transition_count, transitions.length);
  });

  test("a bisection, not a scan: the statement probes by primary key", async () => {
    await cover(0);
    statements.length = 0;
    const plan = await db.query<{ "QUERY PLAN": string }>(
      `EXPLAIN ${toPositionalPlaceholders(CHAIN_CORE_RUNTIME_TRANSITIONS_SQL)}`,
      ["finney"],
    );
    const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
    assert.doesNotMatch(text, /Seq Scan on blocks/);
  });

  test("a range that starts after genesis is not complete, and starts where the run does", async () => {
    await cover(20_000, 80_000);
    const history = await loadChainCoreRuntimeHistory(env);
    assert.ok(history);
    assert.deepEqual(
      history.transitions.map((t) => [t.block_number, t.spec_version]),
      [
        [20_000, 103],
        [70_000, 110],
        [70_001, 111],
      ],
    );
    assert.equal(history.coverage_from_block, 20_000);
    assert.equal(history.coverage_complete, false);
    assert.equal(history.current_spec_version, 111);
  });

  test("one runtime over the whole range is one entry", async () => {
    await cover(13_000, 60_000);
    const history = await loadChainCoreRuntimeHistory(env);
    assert.deepEqual(
      history?.transitions.map((t) => [t.block_number, t.spec_version]),
      [[13_000, 103]],
    );
  });

  test("no blocks run, or no core, declines to the source the route had", async () => {
    await cover(null);
    assert.equal(await loadChainCoreRuntimeHistory(env), null);
    assert.equal(await loadChainCoreRuntimeHistory({}), null);
    const failing = {
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async () => {
            throw new Error("statement timeout");
          },
        },
      },
    };
    assert.equal(await loadChainCoreRuntimeHistory(failing), null);
  });

  test("the shared reader the REST route, MCP and GraphQL use reads the core first", async () => {
    await cover(0);
    const history = await loadRuntimeVersionHistoryColdTier(env as never);
    assert.equal(history?.transition_count, UPGRADES.length);
  });
});

describe("the blocks relation the summary lane reads", () => {
  test("carries each block's author and parent hash from its header", async () => {
    await db.exec(`
      UPDATE chain.blocks SET author = (SELECT account FROM chain.accounts WHERE ss58 = '5AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
        parent_hash = decode(lpad(to_hex(block_number - 1), 64, '0'), 'hex')
      WHERE network_id = 'finney' AND block_number IN (99998, 99999);
      UPDATE chain.blocks SET author = (SELECT account FROM chain.accounts WHERE ss58 = '5BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB')
      WHERE network_id = 'finney' AND block_number = 99997;`);
    const rows = await store.query<{
      block_number: number | string;
      author: string | null;
      parent_hash: string | null;
    }>(
      `SELECT block_number, author, parent_hash FROM ${chainCoreLakeTable("blocks", "mainnet", 99_996)} t ` +
        "ORDER BY block_number DESC",
    );
    assert.deepEqual(
      rows.map((row) => [Number(row.block_number), row.author]),
      [
        [99_999, AUTHOR_A],
        [99_998, AUTHOR_A],
        [99_997, AUTHOR_B],
        [99_996, null],
      ],
    );
    assert.equal(
      rows[0]!.parent_hash,
      `0x${(99_998).toString(16).padStart(64, "0")}`,
    );
    // A block whose header the repair has not reached has neither.
    assert.equal(rows[3]!.parent_hash, null);
  });
});
