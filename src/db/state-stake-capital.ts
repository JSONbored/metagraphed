// Stake capital from the state schema (migration 0070) behind
// src/stake-capital-store.ts: an account's own positions and a validator's
// pools, each valued at its subnet's newest daily price (market.pool_days) and
// carrying its pool's value-per-share yield. The meanings, and why they are
// kept apart, are the seam's.
//
// Every active subnet's newest epoch row, and its newest row at least the yield
// window earlier in the same registration, are found per subnet through the
// primary key and the (netuid, block_time) index, then unnested once each and
// joined by (netuid, hotkey). A dissolved subnet's last row holds no capital.
// Root (netuid 0) is read like any subnet: its alpha is TAO.
//
// The price table and the network's total are the same for every caller, so
// each is read once per NETWORK_CACHE_MS and shared (the stake reads' memo):
// a public read with an arbitrary address costs only its own positions.

import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import { encodeAccountId32 } from "../ss58.ts";
import { activeAt, registrationFloor } from "./registrations.ts";
import { memo } from "./state-stake-reads.ts";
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
/** How long one price table and network total are shared: prices are daily
 * and pools move once an epoch, while a new observation re-keys the total. */
export const NETWORK_CACHE_MS = 60_000;

const keyHex = (ss58: string): string | null =>
  isFinneySs58Address(ss58)
    ? Buffer.from(accountIdFromSs58(ss58)!).toString("hex")
    : null;
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

const SUBNETS =
  "WITH RECURSIVE n AS ((SELECT netuid FROM hotkey_alpha_epochs ORDER BY netuid LIMIT 1) " +
  "UNION ALL SELECT (SELECT x.netuid FROM hotkey_alpha_epochs x WHERE x.netuid > n.netuid " +
  "ORDER BY x.netuid LIMIT 1) FROM n WHERE n.netuid IS NOT NULL)";
const NEWEST =
  "newest AS (SELECT e.* FROM n CROSS JOIN LATERAL (SELECT netuid, block_number, block_time, hotkeys, " +
  "total_alpha, total_shares FROM hotkey_alpha_epochs x WHERE x.netuid = n.netuid " +
  `ORDER BY x.block_number DESC LIMIT 1) e WHERE ${activeAt("e.netuid", "e.block_number")})`;
const POOL =
  "pool AS (SELECT w.netuid, w.block_time, p.hotkey, p.alpha, p.shares FROM newest w " +
  "CROSS JOIN LATERAL unnest(w.hotkeys, w.total_alpha, w.total_shares) AS p(hotkey, alpha, shares) " +
  "WHERE p.shares > 0)";

/** Every active subnet's newest pools. */
export const NEWEST_POOLS = `${SUBNETS}, ${NEWEST}, ${POOL}`;

/** (window days): every active subnet's newest pools and its pools a window
 * earlier. The floor is applied to the one row the window finds, so a netuid
 * registered again inside it has no earlier pools, never the old subnet's. */
export const CAPITAL_POOLS =
  `${SUBNETS}, ${NEWEST}, ` +
  "past AS (SELECT o.* FROM newest w CROSS JOIN LATERAL (SELECT netuid, block_number, block_time, hotkeys, " +
  "total_alpha, total_shares FROM hotkey_alpha_epochs x WHERE x.netuid = w.netuid " +
  "AND x.block_time <= w.block_time - make_interval(days => ?::integer) " +
  `ORDER BY x.block_time DESC LIMIT 1) o WHERE o.block_number >= ${registrationFloor("w.netuid", "w.block_number")}), ` +
  `${POOL}, ` +
  "before AS (SELECT w.netuid, w.block_time, p.hotkey, p.alpha, p.shares FROM past w " +
  "CROSS JOIN LATERAL unnest(w.hotkeys, w.total_alpha, w.total_shares) AS p(hotkey, alpha, shares) " +
  "WHERE p.shares > 0 AND p.alpha > 0)";

/** A pool row's growth columns, from `p` (pool) and `o` (before). */
const GROWTH =
  "((p.alpha / p.shares) / (o.alpha / o.shares))::float8 AS ratio, " +
  "extract(epoch FROM p.block_time - o.block_time)::float8 AS seconds, ";
const POOL_MS =
  "(extract(epoch FROM p.block_time) * 1000)::bigint::text AS pool_ms";

export const ACCOUNT_HOLDINGS_SQL =
  CAPITAL_POOLS +
  " SELECT encode(s.hotkey, 'hex') AS hotkey, s.netuid, " +
  "(s.shares * p.alpha / p.shares / 1e9)::float8 AS alpha, " +
  GROWTH +
  POOL_MS +
  " FROM stake_shares s JOIN pool p ON p.netuid = s.netuid AND p.hotkey = s.hotkey " +
  "LEFT JOIN before o ON o.netuid = s.netuid AND o.hotkey = s.hotkey " +
  "WHERE s.coldkey = decode(?, 'hex') AND s.valid_to IS NULL " +
  "ORDER BY s.netuid, s.hotkey LIMIT ?";

