// The OAuth 2.0 client-credentials grant (RFC 6749 §4.4) for /mcp.
//
// ## WHY THIS EXISTS
//
// Every other way into an authenticated /mcp is a person: the GitHub
// authorization-code flow, or an `mg_` key minted by a wallet login. A machine
// caller -- a scheduled agent, a gateway, an operator's own automation -- had
// to borrow one of those, so its traffic was attributed to whoever lent it and
// carried that person's account. This grant lets a deployment declare a
// confidential client that authenticates as ITSELF.
//
// ## WHY IT IS IMPLEMENTED HERE AND NOT BY THE PROVIDER
//
// @cloudflare/workers-oauth-provider implements authorization_code,
// refresh_token, token exchange and the EMA JWT bearer grant -- not
// client_credentials (neither the pinned 0.8 line nor the 1.x releases do).
// Two of its documented extension points cover the rest:
//
//   - `resolveExternalToken`: the provider calls it for a Bearer token that is
//     not one of its own, so /mcp accepts the tokens issued here through the
//     same apiRoute machinery as every other token, and `ctx.props` carries
//     the client.
//   - `clientRegistrationCallback`: dynamic registration refuses a client that
//     asks for this grant without the authorization-code flow, so nothing
//     registered at runtime presents itself as a machine client.
//
// Issuance itself is a thin interception in front of the provider's token
// endpoint (`withClientCredentialsGrant`): only a form POST whose grant_type is
// `client_credentials` is answered here; everything else, byte for byte, still
// reaches the provider.
//
// ## THE CONTRACT
//
// - Clients come only from deployment configuration (`MCP_OAUTH_CLIENTS`).
//   Nothing registers one at runtime.
// - The configuration holds the SHA-256 of each client's secret, never the
//   secret, and the comparison is constant-time. A secret must be a high-
//   entropy random value (32+ random bytes): a fast hash is only appropriate
//   for a secret nobody chose.
// - A token carries `mcp:read` (every tool annotated readOnlyHint) and one
//   `mcp:tool:<name>` per write tool its client is explicitly configured for.
//   Nothing else.
// - The token identifies the client and nothing more: no GitHub login, no
//   account id, no refresh token.
//
// ## TOKEN FORMAT
//
// `mgcc.<payload>.<mac>`: a base64url JSON payload and its HMAC-SHA256. The
// MAC key is derived per client by HKDF from the deployment's token secret
// (`MCP_OAUTH_TOKEN_SECRET`), salted with that client's verifier -- so the
// declaration alone mints nothing, and rotating a client's secret still
// invalidates its tokens. Stateless on purpose: issuance writes nothing, so the
// grant works identically on every runtime the provider runs on, and needs no
// store of its own. Revocation is by configuration: the payload is re-checked
// against the CURRENT declaration on every request, so removing a client,
// rotating its secret, or withdrawing a write tool takes effect at once rather
// than when outstanding tokens expire. A token claiming a lifetime longer than
// this grant issues is refused whatever its signature.
import { sha256Hex } from "./sha256-hex.ts";
import { timingSafeEqual } from "./webhooks.ts";
import { logEvent } from "../workers/storage.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";

/** The deployment setting that declares the clients. */
export const MCP_OAUTH_CLIENTS_ENV = "MCP_OAUTH_CLIENTS";
export const CLIENT_CREDENTIALS_GRANT = "client_credentials";
/** Every MCP tool annotated readOnlyHint. */
export const CLIENT_READ_SCOPE = "mcp:read";
/** One explicitly configured write tool: `mcp:tool:<name>`. */
export const CLIENT_TOOL_SCOPE_PREFIX = "mcp:tool:";
/** The OAuth provider's token endpoint; github-oauth.ts reads the same value. */
export const OAUTH_TOKEN_ENDPOINT = "/oauth/token";
export const OAUTH_METADATA_PATH = "/.well-known/oauth-authorization-server";
/** One hour, the provider's own default access-token lifetime. */
export const CLIENT_TOKEN_TTL_SECONDS = 3600;
/** The token secret is a key, so it must carry at least a key's worth of text. */
export const MIN_TOKEN_SECRET_LENGTH = 32;

