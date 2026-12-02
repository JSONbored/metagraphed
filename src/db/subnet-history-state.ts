// A subnet's registration cost, its registrations and the deregistration
// ranking's daily inputs from the state schema (ADR 0029 phase 2, migrations
// 0070 and 0073), in the row shapes subnet_burn_history, subnet_lifecycle and
// subnet_deregistration_daily served. Part of the subnet state store
// (src/db/subnet-state.ts); each read answers null until the producer has
// observed every family it rests on, so the caller keeps the app table's
// answer until then.
//
// The registration cost is the metagraph's `burn`: one point per epoch
// (state.metagraph_epochs) and the newest pass (state.metagraph_current).
// A registration is a run of state.subnets rows holding one
// `registered_at_block`; it was deregistered where its last row closed, or
// at the next registration of its netuid where that came first (the runtime
// prunes a subnet inside the registration that reuses its netuid). A day's
// deregistration inputs are each subnet's last epoch of that UTC day,
// pinned to the day's newest epoch block, with the registration, mechanism
// and immunity period held there.

type Row = Record<string, unknown>;

interface Query {
  query<T = Row>(text: string, values?: unknown[]): Promise<T[]>;
}

/** At one block, a registration is the later event. */
const LATER = { registered: 0, deregistered: 1 } as const;

const ms = (column: string) =>
  `(extract(epoch FROM ${column}) * 1000)::bigint::text`;

