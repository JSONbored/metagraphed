// The market capture's decoders (src/market-capture.ts): fixed-point values
// as exact decimals, the runtime's spot-price vector, and the archive anchor
// the oracle fold starts from.
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";

import {
  decodeI96F32,
  decodeSubnetPrices,
  fixedPointText,
  taoUsdAnchorReader,
  taoUsdArchiveAnchor,
} from "../src/market-capture.ts";
import { gammaSpentKey } from "../src/chain-gamma-capture.ts";
import {
  bytesToHex,
  storageMapPrefix,
  twox64ConcatU16StorageKey,
} from "../src/twox-storage-key.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fixed-point values are exact decimals", () => {
  test("whole, fractional, zero and negative", () => {
    assert.equal(fixedPointText(5n << 32n, 16, 32), "5");
    assert.equal(fixedPointText((1n << 32n) + (1n << 31n), 16, 32), "1.5");
    assert.equal(fixedPointText(0n, 16, 32), "0");
    // Two's complement: -1.5 in sixteen bytes.
    const span = 1n << 128n;
    assert.equal(
      fixedPointText(span - ((1n << 32n) + (1n << 31n)), 16, 32),
      "-1.5",
    );
    // The smallest step is 2^-32 and is written out whole.
    assert.equal(
      fixedPointText(1n, 16, 32),
      "0.00000000023283064365386962890625",
    );
  });

  test("SubnetMovingPrice reads sixteen bytes and refuses any other length", () => {
    assert.equal(decodeI96F32("0x" + "00000080" + "00".repeat(12)), "0.5");
    assert.throws(() => decodeI96F32("0x00000080"), /truncated/);
  });

  test("the runtime's spot prices: a Vec of (u16, u64)", () => {
    const prices = decodeSubnetPrices(
      "0x08" + "0000" + "00ca9a3b00000000" + "1300" + "3174740000000000",
    );
    assert.deepEqual(
      [...prices],
      [
        [0, "1000000000"],
        [19, "7631921"],
      ],
    );
    assert.throws(() => decodeSubnetPrices("0x04" + "0000"), /truncated/);
  });
});

test("a GammaSpent key names its subnet, service and hotkey, and only its own", () => {
  const prefix = bytesToHex(storageMapPrefix("SubtensorModule", "GammaSpent"));
  const service = "55".repeat(32);
  const hotkey = "22".repeat(32);
  const key =
    prefix + "3300" + "ab".repeat(16) + service + "cd".repeat(16) + hotkey;
  const id = gammaSpentKey(key);
  assert.equal(id?.netuid, 51);
  assert.ok(id?.service.startsWith("5"));
  assert.notEqual(id?.service, id?.hotkey);
  assert.equal(gammaSpentKey(key + "00"), null);
  assert.equal(
    gammaSpentKey(bytesToHex(storageMapPrefix("SubtensorModule", "Services"))),
    null,
  );
});

describe("the oracle's storage before a block, from an archive", () => {
  const STATE =
    "0x" + "9ec8d9fd2a000000" + "57a950012b000000" + "f87b920000000000";

  test("a state, no state, and every failure as null", async () => {
    const calls: unknown[][] = [];
    const reader = taoUsdAnchorReader(async (method, params) => {
      calls.push([method, ...params]);
      return method === "chain_getBlockHash" ? "0xh" : STATE;
    });
    assert.deepEqual(await reader(9_600_000), {
      accepted: "184647534750",
      feed: "184705657175",
      fedAt: 9_599_992,
    });
    // The block before the feed is the one read.
    assert.deepEqual(calls[0], ["chain_getBlockHash", 9_599_999]);
    assert.equal(
      await taoUsdAnchorReader(async (method) =>
        method === "chain_getBlockHash" ? "0xh" : null,
      )(9_400_000),
      "none",
    );
    for (const rpc of [
      async () => null,
      async (method: string) =>
        method === "chain_getBlockHash" ? "0xh" : { wrong: true },
      async (method: string) =>
        method === "chain_getBlockHash" ? "0xh" : "0x01",
      async () => {
        throw new Error("work limit exceeded");
      },
    ])
      assert.equal(await taoUsdAnchorReader(rpc)(9_600_000), null);
    assert.equal(await taoUsdAnchorReader(async () => "0xh")(0), null);
  });

  test("the archive reader speaks JSON-RPC to the configured archive", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      urls.push(String(url));
      const { id, method } = JSON.parse(String(init.body)) as {
        id: number;
        method: string;
      };
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: method === "chain_getBlockHash" ? "0xh" : null,
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const read = taoUsdArchiveAnchor({
      CHAIN_HEAD_RPC_URL: "https://archive.example.test",
    });
    assert.equal(await read(9_400_000), "none");
    assert.ok(
      urls.every((url) => url.startsWith("https://archive.example.test")),
    );
  });
});

