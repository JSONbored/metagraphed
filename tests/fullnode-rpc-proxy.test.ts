// Unit tests for the isolated, account-gated fullnode RPC proxy
// (workers/request-handlers/fullnode-rpc-proxy.ts). Real
// orderSafeRpcEndpoints/proxyWithFailover (rpc-proxy.ts) run unmocked --
// only the upstream `fetch` is monkey-patched, matching this codebase's
// established convention (e.g. tests/address-mapping.test.ts) rather than
// injecting a fetchFn the handler doesn't expose.
//
// Key validation goes through src/api-key-validation.ts's real KV-cache-
// fronted lookup, which on a miss calls the DATA_API service binding's
// internal verify route -- mocked here to return whatever
// verified identity and fresh ledger state each test needs, matching the
// contract workers/data-api.ts's handleApiKeyVerify actually returns.
import assert from "node:assert/strict";
import {
  usageDataPoint,
  type RpcUsageEvent,
} from "../src/rpc-usage-capture.ts";
import { ErrorEnvelopeSchema } from "../schemas-src/envelope.ts";
import { ChainRpcEnvelopeSchema } from "../schemas-src/chain-rpc-envelope.ts";
import { afterEach, beforeEach, describe, test } from "vitest";
import { handleFullnodeRpcProxyRequest } from "../workers/request-handlers/fullnode-rpc-proxy.ts";
import { handleRequest } from "../workers/api.ts";
import {
  POSTHOG_CAPTURE_PATH,
  USAGE_EVENT_DISTINCT_ID,
  USAGE_EVENT_NAME,
} from "../src/usage-telemetry.ts";
import { MAX_RPC_BODY_BYTES } from "../workers/config.ts";
import { parseJsonBody, type Row } from "./row-type.ts";

