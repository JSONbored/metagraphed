/** Reads across every subnet: the directory, revenue coverage and changes. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult, type QueryParams } from "../client";
import type {
  AgentCatalogSummary,
  AgentReadiness,
  AgentCatalogBlocker,
  Subnet,
  SubnetRevenue,
  SubnetRevenueArtifact,
  RevenueBasis,
  RevenueEmission,
  RevenueProvenance,
  RevenueSource,
  RevenueVerificationCheck,
  ChainRevenueCoverage,
  RevenueWindow,
  SubnetLifecycleEntry,
} from "../types";
import {
  STALE_MED,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  optionalNumber,
  booleanValue,
  fetchList,
  isRecord,
  stringArray,
  firstString,
  firstFiniteNumber,
  nonNegativeInteger,
  positiveInteger,
  timelineEntry,
  statusToHealth,
} from "./shared";

function normalizeAgentBlocker(raw: unknown): AgentCatalogBlocker | null {
  if (!isRecord(raw)) return null;
  return {
    code: coerceString(raw.code),
    field: coerceString(raw.field),
    message: coerceString(raw.message),
    next_action: coerceString(raw.next_action),
    severity: coerceString(raw.severity),
  };
}

function normalizeAgentReadiness(raw: unknown): AgentReadiness | undefined {
  if (!isRecord(raw)) return undefined;
  const blockers = Array.isArray(raw.blockers)
    ? raw.blockers.map(normalizeAgentBlocker).filter((b): b is AgentCatalogBlocker => b !== null)
    : undefined;
  return {
    status: coerceString(raw.status),
    blocker_level: coerceString(raw.blocker_level),
    blockers,
    missing_fields: stringArray(raw.missing_fields),
  };
}

// readiness_tier lives in two places by bucket: ready rows nest it under
// readiness.readiness_tier, blocked rows carry a flat readiness_tier.
function resolveReadinessTier(raw: Record<string, unknown>): string | undefined {
  const nested = isRecord(raw.readiness) ? coerceString(raw.readiness.readiness_tier) : undefined;
  return nested ?? coerceString(raw.readiness_tier);
}

function normalizeAgentCatalogReadiness(raw: unknown) {
  if (!isRecord(raw)) return undefined;
  const components = isRecord(raw.components)
    ? Object.fromEntries(
        Object.entries(raw.components).flatMap(([key, value]) =>
          typeof value === "boolean" ? [[key, value] as const] : [],
        ),
      )
    : undefined;
  return {
    score: optionalNumber(raw.score),
    readiness_tier: coerceString(raw.readiness_tier),
    components,
    readiness_verified: booleanValue(raw.readiness_verified),
  };
}

function normalizeAgentCatalogSummary(raw: unknown): AgentCatalogSummary | null {
  if (!isRecord(raw)) return null;
  const netuid = optionalNumber(raw.netuid);
  if (netuid == null) return null;
  return {
    netuid,
    name: coerceString(raw.name),
    slug: coerceString(raw.slug),
    subnet_type: coerceString(raw.subnet_type),
    integration_readiness: optionalNumber(raw.integration_readiness),
    completeness_score: optionalNumber(raw.completeness_score),
    readiness_tier: resolveReadinessTier(raw),
    service_count: optionalNumber(raw.service_count),
    callable_count: optionalNumber(raw.callable_count),
    service_kinds:
      Array.isArray(raw.service_kinds) &&
      raw.service_kinds.every((kind) => typeof kind === "string")
        ? raw.service_kinds
        : undefined,
    categories: stringArray(raw.categories),
    base_url: coerceString(raw.base_url),
    health: coerceString(raw.health),
    agent_readiness: normalizeAgentReadiness(raw.agent_readiness),
    readiness: normalizeAgentCatalogReadiness(raw.readiness),
  };
}

/** Per-netuid agent-catalog capability map (mirrors subnetHealthMapQuery). Walks
 * both the ready `subnets[]` and `blocked_subnets[]` arrays into one keyed map so
 * the subnets list can join service-kind / readiness onto rows. */
export const agentCatalogMapQuery = () =>
  queryOptions({
    queryKey: k("agent-catalog-map"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/agent-catalog", { signal });
      const d = res.data;
      if (
        !isRecord(d) ||
        !Array.isArray(d.subnets) ||
        (d.blocked_subnets !== undefined && !Array.isArray(d.blocked_subnets))
      ) {
        throw new Error("Subnet API specifications returned an invalid response.");
      }
      const map: Record<number, AgentCatalogSummary> = {};
      for (const key of ["subnets", "blocked_subnets"] as const) {
        const arr = Array.isArray(d[key]) ? (d[key] as unknown[]) : [];
        for (const row of arr) {
          const norm = normalizeAgentCatalogSummary(row);
          if (norm) map[norm.netuid] = norm;
        }
      }
      return { data: map, meta: res.meta, url: res.url };
    },
    staleTime: STALE_MED,
  });

