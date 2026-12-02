// Observation writes for native PostgreSQL, D1 and legacy Neon.
// The four probe tables move together: rollups aggregate the same raw checks.
// Subnet snapshots additionally require their complete schema/revision port.
//
// PostgreSQL uses ceil(q*N) for nearest-rank percentiles: SQLite's integer
// cast truncates, whereas PostgreSQL's numeric cast rounds and cannot add a
// boolean carry. PostgreSQL also uses boolean ok values and rounds ratios as
// numeric before converting to float. OK_LATENCY is shared with the readers.
//
// Native PostgreSQL keeps the source expression index (NULL aliases -1).
// Legacy Neon instead has a NULLS NOT DISTINCT plain-column conflict target.
// Native batches run in one callback transaction; existing D1 delegation and
// legacy query behavior remain available when no native capability is selected.
import { OK_LATENCY } from "./health-sql.ts";
import { hyperdriveConnectionString } from "./read-store.ts";
import type { ProducerStore } from "./producer-store.ts";
import {
  persistProbesD1,
  rollupUptimeD1,
  rollupFailuresD1,
  pruneChecksD1,
  upsertSnapshotsD1,
} from "./observations-d1.ts";

/** The runner shape createPgSql hands out. Declared here rather than imported
 * so this module depends on the SHAPE and not on another lane's file. */
export interface ObservationsSql {
  nativeD1?: ProducerStore;
  /** Uses the migrated source schema and its attached alias trigger. */
  nativePostgres?: true;
  transaction?(
    run: (sql: ObservationsSql) => Promise<unknown>,
  ): Promise<unknown>;
  /** Transaction-scoped native expression-index rollup. */
  nativeFailureRollup?(
    days: { date: string; start: number; end: number }[],
    runAt: number,
  ): Promise<void>;
  unsafe(text: string, values?: unknown[]): Promise<unknown>;
}

export function selectedObservationsStore(
  env: unknown,
): ObservationsSql | undefined {
  const selected =
    env && typeof env === "object"
      ? (env as { OBSERVATIONS_STORE?: ObservationsSql }).OBSERVATIONS_STORE
      : undefined;
  if (selected === undefined) return undefined;
  if (
    !selected ||
    typeof selected.unsafe !== "function" ||
    typeof selected.transaction !== "function" ||
    selected.nativePostgres !== true
  ) {
    throw new TypeError("Selected observation store is invalid");
  }
  return selected;
}

type Row = Record<string, unknown>;

export interface ObservationWrite {
  ok: boolean;
  reason?: string;
}

/**
 * The ranked CTE, Postgres form.
 *
 * Ranks each stable surface's ok-latency rows by latency and counts them,
 * passing every row through so uptime still totals over all checks.
 * A current status owns its display alias. If history contains another key
 * under that alias, retain it under a history-qualified identity instead of
 * colliding with or merging into the current surface. Metadata comes from
 * the latest check, so missing older metadata cannot split one identity.
 */
function rankedChecksCte(): string {
  return `WITH windowed AS (
    SELECT surface_id, COALESCE(surface_key, surface_id) AS surface_key,
           netuid, ok, latency_ms, checked_at
    FROM surface_checks
    WHERE checked_at >= $1 AND checked_at < $2
  ), latest_identity AS (
    SELECT DISTINCT ON (c.surface_key)
      c.surface_key, c.netuid,
      COALESCE(s.surface_id, c.surface_id) AS alias,
      s.surface_id IS NOT NULL AS current_alias, c.checked_at
    FROM windowed c
    LEFT JOIN surface_status s ON s.surface_key = c.surface_key
    ORDER BY c.surface_key, c.checked_at DESC, c.surface_id DESC
  ), identities AS (
    SELECT surface_key, netuid,
      CASE WHEN ROW_NUMBER() OVER (
        PARTITION BY alias
        ORDER BY current_alias DESC, checked_at DESC, surface_key
      ) = 1 THEN alias ELSE 'history:' || surface_key END AS surface_id
    FROM latest_identity
  ), ranked AS (
    SELECT
      i.surface_id,
      c.surface_key,
      i.netuid,
      ok,
      latency_ms,
      CASE WHEN ${OK_LATENCY} THEN ROW_NUMBER() OVER (
        PARTITION BY c.surface_key,
                     CASE WHEN ${OK_LATENCY} THEN 0 ELSE 1 END
        ORDER BY latency_ms
      ) END AS rn,
      COUNT(*) FILTER (WHERE ${OK_LATENCY}) OVER (
        PARTITION BY c.surface_key
      ) AS lat_cnt
    FROM windowed c
    JOIN identities i ON i.surface_key = c.surface_key
  )`;
}

