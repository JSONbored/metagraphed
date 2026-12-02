// Owner-approved Auth.md registration end to end (src/agent-auth.ts): the
// agent registers, the owner of the address signs in with GitHub and approves
// with the agent's code, and only then does the claim become an identity
// assertion and audience-bound access tokens. The state is the real
// PostgreSQL store over migration 0097 (PGlite), the key a real ES256 key.
import assert from "node:assert/strict";
import { afterEach, beforeAll, beforeEach, describe, test } from "vitest";
import {
  AGENT_AUTH_CLAIM_GRANT,
  AGENT_AUTH_JWT_GRANT,
  handleAgentAuthGithubCallback,
  handleAgentAuthRequest,
  isAgentAuthReady,
  resolveAgentAuthExternalToken,
  type AgentAuthDeps,
  type AgentAuthEnv,
} from "../src/agent-auth.ts";
import { loadAgentAuthSigner } from "../src/agent-auth-jwt.ts";
import { createPgAgentAuthStore } from "../src/agent-auth-store-pg.ts";
import {
  AgentAuthCapacityError,
  type AgentAuthStore,
} from "../src/agent-auth-store.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { agentAuthDb } from "./helpers/agent-auth-db.ts";
import type { Row } from "./row-type.ts";

const ISSUER = "https://api.metagraph.sh";
const T = 1_700_000_000;
const COOKIE = "__Host-mg_agent_claim";
// tests/agent-auth-jwt.test.ts pins this seed's key; here only its kid.
const SEED = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const SEED_KID = "7WMvZsWcfKI2vryKTxMEwA-0e9BbaeZmknY6RL29rbY";

let jwk: string;
beforeAll(async () => {
  const generated = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pair = generated as CryptoKeyPair;
  const exported = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const { kty, crv, x, y, d } = exported as JsonWebKey;
  jwk = JSON.stringify({ kty, crv, x, y, d });
});

let fixture: Awaited<ReturnType<typeof agentAuthDb>>;
let store: AgentAuthStore;
beforeEach(async () => {
  resetModuleState();
  fixture = await agentAuthDb();
  store = createPgAgentAuthStore(fixture.runtime);
  await fixture.addUser(7);
});
afterEach(async () => fixture.close());

function env(overrides: Partial<AgentAuthEnv> = {}): AgentAuthEnv {
  return {
    GITHUB_OAUTH_CLIENT_ID: "client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "client-secret",
    API_KEY_LOOKUP_INTERNAL_TOKEN: "lookup-token",
    DATA_API: { fetch: async () => Response.json({ id: 7 }) },
    AGENT_AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
    AGENT_AUTH_STORE: store,
    AUTHMD_SIGNING_JWK: jwk,
    ...overrides,
  };
}

function post(
  path: string,
  body: Record<string, string>,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${ISSUER}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function form(
  path: string,
  body: Record<string, string>,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${ISSUER}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(body).toString(),
  });
}

/** The handler's answer at `now`; a declined request fails the test. */
async function call(
  request: Request,
  now: number,
  deps: AgentAuthDeps = {},
  environment: AgentAuthEnv = env(),
): Promise<Response> {
  const response = await handleAgentAuthRequest(
    request,
    environment,
    undefined,
    { now: () => now, ...deps },
  );
  assert.ok(response, `${request.method} ${request.url} was declined`);
  return response;
}

async function body(response: Response): Promise<Row> {
  return (await response.json()) as Row;
}

async function errorOf(response: Response): Promise<string> {
  return String((await body(response)).error);
}

/** GitHub's token, profile and verified-address answers. */
function github({
  emails = [{ email: "Owner@Example.com", verified: true }] as unknown,
  tokenStatus = 200,
} = {}): typeof fetch {
  return (async (url: string | URL | Request) => {
    const href = String(url);
    if (href === "https://github.com/login/oauth/access_token")
      return Response.json(
        { access_token: "gh-token" },
        { status: tokenStatus },
      );
    if (href === "https://api.github.com/user")
      return Response.json({ id: 42, login: "octocat" });
    if (href === "https://api.github.com/user/emails")
      return Response.json(emails);
    throw new Error(`unexpected fetch to ${href}`);
  }) as typeof fetch;
}

