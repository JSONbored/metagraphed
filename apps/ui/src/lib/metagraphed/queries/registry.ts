/** Endpoints, providers, schemas, gaps and agent resources. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import { isSchemaDrift, normalizeDriftStatus } from "../schema-drift";
import type {
  AgentResource,
  AgentResources,
  Endpoint,
  EndpointIncident,
  Gap,
  HealthState,
  Provider,
  ProviderEndpointSummary,
  RpcPool,
  SchemaInfo,
} from "../types";
import { normalizeEndpoint } from "./surfaces";
import {
  STALE_SHORT,
  STALE_MED,
  STALE_LONG,
  metagraphedQueryKey as k,
  fetchList,
  isRecord,
  firstString,
  firstFiniteNumber,
  pickStr,
  asString,
  statusToHealth,
  finiteNumber,
  stringArrayFromUnknown,
} from "./shared";

function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment);
}

function isHealthState(v: unknown): v is HealthState {
  return v === "ok" || v === "warn" || v === "down" || v === "unknown";
}

function normalizeIncident(raw: unknown): EndpointIncident {
  if (!raw || typeof raw !== "object") return raw as EndpointIncident;
  const i = raw as Record<string, unknown>;
  // API uses lifecycle state="active|resolved" and a separate
  // status="failed|degraded|ok". Some responses already use the frontend
  // contract state="ok|warn|down|unknown", so preserve those health states.
  const sev = i.severity as string | undefined;
  const sevHealth: HealthState | undefined =
    sev === "critical" ? "down" : sev === "warning" ? "warn" : undefined;
  const stateHealth =
    statusToHealth(i.status) ??
    sevHealth ??
    (isHealthState(i.state) ? i.state : undefined) ??
    "unknown";
  const ended = i.state === "resolved" || i.resolved_at;
  const netuidRaw = i.netuid;
  const netuid =
    typeof netuidRaw === "number" && Number.isInteger(netuidRaw)
      ? netuidRaw
      : typeof netuidRaw === "string" && /^\d+$/.test(netuidRaw)
        ? Number(netuidRaw)
        : undefined;
  return {
    ...(i as object),
    id: asString(i.id) ?? "",
    endpoint_id: asString(i.endpoint_id),
    netuid,
    state: stateHealth,
    message: asString(i.message) ?? asString(i.reason),
    started_at: asString(i.started_at) ?? asString(i.detected_at) ?? asString(i.observed_at),
    ended_at:
      asString(i.ended_at) ?? asString(i.resolved_at) ?? (ended ? asString(i.last_checked) : null),
  } as EndpointIncident;
}

/**
 * The /api/v1/endpoints response's own `summary` block (#11623).
 *
 * `fetchList` returns the ROWS and drops everything beside them, so the fleet
 * counters — `endpoint_count`, `monitored_count`, `by_status` — are not
 * reachable from `endpointsQuery`. Counting them off a page of rows would be
 * wrong twice over: the endpoint caps `limit` at 1,000 against a 3,391-row
 * fleet, and the directory sends its facets to the server, so the rows in hand
 * are a filtered slice by design. One cheap request for the real numbers.
 */
export const endpointsSummaryQuery = () =>
  queryOptions({
    queryKey: k("endpoints-summary"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/endpoints", {
        params: { limit: 1 },
        signal,
      });
      const data = isRecord(res.data) ? res.data : {};
      const summary = isRecord(data.summary) ? data.summary : {};
      return {
        ...res,
        data: {
          endpoint_count: firstFiniteNumber(summary.endpoint_count) ?? 0,
          monitored_count: firstFiniteNumber(summary.monitored_count) ?? 0,
          by_status: isRecord(summary.by_status)
            ? (summary.by_status as Record<string, number>)
            : {},
          observed_at: firstString(data.operational_observed_at) ?? firstString(data.generated_at),
        },
      };
    },
    staleTime: STALE_MED,
  });