/** Nearest-rank order statistic: the value at 1-based position ceil(q*N) among
 * the N ok-latency rows. `ceil` directly, NOT SQLite's trunc-plus-carry -- see
 * this file's header for why that expression cannot come across. */
function pick(q: number, name: string): string {
  return `MAX(CASE WHEN rn = ceil(${q} * lat_cnt)::int THEN latency_ms END) AS ${name}`;
}

const LATENCY_COLUMNS = [
  "MAX(lat_cnt) AS latency_samples",
  `ROUND(AVG(CASE WHEN ${OK_LATENCY} THEN latency_ms END))::int AS avg_latency_ms`,
  pick(0.5, "p50"),
  pick(0.95, "p95"),
  pick(0.99, "p99"),
].join(",\n       ");

async function attempt(
  sql: ObservationsSql,
  run: (sql: ObservationsSql) => Promise<unknown>,
  label: string,
): Promise<ObservationWrite> {
  try {
    if (sql.transaction) await sql.transaction(run);
    else await run(sql);
    return { ok: true };
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    console.error(`[${label}]`, reason);
    return { ok: false, reason };
  }
}

/**
 * One probe sweep: a surface_checks row per surface, plus the latest-status
 * upsert.
 *
 * A display alias may already belong to another stable key (#12005). Evict
 * that obsolete latest-status alias and upsert by stable key in ONE statement,
 * so an occupied alias cannot abort the sweep or leave a half-applied rename.
 * Keep displaced stable-key status under a history alias: the next probe may
 * have no cached last_ok, and deleting its status would lose a measured success.
 * Raw checks remain intact. Keyless rows retain the display-id arbiter.
 *
 * Older probes still enter history, but cannot evict a newer alias or replace
 * newer status. last_ok remains a high-water mark of measured successes.
 */
export async function persistProbesToNeon(
  sql: ObservationsSql,
  probed: Row[],
  runAt: number,
): Promise<ObservationWrite> {
  if (!probed.length) return { ok: false, reason: "no_rows" };
  if (sql.nativeD1) return persistProbesD1(sql.nativeD1, probed, runAt);
  return attempt(
    sql,
    async (active) => {
      for (const row of probed) {
        await active.unsafe(
          `INSERT INTO surface_checks
             (surface_id, surface_key, netuid, kind, status, classification,
              latency_ms, status_code, ok, checked_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (surface_id, checked_at) DO NOTHING`,
          [
            row.surface_id,
            row.surface_key ?? null,
            row.netuid ?? null,
            row.kind ?? null,
            row.status ?? null,
            row.classification ?? null,
            row.latency_ms ?? null,
            row.status_code ?? null,
            row.status === "ok",
            row.checked_at_ms,
          ],
        );
        const keyed = Boolean(row.surface_key);
        await active.unsafe(
          `${
            keyed && !active.nativePostgres
              ? `WITH alias_conflict AS (
             SELECT surface_id, surface_key FROM surface_status
             WHERE surface_id = $1 AND surface_key IS DISTINCT FROM $2
               AND COALESCE(last_checked, 0) <= $11
               AND NOT EXISTS (
                 SELECT 1 FROM surface_status newer
                 WHERE newer.surface_key = $2 AND newer.last_checked > $11
               )
           ), displaced_alias AS (
             UPDATE surface_status SET surface_id = 'history:' || surface_key
             WHERE surface_id IN (
               SELECT surface_id FROM alias_conflict WHERE surface_key IS NOT NULL
             )
             RETURNING surface_id
           ), displaced_keyless AS (
             DELETE FROM surface_status
             WHERE surface_id IN (
               SELECT surface_id FROM alias_conflict WHERE surface_key IS NULL
             )
             RETURNING surface_id
           )`
              : ""
          }
           INSERT INTO surface_status
             (surface_id, surface_key, netuid, kind, url, provider, status,
              classification, latency_ms, status_code, last_checked, last_ok,
              consecutive_failures, updated_at)
           SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14
           ${
             keyed && !active.nativePostgres
               ? `FROM (SELECT COUNT(*) FROM displaced_alias) displaced
             CROSS JOIN (SELECT COUNT(*) FROM displaced_keyless) legacy
             WHERE NOT EXISTS (
               SELECT 1 FROM surface_status newer
               WHERE newer.surface_id = $1
                 AND newer.surface_key IS DISTINCT FROM $2
                 AND newer.last_checked > $11
             )`
               : ""
           }
           ON CONFLICT ${keyed ? "(surface_key) WHERE surface_key IS NOT NULL" : "(surface_id)"} DO UPDATE SET
             surface_id=excluded.surface_id,
             surface_key=COALESCE(excluded.surface_key, surface_status.surface_key),
             netuid=excluded.netuid, kind=excluded.kind, url=excluded.url,
             provider=excluded.provider, status=excluded.status,
             classification=excluded.classification,
             latency_ms=excluded.latency_ms, status_code=excluded.status_code,
             last_checked=excluded.last_checked,
             last_ok=GREATEST(excluded.last_ok, surface_status.last_ok),
             consecutive_failures=excluded.consecutive_failures,
             updated_at=excluded.updated_at
           WHERE surface_status.last_checked IS NULL
              OR surface_status.last_checked <= excluded.last_checked`,
          [
            row.surface_id,
            row.surface_key ?? null,
            row.netuid ?? null,
            row.kind ?? null,
            row.url ?? null,
            row.provider ?? null,
            row.status ?? null,
            row.classification ?? null,
            row.latency_ms ?? null,
            row.status_code ?? null,
            row.checked_at_ms,
            row.last_ok_ms ?? null,
            row.consecutive_failures ?? 0,
            runAt,
          ],
        );
      }
    },
    "persistProbesToNeon",
  );
}

