// The shared benchmark and the backfill report (#12020): every fund's return
// over one period (the same start and end sample blocks for all), its
// statuses and ranking tiers, the request rules REST and MCP share, the
// store's coverage report, both loaders' declines, the handlers, the router
// (including its rate limit and the recovery after it) and the MCP tools.
// The SQL behind basketBenchmark and basketCoverage runs against PostgreSQL
// in tests/market-store.test.ts and, for its plans, tests/basket-reads.tsdb.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  BASKET_BENCHMARK_FIELD_SOURCES,
  BASKET_BENCHMARK_RANKINGS,
  BASKET_COVERAGE_FIELD_SOURCES,
  BASKET_GAP_THRESHOLD_BLOCKS,
  BASKET_RETURN_WINDOWS,
  basketBenchmarkRequest,
  benchmarkWindowBlocks,
  buildBasketBenchmark,
  buildBasketCoverage,
  loadBasketBenchmark,
  loadBasketCoverage,
  type BasketBenchmarkRequest,
} from "../src/validator-baskets.ts";
import {
  BASKET_BENCHMARK_RANKINGS as QUERY_RANKINGS,
  BASKET_BENCHMARK_WINDOWS,
} from "../schemas-src/route-queries.ts";
import {
  BasketCoverageArtifactSchema,
  BasketReturnsArtifactSchema,
} from "../schemas-src/routes/validator-baskets.ts";
import {
  handleBasketCoverage,
  handleBasketReturns,
} from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { DEGRADED_HEADER } from "../workers/edge-cache.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { marketStoreDouble } from "./helpers/market-store-double.ts";
import type { Row } from "./row-type.ts";

const ONE = 1n << 64n;
const END = 10_000_000;
const START = END - 7_200;
const CAPTURE = {
  finalized_block: String(END),
  finalized_block_hash: "0x" + "ab".repeat(32),
  runtime_spec_version: 497,
  decoder_version: "metagraphed/chain-gamma-capture",
  accepted_at_ms: "1796000000000",
};

const account = (byte: number) => "0x" + byte.toString(16).repeat(32);
const ss58 = (byte: number) =>
  encodeAccountId32(new Uint8Array(32).fill(byte))!;

/** One fund's stored sample at one block, as basketBenchmark's rows are. */
function row(byte: number, block: number, overrides: Row = {}): Row {
  return {
    hotkey: account(byte),
    block_number: String(block),
    observed_at_ms: String(1_796_000_000_000 - (END - block) * 12_000),
    shares_atomic: "1000",
    spot_nav_rao: "500",
    realizable_nav_rao: "490",
    deposited_rao: "600",
    redeemed_rao: "100",
    display_price_q64_bits: String(ONE / 2n),
    stake_price_q64_bits: String(ONE),
    staker_twr_q64_bits: String(ONE),
    spot_price_q64_bits: String(ONE / 2n),
    pending_entitlement_q64_bits: "0",
    provisional: 0,
    first_block: "9000000",
    holdings_count: 2,
    trading_frozen: 0,
    ...overrides,
  };
}

const twr = (bits: bigint) => ({ staker_twr_q64_bits: String(bits) });
const price = (bits: bigint) => ({ display_price_q64_bits: String(bits) });

/** Nine funds, one per outcome a shared period can have. */
const ROWS: Row[] = [
  // 0x11: staker +25%, holder -25%.
  row(0x11, START),
  row(0x11, END, { ...twr(ONE + ONE / 4n), ...price((ONE * 3n) / 8n) }),
  // 0x22: staker +50%, holder flat.
  row(0x22, START),
  row(0x22, END, twr(ONE + ONE / 2n)),
  // 0x33: staker +100% and holder +50%, from a provisional start.
  row(0x33, START, { provisional: 1 }),
  row(0x33, END, { ...twr(2n * ONE), ...price((ONE * 3n) / 4n) }),
  // 0x44: revived inside the period.
  row(0x44, START),
  row(0x44, END, { first_block: String(END - 300) }),
  // 0x55: born inside it.
  row(0x55, END),
  // 0x66: retired inside it.
  row(0x66, START),
  // 0x77: its end is unstamped.
  row(0x77, START),
  row(0x77, END, { first_block: "0", provisional: 1 }),
  // 0x88: a zero TWR baseline (no staker return); holder +20%.
  row(0x88, START, twr(0n)),
  row(0x88, END, price((ONE * 3n) / 5n)),
  // 0x99: 0x11's staker return, a better holder return.
  row(0x99, START),
  row(0x99, END, twr(ONE + ONE / 4n)),
];