const TOKEN_PREFIX = "mgcc";
const TOKEN_VERSION = 1;
const HKDF_INFO = "metagraphed mcp client-credentials token v1";
const MAX_CLIENTS = 32;
const MAX_WRITE_TOOLS = 64;
// Bounds what is hashed or parsed for an unauthenticated caller.
const MAX_SECRET_LENGTH = 512;
const MAX_TOKEN_LENGTH = 4096;
// A token whose iat is ahead of this clock by more than this was not issued by
// a clock we share.
const CLOCK_SKEW_SECONDS = 60;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const DECLARATION_FIELDS = new Set([
  "client_id",
  "secret_sha256",
  "write_tools",
]);
// Compared against when the client is unknown, so an unknown id costs the same
// hash and comparison as a known one.
const UNKNOWN_CLIENT_VERIFIER = "0".repeat(64);

export interface DeclaredOAuthClient {
  readonly clientId: string;
  /** Lower-case hex SHA-256 of the client's secret. */
  readonly secretSha256: string;
  /** `mcp:read` first, then one `mcp:tool:<name>` per configured write tool. */
  readonly scopes: readonly string[];
}

export interface ClientCredentialsEnv {
  MCP_OAUTH_CLIENTS?: string;
  MCP_OAUTH_TOKEN_SECRET?: string;
  METAGRAPH_DISABLE_REQUEST_LOGS?: string;
}