/**
 * The failure-REASON rollup: one row per (day, netuid, kind, classification).
 *
 * Neon uses a plain-column NULLS NOT DISTINCT index. The native source port
 * retains D1's expression index, including the collision of NULL with -1.
 */
export async function rollupFailureReasonsToNeon(
  sql: ObservationsSql,
  days: { date: string; start: number; end: number }[],
  runAt: number,
): Promise<ObservationWrite> {
  if (sql.nativeD1) return rollupFailuresD1(sql.nativeD1, days, runAt);
  return attempt(
    sql,
    async (active) => {
      if (active.nativePostgres) {
        if (!active.nativeFailureRollup)
          throw new TypeError("Native failure rollup is unavailable");
        await active.nativeFailureRollup(days, runAt);
        return;
      }
      for (const { date, start, end } of days) {
        await active.unsafe(
          `INSERT INTO surface_failure_daily
             (day, netuid, kind, classification, checks, updated_at)
           SELECT $1, netuid, kind, classification, COUNT(*), $2
             FROM surface_checks
            WHERE checked_at >= $3 AND checked_at < $4
              AND kind IS NOT NULL AND classification IS NOT NULL
            GROUP BY netuid, kind, classification
           ON CONFLICT (day, netuid, kind, classification) DO UPDATE SET
             checks = excluded.checks,
             updated_at = excluded.updated_at`,
          [date, runAt, start, end],
        );
      }
    },
    "rollupFailureReasonsToNeon",
  );
}

/**
 * The day rollup, with the clamped-ratio and status semantics the daily series
 * has always had.
 *
 * The ratio is clamped BELOW 1.0 unless every sample was ok, so a surface with
 * one failure in ten thousand cannot round to a clean 100%.
 */
