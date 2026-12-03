// The account feeds read the chain core once (src/indexed-account-feeds.ts),
// on TimescaleDB itself, over a compressed account index.
//
// The feeds ask the core first for a complete answer, and when it declines
// they fall back, past the archive, to the core again for a labelled one. That
// second ask repeated the whole read: an aggregate past its 50,000-row bound
// (a busy subnet's 30-day event summary, a busy validator's nominators) read
// and rendered 50,001 rows twice before answering 503 history_unavailable
// (6.6 to 9.9 s and 3.6 to 5.2 s live, 2026-12-03), and every short page of
// an account whose history reaches below the core's floor read its rows twice
// before answering them labelled.
//
// A synthetic account index shaped like finney's (10 account events a block:
// 5 fee withdrawals, 2 stakes on subnet 0, 2 stakes on one of 16 others and
// a transfer) over 8 chunks of 5,040 blocks (a tenth of the fleet's chunk),
// all but the newest compressed, with migration 0068's keys kept. Then each
// feed is read through the feeds' entry point, every statement explained,
// against the old shape (the core's complete ask, then its labelled one):
//
// - subnet 0's 30-day aggregate, past the bound: one core read, not two, and
//   still the 503 it was;
// - a sparse account's page reaching below the floor: one core read, and the
//   same rows, labelled.
//
// The run prints one `account-feed-core-read-once:` line with the pages and
// milliseconds each way.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadChainCoreAccountFeed } from "../src/chain-core-account-feed.ts";
import { currentChainCoreWindowAnswerGeneration } from "../src/chain-core-window.ts";
import type { AccountFeedSelector } from "../src/history-account-feed.ts";
import { mergeAccountFeedPage } from "../src/history-account-feed.ts";
import {
  loadIndexedAccountFeedAggregate,
  loadIndexedAccountFeedPage,
} from "../src/indexed-account-feeds.ts";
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
/** Ids: signers 1-1,500, validators 2,001-2,300, recipients 3,001-8,000,
 * and one sparse account with three events in the whole window. */
const SPARSE = 9001;
const SPARSE_BLOCKS = [BASE + 700, BASE + BLOCKS / 2, BASE + BLOCKS - 300];
const ACCOUNTS = 9001;
const blockMs = (offset: number) => (T0 + offset * STEP_S) * 1000;
const ss58 = (id: number) =>
  "5" + String(id).padStart(47, "A").replace(/0/g, "z");
const measured: Record<string, unknown> = {};

function batch(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  return `
    INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
      coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
    SELECT 'finney', b, i, i,
      CASE WHEN i < 5 THEN ${KIND.Withdraw} WHEN i IN (5, 7) THEN ${KIND.StakeAdded}
        WHEN i IN (6, 8) THEN ${KIND.StakeRemoved} ELSE ${KIND.Transfer} END,
      CASE WHEN i = 9 THEN 3001 + ${h("r")} % 5000
        WHEN i = 0 AND b IN (${SPARSE_BLOCKS.join(", ")}) THEN ${SPARSE}
        ELSE 1 + ${h("c")} % 1500 END,
      CASE WHEN i BETWEEN 5 AND 8 THEN 2001 + ${h("v")} % 300 WHEN i = 9 THEN 1 + ${h("s")} % 1500 END,
      CASE WHEN i IN (5, 6) THEN 0 WHEN i IN (7, 8) THEN 1 + ${h("u")} % 16 END, NULL,
      500000000 * (1 + ${h("a")} % 4), CASE WHEN i BETWEEN 5 AND 8 THEN 1000000000 END
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${PER_BLOCK - 1}) i
    ORDER BY b, i
    ON CONFLICT DO NOTHING`;
}

type Plan = { pages: number; ms: number };

