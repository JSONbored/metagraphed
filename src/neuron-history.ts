// Per-UID daily metagraph HISTORY (block-explorer Tier-1, epic #1345 / depth #1302).
//
// The rollup snapshots the live `neurons` table into the dated `neuron_daily`
// table once a day (its own cron); the read builders reuse the live formatters
// (metagraph-neurons.ts) so a historical row is byte-identical in shape to a live
// one. Pure + injectable for tests — the Worker handlers run the store query and call
// these.
import { formatNeuron } from "./metagraph-neurons.ts";

type Row = Record<string, unknown>;

// History windows. Deliberately NOT the analytics family (which only
// understands 7d/30d); `all` → no lower bound. Declared in src/route-limits.ts
// with the other per-route bounds, because the published enum is derived from
// these same keys (#10218); re-exported here so the existing import sites keep
// working.
export { DEFAULT_HISTORY_WINDOW, HISTORY_WINDOW_DAYS } from "./route-limits.ts";
import { HISTORY_WINDOW_DAYS, DEFAULT_HISTORY_WINDOW } from "./route-limits.ts";
import { RAO_PER_TAO, round9 } from "./lib/rao.ts";
import { roundDpOrNull, roundDp } from "./lib/stats.ts";
import { isIsoDay } from "./iso-date-window.ts";
// Bounds any single time-series response (1y = 365 daily points < this cap).
export const MAX_HISTORY_POINTS = 400;

/**
 * What the response ACTUALLY covered, beside what was asked for.
 *
 * WHY THIS IS NOT COSMETIC (#10788). `window` echoes the request -- ask for
 * `1y` and the payload says `1y` -- while `point_count` says how many days came
 * back. Nothing said which days, so a consumer asking for a year and receiving
 * 33 points could not tell "that is all that happened on chain" from "that is
 * all we hold". Those are different answers and only one of them is a reason to
 * go looking elsewhere.
 *
 * The repo already made this call once, in the opposite direction, and the
 * reasoning is quoted in src/contracts.ts for /health/failure-reasons: depth is
 * counted from the ROWS rather than the requested window, "so a day the prober
 * did not run is absent rather than reported as a day of perfect health". The
 * history routes were the family that never got it.
 *
 * Counted from the points themselves for the same reason -- a gap in the middle
 * is invisible to `oldest`/`newest`, but `days_covered` is the count of days
 * actually present, so the two together say "33 days spanning 2026-07-10 to
 * 2026-08-11" rather than implying a dense month.
 */
export function dailyHistoryCoverage(
  points: readonly (Row | { snapshot_date: unknown })[],
): {
  oldest_day: string | null;
  newest_day: string | null;
  days_covered: number;
} {
  const days = new Set<string>();
  for (const p of points) {
    const day = p.snapshot_date;
    if (isIsoDay(day)) days.add(day);
  }
  if (days.size === 0) {
    return { oldest_day: null, newest_day: null, days_covered: 0 };
  }
  const sorted = [...days].sort();
  return {
    oldest_day: sorted[0]!,
    newest_day: sorted[sorted.length - 1]!,
    days_covered: days.size,
  };
}

/** Evidence for the returned observations. An empty or unbounded read cannot
 * establish completeness, unless the reader knows it discarded a capped day. */
export function dailyHistoryWindowCoverage(
  points: readonly (Row | { snapshot_date: unknown })[],
  window: unknown,
  {
    capped = false,
    windows = HISTORY_WINDOW_DAYS,
  }: { capped?: boolean; windows?: Record<string, number | null> } = {},
) {
  const coverage = dailyHistoryCoverage(points);
  const days = typeof window === "string" ? windows[window] : null;
  const truncated =
    typeof days === "number" && coverage.days_covered > 0
      ? coverage.days_covered < days
      : null;
  return {
    ...coverage,
    captured_from: coverage.oldest_day,
    window_truncated: capped ? true : truncated,
  };
}

export function unsupportedWindowMessage(
  value: unknown,
  windows: Record<string, unknown>,
): string {
  return `"${value}" is not a supported window. Supported: ${Object.keys(windows).join(", ")}.`;
}

export function parseHistoryWindow(
  value: unknown,
):
  | { label: string; days: number | null }
  | { error: { parameter: string; message: string } } {
  const v = typeof value === "string" && value ? value : DEFAULT_HISTORY_WINDOW;
  if (!Object.prototype.hasOwnProperty.call(HISTORY_WINDOW_DAYS, v)) {
    return {
      error: {
        parameter: "window",
        message: unsupportedWindowMessage(v, HISTORY_WINDOW_DAYS),
      },
    };
  }
  return { label: v, days: HISTORY_WINDOW_DAYS[v] };
}