// Pool rows are { id, kind, endpoint_count, eligible_count, best_endpoint_id,
// endpoints[] }; the pools table reads name/members_count/proxy_enabled/
// archive_capable. Derive those from the real fields (region is not modelled,
// stays "—"). archive_capable = any member endpoint supports archive; a pool is
// proxy-eligible when it has eligible endpoints.
function normalizePool(raw: unknown): RpcPool {
  if (!raw || typeof raw !== "object") return raw as RpcPool;
  const p = raw as Record<string, unknown>;
  const endpoints = Array.isArray(p.endpoints) ? p.endpoints.filter(isRecord) : [];
  return {
    ...(p as object),
    id: asString(p.id) ?? "",
    name: asString(p.name) ?? asString(p.id) ?? asString(p.kind),
    members_count: (p.members_count as number) ?? (p.endpoint_count as number) ?? endpoints.length,
    proxy_enabled:
      (p.proxy_enabled as boolean) ??
      (typeof p.eligible_count === "number" && (p.eligible_count as number) > 0),
    archive_capable:
      (p.archive_capable as boolean) ?? endpoints.some((e) => e.archive_support === true),
  } as RpcPool;
}

export const rpcPoolsQuery = () =>
  queryOptions({
    queryKey: k("rpc-pools"),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>("/api/v1/rpc/pools", "pools", undefined, signal);
      return { ...res, data: res.data.map(normalizePool) } as ApiResult<RpcPool[]>;
    },
    staleTime: STALE_MED,
  });

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const AGENT_RESOURCE_KINDS = new Set(["agent", "skill", "index", "contract", "api", "data"]);

function normalizeAgentResource(raw: unknown, index: number): AgentResource | undefined {
  const r = recordValue(raw);
  const id = stringValue(r.id, `resource-${index}`);
  const title = stringValue(r.title);
  const url = stringValue(r.url);
  if (!title || !url) return undefined;

  const kind = stringValue(r.kind);
  const install = stringValue(r.install);
  return {
    id,
    kind: AGENT_RESOURCE_KINDS.has(kind) ? kind : "api",
    title,
    url,
    ...(install ? { install } : {}),
  };
}

export function normalizeAgentResources(raw: unknown): AgentResources {
  const d = recordValue(raw);
  const copyableAgent = recordValue(d.copyable_agent);
  const mcp = recordValue(d.mcp);
  const summary = recordValue(d.summary);
  const coreEndpoint = stringValue(mcp.core_endpoint);
  const recommendedEndpoint = stringValue(mcp.recommended_endpoint);
  const tools = Array.isArray(mcp.tools)
    ? mcp.tools
        .map((tool) => {
          const t = recordValue(tool);
          return { name: stringValue(t.name), title: stringValue(t.title) || undefined };
        })
        .filter((tool) => tool.name)
    : [];
  const resources = Array.isArray(d.resources)
    ? d.resources.flatMap((resource, index) => {
        const normalized = normalizeAgentResource(resource, index);
        return normalized ? [normalized] : [];
      })
    : [];

  return {
    generated_at: stringValue(d.generated_at) || null,
    published_at: stringValue(d.published_at) || null,
    copyable_agent: {
      title: stringValue(copyableAgent.title),
      description: stringValue(copyableAgent.description),
      url: stringValue(copyableAgent.url),
    },
    mcp: {
      ...(coreEndpoint ? { core_endpoint: coreEndpoint } : {}),
      endpoint: stringValue(mcp.endpoint),
      install: stringValue(mcp.install),
      ...(recommendedEndpoint ? { recommended_endpoint: recommendedEndpoint } : {}),
      server_card: stringValue(mcp.server_card),
      transport: stringValue(mcp.transport, "MCP"),
      tools,
    },
    summary: {
      callable_service_count: finiteNumber(summary.callable_service_count),
      subnet_count: finiteNumber(summary.subnet_count),
    },
    resources,
  };
}

// /api/v1/agent-resources — the machine-readable index of every AI surface
// (MCP, agent.md, llms.txt, openapi, catalog, datasets, …). Single object.
export const agentResourcesQuery = () =>
  queryOptions({
    queryKey: k("agent-resources"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/agent-resources", { signal });
      return { ...res, data: normalizeAgentResources(res.data) } as ApiResult<AgentResources>;
    },
    staleTime: STALE_MED,
  });

export const endpointIncidentsQuery = () =>
  queryOptions({
    queryKey: k("endpoint-incidents"),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>(
        "/api/v1/endpoint-incidents",
        "incidents",
        undefined,
        signal,
      );
      return { ...res, data: res.data.map(normalizeIncident) } as ApiResult<EndpointIncident[]>;
    },
    staleTime: STALE_SHORT,
  });

