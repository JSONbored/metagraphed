// Stake capital from the state schema (migration 0070) behind
// src/stake-capital-store.ts: an account's own positions and a validator's
// pools, each valued at its subnet's newest daily price (market.pool_days) and
// carrying its pool's value-per-share yield. The meanings, and why they are
// kept apart, are the seam's.
//
// Every subnet's newest epoch row and its newest row at least the yield window
// earlier are found per subnet through the primary key and the (netuid,
// block_time) index, then unnested once each and joined by (netuid, hotkey).
// Root (netuid 0) is read like any subnet: its alpha is TAO.

import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import { encodeAccountId32 } from "../ss58.ts";
import {
  annualizedYield,
  YIELD_WINDOW_DAYS,
  type CapitalRow,
  type StakeCapitalStore,
} from "../stake-capital-store.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The most hotkeys one pool read names: every permitted validator, at most
 * 64 permits on each of 128 subnets, with room. */
export const STAKE_CAPITAL_HOTKEY_CAP = 16_384;
/** The most positions one account read returns. */
export const STAKE_CAPITAL_POSITION_CAP = 4096;
/** The most coldkeys one many-account read names: every registered hotkey,
 * at most 256 UIDs on each of 128 subnets and root's 64, with room. */
export const STAKE_CAPITAL_ACCOUNT_CAP = 65_536;
/** The most positions one many-account read returns. */
export const STAKE_CAPITAL_ACCOUNTS_POSITION_CAP = 262_144;

const keyHex = (ss58: string): string | null =>
  isFinneySs58Address(ss58)
    ? Buffer.from(accountIdFromSs58(ss58)!).toString("hex")
    : null;
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

/** (window days): every subnet's newest pools and its pools a window earlier. */
export const CAPITAL_POOLS =
  "WITH RECURSIVE n AS ((SELECT netuid FROM hotkey_alpha_epochs ORDER BY netuid LIMIT 1) " +
  "UNION ALL SELECT (SELECT x.netuid FROM hotkey_alpha_epochs x WHERE x.netuid > n.netuid " +
  "ORDER BY x.netuid LIMIT 1) FROM n WHERE n.netuid IS NOT NULL), " +
  "newest AS (SELECT e.* FROM n CROSS JOIN LATERAL (SELECT netuid, block_time, hotkeys, " +
  "total_alpha, total_shares FROM hotkey_alpha_epochs x WHERE x.netuid = n.netuid " +
  "ORDER BY x.block_number DESC LIMIT 1) e), " +
  "past AS (SELECT o.* FROM newest w CROSS JOIN LATERAL (SELECT netuid, block_time, hotkeys, " +
  "total_alpha, total_shares FROM hotkey_alpha_epochs x WHERE x.netuid = w.netuid " +
  "AND x.block_time <= w.block_time - make_interval(days => ?::integer) " +
  "ORDER BY x.block_time DESC LIMIT 1) o), " +
  "pool AS (SELECT w.netuid, w.block_time, p.hotkey, p.alpha, p.shares FROM newest w " +
  "CROSS JOIN LATERAL unnest(w.hotkeys, w.total_alpha, w.total_shares) AS p(hotkey, alpha, shares) " +
  "WHERE p.shares > 0), " +
  "before AS (SELECT w.netuid, w.block_time, p.hotkey, p.alpha, p.shares FROM past w " +
  "CROSS JOIN LATERAL unnest(w.hotkeys, w.total_alpha, w.total_shares) AS p(hotkey, alpha, shares) " +
  "WHERE p.shares > 0 AND p.alpha > 0)";

/** A pool row's growth columns, from `p` (pool) and `o` (before). */
const GROWTH =
  "((p.alpha / p.shares) / (o.alpha / o.shares))::float8 AS ratio, " +
  "extract(epoch FROM p.block_time - o.block_time)::float8 AS seconds, " +
  "(extract(epoch FROM p.block_time) * 1000)::bigint::text AS pool_ms";

