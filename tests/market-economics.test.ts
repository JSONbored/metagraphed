// A subnet's pool samples, the chain's economics samples and a subnet's weight
// delegates, read from the typed tables (src/pg-market-economics.ts) and served
// through one set of builders (src/market-economics.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test, vi } from "vitest";

import {
  createPgMarketEconomicsStore,
  MARKET_HISTORY_POINTS,
} from "../src/pg-market-economics.ts";
import {
  buildChainEconomics,
  buildSubnetPool,
  buildSubnetWeightDelegates,
  loadChainEconomics,
  loadSubnetPool,
  loadSubnetWeightDelegates,
} from "../src/market-economics.ts";
import { selectedMarketEconomicsStore } from "../src/market-economics-store.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

/** A read source over PGlite, its search_path pinned to one schema. */
function source(db: PGlite, schema: string) {
  return {
    read: {
      query: <T>(text: string, values: unknown[] = []): Promise<T[]> =>
        db.transaction(async (tx) => {
          await tx.query(
            `SET LOCAL search_path TO pg_catalog, ${schema}, pg_temp`,
          );
          return (await tx.query<T>(toPositionalPlaceholders(text), values))
            .rows;
        }),
    },
  };
}

const T = Date.UTC(2026, 11, 1);
const key = (byte: number) => encodeAccountId32(new Uint8Array(32).fill(byte))!;
let db: PGlite;

beforeEach(async () => {
  db = new PGlite();
  for (const file of [
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0074_market.sql",
    "0078_market_economics.sql",
    "0133_basket_targets_count.sql",
    "0081_market_registration_cost.sql",
    "0088_market_chain_params.sql",
  ])
    await db.exec(migration(file));
});

