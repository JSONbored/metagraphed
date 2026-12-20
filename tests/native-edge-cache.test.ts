import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import {
  ENTRY_OVERHEAD_BYTES,
  createProcessEdgeCache,
  entryCostBytes,
  installProcessEdgeCache,
  sharedLifetimeSeconds,
  varyNames,
} from "../src/native-edge-cache.ts";
import { withStampedEdgeCache } from "../workers/edge-cache.ts";

const KEY = "https://edge-cache.metagraph.sh/analytics/v/stamp/route";

function cacheable(body: string, cacheControl = "public, max-age=60") {
  return new Response(body, {
    status: 200,
    statusText: "OK",
    headers: { "cache-control": cacheControl, "x-fixture": "kept" },
  });
}

/** What the cache charges for `cacheable(body)` stored under `key`. */
function costOf(key: string, body: string, extra: Record<string, string> = {}) {
  const response = cacheable(body);
  for (const [name, value] of Object.entries(extra))
    response.headers.set(name, value);
  return entryCostBytes(key, [...response.headers], body.length);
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
  assert.equal(cache.bytes, costOf(KEY, "payload"));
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
  // Room for two of these entries and not a third.
  const one = costOf(`${KEY}/a`, "aaaa");
  const cache = createProcessEdgeCache({
    maxBytes: 2 * one + 1,
    maxEntryBytes: 6,
  });
  await cache.put(`${KEY}/a`, cacheable("aaaa"));
  await cache.put(`${KEY}/b`, cacheable("bbbb"));
  // Reading `a` makes `b` the oldest.
  assert.equal(await (await cache.match(`${KEY}/a`))?.text(), "aaaa");
  await cache.put(`${KEY}/c`, cacheable("cccc"));
  assert.equal(await cache.match(`${KEY}/b`), undefined);
  assert.equal(await (await cache.match(`${KEY}/a`))?.text(), "aaaa");
  assert.equal(await (await cache.match(`${KEY}/c`))?.text(), "cccc");
  assert.equal(cache.bytes, 2 * one);
  // A body over the per-entry bound is served uncached, not truncated.
  await cache.put(`${KEY}/big`, cacheable("1234567"));
  assert.equal(await cache.match(`${KEY}/big`), undefined);
  assert.equal(cache.bytes, 2 * one);
});

test("a second put replaces the entry and delete removes it", async () => {
  const cache = createProcessEdgeCache();
  await cache.put(KEY, cacheable("first"));
  await cache.put(KEY, cacheable("second!"));
  assert.equal(await (await cache.match(KEY))?.text(), "second!");
  assert.equal(cache.bytes, costOf(KEY, "second!"));
  assert.equal(await cache.delete(KEY), true);
  assert.equal(await cache.delete(KEY), false);
  assert.equal(cache.bytes, 0);
});

test("an entry is charged for its key and headers, not only its body", async () => {
  assert.equal(
    entryCostBytes("ab", [["cd", "efg"]], 10),
    10 + ENTRY_OVERHEAD_BYTES + 14,
  );
  // A route with empty bodies and unbounded keys still fills the budget.
  const key = (n: number) => `${KEY}/${String(n).padStart(4, "0")}`;
  const one = costOf(key(0), "");
  const cache = createProcessEdgeCache({ maxBytes: 10 * one });
  for (let n = 0; n < 500; n += 1) await cache.put(key(n), cacheable(""));
  assert.equal(cache.bytes, 10 * one);
  assert.equal(await cache.match(key(489)), undefined);
  assert.equal(await (await cache.match(key(490)))?.text(), "");
});

