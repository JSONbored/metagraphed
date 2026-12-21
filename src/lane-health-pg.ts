import type { LaneHealthDb, LaneHealthRecord } from "./lane-health.ts";
import type { NativeSource } from "./native-api-process.ts";

/**
 * The lane verdicts' own SQL over the ops schema (ADR 0029 phase 7, migration
 * 0086). Each operation the shared readers and writer use is one typed
 * statement here; nothing hands this store SQL written for another model.
 *
 * Instants and spans cross as epoch milliseconds, the published unit, and are
 * converted in SQL exactly (ops.ms_instant, ops.epoch_ms). A lane's current
 * verdict, runs and silence bound are read from its rows through their
 * indexes, so no projection is maintained beside the history.
 */

/** One verdict in the published shape: millisecond stamps, as the app table
 * stored them. The driver returns BIGINT as text, which every reader takes. */
type VerdictRow = Pick<LaneHealthRecord, "lane" | "verdict" | "detail"> & {
  age_ms: string | null;
  checked_at: string;
  completed_history_block?: string;
};

const VERDICT =
  "lane, verdict, ops.span_ms(age) AS age_ms, detail, ops.epoch_ms(checked_at) AS checked_at";

/** The lane's row is written with its first verdict, in the same statement. */
const INSERT = `WITH named AS (
    INSERT INTO ops.lanes (lane) VALUES ($1) ON CONFLICT DO NOTHING
  )
  INSERT INTO ops.lane_verdicts (lane, verdict, age, detail, checked_at)
  VALUES ($1, $2, ops.ms_span($3::bigint), $4, ops.ms_instant($5::bigint))
  RETURNING ${VERDICT}`;

/** Newest per lane; a tie goes to the worse verdict, then the first written. */
const LATEST = `SELECT v.lane, v.verdict, ops.span_ms(v.age) AS age_ms, v.detail,
    ops.epoch_ms(v.checked_at) AS checked_at
  FROM ops.lanes l CROSS JOIN LATERAL (
    SELECT * FROM ops.lane_verdicts v WHERE v.lane = l.lane
    ORDER BY v.checked_at DESC,
      CASE v.verdict WHEN 'stale' THEN 2 WHEN 'unknown' THEN 1 ELSE 0 END DESC, v.id
    LIMIT 1
  ) v`;

// A zero-work tick can mean the event crawl is still paging. Only a complete
// walk from this poller lifetime, followed by a restart, proves the one-shot
// job finished. A new crawl cannot inherit a previous poller's receipt.
const SAME_WALK = `    AND NOT EXISTS (
      SELECT 1 FROM ops.lane_verdicts b WHERE b.lane = 'poller-build'
        AND b.checked_at BETWEEN w.started_at AND ops.ms_instant($1::bigint)
    )
    AND EXISTS (
      SELECT 1 FROM ops.lane_verdicts b WHERE b.lane = 'poller-build'
        AND b.verdict = 'ok' AND b.checked_at > ops.ms_instant($1::bigint)
    )
    AND NOT EXISTS (
      SELECT 1 FROM ops.lane_verdicts v WHERE v.lane = $2
        AND v.checked_at > ops.ms_instant($1::bigint)
    )`;

const FINISHED_HISTORY = `SELECT w.block_number::text AS block
  FROM state.walks w JOIN state.observations o USING (family, block_number)
  WHERE w.family = 'subnet_history' AND cardinality(w.received) = w.chunks
    AND w.completed_at <= ops.ms_instant($1::bigint)
    AND EXISTS (SELECT 1 FROM state.subnet_history)
    AND NOT EXISTS (
      SELECT 1 FROM state.subnet_history h
      WHERE h.block_number <> w.block_number OR h.complete_from <> 0
        OR h.exact_from IS DISTINCT FROM 0
    )
    ${SAME_WALK}`;

