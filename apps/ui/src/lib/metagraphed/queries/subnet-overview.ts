/** The reads behind one subnet's overview page. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import { isValidSs58 } from "../accounts";
import { isMissingEntityError } from "../entity-not-found-meta";
import type {
  Candidate,
  CurationLevel,
  Endpoint,
  PrimaryAppSurface,
  ReadinessSummary,
  SubnetEventCategorySummary,
  SubnetEventKindSummary,
  SubnetEventSummary,
  SubnetHistory,
  SubnetHistoryPoint,
  SubnetConviction,
  SubnetConvictionEntry,
  SubnetControl,
  SubnetOwnershipHistory,
  SubnetOpening,
  SubnetOwnershipChange,
  SubnetValidators,
  SubnetEmissionSplitHistory,
  EmissionSplitPoint,
  SubnetProfile,
  Surface,
  ReliabilityGrade,
  SurfaceUptime,
  SurfaceUptimeDay,
  Uptime,
  SubnetDeclaredEmissionSplit,
  SubnetTimeline,
  SubnetPool,
  SubnetPoolSample,
  SubnetAlphaAssets,
  SubnetSwap,
} from "../types";
import { normalizeNeuronRows } from "./neurons";
import { normalizeSurface } from "./surfaces";
import {
  STALE_SHORT,
  STALE_MED,
  MAX_HISTORY_POINTS,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  booleanValue,
  fetchList,
  isRecord,
  firstString,
  firstFiniteNumber,
  pickStr,
  nonNegativeInteger,
  normalizeDeclaredSplit,
  timelineEntry,
  unsignedText,
  sampleValues,
  sampleHead,
  statusToHealth,
  stringArrayFromUnknown,
} from "./shared";

const MAX_UPTIME_SURFACES = 500;
const MAX_UPTIME_DAYS = 366;

function normalizeReliabilityGrade(raw: unknown): ReliabilityGrade | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    score: coerceFiniteNumber(raw.score),
    grade: coerceString(raw.grade),
    uptime_ratio: coerceFiniteNumber(raw.uptime_ratio),
    avg_latency_ms: coerceFiniteNumber(raw.avg_latency_ms),
    sample_count: coerceFiniteNumber(raw.sample_count),
    surface_count: coerceFiniteNumber(raw.surface_count),
  };
}

function normalizeSubnetHistoryPoint(raw: unknown): SubnetHistoryPoint | undefined {
  if (!isRecord(raw)) return undefined;
  const snapshotDate = coerceString(raw.snapshot_date);
  if (!snapshotDate) return undefined;
  return {
    ...(raw as object),
    snapshot_date: snapshotDate,
    neuron_count: coerceFiniteNumber(raw.neuron_count),
    validator_count: coerceFiniteNumber(raw.validator_count),
    total_stake_tao: coerceFiniteNumber(raw.total_stake_tao),
    total_emission_tao: coerceFiniteNumber(raw.total_emission_tao),
  };
}

function normalizeSubnetHistory(netuid: number, raw: unknown): SubnetHistory {
  const d = isRecord(raw) ? raw : {};
  const points = Array.isArray(d.points)
    ? d.points.slice(-MAX_HISTORY_POINTS).flatMap((point) => {
        const normalized = normalizeSubnetHistoryPoint(point);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    netuid: coerceFiniteNumber(d.netuid) ?? netuid,
    window: coerceString(d.window),
    point_count: coerceFiniteNumber(d.point_count) ?? points.length,
    points,
  };
}

function normalizeUptimeDay(raw: unknown): SurfaceUptimeDay | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    day: coerceString(raw.day) ?? "",
    samples: coerceFiniteNumber(raw.samples),
    uptime_ratio: coerceFiniteNumber(raw.uptime_ratio),
    avg_latency_ms: coerceFiniteNumber(raw.avg_latency_ms),
    status: coerceString(raw.status),
  };
}

function normalizeSurfaceUptime(raw: unknown): SurfaceUptime | undefined {
  if (!isRecord(raw)) return undefined;
  const surfaceId = coerceString(raw.surface_id);
  if (!surfaceId) return undefined;
  const days = Array.isArray(raw.days)
    ? raw.days.slice(-MAX_UPTIME_DAYS).flatMap((day) => {
        const normalized = normalizeUptimeDay(day);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    ...(raw as object),
    surface_id: surfaceId,
    day_count: coerceFiniteNumber(raw.day_count) ?? days.length,
    samples: coerceFiniteNumber(raw.samples),
    uptime_ratio: coerceFiniteNumber(raw.uptime_ratio),
    reliability: normalizeReliabilityGrade(raw.reliability),
    days,
  };
}

function normalizeUptime(raw: Partial<Uptime> | undefined): Uptime {
  const d = isRecord(raw) ? raw : {};
  const surfaces = Array.isArray(d.surfaces)
    ? d.surfaces.slice(0, MAX_UPTIME_SURFACES).flatMap((surface) => {
        const normalized = normalizeSurfaceUptime(surface);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    ...(d as object),
    window: coerceString(d.window),
    reliability: normalizeReliabilityGrade(d.reliability),
    surfaces,
  };
}

const READINESS_COMPONENT_KEYS = [
  "has_callable_api",
  "callable_now",
  "documented",
  "auth_clarity",
  "profile_complete",
  "active_lifecycle",
] as const;

function normalizeReadiness(raw: unknown): ReadinessSummary | undefined {
  if (!isRecord(raw)) return undefined;

  const componentsRaw = raw.components;
  let components: Record<string, boolean> | undefined;

  if (isRecord(componentsRaw)) {
    const normalizedComponents: Record<string, boolean> = {};
    for (const key of READINESS_COMPONENT_KEYS) {
      if (typeof componentsRaw[key] === "boolean") {
        normalizedComponents[key] = componentsRaw[key];
      }
    }
    if (Object.keys(normalizedComponents).length > 0) {
      components = normalizedComponents;
    }
  }

  const readiness: ReadinessSummary = {};
  if (typeof raw.score === "number") readiness.score = raw.score;
  if (typeof raw.readiness_version === "number")
    readiness.readiness_version = raw.readiness_version;
  if (components) readiness.components = components;

  return Object.keys(readiness).length > 0 ? readiness : undefined;
}

export function normalizeSubnetProfile(raw: unknown, netuid: number): SubnetProfile {
  const root = (raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}) as Record<
    string,
    unknown
  >;
  const profile = (root.profile as Record<string, unknown> | undefined) ?? {};
  const subnet = (root.subnet as Record<string, unknown> | undefined) ?? {};
  const links = (profile.primary_links as Record<string, unknown> | undefined) ?? {};
  const completenessObj = profile.completeness as Record<string, unknown> | undefined;
  const score =
    (typeof completenessObj?.score === "number" ? (completenessObj.score as number) : undefined) ??
    (typeof profile.completeness_score === "number"
      ? (profile.completeness_score as number)
      : undefined);
  const completenessRatio =
    typeof score === "number" ? Math.max(0, Math.min(1, score / 100)) : undefined;
  const curation = (subnet.curation as Record<string, unknown> | undefined) ?? {};
  const gaps =
    (subnet.gaps as Record<string, unknown> | undefined) ??
    (root.gaps as Record<string, unknown> | undefined) ??
    {};

  // `primary_links` emits the canonical *_url / source_repo names only; the
  // `subnet.*` reads are a cross-source fallback (a different object that
  // carries the same canonical names), not a legacy alias.
  const website = pickStr(links.website_url, subnet.website_url);
  const docs = pickStr(links.docs_url, subnet.docs_url);
  const repo = pickStr(links.source_repo, subnet.source_repo);
  const dashboard = pickStr(links.dashboard_url, subnet.dashboard_url);
  const publisher = isRecord(profile.project_publisher) ? profile.project_publisher : {};
  const publisherId = pickStr(publisher.provider_id);
  const publisherName = pickStr(publisher.name);
  const publisherSource = pickStr(publisher.source_url);

  // Probe health is overlay-only (`subnetHealthMapQuery` / `subnetHealthQuery`).
  // Never map chain lifecycle `status` ("active") through statusToHealth — that
  // collides with HealthState and left page pills stuck on "unknown" (#5332).
  const probeHealth =
    statusToHealth(subnet.health) ?? statusToHealth(profile.health) ?? statusToHealth(root.health);

  return {
    netuid: (subnet.netuid as number) ?? (profile.netuid as number) ?? netuid,
    name: pickStr(profile.name, subnet.name, subnet.native_name, profile.native_name),
    project_publisher:
      publisherId && publisherName && publisherSource?.startsWith("https://")
        ? { provider_id: publisherId, name: publisherName, source_url: publisherSource }
        : undefined,
    slug: pickStr(profile.slug, subnet.slug, subnet.native_slug),
    native_name: pickStr(subnet.native_name, profile.native_name),
    icon_url: pickStr(profile.icon_url as string, subnet.logo_url as string),
    symbol: pickStr(subnet.symbol),
    // #8363: copy-paste bug -- description was reading subnet.notes (curator
    // review-provenance text, e.g. "Reviewed overlay for SN8 Vanta using...")
    // instead of the subnet's own description field, so the masthead's lede
    // paragraph showed internal curation notes as if they were the product
    // description. derived_description (scripts/build-artifacts.ts) is the
    // existing, intentionally-separate notes-derived fallback for the ~28
    // subnets with no real description -- a short blurb, not raw provenance.
    description: pickStr(subnet.description, profile.derived_description),
    notes: pickStr(subnet.notes, profile.notes),
    subnet_type: pickStr(subnet.subnet_type, profile.subnet_type),
    categories: stringArrayFromUnknown(profile.categories ?? subnet.categories),
    block: subnet.block as number | undefined,
    registered_at_block: subnet.registered_at_block as number | undefined,
    tempo: subnet.tempo as number | undefined,
    participants: subnet.participant_count as number,
    mechanism_count: subnet.mechanism_count as number | undefined,
    // links
    website,
    homepage: website,
    docs,
    repo,
    dashboard,
    primary_links: { website, docs, repo, dashboard },
    // curation
    curation_level:
      (profile.curation_level as CurationLevel) ??
      (subnet.curation_level as CurationLevel) ??
      ((curation.level as CurationLevel) || undefined),
    coverage_level: subnet.coverage_level as SubnetProfile["coverage_level"],
    review_state: pickStr(profile.review_state, curation.review_state as string),
    reviewed_at: pickStr(curation.reviewed_at as string),
    confidence: pickStr(profile.confidence as string),
    completeness: completenessRatio,
    completeness_score: score,
    integration_readiness:
      typeof profile.integration_readiness === "number"
        ? (profile.integration_readiness as number)
        : undefined,
    readiness: normalizeReadiness(profile.readiness),
    // counts
    surface_count: (profile.surface_count as number) ?? (subnet.surface_count as number),
    surfaces_count: (profile.surface_count as number) ?? (subnet.surface_count as number),
    endpoint_count: (profile.endpoint_count as number) ?? (subnet.probed_surface_count as number),
    candidate_count: (profile.candidate_count as number) ?? (subnet.candidate_count as number),
    candidates_count: (profile.candidate_count as number) ?? (subnet.candidate_count as number),
    monitored_endpoint_count: profile.monitored_endpoint_count as number | undefined,
    operational_interface_kinds: stringArrayFromUnknown(profile.operational_interface_kinds),
    supported_interface_kinds: stringArrayFromUnknown(
      profile.supported_interface_kinds ?? gaps.supported_kinds,
    ),
    missing_kinds: stringArrayFromUnknown(gaps.missing_kinds ?? profile.missing_operational),
    gap_notes: stringArrayFromUnknown(gaps.gap_notes),
    primary_app_surface: profile.primary_app_surface as PrimaryAppSurface | undefined,
    // dev activity (#8379) — present on both `profile` and the embedded
    // `subnet` sub-object (mergeSubnet's own spread, #6639); prefer `profile`,
    // fall back to `subnet` for older cached payloads mid-rollout.
    github_last_push_at:
      pickStr(profile.github_last_push_at as string, subnet.github_last_push_at as string) ?? null,
    github_stars:
      typeof profile.github_stars === "number"
        ? (profile.github_stars as number)
        : typeof subnet.github_stars === "number"
          ? (subnet.github_stars as number)
          : null,
    github_unreachable: Boolean(profile.github_unreachable ?? subnet.github_unreachable),
    // embedded
    surfaces: (root.surfaces as Surface[]) ?? [],
    endpoints: (root.endpoints as Endpoint[]) ?? [],
    candidate_surfaces: (root.candidate_surfaces as Candidate[]) ?? [],
    // Optional only when the profile payload itself carries probe health; page
    // chrome should prefer useSubnetProbeHealth / resolveSubnetProbeHealth.
    health: probeHealth,
  } as SubnetProfile;
}

export const subnetProfileQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-profile", netuid),
    queryFn: async ({ signal }) => {
      // The page reads identity, links, counts, and descriptive metadata from
      // `profile`/`subnet`. Surfaces, endpoints, and candidates each have their
      // own independently cached section query below. Asking the profile
      // endpoint for all seven sections made SN19's request 115 KB instead of
      // 8 KB and then dehydrated three duplicate collections into the HTML.
      const res = await apiFetch<unknown>(`/api/v1/subnets/${netuid}/profile`, {
        params: { sections: "profile,subnet" },
        signal,
      }).catch((error: unknown) => {
        // A subnet registered since the registry was built has no profile yet.
        // Its detail record already holds what the chain states about it.
        if (!isMissingEntityError(error)) throw error;
        return apiFetch<unknown>(`/api/v1/subnets/${netuid}`, {
          params: { sections: "subnet" },
          signal,
        });
      });
      const profile = normalizeSubnetProfile(res.data, netuid);
      return {
        // The production projection omits these already. Explicitly omit them
        // here too so an older server or the pathname-only E2E fixture cannot
        // put duplicate collections back into SSR dehydration.
        data: {
          ...profile,
          candidate_surfaces: undefined,
          endpoints: undefined,
          surfaces: undefined,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetProfile>;
    },
    staleTime: STALE_MED,
  });

export const subnetSurfacesQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-surfaces", netuid),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>(
        `/api/v1/subnets/${netuid}/surfaces`,
        "surfaces",
        undefined,
        signal,
      );
      return { ...res, data: res.data.map(normalizeSurface) } as ApiResult<Surface[]>;
    },
    staleTime: STALE_MED,
  });

// A well-formed leaderboard entry, or null to drop a malformed row rather
// than poisoning the whole leaderboard -- mirrors normalizeSubnetOhlcCandle.
export function normalizeSubnetConvictionEntry(raw: unknown): SubnetConvictionEntry | null {
  if (!isRecord(raw)) return null;
  const hotkey = firstString(raw.hotkey);
  if (!hotkey) return null;
  return {
    hotkey,
    is_owner: raw.is_owner === true,
    locked_mass: coerceFiniteNumber(raw.locked_mass) ?? 0,
    conviction: coerceFiniteNumber(raw.conviction) ?? 0,
  };
}

// Suppress the assessment if the inputs do not describe the same finalized
// board. In particular a missing observation must never read as no locks.
function subnetControl(d: Record<string, unknown>, netuid: number): SubnetControl | null {
  const c = d.ownership;
  const account = (key: unknown) => typeof key === "string" && isValidSs58(key);
  if (
    d.netuid !== netuid ||
    d.degraded ||
    !isRecord(c) ||
    !Number.isSafeInteger(d.queried_at_block) ||
    !Number.isSafeInteger(c.registered_at) ||
    !Number.isSafeInteger(c.eligible_at) ||
    !Number.isSafeInteger(c.spec_version) ||
    !Number.isFinite(c.threshold_percent) ||
    typeof c.block_hash !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(c.block_hash) ||
    ![c.owner_coldkey, d.owner_hotkey].every(account) ||
    ![c.alpha_out_raw, c.protocol_alpha_raw, c.burned_alpha_raw, c.eligible_alpha_raw].every(
      (value) => typeof value === "string" && /^\d+$/.test(value),
    ) ||
    !Array.isArray(d.leaderboard) ||
    !d.leaderboard.every(
      (row) =>
        isRecord(row) &&
        account(row.hotkey) &&
        Number.isFinite(row.locked_mass) &&
        Number.isFinite(row.conviction),
    ) ||
    d.count !== d.leaderboard.length
  )
    return null;
  if (c.status === "no_locks") {
    if (d.count || d.king !== null || c.leader_coldkey !== null) return null;
  } else {
    const first = d.leaderboard[0];
    if (
      !isRecord(first) ||
      first.hotkey !== d.king ||
      ![c.leader_coldkey, d.king].every(account) ||
      (c.eligible_alpha_raw !== "0" &&
        (!Number.isFinite(c.leader_percent) || !Number.isFinite(c.gap_alpha)))
    )
      return null;
  }
  return c as SubnetControl;
}

export function normalizeSubnetConviction(netuid: number, raw: unknown): SubnetConviction {
  const d = isRecord(raw) ? raw : {};
  const leaderboard = Array.isArray(d.leaderboard)
    ? d.leaderboard
        .map(normalizeSubnetConvictionEntry)
        .filter((e): e is SubnetConvictionEntry => e != null)
    : [];
  return {
    schema_version: firstFiniteNumber(d.schema_version) ?? 1,
    netuid: firstFiniteNumber(d.netuid) ?? netuid,
    queried_at_block: firstFiniteNumber(d.queried_at_block) ?? null,
    unlock_rate: firstFiniteNumber(d.unlock_rate) ?? null,
    maturity_rate: firstFiniteNumber(d.maturity_rate) ?? null,
    king: firstString(d.king) ?? null,
    owner_hotkey: firstString(d.owner_hotkey) ?? null,
    ownership: subnetControl(d, netuid),
    ...(isRecord(d.ownership_withheld) && firstString(d.ownership_withheld.reason)
      ? {
          ownership_withheld: {
            reason: firstString(d.ownership_withheld.reason)!,
            spec_version: firstFiniteNumber(d.ownership_withheld.spec_version) ?? null,
          },
        }
      : {}),
    count: firstFiniteNumber(d.count) ?? leaderboard.length,
    leaderboard,
  };
}

// GET /api/v1/subnets/{netuid}/conviction (#6638): live ownership-contest
// leaderboard, rolled forward to query time using the current governance
// UnlockRate/MaturityRate. Most subnets have no active challengers, so an
// empty leaderboard is the common case, not an error.
export const subnetConvictionQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-conviction", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetConviction>>(
        `/api/v1/subnets/${netuid}/conviction`,
        { signal },
      );
      return { data: normalizeSubnetConviction(netuid, res.data), meta: res.meta, url: res.url };
    },
    staleTime: 60_000,
  });

// A well-formed ownership-change row, or null to drop a malformed row rather
// than poisoning the whole history -- mirrors normalizeSubnetOhlcCandle.
export function normalizeSubnetOwnershipChange(raw: unknown): SubnetOwnershipChange | null {
  if (!isRecord(raw)) return null;
  if (raw.old_coldkey == null && raw.new_coldkey == null && raw.block_number == null) return null;
  return {
    netuid: firstFiniteNumber(raw.netuid) ?? null,
    old_coldkey: firstString(raw.old_coldkey) ?? null,
    new_coldkey: firstString(raw.new_coldkey) ?? null,
    block_number: firstFiniteNumber(raw.block_number) ?? null,
    observed_at: firstString(raw.observed_at) ?? null,
  };
}

/** One registration's opening, or null for a row that names no owner. */
export function normalizeSubnetOpening(raw: unknown): SubnetOpening | null {
  if (!isRecord(raw)) return null;
  const block = firstFiniteNumber(raw.registered_at_block);
  const owner = firstString(raw.owner_coldkey);
  if (block == null || !owner) return null;
  const request = isRecord(raw.request) ? raw.request : {};
  const height = firstFiniteNumber(request.block_number);
  const index = firstFiniteNumber(request.extrinsic_index);
  return {
    registered_at_block: block,
    observed_at: firstString(raw.observed_at) ?? null,
    owner_coldkey: owner,
    owner_hotkey: firstString(raw.owner_hotkey) ?? null,
    status: firstString(raw.status) ?? "unresolved",
    reason: firstString(raw.reason) ?? null,
    request:
      height == null || index == null
        ? null
        : {
            block_number: height,
            extrinsic_index: index,
            signer: firstString(request.signer) ?? null,
            via: Array.isArray(request.via)
              ? request.via.filter((call): call is string => typeof call === "string")
              : [],
          },
  };
}