export async function rollupUptimeDailyToNeon(
  sql: ObservationsSql,
  days: { date: string; start: number; end: number }[],
  runAt: number,
): Promise<ObservationWrite> {
  if (sql.nativeD1) return rollupUptimeD1(sql.nativeD1, days, runAt);
  return attempt(
    sql,
    async (active) => {
      for (const { date, start, end } of days) {
        await active.unsafe(
          // Today and yesterday are recomputed from the retained raw window.
          // Replace the day's aliases atomically, including alias swaps; an
          // upsert cannot arbitrate both (display id, day) and (stable key, day).
          // No raw checks means no evidence to replace a previous rollup.
          `${rankedChecksCte()}, replaced_day AS (
             DELETE FROM surface_uptime_daily
             WHERE day = $3 AND EXISTS (SELECT 1 FROM ranked)
             RETURNING surface_id
           )
           INSERT INTO surface_uptime_daily
             (surface_id, surface_key, netuid, day, samples, ok_count,
              uptime_ratio, latency_samples, avg_latency_ms, p50_latency_ms,
              p95_latency_ms, p99_latency_ms, status, updated_at)
           SELECT
             MAX(surface_id),
             surface_key,
             netuid,
             $3,
             COUNT(*),
             COUNT(*) FILTER (WHERE ok),
             CASE
               WHEN COUNT(*) FILTER (WHERE ok) = COUNT(*) THEN 1.0
               WHEN ROUND((COUNT(*) FILTER (WHERE ok))::numeric
                          / COUNT(*), 4) >= 1.0 THEN 0.9999
               ELSE ROUND((COUNT(*) FILTER (WHERE ok))::numeric
                          / COUNT(*), 4)::float8
             END,
             ${LATENCY_COLUMNS},
             CASE
               WHEN COUNT(*) FILTER (WHERE ok) = COUNT(*) THEN 'ok'
               WHEN COUNT(*) FILTER (WHERE ok) = 0 THEN 'failed'
               ELSE 'degraded'
             END,
             $4
           FROM ranked
           CROSS JOIN (SELECT COUNT(*) FROM replaced_day) previous
           GROUP BY surface_key, netuid`,
          [start, end, date, runAt],
        );
      }
    },
    "rollupUptimeDailyToNeon",
  );
}

/** The raw-window prune. Runs ONLY after the day rollup reported success --
 * the caller owns that ordering, as it always has. */
export async function pruneChecksNeon(
  sql: ObservationsSql,
  cutoff: number,
): Promise<ObservationWrite> {
  if (sql.nativeD1) return pruneChecksD1(sql.nativeD1, cutoff);
  return attempt(
    sql,
    (active) =>
      active.unsafe(`DELETE FROM surface_checks WHERE checked_at < $1`, [
        cutoff,
      ]),
    "pruneChecksNeon",
  );
}

/** A whole-unit number as atomic units (10^9 to one), or null. */
function atomic(value: unknown): string | null {
  // Below 9.2e9 whole units, so the rao fits the bigint columns.
  if (typeof value !== "number" || !(value >= 0 && value < 9.2e9)) return null;
  return BigInt(Math.round(value * 1e9)).toString();
}

/** A finite number in [lo, hi], or null. */
function within(value: unknown, lo: number, hi: number): number | null {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= lo &&
    value <= hi
    ? value
    : null;
}

/** One snapshot row's typed writes: the registry half, the chain-derived
 * half, and the pool half as the day's unsampled market.pool_days row. */
