import assert from "node:assert/strict";
import { test } from "vitest";
import worker from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import type { AccountStateStore } from "../src/account-state-store.ts";
import type { PgSql } from "../src/pg-sql.ts";
import { createSessionToken } from "../src/wallet-auth.ts";
import { applyTieredRateLimit } from "../workers/tiered-rate-limit.ts";
import { applyQuotaSpend } from "../src/daily-quota.ts";
import type {
  AccountApiKey,
  AccountApiKeyStore,
} from "../src/account-api-keys.ts";
import { PlaneDenied, type IdentityPlane } from "../src/identity-plane.ts";

function fixture() {
  const calls: { name: string; value: unknown }[] = [];
  const sql: PgSql = Object.assign(
    async <Row>(strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      calls.push({ name: "sql", value: { text, values } });
      if (
        text.includes("SELECT account_id,reason_code") ||
        text.includes("SELECT account_kind, account_id")
      )
        return [] as Row[];
      if (text.includes("SELECT units_spent"))
        return [{ units_spent: 2 }] as Row[];
      if (text.includes("SELECT tier")) return [{ tier: "paid" }] as Row[];
      if (text.includes("FROM account_api_keys")) return [{ n: 2 }] as Row[];
      return [{ id: 1, github_login: "fixture", tier: "free" }] as Row[];
    },
    { unsafe: async <Row>() => [] as Row[] },
  );
  // The account key store: one account's keys in memory, and a switch that
  // makes every call fail as the pool at capacity does.
  const held = new Map<string, AccountApiKey & { accountId: number }>();
  const keyStore = { failing: false, minted: 0, outcome: "ok" as string };
  const failIf = () => {
    if (keyStore.failing) throw new Error("PostgreSQL runtime is at capacity");
  };
  const keys: AccountApiKeyStore = {
    async mint(accountId) {
      calls.push({ name: "mint", value: accountId });
      failIf();
      if (keyStore.outcome !== "ok")
        return {
          ok: false,
          reason: keyStore.outcome as "limit" | "no_account",
        };
      const keyId = (++keyStore.minted).toString(16).padStart(16, "0");
      held.set(keyId, {
        keyId,
        accountId,
        tier: "free",
        createdAt: 1000 + keyStore.minted,
        lastUsedAt: null,
        revokedAt: null,
      });
      return {
        ok: true,
        key: `mg_${keyId}_${"ab".repeat(32)}`,
        keyId,
        tier: "free",
        createdAt: 1000 + keyStore.minted,
      };
    },
    async list(accountId) {
      calls.push({ name: "list", value: accountId });
      failIf();
      return [...held.values()]
        .filter((key) => key.accountId === accountId)
        .map(({ accountId: _owner, ...key }) => key);
    },
    async revoke(accountId, keyId) {
      calls.push({ name: "revoke", value: [accountId, keyId] });
      failIf();
      const key = held.get(keyId);
      if (!key || key.accountId !== accountId) return false;
      key.revokedAt ??= 5000;
      return true;
    },
    async authenticate() {
      throw new Error("not used by the routes");
    },
  };
  const state: AccountStateStore = {
    keys,
    sql,
    usage: {
      async increment(value) {
        calls.push({ name: "increment", value });
      },
      async writeRollup(value) {
        calls.push({ name: "rollupWrite", value });
      },
      async accountRows(...value) {
        calls.push({ name: "accountRows", value });
        return [
          {
            day: "2026-11-04",
            route: "/fixture",
            request_count: 1,
            rejected_count: 0,
          },
        ];
      },
      async anomalyRows(value) {
        calls.push({ name: "anomalyRows", value });
        return [];
      },
      async rollupRows(...value) {
        calls.push({ name: "rollupRows", value });
        return [{ cost_shape: "edge", request_count: 1, keyed_count: 1 }];
      },
    },
    quota: {
      async spend(value) {
        calls.push({ name: "quota", value });
        return applyQuotaSpend(0, value.cost, value.limit, value.nowMs);
      },
    },
    blocks: {
      async read(...value) {
        calls.push({ name: "block", value });
        return {
          blocked: true,
          reasonCode: "abuse_manual",
          message: "blocked",
        };
      },
    },
  };
  const env = {
    ...dataApiEnv({
      API_KEY_LOOKUP_INTERNAL_TOKEN: "fixture-internal",
      API_KEY_BLOCK_INTERNAL_TOKEN: "fixture-block",
      WALLET_SESSION_SECRET: "fixture-session",
    }),
    ACCOUNT_STATE_STORE: state,
    CONTROL_KV_STORE: {
      async put() {
        calls.push({ name: "snapshot", value: null });
      },
      async get() {
        return null;
      },
      async delete() {},
      async list() {
        return { keys: [], list_complete: true };
      },
      async consume() {
        return null;
      },
    },
  };
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const request = (
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ) =>
    worker.fetch(
      new Request(`https://fixture.test/api/v1/${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
      ctx,
    );
  return { state, env, calls, request, keyStore, held };
}

test("native account routes select complete usage, quota and identity capabilities", async () => {
  const f = fixture(),
    internal = { "x-api-key-lookup-token": "fixture-internal" };
  assert.equal(
    (
      await f.request(
        "auth/github/upsert-account",
        { github_user_id: 1, github_login: "fixture" },
        internal,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await f.request(
        "internal/keys/usage",
        { account_id: 1, route: "/fixture" },
        internal,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await f.request(
        "internal/keys/quota",
        { account_id: 1, cost: 1, limit: 10 },
        internal,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await f.request(
        "internal/usage-rollup",
        {
          buckets: [
            null,
            {
              day: "2026-11-04",
              family: "fixture",
              cost_shape: "edge",
              request_count: 2,
              keyed_count: 1,
            },
          ],
        },
        internal,
      )
    ).status,
    200,
  );
  for (const group of ["family", "shape"])
    assert.equal(
      (
        await f.request(
          `internal/usage-rollup?group_by=${group}`,
          undefined,
          internal,
        )
      ).status,
      200,
    );
  assert.equal(
    (
      await f.request("internal/keys/anomalies", undefined, {
        "x-api-key-block-token": "fixture-block",
      })
    ).status,
    200,
  );
  const token = await createSessionToken("fixture-session", {
    accountId: 1,
    ss58: "fixture",
  });
  assert.equal(
    (
      await f.request("keys/usage", undefined, {
        authorization: `Bearer ${token}`,
      })
    ).status,
    200,
  );
  // Key management runs on the native key store.
  const keysResponse = await f.request("keys", undefined, {
    authorization: `Bearer ${token}`,
  });
  assert.equal(keysResponse.status, 200);
  assert.deepEqual(await keysResponse.json(), { keys: [] });
  // The Unkey ledger's state route has no native ledger to read, and says so
  // before anything is asked of it.
  const ledger = await f.request(
    "internal/keys/state",
    { keyId: "key_fixture", accountId: 1 },
    internal,
  );
  assert.equal(ledger.status, 503);
  assert.match(JSON.stringify(await ledger.json()), /Unkey key ledger/);
  assert.equal(
    (
      await f.request(
        "internal/keys/block",
        { account_id: 1, reason_code: "abuse_manual", note: "fixture" },
        { "x-api-key-block-token": "fixture-block" },
      )
    ).status,
    200,
  );
  for (const name of [
    "increment",
    "quota",
    "rollupWrite",
    "rollupRows",
    "anomalyRows",
    "accountRows",
    "snapshot",
  ])
    assert.ok(
      f.calls.some((call) => call.name === name),
      name,
    );
});

test("malformed native account presence cannot restore another store", async () => {
  const f = fixture();
  const response = await worker.fetch(
    new Request("https://fixture.test/api/v1/auth/github/upsert-account", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key-lookup-token": "fixture-internal",
      },
      body: JSON.stringify({ github_user_id: 1, github_login: "fixture" }),
    }),
    { ...f.env, ACCOUNT_STATE_STORE: {} } as unknown as DataApiEnv,
    { waitUntil() {} } as unknown as ExecutionContext,
  );
  assert.equal(response.status, 502);
  assert.equal(f.calls.length, 0);
});

test("native account state supplies durable block authority to the request gate", async () => {
  const f = fixture();
  const result = await applyTieredRateLimit(
    new Request("https://fixture.test/api/v1/fixture"),
    f.env as unknown as Env,
    {
      anonymous: { envVar: "ANON", limit: 10, windowSeconds: 60 },
      keyed: { envVar: "KEYED", limit: 100, windowSeconds: 60 },
      keyPrefix: "fixture",
    },
    { oauthIdentity: { accountId: 1, tier: "paid" } },
  );
  assert.equal(result.allowed, false);
  assert.equal(f.calls.filter((call) => call.name === "block").length, 1);
});

async function session(accountId = 1) {
  const token = await createSessionToken("fixture-session", {
    accountId,
    ss58: "fixture",
  });
  return { authorization: `Bearer ${token}` };
}

function call(
  f: ReturnType<typeof fixture>,
  path: string,
  method: string,
  headers: Record<string, string>,
  env: object = f.env,
) {
  return worker.fetch(
    new Request(`https://fixture.test/api/v1/${path}`, { method, headers }),
    env as unknown as DataApiEnv,
    { waitUntil() {} } as unknown as ExecutionContext,
  );
}

test("native keys: a key is minted once, listed with its account's tier and revoked, all in the store", async () => {
  const f = fixture();
  const headers = await session(1);
  const minted = await call(f, "keys", "POST", headers);
  assert.equal(minted.status, 201);
  const created = (await minted.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(created).sort(), [
    "created_at",
    "expires_at",
    "key",
    "key_id",
    "tier",
  ]);
  assert.match(String(created.key), /^mg_[0-9a-f]{16}_[0-9a-f]{64}$/);
  assert.equal(created.expires_at, null);

  const listed = (await (await call(f, "keys", "GET", headers)).json()) as {
    keys: Record<string, unknown>[];
  };
  assert.deepEqual(listed.keys, [
    {
      key_id: created.key_id,
      tier: "free",
      created_at: created.created_at,
      expires_at: null,
      revoked_at: null,
      revocation_requested_at: null,
      last_used_at: null,
      revocation_state: "active",
    },
  ]);
  // The key itself is returned once and never listed.
  assert.ok(!JSON.stringify(listed).includes(String(created.key)));

  const revoked = await call(f, `keys/${created.key_id}`, "DELETE", headers);
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), {
    key_id: created.key_id,
    revoked: true,
  });
  const after = (await (await call(f, "keys", "GET", headers)).json()) as {
    keys: Record<string, unknown>[];
  };
  assert.equal(after.keys[0]!.revocation_state, "revoked");
  // Another account cannot revoke it, nor can an id the account does not hold.
  assert.equal(
    (await call(f, `keys/${created.key_id}`, "DELETE", await session(2)))
      .status,
    404,
  );
  assert.equal(
    (await call(f, "keys/ffffffffffffffff", "DELETE", headers)).status,
    404,
  );
});

