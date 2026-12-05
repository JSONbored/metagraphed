import { isIsoDay } from "./iso-date-window.ts";
/**
 * Derived alpha-price %-change windows for subnet economics listings (#7227).
 *
 * Source series is the same daily `subnet_snapshots.alpha_price_tao` history
 * `/api/v1/subnets/{netuid}/trajectory` already reads. Windows that lack a
 * prior finite price resolve to `null` (schema-stable) — never an error.
 *
 * `alpha_price_change_1h` cannot come from this daily series, so it comes
 * from market.pool_samples, the same SubnetMovingPrice read every fifteen
 * minutes: the newest sample against the newest one at least an hour before it
 * (ALPHA_PRICE_HOUR_SQL). It is the same price as the three daily windows, so
 * a reader comparing 1h against 1d compares one quantity. OHLC (built from
 * stake add/remove events, a traded price) is deliberately not used: it
 * answers a different question from its siblings.
 */

export const ALPHA_PRICE_CHANGE_WINDOWS: Record<string, number | null> =
  Object.freeze({
    // Null = not answerable from a daily series: the hour comes from the
    // fifteen-minute pool samples instead (ALPHA_PRICE_HOUR_SQL).
    "1h": null,
    "1d": 1,
    "7d": 7,
    // Match trajectory's 30d window naming (1m ≈ calendar month).
    "1m": 30,
  });

/**
 * The live refresh's price history: market.pool_days, read directly.
 *
 * app.subnet_snapshots (migration 0087) is a view FROM app.subnet_registry_days,
 * so it holds a day only where the registry measured the subnet; on the fleet
 * those days begin 2026-11-27, while pool_days reaches back as far as the
 * market-history walk's hourly samples (migration 0080). Read through the
 * view, the 7d and 1m windows found no prior point and every subnet served
 * them null. The columns are the view's own derivations, plus the day's
 * sample time as `captured_at` (#9449: windows are measured in elapsed time).
 * One bound: the cutoff day, a YYYY-MM-DD literal.
 */
export const ALPHA_PRICE_DAYS_SQL =
  "SELECT netuid::bigint AS netuid, to_char(day, 'YYYY-MM-DD') AS snapshot_date," +
  " alpha_price AS alpha_price_tao," +
  " round(extract(epoch FROM observed_at) * 1000)::bigint AS captured_at" +
  " FROM market.pool_days WHERE day >= ?::date ORDER BY netuid ASC, day ASC";

/**
 * The hour window's two prices per subnet, from market.pool_samples.
 *
 * `latest` is the subnet's newest sample within the last 900 blocks (three
 * hours) of the newest sampled block; `prior` its newest sample at least an
 * hour before that one and at most 600 blocks (two hours) older, so a subnet
 * whose samples stopped, or skipped the hour, answers null rather than a
 * window it did not measure. Both are SubnetMovingPrice (I96F32, TAO per
 * alpha). Every read is the block index or the (netuid, block_number) key.
 */
export const ALPHA_PRICE_HOUR_SQL =
  "WITH head AS (SELECT max(block_number) AS b FROM market.pool_samples)," +
  " latest AS (SELECT DISTINCT ON (s.netuid) s.netuid, s.block_number, s.observed_at, s.moving_price" +
  " FROM market.pool_samples s, head WHERE s.block_number > head.b - 900 AND s.moving_price >= 0" +
  " ORDER BY s.netuid, s.block_number DESC)" +
  " SELECT l.netuid::bigint AS netuid, l.moving_price::float8 AS latest_price, p.moving_price::float8 AS prior_price" +
  " FROM latest l LEFT JOIN LATERAL (SELECT q.moving_price FROM market.pool_samples q" +
  " WHERE q.netuid = l.netuid AND q.block_number BETWEEN l.block_number - 600 AND l.block_number - 1" +
  " AND q.observed_at <= l.observed_at - interval '1 hour' AND q.moving_price >= 0" +
  " ORDER BY q.block_number DESC LIMIT 1) p ON true ORDER BY l.netuid";

/** One subnet's hour window: its newest moving price and the one an hour before. */
export interface AlphaPriceHour {
  latest: number;
  prior: number;
}

