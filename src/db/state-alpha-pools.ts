// Hotkey alpha pools from the state schema (ADR 0029 phase 3, migration
// 0070): the leaderboard, holders and share history behind
// src/alpha-pools-store.ts.
//
// state.hotkey_alpha_epochs holds each subnet's pools (TotalHotkeyAlpha and
// TotalHotkeySharesV2, aligned arrays keyed by hotkey) once an epoch, and
// state.stake_shares each holder's AlphaV2 shares as validity ranges. A pool
// is read from its subnet's newest epoch row, found by the primary key
// (netuid, block_number); its holders through stake_shares_current_hotkey.
// The producer drops a share row the chain reads as absent -- one stamped
// with an older AlphaShareEpoch than its pool's AlphaSharePoolEpoch, left by
// a pool that emptied -- so every current row here is a live position.
//
// Null until the producer has observed the families a read rests on, so an
// unfilled table is the decline and never "no pools".

import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import { encodeAccountId32 } from "../ss58.ts";
import {
  readDelegationReturns,
  readPoolPerformance,
} from "./alpha-pool-performance.ts";
import {
  ALPHA_POOL_HISTORY_CAP,
  ALPHA_POOL_HOLDER_CAP,
  ALPHA_POOL_ROW_CAP,
  type AlphaPoolHistoryQuery,
  type AlphaPoolsStore,
} from "../alpha-pools-store.ts";
import type { DelegationQuery } from "../delegation-returns.ts";
import { heldRead } from "../held-read.ts";
import { heldSince } from "./history-served.ts";
import { NEWEST_REGISTRATION, readRegistrations } from "./registrations.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

const ms = (column: string) =>
  `(extract(epoch FROM ${column}) * 1000)::bigint::text`;

function checkNetuid(netuid: number) {
  // A netuid is a u16; a store must not widen it into a scan nothing can
  // have asked for.
  if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
    throw new TypeError("Invalid native alpha pool subnet");
}

function hotkeyHex(hotkey: string): string {
  if (!isFinneySs58Address(hotkey))
    throw new TypeError("Invalid native alpha pool hotkey");
  return Buffer.from(accountIdFromSs58(hotkey)!).toString("hex");
}

/** Whether every family named has a whole observation. */
async function observed(state: Query, families: readonly string[]) {
  const rows = await state.query<{ family: string }>(
    "SELECT family FROM observations WHERE family = ANY(?::text[])",
    [[...families]],
  );
  return families.every((family) => rows.some((row) => row.family === family));
}

const BOTH = ["stake_shares", "hotkey_alpha"] as const;

/** (netuid, three times): the newest epoch row of a netuid's newest registration as
 * one row per pool, the most alpha first, each with its current holder count,
 * and the row's own totals over every pool. */
const POOLS_SQL =
  "WITH e AS (SELECT block_number, epoch_block, block_time, hotkeys, total_alpha, total_shares " +
  "FROM hotkey_alpha_epochs WHERE netuid = ? " +
  `AND block_number >= ${NEWEST_REGISTRATION} ` +
  "ORDER BY block_number DESC LIMIT 1), " +
  "pool AS (SELECT p.hotkey, p.alpha, p.shares FROM e " +
  "CROSS JOIN LATERAL unnest(e.hotkeys, e.total_alpha, e.total_shares) AS p(hotkey, alpha, shares) " +
  "WHERE p.alpha > 0 OR p.shares > 0), " +
  "ranked AS (SELECT hotkey, alpha, shares, count(*) OVER () AS pool_count, " +
  "sum(alpha) OVER () AS subnet_alpha FROM pool ORDER BY alpha DESC, hotkey " +
  `LIMIT ${ALPHA_POOL_ROW_CAP}) ` +
  "SELECT e.block_number::text AS block, e.epoch_block::text AS epoch, " +
  `${ms("e.block_time")} AS captured, r.pool_count::text AS pool_count, ` +
  "r.subnet_alpha::text AS subnet_alpha, encode(r.hotkey, 'hex') AS hotkey, " +
  "r.alpha::text AS alpha, r.shares::text AS shares, " +
  "(SELECT count(*) FROM stake_shares s WHERE s.hotkey = r.hotkey AND s.netuid = ? " +
  "AND s.valid_to IS NULL)::text AS holders " +
  "FROM e LEFT JOIN ranked r ON true ORDER BY r.alpha DESC NULLS LAST, r.hotkey";

