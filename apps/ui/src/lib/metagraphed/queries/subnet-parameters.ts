/** Hyperparameters and daily performance history of one subnet. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import type {
  SubnetHyperparameters,
  SubnetHyperparametersDetail,
  SubnetHyperparamsHistory,
  SubnetHyperparamsHistoryEntry,
  SubnetValidatorEconomicsPoint,
  SubnetEmissionPipelineHistory,
  SubnetEmissionPipelinePoint,
  PerformanceHistoryPoint,
  SubnetPerformanceHistory,
  YieldHistoryPoint,
  SubnetYieldHistory,
} from "../types";
import {
  STALE_MED,
  MAX_HISTORY_POINTS,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  booleanValue,
  isRecord,
  firstString,
  firstFiniteNumber,
} from "./shared";

/** The same thresholds over time, so a reader sees which way they are moving. */
export const subnetValidatorEconomicsHistoryQuery = (netuid: number, window: string) =>
  queryOptions({
    queryKey: k("subnet-validator-economics-history", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<{ points?: unknown }>(
        `/api/v1/subnets/${netuid}/validator-economics/history?window=${encodeURIComponent(window)}`,
        { signal },
      );
      const raw = isRecord(res.data) ? res.data.points : null;
      const points = (Array.isArray(raw) ? raw : [])
        .map(normalizeValidatorEconomicsPoint)
        .filter((p): p is SubnetValidatorEconomicsPoint => p !== null);
      return { data: points, meta: res.meta, url: res.url };
    },
    staleTime: STALE_MED,
  });

function normalizeValidatorEconomicsPoint(raw: unknown): SubnetValidatorEconomicsPoint | null {
  if (!isRecord(raw)) return null;
  // A point with no date cannot be placed on a timeline, so it is dropped
  // rather than rendered at an arbitrary position.
  const date = firstString(raw.snapshot_date);
  if (date === null || date === undefined) return null;
  return {
    snapshot_date: date,
    permit_floor_alpha: firstFiniteNumber(raw.permit_floor_alpha) ?? null,
    earning_floor_alpha: firstFiniteNumber(raw.earning_floor_alpha) ?? null,
    validators_permitted: firstFiniteNumber(raw.validators_permitted) ?? null,
    validators_earning: firstFiniteNumber(raw.validators_earning) ?? null,
    emission_gate_open: typeof raw.emission_gate_open === "boolean" ? raw.emission_gate_open : null,
  };
}

/**
 * The emission pipeline over time (#10300).
 *
 * `point_count` and `distinct_observations` are DIFFERENT numbers, and the gap
 * between them is the whole reason this surface publishes both. A day whose
 * `repeats_previous_observation` is true carried the previous reading forward
 * rather than measuring a new one -- so a flat stretch of the series can mean
 * "the pipeline did not move" or "the lane did not run", and only this flag
 * tells the two apart. Charting every point as a measurement would render the
 * second as the first.
 */