test("native keys: the mint limiter, a full account, a missing account and a failing store each refuse with their own status", async () => {
  const f = fixture();
  const headers = await session(1);
  const limiter: string[] = [];
  const limited = await call(f, "keys", "POST", headers, {
    ...f.env,
    ACCOUNT_KEYS_MINT_RATE_LIMITER: {
      async limit({ key }: { key: string }) {
        limiter.push(key);
        return { success: false };
      },
    },
  });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("x-ratelimit-remaining"), "0");
  assert.deepEqual(limiter, ["account-keys-mint:1"]);
  assert.ok(!f.calls.some((c) => c.name === "mint"));

  f.keyStore.outcome = "limit";
  assert.equal((await call(f, "keys", "POST", headers)).status, 409);
  f.keyStore.outcome = "no_account";
  assert.equal((await call(f, "keys", "POST", headers)).status, 404);
  f.keyStore.outcome = "ok";

  f.keyStore.failing = true;
  for (const [path, method] of [
    ["keys", "POST"],
    ["keys", "GET"],
    ["keys/0123456789abcdef", "DELETE"],
  ] as const) {
    const res = await call(f, path, method, headers);
    assert.equal(res.status, 503, `${method} ${path}`);
    assert.match(JSON.stringify(await res.json()), /key store is unavailable/);
  }

  // No session is refused before the store is asked anything.
  const before = f.calls.length;
  assert.equal((await call(f, "keys", "POST", {})).status, 401);
  assert.equal(f.calls.length, before);
});

