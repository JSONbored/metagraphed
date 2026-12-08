// The basket history route (#12020): the exact return arithmetic, the
// window rules (coverage, tolerance, fund lives, provisional baselines),
// custom windows, the fund's coverage, golden fixtures for every event the
// runtime's return series answer to, the market-store loader's declines, the
// REST handler, the router and the MCP tool. The SQL behind MarketStore.basketHistory runs against PostgreSQL in
// tests/market-store.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  BASKET_HISTORY_SPAN_BLOCKS,
  BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS,
  VALIDATOR_BASKET_HISTORY_FIELD_SOURCES,
  BASKET_GAP_THRESHOLD_BLOCKS,
  annualized,
  basketAccountHex,
  basketReturn,
  basketReturnRange,
  ratioText,
  rootStakerRatio,
  buildValidatorBasketHistory,
  formatBasketHistoryPoint,
  loadValidatorBasketHistory,
} from "../src/validator-baskets.ts";
import {
  BASKET_GAP_THRESHOLD_BLOCKS as STORE_GAP_THRESHOLD_BLOCKS,
  BASKET_HISTORY_SPAN_BLOCKS as STORE_SPAN_BLOCKS,
  BASKET_SAMPLE_SPACING,
} from "../src/pg-market.ts";
import { ValidatorBasketHistoryArtifactSchema } from "../schemas-src/routes/validator-baskets.ts";
import { handleValidatorBasketHistory } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { DEGRADED_HEADER } from "../workers/edge-cache.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { marketStoreDouble } from "./helpers/market-store-double.ts";
import type { Row } from "./row-type.ts";

const HOTKEY = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
const ONE = 1n << 64n;
const END = 10_000_000;
const CAPTURE = {
  finalized_block: String(END),
  finalized_block_hash: "0x" + "ab".repeat(32),
  runtime_spec_version: 497,
  decoder_version: "metagraphed/chain-gamma-capture",
  accepted_at_ms: "1796000000000",
};

/** One stored sample, in the row shape MarketStore.basketHistory returns. */
function sample(block: number, overrides: Row = {}): Row {
  return {
    block_number: String(block),
    observed_at_ms: String(1_796_000_000_000 - (END - block) * 12_000),
    shares_atomic: "1000",
    spot_nav_rao: "5000",
    realizable_nav_rao: "4900",
    deposited_rao: "6000",
    redeemed_rao: "1000",
    display_price_q64_bits: String(ONE / 2n),
    stake_price_q64_bits: String(ONE),
    staker_twr_q64_bits: String(ONE),
    spot_price_q64_bits: String(5n * ONE),
    pending_entitlement_q64_bits: "0",
    provisional: 0,
    first_block: "9000000",
    holdings_count: 2,
    trading_frozen: 0,
    ...overrides,
  };
}

/** Hourly samples from `from` to END inclusive; the newest marks the end. */
function series(from: number, at: (block: number) => Row = () => ({})) {
  const rows: Row[] = [];
  for (let block = from; block <= END; block += BASKET_SAMPLE_SPACING) {
    rows.push(sample(block, at(block)));
  }
  // The end: TWR up a quarter, the display price down a quarter.
  rows[rows.length - 1] = {
    ...rows[rows.length - 1],
    staker_twr_q64_bits: String(ONE + ONE / 4n),
    display_price_q64_bits: String((ONE * 3n) / 8n),
  };
  return rows;
}

const FULL_FROM = END - BASKET_HISTORY_SPAN_BLOCKS;

function windows(body: Row): Row[] {
  return body.returns as Row[];
}

describe("basketReturn: end / start - 1, exact to 18 places", () => {
  test("exact ratios, negative ratios and rounding half away from zero", () => {
    assert.equal(
      basketReturn(String(ONE + ONE / 4n), String(ONE)),
      "0.250000000000000000",
    );
    assert.equal(
      basketReturn(String((ONE * 3n) / 8n), String(ONE / 2n)),
      "-0.250000000000000000",
    );
    assert.equal(basketReturn("5", "3"), "0.666666666666666667");
    assert.equal(basketReturn("1", "3"), "-0.666666666666666667");
    assert.equal(basketReturn("2", "3"), "-0.333333333333333333");
    assert.equal(basketReturn("3", "3"), "0.000000000000000000");
    assert.equal(basketReturn("9", "3"), "2.000000000000000000");
    // Below half a unit in the last place rounds to an unsigned zero.
    assert.equal(
      basketReturn("9999999999999999999", "10000000000000000000"),
      "0.000000000000000000",
    );
    // Exactly half a unit rounds away from zero, on both sides.
    assert.equal(
      basketReturn("2000000000000000001", "2000000000000000000"),
      "0.000000000000000001",
    );
    assert.equal(
      basketReturn("1999999999999999999", "2000000000000000000"),
      "-0.000000000000000001",
    );
  });

  test("no ratio without both marks or with a zero start", () => {
    assert.equal(basketReturn(null, "3"), null);
    assert.equal(basketReturn("3", null), null);
    assert.equal(basketReturn("3", "0"), null);
  });
});