const DAY: BasketBenchmarkRequest = {
  window: "1d",
  blockStart: null,
  blockEnd: null,
  rankBy: "staker_return",
};

const loaded = (overrides: Row = {}) => ({
  capture: CAPTURE,
  end_block: String(END),
  start_block: String(START),
  start_target: String(START),
  rows: ROWS,
  ...overrides,
});

function benchmark(
  request: BasketBenchmarkRequest,
  answer: ReturnType<typeof loaded> | null = loaded(),
): Row {
  const body = buildBasketBenchmark(answer, request);
  BasketReturnsArtifactSchema.parse(body);
  return body;
}

const funds = (body: Row) => body.funds as Row[];

describe("basketBenchmarkRequest: one period, for REST and MCP alike", () => {
  test("defaults, a fixed window, a custom start and an end before the newest capture", () => {
    assert.deepEqual(basketBenchmarkRequest({}), {
      request: {
        window: "30d",
        blockStart: null,
        blockEnd: null,
        rankBy: "root_staker_return",
      },
    });
    assert.deepEqual(
      basketBenchmarkRequest({
        window: "7d",
        rank_by: "display_price_return",
      }),
      {
        request: {
          window: "7d",
          blockStart: null,
          blockEnd: null,
          rankBy: "display_price_return",
        },
      },
    );
    assert.deepEqual(basketBenchmarkRequest({ block_start: 5 }), {
      request: {
        window: null,
        blockStart: 5,
        blockEnd: null,
        rankBy: "root_staker_return",
      },
    });
    assert.deepEqual(basketBenchmarkRequest({ block_start: 5, block_end: 6 }), {
      request: {
        window: null,
        blockStart: 5,
        blockEnd: 6,
        rankBy: "root_staker_return",
      },
    });
    // An end alone is a window before it.
    assert.deepEqual(basketBenchmarkRequest({ block_end: 100 }), {
      request: {
        window: "30d",
        blockStart: null,
        blockEnd: 100,
        rankBy: "root_staker_return",
      },
    });
  });

  test("each refusal names its parameter", () => {
    const refused = (query: Row) => {
      const checked = basketBenchmarkRequest(query);
      assert.ok("error" in checked, JSON.stringify(query));
      return checked.error.parameter;
    };
    assert.equal(refused({ window: "2d" }), "window");
    assert.equal(refused({ rank_by: "nav" }), "rank_by");
    assert.equal(refused({ window: "7d", block_start: 5 }), "window");
    assert.equal(refused({ block_start: -1 }), "block_start");
    assert.equal(refused({ block_start: 6, block_end: 5 }), "block_start");
    assert.equal(refused({ block_start: 5, block_end: 5 }), "block_start");
    assert.equal(refused({ block_end: "x" }), "block_end");
    assert.equal(refused({ block_end: -1 }), "block_end");
    const window = basketBenchmarkRequest({ window: "2d" });
    assert.ok("error" in window);
    assert.match(window.error.message, /1d, 7d, 30d/);
  });

  test("an explicit null is an unset parameter", () => {
    assert.deepEqual(
      basketBenchmarkRequest({
        window: null,
        block_start: null,
        block_end: null,
        rank_by: null,
      }),
      basketBenchmarkRequest({}),
    );
  });

  test("the route's windows and rankings are the builder's", () => {
    assert.deepEqual(
      [...BASKET_BENCHMARK_WINDOWS],
      BASKET_RETURN_WINDOWS.map((spec) => spec.window),
    );
    assert.deepEqual([...QUERY_RANKINGS], [...BASKET_BENCHMARK_RANKINGS]);
    assert.equal(benchmarkWindowBlocks(DAY), 7_200);
    assert.equal(
      benchmarkWindowBlocks({ ...DAY, window: "30d" }),
      BASKET_RETURN_WINDOWS[2].blocks,
    );
    assert.equal(
      benchmarkWindowBlocks({ ...DAY, window: null, blockStart: 1 }),
      null,
    );
  });
});

