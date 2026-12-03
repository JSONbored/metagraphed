// An account's counterparties on TimescaleDB itself: the card from the
// account's transfer spans (src/chain-core-counterparties.ts, migrations 0105
// and 0111) against the account feed's newest 5,000 Transfer rows it folded
// before (9.9 s on 2026-12-03, and 17.3 s over 165 core statements for an
// account of 20 counterparties), in the engine the fleet runs.
//
// A synthetic account index shaped like finney's (14 account events a block:
// fee withdrawals, stakes onto 300 validators, transfers between 1,500
// signers) over 8 chunks of 5,040 blocks (a tenth of the fleet's chunk), all
// but the newest compressed as chain.compress_covered_chunks would, with
// migrations 0068's keys and 0105's spans kept by their triggers. Two
// accounts under test:
//
// - a staker that stakes every block and trades with 20 counterparties every
//   8th, so its 5,000th transfer is near the window's floor: the feed opened
//   every one of its spans, the spans read its 41 spans' rows and one span's
//   blocks;
// - an exchange that receives 3 transfers a block from 1,500 signers, so its
//   5,000 are its newest 1,667 blocks: both reads stay near the head.
//
// The run prints one `chain-core-counterparties:` line with what it measured,
// and the new reads' plans.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadAccountCounterpartiesKeyed } from "../src/chain-core-counterparties.ts";
import { loadIndexedAccountFeedPage } from "../src/indexed-account-feeds.ts";
import {
  buildCounterparties,
  COUNTERPARTIES_SCAN_CAP,
} from "../src/counterparties.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { migrationBatches } from "./helpers/migration-sql.ts";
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
const KIND = { Withdraw: 1, StakeAdded: 2, Transfer: 3 } as const;
/** Ids: signers 1-1,500, validators 2,001-2,300, the staker 3,001, the
 * exchange 3,002, the staker's counterparties 3,101-3,120. */
const VALIDATOR = 2001;
const STAKER = 3001;
const EXCHANGE = 3002;
const PEER = 3101;
const ACCOUNTS = 3120;
const RAO = 1_000_000_000;
const ss58 = (id: number) =>
  "5" + String(id).padStart(47, "A").replace(/0/g, "z");
const measured: Record<string, unknown> = {};