/** What a resolved client-credentials token puts on `ctx.props`. */
export interface OAuthClientProps {
  readonly oauthClientId: string;
  readonly scope: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse the client declaration. Throws on anything malformed: a declaration is
 * either exactly right or refused whole, never partially honoured.
 *
 * Shape: a JSON array of
 * `{ "client_id": string, "secret_sha256": hex, "write_tools"?: string[] }`.
 * Absent or blank means no clients.
 */
export function parseOAuthClients(
  raw: string | undefined | null,
): readonly DeclaredOAuthClient[] {
  if (raw === undefined || raw === null || raw.trim() === "")
    return Object.freeze([]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TypeError(`${MCP_OAUTH_CLIENTS_ENV} is not valid JSON`);
  }
  if (!Array.isArray(parsed))
    throw new TypeError(`${MCP_OAUTH_CLIENTS_ENV} must be a JSON array`);
  if (parsed.length > MAX_CLIENTS)
    throw new RangeError(
      `${MCP_OAUTH_CLIENTS_ENV} declares more than ${MAX_CLIENTS} clients`,
    );
  const seen = new Set<string>();
  const clients = parsed.map((entry, index) => {
    const where = `${MCP_OAUTH_CLIENTS_ENV}[${index}]`;
    if (!isRecord(entry)) throw new TypeError(`${where} must be an object`);
    for (const key of Object.keys(entry))
      if (!DECLARATION_FIELDS.has(key))
        throw new TypeError(`${where} has an unsupported field: ${key}`);
    const clientId = entry.client_id;
    if (typeof clientId !== "string" || !CLIENT_ID_PATTERN.test(clientId))
      throw new TypeError(`${where}.client_id is invalid`);
    if (seen.has(clientId))
      throw new TypeError(`${where}.client_id is declared twice`);
    seen.add(clientId);
    const digest = entry.secret_sha256;
    if (typeof digest !== "string" || !SHA256_HEX_PATTERN.test(digest))
      throw new TypeError(
        `${where}.secret_sha256 must be 64 lower-case hex characters`,
      );
    const writeTools = entry.write_tools ?? [];
    if (
      !Array.isArray(writeTools) ||
      writeTools.length > MAX_WRITE_TOOLS ||
      writeTools.some(
        (tool) => typeof tool !== "string" || !TOOL_NAME_PATTERN.test(tool),
      ) ||
      new Set(writeTools).size !== writeTools.length
    )
      throw new TypeError(
        `${where}.write_tools must be a list of distinct tool names`,
      );
    return Object.freeze({
      clientId,
      secretSha256: digest,
      scopes: Object.freeze([
        CLIENT_READ_SCOPE,
        ...(writeTools as string[]).map(
          (tool) => `${CLIENT_TOOL_SCOPE_PREFIX}${tool}`,
        ),
      ]),
    });
  });
  return Object.freeze(clients);
}

/**
 * Validate the whole grant configuration, throwing on anything unusable: the
 * declaration, and -- whenever it declares a client -- the token secret.
 * The native runtime calls this at start.
 */
export function assertClientCredentialsConfig(env: ClientCredentialsEnv): void {
  if (
    parseOAuthClients(env.MCP_OAUTH_CLIENTS).length > 0 &&
    !tokenSecretUsable(env.MCP_OAUTH_TOKEN_SECRET)
  )
    throw new TypeError(
      `MCP_OAUTH_TOKEN_SECRET must be at least ${MIN_TOKEN_SECRET_LENGTH} characters when ${MCP_OAUTH_CLIENTS_ENV} declares clients`,
    );
}

function tokenSecretUsable(secret: string | undefined): secret is string {
  return (secret?.trim().length ?? 0) >= MIN_TOKEN_SECRET_LENGTH;
}

// One parse per distinct declaration string. A malformed declaration is logged
// once and treated as declaring no clients: the grant fails closed and the rest
// of the API keeps serving. The native runtime refuses it at startup instead
// (native-runtime-settings.ts), where a misconfiguration should stop a deploy.
let memo: { raw: string; clients: readonly DeclaredOAuthClient[] } | undefined;
registerModuleStateReset("src/oauth-client-credentials.ts", () => {
  memo = undefined;
});

export function declaredOAuthClients(
  env: ClientCredentialsEnv | null | undefined,
): readonly DeclaredOAuthClient[] {
  const settings = env ?? {};
  // A declaration without a usable token secret offers nothing: there would be
  // no key to sign with. Part of the memo key, so supplying one takes effect.
  const signing = tokenSecretUsable(settings.MCP_OAUTH_TOKEN_SECRET);
  const raw = `${signing ? 1 : 0}${settings.MCP_OAUTH_CLIENTS ?? ""}`;
  if (memo?.raw === raw) return memo.clients;
  let clients: readonly DeclaredOAuthClient[];
  try {
    clients = parseOAuthClients(raw.slice(1));
    if (clients.length > 0 && !signing) {
      logEvent(settings, "error", "oauth_client_declaration_invalid", {
        reason: "MCP_OAUTH_TOKEN_SECRET is missing or too short",
      });
      clients = Object.freeze([]);
    }
  } catch (error) {
    // parseOAuthClients throws only its own TypeError/RangeError, whose
    // messages name the field and never echo a value.
    logEvent(settings, "error", "oauth_client_declaration_invalid", {
      reason: (error as Error).message,
    });
    clients = Object.freeze([]);
  }
  memo = { raw, clients };
  return clients;
}

/** The client on `ctx.props`, when the request carries a client token. */
export function oauthClientFromProps(props: unknown): OAuthClientProps | null {
  if (!isRecord(props)) return null;
  const { oauthClientId, scope } = props;
  if (typeof oauthClientId !== "string" || !oauthClientId) return null;
  if (!Array.isArray(scope) || scope.some((s) => typeof s !== "string"))
    return null;
  return { oauthClientId, scope: scope as string[] };
}

/**
 * May a client holding `scope` call `toolName`? Read-only tools need
 * `mcp:read`; anything else needs its own `mcp:tool:<name>`.
 */
export function clientToolPermitted(
  scope: readonly string[],
  toolName: string,
  readOnly: boolean,
): boolean {
  if (scope.includes(`${CLIENT_TOOL_SCOPE_PREFIX}${toolName}`)) return true;
  return readOnly && scope.includes(CLIENT_READ_SCOPE);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function base64UrlDecode(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const binary = atob(
      text.replace(/-/g, "+").replace(/_/g, "/") +
        "=".repeat((4 - (text.length % 4)) % 4),
    );
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function hexBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1)
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

async function tokenMac(
  tokenSecret: string,
  client: Pick<DeclaredOAuthClient, "clientId" | "secretSha256">,
  signingInput: string,
): Promise<string> {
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
      salt: hexBytes(client.secretSha256),
      info: new TextEncoder().encode(`${HKDF_INFO}\n${client.clientId}`),
    },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signingInput),
  );
  return base64UrlEncode(new Uint8Array(mac));
}

