// GitHub OAuth App identity check for the metagraphed OAuth 2.1 authorization
// server (metagraphed#7151). @cloudflare/workers-oauth-provider implements
// the OAuth 2.1 protocol machinery (PKCE, token issuance/refresh, RFC9728
// Protected Resource Metadata, dynamic client registration) -- this module
// supplies the one thing it deliberately does NOT: `authorizeEndpoint` is
// "used in OAuth metadata and is not handled by the provider itself" (its
// own type doc). The actual /authorize UI and the upstream identity round
// trip are application code, same as Cloudflare's own
// remote-mcp-github-oauth reference template.
//
// Flow: an MCP client (or, later, the website login button) redirects the
// user's browser to GET /authorize with standard OAuth 2.1 + PKCE params.
// We parse that via OAuthHelpers.parseAuthRequest, stash it in OAUTH_KV
// under a short-lived single-use nonce (mirrors wallet-auth.ts's
// issueWalletChallenge KV-challenge pattern -- proven shape, not
// reinvented), then redirect the browser to GitHub's own OAuth authorize
// endpoint with that nonce as `state`. GitHub redirects back to
// GET /oauth/callback/github with `?code&state`; we look up and delete the
// pending nonce (single-use -- a replayed callback can't complete twice),
// exchange `code` for a GitHub access token, fetch the GitHub user, upsert
// a `github_accounts` row via the DATA_API service binding (only that
// Worker holds the Postgres/Hyperdrive binding -- mirrors
// handleWalletVerify's shape in workers/data-api.ts), then call
// OAuthHelpers.completeAuthorization to mint OUR OWN grant/token for the
// original MCP client and redirect the browser back to it.
// completeAuthorization can only be called from THIS Worker (it needs
// OAUTH_KV, which workers/data-api.ts does not bind) -- the DATA_API hop
// is scoped to exactly the one Postgres write, nothing else.
//
// @cloudflare/workers-oauth-provider's real runtime file has a top-level
// `import ... from "cloudflare:workers"` (confirmed by reading
// node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js
// directly, not just its .d.ts) -- that protocol only exists inside the
// real Workers runtime, so a STATIC import of this package anywhere in
// workers/api.ts's module graph would break every one of its ~90+ existing
// plain-Node vitest tests the moment api.ts itself is imported, regardless
// of whether those tests ever touch OAuth. getOAuthApi() is therefore never
// imported at module scope here -- only lazily, inside
// defaultGetOAuthHelpers below, via dynamic import() (deferred until
// actually called). Both exported handlers also accept an injectable
// `deps.getHelpers` for exactly this reason -- tests inject a fake helpers
// object and never touch the real package at all, same shape as
// usage-telemetry.ts's injectable `deps.fetch`.
//
// The package's real TYPES (as opposed to its runtime) have no
// cloudflare:workers dependency, so `import type` below is safe at module
// scope -- type-only imports are fully erased and carry no runtime cost.
import { renderConsentPage } from "./oauth-consent.ts";
import { asJsonObject } from "../schemas-src/json-request.ts";

import type {
  AuthRequest,
  ClientInfo,
  OAuthHelpers,
  OAuthProviderOptions,
} from "@cloudflare/workers-oauth-provider";
import { API_KEY_LOOKUP_TOKEN_HEADER } from "./api-key-validation.ts";
import { isAgentAccessToken } from "./agent-auth-token.ts";
import {
  consumeKvText,
  oauthPendingKv,
  type AppKv,
  type OAuthPendingEnv,
} from "./app-kv.ts";

const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_API_URL = "https://api.github.com/user";
const GITHUB_USER_EMAILS_API_URL = "https://api.github.com/user/emails";

// Single source of truth for the OAuth-gated API route, shared by
// buildOAuthProviderOptions' apiRoute and isAnonymousMcpRequest below so the
// two can never drift apart.
const MCP_API_ROUTE = "/mcp";

/**
 * The tag every metagraphed API key carries (`mg_<opaque random>`), mirrored
 * from src/api-key-validation.ts's own `bareKeyFrom`. Duplicated rather than
 * imported to keep this module free of the key-validation graph -- it runs on
 * the entrypoint's hot path for every single request.
 */