export function normalizeSubnet(raw: unknown): Subnet {
  if (!raw || typeof raw !== "object") return raw as Subnet;
  const s = raw as Record<string, unknown>;
  // Dropped, not merely unread: `github_commits_weekly` is 52 weekly objects
  // per subnet and measured 74 KB of the 331 KB that /subnets inlines into
  // the document as SSR dehydration -- 22% of the page, for a field the app
  // stopped rendering when the subnet dossier's dev-activity panel went
  // (#11612). `github_languages` is another 7 KB with the same story. Same
  // reasoning as validatorsQuery's `subnets: false` (#11315): the fetch
  // happens during SSR and never crosses the user's wire, so the only cost
  // left is the copy the browser parses.
  const { github_commits_weekly: _weekly, github_languages: _languages, ...rest } = s;
  return {
    ...(rest as object),
    netuid: firstFiniteNumber(s.netuid) ?? (s.netuid as number),
    // `name` is the curated identity; fall back to the on-chain `native_name`
    // (a distinct field, not a legacy alias — both are emitted).
    name: firstString(s.name, s.native_name),
    type: firstString(s.subnet_type) as Subnet["type"] | undefined,
    // Output keys here (`participants`, `surfaces_count`, `candidates_count`)
    // are the aliases the UI reads; the API serves the canonical singulars.
    participants: firstFiniteNumber(s.participant_count),
    surfaces_count: firstFiniteNumber(s.surface_count),
    candidates_count: firstFiniteNumber(s.candidate_count),
    // chain `status` is "active" → "unknown" here; the real probe health is
    // joined from /api/v1/health in the table. Default to "unknown" (never
    // undefined) so the health filter matches unprobed rows.
    health: statusToHealth(s.health) ?? statusToHealth(s.status) ?? "unknown",
    // Output `icon_url` is sourced from the API's `logo_url` field.
    icon_url: firstString(s.icon_url, s.logo_url),
    // API key is website_url; the BrandIcon favicon fallback reads `website`.
    website: firstString(s.website_url),
    // API key is source_repo; the BrandIcon GitHub-avatar fallback reads `repo`
    // (CORS-clean + Worker-reachable — the most reliable icon source).
    repo: firstString(s.source_repo),
    updated_at: firstString(s.updated_at, s.last_checked, s.last_ok),
  } as Subnet;
}

/**
 * One-shot ceiling for "every active subnet" reads (#8248).
 *
 * /api/v1/subnets has no server-side sort and the registry is ~129 subnets, so
 * the page fetches the whole set once and works over it client-side. Shared so
 * the registry table and the crawlable index cannot drift onto two different
 * limits and disagree about what "every subnet" means.
 */
// Re-exported from its new home so every existing importer keeps working.
// Moved because server.ts needs it too and cannot import this module.
export { SUBNETS_ALL_LIMIT } from "../subnet-list-limit";

export const subnetsQuery = (params?: QueryParams) =>
  queryOptions({
    queryKey: k("subnets", params ?? {}),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>("/api/v1/subnets", "subnets", params, signal);
      return { ...res, data: res.data.map(normalizeSubnet) } as ApiResult<Subnet[]>;
    },
    staleTime: STALE_MED,
  });

/**
 * Registration and deregistration across every subnet (#10300).
 *
 * The network-wide sibling of `/subnets/{netuid}/lifecycle`, and it carries the
 * same `predates_capture` flag for the same reason: every subnet alive when the
 * lane first ran was registered before we were watching, so its row has no
 * block and saying so is the only honest rendering.
 */
