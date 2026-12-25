// The lane-health READER (src/lane-alarm.ts).
//
// The load-bearing properties are all about restraint, because an alerting
// system's failure mode is being muted rather than being wrong:
//
//   * a lane must be stale CONTINUOUSLY to alarm -- a flicker must not,
//   * an alarm must not be re-opened while its issue is still open,
//   * an unreadable issue list must NOT be read as "nothing is open",
//   * and only an `ok` verdict closes -- `unknown` is not recovery.
//
// The silence detector gets the same scrutiny from the other direction: it must
// fire for a watchdog that stopped writing while its last verdict said `ok`,
// which is the fault that had no detector at all before this file.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";

// The store is Postgres now (#10179), reached through `new Client(...)` inside
// src/lane-health-store.ts -- which runLaneAlarm cannot be handed, because it
// selects its own store from `env` and takes no db dep. Mocking the module is
// the seam; see tests/helpers/pg-mock.ts for why it is a module mock and why
// the controller has to be built inside vi.hoisted.
//
// The pure readers below (loadLaneStaleRuns, loadLaneUnknownRuns, loadLaneMaxGap) take
// a `db` argument, so they keep their own hand-rolled double -- injection is
// still injection, and a module mock would say less about them than the fake
// they are handed.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import {
  buildLaneAlarmFeed,
  LANE_ALARM_FEED_KEY,
  LANE_ALARM_FEED_MAX_AGE_MS,
  LANE_ALARM_FEED_MAX_ALARMS,
  LANE_ALARM_FEED_MAX_TEXT,
  laneAlarmFeedEntry,
  laneAlarmQualified,
  loadLaneAlarmFeed,
  laneAlarmSummary,
  LANE_ALARM_MAX_OPENS_PER_TICK,
  LANE_ALARM_MIN_STALE_MS,
  LANE_SILENCE_EXEMPT,
  LANE_ALARM_TITLE_PREFIX,
  LANE_ALARM_RATE_MIN_SAMPLES,
  LANE_ALARM_RATE_THRESHOLD,
  isFlapping,
  loadLaneFaultRates,
  laneAlarmGitHub,
  laneAlarmIssueBody,
  laneAlarmLossComment,
  laneAlarmPlan,
  laneAlarmRecoveryComment,
  laneAlarmRetiredComment,
  laneAlarmTitle,
  laneAlarmToken,
  laneExpectsAnotherVerdict,
  laneSilenceThresholdMs,
  loadLaneMaxGap,
  loadLaneStaleRuns,
  runLaneAlarm,
  type LaneAlarm,
  type LaneAlarmGitHub,
  type LaneAlarmOpenIssue,
} from "../src/lane-alarm.ts";
import {
  RETIRED_LANES,
  type LaneHealthDb,
  type LaneHealthRecord,
} from "../src/lane-health.ts";
import { createPgLaneHealth } from "../src/lane-health-pg.ts";

const NOW = 1_785_800_000_000;
const HOUR = 60 * 60 * 1000;

function record(over: Partial<LaneHealthRecord> = {}): LaneHealthRecord {
  return {
    lane: "neurons-staleness",
    verdict: "stale",
    age_ms: 4 * HOUR,
    detail: "partial",
    checked_at: NOW - 1000,
    ...over,
  };
}

/** A double for the `db` these two readers TAKE. They are the injectable half
 * of this module -- runLaneAlarm selects its own store, but loadLaneStaleRuns
 * and loadLaneMaxGap are handed one -- so a hand-rolled fake still says more
 * here than the module mock does. It is the typed store's shape: each read by
 * name, recorded with its arguments. Returns rows, or throws however asked. */
function fakeDb(rows: Record<string, unknown>[] | Error = []) {
  const calls: { op: string; args: unknown[] }[] = [];
  const answer = async (op: string, args: unknown[]) => {
    calls.push({ op, args });
    if (rows instanceof Error) throw rows;
    return rows;
  };
  const db: LaneHealthDb & { calls: typeof calls } = {
    calls,
    verdictRuns: (verdict) => answer("verdictRuns", [verdict]),
    maxGaps: (sinceMs, minimumSamples) =>
      answer("maxGaps", [sinceMs, minimumSamples]),
    faultRates: (windowStartMs) => answer("faultRates", [windowStartMs]),
  };
  return db;
}

// The `laneCadenceMs` describe was REMOVED (#10723) along with the function: it
// documented a MEAN-gap computation nobody performs any more. Why the mean was the
// wrong number is recorded in tests/lane-silence-cadence.test.ts and in
// src/lane-alarm.ts's loadLaneMaxGap comment.

describe("laneSilenceThresholdMs", () => {
  test("three intervals for a slow lane", () => {
    assert.equal(laneSilenceThresholdMs(24 * HOUR), 72 * HOUR);
  });

  test("floors a fast lane, so a deploy is not an outage", () => {
    // tao-usd-index ticks every minute; three intervals would be 3 minutes.
    assert.equal(laneSilenceThresholdMs(60_000), 90 * 60_000);
  });
});

