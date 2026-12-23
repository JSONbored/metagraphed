// The alpha-pool serving builders -- shared by the REST handlers, the GraphQL
// resolvers and the MCP tools, so the three surfaces cannot drift. Pure and
// exported for tests; the loaders resolve the store (the native seam in
// alpha-pools-store.ts) and hand its read in.
//
// THE DECLINE IS NULL, NEVER ZERO. Before the producer has observed the stake
// families, a pool count, a holder count or an epoch count of 0 would claim a
// measured empty subnet, so each reads null with an empty list instead. A
// pool the newest epoch row does not hold is `pool: null` with a measured
// `holder_count` of 0.
//
// Amounts stay decimal text (u64 atomic units for alpha, exact decimals for
// shares); the ratios beside them are floats, for ranking and display only.
import {
  selectedAlphaPoolsStore,
  type AlphaPoolHistoryQuery,
  type AlphaPoolHistoryRead,
  type AlphaPoolHoldersRead,
  type AlphaPoolsRead,
} from "./alpha-pools-store.ts";

import type { Registration } from "./db/registrations.ts";
import { poolPerformance } from "./alpha-pool-performance.ts";

type Row = Record<string, unknown>;

function toIso(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

/** A ratio of two decimal texts, or null when it has no value. */
function ratio(numerator: string | null, denominator: string | null) {
  if (numerator === null || denominator === null) return null;
  const top = Number(numerator);
  const bottom = Number(denominator);
  if (!Number.isFinite(top) || !Number.isFinite(bottom) || bottom <= 0)
    return null;
  return top / bottom;
}

/** Which of a netuid's registrations an answer is about, and whether that
 * subnet is gone. */
export const registrationFields = (
  registration: Registration | null | undefined,
) => ({
  registered_at_block: registration?.registered_at_block ?? null,
  registration_ended_at_block: registration?.ended_at_block ?? null,
});

export function buildSubnetAlphaPools(
  read: AlphaPoolsRead | null,
  netuid: unknown,
): Row {
  return {
    schema_version: 1,
    netuid,
    observed_block: read?.block_number ?? null,
    epoch_block: read?.epoch_block ?? null,
    captured_at: read ? toIso(read.captured_ms) : null,
    ...registrationFields(read?.registration),
    pool_count: read?.pool_count ?? null,
    subnet_alpha: read?.subnet_alpha ?? null,
    pools: (read?.rows ?? []).map((row) => ({
      hotkey: row.hotkey,
      alpha: row.alpha,
      shares: row.shares,
      alpha_per_share: ratio(row.alpha, row.shares),
      share_of_subnet: ratio(row.alpha, read!.subnet_alpha),
      holder_count: row.holder_count,
    })),
  };
}

export function buildAlphaPoolHolders(
  read: AlphaPoolHoldersRead | null,
  netuid: unknown,
  hotkey: string,
): Row {
  return {
    schema_version: 1,
    netuid,
    hotkey,
    observed_block: read?.block_number ?? null,
    captured_at: read ? toIso(read.captured_ms) : null,
    ...registrationFields(read?.registration),
    pool: read?.pool
      ? {
          alpha: read.pool.alpha,
          shares: read.pool.shares,
          alpha_per_share: ratio(read.pool.alpha, read.pool.shares),
        }
      : null,
    holder_count: read?.holder_count ?? null,
    holders: (read?.rows ?? []).map((row) => ({
      coldkey: row.coldkey,
      shares: row.shares,
      alpha: row.alpha,
      share_of_pool: Number.isFinite(row.share_of_pool)
        ? row.share_of_pool
        : null,
      since_block: row.since_block,
    })),
  };
}

export function buildAlphaPoolHistory(
  read: AlphaPoolHistoryRead | null,
  netuid: unknown,
  hotkey: string,
): Row {
  const history = (read?.points ?? []).map((point) => ({
    block_number: point.block_number,
    epoch_block: point.epoch_block,
    captured_at: toIso(point.captured_ms),
    alpha: point.alpha,
    shares: point.shares,
    alpha_per_share: ratio(point.alpha, point.shares),
  }));
  const last = history.at(-1);
  const oldest = read?.oldest_block ?? null;
  return {
    schema_version: 1,
    netuid,
    hotkey,
    limit: read?.limit ?? null,
    ...registrationFields(read?.registration),
    registrations: read?.registrations ?? [],
    observed_block: read?.observed_block ?? null,
    oldest_block: oldest,
    newest_block: read?.newest_block ?? null,
    next_before:
      last && oldest !== null && last.block_number > oldest
        ? last.block_number
        : null,
    epoch_count: read === null ? null : history.length,
    performance: read?.performance ? poolPerformance(read.performance) : null,
    captured_at: history[0]?.captured_at ?? null,
    history,
  };
}

/**
 * A store read, or null.
 *
 * Null for "no store bound" AND for a read that failed -- both render as the
 * same schema-stable decline, because a caller cannot act differently on the
 * two and an error body would turn a degraded tier into a hard failure the
 * sibling subnet routes never have.
 */
async function load<T>(
  env: unknown,
  what: string,
  read: (
    store: NonNullable<ReturnType<typeof selectedAlphaPoolsStore>>,
  ) => Promise<T>,
): Promise<T | null> {
  const store = selectedAlphaPoolsStore(env);
  if (!store) return null;
  try {
    return await read(store);
  } catch (error) {
    console.error(`alpha pools store ${what} read failed:`, error);
    return null;
  }
}

export const loadSubnetAlphaPools = (env: unknown, netuid: number) =>
  load(env, "pools", (store) => store.pools(netuid));

export const loadAlphaPoolHolders = (
  env: unknown,
  netuid: number,
  hotkey: string,
) => load(env, "holders", (store) => store.holders(netuid, hotkey));

export const loadAlphaPoolHistory = (
  env: unknown,
  netuid: number,
  hotkey: string,
  query: AlphaPoolHistoryQuery,
) => load(env, "history", (store) => store.history(netuid, hotkey, query));
