/** Weight setters and the weight matrix of one subnet. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import type {
  SubnetWeightSetter,
  SubnetWeightSetters,
  SubnetWeightMatrix,
  WeightMatrixReceived,
  WeightMatrixSetter,
  WeightMatrixShare,
  WeightMatrixVector,
  WeightMatrixVectorTarget,
} from "../types";
import {
  STALE_MED,
  metagraphedQueryKey as k,
  isRecord,
  firstString,
  firstFiniteNumber,
  nonNegativeInteger,
} from "./shared";

// One validator's weight-setting row (#1657). Identified by hotkey or uid — a row
// with neither is dropped; the count falls through to 0 and share to null on junk.
export function normalizeSubnetWeightSetter(raw: unknown): SubnetWeightSetter | null {
  if (!isRecord(raw)) return null;
  const hotkey = firstString(raw.hotkey) ?? null;
  const uid = firstFiniteNumber(raw.uid) ?? null;
  if (hotkey == null && uid == null) return null;
  return {
    hotkey,
    uid,
    weight_sets: firstFiniteNumber(raw.weight_sets) ?? 0,
    share: firstFiniteNumber(raw.share) ?? null,
    first_set_at: firstString(raw.first_set_at) ?? null,
    last_set_at: firstString(raw.last_set_at) ?? null,
    seconds_since_last_set: nonNegativeOrNull(raw.seconds_since_last_set),
    tempos_since_last_set: nonNegativeOrNull(raw.tempos_since_last_set),
    overdue: typeof raw.overdue === "boolean" ? raw.overdue : null,
  };
}

// A gap or count the route computes is never negative: a negative or junk cell is
// unknown, not a setter that set weights in the future.
function nonNegativeOrNull(value: unknown): number | null {
  const n = firstFiniteNumber(value);
  return n != null && n >= 0 ? n : null;
}

const MAX_SUBNET_WEIGHT_SETTERS = 256;

function normalizeSubnetWeightSetters(netuid: number, raw: unknown): SubnetWeightSetters {
  const rec = isRecord(raw) ? raw : {};
  const setters = (Array.isArray(rec.setters) ? rec.setters : [])
    .map(normalizeSubnetWeightSetter)
    .filter((setter): setter is SubnetWeightSetter => setter != null)
    .slice(0, MAX_SUBNET_WEIGHT_SETTERS);
  return {
    schema_version: firstFiniteNumber(rec.schema_version) ?? 1,
    netuid: firstFiniteNumber(rec.netuid) ?? netuid,
    window: firstString(rec.window) ?? null,
    observed_at: firstString(rec.observed_at) ?? null,
    distinct_setters: firstFiniteNumber(rec.distinct_setters) ?? 0,
    weight_sets: firstFiniteNumber(rec.weight_sets) ?? 0,
    setter_count: firstFiniteNumber(rec.setter_count) ?? setters.length,
    tempo: nonNegativeOrNull(rec.tempo),
    overdue_tempo_multiple: nonNegativeOrNull(rec.overdue_tempo_multiple),
    overdue_setter_count: nonNegativeOrNull(rec.overdue_setter_count),
    setters,
  };
}

// #1657: per-subnet weight-setters leaderboard over a 7d/30d window — the
// individual validators behind the subnet's WeightsSet activity, newest first.
export const subnetWeightSettersQuery = (netuid: number, window = "30d") =>
  queryOptions({
    queryKey: k("subnet-weight-setters", netuid, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetWeightSetters>>(
        `/api/v1/subnets/${netuid}/weights/setters`,
        { params: { window }, signal },
      );
      return {
        data: normalizeSubnetWeightSetters(netuid, res.data),
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });

/** A share in [0, 1], or null. */
function shareOf(value: unknown): number | null {
  const share = firstFiniteNumber(value);
  return share !== undefined && share >= 0 && share <= 1 ? share : null;
}