export const ACCOUNT_HOLDINGS_SQL =
  CAPITAL_POOLS +
  " SELECT encode(s.hotkey, 'hex') AS hotkey, s.netuid, " +
  "(s.shares * p.alpha / p.shares / 1e9)::float8 AS alpha, " +
  GROWTH +
  " FROM stake_shares s JOIN pool p ON p.netuid = s.netuid AND p.hotkey = s.hotkey " +
  "LEFT JOIN before o ON o.netuid = s.netuid AND o.hotkey = s.hotkey " +
  "WHERE s.coldkey = decode(?, 'hex') AND s.valid_to IS NULL " +
  "ORDER BY s.netuid, s.hotkey LIMIT ?";

/** Many coldkeys' current positions, each with its coldkey. */
export const ACCOUNTS_HOLDINGS_SQL =
  CAPITAL_POOLS +
  " SELECT encode(s.coldkey, 'hex') AS coldkey, encode(s.hotkey, 'hex') AS hotkey, s.netuid, " +
  "(s.shares * p.alpha / p.shares / 1e9)::float8 AS alpha, " +
  GROWTH +
  " FROM stake_shares s JOIN pool p ON p.netuid = s.netuid AND p.hotkey = s.hotkey " +
  "LEFT JOIN before o ON o.netuid = s.netuid AND o.hotkey = s.hotkey " +
  "WHERE s.coldkey = ANY(ARRAY(SELECT decode(h, 'hex') FROM unnest(?::text[]) h)) " +
  "AND s.valid_to IS NULL " +
  "ORDER BY s.coldkey, s.netuid, s.hotkey LIMIT ?";

export const HOTKEY_POOLS_SQL =
  CAPITAL_POOLS +
  " SELECT encode(p.hotkey, 'hex') AS hotkey, p.netuid, (p.alpha / 1e9)::float8 AS alpha, " +
  GROWTH +
  " FROM pool p LEFT JOIN before o ON o.netuid = p.netuid AND o.hotkey = p.hotkey " +
  "WHERE p.hotkey = ANY(ARRAY(SELECT decode(h, 'hex') FROM unnest(?::text[]) h)) " +
  "ORDER BY p.hotkey, p.netuid";

/** Every subnet's pools summed, for the dominance denominator. */
export const SUBNET_POOL_TOTALS_SQL =
  "WITH RECURSIVE n AS ((SELECT netuid FROM hotkey_alpha_epochs ORDER BY netuid LIMIT 1) " +
  "UNION ALL SELECT (SELECT x.netuid FROM hotkey_alpha_epochs x WHERE x.netuid > n.netuid " +
  "ORDER BY x.netuid LIMIT 1) FROM n WHERE n.netuid IS NOT NULL) " +
  "SELECT e.netuid, e.alpha FROM n CROSS JOIN LATERAL (SELECT x.netuid, " +
  "(SELECT sum(a) FROM unnest(x.total_alpha) a)::float8 / 1e9 AS alpha FROM hotkey_alpha_epochs x " +
  "WHERE x.netuid = n.netuid ORDER BY x.block_number DESC LIMIT 1) e";

/** Each subnet's newest positive daily price and its stamp. */
export const SUBNET_PRICES_SQL =
  "SELECT netuid, price, (extract(epoch FROM observed_at) * 1000)::bigint::text AS ms FROM (" +
  "SELECT DISTINCT ON (netuid) netuid, alpha_price AS price, observed_at FROM pool_days " +
  "WHERE netuid > 0 AND alpha_price > 0 ORDER BY netuid, day DESC) p";

type PoolRow = {
  hotkey: string;
  netuid: number;
  alpha: number;
  ratio: number | null;
  seconds: number | null;
  pool_ms: string;
};

