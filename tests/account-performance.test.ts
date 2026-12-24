// One account's value, reconciled: the classification of its events, the
// valuation, the identity and its residual, gains by lot, and the decline.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  accountMovements,
  buildAccountPerformance,
  declineAccountPerformance,
  subnetGain,
  type GainHistory,
  type PerformanceEvent,
  type PerformanceInput,
} from "../src/account-performance.ts";
import type { PerformanceStateRead } from "../src/account-performance-store.ts";
import { AccountPerformanceArtifactSchema } from "../schemas-src/routes/account-performance.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { subnetAccountSs58 } from "../src/subnet-accounts.ts";

const address = (byte: number) =>
  encodeAccountId32(new Uint8Array(32).fill(byte)) as string;
const ME = address(1);
const OTHER = address(2);
const V = address(3);
const W = address(4);
const MINE = address(5);
const POOL = subnetAccountSs58(7)!;
const ROOT = subnetAccountSs58(0)!;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 3);

let nextEvent = 0;
/** One event of its own extrinsic unless told otherwise. */
const event = (
  kind: string,
  block: number,
  rest: Partial<PerformanceEvent> = {},
): PerformanceEvent => ({
  block,
  event: nextEvent++,
  extrinsic: 1,
  ms: T0 + block * 1000,
  kind,
  hotkey: null,
  coldkey: ME,
  netuid: null,
  tao: 0,
  alpha: null,
  fee: 0,
  ...rest,
});
const transfer = (
  block: number,
  from: string,
  to: string,
  tao: number,
  rest: Partial<PerformanceEvent> = {},
) => event("Transfer", block, { hotkey: from, coldkey: to, tao, ...rest });
const added = (
  block: number,
  tao: number,
  alpha: number | null,
  rest: Partial<PerformanceEvent> = {},
) => event("StakeAdded", block, { hotkey: V, netuid: 7, tao, alpha, ...rest });
const removed = (
  block: number,
  tao: number,
  alpha: number | null,
  rest: Partial<PerformanceEvent> = {},
) =>
  event("StakeRemoved", block, { hotkey: V, netuid: 7, tao, alpha, ...rest });

const NO_GAINS: GainHistory = { unavailable: null, events: [] };

/** Three marks a day apart at blocks 100, 200 and 300. */
function input(
  state: Partial<PerformanceStateRead> = {},
  rest: Partial<PerformanceInput> = {},
): PerformanceInput {
  return {
    ss58: ME,
    window: "7d",
    requestedFrom: T0,
    marks: [100, 200, 300].map((block, i) => ({ block, ms: T0 + i * DAY })),
    events: [],
    autoStaked: new Map(),
    gains: NO_GAINS,
    delegated: null,
    ...rest,
    state: {
      stake_from: 50,
      overflow: false,
      positions: [],
      holdings: [],
      rates: [],
      balances: [0, 1, 2].map((mark) => ({ mark, rao: 100e9, seen: 1 })),
      prices: [],
      usd: [],
      tenures: [{ netuid: 7, from: 10, to: null }],
      pools: [],
      owned_hotkeys: [],
      owned_named: [],
      ...state,
    },
  };
}

/** One position held with `shares` at each mark, at `rates` and `prices`. */
function position(
  shares: number[],
  rates: (number | null)[],
  prices: (number | null)[],
  { hotkey = V, netuid = 7, owned = false } = {},
): Partial<PerformanceStateRead> {
  return {
    positions: [{ hotkey, netuid, owned }],
    holdings: shares.map((count, mark) => ({
      position: 0,
      mark,
      shares: count * 1e9,
      seen: 1,
    })),
    rates: rates.flatMap((rate, mark) =>
      rate === null ? [] : [{ position: 0, mark, rate, block: 90 + mark }],
    ),
    prices: prices.flatMap((price, mark) =>
      price === null ? [] : [{ netuid, mark, price }],
    ),
  };
}

function build(given: PerformanceInput) {
  const answer = buildAccountPerformance(given);
  AccountPerformanceArtifactSchema.parse(answer);
  if (answer.reconciliation) {
    // Every signed component and the residual reach the ending value.
    const parts = answer.reconciliation;
    const sum = Object.entries(parts)
      .filter(([key]) => key !== "end_tao" && key !== "residual_share")
      .reduce((total, [, tao]) => total + tao!, 0);
    assert.ok(Math.abs(sum - parts.end_tao) < 1e-6, `${sum}`);
    for (const row of answer.positions)
      assert.ok(
        Math.abs(
          row.begin_tao +
            row.net_flow_tao +
            row.rewards_tao +
            row.market_tao +
            row.swap_fees_tao +
            row.unattributed_tao -
            row.end_tao,
        ) < 1e-6,
      );
  }
  return answer;
}