test("a response is served only to a request matching what it varies on", async () => {
  const cache = createProcessEdgeCache();
  const asking = (accept?: string) =>
    new Request(KEY, accept ? { headers: { accept } } : undefined);
  const varying = (body: string) => {
    const response = cacheable(body);
    response.headers.set("vary", "Accept, Accept-Encoding");
    return response;
  };
  assert.deepEqual(varyNames(varying("x").headers), [
    "accept",
    "accept-encoding",
  ]);
  assert.deepEqual(varyNames(cacheable("x").headers), []);

  await cache.put(asking("text/csv"), varying("a,b"));
  // The JSON caller is not handed the CSV stored under the same URL.
  assert.equal(await cache.match(asking("application/json")), undefined);
  assert.equal(await cache.match(asking()), undefined);
  assert.equal(await cache.match(KEY), undefined);
  assert.equal(await (await cache.match(asking("text/csv")))?.text(), "a,b");

  // Each representation is held under its own variant.
  await cache.put(asking("application/json"), varying("{}"));
  assert.equal(await (await cache.match(asking("text/csv")))?.text(), "a,b");
  assert.equal(
    await (await cache.match(asking("application/json")))?.text(),
    "{}",
  );

  // Deleting one representation must leave its siblings reachable.
  assert.equal(await cache.delete(asking("text/csv")), true);
  assert.equal(await cache.match(asking("text/csv")), undefined);
  assert.equal(
    await (await cache.match(asking("application/json")))?.text(),
    "{}",
  );
  await cache.put(asking("text/csv"), varying("c,d"));
  assert.equal(
    await (await cache.match(asking("application/json")))?.text(),
    "{}",
  );

  // A response that stops varying is stored for every caller of the URL.
  await cache.put(asking("text/csv"), cacheable("plain"));
  assert.equal(
    await (await cache.match(asking("application/json")))?.text(),
    "plain",
  );
  assert.equal(await (await cache.match(KEY))?.text(), "plain");
});

test("expiry and eviction keep live variants reachable", async () => {
  let now = 0;
  const ask = (accept: string) => new Request(KEY, { headers: { accept } });
  const reply = (value: string, age = 60) => {
    const response = cacheable(value, `max-age=${age}`);
    response.headers.set("vary", "Accept");
    return response;
  };
  const sizing = createProcessEdgeCache();
  await sizing.put(ask("a"), reply("A"));
  const cache = createProcessEdgeCache({
    maxBytes: sizing.bytes * 2,
    now: () => now,
  });
  await cache.put(ask("a"), reply("A"));
  await cache.put(ask("b"), reply("B", 1));
  await cache.put(ask("c"), reply("C"));
  assert.equal(await cache.match(ask("a")), undefined);
  assert.equal(await (await cache.match(ask("b")))?.text(), "B");
  now = 1000;
  assert.equal(await cache.match(ask("b")), undefined);
  assert.equal(await (await cache.match(ask("c")))?.text(), "C");
  assert.equal(cache.bytes, sizing.bytes);
});

test("a Vary change cannot resurrect obsolete responses", async () => {
  const cache = createProcessEdgeCache();
  const csv = new Request(KEY, { headers: { accept: "text/csv" } });
  const varying = cacheable("csv");
  varying.headers.set("vary", "Accept");
  await cache.put(KEY, cacheable("old"));
  await cache.put(csv, varying);
  assert.equal(await cache.delete(csv), true);
  assert.equal(await cache.match(KEY), undefined);
  assert.equal(cache.bytes, 0);
  const wildcard = cacheable("private");
  wildcard.headers.set("vary", "Accept, *");
  await cache.put(csv, wildcard);
  assert.equal(cache.bytes, 0);
});

test("a CSV answer is not handed to the JSON caller of the same route", async () => {
  const release = installProcessEdgeCache();
  const pending: Promise<unknown>[] = [];
  const builds: string[] = [];
  const ask = async (accept?: string) => {
    const response = await withStampedEdgeCache(
      new Request(
        "https://api.metagraph.sh/api/v1/accounts/fixture/history",
        accept ? { headers: { accept } } : undefined,
      ),
      { waitUntil: (promise) => void pending.push(promise) },
      {} as Env,
      "account",
      (request: Request) => {
        const csv = request.headers.get("accept") === "text/csv";
        builds.push(csv ? "csv" : "json");
        return new Response(csv ? "a,b" : "{}", {
          headers: { "cache-control": "public, max-age=60", vary: "Accept" },
        });
      },
      null,
      async () => "stamp",
    );
    const text = await response.text();
    await Promise.all(pending.splice(0));
    return text;
  };
  try {
    assert.equal(await ask("text/csv"), "a,b");
    assert.equal(await ask("application/json"), "{}");
    assert.equal(await ask(), "{}");
    // Each representation was built once; the repeats are served from store.
    assert.equal(await ask("text/csv"), "a,b");
    assert.equal(await ask("application/json"), "{}");
    assert.equal(await ask(), "{}");
    assert.deepEqual(builds, ["csv", "json", "json"]);
  } finally {
    release();
  }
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
  const release = installProcessEdgeCache();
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
