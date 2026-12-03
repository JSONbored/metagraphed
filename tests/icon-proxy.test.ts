import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { handleIconProxy } from "../src/icon-proxy.ts";
import type { Row, AnyFn } from "./row-type.ts";
import { iconCacheArtifactStore } from "./helpers/icon-cache-db.ts";
import { generatedArtifactStoreFrom } from "./helpers/generated-artifact-db.ts";

const PNG = new Uint8Array(200).fill(1).buffer; // >100 bytes -> not a placeholder

async function call(
  qs: string,
  {
    env = {},
    headers = {},
    method = "GET",
    fetchImpl,
    options,
  }: {
    env?: Row;
    headers?: Record<string, string>;
    method?: string;
    fetchImpl?: AnyFn;
    options?: Row;
  } = {},
) {
  const url = new URL("https://api.metagraph.sh/api/v1/icon" + qs);
  const request = new Request(url, { method, headers });
  const orig = globalThis.fetch;
  if (fetchImpl) globalThis.fetch = fetchImpl as unknown as typeof fetch;
  try {
    env.GENERATED_ARTIFACT_STORE ??= iconCacheArtifactStore(env.iconCache);
    return await handleIconProxy(request, env as unknown as Env, url, options);
  } finally {
    globalThis.fetch = orig;
  }
}

test("rejects invalid hosts (400): empty, IP literal, localhost, single-label", async () => {
  assert.equal((await call("?host=")).status, 400);
  assert.equal((await call("?host=10.0.0.1")).status, 400);
  assert.equal((await call("?host=localhost")).status, 400);
  assert.equal((await call("?host=internal")).status, 400);
  assert.equal((await call("?host=%5B::1%5D")).status, 400);
});

test("serves + caches a fetched favicon (D1 miss -> 200, put called)", async () => {
  const puts: Row[] = [];
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async () => null,
      put: async (k: unknown, _v: unknown, o: unknown) => puts.push({ k, o }),
    },
  };
  const fetchImpl = async () =>
    new Response(PNG, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  const res = await call("?host=example.com&size=64", { env, fetchImpl });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-icon-cache"), "miss");
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.match(res.headers.get("cache-control")!, /immutable/);
  assert.equal(res.headers.get("etag"), '"icon-example.com-64"');
  assert.equal(puts.length, 1);
  assert.equal(puts[0].k, "icon-cache/example.com/64");
});

test("serves from the D1 cache when present (hit, no fetch)", async () => {
  let fetched = false;
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async () => ({
        body: PNG,
        httpMetadata: { contentType: "image/png" },
      }),
      put: async () => {},
    },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => {
      fetched = true;
      return new Response(PNG, { status: 200 });
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-icon-cache"), "hit");
  assert.equal(fetched, false);
});

test("404 when no source resolves", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => new Response("", { status: 404 }),
  });
  assert.equal(res.status, 404);
});

test("rejects too-small (placeholder) responses -> 404", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const tiny = new Uint8Array(10).buffer;
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () =>
      new Response(tiny, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
  });
  assert.equal(res.status, 404);
});

test("never fetches the requested host directly (only fixed aggregators)", async () => {
  const requested: string[] = [];
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async (src) => {
      requested.push(String(src));
      return new Response("", { status: 404 });
    },
  });
  assert.equal(res.status, 404);
  assert.deepEqual(requested, [
    "https://icons.duckduckgo.com/ip3/example.com.ico",
    "https://www.google.com/s2/favicons?domain=example.com&sz=128",
  ]);
});

test("304 on matching If-None-Match (no fetch, no D1)", async () => {
  const res = await call("?host=example.com&size=64", {
    env: { METAGRAPH_ICON_ALLOWED_HOSTS: "example.com" },
    headers: { "if-none-match": '"icon-example.com-64"' },
  });
  assert.equal(res.status, 304);
  // A bodyless 304 still needs ACAO or the browser drops the revalidation.
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
});

