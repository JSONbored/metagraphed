// The alarm for the neurons LIVE lane -- the one freshness surface no other
// watchdog covers. runFreshnessWatchdog reads the publish-freshness artifact,
// which tracks build/publish lanes; the neurons table in the store is fed by the
// poller Container's 15-minute tick, and when that tick stalls the routes over
// it keep serving healthy-looking 200s from an aging snapshot. The first such
// stall (2026-08-03: a zombie container instance, "running" with healthy:0)
// went three hours without a single alert. This is the alarm that makes the
// next one cost fifteen minutes, not three hours.
//
// Zero alerts is the correct steady state. A stale verdict records ONE
// exception event per tick (route watchdog:neurons-staleness), which is the
// project's alert channel; the cron summary carries the age either way so a
// healthy check is still legible.
//
// ## COVERAGE IS COUNTED IN NETUIDS HERE, NOT ROWS
//
// Measure a complete pass in distinct active IDs. A large subnet can have
// hundreds of UIDs, so a row count can hide missing small subnets. Compare
// with current subnet registrations from the independent ownership capture.
// Retained metagraph rows for a retired ID cannot replace a missing active ID.

import { laneHealthStore } from "./lane-health-store.ts";
import { laneVerdictDetail } from "./lane-verdict-detail.ts";
import { missedTicksMs, passWindowMs } from "./producer-cadence.ts";
import { recordExceptionEvent } from "./usage-telemetry.ts";
import { recordLaneVerdict, type LaneHealthDb } from "./lane-health.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";
import { selectedNeuronLiveStore } from "./neuron-live-store.ts";
import { selectedNeuronSummaryStore } from "./neuron-summary-store.ts";
import type { NeonWriteEnv } from "./neon-write.ts";

/**
 * What this module reads from its environment, and nothing else.
 *
 * Named rather than left as `Record<string, unknown>` (#11339): a Record
 * READS as loose but is not, because `Env` is an interface and TypeScript
 * never gives interfaces implicit index signatures -- so every caller
 * holding a real `Env` wrote `env as unknown as Record<string, unknown>`
 * to get past it. Listing the keys costs nothing and states the contract.
 */
type NeuronsStalenessWatchdogEnv = NeonWriteEnv & {
  NEURONS_COVERAGE_FLOOR_NETUIDS?: unknown;
  NEURONS_STALENESS_THRESHOLD_MS?: unknown;
};

/** Three missed 15-minute ticks: one restart is routine (a deploy or an
 * eviction costs one tick by design), two could be an unlucky pair, three is
 * a stall. */
export const NEURONS_STALENESS_THRESHOLD_MS = missedTicksMs("metagraph", 3);

/**
 * The threshold, plus the delay the WRITE PATH can add before a captured row
 * becomes readable (#10665).
 *
 * ## What this watchdog actually measures
 *
 * Age since the latest completed observation on the producer’s clock. The
 * row is only in the table once it has been WRITTEN. So the age is
 * producer lag plus write-visibility lag, and until 2026-08-11 the second term
 * was ~zero because every lane wrote straight through.
 *
 * Every lane writes straight through: the Durable Object write buffer that
 * once held `neurons` statements for up to ten minutes (#10758), and widened
 * this threshold by its flush interval, retired with phase 8.
 */
export function neuronsStalenessThresholdMs(
  env: NeuronsStalenessWatchdogEnv | null | undefined,
): number {
  const declared =
    Number(env?.NEURONS_STALENESS_THRESHOLD_MS) ||
    NEURONS_STALENESS_THRESHOLD_MS;
  return declared;
}

// Keep the previous absolute threshold while the independent subnet store
// has no observation. A partial metagraph must never set its own threshold.
export const NEURONS_EXPECTED_NETUIDS = 129;
export const NEURONS_COVERAGE_FLOOR_RATIO = 0.8;

/** Fallback floor of 103 netuids until current membership is available. */
export const NEURONS_COVERAGE_FLOOR_NETUIDS = Math.round(
  NEURONS_EXPECTED_NETUIDS * NEURONS_COVERAGE_FLOOR_RATIO,
);

