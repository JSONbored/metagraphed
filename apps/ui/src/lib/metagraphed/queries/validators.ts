/** The validator and operator directory. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import {
  serializeOperatorRows,
  operatorNominatorCount,
  shortKey,
  type OperatorRow,
  type SerializedOperatorRow,
} from "../validator-operators";
import { poolValue } from "../validator-principal";
import { QUERY_ENUM_VALIDATORS__SORT } from "@jsonbored/metagraphed";
import type {
  CapitalProvenance,
  ValidatorEconomics,
  ValidatorEconomicsRow,
  ExcludedSubnet,
  GlobalValidator,
  GlobalValidators,
  GlobalValidatorSort,
  OperatorValidator,
} from "../types";
import {
  STALE_SHORT,
  STALE_MED,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  booleanValue,
  isRecord,
  firstString,
  firstFiniteNumber,
  normalizeColdkeyIdentity,
  normalizeGlobalValidatorSubnet,
  capitalProvenance,
} from "./shared";

/**
 * Validator entry economics ranked across subnets (#10300).
 *
 * `excluded` rides along with a reason per subnet. A leaderboard that silently
 * drops the subnets it could not rank reports a subset as the whole -- and the
 * reasons are the interesting part, because "excluded because it has no
 * validators" and "excluded because the read failed" are different facts.
 */