test("non-GET is 405", async () => {
  const url = new URL("https://api.metagraph.sh/api/v1/icon?host=example.com");
  const res = await handleIconProxy(
    new Request(url, { method: "POST" }),
    { METAGRAPH_ICON_ALLOWED_HOSTS: "example.com" } as unknown as Env,
    url,
  );
  assert.equal(res.status, 405);
  // Served cross-origin, so it needs ACAO like the other branches.
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
});

test("404 for syntactically valid but non-allowlisted hosts", async () => {
  let fetched = false;
  const res = await call("?host=attacker.example.com", {
    env: { METAGRAPH_ICON_ALLOWED_HOSTS: "example.com" },
    fetchImpl: async () => {
      fetched = true;
      return new Response(PNG, { status: 200 });
    },
  });
  assert.equal(res.status, 404);
  assert.equal(fetched, false);
});

test("rejects oversized upstream responses before caching", async () => {
  const puts: { key: unknown; body: Uint8Array; opts: Row }[] = [];
  const tooLarge = new Uint8Array(256 * 1024 + 1).fill(1);
  const res = await call("?host=example.com", {
    env: {
      METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
      iconCache: {
        get: async () => null,
        put: async (k: unknown, body: Uint8Array, opts: Row = {}) =>
          puts.push({ key: k, body, opts }),
      },
    },
    fetchImpl: async () =>
      new Response(tooLarge, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "content-length": String(tooLarge.byteLength),
        },
      }),
  });
  assert.equal(res.status, 404);
  // The oversized IMAGE is still never cached -- that is what this test has
  // always been for. #11020 added one write on this path, and it is a
  // zero-byte tombstone, not the payload: asserting `puts.length === 0` would
  // now be asserting that we re-run the whole fan-out next time.
  assert.equal(puts.length, 1);
  const [written] = puts as unknown as {
    body: Uint8Array;
    opts: { customMetadata?: Record<string, string> };
  }[];
  assert.equal(written.body.byteLength, 0, "no image bytes were stored");
  assert.equal(written.opts.customMetadata?.negative, "stable");
});

test("builds the allowlist from artifact url/base_url/website fields (nested + arrays)", async () => {
  const seen = [];
  const env = {
    iconCache: { get: async () => null, put: async () => {} },
  };
  const readArtifact = async (_env: unknown, path: string) => {
    seen.push(path);
    if (path.endsWith("subnets.json")) {
      // exercise: array recursion, the `url` key, a nested object, and an
      // invalid URL string (hostFromUrl -> catch -> skipped).
      return {
        ok: true,
        data: {
          subnets: [
            null, // primitive array item -> collectHosts early-return
            "skip-me", // primitive string in an array -> early-return
            { url: "https://example.com/x", nested: { id: 1 } },
            { url: "not a url", base_url: 42 },
          ],
        },
      };
    }
    if (path.endsWith("providers.json")) {
      // exercise: `base_url` + `website` keys + a primitive value (no recursion).
      return {
        ok: true,
        data: { base_url: "https://api.other.com", website: "ftp://h.io/p" },
      };
    }
    // operational-surfaces.json: ok:false -> collectHosts skipped (line 102 false).
    return { ok: false, data: null };
  };
  const res = await call("?host=example.com&size=64", {
    env,
    options: { readArtifact },
    fetchImpl: async () =>
      new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
  });
  assert.equal(res.status, 200);
  assert.equal(seen.length, 3); // all three artifact paths read

  // hosts pulled from base_url are allowlisted too
  const r2 = await call("?host=api.other.com", {
    env,
    options: { readArtifact },
    fetchImpl: async () =>
      new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
  });
  assert.equal(r2.status, 200);
});