async function writeTypedSnapshot(
  active: ObservationsSql,
  row: Row,
  toBool: (v: unknown) => boolean | null,
): Promise<void> {
  const day = row.snapshot_date;
  const at = within(row.captured_at, 1, Number.MAX_SAFE_INTEGER);
  const count = (v: unknown) => within(v, 0, Number.MAX_SAFE_INTEGER);
  await active.unsafe(
    `INSERT INTO app.subnet_registry_days (netuid, day, captured_at,
       completeness_score, surface_count, endpoint_count, monitored_count,
       candidate_count)
     VALUES ($1, $2::date, to_timestamp($3::double precision / 1000), $4, $5, $6, $7, $8)
     ON CONFLICT (netuid, day) DO UPDATE SET captured_at = excluded.captured_at,
       completeness_score = excluded.completeness_score,
       surface_count = excluded.surface_count,
       endpoint_count = excluded.endpoint_count,
       monitored_count = excluded.monitored_count,
       candidate_count = excluded.candidate_count`,
    [
      row.netuid,
      day,
      at,
      row.completeness_score ?? null,
      count(row.surface_count),
      count(row.endpoint_count),
      count(row.monitored_count),
      count(row.candidate_count),
    ],
  );
  const hash =
    typeof row.pipeline_block_hash === "string" &&
    /^0x[0-9a-f]{64}$/.test(row.pipeline_block_hash) &&
    count(row.pipeline_block) !== null
      ? row.pipeline_block_hash
      : null;
  await active.unsafe(
    `INSERT INTO state.subnet_days (netuid, day, observed_at, validator_count,
       miner_count, total_stake, miner_burned_fraction, emission_enabled,
       subtoken_enabled, first_emission_block, pipeline_block, pipeline_block_hash)
     VALUES ($1, $2::date, to_timestamp($3::double precision / 1000), $4, $5,
       $6::bigint, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (netuid, day) DO UPDATE SET observed_at = excluded.observed_at,
       validator_count = excluded.validator_count,
       miner_count = excluded.miner_count, total_stake = excluded.total_stake,
       miner_burned_fraction = excluded.miner_burned_fraction,
       emission_enabled = excluded.emission_enabled,
       subtoken_enabled = excluded.subtoken_enabled,
       first_emission_block = excluded.first_emission_block,
       pipeline_block = excluded.pipeline_block,
       pipeline_block_hash = excluded.pipeline_block_hash`,
    [
      row.netuid,
      day,
      at,
      within(row.validator_count, 0, 2147483647),
      within(row.miner_count, 0, 2147483647),
      atomic(row.total_stake_tao),
      within(row.miner_burned_fraction, 0, 1),
      toBool(row.emission_enabled),
      toBool(row.subtoken_enabled),
      count(row.first_emission_block),
      hash === null ? null : row.pipeline_block,
      hash,
    ],
  );
  const pool = [
    within(row.alpha_price_tao, 0, Number.MAX_VALUE),
    within(row.emission_share, 0, 1),
    atomic(row.tao_in_pool_tao),
    atomic(row.alpha_in_pool),
    atomic(row.alpha_out_pool),
    atomic(row.subnet_volume_tao),
    atomic(row.tao_in_emission_tao),
    atomic(row.excess_tao),
    atomic(row.alpha_in_emission),
    atomic(row.alpha_out_emission),
  ];
  if (pool.every((value) => value === null)) return;
  await active.unsafe(
    `INSERT INTO market.pool_days (netuid, day, block_number, sampled,
       observed_at, alpha_price, emission_share, tao_in, alpha_in, alpha_out,
       volume, tao_in_emission, excess_tao, alpha_in_emission, alpha_out_emission)
     VALUES ($1, $2::date, $3, false,
       COALESCE(to_timestamp($4::double precision / 1000), $2::date::timestamp AT TIME ZONE 'UTC'),
       $5, $6, $7::bigint, $8::bigint, $9::bigint, $10::numeric, $11::bigint,
       $12::bigint, $13::bigint, $14::bigint)
     ON CONFLICT (netuid, day) DO UPDATE SET block_number = excluded.block_number,
       observed_at = excluded.observed_at, alpha_price = excluded.alpha_price,
       emission_share = excluded.emission_share, tao_in = excluded.tao_in,
       alpha_in = excluded.alpha_in, alpha_out = excluded.alpha_out,
       volume = excluded.volume, tao_in_emission = excluded.tao_in_emission,
       excess_tao = excluded.excess_tao,
       alpha_in_emission = excluded.alpha_in_emission,
       alpha_out_emission = excluded.alpha_out_emission
     WHERE NOT pool_days.sampled`,
    [row.netuid, day, hash === null ? null : row.pipeline_block, at, ...pool],
  );
}

/** The completeness/economics trajectory upsert: one row per (netuid, day).
 *
 * The only member of this family that could have moved on its own -- a plain
 * row upsert on the primary key, which writeRowsToNeon already covers. It rides
 * here because it shares a module and a producer with the other four, not
 * because it shares their constraint. `emission_enabled` and `subtoken_enabled`
 * are 0/1 with a CHECK in the store and real BOOLEAN in Neon. */