describe("root_staker_return: the shares one staked TAO earned, at realizable NAV (MET-7896)", () => {
  // The pending-entitlement mark is (BasketRate - rate0) * spot_price, so
  // BasketRate - rate0 is the mark over the spot price at each sample.
  const point = (y: bigint, spot: bigint, overrides: Row = {}) =>
    formatBasketHistoryPoint(
      sample(END, {
        pending_entitlement_q64_bits: String(y),
        spot_price_q64_bits: String(spot),
        ...overrides,
      }),
    )!;

  test("BasketRate's growth times the end's realizable NAV per share, exact", () => {
    // BasketRate - rate0 is 0.02 at the start (0.01 at a 0.5 spot) and 0.05
    // at the end (0.0125 at a 0.25 spot): 0.03 shares per staked rao, each
    // worth 4900 / 1000 rao realizable at the end.
    const ratio = rootStakerRatio(
      point(ONE / 100n, ONE / 2n),
      point(ONE / 80n, ONE / 4n),
    );
    assert.equal(ratioText(ratio!), "0.147000000000000000");
  });

  test("an unread mark or a zero divisor is no return", () => {
    const good = point(ONE / 100n, ONE / 2n);
    for (const bad of [
      point(ONE / 100n, ONE / 2n, { pending_entitlement_q64_bits: null }),
      point(ONE / 100n, ONE / 2n, { spot_price_q64_bits: null }),
      point(ONE / 100n, 0n),
      point(ONE / 100n, ONE / 2n, { shares_atomic: "0" }),
      point(ONE / 100n, ONE / 2n, { realizable_nav_rao: null }),
    ]) {
      assert.equal(rootStakerRatio(good, bad), null);
    }
    assert.equal(rootStakerRatio(point(ONE / 100n, 0n), good), null);
    assert.equal(
      annualized(null, "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"),
      null,
    );
    assert.equal(annualized([1n, 100n], null, "2026-01-02T00:00:00Z"), null);
    assert.equal(
      annualized([1n, 100n], "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z"),
      null,
    );
    // A total loss has no annual rate, and a rate past a double's range is
    // no number at all.
    assert.equal(
      annualized([-1n, 1n], "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"),
      null,
    );
    assert.equal(
      annualized(
        [10n ** 6n, 1n],
        "2026-01-01T00:00:00Z",
        "2026-01-01T00:00:01Z",
      ),
      null,
    );
  });

  test("a served window whose marks were not read serves the TWR return and no root return", () => {
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: series(END - 216_000, () => ({ spot_price_q64_bits: null })),
      },
      HOTKEY,
    );
    ValidatorBasketHistoryArtifactSchema.parse(body);
    const windows = body.returns as Row[];
    assert.ok(windows.some((w) => w.staker_return !== null));
    for (const w of windows) {
      assert.equal(w.root_staker_return, null);
      assert.equal(w.root_staker_apy, null);
    }
  });

  test("a flat TWR beside a growing entitlement: the deferred-conversion fund the TWR misses", () => {
    // One hour's entitlement is 2^-20 shares per staked rao at a 1.0 spot;
    // the TWR never moves, as it does not for a fund paid in deferred batches.
    const base = END - 216_000;
    const flat = series(base, (block) => ({
      spot_price_q64_bits: String(ONE),
      pending_entitlement_q64_bits: String(
        (ONE >> 20n) * BigInt((block - base) / BASKET_SAMPLE_SPACING),
      ),
    })).map((row) => ({ ...row, staker_twr_q64_bits: String(ONE) }));
    const flatBody = buildValidatorBasketHistory(
      { capture: CAPTURE, points: flat },
      HOTKEY,
    );
    for (const w of flatBody.returns as Row[]) {
      assert.equal(w.staker_return, "0.000000000000000000");
      assert.notEqual(w.root_staker_return, "0.000000000000000000");
    }
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: series(base, (block) => ({
          spot_price_q64_bits: String(ONE),
          pending_entitlement_q64_bits: String(
            (ONE >> 20n) * BigInt((block - base) / BASKET_SAMPLE_SPACING),
          ),
        })),
      },
      HOTKEY,
    );
    ValidatorBasketHistoryArtifactSchema.parse(body);
    const byWindow = Object.fromEntries(
      (body.returns as Row[]).map((w) => [w.window, w]),
    );
    // 24 and 720 hours of 2^-20, each share worth 4.9 rao per rao, whatever
    // the TWR did (series() moves it only at the end).
    assert.equal(byWindow["1d"].root_staker_return, "0.000112152099609375");
    assert.equal(byWindow["30d"].root_staker_return, "0.003364562988281250");
    // Thirty days of 12-second blocks, compounded to 365 days.
    assert.equal(
      byWindow["30d"].root_staker_apy,
      (Math.pow(1 + 3528 / 1_048_576, 365 / 30) - 1).toFixed(12),
    );
    assert.equal(
      byWindow["30d"].pending_entitlement_end_q64_bits,
      String((ONE >> 20n) * 720n),
    );
  });
});