// #8309: BrandIcon's repo fallback used to request github.com/<org>.png
// straight from the visitor's browser. It now asks this proxy instead, so the
// avatar still renders but the cross-origin request happens server-side.
const orgArtifact = async (_env: unknown, path: string) => {
  if (path.endsWith("subnets.json")) {
    return {
      ok: true,
      data: {
        subnets: [
          { source_repo: "https://github.com/opentensor/subtensor" },
          { repo: "https://github.com/evilgithub.com/nope" },
        ],
      },
    };
  }
  return { ok: false, data: null };
};

test("github_org mode proxies an allowlisted org's avatar", async () => {
  const env = {
    iconCache: { get: async () => null, put: async () => {} },
  };
  const fetched: string[] = [];
  const res = await call("?github_org=opentensor&size=64", {
    env,
    options: { readArtifact: orgArtifact },
    fetchImpl: async (u: string) => {
      fetched.push(String(u));
      return new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    },
  });
  assert.equal(res.status, 200);
  // github.com is a CONSTANT origin in the proxy -- the org is only ever a
  // path segment, which is what keeps this SSRF-safe.
  assert.equal(fetched.length, 1);
  assert.ok(fetched[0].startsWith("https://github.com/opentensor.png?size="));
});

test("github_org mode rejects an org that isn't in the registry", async () => {
  // Without the allowlist this is an open GitHub-avatar proxy anyone can point
  // at any account.
  const res = await call("?github_org=some-random-user", {
    env: { iconCache: { get: async () => null, put: async () => {} } },
    options: { readArtifact: orgArtifact },
    fetchImpl: async () => {
      throw new Error("must not fetch a non-allowlisted org");
    },
  });
  assert.equal(res.status, 404);
});

test("github_org mode 400s on anything outside GitHub's username charset", async () => {
  // The org becomes a PATH SEGMENT on a hardcoded origin, so a value that
  // could carry a slash, a traversal, or a query must be refused outright
  // rather than escaped.
  for (const bad of [
    "org/../../etc",
    "org?x=1",
    "org.png",
    "-leading",
    "trailing-",
    "a".repeat(40),
    "",
  ]) {
    const res = await call(`?github_org=${encodeURIComponent(bad)}`, {
      env: {
        iconCache: { get: async () => null, put: async () => {} },
      },
      options: { readArtifact: orgArtifact },
      fetchImpl: async () => {
        throw new Error("must not fetch");
      },
    });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
  }
});

test("github_org does not resolve an org from a lookalike host", async () => {
  // "evilgithub.com" must not be read as github.com -- the second artifact
  // entry above uses exactly that shape.
  const res = await call("?github_org=evilgithub", {
    env: { iconCache: { get: async () => null, put: async () => {} } },
    options: { readArtifact: orgArtifact },
    fetchImpl: async () => {
      throw new Error("must not fetch");
    },
  });
  assert.equal(res.status, 404);
});

test("github_org and host namespaces can't collide in the cache", async () => {
  // An org and a host with the same string must not share an D1 key or ETag.
  const puts: string[] = [];
  const env = {
    iconCache: {
      get: async () => null,
      put: async (k: string) => {
        puts.push(k);
      },
    },
  };
  await call("?github_org=opentensor&size=64", {
    env,
    options: { readArtifact: orgArtifact },
    fetchImpl: async () =>
      new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
  });
  assert.ok(puts.some((k) => k.includes("gh:opentensor")));
});

