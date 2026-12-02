// The Auth.md store contract (src/agent-auth-store.ts): which binding counts
// as a store, its admission error, and the agent access token's shape
// (src/agent-auth-token.ts) that routes a Bearer to the token resolver.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  AgentAuthCapacityError,
  selectedAgentAuthStore,
  type AgentAuthStore,
} from "../src/agent-auth-store.ts";
import {
  AGENT_ACCESS_TOKEN_PATTERN,
  AGENT_ACCESS_TOKEN_PREFIX,
  isAgentAccessToken,
} from "../src/agent-auth-token.ts";

type StoreMethods = Record<keyof AgentAuthStore, () => Promise<never>>;

/** Every method of the contract; the type refuses a missing one. */
function completeStore(): StoreMethods {
  const unexpected = () => Promise.reject(new Error("unexpected"));
  return {
    ready: unexpected,
    createRegistration: unexpected,
    getRegistration: unexpected,
    readClaim: unexpected,
    createCeremony: unexpected,
    getCeremony: unexpected,
    consumeOAuthState: unexpected,
    finishOAuth: unexpected,
    consumeCeremony: unexpected,
    pollClaim: unexpected,
    rotateClaim: unexpected,
    issueToken: unexpected,
    resolveToken: unexpected,
    revokeToken: unexpected,
    revokeRegistration: unexpected,
    prune: unexpected,
  };
}

describe("selectedAgentAuthStore", () => {
  test("answers null for an environment that is not an object", () => {
    for (const env of [null, undefined, 0, "env", true]) {
      assert.equal(selectedAgentAuthStore(env), null, String(env));
    }
  });

  test("answers null for a missing or non-object binding", () => {
    const bindings: unknown[] = [undefined, null, "store", 42, true];
    assert.equal(selectedAgentAuthStore({}), null);
    for (const binding of bindings) {
      const env = { AGENT_AUTH_STORE: binding };
      assert.equal(selectedAgentAuthStore(env), null, String(binding));
    }
  });

  test("answers null for a binding missing any one method", () => {
    const methods = Object.keys(completeStore());
    assert.equal(methods.length, 16);
    for (const method of methods) {
      const store: Record<string, unknown> = { ...completeStore() };
      delete store[method];
      const env = { AGENT_AUTH_STORE: store };
      assert.equal(selectedAgentAuthStore(env), null, `without ${method}`);
      store[method] = "not a function";
      assert.equal(selectedAgentAuthStore(env), null, `string ${method}`);
    }
  });

  test("answers the complete binding itself", () => {
    const store = completeStore();
    assert.equal(selectedAgentAuthStore({ AGENT_AUTH_STORE: store }), store);
    // Methods a class supplies through its prototype count too.
    const inherited: object = Object.create(store);
    const env = { AGENT_AUTH_STORE: inherited };
    assert.equal(selectedAgentAuthStore(env), inherited);
  });
});

describe("AgentAuthCapacityError", () => {
  test("is a named Error with a fixed message", () => {
    const error = new AgentAuthCapacityError();
    assert.ok(error instanceof AgentAuthCapacityError);
    assert.ok(error instanceof Error);
    assert.equal(error.name, "AgentAuthCapacityError");
    assert.equal(
      error.message,
      "Agent authentication storage admission is temporarily full.",
    );
  });
});

describe("agent access tokens", () => {
  const token = `${AGENT_ACCESS_TOKEN_PREFIX}${"A".repeat(43)}`;

  test("the pattern is the prefix and 43 base64url characters", () => {
    assert.match(token, AGENT_ACCESS_TOKEN_PATTERN);
    assert.match(`mg_agent_${"-_".repeat(21)}z`, AGENT_ACCESS_TOKEN_PATTERN);
    const refused = [
      `mg_agent_${"A".repeat(42)}`,
      `mg_agent_${"A".repeat(44)}`,
      `mg_agent_${"A".repeat(42)}=`,
      `mg_agent_${"A".repeat(42)}+`,
      `mg_agent_${"A".repeat(42)}/`,
      `mg_agentA${"A".repeat(43)}`,
      `MG_AGENT_${"A".repeat(43)}`,
      ` ${token}`,
      `${token}\n`,
    ];
    for (const value of refused) {
      assert.doesNotMatch(
        value,
        AGENT_ACCESS_TOKEN_PATTERN,
        JSON.stringify(value),
      );
    }
  });

  test("isAgentAccessToken checks the prefix alone", () => {
    for (const value of [token, "mg_agent_", "mg_agent_not-a-token"]) {
      assert.equal(isAgentAccessToken(value), true, value);
    }
    const others = [
      "",
      "mg_",
      "mg_0123456789abcdef_secret",
      "mg_3yZe7d",
      "MG_AGENT_x",
      " mg_agent_x",
      "agent_x",
      "mg-agent_x",
    ];
    for (const value of others) {
      assert.equal(isAgentAccessToken(value), false, value);
    }
  });
});
