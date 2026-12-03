// The basket history route (#12020): the exact return arithmetic, the
// window rules (coverage, tolerance, fund lives, provisional baselines), the
// market-store loader's declines, the REST handler, the router and the MCP
// tool. The SQL behind MarketStore.basketHistory runs against PostgreSQL in
// tests/market-store.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  BASKET_HISTORY_SPAN_BLOCKS,
  BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS,
  VALIDATOR_BASKET_HISTORY_FIELD_SOURCES,
  basketAccountHex,
  basketReturn,
  buildValidatorBasketHistory,
  formatBasketHistoryPoint,
  loadValidatorBasketHistory,
} from "../src/validator-baskets.ts";
import {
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
      version: 1,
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

  test("a malformed hotkey, a query parameter and testnet are refused", async () => {
    assert.equal(
      (await get("/api/v1/validators/nope/basket/history")).status,
      400,
    );
    assert.equal(
      (await get(`/api/v1/validators/${HOTKEY}/basket/history?window=7d`))
        .status,
      400,
    );
    assert.equal(
      (await get(`/api/v1/testnet/validators/${HOTKEY}/basket/history`)).status,
      404,
    );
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
});
