// #358: live "verify-now" for a single CATALOGUED surface, shared by the
// /api/v1/surfaces/{surface_id}/verify worker endpoint and the verify_integration
// MCP tool. The surface always comes from the curated operational-surfaces
// catalog (never a user-supplied URL), so this adds no new SSRF surface — it
// re-probes the exact URLs the 15-minute health cron already probes, just on
// demand. The worker layer adds the rate limiter + a 60s per-surface cache so
// repeated calls can't fan out into real outbound probes.
import { asJsonObject } from "../schemas-src/json-request.ts";

import { registerModuleStateReset } from "./module-state-registry.ts";
import { probeSurface, type ProbeSurface } from "./health-probe-core.ts";
import { resolveSurfaceAlias } from "./surface-aliases.ts";
import { SurfaceVerifyArtifactSchema } from "../schemas-src/routes/ai-native.ts";

type Row = Record<string, unknown>;
type Prober = (
  surface: ProbeSurface,
  options?: Record<string, unknown>,
) => Promise<Row>;

// Surface ids look like "7:subnet-api:x" or "nodies-finney-rpc"; stable
// surface keys look like "srf-4d92fe6304cbb843". Both are catalog-resolved
// identifiers, never URLs.
export const SURFACE_ID_PATTERN = /^[a-z0-9][a-z0-9:._-]*$/i;

export function findSurface(
  surfaces: Row[] | null | undefined,
  surfaceId: unknown,
  aliasArtifact: Row | null = null,
): Row | null {
  if (!Array.isArray(surfaces) || typeof surfaceId !== "string") return null;
  const direct =
    surfaces.find(
      (surface) =>
        surface?.surface_id === surfaceId || surface?.surface_key === surfaceId,
    ) || null;
  if (direct) return direct;

  const alias = resolveSurfaceAlias(aliasArtifact, surfaceId);
  if (!alias) return null;
  return (
    surfaces.find(
      (surface) =>
        surface?.surface_key === alias.surface_key ||
        surface?.surface_id === alias.current_id,
    ) || null
  );
}

/**
 * One surface of the PUBLIC registry (/metagraph/surfaces.json, behind GET
 * /api/v1/surfaces and `list_surfaces`), by the id or stable key a caller read
 * there.
 *
 * Separate from findSurface because the two artifacts name a surface
 * differently: the operational catalog's rows carry `surface_id` and
 * `surface_key`, the registry's carry `id` and `key`. Looking a registry row
 * up through findSurface matched nothing, so every catalogued docs, website or
 * repo surface was answered as an id that does not exist (2026-12-03:
 * `bittensor-networks-docs`, listed by /api/v1/surfaces, 404 on verify).
 */
export function findRegistrySurface(
  surfaces: unknown,
  surfaceId: unknown,
  aliasArtifact: Row | null = null,
): Row | null {
  if (!Array.isArray(surfaces) || typeof surfaceId !== "string") return null;
  const rows = (surfaces as unknown[]).filter(
    (row): row is Row => typeof row === "object" && row !== null,
  );
  const direct =
    rows.find((row) => row.id === surfaceId || row.key === surfaceId) ?? null;
  if (direct) return direct;
  const alias = resolveSurfaceAlias(aliasArtifact, surfaceId);
  if (!alias) return null;
  // Only a field the alias names can match: an alias without a stable key
  // must not match every row that has none either.
  const { surface_key: key, current_id: current } = alias;
  return (
    rows.find(
      (row) =>
        (key !== undefined && row.key === key) ||
        (current !== undefined && row.id === current),
    ) ?? null
  );
}

// Resolve the surface to verify for a subnet: its primary callable surface, else
// the first catalogued one (mirrors the agent-catalog's "primary" pick).
export function primarySurfaceForNetuid(
  surfaces: Row[] | null | undefined,
  netuid: unknown,
): Row | null {
  if (!Array.isArray(surfaces)) return null;
  const forNetuid = surfaces.filter((surface) => surface?.netuid === netuid);
  if (forNetuid.length === 0) return null;
  return (
    forNetuid.find(
      (surface) => (surface.probe as Row | undefined)?.enabled !== false,
    ) || forNetuid[0]
  );
}

/**
 * The served contract, minus the one field this function does not set.
 *
 * `from_cache` is stamped by verifySurfaceWithCache after the fact, so the
 * shape produced HERE is the artifact without it -- `.omit()` rather than a
 * second object literal, so this stays the same schema the route and
 * `verify_integration` serve rather than a fourth description of it.
 */
const VerifiedSurfaceSchema = SurfaceVerifyArtifactSchema.omit({
  from_cache: true,
});