function normalizeWeightMatrixShare(raw: unknown): WeightMatrixShare | null {
  if (!isRecord(raw)) return null;
  const uid = nonNegativeInteger(raw.uid);
  const share = shareOf(raw.share);
  return uid === null || share === null ? null : { uid, share };
}

function normalizeWeightMatrixSetter(raw: unknown): WeightMatrixSetter | null {
  if (!isRecord(raw)) return null;
  const uid = nonNegativeInteger(raw.uid);
  const targetCount = nonNegativeInteger(raw.target_count);
  if (uid === null || targetCount === null) return null;
  return {
    uid,
    hotkey: firstString(raw.hotkey) ?? null,
    target_count: targetCount,
    self_share: shareOf(raw.self_share),
    max_share: shareOf(raw.max_share),
    entropy: shareOf(raw.entropy),
    top_targets: (Array.isArray(raw.top_targets) ? raw.top_targets : [])
      .map(normalizeWeightMatrixShare)
      .filter((row): row is WeightMatrixShare => row !== null),
  };
}

function normalizeWeightMatrixReceived(raw: unknown): WeightMatrixReceived | null {
  if (!isRecord(raw)) return null;
  const uid = nonNegativeInteger(raw.uid);
  const setterCount = nonNegativeInteger(raw.setter_count);
  const shareSum = firstFiniteNumber(raw.share_sum);
  const meanShare = shareOf(raw.mean_share);
  const maxShare = shareOf(raw.max_share);
  if (uid === null || setterCount === null || shareSum === undefined || shareSum < 0) return null;
  if (meanShare === null || maxShare === null) return null;
  return {
    uid,
    setter_count: setterCount,
    share_sum: shareSum,
    mean_share: meanShare,
    max_share: maxShare,
  };
}

function normalizeWeightMatrixVector(raw: unknown): WeightMatrixVector | null {
  if (!isRecord(raw)) return null;
  const setterUid = nonNegativeInteger(raw.setter_uid);
  if (setterUid === null) return null;
  const targets = (Array.isArray(raw.targets) ? raw.targets : [])
    .map((entry): WeightMatrixVectorTarget | null => {
      if (!isRecord(entry)) return null;
      const uid = nonNegativeInteger(entry.uid);
      const weight = nonNegativeInteger(entry.weight);
      const share = shareOf(entry.share);
      if (uid === null || weight === null || share === null) return null;
      return { uid, weight, share, self: entry.self === true };
    })
    .filter((row): row is WeightMatrixVectorTarget => row !== null);
  return { setter_uid: setterUid, hotkey: firstString(raw.hotkey) ?? null, targets };
}

/** One subnet's weight matrix: every validator's current mechanism-0 weights
 * as shares, and what each UID receives across them. `setter` adds that UID's
 * whole vector. A null setter_count is the decline, read as `degraded`. */
export const subnetWeightMatrixQuery = (netuid: number, setter?: number) =>
  queryOptions({
    queryKey: k("subnet-weight-matrix", netuid, setter ?? null),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/subnets/${netuid}/weight-matrix`, {
        params: { setter },
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const setterCount = nonNegativeInteger(d.setter_count);
      const degraded = setterCount === null || isRecord(d.degraded);
      return {
        data: {
          netuid: nonNegativeInteger(d.netuid) ?? netuid,
          observed_at: firstString(d.observed_at) ?? null,
          setter_count: setterCount,
          target_count: nonNegativeInteger(d.target_count),
          truncated: d.truncated === true,
          degraded,
          setters: degraded
            ? []
            : (Array.isArray(d.setters) ? d.setters : [])
                .map(normalizeWeightMatrixSetter)
                .filter((row): row is WeightMatrixSetter => row !== null),
          received: degraded
            ? []
            : (Array.isArray(d.received) ? d.received : [])
                .map(normalizeWeightMatrixReceived)
                .filter((row): row is WeightMatrixReceived => row !== null),
          vector: degraded ? null : normalizeWeightMatrixVector(d.vector),
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetWeightMatrix>;
    },
    staleTime: STALE_MED,
  });