const ACCOUNTS_HOLDING_COLUMNS =
  " SELECT encode(s.coldkey, 'hex') AS coldkey, encode(s.hotkey, 'hex') AS hotkey, s.netuid, " +
  "(s.shares * p.alpha / p.shares / 1e9)::float8 AS alpha, ";
const ACCOUNTS_HOLDING_POOLS =
  " FROM stake_shares s JOIN pool p ON p.netuid = s.netuid AND p.hotkey = s.hotkey";
const ACCOUNTS_HOLDING_PAGE =
  " AND s.valid_to IS NULL ORDER BY s.coldkey, s.netuid, s.hotkey LIMIT ?";

/** Many coldkeys' current positions, each with its coldkey and pool yield. */
export const ACCOUNTS_HOLDINGS_SQL =
  CAPITAL_POOLS +
  ACCOUNTS_HOLDING_COLUMNS +
  GROWTH +
  POOL_MS +
  ACCOUNTS_HOLDING_POOLS +
  " LEFT JOIN before o ON o.netuid = s.netuid AND o.hotkey = s.hotkey" +
  " WHERE s.coldkey = ANY(ARRAY(SELECT decode(h, 'hex') FROM unnest(?::text[]) h))" +
  ACCOUNTS_HOLDING_PAGE;

const CURRENT_ACCOUNTS_HOLDINGS_SQL =
  NEWEST_POOLS +
  ACCOUNTS_HOLDING_COLUMNS +
  "NULL::float8 AS ratio, NULL::float8 AS seconds, " +
  POOL_MS +
  ACCOUNTS_HOLDING_POOLS +
  " WHERE s.coldkey = ANY(ARRAY(SELECT decode(h, 'hex') FROM unnest(?::text[]) h))" +
  ACCOUNTS_HOLDING_PAGE;

/** (prices' netuids, prices, coldkeys): each named coldkey's own total in
 * TAO, one row per coldkey holding anything, and whether any of it sits on a
 * subnet without a price (its total is then unknown). Ranks the accounts list
 * without reading every position.
 *
 * The named coldkeys are the whole registered population (~25k), so they are
 * a relation the positions join, never `coldkey = ANY(ARRAY(SELECT ...))`:
 * an array from a subquery is a run-time parameter Postgres cannot hash, so
 * every position it scanned was compared against every key in turn, and the
 * statement ran into the 30 s statement timeout on every read. Joined, the
 * keys are either hashed once or each probes stake_shares_current. */
export const ACCOUNTS_TOTALS_SQL =
  NEWEST_POOLS +
  ", price AS (SELECT * FROM unnest(?::integer[], ?::float8[]) AS q(netuid, price))" +
  ", named AS (SELECT DISTINCT decode(h, 'hex') AS coldkey FROM unnest(?::text[]) h)" +
  " SELECT encode(s.coldkey, 'hex') AS coldkey, " +
  "sum((s.shares * p.alpha / p.shares / 1e9)::float8 * " +
  "CASE WHEN s.netuid = 0 THEN 1 ELSE q.price END)::float8 AS tao, " +
  "bool_or(s.netuid <> 0 AND q.price IS NULL) AS unpriced" +
  " FROM named k JOIN stake_shares s ON s.coldkey = k.coldkey AND s.valid_to IS NULL " +
  "JOIN pool p ON p.netuid = s.netuid AND p.hotkey = s.hotkey " +
  "LEFT JOIN price q ON q.netuid = s.netuid GROUP BY s.coldkey";

export const HOTKEY_POOLS_SQL =
  CAPITAL_POOLS +
  " SELECT encode(p.hotkey, 'hex') AS hotkey, p.netuid, (p.alpha / 1e9)::float8 AS alpha, " +
  GROWTH +
  POOL_MS +
  " FROM pool p LEFT JOIN before o ON o.netuid = p.netuid AND o.hotkey = p.hotkey " +
  "WHERE p.hotkey = ANY(ARRAY(SELECT decode(h, 'hex') FROM unnest(?::text[]) h)) " +
  "ORDER BY p.hotkey, p.netuid";

