// Stake reads from the state schema (ADR 0029 phase 3, migration 0070), the
// one source of /subnets/{netuid}/holders, /chain/holders,
// /validators/{hotkey}/nominators (positions basis),
// /accounts/{ss58}/positions, the nominator counts on /validators and the
// owner's stake split on /subnets/{netuid}/owner-capture. Each answers in the
// shape the retired app ledger's read gave once the producer has observed the
// families it rests on, and null until then: its loader declines rather than
// reading the ledgers, which retired with their sync lanes (MET-7467).
//
// The pricing. state.stake_shares holds every coldkey's AlphaV2 shares of a
// hotkey's pool as validity ranges over the stake_shares passes, and
// state.hotkey_alpha_epochs each pool's TotalHotkeyAlpha and
// TotalHotkeySharesV2 at the first pass after each epoch. One pass walks both
// at one block, so a subnet's answer is read at ONE block: its newest epoch
// row at or before the newest whole stake_shares pass, with the shares as
// they stood at that row's block (the current rows begun by then and the
// closed rows still open at it). A position's alpha is
// shares x total_alpha / total_shares, AlphaV2 x TotalHotkeyAlpha /
// TotalHotkeySharesV2 at that block, and each answer names the block
// (`block`, served as `observed_block`) so it can be held against chain
// storage there. Subnets differ in block: each subnet's newest epoch row is
// its own. An account's positions carry that alpha too, so they are never
// priced off the neuron's runtime stake, which adds the stake a hotkey
// inherits from its parents and weighted root stake, and which a hotkey
// holding no UID does not have. Its share fraction is shares over the
// pool's shares at the same block.
//
// The top-holder leaderboard's holdings add state.balances' free balance and
// price each position's alpha in TAO at its subnet's newest daily price
// (market.pool_days, the alpha_price the leaderboard read from the daily
// snapshots), a subnet whose newest day carries no positive price left out.
//
// Root (netuid 0) is not in the position ledger this replaces: the producer
// skipped it, and every holder and position read here does too. The nominator
// count kept it, and so does its read here.

import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import type {
  DirectoryNominatorRow,
  NeuronSummaryStore,
} from "../neuron-summary-store.ts";
import { encodeAccountId32 } from "../ss58.ts";
import {
  activeAt,
  NEWEST_REGISTRATION,
  readRegistrations,
} from "./registrations.ts";
import type { StakeStateStore } from "../stake-state-store.ts";
import type { SubnetEnrichmentStore } from "../subnet-enrichment-store.ts";
import { liveFrom } from "./history-served.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

type Row = Record<string, unknown>;

/** Each family's newest whole observation: its block and wall time (ms). */
async function observed(
  state: Query,
  families: readonly string[],
): Promise<Map<string, { block: string; ms: number }>> {
  const rows = await state.query<{ family: string; block: string; ms: string }>(
    "SELECT family, block_number::text AS block, " +
      "(extract(epoch FROM observed_at) * 1000)::bigint::text AS ms " +
      "FROM observations WHERE family = ANY(?::text[])",
    [[...families]],
  );
  return new Map(
    rows.map((row) => [row.family, { block: row.block, ms: Number(row.ms) }]),
  );
}

/** The newest observation of both stake families, or null before either. */
async function stakeObserved(state: Query) {
  const seen = await observed(state, ["stake_shares", "hotkey_alpha"]);
  const shares = seen.get("stake_shares");
  const alpha = seen.get("hotkey_alpha");
  return shares && alpha ? { shares, alpha } : null;
}

/** A finney SS58 as the hex of its 32-byte key, or null. */
function keyHex(ss58: string): string | null {
  if (!isFinneySs58Address(ss58)) return null;
  return Buffer.from(accountIdFromSs58(ss58)!).toString("hex");
}

/** A stored key (32 bytes by the table's CHECK) as SS58. */
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

const byText = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

