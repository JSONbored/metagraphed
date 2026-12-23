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
// -- reduced to each signal's id, group and value. Subnets are read a few at
// a time so a daily pass does not take the pool from the serving reads.
//
// ## Why the writes are guarded rather than trusted
//
// A pass that reads only part of the network is not a quiet day. Below
// INSIDER_DAILY_COVERAGE_FLOOR subnets nothing is written and the lane's
// verdict says why, and the upsert only replaces a day's row from a block at
// least as new as the one stored.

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

/** The fewest subnets a pass must read before it writes. Mainnet has run
 * 128-129 subnets; a pass under 100 read part of the network. */
export const INSIDER_DAILY_COVERAGE_FLOOR = 100;

/** Subnets read at once: one. Each read is the live route's, and one read
 * runs several statements in parallel (the owner links, the inputs, then the
 * levers). Three at once, beside the deregistration lane on the same tick,
 * held every one of the process pool's 16 slots: on 2026-12-07 at 05:17Z the
 * refusal named this cron as the holder of all 16 (`pg-admission-refused`,
 * `holders: {"cron api 17 5 * * *": 16}`), and 132 of 134 reads were refused.
 * A read takes under a second, so one at a time finishes the pass in about
 * two minutes and leaves the pool to everything else. */
export const INSIDER_DAILY_READ_CONCURRENCY = 1;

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
  /** The pauses before each re-read; INSIDER_DAILY_RETRY_WAITS_MS by default. */
  retryWaitsMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

/** Each item through `fn`, at most `limit` at once, in input order. */
async function boundedMap<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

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

  const record = async (verdict: "ok" | "stale", detail: string) => {
    await recordLaneVerdict(laneHealthStore(env, deps.laneHealthDb), {
      lane: SUBNET_INSIDER_DAILY_LANE,
      verdict,
      age_ms: null,
      detail,
      checked_at: capturedAt,
    });
  };

  const sql =
    deps.sql ??
    selectedNativeWriteRunner(env, SUBNET_INSIDER_DAILY_LANE) ??
    null;
  if (!sql?.unsafe) {
    await record("stale", "no store bound");
    return { ok: false, reason: "no_store_bound" };
  }

  try {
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
    const read =
      deps.read ?? ((netuid: number) => loadSubnetInsiderSignals(env, netuid));
    const readRow = async (netuid: number) => {
      const subnet = await read(netuid);
      return subnet
        ? insiderDailyRow(netuid, subnet, snapshotDate, capturedAt)
        : null;
    };
    const reads = await boundedMap(
      netuids,
      INSIDER_DAILY_READ_CONCURRENCY,
      readRow,
    );
    const sleep = deps.sleep ?? pause;
    for (const wait of deps.retryWaitsMs ?? INSIDER_DAILY_RETRY_WAITS_MS) {
      const unread = reads.flatMap((row, index) =>
        row === null ? [index] : [],
      );
      if (unread.length === 0) break;
      await sleep(wait);
      const again = await boundedMap(
        unread.map((index) => netuids[index]!),
        INSIDER_DAILY_READ_CONCURRENCY,
        readRow,
      );
      unread.forEach((index, at) => {
        reads[index] = again[at]!;
      });
    }
    const rows = reads.filter((row): row is InsiderDailyRow => row !== null);
    if (rows.length < floor) {
      await record(
        "stale",
        `partial: ${rows.length} of ${netuids.length} subnet(s) read, under the ${floor} floor -- nothing written`,
      );
      return {
        ok: false,
        reason: "partial_coverage",
        captured: rows.length,
        listed: netuids.length,
      };
    }
    await sql.unsafe(
      insiderDailyUpsertSql(rows.length),
      insiderDailyBinds(rows),
    );
    await record(
      "ok",
      `captured ${rows.length} of ${netuids.length} subnet(s) for ${snapshotDate}`,
    );
    return {
      ok: true,
      captured: rows.length,
      listed: netuids.length,
      snapshot_date: snapshotDate,
    };
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    await record("stale", `pass failed: ${reason}`);
    return { ok: false, reason: "pass_failed", detail: reason };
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

/** Every subnet's row on the newest day written; null when unreadable. */
export async function loadInsiderScoresLatest(
  db: InsiderDailyDb | null | undefined,
): Promise<Row[] | null> {
  if (!db?.query) return null;
  try {
    return await db.query<Row>(
      `SELECT ${READ_COLUMNS} FROM ${SUBNET_INSIDER_DAILY_TABLE}` +
        ` WHERE snapshot_date = (SELECT max(snapshot_date) FROM ${SUBNET_INSIDER_DAILY_TABLE})` +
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