// Gamma is a sampled walk. Its stored ranges must tile the entire span
// before the forward capture, even when the first and last ranges survive.
const FINISHED_GAMMA = `SELECT w.block_number::text AS block
  FROM state.walks w JOIN state.observations o USING (family, block_number)
  JOIN state.gamma_network_history h USING (block_number)
  WHERE w.family = 'gamma_network_history' AND cardinality(w.received) = w.chunks
    AND w.completed_at <= ops.ms_instant($1::bigint)
    AND h.complete_from < h.floor AND h.floor <= w.block_number
    AND EXISTS (SELECT 1 FROM state.gamma_network WHERE valid_from = h.complete_from)
    AND NOT EXISTS (
      SELECT 1 FROM (
        SELECT valid_from, valid_to, lead(valid_from, 1, h.floor) OVER (ORDER BY valid_from) AS boundary
        FROM state.gamma_network WHERE valid_from < h.floor
      ) r WHERE r.valid_from < h.complete_from OR r.valid_to IS DISTINCT FROM r.boundary
    )
    ${SAME_WALK}`;

/** Rows after the bound, capped at the sample floor, and the longest gap
 * between consecutive ones, per lane that has two. */
const MAX_GAPS = `SELECT lane, LEAST(count(*), $2::bigint) - 1 AS n,
    ops.span_ms(max(gap)) AS max_gap
  FROM (
    SELECT lane, checked_at - lag(checked_at) OVER (PARTITION BY lane ORDER BY checked_at) AS gap
    FROM ops.lane_verdicts WHERE checked_at > ops.ms_instant($1::bigint)
  ) samples
  GROUP BY lane HAVING count(*) > 1`;

/** Each lane's unbroken run of one verdict: every row of it newer than the
 * lane's newest row of any other. */
const RUNS = `SELECT l.lane, ops.epoch_ms(r.since) AS since, r.ticks
  FROM ops.lanes l CROSS JOIN LATERAL (
    SELECT min(v.checked_at) AS since, count(*) AS ticks
    FROM ops.lane_verdicts v
    WHERE v.lane = l.lane AND v.verdict = $1 AND v.checked_at > COALESCE((
      SELECT o.checked_at FROM ops.lane_verdicts o
      WHERE o.lane = l.lane AND o.verdict <> $1
      ORDER BY o.checked_at DESC LIMIT 1
    ), timestamptz 'epoch')
  ) r
  WHERE r.ticks > 0`;

const FAULT_RATES = `SELECT lane, count(*) AS sampled,
    count(*) FILTER (WHERE verdict IN ('stale', 'unknown')) AS faulty,
    ops.epoch_ms(min(checked_at)) AS since
  FROM ops.lane_verdicts WHERE checked_at >= ops.ms_instant($1::bigint)
  GROUP BY lane`;

/** The lane family over its ops source. Retention is the retention lane's
 * (src/pg-retention.ts), at the window ops.retention_windows declares. */
export function createPgLaneHealth(
  source: Pick<NativeSource, "read" | "producer">,
): LaneHealthDb {
  return {
    insert: (record: LaneHealthRecord) =>
      source.producer.query(INSERT, [
        record.lane,
        record.verdict,
        record.age_ms,
        record.detail,
        record.checked_at,
      ]),
    async latest() {
      const rows = await source.read.query<VerdictRow>(LATEST);
      for (const [lane, statement] of [
        ["subnet-history-backfill", FINISHED_HISTORY],
        ["gamma-network-history-backfill", FINISHED_GAMMA],
      ] as const) {
        const history = rows.find((row) => row.lane === lane);
        if (
          history?.verdict === "ok" &&
          history.detail === "0 scanned, 0 written, 0 error(s)"
        ) {
          // A missing receipt leaves the normal silence check in force. A
          // failed lookup must not hide the verdicts of unrelated lanes.
          const receipt = await source.read
            .first<{ block: string }>(statement, [history.checked_at, lane])
            .catch(() => null);
          if (receipt) history.completed_history_block = receipt.block;
        }
      }
      return rows;
    },
    maxGaps: (sinceMs, minimumSamples) =>
      source.read.query(MAX_GAPS, [sinceMs, minimumSamples]),
    verdictRuns: (verdict) => source.read.query(RUNS, [verdict]),
    faultRates: (windowStartMs) =>
      source.read.query(FAULT_RATES, [windowStartMs]),
  };
}
