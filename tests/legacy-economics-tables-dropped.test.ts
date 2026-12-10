import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, test } from "vitest";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";

// Migration 0131 drops the legacy economics tables and the Root basket
// receiver's, with their rows, once the typed tables reach back as far: a
// legacy table holding older history than its replacement refuses the whole
// file. Before the guard, the oracle's accepted prices fill the typed feeds
// that lack one.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0131_legacy_economics_tables_dropped.sql");
const DROPPED = [
  "alpha_assets",
  "chain_gamma",
  "gamma_deposits",
  "root_basket_capture_completions",
  "root_basket_capture_pages",
  "root_basket_captures",
  "root_basket_current",
  "root_basket_fund_snapshots",
  "root_basket_holdings",
  "root_basket_targets",
  "subnet_gamma",
  "subnet_services",
  "swap_balancer",
  "tao_usd_oracle",
];

const T = Date.parse("2026-10-01T00:00:00Z");
const at = (ms: number) => new Date(ms).toISOString();
// Key parameters as PGlite binds a bytea: bytes, never hex text.
const HOT = new Uint8Array(32).fill(0x22);
const COLD = new Uint8Array(32).fill(0x44);

let db: PGlite;
const present = async () =>
  (
    await db.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'app' ORDER BY 1",
    )
  ).rows.map((row) => row.name);
const functions = async () =>
  (
    await db.query<{ name: string }>(
      "SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace " +
        "WHERE n.nspname = 'app' AND p.proname LIKE 'root_basket%' ORDER BY 1",
    )
  ).rows.map((row) => row.name);
const accepted = async (fedAt: number) =>
  (
    await db.query<{ accepted: string | null }>(
      "SELECT accepted::text AS accepted FROM market.tao_usd_feeds WHERE fed_at = $1",
      [fedAt],
    )
  ).rows[0]?.accepted;
const apply = () =>
  db.transaction(async (tx) => {
    await tx.exec(drop);
  });

/** A pool sample at `block`, stamped with that block's time. */
const poolSample = (block: number, ms: number) =>
  db.query(
    "INSERT INTO market.pool_samples (netuid, block_number, observed_at) VALUES (1, $1, $2)",
    [block, at(ms)],
  );
/** A Root basket capture finalized at `block` (the v490 era). */
const basketCapture = (block: number) =>
  db.exec(
    "INSERT INTO app.root_basket_captures (content_sha256, capture_id, network, " +
      "network_genesis_hash, finalized_block_hash, finalized_block, runtime_spec_version, " +
      "runtime_api_version, decoder_version, metadata_sha256, started_at_ms, finished_at_ms, " +
      "expected_pages, expected_funds, index_status, index_completed_block, " +
      "bag_index_q64_bits, stake_index_q64_bits) VALUES " +
      `('0x${"aa".repeat(32)}', '00000000-0000-4000-8000-00000000000a', 'finney', ` +
      `'0x${"01".repeat(32)}', '0x${"0a".repeat(32)}', '${block}', 490, 3, ` +
      `'subtensor-v490-0abc1234-v1', '0x${"03".repeat(32)}', '0', '1', 1, 0, ` +
      "'not_published', NULL, '18446744073709551616', '18446744073709551616')",
  );
const basketSample = (block: number) =>
  db.query(
    "INSERT INTO market.basket_samples (hotkey, block_number, observed_at, nav_tao, " +
      "spot_nav_tao, shares, deposited_tao, redeemed_tao, holdings_count, trading_frozen) " +
      "VALUES ($1::bytea, $2, $3, 0, 0, 0, 0, 0, 0, false)",
    [HOT, block, at(T)],
  );

/** Every legacy table holding rows, each inside what its typed table holds. */
async function covered() {
  await poolSample(50, T);
  await db.query(
    "INSERT INTO state.gamma_network (valid_from, enabled) VALUES (50, true)",
  );
  await db.query(
    "INSERT INTO state.gamma_deposits (netuid, hotkey, valid_from, coldkey, balance) " +
      "VALUES (1, $1::bytea, 50, $2::bytea, 5)",
    [HOT, COLD],
  );
  await db.query(
    "INSERT INTO state.subnet_services (netuid, hotkey, valid_from, url) " +
      "VALUES (1, $1::bytea, 50, 'https://example.com')",
    [HOT],
  );
  await db.query(
    "INSERT INTO market.tao_usd_feeds (fed_at, feed) VALUES (100, 200)",
  );
  await basketSample(600);

  const later = T + 60_000;
  await db.exec(
    `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (true, ${later});
     INSERT INTO app.subnet_gamma (netuid, enabled, captured_at) VALUES (1, true, ${later});
     INSERT INTO app.swap_balancer (netuid, fee_rate, captured_at) VALUES (1, 33, ${later});
     INSERT INTO app.alpha_assets (netuid, burned, captured_at) VALUES (1, '7', ${later});
     INSERT INTO app.gamma_deposits (coldkey, hotkey, netuid, balance, captured_at)
       VALUES ('c', 'h', 1, '5', ${later});
     INSERT INTO app.subnet_services (netuid, hotkey, service_url, captured_at)
       VALUES (1, 'h', 'https://example.com', ${later});
     INSERT INTO app.tao_usd_oracle (block_number, price_raw, observed_at, captured_at)
       VALUES (100, '150', ${later}, ${later});`,
  );
  await basketCapture(700);
}