const MG_API_KEY_TAG = "mg_";

// Mirrors wallet-auth.ts's WALLET_CHALLENGE_TTL_SECONDS: long enough for a
// human to complete a GitHub login popup, short enough that an intercepted
// nonce is worthless soon after.
export const OAUTH_PENDING_TTL_SECONDS = 300;
/** Where a parsed authorization request waits for its consent (shared with
 * the wallet sign-in, src/wallet-oauth.ts, which answers the same request). */
export const OAUTH_PENDING_KV_PREFIX = "oauth-pending:";

// Exported so its trivial, deterministic behavior is directly testable
// (see tests/github-oauth.test.ts) even though production code never
// actually invokes it -- getOAuthApi() reads options.defaultHandler's
// presence but never calls .fetch() on it, only the real OAuthProvider
// instance in workers/api.entry.ts does that, with the REAL handler.
export const UNUSED_DEFAULT_HANDLER = {
  fetch: () =>
    new Response("not used outside OAuthProvider.fetch()", { status: 500 }),
};

interface DefaultHandler {
  fetch: (
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ) => Response | Promise<Response>;
}

/**
 * Options shared by the real OAuthProvider instance (workers/api.entry.ts,
 * the deploy entrypoint) and by getOAuthApi() calls from this Worker's own
 * route handlers below -- single source of truth for endpoint URLs/TTLs/
 * scopes so the two never drift apart. Pure -- no import of the OAuth
 * package itself, safe to call from anywhere including plain-Node tests.
 *
 * `defaultHandler` is only ever actually invoked through the real
 * OAuthProvider instance's own fetch() dispatch (the entrypoint's use);
 * getOAuthApi() never calls it -- it only exposes the helper methods
 * (parseAuthRequest/lookupClient/completeAuthorization) used below. Callers
 * that only need those helpers pass UNUSED_DEFAULT_HANDLER: it's
 * structurally required by the library's types but dead weight there.
 */
