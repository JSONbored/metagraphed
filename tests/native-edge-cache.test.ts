import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import {
  createProcessEdgeCache,
  installProcessEdgeCache,
  sharedLifetimeSeconds,
} from "../src/native-edge-cache.ts";

const KEY = "https://edge-cache.metagraph.sh/analytics/v/stamp/route";

function cacheable(body: string, cacheControl = "public, max-age=60") {
  return new Response(body, {
    status: 200,
    statusText: "OK",
    headers: { "cache-control": cacheControl, "x-fixture": "kept" },
  });
}

afterEach(() => {
  delete (globalThis as { caches?: unknown }).caches;
});

test("a stored response is served back with its status, headers and bytes", async () => {
  const cache = createProcessEdgeCache();
  assert.equal(await cache.match(KEY), undefined);
  await cache.put(new Request(KEY), cacheable("payload"));
  const first = await cache.match(new Request(KEY));
  const second = await cache.match(new URL(KEY));
  assert.equal(first?.status, 200);
  assert.equal(first?.statusText, "OK");
  assert.equal(first?.headers.get("x-fixture"), "kept");
  // Two readers of one entry each get a whole body.
  assert.equal(await first?.text(), "payload");
  assert.equal(await second?.text(), "payload");
  assert.equal(cache.bytes, 7);
});

test("an entry lives exactly as long as its cache-control states", async () => {
  let clock = 1_000;
  const cache = createProcessEdgeCache({ now: () => clock });
  await cache.put(
    KEY,
    cacheable("payload", "public, max-age=600, s-maxage=30"),
  );
  clock += 29_999;
  assert.equal(await (await cache.match(KEY))?.text(), "payload");
  clock += 1;
  assert.equal(await cache.match(KEY), undefined);
  assert.equal(cache.bytes, 0);
});

test("a response that may not be shared is never stored", async () => {
  const cache = createProcessEdgeCache();
  for (const response of [
    cacheable("x", "no-store"),
    cacheable("x", "no-cache, max-age=60"),
    cacheable("x", "private, max-age=60"),
    cacheable("x", "public"),
    cacheable("x", "max-age=soon"),
    cacheable("x", "max-age=0"),
    new Response("x", { status: 200 }),
    new Response("x", {
      status: 200,
      headers: { "cache-control": "max-age=60", "set-cookie": "a=b" },
    }),
    new Response("x", {
      status: 200,
      headers: { "cache-control": "max-age=60", vary: "*" },
    }),
    new Response("x", {
      status: 404,
      headers: { "cache-control": "max-age=60" },
    }),
    new Response(null, {
      status: 204,
      headers: { "cache-control": "max-age=60" },
    }),
  ]) {
    await cache.put(KEY, response);
    assert.equal(await cache.match(KEY), undefined);
  }
  assert.equal(cache.bytes, 0);
});

test("the byte budget evicts the least recently used entry", async () => {
  const cache = createProcessEdgeCache({ maxBytes: 10, maxEntryBytes: 6 });
  await cache.put(`${KEY}/a`, cacheable("aaaa"));
  await cache.put(`${KEY}/b`, cacheable("bbbb"));
  // Reading `a` makes `b` the oldest.
  assert.equal(await (await cache.match(`${KEY}/a`))?.text(), "aaaa");
  await cache.put(`${KEY}/c`, cacheable("cccc"));
  assert.equal(await cache.match(`${KEY}/b`), undefined);
  assert.equal(await (await cache.match(`${KEY}/a`))?.text(), "aaaa");
  assert.equal(await (await cache.match(`${KEY}/c`))?.text(), "cccc");
  assert.equal(cache.bytes, 8);
  // A body over the per-entry bound is served uncached, not truncated.
  await cache.put(`${KEY}/big`, cacheable("1234567"));
  assert.equal(await cache.match(`${KEY}/big`), undefined);
  assert.equal(cache.bytes, 8);
});

test("a second put replaces the entry and delete removes it", async () => {
  const cache = createProcessEdgeCache();
  await cache.put(KEY, cacheable("first"));
  await cache.put(KEY, cacheable("second!"));
  assert.equal(await (await cache.match(KEY))?.text(), "second!");
  assert.equal(cache.bytes, 7);
  assert.equal(await cache.delete(KEY), true);
  assert.equal(await cache.delete(KEY), false);
  assert.equal(cache.bytes, 0);
});

test("shared lifetime reads s-maxage ahead of max-age", () => {
  assert.equal(
    sharedLifetimeSeconds(new Headers({ "cache-control": "max-age=5" })),
    5,
  );
  assert.equal(
    sharedLifetimeSeconds(
      new Headers({ "cache-control": "max-age=5, s-maxage=9" }),
    ),
    9,
  );
  assert.equal(sharedLifetimeSeconds(new Headers()), 0);
});

test("installing leaves a runtime's own Cache API in place", async () => {
  const target = globalThis as unknown as { caches?: CacheStorage };
  const release = installProcessEdgeCache({ maxBytes: 16 });
  const installed = target.caches!;
  await installed.default.put(KEY, cacheable("payload"));
  assert.equal(await (await installed.default.match(KEY))?.text(), "payload");
  // A second install finds one present, keeps it, and its release is inert.
  installProcessEdgeCache()();
  assert.equal(target.caches, installed);
  // The owner's release does not remove a store someone else put there since.
  const other = {} as CacheStorage;
  target.caches = other;
  release();
  assert.equal(target.caches, other);
  target.caches = installed;
  release();
  assert.equal(target.caches, undefined);
});
