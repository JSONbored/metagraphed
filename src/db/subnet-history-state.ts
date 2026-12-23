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
// prunes a subnet inside the registration that reuses its netuid). A runtime
// upgrade can rewrite the chain's own value under a living subnet, which
// starts none (src/db/state-registrations.ts). The deregistration ranking
// and the registry's comparison read that value: the chain ranks by it, and
// the registry is built from it.
//
// A subnet's timeline reads every state.subnets and state.subnet_identities
// row of its netuid, oldest first, with the history walk's completeness
// (state.subnet_history, migration 0128) and the time of each boundary
// block; src/subnet-timeline.ts turns them into entries.

import {
  confirmSubnetChanges,
  type HeldEvents,
} from "./subnet-change-evidence.ts";
import { readSubnetOpenings } from "./subnet-opening.ts";
import { readReceiptMismatches } from "./subnet-receipts.ts";
import { walkFirstRegistrations } from "./subnet-first-registration.ts";
import { encodeAccountId32 } from "../ss58.ts";
import type {
  SubnetRegistryRead,
  SubnetTimelineRead,
} from "../subnet-state-store.ts";
import { SUBNET_IDENTITY_FIELDS } from "./state-sync-sql.ts";
import { completeFrom, completeFromTime } from "./history-served.ts";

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

/** NetworkRegisteredAt as the chain holds it, of a row `s`. */
const CHAIN_VALUE = "COALESCE(s.chain_registered_at, s.registered_at_block)";

// A daily capture is already a network-wide snapshot. Where it is absent
// or incomplete, use the market pass at one block for every subnet. The
// root row identifies the pass even on days when root has no epoch. A
// missing market price is an incomplete read, unlike a measured zero.
// Check membership against the registrations at that block before ranking.
// Never fill an older registration with a later mechanism or immunity rule.
// History before live capture counts from the block it is whole from.
const DAILY_RANK_INPUTS = `
WITH bounds AS (
  SELECT ?::date AS lo, COALESCE(?::date, (now() AT TIME ZONE 'UTC')::date + 1) AS hi
), daily AS MATERIALIZED (
  SELECT a.* FROM app.subnet_deregistration_daily a, bounds b
  WHERE a.snapshot_date >= to_char(b.lo, 'YYYY-MM-DD')
    AND a.snapshot_date < to_char(b.hi, 'YYYY-MM-DD') AND a.netuid <> 0
), captures AS (
  SELECT snapshot_date AS day, min(pinned_block) AS pin, min(captured_at) AS stamp,
    min(network_immunity_period) AS immunity, count(*) AS expected
  FROM daily GROUP BY snapshot_date
  HAVING min(pinned_block) = max(pinned_block)
    AND min(network_immunity_period) = max(network_immunity_period)
    AND min(captured_at) = max(captured_at)
    AND bool_and(pinned_block IS NOT NULL AND network_immunity_period IS NOT NULL
      AND registered_at_block IS NOT NULL AND subnet_mechanism IS NOT NULL)
), pool AS MATERIALIZED (
  -- pool_days_day (day, netuid) bounds the read. Only sampled rows
  -- have the pinned moving price in alpha_price (migration 0080).
  SELECT to_char(p.day, 'YYYY-MM-DD') AS day, p.block_number AS pin,
    p.netuid, p.alpha_price, p.observed_at
  FROM market.pool_days p, bounds b
  WHERE p.day >= b.lo AND p.day < b.hi AND p.sampled
), market_days AS (
  SELECT day, pin, (extract(epoch FROM max(observed_at)) * 1000)::bigint AS stamp,
    count(*) FILTER (WHERE netuid <> 0) AS expected
  FROM pool GROUP BY day, pin HAVING bool_or(netuid = 0)
), sources AS (
  SELECT day, pin, stamp, immunity, expected, true AS captured FROM captures
  UNION ALL
  SELECT m.day, m.pin, m.stamp, h.value, m.expected, false
  FROM market_days m JOIN chain_params h ON h.param = (
    SELECT id FROM hyperparams WHERE scope = 'storage' AND name = 'network_immunity_period'
  ) AND h.valid_from <= m.pin AND (h.valid_to IS NULL OR h.valid_to > m.pin)
    AND m.pin >= greatest(${completeFrom("chain-params")}, ${completeFrom("subnet-values")})
), candidates AS MATERIALIZED (
  SELECT d.*, s.netuid, ${CHAIN_VALUE} AS registered_at_block,
    CASE WHEN d.captured THEN a.moving_price ELSE p.alpha_price END AS price,
    CASE WHEN d.captured THEN a.subnet_mechanism ELSE (
      SELECT (x."values"->>'subnet_mechanism')::integer FROM subnet_value_epochs x
      WHERE x.netuid = s.netuid AND x.block_number <= d.pin
        AND x.block_number >= s.registered_at_block
      ORDER BY x.block_number DESC LIMIT 1
    ) END AS mechanism,
    CASE WHEN d.captured THEN a.netuid IS NOT NULL ELSE p.alpha_price IS NOT NULL END AS measured
  FROM sources d JOIN subnets s ON s.netuid <> 0 AND s.valid_from <= d.pin
    AND (s.valid_to IS NULL OR s.valid_to > d.pin)
  LEFT JOIN daily a ON d.captured AND a.snapshot_date = d.day AND a.netuid = s.netuid
    AND a.registered_at_block = ${CHAIN_VALUE}
  LEFT JOIN pool p ON NOT d.captured AND p.day = d.day AND p.pin = d.pin
    AND p.netuid = s.netuid
), chosen AS (
  SELECT DISTINCT ON (day) day, captured FROM candidates GROUP BY day, captured
  HAVING count(*) = max(expected) AND bool_and(measured AND mechanism IS NOT NULL)
  ORDER BY day, captured DESC
)
SELECT day AS snapshot_date, netuid, price AS moving_price,
  registered_at_block::float8 AS registered_at_block, mechanism::integer AS subnet_mechanism,
  immunity::float8 AS network_immunity_period, pin::float8 AS pinned_block,
  stamp::float8 AS captured_at
FROM candidates JOIN chosen USING (day, captured) ORDER BY day, netuid
`;

