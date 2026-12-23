/** Probe-derived health, freshness, registry coverage and incidents. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import { isUsableTimestamp } from "../format";
import type {
  BulkHealthTrends,
  BulkHealthTrendSubnet,
  BulkHealthTrendPoint,
  HealthTrendDay,
  SourceHealth,
  SourceHealthProvider,
  Coverage,
  Freshness,
  GlobalIncident,
  GlobalIncidents,
  GlobalIncidentSurface,
  HealthState,
  HealthSummary,
  SelfHealth,
} from "../types";
import {
  STALE_SHORT,
  STALE_MED,
  coerceString,
  metagraphedQueryKey as k,
  optionalNumber,
  isRecord,
  firstString,
  pickStr,
  statusToHealth,
  finiteNumber,
} from "./shared";

// Per-day points[] in a health-trend window are daily samples, not surfaces. Cap
// to the daily-window ceiling (matches MAX_HISTORY_POINTS) — a "1y" window holds
// ~366 days, so this is a safety bound rather than a routine truncation.
const MAX_HEALTH_TREND_DAYS = 400;

interface NormalizedFreshnessSource {
  name: string;
  last_seen?: string;
  stale: boolean;
  captured: boolean;
}

function freshnessSourceRecords(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (source): source is Record<string, unknown> =>
      !!source && typeof source === "object" && !Array.isArray(source),
  );
}

function finiteTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return Number.isFinite(Date.parse(value)) ? value : undefined;
}

export function normalizeFreshnessSources(raw: unknown, now = Date.now()) {
  let staleCount = 0;
  let ageTotal = 0;
  let ageCount = 0;
  let maxAgeSeconds: number | undefined;

  const sources = freshnessSourceRecords(raw).map<NormalizedFreshnessSource>((s) => {
    const candidate = finiteTimestamp(s.as_of) ?? finiteTimestamp(s.timestamp);
    // Apply the same pre-2000 placeholder exclusion isUsableTimestamp enforces,
    // so a "1970-01-01T00:00:00.000Z" registry placeholder isn't fed as a
    // multi-decade age into the freshness/staleness domain (staleCount,
    // avgAgeSeconds, maxAgeSeconds) the UI renders.
    const ts = isUsableTimestamp(candidate) ? candidate : undefined;
    const ageSec =
      ts !== undefined ? Math.max(0, Math.round((now - Date.parse(ts)) / 1000)) : undefined;

    if (ageSec !== undefined) {
      ageTotal += ageSec;
      ageCount += 1;
      maxAgeSeconds = maxAgeSeconds === undefined ? ageSec : Math.max(maxAgeSeconds, ageSec);
    }

    const staleAfterH = Number(s.stale_after_hours);
    const isStale =
      (typeof s.stale === "boolean" ? s.stale : false) ||
      (ageSec !== undefined && Number.isFinite(staleAfterH) && ageSec > staleAfterH * 3600) ||
      s.status === "stale" ||
      s.status === "expired";
    if (isStale) staleCount += 1;

    return {
      name: (s.id as string) || (s.name as string) || "source",
      last_seen: ts,
      stale: isStale,
      captured: s.status === "captured" || s.status === "ok",
    };
  });

  return {
    avgAgeSeconds: ageCount ? ageTotal / ageCount : undefined,
    maxAgeSeconds,
    staleCount,
    sources,
  };
}

// The backend /api/v1/coverage uses chain-accurate field names; the UI's KPI
// tiles read friendlier aliases. Map the real fields onto the names the
// components expect (keeping the raw fields via spread). manifested_count is
// currently always 0, so fall through to the first-party surface count for the
// "manifested surfaces" tile rather than render a bare 0.
function normalizeCoverage(raw: unknown): Coverage {
  const d = (raw ?? {}) as Record<string, unknown>;
  const num = (key: string) =>
    typeof d[key] === "number" && Number.isFinite(d[key]) ? d[key] : undefined;
  const manifestedCount = num("manifested_count");
  return {
    ...(d as object),
    netuids_total: num("netuids_total") ?? num("chain_subnet_count"),
    netuids_active: num("netuids_active") ?? num("application_subnet_count") ?? num("probed_count"),
    adapter_backed: num("adapter_backed") ?? num("first_party_subnet_count"),
    manifested:
      num("manifested") ??
      (manifestedCount === 0 ? undefined : manifestedCount) ??
      num("official_surface_count"),
    surfaces_total: num("surfaces_total") ?? num("official_surface_count") ?? num("surface_count"),
  } as Coverage;
}

export const coverageQuery = () =>
  queryOptions({
    queryKey: k("coverage"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/coverage", { signal });
      return { data: normalizeCoverage(res.data), meta: res.meta, url: res.url };
    },
    staleTime: STALE_MED,
  });

export const freshnessQuery = () =>
  queryOptions({
    queryKey: k("freshness"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/freshness", { signal });
      const d = (res.data ?? {}) as Record<string, unknown>;
      const summary = (d.summary as Record<string, unknown> | undefined) ?? {};
      const { sources: _summarySources, ...summaryWithoutSources } = summary;
      const normalized = normalizeFreshnessSources(d.sources);
      const merged: Freshness = {
        avg_age_seconds: normalized.avgAgeSeconds,
        max_age_seconds: normalized.maxAgeSeconds,
        stale_count: normalized.staleCount,
        sources: normalized.sources.map(({ name, last_seen, stale }) => ({
          name,
          last_seen,
          stale,
        })),
        ...summaryWithoutSources,
      };
      return { data: merged, meta: res.meta, url: res.url };
    },
    staleTime: STALE_SHORT,
  });

function normalizeHealthBlock(d: Record<string, unknown>): HealthSummary {
  const num = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const sc = (d.status_counts as Record<string, unknown> | undefined) ?? undefined;
  const cc = (d.classification_counts as Record<string, unknown> | undefined) ?? undefined;
  const ok = num(d.ok_count) ?? num(sc?.ok) ?? num(d.ok);
  const warn = num(d.degraded_count) ?? num(sc?.degraded) ?? num(d.warn);
  const down = num(d.failed_count) ?? num(sc?.failed) ?? num(d.down);
  const unknown =
    num(d.unknown_count) ?? num(sc?.unknown) ?? num(cc?.unsupported) ?? num(d.unknown);
  const total =
    num(d.surface_count) ??
    num(d.total) ??
    [ok, warn, down, unknown].reduce<number | undefined>(
      (acc, v) => (typeof v === "number" ? (acc ?? 0) + v : acc),
      undefined,
    );
  const uptime =
    num(d.uptime_24h) ??
    (typeof ok === "number" && typeof total === "number" && total > 0 ? ok / total : undefined);
  return {
    ...d,
    ok,
    warn,
    down,
    unknown,
    total,
    uptime_24h: uptime,
    generated_at: typeof d.generated_at === "string" ? d.generated_at : undefined,
  } as HealthSummary;
}

export const healthQuery = () =>
  queryOptions({
    queryKey: k("health"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/health", { signal });
      const d = (res.data ?? {}) as Record<string, unknown>;
      const global = (d.global as Record<string, unknown> | undefined) ?? {};
      const merged = normalizeHealthBlock({ ...d, ...global });
      return { data: merged, meta: res.meta, url: res.url };
    },
    staleTime: STALE_SHORT,
  });

/**
 * GET /api/v1/self-health (#8318/#8250) -- metagraphed's OWN uptime.
 *
 * Distinct from healthQuery above, which rolls up THIRD-PARTY subnet surfaces.
 * Conflating the two is what made /status show a red "Partial outage" banner
 * because 3 of 617 someone-else's endpoints were down.
 *
 * `retry: 0` and a non-suspending caller: until this route is deployed it
 * 404s, and the page must degrade to "we can't tell" rather than error.
 */
