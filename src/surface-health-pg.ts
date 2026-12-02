// The probe history on its typed tables (ADR 0029 phase 7, migration 0098):
// ops.surface_probes, ops.surface_latest and ops.surface_days.
//
// The writers name the typed tables and their typed columns; the readers keep
// their statements and find the app tables' shapes as the ops views of the
// same names (ops.surface_checks, ops.surface_status, ops.surface_uptime_daily)
// through a search path that names ops before app. The previous image's app
// tables follow every write through the migration's mirrors, so a restored
// previous image reads what this one wrote.
import { OK_LATENCY } from "./health-sql.ts";
import type { NativeSource } from "./native-api-process.ts";
import type { ObservationsSql } from "./observations-neon.ts";
import type { PgTransaction } from "./pg-pool.ts";
import type { ReadStoreDb } from "./read-store.ts";

/** Where an unqualified probe-table name resolves: the ops views first, then
 * every app relation beside them. */
export const SURFACE_HEALTH_SEARCH_PATH = "pg_catalog, ops, app, pg_temp";

type Row = Record<string, unknown>;
type Runner = Pick<ObservationsSql, "unsafe">;

/**
 * The read store for the probe views and the app relations a reader joins to
 * them, over the read-only `ops_views` source. The source pins its own schema
 * first; this widens the path for the one transaction each read runs in.
 */
export function createPgSurfaceHealthReads(
  source: Pick<NativeSource, "transaction">,
): ReadStoreDb {
  const read = <T>(run: (scope: PgTransaction) => Promise<T>) =>
    source.transaction(async (scope) => {
      await scope.query(
        "SELECT pg_catalog.set_config('search_path', $1, true)",
        [SURFACE_HEALTH_SEARCH_PATH],
      );
      return run(scope);
    });
  return {
    query: <T = Row>(text: string, values?: unknown[]) =>
      read((scope) => scope.query<T>(text, values)),
    first: <T = Row>(text: string, values?: unknown[]) =>
      read((scope) => scope.first<T>(text, values)),
  };
}

const PROBE = `INSERT INTO ops.surface_probes
    (surface_id, surface_key, netuid, kind, status, classification,
     latency_ms, status_code, ok, checked_at)
  VALUES ($1, $2, $3, $4, $5, $6,
    CASE WHEN $7::bigint >= 0 THEN $7::bigint END,
    CASE WHEN $8::bigint BETWEEN 0 AND 999 THEN $8::bigint END,
    $9, ops.ms_instant($10::bigint))
  ON CONFLICT (surface_id, checked_at) DO NOTHING`;

/** The latest-status upsert. The table's own alias trigger moves an older
 * holder of the display id aside, as app.surface_status's does; an older
 * observation never replaces a newer one, and last_ok only rises. */
function latestStatement(keyed: boolean): string {
  return `INSERT INTO ops.surface_latest AS s
    (surface_id, surface_key, netuid, kind, url, provider, status,
     classification, latency_ms, status_code, last_checked, last_ok,
     consecutive_failures, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
    CASE WHEN $9::bigint >= 0 THEN $9::bigint END,
    CASE WHEN $10::bigint BETWEEN 0 AND 999 THEN $10::bigint END,
    ops.ms_instant($11::bigint), ops.held_instant($12::bigint),
    GREATEST($13::bigint, 0), ops.ms_instant($14::bigint))
  ON CONFLICT ${keyed ? "(surface_key) WHERE surface_key IS NOT NULL" : "(surface_id)"} DO UPDATE SET
    surface_id = excluded.surface_id,
    surface_key = COALESCE(excluded.surface_key, s.surface_key),
    netuid = excluded.netuid, kind = excluded.kind, url = excluded.url,
    provider = excluded.provider, status = excluded.status,
    classification = excluded.classification,
    latency_ms = excluded.latency_ms, status_code = excluded.status_code,
    last_checked = excluded.last_checked,
    last_ok = GREATEST(excluded.last_ok, s.last_ok),
    consecutive_failures = excluded.consecutive_failures,
    updated_at = excluded.updated_at
  WHERE s.last_checked IS NULL OR s.last_checked <= excluded.last_checked`;
}

/** One probe sweep: a probe row per surface and its latest-status upsert, in
 * the caller's transaction. A later probe of an already-recorded instant is
 * kept out of the history, as before; the status still takes it. */
export async function writeTypedProbes(
  sql: Runner,
  probed: readonly Row[],
  runAt: number,
): Promise<void> {
  for (const row of probed) {
    await sql.unsafe(PROBE, [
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
    ]);
    await sql.unsafe(latestStatement(Boolean(row.surface_key)), [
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
    ]);
  }
}

