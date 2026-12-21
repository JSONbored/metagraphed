import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { selectedAccountLendingStore } from "../src/account-lending-store.ts";
import { createStateAccountLendingStore } from "../src/db/state-account-lending.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const coldkey = encodeAccountId32(new Uint8Array(32).fill(1))!;
const hotkey = encodeAccountId32(new Uint8Array(32).fill(2))!;
const key = "0x" + "02".repeat(32);
const max = "18446744073709551615";
const bits = "340282366920938463463374607431768211455";

const item = (name: string, value?: unknown, netuid: number | null = null) => ({
  item: name,
  block: "9768000",
  netuid,
  hotkey: name === "RootStakeLockedTotal" ? key : null,
  value: JSON.stringify(value) ?? null,
});

const empty = [
  item("ShortRootCollateral"),
  item("RootStakeLockedTotal"),
  item("ShortFlowOpened"),
  item("LongFlowOpened"),
];

function fake(rows: object[]) {
  return createStateAccountLendingStore({
    async query<T>(sql: string, values?: unknown[]) {
      assert.deepEqual(values, ["01".repeat(32), "01".repeat(32)]);
      assert.match(sql, /v\.accounts @> ARRAY\[decode\(\?, 'hex'\)\]/);
      assert.match(sql, /v\.accounts\[1\] = decode\(\?, 'hex'\)/);
      assert.match(sql, /LIMIT 4097$/);
      return rows as T[];
    },
  });
}

describe("the account lending observation", () => {
  test("absence, bad configuration and an invalid coldkey are distinct", async () => {
    for (const env of [null, 1, {}])
      assert.equal(selectedAccountLendingStore(env), null);
    for (const bad of [false, 1, {}, { read: 1 }])
      assert.throws(
        () => selectedAccountLendingStore({ ACCOUNT_LENDING_STORE: bad }),
        /Invalid native account lending store/,
      );
    const store = fake([]);
    assert.equal(
      selectedAccountLendingStore({ ACCOUNT_LENDING_STORE: store }),
      store,
    );
    await assert.rejects(store.read("bad"), /Invalid native lending coldkey/);
  });

  test("a missing, mixed or truncated pass cannot report an empty reading", async () => {
    for (const rows of [
      [],
      empty.slice(1),
      [...empty.slice(0, 3), { ...empty[3], block: "9768001" }],
      [...empty, ...Array(4093).fill(empty[0])],
    ])
      assert.equal(await fake(rows).read(coldkey), null);
  });

  test("combines clocks by subnet, preserving zero and the full u128 and u64 ranges", async () => {
    const first = "18446744073709551614";
    const read = await fake([
      item("ShortRootCollateral", { hotkey: key, locked: first }, 4),
      item("LongFlowOpened", { bits: "0" }, 7),
      item("ShortFlowOpened", { bits }, 7),
      item("ShortRootCollateral", { hotkey: key, locked: "1" }, 7),
      item("LongFlowOpened", { bits: "5" }, 12),
      item("RootStakeLockedTotal", max),
    ]).read(coldkey);
    assert.deepEqual(read, {
      block_number: 9_768_000,
      short_root_collateral: [
        { netuid: 4, hotkey, locked_rao: first },
        { netuid: 7, hotkey, locked_rao: "1" },
      ],
      root_stake_locked_totals: [{ hotkey, locked_rao: max }],
      flow_clocks: [
        {
          netuid: 7,
          short_opened_u64f64_bits: bits,
          long_opened_u64f64_bits: "0",
        },
        {
          netuid: 12,
          short_opened_u64f64_bits: null,
          long_opened_u64f64_bits: "5",
        },
      ],
    });
  });

  test("checks totals per hotkey and retains an explicit zero", async () => {
    const lock = item("ShortRootCollateral", { hotkey: key, locked: "7" }, 3);
    const wrong = item("RootStakeLockedTotal", "6");
    for (const rows of [
      [lock, wrong],
      [lock, empty[1]],
      [empty[0], wrong],
      [
        lock,
        {
          ...item("RootStakeLockedTotal", "7"),
          hotkey: "0x" + "03".repeat(32),
        },
      ],
    ])
      assert.equal(
        await fake([...rows, ...empty.slice(2)]).read(coldkey),
        null,
      );
    const read = await fake([
      empty[0],
      item("RootStakeLockedTotal", "0"),
      ...empty.slice(2),
    ]).read(coldkey);
    assert.deepEqual(read?.root_stake_locked_totals, [
      { hotkey, locked_rao: "0" },
    ]);
  });

  test("invalid values cannot silently remove collateral or a tracked debit", async () => {
    for (const block of ["-1", "broken"]) {
      await assert.rejects(
        fake(empty.map((row) => ({ ...row, block }))).read(coldkey),
        /Invalid lending observation/,
      );
    }
    const short = item("ShortFlowOpened", { bits: "1" }, 1);
    await assert.rejects(
      fake([...empty, short, short]).read(coldkey),
      /Duplicate lending entry/,
    );
    for (const netuid of [null, -1, 0.1, 65536]) {
      await assert.rejects(
        fake([...empty, { ...short, netuid }]).read(coldkey),
        /Invalid lending subnet/,
      );
    }
    for (const row of [
      item("ShortRootCollateral", null, 1),
      item("ShortRootCollateral", { hotkey: "0x0", locked: "1" }, 1),
      item("ShortRootCollateral", { hotkey: key, locked: 1 }, 1),
      item("RootStakeLockedTotal", (BigInt(max) + 1n).toString()),
      item("ShortFlowOpened", null, 1),
      item("LongFlowOpened", { bits: (BigInt(bits) + 1n).toString() }, 1),
      item("LongFlowOpened", { bits: 1 }, 1),
    ])
      await assert.rejects(
        fake([...empty, row]).read(coldkey),
        /Invalid lending/,
      );
  });
});