describe("accountMovements", () => {
  const kinds = (events: PerformanceEvent[]) =>
    accountMovements(events, ME).map((move) => [move.row.kind, move.row.tao]);

  test("a purchase's TAO leg is not a withdrawal, nor a sale's a deposit", () => {
    assert.deepEqual(
      kinds([
        event("Withdraw", 1, { tao: 0.003 }),
        transfer(1, ME, POOL, 10),
        added(1, 10, 100, { fee: 0.005 }),
        event("Deposit", 1, { tao: 0.001 }),
      ]),
      [
        ["fee", -0.002],
        ["buy", -10],
      ],
    );
    const [sale] = accountMovements(
      [transfer(2, POOL, ME, 9), removed(2, 9, 100, { fee: 0.05 })],
      ME,
    );
    assert.equal(sale!.row.kind, "sell");
    // The alpha fee leaves the stake with the alpha sold.
    assert.equal(sale!.row.alpha, -100.05);
    assert.equal(sale!.cash, 9);
    assert.equal(sale!.external, 0);
  });

  test("stake moved between hotkeys in one subnet is a move, not a trade", () => {
    const moves = accountMovements(
      [
        removed(1, 5, 50, { event: 900 }),
        added(1, 5, 50, { event: 901, hotkey: W }),
      ],
      ME,
    );
    assert.deepEqual(
      moves.map((move) => [move.row.kind, move.row.alpha, move.row.tao]),
      [
        ["move_out", -50, -5],
        ["move_in", 50, 5],
      ],
    );
    assert.ok(moves.every((move) => move.cash === 0 && move.external === 0));
    // Each condition of the pair matters: a gap in events, another subnet,
    // another amount.
    for (const other of [
      { event: 903 },
      { event: 901, netuid: 8 },
      { event: 901, tao: 6 },
      { event: 901, alpha: 51 },
    ])
      assert.deepEqual(
        accountMovements(
          [removed(1, 5, 50, { event: 900 }), added(1, 5, 50, other)],
          ME,
        ).map((move) => move.row.kind),
        ["stake_sent", "stake_received"],
      );
  });

  test("two sales on chain: the pool fee is alpha, beside the net amount", () => {
    const SN1 = subnetAccountSs58(1)!;
    const on = { netuid: 1, hotkey: V };
    const moves = (events: PerformanceEvent[]) =>
      accountMovements(events, ME).map(({ row, cash, external }) => [
        row.kind,
        row.hotkey,
        row.alpha,
        row.tao,
        cash,
        external,
      ]);
    // Extrinsic 9718676-4, an unstake_all: TAO in, 63.07 alpha swapped, and the
    // event's sixth field taken as the fee.
    assert.deepEqual(
      moves([
        event("Withdraw", 9_718_676, { tao: 0.000102109 }),
        transfer(9_718_676, SN1, ME, 0.318115791),
        removed(9_718_676, 0.318115791, 63.07135662, {
          ...on,
          fee: 0.031775438,
        }),
        event("Deposit", 9_718_676),
      ]),
      [
        ["fee", null, null, -0.000102109, -0.000102109, 0],
        ["sell", V, -63.103132058, 0.318115791, 0.318115791, 0],
      ],
    );
    // Extrinsic 9629071-10, a batch: 49.999999992 alpha moved to another
    // hotkey and sold there. The sale and its fee are exactly what arrived.
    const batch = moves([
      event("Withdraw", 9_629_071, { tao: 0.001039559, event: 185 }),
      removed(9_629_071, 0.26494229, 49.999999992, { ...on, event: 186 }),
      added(9_629_071, 0.26494229, 49.999999992, {
        ...on,
        hotkey: W,
        event: 187,
      }),
      transfer(9_629_071, SN1, ME, 0.264805495, { event: 190 }),
      removed(9_629_071, 0.264805495, 49.974822606, {
        ...on,
        hotkey: W,
        event: 192,
        fee: 0.025177386,
      }),
      event("Deposit", 9_629_071, { event: 195 }),
    ]);
    assert.deepEqual(batch, [
      ["fee", null, null, -0.001039559, -0.001039559, 0],
      ["move_out", V, -49.999999992, -0.26494229, 0, 0],
      ["move_in", W, 49.999999992, 0.26494229, 0, 0],
      ["sell", W, -49.999999992, 0.264805495, 0.264805495, 0],
    ]);
  });

  test("external transfers, stake transfers, claims, payments and credits", () => {
    assert.deepEqual(
      kinds([
        transfer(1, OTHER, ME, 4),
        transfer(2, ME, OTHER, 3),
        transfer(3, ME, ME, 9),
        removed(4, 2, 20),
        added(5, 1, 10),
        event("BasketClaimed", 6, { hotkey: V, tao: 0.5 }),
        transfer(7, ME, POOL, 0.03),
        transfer(8, POOL, ME, 0.02),
        event("Deposit", 9, { tao: 0.25, extrinsic: null }),
        event("Withdraw", 10, { tao: 1 }),
        event("Deposit", 10, { tao: 1 }),
        removed(11, 0, null),
      ]),
      [
        ["deposit", 4],
        ["withdrawal", -3],
        ["stake_sent", -2],
        ["stake_received", 1],
        ["root_claim", 0.5],
        ["protocol_payment", -0.03],
        ["protocol_payment", 0.02],
        ["credit", 0.25],
        ["stake_sent", 0],
      ],
    );
  });
});

