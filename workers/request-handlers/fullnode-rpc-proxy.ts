// Isolated, account-gated fullnode RPC proxy (ADR 0021, #6835):
// POST /rpc/v1/fullnode. Reuses rpc-proxy.ts's proven scoring/failover
// machinery (orderSafeRpcEndpoints, proxyWithFailover) against a SEPARATE,
// dedicated origin list -- never TRUSTED_RPC_UPSTREAM_ORIGINS's public pool,
// and a SEPARATE in-isolate circuit-breaker map -- so a public-pool
// degradation can never affect a paying caller's request, and a gated-tier
// incident can never silently fail open to public traffic (ADR 0021 section
// 6's explicit isolation requirement).
//
// Auth: a caller-supplied mg_... API key travels as a `?authorization=`
// query param, not a header (matches taostats' own convention so existing
// WSS-client code needs minimal changes to point here instead -- ADR 0021
// section 6), validated via src/api-key-validation.ts's KV-cache-fronted
// lookup -- Unkey-backed since the 2026-07-19 rework (src/unkey-client.ts),
// not the local hash/compare ADR 0020 originally used.
//
// Method scope: read-only SAFE_RPC_METHODS PLUS author_submitExtrinsic
// (owner decision, 2026-07-19) -- this gated, account-authenticated tier is
// real RPC access, not the free/anonymous pool's read-only-only posture.
// author_submitAndWatchExtrinsic is deliberately excluded: it's subscription-
// based and doesn't fit this proxy's single-POST/single-response model (no
// WSS support here, matching the public proxy's own HTTP-only /rpc/v1/{network}
// route). Every other author_/sudo_/payment_/contracts_/state_call method
// stays blocked by the same DENIED_RPC_PREFIXES the public proxy uses.
//
// No response caching here (unlike the public proxy's Cache API layer): this
// is a lower-volume, paid/gated tier where correctness/freshness matters more
// than shaving upstream calls, and it now carries a non-idempotent write
// method -- a deliberate v1 scope cut, not an oversight.
import { errorResponse } from "../http.ts";
import { registerModuleStateReset } from "../../src/module-state-registry.ts";
import {
  API_KEY_REFUSAL_MESSAGES,
  apiKeyChallengeHeaders,
  validateApiKey,
} from "../../src/api-key-validation.ts";
import {
  orderSafeRpcEndpoints,
  proxyWithFailover,
  RPC_MAX_ATTEMPTS,
  type RpcEndpoint,
  type RpcHealthMap,
} from "./rpc-proxy.ts";
import type { EdgeCacheCtx } from "./analytics.ts";
import {
  DENIED_RPC_PREFIXES,
  MAX_RPC_BODY_BYTES,
  resolveClientIp,
  SAFE_RPC_METHODS,
} from "../config.ts";
import { recordUsageEvent } from "../../src/usage-telemetry.ts";
import { recordRpcUsageEvent } from "../../src/rpc-usage-capture.ts";
import { rateLimiterBinding } from "../tiered-rate-limit.ts";

// PostHog usage telemetry for this gate (metagraphed#7153): excluded from the
// generic withUsageTelemetry chokepoint (workers/api.ts's usageRouteLabel
// explicitly treats "the RPC proxy" as not API usage -- it has its own
// rpc_proxy_events analytics instead, see rpc-proxy.ts's recordRpcUsage), so
// this route records its own event directly. Unlike the public pool, every
// caller here already authenticates with a real mg_... key (validateApiKey),
// so distinct_id is the actual rpc_accounts.id rather than the shared
// USAGE_EVENT_DISTINCT_ID fallback every anonymous surface is stuck with --
// this is real per-caller identity, not proxy volume/failover analytics, so
// it's a deliberate second, PostHog-side event alongside (not a replacement
// for) the proxy-usage data point recorded below. A key that names no serving
// account records under that shared fallback, never as an `account:null`
// person every such key would be.
function recordFullnodeRpcUsage(
  env: Env,
  ctx: EdgeCacheCtx | undefined,
  event: {
    ok: boolean;
    durationMs: number;
    errorCode?: string;
    accountId: string | null;
  },
) {
  try {
    // recordUsageEvent never throws/rejects (its own header comment) -- no
    // .catch() needed here, unlike workers/api.ts's scheduleUsageEvent, which
    // wraps an INJECTABLE recorder a caller/test could swap for one that does.
    const pending = recordUsageEvent(
      env,
      {
        route: "fullnode_rpc",
        ok: event.ok,
        durationMs: event.durationMs,
        ...(event.errorCode ? { errorCode: event.errorCode } : {}),
      },
      event.accountId === null
        ? {}
        : { distinctId: `account:${event.accountId}` },
    );
    if (typeof ctx?.waitUntil === "function") {
      ctx.waitUntil(pending);
    }
  } catch {
    // Telemetry must never surface into the request path.
  }
}

