// An account's stake, balance and prices at a list of blocks, from the state
// and market schemas (migrations 0070, 0073 and 0074), behind
// src/account-performance-store.ts.
//
// WHAT A POSITION WAS. state.stake_shares keeps each coldkey's shares of a
// pool as validity ranges, and state.hotkey_alpha_epochs each pool's alpha
// and shares after every epoch. Stake flows move a pool's alpha and shares
// together, so alpha per share changes only with rewards: the shares held at
// a block times the newest rate at or before it is the position there.
//
// The shares are observed by passes, not at every block. A row's own block is
// what it was seen at: an event after it, up to the block asked for, is not in
// it yet. Each holding carries that block, and the caller adds those events.
//
// Bounded: at most PERFORMANCE_POSITION_CAP pairs, each one indexed probe per
// mark; one epoch row per subnet and mark, never older than a day.

import type {
  AccountPerformanceStore,
  PerformanceMark,
  PerformanceStateRead,
} from "../account-performance-store.ts";
import { finneyKeyHex, ss58FromKeyHex } from "../state-account-keys.ts";
import { registrationFloor } from "./registrations.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The most (hotkey, subnet) pairs one account is read for. */
export const PERFORMANCE_POSITION_CAP = 512;
/** The oldest epoch observation a mark may use: a day at 12 s a block. */
export const PERFORMANCE_POOL_BLOCKS = 7_200;
/** The most owned hotkeys whose delegated stake is summed. */
export const PERFORMANCE_OWNED_CAP = 256;
/** How long the first held block is served from memory; it only moves back. */
export const STAKE_FROM_TTL_MS = 60 * 60 * 1000;

const PAIRS = "unnest(?::text[], ?::integer[]) WITH ORDINALITY";

/** (coldkey, coldkey, coldkey, cap): every pair held since coverage began, by
 * one step of the primary key each. */
const POSITIONS_SQL =
  "WITH RECURSIVE held AS (" +
  "(SELECT s.hotkey, s.netuid FROM stake_shares s WHERE s.coldkey = decode(?, 'hex') " +
  "ORDER BY s.hotkey, s.netuid LIMIT 1) UNION ALL " +
  "SELECT n.hotkey, n.netuid FROM held h CROSS JOIN LATERAL (" +
  "SELECT s.hotkey, s.netuid FROM stake_shares s WHERE s.coldkey = decode(?, 'hex') " +
  "AND (s.hotkey, s.netuid) > (h.hotkey, h.netuid) ORDER BY s.hotkey, s.netuid LIMIT 1) n) " +
  "SELECT encode(h.hotkey, 'hex') AS hotkey, h.netuid, EXISTS (SELECT FROM hotkey_owners o " +
  "WHERE o.hotkey = h.hotkey AND o.valid_to IS NULL AND o.coldkey = decode(?, 'hex')) AS owned " +
  "FROM held h LIMIT ?";

/** (hotkeys, netuids, blocks, coldkey): the newest share row at each mark. */
const HOLDINGS_SQL =
  "SELECT p.k::integer - 1 AS position, m.i::integer - 1 AS mark, " +
  "CASE WHEN s.valid_to <= m.block THEN 0 ELSE s.shares END::float8 AS shares, " +
  "CASE WHEN s.valid_to <= m.block THEN s.valid_to ELSE s.valid_from END::float8 AS seen " +
  `FROM ${PAIRS} AS p(hotkey, netuid, k) ` +
  "CROSS JOIN unnest(?::bigint[]) WITH ORDINALITY AS m(block, i) " +
  "CROSS JOIN LATERAL (SELECT shares, valid_from, valid_to FROM stake_shares " +
  "WHERE coldkey = decode(?, 'hex') AND hotkey = decode(p.hotkey, 'hex') " +
  "AND netuid = p.netuid AND valid_from <= m.block ORDER BY valid_from DESC LIMIT 1) s";

/** (netuids, blocks, day, hotkeys, netuids): each pool's rate at each mark,
 * never one of the subnet that held the netuid before it. */
