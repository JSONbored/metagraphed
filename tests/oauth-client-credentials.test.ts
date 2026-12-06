// The OAuth client-credentials grant for /mcp (src/oauth-client-credentials.ts).
//
// The unit half pins the declaration parser, the token endpoint and the token
// resolver one branch at a time. The integration half runs the grant in front
// of the REAL pinned provider (the generated native bundle), because the claim
// worth testing is end to end: a token issued here is accepted at /mcp by the
// provider's own apiRoute machinery and reaches the handler as the client,
// while the provider's existing flows are untouched.
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, describe, test, vi } from "vitest";
import {
  buildOAuthProviderOptions,
  UNUSED_DEFAULT_HANDLER,
} from "../src/github-oauth.ts";
import {
  CLIENT_TOKEN_TTL_SECONDS,
  clientToolPermitted,
  declaredOAuthClients,
  handleClientCredentialsTokenRequest,
  OAUTH_TOKEN_ENDPOINT,
  oauthClientFromProps,
  refuseClientCredentialsRegistration,
  resolveClientCredentialsToken,
  withClientCredentialsGrant,
} from "../src/oauth-client-credentials.ts";
import {
  assertClientCredentialsConfig,
  CLIENT_READ_SCOPE,
  parseOAuthClients,
} from "../src/oauth-client-declaration.ts";
import { sha256Hex } from "../src/sha256-hex.ts";
import { nativeOAuthFixture } from "./helpers/native-oauth-fixture.ts";

const CLIENT = "automation-agent";
const SECRET = "synthetic-client-secret-for-tests-only-0123456789";
const OTHER = "second-agent";
const OTHER_SECRET = "another-synthetic-client-secret-for-tests-only";
const NOW = 1_800_000_000;
const ORIGIN = "https://api.example.test";
const TOKEN_SECRET = "synthetic-token-signing-secret-for-tests-only";

async function declaration(
  clients: {
    id: string;
    secret: string;
    write_tools?: string[];
  }[] = [
    { id: CLIENT, secret: SECRET },
    { id: OTHER, secret: OTHER_SECRET, write_tools: ["write_subnet_surface"] },
  ],
): Promise<string> {
  return JSON.stringify(
    await Promise.all(
      clients.map(async ({ id, secret, write_tools }) => ({
        client_id: id,
        secret_sha256: await sha256Hex(secret),
        ...(write_tools ? { write_tools } : {}),
      })),
    ),
  );
}

async function env(
  clients?: Parameters<typeof declaration>[0],
  tokenSecret = TOKEN_SECRET,
) {
  return {
    MCP_OAUTH_CLIENTS: await declaration(clients),
    MCP_OAUTH_TOKEN_SECRET: tokenSecret,
  };
}

/** The grant's MAC, re-derived independently, to sign tokens it never issued. */
async function sign(
  claims: Record<string, unknown>,
  secretSha256: string,
  clientId: string,
  tokenSecret = TOKEN_SECRET,
): Promise<string> {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(tokenSecret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: Buffer.from(secretSha256, "hex"),
      info: new TextEncoder().encode(
        `metagraphed mcp client-credentials token v1\n${clientId}`,
      ),
    },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`mgcc.${payload}`),
  );
  return `mgcc.${payload}.${Buffer.from(mac).toString("base64url")}`;
}

