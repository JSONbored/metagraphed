// The sampled economics answers against chain storage
// (src/economics-parity-check.ts): the capture's readers are stood in for, so
// what is under test is the pinning, the sampling and the comparison.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";

const readers = vi.hoisted(() => ({
  snapshot: vi.fn(),
  pools: vi.fn(),
  chain: vi.fn(),
  delegates: vi.fn(),
}));
vi.mock("../src/chain-gamma-capture.ts", async (importOriginal) => ({
  decodeTaoUsdPrice: (
    await importOriginal<typeof import("../src/chain-gamma-capture.ts")>()
  ).decodeTaoUsdPrice,
  loadChainGammaSnapshot: readers.snapshot,
}));
vi.mock("../src/market-capture.ts", () => ({
  loadPoolSamples: readers.pools,
  loadChainSample: readers.chain,
  loadMechWeightDelegates: readers.delegates,
}));

const { canonicalDecimal, checkEconomicsParity } =
  await import("../src/economics-parity-check.ts");

type Row = Record<string, unknown>;
const HOT = "5HmYnmUYT6qe3yFMg1Ad8WLLqDvnwtjYakXBpDvoRW1Qqzb8";
const SERVICE = "5EfNFhH2s9hJoVuK8qkQRx8bkpNncRifhbCHBFKs6qKqknak";

const rpc = async (method: string, params: unknown[]) =>
  method === "chain_getBlockHash" ? `0x${String(params[0])}` : null;

function api(answers: Record<string, Row | null>) {
  return async (path: string) => answers[path] ?? null;
}

beforeEach(() => {
  for (const reader of Object.values(readers)) reader.mockReset();
});

describe("canonicalDecimal", () => {
  test("drops an exact decimal's trailing zeros and nothing else", () => {
    assert.equal(canonicalDecimal("0.50"), "0.5");
    assert.equal(canonicalDecimal("2.000"), "2");
    assert.equal(canonicalDecimal("100"), "100");
    assert.equal(canonicalDecimal(-7), "-7");
    assert.equal(canonicalDecimal("1e3"), null);
    assert.equal(canonicalDecimal(null), null);
  });
});