/** A registration cost the series may show: one the runtime kept, from the
 * block the metagraph's history is whole from. */
const BURN_SERVED = `burn IS NOT NULL AND block_time >= ${completeFromTime("metagraph")}`;

export function createSubnetHistoryReads(
  state: Query,
  chain: Query,
  observed: (family: string) => Promise<{ block: number; ms: number } | null>,
) {
  const heldEvents: HeldEvents = new Map();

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
    await confirmSubnetChanges(chain, reads, heldEvents);
    // An unavailable coverage proof leaves the first observation intact.
    await walkFirstRegistrations(state, chain, reads).catch(() => undefined);
    return { observed_block: common.block, observed_ms: common.ms, reads };
  }

  /** Each current registration by netuid: the block it began at, which is its
   * NetworkAdded event's, and the chain's own value, which is what the
   * registry's build reads. A runtime upgrade can part the two. */
  const registrations = () =>
    state.query<{
      netuid: number;
      registered: string;
      chain_value: string;
      symbol: string | null;
    }>(
      "SELECT netuid, registered_at_block::text AS registered, " +
        `(${CHAIN_VALUE})::text AS chain_value, token_symbol AS symbol ` +
        "FROM subnets s WHERE valid_to IS NULL ORDER BY netuid",
    );

  return {
    async burnHistory(
      netuid: number,
      sinceMs: number,
      limit: number,
      beforeMs = 253_402_300_800_000,
    ) {
      if (!(await observed("metagraph"))) return null;
      // Both histories have (netuid, block_time DESC) indexes. Stop each
      // at one page including lookahead, even when the lower bound is zero.
      // The current row can also be the newest historical observation.
      const bounds = [netuid, sinceMs, beforeMs];
      return state.query<{
        observed_at: number;
        burn_tao: number;
        block_number: number;
        epoch_block: number;
        registered_at_block: number | null;
      }>(
        `WITH page AS (
           (SELECT block_number, block_time, epoch_block, burn FROM metagraph_epochs
            WHERE netuid = ? AND block_time >= to_timestamp(?::float8 / 1000)
              AND block_time < to_timestamp(?::float8 / 1000) AND ${BURN_SERVED}
            ORDER BY block_time DESC LIMIT ?)
           UNION
           (SELECT block_number, block_time, epoch_block, burn FROM metagraph_day_passes
            WHERE netuid = ? AND block_time >= to_timestamp(?::float8 / 1000)
              AND block_time < to_timestamp(?::float8 / 1000) AND ${BURN_SERVED}
            ORDER BY block_time DESC LIMIT ?)
           UNION
           (SELECT block_number, block_time, epoch_block, burn FROM metagraph_current
            WHERE netuid = ? AND block_time >= to_timestamp(?::float8 / 1000)
              AND block_time < to_timestamp(?::float8 / 1000) LIMIT 1)
           ORDER BY block_time DESC, block_number DESC LIMIT ?
         )
         SELECT ${ms("p.block_time")}::float8 AS observed_at,
           (p.burn / 1e9)::float8 AS burn_tao,
           p.block_number::float8 AS block_number, p.epoch_block::float8 AS epoch_block,
           (SELECT s.registered_at_block::float8 FROM subnets s
            WHERE s.netuid = ? AND s.valid_from <= p.block_number
              AND (s.valid_to IS NULL OR s.valid_to > p.block_number)
            ORDER BY s.valid_from DESC LIMIT 1) AS registered_at_block
         FROM page p ORDER BY p.block_time DESC, p.block_number DESC`,
        [...bounds, limit, ...bounds, limit, ...bounds, limit, netuid],
      );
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

    async openings(netuid: number) {
      const read = (await histories(netuid))?.reads.get(netuid);
      return read ? readSubnetOpenings(chain, netuid, read) : null;
    },

    async receiptMismatches() {
      const mark = await observed("subnets");
      if (!mark) return null;
      const rows = await registrations();
      return readReceiptMismatches(
        chain,
        new Map(
          rows
            .filter((row) => Number(row.netuid) !== 0)
            .map((row) => [Number(row.netuid), Number(row.registered)]),
        ),
        mark.block,
      );
    },

    async registry(): Promise<SubnetRegistryRead | null> {
      const [mark, named] = await Promise.all([
        observed("subnets"),
        observed("subnet_identities"),
      ]);
      if (!mark) return null;
      const [subnets, identities] = await Promise.all([
        registrations(),
        state.query<{ netuid: number; since: string; name: string | null }>(
          // The newest row, open or closed: a removed identity is a change.
          "SELECT DISTINCT ON (i.netuid) i.netuid, " +
            "COALESCE(i.valid_to, i.valid_from)::text AS since, " +
            "CASE WHEN i.valid_to IS NULL THEN i.subnet_name END AS name " +
            "FROM subnet_identities i ORDER BY i.netuid, i.valid_from DESC",
        ),
      ]);
      return {
        observed_block: mark.block,
        observed_ms: mark.ms,
        identities_block: named?.block ?? null,
        subnets: subnets.map((row) => ({
          netuid: Number(row.netuid),
          registered_at_block: Number(row.chain_value),
          token_symbol: row.symbol,
        })),
        identities: identities.map((row) => ({
          netuid: Number(row.netuid),
          since_block: Number(row.since),
          name: row.name,
        })),
      };
    },

    async deregistrationDays(sinceDay: string, beforeDay?: string) {
      if (!(await all(["subnets", "subnet_values", "chain_params"])))
        return null;
      return state.query(DAILY_RANK_INPUTS, [sinceDay, beforeDay ?? null]);
    },

    async missingDeregistrationClose(since: string, before: string) {
      // Only a wholly absent day can be inserted. Never rewrite a partial
      // or repeated observation, even if a more recent block exists.
      const [gap] = await state.query<{ day: string }>(
        `SELECT to_char(?::date - n, 'YYYY-MM-DD') AS day
         FROM generate_series(1, ?::date - ?::date) AS n
         WHERE NOT EXISTS (
           SELECT 1 FROM app.subnet_deregistration_daily
           WHERE snapshot_date = to_char(?::date - n, 'YYYY-MM-DD')
         ) ORDER BY n LIMIT 1`,
        [before, before, since, before],
      );
      if (!gap) return null;
      const { day } = gap;
      // Seek the UTC close on blocks_produced_at. A gap at midnight
      // must not turn an earlier observation into a claimed close.
      const [pin] = await chain.query<{
        block: number;
        hash: string;
        producedAt: number;
      }>(
        `WITH boundary AS (SELECT (?::date + 1)::timestamp AT TIME ZONE 'UTC' AS midnight),
          last_block AS (
            SELECT block_number, block_hash, produced_at, midnight
            FROM blocks, boundary
            WHERE network_id = 'finney'
              AND produced_at >= midnight - interval '24 hours'
              AND produced_at < midnight
            ORDER BY produced_at DESC LIMIT 1
          )
         SELECT l.block_number::float8 AS block,
                '0x' || encode(l.block_hash, 'hex') AS hash,
                (extract(epoch FROM l.produced_at) * 1000)::float8 AS "producedAt"
         FROM last_block l JOIN blocks following_block ON
           following_block.network_id = 'finney'
           AND following_block.block_number = l.block_number + 1
           AND following_block.produced_at >= l.midnight`,
        [day],
      );
      if (!pin) throw new Error("Unproved daily block boundary");
      const rows = await state.query<{ id: number; start: number }>(
        `SELECT netuid::int AS id, (${CHAIN_VALUE})::float8 AS start
         FROM subnets s WHERE netuid <> 0 AND valid_from <= ?
           AND (valid_to IS NULL OR valid_to > ?)`,
        [pin.block, pin.block],
      );
      const registrations = new Map(rows.map((r) => [r.id, r.start]));
      if (!rows.length || rows.length !== registrations.size)
        throw new Error("Incomplete daily registration history");
      return { day, ...pin, registrations };
    },

    async priorDeregistrationDay(sinceDay: string) {
      // Seek by date on the daily lane and on root's (netuid, day) key.
      // Earlier market rows without an immunity reading cannot be ranked.
      const [row] = await state.query<{ prior: string | null }>(
        `SELECT greatest(
          (SELECT max(snapshot_date) FROM app.subnet_deregistration_daily
            WHERE snapshot_date < ?),
          (SELECT to_char(p.day, 'YYYY-MM-DD') FROM market.pool_days p
            WHERE p.netuid = 0 AND p.day < ?::date AND p.sampled
              AND p.block_number >= (SELECT greatest(min(valid_from), ${completeFrom("chain-params")})
                FROM chain_params WHERE param = (SELECT id FROM hyperparams
                  WHERE scope = 'storage' AND name = 'network_immunity_period'))
            ORDER BY p.day DESC LIMIT 1)
        ) AS prior`,
        [sinceDay, sinceDay],
      );
      return row.prior;
    },
  };
}