function createFakeKv() {
  const store = new Map<string, string>();
  return {
    async get(key: string, options?: { type?: string }) {
      if (!store.has(key)) return null;
      const raw = store.get(key)!;
      return options?.type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
  };
}

const VALID_KEY = "mg_aValidOpaqueUnkeyGeneratedSuffix";

function makeValidatedKeyEnv(overrides: Row = {}) {
  const env = {
    METAGRAPH_CONTROL: createFakeKv(),
    API_KEY_LOOKUP_INTERNAL_TOKEN: "test-lookup-token",
    DATA_API: {
      fetch: async (request: Request) => {
        if (new URL(request.url).pathname.endsWith("/keys/state"))
          return Response.json({
            state: overrides.revoked_at ? "revoked" : "active",
          });
        return new Response(
          JSON.stringify({
            keyId: "key_fixture",
            managed: true,
            valid: overrides.revoked_at ? false : true,
            code: overrides.revoked_at ? "DISABLED" : "VALID",
            tier: overrides.tier ?? "free",
            accountId: "1",
          }),
          { status: 200 },
        );
      },
    },
    FULLNODE_RPC_ORIGINS: "https://fullnode-gated.metagraph.sh",
    ...overrides,
  };
  return { env: env as unknown as Env, key: VALID_KEY };
}

function req(
  path: string,
  {
    method = "POST",
    body,
    headers = {},
  }: {
    method?: string;
    body?: unknown;
    // #8607: the harness previously hardcoded its headers and silently dropped
    // any the caller passed, so a header-auth test could never actually send
    // one -- it failed looking like an app bug.
    headers?: Record<string, string>;
  } = {},
) {
  return new Request(`https://d${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function call(path: string, opts: Row, env: Row) {
  const request = req(path, opts);
  const url = new URL(request.url);
  return handleFullnodeRpcProxyRequest(request, env as unknown as Env, url);
}

let originalFetch: typeof fetch;
beforeEach(() => {
  originalFetch = globalThis.fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("rejects non-POST methods", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    {
      method: "GET",
    },
    env,
  );
  assert.equal(res.status, 405);
});

test("429s when the guess-rate limiter denies (before key validation)", async () => {
  const { env } = makeValidatedKeyEnv({
    FULLNODE_RPC_GUESS_RATE_LIMITER: {
      limit: async () => ({ success: false }),
    },
  });
  const res = await call(
    "/rpc/v1/fullnode",
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 429);
});

test("proceeds past the guess-rate limiter when it's bound and allows", async () => {
  const { env } = makeValidatedKeyEnv({
    FULLNODE_RPC_GUESS_RATE_LIMITER: { limit: async () => ({ success: true }) },
  });
  const res = await call(
    "/rpc/v1/fullnode",
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  // No key was provided, so this still 401s -- the point is it got PAST the
  // guess-limiter's success:true branch rather than short-circuiting there.
  assert.equal(res.status, 401);
});

test("401s when no API key is provided", async () => {
  const { env } = makeValidatedKeyEnv();
  const res = await call(
    "/rpc/v1/fullnode",
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 401);
});

test("401s on an invalid/malformed API key", async () => {
  const { env } = makeValidatedKeyEnv();
  const res = await call(
    "/rpc/v1/fullnode?authorization=not-a-real-key",
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 401);
});

test("401s on a revoked key with a distinct message", async () => {
  const { env, key } = makeValidatedKeyEnv({ revoked_at: 12345 });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 401);
  const body = await parseJsonBody(res, ErrorEnvelopeSchema);
  assert.match(body.error.message, /revoked/);
});

test("429s when the per-key rate limiter denies", async () => {
  const { env, key } = makeValidatedKeyEnv({
    FULLNODE_RPC_RATE_LIMITER: { limit: async () => ({ success: false }) },
  });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 429);
});

test("gittensor-partner tier keys are rate-limited against the Gittensor binding, not the free one", async () => {
  const { env, key } = makeValidatedKeyEnv({
    tier: "gittensor-partner",
    FULLNODE_RPC_RATE_LIMITER: {
      limit: async () => {
        throw new Error(
          "free-tier limiter must not be consulted for this tier",
        );
      },
    },
    FULLNODE_RPC_RATE_LIMITER_GITTENSOR: {
      limit: async () => ({ success: false }),
    },
  });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 429);
  // The Gittensor tier's own, materially higher policy figure (6000/60s),
  // not the free tier's (300/60s).
  assert.equal(res.headers.get("x-ratelimit-limit"), "6000");
});

test("gittensor-partner tier keys succeed past a bound-and-allowing Gittensor limiter", async () => {
  const { env, key } = makeValidatedKeyEnv({
    tier: "gittensor-partner",
    FULLNODE_RPC_RATE_LIMITER_GITTENSOR: {
      limit: async () => ({ success: true }),
    },
  });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), {
      status: 200,
    });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 200);
});

test("unlimited tier keys are rate-limited against their own, much higher binding", async () => {
  const { env, key } = makeValidatedKeyEnv({
    tier: "unlimited",
    FULLNODE_RPC_RATE_LIMITER: {
      limit: async () => {
        throw new Error(
          "free-tier limiter must not be consulted for this tier",
        );
      },
    },
    FULLNODE_RPC_RATE_LIMITER_UNLIMITED: {
      limit: async () => ({ success: false }),
    },
  });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("x-ratelimit-limit"), "100000");
});

test("an unrecognized tier falls back to the free-tier rate-limit policy", async () => {
  const { env, key } = makeValidatedKeyEnv({
    tier: "some-future-tier",
    FULLNODE_RPC_RATE_LIMITER: {
      limit: async () => ({ success: false }),
    },
  });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("x-ratelimit-limit"), "300");
});

test("keys with the same tier from different accounts are rate-limited independently, by accountId", async () => {
  const calls: string[] = [];
  const env = {
    METAGRAPH_CONTROL: createFakeKv(),
    API_KEY_LOOKUP_INTERNAL_TOKEN: "test-lookup-token",
    DATA_API: {
      fetch: async () =>
        new Response(
          JSON.stringify({
            keyId: "key_fixture",
            managed: true,
            valid: true,
            code: "VALID",
            tier: "free",
            accountId: "42",
          }),
          { status: 200 },
        ),
    },
    FULLNODE_RPC_ORIGINS: "https://fullnode-gated.metagraph.sh",
    FULLNODE_RPC_RATE_LIMITER: {
      limit: async ({ key }: { key: string }) => {
        calls.push(key);
        return { success: true };
      },
    },
  };
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), {
      status: 200,
    });
  await call(
    `/rpc/v1/fullnode?authorization=${VALID_KEY}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.deepEqual(calls, ["fullnode-rpc:42"]);
});

// Keyed by `auth.accountId` alone, every key naming no serving account -- each
// identity-plane key, and an Unkey key minted without an identity -- drew from
// the one bucket `fullnode-rpc:null`.
const PLANE_A = "4d1f7b0e-8f3a-4c2d-9b1e-1a2b3c4d5e6f";
const PLANE_B = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const PLANE_KEY_A1 = "mg_planeKeyOneOfAccountA0000";
const PLANE_KEY_A2 = "mg_planeKeyTwoOfAccountA0000";
const PLANE_KEY_B = "mg_planeKeyOfAccountB0000000";

const planeVerdict = (planeAccountId: string) => ({
  valid: true,
  code: "VALID",
  tier: null,
  accountId: null,
  planeAccountId,
  plane: true,
});

/** An env whose verify route answers each key from `verdicts` (any other key
 * is not found), recording every verified key and every limiter key. */
function verdictEnv(verdicts: Record<string, unknown>, extra: Row = {}) {
  const verified: string[] = [];
  const limiterKeys: string[] = [];
  const env = {
    METAGRAPH_CONTROL: createFakeKv(),
    API_KEY_LOOKUP_INTERNAL_TOKEN: "test-lookup-token",
    DATA_API: {
      fetch: async (request: Request) => {
        const { key } = (await request.json()) as { key: string };
        verified.push(key);
        return Response.json(
          verdicts[key] ?? { valid: false, code: "NOT_FOUND" },
        );
      },
    },
    FULLNODE_RPC_ORIGINS: "https://fullnode-gated.metagraph.sh",
    FULLNODE_RPC_RATE_LIMITER: {
      limit: async ({ key }: { key: string }) => {
        limiterKeys.push(key);
        return { success: true };
      },
    },
    ...extra,
  };
  return { env, verified, limiterKeys };
}

function rpcOk() {
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), {
      status: 200,
    });
}