describe("laneAlarmPlan", () => {
  const base = {
    latest: {},
    runs: {},
    unknownRuns: {},
    observedMaxGap: {},
    openAlarms: {},
    nowMs: NOW,
    minStaleMs: LANE_ALARM_MIN_STALE_MS,
  };

  test("alarms on a lane stale for longer than the threshold", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a" }) },
      runs: { a: { since: NOW - 28 * HOUR, ticks: 112 } },
      observedMaxGap: { a: 15 * 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.deepEqual(
      {
        lane: plan.open[0].lane,
        kind: plan.open[0].kind,
        ticks: plan.open[0].ticks,
        cadence: plan.open[0].cadence_ms,
      },
      { lane: "a", kind: "stale", ticks: 112, cadence: 15 * 60_000 },
    );
  });

  // #10634: a lane that reports a VALUE, not a heartbeat.
  //
  // `poller-build` is written once per container start, to announce the running
  // build. It alarmed continuously for two days ("silent: 2.0 days") while the
  // poller was 31 seconds behind head and writing normally — five deploys in the
  // cadence window were enough to calibrate a "cadence" out of DEPLOY intervals,
  // after which the healthy state (no reboot) reads as an outage.
  // #10695: the verdict the OPEN path had no case for.
  //
  // The close path already refused to treat `unknown` as recovery, and
  // src/lane-health.ts says collapsing it into `ok` "would report an unmeasured lane
  // as a healthy one" -- but nothing opened an alarm for it. A lane that went
  // `ok` -> `unknown` and stayed there was invisible: not stale, and not silent
  // because it kept recording. Measured consequence: #10676 moved
  // `table-freshness` off a `providers` breach, which left it reporting `unknown`
  // for the stampFrom divergence (#10656) with nothing to say so.
  test("alarms a lane stuck on `unknown` past the stale bound", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", verdict: "unknown" }) },
      unknownRuns: { a: { since: NOW - 4 * HOUR, ticks: 4 } },
      observedMaxGap: { a: 15 * 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].lane, "a");
    // Its OWN kind, not folded into stale: `stale` means a breach was measured,
    // `unknown` means the measurement did not happen.
    assert.equal(plan.open[0].kind, "unknown");
    assert.equal(plan.open[0].ticks, 4);
  });

  test("one `unknown` tick is ordinary, not an alarm", () => {
    // An unreadable table or a cross-check that could not run is a normal single
    // tick. The bound is the same one stale uses, so this cannot become noisier
    // than the stale path it mirrors.
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", verdict: "unknown" }) },
      unknownRuns: { a: { since: NOW - 60_000, ticks: 1 } },
      observedMaxGap: { a: 15 * 60_000 },
    });
    assert.deepEqual(plan.open, []);
  });

  test("a LIVE `unknown` lane alarms once, as unknown and not as silent", () => {
    // Two issues for one fault is the noise this design avoids. The lane is
    // still recording, so it is the unknown loop's finding; the silence loop
    // must not also claim it.
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({ lane: "a", verdict: "unknown", checked_at: NOW - 30_000 }),
      },
      unknownRuns: { a: { since: NOW - 6 * HOUR, ticks: 6 } },
      observedMaxGap: { a: 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].kind, "unknown");
  });

  test("an `unknown` lane that STOPPED recording is silent, not unknown", () => {
    // The pre-existing rule, and the right priority: a dead producer outranks
    // "running but cannot measure". Without the liveness gate in the unknown
    // loop this would report the weaker finding.
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({
          lane: "a",
          verdict: "unknown",
          checked_at: NOW - 6 * HOUR,
        }),
      },
      unknownRuns: { a: { since: NOW - 6 * HOUR, ticks: 6 } },
      observedMaxGap: { a: 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].kind, "silent");
  });

  // #10723: the assertion that would have caught four false alarms.
  //
  // `neon:account-balances` writes a verdict per BATCH -- 6,268 rows in seven days
  // against a six-hourly producer -- so its observed MEAN gap is one minute. Judged
  // by that, every gap between passes is an outage, and on 2026-08-11T02:28Z four
  // Neon lanes alarmed at 1.7-1.8h against producers running every 6h and 24h.
  //
  // laneSilenceCadenceMs floors the observed gap by the producer's DECLARED cadence
  // wherever LANE_PRODUCER names one, which is what src/self-health.ts already did.
  test("a lane with a declared producer is not alarmed inside its interval", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        "neon:account-identity": record({
          lane: "neon:account-identity",
          verdict: "ok",
          // Well past the 90-minute floor, and well inside the declared 24h.
          checked_at: NOW - 2 * HOUR,
        }),
      },
      // The mean-gap number that caused the false alarms.
      observedMaxGap: { "neon:account-identity": 60_000 },
    });
    assert.deepEqual(plan.open, []);
  });

  test("a lane with a declared producer still alarms past three intervals", () => {
    // The floor must not become a mute button: three cadences of slack, then it
    // fires. account_identity is 24h, so 80h is past 3x.
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        "neon:account-identity": record({
          lane: "neon:account-identity",
          verdict: "ok",
          checked_at: NOW - 80 * HOUR,
        }),
      },
      observedMaxGap: { "neon:account-identity": 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].kind, "silent");
    // The DECLARED cadence is what it reports, not the one-minute observation.
    assert.equal(plan.open[0].cadence_ms, 24 * HOUR);
  });

  test("a lane with NO declared producer still uses its observed gap", () => {
    // The fallback has to survive: an undeclared lane behaves exactly as before.
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        z: record({ lane: "z", verdict: "ok", checked_at: NOW - 4 * HOUR }),
      },
      observedMaxGap: { z: 30 * 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].cadence_ms, 30 * 60_000);
  });

  test("never alarms an exempt lane for silence, however long it is quiet", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        "poller-build": record({
          lane: "poller-build",
          verdict: "ok",
          checked_at: NOW - 30 * 24 * HOUR,
        }),
      },
      // A calibrated cadence, which is exactly the state that produced the
      // false alarm — the exemption has to hold even so.
      observedMaxGap: { "poller-build": 12 * HOUR },
    });
    assert.deepEqual(plan.open, []);
  });

  // The exemption is SILENCE-ONLY. A verdict the lane actually reports is the
  // lane saying something is wrong, and must still alarm — otherwise this would
  // be suppressing a watchdog rather than fixing its cadence model.
  test("still alarms an exempt lane that reports itself STALE", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        "poller-build": record({ lane: "poller-build", verdict: "stale" }),
      },
      runs: { "poller-build": { since: NOW - 28 * HOUR, ticks: 40 } },
      observedMaxGap: { "poller-build": 12 * HOUR },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].lane, "poller-build");
    assert.equal(plan.open[0].kind, "stale");
  });

  // Proving the exemption is narrow: without this, an `in` check against the
  // wrong object (or a blanket skip) would pass both tests above.
  test("a non-exempt lane with the same shape still alarms as silent", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        neurons: record({
          lane: "neurons",
          verdict: "ok",
          checked_at: NOW - 30 * 24 * HOUR,
        }),
      },
      observedMaxGap: { neurons: 12 * HOUR },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].lane, "neurons");
    assert.equal(plan.open[0].kind, "silent");
  });

  // Every exemption has to carry a reason naming what covers the lane instead,
  // so the map cannot grow into a place things go to stop being checked.
  test("every exempt lane declares a non-trivial reason", () => {
    const entries = Object.entries(LANE_SILENCE_EXEMPT);
    assert.ok(entries.length > 0);
    // Small on purpose. If this ever needs raising, the lane probably wants its
    // cadence fixed instead.
    assert.ok(
      entries.length <= 3,
      `the exempt map should stay small, has ${entries.length}`,
    );
    for (const [lane, reason] of entries) {
      assert.ok(reason.length > 40, `${lane} needs a real reason`);
      assert.match(reason, /covered by|indexer-lag|liveness/i);
    }
  });

  test("a one-tick flicker never reaches the threshold", () => {
    // chain-detail did this 64 times in one day while being healthy. If a blip
    // could alarm, the alarm would be muted within a week.
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a" }) },
      runs: { a: { since: NOW - 60_000, ticks: 1 } },
    });
    assert.deepEqual(plan.open, []);
  });

  test("dates a stale lane from its newest verdict when no run row exists", () => {
    // The two reads are separate queries; a verdict can land between them.
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", checked_at: NOW - 3 * HOUR }) },
      runs: {},
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].since, NOW - 3 * HOUR);
    assert.equal(plan.open[0].ticks, 1);
    assert.equal(plan.open[0].cadence_ms, null);
  });

  test("alarms on a SILENT lane whose last verdict said ok", () => {
    // The fault with no detector: staleLanes() sees nothing, because nothing it
    // can see is stale. The watchdog simply stopped writing.
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({
          lane: "a",
          verdict: "ok",
          detail: null,
          checked_at: NOW - 6 * HOUR,
        }),
      },
      observedMaxGap: { a: 30 * 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].kind, "silent");
    assert.equal(plan.open[0].ticks, 0);
  });

  test("a lane inside its own cadence is not silent", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({ lane: "a", verdict: "ok", checked_at: NOW - 20 * 60_000 }),
      },
      observedMaxGap: { a: 15 * 60_000 },
    });
    assert.deepEqual(plan.open, []);
  });

  test("an uncalibrated lane is never called silent", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({
          lane: "a",
          verdict: "ok",
          checked_at: NOW - 40 * 24 * HOUR,
        }),
      },
      observedMaxGap: {},
    });
    assert.deepEqual(plan.open, []);
  });

  test("a stale lane raises one alarm, not two", () => {
    // It is also, by definition, not writing recently -- but "stale" and "then
    // it stopped saying so" are one outage.
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", checked_at: NOW - 9 * HOUR }) },
      runs: { a: { since: NOW - 9 * HOUR, ticks: 30 } },
      observedMaxGap: { a: 15 * 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].kind, "stale");
  });

  test("an `unknown` verdict is never STALE, but can still go silent", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({
          lane: "a",
          verdict: "unknown",
          checked_at: NOW - 9 * HOUR,
        }),
      },
      observedMaxGap: { a: 15 * 60_000 },
    });
    // staleLanes() excludes `unknown`, so this cannot be a stale alarm. It is
    // 9 hours past a 15-minute cadence, though, so the silence detector still
    // reaches it -- which is the point: "the watchdog cannot evaluate this lane
    // and has now stopped trying" is exactly what needs reporting.
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].kind, "silent");
  });

  test("ignores a RETIRED lane whose last verdict is a week old", () => {
    // A retired lane's final row sits in the verdict history until retention expires
    // it. If that row said `stale`, staleLanes() keeps returning it -- and the
    // alarm would re-raise a lane that no longer exists for 90 days.
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", checked_at: NOW - 9 * 24 * HOUR }) },
      runs: { a: { since: NOW - 30 * 24 * HOUR, ticks: 4000 } },
    });
    assert.deepEqual(plan.open, []);
    // And it cannot come back as `silent` either: the cadence read looks at the
    // same window, so a lane with nothing in it is uncalibrated.
    assert.equal(plan.suppressed, 0);
  });

  test("does not re-open a lane that already has an issue", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a" }) },
      runs: { a: { since: NOW - 28 * HOUR, ticks: 112 } },
      openAlarms: { a: { issue: 4242, updatedAt: NOW } },
    });
    assert.deepEqual(plan.open, []);
    assert.equal(plan.suppressed, 0);
  });

  test("caps a platform-wide outage, and reports what it capped", () => {
    const latest: Record<string, LaneHealthRecord> = {};
    const runs: Record<string, { since: number; ticks: number }> = {};
    for (let i = 0; i < 9; i += 1) {
      const lane = `lane-${i}`;
      latest[lane] = record({ lane });
      // Descending start times, so the WORST are not the ones sorted first.
      runs[lane] = { since: NOW - (2 + i) * HOUR, ticks: 10 };
    }
    const plan = laneAlarmPlan({ ...base, latest, runs });
    assert.equal(plan.open.length, LANE_ALARM_MAX_OPENS_PER_TICK);
    assert.equal(plan.suppressed, 9 - LANE_ALARM_MAX_OPENS_PER_TICK);
    // Oldest-first: the longest-running fault must survive the cap.
    assert.equal(plan.open[0].lane, "lane-8");
  });

  test("closes an issue when its lane reports ok", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", verdict: "ok" }) },
      openAlarms: { a: { issue: 77, updatedAt: NOW } },
    });
    assert.deepEqual(
      plan.close.map((c) => ({ lane: c.lane, issue: c.issue })),
      [{ lane: "a", issue: 77 }],
    );
  });

  // AN `ok` THAT HAS STOPPED BEING SAID IS NOT A RECOVERY, and until this the
  // alarm fought itself: the silent loop opened an issue because the lane had
  // stopped speaking, and the close loop shut it because the stored row said
  // `ok`. Measured on the first day this alarm could write --
  //
  //   03:28Z opened #11252 (silent 3.2 days) -> 03:58Z CLOSED "reported ok at
  //   2026-08-11T23:27:52Z" -> 04:28Z opened #11261 -> 04:58Z CLOSED again
  //
  // -- while neither lane changed state at any point.
  test("does NOT close a lane whose `ok` is older than its silence bound", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({
          lane: "a",
          verdict: "ok",
          // The shape that did it: a sync flush stamped with the producer's own
          // pass time, days old and never revised.
          detail: "127 statement(s) flushed",
          checked_at: NOW - 76 * HOUR,
        }),
      },
      observedMaxGap: { a: 24 * HOUR },
      openAlarms: { a: { issue: 77, updatedAt: NOW } },
    });
    assert.deepEqual(plan.close, [], "a four-day-old ok is not a recovery");
    // ...and the lane is still a finding, so the issue stays open rather than
    // being closed and immediately re-opened.
    assert.deepEqual(plan.open, [], "its issue is already open");
  });

  test("a lane that really recovered still closes", () => {
    // The property that must not regress: a recovery writes a FRESH row, so
    // the same bound leaves it alone.
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({ lane: "a", verdict: "ok", checked_at: NOW - 60_000 }),
      },
      observedMaxGap: { a: 24 * HOUR },
      openAlarms: { a: { issue: 77, updatedAt: NOW } },
    });
    assert.deepEqual(
      plan.close.map((c) => c.issue),
      [77],
    );
  });

  test("an UNCALIBRATED lane still closes on ok", () => {
    // No cadence sample means no bound that is not a guess -- the same rule the
    // silent loop follows, so the two paths cannot disagree about which lanes
    // they can judge.
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({ lane: "a", verdict: "ok", checked_at: NOW - 76 * HOUR }),
      },
      observedMaxGap: { a: null },
      openAlarms: { a: { issue: 77, updatedAt: NOW } },
    });
    assert.deepEqual(
      plan.close.map((c) => c.issue),
      [77],
    );
  });

  test("does NOT close on `unknown` -- absence of measurement is not recovery", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", verdict: "unknown" }) },
      openAlarms: { a: { issue: 77, updatedAt: NOW } },
    });
    assert.deepEqual(plan.close, []);
  });

  test("does NOT close a lane that has no record at all", () => {
    const plan = laneAlarmPlan({
      ...base,
      openAlarms: { a: { issue: 77, updatedAt: NOW } },
    });
    assert.deepEqual(plan.close, []);
  });

  test("does not close a lane that is still stale", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a" }) },
      runs: { a: { since: NOW - 28 * HOUR, ticks: 112 } },
      openAlarms: { a: { issue: 77, updatedAt: NOW } },
    });
    assert.deepEqual(plan.close, []);
  });

  // A DEAD-LETTER LANE IS THE ONE THAT NEVER RECOVERS, and that had a cost
  // nobody had paid yet: nothing writes it `ok`, so its issue never closes, and
  // while the issue is open `fresh` drops the lane -- so the FIRST loss was
  // reported and every one after it was reported nowhere. These four cases are
  // the whole of when a second report is earned.
  const DLQ = "probe-jobs-dlq";
  /** A dead-letter lane mid-alarm: one loss recorded, its issue already open. */
  function dlqBase(over: { updatedAt?: number | null } = {}) {
    return {
      ...base,
      latest: {
        [DLQ]: record({ lane: DLQ, detail: "2 dead-lettered message(s)" }),
      },
      runs: { [DLQ]: { since: NOW - 28 * HOUR, ticks: 3 } },
      openAlarms: {
        [DLQ]: {
          issue: 55,
          updatedAt:
            "updatedAt" in over ? (over.updatedAt ?? null) : NOW - HOUR,
        },
      },
    };
  }

  test("a newer delivery observation is reported into the issue that is already open", () => {
    // The row is newer than the last thing written to the issue. The
    // observation may be a redelivery. It still belongs in this incident.
    const plan = laneAlarmPlan(dlqBase());
    assert.deepEqual(
      plan.update.map((u) => ({ lane: u.lane, issue: u.issue })),
      [{ lane: DLQ, issue: 55 }],
    );
    // And still exactly one issue, not a second.
    assert.deepEqual(plan.open, []);
  });

  test("a loss already reported does not comment twice", () => {
    // The alarm's own comment moves `updated_at`, which is what makes the
    // comparison self-limiting: one comment per loss, not one per tick.
    const plan = laneAlarmPlan(dlqBase({ updatedAt: NOW }));
    assert.deepEqual(plan.update, []);
  });

  test("an unreadable issue timestamp declines, rather than commenting every tick", () => {
    // No mark means no way to tell a new loss from an old one. Commenting on
    // none is recoverable; commenting on every tick is how an alarm gets muted.
    const plan = laneAlarmPlan(dlqBase({ updatedAt: null }));
    assert.deepEqual(plan.update, []);
  });

  test("a PRODUCER lane never comments -- its rows are one verdict, not events", () => {
    // The distinction the whole list rests on. A staleness watchdog writes
    // `stale` every tick about ONE condition, so "a row newer than the issue"
    // is true every half hour and means nothing new.
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", checked_at: NOW }) },
      runs: { a: { since: NOW - 28 * HOUR, ticks: 112 } },
      openAlarms: { a: { issue: 77, updatedAt: NOW - HOUR } },
    });
    assert.deepEqual(plan.update, []);
  });

  test("a dead-letter lane that has stopped qualifying stops growing its issue", () => {
    // Residue: nothing has been written to this lane in over a week, so the
    // stale loop drops it as an outage that no longer exists. An issue about it
    // must stop accumulating too -- the second report is held to every bound
    // the first one cleared.
    const stale = NOW - 8 * 24 * HOUR;
    const plan = laneAlarmPlan({
      ...base,
      latest: { [DLQ]: record({ lane: DLQ, checked_at: stale }) },
      runs: { [DLQ]: { since: stale, ticks: 1 } },
      openAlarms: { [DLQ]: { issue: 55, updatedAt: stale - HOUR } },
    });
    assert.deepEqual(plan.update, []);
    assert.deepEqual(plan.open, []);
  });
});

describe("laneAlarmLossComment", () => {
  test("names the delivery observation without claiming a further loss", () => {
    const body = laneAlarmLossComment(
      "probe-jobs-dlq",
      record({
        lane: "probe-jobs-dlq",
        detail: "1 dead-lettered message(s) on probe-jobs-dlq (sn-51)",
        checked_at: NOW,
      }),
    );
    assert.match(
      body,
      /`probe-jobs-dlq` reported a dead-letter delivery observation at /,
    );
    assert.ok(body.includes(new Date(NOW).toISOString()));
    assert.match(body, /sn-51/);
    // The reader has to be told this is not the alarm re-firing for the same
    // thing, or these get muted as duplicates.
    assert.match(body, /still open/);
    assert.match(body, /never reports `ok`/);
    assert.match(body, /may repeat previously seen messages/);
    assert.match(
      body,
      /does not establish unique-message counts, durable preservation or confirmed permanent loss/,
    );
    assert.doesNotMatch(body, /lost more|nothing un-loses/);
  });

  test("an observation with no detail still reports unknown preservation and loss", () => {
    const body = laneAlarmLossComment(
      "sync-batches-dlq",
      record({ lane: "sync-batches-dlq", detail: null, checked_at: NOW }),
    );
    assert.match(
      body,
      /`sync-batches-dlq` reported a dead-letter delivery observation at /,
    );
    assert.match(
      body,
      /does not establish unique-message counts, durable preservation or confirmed permanent loss/,
    );
    assert.ok(!body.includes("``"));
  });
});

describe("laneAlarmIssueBody", () => {
  function alarm(over: Partial<LaneAlarm> = {}): LaneAlarm {
    return {
      lane: "neurons-staleness",
      kind: "stale",
      since: NOW - 28 * HOUR,
      ticks: 112,
      detail: "partial",
      age_ms: 4 * HOUR,
      cadence_ms: 15 * 60_000,
      ...over,
    };
  }

  test("a stale body names the duration, the tick count, and the reason", () => {
    const body = laneAlarmIssueBody(alarm(), NOW);
    assert.match(body, /reported \*\*stale\*\* on every tick/);
    assert.match(body, /28\.0h/);
    assert.match(body, /112 consecutive verdicts/);
    assert.match(body, /watchdog said \| `partial`/);
    assert.match(body, /observed cadence \| 15 min/);
    assert.match(body, /lane was behind by \| 4\.0h/);
    assert.match(
      body,
      /FROM ops.lane_verdicts WHERE lane = 'neurons-staleness'/,
    );
  });

  // #10695 added `unknown` to the OPEN path and never told this sentence, so
  // an unknown alarm was described as a watchdog that had STOPPED -- the exact
  // opposite of what the verdict means. The watchdog is running; it is the
  // measurement that did not happen.
  test("an unknown body does not claim the watchdog stopped", () => {
    const body = laneAlarmIssueBody(alarm({ kind: "unknown", ticks: 4 }), NOW);
    assert.match(body, /reported \*\*unknown\*\* on every tick/);
    assert.match(body, /4 consecutive verdicts/);
    assert.match(body, /The watchdog is running/);
    assert.doesNotMatch(body, /no verdict at all/);
    assert.doesNotMatch(body, /appears to have stopped running/);
  });

  // THE FIRST ISSUE THIS ALARM EVER FILED (#11251) said all three of these
  // things about a dead-letter lane, and all three were wrong.
  test("a dead-letter body counts retained observations and preserves incident acknowledgement", () => {
    const body = laneAlarmIssueBody(
      alarm({
        lane: "probe-jobs-dlq",
        ticks: 89,
        age_ms: null,
        detail: "1 dead-lettered message(s) on probe-jobs-dlq (sn-51)",
      }),
      NOW,
    );
    assert.match(body, /\*\*89 retained dead-letter observation\(s\)\*\*/);
    assert.match(body, /not unique messages or confirmed permanent losses/);
    assert.match(
      body,
      /preservation and acknowledgement outcomes are not recorded here/,
    );
    assert.match(body, /retained observations since/);
    assert.doesNotMatch(
      body,
      /count of losses|were acked|since the first loss/,
    );
    assert.doesNotMatch(body, /on every tick/);
    // The cadence belongs to the producer and says nothing about when a
    // message was lost -- the misreading #10809 measured, in the other
    // direction.
    assert.doesNotMatch(body, /observed cadence/);
    // And it must not promise a close that cannot happen.
    assert.match(body, /will NOT close itself/);
    assert.match(body, /further observations arrive here as comments/);
    assert.match(
      body,
      /Closing acknowledges the incident; it does not prove payload recovery/,
    );
    assert.doesNotMatch(body, /Closed automatically/);
  });

  test("a silent body says the watchdog stopped, and what it last said", () => {
    const body = laneAlarmIssueBody(
      alarm({ kind: "silent", ticks: 0, detail: "ok", age_ms: null }),
      NOW,
    );
    assert.match(body, /no verdict at all/);
    assert.match(body, /appears to have stopped running/);
    assert.doesNotMatch(body, /lane was behind by/);
  });

  test("a silent lane that never wrote a detail still reads correctly", () => {
    const body = laneAlarmIssueBody(
      alarm({ kind: "silent", detail: null, cadence_ms: null }),
      NOW,
    );
    assert.match(body, /last verdict it did write said `ok`/);
    assert.doesNotMatch(body, /observed cadence/);
    assert.doesNotMatch(body, /watchdog said/);
  });

  test("renders every duration scale", () => {
    assert.match(
      laneAlarmIssueBody(alarm({ since: NOW - 30_000 }), NOW),
      /30s/,
    );
    assert.match(
      laneAlarmIssueBody(alarm({ since: NOW - 20 * 60_000 }), NOW),
      /20 min/,
    );
    assert.match(
      laneAlarmIssueBody(alarm({ since: NOW - 5 * HOUR }), NOW),
      /5\.0h/,
    );
    assert.match(
      laneAlarmIssueBody(alarm({ since: NOW - 102 * HOUR }), NOW),
      /4\.3 days/,
    );
  });

  test("never renders a negative duration from a clock that disagrees", () => {
    // `since` comes from the store and `now` from the Worker; they are
    // different clocks, and "-3s" in an alarm reads as a bug in the alarm.
    assert.match(laneAlarmIssueBody(alarm({ since: NOW + 3000 }), NOW), /0s/);
  });
});