describe("buildBasketBenchmark: one shared period, every fund named", () => {
  test("no capture is the decline", () => {
    const body = benchmark(DAY, null);
    assert.equal(body.capture, null);
    assert.equal(body.benchmark, null);
    assert.equal(body.fund_count, null);
    assert.equal(body.ranked_count, null);
    assert.deepEqual(body.funds, []);
    assert.equal(body.rank_by, "staker_return");
  });

  test("the period: shared blocks, their targets and their times", () => {
    const body = benchmark(DAY);
    assert.deepEqual(body.field_sources, BASKET_BENCHMARK_FIELD_SOURCES);
    assert.deepEqual(body.benchmark, {
      window: "1d",
      window_blocks: 7_200,
      target_start_block: String(START),
      target_end_block: String(END),
      start_block: String(START),
      start_observed_at: new Date(
        1_796_000_000_000 - 7_200 * 12_000,
      ).toISOString(),
      end_block: String(END),
      end_observed_at: new Date(1_796_000_000_000).toISOString(),
      status: "served",
    });
    assert.equal(body.fund_count, 9);
  });

  test("ranked on the staker's return: non-provisional first, then provisional, then the rest by status", () => {
    const body = benchmark(DAY);
    assert.deepEqual(
      funds(body).map((f) => [f.rank, f.account_id, f.status, f.staker_return]),
      [
        [1, account(0x22), "served", "0.500000000000000000"],
        // A tie on the ranked series falls to the other series.
        [2, account(0x99), "served", "0.250000000000000000"],
        [3, account(0x11), "served", "0.250000000000000000"],
        // The largest return, but from a provisional start.
        [4, account(0x33), "served", "1.000000000000000000"],
        // Served, but with no staker return to rank.
        [null, account(0x88), "served", null],
        [null, account(0x44), "fund_life_changed", null],
        [null, account(0x66), "not_sampled_at_end", null],
        [null, account(0x55), "not_sampled_at_start", null],
        [null, account(0x77), "unstamped_fund_life", null],
      ],
    );
    assert.equal(body.ranked_count, 4);
    const [top] = funds(body);
    assert.equal(top.hotkey, ss58(0x22));
    assert.equal(top.provisional, false);
    assert.equal(top.fund_first_block, "9000000");
    assert.equal(top.staker_twr_start_q64_bits, String(ONE));
    assert.equal(top.staker_twr_end_q64_bits, String(ONE + ONE / 2n));
    assert.equal(top.display_price_return, "0.000000000000000000");
    const provisional = funds(body)[3];
    assert.equal(provisional.provisional, true);
  });

  test("ranked on the root staker's return: entitlement growth at realizable NAV, the TWR aside (MET-7896)", () => {
    // End entitlement marks at a 0.5 spot from a zero start: BasketRate grew
    // by 2y shares per staked rao, each worth 490 / 1000 at the end.
    const grown: Record<number, bigint> = {
      0x11: ONE / 100n,
      0x22: ONE / 200n,
      0x99: ONE / 50n,
      0x33: ONE,
    };
    const rows = ROWS.map((r) => {
      const byte = Number.parseInt(String(r.hotkey).slice(2, 4), 16);
      return r.block_number === String(END) && grown[byte] !== undefined
        ? { ...r, pending_entitlement_q64_bits: String(grown[byte]) }
        : r;
    });
    const body = benchmark(
      { ...DAY, rankBy: "root_staker_return" },
      loaded({ rows }),
    );
    assert.equal(body.rank_by, "root_staker_return");
    assert.deepEqual(
      funds(body)
        .filter((f) => f.rank !== null)
        .map((f) => [f.rank, f.account_id, f.root_staker_return]),
      [
        [1, account(0x99), "0.019600000000000000"],
        [2, account(0x11), "0.009800000000000000"],
        [3, account(0x22), "0.004900000000000000"],
        // A zero TWR baseline still has an entitlement to read.
        [4, account(0x88), "0.000000000000000000"],
        // The largest return, but from a provisional start.
        [5, account(0x33), "0.980000000000000000"],
      ],
    );
    const top = funds(body)[0];
    assert.equal(top.pending_entitlement_start_q64_bits, "0");
    assert.equal(top.pending_entitlement_end_q64_bits, String(ONE / 50n));
    assert.notEqual(top.root_staker_apy, null);
  });

  test("ranked on the holder's return, the same funds reorder", () => {
    const body = benchmark({ ...DAY, rankBy: "display_price_return" });
    assert.equal(body.rank_by, "display_price_return");
    assert.deepEqual(
      funds(body)
        .filter((f) => f.rank !== null)
        .map((f) => [f.rank, f.account_id, f.display_price_return]),
      [
        [1, account(0x88), "0.200000000000000000"],
        [2, account(0x22), "0.000000000000000000"],
        [3, account(0x99), "0.000000000000000000"],
        [4, account(0x11), "-0.250000000000000000"],
        [5, account(0x33), "0.500000000000000000"],
      ],
    );
    assert.equal(body.ranked_count, 5);
  });

  test("an unserved fund carries the marks it has and no return", () => {
    const byAccount = new Map(
      funds(benchmark(DAY)).map((f) => [f.account_id, f]),
    );
    const born = byAccount.get(account(0x55))!;
    assert.equal(born.staker_twr_start_q64_bits, null);
    assert.equal(born.staker_twr_end_q64_bits, String(ONE));
    const retired = byAccount.get(account(0x66))!;
    assert.equal(retired.staker_twr_start_q64_bits, String(ONE));
    assert.equal(retired.staker_twr_end_q64_bits, null);
    const revived = byAccount.get(account(0x44))!;
    assert.equal(revived.fund_first_block, String(END - 300));
    assert.equal(revived.display_price_return, null);
    const unstamped = byAccount.get(account(0x77))!;
    assert.equal(unstamped.fund_first_block, null);
    assert.equal(unstamped.provisional, true);
  });

  test("rows at other blocks or with no account are not funds", () => {
    const body = benchmark(
      DAY,
      loaded({
        rows: [
          row(0x11, START),
          row(0x11, END),
          row(0x11, END - 300),
          { ...row(0x22, END), hotkey: "5Fnot" },
          { ...row(0x33, END), block_number: "x" },
        ],
      }),
    );
    assert.deepEqual(
      funds(body).map((f) => [f.account_id, f.status]),
      [[account(0x11), "served"]],
    );
  });

  test("an empty store, a start past history and an end off its target serve no period", () => {
    const none = benchmark(
      DAY,
      loaded({
        end_block: null,
        start_block: null,
        start_target: null,
        rows: [],
      }),
    );
    assert.equal((none.benchmark as Row).status, "no_samples");
    assert.equal(none.fund_count, null);
    assert.deepEqual(none.funds, []);
    const short = benchmark(
      { ...DAY, window: "30d" },
      loaded({
        start_block: null,
        start_target: String(END - 216_000),
        rows: [row(0x11, END)],
      }),
    );
    assert.equal((short.benchmark as Row).status, "insufficient_history");
    assert.equal((short.benchmark as Row).start_block, null);
    assert.equal(
      (short.benchmark as Row).target_start_block,
      String(END - 216_000),
    );
    // A named end whose newest sample block is 900 blocks before it.
    const off = benchmark(
      { ...DAY, window: null, blockStart: START - 100_000, blockEnd: START },
      loaded({
        end_block: String(START - 900),
        start_block: String(START - 100_200),
      }),
    );
    assert.equal((off.benchmark as Row).status, "insufficient_history");
    assert.equal((off.benchmark as Row).target_end_block, String(START));
    // A named start beyond the tolerance of the block that answers it.
    const far = benchmark(
      { ...DAY, window: null, blockStart: START, blockEnd: null },
      loaded({ start_block: String(START - 900) }),
    );
    assert.equal((far.benchmark as Row).status, "insufficient_history");
  });

  test("a custom period: its blocks named, its width the targets'", () => {
    const body = benchmark(
      { ...DAY, window: null, blockStart: START - 50, blockEnd: null },
      loaded(),
    );
    const period = body.benchmark as Row;
    assert.equal(period.window, "custom");
    assert.equal(period.window_blocks, 7_250);
    assert.equal(period.target_start_block, String(START - 50));
    assert.equal(period.status, "insufficient_history");
    // A sample after its target never answers for it, at either end.
    const late = benchmark(
      {
        ...DAY,
        window: null,
        blockStart: START - 100_000,
        blockEnd: END - 100,
      },
      loaded({ start_block: String(START - 100_200) }),
    );
    assert.equal((late.benchmark as Row).status, "insufficient_history");
    // Samples at or before both targets, within the tolerance, serve.
    const served = benchmark(
      { ...DAY, window: null, blockStart: START + 250, blockEnd: END + 100 },
      loaded(),
    );
    assert.equal((served.benchmark as Row).status, "served");
    assert.equal((served.benchmark as Row).window_blocks, 7_050);
    assert.equal(served.ranked_count, 4);
  });
});