function normalizeProviderListItem(raw: unknown): Provider {
  const r = (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}) as Record<
    string,
    unknown
  >;
  const slug = pickStr(r.slug, r.id) ?? "";
  const website = pickStr(r.website_url, r.website, r.homepage);
  const docs = pickStr(r.docs_url, r.docs);
  const repo = pickStr(r.github_url, r.repo, r.repository);
  return {
    ...r,
    slug,
    name: pickStr(r.name) ?? slug,
    kind: pickStr(r.kind),
    authority: pickStr(r.authority),
    homepage: website,
    website,
    docs,
    repo,
    // Curated/backfilled provider logo → BrandIcon's iconUrl (mirrors subnets).
    icon_url: (r.icon_url as Provider["icon_url"]) ?? (r.logo_url as string),
    notes: pickStr(r.notes, r.public_notes),
    // API returns snake_case singular (endpoint_count / surface_count / subnet_count).
    // Normalize to the plural _count fields used by all consumers.
    endpoints_count:
      (r.endpoint_count as number | undefined) ?? (r.endpoints_count as number | undefined),
    surfaces_count:
      (r.surface_count as number | undefined) ?? (r.surfaces_count as number | undefined),
    subnet_count: r.subnet_count as number | undefined,
  } as Provider;
}

export const providersQuery = () =>
  queryOptions({
    queryKey: k("providers"),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>("/api/v1/providers", "providers", undefined, signal);
      return { ...res, data: res.data.map(normalizeProviderListItem) } as ApiResult<Provider[]>;
    },
    staleTime: STALE_MED,
  });

/**
 * Per-provider tally of surfaces / endpoints / subnets, keyed by provider slug.
 * These counts ride along on each /api/v1/providers list row
 * (endpoint_count / surface_count / subnet_count, normalized to the *_count
 * fields by `normalizeProviderListItem`), so consumers derive this map from the
 * providers query itself rather than re-fetching the surfaces + endpoints
 * collections.
 */
export type ProviderCounts = {
  surfaces: number;
  endpoints: number;
  subnets: number;
};

export function normalizeProvider(raw: unknown, slug: string): Provider {
  const root = (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}) as Record<
    string,
    unknown
  >;
  const inner = (root.provider as Record<string, unknown> | undefined) ?? root;
  const summary = (root.endpoint_summary as Record<string, unknown> | undefined) ?? undefined;
  const website = pickStr(inner.website_url, inner.homepage, inner.website);
  const docs = pickStr(inner.docs_url, inner.docs);
  const repo = pickStr(inner.github_url, inner.repo, inner.repository);
  return {
    // Spread raw fields FIRST so the normalized/computed fields below win on
    // collision (mirrors normalizeProviderListItem). Spreading `...inner` last
    // let raw nulls (e.g. name: null) clobber the slug fallback → blank names.
    ...inner,
    slug: (inner.id as string) ?? (inner.slug as string) ?? slug,
    name: pickStr(inner.name) ?? slug,
    kind: pickStr(inner.kind),
    authority: pickStr(inner.authority),
    homepage: website,
    website,
    docs,
    repo,
    notes: pickStr(inner.notes),
    endpoint_summary: summary as ProviderEndpointSummary | undefined,
    // Normalize singular API field names (endpoint_count / surface_count) to
    // plural _count fields so all consumers use the same key regardless of
    // whether the data came from the list or detail endpoint.
    endpoints_count:
      (inner.endpoint_count as number | undefined) ??
      (summary?.endpoint_count as number | undefined),
    surfaces_count:
      (inner.surface_count as number | undefined) ?? (inner.surfaces_count as number | undefined),
    generated_at: pickStr(root.generated_at as string, inner.generated_at as string),
    icon_url: (inner.icon_url as Provider["icon_url"]) ?? (inner.logo_url as string),
  } as Provider;
}

