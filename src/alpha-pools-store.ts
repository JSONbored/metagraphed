// The alpha-pools store contract -- the native seam the per-subnet hotkey
// pool leaderboard (/subnets/{netuid}/alpha-pools), one pool's holders
// (/subnets/{netuid}/alpha-pools/{hotkey}) and one pool's share history
// (/subnets/{netuid}/alpha-pools/{hotkey}/history) read through. Same shape
// discipline as selectedSubnetWeightVectorsStore: a key ABSENT from the env
// means "no store", which the builders render as the schema-stable decline; a
// key present with the wrong shape is a configuration error worth throwing on.
//
// A hotkey's alpha pool on a subnet is SubtensorModule.TotalHotkeyAlpha (the
// pool's alpha, u64 atomic units) over TotalHotkeySharesV2 (the pool's
// shares, a SafeFloat kept exactly as a decimal); each holder owns AlphaV2
// shares of it. Amounts are decimal strings so a u64 or an exact share count
// is never rounded through a float.

import type { PerformanceRead } from "./alpha-pool-performance.ts";
import type { Registration } from "./db/registrations.ts";
import type { DelegationQuery, DelegationRead } from "./delegation-returns.ts";

/** One hotkey's pool on a subnet at the newest epoch row. */
export interface AlphaPoolRow {
  /** The pool's hotkey as SS58. */
  hotkey: string;
  /** TotalHotkeyAlpha, u64 alpha atomic units as decimal text. */
  alpha: string;
  /** TotalHotkeySharesV2, exact decimal text. */
  shares: string;
  /** Current AlphaV2 rows of the pool, from the newest stake-shares pass. */
  holder_count: number;
}

export interface AlphaPoolsRead {
  /** The epoch row the pools come from: its block and epoch block. */
  block_number: number;
  epoch_block: number;
  /** The epoch row's block time, epoch ms. */
  captured_ms: number;
  /** The registration that row belongs to, ended when the subnet is gone. */
  registration?: Registration | null;
  /** Every pool the epoch row holds, and their alpha summed, u64 text. */
  pool_count: number;
  subnet_alpha: string;
  /** At most ALPHA_POOL_ROW_CAP pools, the most alpha first. */
  rows: AlphaPoolRow[];
}

/** One holder's AlphaV2 shares of a pool. */
export interface AlphaPoolHolderRow {
  coldkey: string;
  /** Exact decimal text. */
  shares: string;
  /** The holder's alpha, shares x pool alpha / pool shares, floored to u64
   * atomic units, as decimal text. */
  alpha: string;
  /** shares / pool shares. */
  share_of_pool: number;
  /** The block the current share count was first observed at. */
  since_block: number;
}

export interface AlphaPoolHoldersRead {
  block_number: number;
  captured_ms: number;
  /** The registration that row belongs to, ended when the subnet is gone. */
  registration?: Registration | null;
  /** The pool at the newest epoch row, or null when that row holds no pool
   * for the hotkey. */
  pool: { alpha: string; shares: string } | null;
  /** Every current holder of the pool. */
  holder_count: number;
  /** At most ALPHA_POOL_HOLDER_CAP holders, the most shares first. */
  rows: AlphaPoolHolderRow[];
}

/** One epoch row's reading of one pool, newest first. A row whose epoch held
 * no pool for the hotkey carries null amounts. */
export interface AlphaPoolHistoryPoint {
  block_number: number;
  epoch_block: number;
  captured_ms: number;
  alpha: string | null;
  shares: string | null;
}

export interface AlphaPoolHistoryQuery {
  include_performance?: boolean | null;
  /** The registered_at_block of the registration to read. The newest one
   * when omitted. */
  registration?: number | null;
  /** Exclusive observation block, independent of the subnet's epoch clock. */
  before?: number | null;
  limit?: number | null;
}

export interface AlphaPoolHistoryRead {
  performance?: PerformanceRead | null;
  limit: number;
  /** The registration the bounds and the points belong to. */
  registration?: Registration | null;
  /** Every registration of the netuid, the newest first. */
  registrations?: Registration[];
  observed_block: number;
  /** The registration's stored bounds, including epochs without the pool. */
  oldest_block: number | null;
  newest_block: number | null;
  points: AlphaPoolHistoryPoint[];
}

/** The most pools one leaderboard returns. The busiest subnet holds a few
 * hundred pools; `pool_count` still counts every one. */
export const ALPHA_POOL_ROW_CAP = 1024;
/** The most holders one pool's page returns; `holder_count` counts every
 * one. */
export const ALPHA_POOL_HOLDER_CAP = 1000;
/** Page size only. Each epoch's arrays are read whole. */
export const ALPHA_POOL_HISTORY_CAP = 240;

export interface AlphaPoolsStore {
  /** A subnet's pools at its newest epoch row, or null before the producer
   * has observed both stake families or when the subnet has no epoch row. */
  pools(netuid: number): Promise<AlphaPoolsRead | null>;
  /** One pool's current holders, or null as `pools` is. */
  holders(netuid: number, hotkey: string): Promise<AlphaPoolHoldersRead | null>;
  /** One page of a pool's epoch rows or null before a completed pass. */
  history(
    netuid: number,
    hotkey: string,
    query?: AlphaPoolHistoryQuery,
  ): Promise<AlphaPoolHistoryRead | null>;
  /** The epochs a set of days' returns are measured between, for one subnet,
   * one SS58 hotkey, or every current registration. The echoed hotkey is hex,
   * as the epochs' pools are. Optional: a store without the market reader has
   * no prices to value them at. */
  returns?(
    query: DelegationQuery,
  ): Promise<{ hotkey: string | null; epochs: DelegationRead }>;
}

const METHODS = ["pools", "holders", "history"] as const;

export function selectedAlphaPoolsStore(env: unknown): AlphaPoolsStore | null {
  if (!env || typeof env !== "object" || !("ALPHA_POOLS_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).ALPHA_POOLS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    !METHODS.every(
      (method) =>
        typeof (store as Record<string, unknown>)[method] === "function",
    )
  )
    throw new TypeError("Invalid native alpha pools store");
  return store as AlphaPoolsStore;
}