const FULLNODE_EXTRA_SAFE_METHODS = new Set(["author_submitExtrinsic"]);

function isFullnodeSafeRpcMethod(method: string): boolean {
  if (method.startsWith("author_")) {
    return FULLNODE_EXTRA_SAFE_METHODS.has(method);
  }
  if (DENIED_RPC_PREFIXES.some((prefix) => method.startsWith(prefix))) {
    return false;
  }
  return SAFE_RPC_METHODS.has(method);
}

// Isolated in-isolate circuit breaker -- deliberately a SEPARATE Map from
// rpc-proxy.ts's own module-default RPC_HEALTH (see that file's own header
// on why the breaker co-locates with its readers/writers). An ejected
// public-pool endpoint must never influence this pool's ordering, or vice
// versa.
const FULLNODE_RPC_HEALTH: RpcHealthMap = new Map();

registerModuleStateReset(
  "workers/request-handlers/fullnode-rpc-proxy.ts",
  () => {
    FULLNODE_RPC_HEALTH.clear();
  },
);

// Bounds the cost of an unauthenticated caller guessing random keys (each
// miss is a real KV-then-Postgres round trip via src/api-key-validation.ts)
// -- checked BEFORE key validation, by client IP, same posture and figure as
// the public proxy's own RPC_RATE_LIMITER.
export const FULLNODE_RPC_GUESS_RATE_LIMIT = { limit: 100, windowSeconds: 60 };

// Per-tier rate-limit policy, keyed by rpc_accounts.tier (workers/data-api.ts's
// handleAccountTierPromote is the only way a tier changes -- no invite code
// stamps this anymore, 2026-07-19 rework). 'gittensor-partner' is an owner-
// designated partner cohort with a materially higher ceiling for real
// internal infra use, not casual dev exploration; 'unlimited' is for a
// manually-promoted account with no meaningful ceiling; 'free' is the
// default every self-served key starts at. An unrecognized/future tier
// falls back to 'free' rather than being unbounded. Each entry's own
// Cloudflare Rate Limiting binding is checked AFTER a key validates, keyed
// by accountId (stable per account, available even on a KV-cache hit --
// src/api-key-validation.ts no longer has a "prefix" concept to key by,
// since Unkey's key format has no separate public prefix segment) rather
// than IP, so legitimate traffic from many callers sharing one key isn't
// starved and one key can't be inflated by rotating source IPs. This is
// DELIBERATELY still Cloudflare-native, not Unkey's own per-key ratelimits
// -- see src/unkey-client.ts's header comment for why.
interface FullnodeRpcTierPolicy {
  envVar: string;
  limit: number;
  windowSeconds: number;
}

export const FULLNODE_RPC_TIER_RATE_LIMITS: Record<
  string,
  FullnodeRpcTierPolicy
> = {
  free: {
    envVar: "FULLNODE_RPC_RATE_LIMITER",
    limit: 300,
    windowSeconds: 60,
  },
  "gittensor-partner": {
    envVar: "FULLNODE_RPC_RATE_LIMITER_GITTENSOR",
    limit: 6000,
    windowSeconds: 60,
  },
  unlimited: {
    envVar: "FULLNODE_RPC_RATE_LIMITER_UNLIMITED",
    limit: 100_000,
    windowSeconds: 60,
  },
};