describe("the pool reads' edges", () => {
  test("a runtime that answers no price string leaves every price unknown, counted", async () => {
    const { loadPoolSamples } = await import("../src/market-capture.ts");
    const miss = { undecoded: 0 };
    const flowKey = (item: string) =>
      bytesToHex(storageMapPrefix("SubtensorModule", item)).toLowerCase() +
      "0100";
    const samples = await loadPoolSamples(
      async (method) =>
        method === "state_queryStorageAt"
          ? [
              {
                changes: [
                  // -5 rao of net flow, and an EMA of -1 at block 8,453,922.
                  [flowKey("SubnetTaoFlow"), "0xfbffffffffffffff"],
                  [
                    flowKey("SubnetEmaTaoFlow"),
                    "0x22ff800000000000" + "00".repeat(8) + "ff".repeat(8),
                  ],
                ],
              },
            ]
          : null,
      "0xh",
      [0, 1],
      miss,
    );
    assert.equal(samples[1].tao_flow, "-5");
    assert.equal(samples[1].ema_tao_flow, "-1");
    assert.equal(samples[1].ema_tao_flow_block, "8453922");
    assert.equal(samples[0].ema_tao_flow, null);
    assert.deepEqual(
      samples.map((s) => [s.netuid, s.price, s.tao_in, s.fee_rate]),
      [
        [0, null, "0", 33],
        [1, null, "0", 33],
      ],
    );
    assert.equal(miss.undecoded, 1);
  });

  test("a stored zero, an absent item and an unreadable one stay three different answers", async () => {
    const { loadPoolSamples } = await import("../src/market-capture.ts");
    const miss = { undecoded: 0 };
    const plain = (item: string, netuid: string) =>
      bytesToHex(storageMapPrefix("SubtensorModule", item)).toLowerCase() +
      netuid;
    const hashed = (item: string, netuid: number) =>
      twox64ConcatU16StorageKey("SubtensorModule", item, netuid).toLowerCase();
    const [held, absent, broken] = await loadPoolSamples(
      async (method) =>
        method === "state_queryStorageAt"
          ? [
              {
                changes: [
                  [plain("Burn", "0100"), "0x0000000000000000"],
                  [
                    plain("SubnetAlphaOutEmission", "0100"),
                    "0x0000000000000000",
                  ],
                  [plain("SubnetworkN", "0100"), "0x0001"],
                  [plain("NetworksAdded", "0100"), "0x01"],
                  [hashed("MechanismCountCurrent", 1), "0x02"],
                  // An empty stored split is held, unlike one never set.
                  [hashed("MechanismEmissionSplit", 1), "0x00"],
                  [plain("Burn", "0300"), "0x00"],
                ],
              },
            ]
          : "0x00",
      "0xh",
      [1, 2, 3],
      miss,
    );
    const registration = (sample: typeof held) => [
      sample.burn,
      sample.alpha_out_emission,
      sample.slots,
      sample.network_added,
      sample.mechanism_count,
      sample.mechanism_split,
      sample.absent_items,
    ];
    assert.deepEqual(registration(held), ["0", "0", 256, true, 2, [], []]);
    assert.deepEqual(registration(absent), [
      null,
      "0",
      0,
      false,
      null,
      null,
      ["alpha_out_emission", "burn", "mechanism_count", "mechanism_split"],
    ]);
    // A price that does not decode is unknown, and is not called absent.
    assert.equal(broken.burn, null);
    assert.deepEqual(broken.absent_items, [
      "alpha_out_emission",
      "mechanism_count",
      "mechanism_split",
    ]);
    assert.equal(miss.undecoded, 1);
  });

  test("a subnet with no swap fee of its own takes the chain's stored default", async () => {
    const { loadPoolSamples } = await import("../src/market-capture.ts");
    const own = twox64ConcatU16StorageKey("Swap", "FeeRate", 1).toLowerCase();
    const shared = bytesToHex(
      storageMapPrefix("Swap", "DefaultFeeRateStore"),
    ).toLowerCase();
    const fees = async (stored: string | null) => {
      const miss = { undecoded: 0 };
      const samples = await loadPoolSamples(
        async (method) =>
          method === "state_queryStorageAt"
            ? [
                {
                  changes: [
                    [own, "0x0a00"],
                    ...(stored ? [[shared, stored]] : []),
                  ],
                },
              ]
            : "0x00",
        "0xh",
        [1, 2],
        miss,
      );
      return [...samples.map((s) => s.fee_rate), miss.undecoded];
    };
    assert.deepEqual(await fees(null), [10, 33, 0]);
    assert.deepEqual(await fees("0x4200"), [10, 66, 0]);
    // A default that does not decode leaves the fee unknown, never 33.
    assert.deepEqual(await fees("0x42"), [10, null, 1]);
  });

  test("with no archive configured, the anchor reads mainnet's own endpoint", async () => {
    const { rpcUrlForNetwork } = await import("../src/chain-network.ts");
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      urls.push(String(url));
      const { id } = JSON.parse(String(init.body)) as { id: number };
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id, result: null }),
        {
          headers: { "content-type": "application/json" },
        },
      );
    });
    assert.equal(await taoUsdArchiveAnchor({})(9_400_000), null);
    assert.ok(urls.length > 0);
    assert.ok(urls.every((url) => url === rpcUrlForNetwork("mainnet")));
  });
});

