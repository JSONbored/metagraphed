// Unit tests for wallet-signature login + self-serve fullnode/freemium API
// keys (workers/data-api.ts's handleWallet*/handleAccountKeys*/
// handleApiKeyVerify/handleAccountTierPromote functions, reworked onto Unkey
// 2026-07-19). A dedicated test file (not folded into the already
// 7500+-line tests/data-api.test.ts), mirroring
// tests/alert-triggers-route.test.ts's shape: its OWN per-test queue over the
// shared `pg` double (tests/user-state-store-queue.ts) -- every route in this file
// runs on ACCOUNT_STATE_TABLES, and Neon is the only store behind them. Unkey's
// own HTTP calls (src/unkey-client.ts) are stubbed via global fetch, same
// per-test-queue shape as the store double.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import {
  getPublicKey,
  secretFromSeed,
  sign as sr25519Sign,
} from "@scure/sr25519";
import { encodeAccountId32 } from "../src/ss58.ts";
import { createSessionToken } from "../src/wallet-auth.ts";
import { createNativeAccountState } from "../src/native-account-state.ts";
import {
  PlaneDenied,
  PlaneKeyLimit,
  type IdentityPlane,
  type PlaneSessionOutcome,
} from "../src/identity-plane.ts";
import { NO_NATIVE_WRITERS, pgMockEnv } from "./helpers/pg-mock.ts";
import { wireQueuedPg } from "./user-state-store-queue.ts";
import type { Row } from "./row-type.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import type { DataApiWorkerEnv } from "../workers/types.ts";

// The store is Postgres, reached through `new Client(...)` inside
// src/pg-sql.ts, and this suite calls `worker.fetch(request, env, ctx)` -- so
// there is nothing to inject and the module IS the seam. The `vi.hoisted`
// wrapper is not optional: `vi.mock` is hoisted above every import, so a
// factory closing over a plain `const` reads it before initialisation.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

const mockQueue = { current: [] as Row[][] };
const sqlCalls = [] as Array<{ text: string; values: unknown[] }>;
const failNextQuery = { error: null as Error | null };
wireQueuedPg(pg.control, { mockQueue, sqlCalls, failNextQuery });

const { default: worker } = await import("../workers/data-api.ts");

function createFakeKv() {
  const store = new Map();
  return {
    async get(key: string) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key: string, value: unknown) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
}

const SESSION_SECRET = "test-wallet-session-secret";
const UNKEY_ROOT_KEY = "unkey_testRootKey0123456789";
const UNKEY_API_ID = "api_test123";

function baseEnv(overrides: Record<string, unknown> = {}): DataApiWorkerEnv {
  return dataApiEnv({
    ...pgMockEnv(),
    METAGRAPH_CONTROL: createFakeKv(),
    WALLET_SESSION_SECRET: SESSION_SECRET,
    UNKEY_ROOT_KEY,
    UNKEY_API_ID,
    ...overrides,
  });
}

function makeTestWallet(seedByte: number) {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => (i + seedByte) % 256);
  const secretKey = secretFromSeed(seed);
  const publicKey = getPublicKey(secretKey);
  return { secretKey, publicKey, ss58: encodeAccountId32(publicKey)! };
}

function bytesToHex(bytes: Uint8Array) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Stubs global fetch to serve Unkey v2 responses by path, in call order --
// each entry is either a plain data object (200 { data: ... }) or
// { status, data } for a non-200/custom-shaped response.
function stubUnkeyFetch(responsesByCall: Row[]) {
  let call = 0;
  vi.stubGlobal("fetch", async (url: unknown, opts: Row) => {
    const entry = responsesByCall[call];
    call += 1;
    if (!entry) throw new Error(`unexpected Unkey fetch #${call}: ${url}`);
    if (entry.throws) throw new Error("network down");
    return {
      ok: (entry.status ?? 200) < 300,
      status: entry.status ?? 200,
      json: async () => ({ data: entry.data }),
      _url: String(url),
      _body: opts?.body ? JSON.parse(opts.body) : undefined,
    };
  });
}

beforeEach(() => {
  mockQueue.current = [];
  sqlCalls.length = 0;
  failNextQuery.error = null;
});

afterEach(() => vi.unstubAllGlobals());