/** The resource a client token is for: this origin's MCP endpoint. */
function tokenAudience(url: URL): string {
  return `${url.origin}/mcp`;
}

async function issueToken(
  tokenSecret: string,
  client: DeclaredOAuthClient,
  scope: readonly string[],
  audience: string,
  now: number,
): Promise<string> {
  const jti = new Uint8Array(16);
  crypto.getRandomValues(jti);
  const payload = base64UrlEncode(
    new TextEncoder().encode(
      JSON.stringify({
        v: TOKEN_VERSION,
        sub: client.clientId,
        scope: scope.join(" "),
        aud: audience,
        iat: now,
        exp: now + CLIENT_TOKEN_TTL_SECONDS,
        jti: base64UrlEncode(jti),
      }),
    ),
  );
  const signingInput = `${TOKEN_PREFIX}.${payload}`;
  return `${signingInput}.${await tokenMac(tokenSecret, client, signingInput)}`;
}

/**
 * The provider's `resolveExternalToken`: accept a token issued by this grant,
 * or answer null so the provider refuses it exactly as before. Never throws --
 * a resolver failure must read as an invalid token, not a 500.
 */
export async function resolveClientCredentialsToken(
  token: string,
  env: ClientCredentialsEnv | null | undefined,
  now: number = Math.floor(Date.now() / 1000),
): Promise<{ props: OAuthClientProps; audience: string } | null> {
  try {
    if (token.length > MAX_TOKEN_LENGTH) return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
    const bytes = base64UrlDecode(parts[1]);
    if (!bytes) return null;
    const claims: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!isRecord(claims) || claims.v !== TOKEN_VERSION) return null;
    const { sub, scope, aud, iat, exp } = claims;
    if (
      typeof sub !== "string" ||
      typeof scope !== "string" ||
      typeof aud !== "string" ||
      !Number.isSafeInteger(iat) ||
      !Number.isSafeInteger(exp)
    )
      return null;
    const clients = declaredOAuthClients(env);
    // No clients means no usable token secret either: nothing to check against.
    if (clients.length === 0) return null;
    const client = clients.find((candidate) => candidate.clientId === sub);
    // An unknown client is signed against a stand-in, so whether an id is
    // declared costs the same time as a wrong signature.
    const expected = await tokenMac(
      env?.MCP_OAUTH_TOKEN_SECRET as string,
      client ?? { clientId: sub, secretSha256: UNKNOWN_CLIENT_VERIFIER },
      `${parts[0]}.${parts[1]}`,
    );
    if (!timingSafeEqual(parts[2], expected) || !client) return null;
    if (
      (exp as number) <= now ||
      (iat as number) > now + CLOCK_SKEW_SECONDS ||
      (exp as number) - (iat as number) > CLIENT_TOKEN_TTL_SECONDS
    )
      return null;
    const granted = scope.split(" ");
    // Re-checked against the current declaration: a withdrawn write tool stops
    // working now, not when this token expires.
    if (granted.some((entry) => !client.scopes.includes(entry))) return null;
    return {
      props: Object.freeze({
        oauthClientId: client.clientId,
        scope: Object.freeze(granted),
      }),
      // The provider checks this against the request URL, so a token issued on
      // one origin is refused on another.
      audience: aud,
    };
  } catch {
    return null;
  }
}

const TOKEN_RESPONSE_HEADERS = {
  "content-type": "application/json",
  "cache-control": "no-store",
  pragma: "no-cache",
};

function tokenError(
  status: number,
  error: string,
  description: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({ error, error_description: description }),
    { status, headers: { ...TOKEN_RESPONSE_HEADERS, ...extraHeaders } },
  );
}