describe("buildBasketBenchmark: ties, edges and declines", () => {
  // Five funds over the same day: 0xa1 has no staker return (a zero TWR
  // baseline) and a +20% holder return; 0xa2 and 0xa3 are identical, a flat
  // staker and +20% holder; 0xa4 and 0xa5 are identical, no staker return
  // and a flat holder.
  const TIES: Row[] = [
    row(0xa1, START, twr(0n)),
    row(0xa1, END, price((ONE * 3n) / 5n)),
    row(0xa2, START),
    row(0xa2, END, price((ONE * 3n) / 5n)),
    row(0xa3, START),
    row(0xa3, END, price((ONE * 3n) / 5n)),
    row(0xa4, START, twr(0n)),
    row(0xa4, END),
    row(0xa5, START, twr(0n)),
    row(0xa5, END),
  ];
  const order = (body: Row) =>
    funds(body).map((fund) => [fund.account_id, fund.rank]);

  test("on the holder series: a missing staker return ranks below a present one, then the account", () => {
    const body = benchmark(
      { ...DAY, rankBy: "display_price_return" },
      loaded({ rows: TIES }),
    );
    assert.deepEqual(order(body), [
      [account(0xa2), 1],
      [account(0xa3), 2],
      [account(0xa1), 3],
      [account(0xa4), 4],
      [account(0xa5), 5],
    ]);
  });

  test("on the staker series: funds without one are unranked, ordered by the holder series, then the account", () => {
    const body = benchmark(DAY, loaded({ rows: TIES }));
    assert.deepEqual(order(body), [
      [account(0xa2), 1],
      [account(0xa3), 2],
      [account(0xa1), null],
      [account(0xa4), null],
      [account(0xa5), null],
    ]);
    assert.equal(body.ranked_count, 2);
  });

  test("a custom start at or past the newest capture is a period of no blocks, never served", () => {
    const body = benchmark(
      { ...DAY, window: null, blockStart: END + 300 },
      loaded({ start_block: String(END), start_target: String(END + 300) }),
    );
    const period = body.benchmark as Row;
    assert.equal(period.window, "custom");
    assert.equal(period.window_blocks, 0);
    assert.equal(period.status, "insufficient_history");
    assert.deepEqual(funds(body), []);
  });

  test("samples with no observation time serve the period with its times null", () => {
    const untimed = ROWS.map((one) => ({ ...one, observed_at_ms: null }));
    const body = benchmark(DAY, loaded({ rows: untimed }));
    const period = body.benchmark as Row;
    assert.equal(period.status, "served");
    assert.equal(period.start_observed_at, null);
    assert.equal(period.end_observed_at, null);
    assert.equal(body.ranked_count, benchmark(DAY).ranked_count);
  });

  test("a fund outside the period whose sample names no provisional flag reports it unknown, never false", () => {
    // 0xb1 retired inside the period and 0xb2 was born inside it, each with
    // one sample whose provisional flag did not read; 0xb3 retired with a
    // readable one.
    const body = benchmark(
      DAY,
      loaded({
        rows: [
          row(0xb1, START, { provisional: null }),
          row(0xb2, END, { provisional: null }),
          row(0xb3, START, { provisional: 1 }),
        ],
      }),
    );
    assert.deepEqual(
      funds(body).map((fund) => [
        fund.account_id,
        fund.status,
        fund.provisional,
        fund.rank,
      ]),
      [
        [account(0xb1), "not_sampled_at_end", null, null],
        [account(0xb3), "not_sampled_at_end", true, null],
        [account(0xb2), "not_sampled_at_start", null, null],
      ],
    );
  });

  test("a capture row missing its identity declines both reports", () => {
    const unpinned = { ...CAPTURE, finalized_block_hash: null };
    const returns = benchmark(DAY, loaded({ capture: unpinned }));
    assert.deepEqual([returns.capture, returns.benchmark], [null, null]);
    const coverage = buildBasketCoverage({ ...COVERAGE, capture: unpinned });
    BasketCoverageArtifactSchema.parse(coverage);
    assert.deepEqual([coverage.capture, coverage.store], [null, null]);
  });
});