export const chainSubnetLifecycleQuery = (limit = 30) =>
  queryOptions({
    queryKey: k("chain-subnet-lifecycle", limit),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/chain/subnet-lifecycle?limit=${limit}`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const entries = (Array.isArray(d.entries) ? d.entries : [])
        .map(normalizeSubnetLifecycleEntry)
        .filter((e): e is SubnetLifecycleEntry => e !== null);
      return {
        data: {
          entry_count: firstFiniteNumber(d.entry_count) ?? entries.length,
          subnet_count: firstFiniteNumber(d.subnet_count) ?? null,
          entries,
        },
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });

function normalizeSubnetLifecycleEntry(raw: unknown): SubnetLifecycleEntry | null {
  if (!isRecord(raw)) return null;
  const netuid = firstFiniteNumber(raw.netuid) ?? null;
  const event = firstString(raw.event);
  if (netuid === null || !event) return null;
  return {
    netuid,
    event,
    // NULLABLE ON PURPOSE. A transition older than capture has no block, and
    // coercing it to 0 would claim it happened at genesis.
    block_number: firstFiniteNumber(raw.block_number) ?? null,
    observed_at: firstString(raw.observed_at) ?? null,
    predates_capture: raw.predates_capture === true,
  };
}

const REVENUE_PROVENANCES = new Set<RevenueProvenance>([
  "chain-verified",
  "probe-derived",
  "operator-attested",
  "third-party-reported",
  "proxy-only",
  "none",
]);

function normalizeRevenueProvenance(value: unknown): RevenueProvenance | null {
  const provenance = coerceString(value);
  return provenance && REVENUE_PROVENANCES.has(provenance as RevenueProvenance)
    ? (provenance as RevenueProvenance)
    : null;
}

function normalizeRevenueBasis(raw: unknown): RevenueBasis | null {
  if (!isRecord(raw)) return null;
  return {
    tao: coerceFiniteNumber(raw.tao) ?? null,
    usd: coerceFiniteNumber(raw.usd) ?? null,
  };
}

function normalizeRevenueEmission(raw: unknown): RevenueEmission {
  const data = isRecord(raw) ? raw : {};
  const alternates = isRecord(data.alternates) ? data.alternates : {};
  return {
    basis: data.basis === "tao_total" ? "tao_total" : null,
    tao: coerceFiniteNumber(data.tao) ?? null,
    usd: coerceFiniteNumber(data.usd) ?? null,
    alternates: {
      alpha_out_priced: normalizeRevenueBasis(alternates.alpha_out_priced),
      owner_take: normalizeRevenueBasis(alternates.owner_take),
    },
  };
}

function normalizeRevenueSource(raw: unknown): RevenueSource | null {
  if (!isRecord(raw)) return null;
  const surfaceId = coerceString(raw.surface_id);
  if (!surfaceId) return null;
  const supersedes = Array.isArray(raw.supersedes)
    ? raw.supersedes.flatMap((value) => {
        const id = coerceString(value);
        return id ? [id] : [];
      })
    : undefined;
  const periodsObserved = nonNegativeInteger(raw.periods_observed);
  const periodsExpected = nonNegativeInteger(raw.periods_expected);
  return {
    surface_id: surfaceId,
    provenance: normalizeRevenueProvenance(raw.provenance),
    currency: coerceString(raw.currency) ?? null,
    grain: coerceString(raw.grain) ?? null,
    ...(supersedes ? { supersedes } : {}),
    amount_usd: coerceFiniteNumber(raw.amount_usd) ?? null,
    // Do not turn a malformed/missing flag into "excluded". The UI needs a
    // third state for unknown evidence, separate from a real false.
    contributes: booleanValue(raw.contributes) ?? null,
    excluded_reason: coerceString(raw.excluded_reason) ?? null,
    ...(periodsObserved != null ? { periods_observed: periodsObserved } : {}),
    ...(periodsExpected != null ? { periods_expected: periodsExpected } : {}),
    ...(coerceString(raw.response_hash) ? { response_hash: coerceString(raw.response_hash) } : {}),
    ...(coerceString(raw.observed_at) ? { observed_at: coerceString(raw.observed_at) } : {}),
  };
}

function normalizeRevenueVerificationCheck(raw: unknown): RevenueVerificationCheck | null {
  if (!isRecord(raw)) return null;
  const name = coerceString(raw.name);
  if (!name) return null;
  return {
    name,
    ok: booleanValue(raw.ok) ?? null,
    detail: coerceString(raw.detail) ?? null,
  };
}

function normalizeRevenueVerification(raw: unknown): SubnetRevenue["verification"] {
  const data = isRecord(raw) ? raw : {};
  return {
    verified: booleanValue(data.verified) ?? null,
    checks: Array.isArray(data.checks)
      ? data.checks.flatMap((check) => {
          const normalized = normalizeRevenueVerificationCheck(check);
          return normalized ? [normalized] : [];
        })
      : [],
  };
}

/**
 * Revenue data is evidence data: a null ratio means no readable revenue was
 * observed, not a zero. Normalize every nullable value at the boundary so a
 * card cannot accidentally coerce the normal absence case into a claim.
 */
export function normalizeSubnetRevenue(raw: unknown, fallbackNetuid: number): SubnetRevenue {
  const data = isRecord(raw) ? raw : {};
  const sources = Array.isArray(data.sources)
    ? data.sources.flatMap((source) => {
        const normalized = normalizeRevenueSource(source);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    netuid: nonNegativeInteger(data.netuid) ?? fallbackNetuid,
    window_days: positiveInteger(data.window_days),
    emission: normalizeRevenueEmission(data.emission),
    revenue_usd: coerceFiniteNumber(data.revenue_usd) ?? null,
    provenance: normalizeRevenueProvenance(data.provenance),
    searched_at: coerceString(data.searched_at) ?? null,
    coverage_ratio: coerceFiniteNumber(data.coverage_ratio) ?? null,
    subsidy_multiple: coerceFiniteNumber(data.subsidy_multiple) ?? null,
    sources,
    verification: normalizeRevenueVerification(data.verification),
  };
}

/** /api/v1/subnets/{netuid}/revenue's outer artifact. */
export function normalizeSubnetRevenueArtifact(
  raw: unknown,
  fallbackNetuid: number,
): SubnetRevenueArtifact {
  const data = isRecord(raw) ? raw : {};
  const netuid = nonNegativeInteger(data.netuid) ?? fallbackNetuid;
  return {
    schema_version: positiveInteger(data.schema_version) ?? 1,
    generated_at: coerceString(data.generated_at) ?? null,
    netuid,
    revenue: normalizeSubnetRevenue(data.revenue, netuid),
  };
}

/** /api/v1/chain/revenue-coverage's complete, intentionally non-sparse list. */
export function normalizeChainRevenueCoverage(raw: unknown): ChainRevenueCoverage {
  const data = isRecord(raw) ? raw : {};
  const subnets = Array.isArray(data.subnets)
    ? data.subnets.flatMap((subnet) => {
        if (!isRecord(subnet)) return [];
        const netuid = nonNegativeInteger(subnet.netuid);
        return netuid == null ? [] : [normalizeSubnetRevenue(subnet, netuid)];
      })
    : [];
  return {
    schema_version: positiveInteger(data.schema_version) ?? 1,
    generated_at: coerceString(data.generated_at) ?? null,
    window_days: positiveInteger(data.window_days),
    observed_count: nonNegativeInteger(data.observed_count),
    subnet_count: nonNegativeInteger(data.subnet_count),
    subnets,
  };
}

// #10447: one subnet's external revenue against the TAO the network emits to
// it. coverage_ratio and subsidy_multiple stay NULL when revenue is not
// observed — 127 of 129 subnets are in that state, and coercing null to 0 here
// would render every one of them as "0% covered", which is a false claim about
// each. An observed 0 is a different value and survives as a real 0.
export const subnetRevenueQuery = (netuid: number, window: RevenueWindow = "1d") =>
  queryOptions({
    queryKey: k("subnet-revenue", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/subnets/${netuid}/revenue`, {
        params: { window },
        signal,
      });
      return {
        data: normalizeSubnetRevenueArtifact(res.data, netuid),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetRevenueArtifact>;
    },
    staleTime: STALE_MED,
  });