function rateLimitPolicyForTier(tier: string): FullnodeRpcTierPolicy {
  return (
    FULLNODE_RPC_TIER_RATE_LIMITS[tier] ||
    (FULLNODE_RPC_TIER_RATE_LIMITS.free as FullnodeRpcTierPolicy)
  );
}

function parseFullnodeOrigins(env: Env): {
  pool: { endpoints: RpcEndpoint[] };
  trustedOrigins: Set<string>;
} {
  const raw = env?.FULLNODE_RPC_ORIGINS || "";
  const trustedOrigins = new Set<string>();
  const endpoints: RpcEndpoint[] = [];
  for (const rawUrl of raw.split(",").map((entry) => entry.trim())) {
    if (!rawUrl) continue;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue; // malformed config entry -- skip rather than 500
    }
    trustedOrigins.add(parsed.origin);
    endpoints.push({
      id: `fullnode-${endpoints.length}`,
      url: rawUrl,
      pool_eligible: true,
      provider: "fullnode",
    });
  }
  return { pool: { endpoints }, trustedOrigins };
}

export async function handleFullnodeRpcProxyRequest(
  request: Request,
  env: Env,
  url: URL,
  ctx?: EdgeCacheCtx,
): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(
      "method_not_allowed",
      "The fullnode RPC gate only accepts POST requests.",
      405,
      {},
      { allow: "POST, OPTIONS" },
    );
  }

  if (env.FULLNODE_RPC_GUESS_RATE_LIMITER?.limit) {
    const { success } = await env.FULLNODE_RPC_GUESS_RATE_LIMITER.limit({
      key: `fullnode-rpc-guess:${resolveClientIp(request)}`,
    });
    if (!success) {
      return errorResponse(
        "fullnode_rpc_rate_limited",
        "Too many fullnode RPC requests from this client; slow down.",
        429,
        {},
        {
          "retry-after": String(FULLNODE_RPC_GUESS_RATE_LIMIT.windowSeconds),
          "x-ratelimit-limit": String(FULLNODE_RPC_GUESS_RATE_LIMIT.limit),
          "x-ratelimit-policy": `${FULLNODE_RPC_GUESS_RATE_LIMIT.limit};w=${FULLNODE_RPC_GUESS_RATE_LIMIT.windowSeconds}`,
        },
      );
    }
  }

  // #8607 (hygiene review): the Authorization HEADER is accepted and PREFERRED;
  // the ?authorization= query param stays supported for back-compat.
  //
  // ADR 0021 chose the query param to match taostats' convention so existing
  // WSS-client code could point here with minimal changes. That rationale is
  // real but specific to WSS -- browsers cannot set headers on a WebSocket
  // handshake. It does not apply to this HTTP path, where a query param puts a
  // LIVE API KEY into the URL and therefore into edge access logs, any
  // intermediary's logs, and browser history if it is ever called from one.
  //
  // Accepting the header is purely additive: no existing caller breaks, and
  // the common HTTP case gets to stop leaking its credential.
  const rawKey =
    request.headers.get("authorization") ||
    url.searchParams.get("authorization") ||
    "";
  const auth = await validateApiKey(env, rawKey);
  if (!auth.ok) {
    // No accountId to attribute an event to yet -- an unauthenticated guess
    // is exactly what FULLNODE_RPC_GUESS_RATE_LIMITER above already bounds
    // the cost of, not a real caller worth recording.
    // The reason is the shared refusal's, so a verifier that could not answer
    // is never reported as a bad key; only a key that is simply not valid
    // also gets the hint about where to send one.
    return errorResponse(
      "fullnode_rpc_unauthorized",
      auth.code === "invalid_key"
        ? "Provide a valid API key via the Authorization header (preferred) or ?authorization=."
        : API_KEY_REFUSAL_MESSAGES[auth.code],
      401,
      {},
      apiKeyChallengeHeaders(auth.code),
    );
  }

  const startedAt = Date.now();
  const response = await runAuthenticatedFullnodeRpc(request, env, auth);
  const durationMs = Date.now() - startedAt;
  recordFullnodeRpcUsage(env, ctx, {
    ok: response.status < 500,
    durationMs,
    errorCode: response.headers.get("x-metagraph-error-code") ?? undefined,
    accountId: servingAccountOf(auth),
  });
  // #9228: this gate is the OTHER proxy entry point, and it has never had
  // volume/failover/latency telemetry of its own -- the PostHog event above
  // answers "which account called", not "which upstream served and how
  // fast". It writes into the same Analytics Engine dataset as the public
  // proxy, tagged pool="fullnode", so the two stay queryable together
  // without being conflated: /api/v1/rpc/usage filters to pool="public", so
  // this pool's traffic cannot move a single published number. That
  // separation is ADR 0021's isolation requirement carried into the data
  // model -- a gated tier's endpoints are scored separately and must not
  // appear in the public pool's distribution.
  //
  // Endpoint attribution comes from the same headers the public proxy reads:
  // proxyWithFailover sets them only when an upstream actually served, and
  // runAuthenticatedFullnodeRpc returns that response unmodified. So a
  // missing header is a genuine routing failure (a 401/403/429 rejected
  // before any upstream, or an exhausted pool) and records as "no endpoint"
  // rather than as an invented one.
  recordRpcUsageEvent(
    env.RPC_USAGE_ANALYTICS,
    {
      pool: "fullnode",
      // Not network-scoped: FULLNODE_RPC_ORIGINS is one configured pool, not
      // a /rpc/v1/{network} path segment.
      network: "fullnode",
      endpointId: response.headers.get("x-metagraph-rpc-endpoint-id"),
      provider: response.headers.get("x-metagraph-rpc-provider"),
      ok: response.status < 500,
      status: response.status,
      attempts: Number(response.headers.get("x-metagraph-rpc-attempts")) || 0,
      latencyMs: durationMs,
      // No response cache on this tier at all (see the module header) --
      // every request is a real upstream call.
      cache: "bypass",
    },
    env.RPC_USAGE_STORE,
  );
  return response;
}

