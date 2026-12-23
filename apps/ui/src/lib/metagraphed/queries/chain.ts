/** The chain overview: activity, fees, flows, emission and governance. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult, type QueryParams } from "../client";
import { isValidSs58 } from "../accounts";
import type {
  ChainActivity,
  ChainActivityDay,
  ChainCalls,
  ChainStakeFlow,
  ChainStakeFlowDistribution,
  ChainStakeFlowNetwork,
  ChainStakeFlowSubnet,
  ChainCallEntry,
  ChainFees,
  ChainFeeDay,
  ChainFeePayer,
  ChainTransferDay,
  ChainTransfersDaily,
  ChainConcentration,
  Extrinsic,
  RuntimeTransition,
  ChainLending,
  EmissionPipeline,
  EmissionPipelineSubnet,
  EmissionPipelineCheck,
  EmissionPipelineFieldSource,
  RuntimeVersionHistory,
  ChainEmissionSplitRow,
  ChainEmissionSplits,
} from "../types";
import { normalizeConcentrationMetricsOrNull } from "./concentration";
import { normalizeExtrinsic } from "./extrinsics";
import {
  STALE_SHORT,
  STALE_MED,
  STALE_LONG,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  fetchList,
  isRecord,
  firstString,
  firstFiniteNumber,
  signedWord,
  type ChainWindow,
  normalizeChainRows,
  nonNegativeInteger,
  normalizeDeclaredSplit,
  unsignedText,
} from "./shared";

const MAX_CHAIN_ACTIVITY_DAYS = 31;
const MAX_CHAIN_CALLS = 12;
const MAX_STAKE_FLOW_SUBNETS = 24;
const MAX_CHAIN_FEE_DAYS = 31;
const MAX_CHAIN_FEE_PAYERS = 12;

/** Root-origin (Sudo) calls — the extrinsics feed hardcoded to call_module='Sudo' (#4310/2.2). */
export const sudoCallsQuery = (params?: QueryParams) =>
  queryOptions({
    queryKey: k("sudo-calls", params ?? {}),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>("/api/v1/sudo", "extrinsics", params, signal);
      const data = res.data.flatMap((row) => {
        const x = normalizeExtrinsic(row);
        return x ? [x] : [];
      });
      return { ...res, data } as ApiResult<Extrinsic[]>;
    },
    staleTime: STALE_SHORT,
  });

/** AdminUtils config-change feed — the extrinsics feed hardcoded to call_module='AdminUtils' (#4310/2.3). */
export const governanceConfigChangesQuery = (params?: QueryParams) =>
  queryOptions({
    queryKey: k("governance-config-changes", params ?? {}),
    queryFn: async ({ signal }) => {
      const res = await fetchList<unknown>(
        "/api/v1/governance/config-changes",
        "extrinsics",
        params,
        signal,
      );
      const data = res.data.flatMap((row) => {
        const x = normalizeExtrinsic(row);
        return x ? [x] : [];
      });
      return { ...res, data } as ApiResult<Extrinsic[]>;
    },
    staleTime: STALE_SHORT,
  });

// Runtime inspections use exact fixed-point strings, including sub-rao fractions.
const gateDecimal = (v: unknown): v is string =>
  typeof v === "string" && /^(0|[1-9][0-9]{0,19})(\.[0-9]{1,64})?$/.test(v);

function isGateInspection(
  raw: unknown,
): raw is NonNullable<EmissionPipelineSubnet["emission_gate"]> {
  return (
    isRecord(raw) &&
    runtimeWord(raw.flow_rank) &&
    raw.flow_rank <= 65535 &&
    [
      raw.raw_price_tao,
      raw.unmatured_rao,
      raw.initial_funding_rao,
      raw.effective_price_tao,
      raw.price_gate_multiplier,
      raw.flow_gate_multiplier,
      raw.final_weight,
    ].every(gateDecimal)
  );
}

function isCreditedFlow(raw: unknown): raw is NonNullable<EmissionPipelineSubnet["credited_flow"]> {
  return (
    isRecord(raw) &&
    runtimeWord(raw.flow_rank) &&
    raw.flow_rank <= 65535 &&
    signedWord(raw.net_rao) &&
    gateDecimal(raw.unmatured_rao) &&
    typeof raw.credited_rao === "string" &&
    /^-?(0|[1-9][0-9]{0,28})(\.[0-9]{1,32})?$/.test(raw.credited_rao)
  );
}

