// A daily row per subnet of the measured insider signals, so the insider
// score has a series rather than only today's answer, and the subnets can be
// ranked by it without reading every subnet live.
//
// ## It stores the signals, never the score
//
// The score (src/insider-score.ts) is a published weighting: weights and
// anchors are the method's judgement, and they will be revised. Persisting
// the score would freeze one revision into history. Persisting each signal's
// measured value means the score is replayed on read under the current
// method, so a reweighting reaches every past day, and the values themselves
// are published beside each point for anyone weighting them differently.
// A signal's definition is its id: a changed measurement is a new id, never
// a new meaning under an old one.
//
// ## The writer reads what the live route reads
//
// One subnet's day is loadSubnetInsiderSignals -- the same owner links,
// signal inputs and lever reads GET /subnets/{netuid}/insider-signals serves
// -- reduced to each signal's id, group and value. Subnets are read one at a
// time so a daily pass does not take the pool from the serving reads.
//
// ## Each row is written as it is read, and a day is finished, never redone
//
// A pass used to write every row in one statement at its end. On 2026-12-23
// its reads slowed to 12 s each, the scheduler's 840 s deadline passed, and the
// pass read on for 25 minutes with nothing stored: a restart would have lost
// the day, and a day is measured on that day or never. So each subnet's row is
// written when it is read, the pass stops after the subnet it is on when its
// signal is aborted (the deadline, or a shutdown), and every pass starts from
// the rows its day already holds. The hourly ticks after the daily one read
// what is still missing (insiderDailyFillDue) and cost two small reads when
// nothing is.
//
// ## Why a reader never ranks half a day
//
// The network ranking serves the newest WHOLE day (loadInsiderScoresLatest):
// one holding nearly as many subnets as the fullest of the days just before
// it. While a day is being written, or after a pass that stopped early, the
// ranking stays on the day before. One subnet's own series shows its new point
// as soon as it is written.
//
// A pass that reads only part of the network is not a quiet day either. Below
// INSIDER_DAILY_COVERAGE_FLOOR subnets the lane's verdict is stale and says
// why, and the upsert only replaces a day's row from a block at least as new
// as the one stored.

import { dailyHistoryWindowCoverage } from "./neuron-history.ts";
import { selectedNativeWriteRunner } from "./native-producer-store.ts";
import { recordLaneVerdict, type LaneHealthDb } from "./lane-health.ts";
import { pause } from "./pause.ts";
import { laneHealthStore } from "./lane-health-store.ts";
import type { NeonWriteEnv } from "./neon-write.ts";
import {
  insiderSignals,
  loadSubnetInsiderSignals,
  subnetAgeDays,
  type InsiderSignal,
  type InsiderSignalsReads,
} from "./insider-signals.ts";
import { INSIDER_SCORE_METHOD, scoreInsiderSignals } from "./insider-score.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";
import { INSIDER_SCORE_HISTORY_WINDOW_DAYS } from "./route-limits.ts";
import type { SubnetInsiderScoreHistoryArtifact } from "../schemas-src/routes/subnet-insider-score-history.ts";
import type { ChainInsiderScoresArtifact } from "../schemas-src/routes/chain-insider-scores.ts";

type Row = Record<string, unknown>;

export const SUBNET_INSIDER_DAILY_LANE = "subnet-insider-daily";

export const SUBNET_INSIDER_DAILY_TABLE = "subnet_insider_daily";

/** The fewest subnets a day must hold for its pass to be ok. Mainnet has run
 * 128-142 subnets; a day under 100 holds part of the network. */
export const INSIDER_DAILY_COVERAGE_FLOOR = 100;

/** How full a day must be to be ranked, in percent of the fullest of the
 * days within a week before it: all but a few of about 142, since a subnet or
 * two can dissolve in between and a pass can leave one unread. */
export const INSIDER_DAILY_WHOLE_PERCENT = 95;

/** The first UTC hour whose hourly tick reads what the day's pass left. The
 * pass starts at 05:17 and its deadline is 05:31. */
export const INSIDER_DAILY_FILL_FROM_HOUR = 6;

/** Whether an hourly tick is one that finishes the day's rows: any after the
 * daily pass, never one before it, which would start the day early. */
export function insiderDailyFillDue(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCHours() >= INSIDER_DAILY_FILL_FROM_HOUR;
}

