// The OHLC and subnet stake-flow answers from market.candles (migration
// 0070): what a window the build covers whole, partly or not at all answers,
// against a store double that records what each read asked for.
import assert from "node:assert/strict";
import { describe, test } from "vitest";

import type {
  CandleRow,
  MarketCoverage,
  MarketFlow,
} from "../src/pg-market.ts";
import { loadSubnetOhlcFromMarket } from "../src/subnet-ohlc-market.ts";
import { loadSubnetStakeFlowFromMarket } from "../src/subnet-stake-flow-market.ts";
import { MAX_CANDLES } from "../src/subnet-ohlc.ts";
import {
  selectedGammaStateStore,
  selectedMarketStore,
} from "../src/market-store.ts";
import type { Row } from "./row-type.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 10, 30);
const UNTIL = Date.UTC(2026, 11, 1, 10);

function market(
  coverage: MarketCoverage | null,
  rows: CandleRow[] = [],
  flow: MarketFlow = {
    staked: "0",
    unstaked: "0",
    stake_events: 0,
    unstake_events: 0,
  },
) {
  const asked: Row[] = [];
  return {
    asked,
    store: {
      coverage: async () => coverage,
      candles: async (netuid: number, query: Row) => {
        asked.push({ netuid, ...query });
        return rows;
      },
      flow: async (netuid: number, query: Row) => {
        asked.push({ netuid, ...query });
        return flow;
      },
    },
  };
}

const covered = (fromMs: number): MarketCoverage => ({
  complete_from: "9000000",
  complete_through: "9626000",
  from_ms: fromMs,
  until_ms: UNTIL,
});

const candle = (bucket: number, overrides: Partial<CandleRow> = {}) => ({
  bucket_start: bucket,
  open: "0.0075",
  high: "0.008",
  low: "0.007",
  close: "0.0076",
  volume_alpha: "33187895509922",
  volume_tao: "253160123248",
  event_count: 60,
  ...overrides,
});