test("github_org org collection survives junk repo values", async () => {
  // Registry repo fields are operator-set: a number, a malformed URL, a
  // non-GitHub host, or a bare org with no repo path all have to be skipped
  // without throwing, or one bad row takes the whole allowlist down.
  const readArtifact = async (_env: unknown, path: string) =>
    path.endsWith("subnets.json")
      ? {
          ok: true,
          data: {
            subnets: [
              { repo: 42 },
              { repo: "" },
              { repo: "ht!tp://[[[" },
              { repo: "https://gitlab.com/someorg/x" },
              { repo: "github.com/barehost" },
              { repo: "https://github.com/" },
              { source_repo: "https://github.com/opentensor/subtensor" },
            ],
          },
        }
      : { ok: false, data: null };

  // The bare-host form still yields an org, and the good one is present.
  for (const [org, expected] of [
    ["barehost", 200],
    ["opentensor", 200],
    ["someorg", 404],
  ] as const) {
    const res = await call(`?github_org=${org}`, {
      env: {
        iconCache: { get: async () => null, put: async () => {} },
      },
      options: { readArtifact },
      fetchImpl: async () =>
        new Response(PNG, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    });
    assert.equal(res.status, expected, `org=${org}`);
  }
});

test("github_org fails closed when no artifact reader is configured", async () => {
  // No reader -> no allowlist -> nothing is proxied, rather than everything.
  const res = await call("?github_org=opentensor", {
    env: { iconCache: { get: async () => null, put: async () => {} } },
    options: {},
    fetchImpl: async () => {
      throw new Error("must not fetch");
    },
  });
  assert.equal(res.status, 404);
});

test("memoizes the artifact allowlist per env (readArtifact not re-read)", async () => {
  let reads = 0;
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const readArtifact = async () => {
    reads += 1;
    return { ok: true, data: {} };
  };
  const fetchImpl = async () =>
    new Response(PNG, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  await call("?host=example.com", {
    env,
    options: { readArtifact },
    fetchImpl,
  });
  const before = reads;
  await call("?host=example.com", {
    env,
    options: { readArtifact },
    fetchImpl,
  });
  assert.equal(reads, before); // second call served from the TTL memo
});

test("re-reads the artifact allowlist after the memo TTL expires", async () => {
  let reads = 0;
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const readArtifact = async () => {
    reads += 1;
    return { ok: true, data: {} };
  };
  const fetchImpl = async () =>
    new Response(PNG, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  const t0 = 1_000_000;
  await call("?host=example.com", {
    env,
    options: { readArtifact, now: t0 },
    fetchImpl,
  });
  const afterFirst = reads;
  // Within the TTL window -> memo hit, no re-read.
  await call("?host=example.com", {
    env,
    options: { readArtifact, now: t0 + 60_000 },
    fetchImpl,
  });
  assert.equal(reads, afterFirst, "within TTL: no re-read");
  // Past the 5-minute TTL -> the memo is stale, artifacts are re-read so a
  // newly-published host would now resolve.
  await call("?host=example.com", {
    env,
    options: { readArtifact, now: t0 + 300_001 },
    fetchImpl,
  });
  assert.equal(reads > afterFirst, true, "past TTL: artifacts re-read");
});

test("a host published after the first memo resolves once the TTL lapses", async () => {
  let published = false;
  const env = {
    iconCache: { get: async () => null, put: async () => {} },
  };
  // The allowlist artifact starts empty, then a new surface appears.
  const readArtifact = async (_e: unknown, path: string) => {
    if (!path.endsWith("subnets.json")) return { ok: false, data: null };
    return published
      ? { ok: true, data: { url: "https://fresh.example" } }
      : { ok: true, data: {} };
  };
  const fetchImpl = async () =>
    new Response(PNG, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
  const t0 = 2_000_000;
  // Not yet published -> 404 (not allowlisted), and the empty memo is cached.
  const before = await call("?host=fresh.example", {
    env,
    options: { readArtifact, now: t0 },
    fetchImpl,
  });
  assert.equal(before.status, 404);
  published = true;
  // Still inside the TTL -> served from the stale (empty) memo, still 404.
  const stillStale = await call("?host=fresh.example", {
    env,
    options: { readArtifact, now: t0 + 10_000 },
    fetchImpl,
  });
  assert.equal(stillStale.status, 404);
  // Past the TTL -> memo refreshes, the new host resolves.
  const fresh = await call("?host=fresh.example", {
    env,
    options: { readArtifact, now: t0 + 300_001 },
    fetchImpl,
  });
  assert.equal(fresh.status, 200);
});

test("artifact read errors fail closed (host still allowed via configured env)", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const readArtifact = async () => {
    throw new Error("artifact store down");
  };
  const res = await call("?host=example.com", {
    env,
    options: { readArtifact },
    fetchImpl: async () =>
      new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
  });
  // configured host survives even though every artifact read threw
  assert.equal(res.status, 200);
});

test("boundedArrayBuffer falls back to arrayBuffer() when body has no getReader", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  // A Response-like object whose body lacks getReader -> the non-stream path.
  const fakeRes = {
    ok: true,
    headers: new Headers({ "content-type": "image/png" }),
    body: {},
    arrayBuffer: async () => PNG,
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => fakeRes,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-icon-cache"), "miss");
});

test("boundedArrayBuffer rejects oversized arrayBuffer() in the non-stream path", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const tooLarge = new Uint8Array(256 * 1024 + 1).buffer;
  // No content-length header + body without getReader -> arrayBuffer() fallback,
  // which then exceeds MAX_ICON_BYTES (line 117 false branch).
  const fakeRes = {
    ok: true,
    headers: new Headers({ "content-type": "image/png" }),
    body: {},
    arrayBuffer: async () => tooLarge,
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => fakeRes,
  });
  assert.equal(res.status, 404);
});

test("boundedArrayBuffer rejects an oversized streamed body (no content-length)", async () => {
  const puts: { key: unknown; body: Uint8Array }[] = [];
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async () => null,
      put: async (k: unknown, body: Uint8Array) => puts.push({ key: k, body }),
    },
  };
  let canceled = false;
  // Stream chunks that together exceed MAX_ICON_BYTES, with NO content-length
  // header, forcing the reader loop + reader.cancel() size-cap branch.
  const fakeRes = {
    ok: true,
    headers: new Headers({ "content-type": "image/png" }),
    body: {
      getReader() {
        const chunks = [new Uint8Array(200 * 1024), new Uint8Array(200 * 1024)];
        let i = 0;
        return {
          read: async () =>
            i < chunks.length
              ? { done: false, value: chunks[i++] }
              : { done: true, value: undefined },
          cancel: async () => {
            canceled = true;
          },
          releaseLock: () => {},
        };
      },
    },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => fakeRes,
  });
  assert.equal(res.status, 404);
  assert.equal(canceled, true); // reader.cancel() ran on the size cap
  // The oversized STREAM is never buffered into the cache -- unchanged. The one
  // write here is #11020's zero-byte tombstone, asserted by shape rather than
  // by count so this keeps meaning "no payload was stored".
  assert.equal(puts.length, 1);
  assert.equal((puts[0] as { body: Uint8Array }).body.byteLength, 0);
});

