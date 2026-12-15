import assert from "node:assert/strict";
import { test } from "vitest";
import { bytesToHex, storageMapPrefix } from "../src/twox-storage-key.ts";
import { readFinneyMarkets } from "../src/finney-markets.ts";

const hash = "0x" + "07".repeat(32);
const block = 9_729_425;
const key = (item: string, suffix = "", pallet = "Lending") =>
  bytesToHex(storageMapPrefix(pallet, item)) + suffix;

function fixture(values: Map<string, string>) {
  const batches: number[] = [];
  return {
    batches,
    async runtimeSpec(at: string) {
      assert.equal(at, hash);
      return 506;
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
  assert.deepEqual(storage.batches, [7, 384, 12]);
  assert.deepEqual(market.lending, {
    shorting_enabled: true,
    longing_enabled: false,
    buy_longing_enabled: false,
    short_funding: "mint",
    total_positions: 258,
    short_yield_multiplier: 0,
    long_yield_multiplier: 2,
  });
  assert.equal(market.rows.has(0), false);
  assert.equal(market.rows.get(32)!.short_outstanding_alpha_rao, "0");
  const row = market.rows.get(256)!;
  assert.equal(row.short_outstanding_alpha_rao, "18446744073709551615");
  assert.equal(row.long_collateral_alpha_rao, "1");
  assert.equal(row.cumulative_tao_emission_rao, "2305843009213693952");
  assert.equal(row.basket_sell_rate_u64f64, "18446744073709551617");
});

test("rejects malformed lending state instead of reporting an empty market", async () => {
  for (const [item, value] of [
    [key("IsBuyLongingEnabled"), "0x02"],
    [key("ShortFunding"), "0x02"],
    [key("TotalPositions"), "0x00"],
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