function req(
  path: string,
  {
    method = "GET",
    headers = {},
    body,
  }: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
) {
  return new Request(`https://d${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

// A REAL waitUntil: the worker parks deferred work on it (error capture,
// analytics), so an ExecutionContext without one turns that call into a
// TypeError. Shared, because the handful of tests below that
// build their own Request still go through the same runner.
const testCtx = () =>
  ({
    waitUntil() {},
    passThroughOnException() {},
  }) as unknown as ExecutionContext;

async function fetchRoute(request: Request, env: DataApiWorkerEnv) {
  return worker.fetch(request, env, testCtx());
}

// --- POST /api/v1/auth/wallet/challenge -------------------------------------

test("challenge: rejects a missing body (no ss58 field at all)", async () => {
  const env = baseEnv();
  const res = await worker.fetch(
    new Request("https://d/api/v1/auth/wallet/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
    }),
    env,
    testCtx(),
  );
  assert.equal(res.status, 400);
});

test("challenge: rejects a malformed ss58 address", async () => {
  const env = baseEnv();
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: "not-an-address" },
    }),
    env,
  );
  assert.equal(res.status, 400);
});

test("challenge: 503 when the KV challenge store is unavailable", async () => {
  const wallet = makeTestWallet(1);
  const env = baseEnv({ METAGRAPH_CONTROL: undefined });
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  assert.equal(res.status, 503);
});

test("challenge: 413 when content-length declares an oversized body", async () => {
  const env = baseEnv();
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      headers: { "content-length": "999999" },
      body: { ss58: "x" },
    }),
    env,
  );
  assert.equal(res.status, 413);
});

test("challenge: 400 on unparsable JSON body", async () => {
  const env = baseEnv();
  const res = await worker.fetch(
    new Request("https://d/api/v1/auth/wallet/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    }),
    env,
    testCtx(),
  );
  assert.equal(res.status, 400);
});

test("challenge: 429 when the wallet-auth rate limiter denies", async () => {
  const wallet = makeTestWallet(2);
  const env = baseEnv({
    WALLET_AUTH_RATE_LIMITER: { limit: async () => ({ success: false }) },
  });
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "60");
});

test("challenge: 413 on a body that actually exceeds the byte limit (no content-length lie needed)", async () => {
  const env = baseEnv();
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: "x".repeat(5000) },
    }),
    env,
  );
  assert.equal(res.status, 413);
});

test("challenge: 200 when the rate limiter is bound and allows the request", async () => {
  const wallet = makeTestWallet(9);
  const env = baseEnv({
    WALLET_AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
  });
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  assert.equal(res.status, 200);
});

test("challenge: 200 with a signable message for a valid ss58", async () => {
  const wallet = makeTestWallet(3);
  const env = baseEnv();
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.match(body.message, new RegExp(wallet.ss58));
  assert.ok(body.expires_in_seconds > 0);
});

// --- POST /api/v1/auth/wallet/verify ----------------------------------------

test("verify: 503 when WALLET_SESSION_SECRET is not provisioned", async () => {
  const wallet = makeTestWallet(4);
  const env = baseEnv({ WALLET_SESSION_SECRET: undefined });
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature: "a".repeat(128) },
    }),
    env,
  );
  assert.equal(res.status, 503);
});

test("verify: 429 when the wallet-auth rate limiter denies", async () => {
  const wallet = makeTestWallet(41);
  const env = baseEnv({
    WALLET_AUTH_RATE_LIMITER: { limit: async () => ({ success: false }) },
  });
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature: "a".repeat(128) },
    }),
    env,
  );
  assert.equal(res.status, 429);
});

test("verify: 413 on an oversized body", async () => {
  const env = baseEnv();
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: "x".repeat(5000), signature: "a".repeat(128) },
    }),
    env,
  );
  assert.equal(res.status, 413);
});

test("verify: 503 when the KV challenge store is unavailable (distinct from the WALLET_SESSION_SECRET 503)", async () => {
  const wallet = makeTestWallet(42);
  const env = baseEnv({ METAGRAPH_CONTROL: undefined });
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature: "a".repeat(128) },
    }),
    env,
  );
  assert.equal(res.status, 503);
});

test("verify: rejects a missing body (no ss58/signature fields at all)", async () => {
  const env = baseEnv();
  const res = await worker.fetch(
    new Request("https://d/api/v1/auth/wallet/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
    }),
    env,
    testCtx(),
  );
  assert.equal(res.status, 401);
});

test("verify: 401 when no challenge was issued", async () => {
  const wallet = makeTestWallet(5);
  const env = baseEnv();
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature: "a".repeat(128) },
    }),
    env,
  );
  assert.equal(res.status, 401);
});

test("verify: 401 on a signature from the wrong keypair", async () => {
  const wallet = makeTestWallet(6);
  const impostor = makeTestWallet(60);
  const env = baseEnv();
  const challengeRes = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  const { message } = (await challengeRes.json()) as Row;
  const signature = bytesToHex(
    sr25519Sign(impostor.secretKey, new TextEncoder().encode(message)),
  );
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature },
    }),
    env,
  );
  assert.equal(res.status, 401);
});

test("verify: 200 issues a session + upserts the account on a valid signature", async () => {
  const wallet = makeTestWallet(7);
  const env = baseEnv();
  mockQueue.current.push([{ id: 42, ss58: wallet.ss58, tier: "free" }]);
  const challengeRes = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  const { message } = (await challengeRes.json()) as Row;
  const signature = bytesToHex(
    sr25519Sign(wallet.secretKey, new TextEncoder().encode(message)),
  );
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.ok(body.session_token);
  assert.deepEqual(body.account, { id: 42, ss58: wallet.ss58, tier: "free" });
  assert.ok(sqlCalls.some((c) => /INSERT INTO rpc_accounts/.test(c.text)));
});

test("verify: 502 when the Postgres upsert fails", async () => {
  const wallet = makeTestWallet(8);
  const env = baseEnv();
  const challengeRes = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  const { message } = (await challengeRes.json()) as Row;
  const signature = bytesToHex(
    sr25519Sign(wallet.secretKey, new TextEncoder().encode(message)),
  );
  failNextQuery.error = new Error("connection reset");
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature },
    }),
    env,
  );
  assert.equal(res.status, 502);
});

// --- /api/v1/keys ------------------------------------------------------------

// #8607: the id is a STRING by default, because that is what the Postgres
// driver returns for rpc_accounts.id (BIGSERIAL). This helper used to default
// to the number literal 1, which is precisely why 62 route tests passed while
// every real session was rejected in production.
async function sessionToken(accountId: number | string = "1", ss58 = "5Dummy") {
  return createSessionToken(SESSION_SECRET, { accountId, ss58 });
}

test("keys: 503 when WALLET_SESSION_SECRET is not provisioned", async () => {
  const env = baseEnv({ WALLET_SESSION_SECRET: undefined });
  const res = await fetchRoute(req("/api/v1/keys", { method: "GET" }), env);
  assert.equal(res.status, 503);
});

test("keys: 401 when the Authorization header is missing or malformed", async () => {
  const env = baseEnv();
  const noHeader = await fetchRoute(
    req("/api/v1/keys", { method: "GET" }),
    env,
  );
  assert.equal(noHeader.status, 401);
  const badScheme = await fetchRoute(
    req("/api/v1/keys", {
      method: "GET",
      headers: { authorization: "Basic abc" },
    }),
    env,
  );
  assert.equal(badScheme.status, 401);
});

test("keys: 401 on an expired/forged session token", async () => {
  const env = baseEnv();
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "GET",
      headers: { authorization: "Bearer not-a-real-token" },
    }),
    env,
  );
  assert.equal(res.status, 401);
});

test("keys list: 200 returns this account's keys, keyed by unkey key_id", async () => {
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current.push([
    {
      key_id: "key_aaaa",
      tier: "free",
      created_at: 1,
      revoked_at: null,
      last_used_at: null,
    },
  ]);
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.equal(body.keys.length, 1);
  assert.equal(body.keys[0].key_id, "key_aaaa");
  assert.ok(sqlCalls.some((c) => /account_id = /.test(c.text)));
});

test("keys create: 401 when the session is missing (create's own call site)", async () => {
  const env = baseEnv();
  const res = await fetchRoute(req("/api/v1/keys", { method: "POST" }), env);
  assert.equal(res.status, 401);
});

test("keys create: 503 when Unkey isn't provisioned (UNKEY_ROOT_KEY or UNKEY_API_ID missing)", async () => {
  const env = baseEnv({ UNKEY_ROOT_KEY: undefined });
  const token = await sessionToken();
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 503);
});

test("keys create: 429 when the mint rate limiter denies", async () => {
  const env = baseEnv({
    ACCOUNT_KEYS_MINT_RATE_LIMITER: { limit: async () => ({ success: false }) },
  });
  const token = await sessionToken();
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 429);
});

test("keys create: 201 succeeds when the mint rate limiter is bound and allows", async () => {
  const env = baseEnv({
    ACCOUNT_KEYS_MINT_RATE_LIMITER: { limit: async () => ({ success: true }) },
  });
  const token = await sessionToken(11, "5Minter");
  mockQueue.current.push([{ id: 11, tier: "free" }]);
  stubUnkeyFetch([
    { data: { keyId: "key_abc123", key: "mg_opaqueSecretValue" } },
  ]);
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 201);
});

test("keys create: 404 when the session's account no longer exists", async () => {
  const env = baseEnv();
  const token = await sessionToken(999, "5Gone");
  // SELECT id, tier FROM rpc_accounts -> empty (no such account)
  mockQueue.current.push([]);
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 404);
});

test("keys create: 502 when Unkey's createKey call fails", async () => {
  const env = baseEnv();
  const token = await sessionToken(11, "5Minter");
  mockQueue.current.push([{ id: 11, tier: "free" }]);
  stubUnkeyFetch([{ status: 500 }]);
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 502);
});

test("keys create: 201 mints a key at the account's own tier, no invite code needed", async () => {
  const env = baseEnv();
  const token = await sessionToken(11, "5Minter");
  mockQueue.current.push([{ id: 11, tier: "free" }]);
  stubUnkeyFetch([
    { data: { keyId: "key_abc123", key: "mg_opaqueSecretValue" } },
  ]);
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 201);
  const body = (await res.json()) as Row;
  assert.equal(body.key, "mg_opaqueSecretValue");
  assert.equal(body.key_id, "key_abc123");
  assert.equal(body.tier, "free");
  const insertCall = sqlCalls.find((c) => /INSERT INTO api_keys/.test(c.text));
  assert.ok(insertCall);
  assert.ok(insertCall.values.includes("key_abc123")); // unkey_key_id
  assert.ok(insertCall.values.includes("5Minter")); // owner_contact = ss58
  assert.ok(insertCall.values.includes(11)); // account_id
});

test("keys create: mints at whatever tier the account is already on (e.g. a promoted account)", async () => {
  const env = baseEnv();
  const token = await sessionToken(12, "5GittensorUser");
  mockQueue.current.push([{ id: 12, tier: "gittensor-partner" }]);
  let capturedBody: Row | undefined;
  vi.stubGlobal("fetch", async (_url: unknown, opts: Row) => {
    capturedBody = JSON.parse(opts.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: { keyId: "key_g1", key: "mg_gkey" } }),
    };
  });
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 201);
  assert.equal(((await res.json()) as Row).tier, "gittensor-partner");
  assert.deepEqual(capturedBody!.meta, { tier: "gittensor-partner" });
});

test("keys revoke: 400 on a malformed key id", async () => {
  const env = baseEnv();
  const token = await sessionToken();
  const res = await fetchRoute(
    req("/api/v1/keys/not-a-key-id", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 400);
});

test("keys revoke: 401 when the session is missing (revoke's own call site)", async () => {
  const env = baseEnv();
  const res = await fetchRoute(
    req("/api/v1/keys/key_aaaa", { method: "DELETE" }),
    env,
  );
  assert.equal(res.status, 401);
});

test("keys revoke: 404 when the key doesn't exist or isn't owned by this account", async () => {
  const env = baseEnv();
  const token = await sessionToken();
  mockQueue.current.push([]); // intent and completed-state reads -> no row
  const res = await fetchRoute(
    req("/api/v1/keys/key_aaaa", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 404);
});

test("keys revoke: 502 when Unkey's revoke call fails, and the local row is NOT marked revoked", async () => {
  const env = baseEnv();
  const token = await sessionToken(3, "5Owner");
  mockQueue.current.push([{ unkey_key_id: "key_bbbb" }]); // durable owned intent is recorded
  stubUnkeyFetch([{ status: 500 }]);
  const res = await fetchRoute(
    req("/api/v1/keys/key_bbbb", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 502);
  assert.ok(
    !sqlCalls.some((c) => /UPDATE api_keys SET revoked_at/.test(c.text)),
  );
});

test("keys revoke: 200 on a key owned by this account, disables via Unkey then marks revoked_at", async () => {
  const env = baseEnv();
  const token = await sessionToken(3, "5Owner");
  mockQueue.current.push(
    [{ unkey_key_id: "key_bbbb" }],
    [{ unkey_key_id: "key_bbbb" }],
  ); // intent and confirmation
  let capturedBody: Row | undefined;
  vi.stubGlobal("fetch", async (url: unknown, opts: Row) => {
    capturedBody = JSON.parse(opts.body);
    assert.match(String(url), /keys\.updateKey$/);
    return { ok: true, status: 200, json: async () => ({ data: {} }) };
  });
  const res = await fetchRoute(
    req("/api/v1/keys/key_bbbb", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.deepEqual(body, { key_id: "key_bbbb", revoked: true });
  assert.deepEqual(capturedBody, { keyId: "key_bbbb", enabled: false });
  const updateCall = sqlCalls.find((c) =>
    /UPDATE api_keys SET revoked_at/.test(c.text),
  );
  assert.ok(updateCall);
});

test("keys: 405 for an unsupported method/path combination", async () => {
  const env = baseEnv();
  const token = await sessionToken();
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 405);
});

// --- POST /api/v1/internal/keys/verify --------------------------------------

const LOOKUP_TOKEN = "test-api-key-lookup-token";

test("internal key verify: 503 when not provisioned", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: undefined });
  const res = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      body: { key: "mg_x" },
    }),
    env,
  );
  assert.equal(res.status, 503);
});

test("internal key verify: 401 when the token is missing or wrong", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const missing = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      body: { key: "mg_x" },
    }),
    env,
  );
  assert.equal(missing.status, 401);
  const wrong = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      headers: { "x-api-key-lookup-token": "wrong" },
      body: { key: "mg_x" },
    }),
    env,
  );
  assert.equal(wrong.status, 401);
});

test("internal key verify: 400 on unparsable JSON body", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(
    new Request("https://d/api/v1/internal/keys/verify", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key-lookup-token": LOOKUP_TOKEN,
      },
      body: "{not json",
    }),
    env,
  );
  assert.equal(res.status, 400);
});

test("internal key verify: 400 when no key is provided", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: {},
    }),
    env,
  );
  assert.equal(res.status, 400);
});

test("internal key verify: returns Unkey's not-found result untouched", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  stubUnkeyFetch([{ data: { valid: false, code: "NOT_FOUND" } }]);
  const res = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { key: "mg_bogus" },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.deepEqual(body, {
    valid: false,
    code: "NOT_FOUND",
    tier: null,
    accountId: null,
  });
});

test("internal key verify: 200 on a valid key, and bumps last_used_at", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  mockQueue.current.push([
    {
      account_id: 5,
      owner_id: 5,
      revoked_at: null,
      revocation_requested_at: null,
    },
  ]);
  let capturedBody: Row | undefined;
  vi.stubGlobal("fetch", async (_url: unknown, opts: Row) => {
    capturedBody = JSON.parse(opts.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          valid: true,
          code: "VALID",
          keyId: "key_cccc",
          meta: { tier: "free" },
          identity: { externalId: "5" },
        },
      }),
    };
  });
  const res = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { key: "mg_real" },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.deepEqual(body, {
    valid: true,
    code: "VALID",
    tier: "free",
    accountId: "5",
    keyId: "key_cccc",
    managed: true,
  });
  assert.equal(capturedBody!.key, "mg_real");
  assert.ok(
    sqlCalls.some((c) =>
      /UPDATE api_keys SET last_used_at.*unkey_key_id/s.test(c.text),
    ),
  );
});

test("internal key verify: does not bump last_used_at for an invalid key", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  stubUnkeyFetch([{ data: { valid: false, code: "DISABLED" } }]);
  await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { key: "mg_revoked" },
    }),
    env,
  );
  assert.ok(
    !sqlCalls.some((c) => /UPDATE api_keys SET last_used_at/.test(c.text)),
  );
});

test("internal key verify: fails closed as UNAVAILABLE (503), never NOT_FOUND, when Unkey itself is unreachable", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  stubUnkeyFetch([{ throws: true }]);
  const res = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { key: "mg_real" },
    }),
    env,
  );
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = (await res.json()) as Row;
  assert.deepEqual(body, { valid: false, code: "UNAVAILABLE" });
});

test("internal key verify: a placeholder root key with no plane is UNCONFIGURED and is never sent anywhere", async () => {
  vi.stubGlobal("fetch", async (url: unknown) => {
    throw new Error(`a placeholder root key must never reach ${url}`);
  });
  for (const UNKEY_ROOT_KEY of [
    "0123456789abcdef0123456789abcdef",
    undefined,
    "unkey_short",
  ]) {
    const res = await fetchRoute(
      req("/api/v1/internal/keys/verify", {
        method: "POST",
        headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
        body: { key: "mg_real" },
      }),
      baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN, UNKEY_ROOT_KEY }),
    );
    assert.equal(res.status, 200, String(UNKEY_ROOT_KEY));
    assert.deepEqual(await res.json(), {
      valid: false,
      code: "UNCONFIGURED",
    });
  }
  assert.equal(sqlCalls.length, 0);
});

// --- POST /api/v1/internal/keys/usage (#8386) -------------------------------

test("internal key usage: 503 when not provisioned", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: undefined });
  const res = await fetchRoute(
    req("/api/v1/internal/keys/usage", {
      method: "POST",
      body: { account_id: 1, route: "chain-events" },
    }),
    env,
  );
  assert.equal(res.status, 503);
});

test("internal key usage: 401 when the token is missing or wrong", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(
    req("/api/v1/internal/keys/usage", {
      method: "POST",
      body: { account_id: 1, route: "chain-events" },
    }),
    env,
  );
  assert.equal(res.status, 401);
});

test("internal key usage: 400 when account_id or route is missing", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const noRoute = await fetchRoute(
    req("/api/v1/internal/keys/usage", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { account_id: 1 },
    }),
    env,
  );
  assert.equal(noRoute.status, 400);
  const noAccountId = await fetchRoute(
    req("/api/v1/internal/keys/usage", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { route: "chain-events" },
    }),
    env,
  );
  assert.equal(noAccountId.status, 400);
});

test("internal key usage: 200 and upserts the daily counter", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(
    req("/api/v1/internal/keys/usage", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { account_id: 7, route: "chain-events" },
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.ok(
    sqlCalls.some((c) => /INSERT INTO api_key_usage_daily/.test(c.text)),
  );
  assert.ok(sqlCalls.some((c) => /ON CONFLICT/.test(c.text)));
});

test("internal key usage: still returns 200 when the write itself fails (best-effort counter)", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  failNextQuery.error = new Error("db down");
  const res = await fetchRoute(
    req("/api/v1/internal/keys/usage", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { account_id: 7, route: "chain-events" },
    }),
    env,
  );
  assert.equal(res.status, 200);
});

// --- tenant usage dashboard (#8609) -----------------------------------------

test("usage increment: a rejected request increments rejected_count, NOT request_count", async () => {
  // A 429 was never served, so counting it as usage would overstate what the
  // tenant consumed and make the dashboard disagree with the enforcement
  // layer -- which is exactly what #8609's acceptance bar forbids.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(
    req("/api/v1/internal/keys/usage", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { account_id: 7, route: "chain-events", rejected: true },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const call = sqlCalls.find((c) =>
    /INSERT INTO api_key_usage_daily/.test(c.text),
  );
  assert.ok(call, "issued the upsert");
  // request_count 0, rejected_count 1 for a rejection.
  assert.ok(call!.values.includes(0));
  assert.ok(
    /rejected_count =\s*\n?\s*api_key_usage_daily\.rejected_count \+ EXCLUDED\.rejected_count/.test(
      call!.text,
    ),
  );
});

test("usage increment: only a literal true counts as rejected", async () => {
  // A malformed flag must never silently erase real usage.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  for (const rejected of ["true", 1, {}, null, undefined]) {
    sqlCalls.length = 0;
    await fetchRoute(
      req("/api/v1/internal/keys/usage", {
        method: "POST",
        headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
        body: { account_id: 7, route: "mcp", rejected },
      }),
      env,
    );
    const call = sqlCalls.find((c) =>
      /INSERT INTO api_key_usage_daily/.test(c.text),
    );
    assert.ok(
      call!.values.includes(1),
      `counted as a success for ${String(rejected)}`,
    );
  }
});

test("keys usage: quota headroom comes from the ENFORCEMENT table, not re-derived", async () => {
  // The acceptance bar is that these numbers agree with the enforcement
  // layer's counters. api_key_usage_daily counts REQUESTS while the quota
  // counts COST UNITS, so re-deriving from usage would disagree by
  // construction.
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current = [
    [
      {
        day: "2026-07-30",
        route: "mcp",
        request_count: "40",
        rejected_count: "3",
      },
    ],
    [{ units_spent: "250" }],
    [{ tier: "paid" }],
  ];
  const res = await fetchRoute(
    req("/api/v1/keys/usage", {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.ok(sqlCalls.some((c) => /FROM api_quota_daily/.test(c.text)));
  assert.equal(body.tier, "paid");
  const quota = body.quota as Row;
  // BIGINT arrives as a string (#8607) -- coerced, not concatenated.
  assert.strictEqual(quota.units_spent, 250);
  assert.strictEqual(quota.remaining, 2_000_000 - 250);
  assert.match(String(quota.resets_at), /T00:00:00\.000Z$/);
  assert.equal(body.rejected_total, 3);
});

test("keys usage: an uncapped tier reports NO quota rather than zero", async () => {
  // free is uncapped by design. Reporting 0 or Infinity would both read as
  // "you are at your limit".
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current = [
    [
      {
        day: "2026-07-30",
        route: "mcp",
        request_count: "5",
        rejected_count: "0",
      },
    ],
    [],
    [{ tier: "free" }],
  ];
  const res = await fetchRoute(
    req("/api/v1/keys/usage", {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  const body = (await res.json()) as Row;
  assert.equal(body.tier, "free");
  assert.equal(body.quota, null);
});

test("keys usage: an un-migrated null rejected_count reads as 0, never NaN", async () => {
  // The column is new; existing rows predate it. A NaN would poison every
  // total downstream and render as "NaN requests rate-limited".
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current = [
    [
      {
        day: "2026-07-30",
        route: "mcp",
        request_count: "5",
        rejected_count: null,
      },
    ],
    [],
    [{ tier: "free" }],
  ];
  const res = await fetchRoute(
    req("/api/v1/keys/usage", {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  const body = (await res.json()) as Row;
  assert.strictEqual(body.rejected_total, 0);
  assert.strictEqual((body.days as Row[])[0].rejected, 0);
});

test("keys usage: ?format=csv exports the tenant's own rows, uncacheable", async () => {
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current = [
    [
      {
        day: "2026-07-30",
        route: "mcp",
        request_count: "12",
        rejected_count: "2",
      },
    ],
    [],
    [{ tier: "free" }],
  ];
  const res = await fetchRoute(
    req("/api/v1/keys/usage?format=csv", {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") || "", /text\/csv/);
  assert.match(res.headers.get("content-disposition") || "", /attachment/);
  // A tenant's own usage must never sit in a shared cache.
  assert.equal(res.headers.get("cache-control"), "no-store");
  const csv = await res.text();
  assert.match(csv, /day,count,rejected/);
  assert.match(csv, /2026-07-30,12,2/);
});

test("keys usage: CSV export is still session-gated", async () => {
  const res = await fetchRoute(req("/api/v1/keys/usage?format=csv"), baseEnv());
  assert.equal(res.status, 401);
});

// --- POST /api/v1/internal/keys/quota (#8608) -------------------------------

const quotaReq = (body: unknown, token: string | null = LOOKUP_TOKEN) =>
  req("/api/v1/internal/keys/quota", {
    method: "POST",
    headers: token ? { "x-api-key-lookup-token": token } : {},
    body,
  });

test("internal quota: 503 when the shared secret is not provisioned", async () => {
  const res = await fetchRoute(
    quotaReq({ account_id: 7, cost: 1, limit: 10 }),
    baseEnv(),
  );
  assert.equal(res.status, 503);
});

test("internal quota: 401 on a wrong or missing token", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const body = { account_id: 7, cost: 1, limit: 10 };
  assert.equal((await fetchRoute(quotaReq(body, "wrong"), env)).status, 401);
  assert.equal((await fetchRoute(quotaReq(body, null), env)).status, 401);
});

test("internal quota: 400 on an unparseable body", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(
    new Request("https://api.metagraph.sh/api/v1/internal/keys/quota", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: "not json",
    }),
    env,
  );
  assert.equal(res.status, 400);
});

test("internal quota: 400 on out-of-range account_id, cost or limit", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  for (const body of [
    {},
    { account_id: 0, cost: 1, limit: 10 },
    { account_id: -1, cost: 1, limit: 10 },
    { account_id: 1.5, cost: 1, limit: 10 },
    { account_id: 7, cost: -1, limit: 10 },
    // A non-numeric cost is the realistic hostile shape -- NaN/Infinity cannot
    // survive JSON.stringify, so they arrive as null and are caught by the
    // range checks instead.
    { account_id: 7, cost: "abc", limit: 10 },
    { account_id: "7; DROP TABLE", cost: 1, limit: 10 },
    { account_id: 7, cost: 1, limit: 0 },
    { account_id: 7, cost: 1, limit: null },
  ]) {
    const res = await fetchRoute(quotaReq(body), env);
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
  }
});

test("internal quota: a spend larger than the whole day is rejected WITHOUT touching the database", async () => {
  // The SQL's conflict guard only fires on an existing row, so on the first
  // spend of a day an over-limit INSERT would otherwise be banked.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(
    quotaReq({ account_id: 7, cost: 5000, limit: 1000 }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.equal(body.allowed, false);
  assert.equal(body.used, 0);
  assert.equal(body.limit, 1000);
  assert.equal(body.remaining, 1000, "the whole day is still available");
  assert.match(String(body.resetAt), /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
  assert.ok(
    !sqlCalls.some((c) => /api_quota_daily/.test(c.text)),
    "no statement was issued at all",
  );
});

test("internal quota: an allowed spend upserts atomically and reports the new balance", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  // The guarded upsert's RETURNING row: the post-spend balance.
  mockQueue.current = [[{ units_spent: 125 }]];
  const res = await fetchRoute(
    quotaReq({ account_id: 7, cost: 25, limit: 1000 }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.equal(body.allowed, true);
  assert.equal(body.used, 125);
  assert.equal(body.remaining, 875);
  const call = sqlCalls.find((c) => /api_quota_daily/.test(c.text));
  assert.ok(call, "issued the upsert");
  // The spend is one guarded statement -- the reject rule lives in SQL, not
  // in a read-then-write race.
  // #11573: the conflict target is (kind, id, day). A bare (account_id, day)
  // would let a github account and an rpc account of the same number collide
  // onto one quota row -- one caller silently spending the other's day.
  assert.ok(
    /ON CONFLICT \(account_kind, account_id, day\) DO UPDATE/.test(call!.text),
  );
  // `$n`, not `?`: the runner numbers every tagged-template hole via
  // pgStatementText. #9821 is what happens when a `?` reaches Postgres
  // unrewritten -- it is not a placeholder there, so the predicate matches
  // nothing and the statement quietly does the wrong thing. Here that would
  // mean the guard never rejects and the quota caps nobody.
  assert.ok(
    /WHERE api_quota_daily\.units_spent \+ EXCLUDED\.units_spent <= \$\d/.test(
      call!.text,
    ),
    "the reject-spends-nothing rule is enforced in SQL, not after the write",
  );
  // The allowed path never needs the follow-up balance read.
  assert.equal(
    sqlCalls.filter((c) => /api_quota_daily/.test(c.text)).length,
    1,
  );
});

test("internal quota: a spend the guard rejected reports the UNCHANGED balance", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  // DO UPDATE did not fire, so the upsert RETURNING is empty; the balance for
  // the 429's headers comes from the follow-up SELECT (SQLite has no
  // data-modifying CTE to read it in the same statement -- enforcement is
  // still the single guarded upsert).
  mockQueue.current = [[], [{ units_spent: 995 }]];
  const res = await fetchRoute(
    quotaReq({ account_id: 7, cost: 25, limit: 1000 }),
    env,
  );
  const body = (await res.json()) as Row;
  assert.equal(body.allowed, false);
  assert.equal(body.used, 995, "nothing was spent by the failed attempt");
  assert.equal(body.remaining, 5, "so the remainder is still spendable");
});

test("internal quota: a degenerate empty result set does not reject the caller", async () => {
  // In practice the upsert always fires on an in-limit spend -- if no row
  // existed the INSERT cannot conflict, so its RETURNING is never empty on a
  // cold start. This is the defensive path for a store that hands back
  // nothing at all AND has no balance row to read. Treating "I don't know"
  // as over-quota would 429 a paying caller on a database hiccup, so it reads
  // as zero spent and lets the request through, matching every other
  // fail-open branch.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  mockQueue.current = [[], []];
  const res = await fetchRoute(
    quotaReq({ account_id: 7, cost: 1, limit: 10 }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.equal(body.allowed, true);
  assert.equal(body.used, 1);
});

test("internal quota: a database failure surfaces as 502 so the caller fails OPEN", async () => {
  // Unlike the fire-and-forget usage counter, this response is load-bearing:
  // spendDailyQuota treats any non-200 as "no verdict" and lets the request
  // through, so a swallowed 200 here would silently cap nobody.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  failNextQuery.error = new Error("db down");
  const res = await fetchRoute(
    quotaReq({ account_id: 7, cost: 1, limit: 10 }),
    env,
  );
  assert.equal(res.status, 502);
});

test("internal quota: 503 when no user-state store is bound", async () => {
  // The gate is userStateRunner: no store for ACCOUNT_STATE_TABLES means the
  // spend cannot be recorded, and a quota route that cannot record a spend must
  // decline rather than answer `allowed` from nothing.
  const env = baseEnv({
    API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
    ...NO_NATIVE_WRITERS,
  });
  const res = await fetchRoute(
    quotaReq({ account_id: 7, cost: 1, limit: 10 }),
    env,
  );
  assert.equal(res.status, 503);
});

// --- key-level abuse controls (#8611) ---------------------------------------

const BLOCK_TOKEN = "test-block-token";
const blockEnv = (over: Record<string, unknown> = {}) =>
  baseEnv({ API_KEY_BLOCK_INTERNAL_TOKEN: BLOCK_TOKEN, ...over });
const blockReq = (
  path: string,
  body: unknown,
  token: string | null = BLOCK_TOKEN,
  method = "POST",
) =>
  req(path, {
    method,
    headers: token ? { "x-api-key-block-token": token } : {},
    ...(method === "POST" ? { body } : {}),
  });

test("block: 503 unprovisioned, 401 on a wrong or missing token", async () => {
  const body = { account_id: 7, reason_code: "abuse_manual" };
  assert.equal(
    (await fetchRoute(blockReq("/api/v1/internal/keys/block", body), baseEnv()))
      .status,
    503,
  );
  const env = blockEnv();
  assert.equal(
    (
      await fetchRoute(
        blockReq("/api/v1/internal/keys/block", body, "wrong"),
        env,
      )
    ).status,
    401,
  );
  assert.equal(
    (await fetchRoute(blockReq("/api/v1/internal/keys/block", body, null), env))
      .status,
    401,
  );
});

test("unblock: 503 unprovisioned, 401 on a wrong or missing token", async () => {
  // Lifting a block is the same privilege as applying one -- an unblock route
  // that was easier to reach than the block route would be the way out.
  const body = { account_id: 7, note: "reviewed" };
  assert.equal(
    (
      await fetchRoute(
        blockReq("/api/v1/internal/keys/unblock", body),
        baseEnv(),
      )
    ).status,
    503,
  );
  const env = blockEnv();
  assert.equal(
    (
      await fetchRoute(
        blockReq("/api/v1/internal/keys/unblock", body, "wrong"),
        env,
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await fetchRoute(
        blockReq("/api/v1/internal/keys/unblock", body, null),
        env,
      )
    ).status,
    401,
  );
});

test("block: does NOT share the key-verify token", async () => {
  // Cutting off a paying customer is a materially higher-privilege act than
  // recording that one made a request. If the verify token ever worked here,
  // anything holding it could block customers.
  const env = baseEnv({
    API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
    API_KEY_BLOCK_INTERNAL_TOKEN: BLOCK_TOKEN,
  });
  const res = await fetchRoute(
    blockReq(
      "/api/v1/internal/keys/block",
      { account_id: 7, reason_code: "abuse_manual" },
      LOOKUP_TOKEN,
    ),
    env,
  );
  assert.equal(res.status, 401);
});

test("block: rejects an unknown reason code and lists the valid ones", async () => {
  const env = blockEnv();
  for (const reason of ["", "made-up", "constructor", "__proto__", 7, null]) {
    const res = await fetchRoute(
      blockReq("/api/v1/internal/keys/block", {
        account_id: 7,
        reason_code: reason,
      }),
      env,
    );
    assert.equal(res.status, 400, String(reason));
    const body = (await res.json()) as Row;
    assert.ok(Array.isArray(body.reason_codes));
  }
});

test("block: rejects a bad account_id", async () => {
  const env = blockEnv();
  for (const id of [0, -1, 1.5, "abc", null]) {
    const res = await fetchRoute(
      blockReq("/api/v1/internal/keys/block", {
        account_id: id,
        reason_code: "abuse_manual",
      }),
      env,
    );
    assert.equal(res.status, 400, String(id));
  }
});

test("block: writes the ledger row AND refreshes the edge snapshot", async () => {
  const puts: Array<{ key: string; value: string }> = [];
  const env = blockEnv({
    METAGRAPH_CONTROL: {
      get: async () => null,
      put: async (key: string, value: string) => {
        puts.push({ key, value });
      },
      delete: async () => {},
    },
  });
  mockQueue.current = [
    [{ id: "1" }],
    [{ account_id: "7", reason_code: "abuse_scraping", blocked_at: "1" }],
  ];
  const res = await fetchRoute(
    blockReq("/api/v1/internal/keys/block", {
      account_id: 7,
      reason_code: "abuse_scraping",
      note: "ticket 12",
      blocked_by: "ops",
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.equal(body.already_blocked, false);
  assert.ok(sqlCalls.some((c) => /INSERT INTO api_key_blocks/.test(c.text)));
  // Idempotent against the one-active-block-per-account index: a retried or
  // double-clicked ops action must not 500.
  assert.ok(sqlCalls.some((c) => /ON CONFLICT DO NOTHING/.test(c.text)));
  // The snapshot is written immediately, not left to expire -- otherwise a
  // block would take up to BLOCKLIST_KV_TTL to reach the edge.
  assert.equal(puts.length, 1);
  assert.equal(puts[0].key, "api-key-blocklist");
  const snapshot = JSON.parse(puts[0].value);
  // account_id is BIGINT -> a STRING from postgres.js. The snapshot must carry
  // a NUMBER or evaluateBlock's comparison misses (the #8607 trap).
  assert.strictEqual(snapshot.blocks[0].accountId, 7);
});

test("unblock: REQUIRES a note, because an unaudited unblock is the false-positive hole", async () => {
  const env = blockEnv();
  for (const note of [undefined, "", "   "]) {
    const res = await fetchRoute(
      blockReq("/api/v1/internal/keys/unblock", { account_id: 7, note }),
      env,
    );
    assert.equal(res.status, 400, String(note));
  }
});

test("unblock: closes the row rather than deleting it, and refreshes the snapshot", async () => {
  const puts: string[] = [];
  const env = blockEnv({
    METAGRAPH_CONTROL: {
      get: async () => null,
      put: async (_k: string, v: string) => {
        puts.push(v);
      },
      delete: async () => {},
    },
  });
  mockQueue.current = [[{ id: "1" }], []];
  const res = await fetchRoute(
    blockReq("/api/v1/internal/keys/unblock", {
      account_id: 7,
      note: "false positive, legitimate batch job",
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as Row).unblocked, true);
  const call = sqlCalls.find((c) => /UPDATE api_key_blocks/.test(c.text));
  assert.ok(call, "closes the existing row");
  assert.ok(/unblocked_at = /.test(call!.text));
  assert.ok(
    !sqlCalls.some((c) => /DELETE FROM api_key_blocks/.test(c.text)),
    "history is kept, so 'blocked in error, here is why' stays answerable",
  );
  assert.equal(puts.length, 1);
  assert.deepEqual(JSON.parse(puts[0]).blocks, []);
});

test("unblock: rejects a bad account_id before touching the database", async () => {
  const env = blockEnv();
  for (const id of [0, -1, 1.5, "abc", null]) {
    const res = await fetchRoute(
      blockReq("/api/v1/internal/keys/unblock", {
        account_id: id,
        note: "reviewed",
      }),
      env,
    );
    assert.equal(res.status, 400, String(id));
  }
  assert.ok(!sqlCalls.some((c) => /api_key_blocks/.test(c.text)));
});

test("anomalies: an already-blocked account is annotated, not re-flagged", async () => {
  const env = blockEnv();
  mockQueue.current = [
    [
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "a",
        request_count: "5",
      },
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "b",
        request_count: "5",
      },
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "c",
        request_count: "5",
      },
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "d",
        request_count: "5",
      },
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "e",
        request_count: "5",
      },
    ],
    [{ account_id: "7", account_kind: "rpc", reason_code: "abuse_scraping" }],
  ];
  const res = await fetchRoute(
    blockReq("/api/v1/internal/keys/anomalies", null, BLOCK_TOKEN, "GET"),
    env,
  );
  const flagged = ((await res.json()) as Row).flagged as Row[];
  assert.equal(flagged[0].blocked_reason_code, "abuse_scraping");
});

test("unblock: reports false when there was no active block", async () => {
  const env = blockEnv({
    METAGRAPH_CONTROL: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    },
  });
  mockQueue.current = [[], []];
  const res = await fetchRoute(
    blockReq("/api/v1/internal/keys/unblock", { account_id: 7, note: "n/a" }),
    env,
  );
  assert.equal(((await res.json()) as Row).unblocked, false);
});

test("anomalies: read-only review queue, ranked, never blocks anyone", async () => {
  const env = blockEnv();
  mockQueue.current = [
    [
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "mcp",
        request_count: "5",
      },
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "ask",
        request_count: "5",
      },
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "a",
        request_count: "5",
      },
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "b",
        request_count: "5",
      },
      {
        account_id: "7",
        account_kind: "rpc",
        day: "2026-07-01",
        route: "c",
        request_count: "5",
      },
    ],
    [],
  ];
  const res = await fetchRoute(
    blockReq("/api/v1/internal/keys/anomalies", null, BLOCK_TOKEN, "GET"),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.equal(body.flagged_count, 1);
  const flagged = (body.flagged as Row[])[0];
  assert.equal(flagged.account_id, 7);
  assert.equal(flagged.account_kind, "rpc");
  assert.equal(flagged.blocked_reason_code, null);
  // Advisory only: the route issues no writes at all.
  assert.ok(
    !sqlCalls.some((c) =>
      /INSERT INTO api_key_blocks|UPDATE api_key_blocks/.test(c.text),
    ),
  );
});

test("block/unblock: 400 on an unparseable body", async () => {
  const env = blockEnv();
  for (const path of [
    "/api/v1/internal/keys/block",
    "/api/v1/internal/keys/unblock",
  ]) {
    const res = await fetchRoute(
      new Request(`https://d${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key-block-token": BLOCK_TOKEN,
        },
        body: "{not json",
      }),
      env,
    );
    assert.equal(res.status, 400, path);
  }
});