export function buildOAuthProviderOptions(
  defaultHandler: DefaultHandler,
): OAuthProviderOptions<Env> {
  return {
    apiRoute: MCP_API_ROUTE,
    // Authenticated /mcp gets identical behavior to anonymous /mcp today --
    // this only makes a validated GitHub identity available via ctx.props
    // for future use (metagraphed#7151's stated scope). apiHandler only ever
    // runs once OAuthProvider itself has already accepted a valid Bearer
    // token, so it's a pure pass-through to defaultHandler; it is NOT what
    // keeps anonymous /mcp working -- see isAnonymousMcpRequest below for why
    // that guard has to live at the entrypoint, one layer
    // OUTSIDE OAuthProvider.fetch() entirely, and this comment's own former
    // claim ("a request with no/invalid token falls through to defaultHandler
    // below") for the incident that guard fixes: OAuthProvider's
    // apiRoute/apiHandler machinery unconditionally 401s a request with no
    // Bearer token BEFORE apiHandler is ever reached (confirmed directly
    // against node_modules/@cloudflare/workers-oauth-provider/dist/
    // oauth-provider.js, not just its .d.ts) -- there is no library-level
    // "authenticate if present, else fall through" option.
    apiHandler: {
      fetch: (request, env, ctx) => defaultHandler.fetch(request, env, ctx),
    },
    defaultHandler,
    authorizeEndpoint: "/authorize",
    // #11569: prefer Client ID Metadata Documents over Dynamic Client
    // Registration. Anthropic's guidance for anything expecting directory
    // traffic is explicit -- DCR registers a NEW client on every fresh
    // connection -- and this server has already accumulated 27 registered
    // clients without being listed anywhere.
    //
    // The library gates this on the `global_fetch_strictly_public`
    // compatibility flag, and correctly: honouring a CIMD means fetching a
    // URL the caller chose, which without that flag is an SSRF primitive
    // pointed at our own internal surfaces. The flag is set in wrangler.jsonc;
    // without it the library declines to advertise support rather than
    // fetching anyway.
    clientIdMetadataDocumentEnabled: true,
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    // S256 ONLY (#9637). OAuth 2.1 removes `plain`, and the MCP authorization
    // spec requires S256, but the library's default is permissive in BOTH
    // directions and this option is the single switch for both:
    //
    //   :1172  code_challenge_methods_supported: allowPlainPKCE !== false
    //            ? ["plain", "S256"] : ["S256"]
    //   :2963  const codeChallengeMethod =
    //            url.searchParams.get("code_challenge_method") || "plain"
    //   :2970  reject plain ONLY when allowPlainPKCE === false
    //
    // Line 2963 is the one that matters: a client sending `code_challenge`
    // and no method is handed `plain` silently -- RFC 7636's default, which
    // OAuth 2.1 dropped. Under `plain` the challenge IS the verifier, so
    // anyone who can see the authorization request can redeem an intercepted
    // code and PKCE protects nothing. Unset, we advertised the weaker method
    // and defaulted to it.
    allowPlainPKCE: false,
    // The client-credentials grant (src/oauth-client-credentials.ts). Its
    // tokens are not the provider's own, so the provider hands them to this
    // resolver -- as it does every Bearer on /mcp it does not recognise, all of
    // which still resolve to null and are refused exactly as before. Imported
    // lazily: this module sits on the entry's per-request path, and only an
    // unrecognised Bearer ever reaches here.
    //
    // An owner-approved Auth.md agent's access token (src/agent-auth.ts) is
    // the other kind it is handed: it carries its own prefix, so it goes to its
    // own resolver, which checks the registration's live approval, owner and
    // revocation on every request.
    resolveExternalToken: async ({ token, env }) => {
      if (isAgentAccessToken(token)) {
        const { resolveAgentAuthExternalToken } =
          await import("./agent-auth.ts");
        return resolveAgentAuthExternalToken({ token, env });
      }
      const { resolveClientCredentialsToken } =
        await import("./oauth-client-credentials.ts");
      return resolveClientCredentialsToken(token, env as Env);
    },
    // Dynamic registration must never mint a pure client-credentials client;
    // those are declared by the deployment alone.
    clientRegistrationCallback: async (options) => {
      const { refuseClientCredentialsRegistration } =
        await import("./oauth-client-credentials.ts");
      return refuseClientCredentialsRegistration(options);
    },
    // Unchanged by the client-credentials grant on purpose: `profile` is what
    // the person-facing flows request, and a client token's `mcp:*` scopes
    // are issued only through that grant.
    scopesSupported: ["profile"],
    resourceMetadata: {
      resource_name: "metagraphed",
    },
  } as OAuthProviderOptions<Env>;
}

/**
 * True when `request` targets /mcp with credentials OAuthProvider cannot
 * evaluate -- either none at all, or one of OUR OWN `mg_` API keys.
 *
 * The real entrypoint (workers/api.entry.ts) routes a true result DIRECTLY to
 * the plain handler, bypassing oauthProvider.fetch() entirely.
 * @cloudflare/workers-oauth-provider's apiRoute/apiHandler machinery
 * unconditionally requires a valid OAuth Bearer token and 401s BEFORE
 * apiHandler is ever reached -- there is no library-level "authenticate if
 * present, else fall through" option (confirmed against
 * node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js
 * directly, not just its .d.ts). So anything the library would reject but we
 * would accept has to be diverted before it gets there.
 *
 * The no-token case was the original fix (#7151 silently 401'd every anonymous
 * MCP client until it was added). The `mg_` case is #8643: the same bug, one
 * scheme over. Our API keys are sent as `Authorization: Bearer mg_...`,
 * which is a Bearer token OAuthProvider did not issue, so the old
 * "any Bearer at all" test handed them to the library and the library 401'd
 * them. The visible consequence was that MCP_TIERED_RATE_LIMIT.keyed
 * (500 req/60s) could never be reached on /mcp -- the tier existed, was
 * tested, and was unreachable in production -- and that a client configured
 * with a working API key fared WORSE than one sending nothing at all.
 * It stayed hidden until wallet login was provisioned and keys could first be
 * minted (#8640).
 *
 * `mg_` is matched as a prefix only, deliberately: this decides ROUTING, not
 * authentication. A forged `mg_` string reaches the plain handler, whose router
 * verifies every presented key before it dispatches (workers/api.ts) and
 * refuses one that does not verify with a 401 naming the reason
 * (src/api-key-validation.ts). Nothing here grants access; it only chooses
 * which code gets to say no.
 *
 * Everything else -- /authorize, /oauth/token, /oauth/register, OAuthProvider's
 * discovery endpoints, and /mcp with a genuine OAuth Bearer -- still needs the
 * real oauthProvider.fetch() dispatch.
 */