export const validatorEconomicsQuery = (limit = 25) =>
  queryOptions({
    queryKey: k("validators-economics", limit),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/validators/economics?limit=${limit}`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const rows = (Array.isArray(d.rows) ? d.rows : [])
        .map((raw): ValidatorEconomicsRow | null => {
          if (!isRecord(raw)) return null;
          const netuid = firstFiniteNumber(raw.netuid);
          if (netuid === undefined) return null;
          return {
            netuid,
            permit_floor_cost_tao: firstFiniteNumber(raw.permit_floor_cost_tao) ?? null,
            earning_floor_cost_tao: firstFiniteNumber(raw.earning_floor_cost_tao) ?? null,
            permit_to_earning_multiple: firstFiniteNumber(raw.permit_to_earning_multiple) ?? null,
            validator_slots_open: firstFiniteNumber(raw.validator_slots_open) ?? null,
            cap_binding: typeof raw.cap_binding === "boolean" ? raw.cap_binding : null,
            emission_gate_open:
              typeof raw.emission_gate_open === "boolean" ? raw.emission_gate_open : null,
            degraded_reason: firstString(raw.degraded_reason) ?? null,
          };
        })
        .filter((r): r is ValidatorEconomicsRow => r !== null);
      const excluded = (Array.isArray(d.excluded) ? d.excluded : [])
        .map((raw): ExcludedSubnet | null => {
          if (!isRecord(raw)) return null;
          const netuid = firstFiniteNumber(raw.netuid);
          if (netuid === undefined) return null;
          return { netuid, reason: firstString(raw.reason) ?? null };
        })
        .filter((e): e is ExcludedSubnet => e !== null);
      return {
        data: {
          total: firstFiniteNumber(d.total) ?? rows.length,
          tao_weight: firstFiniteNumber(d.tao_weight) ?? null,
          stake_threshold_units: firstFiniteNumber(d.stake_threshold_units) ?? null,
          rows,
          excluded,
        } satisfies ValidatorEconomics,
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });

// The /api/v1/validators route's own published sort enum (#10994), by its
// own export: the keyed QUERY_PARAMETER_ENUMS object would carry every
// route's vocabulary into the global client entry for this one list.
const GLOBAL_VALIDATOR_SORTS = QUERY_ENUM_VALIDATORS__SORT;

function normalizeGlobalValidator(raw: unknown, source: unknown): GlobalValidator | null {
  if (!isRecord(raw)) return null;
  const hotkey = coerceString(raw.hotkey);
  if (!hotkey) return null;
  const subnets = Array.isArray(raw.subnets)
    ? raw.subnets.flatMap((subnet) => {
        const normalized = normalizeGlobalValidatorSubnet(subnet);
        return normalized ? [normalized] : [];
      })
    : [];
  const nullableNum = (value: unknown): number | null =>
    value == null ? null : (coerceFiniteNumber(value) ?? null);
  return {
    hotkey,
    // Always present on the wire (#5166); this builder has no `...raw`
    // spread, so it must be listed explicitly or it silently vanishes.
    featured: booleanValue(raw.featured) ?? false,
    coldkey: typeof raw.coldkey === "string" ? raw.coldkey : null,
    coldkey_identity: normalizeColdkeyIdentity(raw.coldkey_identity),
    coldkey_count: coerceFiniteNumber(raw.coldkey_count) ?? 0,
    subnet_count: coerceFiniteNumber(raw.subnet_count) ?? 0,
    uid_count: coerceFiniteNumber(raw.uid_count) ?? 0,
    take: nullableNum(raw.take),
    // Capital is read only from a response whose capital_source is the stake
    // pools. Older API/cache values priced voting weight as principal, and no
    // other source supports those numbers, even when they are finite.
    total_stake_tao: poolValue(source, raw.total_stake_tao),
    root_stake_tao: poolValue(source, raw.root_stake_tao),
    alpha_stake_tao: poolValue(source, raw.alpha_stake_tao),
    total_emission_tao: coerceFiniteNumber(raw.total_emission_tao) ?? 0,
    nominator_count: nullableNum(raw.nominator_count),
    apy_estimate: poolValue(source, raw.apy_estimate),
    apy_estimate_eligible_subnet_count:
      poolValue(source, raw.apy_estimate_eligible_subnet_count) ?? 0,
    avg_validator_trust: nullableNum(raw.avg_validator_trust),
    max_validator_trust: nullableNum(raw.max_validator_trust),
    // A change in voting weight does not establish realized investment return.
    realized_return_1d: null,
    realized_return_1w: null,
    realized_return_1m: null,
    stake_dominance: poolValue(source, raw.stake_dominance),
    latest_captured_at: typeof raw.latest_captured_at === "string" ? raw.latest_captured_at : null,
    latest_block_number: nullableNum(raw.latest_block_number),
    subnets,
  };
}

export function normalizeGlobalValidators(raw: unknown): GlobalValidators {
  const d = isRecord(raw) ? raw : {};
  const sortRaw = coerceString(d.sort);
  const sort = GLOBAL_VALIDATOR_SORTS.includes(sortRaw as GlobalValidatorSort)
    ? (sortRaw as GlobalValidatorSort)
    : "subnet_count";
  const validators = Array.isArray(d.validators)
    ? d.validators.flatMap((validator) => {
        const normalized = normalizeGlobalValidator(validator, d.capital_source);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    schema_version: coerceFiniteNumber(d.schema_version),
    sort,
    limit: coerceFiniteNumber(d.limit) ?? validators.length,
    validator_count: coerceFiniteNumber(d.validator_count) ?? validators.length,
    captured_at: coerceString(d.captured_at),
    block_number: coerceFiniteNumber(d.block_number),
    ...capitalProvenance(d),
    validators,
  };
}

/**
 * Network-wide validator/operator leaderboard grouped by hotkey.
 *
 * `subnets` — the per-subnet breakdown array — is **66% of every row** (1,090
 * of 1,641 bytes, measured 2026-08-15) and most callers never read it. Passing
 * `subnets: false` drops it during normalization, which keeps it out of the
 * react-query cache and therefore out of the SSR dehydration inlined into the
 * document (#11315).
 *
 * That is the whole cost being paid: `/validators` rendered **50** rows while
 * dehydrating **1,447**, and the resulting 983 KB of inline JSON is decompressed,
 * parsed and deserialised on the main thread of whatever phone loaded the page.
 * The API has no field projection (`?fields=` answers 400), and the fetch itself
 * happens during SSR, so it never crosses the user's wire — dropping the array
 * client-side removes the part the user actually pays for.
 *
 * It is part of the query KEY on purpose: two callers asking for different
 * shapes must not share a cache entry, or whichever ran second would read rows
 * that are missing a field it needs.
 */
export function projectOperatorValidator(validator: GlobalValidator): OperatorValidator {
  return {
    hotkey: validator.hotkey,
    coldkey: validator.coldkey,
    coldkey_count: validator.coldkey_count,
    coldkey_identity:
      validator.coldkey_identity === null
        ? null
        : {
            has_identity: validator.coldkey_identity.has_identity,
            name: validator.coldkey_identity.name,
          },
    subnet_count: validator.subnet_count,
    uid_count: validator.uid_count,
    take: validator.take,
    total_stake_tao: validator.total_stake_tao,
    total_emission_tao: validator.total_emission_tao,
    nominator_count: validator.nominator_count,
    apy_estimate: validator.apy_estimate,
    stake_dominance: validator.stake_dominance,
    subnets: [],
  };
}

export const validatorsQuery = <Projection extends "full" | "operator" = "full">({
  sort = "subnet_count",
  limit = 20,
  subnets = true,
  identity = true,
  projection = "full" as Projection,
}: {
  sort?: GlobalValidatorSort;
  limit?: number;
  subnets?: boolean;
  /**
   * Keep the whole `coldkey_identity` object, or narrow it to the two fields
   * a ranked list reads.
   *
   * Same cost and same fix as `subnets` above: the identity carries nine
   * fields (url, github, image, discord, description, additional, captured_at
   * beyond the name), most of them null and none of them rendered by a hub
   * that only needs "does this key declare a brand, and what is it". Across
   * 1,036 keys that was ~150 KB of the ~1,390 KiB /validators inlines as SSR
   * dehydration (#11616).
   */
  identity?: boolean;
  /** Keep only fields the operator directory and peer ranking actually read. */
  projection?: Projection;
} = {}) =>
  queryOptions({
    queryKey: k("global-validators", sort, limit, subnets, identity, projection),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<GlobalValidators>>("/api/v1/validators", {
        params: { sort, limit },
        signal,
      });
      const data = normalizeGlobalValidators(res.data);
      const projected =
        projection === "operator"
          ? { ...data, validators: data.validators.map(projectOperatorValidator) }
          : subnets && identity
            ? data
            : {
                ...data,
                validators: data.validators.map((v) => ({
                  ...v,
                  ...(subnets ? {} : { subnets: [] }),
                  ...(identity || v.coldkey_identity === null
                    ? {}
                    : {
                        coldkey_identity: {
                          has_identity: v.coldkey_identity.has_identity,
                          name: v.coldkey_identity.name,
                          url: null,
                          github: null,
                          image: null,
                          discord: null,
                          description: null,
                          additional: null,
                          captured_at: null,
                        },
                      }),
                })),
              };
      return {
        data: projected,
        meta: res.meta,
        url: res.url,
      } as ApiResult<
        GlobalValidators<Projection extends "operator" ? OperatorValidator : GlobalValidator>
      >;
    },
    staleTime: STALE_SHORT,
  });

export interface ValidatorOperatorDirectory extends CapitalProvenance {
  operators: SerializedOperatorRow[];
  hotkey_count: number;
  captured_at: string | null;
}

export function normalizeValidatorOperatorDirectory(raw: unknown): ValidatorOperatorDirectory {
  const data = isRecord(raw) ? raw : {};
  const rows: OperatorRow[] = Array.isArray(data.operators)
    ? data.operators.flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const primaryHotkey = firstString(entry.primary_hotkey);
        if (!primaryHotkey) return [];
        const identityName = firstString(entry.identity_name) ?? null;
        const totalStakeTao = poolValue(data.capital_source, entry.total_stake_tao);
        const takeMin = coerceFiniteNumber(entry.take_min) ?? null;
        const takeMax = coerceFiniteNumber(entry.take_max) ?? null;
        const children = Array.isArray(entry.hotkeys)
          ? entry.hotkeys.flatMap((child) => {
              if (!isRecord(child)) return [];
              const childHotkey = firstString(child.hotkey);
              if (!childHotkey) return [];
              return [
                {
                  hotkey: childHotkey,
                  totalStakeTao: poolValue(data.capital_source, child.total_stake_tao),
                  take: coerceFiniteNumber(child.take) ?? null,
                },
              ];
            })
          : [];
        const keys =
          children.length > 0
            ? children
            : [{ hotkey: primaryHotkey, totalStakeTao, take: takeMin }];
        const keyCount = coerceFiniteNumber(entry.hotkey_count) ?? keys.length;
        return [
          {
            key: firstString(entry.operator_id) ?? `hotkey:${primaryHotkey}`,
            name: identityName ?? shortKey(primaryHotkey),
            named: identityName !== null,
            keys,
            keyCount,
            primaryHotkey,
            coldkey: firstString(entry.coldkey) ?? null,
            totalStakeTao,
            totalEmissionTao: coerceFiniteNumber(entry.total_emission_tao) ?? 0,
            nominators: operatorNominatorCount(
              coerceFiniteNumber(entry.nominator_count) ?? null,
              Math.max(keyCount, keys.length),
            ),
            memberships: coerceFiniteNumber(entry.membership_count) ?? 0,
            uidCount: coerceFiniteNumber(entry.uid_count) ?? 0,
            takeMin,
            takeMax,
            apyEstimate: poolValue(data.capital_source, entry.apy_estimate),
            dominance: poolValue(data.capital_source, entry.stake_dominance),
          },
        ];
      })
    : [];
  return {
    operators: serializeOperatorRows(rows),
    hotkey_count: coerceFiniteNumber(data.validator_count) ?? 0,
    captured_at: firstString(data.captured_at)?.trim() || null,
    ...capitalProvenance(data),
  };
}

/**
 * The network-wide directory in the shape `/validators` actually renders.
 *
 * The data API now aggregates the rich per-hotkey leaderboard before this
 * request crosses the service boundary. The query still serializes the
 * readable operator objects into field-name-free tuples before React Query
 * dehydrates them, keeping both the upstream response and the HTML compact.
 */
export const validatorOperatorDirectoryQuery = () =>
  queryOptions({
    queryKey: k("validator-operator-directory"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/validators/operators", { signal });
      return {
        data: normalizeValidatorOperatorDirectory(res.data),
        meta: res.meta,
        url: res.url,
      } satisfies ApiResult<ValidatorOperatorDirectory>;
    },
    staleTime: STALE_SHORT,
  });