describe("laneAlarmRecoveryComment", () => {
  test("states the recovery time and the verdict detail", () => {
    const comment = laneAlarmRecoveryComment(
      "a",
      record({ verdict: "ok", detail: "129 of 129 netuids" }),
    );
    assert.match(comment, /reported \*\*ok\*\*/);
    assert.match(comment, /129 of 129 netuids/);
  });

  test("reads cleanly when the watchdog wrote no detail", () => {
    const comment = laneAlarmRecoveryComment(
      "a",
      record({ verdict: "ok", detail: null }),
    );
    assert.match(comment, /Closing automatically\.$/);
  });
});

// RE-POINTED AT loadLaneMaxGap (#10723). These assertions were written against
// loadLaneCadence -- the mean-gap loader, now deleted -- but what they actually
// cover is the robustness contract every one of these readers shares: skip a row
// with no lane, coerce an unreadable number, tolerate a driver that answers
// without a `results` key, and decline to `{}` rather than throw. That contract
// matters more on the loader the alarm actually issues.
describe("loadLaneStaleRuns / loadLaneMaxGap", () => {
  test("read the current run and the observed cadence", async () => {
    const db = fakeDb([{ lane: "a", since: 10, ticks: 5 }]);
    assert.deepEqual(await loadLaneStaleRuns(db), {
      a: { since: 10, ticks: 5 },
    });
    assert.deepEqual(db.calls, [{ op: "verdictRuns", args: ["stale"] }]);

    const gapDb = fakeDb([{ lane: "a", n: 5, max_gap: 15 * 60_000 }]);
    assert.deepEqual(await loadLaneMaxGap(gapDb, NOW - 7 * 24 * HOUR), {
      a: 15 * 60_000,
    });
    assert.equal(gapDb.calls[0].op, "maxGaps");
    assert.equal(gapDb.calls[0].args[0], NOW - 7 * 24 * HOUR);
  });

  test("skip a row with no lane name rather than keying on an empty string", async () => {
    assert.deepEqual(
      await loadLaneStaleRuns(fakeDb([{ since: 1, ticks: 1 }])),
      {},
    );
    assert.deepEqual(
      await loadLaneMaxGap(fakeDb([{ n: 5, max_gap: 1 }]), 0),
      {},
    );
  });

  test("coerce an unreadable count to zero rather than NaN", async () => {
    // A NaN cadence compares false against every threshold, which would report
    // a dead watchdog healthy -- the same class of bug as #9530's NaN coverage.
    assert.deepEqual(
      await loadLaneStaleRuns(fakeDb([{ lane: "a", since: "x", ticks: null }])),
      { a: { since: 0, ticks: 0 } },
    );
  });

  test("treat a driver that answers with no rows key as empty", async () => {
    // Drivers have answered both `{}` and `null` here; a reader that trusted
    // The D1 null-result premise retired with the envelope (#10909); the
    // remaining nothing-shape is zero rows, which must read as no lanes.
    const shim: LaneHealthDb = {
      verdictRuns: async () => [],
      maxGaps: async () => [],
    };
    assert.deepEqual(await loadLaneStaleRuns(shim), {});
    assert.deepEqual(await loadLaneMaxGap(shim, 0), {});
  });

  test("the retired SQL shape is no store: no reader hands it SQL", async () => {
    // `query`/`run` is what the D1 and Neon stores answered, against
    // `lane_health`. That shape retired in phase 8, so a store offering only it
    // has no answer for any read, and none of them may fall back to SQL.
    const asked: string[] = [];
    const retired = {
      query: async (sql: string) => {
        asked.push(sql);
        return [{ lane: "a", since: 1, ticks: 1, n: 5, max_gap: 1 }];
      },
      run: async (sql: string) => {
        asked.push(sql);
        return { changes: 1 };
      },
    } as unknown as LaneHealthDb;
    assert.deepEqual(await loadLaneStaleRuns(retired), {});
    assert.deepEqual(await loadLaneMaxGap(retired, 0), {});
    assert.deepEqual(await loadLaneFaultRates(retired, 0), {});
    assert.deepEqual(asked, []);
  });

  test("return empty on a missing binding or a failing query", async () => {
    assert.deepEqual(await loadLaneStaleRuns(null), {});
    assert.deepEqual(await loadLaneMaxGap(undefined, 0), {});
    assert.deepEqual(
      await loadLaneStaleRuns(fakeDb(new Error("no such table"))),
      {},
    );
    assert.deepEqual(await loadLaneMaxGap(fakeDb(new Error("boom")), 0), {});
  });
});