/** (stake_shares block): each subnet's answer block -- its newest epoch row
 * at or before the newest whole stake_shares pass -- found by a skip scan of
 * the primary key, as `b(netuid, block_number, block_time)`. Root is left
 * out, as every holder and position read here leaves it. So is a netuid whose
 * newest row is a dissolved subnet's: its last holders hold nothing now, and a
 * subnet registered again is not priced on the pools before it. So is one
 * whose newest row is from before live capture: it was gone by then. */
const ANSWER_BLOCKS =
  "n AS ((SELECT netuid FROM hotkey_alpha_epochs WHERE netuid > 0 ORDER BY netuid LIMIT 1) " +
  "UNION ALL SELECT (SELECT x.netuid FROM hotkey_alpha_epochs x WHERE x.netuid > n.netuid " +
  "ORDER BY x.netuid LIMIT 1) FROM n WHERE n.netuid IS NOT NULL), " +
  "b AS (SELECT e.* FROM n CROSS JOIN LATERAL (SELECT netuid, block_number, block_time " +
  "FROM hotkey_alpha_epochs x WHERE x.netuid = n.netuid AND x.block_number <= ?::bigint " +
  `AND x.block_number >= ${liveFrom("stake-shares")} ORDER BY x.block_number DESC LIMIT 1) e ` +
  `WHERE ${activeAt("e.netuid", "e.block_number")})`;

/** The stake_shares rows `where` selects as they stood at `block`: the
 * current rows begun by then and the closed rows still open at it. Each arm
 * has its own index (the current rows' partial indexes; the closed rows'
 * (netuid, valid_to) and the primary key's coldkey prefix). */
const sharesAt = (columns: string, where: string, block: string) =>
  `(SELECT ${columns} FROM stake_shares WHERE ${where} AND valid_to IS NULL ` +
  `AND valid_from <= ${block} UNION ALL SELECT ${columns} FROM stake_shares ` +
  `WHERE ${where} AND valid_to > ${block} AND valid_from <= ${block})`;

/** The pools of the epoch row at (netuid, block_number) of each `from` row,
 * one row per hotkey with shares. */
const poolsOf = (from: string) =>
  `SELECT w.netuid, p.hotkey, p.alpha, p.shares FROM ${from} w ` +
  "JOIN hotkey_alpha_epochs e ON e.netuid = w.netuid AND e.block_number = w.block_number " +
  "CROSS JOIN LATERAL unnest(e.hotkeys, e.total_alpha, e.total_shares) AS p(hotkey, alpha, shares) " +
  "WHERE p.shares > 0";

/** Each active subnet's newest epoch row, found by a skip scan of the primary
 * key rather than a pass over every epoch's arrays: the top-holder holdings'
 * pricing, which prices each position in TAO at its subnet's newest day. */
const NEWEST_EPOCHS =
  "n AS ((SELECT netuid FROM hotkey_alpha_epochs WHERE netuid > 0 ORDER BY netuid LIMIT 1) " +
  "UNION ALL SELECT (SELECT x.netuid FROM hotkey_alpha_epochs x WHERE x.netuid > n.netuid " +
  "ORDER BY x.netuid LIMIT 1) FROM n WHERE n.netuid IS NOT NULL), " +
  "newest AS (SELECT e.* FROM n CROSS JOIN LATERAL (SELECT netuid, block_number, block_time, hotkeys, " +
  "total_alpha, total_shares FROM hotkey_alpha_epochs x WHERE x.netuid = n.netuid " +
  `ORDER BY x.block_number DESC LIMIT 1) e WHERE ${activeAt("e.netuid", "e.block_number")})`;

/** Every active subnet's newest epoch row as one pool row per (netuid, hotkey). */
const ALL_POOLS =
  "pool AS (SELECT w.netuid, w.block_time, p.hotkey, p.alpha, p.shares FROM newest w " +
  "CROSS JOIN LATERAL unnest(w.hotkeys, w.total_alpha, w.total_shares) AS p(hotkey, alpha, shares) " +
  "WHERE p.shares > 0)";