function decodeFormComponent(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

/**
 * RFC 6749 §2.3.1 Basic credentials: form-encoded id and secret. Many clients
 * (curl -u, most HTTP libraries) send the secret unencoded instead, where a
 * literal `+` would decode to a space -- so the raw secret is kept as a second
 * candidate. Both are checked against the same digest.
 */
function basicCredentials(
  header: string,
): { clientId: string; clientSecret: string; rawSecret: string } | null {
  let decoded: string;
  try {
    decoded = atob(header.slice("Basic ".length).trim());
  } catch {
    return null;
  }
  const separator = decoded.indexOf(":");
  if (separator === -1) return null;
  const rawSecret = decoded.slice(separator + 1);
  const clientId = decodeFormComponent(decoded.slice(0, separator));
  // A secret that is not valid form encoding can only have been sent raw.
  const clientSecret = decodeFormComponent(rawSecret) ?? rawSecret;
  return clientId === null ? null : { clientId, clientSecret, rawSecret };
}

function isFormRequest(request: Request): boolean {
  return (
    (request.headers.get("content-type") ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase() === "application/x-www-form-urlencoded"
  );
}

/**
 * Answer a client-credentials token request, or return null to leave the
 * request to the provider. Only a form POST to the token endpoint whose
 * grant_type is `client_credentials` is answered here; the body is read from a
 * clone, so the provider still receives the original intact.
 */
export async function handleClientCredentialsTokenRequest(
  request: Request,
  env: ClientCredentialsEnv,
  now: number = Math.floor(Date.now() / 1000),
): Promise<Response | null> {
  if (request.method !== "POST" || !isFormRequest(request)) return null;
  const url = new URL(request.url);
  if (url.pathname !== OAUTH_TOKEN_ENDPOINT) return null;
  // With no clients declared the grant does not exist here, and the provider
  // answers exactly as it did before this module.
  const clients = declaredOAuthClients(env);
  if (clients.length === 0) return null;
  let form: FormData;
  try {
    form = await request.clone().formData();
  } catch {
    return null;
  }
  if (form.get("grant_type") !== CLIENT_CREDENTIALS_GRANT) return null;

  const refuse = (
    status: number,
    error: string,
    description: string,
    fields: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) => {
    logEvent(env, "warn", "oauth_client_credentials_refused", {
      error,
      ...fields,
    });
    return tokenError(status, error, description, headers);
  };

  // `resource` may repeat (RFC 8707), as the provider allows; this grant
  // ignores it -- its tokens are always for this origin's /mcp.
  for (const key of new Set(form.keys()))
    if (key !== "resource" && form.getAll(key).length > 1)
      return refuse(
        400,
        "invalid_request",
        `Request parameter "${key}" must not be repeated`,
      );

  const header = request.headers.get("authorization");
  const usesBasic = header?.startsWith("Basic ") === true;
  const bodyId = form.get("client_id");
  const bodySecret = form.get("client_secret");
  if (usesBasic && (bodyId !== null || bodySecret !== null))
    return refuse(
      400,
      "invalid_request",
      "Client must not use multiple authentication methods",
    );
  const credentials = usesBasic
    ? basicCredentials(header as string)
    : typeof bodyId === "string" && typeof bodySecret === "string"
      ? { clientId: bodyId, clientSecret: bodySecret, rawSecret: bodySecret }
      : null;
  // RFC 6749 §5.2: a client that authenticated with the Authorization header
  // is answered with the scheme it used.
  const challenge: Record<string, string> = usesBasic
    ? { "www-authenticate": 'Basic realm="metagraphed"' }
    : {};
  if (
    !credentials ||
    !credentials.clientId ||
    !credentials.clientSecret ||
    credentials.rawSecret.length > MAX_SECRET_LENGTH
  )
    return refuse(
      401,
      "invalid_client",
      "Client authentication failed",
      {},
      challenge,
    );

  const client = clients.find(
    (candidate) => candidate.clientId === credentials.clientId,
  );
  const verifier = client?.secretSha256 ?? UNKNOWN_CLIENT_VERIFIER;
  // Both candidates are always hashed and compared, so which one matched (or
  // whether the id is declared) is not visible in the timing.
  const [decodedDigest, rawDigest] = await Promise.all([
    sha256Hex(credentials.clientSecret),
    sha256Hex(credentials.rawSecret),
  ]);
  const decodedMatch = timingSafeEqual(decodedDigest, verifier);
  const rawMatch = timingSafeEqual(rawDigest, verifier);
  const verified = decodedMatch || rawMatch;
  if (!client || !verified)
    return refuse(
      401,
      "invalid_client",
      "Client authentication failed",
      client ? { client_id: client.clientId } : { declared: false },
      challenge,
    );

  const requested = form.get("scope");
  const scope =
    typeof requested === "string" && requested.trim()
      ? [...new Set(requested.trim().split(/ +/))]
      : [...client.scopes];
  const excess = scope.filter((entry) => !client.scopes.includes(entry));
  if (excess.length)
    return refuse(
      400,
      "invalid_scope",
      `Scope not available to this client: ${excess.join(" ")}`,
      { client_id: client.clientId },
    );

  const accessToken = await issueToken(
    env.MCP_OAUTH_TOKEN_SECRET as string,
    client,
    scope,
    tokenAudience(url),
    now,
  );
  logEvent(env, "info", "oauth_client_credentials_issued", {
    client_id: client.clientId,
    scope: scope.join(" "),
    expires_in: CLIENT_TOKEN_TTL_SECONDS,
  });
  // No refresh_token: a confidential client can always authenticate again.
  return new Response(
    JSON.stringify({
      access_token: accessToken,
      token_type: "bearer",
      expires_in: CLIENT_TOKEN_TTL_SECONDS,
      scope: scope.join(" "),
    }),
    { status: 200, headers: TOKEN_RESPONSE_HEADERS },
  );
}

/**
 * The provider's `clientRegistrationCallback`: dynamic registration cannot
 * create a client-credentials client. Those are declared by the deployment.
 *
 * A registration that ALSO asks for the authorization-code flow is left alone:
 * it registered fine before this grant existed, the provider will only ever
 * serve it that flow, and refusing it would break a person-facing client for a
 * grant it can never obtain here anyway (the token endpoint consults only the
 * declaration).
 */
export function refuseClientCredentialsRegistration({
  clientMetadata,
}: {
  clientMetadata: Record<string, unknown>;
}): { code: string; description: string } | undefined {
  const grants = clientMetadata.grant_types;
  if (
    Array.isArray(grants) &&
    grants.includes(CLIENT_CREDENTIALS_GRANT) &&
    !grants.includes("authorization_code")
  )
    return {
      code: "invalid_client_metadata",
      description:
        "The client_credentials grant is available only to clients declared by the deployment",
    };
  return undefined;
}

/** Add the grant to the provider's RFC 8414 metadata while clients exist. */
async function advertiseGrant(
  request: Request,
  env: ClientCredentialsEnv,
  response: Response,
): Promise<Response> {
  if (
    request.method !== "GET" ||
    new URL(request.url).pathname !== OAUTH_METADATA_PATH ||
    response.status !== 200 ||
    declaredOAuthClients(env).length === 0
  )
    return response;
  let metadata: unknown;
  try {
    metadata = await response.clone().json();
  } catch {
    return response;
  }
  if (!isRecord(metadata) || !Array.isArray(metadata.grant_types_supported))
    return response;
  if (!metadata.grant_types_supported.includes(CLIENT_CREDENTIALS_GRANT))
    metadata.grant_types_supported.push(CLIENT_CREDENTIALS_GRANT);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify(metadata), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

interface FetchHandler<Environment, Context> {
  fetch(
    request: Request,
    env: Environment,
    ctx: Context,
  ): Promise<Response> | Response;
}

/**
 * Put the grant in front of an OAuth provider. Both runtimes wrap their own
 * provider with this (workers/api.entry.ts, src/native-application.ts), so the
 * grant and its metadata are the same wherever /mcp is served.
 */
export function withClientCredentialsGrant<
  Environment extends ClientCredentialsEnv,
  Context,
>(
  provider: FetchHandler<Environment, Context>,
): FetchHandler<Environment, Context> & {
  fetch(request: Request, env: Environment, ctx: Context): Promise<Response>;
} {
  return {
    async fetch(request, env, ctx) {
      const issued = await handleClientCredentialsTokenRequest(request, env);
      if (issued) return issued;
      return advertiseGrant(
        request,
        env,
        await provider.fetch(request, env, ctx),
      );
    },
  };
}
