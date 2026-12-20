// Response envelope builders for the API Worker — the canonical success/data
// envelopes, the contract-version resolver, and the published-at lookup.
// Extracted from workers/api.ts (issue #510, de-monolith). Depends only on the
// http + storage leaf modules and the contract version; it calls nothing back
// into api.ts, so there is no import cycle.
import {
  ARTIFACT_BASE_PATH,
  CONTRACT_VERSION,
  PRIMARY_DOMAIN,
} from "../src/contract-constants.ts";

/**
 * The `service-desc` link every API response carries.
 *
 * Points at the RAW artifact, never `/api/v1/openapi.json`: that route wraps the spec
 * in the standard success envelope, so it has no top-level `openapi` key and every
 * OpenAPI tool pointed at it fails. Absolute, matching the linkset body and the `/`
 * header, since the API and the site are different origins.
 */
const SERVICE_DESC_LINK = `<https://${PRIMARY_DOMAIN}${ARTIFACT_BASE_PATH}/openapi.json>; rel="service-desc"; type="application/json"`;
import {
  apiHeaders,
  ifNoneMatchSatisfied,
  linkHeader,
  weakEtag,
} from "./http.ts";
import type { CacheProfile } from "./http.ts";
import { latestPointer } from "./storage.ts";

export function contractVersion(env: Env): string {
  return env.METAGRAPH_CONTRACT_VERSION || CONTRACT_VERSION;
}

// Contract versions are "YYYY-MM-DD.N": the ISO date sorts lexicographically,
// the revision N numerically. Returns <0 if a precedes b, 0 if equal, >0 after.
function compareContractVersions(a: string, b: string): number {
  const parse = (value: string): [string, number] => {
    const [date = "", rev = "0"] = String(value).split(".");
    return [date, Number.parseInt(rev, 10) || 0];
  };
  const [dateA, revA] = parse(a);
  const [dateB, revB] = parse(b);
  if (dateA !== dateB) return dateA < dateB ? -1 : 1;
  return revA - revB;
}

// A served artifact built under an OLDER contract than the live one may predate
// a schema change — the silent serve-time drift #1001 makes observable. Returns
// { built_under, live } when the artifact lags the live contract, else null.
export function contractStaleness(
  env: Env,
  builtUnderVersion: string | null | undefined,
): { built_under: string; live: string } | null {
  if (!builtUnderVersion) return null;
  const live = contractVersion(env);
  return compareContractVersions(builtUnderVersion, live) < 0
    ? { built_under: String(builtUnderVersion), live }
    : null;
}

// Published-at is read from the latest-pointer KV (warmed on publish), so this
// only touches KV on origin misses. Returns null when KV is unbound or the
// pointer predates published_at support.
export async function publishedAt(env: Env): Promise<string | null> {
  const pointer = await latestPointer(env);
  return pointer?.published_at || null;
}

// Success envelope for non-cacheable (mutation / dynamic) JSON responses.
export function dataResponse(
  env: Env,
  data: unknown,
  status = 200,
  extraMeta: Record<string, unknown> = {},
): Response {
  const headers = apiHeaders("short");
  headers.set("cache-control", "no-store");
  // THE HEADER, NOT JUST THE BODY. envelopeResponse sets both, and
  // `access-control-expose-headers` advertises x-metagraph-contract-version on
  // every response -- so a client told to read it found it absent on exactly
  // the routes built here (semantic search, the ask/RPC proxies, the webhook
  // subscription CRUD). Ten call sites shipped a contract they did not state.
  //
  // No ETag here, deliberately: these are no-store, and a validator for a
  // response nobody may cache validates nothing.
  headers.set("x-metagraph-contract-version", contractVersion(env));
  return new Response(
    JSON.stringify({
      ok: true,
      schema_version: 1,
      data,
      // No `error` key on success: the SuccessEnvelope schema is
      // additionalProperties:false, and envelopeResponse omits it too — keep the
      // two success builders structurally identical (the error envelope is a
      // separate shape produced by errorResponse).
      meta: { contract_version: contractVersion(env), ...extraMeta },
    }),
    { status, headers },
  );
}

