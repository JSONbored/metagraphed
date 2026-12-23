import assert from "node:assert/strict";
import { test } from "vitest";
import { bytesToHex, storageMapPrefix } from "../src/twox-storage-key.ts";
import { readFinneyMarkets } from "../src/finney-markets.ts";

const hash = "0x" + "07".repeat(32);
const block = 9_729_425;
const key = (item: string, suffix = "", pallet = "Lending") =>
  bytesToHex(storageMapPrefix(pallet, item)) + suffix;

function fixture(values: Map<string, string>, spec = 506) {
  const batches: number[] = [];
  return {
    batches,
    async runtimeSpec(at: string) {
      assert.equal(at, hash);
      return spec;
    },
    async readKeys(keys: string[], at: string) {
      assert.equal(at, hash);
      batches.push(keys.length);
      assert.equal(new Set(keys).size, keys.length);
      return new Map(
        keys.reverse().map((k) => [k, values.get(k) ?? null] as const),
      );
    },
  };
}

test("matches each reviewed post-state to its own finalized runtime", async () => {
  for (const [height, spec] of [
    [9_729_425, 506],
    [9_730_746, 506],
    [9_730_747, 507],
    [9_730_748, 507],
    [9_737_439, 507],
    [9_737_440, 508],
    [9_750_432, 508],
    [9_750_433, 509],
    [9_751_810, 509],
    [9_751_811, 600],
    [9_773_891, 600],
    [9_773_892, 601],
    [9_781_143, 601],
    [9_781_144, 602],
  ] as const) {
    const storage = fixture(new Map(), spec);
    const result = await readFinneyMarkets(storage, height, hash, [7]);
    assert.equal(result?.lending.terms.short_apr_bps, 1_800);
    assert.equal(result?.rows.get(7)?.short_outstanding_alpha_rao, "0");
    for (const other of [spec === 506 ? 507 : 506, 603]) {
      const wrong = fixture(new Map(), other);
      assert.equal(await readFinneyMarkets(wrong, height, hash, [7]), null);
      assert.deepEqual(wrong.batches, []);
    }
  }
});

test("decodes a sparse market across pages without losing a single rao", async () => {
  const sub = (item: string) => key(item, "0001", "SubtensorModule");
  const values = new Map([
    [key("IsShortingEnabled"), "0x01"],
    [key("IsLongingEnabled"), "0x00"],
    [key("ShortFunding"), "0x01"],
    [key("TotalPositions"), "0x02010000"],
    [key("ShortYieldPerRootProportion"), "0x00000000"],
    [key("LongCollateralTotal", "0001"), "0x0100000000000000"],
    [key("SyntheticOutstanding", "0001"), "0xffffffffffffffff"],
    [sub("SubnetCumulativeTaoEmission"), "0x0000000000000020"],
    [sub("SubnetBasketSellRate"), "0x01000000000000000100000000000000"],
  ]);
  const storage = fixture(values);
  const ids = [...Array.from({ length: 33 }, (_, i) => i), 256];
  const market = await readFinneyMarkets(storage, block, hash, ids);
  assert(market);
  assert.deepEqual(storage.batches, [10, 384, 12]);
  assert.deepEqual(market.lending, {
    shorting_enabled: true,
    longing_enabled: false,
    buy_longing_enabled: false,
    short_funding: "mint",
    total_positions: 258,
    short_yield_multiplier: 0,
    long_yield_multiplier: 2,
    terms: {
      short_cover_bps: 40_000,
      max_short_share_bps: 100,
      max_short_duration_blocks: 50_400,
      long_dump_cover_bps: 10_000,
      max_long_share_bps: 100,
      max_long_duration_blocks: 50_400,
      long_apr_bps: 1_800,
      long_rate_cap_bps: 20_000,
      min_notional_rao: "10000000000",
      short_apr_bps: 1_800,
      deprecated_yield_margin_bps: 500,
      short_rate_cap_bps: 20_000,
      charge_interval_blocks: 1_800,
    },
  });
  assert.equal(market.rows.has(0), false);
  assert.equal(market.rows.get(32)!.short_outstanding_alpha_rao, "0");
  const row = market.rows.get(256)!;
  assert.equal(row.short_outstanding_alpha_rao, "18446744073709551615");
  assert.equal(row.long_collateral_alpha_rao, "1");
  assert.equal(row.cumulative_tao_emission_rao, "2305843009213693952");
  assert.equal(row.basket_sell_rate_u64f64, "18446744073709551617");
});

test("stored terms supersede the entire default group at the same pin", async () => {
  const storage = fixture(
    new Map([
      [key("ShortParamsStore"), "0x0100000002000000ffffffff"],
      [key("LongParamsStore"), "0x0000000004000000050000000600000007000000"],
      [
        key("LendingParamsStore"),
        "0xffffffffffffffff08000000090000000a0000000b000000",
      ],
    ]),
  );
  const result = await readFinneyMarkets(storage, block, hash, []);
  assert.deepEqual(result?.lending.terms, {
    short_cover_bps: 1,
    max_short_share_bps: 2,
    max_short_duration_blocks: 4_294_967_295,
    long_dump_cover_bps: 0,
    max_long_share_bps: 4,
    max_long_duration_blocks: 5,
    long_apr_bps: 6,
    long_rate_cap_bps: 7,
    min_notional_rao: "18446744073709551615",
    short_apr_bps: 8,
    deprecated_yield_margin_bps: 9,
    short_rate_cap_bps: 10,
    charge_interval_blocks: 11,
  });
  assert.deepEqual(storage.batches, [10]);
});

test("rejects malformed lending state instead of reporting an empty market", async () => {
  for (const [item, value] of [
    [key("IsBuyLongingEnabled"), "0x02"],
    [key("ShortFunding"), "0x02"],
    [key("TotalPositions"), "0x00"],
    [key("ShortParamsStore"), "0x00"],
    [key("LongParamsStore"), "0x" + "00".repeat(21)],
    [key("LendingParamsStore"), "0x" + "ff".repeat(23)],
    [key("LongLiftTotal", "0700"), "0xzz00000000000000"],
  ]) {
    const storage = fixture(new Map([[item, value]]));
    const read = readFinneyMarkets(storage, block, hash, [7]);
    await assert.rejects(read, /Invalid/);
  }
  const storage = fixture(new Map());
  assert.equal(await readFinneyMarkets(storage, block - 1, hash, [7]), null);
  assert.deepEqual(storage.batches, []);
});
