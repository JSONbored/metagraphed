// What changed on a set of subnets, from the chain, state and market schemas,
// behind src/watch-change-store.ts.
//
// Every read is bounded by the caller's subnets and range: stake movements by
// a block range of at most seven days and a floor on their size, takes by the
// subnets' permitted validators, flows by hour and pools by two rows a subnet.

import { ss58FromKeyHex } from "../state-account-keys.ts";
import { completeFrom } from "./history-served.ts";
import type {
  WatchChangeStore,
  WatchFlow,
  WatchMove,
  WatchPoolDay,
  WatchRange,
  WatchTake,
} from "../watch-change-store.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

const HOUR_MS = 3_600_000;

const ms = (column: string) => `(extract(epoch FROM ${column}) * 1000)::float8`;

/** (since, until): the range as indexed blocks, and what the index holds. */
const RANGE_SQL =
  // No block after the start yet is an empty range, never the whole index.
  "SELECT GREATEST(c.complete_from, COALESCE((SELECT block_number FROM blocks " +
  "WHERE network_id = 'finney' AND produced_at >= to_timestamp(?::float8 / 1000) " +
  "ORDER BY produced_at LIMIT 1), c.complete_through + 1))::float8 AS low, " +
  "LEAST(c.complete_through, (SELECT block_number FROM blocks " +
  "WHERE network_id = 'finney' AND produced_at <= to_timestamp(?::float8 / 1000) " +
  "ORDER BY produced_at DESC LIMIT 1))::float8 AS high, " +
  // Genesis carries no time, and nothing is before it.
  `COALESCE(${ms("f.produced_at")}, 0) AS from_ms, ${ms("h.produced_at")} AS through_ms ` +
  "FROM coverage c " +
  "LEFT JOIN blocks f ON f.network_id = c.network_id AND f.block_number = c.complete_from " +
  "JOIN blocks h ON h.network_id = c.network_id AND h.block_number = c.complete_through " +
  "WHERE c.network_id = 'finney' AND c.family = 'account_events'";

/** (low, high, netuids, rao, limit) */
const MOVES_SQL =
  "SELECT e.block_number::float8 AS block, e.event_index AS event, " +
  `e.extrinsic_index AS extrinsic, ${ms("b.produced_at")} AS ms, k.name AS kind, e.netuid, ` +
  "encode(a.public_key, 'hex') AS coldkey, (e.amount_rao / 1e9)::float8 AS tao, " +
  "(e.alpha_rao / 1e9)::float8 AS alpha FROM (" +
  "SELECT block_number, event_index, extrinsic_index, kind, netuid, coldkey, amount_rao, alpha_rao " +
  "FROM account_events WHERE network_id = 'finney' AND block_number BETWEEN ? AND ? " +
  "AND kind = ANY(ARRAY(SELECT kind FROM event_kinds " +
  "WHERE pallet = 'SubtensorModule' AND name IN ('StakeAdded', 'StakeRemoved'))) " +
  "AND netuid = ANY(?::integer[]) AND amount_rao >= ?::bigint " +
  "ORDER BY block_number DESC, event_index DESC LIMIT ?) e " +
  "JOIN event_kinds k ON k.kind = e.kind " +
  "JOIN blocks b ON b.network_id = 'finney' AND b.block_number = e.block_number " +
  "LEFT JOIN accounts a ON a.account = e.coldkey " +
  "ORDER BY e.block_number DESC, e.event_index DESC";

/** (netuids, low, high, limit): a take is chain-wide, so a change is listed
 * for each watched subnet its validator holds a permit on. A change below
 * where the takes are held whole is not listed: what is missing beside it
 * would read as no change. */
const TAKES_SQL =
  "SELECT r.netuid, encode(t.hotkey, 'hex') AS hotkey, t.valid_from::float8 AS block, " +
  "(p.take / 65535.0)::float8 AS before, (t.take / 65535.0)::float8 AS after " +
  "FROM delegate_takes t " +
  "JOIN delegate_takes p ON p.hotkey = t.hotkey AND p.valid_to = t.valid_from " +
  "JOIN neuron_registrations r ON r.hotkey = t.hotkey AND r.valid_to IS NULL " +
  "AND r.netuid = ANY(?::integer[]) " +
  "JOIN metagraph_current m ON m.netuid = r.netuid AND m.validator_permit[r.uid + 1] " +
  "WHERE t.valid_from BETWEEN ? AND ? AND p.take <> t.take " +
  `AND t.valid_from > ${completeFrom("takes")} ` +
  "ORDER BY t.valid_from DESC, r.netuid LIMIT ?";

