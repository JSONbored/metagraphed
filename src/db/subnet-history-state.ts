// A subnet's registration cost, its registrations and the deregistration
// ranking's daily inputs from the state schema (ADR 0029 phase 2, migrations
// 0070 and 0073), in the row shapes subnet_burn_history, subnet_lifecycle and
// subnet_deregistration_daily served. Part of the subnet state store
// (src/db/subnet-state.ts); each read answers null until the producer has
// observed every family it rests on, so the caller keeps the app table's
// answer until then.
//
// The registration cost is the metagraph's `burn`: one point per epoch, or
// per day where no epoch ran (state.metagraph_history, migration 0122), and
// the newest pass (state.metagraph_current).
// A registration is a run of state.subnets rows holding one
// `registered_at_block`; it was deregistered where its last row closed, or
// at the next registration of its netuid where that came first (the runtime
// prunes a subnet inside the registration that reuses its netuid). A day's
// deregistration inputs are each subnet's last epoch of that UTC day,
// pinned to the day's newest epoch block, with the registration, mechanism
// and immunity period held there.
//
// A subnet's timeline reads every state.subnets and state.subnet_identities
// row of its netuid, oldest first, with the history walk's completeness
// (state.subnet_history, migration 0128) and the time of each boundary
// block; src/subnet-timeline.ts turns them into entries.

import { confirmSubnetChanges } from "./subnet-change-evidence.ts";
import { encodeAccountId32 } from "../ss58.ts";
import type { SubnetTimelineRead } from "../subnet-state-store.ts";
import { SUBNET_IDENTITY_FIELDS } from "./state-sync-sql.ts";

type Row = Record<string, unknown>;

/** The most rows of either table one timeline reads: a netuid changes its
 * owner, token or identity a few dozen times in its life. */
const TIMELINE_ROW_CAP = 5_000;