describe("laneAlarmGitHub", () => {
  function client(handler: (url: string, init?: RequestInit) => unknown) {
    const seen: { url: string; init?: RequestInit }[] = [];
    const impl = (async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      const out = handler(url, init);
      return out ?? { ok: true, json: async () => ({}) };
    }) as unknown as typeof fetch;
    return { seen, gh: laneAlarmGitHub("t0ken", "o/r", impl) };
  }

  test("listAcknowledged SEARCHES by title, because a page of closed issues cannot reach", async () => {
    // THE ENDPOINT IS THE ASSERTION. /issues?state=closed&per_page=100 returns
    // 100 rows of which only 38 are issues on this repo -- the rest are pull
    // requests -- reaching back about fourteen hours, against a residue window
    // of seven days. An acknowledgement that scrolls off the page is one the
    // alarm forgets, and it re-files the issue it was told to stop filing.
    const { gh, seen } = client(() => ({
      ok: true,
      json: async () => ({ items: [] }),
    }));
    await gh.listAcknowledged();
    assert.match(seen[0]!.url, /\/search\/issues\?q=/);
    const asked = decodeURIComponent(seen[0]!.url);
    assert.match(asked, /is:issue/);
    assert.match(asked, /in:title "alarm\(lane\): "/);
    // Newest first still matters: only the most recent close per lane counts.
    assert.match(seen[0]!.url, /sort=updated/);
    assert.match(seen[0]!.url, /order=desc/);
  });

  test("listAcknowledged refuses the shape the old endpoint returned", async () => {
    // A bare array is /issues' shape, not search's. Reading it as an empty
    // page would acknowledge nothing while looking like a successful call --
    // and `{}` is indistinguishable from "no lane has ever been closed".
    const { gh } = client(() => ({ ok: true, json: async () => [] }));
    assert.deepEqual(await gh.listAcknowledged(), {});
  });

  test("listAcknowledged keys the newest close per lane", async () => {
    const { gh } = client(() => ({
      ok: true,
      // Search wraps its results; every row below is unchanged.
      json: async () => ({
        items: [
          {
            number: 1,
            title: `${LANE_ALARM_TITLE_PREFIX}probe-jobs-dlq`,
            closed_at: "2026-08-15T08:32:00Z",
          },
          // An OLDER close of the same lane cannot acknowledge a loss the newer
          // one already did, so it must not win by arriving later in the page.
          {
            number: 2,
            title: `${LANE_ALARM_TITLE_PREFIX}probe-jobs-dlq`,
            closed_at: "2026-08-14T01:00:00Z",
          },
          {
            number: 3,
            title: "chore: unrelated",
            closed_at: "2026-08-15T09:00:00Z",
          },
          // A PR whose title matches would otherwise acknowledge a real lane.
          {
            number: 4,
            title: `${LANE_ALARM_TITLE_PREFIX}metagraph`,
            closed_at: "2026-08-15T09:00:00Z",
            pull_request: {},
          },
          {
            number: 5,
            title: LANE_ALARM_TITLE_PREFIX,
            closed_at: "2026-08-15T09:00:00Z",
          },
          // Unparseable and absent stamps are SKIPPED, never read as the epoch --
          // zero would make every loss look newer and defeat the rule silently.
          {
            number: 6,
            title: `${LANE_ALARM_TITLE_PREFIX}sync-batches-dlq`,
            closed_at: "not a date",
          },
          {
            number: 7,
            title: `${LANE_ALARM_TITLE_PREFIX}webhook-deliveries-dlq`,
          },
          {},
          // A row that is not an object at all costs THAT row and not the page --
          // the same per-row posture `listOpen` takes, and the reason the list
          // schema's elements are `z.unknown()`.
          42,
          "not an issue",
        ],
      }),
    }));
    assert.deepEqual(await gh.listAcknowledged(), {
      "probe-jobs-dlq": Date.parse("2026-08-15T08:32:00Z"),
    });
  });

  test("AN UNREADABLE CLOSED LIST SUPPRESSES NOTHING", async () => {
    // The opposite posture to `listOpen`, deliberately. An unreadable OPEN list
    // returns null and stops the tick, because acting on it means re-raising
    // every alarm. An acknowledgement we cannot read must never mute one, so
    // every failure here is `{}` -- the value that suppresses nothing.
    const bad = client(() => ({
      ok: false,
      status: 403,
      json: async () => ({}),
    }));
    assert.deepEqual(await bad.gh.listAcknowledged(), {});
    const odd = client(() => ({
      ok: true,
      json: async () => ({ message: "nope" }),
    }));
    assert.deepEqual(await odd.gh.listAcknowledged(), {});
    const empty = client(() => ({ ok: true, json: async () => [] }));
    assert.deepEqual(await empty.gh.listAcknowledged(), {});
  });

  test("lists only open lane alarms, keyed by lane", async () => {
    const { gh, seen } = client(() => ({
      ok: true,
      json: async () => [
        { number: 1, title: `${LANE_ALARM_TITLE_PREFIX}neurons-staleness` },
        { number: 2, title: "feat: unrelated" },
        // A PR whose title matches would otherwise be closed as an alarm.
        {
          number: 3,
          title: `${LANE_ALARM_TITLE_PREFIX}metagraph`,
          pull_request: {},
        },
        { number: 4, title: LANE_ALARM_TITLE_PREFIX },
        { number: null, title: `${LANE_ALARM_TITLE_PREFIX}ghost` },
        { title: `${LANE_ALARM_TITLE_PREFIX}nameless` },
        {},
      ],
    }));
    assert.deepEqual(await gh.listOpen(), {
      "neurons-staleness": { issue: 1, updatedAt: null },
    });
    assert.match(
      seen[0].url,
      /\/repos\/o\/r\/issues\?state=open&per_page=100&sort=created&direction=asc&page=1$/,
    );
  });

  test("finds an existing alarm after a full page of PRs and unrelated issues", async () => {
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      number: index + 1,
      title: index === 0 ? `${LANE_ALARM_TITLE_PREFIX}metagraph` : "unrelated",
      ...(index === 0 ? { pull_request: {} } : {}),
    }));
    const { gh, seen } = client((url) => ({
      ok: true,
      json: async () =>
        new URL(url).searchParams.get("page") === "1"
          ? fullPage
          : [{ number: 101, title: `${LANE_ALARM_TITLE_PREFIX}metagraph` }],
    }));
    assert.deepEqual(await gh.listOpen(), {
      metagraph: { issue: 101, updatedAt: null },
    });
    assert.equal(seen.length, 2);
    assert.equal(new URL(seen[1].url).searchParams.get("page"), "2");
  });

  test.each(["http", "shape", "oversized"])(
    "discards partial results when a later page is %s",
    async (failure) => {
      const { gh, seen } = client((url) => {
        const first = new URL(url).searchParams.get("page") === "1";
        return {
          ok: first || failure !== "http",
          json: async () =>
            first
              ? Array.from({ length: 100 }, (_, index) => ({
                  number: index + 1,
                  title: `${LANE_ALARM_TITLE_PREFIX}lane-${index}`,
                }))
              : failure === "shape"
                ? { message: "unreadable" }
                : Array.from({ length: 101 }, () => ({})),
        };
      });
      assert.equal(await gh.listOpen(), null);
      assert.equal(seen.length, 2);
    },
  );

  test("stops after ten full pages and refuses to report a partial inventory", async () => {
    const { gh, seen } = client(() => ({
      ok: true,
      json: async () => Array.from({ length: 100 }, () => ({})),
    }));
    assert.equal(await gh.listOpen(), null);
    assert.equal(seen.length, 10);
  });

  test.each([
    [10, 20],
    [20, 10],
  ])(
    "keeps the original incident regardless of duplicate arrival order %s, %s",
    async (first, second) => {
      const { gh } = client(() => ({
        ok: true,
        json: async () =>
          [first, second].map((number) => ({
            number,
            title: `${LANE_ALARM_TITLE_PREFIX}probe-jobs-dlq`,
            updated_at: number === 10 ? "2026-09-26T00:00:00Z" : null,
          })),
      }));
      assert.deepEqual(await gh.listOpen(), {
        "probe-jobs-dlq": {
          issue: 10,
          updatedAt: Date.parse("2026-09-26T00:00:00Z"),
        },
      });
    },
  );

  // The mark a recurrence is measured against. Without it the alarm has no way
  // to tell a loss it has already reported from one it has not, and a
  // dead-letter lane's issue either grows every tick or never grows at all.
  test("carries when each issue was last written to, as epoch ms", async () => {
    const { gh } = client(() => ({
      ok: true,
      json: async () => [
        {
          number: 1,
          title: `${LANE_ALARM_TITLE_PREFIX}probe-jobs-dlq`,
          updated_at: "2026-08-15T03:28:00.000Z",
        },
      ],
    }));
    assert.deepEqual(await gh.listOpen(), {
      "probe-jobs-dlq": {
        issue: 1,
        updatedAt: Date.parse("2026-08-15T03:28:00.000Z"),
      },
    });
  });

  // NULL, not 0. Zero dates the issue to 1970, which makes every dead-letter
  // row look newer than it -- a comment every tick, on the lane whose whole
  // point is that it only speaks when something was lost.
  test("an unreadable timestamp becomes null, not the epoch", async () => {
    const { gh } = client(() => ({
      ok: true,
      json: async () => [
        {
          number: 1,
          title: `${LANE_ALARM_TITLE_PREFIX}a`,
          updated_at: "not a date",
        },
        { number: 2, title: `${LANE_ALARM_TITLE_PREFIX}b`, updated_at: null },
      ],
    }));
    assert.deepEqual(await gh.listOpen(), {
      a: { issue: 1, updatedAt: null },
      b: { issue: 2, updatedAt: null },
    });
  });

  test("comments on an issue that stays open", async () => {
    const { gh, seen } = client(() => ({ ok: true, json: async () => ({}) }));
    assert.equal(await gh.comment(55, "lost more"), true);
    assert.match(seen[0].url, /\/repos\/o\/r\/issues\/55\/comments$/);
    assert.equal(seen[0].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(seen[0].init?.body)), {
      body: "lost more",
    });
  });

  test("a refused comment reports false rather than throwing", async () => {
    const { gh } = client(() => ({ ok: false, json: async () => ({}) }));
    assert.equal(await gh.comment(55, "lost more"), false);
  });

  // NULL, not `{}`. This asserted the opposite, and the opposite is what put
  // production in the state it was in: runLaneAlarm's own comment says an
  // unreadable issue list must not be read as "no alarms are open" -- and then
  // this client answered exactly that for every non-2xx, so the runner's guard
  // could never fire. A token that cannot LIST issues cannot CREATE them
  // either, so every tick planned a full set of opens and got none.
  test("an error or an unreadable body DECLINES, rather than reporting nothing open", async () => {
    const bad = client(() => ({ ok: false, json: async () => [] }));
    assert.equal(await bad.gh.listOpen(), null);
    const odd = client(() => ({
      ok: true,
      json: async () => ({ message: "nope" }),
    }));
    assert.equal(await odd.gh.listOpen(), null);
    // And an empty list still means empty -- the two must stay distinguishable.
    const empty = client(() => ({ ok: true, json: async () => [] }));
    assert.deepEqual(await empty.gh.listOpen(), {});
  });

  // #11194: per-ROW parsing. One issue GitHub shapes unexpectedly must cost
  // that issue and not the page -- refusing the whole list would drop every
  // open alarm and re-raise all of them on the next tick.
  test("an unreadable row is skipped; the rest of the page still lists", async () => {
    const { gh } = client(() => ({
      ok: true,
      json: async () => [
        { number: 5, title: 42 },
        "not an object even slightly",
        { number: 1, title: `${LANE_ALARM_TITLE_PREFIX}neurons-staleness` },
      ],
    }));
    assert.deepEqual(await gh.listOpen(), {
      "neurons-staleness": { issue: 1, updatedAt: null },
    });
  });

  test("opens an issue and returns its number", async () => {
    const { gh, seen } = client(() => ({
      ok: true,
      json: async () => ({ number: 99 }),
    }));
    const alarm = {
      lane: "a",
      kind: "stale" as const,
      since: NOW,
      ticks: 1,
      detail: null,
      age_ms: null,
      cadence_ms: null,
    };
    assert.equal(await gh.open(alarm, "t", "b"), 99);
    assert.equal(seen[0].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(seen[0].init?.body)), {
      title: "t",
      body: "b",
    });
  });

  test("a rejected or numberless create reports null rather than a false success", async () => {
    const denied = client(() => ({ ok: false, json: async () => ({}) }));
    const alarm = {
      lane: "a",
      kind: "stale" as const,
      since: NOW,
      ticks: 1,
      detail: null,
      age_ms: null,
      cadence_ms: null,
    };
    assert.equal(await denied.gh.open(alarm, "t", "b"), null);
    const odd = client(() => ({ ok: true, json: async () => ({}) }));
    assert.equal(await odd.gh.open(alarm, "t", "b"), null);
  });

  test("comments before it closes, so the history carries the reason", async () => {
    const { gh, seen } = client(() => ({ ok: true, json: async () => ({}) }));
    assert.equal(await gh.close(12, "recovered"), true);
    assert.match(seen[0].url, /\/issues\/12\/comments$/);
    assert.equal(seen[1].init?.method, "PATCH");
    assert.deepEqual(JSON.parse(String(seen[1].init?.body)), {
      state: "closed",
      state_reason: "completed",
    });
  });

  test("still closes when the comment fails", async () => {
    // The close is the point. A dropped comment is a worse issue history, not
    // an alarm left open forever.
    let first = true;
    const { gh } = client(() => {
      if (first) {
        first = false;
        throw new Error("comment rejected");
      }
      return { ok: true, json: async () => ({}) };
    });
    assert.equal(await gh.close(12, "recovered"), true);
  });

  test("reports a failed close rather than counting it", async () => {
    const { gh } = client((url) =>
      url.endsWith("/comments")
        ? { ok: true, json: async () => ({}) }
        : { ok: false, json: async () => ({}) },
    );
    assert.equal(await gh.close(12, "recovered"), false);
  });
});

describe("the published lane-alarm feed", () => {
  const base = {
    latest: {},
    runs: {},
    unknownRuns: {},
    observedMaxGap: {},
    nowMs: NOW,
    minStaleMs: LANE_ALARM_MIN_STALE_MS,
  };

  test("a completed range repost clears an alarm after the job is switched off", () => {
    const lane = "chain-repost";
    const span = "#9484619..=#9686000 re-posted";
    const checkedAt = NOW - 36 * HOUR;
    const flapping = { sampled: 24, faulty: 8, since: checkedAt - 24 * HOUR };
    for (const [detail, rate] of [
      [`complete -- ${span}`, null],
      [`complete -- ${span}`, flapping],
      [`complete -- all blocks in ${span}`, null],
      [`complete -- lock event blocks in ${span}`, null],
    ] as const) {
      const feed = buildLaneAlarmFeed({
        ...base,
        latest: {
          [lane]: record({
            lane,
            verdict: "ok",
            checked_at: checkedAt,
            detail,
          }),
        },
        observedMaxGap: { [lane]: 10 * HOUR },
        faultRates: rate ? { [lane]: rate } : {},
      });
      assert.deepEqual(feed.alarms, []);
      assert.match(
        feed.cleared.find((item) => item.key === lane)!.comment,
        /re-posted/,
      );
    }
  });

  test("an idle history tick needs the matching walk receipt to clear", () => {
    const lane = "subnet-history-backfill";
    const idle = record({
      lane,
      verdict: "ok",
      detail: "0 scanned, 0 written, 0 error(s)",
      checked_at: NOW - 12 * HOUR,
    });
    const feed = (tick: LaneHealthRecord) =>
      buildLaneAlarmFeed({
        ...base,
        latest: { [lane]: tick },
        observedMaxGap: { [lane]: 2 * HOUR },
      });
    assert.equal(feed(idle).alarms[0]?.kind, "silent");
    const done = { ...idle, completed_history_block: 9717914 };
    assert.deepEqual(feed(done).alarms, []);
    assert.ok(feed(done).cleared.some((item) => item.key === lane));
    assert.ok(laneExpectsAnotherVerdict({ ...done, verdict: "stale" }));
    assert.ok(laneExpectsAnotherVerdict({ ...done, verdict: "unknown" }));
  });

  test("a later incomplete repost still alarms", () => {
    const lane = "chain-repost";
    const feed = buildLaneAlarmFeed({
      ...base,
      latest: {
        [lane]: record({
          lane,
          verdict: "ok",
          detail: "#9686001 not finalized yet -- waiting",
          checked_at: NOW - 36 * HOUR,
        }),
      },
      observedMaxGap: { [lane]: 10 * HOUR },
    });
    assert.equal(feed.alarms[0]?.key, lane);
    assert.equal(feed.alarms[0]?.kind, "silent");
    assert.equal(
      feed.cleared.some((item) => item.key === lane),
      false,
    );
  });

  test("a missing or failed repost receipt still owes another verdict", () => {
    const lane = "chain-repost";
    assert.equal(
      laneExpectsAnotherVerdict(record({ lane, verdict: "ok", detail: null })),
      true,
    );
    assert.equal(
      laneExpectsAnotherVerdict(
        record({ lane, detail: "complete -- #9484619..=#9686000 re-posted" }),
      ),
      true,
    );
  });

  test("carries each alarming lane with its issue text, and each recovered lane", () => {
    const feed = buildLaneAlarmFeed({
      ...base,
      latest: {
        a: record({ lane: "a" }),
        b: record({ lane: "b", verdict: "ok", detail: "fine" }),
      },
      runs: { a: { since: NOW - 28 * HOUR, ticks: 112 } },
      observedMaxGap: { a: 15 * 60_000 },
    });
    assert.equal(feed.generated_at, new Date(NOW).toISOString());
    assert.equal(feed.alarms.length, 1);
    const [alarm] = feed.alarms;
    assert.equal(alarm.key, "a");
    assert.equal(alarm.lane, "a");
    assert.equal(alarm.kind, "stale");
    assert.equal(alarm.state, "stale");
    assert.equal(alarm.since, new Date(NOW - 28 * HOUR).toISOString());
    assert.equal(alarm.observed_at, new Date(NOW - 1000).toISOString());
    assert.equal(alarm.title, laneAlarmTitle("a"));
    assert.equal(alarm.acknowledge_on_close, false);
    assert.match(alarm.body, /stale/);
    assert.deepEqual(
      feed.cleared.map((c) => c.key),
      ["b", ...RETIRED_LANES],
    );
    assert.equal(
      feed.cleared[0].comment,
      laneAlarmRecoveryComment(
        "b",
        record({ lane: "b", verdict: "ok", detail: "fine" }),
      ),
    );
  });

  test("clears every retired lane, so an issue open when its lane retired closes", () => {
    const [retired] = RETIRED_LANES;
    const feed = buildLaneAlarmFeed({ ...base, latest: {} });
    assert.deepEqual(
      feed.cleared.map((c) => c.key),
      [...RETIRED_LANES],
    );
    const entry = feed.cleared.find((c) => c.key === retired)!;
    assert.equal(entry.lane, retired);
    assert.equal(entry.comment, laneAlarmRetiredComment(retired));
    assert.match(entry.comment, /is retired/);
    // A lane the readers still carry is judged by its verdicts, never cleared
    // as retired: here it is alarming, so it is in neither the retired tail
    // nor the recovered head.
    const live = buildLaneAlarmFeed({
      ...base,
      latest: { [retired]: record({ lane: retired }) },
      runs: { [retired]: { since: NOW - 28 * HOUR, ticks: 112 } },
      observedMaxGap: { [retired]: 15 * 60_000 },
    });
    assert.deepEqual(
      live.alarms.map((a) => a.key),
      [retired],
    );
    assert.ok(!live.cleared.some((c) => c.key === retired));
  });

  test("a dead-letter lane's state moves with its newest observation, and closes by acknowledgement", () => {
    const input = {
      ...base,
      latest: {
        "probe-jobs-dlq": record({
          lane: "probe-jobs-dlq",
          age_ms: null,
          detail: "1 dead-lettered message(s)",
        }),
      },
      runs: { "probe-jobs-dlq": { since: NOW - 28 * HOUR, ticks: 5 } },
      observedMaxGap: { "probe-jobs-dlq": 15 * 60_000 },
    };
    const [alarm] = buildLaneAlarmFeed(input).alarms;
    assert.equal(alarm.acknowledge_on_close, true);
    assert.equal(alarm.state, `stale@${new Date(NOW - 1000).toISOString()}`);
    const later = laneAlarmFeedEntry(
      laneAlarmQualified(input)[0],
      { ...input.latest["probe-jobs-dlq"], checked_at: NOW },
      NOW,
    );
    assert.notEqual(later.state, alarm.state);
  });

  test("clips the text it carries and caps how many alarms one feed holds", () => {
    const lanes = Array.from(
      { length: LANE_ALARM_FEED_MAX_ALARMS + 5 },
      (_, i) => `l${i}`,
    );
    const feed = buildLaneAlarmFeed({
      ...base,
      latest: Object.fromEntries(
        lanes.map((lane) => [
          lane,
          record({ lane, detail: "x".repeat(10_000) }),
        ]),
      ),
      runs: Object.fromEntries(
        lanes.map((lane) => [lane, { since: NOW - 28 * HOUR, ticks: 112 }]),
      ),
      observedMaxGap: Object.fromEntries(
        lanes.map((lane) => [lane, 15 * 60_000]),
      ),
    });
    assert.equal(feed.alarms.length, LANE_ALARM_FEED_MAX_ALARMS);
    for (const alarm of feed.alarms) {
      assert.ok(alarm.body.length <= LANE_ALARM_FEED_MAX_TEXT);
      assert.ok(alarm.body.endsWith("…"));
    }
  });
});