/** The pauses before each re-read of the subnets a pass could not read.
 *
 * The process pool refuses a read outright when it is full
 * (PgRuntimeAtCapacityError), and the route's loader answers that refusal
 * with the same null as a subnet with nothing to read. On 2026-12-06 at
 * 05:17Z the daily pass met a full pool and read 2 of 134 subnets, so the
 * day went unwritten and the lane stayed stale until the next day's pass.
 * A refusal ran no statement, so asking again later is safe, and the pass
 * is daily, so minutes of waiting cost nothing. Only the subnets still
 * unread are asked again. The pauses total 260 s, inside the cron run's
 * 840 s execution bound with the pass's own reads beside them. */
export const INSIDER_DAILY_RETRY_WAITS_MS: readonly number[] = [
  20_000, 60_000, 180_000,
];

/** One signal as a day stores it. */
type StoredSignal = Pick<InsiderSignal, "id" | "group" | "value">;

/** One subnet's measured signals on one day. */
export interface InsiderDailyRow {
  netuid: number;
  snapshot_date: string;
  observed_block: number;
  subnet_age_days: number | null;
  /** JSON text of StoredSignal[], cast to jsonb by the upsert. */
  signals: string;
  captured_at: number;
}

/** A subnet's row from its reads. Pure. */
export function insiderDailyRow(
  netuid: number,
  reads: InsiderSignalsReads,
  snapshotDate: string,
  capturedAt: number,
): InsiderDailyRow {
  const signals: StoredSignal[] = insiderSignals(
    reads.links,
    reads.inputs,
    reads.levers,
  ).map(({ id, group, value }) => ({ id, group, value }));
  return {
    netuid,
    snapshot_date: snapshotDate,
    observed_block: reads.inputs.block_number,
    subnet_age_days: subnetAgeDays(reads.inputs),
    signals: JSON.stringify(signals),
    captured_at: capturedAt,
  };
}

const COLUMNS = [
  "netuid",
  "snapshot_date",
  "observed_block",
  "subnet_age_days",
  "signals",
  "captured_at",
] as const;

/** `INSERT … VALUES … ON CONFLICT …` for `rowCount` rows. A day's second
 * write replaces the first only from a block at least as new. */
export function insiderDailyUpsertSql(rowCount: number): string {
  const groups: string[] = [];
  for (let row = 0; row < rowCount; row += 1) {
    const params = COLUMNS.map((column, col) => {
      const param = `$${row * COLUMNS.length + col + 1}`;
      return column === "signals" ? `${param}::jsonb` : param;
    });
    groups.push(`(${params.join(", ")})`);
  }
  return (
    `INSERT INTO ${SUBNET_INSIDER_DAILY_TABLE} (${COLUMNS.join(", ")}) ` +
    `VALUES ${groups.join(", ")} ` +
    "ON CONFLICT (netuid, snapshot_date) DO UPDATE SET " +
    "observed_block = EXCLUDED.observed_block, " +
    "subnet_age_days = EXCLUDED.subnet_age_days, " +
    "signals = EXCLUDED.signals, " +
    "captured_at = EXCLUDED.captured_at " +
    `WHERE EXCLUDED.observed_block >= ${SUBNET_INSIDER_DAILY_TABLE}.observed_block`
  );
}

/** Row objects flattened to one bind list, in COLUMNS order. */
export function insiderDailyBinds(rows: readonly InsiderDailyRow[]): unknown[] {
  return rows.flatMap((row) => COLUMNS.map((column) => row[column]));
}