test("block: a non-string note or blocked_by is dropped, not stringified", async () => {
  const env = blockEnv({
    METAGRAPH_CONTROL: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    },
  });
  mockQueue.current = [[{ id: "1" }], []];
  const res = await fetchRoute(
    blockReq("/api/v1/internal/keys/block", {
      account_id: 7,
      reason_code: "abuse_manual",
      note: { evil: true },
      blocked_by: 42,
    }),
    env,
  );
  assert.equal(res.status, 200);
  const call = sqlCalls.find((c) => /INSERT INTO api_key_blocks/.test(c.text));
  // "[object Object]" in an audit note would be worse than no note at all.
  assert.ok(call!.values.includes(null));
});

// --- GET /api/v1/keys/status (#8611, tenant-visible) -------------------------

test("keys status: session-gated", async () => {
  const res = await fetchRoute(req("/api/v1/keys/status"), baseEnv());
  assert.equal(res.status, 401);
});

test("keys status: reports not-blocked for a clean account", async () => {
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current = [[]];
  const res = await fetchRoute(
    req("/api/v1/keys/status", {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { blocked: false });
});

test("keys status: reports the block WITHOUT the internal note", async () => {
  // The note is written by a maintainer for maintainers and can name a person,
  // a ticket or a suspicion. The route must never send it, and the response
  // shape gives the client nowhere to put it even by accident.
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current = [
    [
      {
        reason_code: "abuse_scraping",
        blocked_at: "1753800000000",
        note: "ticket 12 - suspect",
      },
    ],
  ];
  const res = await fetchRoute(
    req("/api/v1/keys/status", {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  const body = (await res.json()) as Row;
  assert.equal(body.blocked, true);
  assert.equal(body.reason_code, "abuse_scraping");
  assert.match(String(body.message), /scraping/i);
  // blocked_at is BIGINT -> a string from postgres.js; the route coerces it.
  assert.strictEqual(body.blocked_at, 1753800000000);
  assert.ok(!JSON.stringify(body).includes("ticket 12"));
});

test("keys status: an unrecognised stored code degrades to abuse_manual", async () => {
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current = [[{ reason_code: "legacy-code", blocked_at: "1" }]];
  const res = await fetchRoute(
    req("/api/v1/keys/status", {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  const body = (await res.json()) as Row;
  assert.equal(body.blocked, true);
  assert.equal(body.reason_code, "abuse_manual");
});

test("anomalies: an account with no signals is omitted, not listed with an empty array", async () => {
  // A review queue that lists every active account with `signals: []` is a
  // queue nobody reads.
  const env = blockEnv();
  mockQueue.current = [
    [{ account_id: "9", day: "2026-07-01", route: "mcp", request_count: "3" }],
    [],
  ];
  const res = await fetchRoute(
    blockReq("/api/v1/internal/keys/anomalies", null, BLOCK_TOKEN, "GET"),
    env,
  );
  const body = (await res.json()) as Row;
  assert.equal(body.accounts_seen, 1);
  assert.equal(body.flagged_count, 0);
  assert.deepEqual(body.flagged, []);
});

test("anomalies: 401 without the block token", async () => {
  const res = await fetchRoute(
    blockReq("/api/v1/internal/keys/anomalies", null, null, "GET"),
    blockEnv(),
  );
  assert.equal(res.status, 401);
});

// --- /api/v1/internal/usage-rollup (#8597) ----------------------------------

const rollupReq = (
  body: unknown,
  token: string | null = LOOKUP_TOKEN,
  method = "POST",
  query = "",
) =>
  req(`/api/v1/internal/usage-rollup${query}`, {
    method,
    headers: token ? { "x-api-key-lookup-token": token } : {},
    ...(method === "POST" ? { body } : {}),
  });

test("usage rollup: 503 unprovisioned, 401 on a wrong or missing token (both verbs)", async () => {
  const body = { buckets: [] };
  assert.equal((await fetchRoute(rollupReq(body), baseEnv())).status, 503);
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  assert.equal((await fetchRoute(rollupReq(body, "wrong"), env)).status, 401);
  assert.equal((await fetchRoute(rollupReq(body, null), env)).status, 401);
  assert.equal(
    (await fetchRoute(rollupReq(null, null, "GET"), env)).status,
    401,
  );
  assert.equal(
    (await fetchRoute(rollupReq(null, LOOKUP_TOKEN, "GET"), baseEnv())).status,
    503,
  );
});

test("usage rollup: 400 on an unparseable body", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(
    new Request("https://d/api/v1/internal/usage-rollup", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key-lookup-token": LOOKUP_TOKEN,
      },
      body: "{not json",
    }),
    env,
  );
  assert.equal(res.status, 400);
});

test("usage rollup: an empty batch is a no-op, not a write", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(rollupReq({ buckets: [] }), env);
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as Row).applied, 0);
  assert.ok(!sqlCalls.some((c) => /api_usage_rollup/.test(c.text)));
});

test("usage rollup: upserts additively so a re-post accumulates", async () => {
  // Buckets arrive many times a day from many isolates; the write must ADD,
  // not replace, or every batch but the last is silently discarded.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const res = await fetchRoute(
    rollupReq({
      buckets: [
        {
          day: "2026-07-29",
          family: "/api/v1/subnets/{netuid}",
          cost_shape: "edge",
          request_count: 12,
          keyed_count: 3,
        },
      ],
    }),
    env,
  );
  assert.equal(res.status, 200);
  const call = sqlCalls.find((c) =>
    /INSERT INTO api_usage_rollup/.test(c.text),
  );
  assert.ok(call, "issued the upsert");
  assert.ok(/ON CONFLICT \(day, route_family, cost_shape\)/.test(call!.text));
  assert.ok(
    /request_count = api_usage_rollup\.request_count \+ EXCLUDED\.request_count/.test(
      call!.text,
    ),
    "adds rather than replaces",
  );
});

test("usage rollup: a malformed bucket is skipped without discarding the batch", async () => {
  // One bad row must not cost us the other 177 families' counts.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  await fetchRoute(
    rollupReq({
      buckets: [
        { day: "", family: "x", cost_shape: "edge", request_count: 5 },
        { day: "2026-07-29", family: "", cost_shape: "edge", request_count: 5 },
        {
          day: "2026-07-29",
          family: "y",
          cost_shape: "edge",
          request_count: 0,
        },
        {
          day: "2026-07-29",
          family: "/api/v1/subnets",
          cost_shape: "edge",
          request_count: 7,
          keyed_count: 1,
        },
      ],
    }),
    env,
  );
  const writes = sqlCalls.filter((c) =>
    /INSERT INTO api_usage_rollup/.test(c.text),
  );
  assert.equal(writes.length, 1, "only the well-formed bucket was written");
});