/** (hotkey hex, netuid, netuid): one pool at that same epoch row. */
const POOL_SQL =
  "SELECT x.block_number::text AS block, " +
  `${ms("x.block_time")} AS captured, ` +
  "x.total_alpha[x.i]::text AS alpha, x.total_shares[x.i]::text AS shares FROM (" +
  "SELECT block_number, block_time, total_alpha, total_shares, " +
  "array_position(hotkeys, decode(?, 'hex')) AS i FROM hotkey_alpha_epochs " +
  `WHERE netuid = ? AND block_number >= ${NEWEST_REGISTRATION} ` +
  "ORDER BY block_number DESC LIMIT 1) x";

/** (pool alpha, pool shares, pool shares, hotkey hex, netuid): the pool's
 * current holders, the most shares first, each priced against the pool. */
const HOLDERS_SQL =
  "SELECT encode(h.coldkey, 'hex') AS coldkey, h.shares::text AS shares, h.alpha, h.share_of_pool, " +
  `${heldSince("stake_shares", "h", ["coldkey", "hotkey", "netuid"], "shares")}::text AS since, h.holder_count FROM (` +
  "SELECT s.coldkey, s.hotkey, s.netuid, s.shares, " +
  "floor(s.shares * ?::numeric / ?::numeric)::text AS alpha, " +
  "(s.shares / ?::numeric)::float8 AS share_of_pool, s.valid_from, " +
  "count(*) OVER ()::text AS holder_count FROM stake_shares s " +
  "WHERE s.hotkey = decode(?, 'hex') AND s.netuid = ? AND s.valid_to IS NULL " +
  `ORDER BY s.shares DESC, s.coldkey LIMIT ${ALPHA_POOL_HOLDER_CAP}) h ` +
  "ORDER BY h.shares DESC, h.coldkey";

// (netuid, first block, block past the last, twice): two index seeks,
// independent of page depth. The last completed pass fences both the stored
// bounds and the page against partial writes, and the registration fences them
// against the netuid's other subnets.
const BOUNDS_SQL =
  "SELECT o.block_number::text AS observed, " +
  "(SELECT block_number::text FROM hotkey_alpha_epochs e " +
  "WHERE e.netuid = ? AND e.block_number >= ? AND e.block_number < ? AND e.block_number <= o.block_number " +
  "ORDER BY e.block_number ASC LIMIT 1) AS oldest, " +
  "(SELECT block_number::text FROM hotkey_alpha_epochs e " +
  "WHERE e.netuid = ? AND e.block_number >= ? AND e.block_number < ? AND e.block_number <= o.block_number " +
  "ORDER BY e.block_number DESC LIMIT 1) AS newest " +
  "FROM observations o WHERE o.family = 'hotkey_alpha'";

type Bounds = {
  observed: string;
  oldest: string | null;
  newest: string | null;
};

/** (hotkey hex, netuid, first block, inclusive upper bound, page size). */
const HISTORY_SQL =
  "SELECT x.block_number::text AS block, x.epoch_block::text AS epoch, " +
  `${ms("x.block_time")} AS captured, ` +
  "x.total_alpha[x.i]::text AS alpha, x.total_shares[x.i]::text AS shares FROM (" +
  "SELECT block_number, epoch_block, block_time, total_alpha, total_shares, " +
  "array_position(hotkeys, decode(?, 'hex')) AS i FROM hotkey_alpha_epochs " +
  "WHERE netuid = ? AND block_number >= ?::bigint AND block_number <= ?::bigint " +
  "ORDER BY block_number DESC LIMIT ?) x " +
  "ORDER BY x.block_number DESC";

type PoolRow = {
  block: string;
  epoch: string;
  captured: string;
  pool_count: string | null;
  subnet_alpha: string | null;
  hotkey: string | null;
  alpha: string | null;
  shares: string | null;
  holders: string | null;
};

type HolderRow = {
  coldkey: string;
  shares: string;
  alpha: string;
  share_of_pool: number;
  since: string;
  holder_count: string;
};

type HistoryRow = {
  block: string;
  epoch: string;
  captured: string;
  alpha: string | null;
  shares: string | null;
};

/** Every subnet's validators at a window's ends, the same for every caller. */
const NETWORK_RETURNS_HELD_MS = 60_000;