/**
 * Does OAuthProvider consider this path part of the MCP API surface?
 *
 * This has to be asked exactly the way the library asks it. `matchApiRoute`
 * (@cloudflare/workers-oauth-provider) matches a path-style `apiRoute` with
 * `url.pathname.startsWith(route)`, so `/mcp` claims `/mcp/`, `/mcp/sse` and even
 * `/mcpx` — not just `/mcp`.
 *
 * The bypass below used `!==` against the same constant. One character narrower than
 * the library, and every request that fell into the gap was handed to
 * `oauthProvider.fetch`, matched `isApiRequest` by prefix, and was answered by
 * `handleApiRequest`'s no-Authorization branch: an anonymous **401** with a
 * `WWW-Authenticate: Bearer realm="OAuth"` challenge, before `apiHandler` ever ran.
 *
 * A trailing slash was therefore enough to make an unauthenticated MCP client believe
 * the server required OAuth — and, because the discovery documents it points at are
 * live and complete, to start a flow it cannot finish unattended. Exported so the two
 * sides are one declaration and cannot drift apart again.
 */
export function matchesMcpApiRoute(pathname: string): boolean {
  return pathname.startsWith(MCP_API_ROUTE);
}

/**
 * Is this the MCP endpoint itself — the path the Worker actually serves?
 *
 * Deliberately NARROWER than `matchesMcpApiRoute`, and the two are next to each other
 * so the difference is visible: that one answers "would OAuthProvider claim this",
 * which must stay a prefix; this one answers "is this the endpoint", which must not,
 * or `/mcp/sse` would be served as MCP rather than 404ing honestly.
 *
 * A trailing slash IS the endpoint. `/mcp/` is what a client gets from joining a base
 * URL, it is the same resource by every convention that matters, and OAuthProvider
 * already treats it as the same route. Rejecting it bought nothing and cost the one
 * client mistake most likely to be made.
 */
export function isMcpEndpointPath(pathname: string): boolean {
  return pathname === MCP_API_ROUTE || pathname === `${MCP_API_ROUTE}/`;
}

/**
 * The core-profile endpoint (#11164): the same MCP server, listing only the
 * curated core tool set. Same trailing-slash tolerance, same reasons.
 * `matchesMcpApiRoute` already covers it (prefix match), so the OAuth and
 * API-key handling on this path is identical to /mcp by construction.
 */
export function isMcpCorePath(pathname: string): boolean {
  return (
    pathname === `${MCP_API_ROUTE}/core` ||
    pathname === `${MCP_API_ROUTE}/core/`
  );
}

export function isNonOAuthMcpRequest(request: Request): boolean {
  if (!matchesMcpApiRoute(new URL(request.url).pathname)) return false;
  const header = request.headers.get("Authorization");
  if (!header?.startsWith("Bearer ")) return true;
  const token = header.slice("Bearer ".length);
  // An Auth.md agent's access token starts `mg_` too, but it is the provider's
  // to resolve (its external-token resolver, above), not an API key.
  return token.startsWith(MG_API_KEY_TAG) && !isAgentAccessToken(token);
}

/**
 * @deprecated Renamed to isNonOAuthMcpRequest in #8643, which widened it past
 * "anonymous". Kept as an alias so nothing importing the old name breaks.
 */
export const isAnonymousMcpRequest = isNonOAuthMcpRequest;