// Cold/absent store or a subnet that has never changed hands both yield a
// schema-stable empty history -- never throws, matching the OHLC/volume
// live-tier convention.
export function normalizeSubnetOwnershipHistory(
  netuid: number,
  raw: unknown,
): SubnetOwnershipHistory {
  const d = isRecord(raw) ? raw : {};
  const changes = Array.isArray(d.ownership_changes)
    ? d.ownership_changes
        .map(normalizeSubnetOwnershipChange)
        .filter((c): c is SubnetOwnershipChange => c != null)
    : [];
  return {
    schema_version: firstFiniteNumber(d.schema_version) ?? 1,
    netuid: firstFiniteNumber(d.netuid) ?? netuid,
    event_pallet: firstString(d.event_pallet) ?? "SubtensorModule",
    event_method: firstString(d.event_method) ?? "SubnetOwnerChanged",
    count: firstFiniteNumber(d.count) ?? changes.length,
    ownership_changes: changes,
    ...(Array.isArray(d.registrations)
      ? {
          registrations: d.registrations
            .map(normalizeSubnetOpening)
            .filter((row): row is SubnetOpening => row != null),
        }
      : {}),
  };
}

// GET /api/v1/subnets/{netuid}/ownership-history (#6637): every automatic
// ownership transfer this subnet has undergone, oldest first. A subnet that
// has never changed hands is the common case, not an error.
export const subnetOwnershipHistoryQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-ownership-history", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetOwnershipHistory>>(
        `/api/v1/subnets/${netuid}/ownership-history`,
        { signal },
      );
      return {
        data: normalizeSubnetOwnershipHistory(netuid, res.data),
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });

// #1115: long-range daily uptime history + reliability grade per surface, over a
// 90d/1y window.
export const subnetUptimeQuery = (netuid: number, window = "90d") =>
  queryOptions({
    queryKey: k("subnet-uptime", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<Uptime>>(`/api/v1/subnets/${netuid}/uptime`, {
        params: { window },
        signal,
      });
      return { data: normalizeUptime(res.data), meta: res.meta, url: res.url };
    },
    staleTime: STALE_MED,
  });

// #1302: per-subnet on-chain history — daily neuron/validator counts, total
// stake and emission over a 7d/30d/90d/1y/all window, from the snapshot store.
export const subnetHistoryQuery = (netuid: number, window = "90d") =>
  queryOptions({
    queryKey: k("subnet-history", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetHistory>>(`/api/v1/subnets/${netuid}/history`, {
        params: { window },
        signal,
      });
      return { data: normalizeSubnetHistory(netuid, res.data), meta: res.meta, url: res.url };
    },
    staleTime: STALE_MED,
  });

// #3486: windowed on-chain event-summary rollup for one subnet — total event
// count plus per-category/per-kind aggregates over a 7d/30d/90d window. The
// dashboard-friendly companion to the raw per-event feed the Activity tab
// renders; consolidates what would otherwise be several per-kind calls.
function normalizeSubnetEventCategory(raw: unknown): SubnetEventCategorySummary | null {
  if (!isRecord(raw)) return null;
  return {
    category: firstString(raw.category) ?? "other",
    event_count: firstFiniteNumber(raw.event_count) ?? 0,
    kind_count: firstFiniteNumber(raw.kind_count) ?? 0,
    amount_tao: firstFiniteNumber(raw.amount_tao) ?? 0,
    alpha_amount: firstFiniteNumber(raw.alpha_amount) ?? 0,
    first_block: firstFiniteNumber(raw.first_block) ?? null,
    last_block: firstFiniteNumber(raw.last_block) ?? null,
    first_observed_at: firstString(raw.first_observed_at) ?? null,
    last_observed_at: firstString(raw.last_observed_at) ?? null,
  };
}