// #8745 / #8744: the v440 emission pipeline. Every numeric field defaults to
// null rather than 0 -- a subnet outside the pipeline (root, never-emitted)
// genuinely has NO final share, and rendering that as 0 would make it
// indistinguishable from a subnet the gate zeroed, which is a different fact
// about the chain. `emission_enabled` is the one field that defaults to a
// value (false): it is published, not reconstructed, and a missing boolean
// here would leave every row's most load-bearing state unrenderable.
function normalizeEmissionPipelineSubnet(raw: unknown): EmissionPipelineSubnet | null {
  if (!isRecord(raw)) return null;
  const netuid = firstFiniteNumber(raw.netuid);
  if (netuid == null) return null;
  const tax = isRecord(raw.pending_pool_tax) ? raw.pending_pool_tax : null;
  const start = unsignedText(tax?.start_block);
  const tao = unsignedText(tax?.tao_removed_rao);
  const alpha = unsignedText(tax?.alpha_recycled_rao);
  return {
    netuid,
    ...(netuid > 0 && isGateInspection(raw.emission_gate)
      ? { emission_gate: raw.emission_gate }
      : {}),
    ...(netuid > 0 && isCreditedFlow(raw.credited_flow)
      ? { credited_flow: raw.credited_flow }
      : {}),
    ...(netuid > 0 && start !== null && tao !== null && alpha !== null
      ? {
          pending_pool_tax: {
            start_block: start,
            tao_removed_rao: tao,
            alpha_recycled_rao: alpha,
          },
        }
      : {}),
    ineligible_reason: firstString(raw.ineligible_reason) ?? null,
    emission_share: firstFiniteNumber(raw.emission_share) ?? null,
    miner_burned: firstFiniteNumber(raw.miner_burned) ?? null,
    weighted_share: firstFiniteNumber(raw.weighted_share) ?? null,
    gated_share: firstFiniteNumber(raw.gated_share) ?? null,
    emission_enabled: raw.emission_enabled === true,
    final_share: firstFiniteNumber(raw.final_share) ?? null,
    gate_delta: firstFiniteNumber(raw.gate_delta) ?? null,
    distance_to_bar: firstFiniteNumber(raw.distance_to_bar) ?? null,
    tao_in_emission: firstFiniteNumber(raw.tao_in_emission) ?? null,
    excess_tao: firstFiniteNumber(raw.excess_tao) ?? null,
    tao_total: firstFiniteNumber(raw.tao_total) ?? null,
    liquidity_fraction: firstFiniteNumber(raw.liquidity_fraction) ?? null,
    alpha_in_emission: firstFiniteNumber(raw.alpha_in_emission) ?? null,
    alpha_out_emission: firstFiniteNumber(raw.alpha_out_emission) ?? null,
  };
}

function normalizeEmissionPipelineCheck(raw: unknown): EmissionPipelineCheck | null {
  if (!isRecord(raw)) return null;
  const name = firstString(raw.name);
  if (name == null) return null;
  return { name, ok: raw.ok === true, detail: firstString(raw.detail) ?? null };
}