export const subnetEmissionPipelineHistoryQuery = (netuid: number, window: string) =>
  queryOptions({
    queryKey: k("subnet-emission-pipeline-history", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/emission-pipeline/history?window=${encodeURIComponent(window)}`,
        { signal },
      );
      return {
        data: normalizeEmissionPipelineHistory(res.data),
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });

function normalizeEmissionPipelineHistory(raw: unknown): SubnetEmissionPipelineHistory {
  const d = isRecord(raw) ? raw : {};
  const points = (Array.isArray(d.points) ? d.points : [])
    .map(normalizeEmissionPipelinePoint)
    .filter((p): p is SubnetEmissionPipelinePoint => p !== null);
  return {
    netuid: firstFiniteNumber(d.netuid) ?? null,
    window: firstString(d.window) ?? null,
    point_count: firstFiniteNumber(d.point_count) ?? points.length,
    // NOT defaulted to point_count. Falling back to the number of points would
    // assert every day was independently observed, which is the one claim this
    // field exists to let a reader check.
    distinct_observations: firstFiniteNumber(d.distinct_observations) ?? null,
    oldest_day: firstString(d.oldest_day) ?? null,
    newest_day: firstString(d.newest_day) ?? null,
    first_captured_day: firstString(d.first_captured_day) ?? null,
    points,
  };
}

function normalizeEmissionPipelinePoint(raw: unknown): SubnetEmissionPipelinePoint | null {
  if (!isRecord(raw)) return null;
  const day = firstString(raw.day);
  if (!day) return null;
  return {
    day,
    pipeline_block: firstFiniteNumber(raw.pipeline_block) ?? null,
    // A carried-forward day, not a fresh reading. Defaulting the unknown
    // direction to `false` would silently promote it to a measurement.
    repeats_previous_observation:
      typeof raw.repeats_previous_observation === "boolean"
        ? raw.repeats_previous_observation
        : null,
    captured_at: firstString(raw.captured_at) ?? null,
    emission_share: firstFiniteNumber(raw.emission_share) ?? null,
    alpha_price_tao: firstFiniteNumber(raw.alpha_price_tao) ?? null,
    tao_in_pool_tao: firstFiniteNumber(raw.tao_in_pool_tao) ?? null,
    tao_in_emission_tao: firstFiniteNumber(raw.tao_in_emission_tao) ?? null,
    miner_burned_fraction: firstFiniteNumber(raw.miner_burned_fraction) ?? null,
    emission_enabled: typeof raw.emission_enabled === "boolean" ? raw.emission_enabled : null,
  };
}

// One subnet's consensus/economic/governance hyperparameters (#4307/1.4),
// refreshed daily from the subnet_hyperparams store. Cold/absent snapshot ->
// hyperparameters: null, never an error.
function normalizeSubnetHyperparameters(raw: unknown): SubnetHyperparameters | null {
  if (!isRecord(raw)) return null;
  return {
    kappa_ratio: firstFiniteNumber(raw.kappa_ratio) ?? null,
    immunity_period: firstFiniteNumber(raw.immunity_period) ?? null,
    min_allowed_weights: firstFiniteNumber(raw.min_allowed_weights) ?? null,
    max_weight_limit_ratio: firstFiniteNumber(raw.max_weight_limit_ratio) ?? null,
    tempo: firstFiniteNumber(raw.tempo) ?? null,
    weights_version: firstFiniteNumber(raw.weights_version) ?? null,
    weights_rate_limit: firstFiniteNumber(raw.weights_rate_limit) ?? null,
    activity_cutoff: firstFiniteNumber(raw.activity_cutoff) ?? null,
    activity_cutoff_factor: firstFiniteNumber(raw.activity_cutoff_factor) ?? null,
    registration_allowed: booleanValue(raw.registration_allowed) ?? false,
    target_regs_per_interval: firstFiniteNumber(raw.target_regs_per_interval) ?? null,
    min_burn_tao: firstFiniteNumber(raw.min_burn_tao) ?? null,
    max_burn_tao: firstFiniteNumber(raw.max_burn_tao) ?? null,
    burn_half_life: firstFiniteNumber(raw.burn_half_life) ?? null,
    burn_increase_mult: firstFiniteNumber(raw.burn_increase_mult) ?? null,
    bonds_moving_avg_raw: firstFiniteNumber(raw.bonds_moving_avg_raw) ?? null,
    max_regs_per_block: firstFiniteNumber(raw.max_regs_per_block) ?? null,
    serving_rate_limit: firstFiniteNumber(raw.serving_rate_limit) ?? null,
    max_validators: firstFiniteNumber(raw.max_validators) ?? null,
    commit_reveal_period: firstFiniteNumber(raw.commit_reveal_period) ?? null,
    commit_reveal_enabled: booleanValue(raw.commit_reveal_enabled) ?? false,
    alpha_high_ratio: firstFiniteNumber(raw.alpha_high_ratio) ?? null,
    alpha_low_ratio: firstFiniteNumber(raw.alpha_low_ratio) ?? null,
    liquid_alpha_enabled: booleanValue(raw.liquid_alpha_enabled) ?? false,
    alpha_sigmoid_steepness: firstFiniteNumber(raw.alpha_sigmoid_steepness) ?? null,
    yuma_version: firstFiniteNumber(raw.yuma_version) ?? null,
    subnet_is_active: booleanValue(raw.subnet_is_active) ?? false,
    transfers_enabled: booleanValue(raw.transfers_enabled) ?? false,
    bonds_reset_enabled: booleanValue(raw.bonds_reset_enabled) ?? false,
    user_liquidity_enabled: booleanValue(raw.user_liquidity_enabled) ?? false,
    owner_cut_enabled: booleanValue(raw.owner_cut_enabled) ?? false,
    owner_cut_auto_lock_enabled: booleanValue(raw.owner_cut_auto_lock_enabled) ?? false,
    min_childkey_take_ratio: firstFiniteNumber(raw.min_childkey_take_ratio) ?? null,
  };
}

export const subnetHyperparametersQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-hyperparameters", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/subnets/${netuid}/hyperparameters`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          schema_version: firstFiniteNumber(d.schema_version) ?? undefined,
          netuid,
          captured_at: firstString(d.captured_at) ?? null,
          block_number: firstFiniteNumber(d.block_number) ?? null,
          hyperparameters: normalizeSubnetHyperparameters(d.hyperparameters),
          settings: isRecord(d.settings) ? d.settings : null,
        } as SubnetHyperparametersDetail,
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetHyperparametersDetail>;
    },
    staleTime: STALE_MED,
  });

