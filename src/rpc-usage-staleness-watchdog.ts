// The alarm for the RPC reverse-proxy's usage-capture lane (#9228).
//
// #9228 was a writer that stopped while the proxy kept serving: the proxy was
// healthy, /api/v1/rpc/usage answered a well-formed payload, and the requests
// it served were never captured. That is still the failure this watches for,
// and it still watches the WRITER, not the route.
//
// ## Why it no longer reads the age of the newest row
//
// It used to alarm when the newest captured row was older than two hours,
// a bound measured on Cloudflare-era traffic whose quietest hour carried 600
// requests. On the native app that rule stopped measuring the writer. Measured
// 2026-12-02: `/api/v1/rpc/usage?window=7d` reported 21 requests across seven
// days, all ok; the proxy answered a `chain_getHeader` in under a second; the
// PostgreSQL writer logged no error -- and the watchdog alarmed at 11:00Z and
// 14:00Z ("newest proxied-request data point is 133.2 min old") and stayed
// quiet at 12:00Z and 13:00Z. At a few requests a day, two hours without a row
// is a quiet window, and no time threshold separates quiet from broken.
//
// ## What it reads instead: the writer's own counters
//
// The PostgreSQL store (src/pg-rpc-usage.ts) counts every request the proxy
// hands it: `record` lands each one in exactly one of `accepted` (queued for
// the flush) or `rejected` (refused), and the flush counts `persisted` rows
// and `failures`. Over one window -- the counters now against the last check's
// -- the writer is stale when:
//
//   * a flush failed (`flush_failed`);
//   * a served request was refused capture (`unpersisted`): served but never
//     written, the #9228 shape;
//   * rows already waiting at the last check are still unwritten
//     (`backlog`): the pending queue is first in, first out and flushed every
//     few seconds, so a whole window that writes fewer rows than it inherited
//     is a writer that has stopped, not one that is slow.
//
// A window with nothing served, nothing waiting and nothing failed is
// healthy. Rows served during the window and still pending are owed by the
// NEXT window, never this one, so a request landing a second before the check
// cannot raise the alarm.
//
// ## It runs where the writer is
//
// The counters are in-process, so this runs on a background loop of the
// process that serves the proxy and holds the writer (the "serving" and "all"
// loop roles), never on the producer's maintenance cron, which serves no
// request and would read a store that is always idle. One process judges one
// writer; a second serving replica would record its own verdicts under the
// same lane. A process with no native store (the Cloudflare-era Analytics
// Engine writer, which keeps no counters) is a missed report, not an alarm.
//
// Modelled on the staleness-watchdog family, including its "zero alerts is the
// correct steady state" posture: a stale verdict records ONE exception event
// per tick (route watchdog:rpc-usage-staleness), and every tick writes the
// durable lane verdict with the window's counts either way.
import { laneHealthStore } from "./lane-health-store.ts";
import { laneVerdictDetail } from "./lane-verdict-detail.ts";
import { recordExceptionEvent, type TelemetryEnv } from "./usage-telemetry.ts";
import { recordLaneVerdict, type LaneHealthDb } from "./lane-health.ts";
import type { RpcUsageStore, RpcUsageWriterStats } from "./rpc-usage-store.ts";

export interface RpcUsageWriterVerdict {
  stale: boolean;
  reason: "flush_failed" | "unpersisted" | "backlog" | null;
  /** Requests the proxy handed the writer during the window. */
  served: number;
  persisted: number;
  rejected: number;
  failures: number;
  /** Rows waiting at the previous check: this window must write them. */
  owed: number;
  /** Rows waiting now: the next window's `owed`. */
  pending: number;
}

/** The rule alone, testable without a store or a clock. */
export function evaluateRpcUsageWriter(input: {
  previous: RpcUsageWriterStats;
  current: RpcUsageWriterStats;
}): RpcUsageWriterVerdict {
  const { previous, current } = input;
  const rejected = current.rejected - previous.rejected;
  const served = current.accepted - previous.accepted + rejected;
  const persisted = current.persisted - previous.persisted;
  const failures = current.failures - previous.failures;
  const owed = previous.pending;
  const reason =
    failures > 0
      ? "flush_failed"
      : rejected > 0
        ? "unpersisted"
        : persisted < owed
          ? "backlog"
          : null;
  return {
    stale: reason !== null,
    reason,
    served,
    persisted,
    rejected,
    failures,
    owed,
    pending: current.pending,
  };
}