// Real production helpers resolver -- lazy-imports the package so no test
// that never calls it pays the cloudflare:workers cost. Can only run in the
// real Workers runtime: the package's own runtime file does
// `import ... from "cloudflare:workers"` at module scope (confirmed against
// dist/oauth-provider.js, not just its .d.ts), a protocol plain Node
// doesn't implement. Native composition supplies OAUTH_PROVIDER explicitly;
// Worker deployments retain the lazy import. Tests can also inject getHelpers.
export async function defaultGetOAuthHelpers(
  env: Env & { OAUTH_PROVIDER?: OAuthHelpers },
): Promise<OAuthHelpers> {
  if (env.OAUTH_PROVIDER) return env.OAUTH_PROVIDER;
  const { getOAuthApi } = await import("@cloudflare/workers-oauth-provider");
  return getOAuthApi(buildOAuthProviderOptions(UNUSED_DEFAULT_HANDLER), env);
}

function randomNonce(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

interface GithubOAuthDeps {
  // Injectable OAuthHelpers resolver (tests).
  getHelpers?: (env: Env) => Promise<OAuthHelpers>;
  // Injectable fetch, for the GitHub API calls + DATA_API hop (tests).
  fetch?: typeof fetch;
}

export interface GithubIdentityEnv {
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  DATA_API?: Pick<Fetcher, "fetch">;
  API_KEY_LOOKUP_INTERNAL_TOKEN?: string;
}

/**
 * The account behind a person's own OAuth bearer, where it grants `profile`.
 * A registration id alone authorizes nothing: only the GitHub owner who
 * approved an Auth.md registration may revoke it by id (src/agent-auth.ts).
 * Never an API key or an agent's own token, which carry `mg_`.
 */
export async function resolveGithubOAuthOwner(
  request: Request,
  env: GithubIdentityEnv,
  getHelpers?: () => Promise<Pick<OAuthHelpers, "unwrapToken">>,
): Promise<{ accountId: string } | null> {
  const authorization = request.headers.get("authorization") ?? "";
  if (!authorization.startsWith("Bearer ")) return null;
  const token = authorization.slice("Bearer ".length);
  if (!token || token.startsWith(MG_API_KEY_TAG)) return null;
  try {
    const helpers = getHelpers
      ? await getHelpers()
      : await defaultGetOAuthHelpers(env as Env);
    const decoded = await helpers.unwrapToken<unknown>(token);
    if (!decoded || !decoded.scope.includes("profile")) return null;
    const props = asJsonObject(decoded.grant.props);
    if (
      typeof props?.accountId !== "number" &&
      typeof props?.accountId !== "string"
    )
      return null;
    const accountId = Number(props.accountId);
    if (
      !Number.isSafeInteger(accountId) ||
      accountId <= 0 ||
      decoded.userId !== String(accountId)
    )
      return null;
    return { accountId: String(accountId) };
  } catch {
    return null;
  }
}

export interface GithubIdentity {
  githubUserId: number;
  githubLogin: string;
  /** Lowercased; read only when asked for, since only /user/emails proves an
   * address is the person's. */
  verifiedEmails: string[];
}

/** Exchange GitHub's callback code for the person it authenticated. */
export async function exchangeGithubIdentity(
  request: Request,
  env: GithubIdentityEnv,
  code: string,
  doFetch: typeof fetch = globalThis.fetch,
  requireVerifiedEmail = false,
): Promise<{ identity: GithubIdentity } | { error: Response }> {
  const redirectUri = new URL("/oauth/callback/github", request.url).toString();
  const tokenResponse = await doFetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_OAUTH_CLIENT_ID,
      client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
  });
  if (!tokenResponse.ok) {
    return {
      error: new Response("github token exchange failed", { status: 502 }),
    };
  }
  const tokenBody = asJsonObject(await tokenResponse.json()) ?? {};
  const githubAccessToken = tokenBody.access_token;
  if (typeof githubAccessToken !== "string" || !githubAccessToken) {
    return {
      error: new Response("github token exchange returned no access_token", {
        status: 502,
      }),
    };
  }
  const headers = {
    authorization: `Bearer ${githubAccessToken}`,
    "user-agent": "metagraphed-oauth",
    accept: "application/vnd.github+json",
  };
  const userResponse = await doFetch(GITHUB_USER_API_URL, { headers });
  if (!userResponse.ok) {
    return {
      error: new Response("failed to fetch github user profile", {
        status: 502,
      }),
    };
  }
  const githubUser = asJsonObject(await userResponse.json()) ?? {};
  const githubUserId = githubUser.id;
  const githubLogin = githubUser.login;
  if (
    typeof githubUserId !== "number" ||
    typeof githubLogin !== "string" ||
    !githubLogin
  ) {
    return {
      error: new Response("github user profile missing id/login", {
        status: 502,
      }),
    };
  }
  const verifiedEmails: string[] = [];
  if (requireVerifiedEmail) {
    const emailsResponse = await doFetch(GITHUB_USER_EMAILS_API_URL, {
      headers,
    });
    if (!emailsResponse.ok) {
      return {
        error: new Response("failed to verify github email", { status: 502 }),
      };
    }
    const emails: unknown = await emailsResponse.json();
    if (!Array.isArray(emails)) {
      return {
        error: new Response("invalid github email response", { status: 502 }),
      };
    }
    for (const value of emails) {
      const entry = asJsonObject(value);
      if (entry?.verified === true && typeof entry.email === "string")
        verifiedEmails.push(entry.email.trim().toLowerCase());
    }
  }
  return { identity: { githubUserId, githubLogin, verifiedEmails } };
}

