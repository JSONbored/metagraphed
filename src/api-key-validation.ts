import { sha256Hex as hashKeyForCache } from "./sha256-hex.ts";
import { appKv } from "./app-kv.ts";
// API key validation: every `mg_` credential a request presents is verified
// here, and anything short of a live key is refused with its reason.
//
// THREE KEY FORMS, ONE VERDICT.
//   - `mg_<16 hex>_<64 hex>` is a key of the application's own store
//     (src/account-api-keys.ts, ADR 0029 phase 6). It is verified against
//     PostgreSQL on every request -- one primary-key read, never cached as a
//     positive -- so a revoked key refuses on its next request.
//   - Any other `mg_` key was minted before that store: by the producer
//     identity plane, or by Unkey. It is verified through the data API's
//     internal route (handleApiKeyVerify), which asks the plane where one is
//     bound and Unkey only with a real root key, behind the KV cache below.
//
// FAIL CLOSED, WITH THE REASON. A key that cannot be verified is never served
// as anonymous and never as an empty success: the caller is refused (401) with
// one of four codes, and the four are a closed set:
//   invalid_key               no live key: unknown, malformed or wrong secret
//   key_revoked               a key its account revoked
//   key_verifier_unavailable  the verifier exists but could not answer
//   key_verifier_unconfigured no verifier for this key's form is configured
//
// THE LEGACY CACHE. The plane and Unkey answers ride a KV cache keyed by a
// local SHA-256 of the raw key, with an asymmetric TTL: a managed Unkey
// positive for 30 min (re-checked against the ledger on every request), a
// definitive rejection for 30 s. A verifier that could not answer, or is not
// configured, is never cached, so an outage ends with the outage.
import {
  authLookupCacheWrite,
  readAuthLookupCache,
} from "./auth-lookup-cache.ts";
import { isUnkeyKeyId } from "./api-key-state.ts";
import { isPlaneAccountId } from "./identity-plane.ts";
import { parseAccountApiKey } from "./account-api-keys.ts";
import { selectedAccountStateStore } from "./account-state-store.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";

export const API_KEY_LOOKUP_KV_TTL = 1800; // 30 min
export const API_KEY_LOOKUP_NEGATIVE_KV_TTL = 30;
export const API_KEY_LOOKUP_TOKEN_HEADER = "x-api-key-lookup-token";

const CACHE_POLICY = {
  positiveTtlSeconds: API_KEY_LOOKUP_KV_TTL,
  negativeTtlSeconds: API_KEY_LOOKUP_NEGATIVE_KV_TTL,
};

// Loose, not an exact-length assertion -- Unkey's own random-suffix
// charset/length isn't a contract this codebase hard-codes. Just enough to
// fail fast on obviously-wrong input (empty, wrong tag, way too short)
// without a real Unkey/KV round trip.
const MIN_BARE_KEY_LENGTH = 20;

function cacheKeyFor(hash: string): string {
  return `api-key-lookup:v3:${hash}`;
}

/** Why a lookup found no key without saying the key is invalid: the
 * verifier could not answer, or none is configured for this key's form. */
type LookupFailure = "unavailable" | "unconfigured";

export interface ApiKeyLookupRecord {
  found: boolean;
  failure?: LookupFailure;
  code?: unknown;
  tier?: unknown;
  accountId?: unknown;
  keyId?: unknown;
  managed?: unknown;
  planeAccountId?: unknown;
}