test("accepts a streamed body under the size cap (reader path success)", async () => {
  const puts = [];
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async () => null,
      put: async (k: unknown) => puts.push(k),
    },
  };
  const fakeRes = {
    ok: true,
    headers: new Headers({ "content-type": "image/png" }),
    body: {
      getReader() {
        const chunks = [new Uint8Array(120), new Uint8Array(120)];
        let i = 0;
        return {
          read: async () =>
            i < chunks.length
              ? { done: false, value: chunks[i++] }
              : { done: true, value: undefined },
          cancel: async () => {},
          releaseLock: () => {},
        };
      },
    },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => fakeRes,
  });
  assert.equal(res.status, 200);
  assert.equal(puts.length, 1); // reassembled buffer cached
});

test("skips a non-image content-type and cancels its body", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  let canceled = false;
  const fakeRes = {
    ok: true,
    headers: new Headers({ "content-type": "text/html" }),
    body: {
      cancel: async () => {
        canceled = true;
      },
    },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => fakeRes,
  });
  assert.equal(res.status, 404);
  assert.equal(canceled, true);
});

test("HEAD on a D1 hit returns a bodyless 200 with matching headers", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async () => ({
        body: PNG,
        size: 200,
        httpMetadata: { contentType: "image/png" },
      }),
      put: async () => {},
    },
  };
  const res = await call("?host=example.com&size=64", { env, method: "HEAD" });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-icon-cache"), "hit");
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("etag"), '"icon-example.com-64"');
  assert.equal(res.headers.get("content-length"), "200"); // D1 object size
  assert.match(res.headers.get("cache-control")!, /immutable/);
  assert.equal(await res.text(), ""); // no body streamed
});