export const selfHealthQuery = () =>
  queryOptions({
    queryKey: k("self-health"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<SelfHealth>("/api/v1/self-health", { signal });
      return { data: res.data, meta: res.meta, url: res.url };
    },
    staleTime: STALE_SHORT,
    retry: 0,
  });

// Per-subnet probe health, keyed by netuid. The /api/v1/subnets LIST rows carry
// only chain `status` ("active"), never probe health or last_checked — that
// lives in /api/v1/health `data.subnets[]` (one entry per probed subnet). The
// subnets table joins this map in so the Health + Updated columns (and the
// health filter) resolve; subnets with no probed surfaces have no entry and stay
// "unknown" (correct — there is nothing to probe).
export type SubnetHealthEntry = { health: HealthState; last_checked?: string };

export const subnetHealthMapQuery = () =>
  queryOptions({
    queryKey: k("subnet-health-map"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/health", { signal });
      const d = res.data;
      if (!isRecord(d) || !Array.isArray(d.subnets)) {
        throw new Error("Subnet surface health returned an invalid response.");
      }
      const subnets = d.subnets;
      const map: Record<number, SubnetHealthEntry> = {};
      for (const sn of subnets) {
        if (!isRecord(sn)) continue;
        const netuid = sn.netuid;
        if (typeof netuid !== "number") continue;
        map[netuid] = {
          health: statusToHealth(sn.status) ?? "unknown",
          last_checked:
            typeof sn.last_checked === "string"
              ? sn.last_checked
              : typeof sn.last_ok === "string"
                ? sn.last_ok
                : undefined,
        };
      }
      return { data: map, meta: res.meta, url: res.url };
    },
    staleTime: STALE_SHORT,
  });