export async function upsertSubnetSnapshotsToNeon(
  sql: ObservationsSql,
  rows: Row[],
): Promise<ObservationWrite> {
  if (!rows.length) return { ok: false, reason: "no_rows" };
  if (sql.nativeD1) return upsertSnapshotsD1(sql.nativeD1, rows);
  const toBool = (v: unknown) => (v == null ? null : Boolean(v));
  // The typed tables first (migration 0082, and 0080's pool half as the day's
  // unsampled row), in their own transaction: they are what the readers move
  // to, and the app table's write below stops being possible once a later
  // migration replaces it with a view.
  const typed = await attempt(
    sql,
    async (active) => {
      for (const row of rows) await writeTypedSnapshot(active, row, toBool);
    },
    "upsertSubnetDaysToNeon",
  );
  if (!typed.ok) return typed;
  return attempt(
    sql,
    async (active) => {
      // Once that migration has replaced the table with the view, the typed
      // write above is the whole write.
      const view = await active.unsafe(
        `SELECT 1 AS view FROM pg_catalog.pg_class
          WHERE oid = to_regclass('subnet_snapshots') AND relkind = 'v'`,
      );
      if (Array.isArray(view) && view.length > 0) return;
      for (const row of rows) {
        await active.unsafe(
          `INSERT INTO subnet_snapshots
             (netuid, snapshot_date, completeness_score, surface_count,
              endpoint_count, monitored_count, candidate_count, captured_at,
              validator_count, miner_count, total_stake_tao, alpha_price_tao,
              emission_share, tao_in_pool_tao, alpha_in_pool, alpha_out_pool,
              subnet_volume_tao, tao_in_emission_tao, excess_tao,
              alpha_in_emission, alpha_out_emission, miner_burned_fraction,
              emission_enabled, subtoken_enabled, first_emission_block,
              pipeline_block, pipeline_block_hash)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
                   $18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
           ON CONFLICT (netuid, snapshot_date) DO UPDATE SET
             completeness_score=excluded.completeness_score,
             surface_count=excluded.surface_count,
             endpoint_count=excluded.endpoint_count,
             monitored_count=excluded.monitored_count,
             candidate_count=excluded.candidate_count,
             captured_at=excluded.captured_at,
             validator_count=excluded.validator_count,
             miner_count=excluded.miner_count,
             total_stake_tao=excluded.total_stake_tao,
             alpha_price_tao=excluded.alpha_price_tao,
             emission_share=excluded.emission_share,
             tao_in_pool_tao=excluded.tao_in_pool_tao,
             alpha_in_pool=excluded.alpha_in_pool,
             alpha_out_pool=excluded.alpha_out_pool,
             subnet_volume_tao=excluded.subnet_volume_tao,
             tao_in_emission_tao=excluded.tao_in_emission_tao,
             excess_tao=excluded.excess_tao,
             alpha_in_emission=excluded.alpha_in_emission,
             alpha_out_emission=excluded.alpha_out_emission,
             miner_burned_fraction=excluded.miner_burned_fraction,
             emission_enabled=excluded.emission_enabled,
             subtoken_enabled=excluded.subtoken_enabled,
             first_emission_block=excluded.first_emission_block,
             pipeline_block=excluded.pipeline_block,
             pipeline_block_hash=excluded.pipeline_block_hash`,
          [
            row.netuid,
            row.snapshot_date,
            row.completeness_score ?? null,
            row.surface_count ?? null,
            row.endpoint_count ?? null,
            row.monitored_count ?? null,
            row.candidate_count ?? null,
            row.captured_at ?? null,
            row.validator_count ?? null,
            row.miner_count ?? null,
            row.total_stake_tao ?? null,
            row.alpha_price_tao ?? null,
            row.emission_share ?? null,
            row.tao_in_pool_tao ?? null,
            row.alpha_in_pool ?? null,
            row.alpha_out_pool ?? null,
            row.subnet_volume_tao ?? null,
            row.tao_in_emission_tao ?? null,
            row.excess_tao ?? null,
            row.alpha_in_emission ?? null,
            row.alpha_out_emission ?? null,
            row.miner_burned_fraction ?? null,
            toBool(row.emission_enabled),
            toBool(row.subtoken_enabled),
            row.first_emission_block ?? null,
            row.pipeline_block ?? null,
            row.pipeline_block_hash ?? null,
          ],
        );
      }
    },
    "upsertSubnetSnapshotsToNeon",
  );
}

/** The five tables this family writes, as one list, so the sole-store gate is
 * all-or-nothing over the unit that actually moves. Two of the writes
 * aggregate INSIDE the store, so a half-listed group would leave a rollup
 * reading a D1 that nothing fills. */
export const OBSERVATION_TABLES = [
  "surface_checks",
  "surface_status",
  "surface_uptime_daily",
  "surface_failure_daily",
  "subnet_snapshots",
] as const;

/** True when Neon solely owns every observation table AND Hyperdrive is bound.
 * Skipping the D1 write with nowhere to put the rows would drop a probe sweep
 * silently, and a probe not stored is gone. */
export function neonOwnsObservations(env: unknown): boolean {
  // The injected ownership predicate left with the flag (#10051): Neon is the
  // only store, so durability is the binding question alone.
  return hyperdriveConnectionString(env) !== null;
}