// Calls the data-api Worker's internal verify route (the only place holding
// UNKEY_ROOT_KEY) with the raw key. Returns
// { found, code, tier, accountId, keyId, managed } -- found requires a valid
// provider identity and the data Worker's current ledger guard,
// never null/throws, so callers have one shape to check regardless of
// whether the upstream call itself succeeded.
async function lookupViaDataApi(
  env: Env,
  bareKey: string,
): Promise<ApiKeyLookupRecord> {
  if (!env?.DATA_API?.fetch || !env?.API_KEY_LOOKUP_INTERNAL_TOKEN) {
    return { found: false, failure: "unconfigured" };
  }
  try {
    const upstream = await env.DATA_API.fetch(
      new Request("https://api.metagraph.sh/api/v1/internal/keys/verify", {
        method: "POST",
        headers: {
          [API_KEY_LOOKUP_TOKEN_HEADER]: env.API_KEY_LOOKUP_INTERNAL_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ key: bareKey }),
      }),
    );
    if (!upstream.ok) return { found: false, failure: "unavailable" };
    const record: Record<string, unknown> = await upstream.json();
    if (record.valid !== true && record.code === "UNCONFIGURED")
      return { found: false, failure: "unconfigured" };
    // A key the producer identity plane verified (#13040) names no serving
    // account and no provider key id. It is returned unmanaged, so the cache
    // below never stores it as a positive, and a revoked key, or one whose
    // plane account is disabled, refuses on its next request. The plane
    // account that owns it is what the limiters key it by.
    if (record.valid === true && record.plane === true) {
      return {
        found: true,
        code: record.code,
        tier: null,
        accountId: null,
        managed: false,
        planeAccountId: record.planeAccountId,
      };
    }
    // A positive Unkey answer that names no provider key id is not one this
    // validator can hold to the ledger: the verifier answered malformed.
    if (
      record.valid === true &&
      (!isUnkeyKeyId(record.keyId) || typeof record.managed !== "boolean")
    ) {
      return { found: false, failure: "unavailable" };
    }
    return {
      found: record.valid === true,
      code: record.code,
      tier: record.tier ?? null,
      accountId: record.accountId ?? null,
      keyId: record.keyId,
      managed: record.managed,
    };
  } catch {
    // An upstream that threw (or answered a body that is not JSON) could not
    // answer: refused as unavailable, never thrown at the caller's request.
    return { found: false, failure: "unavailable" };
  }
}

async function checkCachedApiKey(
  env: Env,
  record: ApiKeyLookupRecord,
): Promise<ApiKeyLookupRecord | null> {
  if (!record.found) return record;
  // Old or malformed positives cannot skip fresh provider verification.
  if (record.managed !== true || !isUnkeyKeyId(record.keyId)) return null;
  if (!env.DATA_API?.fetch || !env.API_KEY_LOOKUP_INTERNAL_TOKEN)
    return { found: false, failure: "unconfigured" };
  try {
    const upstream = await env.DATA_API.fetch(
      new Request("https://api.metagraph.sh/api/v1/internal/keys/state", {
        method: "POST",
        headers: {
          [API_KEY_LOOKUP_TOKEN_HEADER]: env.API_KEY_LOOKUP_INTERNAL_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          keyId: record.keyId,
          accountId: record.accountId,
        }),
      }),
    );
    if (!upstream.ok) return { found: false, failure: "unavailable" };
    const body: Record<string, unknown> = await upstream.json();
    if (body.state === "active") return record;
    // A missing ledger row is compatibility fallback, not authorization.
    // The verification route will check the ledger again after the provider.
    if (body.state === "unmanaged") return null;
    return {
      found: false,
      code:
        body.state === "pending" || body.state === "revoked"
          ? "DISABLED"
          : "NOT_FOUND",
    };
  } catch {
    return { found: false, failure: "unavailable" };
  }
}

async function lookupApiKey(
  env: Env,
  bareKey: string,
): Promise<ApiKeyLookupRecord> {
  const kv = appKv(env);
  const cacheKey = cacheKeyFor(await hashKeyForCache(bareKey));
  if (kv?.get) {
    try {
      const cached = readAuthLookupCache(
        await kv.get(cacheKey, { type: "json" }),
        CACHE_POLICY,
      );
      if (cached) {
        const checked = await checkCachedApiKey(env, cached);
        if (checked) return checked;
      }
    } catch {
      // KV read failure is non-fatal -- fall through to the live lookup.
    }
  }

  const payload = await lookupViaDataApi(env, bareKey);
  // Only a verifier's definitive answer is cached: a rejection for 30 s, a
  // managed positive for 30 min. A failure to answer is never one.
  if (
    kv?.put &&
    !payload.failure &&
    (!payload.found || payload.managed === true)
  ) {
    try {
      const entry = authLookupCacheWrite(payload, CACHE_POLICY);
      await kv.put(cacheKey, entry.value, {
        expirationTtl: entry.expirationTtl,
      });
    } catch {
      // KV write failure is non-fatal.
    }
  }
  return payload;
}

/** The closed set of reasons a presented key is refused (see the header). */
export type ApiKeyRefusalCode =
  | "invalid_key"
  | "key_revoked"
  | "key_verifier_unavailable"
  | "key_verifier_unconfigured";

export type ApiKeyValidationResult =
  | {
      ok: true;
      tier: unknown;
      accountId: unknown;
      planeAccountId?: string;
    }
  | { ok: false; code: ApiKeyRefusalCode };

/** What each refusal tells the caller. One sentence per code, so every surface
 * that refuses a key -- REST, MCP, the fullnode gate -- says the same thing. */
export const API_KEY_REFUSAL_MESSAGES: Readonly<
  Record<ApiKeyRefusalCode, string>