test("usage rollup: still 200 when the write fails (fire-and-forget contract)", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  failNextQuery.error = new Error("db down");
  const res = await fetchRoute(
    rollupReq({
      buckets: [
        {
          day: "2026-07-29",
          family: "/api/v1/subnets",
          cost_shape: "edge",
          request_count: 1,
        },
      ],
    }),
    env,
  );
  assert.equal(res.status, 200);
});

test("usage rollup: a non-array or absent buckets field is a no-op", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  for (const body of [
    {},
    { buckets: null },
    { buckets: "all" },
    { buckets: 7 },
  ]) {
    const res = await fetchRoute(rollupReq(body), env);
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(((await res.json()) as Row).applied, 0);
  }
  assert.ok(!sqlCalls.some((c) => /api_usage_rollup/.test(c.text)));
});

test("usage rollup: non-string bucket fields are skipped, not coerced", async () => {
  // A numeric `family` coerced to "42" would invent a route family that no
  // route serves, making the readout un-joinable against the route table.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  await fetchRoute(
    rollupReq({
      buckets: [
        {
          day: 20260729,
          family: "/api/v1/x",
          cost_shape: "edge",
          request_count: 5,
        },
        { day: "2026-07-29", family: 42, cost_shape: "edge", request_count: 5 },
        {
          day: "2026-07-29",
          family: "/api/v1/x",
          cost_shape: 1,
          request_count: 5,
        },
      ],
    }),
    env,
  );
  assert.ok(!sqlCalls.some((c) => /INSERT INTO api_usage_rollup/.test(c.text)));
});

