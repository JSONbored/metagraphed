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
import { bytesToHex, storageMapPrefix } from "../src/twox-storage-key.ts";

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
    const samples = await loadPoolSamples(
      async (method) =>
        method === "state_queryStorageAt" ? [{ changes: [] }] : null,
      "0xh",
      [0, 1],
      miss,
    );
    assert.deepEqual(
      samples.map((s) => [s.netuid, s.price, s.tao_in, s.fee_rate]),
      [
        [0, null, "0", 33],
        [1, null, "0", 33],
      ],
    );
    assert.equal(miss.undecoded, 1);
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