function basic(id: string, secret: string): string {
  return `Basic ${btoa(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`)}`;
}

function tokenRequest(
  values: Record<string, string> | URLSearchParams,
  headers: Record<string, string> = {},
  url = `${ORIGIN}${OAUTH_TOKEN_ENDPOINT}`,
): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body:
      values instanceof URLSearchParams ? values : new URLSearchParams(values),
  });
}

async function issue(
  environment: { MCP_OAUTH_CLIENTS: string; MCP_OAUTH_TOKEN_SECRET?: string },
  values: Record<string, string> = {},
  id = CLIENT,
  secret = SECRET,
  now = NOW,
) {
  const response = await handleClientCredentialsTokenRequest(
    tokenRequest(
      { grant_type: "client_credentials", ...values },
      { authorization: basic(id, secret) },
    ),
    environment,
    now,
  );
  assert.ok(response);
  return response;
}

async function tokenFrom(response: Response): Promise<string> {
  const body = (await response.json()) as { access_token: string };
  return body.access_token;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("client declaration", () => {
  test("parses clients with read scope and explicitly named write tools", async () => {
    const clients = parseOAuthClients(await declaration());
    assert.deepEqual(
      clients.map(({ clientId, scopes }) => ({ clientId, scopes })),
      [
        { clientId: CLIENT, scopes: [CLIENT_READ_SCOPE] },
        {
          clientId: OTHER,
          scopes: [CLIENT_READ_SCOPE, "mcp:tool:write_subnet_surface"],
        },
      ],
    );
    assert.equal(clients[0]!.secretSha256, await sha256Hex(SECRET));
    assert.ok(Object.isFrozen(clients) && Object.isFrozen(clients[0]));
  });

  test("absent or blank declares no clients", () => {
    for (const raw of [undefined, null, "", "   "])
      assert.deepEqual(parseOAuthClients(raw), []);
  });

  test("refuses a malformed declaration whole", async () => {
    const digest = await sha256Hex(SECRET);
    const entry = { client_id: CLIENT, secret_sha256: digest };
    for (const [raw, message] of [
      ["{", /not valid JSON/],
      ["{}", /must be a JSON array/],
      [JSON.stringify(Array(33).fill(entry)), /more than 32/],
      [JSON.stringify(["client"]), /must be an object/],
      [JSON.stringify([null]), /must be an object/],
      [JSON.stringify([{ ...entry, secret: SECRET }]), /unsupported field/],
      [JSON.stringify([{ ...entry, client_id: 7 }]), /client_id is invalid/],
      [JSON.stringify([{ ...entry, client_id: "" }]), /client_id is invalid/],
      [
        JSON.stringify([{ ...entry, client_id: "https://client.example/x" }]),
        /client_id is invalid/,
      ],
      [JSON.stringify([entry, entry]), /declared twice/],
      [
        JSON.stringify([{ ...entry, secret_sha256: digest.toUpperCase() }]),
        /secret_sha256/,
      ],
      [JSON.stringify([{ ...entry, secret_sha256: SECRET }]), /secret_sha256/],
      [JSON.stringify([{ ...entry, write_tools: "all" }]), /write_tools/],
      [
        JSON.stringify([{ ...entry, write_tools: ["Bad-Name"] }]),
        /write_tools/,
      ],
      [JSON.stringify([{ ...entry, write_tools: [1] }]), /write_tools/],
      [
        JSON.stringify([{ ...entry, write_tools: ["a_tool", "a_tool"] }]),
        /write_tools/,
      ],
      [
        JSON.stringify([
          {
            ...entry,
            write_tools: Array.from({ length: 65 }, (_, i) => `tool_${i}`),
          },
        ]),
        /write_tools/,
      ],
    ] as const)
      assert.throws(() => parseOAuthClients(raw), message, raw.slice(0, 60));
  });

  test("a declaration without a usable token secret offers no clients", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const declared = await declaration();
    for (const secret of [undefined, "", "too-short"]) {
      assert.deepEqual(
        declaredOAuthClients({
          MCP_OAUTH_CLIENTS: declared,
          MCP_OAUTH_TOKEN_SECRET: secret,
        }),
        [],
      );
    }
    assert.match(
      String(log.mock.calls[0]![0]),
      /oauth_client_declaration_invalid.*MCP_OAUTH_TOKEN_SECRET/,
    );
    // Supplying the secret takes effect without a restart.
    assert.equal(declaredOAuthClients(await env()).length, 2);
  });

  test("the whole configuration is validated for the native start", async () => {
    assertClientCredentialsConfig({});
    assertClientCredentialsConfig({ MCP_OAUTH_CLIENTS: "[]" });
    assertClientCredentialsConfig(await env());
    const declared = await declaration();
    for (const secret of [undefined, " ".repeat(40), "x".repeat(31)])
      assert.throws(
        () =>
          assertClientCredentialsConfig({
            MCP_OAUTH_CLIENTS: declared,
            MCP_OAUTH_TOKEN_SECRET: secret,
          }),
        /MCP_OAUTH_TOKEN_SECRET must be at least 32 characters/,
      );
    assert.throws(
      () => assertClientCredentialsConfig({ MCP_OAUTH_CLIENTS: "{" }),
      /not valid JSON/,
    );
  });

  test("a malformed runtime declaration fails closed and is logged once", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const environment = {
      MCP_OAUTH_CLIENTS: "[malformed-runtime-declaration",
      MCP_OAUTH_TOKEN_SECRET: TOKEN_SECRET,
    };
    assert.deepEqual(declaredOAuthClients(environment), []);
    assert.deepEqual(declaredOAuthClients(environment), []);
    assert.equal(log.mock.calls.length, 1);
    assert.match(
      String(log.mock.calls[0]![0]),
      /oauth_client_declaration_invalid.*not valid JSON/,
    );
    assert.deepEqual(declaredOAuthClients(null), []);
    assert.deepEqual(declaredOAuthClients(undefined), []);
  });
});

describe("token endpoint", () => {
  test("issues a bearer token for a declared client, with no refresh token", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const response = await issue(await env());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("pragma"), "no-cache");
    const body = (await response.json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), [
      "access_token",
      "expires_in",
      "scope",
      "token_type",
    ]);
    assert.equal(body.token_type, "bearer");
    assert.equal(body.expires_in, CLIENT_TOKEN_TTL_SECONDS);
    assert.equal(body.scope, CLIENT_READ_SCOPE);
    assert.match(String(body.access_token), /^mgcc\.[\w-]+\.[\w-]+$/);
    assert.equal("refresh_token" in body, false);
    const line = JSON.parse(String(log.mock.calls.at(-1)![0]));
    assert.deepEqual(line, {
      level: "info",
      event: "oauth_client_credentials_issued",
      client_id: CLIENT,
      scope: CLIENT_READ_SCOPE,
      expires_in: CLIENT_TOKEN_TTL_SECONDS,
    });
    assert.doesNotMatch(JSON.stringify(log.mock.calls), new RegExp(SECRET));
  });

  test("accepts client_secret_post as well as Basic", async () => {
    const response = await handleClientCredentialsTokenRequest(
      tokenRequest({
        grant_type: "client_credentials",
        client_id: OTHER,
        client_secret: OTHER_SECRET,
      }),
      await env(),
      NOW,
    );
    assert.equal(response?.status, 200);
    const body = (await response!.json()) as { scope: string };
    assert.equal(body.scope, "mcp:read mcp:tool:write_subnet_surface");
  });

  test("accepts a secret containing '+' whether or not the client form-encoded it", async () => {
    const plus = "synthetic+secret/with+plus=signs+for+tests";
    const environment = await env([{ id: CLIENT, secret: plus }]);
    for (const authorization of [
      basic(CLIENT, plus),
      // curl -u / requests auth=(id, secret): no form encoding at all.
      `Basic ${btoa(`${CLIENT}:${plus}`)}`,
    ]) {
      const response = await handleClientCredentialsTokenRequest(
        tokenRequest({ grant_type: "client_credentials" }, { authorization }),
        environment,
        NOW,
      );
      assert.equal(response?.status, 200, authorization);
    }
    // A secret that is not valid form encoding is taken as sent.
    const percent = "synthetic%secret-not-form-encoded-for-tests";
    const raw = await handleClientCredentialsTokenRequest(
      tokenRequest(
        { grant_type: "client_credentials" },
        { authorization: `Basic ${btoa(`${CLIENT}:${percent}`)}` },
      ),
      await env([{ id: CLIENT, secret: percent }]),
      NOW,
    );
    assert.equal(raw?.status, 200);
  });

  test("issues a requested subset of the client's scopes, and nothing more", async () => {
    const environment = await env();
    const narrowed = await issue(
      environment,
      { scope: "mcp:tool:write_subnet_surface" },
      OTHER,
      OTHER_SECRET,
    );
    assert.equal(
      ((await narrowed.json()) as { scope: string }).scope,
      "mcp:tool:write_subnet_surface",
    );
    for (const scope of [
      "mcp:tool:write_subnet_surface",
      "profile",
      "mcp:read mcp:write",
    ]) {
      const refused = await issue(environment, { scope });
      assert.equal(refused.status, 400, scope);
      assert.equal(
        ((await refused.json()) as { error: string }).error,
        "invalid_scope",
      );
    }
    // A blank scope parameter means the client's whole configured scope.
    const blank = await issue(environment, { scope: "  " });
    assert.equal(((await blank.json()) as { scope: string }).scope, "mcp:read");
  });

  test("refuses a wrong secret and an unknown client alike", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const environment = await env();
    for (const [id, secret] of [
      [CLIENT, "wrong-synthetic-secret"],
      [CLIENT, OTHER_SECRET],
      ["undeclared-client", SECRET],
    ]) {
      const response = await issue(environment, {}, id, secret);
      assert.equal(response.status, 401, id);
      assert.equal(
        response.headers.get("www-authenticate"),
        'Basic realm="metagraphed"',
      );
      assert.deepEqual(await response.json(), {
        error: "invalid_client",
        error_description: "Client authentication failed",
      });
    }
    const lines = log.mock.calls.map((call) => JSON.parse(String(call[0])));
    assert.deepEqual(lines[0], {
      level: "warn",
      event: "oauth_client_credentials_refused",
      error: "invalid_client",
      client_id: CLIENT,
    });
    // An undeclared id is never echoed into the log.
    assert.equal(lines[2].declared, false);
    assert.equal("client_id" in lines[2], false);
  });

  test("a client authenticating in the body is refused without a Basic challenge", async () => {
    const response = await handleClientCredentialsTokenRequest(
      tokenRequest({
        grant_type: "client_credentials",
        client_id: CLIENT,
        client_secret: "wrong",
      }),
      await env(),
    );
    assert.equal(response?.status, 401);
    assert.equal(response!.headers.get("www-authenticate"), null);
  });

  test("refuses malformed client authentication", async () => {
    const environment = await env();
    const cases: [Record<string, string>, Record<string, string>, number][] = [
      [{}, {}, 401],
      [{ client_id: CLIENT }, {}, 401],
      [{ client_secret: SECRET }, {}, 401],
      [{ client_id: CLIENT, client_secret: "" }, {}, 401],
      [{ client_id: CLIENT, client_secret: "x".repeat(513) }, {}, 401],
      [{}, { authorization: "Basic !!!not-base64" }, 401],
      [{}, { authorization: `Basic ${btoa("no-separator")}` }, 401],
      [{}, { authorization: `Basic ${btoa(`${CLIENT}:%E0%A4%A`)}` }, 401],
      [{}, { authorization: `Basic ${btoa(`%E0%A4%A:${SECRET}`)}` }, 401],
      [{}, { authorization: `Basic ${btoa(`:${SECRET}`)}` }, 401],
      [{ client_id: CLIENT }, { authorization: basic(CLIENT, SECRET) }, 400],
      [
        { client_secret: SECRET },
        { authorization: basic(CLIENT, SECRET) },
        400,
      ],
    ];
    for (const [values, headers, status] of cases) {
      const response = await handleClientCredentialsTokenRequest(
        tokenRequest({ grant_type: "client_credentials", ...values }, headers),
        environment,
      );
      assert.equal(response?.status, status, JSON.stringify([values, headers]));
    }
  });

  test("refuses a repeated parameter", async () => {
    const params = new URLSearchParams([
      ["grant_type", "client_credentials"],
      ["scope", "mcp:read"],
      ["scope", "mcp:read"],
    ]);
    const response = await handleClientCredentialsTokenRequest(
      tokenRequest(params, { authorization: basic(CLIENT, SECRET) }),
      await env(),
    );
    assert.equal(response?.status, 400);
    assert.match(
      ((await response!.json()) as { error_description: string })
        .error_description,
      /"scope" must not be repeated/,
    );
  });

  test("allows a repeated resource parameter, as the provider does", async () => {
    const params = new URLSearchParams([
      ["grant_type", "client_credentials"],
      ["resource", `${ORIGIN}/mcp`],
      ["resource", `${ORIGIN}/mcp/core`],
    ]);
    const response = await handleClientCredentialsTokenRequest(
      tokenRequest(params, { authorization: basic(CLIENT, SECRET) }),
      await env(),
    );
    assert.equal(response?.status, 200);
  });

  test("leaves every other request to the provider, body intact", async () => {
    const environment = await env();
    const passThrough = [
      tokenRequest({ grant_type: "authorization_code", code: "abc" }),
      tokenRequest({ token: "revoke-me" }),
      new Request(`${ORIGIN}${OAUTH_TOKEN_ENDPOINT}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ grant_type: "client_credentials" }),
      }),
      new Request(`${ORIGIN}${OAUTH_TOKEN_ENDPOINT}`, { method: "GET" }),
      new Request(`${ORIGIN}${OAUTH_TOKEN_ENDPOINT}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      }),
      tokenRequest(
        { grant_type: "client_credentials" },
        {},
        `${ORIGIN}/oauth/register`,
      ),
    ];
    for (const request of passThrough) {
      assert.equal(
        await handleClientCredentialsTokenRequest(request, environment),
        null,
      );
      assert.equal(request.bodyUsed, false);
    }
    const original = tokenRequest({ grant_type: "authorization_code" });
    await handleClientCredentialsTokenRequest(original, environment);
    assert.equal(
      new URLSearchParams(await original.text()).get("grant_type"),
      "authorization_code",
    );
  });

  test("leaves an unreadable form body to the provider", async () => {
    const request = tokenRequest({ grant_type: "client_credentials" });
    vi.spyOn(Request.prototype, "clone").mockReturnValueOnce({
      formData: () => Promise.reject(new TypeError("unreadable")),
    } as unknown as Request);
    assert.equal(
      await handleClientCredentialsTokenRequest(request, await env()),
      null,
    );
  });

  test("leaves the grant to the provider when no clients are declared", async () => {
    for (const environment of [
      { MCP_OAUTH_CLIENTS: "", MCP_OAUTH_TOKEN_SECRET: TOKEN_SECRET },
      { MCP_OAUTH_CLIENTS: await declaration() },
    ]) {
      const request = tokenRequest(
        { grant_type: "client_credentials" },
        { authorization: basic(CLIENT, SECRET) },
      );
      assert.equal(
        await handleClientCredentialsTokenRequest(request, environment),
        null,
      );
      assert.equal(request.bodyUsed, false);
    }
  });
});

describe("token resolution", () => {
  test("resolves an issued token to the client and its scopes, never a person", async () => {
    const environment = await env();
    const token = await tokenFrom(await issue(environment));
    const resolved = await resolveClientCredentialsToken(
      token,
      environment,
      NOW,
    );
    assert.deepEqual(resolved, {
      props: { oauthClientId: CLIENT, scope: [CLIENT_READ_SCOPE] },
      audience: `${ORIGIN}/mcp`,
    });
    for (const field of ["githubLogin", "githubUserId", "accountId"])
      assert.equal(field in resolved!.props, false);
    // Valid until, and not at, its expiry.
    assert.ok(
      await resolveClientCredentialsToken(
        token,
        environment,
        NOW + CLIENT_TOKEN_TTL_SECONDS - 1,
      ),
    );
    assert.equal(
      await resolveClientCredentialsToken(
        token,
        environment,
        NOW + CLIENT_TOKEN_TTL_SECONDS,
      ),
      null,
    );
  });

  test("defaults to the current clock", async () => {
    const environment = await env();
    const now = Math.floor(Date.now() / 1000);
    const token = await tokenFrom(
      await handleClientCredentialsTokenRequest(
        tokenRequest(
          { grant_type: "client_credentials" },
          { authorization: basic(CLIENT, SECRET) },
        ),
        environment,
      ).then((response) => response!),
    );
    assert.ok(await resolveClientCredentialsToken(token, environment));
    assert.ok(now > 0);
  });

  test("refuses a token issued in the future", async () => {
    const environment = await env();
    const token = await tokenFrom(
      await issue(environment, {}, CLIENT, SECRET, NOW + 61),
    );
    assert.equal(
      await resolveClientCredentialsToken(token, environment, NOW),
      null,
    );
    const skewed = await tokenFrom(
      await issue(environment, {}, CLIENT, SECRET, NOW + 60),
    );
    assert.ok(await resolveClientCredentialsToken(skewed, environment, NOW));
  });

  test("is revoked by the declaration: removal, rotation, or a withdrawn write tool", async () => {
    const environment = await env();
    const read = await tokenFrom(await issue(environment));
    const write = await tokenFrom(
      await issue(environment, {}, OTHER, OTHER_SECRET),
    );
    assert.ok(await resolveClientCredentialsToken(write, environment, NOW));

    const removed = await env([{ id: OTHER, secret: OTHER_SECRET }]);
    assert.equal(await resolveClientCredentialsToken(read, removed, NOW), null);
    const rotated = await env([
      { id: CLIENT, secret: "rotated-synthetic-secret" },
    ]);
    assert.equal(await resolveClientCredentialsToken(read, rotated, NOW), null);
    // The same client and secret, with its write tool withdrawn.
    assert.equal(
      await resolveClientCredentialsToken(write, removed, NOW),
      null,
    );
  });

  test("the declaration alone mints nothing: the token secret signs", async () => {
    const environment = await env();
    const claims = {
      v: 1,
      sub: CLIENT,
      scope: CLIENT_READ_SCOPE,
      aud: `${ORIGIN}/mcp`,
      iat: NOW,
      exp: NOW + 60,
      jti: "forged",
    };
    const digest = await sha256Hex(SECRET);
    // Signed exactly as the grant signs, so the derivation is pinned...
    assert.ok(
      await resolveClientCredentialsToken(
        await sign(claims, digest, CLIENT),
        environment,
        NOW,
      ),
    );
    // ...and refused when signed by anyone holding only the declaration.
    assert.equal(
      await resolveClientCredentialsToken(
        await sign(claims, digest, CLIENT, digest),
        environment,
        NOW,
      ),
      null,
    );
    // Another deployment's token secret is no better.
    const elsewhere = await tokenFrom(await issue(environment));
    assert.equal(
      await resolveClientCredentialsToken(
        elsewhere,
        await env(undefined, "a-different-deployment-token-secret-value"),
        NOW,
      ),
      null,
    );
  });

  test("refuses a validly signed token claiming a longer life than the grant issues", async () => {
    const digest = await sha256Hex(SECRET);
    const claims = {
      v: 1,
      sub: CLIENT,
      scope: CLIENT_READ_SCOPE,
      aud: `${ORIGIN}/mcp`,
      iat: NOW,
    };
    const environment = await env();
    assert.equal(
      await resolveClientCredentialsToken(
        await sign(
          { ...claims, exp: NOW + CLIENT_TOKEN_TTL_SECONDS + 1 },
          digest,
          CLIENT,
        ),
        environment,
        NOW,
      ),
      null,
    );
    assert.ok(
      await resolveClientCredentialsToken(
        await sign(
          { ...claims, exp: NOW + CLIENT_TOKEN_TTL_SECONDS },
          digest,
          CLIENT,
        ),
        environment,
        NOW,
      ),
    );
  });

  test("refuses an undeclared client, and any token when none are declared", async () => {
    const token = await tokenFrom(await issue(await env()));
    const claims = {
      v: 1,
      sub: "undeclared-client",
      scope: CLIENT_READ_SCOPE,
      aud: `${ORIGIN}/mcp`,
      iat: NOW,
      exp: NOW + 60,
    };
    assert.equal(
      await resolveClientCredentialsToken(
        await sign(claims, "0".repeat(64), "undeclared-client"),
        await env(),
        NOW,
      ),
      null,
    );
    assert.equal(
      await resolveClientCredentialsToken(
        token,
        { MCP_OAUTH_CLIENTS: "" },
        NOW,
      ),
      null,
    );
  });

  test("refuses tampered and malformed tokens", async () => {
    const environment = await env();
    const token = await tokenFrom(await issue(environment));
    const [prefix, payload, mac] = token.split(".") as [string, string, string];
    const claims = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const forged = [
      // A broadened scope or another client, under the original MAC.
      `${prefix}.${encode({ ...claims, scope: "mcp:read mcp:tool:write_subnet_surface" })}.${mac}`,
      `${prefix}.${encode({ ...claims, sub: OTHER })}.${mac}`,
      // The MAC's first character: all six of its bits are significant. Its
      // last carries two padding bits a decoder drops, so replacing the tail
      // with "AA" left about one MAC in 1024 decoding to the same bytes.
      `${prefix}.${payload}.${mac.startsWith("A") ? "B" : "A"}${mac.slice(1)}`,
      `${prefix}.${payload}`,
      `mgxx.${payload}.${mac}`,
      `${prefix}.${payload}!.${mac}`,
      `${prefix}.${Buffer.from("not json").toString("base64url")}.${mac}`,
      `${prefix}.${encode(["array"])}.${mac}`,
      `${prefix}.${encode({ ...claims, v: 2 })}.${mac}`,
      `${prefix}.${encode({ ...claims, sub: 1 })}.${mac}`,
      `${prefix}.${encode({ ...claims, scope: null })}.${mac}`,
      `${prefix}.${encode({ ...claims, aud: null })}.${mac}`,
      `${prefix}.${encode({ ...claims, iat: "now" })}.${mac}`,
      `${prefix}.${encode({ ...claims, exp: 1.5 })}.${mac}`,
      `${prefix}.${"A".repeat(5000)}.${mac}`,
      "a:b:c",
      "",
    ];
    for (const candidate of forged)
      assert.equal(
        await resolveClientCredentialsToken(candidate, environment, NOW),
        null,
        candidate.slice(0, 80),
      );
  });

  test("refuses a correctly signed token carrying a scope its client lost", async () => {
    const environment = await env();
    const token = await tokenFrom(
      await issue(environment, {}, OTHER, OTHER_SECRET),
    );
    assert.equal(
      await resolveClientCredentialsToken(
        token,
        await env([{ id: OTHER, secret: OTHER_SECRET }]),
        NOW,
      ),
      null,
    );
  });

  test("an invalid base64 payload is refused, not thrown", async () => {
    const environment = await env();
    assert.equal(
      await resolveClientCredentialsToken("mgcc.A.mac", environment, NOW),
      null,
    );
  });
});

describe("helpers", () => {
  test("clientToolPermitted: read-only tools need mcp:read, others their own scope", () => {
    assert.equal(
      clientToolPermitted([CLIENT_READ_SCOPE], "get_subnet", true),
      true,
    );
    assert.equal(
      clientToolPermitted([CLIENT_READ_SCOPE], "write_x", false),
      false,
    );
    assert.equal(
      clientToolPermitted(["mcp:tool:write_x"], "write_x", false),
      true,
    );
    assert.equal(
      clientToolPermitted(["mcp:tool:write_x"], "get_subnet", true),
      false,
    );
    assert.equal(clientToolPermitted([], "get_subnet", true), false);
  });

  test("oauthClientFromProps reads only a well-formed client", () => {
    assert.deepEqual(
      oauthClientFromProps({
        oauthClientId: CLIENT,
        scope: [CLIENT_READ_SCOPE],
      }),
      { oauthClientId: CLIENT, scope: [CLIENT_READ_SCOPE] },
    );
    for (const props of [
      undefined,
      null,
      [],
      "props",
      { accountId: 7, githubLogin: "someone" },
      { oauthClientId: "", scope: [] },
      { oauthClientId: 7, scope: [] },
      { oauthClientId: CLIENT },
      { oauthClientId: CLIENT, scope: "mcp:read" },
      { oauthClientId: CLIENT, scope: [1] },
    ])
      assert.equal(oauthClientFromProps(props), null, JSON.stringify(props));
  });

  test("dynamic registration cannot create a client-credentials client", () => {
    assert.deepEqual(
      refuseClientCredentialsRegistration({
        clientMetadata: { grant_types: ["client_credentials"] },
      }),
      {
        code: "invalid_client_metadata",
        description:
          "The client_credentials grant is available only to clients declared by the deployment",
      },
    );
    for (const clientMetadata of [
      {},
      { grant_types: ["authorization_code", "refresh_token"] },
      // Accepted before this grant existed, and only ever served that flow.
      { grant_types: ["authorization_code", "client_credentials"] },
      { grant_types: "client_credentials" },
    ])
      assert.equal(
        refuseClientCredentialsRegistration({ clientMetadata }),
        undefined,
      );
  });

  test("the provider's token endpoint is the one the grant intercepts", () => {
    assert.equal(
      buildOAuthProviderOptions(UNUSED_DEFAULT_HANDLER).tokenEndpoint,
      OAUTH_TOKEN_ENDPOINT,
    );
  });
});

// ---------------------------------------------------------------------------
// Against the real pinned provider.
// ---------------------------------------------------------------------------

function memoryKv() {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string, options?: unknown) {
      const raw = store.get(key);
      if (raw === undefined) return null;
      const type =
        typeof options === "string"
          ? options
          : (options as { type?: string } | undefined)?.type;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      return {
        keys: [...store.keys()]
          .filter((name) => name.startsWith(prefix))
          .map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

describe("in front of the real provider", () => {
  let native: Awaited<ReturnType<typeof nativeOAuthFixture>>;
  beforeAll(async () => {
    native = await nativeOAuthFixture();
  }, 60_000);
  afterAll(async () => {
    await native.close();
  });

  async function harness(clients?: Parameters<typeof declaration>[0]) {
    const module = native.module.createNativeOAuthModule({
      resolver: async () => [{ address: "93.184.216.34", family: 4 }],
      transport: (async () =>
        new Response(null, { status: 404 })) as typeof fetch,
    });
    const seen: unknown[] = [];
    const provider = withClientCredentialsGrant(
      new module.OAuthProvider(
        buildOAuthProviderOptions({
          fetch: (_request: Request, _env: Env, ctx: ExecutionContext) => {
            const props = (ctx as unknown as { props?: unknown }).props;
            seen.push(props);
            return Response.json({ props: props ?? null });
          },
        }),
      ),
    );
    const kv = memoryKv();
    const environment = {
      OAUTH_KV: kv,
      ...(clients === undefined ? await env() : await env(clients)),
    } as unknown as Env;
    const ctx = {
      waitUntil() {},
      props: undefined,
    } as unknown as ExecutionContext;
    return {
      kv,
      seen,
      environment,
      fetch: (request: Request) => provider.fetch(request, environment, ctx),
    };
  }

  test("metadata advertises the grant only while clients are declared", async () => {
    const declared = await harness();
    const metadata = (await (
      await declared.fetch(
        new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
      )
    ).json()) as {
      grant_types_supported: string[];
      scopes_supported: string[];
    };
    assert.deepEqual(metadata.grant_types_supported, [
      "authorization_code",
      "refresh_token",
      "client_credentials",
    ]);
    // The person-facing scope set is unchanged.
    assert.deepEqual(metadata.scopes_supported, ["profile"]);

    const none = await harness([]);
    const plain = (await (
      await none.fetch(
        new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
      )
    ).json()) as { grant_types_supported: string[] };
    assert.deepEqual(plain.grant_types_supported, [
      "authorization_code",
      "refresh_token",
    ]);
  });

  test("metadata the grant cannot read passes through unchanged", async () => {
    for (const body of ["not json", JSON.stringify({ issuer: ORIGIN })]) {
      const provider = withClientCredentialsGrant({
        fetch: () => new Response(body, { status: 200 }),
      });
      const response = await provider.fetch(
        new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
        await env(),
        undefined,
      );
      assert.equal(await response.text(), body);
    }
    const already = withClientCredentialsGrant({
      fetch: () =>
        Response.json({ grant_types_supported: ["client_credentials"] }),
    });
    const response = await already.fetch(
      new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
      await env(),
      undefined,
    );
    assert.deepEqual(await response.json(), {
      grant_types_supported: ["client_credentials"],
    });
  });

  test("a client token is accepted at /mcp and reaches the handler as the client", async () => {
    const h = await harness();
    const token = await tokenFrom(
      (await h.fetch(
        tokenRequest(
          { grant_type: "client_credentials" },
          { authorization: basic(CLIENT, SECRET) },
        ),
      ))!,
    );
    for (const path of ["/mcp", "/mcp/core"]) {
      const response = await h.fetch(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: "{}",
        }),
      );
      assert.equal(response.status, 200, path);
      assert.deepEqual(await response.json(), {
        props: { oauthClientId: CLIENT, scope: [CLIENT_READ_SCOPE] },
      });
    }
    // Issuance wrote nothing to the provider's store.
    assert.equal(h.kv.store.size, 0);
  });

  test("a client token is refused on another origin and when invalid", async () => {
    const h = await harness();
    const token = await tokenFrom(
      (await h.fetch(
        tokenRequest(
          { grant_type: "client_credentials" },
          { authorization: basic(CLIENT, SECRET) },
        ),
      ))!,
    );
    for (const [url, bearer] of [
      ["https://elsewhere.example.test/mcp", token],
      // The MAC's last character changed to another that is still canonical
      // base64url; overwriting it with a fixed value was the same token
      // whenever the MAC already ended in it (about one run in 1024).
      [
        `${ORIGIN}/mcp`,
        `${token.slice(0, -1)}${token.endsWith("A") ? "E" : "A"}`,
      ],
      [`${ORIGIN}/mcp`, "unknown:internal:token"],
      [`${ORIGIN}/mcp`, "opaque-unrecognised-token"],
    ] as const) {
      const response = await h.fetch(
        new Request(url, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}` },
        }),
      );
      assert.equal(response.status, 401, `${url} ${bearer.slice(0, 12)}`);
      assert.equal(
        ((await response.json()) as { error: string }).error,
        "invalid_token",
      );
    }
    assert.deepEqual(h.seen, []);
  });

  test("dynamic registration refuses the grant, and a registered client cannot use it", async () => {
    const h = await harness();
    const refused = await h.fetch(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          redirect_uris: ["https://client.example/callback"],
          grant_types: ["client_credentials"],
          token_endpoint_auth_method: "client_secret_basic",
        }),
      }),
    );
    assert.equal(refused.status, 400);
    assert.equal(
      ((await refused.json()) as { error: string }).error,
      "invalid_client_metadata",
    );
    assert.equal(
      [...h.kv.store.keys()].some((key) => key.startsWith("client:")),
      false,
    );

    // An ordinary registration still works, unchanged...
    const registered = await h.fetch(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          redirect_uris: ["https://client.example/callback"],
          token_endpoint_auth_method: "client_secret_basic",
        }),
      }),
    );
    assert.equal(registered.status, 201);
    const client = (await registered.json()) as {
      client_id: string;
      client_secret: string;
    };
    // ...but its credentials buy no client-credentials token.
    const attempt = await h.fetch(
      tokenRequest(
        { grant_type: "client_credentials" },
        { authorization: basic(client.client_id, client.client_secret) },
      ),
    );
    assert.equal(attempt.status, 401);
    assert.equal(
      ((await attempt.json()) as { error: string }).error,
      "invalid_client",
    );
    // And a declared client is unknown to the provider's own grants.
    const code = await h.fetch(
      tokenRequest(
        { grant_type: "authorization_code", code: "a:b:c" },
        { authorization: basic(CLIENT, SECRET) },
      ),
    );
    assert.equal(code.status, 401);
    assert.equal(
      ((await code.json()) as { error_description: string }).error_description,
      "Client not found",
    );
  });
});