const pollClaim = (claimToken: string) =>
  form("/oauth/token", {
    grant_type: AGENT_AUTH_CLAIM_GRANT,
    claim_token: claimToken,
  });

interface Browser {
  cookie: string;
  state: string;
  csrf: string;
}

/** Register, then open the verification page the agent shows its owner. */
async function register(now = T) {
  const registered = await call(
    post("/agent/register", {
      type: "service_auth",
      login_hint: " Owner@Example.com ",
      client_name: "Test <agent>",
    }),
    now,
  );
  assert.equal(registered.status, 201);
  const view = await body(registered);
  const page = await call(new Request(view.claim.verification_uri), now + 1);
  assert.equal(page.status, 200);
  const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
  const [state, , csrf] = cookie.slice(COOKIE.length + 1).split("~");
  return {
    view,
    page,
    browser: { cookie, state: state!, csrf: csrf! } satisfies Browser,
  };
}

const sameOrigin = (browser: Browser) => ({
  origin: ISSUER,
  cookie: browser.cookie,
});

function callback(browser: Browser, state = browser.state) {
  return new Request(
    `${ISSUER}/oauth/callback/github?code=gh-code&state=${state}`,
    { headers: { cookie: browser.cookie } },
  );
}

/** Register and carry the owner through GitHub to the approval form. */
async function signedIn() {
  const registered = await register();
  const owner = await handleAgentAuthGithubCallback(
    callback(registered.browser),
    env(),
    { now: () => T + 5, fetch: github() },
  );
  assert.equal(owner.status, 200);
  return { ...registered, owner };
}

function approve(browser: Browser, userCode: string, approval = "yes") {
  return form(
    "/agent/approve",
    {
      state: browser.state,
      csrf: browser.csrf,
      user_code: userCode,
      approve: approval,
    },
    sameOrigin(browser),
  );
}

/** Registered, approved at T + 7 and claimed at T + 8. */
async function claimed() {
  const flow = await signedIn();
  const approved = await call(
    approve(flow.browser, flow.view.claim.user_code),
    T + 7,
  );
  assert.equal(approved.status, 200);
  const tokens = await call(pollClaim(flow.view.claim_token), T + 8);
  assert.equal(tokens.status, 200);
  return { ...flow, tokens: await body(tokens) };
}

