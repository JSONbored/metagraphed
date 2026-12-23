/** Side-by-side subnet and validator comparison. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../client";
import { poolValue } from "../validator-principal";
import type { Compare, CompareSubnet, CompareValidator, CompareValidators } from "../types";
import {
  STALE_SHORT,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  optionalNumber,
  booleanValue,
  isRecord,
  optionalString,
  normalizeColdkeyIdentity,
  normalizeGlobalValidatorSubnet,
  capitalProvenance,
} from "./shared";

function normalizeCompareSubnet(raw: unknown): CompareSubnet | undefined {
  if (!isRecord(raw)) return undefined;
  const netuid = optionalNumber(raw.netuid);
  if (netuid == null) return undefined;

  const structure = isRecord(raw.structure)
    ? {
        completeness_score: optionalNumber(raw.structure.completeness_score),
        surface_count: optionalNumber(raw.structure.surface_count),
        operational_interface_count: optionalNumber(raw.structure.operational_interface_count),
      }
    : undefined;

  const economics = isRecord(raw.economics)
    ? {
        ...raw.economics,
        registration_cost_tao: optionalNumber(raw.economics.registration_cost_tao),
        registration_allowed: booleanValue(raw.economics.registration_allowed),
        open_slots: optionalNumber(raw.economics.open_slots),
        emission_share: optionalNumber(raw.economics.emission_share),
        alpha_price_tao: optionalNumber(raw.economics.alpha_price_tao),
        validator_count: optionalNumber(raw.economics.validator_count),
        miner_count: optionalNumber(raw.economics.miner_count),
        total_stake_tao: optionalNumber(raw.economics.total_stake_tao),
        miner_readiness: optionalNumber(raw.economics.miner_readiness),
      }
    : undefined;

  const health = isRecord(raw.health)
    ? {
        surface_count: optionalNumber(raw.health.surface_count),
        ok_count: optionalNumber(raw.health.ok_count),
        avg_latency_ms: optionalNumber(raw.health.avg_latency_ms),
      }
    : undefined;

  return {
    netuid,
    name: optionalString(raw.name),
    slug: optionalString(raw.slug),
    found: raw.found === true,
    structure,
    economics,
    health,
  };
}

export function normalizeCompare(raw: unknown): Compare {
  const d = isRecord(raw) ? raw : {};
  const subnets = Array.isArray(d.subnets)
    ? d.subnets.flatMap((subnet) => {
        const normalized = normalizeCompareSubnet(subnet);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    dimensions: Array.isArray(d.dimensions)
      ? d.dimensions.filter((v): v is string => typeof v === "string")
      : [],
    requested_netuids: Array.isArray(d.requested_netuids)
      ? d.requested_netuids.filter((v): v is number => typeof v === "number")
      : [],
    subnets,
    observed_at: optionalString(d.observed_at),
    source: optionalString(d.source),
  };
}

/**
 * Composed side-by-side comparison for up to 1024 netuids in one request. Fuses
 * registry structure + on-chain economics + live probe health per subnet, so the
 * compare drawer can render its grid from a single call instead of fanning out a
 * profile + health request per selected netuid.
 */
export const compareQuery = (netuids: number[]) =>
  queryOptions({
    queryKey: k(
      "compare",
      [...netuids].sort((a, b) => a - b),
    ),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/compare", {
        params: { netuids: netuids.join(",") },
        signal,
      });
      return { data: normalizeCompare(res.data), meta: res.meta, url: res.url };
    },
    enabled: netuids.length > 0,
    staleTime: STALE_SHORT,
  });

function normalizeCompareValidator(raw: unknown, source: unknown): CompareValidator | null {
  if (!isRecord(raw)) return null;
  const hotkey = coerceString(raw.hotkey);
  if (!hotkey) return null;
  const nullableNum = (value: unknown): number | null =>
    value == null ? null : (coerceFiniteNumber(value) ?? null);
  return {
    hotkey,
    coldkey: coerceString(raw.coldkey) ?? null,
    coldkey_identity: normalizeColdkeyIdentity(raw.coldkey_identity),
    take: nullableNum(raw.take),
    apy_estimate: poolValue(source, raw.apy_estimate),
    apy_estimate_eligible_subnet_count:
      poolValue(source, raw.apy_estimate_eligible_subnet_count) ?? 0,
    nominator_count: nullableNum(raw.nominator_count),
    total_stake_tao: poolValue(source, raw.total_stake_tao),
    total_emission_tao: nullableNum(raw.total_emission_tao),
    avg_validator_trust: nullableNum(raw.avg_validator_trust),
    max_validator_trust: nullableNum(raw.max_validator_trust),
    subnet_count: nullableNum(raw.subnet_count),
    subnet_context: normalizeGlobalValidatorSubnet(raw.subnet_context),
  };
}

export function normalizeCompareValidators(raw: unknown): CompareValidators {
  const d = isRecord(raw) ? raw : {};
  const validators = Array.isArray(d.validators)
    ? d.validators.flatMap((validator) => {
        const normalized = normalizeCompareValidator(validator, d.capital_source);
        return normalized ? [normalized] : [];
      })
    : [];
  return {
    netuid: d.netuid == null ? null : (coerceFiniteNumber(d.netuid) ?? null),
    validator_count: coerceFiniteNumber(d.validator_count) ?? validators.length,
    ...capitalProvenance(d),
    validators,
  };
}

/**
 * Validator-side comparison (#6325/#6998): each selected hotkey's take rate,
 * estimated APY, nominator count, identity, and cross-subnet aggregates in one
 * request — the validator equivalent of compareQuery above, so the validators
 * compare drawer renders its grid from a single call instead of a
 * validator-detail request per selected hotkey. `netuid` is the route's
 * optional subnet-context parameter: when set, each row also carries that
 * validator's membership in that one subnet (subnet_context).
 */
export const compareValidatorsQuery = (hotkeys: string[], netuid?: number) =>
  queryOptions({
    queryKey: k("compare-validators", [...hotkeys].sort(), netuid ?? null),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/compare/validators", {
        // buildUrl drops undefined params, so netuid only reaches the URL when set.
        params: { hotkeys: hotkeys.join(","), netuid },
        signal,
      });
      return { data: normalizeCompareValidators(res.data), meta: res.meta, url: res.url };
    },
    enabled: hotkeys.length > 0,
    staleTime: STALE_SHORT,
  });
