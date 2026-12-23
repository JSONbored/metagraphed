/** One validator: detail, nominators, history and its Root basket. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult, type QueryParams } from "../client";
import { ss58PathSegment } from "../accounts";
import { poolValue } from "../validator-principal";
import type {
  ValidatorDetail,
  ValidatorDetailSubnet,
  ValidatorNominatorEntry,
  ValidatorHistory,
  ValidatorHistoryPoint,
  ValidatorBasketLive,
  ValidatorBasketReturns,
  ValidatorBasketTargets,
} from "../types";
import {
  STALE_SHORT,
  STALE_MED,
  coerceString,
  metagraphedQueryKey as k,
  booleanValue,
  fetchList,
  isRecord,
  firstString,
  firstFiniteNumber,
  nonNegativeInteger,
  normalizeColdkeyIdentity,
  capitalProvenance,
  unsignedText,
} from "./shared";

function normalizeValidatorDetailSubnet(raw: unknown): ValidatorDetailSubnet | null {
  if (!isRecord(raw)) return null;
  const netuid = firstFiniteNumber(raw.netuid);
  const uid = firstFiniteNumber(raw.uid);
  if (netuid == null || uid == null) return null;
  return {
    netuid,
    uid,
    hotkey: firstString(raw.hotkey) ?? null,
    coldkey: firstString(raw.coldkey) ?? null,
    active: booleanValue(raw.active) ?? null,
    validator_permit: booleanValue(raw.validator_permit) ?? false,
    rank: firstFiniteNumber(raw.rank) ?? null,
    trust: firstFiniteNumber(raw.trust) ?? null,
    validator_trust: firstFiniteNumber(raw.validator_trust) ?? null,
    consensus: firstFiniteNumber(raw.consensus) ?? null,
    incentive: firstFiniteNumber(raw.incentive) ?? null,
    dividends: firstFiniteNumber(raw.dividends) ?? null,
    emission_alpha: firstFiniteNumber(raw.emission_alpha) ?? null,
    stake_alpha: firstFiniteNumber(raw.stake_alpha) ?? null,
    registered_at_block: firstFiniteNumber(raw.registered_at_block) ?? null,
    is_immunity_period: booleanValue(raw.is_immunity_period) ?? null,
    axon: firstString(raw.axon) ?? null,
  };
}

/** Cross-subnet validator detail — a validator's rows joined across every subnet
 * they operate in (#4335/7.1). Schema-stable: a cold/unknown hotkey resolves to
 * unavailable capital metrics rather than an error for an unknown hotkey. */