test("HEAD on a live miss returns a bodyless 200 advertising the byte length", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const res = await call("?host=example.com", {
    env,
    method: "HEAD",
    fetchImpl: async () =>
      new Response(PNG, {
        status: 200,
        headers: { "content-type": "image/png" },
      }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-icon-cache"), "miss");
  assert.equal(res.headers.get("content-length"), "200"); // PNG byteLength
  assert.equal(await res.text(), "");
});

test("non-allowlisted host negative-caches for a full day (stable no)", async () => {
  const res = await call("?host=attacker.example.com", {
    env: { METAGRAPH_ICON_ALLOWED_HOSTS: "example.com" },
  });
  assert.equal(res.status, 404);
  assert.match(res.headers.get("cache-control")!, /max-age=86400/);
});

test("allowlisted host, clean 404 from every aggregator -> 24h negative cache", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => new Response("", { status: 404 }),
  });
  assert.equal(res.status, 404);
  assert.match(res.headers.get("cache-control")!, /max-age=86400/);
});

test("allowlisted host, thrown upstream error -> short transient negative cache", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => {
      throw new Error("connection reset");
    },
  });
  assert.equal(res.status, 404);
  // 10-minute window, NOT the 24h stable one — a real icon retries soon.
  assert.match(res.headers.get("cache-control")!, /max-age=600/);
});

test("allowlisted host, 5xx from an aggregator -> short transient negative cache", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => new Response("", { status: 503 }),
  });
  assert.equal(res.status, 404);
  assert.match(res.headers.get("cache-control")!, /max-age=600/);
});

test("allowlisted host, 429 rate-limit from an aggregator -> short transient negative cache", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => new Response("", { status: 429 }),
  });
  assert.equal(res.status, 404);
  // 429 is a retryable upstream blip, not a stable "no" — a real icon must
  // retry in 10m, not be blackholed for 24h.
  assert.match(res.headers.get("cache-control")!, /max-age=600/);
});

test("allowlisted host, 403 bot-block from an aggregator -> short transient negative cache", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => new Response("", { status: 403 }),
  });
  assert.equal(res.status, 404);
  // 403 is the aggregators' anti-bot block (the failure this module exists to
  // survive), so it must take the short retry window, not the 24h stable one.
  assert.match(res.headers.get("cache-control")!, /max-age=600/);
});

test("allowlisted host, genuine 404 from an aggregator -> stable 24h negative cache", async () => {
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: { get: async () => null, put: async () => {} },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => new Response("", { status: 404 }),
  });
  assert.equal(res.status, 404);
  // A clean 404 is a real "no icon" — it keeps the long stable window.
  assert.match(res.headers.get("cache-control")!, /max-age=86400/);
});

test("aborts a hung upstream fetch via the timeout controller", async () => {
  vi.useFakeTimers();
  try {
    const env = {
      METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
      iconCache: { get: async () => null, put: async () => {} },
    };
    let aborts = 0;
    const fetchImpl = (_src: unknown, init: Row) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          aborts += 1;
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    const url = new URL(
      "https://api.metagraph.sh/api/v1/icon?host=example.com",
    );
    const orig = globalThis.fetch;
    globalThis.fetch = fetchImpl as unknown as typeof fetch;
    let pending;
    try {
      pending = handleIconProxy(new Request(url), env as unknown as Env, url);
      // Every favicon source hangs; advance past each FETCH_TIMEOUT_MS window so the
      // handler aborts each in turn and exhausts the list (loop covers all sources +
      // margin, robust to the source count changing).
      for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(3000);
      const res = await pending;
      assert.equal(res.status, 404);
      assert.equal(aborts >= 1, true); // controller.abort() fired
    } finally {
      globalThis.fetch = orig;
    }
  } finally {
    vi.useRealTimers();
  }
});

