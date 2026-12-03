// An account's Root claims on TimescaleDB itself: the root-claim surface's
// claims read (src/chain-core-basket-claims.ts) against the statement it sent
// before, which walked the compressed window (GET /api/v1/accounts/{ss58}/
// root-claim took 7.8 s on 2026-12-03), in the engine the fleet runs.
//
// A synthetic account index shaped like finney's (10 account events a block:
// fees, stakes onto 300 validators, a transfer) plus 5 BasketClaimed events a
// block from 1,500 other coldkeys, so a claim kind is in every batch and its
// Bloom filter prunes nothing. Three accounts under test: one that never
// claims and one that claims 9 times, each staking every 1,000th block, and one
// that claims once an epoch (360 blocks) from each of the 5 validators it
// stakes on, has dust skipped every 1,000th block and stakes every block. 8
// chunks of 5,040 blocks (a tenth of the fleet's chunk), all but the newest
// compressed as chain.compress_covered_chunks would, with migrations 0068's
// keys and 0093's rollup kept by their triggers.
//
// The statement before could not stop short of its page: an account with
// fewer claims than the card shows -- nearly every account -- walked the
// whole window. Through the keys such an account costs its own claims, from a
// fraction of the pages; an account whose claims fill the page in the newest
// blocks costs what those blocks hold, as before.
//
// The run prints one `chain-core-basket-claims:` line with what it measured,
// and the new reads' plans.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadAccountBasketClaimEventsHotTier } from "../src/chain-core-detail.ts";
import { CHAIN_CORE_DETAIL } from "../src/chain-core-read.ts";
import { ROOT_CLAIM_BASKET_EVENT_KINDS } from "../src/account-root-claim.ts";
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
const STEP_S = 12;
const T0 = 1_795_000_000;
const KIND = {
  Withdraw: 1,
  StakeAdded: 2,
  Transfer: 3,
  BasketClaimed: 4,
  BasketClaimDustSkipped: 5,
} as const;
/** Ids: signers 1-1,500, validators 2,001-2,300, the accounts 3,001-3,003. */
const VALIDATOR = 2001;
const CLAIMER = 3001;
const SPARSE = 3002;
const NEVER = 3003;
const ACCOUNTS = 3003;
const ss58 = (id: number) =>
  "5" + String(id).padStart(47, "A").replace(/0/g, "z");
const COLUMNS =
  "block_number, event_index, extrinsic_index, event_kind, hotkey, coldkey, " +
  "netuid, uid, amount_tao, alpha_amount, observed_at";
const measured: Record<string, unknown> = {};

/** One insert of `count` blocks from `first`, a block's rows together. */
function batch(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  return `
    INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
      coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
    SELECT 'finney', b, i, i,
      CASE WHEN i < 5 THEN ${KIND.Withdraw} WHEN i < 8 THEN ${KIND.StakeAdded}
        WHEN i < 10 THEN ${KIND.Transfer} WHEN i < 15 THEN ${KIND.BasketClaimed}
        WHEN i = 15 THEN ${KIND.StakeAdded}
        WHEN i BETWEEN 16 AND 20 THEN ${KIND.BasketClaimed}
        WHEN i = 21 THEN ${KIND.BasketClaimDustSkipped}
        WHEN i = 22 THEN ${KIND.BasketClaimed} ELSE ${KIND.StakeAdded} END,
      CASE WHEN i BETWEEN 15 AND 21 THEN ${CLAIMER} WHEN i = 22 OR i = 23 THEN ${SPARSE}
        WHEN i = 24 THEN ${NEVER} ELSE 1 + ${h("c")} % 1500 END,
      CASE WHEN i BETWEEN 5 AND 7 OR i BETWEEN 10 AND 20 OR i >= 22
        THEN ${VALIDATOR} + ${h("v")} % 300 END,
      CASE WHEN i >= 5 THEN ${h("u")} % 16 END, NULL,
      1000000 + i, NULL
    FROM generate_series(${first}, ${first + count - 1}) b,
      generate_series(0, 24) i
    WHERE i < 16 OR (i BETWEEN 16 AND 20 AND b % 360 = 0) OR (i = 21 AND b % 1000 = 7)
      OR (i = 22 AND b % 5000 = 11) OR (i >= 23 AND b % 1000 = 3)
    ORDER BY b, i
    ON CONFLICT DO NOTHING`;
}

type Plan = { pages: number; ms: number };