test("native keys: a key id in neither store's form is 400, and a plane id is the plane's only while one is bound", async () => {
  const f = fixture();
  const headers = await session(1);
  for (const id of ["key_abcdef", "0123", crypto.randomUUID()])
    assert.equal((await call(f, `keys/${id}`, "DELETE", headers)).status, 400);
  assert.ok(!f.calls.some((c) => c.name === "revoke"));
});

function fakePlane(behaviour: {
  list?: () => Promise<Awaited<ReturnType<IdentityPlane["listApiKeys"]>>>;
  revoke?: () => Promise<boolean>;
}): IdentityPlane & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async openWalletSession() {
      return "authenticated";
    },
    async createApiKey() {
      asked.push("createApiKey");
      throw new Error("the store mints; the plane never does here");
    },
    async listApiKeys() {
      asked.push("listApiKeys");
      return behaviour.list ? behaviour.list() : [];
    },
    async revokeApiKey() {
      asked.push("revokeApiKey");
      return behaviour.revoke ? behaviour.revoke() : false;
    },
    async authenticateApiKey() {
      return null;
    },
  };
}

test("native keys beside a plane: the store mints, the list shows both stores' keys, and a plane key is revoked by the plane", async () => {
  const f = fixture();
  const headers = await session(1);
  const planeKeyId = crypto.randomUUID();
  const plane = fakePlane({
    list: async () => [
      {
        keyId: planeKeyId,
        createdAt: 10,
        expiresAt: 20,
        revokedAt: null,
      },
    ],
    revoke: async () => true,
  });
  const env = { ...f.env, IDENTITY_PLANE: plane };
  assert.equal((await call(f, "keys", "POST", headers, env)).status, 201);
  const listed = (await (
    await call(f, "keys", "GET", headers, env)
  ).json()) as {
    keys: Record<string, unknown>[];
  };
  assert.deepEqual(
    listed.keys.map((key) => [key.key_id, key.tier, key.expires_at]),
    [
      ["0000000000000001", "free", null],
      [planeKeyId, "keyed", 20],
    ],
  );
  const revoked = await call(f, `keys/${planeKeyId}`, "DELETE", headers, env);
  assert.equal(revoked.status, 200);
  assert.deepEqual(plane.asked, ["listApiKeys", "revokeApiKey"]);

  const unknown = fakePlane({ revoke: async () => false });
  assert.equal(
    (
      await call(f, `keys/${planeKeyId}`, "DELETE", headers, {
        ...f.env,
        IDENTITY_PLANE: unknown,
      })
    ).status,
    404,
  );
});