function toIso(ms: unknown): string | null {
  if (ms == null) return null;
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  const date = new Date(n);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

// Coerce a non-negative integer cell, or null when missing, non-finite, or
// negative. the store can return COUNT/SUM aggregates as numeric strings, so a bare
// `r.neuron_count ?? null` would leak the string into the subnet-history
// payload (breaking the ["integer","null"] contract). Mirrors toBlockNumber in
// blocks.ts / account-events.ts.
function toNonNegativeInt(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// Per-UID time series: one point per snapshot_date (the handler queries newest
// first, bounded by MAX_HISTORY_POINTS), each a live-shaped neuron plus its date.
export function buildNeuronHistory(
  rows: Row[] | null | undefined,
  netuid: unknown,
  uid: unknown,
  { window }: { window?: unknown } = {},
): Row {
  // Drop any malformed (non-object) row so the array only holds real points and
  // the count tracks it (point_count === points.length) -- mirroring the
  // blocks/extrinsics/metagraph builders' .filter(Boolean) guard (#1793). Reading
  // formatNeuron(r) first also means a null/undefined element degrades gracefully
  // instead of throwing on `r.snapshot_date`.
  const points = (rows || [])
    .map((r): Row | null => {
      const neuron = formatNeuron(r);
      if (!neuron) return null;
      return {
        snapshot_date: r.snapshot_date,
        captured_at: toIso(r.captured_at),
        block_number: toNonNegativeInt(r.block_number),
        ...neuron,
      };
    })
    .filter((p): p is Row => p !== null);
  return {
    schema_version: 1,
    netuid,
    uid,
    window: window ?? null,
    point_count: points.length,
    ...dailyHistoryWindowCoverage(points, window),
    points,
  };
}

interface EconomicsTrendAccumulator {
  subnet_count: number;
  stake_sum_rao: bigint;
  stake_seen: boolean;
  validator_sum: number;
  validator_seen: boolean;
  miner_sum: number;
  miner_seen: boolean;
  emission_sum: number;
  emission_seen: number;
  weighted_price_num: number;
  weighted_price_den: number;
  prices: number[];
}

// Network-wide economics time series (#1307): roll the per-subnet daily
// subnet_snapshots rows up to ONE point per UTC day across all subnets. Each input
// row is {snapshot_date, total_stake_tao, alpha_price_tao, validator_count,
// miner_count, emission_share}; the handler reads them raw (not a GROUP BY) so the
// stake-weighted mean + median alpha price can be computed here. Rows arrive newest
// first; the output preserves that order. Null-safe throughout — a metric is null
// for a day only when NO subnet reported it.
export function buildEconomicsTrends(
  rows: Row[] | null | undefined,
  {
    window,
    windowDays = null,
    capped = false,
  }: { window?: unknown; windowDays?: number | null; capped?: boolean } = {},
): Row {
  const byDay = new Map<unknown, EconomicsTrendAccumulator>(); // snapshot_date -> accumulator (insertion order = newest first)
  for (const r of rows || []) {
    const day = r.snapshot_date;
    if (day == null) continue;
    let acc = byDay.get(day);
    if (!acc) {
      acc = {
        subnet_count: 0,
        stake_sum_rao: 0n,
        stake_seen: false,
        validator_sum: 0,
        validator_seen: false,
        miner_sum: 0,
        miner_seen: false,
        emission_sum: 0,
        emission_seen: 0,
        weighted_price_num: 0, // Σ(price · stake)
        weighted_price_den: 0, // Σ(stake) over rows with a price
        prices: [], // for the unweighted median
      };
      byDay.set(day, acc);
    }
    acc.subnet_count += 1;
    const stake = toFiniteOrNull(r.total_stake_tao);
    const price = toFiniteOrNull(r.alpha_price_tao);
    const validators = toFiniteOrNull(r.validator_count);
    const miners = toFiniteOrNull(r.miner_count);
    const emission = toFiniteOrNull(r.emission_share);
    if (stake != null) {
      // Exact rao-integer BigInt accumulation, not float (#2924): this is a
      // network-wide sum across every reporting subnet for the day, already
      // well past 2^53-1's exact-double ceiling (~9,007,199 TAO at rao
      // precision) -- see raoToTaoString's own header comment below.
      acc.stake_sum_rao += BigInt(Math.round(stake * 1e9));
      acc.stake_seen = true;
    }
    if (validators != null) {
      acc.validator_sum += validators;
      acc.validator_seen = true;
    }
    if (miners != null) {
      acc.miner_sum += miners;
      acc.miner_seen = true;
    }
    if (emission != null) {
      acc.emission_sum += emission;
      acc.emission_seen += 1;
    }
    if (price != null) {
      acc.prices.push(price);
      // Stake-weight the price; a positive stake is required for a weighted mean.
      if (stake != null && stake > 0) {
        acc.weighted_price_num += price * stake;
        acc.weighted_price_den += stake;
      }
    }
  }
  // A row-capped read (the loader's LIMIT was hit) cuts the oldest snapshot_date
  // mid-day, so that day only holds the subnets that happened to fall inside the
  // cap — a spuriously small "network total". Drop that partial oldest day (the
  // last entry, since byDay is newest-first), matching buildConcentrationHistory.
  const entries = [...byDay.entries()];
  if (capped) entries.pop();
  const days = entries.map(([snapshot_date, acc]) => ({
    snapshot_date,
    subnet_count: acc.subnet_count,
    total_stake_alpha: acc.stake_seen
      ? raoToTaoString(acc.stake_sum_rao)
      : null,
    alpha_price_tao_weighted:
      acc.weighted_price_den > 0
        ? round9(acc.weighted_price_num / acc.weighted_price_den)
        : null,
    alpha_price_tao_median: median(acc.prices),
    validator_count: acc.validator_seen ? acc.validator_sum : null,
    miner_count: acc.miner_seen ? acc.miner_sum : null,
    mean_emission_share:
      acc.emission_seen > 0
        ? roundDp(acc.emission_sum / acc.emission_seen, 6)
        : null,
  }));
  const { oldest_day, days_covered } = dailyHistoryCoverage(days);
  return {
    schema_version: 1,
    window: window ?? null,
    day_count: days.length,
    captured_from: oldest_day,
    window_truncated:
      capped || (windowDays !== null && days_covered < windowDays),
    days,
  };
}

// Blank cells coerce via Number("") -> 0; trim rejects "" / whitespace-only
// so a blank cell is excluded from the day's aggregate rather than read as a
// genuine 0. Mirrors toNonNegativeInt above.
function toFiniteOrNull(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Exact rao-precision decimal string, never a JS number (#2924): a network-
// wide daily total_stake_tao sum is already well past 2^53-1's exact-double
// ceiling (~9,007,199 TAO at rao precision) -- confirmed live 2026-07-14 at
// ~328M TAO, 36x over. A double can't hold this many significant digits at
// full rao precision, so both the BigInt accumulation above and this string
// formatting (instead of returning a float) are required to avoid silently
// corrupting the value. Mirrors the identical helper in
// scripts/lib/economics-artifacts.ts's buildEconomicsArtifact summary.
// No negative-sign handling: total_stake_tao is a non-negative on-chain
// quantity, so a negative sum is unreachable here -- would be untestable
// dead code.
function raoToTaoString(rao: bigint): string {
  const whole = rao / RAO_PER_TAO;
  const frac = rao % RAO_PER_TAO;
  return `${whole}.${frac.toString().padStart(9, "0")}`;
}
// Round a TAO sum, preserving null — so an unrounded D1 SUM(stake_tao)/SUM(
// emission_tao) never leaks accumulated float noise, while a null SUM (cold/
// sparse day) stays null rather than collapsing to 0.

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw =
    sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  return round9(raw);
}

// Per-subnet metric-over-time: the daily count + a couple of cheap aggregates per
// snapshot_date (newest first), for a subnet-level history sparkline without
// shipping every UID. Rows come from a GROUP BY snapshot_date query.
export function buildSubnetHistory(
  rows: Row[] | null | undefined,
  netuid: unknown,
  { window }: { window?: unknown } = {},
): Row {
  // Drop any malformed (non-object) row so the count tracks the emitted array
  // (point_count === points.length) and a null/undefined element never throws on
  // `r.snapshot_date` -- mirroring the sibling feed builders' guard (#1793).
  const points = (rows || [])
    .filter((r) => r && typeof r === "object")
    .map((r) => ({
      snapshot_date: r.snapshot_date,
      neuron_count: toNonNegativeInt(r.neuron_count),
      validator_count: toNonNegativeInt(r.validator_count),
      // Round the per-day SUM(stake_tao)/SUM(emission_tao) to stop accumulated
      // float noise from leaking, matching buildEconomicsTrends above.
      total_stake_alpha: roundDpOrNull(toFiniteOrNull(r.total_stake_tao), 6),
      total_emission_alpha: roundDpOrNull(
        toFiniteOrNull(r.total_emission_tao),
        6,
      ),
    }));
  return {
    schema_version: 1,
    netuid,
    window: window ?? null,
    point_count: points.length,
    ...dailyHistoryWindowCoverage(points, window),
    points,
  };
}