function normalizeEmissionPipelineFieldSources(
  raw: unknown,
): Record<string, EmissionPipelineFieldSource> {
  if (!isRecord(raw)) return {};
  const out: Record<string, EmissionPipelineFieldSource> = {};
  for (const [field, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    // Anything not explicitly "measured" is treated as reconstructed. That is
    // the safe direction: over-claiming a value as read-from-chain when it was
    // derived is the failure this provenance field exists to prevent.
    out[field] = {
      kind: value.kind === "measured" ? "measured" : "reconstructed",
      storage: firstString(value.storage) ?? null,
    };
  }
  return out;
}

const runtimeWord = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;

function hasLendingTerms(raw: unknown): raw is NonNullable<ChainLending["terms"]> {
  if (!isRecord(raw)) return false;
  return (
    unsignedText(raw.min_notional_rao) !== null &&
    [
      raw.short_cover_bps,
      raw.max_short_share_bps,
      raw.max_short_duration_blocks,
      raw.long_dump_cover_bps,
      raw.max_long_share_bps,
      raw.max_long_duration_blocks,
      raw.long_apr_bps,
      raw.long_rate_cap_bps,
      raw.short_apr_bps,
      raw.short_rate_cap_bps,
      raw.charge_interval_blocks,
      raw.deprecated_yield_margin_bps,
    ].every(runtimeWord)
  );
}

function normalizeChainLending(raw: unknown): ChainLending | null {
  if (
    !isRecord(raw) ||
    typeof raw.shorting_enabled !== "boolean" ||
    typeof raw.longing_enabled !== "boolean" ||
    typeof raw.buy_longing_enabled !== "boolean" ||
    (raw.short_funding !== "lift" && raw.short_funding !== "mint") ||
    !runtimeWord(raw.total_positions) ||
    !runtimeWord(raw.short_yield_multiplier) ||
    !runtimeWord(raw.long_yield_multiplier)
  ) {
    return null;
  }
  return {
    shorting_enabled: raw.shorting_enabled,
    longing_enabled: raw.longing_enabled,
    buy_longing_enabled: raw.buy_longing_enabled,
    short_funding: raw.short_funding,
    total_positions: raw.total_positions,
    short_yield_multiplier: raw.short_yield_multiplier,
    long_yield_multiplier: raw.long_yield_multiplier,
    ...(hasLendingTerms(raw.terms) ? { terms: raw.terms } : {}),
  };
}

export function normalizeEmissionPipeline(raw: unknown): EmissionPipeline {
  const d = isRecord(raw) ? raw : {};
  const chainState = isRecord(d.chain_state) ? d.chain_state : {};
  const bps = chainState.pool_liquidity_tax_bps;
  const priceGate = chainState.emission_price_gate_enabled;
  const flowGate = chainState.emission_flow_gate_enabled;
  const maturity = chainState.emission_price_maturity_lambda;
  const halfLife = unsignedText(chainState.staker_yield_half_life_blocks);
  const flow = isRecord(chainState.flow_params) ? chainState.flow_params : {};
  const aggregate = isRecord(d.aggregate) ? d.aggregate : {};
  const verification = isRecord(d.verification) ? d.verification : {};
  return {
    schema_version: firstFiniteNumber(d.schema_version) ?? 1,
    chain_state: {
      block: firstFiniteNumber(chainState.block) ?? null,
      spec_version:
        runtimeWord(chainState.spec_version) && chainState.spec_version > 0
          ? chainState.spec_version
          : null,
      block_hash: firstString(chainState.block_hash) ?? null,
      emission_bar_quantile: firstFiniteNumber(chainState.emission_bar_quantile) ?? null,
      emission_bar_rank: firstFiniteNumber(chainState.emission_bar_rank) ?? null,
      emission_price_gate_enabled: typeof priceGate === "boolean" ? priceGate : null,
      emission_flow_gate_enabled: typeof flowGate === "boolean" ? flowGate : null,
      emission_price_maturity_lambda:
        typeof maturity === "number" && Number.isFinite(maturity) && maturity >= 0
          ? maturity
          : null,
      lending: normalizeChainLending(chainState.lending),
      short_min_hold_blocks: unsignedText(flow.short_min_hold),
      staker_yield_half_life_blocks: halfLife && /^[1-9]/.test(halfLife) ? halfLife : null,
      staker_yield_half_life_defaulted:
        typeof chainState.staker_yield_half_life_defaulted === "boolean"
          ? chainState.staker_yield_half_life_defaulted
          : null,
      pool_liquidity_tax_bps:
        typeof bps === "number" && Number.isInteger(bps) && bps >= 0 && bps <= 5000 ? bps : null,
      emission_gate_bar: firstFiniteNumber(chainState.emission_gate_bar) ?? null,
      // Older snapshots only carry the integer. Preserve unset and explicit zero.
      emission_gate_exponent:
        firstFiniteNumber(
          chainState.emission_gate_exponent_value,
          chainState.emission_gate_exponent,
        ) ?? null,
      total_issuance_tao: firstFiniteNumber(chainState.total_issuance_tao) ?? null,
    },
    block_emission_tao: firstFiniteNumber(d.block_emission_tao) ?? null,
    block_emission_halvings: firstFiniteNumber(d.block_emission_halvings) ?? null,
    subnets: Array.isArray(d.subnets)
      ? d.subnets.flatMap((row) => {
          const subnet = normalizeEmissionPipelineSubnet(row);
          return subnet ? [subnet] : [];
        })
      : [],
    aggregate: {
      eligible_count: firstFiniteNumber(aggregate.eligible_count) ?? null,
      disabled_count: firstFiniteNumber(aggregate.disabled_count) ?? null,
      tao_in_emission: firstFiniteNumber(aggregate.tao_in_emission) ?? null,
      excess_tao: firstFiniteNumber(aggregate.excess_tao) ?? null,
      tao_total: firstFiniteNumber(aggregate.tao_total) ?? null,
      liquidity_fraction: firstFiniteNumber(aggregate.liquidity_fraction) ?? null,
      total_final_share: firstFiniteNumber(aggregate.total_final_share) ?? null,
    },
    verification: {
      // Absent verification is UNVERIFIED, never assumed good: this flag gates
      // whether the page may present the numbers as fact.
      verified: verification.verified === true,
      checks: Array.isArray(verification.checks)
        ? verification.checks.flatMap((row) => {
            const check = normalizeEmissionPipelineCheck(row);
            return check ? [check] : [];
          })
        : [],
      subnet_share_tolerance: firstFiniteNumber(verification.subnet_share_tolerance) ?? null,
      aggregate_tolerance_rao: firstString(verification.aggregate_tolerance_rao) ?? null,
    },
    field_sources: normalizeEmissionPipelineFieldSources(d.field_sources),
  };
}

/**
 * The v440 emission-pipeline decomposition (#8745). One request serves both
 * the network view and any single subnet's panel — the payload is ~130 rows,
 * so filtering client-side beats a second round trip, and the aggregate is
 * network-wide regardless of any `netuid` filter anyway.
 *
 * STALE_MED, not STALE_SHORT: the underlying capture is pinned to one block by
 * a periodic economics job, so polling faster than that only re-fetches the
 * same pinned sample.
 */
export const emissionPipelineQuery = () =>
  queryOptions({
    queryKey: k("chain-emission-pipeline"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/chain/emission-pipeline", { signal });
      return {
        data: normalizeEmissionPipeline(res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<EmissionPipeline>;
    },
    staleTime: STALE_MED,
  });

function normalizeRuntimeTransition(raw: unknown): RuntimeTransition | null {
  if (!isRecord(raw)) return null;
  const specVersion = firstFiniteNumber(raw.spec_version);
  const blockNumber = firstFiniteNumber(raw.block_number);
  if (specVersion == null || blockNumber == null) return null;
  return {
    spec_version: specVersion,
    block_number: blockNumber,
    observed_at: firstString(raw.observed_at) ?? null,
  };
}

/** Spec-version upgrade timeline from the `blocks` store tier (#4316/3.1). Small,
 * bounded dataset (runtime upgrades are rare) — no pagination params. */
export const runtimeVersionHistoryQuery = () =>
  queryOptions({
    queryKey: k("runtime-version-history"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/runtime", { signal });
      const d = isRecord(res.data) ? res.data : {};
      const transitions = Array.isArray(d.transitions)
        ? d.transitions.flatMap((row) => {
            const t = normalizeRuntimeTransition(row);
            return t ? [t] : [];
          })
        : [];
      return {
        data: {
          transitions,
          transition_count: firstFiniteNumber(d.transition_count) ?? transitions.length,
          current_spec_version: firstFiniteNumber(d.current_spec_version) ?? null,
          coverage_from_block: firstFiniteNumber(d.coverage_from_block) ?? null,
          coverage_from_at: firstString(d.coverage_from_at) ?? null,
        } as RuntimeVersionHistory,
        meta: res.meta,
        url: res.url,
      } as ApiResult<RuntimeVersionHistory>;
    },
    staleTime: STALE_LONG,
  });

function normalizeChainActivityDay(raw: unknown): ChainActivityDay | null {
  if (!isRecord(raw)) return null;
  const day = firstString(raw.day);
  const blockCount = coerceFiniteNumber(raw.block_count);
  const extrinsicCount = coerceFiniteNumber(raw.extrinsic_count);
  const eventCount = coerceFiniteNumber(raw.event_count);
  const successfulExtrinsics = coerceFiniteNumber(raw.successful_extrinsics);
  const uniqueSigners = coerceFiniteNumber(raw.unique_signers);
  if (
    !day ||
    blockCount == null ||
    extrinsicCount == null ||
    eventCount == null ||
    successfulExtrinsics == null ||
    uniqueSigners == null
  ) {
    return null;
  }
  return {
    day,
    block_count: blockCount,
    extrinsic_count: extrinsicCount,
    event_count: eventCount,
    successful_extrinsics: successfulExtrinsics,
    success_rate: coerceFiniteNumber(raw.success_rate) ?? null,
    unique_signers: uniqueSigners,
  };
}

function normalizeChainCallEntry(raw: unknown): ChainCallEntry | null {
  if (!isRecord(raw)) return null;
  const callModule = firstString(raw.call_module);
  const count = coerceFiniteNumber(raw.count);
  if (!callModule || count == null) return null;
  return {
    call_module: callModule,
    call_function: firstString(raw.call_function) ?? null,
    count,
    share: coerceFiniteNumber(raw.share) ?? null,
  };
}

function normalizeChainFeeDay(raw: unknown): ChainFeeDay | null {
  if (!isRecord(raw)) return null;
  const day = firstString(raw.day);
  const extrinsicCount = coerceFiniteNumber(raw.extrinsic_count);
  const totalFeeTao = coerceFiniteNumber(raw.total_fee_tao);
  const totalTipTao = coerceFiniteNumber(raw.total_tip_tao);
  if (!day || extrinsicCount == null || totalFeeTao == null || totalTipTao == null) return null;
  return {
    day,
    extrinsic_count: extrinsicCount,
    signed_extrinsic_count: coerceFiniteNumber(raw.signed_extrinsic_count) ?? null,
    total_fee_tao: totalFeeTao,
    avg_fee_tao: coerceFiniteNumber(raw.avg_fee_tao) ?? null,
    total_tip_tao: totalTipTao,
    avg_tip_tao: coerceFiniteNumber(raw.avg_tip_tao) ?? null,
  };
}

function normalizeChainFeePayer(raw: unknown): ChainFeePayer | null {
  if (!isRecord(raw)) return null;
  const signer = firstString(raw.signer);
  const totalFeeTao = coerceFiniteNumber(raw.total_fee_tao);
  const totalTipTao = coerceFiniteNumber(raw.total_tip_tao);
  const extrinsicCount = coerceFiniteNumber(raw.extrinsic_count);
  if (
    !signer ||
    !isValidSs58(signer) ||
    totalFeeTao == null ||
    totalTipTao == null ||
    extrinsicCount == null
  ) {
    return null;
  }
  return {
    signer: signer.trim(),
    total_fee_tao: totalFeeTao,
    total_tip_tao: totalTipTao,
    extrinsic_count: extrinsicCount,
  };
}

export const chainActivityQuery = (window: ChainWindow = "7d") =>
  queryOptions({
    queryKey: k("chain-activity", window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/chain/activity", {
        params: { window },
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          schema_version: 1,
          window,
          observed_at: firstString(d.observed_at) ?? null,
          day_count: firstFiniteNumber(d.day_count) ?? 0,
          days: normalizeChainRows(d.days, MAX_CHAIN_ACTIVITY_DAYS, normalizeChainActivityDay),
        } as ChainActivity,
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainActivity>;
    },
    staleTime: STALE_SHORT,
  });

export const chainCallsQuery = (window: ChainWindow = "7d") =>
  queryOptions({
    queryKey: k("chain-calls", window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/chain/calls", {
        params: { window, limit: 12 },
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          schema_version: 1,
          window,
          group_by: firstString(d.group_by) ?? "module",
          observed_at: firstString(d.observed_at) ?? null,
          total_extrinsics: firstFiniteNumber(d.total_extrinsics) ?? 0,
          call_count: firstFiniteNumber(d.call_count) ?? 0,
          calls: normalizeChainRows(d.calls, MAX_CHAIN_CALLS, normalizeChainCallEntry),
        } as ChainCalls,
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainCalls>;
    },
    staleTime: STALE_SHORT,
  });

/** Native-TAO transfers per UTC day, oldest first, for `days` whole days
 * ending yesterday (the route's 1-90, default 30). Rows only for the days
 * the chain core holds whole: a missing day is unmeasured, not zero. */
export const chainTransfersDailyQuery = (days = 30) =>
  queryOptions({
    queryKey: k("chain-transfers-daily", days),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/chain/transfers/daily", {
        params: { days },
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const rows = (Array.isArray(d.rows) ? d.rows : [])
        .map((raw): ChainTransferDay | null => {
          if (!isRecord(raw)) return null;
          const date = firstString(raw.date);
          const transferCount = nonNegativeInteger(raw.transfer_count);
          const volume = firstFiniteNumber(raw.volume_tao);
          const senders = nonNegativeInteger(raw.unique_senders);
          const receivers = nonNegativeInteger(raw.unique_receivers);
          if (!date || transferCount === null || volume === undefined) return null;
          if (senders === null || receivers === null) return null;
          return {
            date,
            transfer_count: transferCount,
            volume_tao: volume,
            unique_senders: senders,
            unique_receivers: receivers,
          };
        })
        .filter((row): row is ChainTransferDay => row !== null);
      return {
        data: {
          days: firstFiniteNumber(d.days) ?? days,
          first_day: firstString(d.first_day) ?? null,
          last_day: firstString(d.last_day) ?? null,
          observed_at: firstString(d.observed_at) ?? null,
          coverage_from_block: nonNegativeInteger(d.coverage_from_block),
          coverage_complete: typeof d.coverage_complete === "boolean" ? d.coverage_complete : null,
          degraded: isRecord(d.degraded),
          rows,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainTransfersDaily>;
    },
    staleTime: STALE_SHORT,
  });

export const chainFeesQuery = (window: ChainWindow = "7d") =>
  queryOptions({
    queryKey: k("chain-fees", window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/chain/fees", {
        params: { window, limit: 12 },
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          schema_version: 1,
          window,
          observed_at: firstString(d.observed_at) ?? null,
          day_count: firstFiniteNumber(d.day_count) ?? 0,
          daily: normalizeChainRows(d.daily, MAX_CHAIN_FEE_DAYS, normalizeChainFeeDay),
          top_fee_payers: normalizeChainRows(
            d.top_fee_payers,
            MAX_CHAIN_FEE_PAYERS,
            normalizeChainFeePayer,
          ),
        } as ChainFees,
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainFees>;
    },
    staleTime: STALE_SHORT,
  });

function normalizeChainStakeFlowNetwork(raw: unknown): ChainStakeFlowNetwork | null {
  if (!isRecord(raw)) return null;
  return {
    total_staked_tao: coerceFiniteNumber(raw.total_staked_tao) ?? 0,
    total_unstaked_tao: coerceFiniteNumber(raw.total_unstaked_tao) ?? 0,
    net_flow_tao: coerceFiniteNumber(raw.net_flow_tao) ?? 0,
    gross_flow_tao: coerceFiniteNumber(raw.gross_flow_tao) ?? 0,
    stake_events: coerceFiniteNumber(raw.stake_events) ?? 0,
    unstake_events: coerceFiniteNumber(raw.unstake_events) ?? 0,
    gaining: coerceFiniteNumber(raw.gaining) ?? 0,
    losing: coerceFiniteNumber(raw.losing) ?? 0,
    flat: coerceFiniteNumber(raw.flat) ?? 0,
  };
}

function normalizeChainStakeFlowDistribution(raw: unknown): ChainStakeFlowDistribution | null {
  if (!isRecord(raw)) return null;
  return {
    count: coerceFiniteNumber(raw.count) ?? 0,
    mean: coerceFiniteNumber(raw.mean) ?? null,
    min: coerceFiniteNumber(raw.min) ?? null,
    p25: coerceFiniteNumber(raw.p25) ?? null,
    median: coerceFiniteNumber(raw.p50) ?? null,
    p75: coerceFiniteNumber(raw.p75) ?? null,
    p90: coerceFiniteNumber(raw.p90) ?? null,
    max: coerceFiniteNumber(raw.max) ?? null,
  };
}

function normalizeChainStakeFlowSubnet(raw: unknown): ChainStakeFlowSubnet | null {
  if (!isRecord(raw)) return null;
  const netuid = coerceFiniteNumber(raw.netuid);
  if (netuid == null) return null;
  return {
    netuid,
    total_staked_tao: coerceFiniteNumber(raw.total_staked_tao) ?? 0,
    total_unstaked_tao: coerceFiniteNumber(raw.total_unstaked_tao) ?? 0,
    net_flow_tao: coerceFiniteNumber(raw.net_flow_tao) ?? 0,
    gross_flow_tao: coerceFiniteNumber(raw.gross_flow_tao) ?? 0,
    stake_events: coerceFiniteNumber(raw.stake_events) ?? 0,
    unstake_events: coerceFiniteNumber(raw.unstake_events) ?? 0,
    direction: firstString(raw.direction) ?? "balanced",
  };
}

export const chainStakeFlowQuery = (window: ChainWindow = "7d") =>
  queryOptions({
    queryKey: k("chain-stake-flow", window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/chain/stake-flow", {
        params: { window },
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          schema_version: 1,
          window,
          observed_at: firstString(d.observed_at) ?? null,
          subnet_count: firstFiniteNumber(d.subnet_count) ?? 0,
          network: normalizeChainStakeFlowNetwork(d.network),
          net_flow_distribution: normalizeChainStakeFlowDistribution(d.net_flow_distribution),
          subnets: normalizeChainRows(
            d.subnets,
            MAX_STAKE_FLOW_SUBNETS,
            normalizeChainStakeFlowSubnet,
          ),
        } as ChainStakeFlow,
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainStakeFlow>;
    },
    staleTime: STALE_SHORT,
  });

