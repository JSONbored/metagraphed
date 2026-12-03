// Neuron reads: the process-owned native stores answer; the PostgreSQL
// fallbacks below retire with the Neon lane.
import type { PgSql } from "./pg-sql.ts";
import { NEURON_COLUMNS } from "./metagraph-neurons.ts";
import { z } from "zod";
import { JsonObjectBodySchema } from "../schemas-src/json-request.ts";
import type { ReadStoreDb, UntypedRowQuerier } from "./read-store.ts";
import { CHAIN_PERFORMANCE_READ_COLUMNS } from "./chain-performance.ts";
import { selectedNeuronSnapshotStore } from "./neuron-snapshot-store.ts";
import { selectedNeuronMetricStore } from "./neuron-metric-store.ts";
import { selectedNeuronAggregateStore } from "./neuron-aggregate-store.ts";
import {
  selectedNeuronLiveStore,
  NEURON_ECONOMICS_FIELDS,
  type NeuronDirectoryRow,
} from "./neuron-live-store.ts";

import {
  selectedNeuronSummaryStore,
  type DirectoryNominatorRow,
  type NeuronDailyRollup,
} from "./neuron-summary-store.ts";

export const EconomicsValuesSchema = z.array(z.unknown()).length(5);

// stake_tao contains per-UID ALPHA stake despite its historical name (#8945).
export const NEURON_AGGREGATE_QUERY =
  "SELECT netuid, COUNT(*) AS uid_count, " +
  "SUM(CASE WHEN validator_permit THEN 1 ELSE 0 END) AS validator_count, " +
  "SUM(stake_tao) AS total_stake_alpha, MAX(stake_tao) AS max_stake_alpha " +
  "FROM neurons GROUP BY netuid";

export async function readNeuronAggregates(
  db: UntypedRowQuerier,
  env: unknown,
): Promise<Record<string, unknown>[]> {
  const native = selectedNeuronAggregateStore(env);
  if (native) return native.aggregateRows();
  return db.query(NEURON_AGGREGATE_QUERY);
}

export async function readNewestNeuronCapture(
  sql: PgSql | undefined,
  env: unknown,
): Promise<number> {
  const native = selectedNeuronLiveStore(env);
  if (native) return native.newestCapture();
  const rows = await requiredNeuronSql(sql).unsafe<{
    captured_at: number | string | null;
  }>("SELECT MAX(captured_at) AS captured_at FROM neurons");
  return Number(rows[0]?.captured_at);
}