export function createStateStakeCapital(
  state: Query,
  market: Query,
): StakeCapitalStore {
  const seen = async () => {
    const rows = await state.query<{ family: string }>(
      "SELECT family FROM observations WHERE family = ANY(?::text[])",
      [["stake_shares", "hotkey_alpha"]],
    );
    return rows.length === 2;
  };
  const prices = async () => {
    const rows = await market.query<{
      netuid: number;
      price: number;
      ms: string;
    }>(SUBNET_PRICES_SQL);
    return new Map(
      rows.map((row) => [
        Number(row.netuid),
        { price: Number(row.price), ms: Number(row.ms) },
      ]),
    );
  };
  const valued = (
    rows: PoolRow[],
    priced: Map<number, { price: number; ms: number }>,
  ): CapitalRow[] =>
    rows.map((row) => {
      const netuid = Number(row.netuid);
      const alpha = Number(row.alpha);
      const price = netuid === 0 ? null : (priced.get(netuid) ?? null);
      return {
        hotkey: ss58(row.hotkey),
        netuid,
        alpha,
        tao: netuid === 0 ? alpha : price ? alpha * price.price : null,
        priced_at: price?.ms ?? null,
        yield: annualizedYield(row.ratio, row.seconds),
      };
    });
  const networkTao = async (
    priced: Map<number, { price: number; ms: number }>,
  ) => {
    let total = 0;
    for (const row of await state.query<{ netuid: number; alpha: number }>(
      SUBNET_POOL_TOTALS_SQL,
    )) {
      const netuid = Number(row.netuid);
      const price = netuid === 0 ? 1 : priced.get(netuid)?.price;
      if (price !== undefined) total += Number(row.alpha) * price;
    }
    return total;
  };
  const newestMs = (rows: PoolRow[]) =>
    rows.reduce((max, row) => Math.max(max, Number(row.pool_ms)), 0);

  return Object.freeze({
    async accountHoldings(coldkey: string) {
      if (!(await seen())) return null;
      const hex = keyHex(coldkey);
      if (hex === null) return { rows: [], capturedAt: 0 };
      const [rows, priced] = await Promise.all([
        state.query<PoolRow>(ACCOUNT_HOLDINGS_SQL, [
          YIELD_WINDOW_DAYS,
          hex,
          STAKE_CAPITAL_POSITION_CAP + 1,
        ]),
        prices(),
      ]);
      if (rows.length > STAKE_CAPITAL_POSITION_CAP)
        throw new RangeError("Native stake capital positions exceed the cap");
      return { rows: valued(rows, priced), capturedAt: newestMs(rows) };
    },

    async accountsHoldings(coldkeys: readonly string[]) {
      const keys = [...new Set(coldkeys)]
        .map(keyHex)
        .filter((hex): hex is string => hex !== null);
      if (keys.length > STAKE_CAPITAL_ACCOUNT_CAP)
        throw new TypeError("Too many native stake capital coldkeys");
      if (!(await seen())) return null;
      const priced = await prices();
      const [rows, total] = await Promise.all([
        keys.length === 0
          ? Promise.resolve([] as (PoolRow & { coldkey: string })[])
          : state.query<PoolRow & { coldkey: string }>(ACCOUNTS_HOLDINGS_SQL, [
              YIELD_WINDOW_DAYS,
              keys,
              STAKE_CAPITAL_ACCOUNTS_POSITION_CAP + 1,
            ]),
        networkTao(priced),
      ]);
      if (rows.length > STAKE_CAPITAL_ACCOUNTS_POSITION_CAP)
        throw new RangeError("Native stake capital positions exceed the cap");
      const byColdkey = new Map<string, CapitalRow[]>();
      const values = valued(rows, priced);
      rows.forEach((row, index) => {
        const coldkey = ss58(row.coldkey);
        const list = byColdkey.get(coldkey);
        if (list) list.push(values[index]!);
        else byColdkey.set(coldkey, [values[index]!]);
      });
      return { byColdkey, networkTao: total, capturedAt: newestMs(rows) };
    },

    async hotkeyPools(hotkeys: readonly string[]) {
      const keys = [...new Set(hotkeys)]
        .map(keyHex)
        .filter((hex): hex is string => hex !== null);
      if (keys.length > STAKE_CAPITAL_HOTKEY_CAP)
        throw new TypeError("Too many native stake capital hotkeys");
      if (!(await seen())) return null;
      const priced = await prices();
      const [rows, total] = await Promise.all([
        keys.length === 0
          ? Promise.resolve([] as PoolRow[])
          : state.query<PoolRow>(HOTKEY_POOLS_SQL, [YIELD_WINDOW_DAYS, keys]),
        networkTao(priced),
      ]);
      return {
        rows: valued(rows, priced),
        networkTao: total,
        capturedAt: newestMs(rows),
      };
    },
  });
}