describe("buildValidatorBasketHistory", () => {
  test("no capture is the decline: null capture and count, nothing else", () => {
    for (const loaded of [null, { capture: null, points: [sample(END)] }]) {
      const body = buildValidatorBasketHistory(loaded, HOTKEY);
      assert.equal(body.capture, null);
      assert.equal(body.point_count, null);
      assert.deepEqual(body.points, []);
      assert.deepEqual(body.returns, []);
      assert.equal(body.hotkey, HOTKEY);
      ValidatorBasketHistoryArtifactSchema.parse(body);
    }
  });

  test("a capture with no sample of this fund is a measured zero", () => {
    const body = buildValidatorBasketHistory(
      { capture: CAPTURE, points: [] },
      HOTKEY,
    );
    assert.equal(body.point_count, 0);
    assert.deepEqual(
      windows(body).map((w) => [w.window, w.status, w.end_block]),
      [
        ["1d", "no_samples", null],
        ["7d", "no_samples", null],
        ["30d", "no_samples", null],
      ],
    );
    ValidatorBasketHistoryArtifactSchema.parse(body);
  });

  test("full coverage serves every window from its exact baseline", () => {
    const body = buildValidatorBasketHistory(
      { capture: CAPTURE, points: series(FULL_FROM) },
      HOTKEY,
    );
    ValidatorBasketHistoryArtifactSchema.parse(body);
    assert.equal(body.point_count, 723);
    assert.deepEqual(body.methodology, {
      version: 2,
      span_blocks: 216_600,
      baseline_tolerance_blocks: 600,
      return_decimals: 18,
    });
    assert.deepEqual(
      body.field_sources,
      VALIDATOR_BASKET_HISTORY_FIELD_SOURCES,
    );
    assert.deepEqual(
      windows(body).map((w) => [
        w.window,
        w.window_blocks,
        w.status,
        w.start_block,
        w.end_block,
        w.staker_return,
        w.display_price_return,
      ]),
      [
        [
          "1d",
          7200,
          "served",
          String(END - 7200),
          String(END),
          "0.250000000000000000",
          "-0.250000000000000000",
        ],
        [
          "7d",
          50400,
          "served",
          String(END - 50400),
          String(END),
          "0.250000000000000000",
          "-0.250000000000000000",
        ],
        [
          "30d",
          216000,
          "served",
          String(END - 216000),
          String(END),
          "0.250000000000000000",
          "-0.250000000000000000",
        ],
      ],
    );
    const [day] = windows(body);
    // The TWR baseline and end are served beside the return they make.
    assert.equal(day.staker_twr_start_q64_bits, String(ONE));
    assert.equal(day.staker_twr_end_q64_bits, String(ONE + ONE / 4n));
    assert.equal(day.fund_first_block, "9000000");
    assert.equal(day.provisional, false);
    assert.equal(
      day.start_observed_at,
      new Date(1_796_000_000_000 - 7200 * 12_000).toISOString(),
    );
  });

  test("a short history serves only the windows it covers", () => {
    const body = buildValidatorBasketHistory(
      { capture: CAPTURE, points: series(END - 2 * 7200) },
      HOTKEY,
    );
    assert.deepEqual(
      windows(body).map((w) => [
        w.window,
        w.status,
        w.start_block,
        w.staker_return,
      ]),
      [
        ["1d", "served", String(END - 7200), "0.250000000000000000"],
        ["7d", "insufficient_history", null, null],
        ["30d", "insufficient_history", null, null],
      ],
    );
  });

  test("a baseline within the tolerance is served and named; beyond it is not", () => {
    const missing = (blocks: number[]) =>
      series(FULL_FROM).filter(
        (row) => !blocks.includes(Number(row.block_number)),
      );
    const target = END - 50400;
    // One missed hourly sample: the next older one, 300 blocks early.
    const near = windows(
      buildValidatorBasketHistory(
        { capture: CAPTURE, points: missing([target]) },
        HOTKEY,
      ),
    )[1];
    assert.equal(near.status, "served");
    assert.equal(near.start_block, String(target - 300));
    // Three missed: the nearest is 900 blocks early, past the tolerance.
    assert.ok(900 > BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS);
    const far = windows(
      buildValidatorBasketHistory(
        {
          capture: CAPTURE,
          points: missing([target, target - 300, target - 600]),
        },
        HOTKEY,
      ),
    )[1];
    assert.equal(far.status, "insufficient_history");
    assert.equal(far.staker_return, null);
  });

  test("fund lives are never stitched into one return", () => {
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: series(FULL_FROM, (block) =>
          block < END - 10_000 ? { first_block: "8000000" } : {},
        ),
      },
      HOTKEY,
    );
    assert.deepEqual(
      windows(body).map((w) => [
        w.window,
        w.status,
        w.start_block,
        w.staker_return,
        w.display_price_return,
      ]),
      [
        [
          "1d",
          "served",
          String(END - 7200),
          "0.250000000000000000",
          "-0.250000000000000000",
        ],
        ["7d", "fund_life_changed", String(END - 50400), null, null],
        ["30d", "fund_life_changed", String(END - 216000), null, null],
      ],
    );
  });

  test("an unstamped fund life names no life to compare", () => {
    const rows = series(FULL_FROM);
    rows[rows.length - 1] = {
      ...rows[rows.length - 1],
      first_block: "0",
      provisional: 1,
    };
    const body = buildValidatorBasketHistory(
      { capture: CAPTURE, points: rows },
      HOTKEY,
    );
    for (const w of windows(body)) {
      assert.equal(w.status, "unstamped_fund_life");
      assert.equal(w.fund_first_block, null);
      assert.equal(w.provisional, true);
      assert.equal(w.staker_return, null);
    }
    assert.equal((body.points as Row[]).at(-1)?.first_block, null);
  });

  test("an unstamped baseline names no life either", () => {
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: series(FULL_FROM, (block) =>
          block === END - 7200 ? { first_block: null } : {},
        ),
      },
      HOTKEY,
    );
    const [day, week] = windows(body);
    assert.equal(day.status, "unstamped_fund_life");
    assert.equal(day.start_block, String(END - 7200));
    assert.equal(day.fund_first_block, "9000000");
    assert.equal(week.status, "served");
  });

  test("a provisional baseline is flagged; a zero start mark nulls only its return", () => {
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: series(FULL_FROM, (block) =>
          block === END - 7200
            ? { provisional: 1, staker_twr_q64_bits: "0" }
            : {},
        ),
      },
      HOTKEY,
    );
    const [day, week] = windows(body);
    assert.equal(day.status, "served");
    assert.equal(day.provisional, true);
    assert.equal(day.staker_return, null);
    assert.equal(day.display_price_return, "-0.250000000000000000");
    assert.equal(week.provisional, false);
  });

  test("unknown provisional flags stay unknown", () => {
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: series(FULL_FROM, () => ({ provisional: null })),
      },
      HOTKEY,
    );
    assert.equal(windows(body)[0].provisional, null);
  });

  test("a fund younger than a window's blocks has no history for it", () => {
    const young = (block: number) => sample(block, { first_block: "1" });
    const body = buildValidatorBasketHistory(
      { capture: CAPTURE, points: [young(0), young(3600), young(7200)] },
      HOTKEY,
    );
    assert.deepEqual(
      windows(body).map((w) => [w.window, w.status, w.start_block]),
      [
        ["1d", "served", "0"],
        ["7d", "insufficient_history", null],
        ["30d", "insufficient_history", null],
      ],
    );
  });

  test("a capture with no points list is a measured zero; a repeated block keeps both", () => {
    assert.equal(
      buildValidatorBasketHistory({ capture: CAPTURE }, HOTKEY).point_count,
      0,
    );
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: [sample(END), sample(END), sample(END - 300)],
      },
      HOTKEY,
    );
    assert.deepEqual(
      (body.points as Row[]).map((p) => p.block_number),
      [String(END - 300), String(END), String(END)],
    );
  });

  test("points are ordered oldest first and a point with no block is dropped", () => {
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: [
          sample(END),
          sample(END - 300),
          sample(END, { block_number: "x" }),
        ],
      },
      HOTKEY,
    );
    assert.deepEqual(
      (body.points as Row[]).map((p) => p.block_number),
      [String(END - 300), String(END)],
    );
    assert.equal(body.point_count, 2);
  });

  test("a sample formats every value it carries and nulls what it cannot read", () => {
    assert.deepEqual(formatBasketHistoryPoint(sample(END)), {
      block_number: String(END),
      observed_at: new Date(1_796_000_000_000).toISOString(),
      shares_atomic: "1000",
      spot_nav_rao: "5000",
      realizable_nav_rao: "4900",
      deposited_rao: "6000",
      redeemed_rao: "1000",
      display_price_q64_bits: String(ONE / 2n),
      stake_price_q64_bits: String(ONE),
      staker_twr_q64_bits: String(ONE),
      spot_price_q64_bits: String(5n * ONE),
      pending_entitlement_q64_bits: "0",
      first_block: "9000000",
      provisional: false,
      trading_frozen: false,
      holdings_count: 2,
    });
    const odd = formatBasketHistoryPoint(
      sample(END, {
        spot_nav_rao: "-1",
        staker_twr_q64_bits: "340282366920938463463374607431768211456",
        trading_frozen: 1,
        provisional: 7,
        observed_at_ms: null,
      }),
    );
    assert.equal(odd?.spot_nav_rao, null);
    assert.equal(odd?.staker_twr_q64_bits, null);
    assert.equal(odd?.trading_frozen, true);
    assert.equal(odd?.provisional, null);
    assert.equal(odd?.observed_at, null);
  });

  test("the route's span is the store's span", () => {
    assert.equal(BASKET_HISTORY_SPAN_BLOCKS, STORE_SPAN_BLOCKS);
    assert.equal(
      BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS,
      2 * BASKET_SAMPLE_SPACING,
    );
    // A hole is what a window's tolerance cannot bridge, in both modules.
    assert.equal(BASKET_GAP_THRESHOLD_BLOCKS, STORE_GAP_THRESHOLD_BLOCKS);
    assert.equal(
      BASKET_GAP_THRESHOLD_BLOCKS,
      BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS,
    );
  });
});