// /api/v1/health/trends — BULK per-day health trend artifact (windows[range].subnets[].points[]).
// This is the REAL daily series; the per-subnet subnetHealthTrendsQuery is a different
// (surface-aggregate, no points[]) shape and must NOT be reused here.
function normalizeBulkTrendPoint(raw: unknown): BulkHealthTrendPoint | null {
  if (!isRecord(raw)) return null;
  const date = coerceString(raw.date);
  if (!date) return null;
  const uptime = raw.uptime_ratio;
  const latency = raw.avg_latency_ms;
  return {
    date,
    samples: optionalNumber(raw.samples),
    uptime_ratio: uptime == null ? null : optionalNumber(uptime),
    avg_latency_ms: latency == null ? null : optionalNumber(latency),
    latency_sample_count: optionalNumber(raw.latency_sample_count),
  };
}

function normalizeBulkTrendSubnet(raw: unknown): BulkHealthTrendSubnet | null {
  if (!isRecord(raw)) return null;
  const netuid = optionalNumber(raw.netuid);
  if (netuid == null) return null;
  const points = Array.isArray(raw.points)
    ? raw.points
        .slice(0, MAX_HEALTH_TREND_DAYS)
        .map(normalizeBulkTrendPoint)
        .filter((p): p is BulkHealthTrendPoint => p !== null)
    : [];
  return {
    netuid,
    samples: optionalNumber(raw.samples),
    uptime_ratio: optionalNumber(raw.uptime_ratio),
    avg_latency_ms: optionalNumber(raw.avg_latency_ms),
    latency_sample_count: optionalNumber(raw.latency_sample_count),
    points,
  };
}