// Probe one surface and shape the verify result. `prober` is injectable for
// tests (defaults to the real network probe).
export async function verifySurface(
  surface: Row,
  options: Record<string, unknown> = {},
  prober: Prober = probeSurface,
): Promise<Row> {
  // probeSurface reads `surface.id`; the catalog uses `surface_id` — bridge it.
  const probe = await prober(
    { ...surface, id: surface.surface_id } as ProbeSurface,
    options,
  );
  const callable =
    probe.status !== "failed" &&
    probe.classification !== "dead" &&
    probe.classification !== "unsafe";
  // Parsed, not hand-checked (#11040). `surface_key`, `netuid` and
  // `classification` are non-nullable in the served contract, so the `?? null`
  // these three used to carry could never render -- it travelled to the
  // response tripwire and came back as a 500 naming the ROUTE. Validating
  // against the schema that is actually served names the field instead, and
  // covers every field rather than the three I happened to notice.
  return VerifiedSurfaceSchema.parse({
    schema_version: 1,
    surface_id: surface.surface_id,
    surface_key: surface.surface_key,
    netuid: surface.netuid,
    kind: surface.kind,
    url: surface.url,
    provider: surface.provider ?? null,
    auth_required: Boolean(surface.auth_required),
    status: probe.status,
    classification: probe.classification,
    callable,
    latency_ms: typeof probe.latency_ms === "number" ? probe.latency_ms : null,
    status_code:
      typeof probe.status_code === "number" ? probe.status_code : null,
    error: probe.error ?? null,
    probed_at: probe.last_checked || probe.verified_at || null,
  });
}

export const VERIFY_CACHE_TTL_SECONDS = 60;

export function verifyCacheRequest(surface: Row): Request {
  const canonicalSurfaceId = surface.surface_key || surface.surface_id;
  return new Request(
    `https://verify.metagraph.sh/${encodeURIComponent(canonicalSurfaceId as string)}`,
  );
}

const verifyInFlight = new Map<string, Promise<Row>>();

// #8988: an in-flight-promise dedupe map is exactly the cross-file channel the
// registry exists to close -- under `isolate: false` a file that leaves a
// pending or rejected promise here hands it to the next file, which then sees
// a verification it never started. This went unregistered because
// validate-module-state-resets.ts could not see generically-typed collections.
registerModuleStateReset("src/surface-verify.ts", () => {
  verifyInFlight.clear();
});

function verifyInFlightKey(
  cacheKey: Request,
  probeOptions: Record<string, unknown> | undefined,
): string {
  return `${cacheKey.url}:${JSON.stringify(probeOptions ?? {})}`;
}

// Shared 60s Cache-API layer for REST verify and MCP verify_integration (#358).
export async function verifySurfaceWithCache(
  surface: Row,
  probeOptions: Record<string, unknown> = {},
  {
    cache = typeof caches === "undefined" ? null : (caches.default ?? null),
    waitUntil = null,
    prober,
  }: {
    cache?: Cache | null;
    waitUntil?: ((promise: Promise<unknown>) => void) | null;
    prober?: Prober;
  } = {},
): Promise<Row> {
  const cacheKey = cache ? verifyCacheRequest(surface) : null;
  const inFlightKey = cacheKey
    ? verifyInFlightKey(cacheKey, probeOptions)
    : null;
  if (cache && cacheKey) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      // A cache entry is spread STRAIGHT INTO the response, so a body that is
      // not an object would publish `from_cache` and nothing else.
      const cached = asJsonObject(await hit.json());
      if (cached) return { ...cached, from_cache: true };
    }
  }

  if (inFlightKey) {
    const pending = verifyInFlight.get(inFlightKey);
    if (pending) {
      return await pending;
    }
  }

  let put: Promise<void> | null = null;
  const verification = (async (): Promise<Row> => {
    const result = await verifySurface(surface, probeOptions, prober);
    if (cache && cacheKey) {
      const stored = new Response(JSON.stringify(result), {
        headers: {
          "content-type": "application/json",
          "cache-control": `public, s-maxage=${VERIFY_CACHE_TTL_SECONDS}`,
        },
      });
      put = cache.put(cacheKey, stored);
      if (typeof waitUntil === "function") {
        waitUntil(put);
      } else {
        await put;
      }
    }
    return { ...result, from_cache: false };
  })();

  if (inFlightKey) {
    verifyInFlight.set(inFlightKey, verification);
  }

  try {
    return await verification;
  } finally {
    if (inFlightKey && verifyInFlight.get(inFlightKey) === verification) {
      if (put && typeof waitUntil === "function") {
        (put as Promise<void>)
          .catch(() => {})
          .finally(() => {
            if (verifyInFlight.get(inFlightKey) === verification) {
              verifyInFlight.delete(inFlightKey);
            }
          });
      } else {
        verifyInFlight.delete(inFlightKey);
      }
    }
  }
}