interface EnvelopePayload {
  data: unknown;
  meta: Record<string, unknown> & {
    contract_version?: string;
    stale_contract?: { built_under: string };
  };
}

/**
 * A common continuation for keyset feeds and time windows. A query-only
 * reference resolves against the URL the client used, including any network
 * prefix. Preserve only declared filters and discard old paging arguments.
 */
async function continuationLink(
  request: Request,
  data: unknown,
): Promise<string | null> {
  if (!data || typeof data !== "object") return null;
  const { next_cursor: cursor, next_before: before } = data as Record<
    string,
    unknown
  >;
  // A row cursor can continue inside a block. Falling back to its height
  // would skip the remaining events when a page ends mid-block.
  const key = typeof cursor === "string" && cursor ? "cursor" : "before";
  const value = key === "cursor" ? cursor : before;
  if (typeof value !== "string" && typeof value !== "number") return null;
  // Directory startup shares this envelope but never needs the full router.
  const { routeQuerySchemasForPathname } = await import("../src/contracts.ts");
  const url = new URL(request.url);
  const schema = routeQuerySchemasForPathname(url.pathname);
  if (!schema || !Object.hasOwn(schema.plain.shape, key)) return null;
  const params = new URLSearchParams();
  for (const [name, filter] of url.searchParams) {
    if (
      !["cursor", "offset", "before"].includes(name) &&
      Object.hasOwn(schema.plain.shape, name)
    ) {
      params.append(name, filter);
    }
  }
  params.set(key, String(value));
  return linkHeader([{ uri: `?${params}`, rel: "next" }]);
}

// Cacheable success envelope with a weak ETag + 304 short-circuit; HEAD returns
// headers only. cacheProfile selects the cache-control max-age via apiHeaders.
export async function envelopeResponse(
  request: Request,
  payload: EnvelopePayload,
  cacheProfile: CacheProfile,
  extraHeaders: Record<string, string | null | undefined> = {},
): Promise<Response> {
  const body = JSON.stringify({
    ok: true,
    schema_version: 1,
    data: payload.data,
    meta: payload.meta,
  });
  const headers = apiHeaders(cacheProfile);
  const etag = await weakEtag(body);
  headers.set("etag", etag);
  headers.set(
    "x-metagraph-contract-version",
    payload.meta.contract_version || CONTRACT_VERSION,
  );
  // Serve-time drift signal (#1001): mirror meta.stale_contract on a header so
  // monitoring/CDN can alarm on a served artifact that lags the live contract.
  if (payload.meta.stale_contract?.built_under) {
    headers.set(
      "x-metagraph-stale-contract",
      payload.meta.stale_contract.built_under,
    );
  }
  // Caller-supplied headers (e.g. the pagination Link header), set before the
  // 304/HEAD short-circuit so every response carries them; null values skip.
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (value != null) {
      headers.set(key, value);
    }
  }
  // RFC 8288 pointer to the OpenAPI document, on EVERY API response.
  //
  // It was emitted only on `/`, so a consumer who started anywhere under /api/v1 — the
  // normal case — got no pointer to the spec at all. An external integrator reported
  // hand-probing routes and concluding no spec existed; it does, at this URL, and
  // nothing they touched said so.
  //
  // Appended rather than set: several routes already send a pagination `Link`, and
  // overwriting it would trade one discovery problem for a worse one. Multiple
  // comma-separated values are exactly what the header is specified to carry.
  const existingLink =
    headers.get("link") ?? (await continuationLink(request, payload.data));
  headers.set(
    "link",
    existingLink ? `${existingLink}, ${SERVICE_DESC_LINK}` : SERVICE_DESC_LINK,
  );
  if (ifNoneMatchSatisfied(request, etag)) {
    return new Response(null, {
      status: 304,
      headers,
    });
  }
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}

export async function metagraphMeta(
  env: Env,
  artifactPath: string,
  generatedAt: unknown,
  publishedAtPromise: Promise<string | null> | null = null,
) {
  return {
    artifact_path: artifactPath,
    cache: "short",
    contract_version: contractVersion(env),
    generated_at: generatedAt,
    published_at: await (publishedAtPromise ?? publishedAt(env)),
    source: "metagraph-snapshot",
  };
}