describe("buildAccountPerformance", () => {
  test("a held position splits pool growth from price change", () => {
    const answer = build(
      input(
        {
          ...position([100, 100, 100], [1, 1.01, 1.02], [0.5, 0.5, 0.6]),
          usd: [
            { mark: 0, usd: 200 },
            { mark: 2, usd: 250 },
          ],
          pools: [
            {
              netuid: 7,
              tao_in: 1000,
              alpha_in: 2000,
              fee: 0.0005,
              observed_ms: T0,
            },
          ],
        },
        { gains: NO_GAINS },
      ),
    );
    const parts = answer.reconciliation!;
    assert.equal(parts.begin_tao, 150);
    assert.equal(parts.end_tao, 161.2);
    // 1 alpha a day: 0.5 at the second mark's price, 0.6 at the third's.
    assert.equal(parts.pool_growth_tao, 1.1);
    assert.equal(parts.market_tao, 10.1);
    assert.equal(parts.residual_tao, 0);
    assert.equal(parts.residual_share, 0);
    assert.equal(answer.begin!.value_usd, 30_000);
    assert.equal(answer.points[1]!.value_usd, null);
    assert.equal(answer.end!.largest_netuid, 7);
    assert.equal(answer.end!.subnet_count, 1);
    assert.ok(answer.end!.hhi! > 0.5 && answer.end!.hhi! < 1);
    assert.equal(answer.benchmark!.held_tao, 150);
    assert.equal(answer.benchmark!.difference_tao, 11.2);
    assert.ok(Math.abs(answer.benchmark!.difference_usd! - 2800) < 1e-6);
    assert.ok(
      Math.abs(answer.benchmark!.time_weighted_return! - 11.2 / 150) < 1e-12,
    );
    assert.equal(answer.coverage!.truncated, false);
    assert.equal(answer.coverage!.oldest_pool_block, 92);
    assert.deepEqual(
      answer.rewards.map((row) => [row.to_block, row.kind, row.alpha]),
      [
        [300, "pool_growth", 1],
        [200, "pool_growth", 1],
      ],
    );
    // Selling 102 alpha into a 2,000-alpha pool returns less than the mark.
    const exit = answer.exit_estimate!;
    assert.ok(exit.value_tao! < 161.2 && exit.value_tao! > 140);
    assert.equal(exit.pools_observed_at, new Date(T0).toISOString());
    assert.ok(exit.price_impact_tao! < 0);
    assert.equal(exit.value_usd, exit.value_tao! * 250);
  });

  test("a purchase observed late is added from its events, once", () => {
    // Bought at block 150. The shares pass before the second mark missed it,
    // the third holds it.
    const events = [
      transfer(150, ME, POOL, 10),
      added(150, 10, 20, { fee: 0.01 }),
    ];
    const given = position([0, 0, 20], [null, null, 1], [0.5, 0.5, 0.5]);
    given.holdings = given.holdings!.filter((row) => row.mark === 2);
    given.holdings[0]!.seen = 250;
    given.balances = [
      { mark: 0, rao: 100e9, seen: 1 },
      { mark: 1, rao: 90e9, seen: 180 },
      { mark: 2, rao: 90e9, seen: 180 },
    ];
    const answer = build(input(given, { events }));
    assert.equal(answer.points[1]!.value_tao, 100);
    const parts = answer.reconciliation!;
    assert.equal(parts.deposits_tao, 0);
    assert.equal(parts.withdrawals_tao, 0);
    assert.equal(parts.swap_fees_tao, -0.01);
    assert.equal(parts.market_tao, 0.01);
    assert.equal(parts.residual_tao, 0);
    assert.equal(answer.transaction_count, 1);
    assert.equal(answer.positions[0]!.net_flow_tao, 10);
    assert.equal(answer.positions[0]!.begin_tao, 0);
  });

  test("a sale with an alpha fee, and external flows against holding TAO", () => {
    const events = [
      transfer(110, OTHER, ME, 7),
      transfer(120, ME, OTHER, 2),
      transfer(150, POOL, ME, 4.9),
      removed(150, 4.9, 9.99, { fee: 0.01 }),
      event("Withdraw", 160, { tao: 0.001 }),
    ];
    const given = position([100, 90, 90], [1, 1, 1], [0.5, 0.5, 0.5]);
    given.holdings![1]!.seen = 170;
    given.holdings![2]!.seen = 170;
    given.balances = [
      { mark: 0, rao: 100e9, seen: 1 },
      { mark: 1, rao: 109.899e9, seen: 170 },
      { mark: 2, rao: 109.899e9, seen: 170 },
    ];
    const answer = build(input(given, { events }));
    const parts = answer.reconciliation!;
    assert.equal(parts.deposits_tao, 7);
    assert.equal(parts.withdrawals_tao, -2);
    assert.equal(parts.transaction_fees_tao, -0.001);
    assert.equal(parts.swap_fees_tao, -0.005);
    assert.equal(parts.market_tao, -0.095);
    assert.equal(parts.residual_tao, 0);
    assert.equal(answer.benchmark!.held_tao, 155);
    assert.equal(answer.benchmark!.held_usd, null);
    assert.equal(answer.benchmark!.difference_usd, null);
    // No pool reading: what a sale returns is unknown, never the mark.
    assert.equal(answer.exit_estimate!.value_tao, null);
    assert.equal(answer.exit_estimate!.value_usd, null);
    assert.equal(answer.exit_estimate!.price_impact_tao, null);
  });

  test("credits with no stake event: owned, auto-staked, and unexplained", () => {
    const shares = (owned: boolean) =>
      position([100, 110, 110], [1, 1, 1], [0.5, 0.5, 0.5], {
        owned,
        hotkey: owned ? MINE : V,
      });
    const own = build(input(shares(true))).reconciliation!;
    assert.equal(own.own_hotkey_tao, 5);
    assert.equal(own.residual_tao, 0);
    // Events explain 6 of the 10 alpha credited: the rest stays unexplained.
    const auto = build(
      input(shares(false), { autoStaked: new Map([[7, 6]]) }),
    ).reconciliation!;
    assert.equal(auto.auto_staked_tao, 3);
    assert.equal(auto.residual_tao, 2);
    const bare = build(input(shares(false)));
    assert.equal(bare.reconciliation!.residual_tao, 5);
    assert.equal(bare.positions[0]!.unattributed_tao, 5);
    // An owned hotkey that lost stake is not a negative reward.
    const lost = build(
      input(
        position([100, 90, 90], [1, 1, 1], [0.5, 0.5, 0.5], { owned: true }),
      ),
    ).reconciliation!;
    assert.equal(lost.own_hotkey_tao, 0);
    assert.equal(lost.residual_tao, -5);
  });

  /** Two positions on one subnet: `a` and `b` alpha at each mark, price 0.5. */
  const pair = (a: number[], b: number[]): Partial<PerformanceStateRead> => ({
    positions: [
      { hotkey: MINE, netuid: 7, owned: true },
      { hotkey: W, netuid: 7, owned: true },
    ],
    holdings: [a, b].flatMap((alpha, at) =>
      alpha.map((shares, mark) => ({
        position: at,
        mark,
        shares: shares * 1e9,
        seen: 1,
      })),
    ),
    rates: [0, 1].flatMap((at) =>
      [0, 1, 2].map((mark) => ({
        position: at,
        mark,
        rate: 1,
        block: 90 + mark,
      })),
    ),
    prices: [0, 1, 2].map((mark) => ({ netuid: 7, mark, price: 0.5 })),
  });

  test("stake taken over by a coldkey swap is received, never a reward", () => {
    const answer = build(
      input(pair([0, 100, 100], [0, 0, 0]), {
        events: [
          event("ColdkeySwapped", 150, { hotkey: ME, coldkey: OTHER }),
          // One before the first mark has nothing left to explain.
          event("ColdkeySwapped", 60, { hotkey: ME, coldkey: OTHER }),
        ],
      }),
    );
    const parts = answer.reconciliation!;
    assert.equal(parts.own_hotkey_tao, 0);
    assert.equal(parts.stake_received_tao, 50);
    assert.equal(parts.residual_tao, 0);
    assert.equal(answer.benchmark!.difference_tao, 0);
    assert.equal(answer.benchmark!.time_weighted_return, 0);
    assert.deepEqual(answer.rewards, []);
    assert.deepEqual(
      answer.transactions.map((row) => [
        row.kind,
        row.netuid,
        row.hotkey,
        row.counterparty,
        row.alpha,
        row.tao,
      ]),
      [["stake_received", 7, MINE, OTHER, 100, 50]],
    );
  });

  test("stake given up in a coldkey swap is sent", () => {
    const answer = build(
      input(pair([100, 0, 0], [0, 0, 0]), {
        events: [event("ColdkeySwapped", 150, { hotkey: OTHER, coldkey: ME })],
      }),
    );
    const parts = answer.reconciliation!;
    assert.equal(parts.stake_sent_tao, -50);
    assert.equal(parts.residual_tao, 0);
    assert.equal(answer.transactions[0]!.counterparty, OTHER);
  });

  test("a hotkey swap moves the stake, and leaves only what was earned", () => {
    for (const [kind, netuid] of [
      ["HotkeySwapped", null],
      ["HotkeySwappedOnSubnet", 7],
    ] as const) {
      const answer = build(
        input(pair([100, 0, 0], [0, 104, 104]), {
          events: [event(kind, 150, { hotkey: W, netuid })],
        }),
      );
      const parts = answer.reconciliation!;
      assert.equal(parts.own_hotkey_tao, 2);
      assert.equal(parts.residual_tao, 0);
      assert.deepEqual(
        answer.transactions.map((row) => [row.kind, row.hotkey, row.alpha]),
        [
          ["move_in", W, 100],
          ["move_out", MINE, -100],
        ],
      );
    }
    // Another subnet's swap, or one with nothing given up, explains nothing.
    for (const given of [
      input(pair([100, 0, 0], [0, 100, 100]), {
        events: [event("HotkeySwappedOnSubnet", 150, { hotkey: W, netuid: 8 })],
      }),
      input(pair([100, 100, 100], [0, 100, 100]), {
        events: [event("HotkeySwapped", 150, { hotkey: W })],
      }),
    ]) {
      const answer = build(given);
      assert.equal(answer.reconciliation!.own_hotkey_tao, 50);
      assert.deepEqual(answer.transactions, []);
    }
  });

  test("a hotkey swap explains no more than the stake given up", () => {
    // Subnet 7 gives up 100 alpha and three positions begin with 120; subnet 8
    // loses 20 in the same step, which no position of its own took.
    const alpha: [string, number, number[]][] = [
      [MINE, 7, [100, 0, 0]],
      [MINE, 8, [20, 0, 0]],
      [W, 7, [0, 60, 60]],
      [V, 7, [0, 50, 50]],
      [OTHER, 7, [0, 10, 10]],
    ];
    const answer = build(
      input(
        {
          positions: alpha.map(([hotkey, netuid]) => ({
            hotkey,
            netuid,
            owned: true,
          })),
          holdings: alpha.flatMap(([, , held], at) =>
            held.map((shares, mark) => ({
              position: at,
              mark,
              shares: shares * 1e9,
              seen: 1,
            })),
          ),
          rates: alpha.flatMap((_, at) =>
            [0, 1, 2].map((mark) => ({
              position: at,
              mark,
              rate: 1,
              block: 90 + mark,
            })),
          ),
          prices: [7, 8].flatMap((netuid) =>
            [0, 1, 2].map((mark) => ({ netuid, mark, price: 0.5 })),
          ),
          tenures: [7, 8].map((netuid) => ({ netuid, from: 10, to: null })),
        },
        { events: [event("HotkeySwapped", 150, { hotkey: W })] },
      ),
    );
    assert.equal(answer.reconciliation!.own_hotkey_tao, 10);
    assert.equal(answer.reconciliation!.residual_tao, -10);
    assert.deepEqual(
      answer.transactions
        .filter((row) => row.kind === "move_in")
        .map((row) => [row.hotkey, row.alpha]),
      [
        [V, 40],
        [W, 60],
      ],
    );
  });

  test("lending collateral is sent and comes back, and rewards stay rewards", () => {
    // 60 of 100 alpha is locked for a long and 58 of it comes back; the owned
    // position earns 1 beside each. The other one on the subnet has no part.
    const given = pair([5, 5, 5], [100, 41, 100]);
    for (const row of given.holdings!)
      row.seen = row.position === 1 ? [90, 190, 290][row.mark]! : 1;
    const answer = build(
      input(given, {
        events: [
          event("BuyLongOpened", 150, { netuid: 7, alpha: 60 }),
          event("BuyLongClosed", 250, { netuid: 7, alpha: 58 }),
          // Nothing went back to the stake.
          event("BuyLongExpired", 260, { netuid: 7, alpha: 0 }),
          // Past the last mark, and of a subnet the account holds nothing on.
          event("LongOpened", 350, { netuid: 7, alpha: 9 }),
          event("LongOpened", 150, { netuid: 9, alpha: 9 }),
        ],
      }),
    );
    const parts = answer.reconciliation!;
    assert.equal(parts.stake_sent_tao, -30);
    assert.equal(parts.stake_received_tao, 29);
    assert.equal(parts.own_hotkey_tao, 1);
    assert.equal(parts.residual_tao, 0);
    assert.deepEqual(
      answer.transactions.map((row) => [
        row.kind,
        row.netuid,
        row.hotkey,
        row.counterparty,
        row.alpha,
        row.tao,
      ]),
      [
        ["stake_received", 7, W, null, 58, 29],
        ["stake_sent", 7, W, null, -60, -30],
      ],
    );
  });

  test("a long opened and closed between two marks is one position's", () => {
    const given = pair([80, 80, 80], [70, 69, 69]);
    for (const row of given.holdings!)
      if (row.position === 1 && row.mark > 0) row.seen = 190;
    const answer = build(
      input(given, {
        events: [
          // A stake event in the same step is no part of the change it shows.
          added(110, 5, 10, { hotkey: W }),
          event("LongOpened", 150, { netuid: 7, alpha: 50 }),
          event("LongClosed", 160, { netuid: 7, alpha: 39 }),
        ],
      }),
    );
    assert.equal(answer.reconciliation!.residual_tao, 0);
    assert.deepEqual(
      answer.transactions
        .filter((row) => row.kind.startsWith("stake_"))
        .map((row) => [row.kind, row.hotkey, row.alpha]),
      [
        ["stake_received", W, 39],
        ["stake_sent", W, -50],
        ["stake_received", W, 10],
      ],
    );
  });

  test("collateral locked after the last observation leaves the mark too", () => {
    const at = (block: number) =>
      build(
        input(pair([100, 100, 100], [10, 10, 10]), {
          events: [event("BuyLongOpened", block, { netuid: 7, alpha: 60 })],
        }),
      );
    const answer = at(150);
    assert.deepEqual(
      answer.points.map((point) => point.alpha_tao),
      [55, 25, 25],
    );
    assert.equal(answer.reconciliation!.stake_sent_tao, -30);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    assert.equal(answer.transactions[0]!.hotkey, MINE);
    // Before the first mark it is no flow of the window, but it is gone.
    const before = at(60);
    assert.deepEqual(
      before.points.map((point) => point.alpha_tao),
      [25, 25, 25],
    );
    assert.deepEqual(before.transactions, []);
  });

  test("burned stake is spent, and what the hotkey earned beside it is whole", () => {
    // 40 of 100 alpha is burned on an owned hotkey that earned 5 meanwhile.
    const given = position([100, 65, 65], [1, 1, 1], [0.5, 0.5, 0.5], {
      owned: true,
    });
    given.holdings![1]!.seen = 190;
    given.holdings![2]!.seen = 290;
    for (const kind of ["AlphaBurned", "AlphaRecycled"]) {
      const answer = build(
        input(given, {
          events: [event(kind, 150, { hotkey: V, netuid: 7, alpha: 40 })],
        }),
      );
      const parts = answer.reconciliation!;
      assert.equal(parts.stake_burned_tao, -20);
      assert.equal(parts.stake_sent_tao, 0);
      assert.equal(parts.own_hotkey_tao, 2.5);
      assert.equal(parts.residual_tao, 0);
      // It went to nobody: it counts against holding TAO, as a payment does.
      assert.equal(answer.benchmark!.difference_tao, -17.5);
      assert.deepEqual(
        answer.transactions.map((row) => [
          row.kind,
          row.netuid,
          row.hotkey,
          row.counterparty,
          row.alpha,
          row.tao,
        ]),
        [["stake_burned", 7, V, null, -40, -20]],
      );
    }
  });

  test("stake bought and burned at once is not held, seen or not", () => {
    // Nothing observed since: the purchase is replayed, so the burn must be.
    const answer = build(
      input(
        { prices: [0, 1, 2].map((mark) => ({ netuid: 7, mark, price: 0.5 })) },
        {
          events: [
            transfer(250, ME, POOL, 10, { event: 700 }),
            added(250, 10, 20, { event: 701 }),
            event("AlphaBurned", 250, {
              event: 702,
              hotkey: V,
              netuid: 7,
              alpha: 20,
            }),
          ],
        },
      ),
    );
    assert.equal(answer.end!.alpha_tao, 0);
    assert.equal(answer.reconciliation!.stake_burned_tao, -10);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    assert.deepEqual(
      answer.positions.map((row) => row.end_alpha),
      [0],
    );
  });

  test("a pool that emptied and began again credits no growth it did not pay", () => {
    // All 100 alpha leaves at 150; the pool then restarts at a rate 1e9 times
    // the dust it was left at.
    const answer = build(
      input(position([100, 0, 0], [1e-9, 1, 1], [0.5, 0.5, 0.5]), {
        events: [removed(150, 5e-8, 1e-7), transfer(150, POOL, ME, 5e-8)],
      }),
    );
    assert.equal(answer.reconciliation!.pool_growth_tao, 0);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    assert.deepEqual(answer.rewards, []);
  });

  test("stake that arrives in a restarted pool earns nothing from the restart", () => {
    // Dust was held at a rate the pool left behind; 10 alpha arrives after.
    const given = position([100, 10, 10], [1e-9, 1, 1], [0.5, 0.5, 0.5]);
    given.holdings![1]!.seen = 190;
    given.holdings![2]!.seen = 290;
    const answer = build(
      input(given, { events: [added(150, 5, 10, { event: 900 })] }),
    );
    assert.equal(answer.reconciliation!.pool_growth_tao, 0);
    // Only the dust is gone.
    assert.equal(answer.reconciliation!.residual_tao, -5e-8);
  });

  test("stake that left during a step earned what it gained, not the whole step's", () => {
    // 100 alpha earned 1 before 81 of it left; the rate then rose 10% in all.
    const given = position([100, 20 / 1.1, 20 / 1.1], [1, 1.1, 1.1], [1, 1, 1]);
    given.holdings![1]!.seen = 190;
    given.holdings![2]!.seen = 290;
    const answer = build(
      input(given, {
        events: [removed(150, 81, 81), transfer(150, POOL, ME, 81)],
      }),
    );
    assert.equal(answer.reconciliation!.pool_growth_tao, 1);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    // With no stake leaving, a change the pool does not explain stays shown.
    const lost = build(input(given));
    assert.equal(lost.reconciliation!.pool_growth_tao, 10);
    assert.equal(lost.reconciliation!.residual_tao, -90);
  });

  test("stake bought during a step earned from then, the step's rise at most", () => {
    // Nothing held at the start; 100 alpha bought, and the rate rose 1%.
    const bought = (alpha: number) => {
      const given = position(
        [0, alpha / 1.01, alpha / 1.01],
        [1, 1.01, 1.01],
        [1, 1, 1],
      );
      given.holdings![1]!.seen = 190;
      given.holdings![2]!.seen = 290;
      return build(
        input(given, {
          events: [added(150, 100, 100), transfer(150, ME, POOL, 100)],
        }),
      );
    };
    const half = bought(100.5);
    assert.equal(half.reconciliation!.pool_growth_tao, 0.5);
    assert.equal(half.reconciliation!.residual_tao, 0);
    assert.equal(half.rewards[0]!.kind, "pool_growth");
    // More than the pool could have paid it: the rest stays unexplained.
    const more = bought(103);
    assert.equal(more.reconciliation!.pool_growth_tao, 1);
    assert.equal(more.reconciliation!.residual_tao, 2);
  });

  test("a holding is never negative: what left beyond it had been earned", () => {
    // 100 was observed at the start; 130 has left since.
    const answer = build(
      input(
        position([100, 100, 100], [1, 1, 1], [0.5, 0.5, 0.5], { owned: true }),
        { events: [removed(150, 65, 130), transfer(150, POOL, ME, 65)] },
      ),
    );
    assert.equal(answer.end!.alpha_tao, 0);
    assert.equal(answer.positions[0]!.end_alpha, 0);
    assert.equal(answer.reconciliation!.own_hotkey_tao, 15);
    assert.equal(answer.reconciliation!.residual_tao, 0);
  });

  test("an own miner's emission sold before a mark saw it is its reward", () => {
    // No mark observed the hotkey holding: 16 alpha arrived and left, twice.
    const sold = (owned_named: string[]) =>
      build(
        input(
          {
            prices: [0, 1, 2].map((mark) => ({ netuid: 7, mark, price: 0.5 })),
            owned_named,
          },
          {
            events: [150, 250].flatMap((block) => [
              removed(block, 8, 16, { hotkey: MINE }),
              transfer(block, POOL, ME, 8),
            ]),
          },
        ),
      );
    const own = sold([MINE]);
    assert.equal(own.positions[0]!.own_hotkey, true);
    assert.equal(own.reconciliation!.own_hotkey_tao, 16);
    assert.equal(own.reconciliation!.residual_tao, 0);
    assert.deepEqual(
      own.rewards.map((reward) => [reward.kind, reward.hotkey, reward.alpha]),
      [
        ["own_hotkey", MINE, 16],
        ["own_hotkey", MINE, 16],
      ],
    );
    // Another account's hotkey: the same sales stay unexplained.
    const other = sold([]);
    assert.equal(other.positions[0]!.own_hotkey, false);
    assert.equal(other.reconciliation!.own_hotkey_tao, 0);
    assert.equal(other.reconciliation!.residual_tao, 16);
  });

  test("a short's draw leaves the root stake it names", () => {
    const given = position([50, 48, 48], [1, 1, 1], [], { netuid: 0 });
    given.holdings![1]!.seen = 160;
    given.holdings![2]!.seen = 160;
    const drawn = (hotkey: string) =>
      build(
        input(given, {
          events: [
            event("ShortRootCollateralDrawn", 150, {
              hotkey,
              netuid: 7,
              alpha: 2,
            }),
          ],
        }),
      );
    const answer = drawn(V);
    assert.equal(answer.reconciliation!.stake_sent_tao, -2);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    assert.equal(answer.transactions[0]!.netuid, 0);
    // Another hotkey's draw is not this position's.
    assert.equal(drawn(W).reconciliation!.residual_tao, -2);
  });

  test("collateral is priced at the step's end, else its start, else not", () => {
    const sent = (prices: (number | null)[], rates: (number | null)[]) => {
      const given = position([100, 100, 40], rates, prices);
      given.holdings![2]!.seen = 290;
      return build(
        input(given, {
          events: [event("LongOpened", 150, { netuid: 7, alpha: 60 })],
        }),
      );
    };
    // The mark between has no price, so the step it is part of starts at 100.
    const from = sent([0.5, null, 0.5], [1, 1, 1]);
    assert.equal(from.points[1]!.unavailable, "price_missing");
    assert.equal(from.reconciliation!.stake_sent_tao, -30);
    // A pool not observed at the mark leaves the mark unmeasured.
    const unseen = sent([0.5, 0.5, 0.5], [1, null, 1]);
    assert.equal(unseen.points[1]!.unavailable, "pool_observation_missing");
    assert.equal(sent([null, null, null], [1, 1, 1]).status, "unavailable");
  });

  test("root claims are rewards, and root is TAO", () => {
    const given = position([50, 52, 52], [1, 1, 1], [], { netuid: 0 });
    given.holdings![1]!.seen = 160;
    given.holdings![2]!.seen = 160;
    const answer = build(
      input(given, {
        events: [event("BasketClaimed", 150, { hotkey: V, tao: 2 })],
      }),
    );
    assert.equal(answer.reconciliation!.root_claims_tao, 2);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    assert.equal(answer.end!.root_tao, 52);
    assert.equal(answer.end!.largest_netuid, null);
    assert.equal(answer.gains!.subnets[0]!.unavailable, "root_is_tao");
    assert.equal(answer.gains!.realized_tao, 0);
    assert.equal(answer.exit_estimate!.value_tao, 152);
    assert.equal(answer.exit_estimate!.pools_observed_at, null);
  });

  test("a reused netuid is another subnet: its old stake is lost, not repriced", () => {
    const answer = build(
      input({
        ...position([100, 0, 0], [1, null, null], [0.5, 0.001, 0.001]),
        tenures: [
          { netuid: 7, from: 10, to: 150 },
          { netuid: 7, from: 150, to: null },
        ],
      }),
    );
    assert.equal(answer.reconciliation!.removed_subnets_tao, -50);
    assert.equal(answer.reconciliation!.market_tao, 0);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    // Removed with no registration after it.
    const gone = build(
      input({
        ...position([100, 0, 0], [1, null, null], [0.5, null, null]),
        tenures: [{ netuid: 7, from: 10, to: 150 }],
      }),
    );
    assert.equal(gone.reconciliation!.removed_subnets_tao, -50);
  });

  test("stake that came and went between marks is priced by its trades", () => {
    const events = [
      transfer(110, ME, POOL, 10),
      added(110, 10, 20),
      transfer(120, POOL, ME, 9),
      removed(120, 9, 20),
    ];
    const answer = build(
      input(
        {
          tenures: [],
          balances: [
            { mark: 0, rao: 100e9, seen: 1 },
            { mark: 1, rao: 99e9, seen: 130 },
            { mark: 2, rao: 99e9, seen: 130 },
          ],
        },
        { events },
      ),
    );
    assert.equal(answer.reconciliation!.market_tao, -1);
    assert.equal(answer.reconciliation!.residual_tao, 0);
    assert.equal(answer.positions[0]!.end_alpha, 0);
    assert.equal(answer.position_count, 1);
  });

  test("a mark that cannot be valued says why, and the range starts later", () => {
    const missingPrice = build(
      input(position([100, 100, 100], [1, 1, 1], [null, 0.5, 0.5])),
    );
    assert.equal(missingPrice.points[0]!.unavailable, "price_missing");
    assert.equal(missingPrice.points[0]!.value_tao, null);
    assert.equal(missingPrice.coverage!.from_block, 200);
    assert.equal(missingPrice.coverage!.truncated, true);
    const missingPool = build(
      input(position([100, 100, 100], [null, 1, 1], [0.5, 0.5, 0.5])),
    );
    assert.equal(
      missingPool.points[0]!.unavailable,
      "pool_observation_missing",
    );
    const ahead = build(
      input({
        balances: [
          { mark: 0, rao: 1e9, seen: 1 },
          { mark: 1, rao: 1e9, seen: 1 },
          { mark: 2, rao: 2e9, seen: 301 },
        ],
      }),
    );
    assert.equal(ahead.points[2]!.unavailable, "balance_ahead_of_events");
    assert.equal(ahead.coverage!.to_block, 200);
    // Before the first held share row, no holding is a fact.
    const early = build(input({ stake_from: 150 }));
    assert.equal(early.coverage!.from_block, 200);
    assert.equal(early.coverage!.stake_history_from_block, 150);
  });

  test("a rate the end mark lost leaves the change unexplained", () => {
    const given = position([100, 0, 0], [1, null, null], [0.5, 0.5, 0.5]);
    const answer = build(input(given));
    assert.equal(answer.reconciliation!.residual_tao, -50);
    assert.equal(answer.coverage!.oldest_pool_block, null);
  });

  test("an account without positions, and one with nothing at all", () => {
    const plain = build(input());
    assert.equal(plain.status, "measured");
    assert.equal(plain.position_count, 0);
    assert.equal(plain.end!.value_tao, 100);
    assert.equal(plain.end!.hhi, 1);
    assert.equal(plain.end!.largest_share, 0);
    assert.equal(plain.gains!.unrealized_tao, 0);
    const empty = build(input({ balances: [] }));
    assert.equal(empty.end!.value_tao, 0);
    assert.equal(empty.end!.hhi, null);
    assert.equal(empty.reconciliation!.residual_share, null);
    assert.equal(empty.benchmark!.time_weighted_return, null);
  });

  test("fewer than two valued marks measure nothing", () => {
    for (const stake_from of [null, 300]) {
      const answer = build(input({ stake_from }));
      assert.equal(answer.status, "unavailable");
      assert.equal(answer.reason, "no_valued_marks");
      assert.equal(answer.reconciliation, null);
    }
    const declined = declineAccountPerformance(ME, "30d", "too_many_events");
    AccountPerformanceArtifactSchema.parse(declined);
    assert.equal(declined.transaction_count, null);
  });

  test("positions and pools are listed largest and oldest first", () => {
    const answer = build(
      input({
        positions: [
          { hotkey: V, netuid: 7, owned: false },
          { hotkey: W, netuid: 8, owned: false },
          { hotkey: W, netuid: 7, owned: false },
        ],
        holdings: [0, 1, 2].flatMap((mark) => [
          { position: 0, mark, shares: 1e9, seen: 1 },
          { position: 1, mark, shares: 5e9, seen: 1 },
          { position: 2, mark, shares: 1e9, seen: 1 },
        ]),
        rates: [0, 1, 2].flatMap((mark) =>
          [0, 1, 2].map((held) => ({
            position: held,
            mark,
            rate: 1,
            block: 80 + held,
          })),
        ),
        prices: [0, 1, 2].flatMap((mark) => [
          { netuid: 7, mark, price: 1 },
          { netuid: 8, mark, price: 1 },
        ]),
        pools: [
          { netuid: 7, tao_in: 9, alpha_in: 9, fee: 0, observed_ms: T0 + 5 },
          { netuid: 8, tao_in: 9, alpha_in: 9, fee: 0, observed_ms: T0 },
        ],
      }),
    );
    assert.deepEqual(
      answer.positions.map((row) => [row.netuid, row.end_tao]),
      [
        [8, 5],
        [7, 1],
        [7, 1],
      ],
    );
    assert.equal(answer.end!.largest_netuid, 8);
    assert.equal(answer.coverage!.oldest_pool_block, 80);
    assert.equal(
      answer.exit_estimate!.pools_observed_at,
      new Date(T0).toISOString(),
    );
  });
});