export const providerQuery = (slug: string) =>
  queryOptions({
    queryKey: k("provider", slug),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/providers/${encodePathSegment(slug)}`, {
        signal,
      });
      return {
        data: normalizeProvider(res.data, slug),
        meta: res.meta,
        url: res.url,
      } as ApiResult<Provider>;
    },
    staleTime: STALE_MED,
  });

export const providerEndpointsQuery = (slug: string) =>
  queryOptions({
    queryKey: k("provider-endpoints", slug),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>(
        `/api/v1/providers/${encodePathSegment(slug)}/endpoints`,
        "endpoints",
        undefined,
        signal,
      );
      return { ...res, data: res.data.map(normalizeEndpoint) } as ApiResult<Endpoint[]>;
    },
    staleTime: STALE_MED,
  });

const GAP_SEVERITY_MAP = {
  critical: "high",
  warning: "medium",
  info: "low",
} satisfies Record<string, Gap["severity"]>;

function gapSeverityFromUnknown(value: unknown, fallback: Gap["severity"]): Gap["severity"] {
  if (typeof value !== "string") return fallback;
  return Object.hasOwn(GAP_SEVERITY_MAP, value)
    ? GAP_SEVERITY_MAP[value as keyof typeof GAP_SEVERITY_MAP]
    : fallback;
}

export function normalizeGap(raw: unknown): Gap {
  const r = (raw ?? {}) as Record<string, unknown>;
  const g = (r.gaps as Record<string, unknown> | undefined) ?? {};
  const missing = stringArrayFromUnknown(g.missing_kinds);
  const notes = stringArrayFromUnknown(g.gap_notes);
  const netuid = r.netuid as number | undefined;
  const name = (r.name as string) ?? (netuid != null ? `SN${netuid}` : "subnet");
  const core = missing.filter((kind) => kind === "openapi" || kind === "subnet-api").length;
  const severityFallback: Gap["severity"] =
    core >= 1 && missing.length >= 3 ? "high" : missing.length >= 2 ? "medium" : "low";
  const severity = gapSeverityFromUnknown(r.gap_severity, severityFallback);
  return {
    id: (r.slug as string) ?? `gap-${netuid}`,
    netuid,
    category: (r.curation_level as string) ?? (r.coverage_level as string),
    severity,
    gap_priority: typeof r.gap_priority === "number" ? r.gap_priority : undefined,
    title: `${name} — ${missing.length} missing surface${missing.length === 1 ? "" : "s"}`,
    description: missing.length ? `Missing: ${missing.join(", ")}` : undefined,
    suggested_action: notes[0],
    // Preserve the raw arrays so consumers (e.g. the missing-kinds glance) can
    // bind to the real per-row missing kinds instead of parsing the description.
    missing_kinds: missing,
    gap_notes: notes,
  } as Gap;
}

export const gapsQuery = () =>
  queryOptions({
    queryKey: k("gaps"),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>("/api/v1/gaps", "gaps", undefined, signal);
      // Only surface subnets that actually have missing kinds.
      const rows = res.data.map(normalizeGap).filter((gap) => Boolean(gap.description));
      return { ...res, data: rows } as ApiResult<Gap[]>;
    },
    staleTime: STALE_LONG,
  });

function normalizeSchema(raw: unknown): SchemaInfo {
  if (!raw || typeof raw !== "object") return raw as SchemaInfo;
  const s = raw as Record<string, unknown>;
  const snap = (s.snapshot as Record<string, unknown> | undefined) ?? {};
  const drift = normalizeDriftStatus(s.drift_status) ?? normalizeDriftStatus(snap.drift_status);
  return {
    ...(s as object),
    id:
      (s.id as string) ??
      (s.surface_id as string) ??
      `${(s.netuid as number) ?? "?"}-${(s.path as string) ?? (s.url as string) ?? "schema"}`,
    name: (snap.title as string) ?? (s.name as string) ?? (s.surface_id as string),
    url: (s.schema_url as string) ?? (s.url as string) ?? (s.surface_url as string),
    netuid: (s.netuid as number) ?? (snap.netuid as number),
    surface_id: (s.surface_id as string) ?? (snap.surface_id as string),
    drift_status: drift,
    // A "new" schema has no previous published version to diff against, so it is
    // a baseline, not drift — counting it as drift made every fresh snapshot read
    // as "drifting". It surfaces as its own state (drift_status === "new").
    drift: isSchemaDrift(drift),
    artifact_path: s.path as string | undefined,
    hash: typeof s.hash === "string" ? s.hash : undefined,
    previous_hash: typeof s.previous_hash === "string" ? s.previous_hash : undefined,
    status: s.status as string | undefined,
    updated_at:
      (s.observed_at as string) ??
      (snap.observed_at as string) ??
      (s.generated_at as string) ??
      (snap.generated_at as string),
  } as SchemaInfo;
}

export const schemasQuery = () =>
  queryOptions({
    queryKey: k("schemas"),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>("/api/v1/schemas", "schemas", undefined, signal);
      return { ...res, data: res.data.map(normalizeSchema) } as ApiResult<SchemaInfo[]>;
    },
    staleTime: STALE_MED,
  });