const RATES_SQL =
  "SELECT p.k::integer - 1 AS position, m.i::integer - 1 AS mark, " +
  "e.block_number::float8 AS block, " +
  "(e.total_alpha[x.at]::numeric / e.total_shares[x.at])::float8 AS rate " +
  "FROM (SELECT DISTINCT netuid FROM unnest(?::integer[]) AS u(netuid)) n " +
  "CROSS JOIN unnest(?::bigint[]) WITH ORDINALITY AS m(block, i) " +
  "CROSS JOIN LATERAL (SELECT block_number, hotkeys, total_alpha, total_shares " +
  "FROM hotkey_alpha_epochs WHERE netuid = n.netuid AND block_number <= m.block " +
  `AND block_number > m.block - ? AND block_number >= ${registrationFloor("n.netuid", "m.block")} ` +
  "ORDER BY block_number DESC LIMIT 1) e " +
  `JOIN ${PAIRS} AS p(hotkey, netuid, k) ON p.netuid = n.netuid ` +
  "CROSS JOIN LATERAL (SELECT array_position(e.hotkeys, decode(p.hotkey, 'hex')) AS at) x " +
  "WHERE e.total_shares[x.at] > 0";

/** (days, account): the newest balance day at or before each mark's day. */
const BALANCES_SQL =
  "SELECT m.i::integer - 1 AS mark, (b.free + b.reserved)::float8 AS rao, " +
  "b.block_number::float8 AS seen FROM unnest(?::date[]) WITH ORDINALITY AS m(day, i) " +
  "CROSS JOIN LATERAL (SELECT free, reserved, block_number FROM balance_days " +
  "WHERE account = decode(?, 'hex') AND day <= m.day ORDER BY day DESC LIMIT 1) b";

const TENURES_SQL =
  'SELECT netuid, registered_at_block::float8 AS "from", ' +
  'CASE WHEN bool_or(valid_to IS NULL) THEN NULL ELSE max(valid_to) END::float8 AS "to" ' +
  "FROM subnets WHERE netuid = ANY(?::integer[]) " +
  "GROUP BY netuid, registered_at_block ORDER BY netuid, registered_at_block";

const OWNED_SQL =
  "SELECT encode(hotkey, 'hex') AS hotkey FROM hotkey_owners " +
  "WHERE coldkey = decode(?, 'hex') AND valid_to IS NULL ORDER BY hotkey LIMIT ?";

/** (netuids, blocks, ms): the spot price at each mark, at most two hours old. */
const PRICES_SQL =
  "SELECT n.netuid, m.i::integer - 1 AS mark, (p.price / 1e9)::float8 AS price " +
  "FROM unnest(?::integer[]) AS n(netuid) " +
  "CROSS JOIN unnest(?::bigint[], ?::float8[]) WITH ORDINALITY AS m(block, ms, i) " +
  "CROSS JOIN LATERAL (SELECT price, observed_at FROM pool_samples " +
  "WHERE netuid = n.netuid AND block_number <= m.block ORDER BY block_number DESC LIMIT 1) p " +
  "WHERE p.price > 0 AND p.observed_at >= to_timestamp(m.ms / 1000) - interval '2 hours'";

const USD_SQL =
  "SELECT m.i::integer - 1 AS mark, u.usd_per_tao::float8 AS usd " +
  "FROM unnest(?::float8[]) WITH ORDINALITY AS m(ms, i) " +
  "CROSS JOIN LATERAL (SELECT usd_per_tao, observed_at FROM tao_usd " +
  "WHERE observed_at <= to_timestamp(m.ms / 1000) " +
  "ORDER BY observed_at DESC, eth_block DESC LIMIT 1) u " +
  "WHERE u.usd_per_tao IS NOT NULL " +
  "AND u.observed_at >= to_timestamp(m.ms / 1000) - interval '2 hours'";