/** Every active subnet's pools summed, for the dominance denominator. */
export const SUBNET_POOL_TOTALS_SQL =
  "WITH RECURSIVE n AS ((SELECT netuid FROM hotkey_alpha_epochs ORDER BY netuid LIMIT 1) " +
  "UNION ALL SELECT (SELECT x.netuid FROM hotkey_alpha_epochs x WHERE x.netuid > n.netuid " +
  "ORDER BY x.netuid LIMIT 1) FROM n WHERE n.netuid IS NOT NULL) " +
  "SELECT e.netuid, e.alpha FROM n CROSS JOIN LATERAL (SELECT x.netuid, x.block_number, " +
  "(SELECT sum(a) FROM unnest(x.total_alpha) a)::float8 / 1e9 AS alpha FROM hotkey_alpha_epochs x " +
  `WHERE x.netuid = n.netuid ORDER BY x.block_number DESC LIMIT 1) e WHERE ${activeAt("e.netuid", "e.block_number")}`;

/** Each subnet's newest positive daily price and its stamp: the subnets are
 * walked through pool_days' primary key (netuid, day), and each one's newest
 * priced day is a backward scan of the same key that stops at its first row,
 * so the read is one short probe per subnet, never the whole history. */
export const SUBNET_PRICES_SQL =
  "WITH RECURSIVE n AS ((SELECT netuid FROM pool_days WHERE netuid > 0 ORDER BY netuid LIMIT 1) " +
  "UNION ALL SELECT (SELECT x.netuid FROM pool_days x WHERE x.netuid > n.netuid " +
  "ORDER BY x.netuid LIMIT 1) FROM n WHERE n.netuid IS NOT NULL) " +
  "SELECT p.netuid, p.price, (extract(epoch FROM p.observed_at) * 1000)::bigint::text AS ms " +
  "FROM n CROSS JOIN LATERAL (SELECT x.netuid, x.alpha_price AS price, x.observed_at " +
  "FROM pool_days x WHERE x.netuid = n.netuid AND x.alpha_price > 0 " +
  "ORDER BY x.day DESC LIMIT 1) p";

type PoolRow = {
  hotkey: string;
  netuid: number;
  alpha: number;
  ratio: number | null;
  seconds: number | null;
  pool_ms: string;
};

type AccountPoolRow = PoolRow & { coldkey: string };

type Priced = Map<number, { price: number; ms: number }>;