export const validatorDetailQuery = (hotkey: string) =>
  queryOptions({
    queryKey: k("validator-detail", hotkey),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/validators/${ss58PathSegment(hotkey)}`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const subnets = Array.isArray(d.subnets)
        ? d.subnets.flatMap((row) => {
            const s = normalizeValidatorDetailSubnet(row);
            return s ? [s] : [];
          })
        : [];
      return {
        data: {
          hotkey: firstString(d.hotkey) ?? hotkey,
          coldkey: firstString(d.coldkey) ?? null,
          coldkey_identity: normalizeColdkeyIdentity(d.coldkey_identity),
          coldkey_count: firstFiniteNumber(d.coldkey_count) ?? 0,
          subnet_count: firstFiniteNumber(d.subnet_count) ?? 0,
          take: firstFiniteNumber(d.take) ?? null,
          nominator_count: firstFiniteNumber(d.nominator_count) ?? null,
          total_stake_tao: poolValue(d.capital_source, d.total_stake_tao),
          root_stake_tao: poolValue(d.capital_source, d.root_stake_tao),
          alpha_stake_tao: poolValue(d.capital_source, d.alpha_stake_tao),
          stake_dominance: poolValue(d.capital_source, d.stake_dominance),
          ...capitalProvenance(d),
          total_emission_tao: firstFiniteNumber(d.total_emission_tao) ?? 0,
          avg_validator_trust: firstFiniteNumber(d.avg_validator_trust) ?? null,
          apy_estimate: poolValue(d.capital_source, d.apy_estimate),
          apy_estimate_eligible_subnet_count:
            poolValue(d.capital_source, d.apy_estimate_eligible_subnet_count) ?? 0,
          realized_return_1d: null,
          realized_return_1w: null,
          realized_return_1m: null,
          max_validator_trust: firstFiniteNumber(d.max_validator_trust) ?? null,
          captured_at: firstString(d.captured_at) ?? null,
          block_number: firstFiniteNumber(d.block_number) ?? null,
          subnets,
        } as ValidatorDetail,
        meta: res.meta,
        url: res.url,
      } as ApiResult<ValidatorDetail>;
    },
    staleTime: STALE_SHORT,
  });

function normalizeValidatorNominator(raw: unknown): ValidatorNominatorEntry | null {
  if (!isRecord(raw)) return null;
  const coldkey = firstString(raw.coldkey);
  if (!coldkey) return null;
  return {
    coldkey,
    staked_tao: firstFiniteNumber(raw.staked_tao) ?? 0,
    unstaked_tao: firstFiniteNumber(raw.unstaked_tao) ?? 0,
    net_staked_tao: firstFiniteNumber(raw.net_staked_tao) ?? 0,
    gross_staked_tao: firstFiniteNumber(raw.gross_staked_tao) ?? 0,
    event_count: firstFiniteNumber(raw.event_count) ?? 0,
    last_observed_at: firstString(raw.last_observed_at) ?? null,
  };
}

/** Nominator list + search for one validator, derived from stake-delegation
 * account_events (#4336/7.2). Offset-paginated, newest/largest-first per `sort`. */
export const validatorNominatorsQuery = (hotkey: string, params?: QueryParams) =>
  queryOptions({
    queryKey: k("validator-nominators", hotkey, params ?? {}),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>(
        `/api/v1/validators/${ss58PathSegment(hotkey)}/nominators`,
        "nominators",
        params,
        signal,
      );
      const data = res.data.flatMap((row) => {
        const n = normalizeValidatorNominator(row);
        return n ? [n] : [];
      });
      return { ...res, data } as ApiResult<ValidatorNominatorEntry[]>;
    },
    staleTime: STALE_SHORT,
  });

function normalizeValidatorHistoryPoint(raw: unknown): ValidatorHistoryPoint | null {
  if (!isRecord(raw)) return null;
  const snapshotDate = firstString(raw.snapshot_date);
  if (!snapshotDate) return null;
  return {
    snapshot_date: snapshotDate,
    subnet_count: firstFiniteNumber(raw.subnet_count) ?? null,
    total_stake_tao: null,
    total_emission_tao: firstFiniteNumber(raw.total_emission_tao) ?? null,
    rewards_per_1000_tao: null,
  };
}

/** Daily staked-over-time + rewards-per-1000-TAO series for one validator,
 * reusing the neuron_daily rollup (#4337/7.3). */
export const validatorHistoryQuery = (hotkey: string, window: string) =>
  queryOptions({
    queryKey: k("validator-history", hotkey, window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/validators/${ss58PathSegment(hotkey)}/history`, {
        params: { window },
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const points = Array.isArray(d.points)
        ? d.points.flatMap((row) => {
            const p = normalizeValidatorHistoryPoint(row);
            return p ? [p] : [];
          })
        : [];
      return {
        data: {
          hotkey: firstString(d.hotkey) ?? hotkey,
          window: firstString(d.window) ?? null,
          point_count: firstFiniteNumber(d.point_count) ?? points.length,
          points,
        } as ValidatorHistory,
        meta: res.meta,
        url: res.url,
      } as ApiResult<ValidatorHistory>;
    },
    staleTime: STALE_SHORT,
  });