// #11020. The negative cache used to be a `Cache-Control` header and nothing
// else — per-colo, per-client state — so a subject that will never resolve
// re-ran the whole aggregator fan-out in every colo, forever. Four such
// subjects were 55% of the entire Worker error channel over one 3-day window.
//
// The property under test is that a SECOND request does no upstream work.
// Asserting only "returns 404" would pass on the old behaviour too.
test("a stable negative is recorded server-side and skips the fan-out next time", async () => {
  const store = new Map<string, { body: Uint8Array; opts: Row }>();
  let upstreamCalls = 0;
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async (k: string) => {
        const hit = store.get(k);
        return hit
          ? {
              body: { cancel: async () => {} },
              customMetadata: hit.opts.customMetadata,
              httpMetadata: {},
            }
          : null;
      },
      put: async (k: string, body: Uint8Array, opts: Row = {}) =>
        void store.set(k, { body, opts }),
    },
  };
  // Every source gives a clean 404 -> a stable "no".
  const fetchImpl = async () => {
    upstreamCalls += 1;
    return new Response("nope", { status: 404 });
  };

  const first = await call("?host=example.com", { env, fetchImpl });
  assert.equal(first.status, 404);
  const afterFirst = upstreamCalls;
  assert.ok(afterFirst > 0, "the first request must actually try upstream");

  const stored = [...store.values()][0];
  assert.equal(stored.body.byteLength, 0, "a tombstone carries no image bytes");
  assert.equal(stored.opts.customMetadata?.negative, "stable");

  const second = await call("?host=example.com", { env, fetchImpl });
  assert.equal(second.status, 404);
  // THE assertion: the second request cost nothing upstream.
  assert.equal(upstreamCalls, afterFirst);
  assert.match(second.headers.get("cache-control") ?? "", /max-age=86400/);
});

test("a transient failure is recorded as transient, and expires on its own window", async () => {
  const store = new Map<string, { body: Uint8Array; opts: Row }>();
  let upstreamCalls = 0;
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async (k: string) => {
        const hit = store.get(k);
        return hit
          ? {
              body: { cancel: async () => {} },
              customMetadata: hit.opts.customMetadata,
              httpMetadata: {},
            }
          : null;
      },
      put: async (k: string, body: Uint8Array, opts: Row = {}) =>
        void store.set(k, { body, opts }),
    },
  };
  // A 403 is the anti-bot block these aggregators return, and the module
  // already treats it as retry-soon rather than a stable "no".
  const fetchImpl = async () => {
    upstreamCalls += 1;
    return new Response("blocked", { status: 403 });
  };

  await call("?host=example.com", {
    env,
    fetchImpl,
    options: { now: 1_000_000 },
  });
  assert.equal(
    [...store.values()][0].opts.customMetadata?.negative,
    "transient",
  );
  const afterFirst = upstreamCalls;

  // Inside the 10m window: suppressed.
  await call("?host=example.com", {
    env,
    fetchImpl,
    options: { now: 1_000_000 + 60_000 },
  });
  assert.equal(upstreamCalls, afterFirst, "still inside the transient window");

  // Past it: re-resolved, which is the entire point of the shorter window --
  // a 403 that has cleared must not be blackholed for 24h.
  await call("?host=example.com", {
    env,
    fetchImpl,
    options: { now: 1_000_000 + 700_000 },
  });
  assert.ok(
    upstreamCalls > afterFirst,
    "an expired transient tombstone must re-resolve",
  );
});