export function normalizeChainConcentration(raw: unknown): ChainConcentration {
  const d = isRecord(raw) ? raw : {};
  return {
    schema_version: coerceFiniteNumber(d.schema_version) ?? 1,
    subnet_count: coerceFiniteNumber(d.subnet_count) ?? 0,
    neuron_count: coerceFiniteNumber(d.neuron_count) ?? 0,
    entity_count: coerceFiniteNumber(d.entity_count) ?? 0,
    uids_per_entity: coerceFiniteNumber(d.uids_per_entity) ?? null,
    captured_at: coerceString(d.captured_at) ?? null,
    stake: normalizeConcentrationMetricsOrNull(d.stake),
    emission: normalizeConcentrationMetricsOrNull(d.emission),
    entity_stake: normalizeConcentrationMetricsOrNull(d.entity_stake),
    entity_emission: normalizeConcentrationMetricsOrNull(d.entity_emission),
    validator_stake: normalizeConcentrationMetricsOrNull(d.validator_stake),
  };
}

/** Network-wide stake/emission concentration (Gini, HHI, Nakamoto, entity lenses). */
export const chainConcentrationQuery = () =>
  queryOptions({
    queryKey: k("chain-concentration"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<ChainConcentration>>("/api/v1/chain/concentration", {
        signal,
      });
      return {
        data: normalizeChainConcentration(res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainConcentration>;
    },
    staleTime: STALE_MED,
  });

/** Every subnet's declared emission split (MET-7365). */
export const chainEmissionSplitsQuery = () =>
  queryOptions({
    queryKey: k("chain-emission-splits"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/chain/emission-splits", {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const subnets = (Array.isArray(d.subnets) ? d.subnets : [])
        .map((raw): ChainEmissionSplitRow | null => {
          if (!isRecord(raw)) return null;
          const split = normalizeDeclaredSplit(raw);
          const netuid = firstFiniteNumber(raw.netuid);
          const stage = coerceString(raw.stage);
          const consensus = coerceString(raw.epoch_consensus);
          if (!split || netuid === undefined || !stage || !consensus) return null;
          return { ...split, netuid, stage, epoch_consensus: consensus };
        })
        .filter((row): row is ChainEmissionSplitRow => row !== null);
      return {
        data: {
          observed_block: firstFiniteNumber(d.observed_block) ?? null,
          subnet_count: firstFiniteNumber(d.subnet_count) ?? null,
          custom_count: firstFiniteNumber(d.custom_count) ?? null,
          gamma_share_count: firstFiniteNumber(d.gamma_share_count) ?? null,
          subnets,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainEmissionSplits>;
    },
    staleTime: STALE_MED,
  });