// Real answers from finney (block 9,627,396): the first two of 191 validator
// baskets, and the first fund's beta pricing.
const SUMMARIES =
  "0x08e08d6ca8aef999e816fcfe4043c7bbee9dcf4bfae9de07e2875812272cc8947370010000000000007001000000000000820100000000000000000000000000000000000000000000046800e33b010000000000700100000000000070010000000000004c050d14320d29d6efe752157b28985774b1d1a765f9a5e3dc4b67ff05d584118d120000000000008d12000000000000ad1900000000000000000000000000000000000000000000042d0034182a00000000008d120000000000008d12000000000000";
const PRICING_LAST =
  "0x04e08d6ca8aef999e816fcfe4043c7bbee9dcf4bfae9de07e2875812272cc89473f00bb7f6c6ea0ff400000000000000009c565555555555f50000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000100000000000000d326d02103f687d80000000000000000f908a027e56f9403010000000000000049c885000000000000700100000000000082010000000000000000feffffffffff7f0100000000000000";
const FIRST_FUND =
  "e08d6ca8aef999e816fcfe4043c7bbee9dcf4bfae9de07e2875812272cc89473";

describe("beta baskets, chain-wide economics and weight delegates", () => {
  test("baskets: every fund with its pricing, a frozen fund, and pages followed", async () => {
    const { loadBaskets, decodeBetaPricingPage } =
      await import("../src/market-capture.ts");
    const frozenPrefix = bytesToHex(
      storageMapPrefix("SubtensorModule", "BasketTradingFrozen"),
    );
    const calls: string[] = [];
    // The first page names a cursor, the second page ends.
    const firstPage = PRICING_LAST.slice(0, -2) + "01" + FIRST_FUND;
    const rpc = async (method: string, params: unknown[]) => {
      calls.push(
        `${method}:${String(params[0]).slice(0, 48)}:${String(params[1]).slice(0, 4)}`,
      );
      if (
        method === "state_call" &&
        params[0] === "BetaBasketRuntimeApi_get_all_validator_baskets"
      )
        return SUMMARIES;
      if (method === "state_call")
        return String(params[1]).startsWith("0x00") ? firstPage : "0x0000";
      if (method === "state_getKeysPaged")
        return [
          frozenPrefix + "ab".repeat(16) + FIRST_FUND,
          frozenPrefix + "00",
        ];
      if (method === "state_getRuntimeVersion") return { specVersion: 497 };
      throw new Error(method);
    };
    const miss = { undecoded: 0 };
    const baskets = await loadBaskets(rpc, "0xh", miss);
    assert.equal(baskets?.funds.length, 2);
    // The receipt: two funds listed, one priced over two pages, two
    // holdings listed (#12019).
    assert.deepEqual(baskets?.receipt, {
      funds_expected: 2,
      funds_priced: 1,
      holdings_expected: 2,
      pricing_pages: 2,
    });
    const [first, second] = baskets!.funds;
    assert.equal(first.nav_tao, "368");
    assert.equal(first.shares, "386");
    assert.equal(first.holdings_count, 1);
    assert.equal(first.trading_frozen, true);
    assert.equal(first.first_block, "8767561");
    assert.equal(first.provisional, false);
    assert.equal(first.stake_price, "1");
    assert.equal(second.display_price, null);
    assert.equal(second.trading_frozen, false);
    assert.deepEqual(baskets!.holdings[0], {
      hotkey: first.hotkey,
      netuid: 104,
      alpha: "80867",
      spot_tao: "368",
      realizable_tao: "368",
    });
    // The second pricing call resumes after the cursor.
    assert.ok(calls.some((call) => call.includes(":0x01")));
    // The frozen key too short to name its account is counted.
    assert.equal(miss.undecoded, 1);
    assert.equal(decodeBetaPricingPage(PRICING_LAST).next, null);
  });

  test("no summaries, a failed pricing page, an open cursor at the cap or an unlisted frozen map is no basket read", async () => {
    const { loadBaskets: load } = await import("../src/market-capture.ts");
    const miss = { undecoded: 0 };
    // A runtime that answers no spec is no basket read either.
    assert.equal(await load(async () => null, "0xh", miss), null);
    assert.equal(miss.undecoded, 1);
    const isSummaries = (method: string, params: unknown[]) =>
      method === "state_call" &&
      params[0] === "BetaBasketRuntimeApi_get_all_validator_baskets";
    // Every read below is answered under one runtime spec.
    const loadBaskets = (
      rpc: (method: string, params: unknown[]) => Promise<unknown>,
      at: string,
      counted: { undecoded: number },
    ) =>
      load(
        async (method, params) =>
          method === "state_getRuntimeVersion"
            ? { specVersion: 497 }
            : rpc(method, params),
        at,
        counted,
      );
    const frozenNone = async () => [];
    // A pricing page that does not decode would leave funds unpriced.
    assert.equal(
      await loadBaskets(
        async (method, params) =>
          isSummaries(method, params)
            ? SUMMARIES
            : method === "state_call"
              ? "0xzz"
              : frozenNone(),
        "0xh",
        miss,
      ),
      null,
    );
    // Every page naming a further cursor runs into the page cap: truncated.
    const openPage = PRICING_LAST.slice(0, -2) + "01" + FIRST_FUND;
    let pricingCalls = 0;
    const before = miss.undecoded;
    assert.equal(
      await loadBaskets(
        async (method, params) => {
          if (isSummaries(method, params)) return SUMMARIES;
          if (method === "state_call") {
            pricingCalls += 1;
            return openPage;
          }
          return frozenNone();
        },
        "0xh",
        miss,
      ),
      null,
    );
    assert.equal(pricingCalls, 64);
    assert.equal(miss.undecoded, before + 1);
    // A frozen map that does not list whole would store every fund tradeable.
    assert.equal(
      await loadBaskets(
        async (method, params) =>
          isSummaries(method, params)
            ? SUMMARIES
            : method === "state_call"
              ? "0x0000"
              : Array.from({ length: 1000 }, (_, i) => `0x${i}`),
        "0xh",
        miss,
      ),
      null,
    );
    assert.equal(miss.undecoded, before + 2);
    // The same capture whole is read.
    const whole = await loadBaskets(
      async (method, params) =>
        isSummaries(method, params)
          ? SUMMARIES
          : method === "state_call"
            ? "0x0000"
            : frozenNone(),
      "0xh",
      miss,
    );
    assert.equal(whole?.funds.length, 2);
    assert.equal(whole?.funds[0].display_price, null);
    assert.equal(whole?.funds[0].trading_frozen, false);
    assert.equal(whole?.receipt.funds_priced, 0);
    assert.equal(whole?.receipt.pricing_pages, 1);
  });

  test("a runtime spec change or an RPC timeout mid-capture is no basket read (#12019)", async () => {
    const { loadBaskets } = await import("../src/market-capture.ts");
    const answer = (method: string, params: unknown[]): unknown =>
      method === "state_call" &&
      params[0] === "BetaBasketRuntimeApi_get_all_validator_baskets"
        ? SUMMARIES
        : method === "state_call"
          ? "0x0000"
          : [];
    // The runtime upgrades between the first read and the last: the pages
    // would decode under two shapes, so nothing is returned to write.
    const specs = [497, 498];
    const miss = { undecoded: 0 };
    const reads: string[] = [];
    assert.equal(
      await loadBaskets(
        async (method, params) => {
          reads.push(method);
          if (method === "state_getRuntimeVersion")
            return { specVersion: specs.shift() };
          return answer(method, params);
        },
        "0xh",
        miss,
      ),
      null,
    );
    assert.equal(miss.undecoded, 1);
    // Both spec reads were made, around every other read.
    assert.equal(reads[0], "state_getRuntimeVersion");
    assert.equal(reads.at(-1), "state_getRuntimeVersion");
    // A pricing page that times out throws: the capture's caller counts it
    // and writes nothing (tests/chain-gamma-capture.test.ts).
    await assert.rejects(
      loadBaskets(
        async (method, params) => {
          if (method === "state_getRuntimeVersion") return { specVersion: 497 };
          if (
            method === "state_call" &&
            params[0] === "BetaBasketRuntimeApi_get_all_beta_pricing"
          )
            throw new Error("chain RPC state_call timed out after 8000ms");
          return answer(method, params);
        },
        "0xh",
        miss,
      ),
      /timed out/,
    );
  });

  test("the chain sample: values, ValueQuery's false, and a runtime that answers nothing", async () => {
    const { loadChainSample } = await import("../src/market-capture.ts");
    const key = (item: string) =>
      bytesToHex(storageMapPrefix("SubtensorModule", item)).toLowerCase();
    const storage: Record<string, string> = {
      [key("TotalIssuance")]: "0xbe0f6ab31b922900",
      [key("BlockEmission")]: "0x00ca9a3b00000000",
      [key("SubnetMovingAlpha")]: "0x" + "00000080" + "00".repeat(12),
      [key("BasketTradingEnabled")]: "0x01",
      [key("NetworkMinLockCost")]: "0x00ca9a3b00000000",
      // TaoFlowCutoff, an I64F64: -0.5.
      [key("TaoFlowCutoff")]: "0x" + "0000000000000080" + "ff".repeat(8),
      [key("EmissionBarRank")]: "0x3000",
      [key("TotalNetworks")]: "0x8f00",
      [key("BasketTradeMaxSlippageBps")]: "0xf401",
      [key("BasketTradePriceReferenceMode")]: "0x00",
      [key("TaoInRefundDeploymentBlock")]: "0x722c7f0000000000",
    };
    const miss = { undecoded: 0 };
    const sample = await loadChainSample(
      async (method, params) => {
        if (method === "state_queryStorageAt")
          return [
            {
              changes: (params[0] as string[])
                .filter((k) => storage[k] !== undefined)
                .map((k) => [k, storage[k]]),
            },
          ];
        if (method === "state_getRuntimeVersion") return { specVersion: 497 };
        if (params[0] === "BetaBasketRuntimeApi_get_root_basket_total_nav")
          return "0x080dc4dd78270000";
        if (
          params[0] ===
          "SubnetRegistrationRuntimeApi_get_network_registration_cost"
        )
          return "0x49f64c8f24000000";
        return "0x" + "00".repeat(16) + "00000000000000000100000000000000";
      },
      "0x" + "ab".repeat(32),
      miss,
    );
    assert.deepEqual(sample, {
      block_hash: "0x" + "ab".repeat(32),
      spec_version: 497,
      total_issuance: "11701121716981694",
      total_stake: null,
      block_emission: "1000000000",
      tao_weight: null,
      moving_alpha: "0.5",
      basket_trading_enabled: true,
      root_basket_nav: "43400070171912",
      bag_index: "0",
      stake_index: "1",
      network_registration_cost: "157023008329",
      network_min_lock_cost: "1000000000",
      network_last_lock_cost: null,
      network_lock_reduction_interval: null,
      tao_flow_cutoff: "-0.5",
      flow_norm_exponent: null,
      flow_ema_smoothing_factor: null,
      emission_bar_rank: "48",
      subnet_emission_weights_rate_limit: null,
      tao_in_refund_deployment_block: "8334450",
      basket_trade_max_slippage_bps: "500",
      basket_trade_refill_blocks: null,
      basket_trade_price_reference_mode: "SpotOnly",
      // The counter's ValueQuery default: no lease ever opened.
      next_subnet_lease_id: "0",
      total_networks: "143",
    });
    const empty = await loadChainSample(
      async (method) =>
        method === "state_queryStorageAt" ? [{ changes: [] }] : null,
      "0xh",
      miss,
    );
    assert.equal(empty.spec_version, null);
    // BasketTradingEnabled is a ValueQuery: a block that holds none is false.
    assert.equal(empty.basket_trading_enabled, false);
    assert.equal(empty.root_basket_nav, null);
    assert.equal(empty.bag_index, null);
    assert.equal(empty.network_registration_cost, null);
    // A StorageValue the block does not hold is the runtime's default: null.
    assert.equal(empty.emission_bar_rank, null);
    assert.equal(empty.basket_trade_price_reference_mode, null);
    // Except a counter, whose default is a count: no lease ever opened.
    assert.equal(empty.next_subnet_lease_id, "0");
  });

  test("a price reference mode past the runtime's variants is unknown, counted", async () => {
    const { loadChainSample } = await import("../src/market-capture.ts");
    const mode = bytesToHex(
      storageMapPrefix("SubtensorModule", "BasketTradePriceReferenceMode"),
    ).toLowerCase();
    const miss = { undecoded: 0 };
    const sample = await loadChainSample(
      async (method, params) =>
        method === "state_queryStorageAt"
          ? [
              {
                changes: (params[0] as string[])
                  .filter((k) => k === mode)
                  .map((k) => [k, "0x02"]),
              },
            ]
          : null,
      "0x" + "ab".repeat(32),
      miss,
    );
    assert.equal(sample.basket_trade_price_reference_mode, null);
    assert.ok(miss.undecoded >= 1);
  });

  test("weight delegates: a delegate, a key it cannot parse, and a value gone or malformed", async () => {
    const { loadMechWeightDelegates } =
      await import("../src/market-capture.ts");
    const prefix = bytesToHex(
      storageMapPrefix("SubtensorModule", "MechWeightDelegate"),
    ).toLowerCase();
    const good = prefix + "0c10" + "ab".repeat(16) + "22".repeat(32);
    const gone = prefix + "0c10" + "ab".repeat(16) + "33".repeat(32);
    const bad = prefix + "0c10" + "ab".repeat(16) + "44".repeat(32);
    const miss = { undecoded: 0 };
    const rows = await loadMechWeightDelegates(
      async (method) =>
        method === "state_getKeysPaged"
          ? [good, gone, bad, prefix + "0c"]
          : [
              {
                changes: [
                  [good, "0x" + "55".repeat(32)],
                  [bad, "0x55"],
                ],
              },
            ],
      "0xh",
      miss,
    );
    assert.equal(rows?.length, 1);
    // 0x100c: mechanism 1 of subnet 12.
    assert.equal(rows?.[0].mechanismIndex, 4096 + 12);
    assert.equal(miss.undecoded, 3);
    assert.equal(
      await loadMechWeightDelegates(
        async () =>
          Array.from(
            { length: 1000 },
            (_, i) => prefix + String(i).padStart(4, "0"),
          ),
        "0xh",
        { undecoded: 0 },
      ),
      null,
    );
  });

  test("the fixed-point and flow decoders", async () => {
    const { decodeU96F32, decodeU64F64, decodeEmaFlow } =
      await import("../src/market-capture.ts");
    assert.equal(decodeU96F32("0x" + "00000080" + "00".repeat(12)), "0.5");
    // An unsigned value with its top bit set stays positive.
    assert.equal(
      decodeU64F64("0x" + "00".repeat(15) + "80"),
      "9223372036854775808",
    );
    assert.deepEqual(
      decodeEmaFlow(
        "0x" + "22ff800000000000" + "00".repeat(8) + "ff".repeat(8),
      ),
      { block: "8453922", ema: "-1" },
    );
  });
});