describe("loadLaneAlarmFeed", () => {
  const fresh = {
    generated_at: new Date(NOW - 60_000).toISOString(),
    alarms: [],
    cleared: [{ key: "a", lane: "a", comment: "recovered" }],
  };
  const storeOf = (get: () => Promise<unknown>) => ({
    GENERATED_ARTIFACT_STORE: { get, put: async () => {} },
  });

  test("reads the newest feed under its key, bounded", async () => {
    const asked: unknown[][] = [];
    const feed = await loadLaneAlarmFeed(
      {
        GENERATED_ARTIFACT_STORE: {
          get: async (...args: unknown[]) => {
            asked.push(args);
            return fresh;
          },
          put: async () => {},
        },
      },
      NOW,
    );
    assert.deepEqual(feed, fresh);
    assert.equal(asked.length, 1);
    assert.equal(asked[0][0], LANE_ALARM_FEED_KEY);
    assert.equal(typeof asked[0][1], "number");
  });

  test("every doubt is null, never an empty feed that would read as recovery", async () => {
    assert.equal(await loadLaneAlarmFeed({}, NOW), null);
    assert.equal(await loadLaneAlarmFeed(null, NOW), null);
    assert.equal(
      await loadLaneAlarmFeed(
        storeOf(async () => null),
        NOW,
      ),
      null,
    );
    assert.equal(
      await loadLaneAlarmFeed(
        storeOf(async () => ({ alarms: "no" })),
        NOW,
      ),
      null,
    );
    assert.equal(
      await loadLaneAlarmFeed(
        storeOf(async () => ({
          ...fresh,
          generated_at: new Date(
            NOW - LANE_ALARM_FEED_MAX_AGE_MS - 1,
          ).toISOString(),
        })),
        NOW,
      ),
      null,
    );
    assert.equal(
      await loadLaneAlarmFeed(
        storeOf(async () => ({
          ...fresh,
          generated_at: new Date(NOW + 60_000).toISOString(),
        })),
        NOW,
      ),
      null,
    );
    assert.equal(
      await loadLaneAlarmFeed(
        storeOf(async () => {
          throw new Error("store down");
        }),
        NOW,
      ),
      null,
    );
    // A misconfigured binding throws on selection; still null.
    assert.equal(
      await loadLaneAlarmFeed({ GENERATED_ARTIFACT_STORE: {} }, NOW),
      null,
    );
  });
});