async function explain(sql: string, params: unknown[] = []): Promise<Plan> {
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

async function printPlan(name: string, sql: string, params: unknown[] = []) {
  const { rows } = await client.query<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(sql)}`,
    params,
  );
  for (const row of rows)
    console.log(`chain-core-basket-claims-plan ${name}: ${row["QUERY PLAN"]}`);
}

describe("an account's Root claims on TimescaleDB", () => {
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
      // Before any row, so their triggers keep the keys and the rollup, and
      // no fill is pending.
      "0068_chain_core_account_keys.sql",
      "0093_chain_core_account_rollups.sql",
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
        (${KIND.Transfer}, 'Balances', 'Transfer'), (${KIND.BasketClaimed}, 'SubtensorModule', 'BasketClaimed'),
        (${KIND.BasketClaimDustSkipped}, 'SubtensorModule', 'BasketClaimDustSkipped');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), 1, 18, 0, 0, now()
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
    const { rows } = await client.query<{ keyed: boolean; rolled: boolean }>(
      "SELECT NOT EXISTS (SELECT FROM chain.account_event_fill WHERE pending_through >= first_block) AS keyed, " +
        "NOT EXISTS (SELECT FROM chain.account_event_rollup_fill WHERE pending_through >= first_block) AS rolled",
    );
    assert.deepEqual(rows[0], { keyed: true, rolled: true });
  });

  after(async () => {
    console.log(`chain-core-basket-claims: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  /** The card's page for `account` through the statement before and through
   * the keys: the same rows, and what each read cost. */
  async function bothReads(account: number) {
    const list = ROOT_CLAIM_BASKET_EVENT_KINDS.map((k) => `'${k}'`).join(",");
    const old = CHAIN_CORE_DETAIL.accountKindEvents(COLUMNS, list);
    const params = ["finney", ss58(account), ss58(account), 100];
    const expected = (await client.query(toPositionalPlaceholders(old), params))
      .rows;
    const before = await explain(old, params);
    const sent: { text: string; values: unknown[]; plan: Plan }[] = [];
    const env = {
      NATIVE_CHAIN_READ_STORE: {
        store: {
          query: async (text: string, values: unknown[] = []) => {
            sent.push({ text, values, plan: await explain(text, values) });
            return (await client.query(toPositionalPlaceholders(text), values))
              .rows;
          },
        },
      },
    };
    const rows = await loadAccountBasketClaimEventsHotTier(
      env,
      ss58(account),
      ROOT_CLAIM_BASKET_EVENT_KINDS,
      100,
    );
    assert.deepEqual(rows, expected);
    assert.ok(
      sent.every(({ text }) => !text.includes("chain.account_event_rows")),
      "the window's statement was sent",
    );
    const after = {
      pages: sent.reduce((sum, one) => sum + one.plan.pages, 0),
      ms: sent.reduce((sum, one) => sum + one.plan.ms, 0),
      statements: sent.length,
    };
    return { expected, before, after, sent };
  }

  it("an account that never claimed answers from its rollup, not the window", async () => {
    const { expected, before, after } = await bothReads(NEVER);
    assert.equal(expected.length, 0);
    measured.never_claimed = { rows: 0, before, after };
    assert.equal(after.statements, 1);
    assert.ok(
      after.pages * 20 < before.pages,
      `after ${after.pages} pages, before ${before.pages}`,
    );
  });

  it("an account with a few claims reads their spans, not the window", async () => {
    const { expected, before, after, sent } = await bothReads(SPARSE);
    assert.equal(expected.length, 9);
    measured.sparse = { rows: expected.length, before, after };
    for (const [i, one] of sent.entries())
      await printPlan(`sparse-${i + 1}`, one.text, one.values);
    assert.ok(
      after.pages * 5 < before.pages,
      `after ${after.pages} pages, before ${before.pages}`,
    );
  });

  it("an epoch claimer's full page costs the blocks that hold it, as before", async () => {
    const { expected, before, after } = await bothReads(CLAIMER);
    assert.equal(expected.length, 100);
    // Dust and claims both, on the coldkey side.
    assert.deepEqual(
      [...new Set(expected.map((row) => row.event_kind))].sort(),
      ["BasketClaimDustSkipped", "BasketClaimed"],
    );
    measured.epoch_claimer = { rows: expected.length, before, after };
    assert.ok(
      after.pages <= before.pages * 1.25,
      `after ${after.pages} pages, before ${before.pages}`,
    );
  });

  it("a claimer among 1,500 reads the same rows, at about the window's cost", async () => {
    const { expected, before, after } = await bothReads(1);
    assert.ok(expected.length >= 50, `${expected.length} claims`);
    measured.busy_claimer = { rows: expected.length, before, after };
    assert.ok(
      after.pages <= before.pages * 1.25,
      `after ${after.pages} pages, before ${before.pages}`,
    );
  });
});
