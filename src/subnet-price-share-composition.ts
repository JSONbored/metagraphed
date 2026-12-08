// #11550: estimated composition of the observed price set, never certified
// runtime eligibility or final emissions. No history is synthesized on read.
import {
  PRICE_SHARE_COMPOSITION_DAYS,
  PRICE_SHARE_COMPOSITION_SERIES,
  PRICE_SHARE_COMPOSITION_ROWS,
} from "./route-limits.ts";
import type { SubnetPriceShareCompositionArtifact } from "../schemas-src/routes/subnet-price-share-composition.ts";
import type { OptionalRowQuerier } from "./read-store.ts";
import { isIsoDay } from "./iso-date-window.ts";

type Row = Record<string, unknown>;

const UNIT = 1_000_000;
const DAY_MS = 86_400_000;
// The daily snapshot's typed tables, read directly rather than through the
// app.subnet_snapshots view (migration 0087), whose ISO text date no index
// can range over: the date bounds reach subnet_registry_days' (day, netuid)
// index, which also serves the order, and pool_days' own day index. The
// columns are derived exactly as the view derives them, so each row is the
// view's row, plus one column naming the pool row's own pass when a block
// sample wrote it (migration 0080's rollup): "<block>@<observed ms>", null
// for the snapshot pass. One nullable text keeps the bounded read inside its
// payload ceiling, and a sampled row missing either half still reads as a
// sampled pass that is refused, never as a snapshot one. No aggregation,
// OFFSET or per-netuid fanout.
export const PRICE_SHARE_COMPOSITION_SQL =
  `SELECT r.netuid::bigint AS netuid,` +
  ` to_char(r.day, 'YYYY-MM-DD') AS snapshot_date,` +
  ` round(extract(epoch FROM r.captured_at) * 1000)::bigint AS captured_at,` +
  ` p.emission_share,` +
  ` CASE WHEN p.sampled THEN coalesce(p.block_number::text, '') || '@' ||` +
  ` coalesce(round(extract(epoch FROM p.observed_at) * 1000)::bigint::text, '')` +
  ` END AS pool_pass` +
  ` FROM app.subnet_registry_days r` +
  ` LEFT JOIN market.pool_days p ON p.netuid = r.netuid AND p.day = r.day` +
  ` AND p.day >= ?::date AND p.day < ?::date` +
  ` WHERE r.day >= ?::date AND r.day < ?::date` +
  ` ORDER BY r.day DESC, r.netuid DESC LIMIT ?`;