function normalizeSubnetEventKind(raw: unknown): SubnetEventKindSummary | null {
  if (!isRecord(raw)) return null;
  const kind = firstString(raw.event_kind);
  if (!kind) return null;
  return {
    event_kind: kind,
    category: firstString(raw.category) ?? "other",
    event_count: firstFiniteNumber(raw.event_count) ?? 0,
    hotkey_count: firstFiniteNumber(raw.hotkey_count) ?? 0,
    coldkey_count: firstFiniteNumber(raw.coldkey_count) ?? 0,
    amount_tao: firstFiniteNumber(raw.amount_tao) ?? 0,
    alpha_amount: firstFiniteNumber(raw.alpha_amount) ?? 0,
    first_block: firstFiniteNumber(raw.first_block) ?? null,
    last_block: firstFiniteNumber(raw.last_block) ?? null,
    first_observed_at: firstString(raw.first_observed_at) ?? null,
    last_observed_at: firstString(raw.last_observed_at) ?? null,
  };
}

export function normalizeSubnetEventSummary(netuid: number, raw: unknown): SubnetEventSummary {
  const rec = isRecord(raw) ? raw : {};
  const categories = Array.isArray(rec.categories)
    ? rec.categories.flatMap((c) => {
        const normalized = normalizeSubnetEventCategory(c);
        return normalized ? [normalized] : [];
      })
    : [];
  const eventKinds = Array.isArray(rec.event_kinds)
    ? rec.event_kinds.flatMap((k) => {
        const normalized = normalizeSubnetEventKind(k);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    schema_version: firstFiniteNumber(rec.schema_version) ?? 1,
    netuid: firstFiniteNumber(rec.netuid) ?? netuid,
    window: firstString(rec.window) ?? null,
    observed_at: firstString(rec.observed_at) ?? null,
    total_events: firstFiniteNumber(rec.total_events) ?? 0,
    kind_count: firstFiniteNumber(rec.kind_count) ?? 0,
    category_count: firstFiniteNumber(rec.category_count) ?? 0,
    limit: firstFiniteNumber(rec.limit) ?? 0,
    categories,
    event_kinds: eventKinds,
  };
}

export const subnetEventSummaryQuery = (netuid: number, window = "7d") =>
  queryOptions({
    queryKey: k("subnet-event-summary", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetEventSummary>>(
        `/api/v1/subnets/${netuid}/event-summary`,
        { params: { window }, signal },
      );
      return {
        data: normalizeSubnetEventSummary(netuid, res.data),
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_SHORT,
  });

function normalizeSubnetValidators(netuid: number, raw: unknown): SubnetValidators {
  const d = isRecord(raw) ? raw : {};
  const validators = normalizeNeuronRows(d.validators);
  return {
    netuid: coerceFiniteNumber(d.netuid) ?? netuid,
    validator_count: coerceFiniteNumber(d.validator_count) ?? validators.length,
    captured_at: coerceString(d.captured_at),
    block_number: coerceFiniteNumber(d.block_number),
    validators,
  };
}

/** Pre-filtered + ranked validator set (permitted neurons, stake-sorted). */
export const subnetValidatorsQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-validators", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetValidators>>(
        `/api/v1/subnets/${netuid}/validators`,
        { signal },
      );
      return {
        data: normalizeSubnetValidators(netuid, res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetValidators>;
    },
    staleTime: STALE_SHORT,
  });

function normalizeEmissionSplitPoint(raw: unknown): EmissionSplitPoint | null {
  if (!isRecord(raw)) return null;
  const date = coerceString(raw.snapshot_date);
  if (!date) return null;
  return {
    snapshot_date: date,
    validator_count: coerceFiniteNumber(raw.validator_count),
    miner_count: coerceFiniteNumber(raw.miner_count),
    earning_validator_count: coerceFiniteNumber(raw.earning_validator_count),
    earning_miner_count: coerceFiniteNumber(raw.earning_miner_count),
    // `?? null`, not `?? 0`: an unpriceable or un-emitted day publishes null,
    // and a zero here would read as "validators received none of it".
    validator_share_of_uid: coerceFiniteNumber(raw.validator_share_of_uid) ?? null,
    miner_share_of_uid: coerceFiniteNumber(raw.miner_share_of_uid) ?? null,
    burned_share_of_uid: coerceFiniteNumber(raw.burned_share_of_uid) ?? null,
    owner_share: coerceFiniteNumber(raw.owner_share) ?? null,
    validator_share: coerceFiniteNumber(raw.validator_share) ?? null,
    miner_share: coerceFiniteNumber(raw.miner_share) ?? null,
    total_alpha: coerceFiniteNumber(raw.total_alpha) ?? null,
    owner_alpha: coerceFiniteNumber(raw.owner_alpha) ?? null,
    removed_alpha: coerceFiniteNumber(raw.removed_alpha) ?? null,
    gamma_alpha: coerceFiniteNumber(raw.gamma_alpha) ?? null,
    validator_alpha: coerceFiniteNumber(raw.validator_alpha) ?? null,
    miner_alpha: coerceFiniteNumber(raw.miner_alpha) ?? null,
    burned_alpha: coerceFiniteNumber(raw.burned_alpha) ?? null,
  };
}

function normalizeSubnetEmissionSplitHistory(
  netuid: number,
  raw: unknown,
): SubnetEmissionSplitHistory {
  const d = isRecord(raw) ? raw : {};
  const points = Array.isArray(d.points)
    ? d.points.slice(-MAX_HISTORY_POINTS).flatMap((point) => {
        const normalized = normalizeEmissionSplitPoint(point);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    netuid: coerceFiniteNumber(d.netuid) ?? netuid,
    window: coerceString(d.window),
    point_count: coerceFiniteNumber(d.point_count) ?? points.length,
    points,
  };
}

/** Per-day emission split by recipient class — owner / validator / miner. */
export const subnetEmissionSplitHistoryQuery = (
  netuid: number,
  window: "7d" | "30d" | "90d" = "30d",
) =>
  queryOptions({
    queryKey: k("subnet-emission-split-history", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetEmissionSplitHistory>>(
        `/api/v1/subnets/${netuid}/emission-split/history`,
        { params: { window }, signal },
      );
      return {
        data: normalizeSubnetEmissionSplitHistory(netuid, res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetEmissionSplitHistory>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's emission split as the chain declares it (MET-7365). */
export const subnetEmissionSplitQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-emission-split", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/emission-split`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const lifecycle = isRecord(d.lifecycle) ? d.lifecycle : null;
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          observed_block: firstFiniteNumber(d.observed_block) ?? null,
          stage: coerceString(lifecycle?.stage) ?? null,
          epoch_consensus: coerceString(lifecycle?.epoch_consensus) ?? null,
          split: normalizeDeclaredSplit(d.split),
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetDeclaredEmissionSplit>;
    },
    staleTime: STALE_MED,
  });

/** A netuid's whole record, oldest first: each registration and its end,
 * each owner, token and identity change, with its block and time. */
export const subnetTimelineQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-timeline", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/timeline`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const entries = (Array.isArray(d.entries) ? d.entries : []).flatMap((raw) => {
        const entry = timelineEntry(raw);
        return entry ? [entry] : [];
      });
      return {
        data: {
          complete_from: firstFiniteNumber(d.complete_from) ?? null,
          walked: booleanValue(d.walked) ?? null,
          entry_count: firstFiniteNumber(d.entry_count) ?? null,
          entries,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetTimeline>;
    },
    staleTime: STALE_MED,
  });

/** One subnet's sampled pool and emission storage, newest first. */
export const subnetPoolQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-pool", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/pool`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const history = (Array.isArray(d.history) ? d.history : [])
        .map((raw): SubnetPoolSample | null => {
          const head = sampleHead(raw);
          if (!head) return null;
          const fee = nonNegativeInteger(head.raw.fee_rate);
          return {
            block_number: head.block_number,
            observed_at: head.observed_at,
            values: sampleValues(head.raw),
            fee_rate: fee !== null && fee <= 65_535 ? fee : null,
          };
        })
        .filter((row): row is SubnetPoolSample => row !== null);
      return {
        data: { latest: history[0] ?? null, history },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetPool>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's balancer pool: its reservoirs and raw fee rate. `swap: null` is
 * the decline. */
export const subnetSwapQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-swap", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/swap`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const swap = isRecord(d.swap) ? d.swap : null;
      const fee = swap ? nonNegativeInteger(swap.fee_rate) : null;
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          swap: swap
            ? {
                tao_reservoir: unsignedText(swap.tao_reservoir),
                alpha_reservoir: unsignedText(swap.alpha_reservoir),
                fee_rate: fee !== null && fee <= 65_535 ? fee : null,
                captured_at: coerceString(swap.captured_at) ?? null,
              }
            : null,
          captured_at: coerceString(d.captured_at) ?? null,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetSwap>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's alpha accounting: issuance and its burn and recycle sinks.
 * `alpha_assets: null` is the decline. */
export const subnetAlphaAssetsQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-alpha-assets", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/alpha-assets`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const assets = isRecord(d.alpha_assets) ? d.alpha_assets : null;
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          alpha_assets: assets
            ? {
                total_issuance: unsignedText(assets.total_issuance),
                burned: unsignedText(assets.burned),
                recycled: unsignedText(assets.recycled),
                captured_at: coerceString(assets.captured_at) ?? null,
              }
            : null,
          captured_at: coerceString(d.captured_at) ?? null,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetAlphaAssets>;
    },
    staleTime: STALE_MED,
  });