describe("subnetGain", () => {
  const history = (
    events: (PerformanceEvent & { received?: boolean; sent?: boolean })[],
  ): GainHistory => ({
    unavailable: null,
    events: events.map((row) => ({ received: false, sent: false, ...row })),
  });
  const range = { from: 100, to: 300 };
  const gain = (
    events: Parameters<typeof history>[0],
    held: { alpha: number; price: number },
    registeredAt = 0,
  ) => subnetGain(7, history(events), registeredAt, range, held);

  test("purchased lots are consumed oldest first, across a partial lot", () => {
    const result = gain(
      [
        added(10, 10, 100),
        added(20, 30, 100),
        // 99.95 and its fee take the first lot; the rest half the second.
        removed(150, 60, 149.9, { fee: 0.1 }),
      ],
      { alpha: 60, price: 0.5 },
    );
    assert.equal(result.realized_tao, 60 - 10 - 15);
    assert.equal(result.cost_tao, 15);
    assert.equal(result.purchased_alpha, 50);
    // Ten alpha it never bought carry no cost and no gain.
    assert.equal(result.unpurchased_alpha, 10);
    assert.equal(result.unrealized_tao, 10);
  });

  test("only sales in the range are realized, and moves and gifts are not sales", () => {
    const result = gain(
      [
        added(10, 10, 100),
        removed(50, 9, 10),
        removed(60, 5, 20, { event: 800 }),
        added(60, 5, 20, { event: 801, hotkey: W }),
        { ...removed(150, 9, 10), sent: true },
        removed(160, 0, 0),
        added(400, 99, 1),
        added(170, 1, 1, { netuid: 8 }),
      ],
      { alpha: 80, price: 0.2 },
    );
    assert.equal(result.realized_tao, 0);
    assert.equal(result.cost_tao, 8);
    assert.equal(result.unrealized_tao, 8);
  });

  test("alpha sold past the last lot is outside the gain", () => {
    const result = gain([added(10, 10, 100), removed(150, 40, 200)], {
      alpha: 0,
      price: 0,
    });
    assert.equal(result.realized_tao, 10);
  });

  test("an unknown cost is null with its reason, never 0", () => {
    const held = { alpha: 10, price: 1 };
    for (const [events, reason] of [
      [
        [{ ...added(10, 1, 10), received: true }],
        "received_stake_basis_unknown",
      ],
      [[added(10, 1, null)], "purchase_amount_unknown"],
      [[added(10, 1, 50)], "history_exceeds_holding"],
    ] as const) {
      const result = gain([...events], held);
      assert.equal(result.unavailable, reason);
      assert.equal(result.realized_tao, null);
      assert.equal(result.unrealized_tao, null);
    }
    assert.equal(
      subnetGain(7, { unavailable: "keys_were_swapped" }, 0, range, held)
        .unavailable,
      "keys_were_swapped",
    );
    // An earlier registration's purchases are another token's.
    assert.equal(gain([added(10, 1, 50)], held, 60).purchased_alpha, 0);
  });

  test("one unknown subnet leaves the account's sum unknown", () => {
    const answer = build(
      input(position([10, 10, 10], [1, 1, 1], [1, 1, 1]), {
        gains: { unavailable: "too_many_stake_events" },
      }),
    );
    assert.equal(answer.gains!.realized_tao, null);
    assert.equal(answer.gains!.unrealized_tao, null);
  });
});

test("a root purchase pays the root account", () => {
  const [move] = accountMovements(
    [transfer(1, ME, ROOT, 5), added(1, 5, 5, { netuid: 0 })],
    ME,
  );
  assert.equal(move!.row.kind, "buy");
});