beforeEach(async () => {
  db = new PGlite();
  // The legacy tables as production holds them: 0047's gamma_events is
  // already gone (0094), and 0021 activates the Root basket triggers.
  for (const file of [
    "0020_root_basket.sql",
    "0021_root_basket_activate.sql",
    "0046_root_basket_v490.sql",
    "0047_gamma.sql",
    "0094_gamma_events_dropped.sql",
    "0048_tao_usd_oracle.sql",
    "0049_swap_liquidity.sql",
    // The typed replacements, and the chain core that dates a state range.
    "0057_chain_core.sql",
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0070_state_subnets_and_stake.sql",
    "0073_state_chain_census.sql",
    "0074_market.sql",
    "0078_market_economics.sql",
  ])
    await db.transaction(async (tx) => {
      await tx.exec(sql(file));
    });
});
afterEach(async () => {
  await db.close();
});

describe("migration 0131", () => {
  test("with every typed table reaching back as far, the legacy tables and their functions go, and nothing else", async () => {
    await covered();
    const before = await present();
    assert.ok(DROPPED.every((name) => before.includes(name)));
    assert.equal((await functions()).length, 7);
    await apply();
    assert.deepEqual(
      await present(),
      before.filter((name) => !DROPPED.includes(name)),
    );
    assert.deepEqual(await functions(), []);
  });

  test("the legacy oracle's accepted price fills a typed feed that lacks one", async () => {
    await covered();
    assert.equal(await accepted(100), null);
    await apply();
    assert.equal(await accepted(100), "150");
  });

  test("a folded accepted price is kept, and one above the feed is never copied", async () => {
    await db.exec(
      `INSERT INTO market.tao_usd_feeds (fed_at, feed, accepted) VALUES (100, 200, 120);
       INSERT INTO market.tao_usd_feeds (fed_at, feed) VALUES (110, 200);
       INSERT INTO app.tao_usd_oracle (block_number, price_raw, observed_at, captured_at)
         VALUES (100, '150', ${T}, ${T}), (110, '201', ${T}, ${T});`,
    );
    await apply();
    assert.equal(await accepted(100), "120");
    assert.equal(await accepted(110), null);
  });

  test("a pool-sample table older than the pool samples refuses the file, and nothing changes", async () => {
    await covered();
    await db.exec(
      `INSERT INTO app.subnet_gamma (netuid, enabled, captured_at) VALUES (2, true, ${T - 1})`,
    );
    const before = await present();
    await assert.rejects(
      apply(),
      new RegExp(
        `app\\.subnet_gamma reaches back to ${T - 1} ms and market\\.pool_samples only to ${T}`,
      ),
    );
    assert.deepEqual(await present(), before);
    assert.equal((await functions()).length, 7);
    // The copy rolled back with the rest.
    assert.equal(await accepted(100), null);
  });

  test("a state range is dated by the chain core's block before the pool samples", async () => {
    await covered();
    // The chain core says block 50 was produced a minute before the pool
    // sample there was stamped; a legacy row between the two is covered.
    await db.query(
      "INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, " +
        "produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at) " +
        "VALUES ('finney', 50, $1::bytea, 497, $2, 0, 0, 0, 0, $2)",
      [new Uint8Array(32).fill(0x05), at(T - 60_000)],
    );
    await db.exec(
      `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (false, ${T - 30_000})`,
    );
    await apply();
    assert.deepEqual(
      (await present()).filter((name) => DROPPED.includes(name)),
      [],
    );
  });

  test("a legacy table whose typed table holds nothing refuses the file", async () => {
    await db.exec(
      `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (true, ${T})`,
    );
    await assert.rejects(
      apply(),
      /app\.chain_gamma reaches back to \d+ ms and state\.gamma_network only to nothing dated/,
    );
    assert.ok((await present()).includes("chain_gamma"));
  });

  test("an oracle feed or a basket capture older than its typed table refuses the file", async () => {
    await covered();
    await db.exec(
      `INSERT INTO app.tao_usd_oracle (block_number, price_raw, observed_at, captured_at)
         VALUES (90, '150', ${T}, ${T})`,
    );
    await assert.rejects(
      apply(),
      /app\.tao_usd_oracle reaches back to 90 block and market\.tao_usd_feeds only to 100/,
    );
    await db.exec("DELETE FROM app.tao_usd_oracle WHERE block_number = 90");
    await db.exec(
      "DELETE FROM market.basket_samples; " +
        "INSERT INTO market.basket_samples (hotkey, block_number, observed_at, nav_tao, " +
        "spot_nav_tao, shares, deposited_tao, redeemed_tao, holdings_count, trading_frozen) " +
        `VALUES ('\\x${"22".repeat(32)}', 800, '${at(T)}', 0, 0, 0, 0, 0, 0, false)`,
    );
    await assert.rejects(
      apply(),
      /app\.root_basket_captures reaches back to 700 block and market\.basket_samples only to 800/,
    );
    assert.ok((await present()).includes("root_basket_captures"));
  });

  test("applying it again changes nothing", async () => {
    await covered();
    await apply();
    const after = await present();
    await apply();
    assert.deepEqual(await present(), after);
    assert.deepEqual(await functions(), []);
  });

  test("a dependent view refuses the whole file, and nothing is dropped", async () => {
    await db.exec(
      "CREATE VIEW app.gamma_probe AS SELECT netuid FROM app.subnet_gamma",
    );
    const before = await present();
    await assert.rejects(apply(), /depend/);
    assert.deepEqual(await present(), before);
  });

  test("no native source declares a dropped table", () => {
    for (const name of DROPPED)
      assert.ok(
        !NATIVE_SOURCE_RELATIONS.app.includes(name),
        `app.${name} is dropped by 0131 but still declared`,
      );
  });
});
