// An account's Root claims on TimescaleDB itself: the root-claim surface's
// claims read (src/chain-core-basket-claims.ts) against the statement it sent
// before, which walked the compressed window (GET /api/v1/accounts/{ss58}/
// root-claim took 7.8 s on 2026-12-03), in the engine the fleet runs.
//
// A synthetic account index shaped like finney's (10 account events a block:
// fees, stakes onto 300 validators, a transfer) plus 5 BasketClaimed events a
// block from 1,500 other coldkeys, so a claim kind is in every batch and its
// Bloom filter prunes nothing. The account under test claims once an epoch
// (360 blocks) and has dust skipped every 1,000th block, with a stake every
// block on the side. 8 chunks of 5,040 blocks (a tenth of the fleet's chunk),
// all but the newest compressed as chain.compress_covered_chunks would, with
// migrations 0068's keys and 0093's rollup kept by their triggers. Then the
// card's page of 100 through both reads: the same rows, from a fraction of
// the pages.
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
/** Ids: signers 1-1,500, validators 2,001-2,300, the account 3,001. */
const VALIDATOR = 2001;
const CLAIMER = 3001;
const ACCOUNTS = 3001;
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
        WHEN i = 16 THEN ${KIND.BasketClaimed} ELSE ${KIND.BasketClaimDustSkipped} END,
      CASE WHEN i >= 15 THEN ${CLAIMER} ELSE 1 + ${h("c")} % 1500 END,
      CASE WHEN i BETWEEN 5 AND 7 OR i BETWEEN 10 AND 16 THEN ${VALIDATOR} + ${h("v")} % 300 END,
      CASE WHEN i >= 5 THEN ${h("u")} % 16 END, NULL,
      1000000 + i, NULL
    FROM generate_series(${first}, ${first + count - 1}) b,
      generate_series(0, 17) i
    WHERE i < 16 OR (i = 16 AND b % 360 = 0) OR (i = 17 AND b % 1000 = 7)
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

  it("reads the card's 100 claims from their keys, a fraction of the window's pages", async () => {
    const list = ROOT_CLAIM_BASKET_EVENT_KINDS.map((k) => `'${k}'`).join(",");
    const old = CHAIN_CORE_DETAIL.accountKindEvents(COLUMNS, list);
    const params = ["finney", ss58(CLAIMER), ss58(CLAIMER), 100];
    const expected = (await client.query(toPositionalPlaceholders(old), params))
      .rows;
    const oldPlan = await explain(old, params);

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
      ss58(CLAIMER),
      ROOT_CLAIM_BASKET_EVENT_KINDS,
      100,
    );
    assert.deepEqual(rows, expected);
    assert.equal(expected.length, 100);
    // Dust and claims both, on the coldkey side.
    assert.deepEqual(
      [...new Set(expected.map((row) => row.event_kind))].sort(),
      ["BasketClaimDustSkipped", "BasketClaimed"],
    );
    assert.ok(
      sent.every(({ text }) => !text.includes("chain.account_event_rows")),
    );
    const fresh = {
      pages: sent.reduce((sum, one) => sum + one.plan.pages, 0),
      ms: sent.reduce((sum, one) => sum + one.plan.ms, 0),
      statements: sent.length,
    };
    measured.claims = {
      rows: expected.length,
      before: { pages: oldPlan.pages, ms: oldPlan.ms },
      after: fresh,
    };
    for (const [i, one] of sent.entries())
      await printPlan(`statement-${i + 1}`, one.text, one.values);
    assert.ok(
      fresh.pages * 4 < oldPlan.pages,
      `after ${fresh.pages} pages, before ${oldPlan.pages}`,
    );
  });

  it("a claimer among 1,500 reads its own claim days, not the window", async () => {
    const list = ROOT_CLAIM_BASKET_EVENT_KINDS.map((k) => `'${k}'`).join(",");
    const old = CHAIN_CORE_DETAIL.accountKindEvents(COLUMNS, list);
    const signer = ss58(1);
    const params = ["finney", signer, signer, 100];
    const oldPlan = await explain(old, params);
    const sent: Plan[] = [];
    const env = {
      NATIVE_CHAIN_READ_STORE: {
        store: {
          query: async (text: string, values: unknown[] = []) => {
            sent.push(await explain(text, values));
            return (await client.query(toPositionalPlaceholders(text), values))
              .rows;
          },
        },
      },
    };
    const expected = (await client.query(toPositionalPlaceholders(old), params))
      .rows;
    assert.ok(expected.length >= 50, `${expected.length} claims`);
    assert.deepEqual(
      await loadAccountBasketClaimEventsHotTier(
        env,
        signer,
        ROOT_CLAIM_BASKET_EVENT_KINDS,
        100,
      ),
      expected,
    );
    const pages = sent.reduce((sum, one) => sum + one.pages, 0);
    measured.busy_claimer = {
      rows: expected.length,
      before: { pages: oldPlan.pages, ms: oldPlan.ms },
      after: {
        pages,
        ms: sent.reduce((sum, one) => sum + one.ms, 0),
        statements: sent.length,
      },
    };
    assert.ok(
      pages * 2 < oldPlan.pages,
      `after ${pages}, before ${oldPlan.pages}`,
    );
  });
});
