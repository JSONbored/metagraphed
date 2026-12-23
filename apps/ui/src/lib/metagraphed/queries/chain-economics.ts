/** TAO supply, chain economics, holders, yield and gamma. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import type {
  ChainYield,
  ChainYieldDistribution,
  ChainHolders,
  ChainHolderSubnet,
  ChainGamma,
  ChainGammaSubnet,
  GammaDeposit,
  GammaDeposits,
  ChainEconomics,
  ChainEconomicsSample,
  ChainTokenomics,
  ChainTokenomicsHalving,
  GammaSpend,
  GammaSpends,
} from "../types";
import { normalizeGammaState, gammaSpend } from "./gamma";
import {
  STALE_MED,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  booleanValue,
  isRecord,
  firstString,
  firstFiniteNumber,
  signedWord,
  nonNegativeInteger,
  positiveInteger,
  unsignedText,
  sampleValues,
  sampleHead,
} from "./shared";

/**
 * Who holds the alpha, across every subnet (#10300).
 *
 * TWO capture stamps, kept apart. `captured_at` is when the subnet set was
 * read; `positions_captured_at` is when the holder positions were. They can
 * differ, and showing one as "the" timestamp would date a holder distribution
 * by when its subnet list was refreshed.
 */
export const chainHoldersQuery = (limit = 20) =>
  queryOptions({
    queryKey: k("chain-holders", limit),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/chain/holders?limit=${limit}`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const net = isRecord(d.network) ? d.network : {};
      const subnets = (Array.isArray(d.subnets) ? d.subnets : [])
        .map((raw): ChainHolderSubnet | null => {
          if (!isRecord(raw)) return null;
          const netuid = firstFiniteNumber(raw.netuid);
          if (netuid === undefined) return null;
          return {
            netuid,
            holder_count: firstFiniteNumber(raw.holder_count) ?? null,
            total_alpha: firstFiniteNumber(raw.total_alpha) ?? null,
            top_holder: firstString(raw.top_holder) ?? null,
            top1_share: firstFiniteNumber(raw.top1_share) ?? null,
            top5_share: firstFiniteNumber(raw.top5_share) ?? null,
            top10_share: firstFiniteNumber(raw.top10_share) ?? null,
          };
        })
        .filter((s): s is ChainHolderSubnet => s !== null);
      return {
        data: {
          subnet_count: firstFiniteNumber(d.subnet_count) ?? null,
          subnets_measured: firstFiniteNumber(net.subnets_measured) ?? null,
          // A subnet whose alpha sits with ONE account. Published separately
          // from "majority holder" because they are different severities.
          subnets_with_single_holder: firstFiniteNumber(net.subnets_with_single_holder) ?? null,
          subnets_with_majority_holder: firstFiniteNumber(net.subnets_with_majority_holder) ?? null,
          median_top1_share: firstFiniteNumber(net.median_top1_share) ?? null,
          captured_at: firstString(d.captured_at) ?? null,
          positions_captured_at: firstString(d.positions_captured_at) ?? null,
          subnets,
        } satisfies ChainHolders,
        meta: res.meta,
        url: res.url,
      };
    },
    staleTime: STALE_MED,
  });

function normalizeChainYieldDistribution(raw: unknown): ChainYieldDistribution | null {
  if (!isRecord(raw)) return null;
  const count = firstFiniteNumber(raw.count);
  if (count == null) return null;
  return {
    count,
    mean: firstFiniteNumber(raw.mean) ?? 0,
    median: firstFiniteNumber(raw.p50) ?? 0,
    min: firstFiniteNumber(raw.min) ?? 0,
    max: firstFiniteNumber(raw.max) ?? 0,
    p10: firstFiniteNumber(raw.p10) ?? 0,
    p25: firstFiniteNumber(raw.p25) ?? 0,
    p75: firstFiniteNumber(raw.p75) ?? 0,
    p90: firstFiniteNumber(raw.p90) ?? 0,
  };
}

// #3472: network-wide emission-yield aggregate — the return-rate companion to
// /chain/performance. Counts coerce to 0; the three role yields fall through to
// null (never NaN) when no neuron has both stake and emission.
export function normalizeChainYield(raw: unknown): ChainYield {
  const rec = isRecord(raw) ? raw : {};
  return {
    schema_version: firstFiniteNumber(rec.schema_version) ?? 1,
    subnet_count: firstFiniteNumber(rec.subnet_count) ?? 0,
    neuron_count: firstFiniteNumber(rec.neuron_count) ?? 0,
    validator_count: firstFiniteNumber(rec.validator_count) ?? 0,
    miner_count: firstFiniteNumber(rec.miner_count) ?? 0,
    captured_at: firstString(rec.captured_at) ?? null,
    total_stake_alpha: firstFiniteNumber(rec.total_stake_alpha) ?? 0,
    total_emission_alpha: firstFiniteNumber(rec.total_emission_alpha) ?? 0,
    network_yield: firstFiniteNumber(rec.network_yield) ?? null,
    validator_yield: firstFiniteNumber(rec.validator_yield) ?? null,
    miner_yield: firstFiniteNumber(rec.miner_yield) ?? null,
    distribution: normalizeChainYieldDistribution(rec.distribution),
  };
}

/** Network-wide emission-yield aggregate — return rate split by validator/miner role. */
export const chainYieldQuery = () =>
  queryOptions({
    queryKey: k("chain-yield"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<ChainYield>>("/api/v1/chain/yield", {
        signal,
      });
      return {
        data: normalizeChainYield(res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainYield>;
    },
    staleTime: STALE_MED,
  });

/** The chain-wide gamma state: the global switch and every subnet's newest
 * capture, ordered by netuid. A null count is the decline. */
export const chainGammaQuery = () =>
  queryOptions({
    queryKey: k("chain-gamma"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/chain/gamma", { signal });
      const d = isRecord(res.data) ? res.data : {};
      const subnets = (Array.isArray(d.subnets) ? d.subnets : [])
        .map((raw): ChainGammaSubnet | null => {
          const state = normalizeGammaState(raw);
          const netuid = isRecord(raw) ? nonNegativeInteger(raw.netuid) : null;
          return state && netuid !== null && netuid <= 65_535 ? { ...state, netuid } : null;
        })
        .filter((row): row is ChainGammaSubnet => row !== null)
        .sort((a, b) => a.netuid - b.netuid);
      return {
        data: {
          enabled: booleanValue(d.enabled) ?? null,
          enabled_captured_at: coerceString(d.enabled_captured_at) ?? null,
          subnet_count: positiveInteger(d.subnet_count),
          captured_at: coerceString(d.captured_at) ?? null,
          subnets,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainGamma>;
    },
    staleTime: STALE_MED,
  });

/** The chain's sampled economics, newest first. */
/**
 * GET /api/v1/chain/tokenomics, normalized. Null when the body carries no
 * block or issuance: every other figure is derived from those two, so a body
 * without them has nothing true to draw.
 */
export function normalizeChainTokenomics(raw: unknown): ChainTokenomics | null {
  if (!isRecord(raw)) return null;
  const block = coerceFiniteNumber(raw.block);
  const issued = coerceFiniteNumber(raw.total_issuance_tao);
  const max = coerceFiniteNumber(raw.max_supply_tao);
  if (block === undefined || issued === undefined || max === undefined || max <= 0) return null;
  const next = isRecord(raw.next_halving) ? raw.next_halving : {};
  const holdings = isRecord(raw.holdings) ? raw.holdings : null;
  const removal = raw.tao_removal;
  const num = (value: unknown) => coerceFiniteNumber(value) ?? null;
  const schedule = (Array.isArray(raw.schedule) ? raw.schedule : [])
    .map((row): ChainTokenomicsHalving | null => {
      if (!isRecord(row)) return null;
      const halving = coerceFiniteNumber(row.halving);
      const startsAt = coerceFiniteNumber(row.starts_at_issuance_tao);
      const perBlock = coerceFiniteNumber(row.block_emission_tao);
      if (halving === undefined || startsAt === undefined || perBlock === undefined) return null;
      return {
        halving,
        starts_at_issuance_tao: startsAt,
        block_emission_tao: perBlock,
        daily_emission_tao: coerceFiniteNumber(row.daily_emission_tao) ?? perBlock * 7_200,
        reached: row.reached === true,
      };
    })
    .filter((row): row is ChainTokenomicsHalving => row !== null);
  const halvings = coerceFiniteNumber(raw.halvings) ?? 0;
  const perBlock = coerceFiniteNumber(raw.block_emission_tao) ?? 0;
  const subnetReserves = num(holdings?.subnet_reserves_tao);
  const rootReserve = num(holdings?.root_reserve_tao);
  const outside = num(holdings?.outside_reserves_tao);
  return {
    block,
    captured_at: coerceString(raw.captured_at) ?? null,
    max_supply_tao: max,
    total_issuance_tao: issued,
    unissued_tao: coerceFiniteNumber(raw.unissued_tao) ?? Math.max(0, max - issued),
    issued_fraction: coerceFiniteNumber(raw.issued_fraction) ?? issued / max,
    halvings,
    block_emission_tao: perBlock,
    daily_emission_tao: coerceFiniteNumber(raw.daily_emission_tao) ?? perBlock * 7_200,
    next_halving: {
      halving: coerceFiniteNumber(next.halving) ?? halvings + 1,
      starts_at_issuance_tao: coerceFiniteNumber(next.starts_at_issuance_tao) ?? max,
      remaining_tao: coerceFiniteNumber(next.remaining_tao) ?? 0,
      blocks_at_current_rate: num(next.blocks_at_current_rate),
      earliest_at: coerceString(next.earliest_at) ?? null,
    },
    schedule,
    holdings:
      subnetReserves === null || rootReserve === null || outside === null
        ? null
        : {
            subnet_reserves_tao: subnetReserves,
            root_reserve_tao: rootReserve,
            outside_reserves_tao: outside,
            subnet_count: coerceFiniteNumber(holdings?.subnet_count) ?? 0,
          },
    root_stake_tao: num(raw.root_stake_tao),
    usd_per_tao: num(raw.usd_per_tao),
    issued_value_usd: num(raw.issued_value_usd),
    tao_removal: isRecord(removal)
      ? {
          mode: removal.mode === "burn" || removal.mode === "recycle" ? removal.mode : null,
          burned_last_block_rao: unsignedText(removal.burned_last_block_rao),
          recycled_last_block_rao: unsignedText(removal.recycled_last_block_rao),
          issuance_accounting_gap_rao: signedWord(removal.issuance_accounting_gap_rao)
            ? removal.issuance_accounting_gap_rao
            : null,
          burned_tao: num(removal.burned_tao),
          recycled_tao: num(removal.recycled_tao),
        }
      : null,
  };
}

export const chainTokenomicsQuery = () =>
  queryOptions({
    queryKey: k("chain-tokenomics"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/chain/tokenomics", { signal });
      return {
        data: normalizeChainTokenomics(res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainTokenomics | null>;
    },
    staleTime: STALE_MED,
  });

export const chainEconomicsQuery = () =>
  queryOptions({
    queryKey: k("chain-economics"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/chain/economics", { signal });
      const d = isRecord(res.data) ? res.data : {};
      const history = (Array.isArray(d.history) ? d.history : [])
        .map((raw): ChainEconomicsSample | null => {
          const head = sampleHead(raw);
          if (!head) return null;
          return {
            block_number: head.block_number,
            observed_at: head.observed_at,
            values: sampleValues(head.raw),
            basket_trading_enabled:
              typeof head.raw.basket_trading_enabled === "boolean"
                ? head.raw.basket_trading_enabled
                : null,
          };
        })
        .filter((row): row is ChainEconomicsSample => row !== null);
      return {
        data: { latest: history[0] ?? null, history },
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainEconomics>;
    },
    staleTime: STALE_MED,
  });

export const gammaDepositsQuery = () =>
  queryOptions({
    queryKey: k("gamma-deposits"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/gamma/deposits", { signal });
      const d = isRecord(res.data) ? res.data : {};
      const deposits = (Array.isArray(d.deposits) ? d.deposits : [])
        .map((raw): GammaDeposit | null => {
          if (!isRecord(raw)) return null;
          const coldkey = coerceString(raw.coldkey);
          const hotkey = coerceString(raw.hotkey);
          const netuid = nonNegativeInteger(raw.netuid);
          const balance = unsignedText(raw.balance);
          if (!coldkey || !hotkey || netuid === null || netuid > 65_535 || balance === null)
            return null;
          return {
            coldkey,
            hotkey,
            netuid,
            balance,
            spender: coerceString(raw.spender) ?? null,
            daily_cap: unsignedText(raw.daily_cap),
            closed_at: nonNegativeInteger(raw.closed_at),
            captured_at: coerceString(raw.captured_at) ?? null,
          };
        })
        .filter((row): row is GammaDeposit => row !== null);
      return {
        data: {
          deposit_count: positiveInteger(d.deposit_count),
          captured_at: coerceString(d.captured_at) ?? null,
          deposits,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<GammaDeposits>;
    },
    staleTime: STALE_MED,
  });

/** The chain's gamma spend totals, largest first. */
export const gammaSpendsQuery = () =>
  queryOptions({
    queryKey: k("gamma-spends"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/gamma/spends", { signal });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          observed_block: nonNegativeInteger(d.observed_block),
          captured_at: coerceString(d.captured_at) ?? null,
          spend_count: nonNegativeInteger(d.spend_count),
          total_amount: unsignedText(d.total_amount, 128),
          spends: (Array.isArray(d.spends) ? d.spends : [])
            .map(gammaSpend)
            .filter((row): row is GammaSpend => row !== null),
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<GammaSpends>;
    },
    staleTime: STALE_MED,
  });
