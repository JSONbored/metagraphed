// The live tier for /api/v1/rpc/usage: a delegation to the native store.
//
// The Analytics Engine reader that used to live here is retired; what is left
// to hold is that the tier answers from RPC_USAGE_STORE with the requested
// window and declines, rather than inventing a zeroed rollup, when no store is
// bound.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { loadRpcUsageHotTier } from "../src/rpc-usage-hot-tier.ts";
import type { RpcUsageStore } from "../src/rpc-usage-store.ts";

function envWith(load: RpcUsageStore["load"]): Env {
  const store: RpcUsageStore = {
    record: () => true,
    load,
    stats: () => ({}) as ReturnType<RpcUsageStore["stats"]>,
  };
  return { RPC_USAGE_STORE: store } as unknown as Env;
}

describe("loadRpcUsageHotTier", () => {
  test("answers from the native store with the requested window", async () => {
    const calls: Array<[string, number]> = [];
    const payload = { window: "30d", totals: { requests: 3 } };
    const before = Date.now();
    const answer = await loadRpcUsageHotTier(
      envWith(async (window, now) => {
        calls.push([window, now]);
        return payload;
      }),
      { window: "30d" },
    );
    assert.equal(answer, payload);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]![0], "30d");
    assert.ok(calls[0]![1] >= before);
  });

  test("defaults to the 7d window", async () => {
    let asked = "";
    await loadRpcUsageHotTier(
      envWith(async (window) => {
        asked = window;
        return null;
      }),
    );
    assert.equal(asked, "7d");
  });

  test("passes the store's decline through", async () => {
    assert.equal(await loadRpcUsageHotTier(envWith(async () => null)), null);
  });

  test("declines with no store bound", async () => {
    assert.equal(await loadRpcUsageHotTier({} as Env), null);
    assert.equal(await loadRpcUsageHotTier(null), null);
    assert.equal(await loadRpcUsageHotTier(undefined), null);
  });
});
