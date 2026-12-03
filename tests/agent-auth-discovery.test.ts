// Auth.md in front of the OAuth provider: the authorization-server metadata's
// agent_auth block (src/agent-auth-discovery.ts), published only while the
// flow is ready, and the wrapper that routes Auth.md's own requests away from
// the provider (src/agent-auth-entry.ts).
import assert from "node:assert/strict";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  test,
  vi,
  type Mock,
} from "vitest";
import { augmentAgentAuthDiscovery } from "../src/agent-auth-discovery.ts";
import {
  mayBeAgentAuthRequest,
  withAgentAuth,
} from "../src/agent-auth-entry.ts";
import type { AgentAuthStore } from "../src/agent-auth-store.ts";
import {
  AGENT_AUTH_CLAIM_GRANT,
  AGENT_AUTH_ISSUER,
  AGENT_AUTH_JWT_GRANT,
  type AgentAuthEnv,
} from "../src/agent-auth.ts";
import { resetModuleState } from "../src/module-state-registry.ts";

interface Harness {
  env: AgentAuthEnv;
  ready: Mock<() => Promise<boolean>>;
  unexpected: Mock<() => Promise<never>>;
}

const METADATA_URL =
  "https://api.metagraph.sh/.well-known/oauth-authorization-server";
const PROVIDER_METADATA = {
  issuer: AGENT_AUTH_ISSUER,
  grant_types_supported: ["authorization_code"],
};
const AGENT_AUTH_BLOCK = {
  skill: "https://api.metagraph.sh/auth.md",
  identity_endpoint: "https://api.metagraph.sh/agent/register",
  claim_endpoint: "https://api.metagraph.sh/agent/claim",
  register_uri: "https://api.metagraph.sh/agent/register",
  identity_types_supported: ["service_auth"],
  service_auth: { claim_required: true, post_claim_scopes: ["profile"] },
};
const T0 = 1_900_000_000_000;

let secret: string;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  secret = JSON.stringify(jwk);
});