/** Index ALPHA_PRICE_HOUR_SQL's rows by netuid; a row missing either price is dropped. */
export function indexAlphaPriceHourByNetuid(
  rows: Array<Record<string, unknown>> | null | undefined,
): Map<number, AlphaPriceHour> {
  const map = new Map<number, AlphaPriceHour>();
  for (const row of Array.isArray(rows) ? rows : []) {
    const netuid = Number(row?.netuid);
    const latest = toFiniteOrNull(row?.latest_price);
    const prior = toFiniteOrNull(row?.prior_price);
    if (!Number.isInteger(netuid) || netuid < 0) continue;
    if (latest == null || prior == null) continue;
    map.set(netuid, { latest, prior });
  }
  return map;
}

/** Signed percentage change start→end, rounded to 2dp. Null when undefined. */
export function pctChange(start: number, end: number): number | null {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === 0) {
    return null;
  }
  return Math.round(((end - start) / start) * 100 * 100) / 100;
}

function toFiniteOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export interface AlphaPricePoint {
  date: string;
  alpha_price_tao: number | null;
  /**
   * When this row was actually written, epoch ms. Null for rows that predate
   * the column or arrive from a caller that does not carry it.
   *
   * #9449: this is what makes a window mean what it says. A snapshot row is
   * UPSERTED throughout its own day (the health prober rewrites today's row
   * every run), so a row's date identifies which day it belongs to and says
   * nothing about how far apart two rows were measured. Live data on
   * 2026-08-05: the 08-05 row was captured 00:00:08 and the 08-04 row
   * 23:00:08 -- one hour apart, treated as a day.
   */
  captured_at: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function toEpochMsOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * When a point was measured, for window arithmetic.
 *
 * Falls back to the END of its calendar day when the row carries no
 * `captured_at`. That is the right default rather than midnight: the live
 * writer's last successful upsert for a day lands late in it (~23:00 in
 * production), so end-of-day is what an untimestamped historical row actually
 * represents. Using midnight would systematically overstate every gap by
 * nearly a day.
 */
function effectiveAt(point: AlphaPricePoint): number {
  if (point.captured_at != null) return point.captured_at;
  const [y, m, d] = point.date.split("-").map(Number);
  return Date.UTC(y, m - 1, d) + DAY_MS - 1;
}

/**
 * Normalize snapshot rows into ascending `{ date, alpha_price_tao }` points.
 * Accepts trajectory-shaped rows (`snapshot_date`) or already-normalized points.
 */
export function normalizeAlphaPricePoints(
  rows: Array<Record<string, unknown>> | null | undefined,
): AlphaPricePoint[] {
  const points: AlphaPricePoint[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== "object") continue;
    const date = row.date ?? row.snapshot_date;
    if (date == null || date === "") continue;
    const day = String(date).slice(0, 10);
    // Reject non-calendar prefixes so effectiveAt never sees partial dates.
    if (!isIsoDay(day)) continue;
    points.push({
      date: day,
      alpha_price_tao: toFiniteOrNull(row.alpha_price_tao),
      captured_at: toEpochMsOrNull(row.captured_at),
    });
  }
  points.sort((a, b) => a.date.localeCompare(b.date));
  return points;
}

/**
 * The newest point measured at least `days` before `latest`, by actual
 * elapsed time.
 *
 * #9449: this replaced a calendar-date lookup (`latest.date - days`, then the
 * newest row on or before that date), which was wrong in a way that produced
 * a CONFIDENT WRONG ANSWER rather than a missing one. Snapshot rows are
 * upserted through their own day, so the row dated "yesterday" holds
 * yesterday's LAST measurement (~23:00) while the row dated "today" holds
 * one taken minutes ago. Just after midnight UTC those two rows are an hour
 * apart, and since the economics source they both read refreshes only every
 * ~3h, they carried a byte-identical price -- so `alpha_price_change_1d`
 * reported exactly 0 for ALL 129 subnets, every day, for the first hours of
 * each UTC day. Not null, not absent: 0, which a consumer plots as "flat".
 *
 * Selecting by elapsed time makes the window mean what its name says
 * regardless of when in the day either row happened to land.
 */