/** One validator's Root basket, live from the runtime at the finalized head. */
export const validatorBasketLiveQuery = (hotkey: string) =>
  queryOptions({
    queryKey: k("validator-basket-live", hotkey),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/validators/${ss58PathSegment(hotkey)}/basket/live`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const summary = isRecord(d.summary) ? d.summary : null;
      const trading = isRecord(d.trading) ? d.trading : null;
      const pricing = isRecord(d.pricing) ? d.pricing : null;
      const holdings = (summary && Array.isArray(summary.holdings) ? summary.holdings : [])
        .map((raw) => {
          if (!isRecord(raw)) return null;
          const netuid = nonNegativeInteger(raw.netuid);
          const alpha = unsignedText(raw.alpha);
          const spot = unsignedText(raw.spot_tao);
          const realizable = unsignedText(raw.realizable_tao);
          if (netuid === null || netuid > 65_535 || alpha === null) return null;
          if (spot === null || realizable === null) return null;
          return { netuid, alpha, spot_tao: spot, realizable_tao: realizable };
        })
        .filter((row): row is ValidatorBasketLive["holdings"][number] => row !== null);
      return {
        data: {
          block_number: nonNegativeInteger(d.block_number),
          nav_tao: summary ? unsignedText(summary.nav_tao) : null,
          spot_nav_tao: summary ? unsignedText(summary.spot_nav_tao) : null,
          shares: summary ? unsignedText(summary.shares) : null,
          holdings,
          trading_enabled: trading ? (booleanValue(trading.enabled) ?? null) : null,
          trading_frozen: trading ? (booleanValue(trading.frozen) ?? null) : null,
          tao_available: trading ? unsignedText(trading.tao_available) : null,
          budget_tao: trading ? unsignedText(trading.budget_tao) : null,
          stake_price: pricing ? (coerceString(pricing.stake_price) ?? null) : null,
          provisional: pricing ? (booleanValue(pricing.provisional) ?? null) : null,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<ValidatorBasketLive>;
    },
    staleTime: STALE_SHORT,
  });

/** One validator's basket returns over its hourly samples (#12020). */
export const validatorBasketReturnsQuery = (hotkey: string) =>
  queryOptions({
    queryKey: k("validator-basket-history", hotkey),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/validators/${ss58PathSegment(hotkey)}/basket/history`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const methodology = isRecord(d.methodology) ? d.methodology : null;
      const capture = isRecord(d.capture) ? d.capture : null;
      const coverage = isRecord(d.coverage) ? d.coverage : null;
      const decimal = (value: unknown) =>
        typeof value === "string" && /^-?(0|[1-9][0-9]*)\.[0-9]+$/.test(value) ? value : null;
      const windows = (Array.isArray(d.returns) ? d.returns : [])
        .map((raw) => {
          if (!isRecord(raw)) return null;
          const window = coerceString(raw.window);
          const status = coerceString(raw.status);
          if (!window || !status) return null;
          return {
            window,
            status,
            start_block: unsignedText(raw.start_block),
            end_block: unsignedText(raw.end_block),
            staker_return: decimal(raw.staker_return),
            display_price_return: decimal(raw.display_price_return),
            root_staker_return: decimal(raw.root_staker_return),
            root_staker_apy: decimal(raw.root_staker_apy),
            provisional: booleanValue(raw.provisional) ?? null,
          };
        })
        .filter((row): row is ValidatorBasketReturns["windows"][number] => row !== null);
      return {
        data: {
          methodology_version: methodology ? nonNegativeInteger(methodology.version) : null,
          capture_block: unsignedText(capture?.finalized_block),
          first_sample_block: unsignedText(coverage?.first_sample_block),
          windows,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<ValidatorBasketReturns>;
    },
    staleTime: STALE_MED,
  });

/** The hourly capture's target allocations for one validator's basket. */
export const validatorBasketTargetsQuery = (hotkey: string) =>
  queryOptions({
    queryKey: k("validator-basket", hotkey),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/validators/${ss58PathSegment(hotkey)}/basket`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const capture = isRecord(d.capture) ? d.capture : null;
      const basket = isRecord(d.basket) ? d.basket : null;
      const captureBlock = unsignedText(capture?.finalized_block);
      const fundPresent =
        captureBlock === null || (basket === null && d.basket !== null) ? null : basket !== null;
      const targets = (Array.isArray(d.targets) ? d.targets : [])
        .map((raw) => {
          if (!isRecord(raw)) return null;
          const netuid = nonNegativeInteger(raw.netuid);
          const weight = nonNegativeInteger(raw.weight);
          if (netuid === null || netuid > 65_535 || weight === null || weight > 65_535) return null;
          return { netuid, weight };
        })
        .filter((row): row is ValidatorBasketTargets["targets"][number] => row !== null);
      return {
        data: {
          accepted_at: capture ? (coerceString(capture.accepted_at) ?? null) : null,
          stale: capture ? (booleanValue(capture.stale) ?? null) : null,
          capture_block: captureBlock,
          fund_present: fundPresent,
          targets_count: basket ? nonNegativeInteger(basket.targets_count) : null,
          targets,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<ValidatorBasketTargets>;
    },
    staleTime: STALE_MED,
  });