/**
 * How far back from the newest stamp still counts as "the newest pass".
 *
 * FIVE MINUTES, a third of the producer's 15-minute tick. Bounded from both
 * ends like its siblings, but the ceiling binds much harder here because the
 * cadence is so short: anything at or over 15 minutes would merge two ticks
 * into one coverage count, letting a half-scanned pass sitting on a complete
 * one report full coverage -- exactly the bug this is closing. The floor is
 * comfortable in the other direction, since a pass arrives as a single request
 * and therefore carries a single stamp (measured: one vintage across all 30,103
 * rows).
 *
 * Re-size it against the poller's tick if that tick ever changes. The
 * subnet lifecycle lane's legacy read is its one reader now.
 */
export const NEURONS_PASS_WINDOW_MS = passWindowMs("metagraph", 1 / 3);

export type NeuronsStalenessReason = "no_rows" | "stale" | "partial" | null;

export interface NeuronsStalenessVerdict {
  stale: boolean;
  reason: NeuronsStalenessReason;
  age_ms: number | null;
  latest_captured_at: number | null;
  threshold_ms: number;
  /** Subnets the newest pass covered. The coverage signal itself. */
  covered_netuids: number;
  /** Active population, or the observed count without a membership source. */
  total_netuids: number;
  coverage_floor_netuids: number;
}

/** The rule alone, testable without a database or a clock. */
export function evaluateNeuronsStaleness(input: {
  latestCapturedAtMs: number | null;
  coveredNetuids: number;
  totalNetuids: number;
  nowMs: number;
  thresholdMs: number;
  coverageFloorNetuids: number;
}): NeuronsStalenessVerdict {
  const {
    latestCapturedAtMs,
    coveredNetuids,
    totalNetuids,
    nowMs,
    thresholdMs,
    coverageFloorNetuids,
  } = input;
  const base = {
    latest_captured_at: latestCapturedAtMs,
    threshold_ms: thresholdMs,
    covered_netuids: coveredNetuids,
    total_netuids: totalNetuids,
    coverage_floor_netuids: coverageFloorNetuids,
  };
  if (latestCapturedAtMs === null) {
    // An empty table is a stall of infinite age, not a healthy quiet one.
    return { ...base, stale: true, reason: "no_rows", age_ms: null };
  }
  const age = nowMs - latestCapturedAtMs;
  if (age > thresholdMs) {
    // Checked BEFORE coverage: if the Container has missed three ticks, the
    // coverage number describes an old pass and the headline is that it stopped.
    return { ...base, stale: true, reason: "stale", age_ms: age };
  }
  if (coveredNetuids < coverageFloorNetuids) {
    // Recent AND short -- a scan that died partway through the netuid walk,
    // leaving the subnets it never reached behind a freshly advanced MAX().
    return { ...base, stale: true, reason: "partial", age_ms: age };
  }
  return { ...base, stale: false, reason: null, age_ms: age };
}

export interface NeuronsStalenessDeps {
  /** Injectable durable sink, so a test can assert the verdict was RECORDED and
   * not merely notified — the distinction #9330/#9340 exist about. */
  laneHealthDb?: LaneHealthDb | null;
  now?: () => number;
  /** Telemetry seam for tests; defaults to the real recordExceptionEvent. */
  recordException?: typeof recordExceptionEvent;
}

/**
 * One watchdog tick. Returns a summary rather than throwing, matching the
 * watchdog family: a tick that cannot run is one missed report, not an
 * outage, and a cron that throws is a cron nobody can read the result of.
 */