describe("runLaneAlarm", () => {
  /** A GitHub double that records what it was asked to do. */
  function fakeGitHub(
    open: Record<string, LaneAlarmOpenIssue> = {},
    acknowledged: Record<string, number> = {},
  ): LaneAlarmGitHub & {
    opened: string[];
    closed: number[];
    commented: { issue: number; body: string }[];
  } {
    const opened: string[] = [];
    const closed: number[] = [];
    const commented: { issue: number; body: string }[] = [];
    return {
      opened,
      closed,
      commented,
      listOpen: async () => open,
      listAcknowledged: async () => acknowledged,
      open: async (alarm) => {
        opened.push(alarm.lane);
        return 100 + opened.length;
      },
      comment: async (issue, body) => {
        commented.push({ issue, body });
        return true;
      },
      close: async (issue) => {
        closed.push(issue);
        return true;
      },
    };
  }

  /** The store, answering each of its reads with its own rows.
   *
   * The store is the native one (src/lane-health-pg.ts) over the mocked `pg`
   * client, so each read is matched by a SUBSTRING of its own statement. The
   * four fragments below are each unique to one statement: the fault-rate read
   * is the only one selecting `AS sampled`, the run read the only one
   * selecting `AS ticks`, the cadence read the only one selecting
   * `AS max_gap`, and the latest read the only one projecting `v.lane`.
   *
   * `written` collects the verdict INSERTs only. */
  function healthDb(rows: {
    latest?: Record<string, unknown>[];
    runs?: Record<string, unknown>[];
    /** maxGaps rows: `{ lane, n, max_gap }` (#10723). The alarm reads the
     * MAX gap now, not the mean, so this bucket answers that query's shape. */
    maxGap?: Record<string, unknown>[];
    /** faultRates rows: `{ lane, sampled, faulty, since }` (#11488). */
    rates?: Record<string, unknown>[];
  }) {
    const written: Record<string, unknown>[] = [];
    pg.control.queries.length = 0;
    pg.control.rows = null;
    pg.control.failNext = null;
    pg.control.answers = [
      // The rate read also selects `AS since`, so no fragment here matches on
      // that: a fixture that did would hand run rows to the rate reader and
      // quietly make every flapping test a no-op.
      { match: "AS sampled", rows: rows.rates ?? [] },
      { match: "AS ticks", rows: rows.runs ?? [] },
      { match: "AS max_gap", rows: rows.maxGap ?? [] },
      { match: "SELECT v.lane, v.verdict", rows: rows.latest ?? [] },
    ];
    pg.control.onQuery = (q) => {
      if (q.text.includes("INSERT INTO ops.lane_verdicts")) {
        written.push({ sql: q.text, values: q.values });
      }
    };
    return { written, env: pgMockEnv() };
  }

  /** Everything the alarm needs from env other than its store. */
  const TOKEN = { GITHUB_TOKEN: "t" };

  test("opens an issue for a lane stale past the threshold, and records its own tick", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "neurons-staleness",
          verdict: "stale",
          age_ms: 4 * HOUR,
          detail: "partial",
          checked_at: NOW - 1000,
        },
      ],
      runs: [{ lane: "neurons-staleness", since: NOW - 28 * HOUR, ticks: 112 }],
      maxGap: [{ lane: "neurons-staleness", n: 100, max_gap: 15 * 60_000 }],
    });
    const github = fakeGitHub();
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      { github, now: () => NOW, recordException: async () => true },
    );
    assert.equal(out.ok, true);
    assert.equal(out.alarming, 1);
    assert.equal(out.opened, 1);
    assert.deepEqual(github.opened, ["neurons-staleness"]);
    // The reader's own verdict, so a reader that stops is itself visible.
    assert.equal(db.written.length, 1);
    assert.deepEqual(db.written[0].values, [
      "lane-alarm",
      "ok",
      null,
      "1 alarming, 0 recovered, 0 recurred, 1 lanes",
      NOW,
    ]);
  });

  test("A THROWING ACKNOWLEDGEMENT READ ALARMS ANYWAY", async () => {
    // The failure this read is allowed to have. It only ever narrows what gets
    // filed, so a throw costs an extra issue rather than a missed one -- and it
    // is caught into `{}` rather than being allowed to end the tick.
    const db = healthDb({
      latest: [
        {
          lane: "probe-jobs-dlq",
          verdict: "stale",
          age_ms: null,
          detail: "1 dead-lettered message(s)",
          checked_at: NOW - 1000,
        },
      ],
      runs: [{ lane: "probe-jobs-dlq", since: NOW - 28 * HOUR, ticks: 5 }],
      maxGap: [{ lane: "probe-jobs-dlq", n: 100, max_gap: 15 * 60_000 }],
    });
    const github = fakeGitHub();
    github.listAcknowledged = async () => {
      throw new Error("github down");
    };
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      { github, now: () => NOW, recordException: async () => true },
    );
    assert.equal(out.ok, true);
    assert.deepEqual(github.opened, ["probe-jobs-dlq"]);
  });

  test("closes the issue once the lane reports ok", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "neurons-staleness",
          verdict: "ok",
          age_ms: 60_000,
          detail: null,
          checked_at: NOW - 1000,
        },
      ],
      rates: [
        {
          lane: "neurons-staleness",
          sampled: 96,
          faulty: 0,
          since: NOW - 24 * HOUR,
        },
      ],
    });
    const github = fakeGitHub({
      "neurons-staleness": { issue: 4242, updatedAt: NOW },
    });
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      { github, now: () => NOW, recordException: async () => true },
    );
    assert.equal(out.recovered, 1);
    assert.equal(out.closed, 1);
    assert.deepEqual(github.closed, [4242]);
  });

  test("keeps the existing incident when the fresh ok still has an alarming failure rate", async () => {
    const db = healthDb({
      latest: [{ ...record({ lane: "projection-staleness", verdict: "ok" }) }],
      rates: [
        {
          lane: "projection-staleness",
          sampled: 96,
          faulty: 34,
          since: NOW - 24 * HOUR,
        },
      ],
    });
    const github = fakeGitHub({
      "projection-staleness": { issue: 77, updatedAt: NOW },
    });
    const capture = vi.fn(async () => true);
    const out = await runLaneAlarm(db.env, {
      github,
      now: () => NOW,
      recordException: capture,
    });
    assert.equal(out.closed, 0);
    assert.deepEqual(github.closed, []);
    assert.deepEqual(github.opened, []);
    assert.equal(capture.mock.calls.length, 0);
  });

  test("does not close an incident when its fault-rate query fails", async () => {
    const db = healthDb({
      latest: [{ ...record({ lane: "a", verdict: "ok" }) }],
    });
    const onQuery = pg.control.onQuery;
    pg.control.onQuery = (query) => {
      onQuery?.(query);
      if (query.text.includes("AS sampled"))
        throw new Error("history unavailable");
    };
    const github = fakeGitHub({ a: { issue: 77, updatedAt: NOW } });
    const out = await runLaneAlarm(db.env, {
      github,
      now: () => NOW,
      recordException: async () => true,
    });
    assert.equal(out.ok, true);
    assert.equal(out.closed, 0);
    assert.deepEqual(github.closed, []);
  });

  /** A generated-artifact store double holding one previous feed. */
  function feedStore(previous: unknown = null, failPut = false) {
    const puts: { key: string; payload: string }[] = [];
    return {
      puts,
      get: async () => previous,
      put: async (key: string, payload: string) => {
        if (failPut) throw new Error("disk full");
        puts.push({ key, payload });
      },
    };
  }

  const STALE_LANE = {
    latest: [
      {
        lane: "neurons-staleness",
        verdict: "stale",
        age_ms: 4 * HOUR,
        detail: "partial",
        checked_at: NOW - 1000,
      },
    ],
    runs: [{ lane: "neurons-staleness", since: NOW - 28 * HOUR, ticks: 112 }],
    maxGap: [{ lane: "neurons-staleness", n: 100, max_gap: 15 * 60_000 }],
  };

  type Capture = (
    env: unknown,
    event: { errorCode?: string; error: unknown },
  ) => Promise<boolean>;
  const captureFn = () => vi.fn<Capture>(async () => true);
  const laneCaptures = (capture: ReturnType<typeof captureFn>) =>
    capture.mock.calls.filter((call) => call[1].errorCode === "lane_stale")
      .length;

  test("with no token, publishes the feed and announces an alarm only when its state changes", async () => {
    const first = feedStore();
    const capture = captureFn();
    const out = await runLaneAlarm(
      { ...healthDb(STALE_LANE).env, GENERATED_ARTIFACT_STORE: first },
      { now: () => NOW, recordException: capture },
    );
    assert.equal(out.published, true);
    assert.equal(out.delivered, false);
    assert.equal(first.puts.length, 1);
    assert.equal(first.puts[0].key, LANE_ALARM_FEED_KEY);
    const feed = JSON.parse(first.puts[0].payload);
    assert.deepEqual(
      feed.alarms.map((a: { key: string }) => a.key),
      ["neurons-staleness"],
    );
    // No readable previous feed: announced, as before the feed existed.
    assert.equal(laneCaptures(capture), 1);

    // The same finding a tick later is not announced again.
    const again = captureFn();
    await runLaneAlarm(
      {
        ...healthDb(STALE_LANE).env,
        GENERATED_ARTIFACT_STORE: feedStore(feed),
      },
      { now: () => NOW, recordException: again },
    );
    assert.equal(laneCaptures(again), 0);

    // A changed state is.
    const changed = captureFn();
    await runLaneAlarm(
      {
        ...healthDb(STALE_LANE).env,
        GENERATED_ARTIFACT_STORE: feedStore({
          ...feed,
          alarms: feed.alarms.map((a: object) => ({ ...a, state: "silent" })),
        }),
      },
      { now: () => NOW, recordException: changed },
    );
    assert.equal(laneCaptures(changed), 1);
  });

  test("with a GitHub client, announces exactly what it opens, whatever the feed said", async () => {
    const db = healthDb(STALE_LANE);
    const capture = captureFn();
    const github = fakeGitHub();
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env, GENERATED_ARTIFACT_STORE: feedStore() },
      { github, now: () => NOW, recordException: capture },
    );
    assert.equal(out.published, true);
    assert.deepEqual(github.opened, ["neurons-staleness"]);
    assert.equal(laneCaptures(capture), 1);
  });

  test("a failed publish is reported under its own code, and the tick still finishes", async () => {
    const capture = captureFn();
    const out = await runLaneAlarm(
      {
        ...healthDb(STALE_LANE).env,
        GENERATED_ARTIFACT_STORE: feedStore(null, true),
      },
      { now: () => NOW, recordException: capture },
    );
    assert.equal(out.ok, true);
    assert.equal(out.published, false);
    const failed = capture.mock.calls.find(
      (call) =>
        (call[1] as { errorCode?: string }).errorCode ===
        "alarm_feed_unpublished",
    );
    assert.ok(failed);
    assert.match(String((failed[1].error as Error).message), /disk full/);
    assert.equal(laneCaptures(capture), 1);

    // A non-Error rejection, reported by a capture that is itself down.
    const store = feedStore();
    store.put = async () => {
      throw "quota";
    };
    const down = await runLaneAlarm(
      { ...healthDb(STALE_LANE).env, GENERATED_ARTIFACT_STORE: store },
      {
        now: () => NOW,
        recordException: async () => {
          throw new Error("capture down");
        },
      },
    );
    assert.equal(down.ok, true);
    assert.equal(down.published, false);
  });

  test("an unreadable previous feed or a bad binding never ends the tick", async () => {
    const unreadable = feedStore();
    unreadable.get = async () => {
      throw new Error("read failed");
    };
    const capture = captureFn();
    const out = await runLaneAlarm(
      { ...healthDb(STALE_LANE).env, GENERATED_ARTIFACT_STORE: unreadable },
      { now: () => NOW, recordException: capture },
    );
    assert.equal(out.published, true);
    assert.equal(laneCaptures(capture), 1);

    const bad = await runLaneAlarm(
      { ...healthDb(STALE_LANE).env, GENERATED_ARTIFACT_STORE: {} as never },
      { now: () => NOW, recordException: async () => true },
    );
    assert.equal(bad.ok, true);
    assert.equal(bad.published, false);
  });

  // THE END OF THE HOLE THE TOKEN OPENED. A dead-letter lane never reports
  // `ok`, so its issue never closes -- and while it was open the lane was
  // dropped from `fresh`, which meant the first lost message was filed and
  // every one after it was reported NOWHERE. Both channels get it now.
  test("a further dead-letter observation comments on the open issue, and records", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "probe-jobs-dlq",
          verdict: "stale",
          age_ms: null,
          detail: "2 dead-lettered message(s) on probe-jobs-dlq (sn-51)",
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "probe-jobs-dlq", since: NOW - 28 * HOUR, ticks: 4 }],
    });
    const github = fakeGitHub({
      // Last written to an hour ago; the row above landed since.
      "probe-jobs-dlq": { issue: 55, updatedAt: NOW - HOUR },
    });
    const seen: Array<{ errorCode?: string; error?: Error }> = [];
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      {
        github,
        now: () => NOW,
        recordException: async (_env, payload) => {
          seen.push(payload as { errorCode?: string; error?: Error });
          return true;
        },
      },
    );
    assert.equal(out.recurred, 1);
    assert.equal(out.commented, 1);
    assert.equal(github.commented.length, 1);
    assert.equal(github.commented[0].issue, 55);
    assert.match(github.commented[0].body, /sn-51/);
    assert.match(
      github.commented[0].body,
      /reported a dead-letter delivery observation/,
    );
    assert.doesNotMatch(github.commented[0].body, /lost more/);
    // NOT a second issue, and not a close either.
    assert.deepEqual(github.opened, []);
    assert.deepEqual(github.closed, []);
    // Retain the legacy analytics identity while correcting its message.
    assert.deepEqual(
      seen.map((p) => p.errorCode),
      ["lane_lost_again"],
    );
    assert.match(
      seen[0].error!.message,
      /reported another dead-letter delivery observation/,
    );
    assert.doesNotMatch(seen[0].error!.message, /lost more/);
    // And the reader's own verdict counts it, so a tick that only commented
    // does not read as a tick with nothing to report.
    assert.deepEqual(db.written[0].values, [
      "lane-alarm",
      "ok",
      null,
      "0 alarming, 0 recovered, 1 recurred, 1 lanes",
      NOW,
    ]);
  });

  // The GitHub write is the load-bearing half here, so neither a loss with no
  // detail to quote nor a capture pipeline that throws may cost it. Same
  // contract every other write in this file keeps: the second channel failing
  // must not take the first one with it.
  test("a detail-less loss still comments, even when the capture throws", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "sync-batches-dlq",
          verdict: "stale",
          age_ms: null,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "sync-batches-dlq", since: NOW - 28 * HOUR, ticks: 2 }],
    });
    const github = fakeGitHub({
      "sync-batches-dlq": { issue: 55, updatedAt: NOW - HOUR },
    });
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      {
        github,
        now: () => NOW,
        recordException: async () => {
          throw new Error("posthog is down");
        },
      },
    );
    assert.equal(out.commented, 1);
    assert.equal(github.commented.length, 1);
    // No detail means no trailing quote, not a dangling separator.
    assert.doesNotMatch(github.commented[0].body, /--\s*$/m);
  });

  test("a comment GitHub refuses is not counted as delivered", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "probe-jobs-dlq",
          verdict: "stale",
          age_ms: null,
          detail: "1 dead-lettered message(s)",
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "probe-jobs-dlq", since: NOW - 28 * HOUR, ticks: 4 }],
    });
    const github = fakeGitHub({
      "probe-jobs-dlq": { issue: 55, updatedAt: NOW - HOUR },
    });
    github.comment = async () => {
      throw new Error("502 from github");
    };
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      { github, now: () => NOW, recordException: async () => true },
    );
    // Planned, so the finding is still reported; not delivered, so the count
    // stays honest -- the same distinction `opened` draws for a failed create.
    assert.equal(out.recurred, 1);
    assert.equal(out.commented, 0);
  });

  test("an unreadable issue list stops the WRITES, and still records every lane", async () => {
    // The single most damaging thing this could do: treat a failed list as
    // "nothing is open" and re-open every outstanding alarm, every tick.
    //
    // The second most damaging is what the fix for that used to do -- return
    // early, and take the per-lane captures with it. The one failure mode
    // where GitHub is unreachable is exactly when the second channel matters,
    // so the writes stop and the recording does not.
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const github = fakeGitHub();
    github.listOpen = async () => {
      throw new Error("502 from github");
    };
    const seen: Array<{ errorCode?: string }> = [];
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      {
        github,
        now: () => NOW,
        recordException: async (_env, payload) => {
          seen.push(payload as { errorCode?: string });
          return true;
        },
      },
    );
    assert.equal((out as { reason?: string }).reason, "issue_list_unavailable");
    assert.equal((out as { delivered?: boolean }).delivered, false);
    assert.deepEqual(github.opened, [], "nothing was filed blind");
    // ...and the lane was still reported, on the channel that still worked.
    assert.equal(
      seen.filter((p) => p.errorCode === "lane_stale").length,
      1,
      "the alarming lane was still recorded",
    );
    assert.equal(
      seen.filter((p) => p.errorCode === "alarm_list_unavailable").length,
      1,
      "and the dead list reported itself",
    );
  });

  // The same failure through the door the client used to leave open: a non-2xx
  // LIST. It used to flatten to `{}`, which is "no alarms are open" -- so the
  // guard above could never fire on the case that actually happens, and every
  // tick planned a full set of opens against a token that could not create
  // them.
  test("a REFUSED issue list stops the tick too, not just a thrown one", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const github = fakeGitHub();
    github.listOpen = async () => null;
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      { github, now: () => NOW },
    );
    assert.equal((out as { reason?: string }).reason, "issue_list_unavailable");
    assert.deepEqual(github.opened, []);
  });

  // THE ALARM'S ONLY PUSH CHANNEL, CHECKED. `opened` was a number in a return
  // value nothing read: a tick that planned alarms and got none of them
  // accepted was indistinguishable from a quiet one, and production sat in
  // exactly that state -- zero `alarm(lane):` issues ever filed, against days
  // of alarming lanes, while the per-lane events kept firing into PostHog.
  test("an alarm GitHub refuses to open is reported, not counted and dropped", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const github = fakeGitHub();
    github.open = async () => null; // GitHub said no -- 403, 422, anything.
    const seen: Array<{ errorCode?: string; error?: Error }> = [];
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      {
        github,
        now: () => NOW,
        recordException: async (_env, payload) => {
          seen.push(payload as { errorCode?: string; error?: Error });
          return true;
        },
      },
    );
    assert.equal((out as { opened?: number }).opened, 0);
    const undelivered = seen.filter((p) => p.errorCode === "alarm_undelivered");
    assert.equal(undelivered.length, 1, "the dead channel reported itself");
    assert.match(String(undelivered[0].error?.message), /delivered nothing/);
    // Under its OWN fingerprint -- filed as a lane it would read as one more
    // stale producer, when it is the watchdog failing to report at all.
    assert.equal(
      (undelivered[0] as { fingerprintDetail?: string }).fingerprintDetail,
      "delivery",
    );
  });

  test("a telemetry failure never fails the tick that found the dead channel", async () => {
    // The one thing worse than an alarm nobody can see is an alarm that takes
    // the watchdog down with it. Both captures on this path are best-effort.
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const throwing = async () => {
      throw new Error("posthog down");
    };

    // Both captures on this path, because both are `.catch(() => false)` and a
    // swallowed rejection is only safe if something proves it is swallowed.
    const refused = fakeGitHub();
    refused.open = async () => null;
    const a = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      { github: refused, now: () => NOW, recordException: throwing },
    );
    assert.equal((a as { ok?: boolean }).ok, true);
    assert.equal((a as { opened?: number }).opened, 0);

    const unlistable = fakeGitHub();
    unlistable.listOpen = async () => null;
    const b = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      { github: unlistable, now: () => NOW, recordException: throwing },
    );
    assert.equal((b as { ok?: boolean }).ok, true);
    assert.equal((b as { delivered?: boolean }).delivered, false);
  });

  test("a tick that DELIVERS reports nothing extra", async () => {
    // The negative control: the capture above must not fire on a working tick,
    // or it becomes the noise it exists to cut through.
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const seen: Array<{ errorCode?: string }> = [];
    await runLaneAlarm(
      { ...TOKEN, ...db.env },
      {
        github: fakeGitHub(),
        now: () => NOW,
        recordException: async (_env, payload) => {
          seen.push(payload as { errorCode?: string });
          return true;
        },
      },
    );
    assert.deepEqual(
      seen.filter((p) => p.errorCode === "alarm_undelivered"),
      [],
    );
  });

  // ITS OWN SECRET, falling back to the shared one. GITHUB_TOKEN is declared as
  // the upgrade radar's public-READ token; opening an issue needs
  // `issues: write` on this repository, and sharing one credential let the
  // weaker requirement set the ceiling.
  test("prefers LANE_ALARM_GITHUB_TOKEN, and falls back to GITHUB_TOKEN", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    /** Every `authorization` header the run sent, for one env. */
    async function authHeaders(
      env: Record<string, unknown>,
    ): Promise<string[]> {
      const seen: string[] = [];
      const fetchImpl = (async (url: string, init?: RequestInit) => {
        seen.push(
          String((init?.headers as Record<string, string>)?.authorization),
        );
        // An empty issue list, then accept the create.
        return String(url).includes("state=open")
          ? new Response("[]", { status: 200 })
          : new Response(JSON.stringify({ number: 7 }), { status: 201 });
      }) as unknown as typeof fetch;
      await runLaneAlarm(env, { now: () => NOW, fetchImpl });
      return seen;
    }

    const both = await authHeaders({
      GITHUB_TOKEN: "read-only",
      LANE_ALARM_GITHUB_TOKEN: "writer",
      ...db.env,
    });
    assert.ok(both.length > 0, "the run actually called GitHub");
    assert.deepEqual(
      [...new Set(both)],
      ["Bearer writer"],
      "the write-scoped secret wins when both are set",
    );

    const sharedOnly = await authHeaders({
      GITHUB_TOKEN: "read-only",
      ...db.env,
    });
    assert.deepEqual(
      [...new Set(sharedOnly)],
      ["Bearer read-only"],
      "and the shared one still works where it has the scope",
    );
  });

  // A FILE, re-read every tick: a GitHub App installation token lives one hour
  // and is replaced in place, so a value read once at start would be expired
  // within the hour.
  test("LANE_ALARM_GITHUB_TOKEN_FILE is read at every tick and wins over both env tokens", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const dir = mkdtempSync(join(tmpdir(), "lane-alarm-token-"));
    try {
      const file = join(dir, "token");
      const env = {
        GITHUB_TOKEN: "read-only",
        LANE_ALARM_GITHUB_TOKEN: "writer",
        LANE_ALARM_GITHUB_TOKEN_FILE: file,
        ...db.env,
      };
      const seen: string[] = [];
      const fetchImpl = (async (url: string, init?: RequestInit) => {
        seen.push(
          String((init?.headers as Record<string, string>)?.authorization),
        );
        return String(url).includes("state=open")
          ? new Response("[]", { status: 200 })
          : new Response(JSON.stringify({ number: 7 }), { status: 201 });
      }) as unknown as typeof fetch;

      writeFileSync(file, "one\n");
      await runLaneAlarm(env, { now: () => NOW, fetchImpl });
      assert.ok(seen.length > 0, "the run actually called GitHub");
      assert.deepEqual([...new Set(seen)], ["Bearer one"]);

      // Replaced in place between ticks, as an expiring token is.
      seen.length = 0;
      writeFileSync(file, "two");
      await runLaneAlarm(env, { now: () => NOW, fetchImpl });
      assert.deepEqual([...new Set(seen)], ["Bearer two"]);

      assert.deepEqual(await laneAlarmToken(env), { token: "two", file });
      // Without the file setting, the env order is unchanged.
      assert.deepEqual(
        await laneAlarmToken({
          LANE_ALARM_GITHUB_TOKEN: " w ",
          GITHUB_TOKEN: "r",
        }),
        { token: "w", file: null },
      );
      assert.deepEqual(await laneAlarmToken({ GITHUB_TOKEN: "r" }), {
        token: "r",
        file: null,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A named file that yields nothing is NO token -- never the env fallback,
  // which on a deployment that names a file is the weaker credential -- and
  // the refusal names the file, every tick, under its own code.
  test("an unreadable LANE_ALARM_GITHUB_TOKEN_FILE names itself and sends nothing", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const dir = mkdtempSync(join(tmpdir(), "lane-alarm-token-"));
    try {
      const cases: Record<string, string | null> = {
        missing: null,
        empty: " \n",
        split: "one\ntwo",
      };
      for (const [name, body] of Object.entries(cases)) {
        const file = join(dir, name);
        if (body !== null) writeFileSync(file, body);
        const env = {
          GITHUB_TOKEN: "read-only",
          LANE_ALARM_GITHUB_TOKEN: "writer",
          LANE_ALARM_GITHUB_TOKEN_FILE: file,
          ...db.env,
        };
        assert.deepEqual(await laneAlarmToken(env), { token: "", file }, name);

        let fetched = 0;
        const fetchImpl = (async () => {
          fetched += 1;
          return new Response("[]", { status: 200 });
        }) as unknown as typeof fetch;
        const seen: { errorCode?: string; error?: Error }[] = [];
        const out = await runLaneAlarm(env, {
          now: () => NOW,
          fetchImpl,
          recordException: async (_env, payload) => {
            seen.push(payload as { errorCode?: string; error?: Error });
            return true;
          },
        });
        assert.equal(fetched, 0, `${name}: no GitHub call without a token`);
        assert.equal(out.delivered, false, name);
        assert.equal(out.reason, "token_file_unreadable", name);
        const refusals = seen.filter(
          (p) => p.errorCode === "alarm_token_file_unreadable",
        );
        assert.equal(refusals.length, 1, name);
        assert.ok(
          String(refusals[0]!.error?.message).includes(
            `LANE_ALARM_GITHUB_TOKEN_FILE ${file} holds no readable token`,
          ),
          `${name}: the refusal names the file`,
        );
        // The lane itself is still recorded: the second channel survives.
        assert.ok(
          seen.some((p) => p.errorCode === "lane_stale"),
          `${name}: the alarming lane is still recorded`,
        );
      }
      // A capture path that rejects throws nothing out of the tick: the
      // refusal and every lane are best-effort, and the verdict still lands.
      const failing = await runLaneAlarm(
        {
          LANE_ALARM_GITHUB_TOKEN_FILE: join(dir, "missing"),
          ...db.env,
        },
        {
          now: () => NOW,
          recordException: async () => {
            throw new Error("capture down");
          },
        },
      );
      assert.equal(failing.ok, true);
      assert.equal(failing.reason, "token_file_unreadable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("still records the alarm when no token is configured", async () => {
    // Notification degrades to PostHog alone; the tick still runs and the
    // durable verdict still lands.
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const seen: unknown[] = [];
    const out = await runLaneAlarm(db.env, {
      now: () => NOW,
      recordException: async (_env, payload) => {
        seen.push(payload);
        return true;
      },
    });
    assert.equal(out.ok, true);
    assert.equal(out.delivered, false);
    assert.equal(out.opened, 0);
    assert.equal(seen.length, 1);
  });

  // #10673: every alarm in a tick used to fingerprint `watchdog:lane-alarm:Error`,
  // which is also the storm guard's throttle key — so the first alarming lane
  // consumed the window and the rest were dropped as repeats of it. Measured on
  // production: exactly one event per tick for six consecutive hours while this
  // watchdog's own verdict read "4 alarming". Tagging each capture with its lane
  // is what makes the "recorded for every alarm" claim above true.
  test("tags each capture with its lane, so a tick's alarms do not collapse", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "table-freshness",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
        {
          lane: "metagraph",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [
        { lane: "table-freshness", since: NOW - 28 * HOUR, ticks: 100 },
        { lane: "metagraph", since: NOW - 28 * HOUR, ticks: 100 },
      ],
    });
    const seen: {
      error: unknown;
      route?: string | null;
      fingerprintDetail?: string;
    }[] = [];
    await runLaneAlarm(db.env, {
      now: () => NOW,
      recordException: async (_env, payload) => {
        seen.push(payload);
        return true;
      },
    });
    assert.equal(seen.length, 2);
    // The route stays the shared one — it mirrors UsageEvent's vocabulary. It is
    // fingerprintDetail that separates the findings.
    assert.deepEqual(
      seen.map((payload) => payload.route),
      ["watchdog:lane-alarm", "watchdog:lane-alarm"],
    );
    assert.deepEqual(
      [...seen.map((payload) => payload.fingerprintDetail)].sort(),
      ["metagraph", "table-freshness"],
    );
    // Each detail equals the lane named in its own message, so a capture can
    // never be attributed to the wrong lane.
    for (const payload of seen) {
      assert.match(
        String((payload.error as Error).message),
        new RegExp(`^lane ${payload.fingerprintDetail} is `),
      );
    }
  });

  test("counts a rejected create as not opened", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const github = fakeGitHub();
    github.open = async () => {
      throw new Error("rate limited");
    };
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      { github, now: () => NOW, recordException: async () => true },
    );
    assert.equal(out.alarming, 1);
    assert.equal(out.opened, 0);
  });

  test("counts a rejected close as not closed", async () => {
    const db = healthDb({
      latest: [
        { lane: "a", verdict: "ok", age_ms: 1, detail: null, checked_at: NOW },
      ],
      rates: [{ lane: "a", sampled: 96, faulty: 0, since: NOW - 24 * HOUR }],
    });
    const github = fakeGitHub({ a: { issue: 5, updatedAt: NOW } });
    github.close = async () => {
      throw new Error("rate limited");
    };
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      { github, now: () => NOW, recordException: async () => true },
    );
    assert.equal(out.recovered, 1);
    assert.equal(out.closed, 0);
  });

  test("honours an overridden threshold and repo", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 90 * 60_000, ticks: 6 }],
    });
    const calls: string[] = [];
    const out = await runLaneAlarm(
      {
        GITHUB_TOKEN: "t",
        LANE_ALARM_REPO: "o/other",
        LANE_ALARM_MIN_STALE_MS: 2 * HOUR,
        ...db.env,
      },
      {
        now: () => NOW,
        recordException: async () => true,
        fetchImpl: (async (url: string) => {
          calls.push(String(url));
          return { ok: true, json: async () => [] };
        }) as unknown as typeof fetch,
      },
    );
    // 90 minutes is under the overridden 2-hour threshold.
    assert.equal(out.alarming, 0);
    assert.match(calls[0], /\/repos\/o\/other\/issues/);
  });

  test("builds its own GitHub client from the ambient fetch when given none", async () => {
    // The wiring the cron actually uses: no deps at all beyond the clock.
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "ok",
          age_ms: 1,
          detail: null,
          checked_at: NOW - 40 * HOUR,
        },
      ],
      maxGap: [{ lane: "a", n: 50, max_gap: 12 * 60_000 }],
    });
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      calls.push(String(url));
      return {
        ok: true,
        json: async () => (calls.length === 1 ? [] : { number: 7 }),
      };
    }) as unknown as typeof fetch;
    try {
      const out = await runLaneAlarm(
        { ...TOKEN, ...db.env },
        { now: () => NOW, recordException: async () => true },
      );
      // Silent, not stale -- so this also exercises the `lane_silent` code.
      assert.equal(out.alarming, 1);
      assert.equal(out.opened, 1);
    } finally {
      globalThis.fetch = original;
    }
    assert.match(
      calls[0],
      /\/repos\/JSONbored\/metagraphed\/issues\?state=open/,
    );
  });

  test("reports a missing binding rather than throwing", async () => {
    assert.deepEqual(await runLaneAlarm({}), {
      ok: false,
      reason: "no lane_health store bound",
    });
    assert.deepEqual(await runLaneAlarm(null), {
      ok: false,
      reason: "no lane_health store bound",
    });
  });

  test("survives a telemetry sink that rejects", async () => {
    const db = healthDb({
      latest: [
        {
          lane: "a",
          verdict: "stale",
          age_ms: 1,
          detail: null,
          checked_at: NOW,
        },
      ],
      runs: [{ lane: "a", since: NOW - 28 * HOUR, ticks: 100 }],
    });
    const out = await runLaneAlarm(db.env, {
      now: () => NOW,
      recordException: async () => {
        throw new Error("posthog is down");
      },
    });
    assert.equal(out.ok, true);
    assert.equal(out.alarming, 1);
  });

  test("a flapping lane opens with its own error code, not lane_stale", async () => {
    // `lane_flapping` is its own code because it is a different finding: the
    // lane is not down, it is unreliable, and a dashboard that folds the two
    // together cannot tell a broken producer from a flaky one.
    const db = healthDb({
      latest: [
        {
          lane: "chain-detail-staleness",
          verdict: "ok",
          age_ms: 30_000,
          detail: null,
          checked_at: NOW - 60_000,
        },
      ],
      runs: [],
      maxGap: [{ lane: "chain-detail-staleness", n: 96, max_gap: 15 * 60_000 }],
      rates: [
        {
          lane: "chain-detail-staleness",
          sampled: 96,
          faulty: 32,
          since: NOW - 24 * HOUR,
        },
      ],
    });
    const github = fakeGitHub({});
    const seen: Array<{ errorCode?: string }> = [];
    const out = await runLaneAlarm(
      { ...TOKEN, ...db.env },
      {
        github,
        now: () => NOW,
        recordException: async (_env, payload) => {
          seen.push(payload as { errorCode?: string });
          return true;
        },
      },
    );
    assert.equal(out.opened, 1);
    assert.deepEqual(
      seen.map((p) => p.errorCode),
      ["lane_flapping"],
    );
    // The double records the lane it was asked to open; the body itself is
    // asserted directly against laneAlarmIssueBody in the plan tests above.
    assert.deepEqual(github.opened, ["chain-detail-staleness"]);
  });
});

