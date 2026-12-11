import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { withChainDetailEdgeCache } from "../workers/api.ts";
import { handleBlock } from "../workers/request-handlers/entities.ts";
import { chainViewsStore } from "../src/chain-core-read.ts";
import { resetModuleState } from "../src/module-state-registry.ts";

beforeEach(() => resetModuleState());
afterEach(() => vi.unstubAllGlobals());

function failingCore() {
  const query = vi.fn(async () => {
    throw new Error("chain core unavailable");
  });
  return {
    env: {
      NATIVE_PROJECTIONS: "enabled",
      METAGRAPH_ARCHIVE: { get: async () => null },
      NATIVE_CHAIN_READ_STORE: { store: { query } },
    } as unknown as Env,
    query,
  };
}

test("numeric and hash block reads label a failed chain core without querying SQL", async () => {
  const fetch = vi.fn(async () => {
    throw new Error("SQL must not execute");
  });
  vi.stubGlobal("fetch", fetch);
  const put = vi.fn(async () => {});
  vi.stubGlobal("caches", { default: { match: async () => undefined, put } });
  for (const ref of ["8000000", "0x" + "a".repeat(64)]) {
    const url = new URL(`https://api.metagraph.sh/api/v1/blocks/${ref}`);
    const { env, query } = failingCore();
    const waits: Promise<unknown>[] = [];
    const response = await withChainDetailEdgeCache(
      new Request(url),
      env,
      url,
      "mainnet",
      { waitUntil: (p) => waits.push(p) },
      () => handleBlock(new Request(url), env, ref, "mainnet"),
    );
    await Promise.all(waits);
    assert.ok(query.mock.calls.length > 0);
    assert.equal(
      response.headers.get("x-metagraph-degraded"),
      "tier_unavailable",
    );
  }
  assert.equal(put.mock.calls.length, 0);
  assert.equal(fetch.mock.calls.length, 0);
});

test("detail cache excludes a static response whose chain-core read failed", async () => {
  const put = vi.fn(async () => {});
  vi.stubGlobal("caches", { default: { match: async () => undefined, put } });
  const { env } = failingCore();
  const url = new URL("https://api.metagraph.sh/api/v1/blocks/8000000");
  const waits: Promise<unknown>[] = [];
  const response = await withChainDetailEdgeCache(
    new Request(url),
    env,
    url,
    "mainnet",
    { waitUntil: (p) => waits.push(p) },
    async () => {
      await assert.rejects(chainViewsStore(env)!.query("SELECT 1"));
      return Response.json(
        { partial: true },
        { headers: { "x-metagraph-cache-profile": "static" } },
      );
    },
  );
  await Promise.all(waits);
  assert.equal(
    response.headers.get("x-metagraph-degraded"),
    "tier_unavailable",
  );
  assert.equal(put.mock.calls.length, 0);
});

test("a pre-labelled static detail is not cached and a healthy read is", async () => {
  const put = vi.fn(async () => {});
  vi.stubGlobal("caches", { default: { match: async () => undefined, put } });
  const url = new URL("https://api.metagraph.sh/api/v1/blocks/8000000");
  const env = {
    NATIVE_CHAIN_READ_STORE: { store: { query: async () => [] } },
  } as unknown as Env;
  for (const marked of [true, false]) {
    const waits: Promise<unknown>[] = [];
    const response = await withChainDetailEdgeCache(
      new Request(url),
      env,
      url,
      "mainnet",
      { waitUntil: (p) => waits.push(p) },
      async () => {
        assert.deepEqual(await chainViewsStore(env)!.query("SELECT 1"), []);
        const headers = new Headers({ "x-metagraph-cache-profile": "static" });
        if (marked) headers.set("x-metagraph-degraded", "tier_unavailable");
        return Response.json({ healthy: !marked }, { headers });
      },
    );
    await Promise.all(waits);
    assert.equal(
      response.headers.get("x-metagraph-degraded"),
      marked ? "tier_unavailable" : null,
    );
    assert.equal(put.mock.calls.length, marked ? 0 : 1);
  }
});
