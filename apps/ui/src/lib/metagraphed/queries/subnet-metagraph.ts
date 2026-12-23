/** Every neuron of one subnet, and how its scores spread. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import type { SubnetMetagraph, ScoreDistribution, SubnetPerformance } from "../types";
import { normalizeConcentrationMetrics } from "./concentration";
import { normalizeNeuronRows } from "./neurons";
import {
  STALE_SHORT,
  STALE_MED,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  isRecord,
} from "./shared";

function normalizeSubnetMetagraph(netuid: number, raw: unknown): SubnetMetagraph {
  const d = isRecord(raw) ? raw : {};
  const neurons = normalizeNeuronRows(d.neurons);
  return {
    netuid: coerceFiniteNumber(d.netuid) ?? netuid,
    neuron_count: coerceFiniteNumber(d.neuron_count) ?? neurons.length,
    captured_at: coerceString(d.captured_at),
    block_number: coerceFiniteNumber(d.block_number),
    neurons,
  };
}

/** Full metagraph snapshot — all neurons with stake/emission/rank/trust/permit. */
export const subnetMetagraphQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-metagraph", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetMetagraph>>(`/api/v1/subnets/${netuid}/metagraph`, {
        signal,
      });
      return {
        data: normalizeSubnetMetagraph(netuid, res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetMetagraph>;
    },
    staleTime: STALE_SHORT,
  });

// #3477: reward-distribution + score-spread for one subnet — the reward-flow
// twin of the stake/emission concentration above. /performance reuses the same
// ConcentrationMetrics scorecard (Gini/HHI/Nakamoto/top-share) over incentive +
// dividends, and adds the 0-1 trust/consensus/validator_trust score spread.
function normalizeScoreDistribution(raw: unknown): ScoreDistribution | undefined {
  if (!isRecord(raw)) return undefined;
  const nullableNum = (v: unknown): number | null => coerceFiniteNumber(v) ?? null;
  return {
    count: coerceFiniteNumber(raw.count),
    mean: nullableNum(raw.mean),
    min: nullableNum(raw.min),
    max: nullableNum(raw.max),
    p10: nullableNum(raw.p10),
    p25: nullableNum(raw.p25),
    p50: nullableNum(raw.p50),
    p75: nullableNum(raw.p75),
    p90: nullableNum(raw.p90),
  };
}

function normalizeSubnetPerformance(netuid: number, raw: unknown): SubnetPerformance {
  const d = isRecord(raw) ? raw : {};
  return {
    netuid: coerceFiniteNumber(d.netuid) ?? netuid,
    neuron_count: coerceFiniteNumber(d.neuron_count),
    active_count: coerceFiniteNumber(d.active_count),
    validator_count: coerceFiniteNumber(d.validator_count),
    captured_at: coerceString(d.captured_at),
    incentive: normalizeConcentrationMetrics(d.incentive),
    dividends: normalizeConcentrationMetrics(d.dividends),
    trust: normalizeScoreDistribution(d.trust),
    consensus: normalizeScoreDistribution(d.consensus),
    validator_trust: normalizeScoreDistribution(d.validator_trust),
  };
}

/** Reward-distribution scorecard (incentive/dividends concentration + trust/consensus spread). */
export const subnetPerformanceQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-performance", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetPerformance>>(
        `/api/v1/subnets/${netuid}/performance`,
        { signal },
      );
      return {
        data: normalizeSubnetPerformance(netuid, res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetPerformance>;
    },
    staleTime: STALE_MED,
  });