/** What the store's two range lookups return: the newest sample at or
 * before each target (the newest overall for a null end). */
function lookup(points: Row[], start: number, end: number | null) {
  const at = (block: number | null) =>
    [...points]
      .filter((row) => block === null || Number(row.block_number) <= block)
      .sort((a, b) => Number(b.block_number) - Number(a.block_number))[0] ??
    null;
  return { start: at(start), end: at(end) };
}

function customWindow(
  points: Row[],
  start: number,
  end: number | null,
  coverage?: { lives: Row[]; gaps: Row[] },
): Row {
  const body = buildValidatorBasketHistory(
    { capture: CAPTURE, points, range: lookup(points, start, end), coverage },
    HOTKEY,
    { start, end },
  );
  ValidatorBasketHistoryArtifactSchema.parse(body);
  const custom = windows(body).at(-1)!;
  assert.equal(windows(body).length, 4);
  assert.equal(custom.window, "custom");
  return custom;
}

describe("basketReturnRange: a custom window's pair, for REST and MCP alike", () => {
  test("no parameters is no custom window; a start alone ends at the newest sample", () => {
    assert.deepEqual(basketReturnRange({}), { range: null });
    assert.deepEqual(basketReturnRange({ block_start: 0 }), {
      range: { start: 0, end: null },
    });
    assert.deepEqual(basketReturnRange({ block_start: 5, block_end: 6 }), {
      range: { start: 5, end: 6 },
    });
    // An MCP client's explicit null is an unset argument, not a refusal.
    assert.deepEqual(
      basketReturnRange({ block_start: null, block_end: null }),
      {
        range: null,
      },
    );
    assert.deepEqual(basketReturnRange({ block_start: 5, block_end: null }), {
      range: { start: 5, end: null },
    });
  });

  test("each refusal names its parameter", () => {
    const refused = (query: Row) => {
      const checked = basketReturnRange(query);
      assert.ok("error" in checked, JSON.stringify(query));
      return checked.error.parameter;
    };
    assert.equal(refused({ block_start: -1 }), "block_start");
    assert.equal(refused({ block_start: 1.5 }), "block_start");
    assert.equal(refused({ block_start: "5" }), "block_start");
    assert.equal(
      refused({ block_start: Number.MAX_SAFE_INTEGER + 1 }),
      "block_start",
    );
    assert.equal(refused({ block_start: 1, block_end: "6" }), "block_end");
    assert.equal(refused({ block_end: 5 }), "block_end");
    assert.equal(refused({ block_start: 5, block_end: 5 }), "block_start");
    assert.equal(refused({ block_start: 6, block_end: 5 }), "block_start");
  });
});