export async function runNeuronsStalenessWatchdog(
  env: NeuronsStalenessWatchdogEnv | null | undefined,
  deps: NeuronsStalenessDeps = {},
): Promise<Record<string, unknown>> {
  const now = deps.now ?? Date.now;
  const record = deps.recordException ?? recordExceptionEvent;
  // Use the completion clock even while the next walk has made the
  // current rows ineligible for a complete coverage count. Older stores
  // without a separate receipt clock use their newest capture.
  const live = selectedNeuronLiveStore(env);
  const summary = selectedNeuronSummaryStore(env);
  if (!live || !summary) return { ok: false, reason: "no store bound" };

  const thresholdMs = neuronsStalenessThresholdMs(env);

  try {
    const pass = await summary.observedPass?.();
    const checkedAt = now();
    if (
      pass?.rows === null &&
      pass.capturedAt > 0 &&
      checkedAt - pass.capturedAt <= thresholdMs
    ) {
      // A fresh completion followed by a walk still landing chunks gives
      // no current membership to count. Sustained unknowns are monitored
      // by the lane alarm. An expired completion still alarms below.
      const age = checkedAt - pass.capturedAt;
      await recordLaneVerdict(laneHealthStore(env, deps.laneHealthDb), {
        lane: "neurons-staleness",
        verdict: "unknown",
        age_ms: age,
        detail: "Metagraph walk in progress. Coverage unavailable.",
        checked_at: checkedAt,
      });
      return {
        ok: true,
        alerted: false,
        reason: "in_progress",
        latest_captured_at: pass.capturedAt,
        age_ms: age,
        covered_netuids: null,
      };
    }
    const [newest, complete, membership] = await Promise.all([
      pass ? pass.capturedAt : live.newestCapture(),
      pass ? (pass.rows ?? []) : summary.completeRows(),
      selectedSubnetStateStore(env)
        ?.owners()
        .catch(() => null),
    ]);
    const active = new Set(membership?.rows.map((row) => row.netuid));
    const known = active.has(0) && active.size > 1;
    const coverageFloorNetuids =
      Number(env?.NEURONS_COVERAGE_FLOOR_NETUIDS) ||
      (known
        ? Math.round(active.size * NEURONS_COVERAGE_FLOOR_RATIO)
        : NEURONS_COVERAGE_FLOOR_NETUIDS);
    // A netuid that is not a whole number is not counted: counted, it would
    // lift a half-scanned network over the floor. `Number(null)` is 0, so the
    // cell's type is checked before it is converted.
    const covered = new Set(
      complete
        .map((row) => row.netuid)
        .filter(
          (cell) =>
            (typeof cell === "number" ||
              (typeof cell === "string" && cell.trim() !== "")) &&
            Number.isInteger(Number(cell)),
        )
        .map(Number)
        .filter((id) => !known || active.has(id)),
    ).size;
    const verdict = evaluateNeuronsStaleness({
      latestCapturedAtMs: Number.isFinite(newest) && newest > 0 ? newest : null,
      coveredNetuids: covered,
      totalNetuids: known ? active.size : covered,
      nowMs: checkedAt,
      thresholdMs,
      coverageFloorNetuids,
    });
    if (verdict.stale) {
      // A newer walk can temporarily prevent verifying membership, even
      // when the previous pass is recent. Do not infer a producer failure.
      const age =
        verdict.age_ms === null
          ? "unknown (no capture timestamp)"
          : `${(verdict.age_ms / 60_000).toFixed(1)} min old`;
      const population = known
        ? `of ${verdict.total_netuids} active networks`
        : "networks (active population unavailable)";
      const message =
        verdict.reason === "partial"
          ? `Incomplete neuron coverage. Verified ${verdict.covered_netuids} ${population} against a floor of ${verdict.coverage_floor_netuids} (capture ${age}).`
          : `Neuron capture age is ${age} (threshold ${thresholdMs / 60_000} min).`;
      await record(env, {
        error: new Error(message),
        route: "watchdog:neurons-staleness",
        errorCode: "stale_lane",
      }).catch(() => false);
    }
    // #9330/#9340: the DURABLE record, written every tick rather than only when
    // stale. PostHog stays the notification path; it is no longer the record, because
    // a dropped $exception is indistinguishable from a lane that was fine. Writing on
    // every tick is also what makes "the watchdog stopped running" visible at all.
    // Never throws -- see recordLaneVerdict.
    await recordLaneVerdict(laneHealthStore(env, deps.laneHealthDb), {
      lane: "neurons-staleness",
      verdict: verdict.stale ? "stale" : "ok",
      age_ms: verdict.age_ms,
      detail:
        pass?.rows === null
          ? "Metagraph walk in progress. No fresh completion."
          : laneVerdictDetail(verdict.reason, {
              covered: verdict.covered_netuids,
              total: verdict.total_netuids,
              floor: verdict.coverage_floor_netuids,
            }),
      checked_at: checkedAt,
    });
    // `ok` describes whether the TICK ran, not whether the lane is fresh.
    return {
      ok: true,
      alerted: verdict.stale,
      membership_known: known,
      ...verdict,
      ...(pass?.rows === null
        ? { covered_netuids: null, total_netuids: known ? active.size : null }
        : {}),
    };
  } catch (err) {
    return {
      ok: false,
      reason: "query_failed",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