export function createStateAlphaPoolsStore(
  state: Query,
  market?: Query,
): AlphaPoolsStore {
  const network = heldRead(
    (days: string) =>
      readDelegationReturns(state, market!, {
        netuid: null,
        hotkey: null,
        days: days.split(",").map(Number),
      }),
    NETWORK_RETURNS_HELD_MS,
  );
  return Object.freeze({
    async pools(netuid: number) {
      checkNetuid(netuid);
      if (!(await observed(state, BOTH))) return null;
      const [rows, registrations] = await Promise.all([
        state.query<PoolRow>(POOLS_SQL, [netuid, netuid, netuid]),
        readRegistrations(state, netuid),
      ]);
      // No epoch row: the subnet has not run an epoch the producer saw.
      const [first] = rows;
      if (!first) return null;
      const pools = rows.filter((row) => row.hotkey !== null);
      return {
        block_number: Number(first.block),
        epoch_block: Number(first.epoch),
        captured_ms: Number(first.captured),
        registration: registrations[0] ?? null,
        pool_count: pools.length > 0 ? Number(first.pool_count) : 0,
        subnet_alpha: pools.length > 0 ? String(first.subnet_alpha) : "0",
        rows: pools.map((row) => ({
          hotkey: ss58(row.hotkey!),
          alpha: String(row.alpha),
          shares: String(row.shares),
          holder_count: Number(row.holders),
        })),
      };
    },

    async holders(netuid: number, hotkey: string) {
      checkNetuid(netuid);
      const hex = hotkeyHex(hotkey);
      if (!(await observed(state, BOTH))) return null;
      const [[pool], registrations] = await Promise.all([
        state.query<{
          block: string;
          captured: string;
          alpha: string | null;
          shares: string | null;
        }>(POOL_SQL, [hex, netuid, netuid]),
        readRegistrations(state, netuid),
      ]);
      if (!pool) return null;
      const live =
        pool.alpha !== null && pool.shares !== null && Number(pool.shares) > 0;
      const rows = live
        ? await state.query<HolderRow>(HOLDERS_SQL, [
            pool.alpha,
            pool.shares,
            pool.shares,
            hex,
            netuid,
          ])
        : [];
      return {
        block_number: Number(pool.block),
        captured_ms: Number(pool.captured),
        registration: registrations[0] ?? null,
        pool:
          pool.alpha !== null && pool.shares !== null
            ? { alpha: pool.alpha, shares: pool.shares }
            : null,
        holder_count: rows.length > 0 ? Number(rows[0]!.holder_count) : 0,
        rows: rows.map((row) => ({
          coldkey: ss58(row.coldkey),
          shares: row.shares,
          alpha: row.alpha,
          share_of_pool: Number(row.share_of_pool),
          since_block: Number(row.since),
        })),
      };
    },

    async history(
      netuid: number,
      hotkey: string,
      query: AlphaPoolHistoryQuery = {},
    ) {
      checkNetuid(netuid);
      const hex = hotkeyHex(hotkey);
      const limit = query.limit ?? ALPHA_POOL_HISTORY_CAP;
      const before = query.before;
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > ALPHA_POOL_HISTORY_CAP
      )
        throw new TypeError("Invalid alpha pool history limit");
      if (before != null && (!Number.isSafeInteger(before) || before < 0))
        throw new TypeError("Invalid alpha pool history block");
      const registrations = await readRegistrations(state, netuid);
      // The newest registration, or the one asked for. One this netuid never
      // had is an empty answer beside the list of those it did.
      const asked = query.registration ?? null;
      const index =
        asked === null
          ? 0
          : registrations.findIndex((one) => one.registered_at_block === asked);
      const registration = registrations[index] ?? null;
      const from = registration?.registered_at_block ?? 0;
      // It runs up to the next registration, so every stored epoch is in one.
      const past =
        index < 0
          ? 0
          : (registrations[index - 1]?.registered_at_block ??
            Number.MAX_SAFE_INTEGER);
      const [bounds] = await state.query<Bounds>(BOUNDS_SQL, [
        netuid,
        from,
        past,
        netuid,
        from,
        past,
      ]);
      if (!bounds) return null;
      const observed = Number(bounds.observed);
      const end = Math.min(observed, past - 1, (before ?? past) - 1);
      const rows = await state.query<HistoryRow>(HISTORY_SQL, [
        hex,
        netuid,
        from,
        end,
        limit,
      ]);
      return {
        performance:
          query.include_performance && market && rows.length
            ? await readPoolPerformance(
                state,
                market,
                netuid,
                hex,
                Number(rows[0]!.block),
              )
            : null,
        limit,
        registration,
        registrations,
        observed_block: observed,
        oldest_block: bounds.oldest === null ? null : Number(bounds.oldest),
        newest_block: bounds.newest === null ? null : Number(bounds.newest),
        points: rows.map((row) => ({
          block_number: Number(row.block),
          epoch_block: Number(row.epoch),
          captured_ms: Number(row.captured),
          alpha: row.alpha,
          shares: row.shares,
        })),
      };
    },

    ...(market && {
      async returns(query: DelegationQuery) {
        if (query.netuid !== null) checkNetuid(query.netuid);
        const hotkey = query.hotkey === null ? null : hotkeyHex(query.hotkey);
        return {
          hotkey,
          epochs:
            query.netuid === null && hotkey === null
              ? await network(query.days.join(","))
              : await readDelegationReturns(state, market, {
                  ...query,
                  hotkey,
                }),
        };
      },
    }),
  });
}
