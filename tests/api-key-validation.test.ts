import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { validateApiKey } from "../src/api-key-validation.ts";
import { mockEnv, type AnyFn } from "./row-type.ts";

const RAW_KEY = "mg_aVeryOpaqueUnkeyGeneratedSuffixHere";
const OTHER_RAW_KEY = "mg_aDifferentOpaqueUnkeyGeneratedSuffix";
const PLANE_ACCOUNT = "4d1f7b0e-8f3a-4c2d-9b1e-1a2b3c4d5e6f";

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
    _store: store,
  };
}

function fakeDataApi(handler: AnyFn) {
  const stateRequests: Request[] = [];
  return {
    stateRequests,
    fetch: async (request: Request) => {
      if (new URL(request.url).pathname.endsWith("/keys/state")) {
        stateRequests.push(request);
        return Response.json({ state: "active" });
      }
      return handler(request);
    },
  };
}

describe("validateApiKey", () => {
  test("rejects a malformed key string", async () => {
    const env = { METAGRAPH_CONTROL: createFakeKv() };
    const result = await validateApiKey(mockEnv(env), "not-a-key");
    assert.deepEqual(result, { ok: false, code: "invalid_key" });
  });

  test("rejects an empty/non-string value", async () => {
    const env = { METAGRAPH_CONTROL: createFakeKv() };
    assert.deepEqual(await validateApiKey(mockEnv(env), ""), {
      ok: false,
      code: "invalid_key",
    });
    assert.deepEqual(await validateApiKey(mockEnv(env), undefined), {
      ok: false,
      code: "invalid_key",
    });
  });

  test("strips a Bearer prefix before validating", async () => {
    const env = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(
        async () =>
          new Response(
            JSON.stringify({
              keyId: "key_fixture",
              managed: true,
              valid: true,
              code: "VALID",
              tier: "free",
              accountId: "1",
            }),
            { status: 200 },
          ),
      ),
    };
    const result = await validateApiKey(mockEnv(env), `Bearer ${RAW_KEY}`);
    assert.deepEqual(result, { ok: true, tier: "free", accountId: "1" });
  });

  test("works end to end without any KV binding at all (no cache, still validates)", async () => {
    const env = {
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(
        async () =>
          new Response(
            JSON.stringify({
              keyId: "key_fixture",
              managed: true,
              valid: true,
              code: "VALID",
              tier: "free",
              accountId: "1",
            }),
            { status: 200 },
          ),
      ),
    };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.deepEqual(result, { ok: true, tier: "free", accountId: "1" });
  });

  test("fails closed when DATA_API/token are unbound and KV is cold", async () => {
    const env = { METAGRAPH_CONTROL: createFakeKv() };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.deepEqual(result, { ok: false, code: "invalid_key" });
  });

  test("returns invalid_key when Unkey reports NOT_FOUND", async () => {
    const env = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(
        async () =>
          new Response(JSON.stringify({ valid: false, code: "NOT_FOUND" }), {
            status: 200,
          }),
      ),
    };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.deepEqual(result, { ok: false, code: "invalid_key" });
  });

  test("returns invalid_key when the upstream responds non-ok", async () => {
    const env = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(async () => new Response("{}", { status: 503 })),
    };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.deepEqual(result, { ok: false, code: "invalid_key" });
  });

  test("is resilient to the upstream fetch throwing (treated as not found)", async () => {
    const env = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(async () => {
        throw new Error("network down");
      }),
    };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.deepEqual(result, { ok: false, code: "invalid_key" });
  });

  test("returns key_revoked when Unkey reports DISABLED", async () => {
    const env = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(
        async () =>
          new Response(JSON.stringify({ valid: false, code: "DISABLED" }), {
            status: 200,
          }),
      ),
    };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.deepEqual(result, { ok: false, code: "key_revoked" });
  });

  test("accepts a valid key (happy path), sends the bare key + token, and caches it", async () => {
    const kv = createFakeKv();
    let fetchCalls = 0;
    let capturedRequest: Request | undefined;
    const env = {
      METAGRAPH_CONTROL: kv,
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(async (request: Request) => {
        fetchCalls += 1;
        capturedRequest = request;
        return new Response(
          JSON.stringify({
            keyId: "key_fixture",
            managed: true,
            valid: true,
            code: "VALID",
            tier: "pro",
            accountId: "7",
          }),
          { status: 200 },
        );
      }),
    };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);

    assert.deepEqual(result, { ok: true, tier: "pro", accountId: "7" });
    assert.equal(fetchCalls, 1);
    assert.equal(capturedRequest!.method, "POST");
    assert.equal(
      capturedRequest!.headers.get("x-api-key-lookup-token"),
      "test-token",
    );
    assert.deepEqual(await capturedRequest!.clone().json(), { key: RAW_KEY });
    assert.equal(kv._store.size, 1);
  });

  test("a key the identity plane verified names its plane account and no serving account, and is never cached as a positive", async () => {
    const kv = createFakeKv();
    let verifyCalls = 0;
    const env = {
      METAGRAPH_CONTROL: kv,
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(async () => {
        verifyCalls += 1;
        return new Response(
          JSON.stringify({
            valid: true,
            code: "VALID",
            tier: null,
            accountId: null,
            planeAccountId: PLANE_ACCOUNT,
            plane: true,
          }),
          { status: 200 },
        );
      }),
    };
    assert.deepEqual(await validateApiKey(mockEnv(env), RAW_KEY), {
      ok: true,
      tier: null,
      accountId: null,
      planeAccountId: PLANE_ACCOUNT,
    });
    // Each request asks the plane again, so a revoke, or a disabled plane
    // account, refuses the next one.
    await validateApiKey(mockEnv(env), RAW_KEY);
    assert.equal(verifyCalls, 2);
    assert.equal(kv._store.size, 0);
    assert.equal(env.DATA_API.stateRequests.length, 0);
  });

  test("a plane account that is not a plane account id is dropped, and only the plane names one", async () => {
    // A limiter key is built from this value, so nothing but the UUID the
    // plane reads as `account_id::text` passes; the caller falls back to its
    // address instead.
    for (const planeAccountId of [
      null,
      42,
      "null",
      "acct",
      PLANE_ACCOUNT.toUpperCase(),
      `${PLANE_ACCOUNT}:x`,
    ]) {
      const env = {
        METAGRAPH_CONTROL: createFakeKv(),
        API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
        DATA_API: fakeDataApi(async () =>
          Response.json({
            valid: true,
            code: "VALID",
            tier: null,
            accountId: null,
            planeAccountId,
            plane: true,
          }),
        ),
      };
      assert.deepEqual(
        await validateApiKey(mockEnv(env), RAW_KEY),
        { ok: true, tier: null, accountId: null },
        String(planeAccountId),
      );
    }
    // A provider-verified key never carries one, whatever its answer says.
    const unkey = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(async () =>
        Response.json({
          keyId: "key_fixture",
          managed: true,
          valid: true,
          code: "VALID",
          tier: "free",
          accountId: "3",
          planeAccountId: PLANE_ACCOUNT,
        }),
      ),
    };
    assert.deepEqual(await validateApiKey(mockEnv(unkey), RAW_KEY), {
      ok: true,
      tier: "free",
      accountId: "3",
    });
  });

  test("reuses provider verification while checking current key state on a repeat lookup", async () => {
    let fetchCalls = 0;
    const env = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            keyId: "key_fixture",
            managed: true,
            valid: true,
            code: "VALID",
            tier: "free",
            accountId: "3",
          }),
          { status: 200 },
        );
      }),
    };
    await validateApiKey(mockEnv(env), RAW_KEY);
    const second = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.equal(fetchCalls, 1);
    assert.equal(env.DATA_API.stateRequests.length, 1);
    assert.deepEqual(await env.DATA_API.stateRequests[0]!.json(), {
      keyId: "key_fixture",
      accountId: "3",
    });
    assert.deepEqual(second, { ok: true, tier: "free", accountId: "3" });
  });

  test("two different keys hash to two different cache entries", async () => {
    let fetchCalls = 0;
    const env = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({
            keyId: "key_fixture",
            managed: true,
            valid: true,
            code: "VALID",
            tier: "free",
            accountId: "3",
          }),
          { status: 200 },
        );
      }),
    };
    await validateApiKey(mockEnv(env), RAW_KEY);
    await validateApiKey(mockEnv(env), OTHER_RAW_KEY);
    assert.equal(fetchCalls, 2);
  });

  test("caches a not-found result too (negative cache)", async () => {
    let fetchCalls = 0;
    const env = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(async () => {
        fetchCalls += 1;
        return new Response(
          JSON.stringify({ valid: false, code: "NOT_FOUND" }),
          {
            status: 200,
          },
        );
      }),
    };
    await validateApiKey(mockEnv(env), RAW_KEY);
    await validateApiKey(mockEnv(env), RAW_KEY);
    assert.equal(fetchCalls, 1);
  });

  test("is resilient to a KV read throwing (falls through to the live lookup)", async () => {
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          throw new Error("kv down");
        },
        async put() {},
      },
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(
        async () =>
          new Response(
            JSON.stringify({
              keyId: "key_fixture",
              managed: true,
              valid: true,
              code: "VALID",
              tier: "free",
              accountId: "1",
            }),
            { status: 200 },
          ),
      ),
    };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.equal(result.ok, true);
  });

  test("is resilient to a KV write throwing (result still returned)", async () => {
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          return null;
        },
        async put() {
          throw new Error("kv down");
        },
      },
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(
        async () =>
          new Response(
            JSON.stringify({
              keyId: "key_fixture",
              managed: true,
              valid: true,
              code: "VALID",
              tier: "free",
              accountId: "1",
            }),
            { status: 200 },
          ),
      ),
    };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.equal(result.ok, true);
  });

  test("returns accountId null when the record has none", async () => {
    const env = {
      METAGRAPH_CONTROL: createFakeKv(),
      API_KEY_LOOKUP_INTERNAL_TOKEN: "test-token",
      DATA_API: fakeDataApi(
        async () =>
          new Response(
            JSON.stringify({
              keyId: "key_fixture",
              managed: false,
              valid: true,
              code: "VALID",
              tier: "keyed",
            }),
            {
              status: 200,
            },
          ),
      ),
    };
    const result = await validateApiKey(mockEnv(env), RAW_KEY);
    assert.deepEqual(result, { ok: true, tier: "keyed", accountId: null });
  });
});