/** One insert of `count` blocks from `first`, a block's rows together. */
function batch(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  return `
    INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
      coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
    SELECT 'finney', b, i, i,
      CASE WHEN i < 4 THEN ${KIND.Withdraw} WHEN i < 7 OR i = 9 THEN ${KIND.StakeAdded}
        ELSE ${KIND.Transfer} END,
      CASE WHEN i = 9 THEN ${STAKER}
        WHEN i = 10 THEN CASE WHEN b % 16 = 0 THEN ${PEER} + (b / 8) % 20 ELSE ${STAKER} END
        WHEN i > 10 THEN ${EXCHANGE}
        ELSE 1 + ${h("c")} % 1500 END,
      CASE WHEN i BETWEEN 4 AND 6 OR i = 9 THEN ${VALIDATOR} + ${h("v")} % 300
        WHEN i BETWEEN 7 AND 8 OR i > 10 THEN 1 + ${h("s")} % 1500
        WHEN i = 10 THEN CASE WHEN b % 16 = 0 THEN ${STAKER} ELSE ${PEER} + (b / 8) % 20 END END,
      CASE WHEN i BETWEEN 4 AND 6 OR i = 9 THEN ${h("u")} % 16 END, NULL,
      CASE WHEN i < 7 OR i = 9 THEN 1000000 + i ELSE ${RAO}::bigint * (1 + (b + i) % 7) END, NULL
    FROM generate_series(${first}, ${first + count - 1}) b,
      generate_series(0, 13) i
    WHERE i <> 10 OR b % 8 = 0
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
    console.log(`chain-core-counterparties-plan ${name}: ${row["QUERY PLAN"]}`);
}

/** A store that measures every statement it is sent, then answers it. */
function measuring() {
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
  const cost = () => ({
    pages: sent.reduce((sum, one) => sum + one.plan.pages, 0),
    ms: sent.reduce((sum, one) => sum + one.plan.ms, 0),
    statements: sent.length,
  });
  return { env, sent, cost };
}

/** The account's card through the feed's rows (before) and its spans
 * (after): the same card, and what each cost. */
async function bothReads(account: number) {
  const address = ss58(account);
  const old = measuring();
  const rows = await loadIndexedAccountFeedPage(
    old.env,
    (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: address,
      kind: "Transfer",
    })),
    COUNTERPARTIES_SCAN_CAP,
  );
  assert.equal(rows?.length, COUNTERPARTIES_SCAN_CAP);
  const expected = buildCounterparties(rows, address, { limit: 20 });
  const keyed = measuring();
  const card = await loadAccountCounterpartiesKeyed(keyed.env, address, 20);
  assert.deepEqual(card, expected);
  return { card: card!, before: old.cost(), after: keyed.cost(), keyed };
}

describe("an account's counterparties on TimescaleDB", () => {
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
      // Before any row, so their triggers keep the keys and the spans, and no
      // fill is pending.
      "0068_chain_core_account_keys.sql",
      "0105_chain_core_transfer_pairs.sql",
      "0111_chain_core_transfer_pair_account_keys.sql",
    ])
      for (const part of migrationBatches(migration(name)))
        await client.query(part);
    await client.query(
      `SELECT set_chunk_time_interval('chain.account_events', ${CHUNK})`,
    );
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'), 'finney', ${BASE}
      FROM generate_series(1, ${ACCOUNTS}) g;
      INSERT INTO chain.event_kinds (kind, pallet, name) OVERRIDING SYSTEM VALUE VALUES
        (${KIND.Withdraw}, 'Balances', 'Withdraw'), (${KIND.StakeAdded}, 'SubtensorModule', 'StakeAdded'),
        (${KIND.Transfer}, 'Balances', 'Transfer');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), 1, 14, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS - 1}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    for (let at = 0; at < BLOCKS; at += 504)
      await client.query(batch(BASE + at, 504));
    await client.query(`
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.account_events') c ORDER BY 1 LIMIT ${CHUNKS - 1}) s`);
    // Autovacuum's work on the fleet: the spans' visibility map set, so an
    // index-only read of them is one.
    await client.query("VACUUM ANALYZE chain.transfer_pair_spans");
    await client.query("ANALYZE");
    const { rows } = await client.query<{ keyed: boolean; paired: boolean }>(
      "SELECT NOT EXISTS (SELECT FROM chain.account_event_fill WHERE pending_through >= first_block) AS keyed, " +
        "NOT EXISTS (SELECT FROM chain.transfer_pair_fill WHERE pending_through >= first_block) AS paired",
    );
    assert.deepEqual(rows[0], { keyed: true, paired: true });
  });

  after(async () => {
    console.log(`chain-core-counterparties: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("a staker's card, its 5,000th transfer near the floor, from its spans in a fraction of the pages", async () => {
    const { card, before, after, keyed } = await bothReads(STAKER);
    assert.equal(card.counterparty_count, 20);
    assert.equal(card.scan_capped, true);
    measured.staker = { before, after };
    for (const [i, one] of keyed.sent.entries())
      await printPlan(`staker-${i + 1}`, one.text, one.values);
    assert.ok(after.statements <= 3, `${after.statements} statements`);
    assert.ok(
      after.pages * 10 < before.pages,
      `after ${after.pages} pages, before ${before.pages}`,
    );
  });

  it("an exchange's card, its 5,000 transfers at the head, at about the rows' cost", async () => {
    const { card, before, after } = await bothReads(EXCHANGE);
    assert.ok(card.counterparty_count > 1000, `${card.counterparty_count}`);
    measured.exchange = { before, after };
    assert.ok(
      after.pages <= before.pages * 1.5,
      `after ${after.pages} pages, before ${before.pages}`,
    );
  });
});