describe("the market economics store", () => {
  test("pool and chain samples: the newest of each hour, newest first, for the week behind the newest", async () => {
    const store = createPgMarketEconomicsStore(
      source(db, "market"),
      source(db, "state"),
    );
    assert.deepEqual(await store.pool(19), []);
    assert.deepEqual(await store.chain(), []);
    // Three samples in one hour (blocks 9,000,000 to 9,000,299), one in the
    // next, and one more than a week before the newest.
    for (const [block, price] of [
      [9_000_000, 1],
      [9_000_150, 2],
      [9_000_299, 3],
      [9_000_300, 4],
      [8_949_000, 5],
    ])
      await db.query(
        `INSERT INTO market.pool_samples (netuid, block_number, observed_at, price,
           moving_price, volume, tao_flow, fee_rate, gamma_enabled, ema_tao_flow)
         VALUES (19, $1, to_timestamp($2 / 1000.0), $3, 0.5,
           340282366920938463463374607431768211455, -7, 33, true, -0.25)`,
        [block, T + (block - 9_000_000) * 12_000, price],
      );
    const pool = await store.pool(19);
    assert.deepEqual(
      pool.map((row) => [row.block_number, row.price]),
      [
        ["9000300", "4"],
        ["9000299", "3"],
      ],
    );
    assert.equal(pool[0].volume, "340282366920938463463374607431768211455");
    assert.equal(pool[0].tao_flow, "-7");
    assert.equal(pool[0].ema_tao_flow, "-0.25");
    assert.equal(pool[0].fee_rate, 33);
    assert.equal(pool[0].observed_at_ms, String(T + 300 * 12_000));
    assert.deepEqual(await store.pool(20), []);
    await assert.rejects(store.pool(-1), TypeError);

    await db.query(
      `INSERT INTO market.chain_samples (block_number, block_hash, spec_version,
         observed_at, total_issuance, moving_alpha, tao_weight, basket_trading_enabled)
       VALUES (9000300, decode(repeat('ab', 32), 'hex'), 497, to_timestamp($1 / 1000.0),
         11701121716981694, 0.5, 18446744073709551615, false)`,
      [T],
    );
    const [chain] = await store.chain();
    assert.equal(chain.total_issuance, "11701121716981694");
    assert.equal(chain.tao_weight, "18446744073709551615");
    assert.equal(chain.spec_version, 497);
    assert.equal(chain.basket_trading_enabled, false);
    assert.equal(MARKET_HISTORY_POINTS, 168);
  });

  test("UTC days pick the last actual block, keep gaps and order numerically", async () => {
    const store = createPgMarketEconomicsStore(
      source(db, "market"),
      source(db, "state"),
    );
    await db.exec(`
      SET TIME ZONE 'America/Los_Angeles';
      INSERT INTO market.pool_samples (netuid, block_number, observed_at, price)
        SELECT 19, 10000000 - d * 7200,
          '2026-12-01 00:01Z'::timestamptz - d * interval '24 hours', d
        FROM generate_series(0, 91) d WHERE d <> 40;
      INSERT INTO market.pool_samples (netuid, block_number, observed_at, price)
        VALUES (19, 9999999, '2026-12-01 00:00Z', 123),
               (19, 9999994, '2026-11-30 23:59Z', 456),
               (20, 10900000, '2027-01-01 01:00Z', 100);
      INSERT INTO market.chain_samples (block_number, block_hash, observed_at)
        SELECT block_number, decode(repeat('ab', 32), 'hex'), observed_at
        FROM market.pool_samples WHERE netuid = 19;`);
    const month = await store.pool(19, "30d");
    assert.equal(month.length, 30);
    assert.deepEqual(
      month.slice(0, 3).map((row) => row.block_number),
      ["10000000", "9999994", "9985600"],
    );
    assert.equal(month[1].price, "456");
    const pool = buildSubnetPool(month, 19, "30d");
    assert.equal(pool.window_truncated, false);
    assert.equal(pool.resolution, "utc_day");
    assert.equal(pool.captured_from, "2026-11-02T00:01:00.000Z");
    assert.equal(pool.captured_to, "2026-12-01T00:01:00.000Z");
    assert.equal((await store.pool(19, "90d")).length, 89);
    const quarter = buildChainEconomics(await store.chain("90d"), "90d");
    assert.equal(quarter.point_count, 89);
    assert.equal(quarter.window_truncated, true);
    assert.equal(quarter.captured_from, "2026-09-03T00:01:00.000Z");
    assert.equal(quarter.latest?.spec_version, null);
    assert.equal((await store.chain("30d")).length, 30);
    assert.equal((await store.chain())[0].block_number, "10000000");
    assert.deepEqual(await store.pool(77, "90d"), []);
    await assert.rejects(store.chain("all"), TypeError);
  });

  test("weight delegates: this subnet's mechanisms only, current ranges only, after the watermark", async () => {
    const store = createPgMarketEconomicsStore(
      source(db, "market"),
      source(db, "state"),
    );
    assert.deepEqual(await store.weightDelegates(3), {
      observation: null,
      rows: [],
    });
    await db.exec(`
      INSERT INTO state.mech_weight_delegates (mechanism_index, hotkey, valid_from, valid_to, delegate) VALUES
        (4099, decode(repeat('22', 32), 'hex'), 10, NULL, decode(repeat('33', 32), 'hex')),
        (3, decode(repeat('22', 32), 'hex'), 10, NULL, decode(repeat('44', 32), 'hex')),
        (3, decode(repeat('55', 32), 'hex'), 5, 9, decode(repeat('44', 32), 'hex')),
        (4, decode(repeat('22', 32), 'hex'), 10, NULL, decode(repeat('44', 32), 'hex'));
      INSERT INTO state.observations (family, block_number, observed_at)
        VALUES ('mech_weight_delegates', 12, to_timestamp(1));`);
    assert.deepEqual(await store.weightDelegates(3), {
      observation: { block: 12, observed_at_ms: 1000 },
      rows: [
        {
          mechanism: 0,
          hotkey: key(0x22),
          delegate: key(0x44),
          since_block: "10",
        },
        {
          mechanism: 1,
          hotkey: key(0x22),
          delegate: key(0x33),
          since_block: "10",
        },
      ],
    });
    await assert.rejects(store.weightDelegates(4096), TypeError);
  });
});

