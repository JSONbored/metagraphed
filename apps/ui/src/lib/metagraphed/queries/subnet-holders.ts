/** Holders and concentration of one subnet. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import type {
  SubnetHolderEntry,
  SubnetHolders,
  SubnetConcentration,
  ConcentrationHistoryPoint,
  SubnetConcentrationHistory,
} from "../types";
import { normalizeConcentrationMetrics } from "./concentration";
import {
  STALE_MED,
  MAX_HISTORY_POINTS,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  isRecord,
  firstString,
  firstFiniteNumber,
} from "./shared";

// A well-formed holder row, or null to drop a malformed one rather than
// poisoning the whole leaderboard -- mirrors normalizeSubnetConvictionEntry.
//
// `alpha` defaults to 0 because a row that reached here named a coldkey, and a
// holder with an unreadable amount is still a holder. The two SHARE fields do
// NOT default: null means "no share to state" (the subnet's measured total is
// zero) and 0 would claim the holder owns none of it.
export function normalizeSubnetHolderEntry(raw: unknown): SubnetHolderEntry | null {
  if (!isRecord(raw)) return null;
  const coldkey = firstString(raw.coldkey);
  if (!coldkey) return null;
  return {
    coldkey,
    alpha: coerceFiniteNumber(raw.alpha) ?? 0,
    share_of_total: firstFiniteNumber(raw.share_of_total) ?? null,
    hotkey_count: firstFiniteNumber(raw.hotkey_count) ?? null,
  };
}

// Cold/absent store, a DECLINE, and a subnet with genuinely no holders all
// yield a schema-stable card -- never throws.
//
// THE AGGREGATES STAY NULL WHEN THEY ARE NULL. `?? 0` on any of them would turn
// "we could not rank this subnet" into "this subnet has 0 holders holding 0
// alpha", which is the exact confusion the route's `degraded` block exists to
// prevent, recreated one layer up. `degraded` is preserved verbatim for the
// same reason: it is the only thing distinguishing a decline from a
// measurement, since both carry an empty `holders`.
export function normalizeSubnetHolders(netuid: number, raw: unknown): SubnetHolders {
  const d = isRecord(raw) ? raw : {};
  const holders = Array.isArray(d.holders)
    ? d.holders.map(normalizeSubnetHolderEntry).filter((e): e is SubnetHolderEntry => e != null)
    : [];
  const c = isRecord(d.concentration) ? d.concentration : {};
  const reason = isRecord(d.degraded) ? firstString(d.degraded.reason) : null;
  return {
    schema_version: firstFiniteNumber(d.schema_version) ?? 1,
    netuid: firstFiniteNumber(d.netuid) ?? netuid,
    limit: firstFiniteNumber(d.limit) ?? null,
    holder_count: firstFiniteNumber(d.holder_count) ?? null,
    total_alpha: firstFiniteNumber(d.total_alpha) ?? null,
    concentration: {
      top5_share: firstFiniteNumber(c.top5_share) ?? null,
      top10_share: firstFiniteNumber(c.top10_share) ?? null,
      top20_share: firstFiniteNumber(c.top20_share) ?? null,
    },
    captured_at: firstString(d.captured_at) ?? null,
    positions_captured_at: firstString(d.positions_captured_at) ?? null,
    holders,
    degraded: reason ? { reason } : null,
  };
}

/** The holders route's own ceiling (its `limit` maximum). */
export const HOLDER_LIMIT = 100;

// GET /api/v1/subnets/{netuid}/holders (#9557): who owns this subnet's alpha,
// ranked by alpha held, INCLUDING alpha staked to hotkeys that hold no UID on
// the subnet -- the part /concentration cannot see, since it reads registered
// UIDs' stake. Declines rather than serving an empty ranking while the pool
// ledger is unproven, so `degraded` has to survive normalization.
export const subnetHoldersQuery = (netuid: number, limit?: number) =>
  queryOptions({
    queryKey: k("subnet-holders", netuid, limit ?? null),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetHolders>>(`/api/v1/subnets/${netuid}/holders`, {
        params: limit == null ? undefined : { limit: String(limit) },
        signal,
      });
      return { data: normalizeSubnetHolders(netuid, res.data), meta: res.meta, url: res.url };
    },
    staleTime: STALE_MED,
  });

function normalizeSubnetConcentration(netuid: number, raw: unknown): SubnetConcentration {
  const d = isRecord(raw) ? raw : {};
  return {
    netuid: coerceFiniteNumber(d.netuid) ?? netuid,
    neuron_count: coerceFiniteNumber(d.neuron_count),
    entity_count: coerceFiniteNumber(d.entity_count),
    uids_per_entity: coerceFiniteNumber(d.uids_per_entity),
    captured_at: coerceString(d.captured_at),
    stake: normalizeConcentrationMetrics(d.stake),
    emission: normalizeConcentrationMetrics(d.emission),
    entity_stake: normalizeConcentrationMetrics(d.entity_stake),
    entity_emission: normalizeConcentrationMetrics(d.entity_emission),
    validator_stake: normalizeConcentrationMetrics(d.validator_stake),
  };
}

function normalizeConcentrationHistoryPoint(raw: unknown): ConcentrationHistoryPoint | undefined {
  if (!isRecord(raw)) return undefined;
  const snapshotDate = coerceString(raw.snapshot_date);
  if (!snapshotDate) return undefined;
  // Nullable-by-design: the early window has no stake metrics yet — keep null
  // (not undefined) so the chart can render a gap rather than dropping the day.
  const nullableNum = (v: unknown): number | null => coerceFiniteNumber(v) ?? null;
  return {
    ...(raw as object),
    snapshot_date: snapshotDate,
    neuron_count: coerceFiniteNumber(raw.neuron_count),
    stake_gini: nullableNum(raw.stake_gini),
    stake_nakamoto_coefficient: nullableNum(raw.stake_nakamoto_coefficient),
    stake_top_10pct_share: nullableNum(raw.stake_top_10pct_share),
    emission_gini: nullableNum(raw.emission_gini),
    emission_nakamoto_coefficient: nullableNum(raw.emission_nakamoto_coefficient),
    emission_top_10pct_share: nullableNum(raw.emission_top_10pct_share),
  };
}

function normalizeSubnetConcentrationHistory(
  netuid: number,
  raw: unknown,
): SubnetConcentrationHistory {
  const d = isRecord(raw) ? raw : {};
  const points = Array.isArray(d.points)
    ? d.points.slice(-MAX_HISTORY_POINTS).flatMap((point) => {
        const normalized = normalizeConcentrationHistoryPoint(point);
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

/** Stake/emission concentration metrics (Gini, HHI, Nakamoto, top-pct shares). */
export const subnetConcentrationQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-concentration", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetConcentration>>(
        `/api/v1/subnets/${netuid}/concentration`,
        { signal },
      );
      return {
        data: normalizeSubnetConcentration(netuid, res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetConcentration>;
    },
    staleTime: STALE_MED,
  });

/** Daily concentration drift (stake/emission Gini, Nakamoto, top-10% share). */
export const subnetConcentrationHistoryQuery = (
  netuid: number,
  window: "7d" | "30d" | "90d" = "30d",
) =>
  queryOptions({
    queryKey: k("subnet-concentration-history", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetConcentrationHistory>>(
        `/api/v1/subnets/${netuid}/concentration/history`,
        { params: { window }, signal },
      );
      return {
        data: normalizeSubnetConcentrationHistory(netuid, res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetConcentrationHistory>;
    },
    staleTime: STALE_MED,
  });