describe("loadBasketBenchmark", () => {
  test("no store, a misbound one, or a failed read declines", async () => {
    assert.equal(await loadBasketBenchmark({}, DAY), null);
    assert.equal(
      await loadBasketBenchmark(
        { MARKET_STORE: { basketBenchmark: () => null } },
        DAY,
      ),
      null,
    );
    assert.equal(
      await loadBasketBenchmark(
        {
          MARKET_STORE: marketStoreDouble({
            basketBenchmark: async () => {
              throw new Error("statement timeout");
            },
          }),
        },
        DAY,
      ),
      null,
    );
  });

  test("the store is asked for exactly one of a start block and a window", async () => {
    const asked: unknown[] = [];
    const env = {
      MARKET_STORE: marketStoreDouble({
        basketBenchmark: async (request: unknown) => {
          asked.push(request);
          return loaded();
        },
      }),
    };
    await loadBasketBenchmark(env, DAY);
    await loadBasketBenchmark(env, {
      ...DAY,
      window: null,
      blockStart: 5,
      blockEnd: 9,
    });
    assert.deepEqual(asked, [
      { blockEnd: null, blockStart: null, windowBlocks: 7_200 },
      { blockEnd: 9, blockStart: 5, windowBlocks: null },
    ]);
  });
});

const COVERAGE = {
  capture: CAPTURE,
  store: {
    first_sample_block: "8000000",
    first_sample_observed_at_ms: "1700000000000",
    span_from_block: "9409400",
    newest_sample_block: String(END),
    sample_block_count: 6_600,
    gap_count: 80,
    largest_gap_blocks: "40000",
  },
  gaps: [
    { after_block: "9000000", before_block: "9001200" },
    { after_block: "8100000", before_block: "8140000" },
  ],
  funds: [
    {
      hotkey: account(0x22),
      fund_first_block: "8000000",
      first_sample_block: "8000000",
      first_observed_at_ms: "1700000000000",
    },
    {
      hotkey: account(0x33),
      fund_first_block: "0",
      first_sample_block: "9500000",
      first_observed_at_ms: null,
    },
    { hotkey: "5Fnot", first_sample_block: "1" },
    { hotkey: account(0x44), first_sample_block: null },
  ],
};