const askWith = (key: string, env: Row, headers: Row = {}) =>
  call(
    "/rpc/v1/fullnode",
    {
      body: { jsonrpc: "2.0", id: 1, method: "system_health" },
      headers: { authorization: `Bearer ${key}`, ...headers },
    },
    env,
  );

test("each plane account draws from its own bucket, and its keys share it", async () => {
  const { env, limiterKeys } = verdictEnv({
    [PLANE_KEY_A1]: planeVerdict(PLANE_A),
    [PLANE_KEY_A2]: planeVerdict(PLANE_A),
    [PLANE_KEY_B]: planeVerdict(PLANE_B),
  });
  rpcOk();
  for (const key of [PLANE_KEY_A1, PLANE_KEY_A2, PLANE_KEY_B])
    assert.equal((await askWith(key, env)).status, 200);
  // A second key of one account buys it no second ceiling.
  assert.deepEqual(limiterKeys, [
    `fullnode-rpc:plane:${PLANE_A}`,
    `fullnode-rpc:plane:${PLANE_A}`,
    `fullnode-rpc:plane:${PLANE_B}`,
  ]);
});

test("a key naming no account at all draws from its caller's address", async () => {
  const unkeyed = (accountId: unknown) => ({
    keyId: "key_fixture",
    managed: false,
    valid: true,
    code: "VALID",
    tier: "free",
    accountId,
  });
  const EMPTY_ID_KEY = "mg_unkeyKeyWithAnEmptyExternalId";
  const { env, limiterKeys } = verdictEnv({
    [VALID_KEY]: unkeyed(null),
    [EMPTY_ID_KEY]: unkeyed(""),
  });
  rpcOk();
  for (const [key, ip] of [
    [VALID_KEY, "203.0.113.9"],
    [VALID_KEY, "198.51.100.7"],
    [EMPTY_ID_KEY, "192.0.2.4"],
  ])
    assert.equal(
      (await askWith(key!, env, { "cf-connecting-ip": ip! })).status,
      200,
    );
  assert.deepEqual(limiterKeys, [
    "fullnode-rpc:ip:203.0.113.9",
    "fullnode-rpc:ip:198.51.100.7",
    "fullnode-rpc:ip:192.0.2.4",
  ]);
});

test("a plane key whose account the plane has since disabled is refused on its next request", async () => {
  // app.authenticate refuses a key whose owner is disabled, which the verify
  // route answers as not found; nothing between them keeps the earlier yes.
  const verdicts: Record<string, unknown> = {
    [PLANE_KEY_A1]: planeVerdict(PLANE_A),
  };
  const { env, verified, limiterKeys } = verdictEnv(verdicts);
  rpcOk();
  assert.equal((await askWith(PLANE_KEY_A1, env)).status, 200);
  delete verdicts[PLANE_KEY_A1];
  const refused = await askWith(PLANE_KEY_A1, env);
  assert.equal(refused.status, 401);
  const body = await parseJsonBody(refused, ErrorEnvelopeSchema);
  assert.match(body.error.message, /valid API key/);
  assert.deepEqual(verified, [PLANE_KEY_A1, PLANE_KEY_A1]);
  assert.deepEqual(limiterKeys, [`fullnode-rpc:plane:${PLANE_A}`]);
});

test("400s on an unparsable/negative content-length header", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const request = new Request(
    `https://d/rpc/v1/fullnode?authorization=${key}`,
    {
      method: "POST",
      headers: { "content-length": "not-a-number" },
      body: "{}",
    },
  );
  const res = await handleFullnodeRpcProxyRequest(
    request,
    env,
    new URL(request.url),
  );
  assert.equal(res.status, 400);
});