export interface InsiderDailyDeps {
  /** Every current subnet; the subnet state store's by default. */
  netuids?: () => Promise<number[] | null>;
  /** One subnet's reads; the live route's loader by default. */
  read?: (netuid: number) => Promise<InsiderSignalsReads | null>;
  sql?: {
    unsafe(text: string, values?: unknown[]): Promise<unknown>;
  } | null;
  laneHealthDb?: LaneHealthDb | null;
  now?: () => number;
  coverageFloor?: number;
  /** The pauses before each re-read; INSIDER_DAILY_RETRY_WAITS_MS by default,
   * none for a fill, whose next tick is an hour away. */
  retryWaitsMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  /** Aborted at the scheduler's deadline or a shutdown: the pass stops after
   * the subnet it is on. */
  signal?: AbortSignal;
  /** An hourly tick after the day's pass. It reads only what the day still
   * lacks, and leaves the lane's verdict alone when that is nothing. */
  fill?: boolean;
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** The subnets a day already holds a row for. */
const HELD_SQL = `SELECT netuid FROM ${SUBNET_INSIDER_DAILY_TABLE} WHERE snapshot_date = $1`;

/**
 * One pass. Returns a summary rather than throwing: a capture lane that could
 * take down the cron it shares would be worse than a gap in the series.
 */
export async function runSubnetInsiderDailyLane(
  env: NeonWriteEnv | null | undefined,
  deps: InsiderDailyDeps = {},
): Promise<Record<string, unknown>> {
  const now = deps.now ?? Date.now;
  const floor = deps.coverageFloor ?? INSIDER_DAILY_COVERAGE_FLOOR;
  const capturedAt = now();
  const snapshotDate = new Date(capturedAt).toISOString().slice(0, 10);
  // A fill has a verdict only once it knows the day lacks something.
  let reports = deps.fill !== true;

  const record = async (verdict: "ok" | "stale", detail: string) => {
    if (!reports) return;
    await recordLaneVerdict(laneHealthStore(env, deps.laneHealthDb), {
      lane: SUBNET_INSIDER_DAILY_LANE,
      verdict,
      age_ms: null,
      detail,
      checked_at: capturedAt,
    });
  };

  try {
    const sql =
      deps.sql ??
      selectedNativeWriteRunner(env, SUBNET_INSIDER_DAILY_LANE) ??
      null;
    if (!sql?.unsafe) {
      await record("stale", "no store bound");
      return { ok: false, reason: "no_store_bound" };
    }
    const listed = deps.netuids
      ? await deps.netuids()
      : ((await selectedSubnetStateStore(env)?.burnOwners())?.map(
          (row) => row.netuid,
        ) ?? null);
    if (listed === null) {
      await record("stale", "the current subnets could not be read");
      return { ok: false, reason: "subnets_unavailable" };
    }
    // Root holds no owner-linked set to measure.
    const netuids = [...new Set(listed)].filter((netuid) => netuid > 0);
    const rows = (await sql.unsafe(HELD_SQL, [snapshotDate])) as Row[];
    const held = new Set(rows.map((row) => Number(row.netuid)));
    let unread = netuids.filter((netuid) => !held.has(netuid));
    if (deps.fill && unread.length === 0)
      return { ok: true, reason: "day_complete", snapshot_date: snapshotDate };
    reports = true;

    const read =
      deps.read ?? ((netuid: number) => loadSubnetInsiderSignals(env, netuid));
    const stopped = () => deps.signal?.aborted === true;
    let failure = "";
    // One subnet at a time. Each read is the live route's, and one read runs
    // several statements in parallel (the owner links, the inputs, then the
    // levers). Three at once, beside the deregistration lane on the same tick,
    // held every one of the process pool's 16 slots: on 2026-12-07 at 05:17Z
    // the refusal named this cron as the holder of all 16
    // (`pg-admission-refused`, `holders: {"cron api 17 5 * * *": 16}`), and 132
    // of 134 reads were refused. A read takes under a second, so one at a time
    // finishes the pass in about two minutes and leaves the pool to everything
    // else. Returns the subnets still without a row.
    const readAll = async (pending: readonly number[]): Promise<number[]> => {
      const left: number[] = [];
      failure = "";
      for (const netuid of pending) {
        if (stopped()) {
          left.push(netuid);
          continue;
        }
        let subnet: InsiderSignalsReads | null = null;
        try {
          subnet = await read(netuid);
        } catch (error) {
          failure = `; subnet ${netuid}: ${messageOf(error)}`;
        }
        if (subnet === null) {
          left.push(netuid);
          continue;
        }
        // A failed write ends the pass: the reads after it would be lost too.
        await sql.unsafe(
          insiderDailyUpsertSql(1),
          insiderDailyBinds([
            insiderDailyRow(netuid, subnet, snapshotDate, capturedAt),
          ]),
        );
      }
      return left;
    };

    unread = await readAll(unread);
    const sleep = deps.sleep ?? pause;
    const waits =
      deps.retryWaitsMs ?? (deps.fill ? [] : INSIDER_DAILY_RETRY_WAITS_MS);
    const aborted = new Promise<void>((resolve) => {
      deps.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    for (const wait of waits) {
      if (unread.length === 0 || stopped()) break;
      await Promise.race([sleep(wait), aborted]);
      unread = await readAll(unread);
    }

    const captured = netuids.length - unread.length;
    const wrote = `${captured} of ${netuids.length} subnet(s) written for ${snapshotDate}`;
    const summary = {
      captured,
      listed: netuids.length,
      snapshot_date: snapshotDate,
    };
    if (unread.length > 0 && (stopped() || captured < floor)) {
      const reason = stopped() ? "stopped" : "partial_coverage";
      await record(
        "stale",
        `${reason}: ${wrote}; the next hourly tick reads the rest${failure}`,
      );
      return { ok: false, reason, ...summary };
    }
    await record("ok", `${wrote}${failure}`);
    return { ok: true, ...summary };
  } catch (error) {
    const detail = messageOf(error);
    await record("stale", `pass failed: ${detail}`);
    return { ok: false, reason: "pass_failed", detail };
  }
}

/** The read surface both loaders use: the owned `query()` verb. */
export interface InsiderDailyDb {
  query?<T>(text: string, values?: unknown[]): Promise<T[]>;
}

const READ_COLUMNS =
  "netuid, snapshot_date, observed_block, subnet_age_days, signals, captured_at";

/** One subnet's days in the window, oldest first; null when unreadable. */
export async function loadInsiderScoreHistory(
  db: InsiderDailyDb | null | undefined,
  netuid: number,
  {
    window = "90d",
    nowMs = Date.now(),
  }: { window?: string; nowMs?: number } = {},
): Promise<Row[] | null> {
  const days = INSIDER_SCORE_HISTORY_WINDOW_DAYS[window];
  if (days === undefined || !db?.query) return null;
  const since = new Date(nowMs - days * 86_400_000).toISOString().slice(0, 10);
  try {
    return await db.query<Row>(
      `SELECT ${READ_COLUMNS} FROM ${SUBNET_INSIDER_DAILY_TABLE}` +
        " WHERE netuid = ? AND snapshot_date >= ?" +
        " ORDER BY snapshot_date ASC",
      [netuid, since],
    );
  } catch {
    return null;
  }
}

/** The newest whole day: of the days within a week of the newest one, the
 * latest holding INSIDER_DAILY_WHOLE_PERCENT of the most rows any of those
 * before it held. The oldest of them has none before it, so a table's first
 * day is served as it stands. */
const WHOLE_DAY_SQL =
  "SELECT d.snapshot_date FROM (SELECT snapshot_date, count(*) AS held, " +
  "max(count(*)) OVER (ORDER BY snapshot_date ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before " +
  `FROM ${SUBNET_INSIDER_DAILY_TABLE} WHERE snapshot_date >= ` +
  `(SELECT to_char(max(snapshot_date)::date - 7, 'YYYY-MM-DD') FROM ${SUBNET_INSIDER_DAILY_TABLE}) ` +
  "GROUP BY snapshot_date) d " +
  `WHERE d.held * 100 >= COALESCE(d.before, 0) * ${INSIDER_DAILY_WHOLE_PERCENT} ` +
  "ORDER BY d.snapshot_date DESC LIMIT 1";

/** Every subnet's row on the newest whole day; null when unreadable. */
export async function loadInsiderScoresLatest(
  db: InsiderDailyDb | null | undefined,
): Promise<Row[] | null> {
  if (!db?.query) return null;
  try {
    return await db.query<Row>(
      `SELECT ${READ_COLUMNS} FROM ${SUBNET_INSIDER_DAILY_TABLE}` +
        ` WHERE snapshot_date = (${WHOLE_DAY_SQL})` +
        " ORDER BY netuid ASC",
    );
  } catch {
    return null;
  }
}

const GROUPS = new Set<string>([
  "control",
  "self-dealing",
  "exit",
  "levers",
  "ownership",
]);

/** A stored signals cell, as jsonb arrives parsed or as text. */
function storedSignals(cell: unknown): StoredSignal[] {
  let parsed: unknown = cell;
  if (typeof cell === "string") {
    try {
      parsed = JSON.parse(cell);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry: unknown) => {
    const signal = (entry ?? {}) as Row;
    if (typeof signal.id !== "string" || !GROUPS.has(String(signal.group)))
      return [];
    const value = signal.value;
    return [
      {
        id: signal.id,
        group: signal.group as StoredSignal["group"],
        value:
          typeof value === "number" && Number.isFinite(value) ? value : null,
      },
    ];
  });
}

function intOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isInteger(n) ? n : null;
}

function isoOrNull(value: unknown): string | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

/** One stored day, replayed under the current method. */
function replay(row: Row) {
  const signals = storedSignals(row.signals);
  const age = intOrNull(row.subnet_age_days);
  const scored = scoreInsiderSignals(signals, age);
  return {
    observed_block: intOrNull(row.observed_block) ?? 0,
    captured_at: isoOrNull(row.captured_at),
    subnet_age_days: age,
    young: scored.young,
    score: scored.score,
    band: scored.band,
    coverage: scored.coverage,
    notices: scored.notices,
    values: Object.fromEntries(signals.map((s) => [s.id, s.value])),
  };
}

/** The series. Pure: the same rows give the same payload. */
export function buildInsiderScoreHistory(
  rows: Row[] | null | undefined,
  netuid: number,
  { window }: { window?: string } = {},
): SubnetInsiderScoreHistoryArtifact {
  let previousBlock: number | null = null;
  let distinct = 0;
  const points = (Array.isArray(rows) ? rows : []).flatMap((row) => {
    const day =
      typeof row.snapshot_date === "string" ? row.snapshot_date : null;
    if (day === null) return [];
    const point = replay(row);
    const repeats = previousBlock === point.observed_block;
    if (!repeats) distinct += 1;
    previousBlock = point.observed_block;
    return [{ day, repeats_previous_observation: repeats, ...point }];
  });
  const { captured_from, window_truncated } = dailyHistoryWindowCoverage(
    points.map((point) => ({ snapshot_date: point.day })),
    window,
    { windows: INSIDER_SCORE_HISTORY_WINDOW_DAYS },
  );
  return {
    schema_version: 1,
    netuid,
    method: INSIDER_SCORE_METHOD,
    window: window ?? null,
    point_count: points.length,
    distinct_observations: distinct,
    captured_from,
    window_truncated,
    oldest_day: points[0]?.day ?? null,
    newest_day: points.at(-1)?.day ?? null,
    points,
  };
}

/** The decline for a read that could not be made. */
export function declineInsiderScoreHistory(
  netuid: number,
  { window }: { window?: string } = {},
): SubnetInsiderScoreHistoryArtifact {
  return {
    schema_version: 1,
    netuid,
    method: INSIDER_SCORE_METHOD,
    window: window ?? null,
    degraded: { reason: "unavailable" },
    point_count: null,
    distinct_observations: null,
    oldest_day: null,
    newest_day: null,
    captured_from: null,
    window_truncated: null,
    points: [],
  };
}

/** Every subnet on the newest day, the highest score first and the withheld
 * last; rank counts the scored only. Pure. A null `rows` is the decline. */
export function buildChainInsiderScores(
  rows: Row[] | null | undefined,
): ChainInsiderScoresArtifact {
  const entries = (Array.isArray(rows) ? rows : [])
    .map((row) => ({ netuid: intOrNull(row.netuid), row }))
    .filter((e): e is { netuid: number; row: Row } => e.netuid !== null)
    .map(({ netuid, row }) => {
      const point = replay(row);
      return {
        netuid,
        observed_block: point.observed_block,
        subnet_age_days: point.subnet_age_days,
        young: point.young,
        score: point.score,
        band: point.band,
        coverage: point.coverage,
        notices: point.notices,
      };
    })
    .sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.netuid - b.netuid);
  let scored = 0;
  const subnets = entries.map((entry) => ({
    rank: entry.score === null ? null : ++scored,
    ...entry,
  }));
  const first = Array.isArray(rows) ? rows[0] : undefined;
  return {
    schema_version: 1,
    method: INSIDER_SCORE_METHOD,
    ...(rows === null || rows === undefined
      ? { degraded: { reason: "unavailable" as const } }
      : {}),
    day: typeof first?.snapshot_date === "string" ? first.snapshot_date : null,
    captured_at: first ? isoOrNull(first.captured_at) : null,
    subnet_count: rows ? subnets.length : null,
    scored_count: rows ? scored : null,
    subnets,
  };
}
