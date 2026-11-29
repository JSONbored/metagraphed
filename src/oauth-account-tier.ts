// The tier behind an OAuth-authenticated caller (#11562).
//
// ## THE BUG THIS CLOSES
//
// `applyTieredRateLimit` resolved a tier from ONE thing: a valid `mg_...` key
// (workers/tiered-rate-limit.ts). An OAuth 2.1 access token our own provider
// issued is not an `mg_` key, so a caller who completed the entire GitHub
// authorization flow fell through to `anonymous` -- rate-limited, quota'd and
// priced exactly like a caller who sent nothing.
//
// Measured before the fix: over 60 days the `github:` distinct_id namespace
// carried 460 `$mcp_tool_call` events across 5 identities, EVERY ONE at tier
// `anonymous`. Five people authenticated and the access model did not notice.
// `api_keys` was empty at the same time, so the only path that could grant a
// tier had never been walked -- the whole ladder in src/api-tiers.ts had never
// had a single row of input.
//
// ## WHY A LOOKUP AND NOT A CLAIM IN THE GRANT
//
// The tier is already known at authorization time: the account upsert returns
// it (workers/data-api.ts) and src/github-oauth.ts then drops it on the floor.
// Carrying it in `props` instead would be free at request time -- and wrong.
// `props` is minted once by completeAuthorization and stored WITH the grant, so
// a tier baked into it does not move until the user re-consents. The first
// thing that will ever change a tier is a subscription upgrade, and a customer
// who has just paid must not have to log out to be served.
//
// src/api-tiers.ts already states the property being preserved here, for keys:
// the tier is read from the lookup on every request, so a server-side change
// takes effect without re-issuing the credential, bounded by the cache TTL.
//
// ## WHY THE TTL IS SHORTER THAN THE KEY CACHE'S
//
// api-key-validation.ts caches a valid key for 30 minutes to keep
// `verifyKey()` call volume down. Its separate account blocklist does not
// invalidate an individual key's cached verification. This tier cache uses
// five minutes so subscription changes can be observed sooner. KV remains
// eventually consistent; these TTLs bound local reuse, not global visibility.

import type { AccountKind } from "./account-kind.ts";
import { API_KEY_LOOKUP_TOKEN_HEADER } from "./api-key-validation.ts";
import { appKv } from "./app-kv.ts";
import { recordOrNull } from "./read-store.ts";
import {
  authLookupCacheWrite,
  readAuthLookupCache,
} from "./auth-lookup-cache.ts";

/** How long a resolved tier can be reused locally -- see the header for why
 * it is not the key cache's 30 minutes. */
export const OAUTH_ACCOUNT_TIER_KV_TTL = 300; // 5 min
/** How long "no such account" is cached. Short, so an account that appears
 * (or a lookup that failed transiently) is not denied for a full TTL. */
export const OAUTH_ACCOUNT_TIER_NEGATIVE_KV_TTL = 30;

const CACHE_POLICY = {
  positiveTtlSeconds: OAUTH_ACCOUNT_TIER_KV_TTL,
  negativeTtlSeconds: OAUTH_ACCOUNT_TIER_NEGATIVE_KV_TTL,
};

export interface OAuthAccountTierRecord {
  found: boolean;
  tier?: unknown;
}

/** Only an explicit upstream rejection establishes that the account is gone.
 * Older negative cache entries and lookup failures remain retryable. */
export interface OAuthAccountTierResolution extends OAuthAccountTierRecord {
  accountMissing?: true;
}

// Wallet sign-in (src/wallet-oauth.ts) mints grants for `rpc_accounts` ids,
// which share a numeric range with `github_accounts` ids (src/account-kind.ts),
// so the kind is part of both the cache key and the route. A GitHub account
// keeps the key it always had: every tier cached before wallets could sign in
// is still read, and none is read as a wallet's.
function cacheKeyFor(accountId: number, kind: AccountKind): string {
  return kind === "github"
    ? `oauth-account-tier:v2:${accountId}`
    : `oauth-account-tier:v2:${kind}:${accountId}`;
}

