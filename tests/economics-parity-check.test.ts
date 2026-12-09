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
vi.mock("../src/chain-gamma-capture.ts", () => ({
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