describe("OHLC from market.candles", () => {
  test("a covered window answers its candles in TAO and alpha", async () => {
    const { store, asked } = market(covered(NOW - 120 * DAY), [
      candle(UNTIL - HOUR),
    ]);
    const result = await loadSubnetOhlcFromMarket(
      store,
      19,
      { interval: "1h", days: 90, limit: MAX_CANDLES },
      () => NOW,
    );
    assert.equal(result.kind, "answer");
    if (result.kind !== "answer") return;
    assert.equal(result.generatedAt, new Date(UNTIL).toISOString());
    assert.equal(result.data.window_truncated, false);
    assert.equal(result.data.candle_count, 1);
    const [c] = result.data.candles as Row[];
    assert.equal(c.volume_alpha, 33187.895509922);
    assert.equal(c.volume_tao, 253.160123248);
    assert.equal(c.open, 0.0075);
    assert.deepEqual(asked, [
      {
        netuid: 19,
        bucketMs: HOUR,
        originMs: 0,
        sinceMs: UNTIL - 90 * DAY,
        untilMs: UNTIL,
        limit: MAX_CANDLES + 1,
      },
    ]);
  });

  test("older candle pages stay pinned across new trades and cross empty windows", async () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    const edge = UNTIL - 500 * DAY;
    const lower = edge - 4 * DAY;
    const quarter = 15 * 60_000;
    const trades = [edge - quarter, edge - 3 * quarter, edge - 3 * DAY];
    const { store } = market(covered(lower));
    store.candles = async (_netuid, q) =>
      trades
        .filter((ms) => ms >= Number(q.sinceMs) && ms < Number(q.untilMs))
        .map((ms) => candle(ms));
    const read = async (before: string, limit = 1) => {
      const result = await loadSubnetOhlcFromMarket(
        store,
        7,
        { before, days: 1, interval: "15m", limit },
        () => NOW,
      );
      assert.equal(result.kind, "answer");
      if (result.kind !== "answer") throw new Error("missing market page");
      return result.data;
    };
    const first = await read(iso(edge));
    assert.equal(first.candle_count, 2);
    assert.equal(first.coverage_from, iso(lower));
    assert.equal(first.coverage_until, iso(UNTIL));
    assert.equal(first.next_before, iso(edge - quarter));
    trades.unshift(UNTIL - quarter, edge);
    const second = await read(String(first.next_before));
    const empty = await read(String(second.next_before));
    assert.deepEqual(empty.candles, []);
    assert.equal(empty.next_before, iso(edge - quarter - 2 * DAY));
    const third = await read(String(empty.next_before));
    const last = await read(String(third.next_before));
    assert.equal(last.next_before, null);
    assert.equal(last.window_truncated, true);
    assert.deepEqual(
      [first, second, empty, third, last].flatMap((page) =>
        (page.candles as Row[]).map((c) => c.bucket_start),
      ),
      trades.slice(2),
    );
    // A user-supplied time inside a candle includes the whole bucket.
    const overlap = await read(iso(edge - quarter + 1), 2);
    assert.deepEqual(overlap.candles, [
      ...(second.candles as Row[]),
      ...(first.candles as Row[]),
    ]);
  });

  test("a window reaching past the coverage is a floor, and so is a cut page", async () => {
    const partial = await loadSubnetOhlcFromMarket(
      market(covered(NOW - 10 * DAY)).store,
      19,
      { interval: "1d", days: 90 },
      () => NOW,
    );
    assert.equal(
      partial.kind === "answer" && partial.data.window_truncated,
      true,
    );
    const many = Array.from({ length: MAX_CANDLES + 1 }, (_, i) =>
      candle(UNTIL - (i + 1) * HOUR),
    );
    const cut = await loadSubnetOhlcFromMarket(
      market(covered(NOW - 400 * DAY), many).store,
      19,
      { interval: "1h", days: 365 },
      () => NOW,
    );
    assert.equal(cut.kind, "answer");
    if (cut.kind !== "answer") return;
    assert.equal(cut.data.window_truncated, true);
    assert.equal(cut.data.candle_count, MAX_CANDLES);
    assert.equal(
      cut.data.next_before,
      new Date(UNTIL - MAX_CANDLES * HOUR).toISOString(),
    );
  });

  test("a width under an hour reads the five-minute table's coverage", async () => {
    const families: string[] = [];
    const { store, asked } = market(covered(NOW - 10 * DAY), [
      candle(UNTIL - 15 * 60_000),
    ]);
    const result = await loadSubnetOhlcFromMarket(
      {
        ...store,
        coverage: async (family: string) => {
          families.push(family);
          return covered(NOW - 10 * DAY);
        },
      },
      19,
      { interval: "15m", days: 1 },
      () => NOW,
    );
    assert.equal(result.kind, "answer");
    assert.deepEqual(families, ["candles_5m"]);
    assert.equal(asked[0]?.bucketMs, 15 * 60_000);
    await loadSubnetOhlcFromMarket(
      {
        ...store,
        coverage: async (family: string) => {
          families.push(family);
          return covered(NOW - 10 * DAY);
        },
      },
      19,
      { interval: "1h", days: 1 },
      () => NOW,
    );
    assert.deepEqual(families, ["candles_5m", "candles"]);
  });

  test("no coverage or a failed read declines; root and a bad input miss", async () => {
    const at = () => NOW;
    const query = { interval: "1h", days: 7 };
    assert.deepEqual(
      await loadSubnetOhlcFromMarket(market(null).store, 19, query, at),
      { kind: "gap" },
    );
    assert.deepEqual(
      await loadSubnetOhlcFromMarket(
        {
          coverage: async () => covered(NOW - DAY),
          candles: async () => {
            throw new Error("statement timeout");
          },
        },
        19,
        query,
        at,
      ),
      { kind: "gap" },
    );
    for (const [netuid, q] of [
      [0, query],
      [19, { interval: "2h", days: 7 }],
      [19, { interval: "1h", days: 0 }],
      [19, { interval: "1h" }],
    ] as const)
      assert.deepEqual(
        await loadSubnetOhlcFromMarket(market(covered(0)).store, netuid, q, at),
        { kind: "miss" },
      );
  });
});