describe("buildBasketCoverage: the store's reach and holes", () => {
  test("no capture is the decline", () => {
    const body = buildBasketCoverage(null);
    BasketCoverageArtifactSchema.parse(body);
    assert.deepEqual(
      [body.capture, body.store, body.fund_count, body.funds],
      [null, null, null, []],
    );
    assert.equal(body.gap_threshold_blocks, BASKET_GAP_THRESHOLD_BLOCKS);
  });

  test("the store's sampled blocks, its holes and each fund's reach", () => {
    const body = buildBasketCoverage(COVERAGE);
    BasketCoverageArtifactSchema.parse(body);
    assert.deepEqual(body.field_sources, BASKET_COVERAGE_FIELD_SOURCES);
    assert.deepEqual(body.store, {
      first_sample_block: "8000000",
      first_sample_observed_at: new Date(1_700_000_000_000).toISOString(),
      span_from_block: "9409400",
      newest_sample_block: String(END),
      sample_block_count: 6_600,
      gap_count: 80,
      largest_gap_blocks: "40000",
      gaps: [
        { after_block: "9000000", before_block: "9001200", gap_blocks: "1200" },
        {
          after_block: "8100000",
          before_block: "8140000",
          gap_blocks: "40000",
        },
      ],
    });
    assert.equal(body.fund_count, 2);
    assert.deepEqual(body.funds, [
      {
        hotkey: ss58(0x22),
        account_id: account(0x22),
        first_sample_block: "8000000",
        first_sample_observed_at: new Date(1_700_000_000_000).toISOString(),
        fund_first_block: "8000000",
      },
      {
        hotkey: ss58(0x33),
        account_id: account(0x33),
        first_sample_block: "9500000",
        first_sample_observed_at: null,
        fund_first_block: null,
      },
    ]);
  });

  test("a store with no sampled block has no reach", () => {
    const body = buildBasketCoverage({
      capture: CAPTURE,
      store: null,
      gaps: [],
      funds: [],
    });
    BasketCoverageArtifactSchema.parse(body);
    assert.equal(body.store, null);
    assert.equal(body.fund_count, 0);
  });
});