async function explain(sql: string, params: unknown[]): Promise<Plan> {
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

/** The feeds' env on this database, each statement explained as it runs:
 * the native deployment, with the core bound and no archive. */
function explainedEnv() {
  const sent: { text: string; plan: Plan }[] = [];
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: {
      tables: ["account_event_rows"],
      store: {
        query: async (text: string, values: unknown[] = []) => {
          sent.push({ text, plan: await explain(text, values) });
          return (await client.query(toPositionalPlaceholders(text), values))
            .rows;
        },
      },
    },
  };
  const spent = () => ({
    pages: sent.reduce((sum, one) => sum + one.plan.pages, 0),
    ms: Math.round(sent.reduce((sum, one) => sum + one.plan.ms, 0)),
    row_reads: sent.filter(({ text }) =>
      text.includes("FROM chain.account_events e"),
    ).length,
  });
  return { env, spent };
}

const count = async (rows: AsyncGenerator<unknown>) => {
  let n = 0;
  for await (const _row of rows) n += 1;
  return n;
};

describe("the account feeds read the chain core once", () => {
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
      FROM generate_series(${BASE}, ${BASE + BLOCKS - 1}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    for (let at = 0; at < BLOCKS; at += 504)
      await client.query(batch(BASE + at, 504));
    await client.query(`
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.account_events') c ORDER BY 1 LIMIT ${CHUNKS - 1}) s`);
    await client.query("ANALYZE");
  });

  after(async () => {
    console.log(`account-feed-core-read-once: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("an aggregate past its bound is read once before it answers history_unavailable", async () => {
    // Subnet 0's events over the newest 30,000 blocks: 2 a block, 60,000.
    const selectors: AccountFeedSelector[] = [
      {
        side: "all",
        account: "*",
        netuid: 0,
        observedStart: blockMs(BLOCKS - 30_000),
      },
    ];
    // The old shape: the core asked for a complete answer, then (no archive,
    // no segments) for a labelled one, each a whole read.
    const old = explainedEnv();
    for (const complete of [true, false])
      assert.equal(
        await loadChainCoreAccountFeed(
          old.env,
          selectors,
          "mainnet",
          true,
          (streams) => count(streams[0]!),
          undefined,
          complete,
        ),
        undefined,
      );
    const fresh = explainedEnv();
    await assert.rejects(
      loadIndexedAccountFeedAggregate(fresh.env, selectors, (rows) =>
        count(rows),
      ),
      RetainedHistoryUnavailableError,
    );
    const [before, after] = [old.spent(), fresh.spent()];
    measured.aggregate_past_bound = { before, after };
    assert.equal(before.row_reads, 2);
    assert.equal(after.row_reads, 1, "the core's rows were read again");
    assert.ok(
      after.pages * 3 < before.pages * 2,
      `after ${after.pages} pages, before ${before.pages}`,
    );
  });

  it("a short page reaching below the floor is read once and answered labelled", async () => {
    const selectors: AccountFeedSelector[] = (
      ["hotkey", "coldkey"] as const
    ).map((side) => ({ side, account: ss58(SPARSE) }));
    const old = explainedEnv();
    const page = (streams: Parameters<typeof mergeAccountFeedPage>[0]) =>
      mergeAccountFeedPage(streams, 50, 0);
    assert.equal(
      await loadChainCoreAccountFeed(
        old.env,
        selectors,
        "mainnet",
        false,
        page,
        50,
        true,
      ),
      undefined,
    );
    const expected = await loadChainCoreAccountFeed(
      old.env,
      selectors,
      "mainnet",
      false,
      page,
      50,
    );
    const fresh = explainedEnv();
    const labelled = currentChainCoreWindowAnswerGeneration();
    const rows = await loadIndexedAccountFeedPage(fresh.env, selectors, 50);
    assert.equal(currentChainCoreWindowAnswerGeneration(), labelled + 1);
    assert.deepEqual(rows, expected);
    assert.deepEqual(
      rows!.map((row) => row.block_number),
      [...SPARSE_BLOCKS].reverse(),
    );
    const [before, after] = [old.spent(), fresh.spent()];
    measured.short_page_below_floor = { before, after };
    // Each a read per side: the old shape read both sides twice.
    assert.equal(after.row_reads * 2, before.row_reads);
    assert.ok(
      after.pages * 3 < before.pages * 2,
      `after ${after.pages} pages, before ${before.pages}`,
    );
  });
});