beforeEach(() => {
  resetModuleState();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const url = (path: string) => `${AGENT_AUTH_ISSUER}${path}`;

/** Every readiness setting present, a real key, and a store whose only
 * expected call is ready(). */
function harness(): Harness {
  const ready = vi.fn(async () => true);
  const unexpected = vi.fn(() => Promise.reject(new Error("unexpected")));
  const store = {
    ready,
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
  } satisfies Record<keyof AgentAuthStore, unknown>;
  const env: AgentAuthEnv = {
    GITHUB_OAUTH_CLIENT_ID: "client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "client-secret",
    DATA_API: { fetch: async () => new Response("{}") },
    API_KEY_LOOKUP_INTERNAL_TOKEN: "lookup-token",
    AGENT_AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
    AGENT_AUTH_STORE: store,
    AUTHMD_SIGNING_JWK: secret,
  };
  return { env, ready, unexpected };
}

function jsonResponse(body: unknown, status = 200): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(text, {
    status,
    headers: {
      "content-type": "application/json",
      "content-length": String(text.length),
      etag: '"provider-etag"',
      "cache-control": "public, max-age=300",
    },
  });
}

function augment(env: AgentAuthEnv, response: Response, method = "GET") {
  return augmentAgentAuthDiscovery(
    new Request(METADATA_URL, { method }),
    response,
    env,
  );
}

function fakeProvider(response: Response = new Response("from provider")) {
  return { fetch: vi.fn(async (_request: Request) => response) };
}

describe("augmentAgentAuthDiscovery", () => {
  test("ready metadata gains the grants, JWKS and agent_auth", async () => {
    const { env, ready } = harness();
    const out = await augment(env, jsonResponse(PROVIDER_METADATA));
    assert.equal(out.status, 200);
    assert.deepEqual(await out.json(), {
      issuer: AGENT_AUTH_ISSUER,
      grant_types_supported: [
        "authorization_code",
        AGENT_AUTH_CLAIM_GRANT,
        AGENT_AUTH_JWT_GRANT,
      ],
      jwks_uri: "https://api.metagraph.sh/oauth/jwks",
      agent_auth: AGENT_AUTH_BLOCK,
    });
    assert.equal(out.headers.get("cache-control"), "no-store");
    assert.equal(
      out.headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    assert.equal(out.headers.get("content-length"), null);
    assert.equal(out.headers.get("etag"), null);
    assert.equal(ready.mock.calls.length, 1);
  });

  test("keeps other members and lists each grant once", async () => {
    const { env } = harness();
    const out = await augment(
      env,
      jsonResponse({
        ...PROVIDER_METADATA,
        token_endpoint: "https://api.metagraph.sh/oauth/token",
        grant_types_supported: [AGENT_AUTH_JWT_GRANT, 7, "refresh_token"],
      }),
    );
    const body = (await out.json()) as Record<string, unknown>;
    assert.equal(body.token_endpoint, "https://api.metagraph.sh/oauth/token");
    assert.deepEqual(body.grant_types_supported, [
      AGENT_AUTH_JWT_GRANT,
      "refresh_token",
      AGENT_AUTH_CLAIM_GRANT,
    ]);
  });

  test("a provider without grant_types gains just the two", async () => {
    const { env } = harness();
    const out = await augment(env, jsonResponse({ issuer: AGENT_AUTH_ISSUER }));
    const body = (await out.json()) as Record<string, unknown>;
    assert.deepEqual(body.grant_types_supported, [
      AGENT_AUTH_CLAIM_GRANT,
      AGENT_AUTH_JWT_GRANT,
    ]);
  });

  test("answers the provider's response while not ready", async () => {
    const { env, ready } = harness();
    ready.mockResolvedValue(false);
    const response = jsonResponse(PROVIDER_METADATA);
    assert.equal(await augment(env, response), response);
    assert.deepEqual(await response.json(), PROVIDER_METADATA);
    assert.equal(ready.mock.calls.length, 1);
  });

  test("an unconfigured flow is not ready and probes no store", async () => {
    const { env, ready } = harness();
    const unconfigured: AgentAuthEnv[] = [
      { ...env, AGENT_AUTH_STORE: undefined },
      { ...env, AUTHMD_SIGNING_JWK: undefined },
      { ...env, AUTHMD_SIGNING_JWK: "{}" },
      { ...env, AGENT_AUTH_RATE_LIMITER: undefined },
      { ...env, GITHUB_OAUTH_CLIENT_SECRET: undefined },
      { ...env, DATA_API: undefined },
      { ...env, API_KEY_LOOKUP_INTERNAL_TOKEN: undefined },
    ];
    for (const configuration of unconfigured) {
      const response = jsonResponse(PROVIDER_METADATA);
      assert.equal(await augment(configuration, response), response);
    }
    assert.equal(ready.mock.calls.length, 0);
  });

  test("a ready() that throws counts as not ready", async () => {
    const { env, ready } = harness();
    ready.mockRejectedValue(new Error("relation does not exist"));
    const response = jsonResponse(PROVIDER_METADATA);
    assert.equal(await augment(env, response), response);
  });

  test("leaves a non-GET or non-200 response alone", async () => {
    const { env, ready } = harness();
    for (const method of ["POST", "HEAD"]) {
      const response = jsonResponse(PROVIDER_METADATA);
      assert.equal(await augment(env, response, method), response, method);
    }
    for (const status of [201, 404, 500]) {
      const response = jsonResponse(PROVIDER_METADATA, status);
      assert.equal(await augment(env, response), response, String(status));
    }
    assert.equal(ready.mock.calls.length, 0);
  });

  test("leaves a body that is not this issuer's object alone", async () => {
    const { env } = harness();
    const bodies: unknown[] = [
      "not json",
      "null",
      [PROVIDER_METADATA],
      { ...PROVIDER_METADATA, issuer: "https://example.com" },
      { grant_types_supported: ["authorization_code"] },
    ];
    for (const body of bodies) {
      const response = jsonResponse(body);
      assert.equal(await augment(env, response), response, String(body));
      // The probe read a clone: the provider's body is still there to send.
      const text = typeof body === "string" ? body : JSON.stringify(body);
      assert.equal(await response.text(), text);
    }
  });
});

describe("discovery readiness cache", () => {
  const probe = (env: AgentAuthEnv) =>
    augment(env, jsonResponse(PROVIDER_METADATA));

  test("a ready answer is reused for 30 seconds", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(T0);
    const { env, ready } = harness();
    await probe(env);
    await probe(env);
    assert.equal(ready.mock.calls.length, 1);
    clock.mockReturnValue(T0 + 29_999);
    await probe(env);
    assert.equal(ready.mock.calls.length, 1);
    clock.mockReturnValue(T0 + 30_000);
    const out = await probe(env);
    assert.equal(ready.mock.calls.length, 2);
    const body = (await out.json()) as Record<string, unknown>;
    assert.deepEqual(body.agent_auth, AGENT_AUTH_BLOCK);
  });

  test("an unready answer is re-probed after 5 seconds", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(T0);
    const { env, ready } = harness();
    ready.mockResolvedValue(false);
    const response = jsonResponse(PROVIDER_METADATA);
    assert.equal(await augment(env, response), response);
    ready.mockResolvedValue(true);
    clock.mockReturnValue(T0 + 4_999);
    const cachedResponse = jsonResponse(PROVIDER_METADATA);
    assert.equal(await augment(env, cachedResponse), cachedResponse);
    assert.equal(ready.mock.calls.length, 1);
    clock.mockReturnValue(T0 + 5_000);
    const out = await probe(env);
    assert.equal(ready.mock.calls.length, 2);
    const body = (await out.json()) as Record<string, unknown>;
    assert.deepEqual(body.agent_auth, AGENT_AUTH_BLOCK);
  });

  test("a thrown ready() is cached as unready, then re-probed", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(T0);
    const { env, ready } = harness();
    ready.mockRejectedValueOnce(new Error("relation does not exist"));
    await probe(env);
    await probe(env);
    assert.equal(ready.mock.calls.length, 1);
    clock.mockReturnValue(T0 + 5_000);
    const out = await probe(env);
    assert.equal(ready.mock.calls.length, 2);
    const body = (await out.json()) as Record<string, unknown>;
    assert.deepEqual(body.agent_auth, AGENT_AUTH_BLOCK);
  });

  test("a configuration change re-probes at once", async () => {
    vi.spyOn(Date, "now").mockReturnValue(T0);
    const { env, ready } = harness();
    await probe(env);
    assert.equal(ready.mock.calls.length, 1);
    const rotated = { ...env, API_KEY_LOOKUP_INTERNAL_TOKEN: "rotated" };
    await probe(rotated);
    assert.equal(ready.mock.calls.length, 2);
    await probe(rotated);
    assert.equal(ready.mock.calls.length, 2);
    // One bounded entry: the earlier configuration is probed again.
    await probe(env);
    assert.equal(ready.mock.calls.length, 3);
  });

  // The metadata document is the platform's health check: a store that does
  // not answer must never hold it (2026-12-03, three failed checks in a row
  // while every request awaited one 30-second probe).
  describe("with a store that does not answer", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      vi.setSystemTime(T0);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** A ready() answer the test settles, or never does. */
    function deferred() {
      let settle: (ready: boolean) => void = () => {};
      const promise = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      return { promise, settle };
    }

    /** One request, answered by the 1 s bound and not before it, once
     * ready() has been called `calls` times in all. The probe imports the
     * signing key before it reaches the store, real work no fake clock
     * advances, so the clock moves only after the store is asked. */
    async function answeredAtBound(
      env: AgentAuthEnv,
      ready: Harness["ready"],
      calls: number,
    ): Promise<Response> {
      let answered: Response | undefined;
      const pending = probe(env).then((out) => {
        answered = out;
      });
      for (let turn = 0; ready.mock.calls.length < calls; turn += 1) {
        assert.ok(turn < 10_000, "the probe never asked the store");
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.equal(ready.mock.calls.length, calls);
      await vi.advanceTimersByTimeAsync(999);
      assert.equal(answered, undefined);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      assert.ok(answered);
      return answered;
    }

    const agentAuth = async (out: Response) =>
      ((await out.json()) as Record<string, unknown>).agent_auth;

    test("three requests answer within the bound, then the probe's answer serves", async () => {
      const { env, ready } = harness();
      const store = deferred();
      ready.mockReturnValueOnce(store.promise);
      for (let i = 0; i < 3; i += 1)
        assert.equal(
          await agentAuth(await answeredAtBound(env, ready, 1)),
          undefined,
        );
      // One probe, in flight through all three.
      assert.equal(ready.mock.calls.length, 1);
      store.settle(true);
      await vi.advanceTimersByTimeAsync(0);
      const started = Date.now();
      assert.deepEqual(
        await agentAuth(await augment(env, jsonResponse(PROVIDER_METADATA))),
        AGENT_AUTH_BLOCK,
      );
      assert.equal(ready.mock.calls.length, 1);
      // Its ttl counts from its completion (T0 + 3 s), not its start.
      vi.setSystemTime(started + 29_999);
      await augment(env, jsonResponse(PROVIDER_METADATA));
      assert.equal(ready.mock.calls.length, 1);
    });

    test("a stale ready answer serves while its refresh is in flight", async () => {
      const { env, ready } = harness();
      await augment(env, jsonResponse(PROVIDER_METADATA));
      assert.equal(ready.mock.calls.length, 1);
      vi.setSystemTime(T0 + 30_000);
      ready.mockReturnValueOnce(deferred().promise);
      assert.deepEqual(
        await agentAuth(await answeredAtBound(env, ready, 2)),
        AGENT_AUTH_BLOCK,
      );
      assert.deepEqual(
        await agentAuth(await answeredAtBound(env, ready, 2)),
        AGENT_AUTH_BLOCK,
      );
      assert.equal(ready.mock.calls.length, 2);
    });

    test("a probe past its 10 s deadline is unready, and the next probe is new", async () => {
      const { env, ready } = harness();
      ready.mockReturnValueOnce(deferred().promise);
      assert.equal(
        await agentAuth(await answeredAtBound(env, ready, 1)),
        undefined,
      );
      // The deadline at T0 + 10 s settles it unready, for 5 s from then.
      await vi.advanceTimersByTimeAsync(9_000);
      await vi.advanceTimersByTimeAsync(4_999);
      const cached = jsonResponse(PROVIDER_METADATA);
      assert.equal(await augment(env, cached), cached);
      assert.equal(ready.mock.calls.length, 1);
      await vi.advanceTimersByTimeAsync(1);
      assert.deepEqual(
        await agentAuth(await augment(env, jsonResponse(PROVIDER_METADATA))),
        AGENT_AUTH_BLOCK,
      );
      assert.equal(ready.mock.calls.length, 2);
    });

    test("a probe past its deadline whose timer never ran is replaced, and its late answer dropped", async () => {
      const { env, ready } = harness();
      const lost = deferred();
      ready.mockReturnValueOnce(lost.promise);
      assert.equal(
        await agentAuth(await answeredAtBound(env, ready, 1)),
        undefined,
      );
      // The clock passes the deadline with no timer run, as in a runtime that
      // never resumes a request's leftover work.
      vi.setSystemTime(T0 + 10_000);
      ready.mockResolvedValueOnce(false);
      const out = jsonResponse(PROVIDER_METADATA);
      assert.equal(await augment(env, out), out);
      assert.equal(ready.mock.calls.length, 2);
      lost.settle(true);
      await vi.advanceTimersByTimeAsync(0);
      const still = jsonResponse(PROVIDER_METADATA);
      assert.equal(await augment(env, still), still);
      assert.equal(ready.mock.calls.length, 2);
    });
  });
});