describe("a custom window: the same rules over named target blocks", () => {
  const points = series(FULL_FROM);

  test("served from the samples at or before both targets, named beside them", () => {
    const custom = customWindow(points, END - 7_200, END);
    // The 1d window, restated as a custom one.
    const day = windows(
      buildValidatorBasketHistory({ capture: CAPTURE, points }, HOTKEY),
    )[0];
    for (const key of [
      "status",
      "start_block",
      "end_block",
      "staker_return",
      "display_price_return",
      "staker_twr_start_q64_bits",
      "staker_twr_end_q64_bits",
      "fund_first_block",
      "provisional",
    ])
      assert.deepEqual(custom[key], day[key], key);
    assert.equal(custom.window_blocks, 7_200);
    assert.equal(custom.target_start_block, String(END - 7_200));
    assert.equal(custom.target_end_block, String(END));
    // A fixed window names its targets too.
    assert.equal(day.target_start_block, String(END - 7_200));
    assert.equal(day.target_end_block, String(END));
  });

  test("an open end is the fund's newest sample; targets off the grid resolve within tolerance", () => {
    const open = customWindow(points, END - 100_150, null);
    assert.equal(open.status, "served");
    assert.equal(open.start_block, String(END - 100_200));
    assert.equal(open.end_block, String(END));
    assert.equal(open.target_end_block, String(END));
    assert.equal(open.window_blocks, 100_150);
    assert.equal(open.staker_return, "0.250000000000000000");
    // An end target between samples reads the one before it, 250 blocks off.
    const shut = customWindow(points, END - 100_150, END - 50);
    assert.equal(shut.end_block, String(END - 300));
    assert.equal(shut.status, "served");
    assert.equal(shut.staker_return, "0.000000000000000000");
  });

  test("a custom window is not bounded by the points' span", () => {
    const old = [sample(END - 1_000_000), ...points];
    const custom = customWindow(old, END - 1_000_000, null);
    assert.equal(custom.status, "served");
    assert.equal(custom.start_block, String(END - 1_000_000));
    assert.equal(custom.window_blocks, 1_000_000);
  });

  test("an end or a start beyond the tolerance of its target is not served", () => {
    const holed = points.filter((row) => {
      const block = Number(row.block_number);
      return block < END - 20_000 || block > END - 18_000;
    });
    // The end target falls in the hole: the sample before it is 1,800 blocks
    // early.
    const end = customWindow(holed, END - 100_000, END - 18_300);
    assert.equal(end.status, "insufficient_history");
    assert.equal(end.end_block, String(END - 20_100));
    assert.equal(end.staker_return, null);
    // The start target falls in it.
    const start = customWindow(holed, END - 18_300, END);
    assert.equal(start.status, "insufficient_history");
    assert.equal(start.start_block, null);
    // Within the tolerance on both sides is served.
    assert.equal(customWindow(holed, END - 17_700, END).status, "served");
  });

  test("a start and end that resolve to one sample are no period", () => {
    const custom = customWindow(points, END - 100, END - 50);
    assert.equal(custom.status, "insufficient_history");
    assert.equal(custom.start_block, null);
  });

  test("before the fund's first sample is insufficient; no sample at all is none", () => {
    const short = customWindow(series(END - 7_200), END - 100_000, null);
    assert.equal(short.status, "insufficient_history");
    const none = customWindow([], 0, null, { lives: [], gaps: [] });
    assert.equal(none.status, "no_samples");
    assert.equal(none.end_block, null);
    assert.equal(none.target_end_block, null);
    assert.equal(none.window_blocks, 0);
  });

  test("the decline carries no windows and no coverage", () => {
    const body = buildValidatorBasketHistory(null, HOTKEY, {
      start: 1,
      end: null,
    });
    assert.deepEqual(body.returns, []);
    assert.equal(body.coverage, null);
  });
});

describe("a fund's coverage: its reach, its lives and its holes", () => {
  test("lives and holes as the store reports them, the counts whole", () => {
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: series(END - 7_200),
        coverage: {
          lives: [
            {
              first_block: "8000000",
              first_sample_block: "8000100",
              last_sample_block: "8999700",
              sample_count: 3200,
              first_observed_at_ms: "1700000000000",
              life_count: 2,
            },
            {
              first_block: "9000000",
              first_sample_block: "9000000",
              last_sample_block: String(END),
              sample_count: 3334,
              first_observed_at_ms: "1790000000000",
              life_count: 2,
            },
          ],
          gaps: [
            {
              after_block: "8999700",
              before_block: "9000000",
              gap_count: 70,
              largest_gap_blocks: "40000",
            },
            {
              after_block: "8100000",
              before_block: "8140000",
              gap_count: 70,
              largest_gap_blocks: "40000",
            },
          ],
        },
      },
      HOTKEY,
    );
    ValidatorBasketHistoryArtifactSchema.parse(body);
    assert.deepEqual(body.coverage, {
      gap_threshold_blocks: 600,
      span_from_block: null,
      sample_count: 6534,
      first_sample_block: "8000100",
      first_sample_observed_at: new Date(1_700_000_000_000).toISOString(),
      newest_sample_block: String(END),
      life_count: 2,
      lives: [
        {
          fund_first_block: "8000000",
          first_sample_block: "8000100",
          last_sample_block: "8999700",
          sample_count: 3200,
        },
        {
          fund_first_block: "9000000",
          first_sample_block: "9000000",
          last_sample_block: String(END),
          sample_count: 3334,
        },
      ],
      gap_count: 70,
      largest_gap_blocks: "40000",
      gaps: [
        { after_block: "8999700", before_block: "9000000", gap_blocks: "300" },
        {
          after_block: "8100000",
          before_block: "8140000",
          gap_blocks: "40000",
        },
      ],
    });
  });

  test("the reach is read off the lives' blocks, whatever order they arrive in", () => {
    const life = (first: string, last: string) => ({
      first_block: first,
      first_sample_block: first,
      last_sample_block: last,
      sample_count: 2,
      first_observed_at_ms: first === "9100000" ? "1700000000000" : null,
      life_count: 3,
    });
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: [],
        coverage: {
          lives: [
            life("9300000", "9300300"),
            life("9100000", "9100300"),
            life("9200000", "9200300"),
          ],
          gaps: [],
        },
      },
      HOTKEY,
    );
    const coverage = body.coverage as Row;
    assert.equal(coverage.first_sample_block, "9100000");
    assert.equal(
      coverage.first_sample_observed_at,
      new Date(1_700_000_000_000).toISOString(),
    );
    assert.equal(coverage.newest_sample_block, "9300300");
    assert.equal(coverage.sample_count, 6);
  });

  test("the first sample ever comes from its own probe; the rest are the span's", () => {
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: series(END - 7_200),
        coverage: {
          from_block: "9409400",
          first: { block_number: "7000000", observed_at_ms: "1690000000000" },
          lives: [
            {
              first_block: "9000000",
              first_sample_block: "9409500",
              last_sample_block: String(END),
              sample_count: 723,
              first_observed_at_ms: "1790000000000",
              life_count: 1,
            },
          ],
          gaps: [],
        },
      },
      HOTKEY,
    );
    ValidatorBasketHistoryArtifactSchema.parse(body);
    const coverage = body.coverage as Row;
    assert.equal(coverage.span_from_block, "9409400");
    assert.equal(coverage.first_sample_block, "7000000");
    assert.equal(
      coverage.first_sample_observed_at,
      new Date(1_690_000_000_000).toISOString(),
    );
    assert.equal(coverage.sample_count, 723);
  });

  test("provisional samples are a life with no stamp; malformed rows drop", () => {
    const body = buildValidatorBasketHistory(
      {
        capture: CAPTURE,
        points: [],
        coverage: {
          lives: [
            {
              first_block: null,
              first_sample_block: "5",
              last_sample_block: "605",
              sample_count: 3,
              life_count: 3,
            },
            {
              first_block: "0",
              first_sample_block: "905",
              last_sample_block: "905",
              sample_count: 1,
              life_count: 3,
            },
            { first_block: "9", first_sample_block: "x", sample_count: 1 },
          ],
          gaps: [
            { after_block: "605", before_block: "905" },
            { after_block: "905", before_block: "605" },
            { after_block: null, before_block: "1" },
          ],
        },
      },
      HOTKEY,
    );
    const coverage = body.coverage as Row;
    assert.deepEqual(
      (coverage.lives as Row[]).map((life) => life.fund_first_block),
      [null, null],
    );
    // The store's whole count stands even where a row did not format.
    assert.equal(coverage.life_count, 3);
    assert.equal(coverage.sample_count, 4);
    assert.equal(coverage.first_sample_observed_at, null);
    // No count from the store: the listed holes are the count.
    assert.equal(coverage.gap_count, 1);
    assert.equal(coverage.largest_gap_blocks, null);
    assert.deepEqual(coverage.gaps, [
      { after_block: "605", before_block: "905", gap_blocks: "300" },
    ]);
  });

  test("a fund the store never sampled is an empty report; none read is null", () => {
    const empty = buildValidatorBasketHistory(
      { capture: CAPTURE, points: [], coverage: { lives: [], gaps: [] } },
      HOTKEY,
    );
    assert.deepEqual(empty.coverage, {
      gap_threshold_blocks: 600,
      span_from_block: null,
      sample_count: 0,
      first_sample_block: null,
      first_sample_observed_at: null,
      newest_sample_block: null,
      life_count: 0,
      lives: [],
      gap_count: 0,
      largest_gap_blocks: null,
      gaps: [],
    });
    assert.equal(
      buildValidatorBasketHistory({ capture: CAPTURE, points: [] }, HOTKEY)
        .coverage,
      null,
    );
  });
});