export function createSubnetHistoryReads(
  state: Query,
  chain: Query,
  observed: (family: string) => Promise<{ block: number; ms: number } | null>,
) {
  async function all(families: readonly string[]) {
    const marks = await Promise.all(families.map(observed));
    return marks.every((mark) => mark !== null);
  }

  /** Each block's time in epoch ms, for the blocks the chain core holds. */
  async function times(blocks: readonly number[]) {
    if (blocks.length === 0) return new Map<number, number>();
    const rows = await chain.query<{ block: string; ms: string }>(
      `SELECT block_number::text AS block, ${ms("COALESCE(produced_at, observed_at)")} AS ms ` +
        "FROM blocks WHERE network_id = 'finney' AND block_number = ANY(?::bigint[])",
      [[...new Set(blocks)].map(String)],
    );
    return new Map(rows.map((row) => [Number(row.block), Number(row.ms)]));
  }

  return {
    async burnHistory(netuid: number, sinceMs: number, limit: number) {
      if (!(await observed("metagraph"))) return null;
      // UNION, not UNION ALL: the newest pass is the newest epoch's own row
      // until a value moves between epochs.
      const rows = await state.query<{ ms: string; burn: number }>(
        `SELECT ms, burn FROM (SELECT block_number, ${ms("block_time")} AS ms, ` +
          "(burn / 1e9)::float8 AS burn FROM metagraph_epochs WHERE netuid = ? " +
          "AND block_time >= to_timestamp(?::float8 / 1000) " +
          `UNION SELECT block_number, ${ms("block_time")}, (burn / 1e9)::float8 ` +
          "FROM metagraph_current WHERE netuid = ? AND block_time >= to_timestamp(?::float8 / 1000)) p " +
          "ORDER BY block_number DESC LIMIT ?",
        [netuid, sinceMs, netuid, sinceMs, limit],
      );
      return rows.map((row) => ({
        observed_at: Number(row.ms),
        burn_tao: row.burn,
      }));
    },

    async latestBurns() {
      if (!(await observed("metagraph"))) return null;
      return state.query(
        "SELECT netuid, (burn / 1e9)::float8 AS burn_tao FROM metagraph_current ORDER BY netuid",
      );
    },

    async lifecycle(
      netuid: number | null,
      {
        limit,
        offset,
        sinceMs = null,
      }: { limit: number; offset: number; sinceMs?: number | null },
    ) {
      const mark = await observed("subnets");
      if (!mark) return null;
      const rows = await state.query<{
        netuid: number;
        event: "registered" | "deregistered";
        block: string;
        first_seen: string;
      }>(
        "WITH r AS (SELECT netuid, registered_at_block, min(valid_from) AS first_seen, " +
          "bool_or(valid_to IS NULL) AS live, max(valid_to) AS closed FROM subnets" +
          (netuid === null ? "" : " WHERE netuid = ?") +
          " GROUP BY netuid, registered_at_block), " +
          "n AS (SELECT *, lead(registered_at_block) OVER (PARTITION BY netuid " +
          "ORDER BY registered_at_block) AS next FROM r) " +
          "SELECT netuid, 'registered' AS event, registered_at_block::text AS block, " +
          "first_seen::text AS first_seen FROM n UNION ALL " +
          "SELECT netuid, 'deregistered', LEAST(closed, next)::text, first_seen::text " +
          "FROM n WHERE NOT live",
        netuid === null ? [] : [netuid],
      );
      const at = await times(
        rows.flatMap((row) => [Number(row.block), Number(row.first_seen)]),
      );
      // A registration older than the chain core's headers is dated by the
      // first observation that held it, and says so.
      const events = rows.map((row) => {
        const block = Number(row.block);
        const time = at.get(block);
        return {
          netuid: Number(row.netuid),
          event: row.event,
          block_number: block,
          observed_at: time ?? at.get(Number(row.first_seen)) ?? mark.ms,
          predates_capture: time === undefined,
        };
      });
      // Newest first; at one block a registration follows the deregistration
      // it pruned.
      return events
        .filter(
          (event) =>
            sinceMs === null || sinceMs <= 0 || event.observed_at >= sinceMs,
        )
        .sort(
          (a, b) =>
            b.observed_at - a.observed_at ||
            b.block_number - a.block_number ||
            LATER[a.event] - LATER[b.event] ||
            a.netuid - b.netuid,
        )
        .slice(offset, offset + limit);
    },

    async deregistrationDays(sinceDay: string) {
      if (
        !(await all(["metagraph", "subnets", "subnet_values", "chain_params"]))
      )
        return null;
      // A value held at the pinned block, or the first one observed after it
      // where the census began later than the metagraph.
      return state.query(
        "WITH last AS (SELECT DISTINCT ON (netuid, (block_time AT TIME ZONE 'UTC')::date) " +
          "netuid, (block_time AT TIME ZONE 'UTC')::date AS day, moving_price " +
          "FROM metagraph_epochs WHERE block_time >= ?::date::timestamp AT TIME ZONE 'UTC' " +
          "ORDER BY netuid, (block_time AT TIME ZONE 'UTC')::date, block_number DESC), " +
          "days AS (SELECT (block_time AT TIME ZONE 'UTC')::date AS day, max(block_number) AS pinned, " +
          "max(block_time) AS pinned_at FROM metagraph_epochs " +
          "WHERE block_time >= ?::date::timestamp AT TIME ZONE 'UTC' GROUP BY 1) " +
          "SELECT to_char(l.day, 'YYYY-MM-DD') AS snapshot_date, l.netuid, " +
          "l.moving_price::float8 AS moving_price, s.registered_at_block::float8 AS registered_at_block, " +
          "(v.\"values\"->>'subnet_mechanism')::integer AS subnet_mechanism, " +
          "p.value::float8 AS network_immunity_period, d.pinned::float8 AS pinned_block, " +
          "(extract(epoch FROM d.pinned_at) * 1000)::float8 AS captured_at " +
          "FROM last l JOIN days d ON d.day = l.day " +
          "JOIN subnets s ON s.netuid = l.netuid AND s.valid_from <= d.pinned " +
          "AND (s.valid_to IS NULL OR s.valid_to > d.pinned) " +
          'LEFT JOIN LATERAL (SELECT x."values" FROM subnet_value_epochs x WHERE x.netuid = l.netuid ' +
          "ORDER BY x.block_number <= d.pinned DESC, " +
          "CASE WHEN x.block_number <= d.pinned THEN -x.block_number ELSE x.block_number END LIMIT 1) v ON true " +
          "LEFT JOIN LATERAL (SELECT c.value FROM chain_params c JOIN hyperparams h ON h.id = c.param " +
          "WHERE h.name = 'network_immunity_period' ORDER BY c.valid_from <= d.pinned DESC, " +
          "CASE WHEN c.valid_from <= d.pinned THEN -c.valid_from ELSE c.valid_from END LIMIT 1) p ON true " +
          "ORDER BY l.day, l.netuid",
        [sinceDay, sinceDay],
      );
    },
  };
}
