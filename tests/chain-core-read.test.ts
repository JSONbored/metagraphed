import assert from "node:assert/strict";
import { test } from "vitest";
import { chainCoreNetwork, chainViewsStore } from "../src/chain-core-read.ts";
import {
  requestTimings,
  TIMING_CORE,
  withRequestTiming,
} from "../src/request-timing.ts";

test("the chain core's views are read only where the native application binds a queryable store", async () => {
  const seen: unknown[] = [];
  const store = {
    query: async (text: string, values?: readonly unknown[]) => {
      seen.push([text, values]);
      return [{ one: 1 }];
    },
  };
  const views = chainViewsStore({
    NATIVE_CHAIN_READ_STORE: { tables: [], store },
  });
  assert.ok(views);
  assert.deepEqual(await views.query("SELECT 1", [2]), [{ one: 1 }]);
  assert.deepEqual(seen, [["SELECT 1", [2]]]);
  // One handle per bound store, so a memo keyed on it survives the request.
  assert.equal(chainViewsStore({ NATIVE_CHAIN_READ_STORE: { store } }), views);
  for (const env of [
    null,
    {},
    { NATIVE_CHAIN_READ_STORE: null },
    { NATIVE_CHAIN_READ_STORE: { store: {} } },
  ])
    assert.equal(chainViewsStore(env), null);
});

test("the chain core keys mainnet by its chain's name and every other network as itself", () => {
  assert.equal(chainCoreNetwork("mainnet"), "finney");
  assert.equal(chainCoreNetwork("testnet"), "testnet");
});

test("every chain-core read is timed under core, on the failure path too", async () => {
  let fail = false;
  const views = chainViewsStore({
    NATIVE_CHAIN_READ_STORE: {
      store: {
        query: async () => {
          if (fail) throw new Error("statement timeout");
          return [];
        },
      },
    },
  });
  assert.ok(views);
  const marks = await withRequestTiming(async () => {
    await views.query("SELECT 1");
    fail = true;
    await assert.rejects(views.query("SELECT 2"), /statement timeout/);
    return requestTimings();
  });
  assert.equal(marks?.get(TIMING_CORE)?.count, 2);
  assert.deepEqual([...(marks?.keys() ?? [])], [TIMING_CORE]);
});