// Golden fixtures: one fund's samples through every event the runtime's two
// return series answer to (subtensor beta_pricing.rs). Deposits and
// redemptions mint and exit at NAV, so they move shares, NAV and the
// deposited/redeemed watermarks but neither series; a dividend compounds
// BasketTwr (and mints its claimants' shares at NAV), never the display
// price; an alpha repricing moves NAV and the display price, never the TWR,
// which is locked at deposit-time pricing; a revival retires the life's
// baseline and TWR, and the fund re-mints at the index level under a new
// first_block. Each event sits on the hourly grid; a custom window
// bracketing it reads exactly that event.
describe("golden fixtures: what each event does to the two return series", () => {
  const DEPOSIT = END - 12_000;
  const REDEEM = END - 9_900;
  const DIVIDEND = END - 7_800;
  const REPRICE = END - 5_400;
  const REVIVE = END - 3_000;
  const START = END - 14_400;

  function state(block: number): Row {
    let shares = 1_000n;
    let nav = 500n;
    let deposited = 6_000n;
    let redeemed = 1_000n;
    let twr = ONE;
    let display = ONE / 2n;
    let first = "9000000";
    if (block >= DEPOSIT) {
      // A deposit of 200 rao at NAV 0.5 mints 400 shares.
      shares += 400n;
      nav += 200n;
      deposited += 200n;
    }
    if (block >= REDEEM) {
      // A redemption of 200 shares exits 100 rao at NAV.
      shares -= 200n;
      nav -= 100n;
      redeemed += 100n;
    }
    if (block >= DIVIDEND) {
      // A dividend worth a quarter of the claimants' stake compounds the TWR
      // by 1.25 and mints their 300 shares at NAV.
      twr = (twr * 5n) / 4n;
      shares += 300n;
      nav += 150n;
    }
    if (block >= REPRICE) {
      // The fund's alpha reprices up a fifth: NAV and display price move.
      nav = (nav * 6n) / 5n;
      display = (display * 6n) / 5n;
    }
    if (block >= REVIVE) {
      // Drained and revived: a new life at the index level, its TWR fresh.
      shares = 1_000n;
      nav = 700n;
      deposited = 9_000n;
      redeemed = 8_000n;
      twr = ONE;
      display = (ONE * 7n) / 10n;
      first = String(REVIVE);
    }
    return sample(block, {
      shares_atomic: String(shares),
      spot_nav_rao: String(nav),
      realizable_nav_rao: String(nav),
      deposited_rao: String(deposited),
      redeemed_rao: String(redeemed),
      staker_twr_q64_bits: String(twr),
      stake_price_q64_bits: String(twr),
      display_price_q64_bits: String(display),
      first_block: first,
    });
  }
  const points: Row[] = [];
  for (let block = START; block <= END; block += BASKET_SAMPLE_SPACING)
    points.push(state(block));
  const across = (event: number) =>
    customWindow(points, event - BASKET_SAMPLE_SPACING, event);
  const marks = (custom: Row) => [
    custom.status,
    custom.staker_return,
    custom.display_price_return,
  ];
  const point = (block: number) =>
    formatBasketHistoryPoint(
      points.find((p) => p.block_number === String(block))!,
    )!;

  test("a deposit moves shares, NAV and deposited; neither return", () => {
    assert.deepEqual(marks(across(DEPOSIT)), [
      "served",
      "0.000000000000000000",
      "0.000000000000000000",
    ]);
    const before = point(DEPOSIT - 300);
    const after = point(DEPOSIT);
    assert.deepEqual(
      [after.shares_atomic, after.spot_nav_rao, after.deposited_rao],
      ["1400", "700", "6200"],
    );
    assert.equal(after.redeemed_rao, before.redeemed_rao);
  });

  test("a redemption moves shares, NAV and redeemed; neither return", () => {
    assert.deepEqual(marks(across(REDEEM)), [
      "served",
      "0.000000000000000000",
      "0.000000000000000000",
    ]);
    const after = point(REDEEM);
    assert.deepEqual(
      [after.shares_atomic, after.spot_nav_rao, after.redeemed_rao],
      ["1200", "600", "1100"],
    );
    assert.equal(after.deposited_rao, point(REDEEM - 300).deposited_rao);
  });

  test("a dividend compounds the staker's TWR only", () => {
    const custom = across(DIVIDEND);
    assert.deepEqual(marks(custom), [
      "served",
      "0.250000000000000000",
      "0.000000000000000000",
    ]);
    assert.equal(custom.staker_twr_start_q64_bits, String(ONE));
    assert.equal(custom.staker_twr_end_q64_bits, String((ONE * 5n) / 4n));
  });

  test("an alpha repricing moves the display price only", () => {
    assert.deepEqual(marks(across(REPRICE)), [
      "served",
      "0.000000000000000000",
      "0.200000000000000000",
    ]);
    assert.equal(
      point(REPRICE).shares_atomic,
      point(REPRICE - 300).shares_atomic,
    );
  });

  test("the events compose: one window across all four is their product", () => {
    assert.deepEqual(marks(customWindow(points, START, REVIVE - 300)), [
      "served",
      "0.250000000000000000",
      "0.200000000000000000",
    ]);
  });

  test("a revival starts a new life: no return spans it, and the new life is served", () => {
    const custom = across(REVIVE);
    assert.deepEqual(marks(custom), ["fund_life_changed", null, null]);
    assert.equal(custom.fund_first_block, String(REVIVE));
    const life = customWindow(points, REVIVE, null);
    assert.deepEqual(marks(life), [
      "served",
      "0.000000000000000000",
      "0.000000000000000000",
    ]);
    assert.equal(life.staker_twr_start_q64_bits, String(ONE));
    // The fixed windows whose baselines fall in the old life say so.
    const body = buildValidatorBasketHistory(
      { capture: CAPTURE, points },
      HOTKEY,
    );
    assert.deepEqual(
      windows(body).map((w) => [w.window, w.status]),
      [
        ["1d", "fund_life_changed"],
        ["7d", "insufficient_history"],
        ["30d", "insufficient_history"],
      ],
    );
  });
});

