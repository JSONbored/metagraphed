/** Registry surface and endpoint rows. */
import type { CurationLevel, Endpoint, HealthState, Surface } from "../types";
import { asString, statusToHealth } from "./shared";

/**
 * Fields the API sends on every endpoint row that this app reads NOWHERE
 * (#11326).
 *
 * `normalizeEndpoint` spreads the raw row, so anything the API adds survives
 * into the react-query cache and therefore into the SSR dehydration inlined in
 * the document. `/apis/endpoints` fetches the whole catalogue — **3,372 rows** —
 * which is why it is the heaviest page on the site at **4,948 KB uncompressed**
 * in production, nearly 4x /validators.
 *
 * Each name below was checked across the whole of apps/ui: zero references
 * outside queries.ts and types.ts, and none is declared on `Endpoint`. Fields
 * that ARE read somewhere — `source_urls`, `rate_limit_notes`,
 * `classification` — are deliberately absent from this list and still pass
 * through.
 *
 * This is dead data, not a per-query projection: there is no caller for whom
 * these are live, so unlike `validatorsQuery`'s `subnets` option this needs no
 * cache-key split. Re-check with a grep before adding to it.
 */
const UNREAD_ENDPOINT_FIELDS = [
  "monitoring_policy",
  "method_support",
  "method_tested",
  "score_reasons",
  "pool_eligibility_reasons",
] as const;

export function normalizeEndpoint(raw: unknown): Endpoint {
  if (!raw || typeof raw !== "object") return raw as Endpoint;
  const e = raw as Record<string, unknown>;
  const lean: Record<string, unknown> = { ...e };
  for (const field of UNREAD_ENDPOINT_FIELDS) delete lean[field];
  return {
    ...(lean as object),
    id: asString(e.id) ?? "",
    health: (e.health as HealthState) ?? statusToHealth(e.status) ?? "unknown",
    provider_slug: asString(e.provider_slug) ?? asString(e.provider) ?? asString(e.operator),
    archive:
      (e.archive as boolean | undefined) ??
      (e.archive_support as boolean | undefined) ??
      (e.archive_capable as boolean | undefined),
    last_probed_at:
      asString(e.last_probed_at) ?? asString(e.last_checked) ?? asString(e.observed_at),
  } as Endpoint;
}

export function normalizeSurface(raw: unknown): Surface {
  if (!raw || typeof raw !== "object") return raw as Surface;
  const s = raw as Record<string, unknown>;
  return {
    ...(s as object),
    // Per-surface payloads carry `authority` (official | registry-observed |
    // community | native-chain) — the real trust signal — but not curation_level.
    // Surface it as the chip level so surfaces don't all read "candidate-discovered".
    curation_level: (s.curation_level as CurationLevel) ?? (s.authority as CurationLevel),
    provider_slug: (s.provider_slug as string) ?? (s.provider as string),
  } as Surface;
}
