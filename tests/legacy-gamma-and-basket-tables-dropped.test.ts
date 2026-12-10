import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, test } from "vitest";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";

// Migration 0135 drops app.chain_gamma and the Root basket receiver's tables
// and functions, which 0131 kept, once state.gamma_network and
// market.basket_samples hold their history: a store with history outside its
// replacement's span, a basket capture of another network, or a fund with
// targets refuses the whole file.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0135_legacy_gamma_and_basket_tables_dropped.sql");
const DROPPED = [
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
/** The legacy capture, and the typed family's watermark after it. */
const LATER = T + 60_000;
const NEWEST = T + 120_000;
const at = (ms: number) => new Date(ms).toISOString();
// Key parameters as PGlite binds a bytea: bytes, never hex text.
const HOT = new Uint8Array(32).fill(0x22);
const HOT_HEX = `0x${"22".repeat(32)}`;
const CAPTURE = "00000000-0000-4000-8000-00000000000a";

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
const apply = () =>
  db.transaction(async (tx) => {
    await tx.exec(drop);
  });

/** A Root basket capture finalized at `block` (the v490 era). */
const basketCapture = (block: number, network = "finney", id = CAPTURE) =>
  db.exec(
    "INSERT INTO app.root_basket_captures (content_sha256, capture_id, network, " +
      "network_genesis_hash, finalized_block_hash, finalized_block, runtime_spec_version, " +
      "runtime_api_version, decoder_version, metadata_sha256, started_at_ms, finished_at_ms, " +
      "expected_pages, expected_funds, index_status, index_completed_block, " +
      "bag_index_q64_bits, stake_index_q64_bits) VALUES " +
      `('0x${"aa".repeat(32)}', '${id}', '${network}', ` +
      `'0x${(network === "finney" ? "01" : "02").repeat(32)}', ` +
      `'0x${block.toString(16).padStart(64, "0")}', '${block}', 490, 3, ` +
      `'subtensor-v490-0abc1234-v1', '0x${"03".repeat(32)}', '0', '1', 1, 1, ` +
      "'not_published', NULL, '18446744073709551616', '18446744073709551616')",
  );
/** One provisional fund on the capture's only page, with `targets` targets. */
const basketFund = async (targets: number) => {
  await db.exec(
    "INSERT INTO app.root_basket_capture_pages (capture_id, page_index, start_after, " +
      `next_after, response_sha256, fund_count) VALUES ('${CAPTURE}', 0, NULL, NULL, ` +
      `'0x${"04".repeat(32)}', 1)`,
  );
  await db.exec(
    "INSERT INTO app.root_basket_fund_snapshots (capture_id, hotkey, page_index, " +
      "shares_atomic, spot_nav_rao, realizable_nav_rao, deposited_rao, redeemed_rao, " +
      "raw_spot_price_q64_bits, display_price_q64_bits, display_shares_q64_bits, " +
      "stake_price_q64_bits, staker_twr_q64_bits, pending_entitlement_q64_bits, " +
      "provisional, first_block, holdings_count, targets_count) VALUES " +
      `('${CAPTURE}', '${HOT_HEX}', 0, '1', '1', '1', '1', '0', '1', '1', '1', '1', ` +
      `'1', '0', 1, '0', 0, ${targets})`,
  );
  for (let netuid = 1; netuid <= targets; netuid++)
    await db.exec(
      "INSERT INTO app.root_basket_targets (capture_id, hotkey, netuid, weight) " +
        `VALUES ('${CAPTURE}', '${HOT_HEX}', ${netuid}, 100)`,
    );
};
/** A basket sample of the fund at `block`. */
const basketSample = (block: number) =>
  db.query(
    "INSERT INTO market.basket_samples (hotkey, block_number, observed_at, nav_tao, " +
      "spot_nav_tao, shares, deposited_tao, redeemed_tao, holdings_count, trading_frozen) " +
      "VALUES ($1::bytea, $2, $3, 1, 1, 1, 1, 0, 0, false)",
    [HOT, block, at(T)],
  );

/** state.gamma_network from block 50, dated by the pool sample there, read
 * whole through NEWEST; a chain_gamma capture between the two. */
async function gammaCovered() {
  await db.query(
    "INSERT INTO market.pool_samples (netuid, block_number, observed_at) VALUES (1, 50, $1)",
    [at(T)],
  );
  await db.exec(
    "INSERT INTO state.gamma_network (valid_from, enabled) VALUES (50, true)",
  );
  await db.query(
    "INSERT INTO state.observations (family, block_number, observed_at) " +
      "VALUES ('gamma_network', 60, $1)",
    [at(NEWEST)],
  );
  await db.exec(
    `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (true, ${LATER})`,
  );
}

/** Every legacy store holding rows inside what its typed table holds. */
async function covered() {
  await gammaCovered();
  await basketSample(600);
  await basketSample(800);
  await basketCapture(700);
  await basketFund(0);
}

beforeEach(async () => {
  db = new PGlite();
  // The database as 0131 leaves it: chain_gamma and the Root basket tables
  // kept beside their typed replacements.
  for (const file of [
    "0020_root_basket.sql",
    "0021_root_basket_activate.sql",
    "0046_root_basket_v490.sql",
    "0047_gamma.sql",
    "0094_gamma_events_dropped.sql",
    "0048_tao_usd_oracle.sql",
    "0049_swap_liquidity.sql",
    "0057_chain_core.sql",
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0070_state_subnets_and_stake.sql",
    "0073_state_chain_census.sql",
    "0074_market.sql",
    "0078_market_economics.sql",
    "0089_state_param_scopes.sql",
    "0128_state_subnet_history.sql",
    "0131_legacy_economics_tables_dropped.sql",
  ])
    await db.transaction(async (tx) => {
      await tx.exec(sql(file));
    });
});
afterEach(async () => {
  await db.close();
});

describe("migration 0135", () => {
  test("with every typed table reaching as far, the stores and their functions go", async () => {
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

  test("empty stores go with nothing to cover them", async () => {
    await apply();
    assert.deepEqual(
      (await present()).filter((name) => DROPPED.includes(name)),
      [],
    );
  });

  test("a chain_gamma capture older than the typed ranges refuses the file, and nothing changes", async () => {
    await covered();
    await db.exec(
      `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (false, ${T - 1})`,
    );
    const before = await present();
    await assert.rejects(
      apply(),
      new RegExp(
        `app\\.chain_gamma spans ${T - 1} to ${LATER} ms and state\\.gamma_network only ${T} to ${NEWEST}`,
      ),
    );
    assert.deepEqual(await present(), before);
    assert.equal((await functions()).length, 7);
  });

  test("a chain_gamma capture newer than the family's watermark refuses the file", async () => {
    await covered();
    await db.exec(
      `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (true, ${NEWEST + 1})`,
    );
    await assert.rejects(
      apply(),
      new RegExp(
        `app\\.chain_gamma spans ${LATER} to ${NEWEST + 1} ms and state\\.gamma_network only ${T} to ${NEWEST}`,
      ),
    );
    assert.ok((await present()).includes("chain_gamma"));
  });

  test("a history range below the chain core's headers is dated by the walk's block time", async () => {
    await covered();
    // The history walk landed a range from block 10, which neither the chain
    // core nor a pool sample dates, and recorded its time.
    await db.exec(
      "INSERT INTO state.gamma_network (valid_from, valid_to, enabled) " +
        "VALUES (10, 50, false)",
    );
    await db.query(
      "INSERT INTO state.block_times (block_number, block_time) VALUES (10, $1)",
      [at(T - 60_000)],
    );
    await db.exec(
      `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (false, ${T - 30_000})`,
    );
    await apply();
    assert.ok(!(await present()).includes("chain_gamma"));
  });

  test("chain_gamma with no dated typed range refuses the file", async () => {
    await db.exec(
      `INSERT INTO app.chain_gamma (enabled, captured_at) VALUES (true, ${T})`,
    );
    await assert.rejects(
      apply(),
      /app\.chain_gamma spans \d+ to \d+ ms and state\.gamma_network only nothing dated/,
    );
    assert.ok((await present()).includes("chain_gamma"));
  });

  test("a basket capture outside the samples' blocks refuses the file, older or newer", async () => {
    for (const block of [599, 801]) {
      await basketSample(600);
      await basketSample(800);
      await basketCapture(block);
      await assert.rejects(
        apply(),
        new RegExp(
          `app\\.root_basket_captures spans ${block} to ${block} block and market\\.basket_samples only 600 to 800 on finney`,
        ),
      );
      assert.ok((await present()).includes("root_basket_captures"));
      await db.exec(
        "DELETE FROM app.root_basket_captures; DELETE FROM market.basket_samples",
      );
    }
  });

  test("a basket capture with no sample at all refuses the file", async () => {
    await basketCapture(700);
    await assert.rejects(
      apply(),
      /app\.root_basket_captures spans 700 to 700 block and market\.basket_samples only nothing/,
    );
    assert.ok((await present()).includes("root_basket_captures"));
  });

  test("a capture of another network is never covered by mainnet's samples", async () => {
    await covered();
    await basketCapture(700, "test", "00000000-0000-4000-8000-00000000000b");
    await assert.rejects(
      apply(),
      /app\.root_basket_captures spans 700 to 700 block/,
    );
    assert.ok((await present()).includes("root_basket_captures"));
  });

  test("a fund with targets refuses the file, since no typed column holds them", async () => {
    await gammaCovered();
    await basketSample(600);
    await basketSample(800);
    await basketCapture(700);
    await basketFund(2);
    await assert.rejects(
      apply(),
      /app\.root_basket_fund_snapshots holds 1 fund\(s\) with targets/,
    );
    assert.ok((await present()).includes("root_basket_targets"));
    assert.ok((await present()).includes("chain_gamma"));
  });

  test("applying it again changes nothing", async () => {
    await covered();
    await apply();
    const after = await present();
    await apply();
    assert.deepEqual(await present(), after);
  });

  test("a dependent view refuses the whole file, and nothing is dropped", async () => {
    await db.exec(
      "CREATE VIEW app.gamma_probe AS SELECT enabled FROM app.chain_gamma",
    );
    const before = await present();
    await assert.rejects(apply(), /depend/);
    assert.deepEqual(await present(), before);
    assert.equal((await functions()).length, 7);
  });

  test("no native source declares a dropped table", () => {
    for (const name of DROPPED)
      assert.ok(
        !NATIVE_SOURCE_RELATIONS.app.includes(name),
        `app.${name} is dropped by 0135 but still declared`,
      );
  });
});