test("usage rollup: a bucket with no keyed_count counts as fully keyless", async () => {
  // Absent must mean zero, not NaN — a NaN would poison the running total and
  // silently destroy the keyless share the pricing decision depends on.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  await fetchRoute(
    rollupReq({
      buckets: [
        {
          day: "2026-07-29",
          family: "/api/v1/subnets",
          cost_shape: "edge",
          request_count: 9,
        },
      ],
    }),
    env,
  );
  const call = sqlCalls.find((c) =>
    /INSERT INTO api_usage_rollup/.test(c.text),
  );
  assert.ok(call!.values.includes(0), "keyed_count defaulted to 0");
});

test("usage rollup: infinite keyed counts do not discard other valid buckets", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  const result = await fetchRoute(
    rollupReq({
      buckets: [
        {
          day: "2026-09-30",
          family: "invalid",
          cost_shape: "edge",
          request_count: 5,
          keyed_count: "Infinity",
        },
        {
          day: "2026-09-30",
          family: "valid",
          cost_shape: "edge",
          request_count: 7,
          keyed_count: 2,
        },
      ],
    }),
    env,
  );
  assert.equal(result.status, 200);
  const writes = sqlCalls.filter((call) =>
    /INSERT INTO api_usage_rollup/.test(call.text),
  );
  assert.equal(writes.length, 1);
  assert.ok(writes[0]!.values.includes("valid"));
});

test("usage rollup READ: 503 when no user-state store is bound", async () => {
  const env = baseEnv({
    API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
    ...NO_NATIVE_WRITERS,
  });
  const res = await fetchRoute(rollupReq(null, LOOKUP_TOKEN, "GET"), env);
  assert.equal(res.status, 503);
});

test("usage rollup READ: reports the keyless share, coerced off BIGINT strings", async () => {
  // SUM() over BIGINT returns NUMERIC, which postgres.js hands back as a
  // STRING (#8607's trap). If it reached the arithmetic uncoerced the share
  // would be NaN or a concatenation -- and this share is the single number
  // ADR 0022's decision turns on.
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  mockQueue.current = [
    [
      {
        route_family: "/api/v1/subnets",
        cost_shape: "edge",
        request_count: "800",
        keyed_count: "100",
      },
      {
        route_family: "/api/v1/chain-events",
        cost_shape: "postgres",
        request_count: "200",
        keyed_count: "100",
      },
    ],
  ];
  const res = await fetchRoute(rollupReq(null, LOOKUP_TOKEN, "GET"), env);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.strictEqual(body.total_requests, 1000);
  assert.strictEqual(body.total_keyed, 200);
  assert.strictEqual(body.keyless_share, 0.8);
  assert.strictEqual((body.rows as Row[])[0].request_count, 800);
});

test("usage rollup READ: group_by=shape aggregates across families", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  mockQueue.current = [
    [{ cost_shape: "postgres", request_count: "50", keyed_count: "5" }],
  ];
  const res = await fetchRoute(
    rollupReq(null, LOOKUP_TOKEN, "GET", "?group_by=shape"),
    env,
  );
  const body = (await res.json()) as Row;
  assert.equal(body.group_by, "shape");
  assert.ok(!("route_family" in (body.rows as Row[])[0]));
  const call = sqlCalls.find((c) => /GROUP BY cost_shape/.test(c.text));
  assert.ok(call, "grouped by shape in SQL, not in JS");
});

test("usage rollup READ: no traffic yields a null share, never a divide-by-zero", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  mockQueue.current = [[]];
  const res = await fetchRoute(rollupReq(null, LOOKUP_TOKEN, "GET"), env);
  const body = (await res.json()) as Row;
  assert.equal(body.total_requests, 0);
  assert.equal(body.keyless_share, null);
});

test("usage rollup READ: window is clamped to a sane range", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  for (const [q, expected] of [
    ["?days=0", 30],
    ["?days=9999", 365],
    ["?days=7", 7],
    ["?days=abc", 30],
  ] as const) {
    mockQueue.current = [[]];
    const res = await fetchRoute(rollupReq(null, LOOKUP_TOKEN, "GET", q), env);
    assert.equal(((await res.json()) as Row).window_days, expected, q);
  }
});

// --- GET /api/v1/keys/usage (#8386) -----------------------------------------

test("keys usage: 401 when the session is missing", async () => {
  const env = baseEnv();
  const res = await fetchRoute(req("/api/v1/keys/usage"), env);
  assert.equal(res.status, 401);
});

