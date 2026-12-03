// The native (composed-tree) axon transition store (#13019 slice 2).
//
// The sequence, loss predicate and address split stay the ONE definition in
// src/axon-transition.ts / src/axon-routable.ts -- this module only supplies
// the READINGS source over the composed schema, where the D1 shapes differ:
//
//   - indexed: app.neuron_daily_members.axon_index holds the TAGGED SQLite
//     scalar (["class","value"]); the text class unwraps in SQL, and any
//     other class REFUSES by name before the query runs -- the issue's bar is
//     refusal over coercion, and SQLite's cross-class text renderings are
//     exactly the coercions this store must not invent. Real axons are text
//     (chain announcement strings).
//   - unindexed: d.payload is SQLite binary JSON as bytea, unreadable in SQL.
//     The decoder's receipts are the queryable twin: payload_json carries the
//     exact json() text with duplicate keys and order kept, and PG json_each
//     over ::json preserves the duplicate fan-out D1's json_each has. A
//     non-string axon value refuses the same way.
//   - every member read scopes mechid = 0: this is the D1-source plane
//     (0044's contract, #13235).
//   - state: once the producer has observed the metagraph (ADR 0029 phase 2),
//     the readings are the state schema's: each subnet's last epoch of a UTC
//     day (state.metagraph_epochs), the hotkey holding each UID at that block
//     (state.neuron_registrations) and the axon it served there (state.axons),
//     rendered "ip:port" as the documents held it. Typed columns hold nothing
//     to coerce. The hotkey is the key's hex; the removals loader renders it.
import { axonSequenceSql } from "./axon-transition.ts";
import { ROUTABLE_AXON_SQL } from "./axon-routable.ts";
import { toPositionalPlaceholders } from "./pg-sql.ts";
import type { NativeSource } from "./native-api-process.ts";

const TAGGED_AXON_TEXT = `CASE WHEN m.axon_index IS NULL THEN NULL
 ELSE (m.axon_index->>1)::json #>> '{}' END`;

const INDEXED_READINGS = `(SELECT m.netuid, m.uid, m.snapshot_date, m.hotkey,
 ${TAGGED_AXON_TEXT} AS axon
 FROM app.neuron_daily_members m WHERE m.mechid = 0) readings`;

const PROJECTED_READINGS = `(SELECT p.netuid, (j.key)::bigint AS uid,
 p.day AS snapshot_date, m.hotkey, j.value->>'axon' AS axon
 FROM app.neuron_document_projections p
 CROSS JOIN LATERAL json_each(p.payload_json::json) j
 JOIN app.neuron_daily_members m ON m.mechid = 0 AND m.netuid = p.netuid
   AND m.snapshot_date = p.day AND m.uid = (j.key)::bigint
 WHERE p.source_table = 'neuron_daily_documents'
   AND p.decode_status = 'complete') readings`;

/** The address as the documents announced it: "ip:port", the bare address
 * where the port is 0, an IPv4-mapped address as IPv4, nothing unserved. */
const STATE_AXON =
  "CASE WHEN a.ip IS NULL OR host(a.ip) IN ('0.0.0.0', '::') THEN NULL ELSE " +
  "CASE WHEN family(a.ip) = 6 AND a.ip <= '::255.255.255.255'::inet " +
  "THEN host('0.0.0.0'::inet + (a.ip - '::'::inet)) ELSE host(a.ip) END || " +
  "CASE WHEN a.port > 0 THEN ':' || a.port ELSE '' END END";

// Bounded by index probes, not a scan of the epoch history: every day from a
// subnet's first epoch on is a row of a series, the caller's day cutoff (and
// any netuid narrowing) is pushed onto that series by the planner, and only
// the surviving days probe the (netuid, block_time) index for their last
// epoch.
//
// The hotkey at each UID, and the axon it served, are each ONE probe of a
// primary key read backward from the day's block (#13581): the newest
// range that began at or before it, kept when it had not ended. A join on
// "valid at the block" could only range on (netuid, uid < uids), so every
// subnet-day walked the subnet's whole registration history -- all-time
// churn, growing for as long as the chain runs -- and fetched each row to
// test its end. A slot's ranges never overlap, so the newest one begun is
// the only one that can hold.
const STATE_READINGS = `(SELECT n.netuid, r.uid, to_char(g.day, 'YYYY-MM-DD') AS snapshot_date,
 encode(r.hotkey, 'hex') AS hotkey, ${STATE_AXON} AS axon
 FROM (SELECT netuid FROM state.subnets UNION SELECT netuid FROM state.metagraph_current) n
 CROSS JOIN LATERAL generate_series(
   (SELECT (min(block_time) AT TIME ZONE 'UTC')::date FROM state.metagraph_epochs WHERE netuid = n.netuid)::timestamp,
   (SELECT (max(block_time) AT TIME ZONE 'UTC')::date FROM state.metagraph_current)::timestamp,
   interval '1 day') g(day)
 CROSS JOIN LATERAL (SELECT block_number, uids FROM state.metagraph_epochs m
   WHERE m.netuid = n.netuid AND m.block_time >= g.day AT TIME ZONE 'UTC'
     AND m.block_time < (g.day + interval '1 day') AT TIME ZONE 'UTC'
   ORDER BY m.block_time DESC LIMIT 1) d
 CROSS JOIN LATERAL generate_series(0, d.uids - 1) s(uid)
 JOIN LATERAL (SELECT r.uid, r.hotkey, r.valid_to FROM state.neuron_registrations r
   WHERE r.netuid = n.netuid AND r.uid = s.uid AND r.valid_from <= d.block_number
   ORDER BY r.valid_from DESC LIMIT 1) r ON r.valid_to IS NULL OR r.valid_to > d.block_number
 LEFT JOIN LATERAL (SELECT a.ip, a.port, a.valid_to FROM state.axons a
   WHERE a.netuid = n.netuid AND a.hotkey = r.hotkey AND a.valid_from <= d.block_number
   ORDER BY a.valid_from DESC LIMIT 1) a ON a.valid_to IS NULL OR a.valid_to > d.block_number) readings`;