export function createStateStakeCapital(
  state: Query,
  market: Query,
): StakeCapitalStore {
  /** The key of both stake families' newest observations, or null before
   * the producer has observed both. */
  const seen = async () => {
    const rows = await state.query<{ family: string; block: string }>(
      "SELECT family, block_number::text AS block FROM observations " +
        "WHERE family = ANY(?::text[]) ORDER BY family",
      [["hotkey_alpha", "stake_shares"]],
    );
    return rows.length === 2 ? rows.map((row) => row.block).join(":") : null;
  };
  const minute = () => String(Math.floor(Date.now() / NETWORK_CACHE_MS));
  const priceTable = memo(async (): Promise<Priced> => {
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
  });
  const prices = () => priceTable(minute());
  const total = memo(async () => {
    const priced = await prices();
    let sum = 0;
    for (const row of await state.query<{ netuid: number; alpha: number }>(
      SUBNET_POOL_TOTALS_SQL,
    )) {
      const netuid = Number(row.netuid);
      const price = netuid === 0 ? 1 : priced.get(netuid)?.price;
      if (price !== undefined) sum += Number(row.alpha) * price;
    }
    return sum;
  });
  const networkTao = (observed: string) => total(`${observed}:${minute()}`);
  const valued = (rows: PoolRow[], priced: Priced): CapitalRow[] =>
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
  /** The accounts list ranks the same registered population on every
   * request, and ACCOUNTS_TOTALS_SQL aggregates every position that
   * population holds, so its cost follows the population and never the page.
   * One read of a key set's totals serves every request naming that set: as
   * it is for NETWORK_CACHE_MS, then still, while one refresh reads the next
   * minute's, so only the first request for a set waits on the aggregate. A
   * refresh that fails leaves the previous totals in place and the next
   * request tries again. */
  let ranked: {
    set: string;
    minute: string;
    value: Promise<Map<string, number | null>>;
    refresh?: Promise<Map<string, number | null>>;
  } | null = null;
  const readTotals = (keys: readonly string[]) =>
    keys.length === 0
      ? Promise.resolve(new Map<string, number | null>())
      : prices().then(async (priced) => {
          const rows = await state.query<{
            coldkey: string;
            tao: number;
            unpriced: boolean;
          }>(ACCOUNTS_TOTALS_SQL, [
            [...priced.keys()],
            [...priced.values()].map((p) => p.price),
            keys,
          ]);
          return new Map(
            rows.map((row) => [
              ss58(row.coldkey),
              row.unpriced ? null : Number(row.tao),
            ]),
          );
        });
  const totalsOf = (
    keys: readonly string[],
    set: string,
    waitForRefresh: boolean,
  ) => {
    const now = minute();
    const held = ranked;
    if (held?.set !== set) {
      const value = readTotals(keys);
      const entry = { set, minute: now, value };
      ranked = entry;
      value.catch(() => {
        if (ranked === entry) ranked = null;
      });
      return value;
    }
    if (held.minute === now) return held.value;
    if (!held.refresh) {
      const next = readTotals(keys);
      held.refresh = next;
      next.then(
        () => {
          if (ranked === held) ranked = { set, minute: now, value: next };
        },
        () => {
          delete held.refresh;
        },
      );
    }
    return waitForRefresh ? held.refresh : held.value;
  };
  const newestMs = (rows: PoolRow[]) =>
    rows.reduce((max, row) => Math.max(max, Number(row.pool_ms)), 0);
  const hexKeys = (addresses: Iterable<string>, cap: number, what: string) => {
    const keys = [...new Set(addresses)]
      .map(keyHex)
      .filter((hex): hex is string => hex !== null);
    if (keys.length > cap)
      throw new TypeError(`Too many native stake capital ${what}`);
    return keys;
  };
  // Each stake sort names the whole registered population. Keep its validated
  // keys so a repeated request or refresh skips another round of SS58 checks.
  let accountPopulation: {
    addresses: ReadonlySet<string>;
    keys: readonly string[];
    set: string;
  } | null = null;
  const keysForAccountPopulation = (coldkeys: readonly string[]) => {
    const addresses = new Set(coldkeys);
    const held = accountPopulation;
    if (
      held &&
      addresses.size === held.addresses.size &&
      [...addresses].every((address) => held.addresses.has(address))
    ) {
      return held;
    }
    const keys = hexKeys(addresses, STAKE_CAPITAL_ACCOUNT_CAP, "coldkeys");
    const set = [...keys].sort().join(",");
    accountPopulation = { addresses, keys, set };
    return accountPopulation;
  };
  const pools = async (keys: readonly string[], priced: Priced) => {
    const rows =
      keys.length === 0
        ? []
        : await state.query<PoolRow>(HOTKEY_POOLS_SQL, [
            YIELD_WINDOW_DAYS,
            keys,
          ]);
    return { rows: valued(rows, priced), capturedAt: newestMs(rows) };
  };

  return Object.freeze({
    async accountPortfolio(address: string) {
      if ((await seen()) === null) return null;
      const hex = keyHex(address);
      if (hex === null)
        return {
          holdings: { rows: [], capturedAt: 0 },
          pools: { rows: [], capturedAt: 0 },
        };
      const priced = await prices();
      const [rows, own] = await Promise.all([
        state.query<PoolRow>(ACCOUNT_HOLDINGS_SQL, [
          YIELD_WINDOW_DAYS,
          hex,
          STAKE_CAPITAL_POSITION_CAP + 1,
        ]),
        pools([hex], priced),
      ]);
      if (rows.length > STAKE_CAPITAL_POSITION_CAP)
        throw new RangeError("Native stake capital positions exceed the cap");
      return {
        holdings: { rows: valued(rows, priced), capturedAt: newestMs(rows) },
        pools: own,
      };
    },

    async accountsHoldings(
      coldkeys: readonly string[],
      { includeYield = true } = {},
    ) {
      const keys = hexKeys(coldkeys, STAKE_CAPITAL_ACCOUNT_CAP, "coldkeys");
      const observed = await seen();
      if (observed === null) return null;
      const priced = await prices();
      const limit = STAKE_CAPITAL_ACCOUNTS_POSITION_CAP + 1;
      const positions =
        keys.length === 0
          ? []
          : includeYield
            ? state.query<AccountPoolRow>(ACCOUNTS_HOLDINGS_SQL, [
                YIELD_WINDOW_DAYS,
                keys,
                limit,
              ])
            : state.query<AccountPoolRow>(CURRENT_ACCOUNTS_HOLDINGS_SQL, [
                keys,
                limit,
              ]);
      const [rows, network] = await Promise.all([
        positions,
        networkTao(observed),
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
      return { byColdkey, networkTao: network, capturedAt: newestMs(rows) };
    },

    async accountsTotals(
      coldkeys: readonly string[],
      { waitForRefresh = false } = {},
    ) {
      const { keys, set } = keysForAccountPopulation(coldkeys);
      const observed = await seen();
      if (observed === null) return null;
      const [totals, network] = await Promise.all([
        totalsOf(keys, set, waitForRefresh),
        networkTao(observed),
      ]);
      return { totals, networkTao: network };
    },

    async hotkeyPools(hotkeys: readonly string[]) {
      const keys = hexKeys(hotkeys, STAKE_CAPITAL_HOTKEY_CAP, "hotkeys");
      const observed = await seen();
      if (observed === null) return null;
      const priced = await prices();
      const [read, network] = await Promise.all([
        pools(keys, priced),
        networkTao(observed),
      ]);
      return { ...read, networkTao: network };
    },
  });
}