> = Object.freeze({
  invalid_key:
    "This API key is not valid: it is unknown, malformed or does not match. Mint a key at https://metagraph.sh/settings.",
  key_revoked: "This API key has been revoked.",
  key_verifier_unavailable:
    "This API key could not be verified right now, so it was not accepted. Retry shortly.",
  key_verifier_unconfigured:
    "This deployment has no verifier for this API key's form, so it was not accepted.",
});

/** The RFC 6750 challenge and the refusal code, as response headers. */
export function apiKeyChallengeHeaders(
  code: ApiKeyRefusalCode,
): Record<string, string> {
  return {
    "www-authenticate": `Bearer error="invalid_token", error_description="${API_KEY_REFUSAL_MESSAGES[code]}"`,
    "x-api-key-refusal": code,
  };
}

/** Whether an Authorization value presents an `mg_` API key at all. Only such
 * a value is this module's to verify: a session token, an OAuth bearer or no
 * header is somebody else's. */
export function presentsApiKey(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value.startsWith("Bearer mg_") || value.startsWith("mg_"))
  );
}

function bareKeyFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const bare = value.startsWith("Bearer ") ? value.slice(7) : value;
  if (!bare.startsWith("mg_") || bare.length < MIN_BARE_KEY_LENGTH) return null;
  return bare;
}

/** A key of the application's own store, verified against it. */
async function validateAccountApiKey(
  env: Env,
  key: NonNullable<ReturnType<typeof parseAccountApiKey>>,
): Promise<ApiKeyValidationResult> {
  let store: ReturnType<typeof selectedAccountStateStore>;
  try {
    store = selectedAccountStateStore(env);
  } catch {
    // A store that is present but incomplete is no verifier either.
    return { ok: false, code: "key_verifier_unconfigured" };
  }
  if (!store) return { ok: false, code: "key_verifier_unconfigured" };
  try {
    const verdict = await store.keys.authenticate(key);
    if (verdict.status === "revoked") return { ok: false, code: "key_revoked" };
    if (verdict.status !== "valid") return { ok: false, code: "invalid_key" };
    return {
      ok: true,
      tier: verdict.tier,
      accountId: String(verdict.accountId),
    };
  } catch {
    return { ok: false, code: "key_verifier_unavailable" };
  }
}

/** Validates a caller-supplied key end to end. Returns { ok: true, tier,
 * accountId } -- with planeAccountId for a key the identity plane owns,
 * checked here because a limiter key is built from it -- or { ok: false,
 * code } from the closed refusal set. Never throws on attacker-controlled
 * input. */
export async function validateApiKey(
  env: Env,
  rawKey: unknown,
): Promise<ApiKeyValidationResult> {
  const bareKey = bareKeyFrom(rawKey);
  if (!bareKey) return { ok: false, code: "invalid_key" };
  const accountKey = parseAccountApiKey(bareKey);
  if (accountKey) return validateAccountApiKey(env, accountKey);
  const record = await lookupApiKey(env, bareKey);
  if (!record.found) {
    return {
      ok: false,
      code:
        record.failure === "unavailable"
          ? "key_verifier_unavailable"
          : record.failure === "unconfigured"
            ? "key_verifier_unconfigured"
            : record.code === "DISABLED"
              ? "key_revoked"
              : "invalid_key",
    };
  }
  return {
    ok: true,
    tier: record.tier,
    accountId: record.accountId,
    ...(isPlaneAccountId(record.planeAccountId)
      ? { planeAccountId: record.planeAccountId }
      : {}),
  };
}

// One verdict per request. The router verifies a presented key before it
// dispatches (workers/api.ts) and a family's limiter asks again for the
// identity; the second ask reuses the first answer instead of a second
// database round trip. A WeakMap cannot be cleared, so the reset replaces it.
let requestVerdicts = new WeakMap<
  Request,
  { authorization: string; verdict: Promise<ApiKeyValidationResult> }
>();
registerModuleStateReset("src/api-key-validation.ts", () => {
  requestVerdicts = new WeakMap();
});

/** validateApiKey for the key a request's Authorization header presents,
 * answered once per request. */
export function validateRequestApiKey(
  request: Request,
  env: Env,
): Promise<ApiKeyValidationResult> {
  const authorization = request.headers.get("authorization") ?? "";
  const known = requestVerdicts.get(request);
  if (known && known.authorization === authorization) return known.verdict;
  const verdict = validateApiKey(env, authorization);
  requestVerdicts.set(request, { authorization, verdict });
  return verdict;
}