/** A stored key (32 bytes by the table's CHECK) as SS58. */
const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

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
    const held = new Map(
      rows.map((row) => [Number(row.block), Number(row.ms)]),
    );
    // A block before the chain core's headers is dated by the history walk
    // that recorded it (migration 0128).
    const missing = [...new Set(blocks)].filter((block) => !held.has(block));
    if (missing.length === 0) return held;
    const walked = await state.query<{ block: string; ms: string }>(
      "SELECT block_number::text AS block, " +
        "(extract(epoch FROM block_time) * 1000)::bigint::text AS ms " +
        "FROM block_times WHERE block_number = ANY(?::bigint[])",
      [missing.map(String)],
    );
    for (const row of walked) held.set(Number(row.block), Number(row.ms));
    return held;
  }

  // One fixed set of reads for a network page. Pin both families to the
  // earlier pass so an update racing this read cannot leak a future boundary.
  async function histories(netuid: number | null) {
    const mark = await observed("subnets");
    if (!mark) return null;
    const identitiesMark =
      netuid === null ? await observed("subnet_identities") : mark;
    if (!identitiesMark) return null;
    const common = identitiesMark.block < mark.block ? identitiesMark : mark;
    const ids = netuid === null ? [] : [netuid];
    const scope = netuid === null ? "" : "WHERE netuid = ?";
    const where = netuid === null ? "WHERE valid_from <= ?" : scope;
    const params = netuid === null ? [common.block] : ids;
    const cap = netuid === null ? 25_000 : TIMELINE_ROW_CAP;
    // Qualify the sort keys to order by numeric block height.
    const [subnets, identities, walks] = await Promise.all([
      state.query<{
        netuid: number;
        valid_from: string;
        valid_to: string | null;
        registered: string;
        coldkey: string;
        hotkey: string | null;
        symbol: string | null;
      }>(
        "SELECT netuid, valid_from::text AS valid_from, valid_to::text AS valid_to, " +
          "registered_at_block::text AS registered, " +
          "encode(owner_coldkey, 'hex') AS coldkey, " +
          "encode(owner_hotkey, 'hex') AS hotkey, token_symbol AS symbol " +
          `FROM subnets AS s ${where} ORDER BY s.netuid, s.valid_from LIMIT ?`,
        [...params, cap + 1],
      ),
      state.query<
        Row & {
          netuid: number;
          valid_from: string;
          valid_to: string | null;
        }
      >(
        "SELECT netuid, valid_from::text AS valid_from, valid_to::text AS valid_to, " +
          `${SUBNET_IDENTITY_FIELDS.join(", ")} FROM subnet_identities AS i ` +
          `${where} ORDER BY i.netuid, i.valid_from LIMIT ?`,
        [...params, cap + 1],
      ),
      state.query<{
        netuid: number;
        complete_from: string;
        exact_from: string | null;
        subnets_floor: string;
        identities_floor: string;
      }>(
        "SELECT netuid, complete_from::text AS complete_from, exact_from::text AS exact_from, " +
          "subnets_floor::text AS subnets_floor, identities_floor::text AS identities_floor " +
          `FROM subnet_history ${scope}`,
        ids,
      ),
    ]);
    const block = (value: string | null) =>
      value === null ? null : Number(value);
    // Never return a partial network as a measured page.
    if (subnets.length > cap || identities.length > cap) return null;
    const reads = new Map<number, SubnetTimelineRead>();
    const timesAt: Record<number, number> = {};
    function get(id: number) {
      let read = reads.get(id);
      if (!read) {
        read = {
          observed_block: common.block,
          observed_ms: common.ms,
          walk: null,
          subnets: [],
          identities: [],
          times: timesAt,
        };
        reads.set(id, read);
      }
      return read;
    }
    if (netuid !== null) get(netuid);
    const blocks = new Set<number>();
    function boundary(value: string) {
      const height = Number(value);
      blocks.add(height);
      return height;
    }
    const closed = (value: string | null) =>
      value === null || (netuid === null && Number(value) > common.block)
        ? null
        : boundary(value);
    for (const row of walks) {
      get(row.netuid).walk = {
        complete_from: Number(row.complete_from),
        exact_from: block(row.exact_from),
        subnets_floor: Number(row.subnets_floor),
        identities_floor: Number(row.identities_floor),
      };
    }
    for (const row of subnets) {
      get(row.netuid).subnets.push({
        valid_from: boundary(row.valid_from),
        valid_to: closed(row.valid_to),
        registered_at_block: boundary(row.registered),
        owner_coldkey: ss58(row.coldkey),
        owner_hotkey: row.hotkey === null ? null : ss58(row.hotkey),
        token_symbol: row.symbol,
      });
    }
    for (const row of identities) {
      get(row.netuid).identities.push({
        valid_from: boundary(row.valid_from),
        valid_to: closed(row.valid_to),
        fields: Object.fromEntries(
          SUBNET_IDENTITY_FIELDS.map((field) => [
            field,
            typeof row[field] === "string" ? (row[field] as string) : null,
          ]),
        ),
      });
    }
    for (const [height, time] of await times([...blocks]))
      timesAt[height] = time;
    await confirmSubnetChanges(chain, reads);
    return { observed_block: common.block, observed_ms: common.ms, reads };
  }

  return {
    async burnHistory(netuid: number, sinceMs: number, limit: number) {
      if (!(await observed("metagraph"))) return null;
      // UNION, not UNION ALL: the newest pass is the newest epoch's own row
      // until a value moves between epochs.
      const rows = await state.query<{ ms: string; burn: number }>(
        `SELECT ms, burn FROM (SELECT block_number, ${ms("block_time")} AS ms, ` +
          "(burn / 1e9)::float8 AS burn FROM metagraph_history WHERE netuid = ? " +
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

    async timeline(netuid: number): Promise<SubnetTimelineRead | null> {
      return (await histories(netuid))?.reads.get(netuid) ?? null;
    },

    timelines: () => histories(null),

    async deregistrationDays(sinceDay: string) {
      if (
        !(await all(["metagraph", "subnets", "subnet_values", "chain_params"]))
      )
        return null;
      // Bounded by index probes, not a scan of the epoch history: each
      // subnet's last epoch of each day in the window through the
      // (netuid, block_time) index, then per day and per row one probe for
      // the value held at the pinned block, or the first observed after it
      // where the census began later than the metagraph.
      const held = (column: string, from: string, block: string) =>
        `COALESCE((SELECT x.${column} FROM ${from} AND x.${block} <= d.pinned ` +
        `ORDER BY x.${block} DESC LIMIT 1), (SELECT x.${column} FROM ${from} ` +
        `AND x.${block} > d.pinned ORDER BY x.${block} LIMIT 1))`;
      return state.query(
        "WITH n AS (SELECT DISTINCT netuid FROM subnets), " +
          "g AS (SELECT g::date AS day FROM generate_series(?::date, " +
          "(SELECT max(block_time) AT TIME ZONE 'UTC' FROM metagraph_current)::date, " +
          "interval '1 day') g), " +
          "last AS MATERIALIZED (SELECT n.netuid, g.day, e.block_number, e.block_time, e.moving_price " +
          "FROM g CROSS JOIN n CROSS JOIN LATERAL (SELECT block_number, block_time, moving_price " +
          "FROM metagraph_history m WHERE m.netuid = n.netuid " +
          "AND m.block_time >= g.day::timestamp AT TIME ZONE 'UTC' " +
          "AND m.block_time < (g.day + 1)::timestamp AT TIME ZONE 'UTC' " +
          "ORDER BY m.block_time DESC LIMIT 1) e), " +
          "days AS (SELECT day, max(block_number) AS pinned, max(block_time) AS pinned_at " +
          "FROM last GROUP BY day), " +
          "pinned AS (SELECT d.*, " +
          held(
            "value",
            "chain_params x WHERE x.param = (SELECT id FROM hyperparams " +
              "WHERE scope = 'storage' AND name = 'network_immunity_period')",
            "valid_from",
          ) +
          " AS immunity FROM days d) " +
          "SELECT to_char(l.day, 'YYYY-MM-DD') AS snapshot_date, l.netuid, " +
          "l.moving_price::float8 AS moving_price, s.registered_at_block::float8 AS registered_at_block, " +
          `(${held('"values"', "subnet_value_epochs x WHERE x.netuid = l.netuid", "block_number")}->>'subnet_mechanism')::integer ` +
          "AS subnet_mechanism, d.immunity::float8 AS network_immunity_period, " +
          "d.pinned::float8 AS pinned_block, (extract(epoch FROM d.pinned_at) * 1000)::float8 AS captured_at " +
          "FROM last l JOIN pinned d ON d.day = l.day " +
          "JOIN subnets s ON s.netuid = l.netuid AND s.valid_from <= d.pinned " +
          "AND (s.valid_to IS NULL OR s.valid_to > d.pinned) ORDER BY l.day, l.netuid",
        [sinceDay],
      );
    },
  };
}