const WINDOW =
  "checked_at >= ops.ms_instant($1::bigint) AND checked_at < ops.ms_instant($2::bigint)";

/** Nearest-rank order statistic over the N ok-latency rows, at 1-based
 * position ceil(q*N) (src/observations-neon.ts states why it is ceil). */
const pick = (q: number, name: string) =>
  `MAX(CASE WHEN rn = ceil(${q} * lat_cnt)::int THEN latency_ms END) AS ${name}`;

/**
 * One day's rollup from the probes inside its window, under the identity
 * rules the app rollup has always had: a current status owns its display id,
 * another key under that id keeps a history-qualified one, and metadata comes
 * from each key's newest probe. The ratio is clamped below 1 unless every
 * sample was ok.
 */
const DAY_ROLLUP = `WITH windowed AS (
    SELECT surface_id, COALESCE(surface_key, surface_id) AS surface_key,
           netuid, ok, latency_ms, checked_at
    FROM ops.surface_probes
    WHERE ${WINDOW}
  ), latest_identity AS (
    SELECT DISTINCT ON (c.surface_key)
      c.surface_key, c.netuid,
      COALESCE(s.surface_id, c.surface_id) AS alias,
      s.surface_id IS NOT NULL AS current_alias, c.checked_at
    FROM windowed c
    LEFT JOIN ops.surface_latest s ON s.surface_key = c.surface_key
    ORDER BY c.surface_key, c.checked_at DESC, c.surface_id DESC
  ), identities AS (
    SELECT surface_key, netuid,
      CASE WHEN ROW_NUMBER() OVER (
        PARTITION BY alias
        ORDER BY current_alias DESC, checked_at DESC, surface_key
      ) = 1 THEN alias ELSE 'history:' || surface_key END AS surface_id
    FROM latest_identity
  ), ranked AS (
    SELECT i.surface_id, c.surface_key, i.netuid, ok, latency_ms,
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
  )
  INSERT INTO ops.surface_days
    (surface_id, surface_key, netuid, day, samples, ok_count, uptime_ratio,
     latency_samples, avg_latency_ms, p50_latency_ms, p95_latency_ms,
     p99_latency_ms, status, updated_at)
  SELECT
    MAX(surface_id), surface_key, netuid, $3::date,
    COUNT(*),
    COUNT(*) FILTER (WHERE ok),
    CASE
      WHEN COUNT(*) FILTER (WHERE ok) = COUNT(*) THEN 1.0
      WHEN ROUND((COUNT(*) FILTER (WHERE ok))::numeric / COUNT(*), 4) >= 1.0 THEN 0.9999
      ELSE ROUND((COUNT(*) FILTER (WHERE ok))::numeric / COUNT(*), 4)::float8
    END,
    MAX(lat_cnt),
    ROUND(AVG(CASE WHEN ${OK_LATENCY} THEN latency_ms END))::int,
    ${pick(0.5, "p50")},
    ${pick(0.95, "p95")},
    ${pick(0.99, "p99")},
    CASE
      WHEN COUNT(*) FILTER (WHERE ok) = COUNT(*) THEN 'ok'
      WHEN COUNT(*) FILTER (WHERE ok) = 0 THEN 'failed'
      ELSE 'degraded'
    END,
    ops.ms_instant($4::bigint)
  FROM ranked
  GROUP BY surface_key, netuid`;

/** Today's and yesterday's rollups, recomputed from the retained probes. A
 * day with probes is replaced whole, alias swaps included; a day with none
 * keeps the rollup it has, since there is no evidence to replace it with. */
export async function rollupTypedUptime(
  sql: Runner,
  days: readonly { date: string; start: number; end: number }[],
  runAt: number,
): Promise<void> {
  for (const { date, start, end } of days) {
    await sql.unsafe(
      `DELETE FROM ops.surface_days WHERE day = $3::date AND EXISTS (
         SELECT 1 FROM ops.surface_probes WHERE ${WINDOW})`,
      [start, end, date],
    );
    await sql.unsafe(DAY_ROLLUP, [start, end, date, runAt]);
  }
}

/** The raw-window prune, after the day rollup reported success. */
export async function pruneTypedProbes(
  sql: Runner,
  cutoff: number,
): Promise<void> {
  await sql.unsafe(
    "DELETE FROM ops.surface_probes WHERE checked_at < ops.ms_instant($1::bigint)",
    [cutoff],
  );
}