/** A position's alpha-rao, priced against its pool. */
const ALPHA = "s.shares * p.alpha / p.shares";

const ms = (column: string) =>
  `(extract(epoch FROM ${column}) * 1000)::bigint::text`;

/** The holder ranks /subnets/{netuid}/holders reports a share for. */
const SUBNET_RANKS = [5, 10, 20] as const;
/** The ranks /chain/holders reports a share for. */
const CHAIN_RANKS = [1, 5, 10, 20] as const;

const tops = (ranks: readonly number[]) =>
  ranks
    .map(
      (n) =>
        `(sum(alpha) FILTER (WHERE rn <= ${n}) / 1e9)::float8 AS top${n}_alpha`,
    )
    .join(", ");

/** One value computed once per observation key, shared by every caller
 * until the key moves; a failed computation is not kept. The key is handed
 * to the computation. */
export function memo<T>(compute: (key: string) => Promise<T>) {
  let held: { key: string; value: Promise<T> } | null = null;
  return (key: string): Promise<T> => {
    if (held?.key !== key) {
      const value = compute(key);
      held = { key, value };
      value.catch(() => {
        if (held?.value === value) held = null;
      });
    }
    return held.value;
  };
}

export interface StateStakeReads extends StakeStateStore {
  /** Distinct coldkeys staked to each hotkey, or null before the first
   * stake_shares pass. */
  nominatorCounts(
    hotkeys: readonly string[],
  ): Promise<DirectoryNominatorRow[] | null>;
  /** Every position on one subnet with its share fraction, or null before
   * the first stake_shares pass. */
  ownerPositions(
    netuid: number,
  ): Promise<
    { coldkey: string; hotkey: string; share_fraction: number }[] | null
  >;
}

/** The top-holder ranks: each sort's largest accounts, then their union. */
const HOLDING_SORTS = ["free_tao", "delegated_tao", "total_tao"] as const;

