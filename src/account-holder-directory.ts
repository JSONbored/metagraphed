// Website-sized account holder directory derived from the same complete
// neuron snapshot as `/api/v1/accounts`.
//
// Fold the snapshot once for bounded emission, reach and stake rankings.
// Metagraph voting weight never establishes holdings value: the stake ranking
// and each entry's capital come from the stake capital seam (MET-7467), each
// address's own stake as a coldkey, and stay empty and null without it.

import {
  buildAccountsSnapshot,
  type AccountsCapital,
  type AccountsCapitalProvenance,
  type AccountsListEntry,
} from "./accounts-list.ts";
import { recordOrNull } from "./read-store.ts";
import { STAKE_POOLS_CAPITAL_SOURCE } from "./stake-capital-store.ts";

export const ACCOUNT_HOLDER_DIRECTORY_LIMIT = 20;
export const ACCOUNT_HOLDER_RANKINGS = ["stake", "emission", "reach"] as const;
export type AccountHolderRanking = (typeof ACCOUNT_HOLDER_RANKINGS)[number];

export interface AccountHolderDirectoryEntry {
  hotkey: string;
  coldkey: string | null;
  subnet_count: number;
  uid_count: number;
  total_stake_tao: number | null;
  total_emission_tao: number;
  stake_dominance: number | null;
}

export interface AccountHolderDirectory extends Partial<AccountsCapitalProvenance> {
  schema_version: 1;
  captured_at: string | null;
  block_number: number | null;
  account_count: number;
  limit: number;
  /** The listed addresses' own stake in TAO, summed; null without the stake
   * capital read. */
  priced_registered_stake_tao: number | null;
  rankings: Record<AccountHolderRanking, AccountHolderDirectoryEntry[]>;
}

/** Cached financial rankings cannot be repaired after selecting their top rows. */
export function hasLegacyAccountHolderCapital(value: unknown): boolean {
  const directory = recordOrNull(value);
  const rankings = recordOrNull(directory?.rankings);
  if (directory?.capital_source === STAKE_POOLS_CAPITAL_SOURCE) return false;
  if (
    !directory ||
    directory.priced_registered_stake_tao !== null ||
    !rankings ||
    !Array.isArray(rankings.stake) ||
    rankings.stake.length > 0
  ) {
    return true;
  }
  return ACCOUNT_HOLDER_RANKINGS.some((metric) => {
    const entries = rankings[metric];
    return (
      !Array.isArray(entries) ||
      entries.some((entry) => {
        const account = recordOrNull(entry);
        return (
          !account ||
          account.total_stake_tao !== null ||
          account.stake_dominance !== null
        );
      })
    );
  });
}

function rankingValue(
  account: AccountsListEntry,
  metric: AccountHolderRanking,
): number {
  // The stake ranking holds only accounts with a known positive total.
  if (metric === "stake") return account.total_stake_tao as number;
  if (metric === "emission") return account.total_emission_tao;
  return account.subnet_count;
}

function compact(account: AccountsListEntry): AccountHolderDirectoryEntry {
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

function ranking(
  accounts: readonly AccountsListEntry[],
  metric: AccountHolderRanking,
): AccountHolderDirectoryEntry[] {
  return [...accounts]
    .sort(
      (a, b) =>
        rankingValue(b, metric) - rankingValue(a, metric) ||
        a.hotkey.localeCompare(b.hotkey),
    )
    .slice(0, ACCOUNT_HOLDER_DIRECTORY_LIMIT)
    .map(compact);
}

export function buildAccountHolderDirectory(
  rows: ReadonlyArray<Record<string, unknown>> | null | undefined,
  {
    priceByNetuid,
    capital = null,
  }: {
    priceByNetuid: Map<number, number | null>;
    /** The stake capital seam's read, or null: the stake ranking stays empty. */
    capital?: AccountsCapital | null;
  },
): AccountHolderDirectory {
  const snapshot = buildAccountsSnapshot(rows, { priceByNetuid, capital });
  const staked = capital
    ? snapshot.accounts.filter((account) => (account.total_stake_tao ?? 0) > 0)
    : [];
  return {
    schema_version: 1,
    captured_at: snapshot.captured_at,
    block_number: snapshot.block_number,
    account_count: snapshot.accounts.length,
    limit: ACCOUNT_HOLDER_DIRECTORY_LIMIT,
    priced_registered_stake_tao: capital
      ? Math.round(
          snapshot.accounts.reduce(
            (sum, account) => sum + (account.total_stake_tao ?? 0),
            0,
          ) * 1e9,
        ) / 1e9
      : null,
    capital_source: snapshot.capital_source,
    stake_captured_at: snapshot.stake_captured_at,
    stake_priced_at: snapshot.stake_priced_at,
    rankings: {
      stake: ranking(staked, "stake"),
      emission: ranking(snapshot.accounts, "emission"),
      reach: ranking(snapshot.accounts, "reach"),
    },
  };
}