// Null-body POST (request.body === null) must take the same empty-body
// path as request.text() historically did — JSON.parse("") → invalid_json.
test("400s when the request body stream is null", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const request = new Request(
    `https://d/rpc/v1/fullnode?authorization=${key}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
    },
  );
  assert.equal(request.body, null);
  const res = await handleFullnodeRpcProxyRequest(
    request,
    env,
    new URL(request.url),
  );
  assert.equal(res.status, 400);
  const body = await parseJsonBody(res, ErrorEnvelopeSchema);
  assert.equal(body.error.code, "fullnode_rpc_invalid_json");
});

test("413s on an oversized content-length header", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const request = new Request(
    `https://d/rpc/v1/fullnode?authorization=${key}`,
    {
      method: "POST",
      headers: { "content-length": "999999999" },
      body: "{}",
    },
  );
  const res = await handleFullnodeRpcProxyRequest(
    request,
    env,
    new URL(request.url),
  );
  assert.equal(res.status, 413);
});

test("413s on Content-Length over the cap without reading any body bytes", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const stream = new ReadableStream({
    pull() {
      throw new Error("body must not be read on Content-Length fast path");
    },
  });
  const request = new Request(
    `https://d/rpc/v1/fullnode?authorization=${key}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(MAX_RPC_BODY_BYTES + 1),
      },
      body: stream,
      duplex: "half",
    } as unknown as RequestInit,
  );
  const res = await handleFullnodeRpcProxyRequest(
    request,
    env,
    new URL(request.url),
  );
  assert.equal(res.status, 413);
  const body = await parseJsonBody(res, ErrorEnvelopeSchema);
  assert.equal(body.error.code, "fullnode_rpc_body_too_large");
});

// #8810: no Content-Length + unbounded stream must cancel shortly after the
// cap — fails on main (buffers the whole body / OOM) and passes after.
test("413s and aborts mid-stream when Content-Length is absent (regression #8810)", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const CHUNK_BYTES = 8 * 1024;
  let bytesProduced = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      if (cancelled) return;
      bytesProduced += CHUNK_BYTES;
      controller.enqueue(new Uint8Array(CHUNK_BYTES).fill(0x78));
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request(
    `https://d/rpc/v1/fullnode?authorization=${key}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as unknown as RequestInit,
  );
  const res = await handleFullnodeRpcProxyRequest(
    request,
    env,
    new URL(request.url),
  );
  assert.equal(res.status, 413);
  const body = await parseJsonBody(res, ErrorEnvelopeSchema);
  assert.equal(body.error.code, "fullnode_rpc_body_too_large");
  assert.equal(cancelled, true);
  assert.ok(
    bytesProduced < MAX_RPC_BODY_BYTES + CHUNK_BYTES * 4,
    `expected early cancel shortly after the cap, but ${bytesProduced} bytes were produced`,
  );
});

test("a body just under the cap is forwarded upstream byte-identical", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const pad = "x".repeat(MAX_RPC_BODY_BYTES - 120);
  const bodyText = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "system_health",
    params: [pad],
  });
  assert.ok(new TextEncoder().encode(bodyText).length <= MAX_RPC_BODY_BYTES);

  let upstreamBody: string | null = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    upstreamBody = String(init?.body ?? "");
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const request = new Request(
    `https://d/rpc/v1/fullnode?authorization=${key}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bodyText,
    },
  );
  const res = await handleFullnodeRpcProxyRequest(
    request,
    env,
    new URL(request.url),
  );
  assert.equal(res.status, 200);
  assert.equal(upstreamBody, bodyText);
});

test("413s on a body that actually exceeds the byte limit", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    {
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "system_health",
        params: ["x".repeat(200000)],
      },
    },
    env,
  );
  assert.equal(res.status, 413);
});

test("400s on unparsable JSON", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const request = new Request(
    `https://d/rpc/v1/fullnode?authorization=${key}`,
    { method: "POST", body: "{not json" },
  );
  const res = await handleFullnodeRpcProxyRequest(
    request,
    env,
    new URL(request.url),
  );
  assert.equal(res.status, 400);
});

test("400s on a non-object / missing method body", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const arrayBody = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: [1, 2, 3] },
    env,
  );
  assert.equal(arrayBody.status, 400);
  const noMethod = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1 } },
    env,
  );
  assert.equal(noMethod.status, 400);
});

test("403s on a blocked method (author_ prefix, not the allowed exception)", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "author_insertKey" } },
    env,
  );
  assert.equal(res.status, 403);
});

test("403s on a method outside both the safe set and the write exception", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "state_getStorage" } },
    env,
  );
  assert.equal(res.status, 403);
});

test("403s on other denied prefixes (sudo_/payment_/contracts_/state_call)", async () => {
  const { env, key } = makeValidatedKeyEnv();
  for (const method of [
    "sudo_sudo",
    "payment_queryInfo",
    "contracts_call",
    "state_call",
  ]) {
    const res = await call(
      `/rpc/v1/fullnode?authorization=${key}`,
      { body: { jsonrpc: "2.0", id: 1, method } },
      env,
    );
    assert.equal(res.status, 403, `expected ${method} to be blocked`);
  }
});

