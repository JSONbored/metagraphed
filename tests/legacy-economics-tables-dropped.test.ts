import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, test } from "vitest";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";

// Migration 0131 drops the legacy economics tables, with their rows, once the
// typed tables reach back as far: a legacy table holding older history than
// its replacement refuses the whole file. Before the guard, the oracle's
// accepted prices fill the typed feeds that lack one. app.chain_gamma and the
// Root basket receiver's tables stay, since no typed row can hold theirs.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0131_legacy_economics_tables_dropped.sql");
const DROPPED = [
  "alpha_assets",
  "gamma_deposits",
  "subnet_gamma",
  "subnet_services",
  "swap_balancer",
  "tao_usd_oracle",
];
const KEPT = [
  "chain_gamma",
  "root_basket_capture_completions",
  "root_basket_capture_pages",
  "root_basket_captures",
  "root_basket_current",
  "root_basket_fund_snapshots",
  "root_basket_holdings",
  "root_basket_targets",
];

const T = Date.parse("2026-10-01T00:00:00Z");
/** The legacy tables' last capture, and the typed tables' newest after it. */
const LATER = T + 60_000;
const NEWEST = T + 120_000;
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
async function rows(table: string) {
  const counted = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table}`,
  );
  return counted.rows[0]!.n;
}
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

/** Every legacy table holding rows, each dropped one inside what its typed
 * table holds. */
async function covered() {
  await poolSample(50, T);
  // The live typed lanes lead the legacy writers' last capture.
  await poolSample(60, NEWEST);
  await db.query(
    "INSERT INTO state.observations (family, block_number, observed_at) " +
      "VALUES ('gamma_deposits', 60, $1), ('subnet_services', 60, $1)",
    [at(NEWEST)],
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

  await db.exec(
    `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (true, ${LATER});
     INSERT INTO app.subnet_gamma (netuid, enabled, captured_at) VALUES (1, true, ${LATER});
     INSERT INTO app.swap_balancer (netuid, fee_rate, captured_at) VALUES (1, 33, ${LATER});
     INSERT INTO app.alpha_assets (netuid, burned, captured_at) VALUES (1, '7', ${LATER});
     INSERT INTO app.gamma_deposits (coldkey, hotkey, netuid, balance, captured_at)
       VALUES ('c', 'h', 1, '5', ${LATER});
     INSERT INTO app.subnet_services (netuid, hotkey, service_url, captured_at)
       VALUES (1, 'h', 'https://example.com', ${LATER});
     INSERT INTO app.tao_usd_oracle (block_number, price_raw, observed_at, captured_at)
       VALUES (100, '150', ${LATER}, ${LATER});`,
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
  test("with every typed table reaching back as far, the dropped tables go, and the kept ones stay with their rows and functions", async () => {
    await covered();
    const before = await present();
    assert.ok([...DROPPED, ...KEPT].every((name) => before.includes(name)));
    assert.equal((await functions()).length, 7);
    await apply();
    assert.deepEqual(
      await present(),
      before.filter((name) => !DROPPED.includes(name)),
    );
    assert.equal((await functions()).length, 7);
    assert.equal(await rows("app.chain_gamma"), 1);
    assert.equal(await rows("app.root_basket_captures"), 1);
  });

  test("chain_gamma and a basket capture older than every typed row are kept, never refused", async () => {
    // No typed gamma or basket row at all: a guard on either would refuse.
    await db.exec(
      `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (false, ${T})`,
    );
    await basketCapture(1);
    await apply();
    assert.equal(await rows("app.chain_gamma"), 1);
    assert.equal(await rows("app.root_basket_captures"), 1);
    assert.equal(await rows("state.gamma_network"), 0);
    assert.equal(await rows("market.basket_samples"), 0);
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
        `app\\.subnet_gamma spans ${T - 1} to ${LATER} ms and market\\.pool_samples only ${T} to ${NEWEST}`,
      ),
    );
    assert.deepEqual(await present(), before);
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
      "INSERT INTO app.gamma_deposits (coldkey, hotkey, netuid, balance, captured_at) " +
        `VALUES ('c2', 'h2', 1, '5', ${T - 30_000})`,
    );
    await apply();
    assert.deepEqual(
      (await present()).filter((name) => DROPPED.includes(name)),
      [],
    );
  });

  test("a legacy table whose typed table holds nothing refuses the file", async () => {
    await db.exec(
      "INSERT INTO app.subnet_services (netuid, hotkey, service_url, captured_at) " +
        `VALUES (1, 'h', 'https://example.com', ${T})`,
    );
    await assert.rejects(
      apply(),
      /app\.subnet_services spans \d+ to \d+ ms and state\.subnet_services only nothing dated/,
    );
    assert.ok((await present()).includes("subnet_services"));
  });

  test("an oracle feed older than the typed feeds refuses the file", async () => {
    await covered();
    await db.exec(
      `INSERT INTO app.tao_usd_oracle (block_number, price_raw, observed_at, captured_at)
         VALUES (90, '150', ${T}, ${T})`,
    );
    await assert.rejects(
      apply(),
      /app\.tao_usd_oracle spans 90 to 100 block and market\.tao_usd_feeds only 100 to 100/,
    );
    assert.ok((await present()).includes("tao_usd_oracle"));
  });

  test("a legacy capture newer than the typed table's newest refuses the file", async () => {
    await covered();
    await db.exec(
      `INSERT INTO app.swap_balancer (netuid, fee_rate, captured_at) VALUES (2, 33, ${NEWEST + 1})`,
    );
    await assert.rejects(
      apply(),
      new RegExp(
        `app\\.swap_balancer spans ${LATER} to ${NEWEST + 1} ms and market\\.pool_samples only ${T} to ${NEWEST}`,
      ),
    );
    assert.ok((await present()).includes("swap_balancer"));
  });

  test("a legacy oracle row at a block with no typed feed refuses the file, inside the span or not", async () => {
    await covered();
    await db.exec(
      `INSERT INTO market.tao_usd_feeds (fed_at, feed) VALUES (120, 200);
       INSERT INTO app.tao_usd_oracle (block_number, price_raw, observed_at, captured_at)
         VALUES (110, '150', ${T}, ${T});`,
    );
    await assert.rejects(
      apply(),
      /app\.tao_usd_oracle holds 1 fed block\(s\) with no market\.tao_usd_feeds row/,
    );
    assert.ok((await present()).includes("tao_usd_oracle"));
    // The copy rolled back with the rest.
    assert.equal(await accepted(100), null);
  });

  test("applying it again changes nothing", async () => {
    await covered();
    await apply();
    const after = await present();
    await apply();
    assert.deepEqual(await present(), after);
    assert.equal((await functions()).length, 7);
  });

  test("a dependent view refuses the whole file, and nothing is dropped", async () => {
    await db.exec(
      "CREATE VIEW app.gamma_probe AS SELECT netuid FROM app.subnet_gamma",
    );
    const before = await present();
    await assert.rejects(apply(), /depend/);
    assert.deepEqual(await present(), before);
  });

  test("no native source declares a dropped table, and every kept one stays declared", () => {
    for (const name of DROPPED)
      assert.ok(
        !NATIVE_SOURCE_RELATIONS.app.includes(name),
        `app.${name} is dropped by 0131 but still declared`,
      );
    for (const name of KEPT)
      assert.ok(
        NATIVE_SOURCE_RELATIONS.app.includes(name),
        `app.${name} is kept by 0131 but no longer declared`,
      );
  });
});