// #4309/1.6: one historic hyperparameter snapshot in a subnet's append-only
// change timeline. Discarded (like the sibling identity-history normalizer)
// when the stable `hyperparams_hash` keyset anchor is missing.
function normalizeSubnetHyperparamsHistoryEntry(
  raw: unknown,
): SubnetHyperparamsHistoryEntry | null {
  if (!isRecord(raw)) return null;
  const hash = firstString(raw.hyperparams_hash);
  if (hash == null) return null;
  return {
    block_number: firstFiniteNumber(raw.block_number) ?? null,
    observed_at: firstString(raw.observed_at) ?? null,
    hyperparameters: normalizeSubnetHyperparameters(raw.hyperparameters),
    hyperparams_hash: hash,
  };
}

const MAX_SUBNET_HYPERPARAMS_HISTORY_ENTRIES = 1000;

function normalizeSubnetHyperparamsHistory(netuid: number, raw: unknown): SubnetHyperparamsHistory {
  const rec = isRecord(raw) ? raw : {};
  const entries = (Array.isArray(rec.entries) ? rec.entries : [])
    .map(normalizeSubnetHyperparamsHistoryEntry)
    .filter((entry): entry is SubnetHyperparamsHistoryEntry => entry != null)
    .slice(0, MAX_SUBNET_HYPERPARAMS_HISTORY_ENTRIES);
  return {
    schema_version: firstFiniteNumber(rec.schema_version) ?? 1,
    netuid: firstFiniteNumber(rec.netuid) ?? netuid,
    entry_count: firstFiniteNumber(rec.entry_count) ?? entries.length,
    entries,
    limit: firstFiniteNumber(rec.limit) ?? null,
    offset: firstFiniteNumber(rec.offset) ?? null,
    next_cursor: firstString(rec.next_cursor) ?? null,
  };
}

// GET /api/v1/subnets/{netuid}/hyperparameters/history (#4309/1.6): append-only
// hyperparameter-change timeline for one subnet, newest first, from the
// subnet_hyperparams_history Postgres tier. Forward-only — rows only exist
// from when the diff-on-change write started running.
export const subnetHyperparamsHistoryQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-hyperparams-history", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetHyperparamsHistory>>(
        `/api/v1/subnets/${netuid}/hyperparameters/history`,
        { signal },
      );
      return {
        data: normalizeSubnetHyperparamsHistory(netuid, res.data),
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });

function normalizePerformanceHistoryPoint(raw: unknown): PerformanceHistoryPoint | undefined {
  if (!isRecord(raw)) return undefined;
  const snapshotDate = coerceString(raw.snapshot_date);
  if (!snapshotDate) return undefined;
  // Nullable-by-design: the early window has no reward metrics yet — keep null
  // (not undefined) so the chart can render a gap rather than dropping the day.
  const nullableNum = (v: unknown): number | null => coerceFiniteNumber(v) ?? null;
  return {
    ...(raw as object),
    snapshot_date: snapshotDate,
    neuron_count: coerceFiniteNumber(raw.neuron_count),
    active_count: coerceFiniteNumber(raw.active_count),
    validator_count: coerceFiniteNumber(raw.validator_count),
    incentive_gini: nullableNum(raw.incentive_gini),
    incentive_nakamoto_coefficient: nullableNum(raw.incentive_nakamoto_coefficient),
    incentive_top_10pct_share: nullableNum(raw.incentive_top_10pct_share),
    dividends_gini: nullableNum(raw.dividends_gini),
    dividends_nakamoto_coefficient: nullableNum(raw.dividends_nakamoto_coefficient),
    dividends_top_10pct_share: nullableNum(raw.dividends_top_10pct_share),
    trust_mean: nullableNum(raw.trust_mean),
    trust_median: nullableNum(raw.trust_median),
    consensus_mean: nullableNum(raw.consensus_mean),
    consensus_median: nullableNum(raw.consensus_median),
    validator_trust_mean: nullableNum(raw.validator_trust_mean),
    validator_trust_median: nullableNum(raw.validator_trust_median),
  };
}

function normalizeSubnetPerformanceHistory(netuid: number, raw: unknown): SubnetPerformanceHistory {
  const d = isRecord(raw) ? raw : {};
  const points = Array.isArray(d.points)
    ? d.points.slice(-MAX_HISTORY_POINTS).flatMap((point) => {
        const normalized = normalizePerformanceHistoryPoint(point);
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

/** Daily reward-flow drift (incentive/dividends Gini/Nakamoto/top-10%, trust/consensus mean/median). */
export const subnetPerformanceHistoryQuery = (
  netuid: number,
  window: "7d" | "30d" | "90d" = "30d",
) =>
  queryOptions({
    queryKey: k("subnet-performance-history", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetPerformanceHistory>>(
        `/api/v1/subnets/${netuid}/performance/history`,
        { params: { window }, signal },
      );
      return {
        data: normalizeSubnetPerformanceHistory(netuid, res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetPerformanceHistory>;
    },
    staleTime: STALE_MED,
  });

function normalizeYieldHistoryPoint(raw: unknown): YieldHistoryPoint | undefined {
  if (!isRecord(raw)) return undefined;
  const snapshotDate = coerceString(raw.snapshot_date);
  if (!snapshotDate) return undefined;
  const nullableNum = (v: unknown): number | null => coerceFiniteNumber(v) ?? null;
  return {
    ...(raw as object),
    snapshot_date: snapshotDate,
    neuron_count: coerceFiniteNumber(raw.neuron_count),
    validator_count: coerceFiniteNumber(raw.validator_count),
    yield_count: coerceFiniteNumber(raw.yield_count),
    subnet_yield: nullableNum(raw.subnet_yield),
    mean_yield: nullableNum(raw.mean_yield),
    median_yield: nullableNum(raw.median_yield),
    p25_yield: nullableNum(raw.p25_yield),
    p75_yield: nullableNum(raw.p75_yield),
    p90_yield: nullableNum(raw.p90_yield),
  };
}

function normalizeSubnetYieldHistory(netuid: number, raw: unknown): SubnetYieldHistory {
  const d = isRecord(raw) ? raw : {};
  const points = Array.isArray(d.points)
    ? d.points.slice(-MAX_HISTORY_POINTS).flatMap((point) => {
        const normalized = normalizeYieldHistoryPoint(point);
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

/** Daily emission-yield distribution drift (subnet/mean/median/percentile yields). */
export const subnetYieldHistoryQuery = (netuid: number, window: "7d" | "30d" | "90d" = "30d") =>
  queryOptions({
    queryKey: k("subnet-yield-history", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetYieldHistory>>(
        `/api/v1/subnets/${netuid}/yield/history`,
        { params: { window }, signal },
      );
      return {
        data: normalizeSubnetYieldHistory(netuid, res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetYieldHistory>;
    },
    staleTime: STALE_MED,
  });
