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

describe("open Lending positions", () => {
  const short = {
    q: max,
    proceeds: "500",
    collateral: "600",
    opened_at: "9767990",
    charge_by: "9768190",
    kind: "Lift",
    lifted_tao: "490",
    interest_base: { Some: "501" },
  };
  const long = {
    hotkey: key,
    lifted_tao: "21",
    lifted_alpha: "22",
    collateral: "23",
    opened_at: "9767970",
    charge_by: "9768170",
  };
  const noLongs = [item("LongPositions"), item("BuyLongPositions")];
  const noPositions = [item("Positions"), ...noLongs, item("HolderPositions")];
  const shortRow = item("Positions", short, 4);
  const holder = item("HolderPositions", ["Short", "4"]);
  const read = (rows: object[]) => fake(rows).readCard!(coldkey);
  const emptyPositions = {
    block_number: 9768000,
    shorts: [],
    longs: [],
    buy_longs: [],
  };

  test("reconciles all three sides by subnet and preserves exact units", async () => {
    const card = await read([
      ...empty,
      shortRow,
      item(
        "Positions",
        { ...short, kind: "Mint", lifted_tao: "0", interest_base: "None" },
        7,
      ),
      item("LongPositions", long, 11),
      item("BuyLongPositions", { ...long, lifted_tao: "25" }, 4),
      item("HolderPositions", [
        ["Long", "11"],
        ["Short", "4"],
        ["BuyLong", "4"],
        ["Short", "7"],
      ]),
    ]);
    const lift = {
      netuid: 4,
      opened_at_block: 9767990,
      charge_by_block: 9768190,
      funding: "lift",
      owed_alpha_rao: max,
      proceeds_tao_rao: "500",
      collateral_tao_rao: "600",
      lifted_tao_rao: "490",
      interest_base_tao_rao: "501",
    };
    const position = {
      netuid: 11,
      opened_at_block: 9767970,
      charge_by_block: 9768170,
      hotkey,
      lifted_tao_rao: "21",
      lifted_alpha_rao: "22",
      collateral_alpha_rao: "23",
    };
    assert.deepEqual(card.lending_positions, {
      block_number: 9768000,
      shorts: [
        lift,
        {
          ...lift,
          funding: "mint",
          netuid: 7,
          lifted_tao_rao: "0",
          interest_base_tao_rao: null,
        },
      ],
      longs: [position],
      buy_longs: [{ ...position, netuid: 4, lifted_tao_rao: "25" }],
    });
    assert.equal(card.lending?.block_number, 9768000);
  });

  test("empty maps, an explicit empty index and a singleton remain distinguishable from unavailable", async () => {
    for (const index of [
      item("HolderPositions"),
      item("HolderPositions", []),
    ]) {
      const card = await read([item("Positions"), ...noLongs, index]);
      assert.deepEqual(card.lending_positions, emptyPositions);
      assert.equal(card.lending, null);
    }
    const card = await read([
      ...empty,
      item("ShortFlowOpened", null, 2),
      shortRow,
      ...noLongs,
      holder,
    ]);
    assert.equal(card.lending, null);
    assert.equal(card.lending_positions?.shorts[0].netuid, 4);
    assert.equal(card.lending_positions?.shorts.length, 1);
    assert.deepEqual(await read(Array(4097).fill(shortRow)), {
      lending: null,
      lending_positions: null,
    });
  });

  test("missing maps, malformed positions and stale indexes leave the collateral observation intact", async () => {
    for (const rows of [
      noPositions.slice(1),
      [...noPositions, holder],
      [shortRow, ...noLongs, { ...holder, block: "9767999" }],
      [shortRow, ...noLongs, item("HolderPositions")],
      [shortRow, shortRow, ...noLongs, holder],
      [item("Positions"), ...noLongs, holder],
      ...[null, -1, 0, 0.1, 65536].map((netuid) => [
        { ...shortRow, netuid },
        ...noLongs,
        holder,
      ]),
      ...[
        null,
        "Short",
        ["Short"],
        [[1, "4"]],
        ["Short", 4],
        ["BuyLong", "4"],
        ["Short", "5"],
        [
          ["Short", "4"],
          ["Short", "4"],
        ],
      ].map((index) => [shortRow, ...noLongs, item("HolderPositions", index)]),
      ...[
        { kind: "Other" },
        { q: 4 },
        { lifted_tao: "18446744073709551616" },
        { interest_base: { Some: "-1" } },
        { opened_at: "9768001" },
        { charge_by: "9767989" },
        { charge_by: "4294967296" },
      ].map((patch) => [
        item("Positions", { ...short, ...patch }, 4),
        ...noLongs,
        holder,
      ]),
    ]) {
      const card = await read([...empty, ...rows]);
      assert.equal(card.lending?.block_number, 9768000);
      assert.equal(card.lending_positions, null);
    }
  });
});