describe("withAgentAuth", () => {
  test("mayBeAgentAuthRequest names the routes Auth.md may own", () => {
    const may = (path: string, method = "GET") =>
      mayBeAgentAuthRequest(new Request(url(path), { method }));
    assert.equal(may("/agent/x"), true);
    assert.equal(may("/agent/register", "POST"), true);
    assert.equal(may("/oauth/jwks"), true);
    assert.equal(may("/oauth/revoke", "POST"), true);
    assert.equal(may("/oauth/token", "POST"), true);
    assert.equal(may("/oauth/token"), false);
    assert.equal(may("/mcp"), false);
    assert.equal(may("/agent"), false);
    assert.equal(may("/oauth/authorize"), false);
  });

  test("hands every other request to the provider untouched", async () => {
    const { env, ready } = harness();
    const answer = new Response("from provider");
    const provider = fakeProvider(answer);
    const handler = withAgentAuth<AgentAuthEnv, unknown>(provider);
    const request = new Request(url("/mcp"), { method: "POST", body: "{}" });
    assert.equal(await handler.fetch(request, env, {}), answer);
    assert.equal(provider.fetch.mock.calls.length, 1);
    assert.equal(provider.fetch.mock.calls[0][0], request);
    assert.equal(ready.mock.calls.length, 0);
  });

  test("an /agent/ path it does not own reaches the provider", async () => {
    const { env } = harness();
    const answer = new Response("from provider");
    const provider = fakeProvider(answer);
    const handler = withAgentAuth<AgentAuthEnv, unknown>(provider);
    const request = new Request(url("/agent/unknown"), { method: "POST" });
    assert.equal(await handler.fetch(request, env, {}), answer);
  });

  test("answers GET /oauth/jwks without the provider", async () => {
    const { env } = harness();
    const provider = fakeProvider();
    const handler = withAgentAuth<AgentAuthEnv, unknown>(provider);
    const out = await handler.fetch(new Request(url("/oauth/jwks")), env, {});
    assert.equal(out.status, 200);
    assert.equal(out.headers.get("cache-control"), "no-store");
    const { x, y } = JSON.parse(secret) as { x: string; y: string };
    const body = (await out.json()) as { keys: Record<string, unknown>[] };
    assert.equal(body.keys.length, 1);
    const [key] = body.keys;
    assert.equal(key.kty, "EC");
    assert.equal(key.x, x);
    assert.equal(key.y, y);
    assert.deepEqual(key.key_ops, ["verify"]);
    assert.equal("d" in key, false);
    assert.equal(provider.fetch.mock.calls.length, 0);
  });

  test("a provider grant on /oauth/token reaches it readable", async () => {
    const { env } = harness();
    const provider = fakeProvider();
    const handler = withAgentAuth<AgentAuthEnv, unknown>(provider);
    const form = "grant_type=authorization_code&code=abc&client_id=c1";
    const out = await handler.fetch(
      new Request(url("/oauth/token"), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form,
      }),
      env,
      {},
    );
    assert.equal(await out.text(), "from provider");
    assert.equal(provider.fetch.mock.calls.length, 1);
    const [forwarded] = provider.fetch.mock.calls[0];
    assert.equal(await forwarded.text(), form);
  });

  test("augments the provider's metadata on its discovery path", async () => {
    const { env } = harness();
    const provider = fakeProvider(jsonResponse(PROVIDER_METADATA));
    const handler = withAgentAuth<AgentAuthEnv, unknown>(provider);
    const out = await handler.fetch(new Request(METADATA_URL), env, {});
    const body = (await out.json()) as Record<string, unknown>;
    assert.deepEqual(body.agent_auth, AGENT_AUTH_BLOCK);
  });

  test("leaves the same document on another path alone", async () => {
    const { env } = harness();
    const answer = jsonResponse(PROVIDER_METADATA);
    const provider = fakeProvider(answer);
    const handler = withAgentAuth<AgentAuthEnv, unknown>(provider);
    const request = new Request(url("/.well-known/openid-configuration"));
    assert.equal(await handler.fetch(request, env, {}), answer);
  });

  test("passes ownerHelpers through to an owner revocation", async () => {
    const { env, unexpected } = harness();
    const provider = fakeProvider();
    const unwrapToken = vi.fn(async (_token: string) => null);
    const seen: AgentAuthEnv[] = [];
    const handler = withAgentAuth<AgentAuthEnv, unknown>(provider, {
      ownerHelpers: (environment) => {
        seen.push(environment);
        const helpers: Pick<OAuthHelpers, "unwrapToken"> = { unwrapToken };
        return helpers;
      },
    });
    const out = await handler.fetch(
      new Request(url("/oauth/revoke"), {
        method: "POST",
        headers: {
          authorization: "Bearer owner-oauth-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ registration_id: "r1" }),
      }),
      env,
      {},
    );
    assert.equal(out.status, 401);
    const body = (await out.json()) as { error: string };
    assert.equal(body.error, "access_denied");
    assert.deepEqual(unwrapToken.mock.calls, [["owner-oauth-token"]]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0], env);
    assert.equal(unexpected.mock.calls.length, 0);
    assert.equal(provider.fetch.mock.calls.length, 0);
  });
});