/** One bounded read, including one sentinel to detect a truncated raw date. */
export async function loadSubnetPriceShareComposition(
  db: OptionalRowQuerier | null | undefined,
  { nowMs = Date.now() }: { nowMs?: number } = {},
): Promise<Row[] | null> {
  if (!db?.query) return null;
  const today = Date.parse(new Date(nowMs).toISOString().slice(0, 10));
  try {
    const from = new Date(today - PRICE_SHARE_COMPOSITION_DAYS * DAY_MS)
      .toISOString()
      .slice(0, 10);
    const to = new Date(today).toISOString().slice(0, 10);
    return await db.query<Row>(PRICE_SHARE_COMPOSITION_SQL, [
      from,
      to,
      from,
      to,
      PRICE_SHARE_COMPOSITION_ROWS + 1,
    ]);
  } catch (error) {
    // The route still answers "unavailable", but a failing read is named in
    // the log rather than indistinguishable from an empty window (#13734).
    console.warn(
      JSON.stringify({
        event: "price-share-composition-read-failed",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return null;
  }
}

function inUnitRange(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

/** The snapshot writer rounds to six decimals. Accept only its grid. */
function shareUnits(value: unknown): number | null {
  if (!inUnitRange(value)) return null;
  const rounded = Math.round(value * UNIT);
  return value === rounded / UNIT ? rounded : null;
}

/** A block sample's share is one moving price over its block's sum, exact
 * to the double (src/pg-market.ts POOL_DAY_ROLLUP), so it is never on the
 * snapshot's grid. It is rounded here to the same micro-unit, which keeps
 * the normalization bound below: half a micro-unit a share. */
function sampledUnits(value: unknown): number | null {
  return inUnitRange(value) ? Math.round(value * UNIT) : null;
}

const validTime = (value: unknown, nowMs: number): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= nowMs;

const POOL_PASS = /^(0|[1-9][0-9]*)@([1-9][0-9]*)$/;

/** The pass that wrote a priced row: a block sample's block, or the
 * snapshot pass's capture time. Null when the row names neither validly. */
function rowPass(
  row: Row,
  nowMs: number,
): { key: string; at: number; units: number } | null {
  if (row.pool_pass != null) {
    const match =
      typeof row.pool_pass === "string" ? POOL_PASS.exec(row.pool_pass) : null;
    const units = sampledUnits(row.emission_share);
    const block = match ? Number(match[1]) : NaN;
    const at = match ? Number(match[2]) : NaN;
    if (units === null || !Number.isSafeInteger(block) || !validTime(at, nowMs))
      return null;
    // One block's samples are written under one observation time
    // (src/pg-market.ts), so both name the pass.
    return { key: `block:${block}@${at}`, at, units };
  }
  const units = shareUnits(row.emission_share);
  if (units === null || !validTime(row.captured_at, nowMs)) return null;
  return {
    key: `snapshot:${row.captured_at}`,
    at: row.captured_at,
    units,
  };
}

interface Day {
  day: string;
  captured_at: number;
  shares: Map<number, number>;
}

function eligibleDay(day: string, rows: Row[], nowMs: number): Day | null {
  const seen = new Set<number>();
  const shares = new Map<number, number>();
  let pass: string | null = null;
  let captured: number | null = null;
  let total = 0;
  for (const row of rows) {
    const netuid = row.netuid;
    if (
      typeof netuid !== "number" ||
      !Number.isInteger(netuid) ||
      netuid < 0 ||
      netuid > 65535 ||
      seen.has(netuid)
    )
      return null;
    seen.add(netuid);
    // An unpriced row is outside the observed numeric set. It cannot enter
    // the cohort or supply a zero for a selected netuid on another day.
    if (row.emission_share === null) continue;
    // Every priced row of a day comes from one pass: one block sample, or
    // one snapshot capture. A day mixing passes is not one observed set.
    const read = rowPass(row, nowMs);
    if (read === null || (pass !== null && pass !== read.key)) return null;
    pass = read.key;
    captured = read.at;
    shares.set(netuid, read.units);
    total += read.units;
  }
  // Each independently rounded six-decimal share contributes at most half
  // a micro-unit of error. This detects partial normalization, not missing
  // zero-price rows or a source pass's identity/completeness.
  if (captured === null || Math.abs(total - UNIT) * 2 > shares.size)
    return null;
  return { day, captured_at: captured, shares };
}

export function buildSubnetPriceShareComposition(
  rows: Row[] | null,
  { nowMs = Date.now() }: { nowMs?: number } = {},
): SubnetPriceShareCompositionArtifact {
  const result: SubnetPriceShareCompositionArtifact = {
    schema_version: 1,
    quality: "estimated_observed_price_set",
    window_days: PRICE_SHARE_COMPOSITION_DAYS,
    cohort_limit: PRICE_SHARE_COMPOSITION_SERIES,
    row_limit: PRICE_SHARE_COMPOSITION_ROWS,
    other_label: "Other artifact-normalized price share",
    series: [],
    point_count: rows === null ? null : 0,
    oldest_day: null,
    newest_day: null,
    points: [],
  };
  if (rows === null) {
    result.degraded = { reason: "unavailable" };
    return result;
  }
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const firstDay = new Date(
    Date.parse(today) - PRICE_SHARE_COMPOSITION_DAYS * DAY_MS,
  )
    .toISOString()
    .slice(0, 10);
  const bounded = rows.slice(0, PRICE_SHARE_COMPOSITION_ROWS);
  const boundary =
    rows.length > PRICE_SHARE_COMPOSITION_ROWS &&
    bounded[bounded.length - 1].snapshot_date ===
      rows[PRICE_SHARE_COMPOSITION_ROWS].snapshot_date
      ? rows[PRICE_SHARE_COMPOSITION_ROWS].snapshot_date
      : null;
  const grouped = new Map<string, Row[]>();
  for (const row of bounded) {
    const day = row.snapshot_date;
    if (
      typeof day !== "string" ||
      !isIsoDay(day) ||
      !Number.isFinite(Date.parse(day)) ||
      new Date(day).toISOString().slice(0, 10) !== day ||
      day < firstDay ||
      day >= today ||
      day === boundary
    )
      continue;
    const group = grouped.get(day) ?? [];
    group.push(row);
    grouped.set(day, group);
  }
  const days: Day[] = [];
  for (const day of [...grouped.keys()].sort().reverse()) {
    const eligible = eligibleDay(day, grouped.get(day)!, nowMs);
    if (eligible !== null) days.push(eligible);
  }
  if (days.length === 0) return result;
  // Eligibility above describes the raw observed set. The fixed selected
  // total is checked separately below; rounding can make its date unrenderable
  // without changing which newest eligible date owns the cohort.
  const cohort = [...days[0].shares.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, PRICE_SHARE_COMPOSITION_SERIES)
    .map(([netuid]) => netuid);
  result.series = cohort.map((netuid) => ({ netuid }));
  for (const day of days.reverse()) {
    if (!cohort.every((netuid) => day.shares.has(netuid))) continue;
    const units = cohort.map((netuid) => day.shares.get(netuid)!);
    const total = units.reduce((sum, value) => sum + value, 0);
    if (total > UNIT) continue;
    result.points.push({
      day: day.day,
      captured_at: new Date(day.captured_at).toISOString(),
      shares: units.map((value) => value / UNIT),
      other_share: (UNIT - total) / UNIT,
    });
  }
  result.point_count = result.points.length;
  result.oldest_day = result.points[0]?.day ?? null;
  result.newest_day = result.points.at(-1)?.day ?? null;
  return result;
}