test("native keys beside a plane: a plane that cannot answer fails the list and its revocation, never hides its keys", async () => {
  const f = fixture();
  const headers = await session(1);
  const down = fakePlane({
    list: async () => {
      throw new Error("plane unreachable");
    },
    revoke: async () => {
      throw new PlaneDenied("not live");
    },
  });
  const env = { ...f.env, IDENTITY_PLANE: down };
  assert.equal((await call(f, "keys", "GET", headers, env)).status, 503);
  assert.equal(
    (await call(f, `keys/${crypto.randomUUID()}`, "DELETE", headers, env))
      .status,
    401,
  );
});

test("native tier promotion moves the account, and every live key with it", async () => {
  const f = fixture();
  const promote = (body: object) =>
    worker.fetch(
      new Request("https://fixture.test/api/v1/internal/accounts/tier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-account-tier-promote-token": "fixture-tier",
        },
        body: JSON.stringify(body),
      }),
      { ...f.env, ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: "fixture-tier" },
      { waitUntil() {} } as unknown as ExecutionContext,
    );
  const res = await promote({ ss58: "fixture", tier: "paid" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ss58: "fixture",
    tier: "paid",
    keys_updated: 2,
    keys_failed: 0,
  });
  const statements = f.calls
    .filter((c) => c.name === "sql")
    .map((c) => (c.value as { text: string }).text);
  assert.ok(statements.some((t) => /UPDATE rpc_accounts SET tier/.test(t)));
  assert.ok(statements.some((t) => /FROM account_api_keys/.test(t)));
  assert.ok(!statements.some((t) => /FROM api_keys/.test(t)));
});

test("native tier promotion: an unknown address is 404, and an account with no live keys moves none", async () => {
  const f = fixture();
  const promote = async (rows: (text: string) => unknown[]) => {
    const sql = Object.assign(
      async <Row>(strings: TemplateStringsArray) =>
        rows(strings.join("?")) as Row[],
      { unsafe: async <Row>() => [] as Row[] },
    ) as unknown as PgSql;
    return worker.fetch(
      new Request("https://fixture.test/api/v1/internal/accounts/tier", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-account-tier-promote-token": "fixture-tier",
        },
        body: JSON.stringify({ ss58: "fixture", tier: "paid" }),
      }),
      {
        ...f.env,
        ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: "fixture-tier",
        ACCOUNT_STATE_STORE: { ...f.state, sql },
      } as unknown as DataApiEnv,
      { waitUntil() {} } as unknown as ExecutionContext,
    );
  };
  const unknown = await promote(() => []);
  assert.equal(unknown.status, 404);
  const none = await promote((text) =>
    text.includes("UPDATE rpc_accounts") ? [{ id: 1 }] : [],
  );
  assert.equal(none.status, 200);
  assert.equal(
    ((await none.json()) as { keys_updated: number }).keys_updated,
    0,
  );
});