describe("an owner-approved Auth.md registration", () => {
  test("is approved only by the verified owner's browser, with the agent's code", async () => {
    const { view, page, browser } = await register();
    assert.equal(view.registration_type, "service_auth");
    assert.match(view.registration_id, /^[0-9a-f-]{36}$/);
    assert.match(view.claim_token, /^mg_claim_[A-Za-z0-9_-]{43}$/);
    assert.equal(view.claim_url, `${ISSUER}/agent/claim`);
    assert.deepEqual(view.post_claim_scopes, ["profile"]);
    assert.match(view.claim.user_code, /^\d{6}$/);
    assert.equal(view.claim.expires_in, 600);
    assert.equal(view.claim.interval, 5);
    assert.equal(
      view.claim_token_expires,
      new Date((T + 600) * 1000).toISOString(),
    );

    // The page signs nobody in and approves nothing; it hands off to GitHub.
    assert.match(
      page.headers.get("content-security-policy")!,
      /form-action 'self' https:\/\/github\.com\/login\/oauth\/authorize/,
    );
    assert.match(page.headers.get("set-cookie")!, /Secure; HttpOnly/);
    assert.match(await page.text(), /does not approve this agent/);

    // Until the owner approves, the agent's poll is pending, then paced.
    const pending = await call(pollClaim(view.claim_token), T + 2);
    assert.equal(await errorOf(pending), "authorization_pending");
    const paced = await call(pollClaim(view.claim_token), T + 3);
    assert.equal(await errorOf(paced), "slow_down");
    assert.equal(paced.headers.get("retry-after"), "4");

    const handoff = await call(
      form(
        "/agent/verify",
        { state: browser.state, csrf: browser.csrf },
        sameOrigin(browser),
      ),
      T + 4,
    );
    assert.equal(handoff.status, 302);
    const target = new URL(handoff.headers.get("location")!);
    assert.equal(
      target.origin + target.pathname,
      "https://github.com/login/oauth/authorize",
    );
    assert.equal(target.searchParams.get("client_id"), "client-id");
    assert.equal(target.searchParams.get("state"), browser.state);
    assert.equal(target.searchParams.get("scope"), "read:user user:email");
    assert.equal(
      target.searchParams.get("redirect_uri"),
      `${ISSUER}/oauth/callback/github`,
    );

    const owner = await handleAgentAuthGithubCallback(
      callback(browser),
      env(),
      { now: () => T + 5, fetch: github() },
    );
    assert.equal(owner.status, 200);
    const approvalPage = await owner.text();
    assert.match(approvalPage, /octocat/);
    assert.match(approvalPage, /owner@example\.com/);
    assert.match(approvalPage, /Test &lt;agent&gt;/);
    // The state is spent: GitHub cannot be asked again with it.
    const again = await call(
      form(
        "/agent/verify",
        { state: browser.state, csrf: browser.csrf },
        sameOrigin(browser),
      ),
      T + 5,
    );
    assert.equal(again.status, 403);

    const code: string = view.claim.user_code;
    const wrong = code === "000000" ? "000001" : "000000";
    const refused = await call(approve(browser, wrong), T + 6);
    assert.equal(refused.status, 403);
    assert.equal(await errorOf(refused), "access_denied");
    const approved = await call(approve(browser, code), T + 7);
    assert.equal(approved.status, 200);
    assert.match(await approved.text(), /Agent approved/);
    assert.match(approved.headers.get("set-cookie")!, /Max-Age=0/);

    const tokens = await call(pollClaim(view.claim_token), T + 8);
    assert.equal(tokens.status, 200);
    const issued = await body(tokens);
    assert.match(issued.access_token, /^mg_agent_[A-Za-z0-9_-]{43}$/);
    assert.equal(issued.token_type, "Bearer");
    assert.equal(issued.scope, "profile");
    assert.equal(issued.expires_in, 3600 - 1);
    assert.equal(
      issued.assertion_expires,
      new Date((T + 7 + 3600) * 1000).toISOString(),
    );
    assert.equal(issued.identity_assertion.split(".").length, 3);

    assert.deepEqual(
      await resolveAgentAuthExternalToken(
        { token: issued.access_token, env: env() },
        { now: () => T + 9 },
      ),
      {
        props: { accountId: 7, agentRegistrationId: view.registration_id },
        audience: [`${ISSUER}/mcp`],
      },
    );
  });

  test("an identity assertion buys tokens for either MCP audience until it is revoked", async () => {
    const { view, tokens } = await claimed();
    const exchanged = await call(
      form("/oauth/token", {
        grant_type: AGENT_AUTH_JWT_GRANT,
        assertion: tokens.identity_assertion,
        resource: `${ISSUER}/mcp/core`,
        scope: "profile",
      }),
      T + 10,
    );
    assert.equal(exchanged.status, 200);
    const core = await body(exchanged);
    assert.equal(core.identity_assertion, undefined);
    const resolved = await resolveAgentAuthExternalToken(
      { token: core.access_token, env: env() },
      { now: () => T + 11 },
    );
    assert.deepEqual(resolved?.audience, [`${ISSUER}/mcp/core`]);

    // An access token is revoked alone.
    const revoked = await call(
      form("/oauth/revoke", { token: core.access_token }),
      T + 12,
    );
    assert.equal(revoked.status, 200);
    assert.deepEqual(await body(revoked), {});
    assert.equal(
      await resolveAgentAuthExternalToken(
        { token: core.access_token, env: env() },
        { now: () => T + 13 },
      ),
      null,
    );
    assert.ok(
      await resolveAgentAuthExternalToken(
        { token: tokens.access_token, env: env() },
        { now: () => T + 13 },
      ),
    );

    // The assertion revokes the registration, and every token with it.
    const ended = await call(
      form("/oauth/token", {
        token: tokens.identity_assertion,
        token_type_hint: "identity_assertion",
      }),
      T + 14,
    );
    assert.equal(ended.status, 200);
    assert.equal(
      await resolveAgentAuthExternalToken(
        { token: tokens.access_token, env: env() },
        { now: () => T + 15 },
      ),
      null,
    );
    const poll = await call(pollClaim(view.claim_token), T + 20);
    assert.equal(await errorOf(poll), "access_denied");
    const replay = await call(
      form("/oauth/token", {
        grant_type: AGENT_AUTH_JWT_GRANT,
        assertion: tokens.identity_assertion,
      }),
      T + 21,
    );
    assert.equal(await errorOf(replay), "invalid_grant");
  });

  test("the approving owner revokes a registration by id; nobody else can", async () => {
    const { view, tokens } = await claimed();
    const byId = (headers: Record<string, string> = {}) =>
      post("/oauth/revoke", { registration_id: view.registration_id }, headers);
    const malformed = await call(
      post("/oauth/revoke", { registration_id: "not an id" }),
      T + 10,
    );
    assert.equal(await errorOf(malformed), "invalid_request");
    const anonymous = await call(byId(), T + 10, {
      resolveOwner: async () => null,
    });
    assert.equal(anonymous.status, 401);
    // Another account's grant is answered alike and revokes nothing.
    const stranger = await call(byId(), T + 10, {
      resolveOwner: async () => ({ accountId: "8" }),
    });
    assert.equal(stranger.status, 200);
    assert.ok(
      await resolveAgentAuthExternalToken(
        { token: tokens.access_token, env: env() },
        { now: () => T + 11 },
      ),
    );
    // The owner's own OAuth bearer, read through the provider's helpers.
    const owner = await call(
      byId({ authorization: "Bearer owner-oauth-token" }),
      T + 12,
      {
        ownerHelpers: () => ({
          unwrapToken: (async () => ({
            scope: ["profile"],
            userId: "7",
            grant: { props: { accountId: 7 } },
          })) as never,
        }),
      },
    );
    assert.equal(owner.status, 200);
    assert.equal(
      await resolveAgentAuthExternalToken(
        { token: tokens.access_token, env: env() },
        { now: () => T + 13 },
      ),
      null,
    );
  });

  test("a claim can be re-shown with a fresh code, or rotated to a new token", async () => {
    const { view } = await register();
    const mismatch = await call(
      post("/agent/claim", {
        claim_token: view.claim_token,
        email: "someone@example.com",
      }),
      T + 2,
    );
    assert.equal(await errorOf(mismatch), "invalid_request");
    const shown = await call(
      post("/agent/claim", {
        claim_token: view.claim_token,
        email: "OWNER@example.com",
      }),
      T + 3,
    );
    assert.equal(shown.status, 200);
    const attempt = await body(shown);
    assert.equal(attempt.status, "initiated");
    assert.equal(attempt.claim_attempt_id, `${view.registration_id}_2`);
    assert.match(attempt.claim_attempt.verification_uri, /claim_version=2$/);
    // The old version's page no longer opens.
    const stale = await call(new Request(view.claim.verification_uri), T + 4);
    assert.equal(stale.status, 400);

    const rotated = await call(
      post("/agent/rotate", { claim_token: view.claim_token }),
      T + 5,
    );
    assert.equal(rotated.status, 200);
    const next = await body(rotated);
    assert.notEqual(next.claim_token, view.claim_token);
    assert.equal(next.registration_id, view.registration_id);
    const old = await call(
      post("/agent/rotate", { claim_token: view.claim_token }),
      T + 6,
    );
    assert.equal(await errorOf(old), "invalid_grant");
    const unknown = await call(
      post("/agent/claim", { claim_token: "mg_claim_unknown", email: "a@b.c" }),
      T + 6,
    );
    assert.equal(await errorOf(unknown), "invalid_grant");
    const missing = await call(post("/agent/claim", {}), T + 6);
    assert.equal(await errorOf(missing), "invalid_request");
  });
});