const POOLS_SQL =
  "SELECT n.netuid, (p.tao_in / 1e9)::float8 AS tao_in, (p.alpha_in / 1e9)::float8 AS alpha_in, " +
  "(p.fee_rate / 65535.0)::float8 AS fee, " +
  "(extract(epoch FROM p.observed_at) * 1000)::float8 AS observed_ms " +
  "FROM unnest(?::integer[]) AS n(netuid) CROSS JOIN LATERAL (" +
  "SELECT tao_in, alpha_in, fee_rate, observed_at FROM pool_samples " +
  "WHERE netuid = n.netuid ORDER BY block_number DESC LIMIT 1) p " +
  "WHERE p.tao_in > 0 AND p.alpha_in > 0 AND p.fee_rate IS NOT NULL";

export function createStateAccountPerformance(
  state: Query,
  market: Query,
  { now = Date.now }: { now?: () => number } = {},
): AccountPerformanceStore {
  // No index leads with valid_from, so the first held block is a walk of the
  // table: read once an hour, and shared by callers while it runs.
  let first: { at: number; value: Promise<number | null> } | null = null;
  const stakeFrom = () => {
    if (!first || now() - first.at >= STAKE_FROM_TTL_MS) {
      const value = state
        .query<{ block: number | null }>(
          "SELECT min(valid_from)::float8 AS block FROM stake_shares",
        )
        .then(([row]) => row!.block);
      const held = { at: now(), value };
      first = held;
      value.catch(() => {
        first = null;
      });
    }
    return first.value;
  };
  const ss58 = (hex: string) => ss58FromKeyHex(hex) as string;

  return Object.freeze({
    async read(
      account: string,
      marks: readonly PerformanceMark[],
      asked: readonly number[],
    ): Promise<PerformanceStateRead> {
      const key = finneyKeyHex(account);
      if (key === null) throw new TypeError("Invalid native account identity");
      const [stake_from, held, owned] = await Promise.all([
        stakeFrom(),
        state.query<{ hotkey: string; netuid: number; owned: boolean }>(
          POSITIONS_SQL,
          [key, key, key, PERFORMANCE_POSITION_CAP + 1],
        ),
        state.query<{ hotkey: string }>(OWNED_SQL, [
          key,
          PERFORMANCE_OWNED_CAP,
        ]),
      ]);
      const read: PerformanceStateRead = {
        stake_from,
        overflow: held.length > PERFORMANCE_POSITION_CAP,
        positions: held.map((row) => ({ ...row, hotkey: ss58(row.hotkey) })),
        holdings: [],
        rates: [],
        balances: [],
        prices: [],
        usd: [],
        tenures: [],
        pools: [],
        owned_hotkeys: owned.map((row) => ss58(row.hotkey)),
      };
      if (read.overflow) return read;
      const hotkeys = held.map((row) => row.hotkey);
      const netuids = held.map((row) => row.netuid);
      const blocks = marks.map((mark) => mark.block);
      const times = marks.map((mark) => mark.ms);
      const days = times.map((ms) => new Date(ms).toISOString().slice(0, 10));
      const subnets = [...new Set([...netuids, ...asked])];
      const priced = subnets.filter((netuid) => netuid !== 0);
      const [holdings, rates, balances, tenures, prices, usd, pools] =
        await Promise.all([
          state.query<PerformanceStateRead["holdings"][number]>(HOLDINGS_SQL, [
            hotkeys,
            netuids,
            blocks,
            key,
          ]),
          state.query<PerformanceStateRead["rates"][number]>(RATES_SQL, [
            netuids,
            blocks,
            PERFORMANCE_POOL_BLOCKS,
            hotkeys,
            netuids,
          ]),
          state.query<PerformanceStateRead["balances"][number]>(BALANCES_SQL, [
            days,
            key,
          ]),
          state.query<PerformanceStateRead["tenures"][number]>(TENURES_SQL, [
            subnets,
          ]),
          market.query<PerformanceStateRead["prices"][number]>(PRICES_SQL, [
            priced,
            blocks,
            times,
          ]),
          market.query<PerformanceStateRead["usd"][number]>(USD_SQL, [times]),
          market.query<PerformanceStateRead["pools"][number]>(POOLS_SQL, [
            priced,
          ]),
        ]);
      return {
        ...read,
        holdings,
        rates,
        balances,
        tenures,
        prices,
        usd,
        pools,
      };
    },
  });
}