describe("loadValidatorBasketHistory", () => {
  const hex = basketAccountHex(HOTKEY)!;

  test("no account id, no market store, a misbound one, or a failed read declines", async () => {
    assert.equal(await loadValidatorBasketHistory({}, hex), null);
    assert.equal(
      await loadValidatorBasketHistory(
        {
          MARKET_STORE: marketStoreDouble({
            basketHistory: async () => ({ capture: CAPTURE, points: [] }),
          }),
        },
        null,
      ),
      null,
    );
    assert.equal(
      await loadValidatorBasketHistory(
        { MARKET_STORE: { basketHistory: () => null } },
        hex,
      ),
      null,
    );
    assert.equal(
      await loadValidatorBasketHistory(
        {
          MARKET_STORE: marketStoreDouble({
            basketHistory: async () => {
              throw new Error("statement timeout");
            },
          }),
        },
        hex,
      ),
      null,
    );
  });

  test("a range is passed to the store; none is not", async () => {
    const asked: unknown[][] = [];
    const env = {
      MARKET_STORE: marketStoreDouble({
        basketHistory: async (...args: unknown[]) => {
          asked.push(args);
          return { capture: CAPTURE, points: [] };
        },
      }),
    };
    await loadValidatorBasketHistory(env, hex);
    await loadValidatorBasketHistory(env, hex, { start: 5, end: null });
    assert.deepEqual(asked, [[hex], [hex, { start: 5, end: null }]]);
  });

  test("a bound store is asked for the hotkey's account id", async () => {
    const asked: string[] = [];
    const loaded = await loadValidatorBasketHistory(
      {
        MARKET_STORE: marketStoreDouble({
          basketHistory: async (account: string) => {
            asked.push(account);
            return { capture: CAPTURE, points: [sample(END)] };
          },
        }),
      },
      hex,
    );
    assert.deepEqual(asked, [hex]);
    assert.equal(loaded?.points.length, 1);
  });
});

const boundEnv = (points: Row[]) => ({
  MARKET_STORE: marketStoreDouble({
    basketHistory: async () => ({ capture: CAPTURE, points }),
  }),
});

describe("handleValidatorBasketHistory", () => {
  test("an invalid hotkey is a 400 before any store", async () => {
    const res = await handleValidatorBasketHistory(
      new Request(
        "https://api.metagraph.sh/api/v1/validators/nope/basket/history",
      ),
      {} as unknown as Env,
      "nope",
    );
    assert.equal(res.status, 400);
    assert.equal(
      ((await res.json()) as { error: Row }).error.code,
      "invalid_ss58",
    );
  });

  test("no store is the decline, marked degraded", async () => {
    const res = await handleValidatorBasketHistory(
      new Request(
        `https://api.metagraph.sh/api/v1/validators/${HOTKEY}/basket/history`,
      ),
      {} as unknown as Env,
      HOTKEY,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get(DEGRADED_HEADER), "tier_unavailable");
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).point_count, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      `/metagraph/validators/${HOTKEY}/basket/history.json`,
    );
  });

  test("a bound store serves the history and its returns, unmarked", async () => {
    const res = await handleValidatorBasketHistory(
      new Request(
        `https://api.metagraph.sh/api/v1/validators/${HOTKEY}/basket/history`,
      ),
      boundEnv(series(FULL_FROM)) as unknown as Env,
      HOTKEY,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get(DEGRADED_HEADER), null);
    const data = ((await res.json()) as Row).data as Row;
    ValidatorBasketHistoryArtifactSchema.parse(data);
    assert.equal(data.point_count, 723);
    assert.equal((data.capture as Row).finalized_block, String(END));
    assert.equal(windows(data)[2].staker_return, "0.250000000000000000");
  });
});