describe("subnet stake flow from market.candles", () => {
  const flow = {
    staked: "582221885652",
    unstaked: "937315326029",
    stake_events: 88,
    unstake_events: 205,
  };

  test("a covered window sums its whole hours", async () => {
    const { store, asked } = market(covered(NOW - 8 * DAY), [], flow);
    const answer = await loadSubnetStakeFlowFromMarket(
      store,
      19,
      { window: "7d" },
      () => NOW,
    );
    assert.deepEqual(answer?.data, {
      schema_version: 1,
      netuid: 19,
      window: "7d",
      total_staked_tao: 582.221885652,
      total_unstaked_tao: 937.315326029,
      net_flow_tao: -355.093440377,
      stake_events: 88,
      unstake_events: 205,
    });
    assert.equal(answer?.generatedAt, new Date(UNTIL).toISOString());
    assert.deepEqual(asked, [
      {
        netuid: 19,
        sinceMs: Math.floor((NOW - 7 * DAY) / HOUR) * HOUR,
        untilMs: UNTIL,
      },
    ]);
    const inflow = await loadSubnetStakeFlowFromMarket(
      store,
      19,
      { window: "7d", direction: "in" },
      () => NOW,
    );
    assert.equal(inflow?.data.total_unstaked_tao, 0);
    assert.equal(inflow?.data.total_staked_tao, 582.221885652);
  });

  test("the default window is 30 days, and a coverage with no hours is no answer", async () => {
    const { store, asked } = market(covered(NOW - 40 * DAY), [], flow);
    const answer = await loadSubnetStakeFlowFromMarket(
      store,
      19,
      {},
      () => NOW,
    );
    assert.equal(answer?.data.window, "30d");
    assert.equal(asked[0].sinceMs, Math.floor((NOW - 30 * DAY) / HOUR) * HOUR);
    for (const coverage of [
      null,
      { ...covered(0), from_ms: null },
      { ...covered(0), until_ms: null },
    ])
      assert.equal(
        await loadSubnetStakeFlowFromMarket(
          market(coverage as MarketCoverage | null, [], flow).store,
          19,
          { window: "7d" },
          () => NOW,
        ),
        null,
      );
  });

  test("a window the coverage does not reach, or no store, is no answer", async () => {
    assert.equal(
      await loadSubnetStakeFlowFromMarket(
        market(covered(NOW - 8 * DAY), [], flow).store,
        19,
        { window: "30d" },
        () => NOW,
      ),
      null,
    );
    assert.equal(
      await loadSubnetStakeFlowFromMarket(null, 19, { window: "7d" }),
      null,
    );
    assert.equal(
      await loadSubnetStakeFlowFromMarket(
        market(covered(0), [], flow).store,
        19,
        { window: "5d" },
      ),
      null,
    );
    assert.equal(
      await loadSubnetStakeFlowFromMarket(
        {
          coverage: async () => covered(0),
          flow: async () => {
            throw new Error("gone");
          },
        },
        19,
        { window: "7d" },
      ),
      null,
    );
  });
});

test("a binding of the wrong shape is a configuration error", () => {
  assert.equal(selectedMarketStore({}), null);
  assert.throws(
    () => selectedMarketStore({ MARKET_STORE: { coverage: () => null } }),
    /Invalid native market_store binding/,
  );
  for (const bound of [null, "a store"])
    assert.throws(
      () => selectedMarketStore({ MARKET_STORE: bound }),
      /Invalid native market_store binding/,
    );
});

test("the gamma state binding is checked the same way", () => {
  assert.equal(selectedGammaStateStore(null), null);
  assert.equal(selectedGammaStateStore({}), null);
  assert.throws(
    () => selectedGammaStateStore({ GAMMA_STATE_STORE: {} }),
    /Invalid native gamma_state_store binding/,
  );
});
