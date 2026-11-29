// workers/data-api.ts's two internal routes for wallet sign-in on the OAuth
// authorization server (src/wallet-oauth.ts):
//
//   POST /api/v1/internal/accounts/rpc/upsert  { ss58 }       -> the account row
//   POST /api/v1/internal/accounts/rpc/tier    { account_id } -> its current tier
//
// Reached only over the DATA_API service binding, behind the same internal-
// token gate as the GitHub pair (tests/github-account-upsert-route.test.ts,
// whose pg double and queue this mirrors).
import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";
import { wireQueuedPg } from "./user-state-store-queue.ts";
import type { Row } from "./row-type.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

const mockQueue: { current: Row[][] } = { current: [] };
const sqlCalls: Array<{ text: string; values: unknown[] }> = [];
const failNextQuery = { error: null as Error | null };
wireQueuedPg(pg.control, { mockQueue, sqlCalls, failNextQuery });

const { default: worker } = await import("../workers/data-api.ts");

const INTERNAL_TOKEN = "test-lookup-token";
const SS58 = encodeAccountId32(Uint8Array.from({ length: 32 }, (_, i) => i))!;
// The same key under another network's prefix: a valid ss58, not a Bittensor
// address.
const POLKADOT = encodeAccountId32(
  Uint8Array.from({ length: 32 }, (_, i) => i),
  0,
)!;

function baseEnv(overrides = {}) {
  return {
    ...pgMockEnv(),
    API_KEY_LOOKUP_INTERNAL_TOKEN: INTERNAL_TOKEN,
    ...overrides,
  };
}

beforeEach(() => {
  mockQueue.current = [];
  sqlCalls.length = 0;
  failNextQuery.error = null;
});

function req(
  path: "upsert" | "tier",
  body: Row | string,
  token: string | null = INTERNAL_TOKEN,
) {
  return new Request(`https://d/api/v1/internal/accounts/rpc/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === null ? {} : { "x-api-key-lookup-token": token }),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function fetchRoute(request: Request, env: Row) {
  return worker.fetch(request, dataApiEnv(env), {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext);
}

test("upsert: the wallet's rpc_accounts row, the same row the RPC login writes", async () => {
  mockQueue.current.push([{ id: 7, ss58: SS58, tier: "free" }]);
  const res = await fetchRoute(req("upsert", { ss58: SS58 }), baseEnv());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: 7, ss58: SS58, tier: "free" });
  const call = sqlCalls.find((c) => /INSERT INTO rpc_accounts/.test(c.text));
  assert.ok(call, "wrote rpc_accounts");
  assert.match(call!.text, /ON CONFLICT \(ss58\) DO UPDATE SET last_login_at/);
  assert.equal(call!.values[0], SS58);
});

test("upsert: only a Bittensor address is written", async () => {
  for (const ss58 of ["not-an-address", POLKADOT, 42, undefined]) {
    sqlCalls.length = 0;
    const res = await fetchRoute(req("upsert", { ss58 } as Row), baseEnv());
    assert.equal(res.status, 400, String(ss58));
    assert.deepEqual(sqlCalls, [], "no write for a refused address");
  }
});

test("upsert: a malformed body is refused before any write", async () => {
  const res = await fetchRoute(req("upsert", "not json"), baseEnv());
  assert.equal(res.status, 400);
  assert.deepEqual(sqlCalls, []);
});

test("both routes: 503 unprovisioned, 401 without the right token, and no query either way", async () => {
  for (const path of ["upsert", "tier"] as const) {
    const body = path === "upsert" ? { ss58: SS58 } : { account_id: 7 };
    const unprovisioned = await fetchRoute(
      req(path, body),
      baseEnv({ API_KEY_LOOKUP_INTERNAL_TOKEN: undefined }),
    );
    assert.equal(unprovisioned.status, 503, path);
    for (const token of [null, "not-the-secret"]) {
      const refused = await fetchRoute(req(path, body, token), baseEnv());
      assert.equal(refused.status, 401, `${path} ${String(token)}`);
    }
    assert.deepEqual(sqlCalls, [], path);
  }
});

test("tier: the wallet account's current tier, read from rpc_accounts", async () => {
  mockQueue.current.push([{ tier: "paid" }]);
  const res = await fetchRoute(req("tier", { account_id: 7 }), baseEnv());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { found: true, tier: "paid" });
  const call = sqlCalls.find((c) => /rpc_accounts/.test(c.text));
  assert.ok(call, "queried rpc_accounts");
  assert.match(call!.text, /SELECT tier FROM rpc_accounts WHERE id = /);
  assert.deepEqual(call!.values, [7]);
});

test("tier: an unknown account is not found, never a default tier", async () => {
  mockQueue.current.push([]);
  const res = await fetchRoute(req("tier", { account_id: 999 }), baseEnv());
  assert.deepEqual(await res.json(), { found: false });
});

test("tier: an unreadable id is not found and never reaches the query", async () => {
  for (const account_id of ["abc", 1.5, null, 0, -3]) {
    sqlCalls.length = 0;
    const res = await fetchRoute(req("tier", { account_id }), baseEnv());
    assert.deepEqual(await res.json(), { found: false }, String(account_id));
    assert.equal(sqlCalls.length, 0);
  }
  const malformed = await fetchRoute(req("tier", "not json"), baseEnv());
  assert.equal(malformed.status, 400);
});

test("only a POST reaches either route", async () => {
  for (const path of ["upsert", "tier"]) {
    const res = await fetchRoute(
      new Request(`https://d/api/v1/internal/accounts/rpc/${path}`, {
        method: "GET",
        headers: { "x-api-key-lookup-token": INTERNAL_TOKEN },
      }),
      baseEnv(),
    );
    assert.notEqual(res.status, 200, path);
  }
  assert.deepEqual(sqlCalls, []);
});