const FLOWS_SQL =
  "SELECT netuid, (sum(buy_tao - sell_tao) / 1e9)::float8 AS net_tao, " +
  "min(first_block)::float8 AS from_block, max(last_block)::float8 AS to_block " +
  "FROM candles WHERE netuid = ANY(?::integer[]) " +
  "AND bucket >= to_timestamp(?::float8 / 1000) AND bucket < to_timestamp(?::float8 / 1000) " +
  "GROUP BY netuid";

/** (netuids, since, until) */
const POOLS_SQL =
  "SELECT n.netuid, s.side, d.block_number::float8 AS block, " +
  `${ms("d.observed_at")} AS ms, (d.tao_in / 1e9)::float8 AS liquidity_tao, ` +
  "((d.tao_in_emission + d.excess_tao) / 1e9)::float8 AS emission_tao " +
  "FROM unnest(?::integer[]) AS n(netuid) " +
  "CROSS JOIN (VALUES ('from', to_timestamp(?::float8 / 1000)), " +
  "('to', to_timestamp(?::float8 / 1000))) AS s(side, at) " +
  "CROSS JOIN LATERAL (SELECT block_number, observed_at, tao_in, tao_in_emission, excess_tao " +
  "FROM pool_days WHERE netuid = n.netuid AND sampled AND observed_at <= s.at " +
  "ORDER BY day DESC LIMIT 1) d " +
  "WHERE d.tao_in IS NOT NULL AND d.observed_at > s.at - interval '26 hours'";

const hour = (value: number) => Math.floor(value / HOUR_MS) * HOUR_MS;

export function createStateWatchChanges(
  state: Query,
  market: Query,
  chain: Query,
): WatchChangeStore {
  const blocks = async ({ sinceMs, untilMs }: WatchRange) => {
    const [row] = await chain.query<{
      low: number;
      high: number;
      from_ms: number;
      through_ms: number;
    }>(RANGE_SQL, [sinceMs, untilMs]);
    return row;
  };
  return Object.freeze({
    async moves(range: WatchRange, limit: number) {
      const held = await blocks(range);
      if (!held) return null;
      const rows = await chain.query<WatchMove>(MOVES_SQL, [
        held.low,
        held.high,
        range.netuids,
        Math.round(range.minMoveTao * 1e9),
        limit,
      ]);
      return {
        rows: rows.map((row) => ({
          ...row,
          coldkey: ss58FromKeyHex(row.coldkey),
        })),
        from: held.from_ms,
        through: held.through_ms,
      };
    },

    async takes(range: WatchRange, limit: number) {
      const [[mark], held] = await Promise.all([
        state.query<{ ms: number }>(
          `SELECT ${ms("observed_at")} AS ms FROM observations WHERE family = 'takes'`,
        ),
        blocks(range),
      ]);
      if (!mark || !held) return null;
      const rows = await state.query<Omit<WatchTake, "ms">>(TAKES_SQL, [
        range.netuids,
        held.low,
        held.high,
        limit,
      ]);
      const times = new Map(
        (
          await chain.query<{ block: number; ms: number }>(
            `SELECT block_number::float8 AS block, ${ms("produced_at")} AS ms ` +
              "FROM blocks WHERE network_id = 'finney' AND block_number = ANY(?::bigint[])",
            [[...new Set(rows.map((row) => row.block))]],
          )
        ).map((row) => [row.block, row.ms]),
      );
      return {
        rows: rows.map((row) => ({
          ...row,
          hotkey: ss58FromKeyHex(row.hotkey) as string,
          ms: times.get(row.block) ?? null,
        })),
        through: mark.ms,
      };
    },

    async flows({ netuids, sinceMs, untilMs }: WatchRange) {
      const [covered] = await market.query<{ from: number; through: number }>(
        `SELECT ${ms("from_time")} AS "from", ${ms("until_time")} AS through ` +
          "FROM coverage WHERE family = 'candles' AND from_time IS NOT NULL",
      );
      if (!covered) return null;
      const rows = await market.query<WatchFlow>(FLOWS_SQL, [
        netuids,
        hour(sinceMs),
        hour(untilMs),
      ]);
      return { rows, ...covered };
    },

    async pools({ netuids, sinceMs, untilMs }: WatchRange) {
      return market.query<WatchPoolDay>(POOLS_SQL, [netuids, sinceMs, untilMs]);
    },
  });
}
