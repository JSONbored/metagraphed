// The router's API key gate (workers/api.ts refuseUnverifiedApiKey): a
// request presenting an `mg_` key is served only once the key verifies, on
// every route, and is otherwise refused with a 401 naming the reason.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { handleRequest } from "../workers/api.ts";
import { createNativeAccountState } from "../src/native-account-state.ts";
import type {
  AccountApiKeyParts,
  AccountApiKeyVerdict,
} from "../src/account-api-keys.ts";
import { API_KEY_REFUSAL_MESSAGES } from "../src/api-key-validation.ts";
import { mockEnv } from "./row-type.ts";

const KEY_ID = "0123456789abcdef";
const KEY = `mg_${KEY_ID}_${"ab".repeat(32)}`;

function gateEnv(
  verdict: (key: AccountApiKeyParts) => Promise<AccountApiKeyVerdict>,
) {
  const asked: AccountApiKeyParts[] = [];
  const state = createNativeAccountState({
    async transaction() {
      throw new Error("not used");
    },
  });
  return {
    asked,
    env: mockEnv({
      ACCOUNT_STATE_STORE: {
        ...state,
        keys: {
          ...state.keys,
          async authenticate(key: AccountApiKeyParts) {
            asked.push(key);
            return verdict(key);
          },
        },
      },
    }),
  };
}

function request(path: string, authorization?: string, method = "GET") {
  return new Request(`https://api.metagraph.sh${path}`, {
    method,
    headers: {
      ...(authorization ? { authorization } : {}),
      ...(method === "POST"
        ? {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          }
        : {}),
    },
    ...(method === "POST"
      ? {
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {},
          }),
        }
      : {}),
  });
}

describe("the router's API key gate", () => {
  for (const [status, code] of [
    ["revoked", "key_revoked"],
    ["invalid", "invalid_key"],
  ] as const)
    test(`a ${status} key is refused on a route that never asks who is calling, with its reason`, async () => {
      const { env, asked } = gateEnv(async () => ({ status }));
      const res = await handleRequest(
        request("/api/v1/no-such-route", `Bearer ${KEY}`),
        env,
      );
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("x-api-key-refusal"), code);
      assert.equal(
        res.headers.get("www-authenticate"),
        `Bearer error="invalid_token", error_description="${API_KEY_REFUSAL_MESSAGES[code]}"`,
      );
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = (await res.json()) as {
        ok: boolean;
        error: { code: string; message: string };
      };
      assert.equal(body.ok, false);
      assert.deepEqual(body.error, {
        code,
        message: API_KEY_REFUSAL_MESSAGES[code],
      });
      assert.equal(asked.length, 1);
    });

  test("a verifier that cannot answer is refused as unavailable, and none at all as unconfigured", async () => {
    const { env } = gateEnv(async () => {
      throw new Error("PostgreSQL runtime is at capacity");
    });
    const down = await handleRequest(
      request("/api/v1/no-such-route", `Bearer ${KEY}`),
      env,
    );
    assert.equal(down.status, 401);
    assert.equal(
      down.headers.get("x-api-key-refusal"),
      "key_verifier_unavailable",
    );
    const none = await handleRequest(
      request("/api/v1/no-such-route", KEY),
      mockEnv({}),
    );
    assert.equal(none.status, 401);
    assert.equal(
      none.headers.get("x-api-key-refusal"),
      "key_verifier_unconfigured",
    );
  });

  test("the MCP endpoints refuse in their own JSON-RPC shape, readable from a browser", async () => {
    const { env } = gateEnv(async () => ({ status: "revoked" }));
    for (const path of ["/mcp", "/mcp/", "/mcp/core"]) {
      const res = await handleRequest(
        request(path, `Bearer ${KEY}`, "POST"),
        env,
      );
      assert.equal(res.status, 401, path);
      assert.equal(res.headers.get("x-api-key-refusal"), "key_revoked");
      assert.match(
        res.headers.get("www-authenticate")!,
        /^Bearer error="invalid_token"/,
      );
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      assert.match(
        res.headers.get("access-control-expose-headers")!,
        /(?:^|, )x-api-key-refusal(?:,|$)/,
      );
      assert.deepEqual(await res.json(), {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: API_KEY_REFUSAL_MESSAGES.key_revoked },
      });
    }
  });

  test("a live key passes the gate to the route, and no key or another bearer is never asked about", async () => {
    const { env, asked } = gateEnv(async ({ keyId }) => ({
      status: "valid",
      keyId,
      accountId: 7,
      tier: "free",
    }));
    const live = await handleRequest(
      request("/api/v1/no-such-route", `Bearer ${KEY}`),
      env,
    );
    assert.notEqual(live.status, 401);
    assert.equal(live.headers.get("x-api-key-refusal"), null);
    assert.equal(asked.length, 1);
    for (const authorization of [
      undefined,
      "Bearer a-wallet-session-token",
      "Basic Zml4dHVyZQ==",
    ]) {
      const res = await handleRequest(
        request("/api/v1/no-such-route", authorization),
        env,
      );
      assert.notEqual(res.status, 401, String(authorization));
    }
    assert.equal(asked.length, 1);
  });
});