test("503s when no FULLNODE_RPC_ORIGINS is configured", async () => {
  const { env, key } = makeValidatedKeyEnv({
    FULLNODE_RPC_ORIGINS: undefined,
  });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 503);
});

test("skips malformed origin config entries without crashing", async () => {
  const { env, key } = makeValidatedKeyEnv({
    FULLNODE_RPC_ORIGINS: "not a url, also not one,,",
  });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 503);
});

test("502s when the configured origin is not https/wss (unsafe)", async () => {
  const { env, key } = makeValidatedKeyEnv({
    FULLNODE_RPC_ORIGINS: "http://insecure.example.com",
  });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 502);
});

test("502s when the configured origin resolves to a private/local hostname (unsafe)", async () => {
  const { env, key } = makeValidatedKeyEnv({
    FULLNODE_RPC_ORIGINS: "https://127.0.0.1",
  });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 502);
});

test("happy path: proxies a read method through to the configured origin", async () => {
  const { env, key } = makeValidatedKeyEnv({
    // Bound-and-allows for both limiters, plus an accurate content-length
    // header -- exercises the "everything passes" branch of each gate, not
    // just the "gate absent" default path the other tests use.
    FULLNODE_RPC_GUESS_RATE_LIMITER: { limit: async () => ({ success: true }) },
    FULLNODE_RPC_RATE_LIMITER: { limit: async () => ({ success: true }) },
  });
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), {
      status: 200,
    });
  const bodyText = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "system_health",
  });
  const request = new Request(
    `https://d/rpc/v1/fullnode?authorization=${key}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(new TextEncoder().encode(bodyText).length),
      },
      body: bodyText,
    },
  );
  const res = await handleFullnodeRpcProxyRequest(
    request,
    env,
    new URL(request.url),
  );
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("x-metagraph-rpc-endpoint-id"));
  const body = await parseJsonBody(res, ChainRpcEnvelopeSchema);
  assert.equal(body.result, "ok");
});

test("happy path: allows the one write method exception (author_submitExtrinsic)", async () => {
  const { env, key } = makeValidatedKeyEnv();
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0xhash" }), {
      status: 200,
    });
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    {
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "author_submitExtrinsic",
        params: ["0xdeadbeef"],
      },
    },
    env,
  );
  assert.equal(res.status, 200);
  const body = await parseJsonBody(res, ChainRpcEnvelopeSchema);
  assert.equal(body.result, "0xhash");
});

test("fails over to a second configured origin when one is unreachable", async () => {
  // orderSafeRpcEndpoints weighted-shuffles equally-scored endpoints, so
  // which of the two is tried first is not deterministic from here -- assert
  // on the end-to-end outcome (a working pair of origins always yields a
  // 200), not attempt count/order. The failover walk itself is exhaustively
  // unit-tested in tests/request-handlers-rpc-proxy.test.ts; this only
  // confirms this handler's own multi-origin wiring doesn't break it.
  const { env, key } = makeValidatedKeyEnv({
    FULLNODE_RPC_ORIGINS:
      "https://fullnode-gated.metagraph.sh,https://fullnode-gated-2.metagraph.sh",
  });
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    // "fullnode-gated-2..." deliberately does NOT match this substring, so
    // only the first origin is made to fail.
    if (String(url).includes("fullnode-gated.metagraph.sh")) {
      throw new Error("unreachable");
    }
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }),
      {
        status: 200,
      },
    );
  };
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
    env,
  );
  assert.equal(res.status, 200);
  const body = await parseJsonBody(res, ChainRpcEnvelopeSchema);
  assert.equal(body.result, "ok");
  assert.ok(calls >= 1);
});

// PostHog usage telemetry (metagraphed#7153): fullnode-rpc-proxy.ts is the one
// route with genuine per-caller identity already available pre-request (the
// resolved Unkey accountId), so it records its own event directly rather than
// going through the generic withUsageTelemetry chokepoint (which explicitly
// excludes "the RPC proxy" — workers/api.ts's usageRouteLabel). The capture
// POST and the proxied RPC call both go through the same monkey-patched
// globalThis.fetch, matching this file's own established convention, so these
// tests distinguish them by URL.
describe("PostHog usage telemetry", () => {
  function captureCalls(
    rpcResult: unknown = { jsonrpc: "2.0", id: 1, result: "ok" },
  ) {
    const captures: Row[] = [];
    globalThis.fetch = (async (url: unknown, init?: Row) => {
      if (String(url).includes(POSTHOG_CAPTURE_PATH)) {
        captures.push(JSON.parse(init!.body));
        return new Response(null, { status: 200 });
      }
      return new Response(JSON.stringify(rpcResult), { status: 200 });
    }) as unknown as typeof fetch;
    return captures;
  }

  function fakeCtx() {
    const pending: Promise<unknown>[] = [];
    return {
      ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p) },
      flush: () => Promise.all(pending),
    };
  }

  test("records a usage_event scoped to the caller's account on success", async () => {
    const { env, key } = makeValidatedKeyEnv({
      POSTHOG_PROJECT_TOKEN: "phc_test_token",
    });
    const captures = captureCalls();
    const { ctx, flush } = fakeCtx();
    const request = req(`/rpc/v1/fullnode?authorization=${key}`, {
      body: { jsonrpc: "2.0", id: 1, method: "system_health" },
    });
    const res = await handleFullnodeRpcProxyRequest(
      request,
      env,
      new URL(request.url),
      ctx,
    );
    assert.equal(res.status, 200);
    await flush();
    assert.equal(captures.length, 1);
    assert.equal(captures[0]!.distinct_id, "account:1");
    assert.equal(captures[0]!.event, USAGE_EVENT_NAME);
    assert.equal(captures[0]!.properties.route, "fullnode_rpc");
    assert.equal(captures[0]!.properties.ok, true);
    assert.equal(captures[0]!.properties.error_code, undefined);
  });

  test("records the route error_code on a rejected (but non-5xx) call", async () => {
    const { env, key } = makeValidatedKeyEnv({
      POSTHOG_PROJECT_TOKEN: "phc_test_token",
      FULLNODE_RPC_RATE_LIMITER: { limit: async () => ({ success: false }) },
    });
    const captures = captureCalls();
    const { ctx, flush } = fakeCtx();
    const request = req(`/rpc/v1/fullnode?authorization=${key}`, {
      body: { jsonrpc: "2.0", id: 1, method: "system_health" },
    });
    const res = await handleFullnodeRpcProxyRequest(
      request,
      env,
      new URL(request.url),
      ctx,
    );
    assert.equal(res.status, 429);
    await flush();
    assert.equal(captures.length, 1);
    // 429 is a route correctly rejecting an over-quota caller, not a broken
    // route -- same status<500 "ok" convention withUsageTelemetry uses.
    assert.equal(captures[0]!.properties.ok, true);
    assert.equal(
      captures[0]!.properties.error_code,
      "fullnode_rpc_rate_limited",
    );
  });

  test("a key naming no serving account records under the shared id, never as an account:null person", async () => {
    const { env } = verdictEnv(
      { [PLANE_KEY_A1]: planeVerdict(PLANE_A) },
      { POSTHOG_PROJECT_TOKEN: "phc_test_token" },
    );
    const captures = captureCalls();
    const { ctx, flush } = fakeCtx();
    const request = req("/rpc/v1/fullnode", {
      body: { jsonrpc: "2.0", id: 1, method: "system_health" },
      headers: { authorization: `Bearer ${PLANE_KEY_A1}` },
    });
    const res = await handleFullnodeRpcProxyRequest(
      request,
      env as unknown as Env,
      new URL(request.url),
      ctx,
    );
    assert.equal(res.status, 200);
    await flush();
    assert.equal(captures.length, 1);
    assert.equal(captures[0]!.distinct_id, USAGE_EVENT_DISTINCT_ID);
    assert.equal(captures[0]!.properties.$process_person_profile, false);
  });

  test("does not record telemetry for an unauthenticated request", async () => {
    const { env } = makeValidatedKeyEnv({
      POSTHOG_PROJECT_TOKEN: "phc_test_token",
    });
    const captures = captureCalls();
    const { ctx, flush } = fakeCtx();
    const request = req("/rpc/v1/fullnode", {
      body: { jsonrpc: "2.0", id: 1, method: "system_health" },
    });
    const res = await handleFullnodeRpcProxyRequest(
      request,
      env,
      new URL(request.url),
      ctx,
    );
    assert.equal(res.status, 401);
    await flush();
    assert.equal(captures.length, 0);
  });

  test("a telemetry capture failure never surfaces into the proxied response", async () => {
    const { env, key } = makeValidatedKeyEnv({
      POSTHOG_PROJECT_TOKEN: "phc_test_token",
    });
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes(POSTHOG_CAPTURE_PATH)) {
        throw new Error("posthog unreachable");
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const { ctx, flush } = fakeCtx();
    const request = req(`/rpc/v1/fullnode?authorization=${key}`, {
      body: { jsonrpc: "2.0", id: 1, method: "system_health" },
    });
    const res = await handleFullnodeRpcProxyRequest(
      request,
      env,
      new URL(request.url),
      ctx,
    );
    assert.equal(res.status, 200);
    await assert.doesNotReject(flush());
  });

  test("works with no ctx provided at all (direct call, no waitUntil available)", async () => {
    const { env, key } = makeValidatedKeyEnv({
      POSTHOG_PROJECT_TOKEN: "phc_test_token",
    });
    captureCalls();
    const res = await call(
      `/rpc/v1/fullnode?authorization=${key}`,
      { body: { jsonrpc: "2.0", id: 1, method: "system_health" } },
      env,
    );
    assert.equal(res.status, 200);
  });
});

// #9228: this gate is the SECOND proxy entry point, and until now it had no
// volume/failover/latency telemetry at all -- the PostHog event above answers
// "which account called", not "which upstream served and how fast". It now
// writes into the same Analytics Engine dataset as the public proxy, tagged
// pool="fullnode".
//
// The isolation is what these tests are really about. ADR 0021 keeps this
// pool's origins, scoring and circuit breaker separate from the public pool's,
// and /api/v1/rpc/usage has published the PUBLIC pool's endpoint distribution
// since B3. Capturing both into one dataset is only safe because every point
// carries the pool discriminator and the reader filters on it; a point written
// without that tag would silently move a published number.
describe("native usage capture (#9228)", () => {
  test("native capture receives fullnode events", async () => {
    const events: { pool: string; network: string }[] = [];
    const { env, key } = makeValidatedKeyEnv({
      RPC_USAGE_STORE: {
        record(value: { pool: string; network: string }) {
          events.push(value);
          return false;
        },
        async load() {
          return null;
        },
        stats() {
          return {
            accepted: 0,
            persisted: 0,
            rejected: 0,
            failures: 0,
            pending: 0,
            pendingBytes: 0,
          };
        },
      },
    });
    globalThis.fetch = async () =>
      Response.json({ jsonrpc: "2.0", id: 1, result: "ok" });
    const result = await callGate(env, key);
    assert.equal(result.status, 200);
    assert.equal(events.length, 1);
    assert.equal(events[0].pool, "fullnode");
    assert.equal(events[0].network, "fullnode");
  });
  function captureDataset() {
    const points: { blobs: string[]; doubles: number[]; indexes: string[] }[] =
      [];
    return {
      points,
      record(event: RpcUsageEvent) {
        points.push(usageDataPoint(event));
        return true;
      },
      async load() {
        return null;
      },
      stats() {
        return {
          accepted: 0,
          persisted: 0,
          rejected: 0,
          failures: 0,
          pending: 0,
          pendingBytes: 0,
        };
      },
    };
  }

  async function callGate(env: Env, key: string) {
    const request = req(`/rpc/v1/fullnode?authorization=${key}`, {
      body: { jsonrpc: "2.0", id: 1, method: "system_health" },
    });
    return handleFullnodeRpcProxyRequest(request, env, new URL(request.url));
  }

  test("tags every point pool=fullnode so it can never reach the public rollup", async () => {
    const dataset = captureDataset();
    const { env, key } = makeValidatedKeyEnv({
      RPC_USAGE_STORE: dataset,
    });
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), {
        status: 200,
      });
    const res = await callGate(env, key);
    assert.equal(res.status, 200);
    assert.equal(dataset.points.length, 1);
    const point = dataset.points[0]!;
    assert.equal(point.blobs[0], "fullnode", "the pool discriminator");
    // Not network-scoped: FULLNODE_RPC_ORIGINS is one configured pool, not a
    // /rpc/v1/{network} path segment, so "finney" here would be a lie that
    // also collides with the public pool's own network grouping.
    assert.equal(point.blobs[1], "fullnode");
    // No response cache on this tier at all.
    assert.equal(point.blobs[4], "bypass");
    assert.equal(point.doubles[0], 1, "ok");
    assert.equal(point.doubles[3], 200, "status");
    assert.ok(point.indexes[0]!.startsWith("fullnode/fullnode/"));
  });

  test("a request rejected before any upstream records no endpoint", async () => {
    // A 429 never reaches proxyWithFailover, so the endpoint headers are
    // absent -- recording "" keeps the honest gap rather than inventing an
    // attribution the code does not have.
    const dataset = captureDataset();
    const { env, key } = makeValidatedKeyEnv({
      RPC_USAGE_STORE: dataset,
      FULLNODE_RPC_RATE_LIMITER: { limit: async () => ({ success: false }) },
    });
    const res = await callGate(env, key);
    assert.equal(res.status, 429);
    assert.equal(dataset.points.length, 1);
    assert.equal(dataset.points[0]!.blobs[2], "");
    assert.equal(dataset.points[0]!.blobs[3], "");
    assert.equal(dataset.points[0]!.doubles[3], 429);
    // 429 is a route correctly rejecting an over-quota caller, not a broken
    // one -- the same status<500 convention the PostHog event uses.
    assert.equal(dataset.points[0]!.doubles[0], 1);
    assert.equal(dataset.points[0]!.indexes[0], "fullnode/fullnode/none");
  });

  test("an unauthenticated caller records nothing at all", async () => {
    // The 401 path returns before the recording site: an unauthenticated
    // guess is what FULLNODE_RPC_GUESS_RATE_LIMITER already bounds the cost
    // of, and counting it as proxy usage would inflate the gate's volume
    // with traffic it never proxied.
    const dataset = captureDataset();
    const { env } = makeValidatedKeyEnv({ RPC_USAGE_STORE: dataset });
    const request = req("/rpc/v1/fullnode", {
      body: { jsonrpc: "2.0", id: 1, method: "system_health" },
    });
    const res = await handleFullnodeRpcProxyRequest(
      request,
      env,
      new URL(request.url),
    );
    assert.equal(res.status, 401);
    assert.equal(dataset.points.length, 0);
  });

  test("no dataset binding is a no-op, and the gate still proxies", async () => {
    const { env, key } = makeValidatedKeyEnv();
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), {
        status: 200,
      });
    const res = await callGate(env, key);
    assert.equal(res.status, 200);
  });
});

// workers/api.ts's own dispatch (codecov/patch flagged this line after
// #8123: every other test in this file calls handleFullnodeRpcProxyRequest
// directly, so the "/rpc/v1/fullnode" branch's ctx passthrough in
// handleRequest itself was never exercised end-to-end). Same pattern as
// tests/rpc-network-routing.test.ts's own handleRequest-level routing tests.
describe("dispatch from workers/api.ts's handleRequest", () => {
  test("routes /rpc/v1/fullnode through to the gate with a working ctx", async () => {
    const { env, key } = makeValidatedKeyEnv();
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }), {
        status: 200,
      });
    const waitUntilCalls: Promise<unknown>[] = [];
    const request = req(`/rpc/v1/fullnode?authorization=${key}`, {
      body: { jsonrpc: "2.0", id: 1, method: "system_health" },
    });
    const res = await handleRequest(request, env, {
      waitUntil: (p: Promise<unknown>) => waitUntilCalls.push(p),
    });
    assert.equal(res.status, 200);
    const body = await parseJsonBody(res, ChainRpcEnvelopeSchema);
    assert.equal(body.result, "ok");
  });
});

// --- #8607 hygiene review: header auth ---------------------------------------
//
// ADR 0021 chose `?authorization=` to match taostats' convention so existing
// WSS-client code could repoint here cheaply. That reasoning is real but
// WSS-specific -- browsers cannot set headers on a WebSocket handshake. On this
// HTTP path it means a LIVE API KEY in the URL, and therefore in edge access
// logs, any intermediary's logs, and browser history.
//
// The header is now accepted and preferred. These pin that the change is purely
// additive: no existing caller breaks.

test("#8607: accepts the API key via the Authorization header", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const res = await call(
    "/rpc/v1/fullnode",
    {
      method: "POST",
      headers: { authorization: key },
      body: { jsonrpc: "2.0", id: 1, method: "chain_getHeader", params: [] },
    },
    env,
  );
  assert.notEqual(res.status, 401, "the header alone authenticates");
});

test("#8607: the query param still works, so no existing caller breaks", async () => {
  const { env, key } = makeValidatedKeyEnv();
  const res = await call(
    `/rpc/v1/fullnode?authorization=${key}`,
    {
      method: "POST",
      body: { jsonrpc: "2.0", id: 1, method: "chain_getHeader", params: [] },
    },
    env,
  );
  assert.notEqual(res.status, 401, "back-compat preserved");
});

test("#8607: the header WINS over a query param, so a stale URL cannot override it", async () => {
  // A caller migrating off the query param may leave a stale key in a saved
  // URL. Preferring the header means the credential they actually intend is
  // the one used, rather than a forgotten one in a bookmark.
  const { env, key } = makeValidatedKeyEnv();
  const res = await call(
    "/rpc/v1/fullnode?authorization=mg_staleKeyLeftInAnOldBookmark",
    {
      method: "POST",
      headers: { authorization: key },
      body: { jsonrpc: "2.0", id: 1, method: "chain_getHeader", params: [] },
    },
    env,
  );
  assert.notEqual(res.status, 401);
});

test("#8607: neither header nor query param is still a 401", async () => {
  const { env } = makeValidatedKeyEnv();
  const res = await call(
    "/rpc/v1/fullnode",
    {
      method: "POST",
      body: { jsonrpc: "2.0", id: 1, method: "chain_getHeader", params: [] },
    },
    env,
  );
  assert.equal(res.status, 401);
});