describe("the market economics builders", () => {
  const poolRow = {
    block_number: "9000300",
    observed_at_ms: String(T),
    price: "4",
    tao_flow: "-7",
    ema_tao_flow: "-0.25",
    volume: "not a number",
    fee_rate: 33,
    gamma_enabled: true,
    gamma_whitelisted: "yes",
  };

  test("a subnet's pool: the newest is latest, every column present, what does not read is null", () => {
    assert.deepEqual(buildSubnetPool(null, 19), {
      schema_version: 1,
      netuid: 19,
      window: "7d",
      resolution: "300_blocks",
      point_count: 0,
      captured_from: null,
      captured_to: null,
      window_truncated: null,
      latest: null,
      history: [],
    });
    const built = buildSubnetPool(
      [
        poolRow,
        { ...poolRow, block_number: null },
        { ...poolRow, fee_rate: 70_000 },
      ],
      19,
    );
    assert.equal(built.history.length, 2);
    const latest = built.latest as Record<string, unknown>;
    assert.equal(latest.block_number, 9_000_300);
    assert.equal(latest.observed_at, new Date(T).toISOString());
    assert.equal(latest.price, "4");
    assert.equal(latest.tao_flow, "-7");
    assert.equal(latest.ema_tao_flow, "-0.25");
    assert.equal(latest.volume, null);
    assert.equal(latest.alpha_in, null);
    assert.equal(latest.fee_rate, 33);
    assert.equal(latest.gamma_enabled, true);
    assert.equal(latest.gamma_whitelisted, null);
    assert.equal((built.history[1] as Record<string, unknown>).fee_rate, null);
    assert.equal(Object.keys(latest).length, 43);
  });

  test("the chain's economics", () => {
    assert.deepEqual(buildChainEconomics(null), {
      schema_version: 1,
      window: "7d",
      resolution: "300_blocks",
      point_count: 0,
      captured_from: null,
      captured_to: null,
      window_truncated: null,
      latest: null,
      history: [],
    });
    const built = buildChainEconomics([
      {
        block_number: "9000300",
        observed_at_ms: String(T),
        spec_version: "x",
        total_issuance: "11701121716981694",
        network_registration_cost: "157023008329",
        emission_bar_rank: "48",
        basket_trading_enabled: false,
        basket_trade_price_reference_mode: "StrictestEmaAndSpot",
      },
      {
        block_number: "9000299",
        observed_at_ms: String(T),
        basket_trade_price_reference_mode: "Bogus",
      },
      { block_number: "1", observed_at_ms: "nope" },
    ]);
    assert.equal(built.history.length, 2);
    // A mode the runtime does not declare is unknown, never served.
    assert.equal(built.history[1].basket_trade_price_reference_mode, null);
    assert.deepEqual(built.latest, {
      block_number: 9_000_300,
      observed_at: new Date(T).toISOString(),
      spec_version: null,
      total_issuance: "11701121716981694",
      total_stake: null,
      block_emission: null,
      tao_weight: null,
      moving_alpha: null,
      root_basket_nav: null,
      bag_index: null,
      stake_index: null,
      network_registration_cost: "157023008329",
      network_min_lock_cost: null,
      network_last_lock_cost: null,
      network_lock_reduction_interval: null,
      tao_flow_cutoff: null,
      flow_norm_exponent: null,
      flow_ema_smoothing_factor: null,
      emission_bar_rank: "48",
      subnet_emission_weights_rate_limit: null,
      tao_in_refund_deployment_block: null,
      basket_trade_max_slippage_bps: null,
      basket_trade_refill_blocks: null,
      next_subnet_lease_id: null,
      basket_trading_enabled: false,
      basket_trade_price_reference_mode: "StrictestEmaAndSpot",
    });
  });

  test("weight delegates: the decline before the watermark, a measured list after it", () => {
    assert.deepEqual(buildSubnetWeightDelegates(null, 3), {
      schema_version: 1,
      netuid: 3,
      observed_block: null,
      captured_at: null,
      delegate_count: null,
      delegates: [],
    });
    const row = {
      mechanism: 1,
      hotkey: key(0x22),
      delegate: key(0x33),
      since_block: "10",
    };
    const built = buildSubnetWeightDelegates(
      {
        observation: { block: 12, observed_at_ms: 1000 },
        rows: [
          row,
          { ...row, mechanism: 300 },
          { ...row, since_block: "-1" },
          { ...row, hotkey: null },
          { ...row, delegate: 4 },
        ],
      },
      3,
    );
    assert.equal(built.observed_block, 12);
    assert.equal(built.captured_at, new Date(1000).toISOString());
    assert.equal(built.delegate_count, 1);
    assert.deepEqual(built.delegates, [{ ...row, since_block: 10 }]);
    assert.equal(
      buildSubnetWeightDelegates(
        { observation: { block: 12, observed_at_ms: 0 }, rows: [] },
        3,
      ).captured_at,
      null,
    );
  });
});

describe("the market economics seam", () => {
  test("no store or a failed read is the decline; a malformed binding throws", async () => {
    assert.equal(selectedMarketEconomicsStore({}), null);
    assert.equal(selectedMarketEconomicsStore(undefined), null);
    assert.throws(
      () =>
        selectedMarketEconomicsStore({
          MARKET_ECONOMICS_STORE: { pool() {}, chain() {} },
        }),
      TypeError,
    );
    assert.equal(await loadSubnetPool({}, 19), null);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fail = async () => {
      throw new Error("connection reset");
    };
    const failing = {
      MARKET_ECONOMICS_STORE: {
        pool: fail,
        chain: fail,
        weightDelegates: fail,
      },
    };
    assert.equal(await loadSubnetPool(failing, 19), null);
    assert.equal(await loadChainEconomics(failing), null);
    assert.equal(await loadSubnetWeightDelegates(failing, 3), null);
    assert.equal(error.mock.calls.length, 3);
    error.mockRestore();
    const served = {
      MARKET_ECONOMICS_STORE: {
        pool: async (netuid: number) => [{ netuid }],
        chain: async () => [],
        weightDelegates: async () => ({ observation: null, rows: [] }),
      },
    };
    assert.deepEqual(await loadSubnetPool(served, 19), [{ netuid: 19 }]);
    assert.deepEqual(await loadChainEconomics(served), []);
    assert.deepEqual(await loadSubnetWeightDelegates(served, 3), {
      observation: null,
      rows: [],
    });
  });
});