describe("laneAlarmTitle", () => {
  test("is the dedup key, and is stable across ticks", () => {
    assert.equal(
      laneAlarmTitle("neurons-staleness"),
      `${LANE_ALARM_TITLE_PREFIX}neurons-staleness`,
    );
  });
});

describe("the summary a capture carries (#10809)", () => {
  const NOW = 1_760_000_000_000;
  const staleFor = (hours: number, cadenceMs: number | null) => ({
    lane: "neon:validator-nominator-counts",
    kind: "stale" as const,
    since: NOW - hours * 3_600_000,
    ticks: 1,
    detail: "1 statement(s) flushed, 1 failed",
    age_ms: null,
    cadence_ms: cadenceMs,
  });

  test("a stale duration is stated against the cadence that makes it readable", () => {
    // Measured on production 2026-08-11: this lane's figure climbed 1h per hour
    // from 1.4h to 7.9h while NOTHING new failed -- a stale verdict simply ages
    // until the next pass overwrites it. Its producer runs every 24 hours, so
    // 7.9h is a third of one cycle after a single failed flush. The bare
    // duration read as eight hours of a worsening outage, and it was not.
    const summary = laneAlarmSummary(staleFor(7.9, 86_400_000), NOW);
    assert.match(summary, /is stale: /);
    assert.match(
      summary,
      /producer cadence 24\.0h/,
      `the duration needs its unit: ${summary}`,
    );
  });

  test("an uncalibrated lane says only what it measured", () => {
    // No declared producer and too little history to estimate one: inventing a
    // cadence here would be exactly the false precision the alarm's own
    // LANE_ALARM_MIN_CADENCE_SAMPLES rule refuses.
    const summary = laneAlarmSummary(staleFor(7.9, null), NOW);
    assert.match(summary, /is stale: /);
    assert.doesNotMatch(summary, /cadence/);
  });

  test("a dead-letter lane names WHAT was lost, not a cadence", () => {
    // `lane probe-jobs-dlq is stale: 41.0h (producer cadence 1.0h)` reads
    // as forty-one missed cycles and is not that: a DLQ writes `stale` when a
    // message is lost and never writes `ok`, so the duration is "how long ago
    // something was lost and nobody looked". Measured 2026-08-12, that reading
    // worked -- it was triaged as the most urgent lane in the fleet, ahead of
    // six that were genuinely silent.
    const summary = laneAlarmSummary(
      {
        ...staleFor(41, 3_600_000),
        lane: "probe-jobs-dlq",
        detail: "2 dead-lettered message(s) on probe-jobs-dlq (sn-64-x)",
      },
      NOW,
    );
    assert.doesNotMatch(
      summary,
      /cadence/,
      `a DLQ duration is not cycles-behind: ${summary}`,
    );
    assert.match(
      summary,
      /sn-64-x/,
      "the subject IS the diagnosis, and the alarm has been carrying it unread",
    );
  });

  test("a dead-letter lane with no detail still says what it can", () => {
    const summary = laneAlarmSummary(
      { ...staleFor(41, 3_600_000), lane: "probe-jobs-dlq", detail: null },
      NOW,
    );
    assert.match(summary, /lane probe-jobs-dlq is stale: 41\.0h/);
    assert.doesNotMatch(summary, /cadence/);
  });

  test("a producer lane is unaffected by the dead-letter branch", () => {
    // Guards the guard: if the DLQ check widened to every lane, the cadence
    // that #10809 added would silently vanish from the alarms that need it.
    assert.match(
      laneAlarmSummary(staleFor(7.9, 86_400_000), NOW),
      /producer cadence 24\.0h/,
    );
  });

  test("silence is left alone -- its bound already IS the cadence", () => {
    const summary = laneAlarmSummary(
      { ...staleFor(4, 86_400_000), kind: "silent" as const },
      NOW,
    );
    assert.match(summary, /is silent: /);
    assert.doesNotMatch(summary, /cadence/);
  });
});