/** Upsert the person's account through DATA_API's internal route; its id. */
export async function upsertGithubIdentityAccount(
  env: GithubIdentityEnv,
  identity: Pick<GithubIdentity, "githubUserId" | "githubLogin">,
): Promise<{ accountId: unknown } | { error: Response }> {
  // #8820: the upsert route is gated with the internal-token pair. Without the
  // secret the request would 401; surface that as the same "not provisioned"
  // 503 the missing-binding case returns, so an unprovisioned deploy is
  // diagnosable rather than a generic 502 below.
  if (!env.DATA_API || !env.API_KEY_LOOKUP_INTERNAL_TOKEN) {
    return {
      error: new Response(
        "account storage is not provisioned on this deployment",
        { status: 503 },
      ),
    };
  }
  const upsertResponse = await env.DATA_API.fetch(
    new Request("https://internal/api/v1/auth/github/upsert-account", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [API_KEY_LOOKUP_TOKEN_HEADER]: env.API_KEY_LOOKUP_INTERNAL_TOKEN,
      },
      body: JSON.stringify({
        github_user_id: identity.githubUserId,
        github_login: identity.githubLogin,
      }),
    }),
  );
  if (!upsertResponse.ok) {
    return { error: new Response("account storage failed", { status: 502 }) };
  }
  const account = asJsonObject(await upsertResponse.json()) ?? {};
  return { accountId: account.id };
}

/** GET /authorize -- parse the incoming OAuth request, stash it, hand off to GitHub. */
export async function handleAuthorizeRequest(
  request: Request,
  env: Env & OAuthPendingEnv,
  deps: GithubOAuthDeps = {},
): Promise<Response> {
  const pendingStore = oauthPendingKv(env);
  if (!pendingStore) {
    return new Response("oauth is not provisioned on this deployment", {
      status: 503,
    });
  }
  if (!env.GITHUB_OAUTH_CLIENT_ID) {
    return new Response("github oauth is not provisioned on this deployment", {
      status: 503,
    });
  }
  const getHelpers = deps.getHelpers ?? defaultGetOAuthHelpers;
  const helpers = await getHelpers(env);
  let authRequest: AuthRequest;
  try {
    authRequest = await helpers.parseAuthRequest(request);
  } catch (err) {
    return new Response(
      `invalid authorization request: ${(err as Error)?.message ?? "unknown error"}`,
      { status: 400 },
    );
  }
  const client = await helpers.lookupClient(authRequest.clientId);
  if (!client) {
    return new Response("unknown client_id", { status: 400 });
  }
  const nonce = randomNonce();
  await pendingStore.put(
    `${OAUTH_PENDING_KV_PREFIX}${nonce}`,
    JSON.stringify(authRequest),
    { expirationTtl: OAUTH_PENDING_TTL_SECONDS },
  );
  // #11569: ASK, rather than redirect straight to GitHub.
  //
  // The user's actual decision is "do I let this client act as me", and until
  // now the flow never showed them which client had asked -- GitHub's own page
  // names US, not the caller. Under CIMD the client_id is a self-hosted URL and
  // its metadata is self-asserted, so the MCP spec requires the consent screen
  // to display that URL's HOST as the relying party. There has to be a screen
  // for it to be displayed on.
  //
  // The pending request is already stashed under `nonce`, so the nonce doubles
  // as the CSRF token: POST /authorize proceeds only for a nonce that names a
  // request we ourselves parsed and stored moments ago.
  return consentPageResponse(authRequest, client, nonce);
}

