/** The account directory: largest holders and busiest signers. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import { isValidSs58 } from "../accounts";
import { isPoolCapital, poolValue } from "../validator-principal";
import type {
  AccountHolderDirectory,
  AccountHolderDirectoryEntry,
  AccountListEntry,
  ChainSigners,
  ChainSignerEntry,
} from "../types";
import {
  STALE_SHORT,
  coerceFiniteNumber,
  coerceString,
  metagraphedQueryKey as k,
  isRecord,
  firstString,
  firstFiniteNumber,
  type ChainWindow,
  normalizeChainRows,
  capitalProvenance,
} from "./shared";

const MAX_CHAIN_SIGNERS = 20;

function normalizeChainSignerEntry(raw: unknown): ChainSignerEntry | null {
  if (!isRecord(raw)) return null;
  const signer = firstString(raw.signer);
  const txCount = coerceFiniteNumber(raw.tx_count);
  const totalFeeTao = coerceFiniteNumber(raw.total_fee_tao);
  const totalTipTao = coerceFiniteNumber(raw.total_tip_tao);
  if (
    !signer ||
    !isValidSs58(signer) ||
    txCount == null ||
    totalFeeTao == null ||
    totalTipTao == null
  ) {
    return null;
  }
  return {
    signer: signer.trim(),
    tx_count: txCount,
    total_fee_tao: totalFeeTao,
    total_tip_tao: totalTipTao,
    last_tx_block: coerceFiniteNumber(raw.last_tx_block) ?? null,
  };
}

export const chainSignersQuery = (window: ChainWindow = "7d") =>
  queryOptions({
    queryKey: k("chain-signers", window),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/chain/signers", {
        params: { window, limit: 20 },
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          schema_version: 1,
          window,
          observed_at: firstString(d.observed_at) ?? null,
          signer_count: firstFiniteNumber(d.signer_count) ?? 0,
          signers: normalizeChainRows(d.signers, MAX_CHAIN_SIGNERS, normalizeChainSignerEntry),
        } as ChainSigners,
        meta: res.meta,
        url: res.url,
      } as ApiResult<ChainSigners>;
    },
    staleTime: STALE_SHORT,
  });

// Registered-hotkey membership/emission directory. Numeric legacy capital
// fields cannot establish principal, even when a snapshot clock is present.
function normalizeAccountListEntry(raw: unknown, source: unknown): AccountListEntry | null {
  if (!isRecord(raw)) return null;
  const hotkey = firstString(raw.hotkey);
  if (!hotkey) return null;
  return {
    hotkey,
    coldkey: firstString(raw.coldkey) ?? null,
    coldkey_count: coerceFiniteNumber(raw.coldkey_count) ?? null,
    subnet_count: coerceFiniteNumber(raw.subnet_count) ?? null,
    uid_count: coerceFiniteNumber(raw.uid_count) ?? null,
    validator_count: coerceFiniteNumber(raw.validator_count) ?? null,
    miner_count: coerceFiniteNumber(raw.miner_count) ?? null,
    total_stake_tao: poolValue(source, raw.total_stake_tao),
    total_emission_tao: coerceFiniteNumber(raw.total_emission_tao) ?? null,
    stake_dominance: poolValue(source, raw.stake_dominance),
    latest_captured_at: firstString(raw.latest_captured_at) ?? null,
    latest_block_number: coerceFiniteNumber(raw.latest_block_number) ?? null,
  };
}

function normalizeAccountHolderDirectoryEntry(
  raw: unknown,
  source: unknown,
): AccountHolderDirectoryEntry | null {
  const account = normalizeAccountListEntry(raw, source);
  if (!account) return null;
  return {
    hotkey: account.hotkey,
    coldkey: account.coldkey,
    subnet_count: account.subnet_count,
    uid_count: account.uid_count,
    total_stake_tao: account.total_stake_tao,
    total_emission_tao: account.total_emission_tao,
    stake_dominance: account.stake_dominance,
  };
}

export function normalizeAccountHolderDirectory(raw: unknown): AccountHolderDirectory {
  const data = isRecord(raw) ? raw : {};
  const rankings = isRecord(data.rankings) ? data.rankings : {};
  const normalizeRanking = (value: unknown): AccountHolderDirectoryEntry[] =>
    Array.isArray(value)
      ? value.flatMap((entry) => {
          const normalized = normalizeAccountHolderDirectoryEntry(entry, data.capital_source);
          return normalized ? [normalized] : [];
        })
      : [];
  return {
    schema_version: coerceFiniteNumber(data.schema_version),
    captured_at: coerceString(data.captured_at),
    block_number: coerceFiniteNumber(data.block_number),
    account_count: coerceFiniteNumber(data.account_count) ?? null,
    limit: coerceFiniteNumber(data.limit) ?? null,
    priced_registered_stake_tao: poolValue(data.capital_source, data.priced_registered_stake_tao),
    ...capitalProvenance(data),
    rankings: {
      // Only a stake-pools directory ranks holders by stake; an older one
      // ranked voting weight, which establishes no holdings.
      stake: isPoolCapital(data.capital_source) ? normalizeRanking(rankings.stake) : [],
      emission: normalizeRanking(rankings.emission),
      reach: normalizeRanking(rankings.reach),
    },
  };
}

export const accountHolderDirectoryQuery = () =>
  queryOptions({
    queryKey: k("account-holder-directory"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/accounts/directory", { signal });
      return {
        data: normalizeAccountHolderDirectory(res.data),
        meta: res.meta,
        url: res.url,
      } satisfies ApiResult<AccountHolderDirectory>;
    },
    staleTime: STALE_SHORT,
  });