test("keys usage: 200 aggregates by day and top routes, scoped to the session's account", async () => {
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current.push([
    { day: "2026-07-20", route: "chain-events", request_count: 5 },
    { day: "2026-07-20", route: "chain-events/stats", request_count: 2 },
    { day: "2026-07-19", route: "chain-events", request_count: 3 },
  ]);
  const res = await fetchRoute(
    req("/api/v1/keys/usage", {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.equal(body.window_days, 7);
  // #8609 added `rejected` alongside `count`. The counts themselves are
  // unchanged, which is the property this test has always guarded: the
  // per-day aggregation must not shift when the shape grows.
  assert.deepEqual(body.days, [
    { day: "2026-07-20", count: 7, rejected: 0 },
    { day: "2026-07-19", count: 3, rejected: 0 },
  ]);
  assert.equal(body.top_routes[0].route, "chain-events");
  assert.equal(body.top_routes[0].count, 8);
  assert.ok(sqlCalls.some((c) => /account_id = /.test(c.text)));
});

test("keys usage: 200 with empty arrays when there's no usage yet", async () => {
  const env = baseEnv();
  const token = await sessionToken(7, "5Abc");
  mockQueue.current.push([]);
  const res = await fetchRoute(
    req("/api/v1/keys/usage", {
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.deepEqual(body.days, []);
  assert.deepEqual(body.top_routes, []);
});

// --- POST /api/v1/internal/accounts/tier ------------------------------------

const PROMOTE_TOKEN = "test-tier-promote-token";

test("tier promote: 503 when not provisioned", async () => {
  const env = baseEnv({ ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: undefined });
  const res = await fetchRoute(
    req("/api/v1/internal/accounts/tier", {
      method: "POST",
      body: { ss58: "5X", tier: "unlimited" },
    }),
    env,
  );
  assert.equal(res.status, 503);
});

test("tier promote: 401 when the token is missing or wrong", async () => {
  const env = baseEnv({ ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: PROMOTE_TOKEN });
  const missing = await fetchRoute(
    req("/api/v1/internal/accounts/tier", {
      method: "POST",
      body: { ss58: "5X", tier: "unlimited" },
    }),
    env,
  );
  assert.equal(missing.status, 401);
  const wrong = await fetchRoute(
    req("/api/v1/internal/accounts/tier", {
      method: "POST",
      headers: { "x-account-tier-promote-token": "wrong" },
      body: { ss58: "5X", tier: "unlimited" },
    }),
    env,
  );
  assert.equal(wrong.status, 401);
});

test("tier promote: 400 on unparsable JSON body", async () => {
  const env = baseEnv({ ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: PROMOTE_TOKEN });
  const res = await fetchRoute(
    new Request("https://d/api/v1/internal/accounts/tier", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-account-tier-promote-token": PROMOTE_TOKEN,
      },
      body: "{not json",
    }),
    env,
  );
  assert.equal(res.status, 400);
});

test("tier promote: 400 when ss58 or tier is missing", async () => {
  const env = baseEnv({ ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: PROMOTE_TOKEN });
  const noTier = await fetchRoute(
    req("/api/v1/internal/accounts/tier", {
      method: "POST",
      headers: { "x-account-tier-promote-token": PROMOTE_TOKEN },
      body: { ss58: "5X" },
    }),
    env,
  );
  assert.equal(noTier.status, 400);
  const noSs58 = await fetchRoute(
    req("/api/v1/internal/accounts/tier", {
      method: "POST",
      headers: { "x-account-tier-promote-token": PROMOTE_TOKEN },
      body: { tier: "unlimited" },
    }),
    env,
  );
  assert.equal(noSs58.status, 400);
});

test("tier promote: 404 when no such account exists", async () => {
  const env = baseEnv({ ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: PROMOTE_TOKEN });
  mockQueue.current.push([]); // UPDATE rpc_accounts ... RETURNING -> no row
  const res = await fetchRoute(
    req("/api/v1/internal/accounts/tier", {
      method: "POST",
      headers: { "x-account-tier-promote-token": PROMOTE_TOKEN },
      body: { ss58: "5Gone", tier: "unlimited" },
    }),
    env,
  );
  assert.equal(res.status, 404);
});

test("tier promote: 200 updates the account row and every active Unkey key in place", async () => {
  const env = baseEnv({ ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: PROMOTE_TOKEN });
  mockQueue.current.push([{ id: 9 }]); // UPDATE rpc_accounts RETURNING id
  mockQueue.current.push([
    { unkey_key_id: "key_1" },
    { unkey_key_id: "key_2" },
  ]); // active keys
  const calls: Row[] = [];
  vi.stubGlobal("fetch", async (url: unknown, opts: Row) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ data: {} }) };
  });
  const res = await fetchRoute(
    req("/api/v1/internal/accounts/tier", {
      method: "POST",
      headers: { "x-account-tier-promote-token": PROMOTE_TOKEN },
      body: { ss58: "5Promote", tier: "unlimited" },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.deepEqual(body, {
    ss58: "5Promote",
    tier: "unlimited",
    keys_updated: 2,
    keys_failed: 0,
  });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => c.url.endsWith("keys.updateKey")));
  assert.deepEqual(calls[0].body, {
    keyId: "key_1",
    meta: { tier: "unlimited" },
  });
});

test("tier promote: reports keys_failed when an Unkey update call fails", async () => {
  const env = baseEnv({ ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: PROMOTE_TOKEN });
  mockQueue.current.push([{ id: 9 }]);
  mockQueue.current.push([{ unkey_key_id: "key_1" }]);
  stubUnkeyFetch([{ status: 500 }]);
  const res = await fetchRoute(
    req("/api/v1/internal/accounts/tier", {
      method: "POST",
      headers: { "x-account-tier-promote-token": PROMOTE_TOKEN },
      body: { ss58: "5Promote", tier: "unlimited" },
    }),
    env,
  );
  const body = (await res.json()) as Row;
  assert.equal(body.keys_updated, 0);
  assert.equal(body.keys_failed, 1);
});

test("keys: 503 when no user-state store is bound", async () => {
  const env = baseEnv({ ...NO_NATIVE_WRITERS });
  const token = await sessionToken();
  const res = await fetchRoute(
    req("/api/v1/keys", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(res.status, 503);
});

// #8640: reported from production. `challenge` returned 200 on a deployment
// with no WALLET_SESSION_SECRET, so the UI asked the user for a real wallet
// signature — an extension prompt — for a message `verify` was then guaranteed
// to reject with 503. The two endpoints must agree on the precondition.
test("challenge: 503 when WALLET_SESSION_SECRET is not provisioned", async () => {
  const wallet = makeTestWallet(11);
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    baseEnv({ WALLET_SESSION_SECRET: undefined }),
  );
  assert.equal(res.status, 503);
  const body = (await res.json()) as Row;
  assert.match(String(body.error), /not provisioned/);
});

test("challenge and verify agree: neither mints work the other cannot honour", async () => {
  // The invariant, stated directly: if verify would 503, challenge must not
  // hand back something to sign.
  const wallet = makeTestWallet(12);
  const env = baseEnv({ WALLET_SESSION_SECRET: undefined });
  const challenge = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  const verify = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature: "0x00" },
    }),
    env,
  );
  assert.equal(challenge.status, verify.status);
  assert.equal(challenge.status, 503);
});

// --- #8607: end-to-end key issuance, as one chain ---------------------------
//
// Every step below already has its own unit test. What none of them prove is
// that the steps COMPOSE: that the key a mint hands back is the one the gate
// later honours, that revoking it actually stops that same key working, and
// that our own database never sees the secret at any point along the way.
//
// That composition is the whole subject of this issue -- "implemented but not
// validated end to end, so it is not launched".