/** The serving account a validated key names, or null: an identity-plane key
 * names none, nor does an Unkey key minted without an identity. */
function servingAccountOf(auth: { accountId: unknown }): string | null {
  return auth.accountId == null || auth.accountId === ""
    ? null
    : String(auth.accountId);
}

/**
 * The bucket a validated key draws from: the serving account it names, else
 * the plane account that owns it, else its caller's address. Keyed by
 * `auth.accountId` alone, every key naming no serving account drew from the
 * one bucket `fullnode-rpc:null`, so a single holder could spend every such
 * holder's ceiling. A serving account keeps its historical key, so no window
 * already open resets.
 */
function fullnodeRateLimitKey(
  request: Request,
  auth: { accountId: unknown; planeAccountId?: string },
): string {
  const account = servingAccountOf(auth);
  if (account !== null) return `fullnode-rpc:${account}`;
  if (auth.planeAccountId) return `fullnode-rpc:plane:${auth.planeAccountId}`;
  return `fullnode-rpc:ip:${resolveClientIp(request)}`;
}

async function runAuthenticatedFullnodeRpc(
  request: Request,
  env: Env,
  auth: {
    ok: true;
    tier: unknown;
    accountId: unknown;
    planeAccountId?: string;
  },
): Promise<Response> {
  // auth.tier is `unknown` (validateApiKey's success-shape tier comes straight
  // from Unkey's own untyped JSON response) -- rateLimitPolicyForTier's own
  // `|| FULLNODE_RPC_TIER_RATE_LIMITS.free` fallback already handles a
  // missing/unmapped tier, so this is a safe cast, not a new assumption.
  const rateLimitPolicy = rateLimitPolicyForTier(auth.tier as string);
  const rateLimiter = rateLimiterBinding(env, rateLimitPolicy.envVar);
  if (rateLimiter?.limit) {
    const { success } = await rateLimiter.limit({
      key: fullnodeRateLimitKey(request, auth),
    });
    if (!success) {
      return errorResponse(
        "fullnode_rpc_rate_limited",
        "Too many requests for this API key; slow down.",
        429,
        {},
        {
          "retry-after": String(rateLimitPolicy.windowSeconds),
          "x-ratelimit-limit": String(rateLimitPolicy.limit),
          "x-ratelimit-policy": `${rateLimitPolicy.limit};w=${rateLimitPolicy.windowSeconds}`,
        },
      );
    }
  }

  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const contentLength = Number(declaredLength);
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      return errorResponse(
        "fullnode_rpc_invalid_content_length",
        "Invalid Content-Length header.",
        400,
      );
    }
    if (contentLength > MAX_RPC_BODY_BYTES) {
      return errorResponse(
        "fullnode_rpc_body_too_large",
        "Request body is too large for the fullnode RPC gate.",
        413,
      );
    }
  }

  const limited = await readLimitedFullnodeRpcBody(request);
  if ("error" in limited) return limited.error;

  let bodyText: string;
  let rpcBody: { method: string; [key: string]: unknown };
  try {
    bodyText = limited.bodyText;
    rpcBody = JSON.parse(bodyText);
  } catch {
    return errorResponse(
      "fullnode_rpc_invalid_json",
      "RPC request body must be a JSON object.",
      400,
    );
  }

  if (
    !rpcBody ||
    Array.isArray(rpcBody) ||
    typeof rpcBody !== "object" ||
    typeof rpcBody.method !== "string"
  ) {
    return errorResponse(
      "fullnode_rpc_invalid_request",
      "Only single JSON-RPC request objects are supported.",
      400,
    );
  }

  if (!isFullnodeSafeRpcMethod(rpcBody.method)) {
    return errorResponse(
      "fullnode_rpc_method_blocked",
      `RPC method is not allowed through the fullnode gate: ${rpcBody.method}`,
      403,
    );
  }

  const { pool, trustedOrigins } = parseFullnodeOrigins(env);
  const { endpoints, unsafeEndpoint } = orderSafeRpcEndpoints(
    pool,
    Math.random,
    { healthMap: FULLNODE_RPC_HEALTH, trustedOrigins },
  );
  if (!endpoints.length) {
    return errorResponse(
      unsafeEndpoint
        ? "fullnode_rpc_endpoint_unsafe"
        : "fullnode_rpc_unavailable",
      unsafeEndpoint
        ? "The configured fullnode endpoint URL is not allowed by the Worker upstream safety policy."
        : "No fullnode RPC endpoint is configured for this deployment.",
      unsafeEndpoint ? 502 : 503,
    );
  }

  return proxyWithFailover(endpoints, {
    bodyText,
    poolId: "fullnode",
    healthMap: FULLNODE_RPC_HEALTH,
    maxAttempts: RPC_MAX_ATTEMPTS,
  });
}

// Streams the request body with an early-abort byte counter instead of
// buffering it whole via request.text() first -- a missing, chunked, or
// simply untruthful Content-Length header bypasses a pre-read
// `contentLength > MAX_RPC_BODY_BYTES` check entirely (this endpoint is
// public and unauthenticated at the body-read layer; rate limiting throttles
// request COUNT, not a single request's body size), so the declared length
// can only ever be a fast-path optimization, never the actual enforcement.
// Mirrors workers/request-handlers/rpc-proxy.ts's readLimitedRpcBody and
// src/mcp-server.ts's readLimitedMcpBody — kept as its own copy because the
// fullnode gate's error codes differ from the public proxy's.
async function readLimitedFullnodeRpcBody(
  request: Request,
): Promise<{ bodyText: string } | { error: Response }> {
  // request.text() on a null body yields "" — JSON.parse then fails into
  // the same fullnode_rpc_invalid_json path as today.
  if (!request.body) {
    return { bodyText: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RPC_BODY_BYTES) {
        await reader.cancel();
        return {
          error: errorResponse(
            "fullnode_rpc_body_too_large",
            "Request body is too large for the fullnode RPC gate.",
            413,
          ),
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bodyText: new TextDecoder().decode(bytes) };
}