// A multi-path extraction returns JSON, while individual SQLite columns turn
// booleans into integers and structured values into JSON text. Restore those
// same column values when unpacking the compact response.
export function sqliteJsonColumn(value: unknown): unknown {
  if (typeof value === "boolean") return Number(value);
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

/** Economic rankings need miners and validators, including null hotkeys.
 * stake_tao already includes the weighted root leg; pass it through unchanged. */
export async function readNeuronEconomicsRows(
  db: UntypedRowQuerier,
  env: unknown,
  netuid?: number,
): Promise<Record<string, unknown>[]> {
  const native = selectedNeuronLiveStore(env);
  if (native) return native.economicsRows(netuid);
  const metrics = NEURON_ECONOMICS_FIELDS;
  const scoped = netuid !== undefined;
  const params = scoped ? [netuid] : [];
  return db.query(
    `SELECT ${scoped ? "" : "netuid, "}uid, hotkey, ${metrics.join(", ")} FROM neurons WHERE ${scoped ? "netuid = ?" : "netuid != 0"} ORDER BY ${scoped ? "uid" : "netuid, uid"}`,
    params,
  );
}

export interface SubnetSnapshotPart {
  shard: number;
  payload: string | null;
  uid: number | null;
  hotkey: string | null;
  coldkey: string | null;
}

/** One statement binds documents and accepted memberships to the same snapshot. */
export async function readSubnetNeuronRows(
  sql: PgSql,
  env: unknown,
  netuid: number,
  validatorsOnly = false,
): Promise<Record<string, unknown>[]> {
  const native = selectedNeuronSnapshotStore(env);
  if (native) return native.subnetRows(netuid, validatorsOnly);
  return sql.unsafe(
    `SELECT ${NEURON_COLUMNS} FROM neurons WHERE netuid = ?
       ${validatorsOnly ? "AND validator_permit = TRUE" : ""} ORDER BY uid`,
    [netuid],
  );
}

export function subnetNeuronRowsFromParts(
  parts: SubnetSnapshotPart[],
  validatorsOnly = false,
): Record<string, unknown>[] {
  const documents = new Map<number, Record<string, unknown>>();
  for (const part of parts)
    if (part.payload !== null)
      documents.set(
        part.shard,
        JsonObjectBodySchema.parse(JSON.parse(part.payload)),
      );
  const rows: Record<string, unknown>[] = [];
  for (const member of parts) {
    if (member.uid === null) continue;
    const document = documents.get(member.shard);
    if (!document) continue;
    const metrics = JsonObjectBodySchema.parse(
      document[String(member.uid)] ?? {},
    );
    if (validatorsOnly && metrics.validator_permit !== 1) continue;
    rows.push({
      ...Object.fromEntries(
        NEURON_COLUMNS.split(", ").map((column) => [
          column,
          metrics[column] ?? null,
        ]),
      ),
      uid: member.uid,
      hotkey: member.hotkey,
      coldkey: member.coldkey,
    });
  }
  return rows.sort((left, right) => Number(left.uid) - Number(right.uid));
}

export async function readNeuronDirectoryRows(
  sql: PgSql | undefined,
  env: unknown,
  validatorsOnly = false,
): Promise<NeuronDirectoryRow[]> {
  const native = selectedNeuronLiveStore(env);
  if (native) return native.directoryRows(validatorsOnly);
  const metrics = validatorsOnly
    ? [
        "validator_trust",
        "emission_tao",
        "stake_tao",
        "block_number",
        "captured_at",
        "take",
      ]
    : [
        "validator_permit",
        "emission_tao",
        "stake_tao",
        "block_number",
        "captured_at",
      ];
  return requiredNeuronSql(sql)
    .unsafe(`SELECT netuid, uid, hotkey, coldkey, ${metrics.join(", ")}
    FROM neurons WHERE ${validatorsOnly ? "validator_permit = TRUE AND " : ""}hotkey IS NOT NULL
    ORDER BY hotkey ASC, stake_tao DESC, netuid ASC, uid ASC`);
}

function requiredNeuronSql(sql: PgSql | undefined): PgSql {
  if (!sql) throw new Error("Native neuron read capability is required");
  return sql;
}

// A partial pass can still exceed the lifecycle lane's netuid coverage floor.
// Delivery counters may include retries, so require both a completed receipt
// and exactly its expected number of distinct current memberships. Never use
// an older complete receipt to certify a newer, incomplete snapshot.
export async function readCompleteNeuronRows(
  env: unknown,
): Promise<Record<string, unknown>[] | null> {
  const native = selectedNeuronSummaryStore(env);
  if (native) return native.completeRows();
  return null;
}

// LEFT JOIN and the whole-table scan stamp preserve confirmed-zero semantics.
export async function readDirectoryNominatorCounts(
  sql: PgSql,
  env: unknown,
  hotkeys: readonly string[],
): Promise<DirectoryNominatorRow[]> {
  const native = selectedNeuronSummaryStore(env);
  if (native) return native.nominatorCounts(hotkeys);
  return sql<DirectoryNominatorRow>`
    SELECT n.hotkey AS hotkey,
           c.nominator_count AS nominator_count,
           (SELECT MAX(captured_at) FROM validator_nominator_counts) AS scan_at
    FROM (
      SELECT DISTINCT hotkey FROM neurons
      WHERE validator_permit = TRUE AND hotkey IS NOT NULL
    ) n
    LEFT JOIN validator_nominator_counts c ON c.hotkey = n.hotkey`;
}

/** Boundary snapshots expand each stored document once, as directory reads do. */
export async function readNeuronDailyValidators(
  sql: PgSql,
  env: unknown,
  startDate: string,
  endDate: string,
): Promise<Record<string, unknown>[]> {
  const native = selectedNeuronSummaryStore(env);
  if (native) return native.dailyValidators(startDate, endDate);
  return sql`SELECT snapshot_date,netuid,hotkey,validator_permit
    FROM neuron_daily WHERE validator_permit=TRUE
      AND snapshot_date IN (${startDate},${endDate})`;
}

/** Preserve accepted members with missing metrics while expanding each shard once. */
export async function readNeuronPerformanceRows(
  db: Pick<ReadStoreDb, "query">,
  env: unknown,
): Promise<Record<string, unknown>[]> {
  const native = selectedNeuronMetricStore(env);
  if (native) return native.performanceRows();
  return db.query(`SELECT ${CHAIN_PERFORMANCE_READ_COLUMNS} FROM neurons`);
}
/** Bound the accepted membership first, then expand each selected shard once.
 * Missing metric entries remain null rows, just as in the membership view. */
export async function readNeuronDailyMetricRows<Row>(
  db: Pick<ReadStoreDb, "query">,
  env: unknown,
  netuid: number,
  cutoff: string | null,
  columns: string,
  limit: number,
): Promise<Row[]> {
  const names = columns.split(",").map((column) => column.trim());
  const allowed = new Set(["snapshot_date", ...NEURON_COLUMNS.split(", ")]);
  if (
    names.some((name) => !allowed.has(name)) ||
    new Set(names).size !== names.length ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    throw new Error("Invalid bounded neuron history projection");
  const native = selectedNeuronMetricStore(env);
  if (native) return native.dailyRows<Row>(netuid, cutoff, names, limit);
  return db.query<Row>(
    `SELECT ${names.join(", ")} FROM neuron_daily WHERE netuid = ? AND snapshot_date >= ?
       ORDER BY snapshot_date DESC, uid LIMIT ?`,
    [netuid, cutoff, limit],
  );
}
/** Expand each boundary document once before grouping its accepted members. */
export async function readNeuronDailyTotals(
  sql: PgSql,
  env: unknown,
  startDate: string,
  endDate: string,
): Promise<NeuronDailyRollup[]> {
  const native = selectedNeuronSummaryStore(env);
  if (native) return native.dailyTotals(startDate, endDate);
  return sql<NeuronDailyRollup>`SELECT netuid,snapshot_date,COUNT(*) AS neuron_count,
    SUM(CASE WHEN validator_permit THEN 1 ELSE 0 END) AS validator_count,
    SUM(stake_tao) AS total_stake_tao,SUM(emission_tao) AS total_emission_tao
    FROM neuron_daily WHERE snapshot_date IN (${startDate},${endDate})
    GROUP BY netuid,snapshot_date`;
}

export async function readSubnetDailyHistory(
  sql: PgSql,
  env: unknown,
  netuid: number,
  cutoff: string | null,
  limit: number,
  before: string | null = null,
): Promise<NeuronDailyRollup[]> {
  const native = selectedNeuronSummaryStore(env);
  if (native) return native.subnetHistory(netuid, cutoff, limit, before);
  if (before)
    throw new Error("Daily history ceiling requires the native store");
  return cutoff
    ? sql<NeuronDailyRollup>`SELECT snapshot_date,COUNT(*) AS neuron_count,
        SUM(CASE WHEN validator_permit THEN 1 ELSE 0 END) AS validator_count,
        SUM(stake_tao) AS total_stake_tao,SUM(emission_tao) AS total_emission_tao
        FROM neuron_daily WHERE netuid=${netuid} AND snapshot_date>=${cutoff}
        GROUP BY snapshot_date ORDER BY snapshot_date DESC LIMIT ${limit}`
    : sql<NeuronDailyRollup>`SELECT snapshot_date,COUNT(*) AS neuron_count,
        SUM(CASE WHEN validator_permit THEN 1 ELSE 0 END) AS validator_count,
        SUM(stake_tao) AS total_stake_tao,SUM(emission_tao) AS total_emission_tao
        FROM neuron_daily WHERE netuid=${netuid}
        GROUP BY snapshot_date ORDER BY snapshot_date DESC LIMIT ${limit}`;
}