/**
 * The consent screen for one pending request, as a response.
 *
 * Also how a wallet attempt that did not complete returns the person to the
 * same choices (src/wallet-oauth.ts): the same request, the same nonce, and a
 * notice saying why.
 */
export function consentPageResponse(
  authRequest: AuthRequest,
  client: ClientInfo,
  nonce: string,
  notice: string | null = null,
  status = 200,
): Response {
  return authorizationPageResponse(
    renderConsentPage({
      clientId: authRequest.clientId,
      clientName: stringOrNull(client.clientName),
      redirectUri: authRequest.redirectUri,
      registeredRedirectUris: Array.isArray(client.redirectUris)
        ? client.redirectUris.filter(
            (uri): uri is string => typeof uri === "string",
          )
        : [],
      scopes:
        authRequest.scope.length > 0
          ? authRequest.scope
          : DEFAULT_CONSENT_SCOPES,
      nonce,
      notice,
    }),
    status,
  );
}

/** Headers every authorization page carries. */
export function authorizationPageResponse(html: string, status = 200) {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      // A consent screen must never be cached: it is bound to one pending
      // request, and a cached copy would show a stale client to the next
      // person through.
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      // Nothing frames a page that hands over an identity: a framed copy is
      // how a click on it is borrowed (clickjacking).
      "content-security-policy": "frame-ancestors 'none'",
    },
  });
}

/** Scopes named when the request asks for none, so the screen never reads as
 * "this client will be able to: (nothing)" for a grant that still happens. */
const DEFAULT_CONSENT_SCOPES = ["profile"] as const;

export function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** Where a consent records that the person chose to sign the client's other
 * sessions out of their account, beside the pending request it belongs to. */
const signOutKey = (nonce: string) =>
  `${OAUTH_PENDING_KV_PREFIX}${nonce}:sign-out-others`;

/**
 * Record the consent form's "sign this client's other sessions out" choice.
 *
 * A new sign-in leaves the account's other grants for its client to their own
 * lifetimes, since one client registration is often shared by several token
 * holders. A person who thinks one of them is in someone else's hands chooses
 * this, and the sign-in then ends every other grant that client holds for the
 * account.
 */
export async function recordSignOutChoice(
  store: AppKv,
  nonce: string,
  form: FormData | null,
): Promise<void> {
  if (form?.get("sign_out_others") === "yes")
    await store.put(signOutKey(nonce), "yes", {
      expirationTtl: OAUTH_PENDING_TTL_SECONDS,
    });
  else await store.delete(signOutKey(nonce));
}

/** Whether the consent chose to sign the client's other sessions out; read
 * once, as the pending request is. */
export async function consumeSignOutChoice(
  store: AppKv,
  nonce: string,
): Promise<boolean> {
  return (await consumeKvText(store, signOutKey(nonce))) === "yes";
}

/**
 * POST /authorize -- the user approved. Hand off to GitHub (#11569).
 *
 * Split from the GET so that ARRIVING at the page cannot itself authorize
 * anything: a link, a prefetch, or an image tag pointed at /authorize now
 * renders a page instead of starting a grant.
 */