describe("loadBasketCoverage", () => {
  test("no store, a misbound one, or a failed read declines; a bound one answers", async () => {
    assert.equal(await loadBasketCoverage({}), null);
    assert.equal(
      await loadBasketCoverage({
        MARKET_STORE: { basketCoverage: () => null },
      }),
      null,
    );
    assert.equal(
      await loadBasketCoverage({
        MARKET_STORE: marketStoreDouble({
          basketCoverage: async () => {
            throw new Error("statement timeout");
          },
        }),
      }),
      null,
    );
    assert.equal(
      (
        await loadBasketCoverage({
          MARKET_STORE: marketStoreDouble({
            basketCoverage: async () => COVERAGE,
          }),
        })
      )?.store?.sample_block_count,
      6_600,
    );
  });
});

const boundEnv = (counter?: { reads: number }) => ({
  MARKET_STORE: marketStoreDouble({
    basketBenchmark: async () => {
      if (counter) counter.reads += 1;
      return loaded();
    },
    basketCoverage: async () => {
      if (counter) counter.reads += 1;
      return COVERAGE;
    },
  }),
});

describe("the handlers", () => {
  const url = (path: string) =>
    `https://api.metagraph.sh/api/v1/chain/baskets/${path}`;

  test("no store is the decline, marked degraded, under each artifact path", async () => {
    for (const [handler, path, artifact] of [
      [handleBasketReturns, "returns", "/metagraph/chain/baskets/returns.json"],
      [
        handleBasketCoverage,
        "coverage",
        "/metagraph/chain/baskets/coverage.json",
      ],
    ] as const) {
      const res = await handler(new Request(url(path)), {} as unknown as Env);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get(DEGRADED_HEADER), "tier_unavailable");
      const body = (await res.json()) as Row;
      assert.equal((body.data as Row).capture, null);
      assert.equal((body.meta as Row).artifact_path, artifact);
    }
  });

  test("a bound store serves both, unmarked", async () => {
    const returns = await handleBasketReturns(
      new Request(url("returns?window=1d")),
      boundEnv() as unknown as Env,
    );
    assert.equal(returns.headers.get(DEGRADED_HEADER), null);
    const data = ((await returns.json()) as Row).data as Row;
    BasketReturnsArtifactSchema.parse(data);
    // Ranked on the root staker's return by default: every served fund has
    // both entitlement marks, so 0x88 (no TWR baseline) ranks too.
    assert.equal(data.ranked_count, 5);
    const coverage = await handleBasketCoverage(
      new Request(url("coverage")),
      boundEnv() as unknown as Env,
    );
    const report = ((await coverage.json()) as Row).data as Row;
    BasketCoverageArtifactSchema.parse(report);
    assert.equal(report.fund_count, 2);
  });
});