const NO_READING: RpcUsageWriterStats = Object.freeze({
  accepted: 0,
  persisted: 0,
  rejected: 0,
  failures: 0,
  pending: 0,
  pendingBytes: 0,
});

/** What a tick reads: the writer, and the settings its exception sink reads.
 * Narrower than `Env`, so the native process hands over its api environment
 * as built, and a worker's `Env` still fits. */
interface WatchedEnv extends TelemetryEnv {
  RPC_USAGE_STORE?: RpcUsageStore;
}

export interface RpcUsageStalenessDeps {
  /** Injectable durable sink, so a test can assert the verdict was RECORDED and
   * not merely notified — the distinction #9330/#9340 exist about. */
  laneHealthDb?: LaneHealthDb | null;
  now?: () => number;
  /** Telemetry seam for tests; defaults to the real recordExceptionEvent. */
  recordException?: typeof recordExceptionEvent;
}

/**
 * One process's watchdog: it keeps the counters it read last, so each tick
 * judges the window since the previous one. A store it has not read before is
 * judged from zero, where its counters started when it was built.
 *
 * A tick returns a summary rather than throwing, matching the watchdog family:
 * a tick that cannot run is one missed report, not an outage, and a loop that
 * throws is a loop nobody can read the result of.
 */
export function createRpcUsageStalenessWatchdog(
  deps: RpcUsageStalenessDeps = {},
) {
  const now = deps.now ?? Date.now;
  const record = deps.recordException ?? recordExceptionEvent;
  let last: { store: object; stats: RpcUsageWriterStats } | undefined;
  return async (
    env: WatchedEnv | null | undefined,
  ): Promise<Record<string, unknown>> => {
    const store = env?.RPC_USAGE_STORE;
    // No writer in this process is a missed report, not an alert: a process
    // that captures nothing cannot tell a stopped writer from one it never had.
    if (!store) return { ok: false, reason: "no native writer bound" };

    const current = { ...store.stats() };
    const verdict = evaluateRpcUsageWriter({
      previous: last?.store === store ? last.stats : NO_READING,
      current,
    });
    last = { store, stats: current };
    const facts = {
      served: verdict.served,
      persisted: verdict.persisted,
      rejected: verdict.rejected,
      failures: verdict.failures,
      owed: verdict.owed,
      pending: verdict.pending,
    };
    if (verdict.stale) {
      const what =
        verdict.reason === "flush_failed"
          ? `failed ${verdict.failures} flush(es)`
          : verdict.reason === "unpersisted"
            ? `refused ${verdict.rejected} served request(s)`
            : `left ${verdict.owed - verdict.persisted} of ${verdict.owed} waiting row(s) unwritten`;
      await record(env, {
        error: new Error(
          `rpc-usage capture stalled: the writer ${what} since the last ` +
            `check (${laneVerdictDetail(null, facts)}) -- /api/v1/rpc/usage ` +
            `is missing requests the proxy served`,
        ),
        route: "watchdog:rpc-usage-staleness",
        fingerprintDetail: "stale-lane",
        errorCode: "stale_lane",
      });
    }
    // #9330/#9340: the DURABLE record, written every tick rather than only
    // when stale. PostHog stays the notification path; it is no longer the
    // record, because a dropped $exception is indistinguishable from a lane
    // that was fine. Writing on every tick is also what makes "the watchdog
    // stopped running" visible at all. Never throws -- see recordLaneVerdict.
    await recordLaneVerdict(laneHealthStore(env, deps.laneHealthDb), {
      lane: "rpc-usage-staleness",
      verdict: verdict.stale ? "stale" : "ok",
      age_ms: null,
      detail: laneVerdictDetail(verdict.reason, facts),
      checked_at: now(),
    });
    // `ok` describes whether the TICK ran, not whether the lane is fresh.
    return { ok: true, alerted: verdict.stale, ...verdict };
  };
}