// #10447: every subnet's coverage in one response. Subnets with no observed
// revenue are included with null ratios rather than dropped — omitting them
// would make the covered set look like the whole network.
export const chainRevenueCoverageQuery = (window: RevenueWindow = "1d") =>
  queryOptions({
    queryKey: k("chain-revenue-coverage", window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/chain/revenue-coverage`, {
        params: { window },
        signal,
      });
      return {
        data: normalizeChainRevenueCoverage(res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainRevenueCoverage>;
    },
    staleTime: STALE_MED,
  });

export interface SubnetChangeFilters {
  netuid?: number;
  kind?: string;
  from_block?: number;
  to_block?: number;
  since?: string;
  until?: string;
  cursor?: string;
}

/** One bounded page. A failed or partial read must not render as no activity. */
export const subnetChangesQuery = (filters: SubnetChangeFilters) =>
  queryOptions({
    queryKey: k("chain-subnet-changes", filters),
    queryFn: async ({ signal }) => {
      const params = new URLSearchParams({ limit: "20" });
      for (const [key, value] of Object.entries(filters)) {
        if (value !== undefined && value !== "") params.set(key, String(value));
      }
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/chain/subnet-changes?${params}`,
        { signal },
      );
      const d = res.data;
      if (
        !isRecord(d) ||
        !Array.isArray(d.entries) ||
        d.count !== d.entries.length ||
        typeof d.total !== "number" ||
        typeof d.observed_block !== "number" ||
        (d.next_cursor !== null && !coerceString(d.next_cursor))
      )
        throw new Error("Subnet activity is unavailable");
      const entries = d.entries.map((raw: unknown) => {
        const entry = timelineEntry(raw);
        const netuid = isRecord(raw) ? firstFiniteNumber(raw.netuid) : undefined;
        if (!entry || netuid === undefined) throw new Error("Incomplete subnet change");
        return { ...entry, netuid };
      });
      return {
        data: {
          observed_block: d.observed_block,
          complete_from: firstFiniteNumber(d.complete_from) ?? null,
          total: d.total,
          next_cursor: coerceString(d.next_cursor) ?? null,
          entries,
        },
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });
