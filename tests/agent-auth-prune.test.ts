// The hourly prune of expired Auth.md state (src/agent-auth-prune.ts): what it
// answers with no store, a bad clock, a failing store and a deleted batch.
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import { pruneAgentAuthState } from "../src/agent-auth-prune.ts";
import type {
  AgentAuthPruned,
  AgentAuthStore,
} from "../src/agent-auth-store.ts";

const NOW = 1_800_000_000;
const ZERO: AgentAuthPruned = { tokens: 0, ceremonies: 0, registrations: 0 };

/** A complete store binding whose only expected call is prune(). */
function storeEnv(prune: (now: number) => Promise<unknown>) {
  const unexpected = vi.fn(() => Promise.reject(new Error("unexpected")));
  const pruneMock = vi.fn(prune);
  const store = {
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
    prune: pruneMock,
  } satisfies Record<keyof AgentAuthStore, unknown>;
  return { env: { AGENT_AUTH_STORE: store }, prune: pruneMock, unexpected };
}

describe("pruneAgentAuthState", () => {
  test("answers not-configured without a complete store", async () => {
    const partial = { ready: async () => true, prune: async () => ZERO };
    const envs: unknown[] = [
      undefined,
      null,
      "env",
      {},
      { AGENT_AUTH_STORE: null },
      { AGENT_AUTH_STORE: partial },
    ];
    for (const env of envs) {
      assert.deepEqual(
        await pruneAgentAuthState(env, NOW),
        { status: "not-configured" },
        JSON.stringify(env),
      );
    }
    // The missing store is reported before the clock is judged.
    assert.deepEqual(await pruneAgentAuthState({}, 0), {
      status: "not-configured",
    });
  });

  test("answers invalid-time for a bad clock", async () => {
    const { env, prune } = storeEnv(async () => ZERO);
    const invalid = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53];
    for (const now of invalid) {
      assert.deepEqual(
        await pruneAgentAuthState(env, now),
        { status: "invalid-time" },
        String(now),
      );
    }
    assert.equal(prune.mock.calls.length, 0);
  });

  test("answers the counts the store deleted", async () => {
    const counts: AgentAuthPruned = {
      tokens: 3,
      ceremonies: 2,
      registrations: 0,
    };
    const { env, prune, unexpected } = storeEnv(async () => ({
      ...counts,
      owner: "never reported",
    }));
    assert.deepEqual(await pruneAgentAuthState(env, NOW), {
      status: "pruned",
      deleted: counts,
    });
    assert.deepEqual(prune.mock.calls, [[NOW]]);
    assert.equal(unexpected.mock.calls.length, 0);
  });

  test("answers unavailable when prune fails", async () => {
    const rejected = storeEnv(() => Promise.reject(new Error("db down")));
    assert.deepEqual(await pruneAgentAuthState(rejected.env, NOW), {
      status: "unavailable",
    });
    const thrown = storeEnv(() => {
      throw new Error("db down");
    });
    assert.deepEqual(await pruneAgentAuthState(thrown.env, NOW), {
      status: "unavailable",
    });
  });

  test("answers unavailable for counts that are not counts", async () => {
    const results: unknown[] = [
      { tokens: 1.5, ceremonies: 0, registrations: 0 },
      { tokens: -1, ceremonies: 0, registrations: 0 },
      { tokens: 0, ceremonies: "2", registrations: 0 },
      { tokens: 0, ceremonies: 0, registrations: Number.NaN },
      { tokens: 2 ** 53, ceremonies: 0, registrations: 0 },
      { tokens: 0, ceremonies: 0 },
      {},
      null,
      undefined,
    ];
    for (const result of results) {
      const { env } = storeEnv(async () => result);
      const outcome = await pruneAgentAuthState(env, NOW);
      const label = String(JSON.stringify(result));
      assert.deepEqual(outcome, { status: "unavailable" }, label);
    }
  });
});