export function createStateStakeReads(
  state: Query,
  market?: Query,
): StateStakeReads {
  // Keyed `<shares block>:<alpha block>`; the answer blocks hang off the
  // shares block.
  const chainHolders = memo((key: string) =>
    state.query<Row & { coldkey: string; block: string; pool_ms: string }>(
      `WITH RECURSIVE ${ANSWER_BLOCKS}, ` +
        "s AS (SELECT b.netuid, b.block_number, b.block_time, x.coldkey, x.hotkey, x.shares " +
        `FROM b CROSS JOIN LATERAL ${sharesAt("coldkey, hotkey, shares", "netuid = b.netuid", "b.block_number")} x), ` +
        `pool AS (${poolsOf("b")}), holder AS (` +
        `SELECT s.netuid, s.coldkey, sum(${ALPHA}) AS alpha, min(s.block_number) AS block_number, ` +
        "min(s.block_time) AS block_time FROM s JOIN pool p ON p.netuid = s.netuid AND p.hotkey = s.hotkey " +
        "GROUP BY s.netuid, s.coldkey), " +
        "ranked AS (SELECT *, row_number() OVER (PARTITION BY netuid ORDER BY alpha DESC, coldkey) AS rn " +
        "FROM holder) SELECT netuid, count(*)::integer AS holder_count, " +
        `(sum(alpha) / 1e9)::float8 AS total_alpha, ${tops(CHAIN_RANKS)}, ` +
        "encode((array_agg(coldkey) FILTER (WHERE rn = 1))[1], 'hex') AS coldkey, " +
        "min(block_number)::text AS block, " +
        `${ms("min(block_time)")} AS pool_ms FROM ranked GROUP BY netuid ORDER BY netuid`,
      [key.split(":")[0]],
    ),
  );
  const counts = memo(async () => {
    const rows = await state.query<{ hotkey: string; n: number }>(
      "SELECT encode(hotkey, 'hex') AS hotkey, count(DISTINCT coldkey)::integer AS n " +
        "FROM stake_shares WHERE valid_to IS NULL GROUP BY hotkey",
    );
    return new Map(rows.map((row) => [row.hotkey, Number(row.n)]));
  });

  return Object.freeze({
    async subnetHolders(netuid: number, limit: number) {
      if (!Number.isInteger(netuid) || netuid < 1 || netuid > 65535)
        throw new TypeError("Invalid native subnet holders identity");
      if (!Number.isInteger(limit) || limit < 1)
        throw new TypeError("Invalid native subnet holders limit");
      const seen = await stakeObserved(state);
      if (!seen) return null;
      const [[at], registrations] = await Promise.all([
        state.query<{ block: string; ms: string }>(
          `SELECT block_number::text AS block, ${ms("block_time")} AS ms ` +
            "FROM hotkey_alpha_epochs WHERE netuid = ? AND block_number <= ?::bigint " +
            `AND block_number >= ${NEWEST_REGISTRATION} ` +
            `AND block_number >= ${liveFrom("stake-shares")} ` +
            "ORDER BY block_number DESC LIMIT 1",
          [netuid, seen.shares.block, netuid],
        ),
        readRegistrations(state, netuid),
      ]);
      // A subnet with no epoch row by the shares pass has no priced holder,
      // stamped by the alpha pass and at no block.
      if (!at)
        return {
          rows: [],
          aggregate: {
            holder_count: 0,
            total_alpha: null,
            positions_captured_at: null,
            ...Object.fromEntries(
              SUBNET_RANKS.map((n) => [`top${n}_alpha`, null]),
            ),
          },
          capturedAt: seen.alpha.ms,
          block: null,
          registration: registrations[0] ?? null,
        };
      const rows = await state.query<Row & { coldkey: string | null }>(
        "WITH b AS (SELECT ?::integer AS netuid, ?::bigint AS block_number), " +
          "s AS (SELECT x.coldkey, x.hotkey, x.shares FROM b CROSS JOIN LATERAL " +
          `${sharesAt("coldkey, hotkey, shares", "netuid = b.netuid", "b.block_number")} x), ` +
          `pool AS (${poolsOf("b")}), holder AS (` +
          `SELECT s.coldkey, sum(${ALPHA}) AS alpha, count(DISTINCT s.hotkey)::integer AS hotkey_count ` +
          "FROM s JOIN pool p ON p.hotkey = s.hotkey GROUP BY s.coldkey), " +
          "ranked AS (SELECT *, row_number() OVER (ORDER BY alpha DESC, coldkey) AS rn FROM holder), " +
          "agg AS (SELECT count(*)::integer AS holder_count, (sum(alpha) / 1e9)::float8 AS total_alpha, " +
          `${tops(SUBNET_RANKS)} FROM ranked) ` +
          "SELECT agg.*, encode(r.coldkey, 'hex') AS coldkey, (r.alpha / 1e9)::float8 AS alpha, " +
          "r.hotkey_count FROM agg LEFT JOIN ranked r ON r.rn <= ? ORDER BY r.rn",
        [netuid, at.block, limit],
      );
      const [first] = rows;
      const held = first.holder_count !== 0;
      return {
        rows: rows
          .filter((row) => row.coldkey !== null)
          .map((row) => ({
            coldkey: ss58(row.coldkey!),
            alpha: row.alpha,
            hotkey_count: row.hotkey_count,
          })),
        aggregate: {
          holder_count: first.holder_count,
          total_alpha: first.total_alpha,
          // The shares are read at the pool's block, so they carry its time.
          positions_captured_at: held ? Number(at.ms) : null,
          ...Object.fromEntries(
            SUBNET_RANKS.map((n) => [`top${n}_alpha`, first[`top${n}_alpha`]]),
          ),
        },
        capturedAt: Number(at.ms),
        block: Number(at.block),
        // A dissolved subnet keeps its last epoch and its last holders.
        registration: registrations[0] ?? null,
      };
    },

    async chainHolders() {
      const seen = await stakeObserved(state);
      if (!seen) return null;
      const rows = await chainHolders(
        `${seen.shares.block}:${seen.alpha.block}`,
      );
      const pools = rows.map((row) => Number(row.pool_ms));
      return {
        rows: rows.map(({ coldkey, block, pool_ms, ...row }) => ({
          ...row,
          top_holder: ss58(coldkey),
          observed_block: Number(block),
          positions_captured_at: Number(pool_ms),
        })),
        capturedAt: pools.length ? Math.min(...pools) : seen.alpha.ms,
      };
    },

    async validatorNominators(hotkey: string) {
      const seen = await stakeObserved(state);
      if (!seen) return null;
      const hex = keyHex(hotkey);
      if (hex === null) return { rows: [], capturedAt: seen.alpha.ms };
      const rows = await state.query<{
        coldkey: string;
        netuid: number;
        alpha: number;
        block: string;
        pool_ms: string;
      }>(
        `WITH RECURSIVE ${ANSWER_BLOCKS}, q AS (SELECT decode(?, 'hex') AS hotkey), ` +
          "s AS (SELECT b.netuid, b.block_number, b.block_time, x.coldkey, x.shares FROM b CROSS JOIN q " +
          `CROSS JOIN LATERAL ${sharesAt("coldkey, shares", "hotkey = q.hotkey AND netuid = b.netuid", "b.block_number")} x), ` +
          "p AS (SELECT e.netuid, e.total_alpha[i] AS alpha, e.total_shares[i] AS shares " +
          "FROM (SELECT DISTINCT netuid, block_number FROM s) u JOIN hotkey_alpha_epochs e " +
          "ON e.netuid = u.netuid AND e.block_number = u.block_number CROSS JOIN q " +
          "CROSS JOIN LATERAL array_position(e.hotkeys, q.hotkey) AS i WHERE e.total_shares[i] > 0) " +
          `SELECT encode(s.coldkey, 'hex') AS coldkey, s.netuid, (${ALPHA} / 1e9)::float8 AS alpha, ` +
          `s.block_number::text AS block, ${ms("s.block_time")} AS pool_ms ` +
          "FROM s JOIN p ON p.netuid = s.netuid ORDER BY alpha DESC, s.coldkey, s.netuid",
        [seen.shares.block, hex],
      );
      const pools = rows.map((row) => Number(row.pool_ms));
      return {
        rows: rows.map((row) => ({
          coldkey: ss58(row.coldkey),
          netuid: row.netuid,
          alpha: row.alpha,
          observed_block: Number(row.block),
          positions_captured_at: Number(row.pool_ms),
        })),
        capturedAt: pools.length ? Math.min(...pools) : seen.alpha.ms,
      };
    },

    async accountPositions(coldkey: string, limit: number) {
      if (!Number.isInteger(limit) || limit < 1)
        throw new TypeError("Invalid native account positions limit");
      const shares = (await observed(state, ["stake_shares"])).get(
        "stake_shares",
      );
      if (!shares) return null;
      const hex = keyHex(coldkey);
      const rows =
        hex === null
          ? []
          : await state.query<{
              hotkey: string;
              netuid: number;
              block: string;
              ms: string;
              share_fraction: number;
              alpha: number | null;
            }>(
              // Each position is read at its subnet's answer block, priced
              // against its own pool there, as the holder reads price it. A
              // subnet with no epoch row by the shares pass is read at that
              // pass, and has no alpha to report (null), unless the subnet the
              // shares were begun on is gone; so has a hotkey with
              // no pool in the row (or an empty one). Its share fraction is
              // over the pool's own total in that row. Only a position without
              // one adds up its pool's holders: doing so for every position
              // read each holder of 144 pools for one account, and ran into
              // the 30 s statement timeout.
              `WITH RECURSIVE ${ANSWER_BLOCKS}, q AS (SELECT decode(?, 'hex') AS coldkey), ` +
                "s AS (SELECT b.netuid, b.block_number, b.block_time, x.hotkey, x.shares FROM b CROSS JOIN q " +
                `CROSS JOIN LATERAL ${sharesAt("hotkey, shares", "coldkey = q.coldkey AND netuid = b.netuid", "b.block_number")} x ` +
                "UNION ALL SELECT c.netuid, ?::bigint, to_timestamp(?::double precision / 1000), c.hotkey, c.shares " +
                "FROM stake_shares c CROSS JOIN q WHERE c.coldkey = q.coldkey AND c.netuid > 0 " +
                "AND c.valid_to IS NULL AND NOT EXISTS (SELECT 1 FROM b WHERE b.netuid = c.netuid) " +
                `AND ${activeAt("c.netuid", "c.valid_from")}) ` +
                "SELECT encode(s.hotkey, 'hex') AS hotkey, s.netuid, s.block_number::text AS block, " +
                `${ms("s.block_time")} AS ms, least(s.shares / COALESCE(p.shares, ` +
                "(SELECT sum(x.shares) FROM " +
                `${sharesAt("shares", "hotkey = s.hotkey AND netuid = s.netuid", "s.block_number")} x)), 1)::float8 AS share_fraction, ` +
                `(${ALPHA} / 1e9)::float8 AS alpha FROM s ` +
                "LEFT JOIN LATERAL (SELECT e.total_alpha[i] AS alpha, e.total_shares[i] AS shares " +
                "FROM hotkey_alpha_epochs e CROSS JOIN LATERAL array_position(e.hotkeys, s.hotkey) AS i " +
                "WHERE e.netuid = s.netuid AND e.block_number = s.block_number " +
                "AND e.total_shares[i] > 0) p ON true " +
                "ORDER BY s.hotkey, s.netuid LIMIT ?",
              [shares.block, hex, shares.block, shares.ms, limit],
            );
      return {
        rows: rows.map((row) => ({
          hotkey: ss58(row.hotkey),
          netuid: row.netuid,
          share_fraction: row.share_fraction,
          alpha: row.alpha,
          observed_block: Number(row.block),
          captured_at: Number(row.ms),
        })),
        capturedAt: shares.ms,
      };
    },

    async topHoldings(cap: number) {
      if (!Number.isInteger(cap) || cap < 1)
        throw new TypeError("Invalid native top holders cap");
      const seen = await observed(state, [
        "stake_shares",
        "hotkey_alpha",
        "balances",
      ]);
      if (seen.size < 3 || !market) return null;
      const prices = await market.query<{ netuid: number; price: number }>(
        "SELECT netuid, alpha_price AS price FROM (SELECT DISTINCT ON (netuid) netuid, alpha_price " +
          "FROM pool_days WHERE netuid > 0 ORDER BY netuid, day DESC) p WHERE alpha_price > 0",
      );
      const picks = HOLDING_SORTS.map(
        (sort) =>
          `SELECT account FROM (SELECT account FROM agg ORDER BY ${sort} DESC LIMIT ${cap}) ${sort}`,
      ).join(" UNION ");
      const rows = await state.query<{
        account: string;
        free_tao: number;
        delegated_tao: number;
        total_tao: number;
      }>(
        `WITH RECURSIVE ${NEWEST_EPOCHS}, ${ALL_POOLS}, ` +
          "price AS (SELECT * FROM unnest(?::integer[], ?::float8[]) AS x(netuid, price)), " +
          `del AS (SELECT s.coldkey AS account, sum((${ALPHA} / 1e9)::float8 * price.price) AS delegated ` +
          "FROM stake_shares s JOIN pool p ON p.netuid = s.netuid AND p.hotkey = s.hotkey " +
          "JOIN price ON price.netuid = s.netuid WHERE s.valid_to IS NULL AND s.netuid > 0 " +
          "GROUP BY s.coldkey), " +
          "bal AS (SELECT account, (free / 1e9)::float8 AS free FROM balances WHERE free > 0), " +
          "agg AS (SELECT account, sum(free) AS free_tao, sum(delegated) AS delegated_tao, " +
          "sum(free) + sum(delegated) AS total_tao FROM (" +
          "SELECT account, free, 0.0::float8 AS delegated FROM bal UNION ALL " +
          "SELECT account, 0.0::float8, delegated FROM del) c GROUP BY account) " +
          "SELECT encode(account, 'hex') AS account, free_tao, delegated_tao, total_tao " +
          `FROM agg WHERE account IN (${picks})`,
        [prices.map((row) => row.netuid), prices.map((row) => row.price)],
      );
      return {
        rows: rows.map(({ account, ...held }) => ({
          ss58: ss58(account),
          ...held,
        })),
        capturedAt: Math.min(...[...seen.values()].map((mark) => mark.ms)),
      };
    },

    async nominatorCounts(hotkeys: readonly string[]) {
      const shares = (await observed(state, ["stake_shares"])).get(
        "stake_shares",
      );
      if (!shares) return null;
      const byHotkey = await counts(shares.block);
      // A hotkey no coldkey stakes to holds no row, as in the table this
      // replaces: its null count is a confirmed zero only while the scan is
      // fresh, which the caller decides.
      return [...new Set(hotkeys)].map((hotkey) => {
        const hex = keyHex(hotkey);
        return {
          hotkey,
          nominator_count: (hex !== null && byHotkey.get(hex)) || null,
          scan_at: shares.ms,
        };
      });
    },

    async ownerPositions(netuid: number) {
      if (!Number.isInteger(netuid))
        throw new TypeError("Invalid native subnet identity");
      if (!(await observed(state, ["stake_shares"])).has("stake_shares"))
        return null;
      if (netuid < 1 || netuid > 65535) return [];
      const rows = await state.query<{
        coldkey: string;
        hotkey: string;
        share_fraction: number;
      }>(
        "SELECT encode(coldkey, 'hex') AS coldkey, encode(hotkey, 'hex') AS hotkey, " +
          "(shares / sum(shares) OVER (PARTITION BY hotkey))::float8 AS share_fraction " +
          "FROM stake_shares WHERE netuid = ? AND valid_to IS NULL LIMIT 100001",
        [netuid],
      );
      if (rows.length > 100000)
        throw new RangeError(
          "Native subnet enrichment exceeds its complete-row budget",
        );
      // The order the app ledger's read gave: hotkey, then coldkey, as text.
      return rows
        .map((row) => ({
          coldkey: ss58(row.coldkey),
          hotkey: ss58(row.hotkey),
          share_fraction: row.share_fraction,
        }))
        .sort(
          (a, b) => byText(a.hotkey, b.hotkey) || byText(a.coldkey, b.coldkey),
        );
    },
  });
}

/** The neuron summary store with its nominator counts read from the state
 * alone: none (every count unknown) until the producer has observed stake. */
export function withStateNominatorCounts(
  reads: Pick<StateStakeReads, "nominatorCounts">,
  store: Omit<NeuronSummaryStore, "nominatorCounts">,
): NeuronSummaryStore {
  return Object.freeze({
    ...store,
    async nominatorCounts(hotkeys: readonly string[]) {
      return (await reads.nominatorCounts(hotkeys)) ?? [];
    },
  });
}

/** The subnet enrichment store with its owner positions read from the state
 * alone: none until the producer has observed stake, which owner-capture
 * reports as no stake positions captured. */
export function withStateOwnerPositions(
  reads: Pick<StateStakeReads, "ownerPositions">,
  store: Omit<SubnetEnrichmentStore, "ownerPositions">,
): SubnetEnrichmentStore {
  return Object.freeze({
    ...store,
    async ownerPositions(netuid: number) {
      return (await reads.ownerPositions(netuid)) ?? [];
    },
  });
}