test("#8607 e2e: sign in -> mint -> authenticated request -> revoke -> rejected", async () => {
  const env = baseEnv();
  const token = await sessionToken(11, "5Minter");

  // 1. MINT. The session is already proven by sessionToken (the wallet
  //    challenge/verify pair has its own tests above).
  mockQueue.current.push([{ id: 11, tier: "free" }]);
  stubUnkeyFetch([{ data: { keyId: "key_e2e", key: "mg_e2eSecretValue" } }]);
  const minted = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(minted.status, 201);
  const mintedBody = (await minted.json()) as Row;
  const issuedKey = String(mintedBody.key);
  const issuedKeyId = String(mintedBody.key_id);
  assert.match(issuedKey, /^mg_/);

  // 2. THE SECRET NEVER REACHES OUR DATABASE. Not in plaintext, and not as a
  //    hash either -- Unkey holds it and we store only its id. This is
  //    stronger than the issue's "hashed at rest" bar, and asserting it here
  //    is what stops a future change from "helpfully" persisting the key.
  for (const call of sqlCalls) {
    assert.ok(
      !call.values.some((v) => String(v).includes("e2eSecretValue")),
      `the raw secret reached SQL in: ${call.text.slice(0, 80)}`,
    );
    assert.ok(
      !/secret_hash/.test(call.text),
      "no secret_hash is written for Unkey-issued keys",
    );
  }

  // 3. THE GATE HONOURS THAT EXACT KEY. validateApiKey resolves it through the
  //    DATA_API verify route, which is what every tiered surface calls.
  const verifyEnv = baseEnv({
    API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
  });
  mockQueue.current.push([
    {
      account_id: 11,
      tier: "free",
      revoked_at: null,
      unkey_key_id: issuedKeyId,
      owner_id: 11,
      revocation_requested_at: null,
    },
  ]);
  stubUnkeyFetch([
    {
      data: {
        valid: true,
        keyId: issuedKeyId,
        meta: { tier: "free" },
        identity: { externalId: "11" },
      },
    },
  ]);
  const verified = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { key: issuedKey },
    }),
    verifyEnv,
  );
  assert.equal(verified.status, 200);
  assert.equal(((await verified.json()) as Row).valid, true);

  // 4. REVOKE the same key id the mint returned.
  sqlCalls.length = 0;
  mockQueue.current.push(
    [{ id: 1, unkey_key_id: issuedKeyId }],
    [{ unkey_key_id: issuedKeyId }],
  );
  stubUnkeyFetch([{ data: {} }]);
  const revoked = await fetchRoute(
    req(`/api/v1/keys/${issuedKeyId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(revoked.status, 200);
  assert.ok(
    sqlCalls.some((c) => /UPDATE api_keys SET revoked_at/.test(c.text)),
    "the local row is marked revoked",
  );

  // 5. THE REVOKED KEY IS NOW REJECTED. Same key, same verify path.
  mockQueue.current.push([
    {
      account_id: 11,
      tier: "free",
      revoked_at: Date.now(),
      unkey_key_id: issuedKeyId,
    },
  ]);
  stubUnkeyFetch([{ data: { valid: false, code: "DISABLED" } }]);
  const afterRevoke = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { key: issuedKey },
    }),
    verifyEnv,
  );
  assert.equal(afterRevoke.status, 200);
  assert.equal(((await afterRevoke.json()) as Row).valid, false);
});

test("#8607 e2e: the minted secret is shown ONCE and never again", async () => {
  // Show-once is a storage property, not a UI convention: the list endpoint
  // must be structurally incapable of returning the secret, because we do not
  // have it to return.
  const env = baseEnv();
  const token = await sessionToken(11, "5Minter");
  mockQueue.current.push([{ id: 11, tier: "free" }]);
  stubUnkeyFetch([{ data: { keyId: "key_once", key: "mg_shownOnlyOnce" } }]);
  const minted = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(((await minted.json()) as Row).key, "mg_shownOnlyOnce");

  mockQueue.current.push([
    {
      key_id: "key_once",
      tier: "free",
      created_at: 1,
      revoked_at: null,
      last_used_at: null,
    },
  ]);
  const listed = await fetchRoute(
    req("/api/v1/keys", { headers: { authorization: `Bearer ${token}` } }),
    env,
  );
  const body = await listed.text();
  assert.ok(!body.includes("shownOnlyOnce"), "the secret is never re-served");
  const listCall = sqlCalls.find((c) => /SELECT unkey_key_id/.test(c.text));
  assert.ok(listCall, "the list query ran");
  assert.ok(
    !/secret|key_secret|plaintext/i.test(listCall!.text),
    "the list query cannot even select a secret column",
  );
});

test("#8607 e2e: an account can hold MULTIPLE live keys, so rotation never locks anyone out", async () => {
  // Rotation is mint-then-revoke, which is only safe if an account may hold two
  // live keys at once -- otherwise the second mint collides and a caller is
  // forced to revoke their working key BEFORE they have a replacement.
  //
  // Deliberately asserted SEQUENTIALLY rather than with Promise.all: this
  // suite's postgres mock is a shift-based queue, so two in-flight requests
  // consume each other's rows and the "race" would only ever exercise the
  // harness. The property that actually protects rotation is a SCHEMA one --
  // api_keys.account_id carries a plain index, never a unique constraint -- and
  // that is what this pins.
  const env = baseEnv();
  const token = await sessionToken(11, "5Minter");

  mockQueue.current.push([{ id: 11, tier: "free" }]);
  stubUnkeyFetch([{ data: { keyId: "key_a", key: "mg_secretA" } }]);
  const first = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(first.status, 201);

  vi.unstubAllGlobals();
  mockQueue.current.push([{ id: 11, tier: "free" }]);
  stubUnkeyFetch([{ data: { keyId: "key_b", key: "mg_secretB" } }]);
  const second = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(
    second.status,
    201,
    "the second mint is not blocked by the first",
  );

  const ids = [
    String(((await first.json()) as Row).key_id),
    String(((await second.json()) as Row).key_id),
  ].sort();
  assert.deepEqual(ids, ["key_a", "key_b"], "two distinct live keys");
  assert.equal(
    sqlCalls.filter((c) => /INSERT INTO api_keys/.test(c.text)).length,
    2,
    "both rows were written",
  );
});

// --- #11573: account_kind on the four key-scoped write routes ----------------
//
// The three stores key on a bare integer that is an `rpc_accounts` id, with no
// foreign key. `github_accounts` mints its own ids in the same range, so every
// write route has to say WHICH id space it is writing. Absent stays `rpc` --
// what every caller meant before the discriminator -- and an unrecognised
// value is refused rather than defaulted, because silently filing a github id
// under `rpc` is the collision the column exists to end.
test("usage: an explicit account_kind reaches the upsert; an unknown one is a 400", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  mockQueue.current.push([]);
  const ok = await fetchRoute(
    req("/api/v1/internal/keys/usage", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { account_id: 1, route: "mcp", account_kind: "github" },
    }),
    env,
  );
  assert.equal(ok.status, 200);
  const call = sqlCalls.find((c) => /api_key_usage_daily/.test(c.text));
  assert.ok(call, "issued the upsert");
  assert.ok(
    /ON CONFLICT \(account_kind, account_id, day, route\)/.test(call!.text),
  );
  assert.ok(
    call!.values.includes("github"),
    "the kind travelled into the statement",
  );

  sqlCalls.length = 0;
  const bad = await fetchRoute(
    req("/api/v1/internal/keys/usage", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { account_id: 1, route: "mcp", account_kind: "stripe" },
    }),
    env,
  );
  assert.equal(bad.status, 400);
  assert.equal(sqlCalls.length, 0, "an unknown kind never reaches the store");
});

test("quota: an explicit account_kind is spent against its own row; an unknown one is a 400", async () => {
  const env = baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN });
  mockQueue.current.push([{ units_spent: 25 }]);
  const ok = await fetchRoute(
    quotaReq({
      account_id: 7,
      cost: 25,
      limit: 1000,
      account_kind: "github",
    }),
    env,
  );
  assert.equal(ok.status, 200);
  const call = sqlCalls.find((c) => /api_quota_daily/.test(c.text));
  assert.ok(call?.values.includes("github"), "scoped to the github id space");

  sqlCalls.length = 0;
  const bad = await fetchRoute(
    quotaReq({ account_id: 7, cost: 25, limit: 1000, account_kind: "nope" }),
    env,
  );
  assert.equal(bad.status, 400);
  assert.equal(sqlCalls.length, 0);
});

test("block/unblock: account_kind is carried, and an unknown one is a 400", async () => {
  const env = blockEnv();
  mockQueue.current.push([{ id: 1 }], []);
  const blocked = await fetchRoute(
    blockReq("/api/v1/internal/keys/block", {
      account_id: 7,
      reason_code: "abuse_manual",
      account_kind: "github",
    }),
    env,
  );
  assert.equal(blocked.status, 200);
  assert.equal(((await blocked.json()) as Row).account_kind, "github");

  sqlCalls.length = 0;
  const badBlock = await fetchRoute(
    blockReq("/api/v1/internal/keys/block", {
      account_id: 7,
      reason_code: "abuse_manual",
      account_kind: "stripe",
    }),
    env,
  );
  assert.equal(badBlock.status, 400);
  assert.equal(sqlCalls.length, 0);

  sqlCalls.length = 0;
  mockQueue.current.push([{ id: 1 }], []);
  const unblocked = await fetchRoute(
    blockReq("/api/v1/internal/keys/unblock", {
      account_id: 7,
      note: "false positive",
      account_kind: "github",
    }),
    env,
  );
  assert.equal(unblocked.status, 200);
  const upd = sqlCalls.find((c) => /UPDATE api_key_blocks/.test(c.text));
  assert.ok(upd?.values.includes("github"), "scoped the unblock by kind");

  sqlCalls.length = 0;
  const badUnblock = await fetchRoute(
    blockReq("/api/v1/internal/keys/unblock", {
      account_id: 7,
      note: "x",
      account_kind: "stripe",
    }),
    env,
  );
  assert.equal(badUnblock.status, 400);
  assert.equal(sqlCalls.length, 0);
});

// --- Keys and sessions on the producer identity plane -------------
//
// A fake with the plane's own semantics: a session is live only once a login
// opened it, a key authenticates until it is revoked, and an account holds at
// most `limit` active keys. Unkey must never be reached while a plane is bound.

function fakePlane({
  outcome = "authenticated" as PlaneSessionOutcome,
  limit = 64,
  unavailable = false,
} = {}) {
  const calls: string[] = [];
  const sessions = new Set<string>();
  const keys = new Map<
    string,
    {
      key: string;
      createdAt: number;
      expiresAt: number;
      revokedAt: number | null;
    }
  >();
  const down = () => {
    throw new Error("connect ECONNREFUSED");
  };
  const live = (token: string) => {
    if (!sessions.has(token)) throw new PlaneDenied("denied");
  };
  const plane: IdentityPlane = {
    async openWalletSession(_ss58, token) {
      calls.push("openWalletSession");
      if (unavailable) down();
      if (outcome === "authenticated") sessions.add(token);
      return outcome;
    },
    async createApiKey(token) {
      calls.push("createApiKey");
      if (unavailable) down();
      live(token);
      if (
        [...keys.values()].filter((k) => k.revokedAt === null).length >= limit
      )
        throw new PlaneKeyLimit("limit");
      const keyId = crypto.randomUUID();
      const key = `mg_${keyId.replaceAll("-", "")}${"k".repeat(11)}`;
      const createdAt = Date.now();
      keys.set(keyId, {
        key,
        createdAt,
        expiresAt: createdAt + 86_400_000,
        revokedAt: null,
      });
      return { keyId, key, expiresAt: createdAt + 86_400_000 };
    },
    async listApiKeys(token) {
      calls.push("listApiKeys");
      if (unavailable) down();
      live(token);
      return [...keys].map(([keyId, k]) => ({
        keyId,
        createdAt: k.createdAt,
        expiresAt: k.expiresAt,
        revokedAt: k.revokedAt,
      }));
    },
    async revokeApiKey(token, keyId) {
      calls.push("revokeApiKey");
      if (unavailable) down();
      live(token);
      const held = keys.get(keyId);
      if (!held) return false;
      held.revokedAt ??= Date.now();
      return true;
    },
    async authenticateApiKey(rawKey) {
      calls.push("authenticateApiKey");
      if (unavailable) down();
      for (const k of keys.values())
        if (k.key === rawKey && k.revokedAt === null)
          return {
            accountId: "4d1f7b0e-8f3a-4c2d-9b1e-1a2b3c4d5e6f",
            expiresAt: k.expiresAt,
          };
      return null;
    },
  };
  return { plane, calls, sessions, keys };
}

function noProviderFetch() {
  vi.stubGlobal("fetch", async (url: unknown) => {
    throw new Error(
      `no provider call is expected while the plane is bound: ${url}`,
    );
  });
}

async function planeSession(
  fake: ReturnType<typeof fakePlane>,
  accountId = 31,
) {
  const token = await createSessionToken(SESSION_SECRET, {
    accountId,
    ss58: makeTestWallet(31).ss58,
  });
  fake.sessions.add(token);
  return { authorization: `Bearer ${token}` };
}

test("plane: a key is minted, listed and revoked through the plane, never the ledger or Unkey", async () => {
  noProviderFetch();
  const fake = fakePlane();
  const env = baseEnv({ IDENTITY_PLANE: fake.plane });
  const headers = await planeSession(fake);

  const minted = await fetchRoute(
    req("/api/v1/keys", { method: "POST", headers }),
    env,
  );
  assert.equal(minted.status, 201);
  const created = (await minted.json()) as Row;
  assert.match(String(created.key), /^mg_/);
  assert.match(String(created.key_id), /^[0-9a-f-]{36}$/);
  assert.equal(created.tier, "keyed");

  const listed = (await (
    await fetchRoute(req("/api/v1/keys", { headers }), env)
  ).json()) as { keys: Row[] };
  assert.deepEqual(
    listed.keys.map((k) => [k.key_id, k.revocation_state, k.revoked_at]),
    [[created.key_id, "active", null]],
  );
  // The key itself is returned once, at creation, and never listed.
  assert.ok(!JSON.stringify(listed).includes(String(created.key)));

  const revoked = await fetchRoute(
    req(`/api/v1/keys/${created.key_id}`, { method: "DELETE", headers }),
    env,
  );
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), {
    key_id: created.key_id,
    revoked: true,
  });
  const after = (await (
    await fetchRoute(req("/api/v1/keys", { headers }), env)
  ).json()) as { keys: Row[] };
  assert.equal(after.keys[0]!.revocation_state, "revoked");

  const unknown = await fetchRoute(
    req(`/api/v1/keys/${crypto.randomUUID()}`, { method: "DELETE", headers }),
    env,
  );
  assert.equal(unknown.status, 404);
  assert.equal(sqlCalls.length, 0);
});

test("plane: the per-account mint limiter holds before the plane is asked", async () => {
  noProviderFetch();
  const fake = fakePlane();
  const keys: string[] = [];
  const env = baseEnv({
    IDENTITY_PLANE: fake.plane,
    ACCOUNT_KEYS_MINT_RATE_LIMITER: {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: keys.length < 2 };
      },
    },
  });
  const headers = await planeSession(fake);
  const mint = () =>
    fetchRoute(req("/api/v1/keys", { method: "POST", headers }), env);
  assert.equal((await mint()).status, 201);
  const limited = await mint();
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("x-ratelimit-remaining"), "0");
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.deepEqual(keys, ["account-keys-mint:31", "account-keys-mint:31"]);
  assert.equal(fake.calls.filter((call) => call === "createApiKey").length, 1);
  assert.equal(sqlCalls.length, 0);
});

test("plane: a session the plane does not hold is 401, a full account 409, an unreachable plane 503", async () => {
  noProviderFetch();
  const strangers = fakePlane();
  const env = baseEnv({ IDENTITY_PLANE: strangers.plane });
  // A valid session token whose login never opened a plane session.
  const token = await createSessionToken(SESSION_SECRET, {
    accountId: 9,
    ss58: makeTestWallet(9).ss58,
  });
  const denied = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
  );
  assert.equal(denied.status, 401);

  const full = fakePlane({ limit: 0 });
  const fullHeaders = await planeSession(full);
  const refused = await fetchRoute(
    req("/api/v1/keys", { method: "POST", headers: fullHeaders }),
    baseEnv({ IDENTITY_PLANE: full.plane }),
  );
  assert.equal(refused.status, 409);

  const down = fakePlane({ unavailable: true });
  const downHeaders = await planeSession(down);
  for (const request of [
    req("/api/v1/keys", { method: "POST", headers: downHeaders }),
    req("/api/v1/keys", { headers: downHeaders }),
    req(`/api/v1/keys/${crypto.randomUUID()}`, {
      method: "DELETE",
      headers: downHeaders,
    }),
  ]) {
    const res = await fetchRoute(
      request,
      baseEnv({ IDENTITY_PLANE: down.plane }),
    );
    assert.equal(res.status, 503);
  }
  // No session at all is refused before the plane is asked anything.
  const anonymous = fakePlane();
  const none = await fetchRoute(
    req("/api/v1/keys", { method: "POST" }),
    baseEnv({ IDENTITY_PLANE: anonymous.plane }),
  );
  assert.equal(none.status, 401);
  assert.deepEqual(anonymous.calls, []);
});

test("plane: a malformed key id is 400 and never reaches the plane", async () => {
  const fake = fakePlane();
  const headers = await planeSession(fake);
  const res = await fetchRoute(
    req("/api/v1/keys/key_abcdef", { method: "DELETE", headers }),
    baseEnv({ IDENTITY_PLANE: fake.plane }),
  );
  assert.equal(res.status, 400);
  assert.deepEqual(fake.calls, []);
});

test("plane: key status stays on the serving tables, keyed by the session's account", async () => {
  const fake = fakePlane();
  const headers = await planeSession(fake, 31);
  mockQueue.current.push([]);
  const res = await fetchRoute(
    req("/api/v1/keys/status", { headers }),
    baseEnv({ IDENTITY_PLANE: fake.plane }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { blocked: false });
  assert.deepEqual(fake.calls, []);
  assert.ok(sqlCalls.some((c) => /FROM api_key_blocks/.test(c.text)));
});

test("plane: the internal verify answers the plane's verdict with its plane account and no serving account, and fails closed", async () => {
  noProviderFetch();
  const fake = fakePlane();
  const env = baseEnv({
    IDENTITY_PLANE: fake.plane,
    API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
  });
  const headers = await planeSession(fake);
  const created = (await (
    await fetchRoute(req("/api/v1/keys", { method: "POST", headers }), env)
  ).json()) as Row;
  const verify = (key: string, target = env) =>
    fetchRoute(
      req("/api/v1/internal/keys/verify", {
        method: "POST",
        headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
        body: { key },
      }),
      target,
    );

  const valid = await verify(String(created.key));
  assert.equal(valid.status, 200);
  assert.equal(valid.headers.get("cache-control"), "no-store");
  assert.deepEqual(await valid.json(), {
    valid: true,
    code: "VALID",
    tier: null,
    accountId: null,
    planeAccountId: "4d1f7b0e-8f3a-4c2d-9b1e-1a2b3c4d5e6f",
    plane: true,
  });

  await fetchRoute(
    req(`/api/v1/keys/${created.key_id}`, { method: "DELETE", headers }),
    env,
  );
  // The fleet's shape: a plane and a placeholder Unkey root key. A key the
  // plane does not hold is NOT_FOUND, and Unkey is never asked.
  const fleet = baseEnv({
    IDENTITY_PLANE: fake.plane,
    API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
    UNKEY_ROOT_KEY: "0123456789abcdef0123456789abcdef",
  });
  assert.deepEqual(await (await verify(String(created.key), fleet)).json(), {
    valid: false,
    code: "NOT_FOUND",
  });

  // A plane that cannot answer is UNAVAILABLE, never NOT_FOUND.
  const down = fakePlane({ unavailable: true });
  const unreachable = await verify(
    String(created.key),
    baseEnv({
      IDENTITY_PLANE: down.plane,
      API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
      UNKEY_ROOT_KEY: "0123456789abcdef0123456789abcdef",
    }),
  );
  assert.equal(unreachable.status, 503);
  assert.deepEqual(await unreachable.json(), {
    valid: false,
    code: "UNAVAILABLE",
  });
});

test("plane, then Unkey: a key the plane does not hold is Unkey's to answer only with a real root key", async () => {
  const fake = fakePlane();
  const verify = (env: DataApiWorkerEnv) =>
    fetchRoute(
      req("/api/v1/internal/keys/verify", {
        method: "POST",
        headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
        body: { key: "mg_preCutoverUnkeyKey000" },
      }),
      env,
    );
  const env = baseEnv({
    IDENTITY_PLANE: fake.plane,
    API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
  });
  // Unkey says the key is live: on a deployment with no native account store
  // the ledger guard still runs, as before.
  stubUnkeyFetch([
    {
      data: {
        valid: true,
        code: "VALID",
        keyId: "key_legacy",
        meta: { tier: "free" },
        identity: { externalId: "42" },
      },
    },
  ]);
  mockQueue.current.push([
    {
      account_id: 42,
      revocation_requested_at: null,
      revoked_at: null,
      owner_id: 42,
    },
  ]);
  const live = await verify(env);
  assert.equal(live.status, 200);
  assert.equal(((await live.json()) as Row).valid, true);
  assert.deepEqual(fake.calls, ["authenticateApiKey"]);

  // Unkey rejects it.
  stubUnkeyFetch([{ data: { valid: false, code: "NOT_FOUND" } }]);
  assert.deepEqual(await (await verify(env)).json(), {
    valid: false,
    code: "NOT_FOUND",
    tier: null,
    accountId: null,
  });

  // The plane could not answer and Unkey does not hold the key: it may still
  // be the plane's, so there is no verdict.
  const down = fakePlane({ unavailable: true });
  stubUnkeyFetch([{ data: { valid: false, code: "NOT_FOUND" } }]);
  const unknown = await verify(
    baseEnv({
      IDENTITY_PLANE: down.plane,
      API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
    }),
  );
  assert.equal(unknown.status, 503);
  assert.deepEqual(await unknown.json(), {
    valid: false,
    code: "UNAVAILABLE",
  });
  // But Unkey's revocation is a verdict either way.
  stubUnkeyFetch([{ data: { valid: false, code: "DISABLED" } }]);
  assert.equal(
    (
      (await (
        await verify(
          baseEnv({
            IDENTITY_PLANE: fakePlane({ unavailable: true }).plane,
            API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
          }),
        )
      ).json()) as Row
    ).code,
    "DISABLED",
  );
});

test("on the native store, an Unkey-verified pre-cutover key names no account and skips the ledger the native database does not hold", async () => {
  const state = createNativeAccountState({
    async transaction() {
      throw new Error("no statement is expected");
    },
  });
  stubUnkeyFetch([
    {
      data: {
        valid: true,
        code: "VALID",
        keyId: "key_legacy",
        meta: { tier: "pro" },
        identity: { externalId: "42" },
      },
    },
  ]);
  const res = await fetchRoute(
    req("/api/v1/internal/keys/verify", {
      method: "POST",
      headers: { "x-api-key-lookup-token": LOOKUP_TOKEN },
      body: { key: "mg_preCutoverUnkeyKey000" },
    }),
    baseEnv({
      API_KEY_LOOKUP_INTERNAL_TOKEN: LOOKUP_TOKEN,
      ACCOUNT_STATE_STORE: state,
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  // Its externalId is an id of the retired Worker database: attributing it
  // here would hand the holder another account's usage and quota.
  assert.deepEqual(await res.json(), {
    valid: true,
    code: "VALID",
    tier: null,
    accountId: null,
    keyId: "key_legacy",
    managed: false,
  });
  assert.equal(sqlCalls.length, 0);
});

async function walletLogin(env: DataApiWorkerEnv, seedByte: number) {
  const wallet = makeTestWallet(seedByte);
  mockQueue.current.push([{ id: 42, ss58: wallet.ss58, tier: "free" }]);
  const challengeRes = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  const { message } = (await challengeRes.json()) as Row;
  const signature = bytesToHex(
    sr25519Sign(wallet.secretKey, new TextEncoder().encode(String(message))),
  );
  return fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature },
    }),
    env,
  );
}

test("verify on the native store signs the wallet's user in, and opens a session for its id", async () => {
  const wallet = makeTestWallet(11);
  const statements: { text: string; values: unknown[] }[] = [];
  const state = createNativeAccountState({
    async transaction(callback) {
      return callback({
        async query<Row>() {
          return [] as Row[];
        },
        async first<Row>(text: string, values: unknown[] = []) {
          statements.push({ text, values });
          return (
            text.startsWith("INSERT")
              ? { id: "77", ss58: wallet.ss58, tier: "community" }
              : null
          ) as Row | null;
        },
        async run() {
          return { changes: 0 };
        },
      });
    },
  });
  const env = baseEnv({ ACCOUNT_STATE_STORE: state });
  const challengeRes = await fetchRoute(
    req("/api/v1/auth/wallet/challenge", {
      method: "POST",
      body: { ss58: wallet.ss58 },
    }),
    env,
  );
  const { message } = (await challengeRes.json()) as Row;
  const signature = bytesToHex(
    sr25519Sign(wallet.secretKey, new TextEncoder().encode(String(message))),
  );
  const res = await fetchRoute(
    req("/api/v1/auth/wallet/verify", {
      method: "POST",
      body: { ss58: wallet.ss58, signature },
    }),
    env,
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.deepEqual(body.account, {
    id: 77,
    ss58: wallet.ss58,
    tier: "community",
  });
  // The users table, never the old sign-in table and never a SQL runner.
  assert.match(statements[0]!.text, /^INSERT INTO app\.users /);
  assert.equal(sqlCalls.length, 0);
  const session = await fetchRoute(
    req("/api/v1/keys/status", {
      headers: { authorization: `Bearer ${String(body.session_token)}` },
    }),
    env,
  );
  assert.deepEqual(await session.json(), { blocked: false });
  assert.deepEqual(statements.at(-1)!.values, ["rpc", 77]);
});

test("verify on the plane: the session token opens the plane session the key routes then accept", async () => {
  noProviderFetch();
  const fake = fakePlane();
  const env = baseEnv({ IDENTITY_PLANE: fake.plane });
  const res = await walletLogin(env, 8);
  assert.equal(res.status, 200);
  const { session_token } = (await res.json()) as Row;
  assert.ok(fake.sessions.has(String(session_token)));
  const minted = await fetchRoute(
    req("/api/v1/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${session_token}` },
    }),
    env,
  );
  assert.equal(minted.status, 201);
});

test("verify on the plane: a disabled account is 403 and an unreachable plane 503, neither with a token", async () => {
  const blocked = await walletLogin(
    baseEnv({ IDENTITY_PLANE: fakePlane({ outcome: "blocked" }).plane }),
    9,
  );
  assert.equal(blocked.status, 403);
  assert.ok(!("session_token" in ((await blocked.json()) as Row)));

  const down = await walletLogin(
    baseEnv({ IDENTITY_PLANE: fakePlane({ unavailable: true }).plane }),
    10,
  );
  assert.equal(down.status, 503);
  assert.ok(!("session_token" in ((await down.json()) as Row)));
});