function normalizeBulkHealthTrends(raw: unknown): BulkHealthTrends {
  const d = isRecord(raw) ? raw : {};
  const windowsRaw = isRecord(d.windows) ? d.windows : {};
  const windows: BulkHealthTrends["windows"] = {};
  for (const [range, value] of Object.entries(windowsRaw)) {
    if (!isRecord(value)) continue;
    const subnets = Array.isArray(value.subnets)
      ? value.subnets
          .map(normalizeBulkTrendSubnet)
          .filter((s): s is BulkHealthTrendSubnet => s !== null)
      : [];
    windows[range] = {
      days: optionalNumber(value.days),
      granularity: coerceString(value.granularity),
      subnet_count: optionalNumber(value.subnet_count),
      subnets,
    };
  }
  return {
    observed_at: coerceString(d.observed_at),
    schema_version: optionalNumber(d.schema_version),
    source: coerceString(d.source),
    windows,
  };
}

/**
 * GET /api/v1/health, keeping the PER-SUBNET rows (#11625).
 *
 * `healthQuery` above merges the response's `global` block up to the top level
 * and hands back a flat `HealthSummary` — which is what a header badge wants
 * and is not what a page listing 122 subnets by uptime can use. Same request,
 * same cache cost; this one keeps `subnets[]`.
 */
export const healthSubnetsQuery = () =>
  queryOptions({
    queryKey: k("health-subnets"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/health", { signal });
      const d = (res.data ?? {}) as Record<string, unknown>;
      return {
        ...res,
        data: {
          global: isRecord(d.global) ? (d.global as Record<string, unknown>) : {},
          subnets: Array.isArray(d.subnets) ? (d.subnets as Record<string, unknown>[]) : [],
          observed_at: firstString(d.operational_observed_at) ?? firstString(d.generated_at),
        },
      };
    },
    staleTime: STALE_SHORT,
  });

export const bulkHealthTrendsQuery = () =>
  queryOptions({
    queryKey: k("bulk-health-trends"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/health/trends", { signal });
      return {
        data: normalizeBulkHealthTrends(res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<BulkHealthTrends>;
    },
    staleTime: STALE_MED,
  });

/**
 * Collapse all subnets' per-day points[] in one window into a single
 * sample-weighted per-day uptime series, oldest→newest. The weighting is by
 * `samples` so a high-traffic subnet's day isn't outvoted by a sparsely-probed
 * one. Days with no usable samples are skipped (no fabricated zeros).
 */
export function bulkTrendDays(window: BulkHealthTrendWindowLike | undefined): HealthTrendDay[] {
  if (!window) return [];
  const byDate = new Map<string, { upWeighted: number; samples: number; subnets: number }>();
  for (const sn of window.subnets ?? []) {
    for (const p of sn.points ?? []) {
      const ratio = p.uptime_ratio;
      if (ratio == null || !Number.isFinite(ratio)) continue;
      const samples = typeof p.samples === "number" && p.samples > 0 ? p.samples : 1;
      const entry = byDate.get(p.date) ?? { upWeighted: 0, samples: 0, subnets: 0 };
      entry.upWeighted += ratio * samples;
      entry.samples += samples;
      entry.subnets += 1;
      byDate.set(p.date, entry);
    }
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, e]) => ({
      date,
      uptime_ratio: e.samples > 0 ? e.upWeighted / e.samples : 0,
      samples: e.samples,
      subnet_count: e.subnets,
    }));
}

type BulkHealthTrendWindowLike = { subnets?: BulkHealthTrendSubnet[] };

// /api/v1/registry/summary
function numberRecord(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    const n = optionalNumber(value);
    if (n != null) out[key] = n;
  }
  return out;
}

// /api/v1/source-health — REAL provider rollup. NOTE: the legacy sourceHealthQuery
// (above) intentionally maps onto /api/v1/freshness; this one hits the actual endpoint.
function normalizeSourceHealthProvider(raw: unknown): SourceHealthProvider | null {
  if (!isRecord(raw)) return null;
  const id = coerceString(raw.id);
  if (!id) return null;
  return {
    id,
    name: coerceString(raw.name),
    kind: coerceString(raw.kind),
    authority: coerceString(raw.authority),
    status: coerceString(raw.status),
    endpoint_count: optionalNumber(raw.endpoint_count),
    rpc_endpoint_count: optionalNumber(raw.rpc_endpoint_count),
    candidate_count: optionalNumber(raw.candidate_count),
    verification_result_count: optionalNumber(raw.verification_result_count),
    classifications: numberRecord(raw.classifications),
  };
}