/** Which readings a native read runs over: the indexed members (true), the
 * decoder's projections (false), or the state schema's metagraph. */
export type AxonReadings = boolean | "state";

const readingsOf = (kind: AxonReadings) =>
  kind === "state"
    ? STATE_READINGS
    : kind
      ? INDEXED_READINGS
      : PROJECTED_READINGS;

/** The sequence every native axon-loss reader starts from; same columns and
 * window as the Neon/D1 builders, same `?` placeholder convention. */
export function axonSequencePgSql(
  extraWhere = "",
  indexed: AxonReadings = true,
): string {
  return axonSequenceSql(extraWhere, readingsOf(indexed));
}

/** The slots one hotkey held from a day on (`?` the hotkey, then the day):
 * the members' SS58, or the state readings' key hex. */
export function axonHotkeySlotsPgSql(indexed: AxonReadings): string {
  return indexed === "state"
    ? `(netuid, uid) IN (SELECT netuid, uid FROM ${STATE_READINGS} WHERE hotkey = ? AND snapshot_date >= ?)`
    : "(netuid, uid) IN (SELECT netuid, uid FROM app.neuron_daily_members" +
        " WHERE mechid = 0 AND hotkey = ? AND snapshot_date >= ?)";
}

export interface PgAxonTransitionStore {
  query<Row>(sql: string, values?: unknown[]): Promise<Row[]>;
  /** True once the axon projection backfill completed (no unindexed member
   * rows on the mechid-0 plane) -- an empty partial-index lookup. */
  projectionReady(): Promise<boolean>;
  /** The readings to read: the state's once the producer has observed the
   * metagraph, the documents' (projectionReady) until then. */
  readings(): Promise<AxonReadings>;
  /** Refuses by name before any sequence query when a reading exists that the
   * text unwrap cannot represent without coercion. */
  assertReadable(indexed: AxonReadings): Promise<void>;
}

export function createPgAxonTransition(
  source: Pick<NativeSource, "read">,
): PgAxonTransitionStore {
  const query = <Row>(sql: string, values: unknown[] = []) =>
    source.read.query<Row>(toPositionalPlaceholders(sql), values);
  return {
    query,
    async projectionReady() {
      const rows = await query(
        "SELECT 1 FROM app.neuron_daily_members WHERE mechid = 0 AND NOT axon_indexed LIMIT 1",
      );
      return rows.length === 0;
    },
    async readings() {
      const observed = await query(
        "SELECT 1 FROM state.observations WHERE family = 'metagraph'",
      );
      return observed.length > 0 ? "state" : this.projectionReady();
    },
    async assertReadable(indexed) {
      if (indexed === "state") return;
      const offending = indexed
        ? await query<{ class: string }>(
            `SELECT DISTINCT m.axon_index->>0 AS class FROM app.neuron_daily_members m
             WHERE m.mechid = 0 AND m.axon_index IS NOT NULL AND m.axon_index->>0 <> 'text' LIMIT 1`,
          )
        : await query<{ class: string }>(
            `SELECT DISTINCT json_typeof(j.value->'axon') AS class
             FROM app.neuron_document_projections p
             CROSS JOIN LATERAL json_each(p.payload_json::json) j
             WHERE p.source_table = 'neuron_daily_documents' AND p.decode_status = 'complete'
               AND j.value->'axon' IS NOT NULL
               AND json_typeof(j.value->'axon') NOT IN ('string', 'null') LIMIT 1`,
          );
      if (offending.length > 0)
        throw new Error(
          `Native axon reading holds a non-text ${indexed ? "scalar" : "value"} (${String(
            offending[0]!.class,
          )}); refusing rather than coercing (#13019)`,
        );
    },
  };
}

/** Per-subnet-day routable/total counts over the native readings -- the same
 * aggregation the watchdog runs over the Neon view, same `?` convention. */
export function axonDayCountsPgSql(indexed: AxonReadings = true): string {
  return (
    "SELECT netuid, snapshot_date AS date, " +
    `COUNT(*) FILTER (WHERE ${ROUTABLE_AXON_SQL}) AS with_axon, ` +
    `COUNT(*) AS neurons FROM ${readingsOf(indexed)} ` +
    "WHERE snapshot_date >= ? GROUP BY netuid, snapshot_date " +
    "ORDER BY netuid, snapshot_date"
  );
}