export async function handleAuthorizeConsent(
  request: Request,
  env: Env & OAuthPendingEnv,
): Promise<Response> {
  const pendingStore = oauthPendingKv(env);
  if (!pendingStore || !env.GITHUB_OAUTH_CLIENT_ID) {
    return new Response("oauth is not provisioned on this deployment", {
      status: 503,
    });
  }
  const form = await request.formData().catch(() => null);
  const nonce = form?.get("consent_nonce");
  if (typeof nonce !== "string" || !nonce) {
    return new Response("missing consent token", { status: 400 });
  }
  // The nonce must name a request WE stashed. That is what stops a forged POST
  // from starting a grant for a client the user never saw.
  const pending = await pendingStore.get(`${OAUTH_PENDING_KV_PREFIX}${nonce}`, {
    type: "json",
  });
  if (!pending) {
    return new Response(
      "this authorization request has expired; start again from your client",
      { status: 400 },
    );
  }
  await recordSignOutChoice(pendingStore, nonce, form);
  const redirectUri = new URL("/oauth/callback/github", request.url).toString();
  const githubUrl = new URL(GITHUB_AUTHORIZE_URL);
  githubUrl.searchParams.set("client_id", env.GITHUB_OAUTH_CLIENT_ID);
  githubUrl.searchParams.set("redirect_uri", redirectUri);
  githubUrl.searchParams.set("state", nonce);
  githubUrl.searchParams.set("scope", "read:user");
  return Response.redirect(githubUrl.toString(), 302);
}

/** GET /oauth/callback/github -- GitHub's redirect back after the user authorizes. */
export async function handleGithubOAuthCallback(
  request: Request,
  env: Env & OAuthPendingEnv,
  deps: GithubOAuthDeps = {},
): Promise<Response> {
  // An Auth.md owner verification (src/agent-auth.ts) returns through the same
  // registered callback, under its own state prefix.
  if (
    new URL(request.url).searchParams.get("state")?.startsWith("agent_auth_")
  ) {
    const { handleAgentAuthGithubCallback } = await import("./agent-auth.ts");
    return handleAgentAuthGithubCallback(request, env, { fetch: deps.fetch });
  }
  const pendingStore = oauthPendingKv(env);
  if (
    !pendingStore ||
    !env.GITHUB_OAUTH_CLIENT_ID ||
    !env.GITHUB_OAUTH_CLIENT_SECRET
  ) {
    return new Response("github oauth is not provisioned on this deployment", {
      status: 503,
    });
  }
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    return new Response("missing code or state", { status: 400 });
  }
  const pendingKey = `${OAUTH_PENDING_KV_PREFIX}${state}`;
  const pendingRaw = await consumeKvText(pendingStore, pendingKey);
  if (!pendingRaw) {
    return new Response("expired or unknown state -- restart the login", {
      status: 400,
    });
  }
  // Single-use: delete before doing any further work so a replayed callback
  // (browser back-button, a proxy retrying the GET) can't complete twice
  // against the same pending request.
  let authRequest: AuthRequest;
  try {
    authRequest = JSON.parse(pendingRaw);
  } catch {
    return new Response("corrupted pending authorization state", {
      status: 500,
    });
  }

  const resolved = await exchangeGithubIdentity(request, env, code, deps.fetch);
  if ("error" in resolved) return resolved.error;
  const { githubUserId, githubLogin } = resolved.identity;
  const stored = await upsertGithubIdentityAccount(env, resolved.identity);
  if ("error" in stored) return stored.error;

  const getHelpers = deps.getHelpers ?? defaultGetOAuthHelpers;
  const helpers = await getHelpers(env);
  const { redirectTo } = await helpers.completeAuthorization({
    request: authRequest,
    userId: String(stored.accountId),
    scope: authRequest.scope,
    metadata: { githubLogin },
    props: { githubUserId, githubLogin, accountId: stored.accountId },
    // The provider's default revokes every grant this account holds for this
    // client on each new sign-in. One client registration is often shared by
    // several token holders (sessions or installs of one app), so a sign-in in
    // one of them broke every other, which then refreshed into
    // "Grant not found". Each grant keeps its own lifetime instead (the
    // refresh-token TTL, 30 days from sign-in), unless the consent chose to
    // sign the client's other sessions out (recordSignOutChoice).
    revokeExistingGrants: await consumeSignOutChoice(pendingStore, state),
  });
  return Response.redirect(redirectTo, 302);
}