function normalizeSourceHealth(raw: unknown): SourceHealth {
  const d = isRecord(raw) ? raw : {};
  const summary = isRecord(d.summary) ? d.summary : {};
  const providers = Array.isArray(d.providers)
    ? d.providers
        .map(normalizeSourceHealthProvider)
        .filter((p): p is SourceHealthProvider => p !== null)
    : [];
  return {
    generated_at: coerceString(d.generated_at),
    providers,
    summary: {
      provider_count: optionalNumber(summary.provider_count),
      endpoint_count: optionalNumber(summary.endpoint_count),
      rpc_endpoint_count: optionalNumber(summary.rpc_endpoint_count),
      candidate_count: optionalNumber(summary.candidate_count),
      verification_result_count: optionalNumber(summary.verification_result_count),
      status_counts: numberRecord(summary.status_counts),
    },
  };
}

export const sourceHealthProvidersQuery = () =>
  queryOptions({
    queryKey: k("source-health-providers"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/source-health", { signal });
      return {
        data: normalizeSourceHealth(res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SourceHealth>;
    },
    staleTime: STALE_MED,
  });

/**
 * Global, cross-subnet incident ledger (/api/v1/incidents) — recent downtime
 * reconstructed from probe history, grouped by surface, over a 7d/30d window.
 * Broader than endpoint-incidents (which is RPC-only); powers the /status page.
 */
export const globalIncidentsQuery = (window: string) =>
  queryOptions({
    queryKey: k("incidents", window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/incidents", { params: { window }, signal });
      return { ...res, data: normalizeGlobalIncidents(res.data) } as ApiResult<GlobalIncidents>;
    },
    staleTime: STALE_SHORT,
  });

function finiteOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finiteEpochMs(value: unknown): number | undefined {
  const n = finiteNumber(value, Number.NaN);
  if (!Number.isFinite(n)) return undefined;
  const date = new Date(n);
  return Number.isFinite(date.getTime()) ? n : undefined;
}

function normalizeGlobalIncident(raw: unknown): GlobalIncident | undefined {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
  if (!r) return undefined;
  const started_at = finiteEpochMs(r.started_at) ?? 0;
  const ended_at = finiteEpochMs(r.ended_at) ?? 0;
  return {
    started_at,
    ended_at,
    duration_ms: finiteNumber(r.duration_ms),
    failed_samples: finiteOptionalNumber(r.failed_samples),
  };
}

function normalizeGlobalIncidentSurface(raw: unknown): GlobalIncidentSurface | undefined {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
  if (!r) return undefined;
  const incidents = Array.isArray(r.incidents)
    ? r.incidents.flatMap((incident) => {
        const normalized = normalizeGlobalIncident(incident);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    netuid: finiteNumber(r.netuid),
    surface_id: pickStr(r.surface_id) ?? "",
    incident_count: finiteNumber(r.incident_count, incidents.length),
    downtime_ms: finiteNumber(r.downtime_ms),
    incidents,
  };
}

function normalizeGlobalIncidents(raw: unknown): GlobalIncidents {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const summary =
    r.summary && typeof r.summary === "object" ? (r.summary as Record<string, unknown>) : {};
  const surfaces = Array.isArray(r.surfaces)
    ? r.surfaces.flatMap((surface) => {
        const normalized = normalizeGlobalIncidentSurface(surface);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    window: pickStr(r.window) ?? null,
    observed_at: pickStr(r.observed_at) ?? null,
    source: pickStr(r.source),
    summary: {
      incident_count: finiteNumber(summary.incident_count),
      affected_surface_count: finiteNumber(summary.affected_surface_count, surfaces.length),
    },
    surfaces,
  };
}