function priorPointAtLeast(
  points: AlphaPricePoint[],
  latest: AlphaPricePoint,
  days: number,
): AlphaPricePoint | null {
  const cutoff = effectiveAt(latest) - days * DAY_MS;
  let chosen: AlphaPricePoint | null = null;
  // Ascending by date, and effectiveAt is monotonic with it for the daily
  // series this reads, so the last point at or before the cutoff is the
  // newest one -- same walk the date version did, on a real clock.
  for (const point of points) {
    if (effectiveAt(point) > cutoff) break;
    if (point.alpha_price_tao != null) chosen = point;
  }
  return chosen;
}

function changeOver(
  points: AlphaPricePoint[],
  latest: AlphaPricePoint | null,
  days: number | null | undefined,
): number | null {
  if (days == null || !latest || latest.alpha_price_tao == null) return null;
  const prior = priorPointAtLeast(points, latest, days);
  // Null, never 0, when history does not reach back far enough: "we cannot
  // measure this window" and "the price did not move" are different
  // statements, and only one of them is safe to plot.
  if (!prior || prior.alpha_price_tao == null) return null;
  return pctChange(prior.alpha_price_tao, latest.alpha_price_tao);
}

export interface AlphaPriceChanges {
  alpha_price_change_1h: number | null;
  alpha_price_change_1d: number | null;
  alpha_price_change_7d: number | null;
  alpha_price_change_1m: number | null;
}

/**
 * Compute the four schema fields from a daily alpha-price series and, for the
 * hour, the subnet's pool-sample window. Always returns all keys; missing
 * history → null.
 */
export function computeAlphaPriceChanges(
  rows: Array<Record<string, unknown>> | null | undefined,
  hour: AlphaPriceHour | null | undefined = null,
): AlphaPriceChanges {
  const points = normalizeAlphaPricePoints(rows);
  let latest: AlphaPricePoint | null = null;
  for (let i = points.length - 1; i >= 0; i -= 1) {
    if (points[i].alpha_price_tao != null) {
      latest = points[i];
      break;
    }
  }
  return {
    alpha_price_change_1h: hour ? pctChange(hour.prior, hour.latest) : null,
    alpha_price_change_1d: changeOver(
      points,
      latest,
      ALPHA_PRICE_CHANGE_WINDOWS["1d"],
    ),
    alpha_price_change_7d: changeOver(
      points,
      latest,
      ALPHA_PRICE_CHANGE_WINDOWS["7d"],
    ),
    alpha_price_change_1m: changeOver(
      points,
      latest,
      ALPHA_PRICE_CHANGE_WINDOWS["1m"],
    ),
  };
}

/**
 * Index snapshot rows by netuid for batch attach into economics listings.
 */
export function indexAlphaPriceHistoryByNetuid(
  rows: Array<Record<string, unknown>> | null | undefined,
): Map<
  number,
  Array<{
    snapshot_date: string;
    alpha_price_tao: unknown;
    captured_at: unknown;
  }>
> {
  const map = new Map<
    number,
    Array<{
      snapshot_date: string;
      alpha_price_tao: unknown;
      captured_at: unknown;
    }>
  >();
  for (const row of Array.isArray(rows) ? rows : []) {
    const netuid = Number(row?.netuid);
    if (!Number.isInteger(netuid) || netuid < 0) continue;
    const date = row.snapshot_date ?? row.date;
    if (date == null || date === "") continue;
    const list = map.get(netuid) ?? [];
    list.push({
      snapshot_date: String(date).slice(0, 10),
      alpha_price_tao: row.alpha_price_tao,
      // Carried through, or the window arithmetic downstream falls back to
      // end-of-day for every row and the fix stops working at this seam.
      captured_at: row.captured_at ?? null,
    });
    map.set(netuid, list);
  }
  return map;
}

/** Attach the four change fields onto one economics row (always present keys). */
export function withAlphaPriceChanges(
  economicsRow: Record<string, unknown> | null | undefined,
  historyRows: Array<Record<string, unknown>> | null | undefined,
  hour: AlphaPriceHour | null | undefined = null,
): Record<string, unknown> {
  const changes = computeAlphaPriceChanges(historyRows, hour);
  return { ...(economicsRow || {}), ...changes };
}