describe("the history route through the router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const get = (path: string, env: unknown = {}) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      env as Env,
      ctx,
    );

  test("dispatches to the history handler, not the bare card", async () => {
    const res = await get(`/api/v1/validators/${HOTKEY}/basket/history`);
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.point_count, null);
    assert.equal("basket" in data, false);
    const served = await get(
      `/api/v1/validators/${HOTKEY}/basket/history`,
      boundEnv(series(END - 7200)),
    );
    const servedData = ((await served.json()) as Row).data as Row;
    assert.equal(windows(servedData)[0].status, "served");
  });

  test("a malformed hotkey, an undeclared or malformed parameter and testnet are refused", async () => {
    assert.equal(
      (await get("/api/v1/validators/nope/basket/history")).status,
      400,
    );
    for (const query of [
      "window=7d",
      "block_start=abc",
      "block_start=-1",
      "block_start=1.5",
      "block_end=5",
      "block_start=10&block_end=10",
      "block_start=10&block_end=5",
    ]) {
      const res = await get(
        `/api/v1/validators/${HOTKEY}/basket/history?${query}`,
      );
      assert.equal(res.status, 400, query);
    }
    const refused = await get(
      `/api/v1/validators/${HOTKEY}/basket/history?block_start=10&block_end=5`,
    );
    const error = ((await refused.json()) as { error: Row }).error;
    assert.equal(error.code, "invalid_query");
    assert.match(String(error.message), /earlier than block_end/);
    assert.equal(
      (await get(`/api/v1/testnet/validators/${HOTKEY}/basket/history`)).status,
      404,
    );
  });
});

describe("the history route's data budget", () => {
  test("an over-limit caller is refused before the store, and served once the limiter allows", async () => {
    let allow = false;
    let reads = 0;
    const keys: string[] = [];
    const env = {
      MARKET_STORE: marketStoreDouble({
        basketHistory: async () => {
          reads += 1;
          return { capture: CAPTURE, points: series(END - 7200) };
        },
      }),
      DATA_RATE_LIMITER: {
        limit({ key }: { key: string }) {
          keys.push(key);
          return Promise.resolve({ success: allow });
        },
      },
    };
    const get = () =>
      handleRequest(
        new Request(
          `https://api.metagraph.sh/api/v1/validators/${HOTKEY}/basket/history`,
          { headers: { "cf-connecting-ip": "203.0.113.9" } },
        ),
        env as unknown as Env,
        {
          waitUntil() {},
          passThroughOnException() {},
        } as unknown as ExecutionContext,
      );
    const limited = await get();
    assert.equal(limited.status, 429);
    assert.equal(
      ((await limited.json()) as { error: Row }).error.code,
      "data_rate_limited",
    );
    assert.equal(reads, 0);
    allow = true;
    const served = await get();
    assert.equal(served.status, 200);
    assert.equal(reads, 1);
    assert.deepEqual(keys, ["data:203.0.113.9", "data:203.0.113.9"]);
  });
});

describe("a custom window through the router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  test("block_start and block_end reach the store and come back as the custom window", async () => {
    const asked: unknown[] = [];
    const points = series(FULL_FROM);
    const env = {
      MARKET_STORE: marketStoreDouble({
        basketHistory: async (_account: string, range: unknown) => {
          asked.push(range);
          return {
            capture: CAPTURE,
            points,
            range: lookup(points, END - 100_000, END - 50_000),
          };
        },
      }),
    };
    const res = await handleRequest(
      new Request(
        `https://api.metagraph.sh/api/v1/validators/${HOTKEY}/basket/history?block_start=${END - 100_000}&block_end=${END - 50_000}`,
      ),
      env as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    assert.deepEqual(asked, [{ start: END - 100_000, end: END - 50_000 }]);
    const data = ((await res.json()) as Row).data as Row;
    ValidatorBasketHistoryArtifactSchema.parse(data);
    const custom = windows(data).at(-1)!;
    assert.equal(custom.window, "custom");
    assert.equal(custom.status, "served");
    assert.equal(custom.target_start_block, String(END - 100_000));
    assert.equal(custom.target_end_block, String(END - 50_000));
    // The series is flat between its first and last sample.
    assert.equal(custom.staker_return, "0.000000000000000000");
  });
});

describe("get_validator_basket_history (MCP)", () => {
  async function call(args: Row, env: unknown) {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_validator_basket_history", arguments: args },
        }),
      }),
      env as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    return ((await res.json()) as Row).result as Row;
  }

  test("the same decline and the same answer as the route", async () => {
    const declined = await call({ hotkey: HOTKEY }, createLocalArtifactEnv());
    const data = declined.structuredContent as Row;
    assert.equal(data.capture, null);
    assert.equal(data.point_count, null);
    const served = await call(
      { hotkey: HOTKEY },
      { ...createLocalArtifactEnv(), ...boundEnv(series(FULL_FROM)) },
    );
    const servedData = served.structuredContent as Row;
    assert.deepEqual(
      servedData,
      buildValidatorBasketHistory(
        { capture: CAPTURE, points: series(FULL_FROM) },
        HOTKEY,
      ),
    );
  });

  test("an invalid hotkey is refused as invalid_params", async () => {
    const refused = await call({ hotkey: "nope" }, createLocalArtifactEnv());
    assert.equal(refused.isError, true);
  });

  test("a custom window answers as the route does; a bad pair is refused", async () => {
    const points = series(FULL_FROM);
    const range = { start: END - 7_200, end: null };
    const env = {
      ...createLocalArtifactEnv(),
      MARKET_STORE: marketStoreDouble({
        basketHistory: async () => ({
          capture: CAPTURE,
          points,
          range: lookup(points, range.start, range.end),
        }),
      }),
    };
    const served = await call(
      { hotkey: HOTKEY, block_start: END - 7_200 },
      env,
    );
    assert.deepEqual(
      served.structuredContent,
      buildValidatorBasketHistory(
        { capture: CAPTURE, points, range: lookup(points, range.start, null) },
        HOTKEY,
        range,
      ),
    );
    for (const args of [
      { block_end: END },
      { block_start: END, block_end: END - 1 },
      { block_start: "9000000" },
      { block_start: -5 },
    ]) {
      const refused = await call({ hotkey: HOTKEY, ...args }, env);
      assert.equal(refused.isError, true, JSON.stringify(args));
    }
  });
});