describe("checkEconomicsParity", () => {
  test("every answer that matches its block passes, read at that block", async () => {
    readers.snapshot.mockImplementation(async (_network: unknown, pinned) => {
      // The snapshot reads at the pinned head, never the live one.
      assert.equal(await pinned("chain_getFinalizedHead", []), "0x100");
      assert.equal(await pinned("chain_getBlockHash", [7]), "0x7");
      return {
        pools: [{ netuid: 19 }],
        spent: [{ netuid: 19, service: SERVICE, hotkey: HOT, amount: "6" }],
      };
    });
    readers.pools.mockResolvedValue([
      {
        netuid: 19,
        tao_in: "5",
        moving_price: "0.50",
        fee_rate: 33,
        extra: "1",
      },
    ]);
    readers.delegates.mockResolvedValue([
      { mechanismIndex: 4115, hotkey: HOT, delegate: SERVICE },
      { mechanismIndex: 20, hotkey: HOT, delegate: SERVICE },
    ]);
    readers.chain.mockResolvedValue({
      block_hash: "0x150",
      total_issuance: "11",
      moving_alpha: "0.25",
    });
    const result = await checkEconomicsParity({
      rpc,
      sample: 3,
      random: () => 0,
      api: api({
        "/api/v1/gamma/spends": {
          observed_block: 100,
          spend_count: 1,
          spends: [{ netuid: 19, service: SERVICE, hotkey: HOT, amount: "6" }],
        },
        "/api/v1/subnets/19/pool": {
          latest: {
            block_number: 120,
            tao_in: "5",
            moving_price: "0.5",
            fee_rate: 33,
          },
        },
        "/api/v1/subnets/19/weight-delegates": {
          observed_block: 110,
          delegates: [{ mechanism: 1, hotkey: HOT, delegate: SERVICE }],
        },
        "/api/v1/chain/economics": {
          latest: {
            block_number: 150,
            total_issuance: "11",
            moving_alpha: "0.250",
          },
        },
      }),
    });
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.summary, {
      pools: 1,
      pool_values: 3,
      chain_values: 2,
      spends: 1,
      delegate_subnets: 1,
      gamma_values: 0,
      swap_values: 0,
      alpha_asset_values: 0,
      service_subnets: 0,
      deposits: 0,
      oracle_feeds: 0,
      stake_flow_values: 0,
    });
    assert.equal(readers.pools.mock.calls[0][1], "0x120");
    assert.equal(readers.delegates.mock.calls[0][1], "0x110");
    assert.equal(readers.chain.mock.calls[0][1], "0x150");
  });

  test("each disagreement is named with its block", async () => {
    readers.snapshot.mockResolvedValue({
      pools: [{ netuid: 19 }, { netuid: 20 }],
      spent: [{ netuid: 19, service: SERVICE, hotkey: HOT, amount: "6" }],
    });
    readers.pools.mockResolvedValue([{ netuid: 19, tao_in: "5" }]);
    readers.delegates.mockResolvedValue(null);
    readers.chain.mockResolvedValue({ block_hash: "0x150", total_stake: "9" });
    const result = await checkEconomicsParity({
      rpc,
      sample: 1,
      random: () => 0,
      api: api({
        "/api/v1/gamma/spends": {
          observed_block: 100,
          spend_count: 2,
          spends: [{ netuid: 19, service: SERVICE, hotkey: HOT, amount: "7" }],
        },
        "/api/v1/subnets/19/pool": {
          latest: { block_number: 120, tao_in: "4" },
        },
        "/api/v1/subnets/19/weight-delegates": {
          observed_block: 110,
          delegates: [{ mechanism: 0, hotkey: HOT, delegate: SERVICE }],
        },
        "/api/v1/chain/economics": {
          latest: { block_number: 150, total_stake: "8" },
        },
      }),
    });
    assert.deepEqual(result.reasons, [
      "spends: served 2 totals, chain holds 1 at 100",
      `spend 19:${SERVICE}:${HOT} at 100: served 7, chain 6`,
      "subnet 19 tao_in at 120: served 4, chain 5",
      "subnet 19 weight delegates at 110: served 1, chain 0",
      "chain total_stake at 150: served 8, chain 9",
    ]);
  });

  test("a route with nothing sampled is skipped; a map that did not read whole is named", async () => {
    readers.snapshot.mockResolvedValue({
      pools: [{ netuid: 19 }],
      spent: null,
    });
    const result = await checkEconomicsParity({
      rpc,
      api: api({
        "/api/v1/gamma/spends": { observed_block: 100, spend_count: 0 },
        "/api/v1/subnets/19/pool": { latest: null },
        "/api/v1/subnets/19/weight-delegates": { observed_block: null },
      }),
    });
    assert.deepEqual(result.reasons, [
      "spends: GammaSpent did not read whole at 100",
    ]);
    assert.equal(result.summary.pools, 0);
    assert.equal(readers.chain.mock.calls.length, 0);

    // Nothing captured at all: nothing to compare, nothing failed.
    const empty = await checkEconomicsParity({ rpc, api: api({}) });
    assert.deepEqual(empty.reasons, []);
  });

  test("a served total the chain lacks, a pool the node holds nothing for, and a list left out", async () => {
    readers.snapshot.mockResolvedValue({ pools: [{ netuid: 19 }], spent: [] });
    readers.pools.mockResolvedValue([]);
    readers.delegates.mockResolvedValue([]);
    const result = await checkEconomicsParity({
      rpc,
      api: api({
        "/api/v1/gamma/spends": {
          observed_block: 100,
          spend_count: 0,
          spends: [{ netuid: 19, service: SERVICE, hotkey: HOT, amount: "1" }],
        },
        "/api/v1/subnets/19/pool": { latest: { block_number: 120 } },
        "/api/v1/subnets/19/weight-delegates": { observed_block: 110 },
      }),
    });
    assert.deepEqual(result.reasons, [
      `spend 19:${SERVICE}:${HOT} at 100: served 1, chain null`,
    ]);
    assert.equal(result.summary.pools, 1);
    assert.equal(result.summary.pool_values, 0);
    assert.equal(result.summary.delegate_subnets, 1);
  });

  // One capture at block 100: its pool sample, Gamma state, services and
  // deposits, the oracle fed at 95, and a stake-flow leaderboard.
  const AT = "2026-12-02T05:16:43.122Z";
  // TaoUsdPrice { accepted: 186.5 USD, feed: the same, fed_at: 95 }.
  const PRICE = `0x${"0029446c2b000000".repeat(2)}5f00000000000000`;
  const captureRpc = async (method: string, params: unknown[]) =>
    method === "state_queryStorageAt"
      ? [{ block: params[1], changes: [[(params[0] as string[])[0], PRICE]] }]
      : rpc(method, params);
  function stampedCapture() {
    readers.snapshot.mockResolvedValue({
      pools: [{ netuid: 19 }],
      spent: [],
      subnets: [
        {
          netuid: 19,
          enabled: true,
          price: "7",
          pending: "0",
          unconverted: "5",
          whitelisted: false,
        },
      ],
      services: [
        { netuid: 19, hotkey: HOT, url: "https://example.org/s.json" },
        { netuid: 20, hotkey: SERVICE, url: "https://example.org/t.json" },
      ],
      deposits: [
        {
          netuid: 19,
          hotkey: HOT,
          coldkey: SERVICE,
          balance: "9",
          dailyCap: null,
        },
      ],
    });
    readers.pools.mockResolvedValue([
      {
        netuid: 19,
        tao_in: "5",
        balancer_tao: "0",
        balancer_alpha: "0",
        fee_rate: 33,
        balancer_quote: "500",
        alpha_issuance: "100",
        alpha_burned: "10",
        alpha_recycled: "1",
      },
    ]);
    return {
      "/api/v1/gamma/spends": {
        observed_block: 100,
        captured_at: AT,
        spend_count: 0,
        spends: [],
      },
      "/api/v1/gamma/deposits": {
        captured_at: AT,
        deposits: [
          {
            netuid: 19,
            hotkey: HOT,
            coldkey: SERVICE,
            balance: "9",
            daily_cap: null,
            closed_at: null,
          },
          // Closed before the capture: not one the chain still holds.
          {
            netuid: 3,
            hotkey: HOT,
            coldkey: SERVICE,
            balance: "1",
            daily_cap: null,
            closed_at: 90,
          },
        ],
      },
      "/api/v1/subnets/19/pool": {
        latest: { block_number: 100, observed_at: AT, tao_in: "5" },
      },
      "/api/v1/subnets/19/gamma": {
        gamma: {
          enabled: true,
          price: "7",
          pending_emission: "0",
          unconverted_emission: "5",
          whitelisted: false,
          captured_at: AT,
        },
      },
      "/api/v1/subnets/19/swap": {
        swap: {
          tao_reservoir: "0",
          alpha_reservoir: "0",
          fee_rate: 33,
          balancer_quote: "500",
          captured_at: AT,
        },
      },
      "/api/v1/subnets/19/alpha-assets": {
        alpha_assets: {
          total_issuance: "100",
          burned: "10",
          recycled: "1",
          captured_at: AT,
        },
      },
      "/api/v1/subnets/19/services": {
        captured_at: AT,
        services: [{ hotkey: HOT, service_url: "https://example.org/s.json" }],
      },
      "/api/v1/network/tao-usd": {
        oracle: { block_number: 95, price_raw: "186500000000" },
      },
      "/api/v1/chain/stake-flow?limit=100": {
        subnet_count: 2,
        network: {
          total_staked_tao: 3.000000001,
          total_unstaked_tao: 1,
          net_flow_tao: 2.000000001,
          gross_flow_tao: 4.000000001,
          stake_events: 3,
          unstake_events: 1,
          gaining: 1,
          losing: 0,
          flat: 1,
        },
        net_flow_distribution: { count: 2, mean: 1 },
        subnets: [
          {
            netuid: 19,
            total_staked_tao: 2,
            total_unstaked_tao: 0,
            net_flow_tao: 2,
            gross_flow_tao: 2,
            stake_events: 2,
            unstake_events: 0,
            direction: "inflow",
          },
          {
            netuid: 20,
            total_staked_tao: 1,
            total_unstaked_tao: 1,
            net_flow_tao: 0,
            gross_flow_tao: 2,
            stake_events: 1,
            unstake_events: 1,
            direction: "balanced",
          },
        ],
      },
    } satisfies Record<string, Row>;
  }

  test("each stamped answer is held against the capture it was read from", async () => {
    const answers = stampedCapture();
    readers.delegates.mockResolvedValue([]);
    const result = await checkEconomicsParity({
      rpc: captureRpc,
      api: api(answers),
      random: () => 0,
    });
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.summary, {
      pools: 1,
      pool_values: 1,
      chain_values: 0,
      spends: 0,
      delegate_subnets: 0,
      gamma_values: 5,
      swap_values: 4,
      alpha_asset_values: 3,
      service_subnets: 1,
      deposits: 1,
      oracle_feeds: 1,
      stake_flow_values: 14,
    });
  });

  test("each stamped disagreement is named, and a moved stamp is skipped", async () => {
    const answers = stampedCapture();
    readers.delegates.mockResolvedValue([]);
    answers["/api/v1/subnets/19/gamma"].gamma.price = "8";
    answers["/api/v1/subnets/19/gamma"].gamma.whitelisted = true;
    answers["/api/v1/subnets/19/swap"].swap.fee_rate = 34;
    // Read from a newer sample than the pool's: not this one's to judge.
    answers["/api/v1/subnets/19/alpha-assets"].alpha_assets.captured_at =
      "2026-12-02T05:31:43.122Z";
    answers["/api/v1/subnets/19/services"].services.push({
      hotkey: SERVICE,
      service_url: "https://example.org/u.json",
    });
    answers["/api/v1/gamma/deposits"].deposits[0].balance = "8";
    answers["/api/v1/network/tao-usd"].oracle.price_raw = "1";
    answers["/api/v1/chain/stake-flow?limit=100"].network.gaining = 2;
    const result = await checkEconomicsParity({
      rpc: captureRpc,
      api: api(answers),
      random: () => 0,
    });
    assert.deepEqual(result.reasons, [
      "deposits at 100: served 1 open, chain 1",
      "subnet 19 at 100 gamma price: served 8, chain 7",
      "subnet 19 at 100 gamma whitelisted: served true, chain false",
      "subnet 19 at 100 swap fee_rate: served 34, chain 33",
      "subnet 19 services at 100: served 2, chain 1",
      "oracle price_raw at 95: served 1, chain 186500000000",
      "stake-flow gaining + losing + flat: served 3, its parts give 2",
      "stake-flow gaining: served 2, its parts give 1",
    ]);
    assert.equal(result.summary.alpha_asset_values, 0);
  });

  test("an answer another capture stamped, or one the capture did not read whole, is skipped", async () => {
    const OTHER = "2026-12-02T05:31:43.122Z";
    const run = (answers: Record<string, Row | null>) =>
      checkEconomicsParity({
        rpc: captureRpc,
        api: api(answers),
        random: () => 0,
      });

    // Deposits and services stamped by a newer capture, and a pool sample
    // from another block than the capture's: no Gamma state to hold it to.
    const stamped = stampedCapture();
    const moved = await run({
      ...stamped,
      "/api/v1/gamma/deposits": {
        ...stamped["/api/v1/gamma/deposits"],
        captured_at: OTHER,
      },
      "/api/v1/subnets/19/services": {
        ...stamped["/api/v1/subnets/19/services"],
        captured_at: OTHER,
      },
      "/api/v1/subnets/19/pool": {
        latest: { block_number: 101, observed_at: AT, tao_in: "5" },
      },
    });
    assert.deepEqual(moved.reasons, []);
    assert.equal(moved.summary.deposits, 0);
    assert.equal(moved.summary.service_subnets, 0);
    assert.equal(moved.summary.gamma_values, 0);
    assert.equal(moved.summary.swap_values, 4);
    assert.equal(moved.summary.alpha_asset_values, 3);

    // A capture whose deposits, services and subnets did not read whole.
    const unread = stampedCapture();
    const snapshot = await readers.snapshot();
    snapshot.deposits = null;
    snapshot.services = null;
    delete snapshot.subnets;
    const partial = await run(unread);
    assert.deepEqual(partial.reasons, []);
    assert.equal(partial.summary.deposits, 0);
    assert.equal(partial.summary.service_subnets, 0);
    assert.equal(partial.summary.gamma_values, 0);

    // A deposits list at the route's cap is not the whole map.
    const capped = stampedCapture();
    const full = await run({
      ...capped,
      "/api/v1/gamma/deposits": {
        captured_at: AT,
        deposits: Array.from({ length: 1024 }, () => ({
          netuid: 19,
          hotkey: HOT,
          coldkey: SERVICE,
          balance: "9",
          daily_cap: null,
          closed_at: null,
        })),
      },
    });
    assert.deepEqual(full.reasons, []);
    assert.equal(full.summary.deposits, 0);
  });

  test("a pool the node holds nothing for compares no balancer or asset value", async () => {
    const answers = stampedCapture();
    readers.pools.mockResolvedValue([]);
    // A Gamma field the capture did not read is not compared.
    const snapshot = await readers.snapshot();
    delete snapshot.subnets[0].whitelisted;
    const result = await checkEconomicsParity({
      rpc: captureRpc,
      api: api({
        ...answers,
        // A flag served as text is not the chain's flag.
        "/api/v1/subnets/19/gamma": {
          gamma: {
            ...answers["/api/v1/subnets/19/gamma"].gamma,
            enabled: "true",
          },
        },
        // A services answer that lists nothing.
        "/api/v1/subnets/19/services": { captured_at: AT },
      }),
      random: () => 0,
    });
    assert.deepEqual(result.reasons, [
      "subnet 19 at 100 gamma enabled: served true, chain true",
      "subnet 19 services at 100: served 0, chain 1",
    ]);
    assert.equal(result.summary.pools, 1);
    assert.equal(result.summary.pool_values, 0);
    assert.equal(result.summary.gamma_values, 4);
    assert.equal(result.summary.swap_values, 0);
    assert.equal(result.summary.alpha_asset_values, 0);
    assert.equal(result.summary.deposits, 1);
  });

  test("an oracle feed storage holds nothing for is named; one with no block is skipped", async () => {
    const answers = stampedCapture();
    const oracle = {
      "/api/v1/network/tao-usd": answers["/api/v1/network/tao-usd"],
    };
    const empty = await checkEconomicsParity({
      rpc: async (method, params) =>
        method === "state_queryStorageAt"
          ? [{ block: params[1], changes: [] }]
          : rpc(method, params),
      api: api(oracle),
    });
    assert.deepEqual(empty.reasons, [
      "oracle at 95: TaoUsdPrice was not fed at that block (fed at null)",
    ]);
    // A storage read that answers nothing at all reads the same way.
    const unread = await checkEconomicsParity({ rpc, api: api(oracle) });
    assert.deepEqual(unread.reasons, empty.reasons);
    const unfed = await checkEconomicsParity({
      rpc: captureRpc,
      api: api({
        "/api/v1/network/tao-usd": {
          oracle: { block_number: null, price_raw: null },
        },
      }),
    });
    assert.deepEqual(unfed.reasons, []);
    assert.equal(unfed.summary.oracle_feeds, 0);
  });

  test("a stake-flow page that lists part of the subnets is held to its rollup alone", async () => {
    const flow = stampedCapture()["/api/v1/chain/stake-flow?limit=100"];
    const run = (answer: Row) =>
      checkEconomicsParity({
        rpc,
        api: api({ "/api/v1/chain/stake-flow?limit=100": answer }),
      });
    // One subnet of two listed, and no distribution: the rollup's own sums.
    const page = await run({
      ...flow,
      subnets: flow.subnets.slice(0, 1),
      net_flow_distribution: null,
    });
    assert.deepEqual(page.reasons, []);
    assert.equal(page.summary.stake_flow_values, 3);
    // No leaderboard at all: the rollup and its distribution.
    const rollup = await run({
      subnet_count: flow.subnet_count,
      network: flow.network,
      net_flow_distribution: flow.net_flow_distribution,
    });
    assert.deepEqual(rollup.reasons, []);
    assert.equal(rollup.summary.stake_flow_values, 5);
  });

  test("an oracle feed the chain did not make at its block is named", async () => {
    const answers = stampedCapture();
    answers["/api/v1/network/tao-usd"].oracle.block_number = 96;
    const result = await checkEconomicsParity({
      rpc: captureRpc,
      api: api({
        "/api/v1/network/tao-usd": answers["/api/v1/network/tao-usd"],
      }),
    });
    assert.deepEqual(result.reasons, [
      "oracle at 96: TaoUsdPrice was not fed at that block (fed at 95)",
    ]);
  });

  test("a block the node cannot name after five asks is a hard failure", async () => {
    const waits: number[] = [];
    let asks = 0;
    await assert.rejects(
      checkEconomicsParity({
        rpc: async () => {
          asks += 1;
          return null;
        },
        api: api({ "/api/v1/gamma/spends": { observed_block: 100 } }),
        wait: async (ms) => void waits.push(ms),
      }),
      /no hash for block 100/,
    );
    assert.equal(asks, 5);
    assert.deepEqual(waits, [12_000, 12_000, 12_000, 12_000]);
  });

  test("a block the replica has not imported yet is asked for again", async () => {
    readers.snapshot.mockResolvedValue({ pools: [], spent: [] });
    let misses = 2;
    const waits: number[] = [];
    const result = await checkEconomicsParity({
      rpc: async (method, params) => {
        if (method === "chain_getBlockHash" && misses > 0) {
          misses -= 1;
          return null;
        }
        return rpc(method, params);
      },
      api: api({
        "/api/v1/gamma/spends": {
          observed_block: 100,
          spend_count: 0,
          spends: [],
        },
      }),
      wait: async (ms) => void waits.push(ms),
    });
    assert.deepEqual(result.reasons, []);
    assert.equal(waits.length, 2);
  });

  test("transient archive errors are retried at the same block", async () => {
    readers.snapshot.mockResolvedValue({ pools: [], spent: [] });
    const archive = vi
      .fn(rpc)
      .mockRejectedValueOnce(
        new Error("chain_getBlockHash: Internal error", {
          cause: { code: -32603 },
        }),
      )
      .mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    const waits: number[] = [];
    const result = await checkEconomicsParity({
      rpc: archive,
      api: api({
        "/api/v1/gamma/spends": { observed_block: 100, spend_count: 0 },
      }),
      wait: async (ms) => void waits.push(ms),
    });
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(archive.mock.calls, [
      ["chain_getBlockHash", [100]],
      ["chain_getBlockHash", [100]],
      ["chain_getBlockHash", [100]],
    ]);
    assert.deepEqual(waits, [2_000, 4_000]);
  });

  test("a persistent rate limit still fails after the bounded retries", async () => {
    const error = new Error("chain_getBlockHash: HTTP 429", {
      cause: { code: 429 },
    });
    const archive = vi.fn(rpc).mockRejectedValue(error);
    const waits: number[] = [];
    await assert.rejects(
      checkEconomicsParity({
        rpc: archive,
        api: api({ "/api/v1/gamma/spends": { observed_block: 100 } }),
        wait: async (ms) => void waits.push(ms),
      }),
      (failure: unknown) => failure === error,
    );
    assert.equal(archive.mock.calls.length, 3);
    assert.deepEqual(waits, [2_000, 4_000]);
  });

  test.each([
    "archive response failed",
    new Error("invalid envelope"),
    new Error("invalid params", { cause: { code: -32602 } }),
    new Error("null cause", { cause: null }),
    new Error("missing code", { cause: {} }),
    new Error("invalid code", { cause: { code: "-32603" } }),
  ])(
    "an unclassified or permanent failure is returned immediately",
    async (error) => {
      const archive = vi.fn(rpc).mockRejectedValue(error);
      const wait = vi.fn(async () => {});
      await assert.rejects(
        checkEconomicsParity({
          rpc: archive,
          api: api({ "/api/v1/gamma/spends": { observed_block: 100 } }),
          wait,
        }),
        (failure: unknown) => failure === error,
      );
      assert.equal(archive.mock.calls.length, 1);
      assert.equal(wait.mock.calls.length, 0);
    },
  );

  test("with no wait given, a missed block is asked for again a block time later", async () => {
    vi.useFakeTimers();
    try {
      readers.snapshot.mockResolvedValue({ pools: [], spent: [] });
      let asks = 0;
      const running = checkEconomicsParity({
        rpc: async (method, params) => {
          if (method === "chain_getBlockHash" && (asks += 1) === 1) return null;
          return rpc(method, params);
        },
        api: api({
          "/api/v1/gamma/spends": {
            observed_block: 100,
            spend_count: 0,
            spends: [],
          },
        }),
      });
      await vi.advanceTimersByTimeAsync(11_999);
      assert.equal(asks, 1);
      await vi.advanceTimersByTimeAsync(1);
      assert.deepEqual((await running).reasons, []);
      assert.equal(asks, 2);
    } finally {
      vi.useRealTimers();
    }
  });
});