describe("the routes through the router", () => {
  const CLIENT_IP = "203.0.113.9";
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const get = (path: string, env: unknown = {}) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`, {
        headers: { "cf-connecting-ip": CLIENT_IP },
      }),
      env as Env,
      ctx,
    );

  test("both dispatch to their handlers, not the funds list", async () => {
    const returns = await get("/api/v1/chain/baskets/returns", boundEnv());
    assert.equal(returns.status, 200);
    const data = ((await returns.json()) as Row).data as Row;
    assert.equal((data.benchmark as Row).window, "30d");
    assert.equal("baskets" in data, false);
    const coverage = await get("/api/v1/chain/baskets/coverage", boundEnv());
    assert.equal(coverage.status, 200);
    assert.equal((((await coverage.json()) as Row).data as Row).fund_count, 2);
  });

  test("an undeclared or malformed parameter and testnet are refused", async () => {
    for (const path of [
      "/api/v1/chain/baskets/returns?window=2d",
      "/api/v1/chain/baskets/returns?rank_by=nav",
      "/api/v1/chain/baskets/returns?block_start=abc",
      "/api/v1/chain/baskets/returns?window=7d&block_start=5",
      "/api/v1/chain/baskets/returns?block_start=9&block_end=9",
      "/api/v1/chain/baskets/returns?limit=5",
      "/api/v1/chain/baskets/coverage?window=7d",
    ])
      assert.equal((await get(path)).status, 400, path);
    const pair = await get(
      "/api/v1/chain/baskets/returns?window=7d&block_start=5",
    );
    assert.equal(
      ((await pair.json()) as { error: Row }).error.code,
      "invalid_query",
    );
    for (const path of [
      "/api/v1/testnet/chain/baskets/returns",
      "/api/v1/testnet/chain/baskets/coverage",
    ])
      assert.equal((await get(path)).status, 404, path);
  });

  test("an over-limit caller is refused before the store, and served once the limiter allows", async () => {
    for (const path of [
      "/api/v1/chain/baskets/returns?window=7d",
      "/api/v1/chain/baskets/coverage",
    ]) {
      let allow = false;
      const keys: string[] = [];
      const counter = { reads: 0 };
      const env = {
        ...createLocalArtifactEnv(),
        ...boundEnv(counter),
        DATA_RATE_LIMITER: {
          limit({ key }: { key: string }) {
            keys.push(key);
            return Promise.resolve({ success: allow });
          },
        },
      };
      const limited = await get(path, env);
      assert.equal(limited.status, 429, path);
      assert.equal(
        ((await limited.json()) as { error: Row }).error.code,
        "data_rate_limited",
      );
      assert.equal(limited.headers.get("x-ratelimit-remaining"), "0");
      // The gate runs ahead of the store.
      assert.equal(counter.reads, 0);
      // The window passes: the same caller is served from the store.
      allow = true;
      const served = await get(path, env);
      assert.equal(served.status, 200, path);
      assert.equal(served.headers.get(DEGRADED_HEADER), null);
      assert.equal(counter.reads, 1);
      // One bucket, keyed by the caller, gated once a request.
      assert.deepEqual(keys, [`data:${CLIENT_IP}`, `data:${CLIENT_IP}`]);
    }
  });
});

describe("get_basket_returns and get_basket_coverage (MCP)", () => {
  async function call(name: string, args: Row, env: unknown) {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      env as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    return ((await res.json()) as Row).result as Row;
  }

  test("the same declines as the routes", async () => {
    const returns = await call(
      "get_basket_returns",
      {},
      createLocalArtifactEnv(),
    );
    assert.equal((returns.structuredContent as Row).benchmark, null);
    const coverage = await call(
      "get_basket_coverage",
      {},
      createLocalArtifactEnv(),
    );
    assert.equal((coverage.structuredContent as Row).store, null);
  });

  test("the same answers as the routes", async () => {
    const env = { ...createLocalArtifactEnv(), ...boundEnv() };
    const returns = await call(
      "get_basket_returns",
      { window: "1d", rank_by: "display_price_return" },
      env,
    );
    assert.deepEqual(
      returns.structuredContent,
      buildBasketBenchmark(loaded(), {
        ...DAY,
        rankBy: "display_price_return",
      }),
    );
    const coverage = await call("get_basket_coverage", {}, env);
    assert.deepEqual(coverage.structuredContent, buildBasketCoverage(COVERAGE));
  });

  test("a call with no arguments is the route's defaults", async () => {
    const env = { ...createLocalArtifactEnv(), ...boundEnv() };
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_basket_returns" },
        }),
      }),
      env as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const result = ((await res.json()) as Row).result as Row;
    assert.notEqual(result.isError, true);
    assert.deepEqual(
      result.structuredContent,
      buildBasketBenchmark(loaded(), {
        ...DAY,
        window: "30d",
        rankBy: "root_staker_return",
      }),
    );
  });

  test("a start block is accepted without a window", async () => {
    const env = { ...createLocalArtifactEnv(), ...boundEnv() };
    const returns = await call(
      "get_basket_returns",
      { block_start: START, block_end: END },
      env,
    );
    assert.notEqual(returns.isError, true);
    assert.deepEqual(
      returns.structuredContent,
      buildBasketBenchmark(loaded(), {
        window: null,
        blockStart: START,
        blockEnd: END,
        rankBy: "root_staker_return",
      }),
    );
  });

  test("a request the route refuses is refused as invalid_params", async () => {
    const env = { ...createLocalArtifactEnv(), ...boundEnv() };
    for (const args of [
      { window: "2d" },
      { rank_by: "nav" },
      { window: "7d", block_start: 5 },
      { block_start: 9, block_end: 9 },
      { block_start: "5" },
    ]) {
      const refused = await call("get_basket_returns", args, env);
      assert.equal(refused.isError, true, JSON.stringify(args));
    }
  });
});