describe("what the flow refuses", () => {
  test("routes and grants it does not own are the provider's", async () => {
    for (const request of [
      new Request(`${ISSUER}/mcp`),
      new Request(`${ISSUER}/oauth/token`),
      form("/oauth/token", { grant_type: "authorization_code" }),
      form("/oauth/token", { token: "gho_provider_token" }),
      form("/oauth/revoke", { token: "gho_provider_token" }),
      new Request(`${ISSUER}/oauth/revoke`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "token=x",
      }),
    ])
      assert.equal(
        await handleAgentAuthRequest(request, env(), undefined, {
          now: () => T,
        }),
        null,
        `${request.method} ${request.url}`,
      );
  });

  test("methods, bodies and preflights are answered before any state is read", async () => {
    const preflight = await call(
      new Request(`${ISSUER}/agent/register`, { method: "OPTIONS" }),
      T,
    );
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get("access-control-allow-methods"),
      "GET, POST, OPTIONS",
    );
    for (const request of [
      new Request(`${ISSUER}/agent/register`),
      new Request(`${ISSUER}/oauth/jwks`, { method: "POST", body: "{}" }),
    ])
      assert.equal((await call(request, T)).status, 405);

    const raw = (text: string, headers: Record<string, string>) =>
      new Request(`${ISSUER}/agent/register`, {
        method: "POST",
        headers,
        body: text,
      });
    const json = { "content-type": "application/json" };
    for (const request of [
      raw("{}", { "content-type": "text/plain" }),
      raw("{}", { ...json, "content-length": "9000" }),
      raw(JSON.stringify({ pad: "x".repeat(9000) }), json),
      raw("[]", json),
      raw("{", json),
      raw("type=service_auth&type=service_auth", {
        "content-type": "application/x-www-form-urlencoded",
      }),
      new Request(`${ISSUER}/agent/register`, { method: "POST" }),
    ]) {
      const response = await call(request, T);
      assert.equal(response.status, 400);
      assert.equal(await errorOf(response), "invalid_request");
    }
  });

  test("a deployment with only AUTHMD_SIGNING_SEED serves its derived key", async () => {
    const seeded = env({
      AUTHMD_SIGNING_JWK: undefined,
      AUTHMD_SIGNING_SEED: SEED,
    });
    assert.equal(await isAgentAuthReady(seeded), true);
    const url = `${ISSUER}/oauth/jwks`;
    const keys = await call(new Request(url), T, {}, seeded);
    assert.equal(keys.status, 200);
    assert.equal((await body(keys)).keys[0].kid, SEED_KID);
    // The JWK wins when both are set.
    const preferred = env({ AUTHMD_SIGNING_SEED: SEED });
    const both = await call(new Request(url), T, {}, preferred);
    assert.notEqual((await body(both)).keys[0].kid, SEED_KID);
  });

  test("an unprovisioned or unavailable deployment answers 503, never a credential", async () => {
    const unprovisioned = [
      { AGENT_AUTH_RATE_LIMITER: undefined },
      { GITHUB_OAUTH_CLIENT_SECRET: undefined },
      { AGENT_AUTH_STORE: undefined },
      { AUTHMD_SIGNING_JWK: undefined },
      { AUTHMD_SIGNING_JWK: "{}" },
      { AUTHMD_SIGNING_JWK: undefined, AUTHMD_SIGNING_SEED: "ab" },
      { AUTHMD_SIGNING_JWK: "{}", AUTHMD_SIGNING_SEED: SEED },
    ];
    for (const overrides of unprovisioned) {
      const response = await call(
        new Request(`${ISSUER}/oauth/jwks`),
        T,
        {},
        env(overrides),
      );
      assert.equal(response.status, 503);
      assert.equal(await errorOf(response), "temporarily_unavailable");
      assert.equal(await isAgentAuthReady(env(overrides)), false);
    }
    assert.equal(await isAgentAuthReady(env()), true);
    const keys = await call(new Request(`${ISSUER}/oauth/jwks`), T);
    assert.equal(keys.status, 200);
    assert.equal((await body(keys)).keys[0].kty, "EC");

    const failing = {
      ...store,
      createRegistration: async () => {
        throw new Error("pool exhausted");
      },
    } as AgentAuthStore;
    const full = {
      ...store,
      createRegistration: async () => {
        throw new AgentAuthCapacityError();
      },
    } as AgentAuthStore;
    const registration = () =>
      post("/agent/register", {
        type: "service_auth",
        login_hint: "owner@example.com",
      });
    const down = await call(registration(), T, { store: failing });
    assert.equal(down.status, 503);
    const capacity = await call(registration(), T, { store: full });
    assert.equal(capacity.status, 503);
    assert.equal(capacity.headers.get("retry-after"), "60");
    const unstored = await call(registration(), T, {
      store: { ...store, createRegistration: async () => null },
    });
    assert.equal(unstored.status, 503);
  });

  test("the per-client limiter answers slow_down before any work", async () => {
    let key = "";
    const limited = env({
      AGENT_AUTH_RATE_LIMITER: {
        limit: async (input: { key: string }) => {
          key = input.key;
          return { success: false };
        },
      },
    });
    const response = await call(
      post(
        "/agent/register",
        { type: "service_auth", login_hint: "owner@example.com" },
        { "cf-connecting-ip": "203.0.113.4" },
      ),
      T,
      {},
      limited,
    );
    assert.equal(response.status, 429);
    assert.equal(await errorOf(response), "slow_down");
    assert.equal(key, "agent-auth:203.0.113.4");
    const signIn = await handleAgentAuthGithubCallback(
      new Request(`${ISSUER}/oauth/callback/github?code=c&state=s`),
      limited,
      { now: () => T },
    );
    assert.equal(signIn.status, 429);
  });

  test("a registration needs service_auth, an email and a bounded name", async () => {
    const invalid: Record<string, string>[] = [
      { type: "user_auth", login_hint: "owner@example.com" },
      { type: "service_auth", login_hint: "not-an-email" },
      {
        type: "service_auth",
        login_hint: "owner@example.com",
        client_name: "n".repeat(81),
      },
    ];
    for (const fields of invalid) {
      const response = await call(post("/agent/register", fields), T);
      assert.equal(await errorOf(response), "invalid_request");
    }
    const unnamed = await call(
      post("/agent/register", {
        type: "service_auth",
        login_hint: "owner@example.com",
      }),
      T,
    );
    const view = await body(unnamed);
    assert.equal(
      (await store.getRegistration(view.registration_id))?.agentName,
      "Unnamed agent",
    );
  });

  test("token requests outside the claim and assertion grants' terms", async () => {
    const signer = (await loadAgentAuthSigner(jwk, ISSUER))!;
    const { view } = await register();
    const cases: [Record<string, string>, string][] = [
      [
        { grant_type: AGENT_AUTH_CLAIM_GRANT, resource: `${ISSUER}/other` },
        "invalid_target",
      ],
      [
        { grant_type: AGENT_AUTH_CLAIM_GRANT, scope: "profile admin" },
        "invalid_scope",
      ],
      [{ grant_type: AGENT_AUTH_CLAIM_GRANT }, "invalid_request"],
      [
        { grant_type: AGENT_AUTH_CLAIM_GRANT, claim_token: "mg_claim_none" },
        "expired_token",
      ],
      [{ grant_type: AGENT_AUTH_JWT_GRANT }, "invalid_request"],
      [
        { grant_type: AGENT_AUTH_JWT_GRANT, assertion: "a.b.c" },
        "invalid_grant",
      ],
      [
        {
          grant_type: AGENT_AUTH_JWT_GRANT,
          assertion: await signer.sign("reg-unknown", T, T + 3600),
        },
        "invalid_grant",
      ],
      // Signed for a registration nobody approved: no token is issued.
      [
        {
          grant_type: AGENT_AUTH_JWT_GRANT,
          assertion: await signer.sign(view.registration_id, T, T + 3600),
        },
        "invalid_grant",
      ],
    ];
    for (const [fields, expected] of cases)
      assert.equal(
        await errorOf(await call(form("/oauth/token", fields), T + 2)),
        expected,
        JSON.stringify(fields),
      );
    // A claim past its window is expired.
    const late = await call(pollClaim(view.claim_token), T + 600);
    assert.equal(await errorOf(late), "expired_token");
  });

  test("revocation requests it cannot act on", async () => {
    const missing = await call(
      form("/oauth/revoke", { token_type_hint: "identity_assertion" }),
      T,
    );
    assert.equal(await errorOf(missing), "invalid_request");
    const hint = await call(
      form("/oauth/revoke", {
        token: "mg_agent_x",
        token_type_hint: "refresh_token",
      }),
      T,
    );
    assert.equal(await errorOf(hint), "unsupported_token_type");
    // Unknown tokens and unverifiable assertions are answered as revoked.
    for (const fields of [
      { token: "mg_agent_unknown", token_type_hint: "access_token" },
      { token: "x.y.z", token_type_hint: "identity_assertion" },
    ]) {
      const response = await call(form("/oauth/revoke", fields), T);
      assert.equal(response.status, 200);
    }
  });

  test("the verification page and browser posts need a live, same-origin session", async () => {
    const { view, browser } = await register();
    for (const [id, version] of [
      ["bad%20id", "1"],
      [view.registration_id as string, "9"],
    ]) {
      const uri = `${ISSUER}/agent/verify?registration_id=${id}`;
      const response = await call(
        new Request(`${uri}&claim_version=${version}`),
        T + 2,
      );
      assert.equal(await errorOf(response), "invalid_request");
    }
    const expired = await call(
      new Request(view.claim.verification_uri),
      T + 600,
    );
    assert.equal(expired.status, 400);

    const fields = { state: browser.state, csrf: browser.csrf };
    for (const request of [
      form("/agent/verify", fields),
      form("/agent/verify", fields, { cookie: browser.cookie }),
      form(
        "/agent/verify",
        { ...fields, csrf: "x".repeat(43) },
        sameOrigin(browser),
      ),
      form("/agent/verify", fields, {
        origin: ISSUER,
        cookie: `${browser.cookie}; ${browser.cookie}`,
      }),
      form("/agent/verify", fields, {
        origin: ISSUER,
        cookie: `${COOKIE}=agent_auth_short~a~b`,
      }),
      form("/agent/verify", fields, {
        origin: ISSUER,
        cookie: `${COOKIE}=agent_auth_${"a".repeat(43)}~${"b".repeat(43)}`,
      }),
    ]) {
      const response = await call(request, T + 3);
      assert.equal(response.status, 403);
    }
    // The ceremony expired with the claim's window.
    const late = await call(
      form("/agent/verify", fields, sameOrigin(browser)),
      T + 601,
    );
    assert.equal(late.status, 403);

    for (const [code, approval] of [
      ["12345", "yes"],
      ["abcdef", "yes"],
      [view.claim.user_code as string, "no"],
    ]) {
      const response = await call(approve(browser, code!, approval), T + 3);
      assert.equal(await errorOf(response), "invalid_request");
    }
    // Before GitHub has proven the owner, even the right code approves nothing.
    const early = await call(approve(browser, view.claim.user_code), T + 3);
    assert.equal(early.status, 403);
  });

  test("GitHub must prove the owner of the registration's address", async () => {
    async function answer(
      browser: Browser,
      deps: AgentAuthDeps,
      environment = env(),
      state = browser.state,
    ): Promise<Response> {
      return handleAgentAuthGithubCallback(
        callback(browser, state),
        environment,
        deps,
      );
    }

    const unprovisioned = await handleAgentAuthGithubCallback(
      new Request(`${ISSUER}/oauth/callback/github?code=c&state=s`),
      env({ AUTHMD_SIGNING_JWK: undefined }),
    );
    assert.equal(unprovisioned.status, 503);

    const { browser } = await register();
    const forged = await answer(
      browser,
      { now: () => T + 5, fetch: github() },
      env(),
      "agent_auth_other",
    );
    assert.equal(forged.status, 403);
    const bare = new Request(callback(browser).url);
    const noCookie = await handleAgentAuthGithubCallback(bare, env(), {
      now: () => T + 5,
    });
    assert.equal(noCookie.status, 403);

    const failed = await answer(browser, {
      now: () => T + 5,
      fetch: github({ tokenStatus: 500 }),
    });
    assert.equal(failed.status, 502);
    // The state was spent by that attempt.
    const spent = await answer(browser, { now: () => T + 6, fetch: github() });
    assert.equal(spent.status, 403);

    const unverified = await register();
    const notVerified = await answer(unverified.browser, {
      now: () => T + 5,
      fetch: github({
        emails: [{ email: "owner@example.com", verified: false }],
      }),
    });
    assert.equal(notVerified.status, 403);

    const storageDown = await register();
    const noAccount = await answer(
      storageDown.browser,
      { now: () => T + 5, fetch: github() },
      env({
        DATA_API: {
          fetch: async () => new Response("down", { status: 500 }),
        },
      }),
    );
    assert.equal(noAccount.status, 503);

    const unknownUser = await register();
    const notStored = await answer(
      unknownUser.browser,
      { now: () => T + 5, fetch: github() },
      env({ DATA_API: { fetch: async () => Response.json({ id: 99 }) } }),
    );
    assert.equal(notStored.status, 403);

    const broken = await register();
    const thrown = await answer(broken.browser, {
      now: () => T + 5,
      fetch: github(),
      store: {
        ...store,
        consumeOAuthState: async () => {
          throw new Error("lost connection");
        },
      },
    });
    assert.equal(thrown.status, 503);

    // Registered after the earlier claims expired: an address holds only a
    // few live pending registrations.
    const unlisted = await register(T + 700);
    const noAccountId = await answer(
      unlisted.browser,
      { now: () => T + 705, fetch: github() },
      env({ DATA_API: { fetch: async () => Response.json(null) } }),
    );
    assert.equal(noAccountId.status, 503);
  });

  test("an external token is resolved only while its registration is live", async () => {
    const short = { token: "mg_agent_short", env: env() };
    assert.equal(await resolveAgentAuthExternalToken(short), null);
    const token = `mg_agent_${"a".repeat(43)}`;
    assert.equal(
      await resolveAgentAuthExternalToken({
        token,
        env: env({ AGENT_AUTH_STORE: undefined }),
      }),
      null,
    );
    assert.equal(
      await resolveAgentAuthExternalToken({ token, env: env() }),
      null,
    );
    assert.equal(
      await resolveAgentAuthExternalToken(
        { token, env: env() },
        {
          store: {
            ...store,
            resolveToken: async () => {
              throw new Error("statement timeout");
            },
          },
        },
      ),
      null,
    );
  });

  test("a race, a malformed input or an unusable owner answers no credential", async () => {
    const tooLong = await call(
      post("/agent/register", {
        type: "service_auth",
        login_hint: `${"a".repeat(250)}@example.com`,
      }),
      T,
    );
    assert.equal(await errorOf(tooLong), "invalid_request");
    const unsigned = await call(
      post("/agent/register", {
        type: "service_auth",
        login_hint: "owner@example.com",
      }),
      T,
      { signer: null },
    );
    assert.equal(unsigned.status, 503);

    const registered = await call(
      post("/agent/register", {
        type: "service_auth",
        login_hint: "owner@example.com",
      }),
      T,
    );
    const view = await body(registered);
    // The claim was rotated between reading it and replacing it.
    const raced = await call(
      post("/agent/rotate", { claim_token: view.claim_token }),
      T + 1,
      { store: { ...store, rotateClaim: async () => null } },
    );
    assert.equal(await errorOf(raced), "invalid_grant");
    // The registration changed before its browser ceremony was admitted.
    const changed = await call(
      new Request(view.claim.verification_uri),
      T + 1,
      { store: { ...store, createCeremony: async () => null } },
    );
    assert.equal(await errorOf(changed), "invalid_request");
    const unnamed = await call(
      new Request(`${ISSUER}/agent/verify?claim_version=1`),
      T + 1,
    );
    assert.equal(await errorOf(unnamed), "invalid_request");

    // Revocations of what is not an Auth.md token are the provider's.
    const revoke = (token: unknown) =>
      handleAgentAuthRequest(
        new Request(`${ISSUER}/oauth/revoke`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
        }),
        env(),
        undefined,
        { now: () => T },
      );
    const unpadded = (json: string) => btoa(json).replace(/=+$/, "");
    for (const header of [
      "",
      "A".repeat(685),
      "!!",
      unpadded("1"),
      unpadded("null"),
      unpadded("{}"),
      unpadded('{"typ":"JWT"}'),
    ])
      assert.equal(await revoke(`${header}.x.y`), null, header);
    assert.equal(await revoke(5), null);

    // A resolved token whose owner is not a positive account id is no one.
    const token = `mg_agent_${"a".repeat(43)}`;
    for (const ownerId of ["0", "9007199254740993"])
      assert.equal(
        await resolveAgentAuthExternalToken(
          { token, env: env() },
          {
            store: {
              ...store,
              resolveToken: async () =>
                ({ id: "reg-1", ownerKind: "github", ownerId }) as never,
            },
          },
        ),
        null,
        ownerId,
      );
  });
});