// Closing a dead-letter alarm re-opened it 26 minutes later (#11293).
//
// #11272 was closed at 08:32 on 2026-08-15 with all three causes fixed and
// verified in production; #11293 was filed at 08:58 naming the SAME losses, the
// newest of which was 07:26. The residue guard is seven days, so left alone
// that is a fresh issue every half hour for a week over a row nothing can
// revise -- and an alarm that files issues about nothing is one that gets muted.
describe("a closed dead-letter alarm is an acknowledgement", () => {
  const LANE = "probe-jobs-dlq";
  const CLOSED_AT = Date.parse("2026-08-15T08:32:00Z");
  const LOSS_AT = Date.parse("2026-08-15T07:26:50Z");
  const NOW = Date.parse("2026-08-15T08:58:00Z");

  const input = (checked_at: number, acknowledged: Record<string, number>) => ({
    latest: {
      [LANE]: {
        lane: LANE,
        verdict: "stale" as const,
        age_ms: null,
        detail: "2 dead-lettered message(s) on probe-jobs-dlq (netuid=108)",
        checked_at,
      },
    },
    runs: { [LANE]: { since: checked_at, ticks: 5 } },
    unknownRuns: {},
    observedMaxGap: { [LANE]: 60 * 60 * 1000 },
    openAlarms: {},
    acknowledged,
    nowMs: NOW,
    minStaleMs: 0,
  });

  test("A LOSS THAT PREDATES THE CLOSE DOES NOT RE-FILE", () => {
    const plan = laneAlarmPlan(input(LOSS_AT, { [LANE]: CLOSED_AT }));
    assert.deepEqual(
      plan.open.map((a) => a.lane),
      [],
    );
  });

  test("A LOSS AFTER THE CLOSE FILES IMMEDIATELY -- this is not a mute", () => {
    // The property that makes acknowledgement different from suppression. The
    // alarm body promises "the next loss after it closes opens a fresh alarm",
    // and that has to stay true on the very next tick.
    const plan = laneAlarmPlan(input(CLOSED_AT + 1, { [LANE]: CLOSED_AT }));
    assert.deepEqual(
      plan.open.map((a) => a.lane),
      [LANE],
    );
  });

  test("no acknowledgement means today's behaviour, not silence", () => {
    // The safe direction when GitHub could not be asked: alarm anyway.
    assert.deepEqual(
      laneAlarmPlan(input(LOSS_AT, {})).open.map((a) => a.lane),
      [LANE],
    );
  });

  test("AN ORDINARY LANE IS NEVER SUPPRESSED BY A CLOSE", () => {
    // Every other lane can say `ok`, so a closed alarm there is either already
    // recovered or genuinely still broken. Suppressing the second would hide an
    // outage somebody closed by mistake -- the opposite failure, and worse.
    const plan = laneAlarmPlan({
      ...input(LOSS_AT, { "chain-detail": CLOSED_AT }),
      latest: {
        "chain-detail": {
          lane: "chain-detail",
          verdict: "stale" as const,
          age_ms: 1,
          detail: "frozen",
          checked_at: LOSS_AT,
        },
      },
      runs: { "chain-detail": { since: LOSS_AT, ticks: 5 } },
      observedMaxGap: { "chain-detail": 60 * 60 * 1000 },
    });
    assert.deepEqual(
      plan.open.map((a) => a.lane),
      ["chain-detail"],
    );
  });
});

describe("flapping: a lane that recovers between episodes (#11488)", () => {
  const base = {
    latest: {},
    runs: {},
    unknownRuns: {},
    observedMaxGap: {},
    openAlarms: {},
    nowMs: NOW,
    minStaleMs: LANE_ALARM_MIN_STALE_MS,
  };

  test("the case this exists for: broken a third of the time, never for an hour", () => {
    // chain-detail-staleness, measured 2026-08-19: 851s behind a 300s threshold
    // for 12.5 minutes, recorded `stale`, opened nothing -- no episode lasted
    // the 45 minutes three consecutive quarter-hourly ticks would need.
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        "chain-detail-staleness": record({ lane: "chain-detail-staleness" }),
      },
      runs: {},
      faultRates: {
        "chain-detail-staleness": {
          sampled: 96,
          faulty: 32,
          since: NOW - 24 * HOUR,
        },
      },
      observedMaxGap: { "chain-detail-staleness": 15 * 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].kind, "flapping");
    assert.equal(plan.open[0].ticks, 32);
    assert.equal(plan.open[0].sampled, 96);
  });

  test("a lane already alarming as STALE is not ALSO reported as flapping", () => {
    // A long unbroken run is 100% faulty by this measure too. The run rule is
    // the better description when it applies; two issues for one fault is the
    // noise this whole file exists to end.
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a" }) },
      runs: { a: { since: NOW - 28 * HOUR, ticks: 112 } },
      faultRates: { a: { sampled: 96, faulty: 96, since: NOW - 24 * HOUR } },
      observedMaxGap: { a: 15 * 60_000 },
    });
    assert.equal(plan.open.length, 1);
    assert.equal(plan.open[0].kind, "stale");
  });

  test("below the threshold does not alarm", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", verdict: "ok" }) },
      faultRates: { a: { sampled: 96, faulty: 8, since: NOW - 24 * HOUR } },
      observedMaxGap: { a: 15 * 60_000 },
    });
    assert.equal(plan.open.length, 0);
  });

  test("a healthy tick cannot close an incident that still qualifies as flapping", () => {
    const lane = "projection-staleness";
    const input = {
      ...base,
      latest: { [lane]: record({ lane, verdict: "ok" }) },
      faultRates: {
        [lane]: { sampled: 96, faulty: 32, since: NOW - 24 * HOUR },
      },
      observedMaxGap: { [lane]: 15 * 60_000 },
    };
    const first = laneAlarmPlan(input);
    assert.deepEqual(
      first.open.map((alarm) => alarm.lane),
      [lane],
    );

    const openAlarms = { [lane]: { issue: 77, updatedAt: NOW } };
    for (let tick = 1; tick <= 4; tick += 1) {
      const nowMs = NOW + tick * 30 * 60_000;
      const next = laneAlarmPlan({
        ...input,
        nowMs,
        latest: { [lane]: record({ lane, verdict: "ok", checked_at: nowMs }) },
        openAlarms,
      });
      assert.deepEqual(next.open, [], "the original incident already exists");
      assert.deepEqual(next.close, [], "the failure rate has not recovered");
    }

    const recovered = laneAlarmPlan({
      ...input,
      openAlarms,
      faultRates: {
        [lane]: { sampled: 96, faulty: 31, since: NOW - 24 * HOUR },
      },
    });
    assert.deepEqual(
      recovered.close.map((entry) => entry.issue),
      [77],
    );
    assert.deepEqual(recovered.open, []);
  });

  test.each(["ok", "unknown"] as const)(
    "a silent lane with a last %s verdict opens only one incident despite its failure rate",
    (verdict) => {
      const plan = laneAlarmPlan({
        ...base,
        latest: {
          a: record({ lane: "a", verdict, checked_at: NOW - 2 * HOUR }),
        },
        faultRates: { a: { sampled: 96, faulty: 32, since: NOW - 24 * HOUR } },
        observedMaxGap: { a: 15 * 60_000 },
      });
      assert.deepEqual(
        plan.open.map((alarm) => alarm.kind),
        ["silent"],
      );
      assert.equal(plan.suppressed, 0);
    },
  );

  test("a missing rate from an attempted history read cannot prove recovery", () => {
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", verdict: "ok" }) },
      faultRates: {},
      openAlarms: { a: { issue: 77, updatedAt: NOW } },
    });
    assert.deepEqual(plan.close, []);
  });

  test("too few samples is an anecdote, not a rate", () => {
    // A daily lane that logged twice, once badly, reads as 50% faulty. That is
    // not a rate and must not open an issue.
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", verdict: "ok" }) },
      faultRates: { a: { sampled: 2, faulty: 1, since: NOW - 24 * HOUR } },
      observedMaxGap: { a: 24 * HOUR },
    });
    assert.equal(plan.open.length, 0);
  });

  test("absent rates behave exactly as before this rule existed", () => {
    // Every existing caller omits `faultRates`. That must be a no-op, not a
    // silent change of behaviour for lanes this rule was never asked about.
    const plan = laneAlarmPlan({
      ...base,
      latest: { a: record({ lane: "a", verdict: "ok" }) },
      observedMaxGap: { a: 15 * 60_000 },
    });
    assert.equal(plan.open.length, 0);
  });

  test("the issue body reports the share rather than asserting it", () => {
    const body = laneAlarmIssueBody(
      {
        lane: "chain-detail-staleness",
        kind: "flapping",
        since: NOW - 24 * HOUR,
        ticks: 32,
        sampled: 96,
        detail: "stale (head_block=8877513)",
        age_ms: 762178,
        cadence_ms: 15 * 60_000,
      },
      NOW,
    );
    assert.ok(body.includes("32 of its last 96 ticks (33%)"));
    assert.ok(body.includes("recovering between each one"));
    assert.ok(body.includes("no active alarm condition"));
    assert.ok(!body.includes("first `ok` verdict"));
  });
});

describe("the flapping predicate", () => {
  const rate = (faulty: number, sampled: number) => ({
    faulty,
    sampled,
    since: NOW - 24 * HOUR,
  });

  test("an open run suppresses it", () => {
    assert.equal(isFlapping(rate(96, 96), true), false);
    assert.equal(isFlapping(rate(96, 96), false), true);
  });

  test("exactly at the threshold alarms", () => {
    const sampled = 96;
    const faulty = Math.ceil(sampled * LANE_ALARM_RATE_THRESHOLD);
    assert.equal(isFlapping(rate(faulty, sampled), false), true);
  });

  test("exactly at the minimum sample count is enough", () => {
    const n = LANE_ALARM_RATE_MIN_SAMPLES;
    assert.equal(isFlapping(rate(n, n), false), true);
    assert.equal(isFlapping(rate(n - 1, n - 1), false), false);
  });

  test("an absent rate is not a fault", () => {
    assert.equal(isFlapping(undefined, false), false);
  });
});

describe("the fault-rate reader", () => {
  test("counts BOTH fault verdicts, and bounds the window with a parameter", async () => {
    // A lane alternating stale and unknown is no more trustworthy than one
    // doing either consistently -- and the run rule, keyed on a single verdict,
    // sees two short runs and alarms on neither.
    // The statement is the native store's own (src/lane-health-pg.ts), read
    // here through that store so the reader and its SQL are checked together.
    const seen: { sql?: string; values?: unknown[] } = {};
    const read = {
      query: async (sql: string, values?: unknown[]) => {
        seen.sql = sql;
        seen.values = values;
        return [{ lane: "a", sampled: 96, faulty: 32, since: NOW - HOUR }];
      },
    };
    const rates = await loadLaneFaultRates(
      createPgLaneHealth({ read, producer: read } as never),
      NOW - 24 * HOUR,
    );
    assert.match(seen.sql ?? "", /verdict IN \('stale', 'unknown'\)/);
    assert.match(
      seen.sql ?? "",
      /checked_at >= ops\.ms_instant\(\$1::bigint\)/,
    );
    assert.deepEqual(seen.values, [NOW - 24 * HOUR]);
    assert.deepEqual(rates.a, { sampled: 96, faulty: 32, since: NOW - HOUR });
  });

  test("a reader that throws returns {} rather than stopping the tick", async () => {
    const rates = await loadLaneFaultRates(
      {
        faultRates: async () => {
          throw new Error("db down");
        },
      },
      NOW - 24 * HOUR,
    );
    assert.deepEqual(rates, {});
  });

  test("no db is {}", async () => {
    assert.deepEqual(await loadLaneFaultRates(null, NOW), {});
  });
});

describe("flapping edge cases", () => {
  const base = {
    latest: {},
    runs: {},
    unknownRuns: {},
    observedMaxGap: {},
    openAlarms: {},
    nowMs: NOW,
    minStaleMs: LANE_ALARM_MIN_STALE_MS,
  };

  test('a rate row with no lane name is skipped, not stored under ""', async () => {
    const rates = await loadLaneFaultRates(
      {
        faultRates: async () => [
          { lane: null, sampled: 96, faulty: 96, since: NOW },
          { lane: "a", sampled: 96, faulty: 32, since: NOW },
        ],
      },
      NOW - 24 * HOUR,
    );
    assert.deepEqual(Object.keys(rates), ["a"]);
  });

  test("a rate with no matching latest verdict is left to the silence loop", () => {
    // The two reads disagree -- rows in the window but no newest verdict. This
    // loop must not invent one; a lane that stopped reporting is the silence
    // loop's finding.
    const plan = laneAlarmPlan({
      ...base,
      latest: {},
      faultRates: {
        ghost: { sampled: 96, faulty: 96, since: NOW - 24 * HOUR },
      },
    });
    assert.equal(plan.open.filter((a) => a.kind === "flapping").length, 0);
  });

  test("a stale-dated verdict is residue, not a flap", () => {
    // Same bound the stale loop applies: a verdict older than the max age is
    // left over from a lane nobody reads any more. An uncalibrated cadence
    // leaves it to the flapping age guard rather than qualifying as silent.
    const plan = laneAlarmPlan({
      ...base,
      latest: {
        a: record({
          lane: "a",
          verdict: "ok",
          checked_at: NOW - 30 * 24 * HOUR,
        }),
      },
      faultRates: { a: { sampled: 96, faulty: 96, since: NOW - 24 * HOUR } },
    });
    assert.deepEqual(plan.open, []);
  });

  test("a flapping alarm with no sample count reports 0%, never NaN", () => {
    // `sampled` is optional on the shape, so the body must not divide by
    // undefined and publish `NaN%` into an issue title someone reads at 3am.
    const body = laneAlarmIssueBody(
      {
        lane: "a",
        kind: "flapping",
        since: NOW - 24 * HOUR,
        ticks: 3,
        detail: null,
        age_ms: null,
        cadence_ms: null,
      },
      NOW,
    );
    assert.ok(body.includes("(0%)"));
    assert.ok(!body.includes("NaN"));
  });
});