test("a tombstone write that throws still returns the 404", async () => {
  // Best-effort, exactly like the positive put above it: failing to CACHE a
  // negative must never turn a 404 into a 500.
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async () => null,
      put: async () => {
        throw new Error("D1 unavailable");
      },
    },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => new Response("nope", { status: 404 }),
  });
  assert.equal(res.status, 404);
});

test("a tombstone with no usable timestamp is treated as expired", async () => {
  // Fail OPEN, not closed. A record we cannot date is a record we cannot trust
  // to still be valid, and blackholing a subject forever on a malformed stamp
  // is strictly worse than re-resolving it once.
  let upstreamCalls = 0;
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async () => ({
        body: { cancel: async () => {} },
        customMetadata: { negative: "stable", negative_at: "not-a-number" },
        httpMetadata: {},
      }),
      put: async () => {},
    },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response("nope", { status: 404 });
    },
  });
  assert.equal(res.status, 404);
  assert.ok(upstreamCalls > 0, "an undateable tombstone must re-resolve");
});

test("no cache database still resolves and 404s", async () => {
  const res = await call("?host=example.com", {
    env: { METAGRAPH_ICON_ALLOWED_HOSTS: "example.com" },
    fetchImpl: async () => new Response("nope", { status: 404 }),
  });
  assert.equal(res.status, 404);
});

test("successful icons remain available when D1 is absent or rejects writes", async () => {
  for (const missing of [true, false]) {
    let writes = 0;
    const env = {
      METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
      iconCache: missing
        ? undefined
        : {
            get: async () => null,
            put: async () => {
              writes++;
              throw new Error("D1 unavailable");
            },
          },
    };
    const response = await call("?host=example.com", {
      env,
      fetchImpl: async () =>
        new Response(PNG, { headers: { "content-type": "image/png" } }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.arrayBuffer(), PNG);
    assert.equal(response.headers.get("etag"), '"icon-example.com-64"');
    assert.equal(response.headers.get("x-icon-cache"), "miss");
    assert.equal(writes, missing ? 0 : 1);
  }
});

test("a tombstone with NO timestamp field is treated as expired too", async () => {
  // Distinct branch from the malformed case above: `negative_at` absent
  // entirely, which falls to the `?? 0` default. Same fail-open outcome, and
  // worth its own case because it is the shape an older tombstone written
  // before this field existed would have.
  let upstreamCalls = 0;
  const env = {
    METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
    iconCache: {
      get: async () => ({
        body: { cancel: async () => {} },
        customMetadata: { negative: "stable" },
        httpMetadata: {},
      }),
      put: async () => {},
    },
  };
  const res = await call("?host=example.com", {
    env,
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response("nope", { status: 404 });
    },
  });
  assert.equal(res.status, 404);
  assert.ok(upstreamCalls > 0, "an undated tombstone must re-resolve");
});

test("the durable icon cache never reads or writes R2, including corrupt-cache recovery", async () => {
  for (const corrupt of [false, true]) {
    let fetches = 0;
    let writes = 0;
    const env = {
      METAGRAPH_ICON_ALLOWED_HOSTS: "example.com",
      GENERATED_ARTIFACT_STORE: generatedArtifactStoreFrom({
        get: async () => ({
          json: async () => ({
            data: corrupt ? "%" : Buffer.from(PNG).toString("base64"),
            httpMetadata: { contentType: "image/png" },
          }),
        }),
        put: async () => {
          writes++;
        },
      }),
      METAGRAPH_ARCHIVE: {
        get: () => assert.fail("R2 cache read"),
        put: () => assert.fail("R2 cache write"),
      },
    };
    const response = await call("?host=example.com", {
      env,
      fetchImpl: async () => {
        fetches++;
        return new Response(PNG, { headers: { "content-type": "image/png" } });
      },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.arrayBuffer(), PNG);
    assert.equal(fetches, corrupt ? 1 : 0);
    assert.equal(writes, corrupt ? 1 : 0);
  }
});
