/** Registration cost, churn and the event feed of one subnet. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import type {
  SubnetDeregistrations,
  SubnetDeregistrationEvent,
  SubnetRegistrations,
  SubnetBurnHistory,
  SubnetCostToParticipate,
} from "../types";
import { normalizeAccountEvents } from "./account-events";
import {
  STALE_SHORT,
  STALE_MED,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  isRecord,
  firstString,
  firstFiniteNumber,
} from "./shared";

export interface SubnetEventsParams {
  /** Filter to one event_kind (e.g. "StakeAdded"). */
  kind?: string;
  cursor?: string;
  limit?: number;
}

export const subnetEventsQuery = (netuid: number, params: SubnetEventsParams = {}) =>
  queryOptions({
    queryKey: k("subnet-events", netuid, params.kind ?? null, params.cursor ?? null, params.limit),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/events`, {
        params: { limit: params.limit ?? 100, kind: params.kind, cursor: params.cursor },
        signal,
      });
      const d = (res.data ?? {}) as Record<string, unknown>;
      const events = normalizeAccountEvents(d.events);
      return {
        data: {
          netuid,
          event_count: firstFiniteNumber(d.event_count) ?? events.length,
          next_cursor: firstString(d.next_cursor) ?? null,
          measured:
            !d.degraded &&
            d.netuid === netuid &&
            Array.isArray(d.events) &&
            d.events.length === events.length &&
            d.event_count === events.length,
          events,
        },
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_SHORT,
  });

// #1657: per-subnet neuron-registration event volume over a 7d/30d window. A flat
// summary card from the account_events NeuronRegistered stream; counts fall
// through to 0 and the average to null (never NaN) on a cold store or junk cell.
export function normalizeSubnetRegistrations(netuid: number, raw: unknown): SubnetRegistrations {
  const rec = isRecord(raw) ? raw : {};
  return {
    schema_version: firstFiniteNumber(rec.schema_version) ?? 1,
    netuid: firstFiniteNumber(rec.netuid) ?? netuid,
    window: firstString(rec.window) ?? null,
    observed_at: firstString(rec.observed_at) ?? null,
    distinct_registrants: firstFiniteNumber(rec.distinct_registrants) ?? 0,
    registrations: firstFiniteNumber(rec.registrations) ?? 0,
    registrations_per_registrant: firstFiniteNumber(rec.registrations_per_registrant) ?? null,
  };
}

export const subnetRegistrationsQuery = (netuid: number, window = "30d") =>
  queryOptions({
    queryKey: k("subnet-registrations", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetRegistrations>>(
        `/api/v1/subnets/${netuid}/registrations`,
        { params: { window }, signal },
      );
      return {
        data: normalizeSubnetRegistrations(netuid, res.data),
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });

// #1657: per-subnet neuron-deregistration (eviction) event volume over a 7d/30d
// window — the eviction-side complement of the registrations card above.
export function normalizeSubnetDeregistrations(
  netuid: number,
  raw: unknown,
): SubnetDeregistrations {
  const rec = isRecord(raw) ? raw : {};
  return {
    schema_version: firstFiniteNumber(rec.schema_version) ?? 1,
    netuid: firstFiniteNumber(rec.netuid) ?? netuid,
    window: firstString(rec.window) ?? null,
    observed_at: firstString(rec.observed_at) ?? null,
    distinct_deregistered_hotkeys: firstFiniteNumber(rec.distinct_deregistered_hotkeys) ?? 0,
    deregistrations: firstFiniteNumber(rec.deregistrations) ?? 0,
    deregistrations_per_hotkey: firstFiniteNumber(rec.deregistrations_per_hotkey) ?? null,
    events: Array.isArray(rec.events)
      ? rec.events.flatMap((raw): SubnetDeregistrationEvent[] => {
          if (!isRecord(raw)) return [];
          const uid = firstFiniteNumber(raw.uid);
          const block = firstFiniteNumber(raw.block_number);
          const hotkey = firstString(raw.hotkey);
          if (uid == null || block == null || !hotkey) return [];
          const tenure = firstFiniteNumber(raw.tenure_blocks);
          return [
            {
              uid,
              hotkey,
              replaced_by_hotkey: firstString(raw.replaced_by_hotkey) ?? null,
              block_number: block,
              observed_at: firstString(raw.observed_at) ?? null,
              tenure_blocks: tenure != null && tenure > 0 ? tenure : null,
            },
          ];
        })
      : [],
    is_lower_bound:
      isRecord(rec.derivation) && typeof rec.derivation.is_lower_bound === "boolean"
        ? rec.derivation.is_lower_bound
        : null,
  };
}

export const subnetDeregistrationsQuery = (netuid: number, window = "30d") =>
  queryOptions({
    queryKey: k("subnet-deregistrations", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetDeregistrations>>(
        `/api/v1/subnets/${netuid}/deregistrations`,
        { params: { window }, signal },
      );
      return {
        data: normalizeSubnetDeregistrations(netuid, res.data),
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });

/**
 * One registration-cost series.
 *
 * Every field the generated artifact declares is required, so the normalizer
 * supplies a defined value for each rather than widening the type to optional:
 * a partial wire body is a degraded read, and the tile should render a dash
 * from a null rather than branch on `undefined` at every use.
 */
export function normalizeSubnetBurnHistory(netuid: number, raw: unknown): SubnetBurnHistory {
  const d = isRecord(raw) ? raw : {};
  const points = Array.isArray(d.points)
    ? d.points.slice(0, 2_000).flatMap((point) => {
        const p = isRecord(point) ? point : null;
        const burn = p ? coerceFiniteNumber(p.burn_tao) : null;
        const at = p ? coerceString(p.observed_at) : undefined;
        // A point with no price is not a zero-cost registration -- 0 is a real
        // burn (netuid 76 reads a true zero), so an unreadable sample is
        // dropped rather than charted as the cheapest point in the series.
        if (!p || burn == null || !at) return [];
        return [
          {
            burn_tao: burn,
            observed_at: at,
            block_number: coerceFiniteNumber(p.block_number) ?? null,
            epoch_block: coerceFiniteNumber(p.epoch_block) ?? null,
            registered_at_block: coerceFiniteNumber(p.registered_at_block) ?? null,
          },
        ];
      })
    : [];
  return {
    schema_version: coerceFiniteNumber(d.schema_version) ?? 1,
    netuid: coerceFiniteNumber(d.netuid) ?? netuid,
    window: coerceString(d.window) ?? null,
    series: d.series === "timed" || d.series === "metagraph" ? d.series : null,
    next_before: coerceString(d.next_before) ?? null,
    captured_from: coerceString(d.captured_from) ?? null,
    captured_to: coerceString(d.captured_to) ?? null,
    window_truncated: typeof d.window_truncated === "boolean" ? d.window_truncated : null,
    point_count: coerceFiniteNumber(d.point_count) ?? points.length,
    current_burn_tao: coerceFiniteNumber(d.current_burn_tao) ?? null,
    change_tao: coerceFiniteNumber(d.change_tao) ?? null,
    change_pct: coerceFiniteNumber(d.change_pct) ?? null,
    points,
  };
}

/** Registration-cost (SubtensorModule.Burn) series for one subnet. */
export const subnetBurnHistoryQuery = (
  netuid: number,
  window: "24h" | "7d" | "30d" | "90d" | "all" = "7d",
  page: { series?: "timed" | "metagraph"; before?: string; limit?: number } = {},
) =>
  queryOptions({
    queryKey: k("subnet-burn-history", netuid, window, page),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetBurnHistory>>(
        `/api/v1/subnets/${netuid}/burn/history`,
        { params: { window, ...page }, signal },
      );
      return {
        data: normalizeSubnetBurnHistory(netuid, res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetBurnHistory>;
    },
    staleTime: STALE_MED,
  });

/** What a subnet says it takes to participate, and what entry costs (#10932). */
export const subnetCostToParticipateQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-cost-to-participate", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetCostToParticipate>>(
        `/api/v1/subnets/${netuid}/cost-to-participate`,
        { signal },
      );
      return {
        data: {
          netuid,
          entry_cost: res.data?.entry_cost ?? {
            registration_cost_tao: null,
            validator_permit_floor_tao: null,
            validator_earning_floor_tao: null,
          },
          declarations_read: res.data?.declarations_read ?? 0,
          // NOT `?? {}` with empty specs. A missing declaration is null, and an
          // empty spec object would render as a row of dashes that reads like
          // "declared, and needs nothing".
          declared_compute: res.data?.declared_compute ?? {
            miner: null,
            validator: null,
            evidence: null,
          },
          declarations: Array.isArray(res.data?.declarations) ? res.data.declarations : [],
          earnings: res.data?.earnings ?? null,
          not_modelled: Array.isArray(res.data?.not_modelled) ? res.data.not_modelled : [],
        } as SubnetCostToParticipate,
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetCostToParticipate>;
    },
    staleTime: STALE_MED,
  });
