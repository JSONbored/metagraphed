import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Client } from "pg";
import { getPublicKey, secretFromSeed, sign } from "@scure/sr25519";
import worker from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import { createNativeAccountState } from "../src/native-account-state.ts";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createPgKv } from "../src/pg-kv.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { pg18Reference } from "./helpers/pg18-reference.ts";

test("native wallet, GitHub, key, tier, usage and block HTTP lifecycles on the typed tables answer the recorded bytes", async () => {
  const connectionString = pg18FixtureUrl().toString();
  const control = new Client({
    connectionString,
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  });
  const runtime = createPgStoreRuntime({
    connectionString,
    maxConnections: 4,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 5000,
    onIdleError() {},
  });
  const reference = pg18Reference("pg-account-http");
  const now = Date.now(),
    originalNow = Date.now,
    originalFetch = globalThis.fetch;
  // The D1 answers were recorded at RECORDED_NOW. The stores compare their
  // receipts' expiries with the database's own clock, so the run keeps its
  // real one, and the instant and days the answers derive from it (block
  // stamps, quota resets, usage windows) are this run's.
  const RECORDED_NOW = 1796249843667,
    DAY = 86_400_000;
  const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
  const rebased = new Map([
    [String(RECORDED_NOW), String(now)],
    [dayOf(RECORDED_NOW - 30 * DAY), dayOf(now - 30 * DAY)],
    [dayOf(RECORDED_NOW), dayOf(now)],
    [dayOf(RECORDED_NOW + DAY), dayOf(now + DAY)],
  ]);
  const recorded = (label: string) => {
    const answer = reference.next(label) as { status: number; text: string };
    return {
      status: answer.status,
      text: answer.text.replace(
        new RegExp([...rebased.keys()].join("|"), "g"),
        (match) => rebased.get(match)!,
      ),
    };
  };
  let ownApp = false,
    ownAuth = false;
  try {
    await control.connect();
    assert.equal(
      (await control.query("SHOW server_version_num")).rows[0]
        .server_version_num,
      "180006",
    );
    ownApp =
      (await control.query("SELECT 1 FROM pg_namespace WHERE nspname='app'"))
        .rowCount === 0;
    ownAuth =
      (await control.query("SELECT 1 FROM pg_namespace WHERE nspname='auth'"))
        .rowCount === 0;
    assert.ok(ownApp && ownAuth, "requires disposable fixture");
    // Composed reality (infra#820, producer-first): app.api_keys is the
    // PRODUCER'S shape before the serving load phase lands, 0010 skips its
    // staging twin where it exists, and 0056's shape-guard leaves the
    // producer table standing. This suite proves account parity on that
    // schema, not the retired one.
    await control.query("CREATE SCHEMA app");
    await control.query(
      `CREATE TABLE app.api_keys (
         key_id uuid PRIMARY KEY,
         account_id uuid NOT NULL,
         token_digest text NOT NULL UNIQUE,
         expires_at timestamptz NOT NULL
       )`,
    );
    for (const name of [
      "0010_account_state.sql",
      "0033_account_numeric.sql",
      "0035_usage_row_identity.sql",
      "0036_usage_row_identity_activate.sql",
      "0056_identity_plane_handoff.sql",
      "0066_account_api_keys.sql",
      "0083_users_and_usage.sql",
      "0009_auth_kv.sql",
    ])
      await control.query(
        readFileSync(
          new URL(`../migrations/postgres/${name}`, import.meta.url),
          "utf8",
        ),
      );
    Date.now = () => now;
    // The native key store (migration 0066) calls no provider at all.
    let providerCalls = 0;
    globalThis.fetch = async () => {
      providerCalls++;
      throw new Error("the native key store calls no provider");
    };
    const key = secretFromSeed(
      Uint8Array.from({ length: 32 }, (_, index) => index + 1),
    );
    const address = encodeAccountId32(getPublicKey(key))!;
    const common = {
      WALLET_SESSION_SECRET: "fixture-session",
      UNKEY_ROOT_KEY: "unkey_fixtureOnly0123456789",
      UNKEY_API_ID: "fixture",
      API_KEY_LOOKUP_INTERNAL_TOKEN: "fixture-internal",
      API_KEY_BLOCK_INTERNAL_TOKEN: "fixture-block",
      ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN: "fixture-tier",
    };
    const nativeEnv = {
      ...dataApiEnv(common),
      ACCOUNT_STATE_STORE: createNativeAccountState(runtime),
      CONTROL_KV_STORE: createPgKv(runtime, "control"),
    };
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(value: Promise<unknown>) {
        pending.push(value);
      },
    } as unknown as ExecutionContext;
    const call = async (
      env: DataApiEnv,
      path: string,
      body?: object,
      headers: Record<string, string> = {},
      method = body ? "POST" : "GET",
    ) => {
      const response = await worker.fetch(
        new Request(`https://fixture.test/api/v1/${path}`, {
          method,
          headers: {
            ...headers,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        env,
        ctx,
      );
      await Promise.all(pending.splice(0));
      return { status: response.status, text: await response.text() };
    };
    // Each answer is the one the retired D1 path gave for the same request.
    const same = async (
      path: string,
      body?: object,
      headers: Record<string, string> = {},
      method = body ? "POST" : "GET",
    ) => {
      const actual = await call(nativeEnv, path, body, headers, method);
      assert.deepEqual(actual, recorded(path), path);
      return actual;
    };
    const challenge = await call(nativeEnv, "auth/wallet/challenge", {
      ss58: address,
    });
    assert.equal(challenge.status, 200);
    const { message } = JSON.parse(challenge.text) as { message: string };
    const signature = Buffer.from(
      sign(key, new TextEncoder().encode(message)),
    ).toString("hex");
    const verified = await call(nativeEnv, "auth/wallet/verify", {
      ss58: address,
      signature,
    });
    assert.equal(verified.status, 200);
    // The token signs this run's expiry, so everything but the token is
    // compared with the recorded session.
    const issued = JSON.parse(verified.text) as { session_token: string };
    const expected = JSON.parse(recorded("session").text) as object;
    assert.deepEqual(
      { ...issued, session_token: undefined },
      { ...expected, session_token: undefined },
    );
    const token = issued.session_token;
    const session = { authorization: `Bearer ${token}` };
    const internal = { "x-api-key-lookup-token": "fixture-internal" };
    const block = { "x-api-key-block-token": "fixture-block" };
    assert.equal(
      (
        await same(
          "auth/github/upsert-account",
          { github_user_id: 9001, github_login: "fixture" },
          internal,
        )
      ).status,
      200,
    );
    const nativeKeys: { key: string; key_id: string; tier: string }[] = [];
    for (let count = 0; count < 2; count++) {
      const minted = await call(nativeEnv, "keys", {}, session);
      assert.equal(minted.status, 201, minted.text);
      nativeKeys.push(JSON.parse(minted.text));
    }
    for (const minted of nativeKeys) {
      assert.match(minted.key, /^mg_[0-9a-f]{16}_[0-9a-f]{64}$/);
      assert.equal(minted.tier, "free");
    }
    // Only each secret's digest is stored, never the key.
    const stored = await control.query(
      "SELECT prefix, encode(secret_sha256,'hex') AS digest FROM app.account_api_keys ORDER BY created_at, prefix",
    );
    assert.deepEqual(
      stored.rows.map((row) => row.prefix).sort(),
      nativeKeys.map((minted) => minted.key_id).sort(),
    );
    for (const row of stored.rows) {
      const minted = nativeKeys.find((k) => k.key_id === row.prefix)!;
      assert.equal(
        row.digest,
        createHash("sha256").update(minted.key.slice(20)).digest("hex"),
      );
    }
    const nativeList = await call(nativeEnv, "keys", undefined, session);
    assert.equal(nativeList.status, 200);
    assert.equal(
      (JSON.parse(nativeList.text) as { keys: unknown[] }).keys.length,
      2,
    );
    const promote = { "x-account-tier-promote-token": "fixture-tier" };
    // The native promotion moves the account, and every key reads its tier
    // live, so no key needs any reconciliation.
    assert.deepEqual(
      await call(
        nativeEnv,
        "internal/accounts/tier",
        { ss58: address, tier: "paid" },
        promote,
      ),
      {
        status: 200,
        text: JSON.stringify({
          ss58: address,
          tier: "paid",
          keys_updated: 2,
          keys_failed: 0,
        }),
      },
    );
    assert.equal(
      (
        await same(
          "internal/keys/usage",
          { account_id: 1, route: "/fixture", source_row_id: -99 },
          internal,
        )
      ).status,
      200,
    );
    // The native count is the user's typed row; a body's row id is ignored.
    assert.deepEqual(
      (
        await control.query(
          "SELECT user_kind, user_id::text, request_count::text FROM app.usage_daily",
        )
      ).rows,
      [{ user_kind: "rpc", user_id: "1", request_count: "1" }],
    );
    assert.equal(
      (
        await same(
          "internal/keys/quota",
          { account_id: 1, cost: 1, limit: 10 },
          internal,
        )
      ).status,
      200,
    );
    const day = new Date(now).toISOString().slice(0, 10);
    assert.equal(
      (
        await same(
          "internal/usage-rollup",
          {
            buckets: [
              {
                day,
                family: "fixture",
                cost_shape: "edge",
                request_count: 1,
                keyed_count: 1,
              },
            ],
          },
          internal,
        )
      ).status,
      200,
    );
    assert.equal(
      (await same("internal/usage-rollup?group_by=shape", undefined, internal))
        .status,
      200,
    );
    assert.equal((await same("keys/usage", undefined, session)).status, 200);
    assert.equal(
      (
        await same(
          "internal/keys/block",
          { account_id: 1, reason_code: "abuse_manual", note: "fixture" },
          block,
        )
      ).status,
      200,
    );
    assert.equal((await same("keys/status", undefined, session)).status, 200);
    // The native block path wrote the blocklist snapshot into the control KV
    // (auth.kv_entries) with the bounded TTL -- the durable stored effect,
    // not just the handler's response bytes. Asserted here, between block and
    // unblock, where the entry exists.
    const snapshot = await control.query(
      "SELECT convert_from(value,'utf8') AS value, expires_at FROM auth.kv_entries WHERE namespace='control' AND convert_from(key,'utf8')=$1",
      ["api-key-blocklist"],
    );
    assert.equal(snapshot.rowCount, 1);
    assert.match(String(snapshot.rows[0].value), /"accountKind":"rpc"/);
    // KV expiration is epoch SECONDS (Workers KV semantics, preserved by the
    // pg-backed store); the fixture's clock is frozen at `now` milliseconds.
    const ttlSeconds =
      Number(snapshot.rows[0].expires_at) - Math.floor(now / 1000);
    assert.ok(
      ttlSeconds > 0 && ttlSeconds <= 61,
      `snapshot TTL ${ttlSeconds}s must be bounded by BLOCKLIST_KV_TTL`,
    );
    assert.equal(
      (
        await same(
          "internal/keys/unblock",
          { account_id: 1, note: "fixture cleared" },
          block,
        )
      ).status,
      200,
    );
    // The native database holds no Unkey ledger, and says so before anything.
    assert.deepEqual(
      await call(
        nativeEnv,
        "internal/keys/state",
        { keyId: "key_fixture", accountId: 1 },
        internal,
      ),
      {
        status: 503,
        text: '{"error":"the Unkey key ledger does not exist on this deployment; its keys are the account key store\'s"}',
      },
    );
    const nativeRevoked = await call(
      nativeEnv,
      `keys/${nativeKeys[0]!.key_id}`,
      undefined,
      session,
      "DELETE",
    );
    assert.deepEqual(nativeRevoked, {
      status: 200,
      text: JSON.stringify({ key_id: nativeKeys[0]!.key_id, revoked: true }),
    });
    const afterRevoke = JSON.parse(
      (await call(nativeEnv, "keys", undefined, session)).text,
    ) as { keys: { key_id: string; revocation_state: string }[] };
    assert.deepEqual(
      afterRevoke.keys.map((key) => [key.key_id, key.revocation_state]).sort(),
      [
        [nativeKeys[0]!.key_id, "revoked"],
        [nativeKeys[1]!.key_id, "active"],
      ].sort(),
    );
    assert.equal(providerCalls, 0, "the native key store calls no provider");
    // The producer shape came through the whole suite untouched: the drop in
    // 0056 fired on nothing, and no account statement reached its table.
    assert.equal(
      (
        await control.query(
          "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='app' AND table_name='api_keys' AND column_name='token_digest'",
        )
      ).rows[0].n,
      1,
    );
    // Unblock refreshed the snapshot to the empty list -- stale block
    // entries do not outlive the ledger state that produced them.
    const cleared = await control.query(
      "SELECT convert_from(value,'utf8') AS value FROM auth.kv_entries WHERE namespace='control' AND convert_from(key,'utf8')=$1",
      ["api-key-blocklist"],
    );
    assert.equal(cleared.rowCount, 1);
    assert.match(String(cleared.rows[0].value), /"blocks":\[\]/);
    // Pool exhaustion fails identity handlers CLOSED within the connection
    // timeout, never hanging and never leaking a half-applied write.
    const releases: (() => void)[] = [];
    const held = Array.from({ length: 4 }, () =>
      runtime.transaction(
        (scope) =>
          new Promise<void>((resolve) => {
            releases.push(resolve);
            void scope;
          }),
      ),
    );
    while (releases.length < 4) await new Promise((r) => setTimeout(r, 10));
    const exhausted = await call(
      nativeEnv,
      "auth/github/upsert-account",
      {
        github_user_id: 2,
        github_login: "exhausted",
      },
      internal,
    );
    assert.equal(exhausted.status, 502);
    for (const release of releases) release();
    await Promise.all(held);
    // The pool recovers: the same write succeeds afterwards.
    const recovered = await call(
      nativeEnv,
      "auth/github/upsert-account",
      {
        github_user_id: 2,
        github_login: "exhausted",
      },
      internal,
    );
    assert.equal(recovered.status, 200);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    await runtime.close();
    if (ownApp) await control.query("DROP SCHEMA app CASCADE");
    if (ownAuth) await control.query("DROP SCHEMA auth CASCADE");
    await control.end();
  }
  reference.done();
});