const TIER_ROUTES: Record<AccountKind, string> = {
  github: "https://api.metagraph.sh/api/v1/internal/accounts/github/tier",
  rpc: "https://api.metagraph.sh/api/v1/internal/accounts/rpc/tier",
};

/**
 * Normalise whatever `executionCtx.props.accountId` happens to hold.
 *
 * The OAuth provider stores props as JSON, so an id that went in as a number
 * can come back as a string -- and a grant minted by an older build may carry
 * neither. Everything that is not a positive safe integer resolves to null, which
 * the caller treats as "anonymous", never as a permissive default. This is the
 * same direction applyTieredRateLimit already takes for an unrecognised tier
 * and `tierClears` takes for an unknown one: an id we cannot read is not
 * evidence of entitlement.
 */
export function oauthAccountIdFrom(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  // Number("9007199254740991.1") rounds to an integer. Validate the string
  // representation before conversion so a fractional ID cannot name one.
  if (typeof value === "string" && !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// Calls the data-api Worker's internal tier route over the service binding --
// the same gate and transport handleGithubAccountUpsert already uses, because
// the caller is the same Worker holding the same secret. Never throws: an
// upstream failure is `found: false`, which falls back to the anonymous
// ceiling rather than 500-ing a request that was otherwise fine.
async function lookupViaDataApi(
  env: Env,
  accountId: number,
  kind: AccountKind,
): Promise<OAuthAccountTierResolution> {
  if (!env?.DATA_API?.fetch || !env?.API_KEY_LOOKUP_INTERNAL_TOKEN) {
    return { found: false };
  }
  try {
    const upstream = await env.DATA_API.fetch(
      new Request(TIER_ROUTES[kind], {
        method: "POST",
        headers: {
          [API_KEY_LOOKUP_TOKEN_HEADER]: env.API_KEY_LOOKUP_INTERNAL_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ account_id: accountId }),
      }),
    );
    if (!upstream.ok) return { found: false };
    const record = recordOrNull(await upstream.json());
    // `found` mirrors the route's own answer rather than being inferred from
    // the presence of `tier`, so "account exists, tier is null" stays
    // distinguishable from "no such account".
    if (record?.found === true) {
      return { found: true, tier: record.tier ?? null };
    }
    return record?.found === false
      ? { found: false, accountMissing: true }
      : { found: false };
  } catch {
    return { found: false };
  }
}

/**
 * The current tier for an OAuth-authenticated account, KV-cache-fronted.
 *
 * Returns `{ found: false }` for an unreadable id, an unknown account, or an
 * upstream failure. KV failures fall through to the lookup or retain its
 * result, so cache availability does not itself decide authorization.
 */
export async function resolveOAuthAccountTier(
  env: Env,
  rawAccountId: unknown,
  kind: AccountKind = "github",
): Promise<OAuthAccountTierRecord> {
  const resolved = await resolveOAuthAccountTierWithStatus(
    env,
    rawAccountId,
    kind,
  );
  const record = { ...resolved };
  delete record.accountMissing;
  return record;
}

/** Resolve once, retaining an authoritative missing-account answer for MCP's
 * transport-level challenge. Failure and legacy cache records never imply it. */
export async function resolveOAuthAccountTierWithStatus(
  env: Env,
  rawAccountId: unknown,
  kind: AccountKind = "github",
): Promise<OAuthAccountTierResolution> {
  const accountId = oauthAccountIdFrom(rawAccountId);
  if (accountId === null) return { found: false };
  if (typeof env !== "object" || env === null) return { found: false };
  const kv = appKv(env);
  const cacheKey = cacheKeyFor(accountId, kind);
  if (kv?.get) {
    try {
      const cached = readAuthLookupCache(
        await kv.get(cacheKey, { type: "json" }),
        CACHE_POLICY,
      );
      if (cached) {
        if (cached.found) {
          const record: OAuthAccountTierResolution = { ...cached };
          delete record.accountMissing;
          return record;
        }
        return cached.accountMissing === true
          ? { found: false, accountMissing: true }
          : { found: false };
      }
    } catch {
      // KV read failure is non-fatal -- fall through to the live lookup.
    }
  }

  const payload = await lookupViaDataApi(env, accountId, kind);
  if (kv?.put) {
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
