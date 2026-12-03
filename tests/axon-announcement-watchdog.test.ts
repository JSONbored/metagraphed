// #11328: a subnet's miners stopping announcing an axon.
//
// The fixtures are the REAL measured series, taken from production Neon on
// 2026-08-15 over 37 retained days. That matters here more than usual, because
// the detector's shape was chosen by those numbers: SN25's collapse begins with
// a 26% step that no day-over-day threshold catches, and SN103 looks like the
// largest axon event in the window while actually being a subnet turning over.
// A synthetic fixture would have agreed with whatever was implemented.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";

const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import { pgMockEnv as readStoreEnv } from "./helpers/pg-mock.ts";
import { createPgAxonTransition } from "../src/axon-transition-pg.ts";
import {
  AXON_BASELINE_FLOOR,
  AXON_FLEET_WIDE_FLAGS,
  AXON_MAX_LISTED,
  axonDetail,
  evaluateAxonAnnouncements,
  evaluateSubnetAxons,
  groupAxonDays,
  isFleetWide,
  classifyAxonMechanism,
  loadAxonLossMechanisms,
  isoDaysAgo,
  medianOf,
  runAxonAnnouncementWatchdog,
  type AxonDay,
  type AxonFinding,
} from "../src/axon-announcement-watchdog.ts";
import {
  isRoutableAxon,
  splitAxon,
  ROUTABLE_AXON_SQL,
} from "../src/axon-routable.ts";

/** Days at a uniform width, oldest first. */
const flat = (n: number, withAxon: number, neurons = 256): AxonDay[] =>
  Array.from({ length: n }, (_, i) => ({
    date: `2026-08-${String(i + 1).padStart(2, "0")}`,
    withAxon,
    neurons,
  }));

/** The read store over the pg double, so a suite's scripted answers reach
 * the reads below. */
const mockRead = () =>
  (
    readStoreEnv().NATIVE_READ_STORE as {
      store: Parameters<typeof createPgAxonTransition>[0]["read"];
    }
  ).store;

const pgLaneDb = () => ({
  query: (t: string, v?: unknown[]) => mockRead().query(t, v ?? []),
});

/** The env the watchdog runs under: the composed axon-transition store over
 * the pg double -- the one source it reads -- beside a read store that serves
 * every table, so a fallback to the Neon `neuron_daily` table would still be
 * reachable and is caught by `neuronDailyReads` rather than by its absence. */
const pgMockEnv = () => ({
  ...readStoreEnv(),
  AXON_TRANSITION_STORE: createPgAxonTransition({ read: mockRead() }),
});

/** The day-count read the watchdog runs over the native readings. */
const DAY_COUNTS = /AS neurons FROM/;

/** Statements that named the Neon `neuron_daily` table (the native readings'
 * `app.neuron_daily_members` and documents are other relations). */
const neuronDailyReads = () =>
  pg.control.queries.filter((q) => /\bneuron_daily\b/.test(q.text));

const then = (base: AxonDay[], ...tail: [number, number][]): AxonDay[] => [
  ...base,
  ...tail.map(([withAxon, neurons], i) => ({
    date: `2026-09-${String(i + 1).padStart(2, "0")}`,
    withAxon,
    neurons,
  })),
];

describe("medianOf", () => {
  test("odd and even lengths", () => {
    assert.equal(medianOf([3, 1, 2]), 2);
    assert.equal(medianOf([4, 1, 3, 2]), 2.5);
  });

  test("empty is null, not zero", () => {
    // Zero would read as "the subnet had no axons", which is a measurement.
    assert.equal(medianOf([]), null);
    assert.equal(medianOf([Number.NaN]), null);
  });

  test("non-finite values are dropped, not propagated", () => {
    assert.equal(medianOf([1, Number.NaN, 3, Number.POSITIVE_INFINITY]), 2);
  });

  test("the caller's array is not reordered", () => {
    const input = [3, 1, 2];
    medianOf(input);
    assert.deepEqual(input, [3, 1, 2]);
  });
});

describe("evaluateSubnetAxons — the real incidents", () => {
  test("SN101: 223 steady, then 129 and held (the filed case)", () => {
    const series = then(flat(8, 223), [129, 256]);
    const f = evaluateSubnetAxons(101, series);
    assert.ok(f, "SN101's drop is a finding");
    // The pure evaluator is given no per-UID rows, so it cannot name a
    // mechanism -- only the enrichment can, and SN101 is the one subnet that
    // really is withdrawal (64/75 same-hotkey, measured 2026-08-16).
    assert.equal(f.kind, "mechanism-unknown");
    assert.equal(f.withAxon, 129);
    assert.equal(f.baseline, 223);
    assert.ok(f.ratio < 0.6);
  });

  test("SN25: the GRADUAL collapse a day-over-day test misses", () => {
    // 80 -> 59 is a 26% step. Against the trailing baseline the 21 is caught,
    // which is the whole reason the baseline form was chosen.
    const series = then(flat(8, 80), [59, 256], [21, 256]);
    const f = evaluateSubnetAxons(25, series);
    assert.ok(f, "SN25's decline is caught against baseline");
    assert.equal(f.withAxon, 21);
    assert.equal(f.kind, "mechanism-unknown");
  });

  test("the first 26% step alone is NOT flagged", () => {
    // The other side of the same boundary: a detector that fired here would
    // fire on ordinary movement, whose 5th percentile is a 2% drop.
    assert.equal(evaluateSubnetAxons(25, then(flat(8, 80), [59, 256])), null);
  });

  test("SN103: neurons collapsed too, so it is turnover, not withdrawal", () => {
    // 252 -> 0 axons looks like the largest axon event in the window. It is a
    // subnet that emptied: 256 -> 2 neurons on the same day.
    const series = then(flat(8, 252, 256), [0, 2]);
    const f = evaluateSubnetAxons(103, series);
    assert.ok(f);
    assert.equal(f.kind, "subnet-turned-over");
    assert.equal(f.neurons, 2);
    assert.equal(f.neuronBaseline, 256);
  });

  test("a steady subnet is not a finding", () => {
    assert.equal(evaluateSubnetAxons(1, flat(9, 200)), null);
  });
});

describe("evaluateSubnetAxons — what it refuses to measure", () => {
  test("a baseline under the floor is skipped rather than flagged", () => {
    // Without this the list is dominated by subnets where a 30% move is three
    // miners. Floor-1 so the boundary itself is exercised.
    const series = then(flat(8, AXON_BASELINE_FLOOR - 1), [0, 256]);
    assert.equal(evaluateSubnetAxons(7, series), null);
  });

  test("a baseline exactly at the floor IS measured", () => {
    const series = then(flat(8, AXON_BASELINE_FLOOR), [0, 256]);
    assert.ok(evaluateSubnetAxons(7, series));
  });

  test("too little history is null, never a clean verdict", () => {
    assert.equal(evaluateSubnetAxons(1, []), null);
    assert.equal(evaluateSubnetAxons(1, flat(1, 200)), null);
    assert.equal(
      evaluateSubnetAxons(1, undefined as unknown as AxonDay[]),
      null,
    );
  });

  test("a non-finite latest reading is null", () => {
    const series = then(flat(8, 200));
    series.push({ date: "2026-09-09", withAxon: Number.NaN, neurons: 256 });
    assert.equal(evaluateSubnetAxons(1, series), null);
  });

  test("a neuron baseline under the floor cannot claim turnover", () => {
    // Axons collapse while the neuron count is too small to judge: the finding
    // stands, but it must not assert the subnet turned over.
    const series = [
      ...Array.from({ length: 8 }, (_, i) => ({
        date: `2026-08-0${i + 1}`,
        withAxon: 40,
        neurons: 5,
      })),
      { date: "2026-09-01", withAxon: 2, neurons: 1 },
    ];
    const f = evaluateSubnetAxons(9, series);
    assert.ok(f);
    assert.equal(f.kind, "mechanism-unknown");
  });
});

describe("the fleet-wide guard", () => {
  const finding = (netuid: number): AxonFinding => ({
    netuid,
    date: "2026-08-15",
    withAxon: 1,
    baseline: 100,
    ratio: 0.01,
    neurons: 256,
    neuronBaseline: 256,
    // Null counts and `announcements-withdrawn` cannot co-occur any more --
    // that kind is only reachable through a successful mechanism read.
    kind: "mechanism-unknown",
    lossesViaReuse: null,
    lossesSameHotkey: null,
    lossesMovedUnroutable: null,
    lossesDistinctIps: null,
  });

  test("three subnets is the observed independent maximum, so not fleet-wide", () => {
    assert.equal(isFleetWide([finding(1), finding(2), finding(3)]), false);
  });

  test("at the threshold it IS fleet-wide", () => {
    const many = Array.from({ length: AXON_FLEET_WIDE_FLAGS }, (_, i) =>
      finding(i),
    );
    assert.equal(isFleetWide(many), true);
  });

  test("nothing flagged is not fleet-wide", () => {
    assert.equal(isFleetWide([]), false);
  });

  test("measured churn does not manufacture or enlarge a capture cluster", () => {
    const churn = Array.from({ length: AXON_FLEET_WIDE_FLAGS }, (_, i) => ({
      ...finding(i + 1),
      kind: "churn-replaced" as const,
      lossesViaReuse: 50,
      lossesSameHotkey: 0,
    }));
    assert.equal(isFleetWide(churn), false);
    assert.equal(isFleetWide([...churn, finding(101)]), false);
    assert.equal(
      isFleetWide([
        ...churn,
        ...Array.from({ length: AXON_FLEET_WIDE_FLAGS }, (_, i) =>
          finding(i + 101),
        ),
      ]),
      true,
      "churn cannot hide four remaining unexplained drops",
    );
  });

  test("subnets emptying together remain capture suspects", () => {
    assert.equal(
      isFleetWide(
        Array.from({ length: AXON_FLEET_WIDE_FLAGS }, (_, i) => ({
          ...finding(i + 1),
          kind: "subnet-turned-over" as const,
          neurons: 2,
        })),
      ),
      true,
    );
  });

  test("drops on different capture days do not manufacture a simultaneous cluster", () => {
    const suspects = Array.from({ length: AXON_FLEET_WIDE_FLAGS }, (_, i) => ({
      ...finding(i + 1),
      date: `2026-08-${15 + i}`,
    }));
    assert.equal(isFleetWide(suspects), false);
    assert.equal(
      isFleetWide([...suspects, finding(101), finding(102), finding(103)]),
      true,
      "four unexplained drops on one day still meet the unchanged threshold",
    );
  });
});

describe("evaluateAxonAnnouncements and axonDetail", () => {
  test("worst ratio first, and only subnets with findings", () => {
    const bySubnet = new Map<number, AxonDay[]>([
      [101, then(flat(8, 223), [129, 256])],
      [1, flat(9, 200)],
      [103, then(flat(8, 252), [0, 2])],
    ]);
    const found = evaluateAxonAnnouncements(bySubnet);
    assert.deepEqual(
      found.map((f) => f.netuid),
      [103, 101],
      "sorted by severity, and the healthy subnet is absent",
    );
  });

  test("equal ratios fall back to netuid so the order is stable", () => {
    const bySubnet = new Map<number, AxonDay[]>([
      [9, then(flat(8, 100), [10, 256])],
      [2, then(flat(8, 100), [10, 256])],
    ]);
    assert.deepEqual(
      evaluateAxonAnnouncements(bySubnet).map((f) => f.netuid),
      [2, 9],
    );
  });

  test("an empty detail says so rather than reading as an empty finding", () => {
    assert.equal(axonDetail([]), "no subnet below baseline");
  });

  test("detail names the counts and calls out turnover", () => {
    const bySubnet = new Map<number, AxonDay[]>([
      [103, then(flat(8, 252), [0, 2])],
    ]);
    const detail = axonDetail(evaluateAxonAnnouncements(bySubnet));
    assert.match(detail, /SN103 0\/252 axons/);
    assert.match(detail, /the subnet turned over/);
  });

  test("a long list is bounded and says how many it withheld", () => {
    const bySubnet = new Map<number, AxonDay[]>();
    for (let i = 0; i < AXON_MAX_LISTED + 3; i += 1) {
      bySubnet.set(i + 1, then(flat(8, 100), [10 + i, 256]));
    }
    const detail = axonDetail(evaluateAxonAnnouncements(bySubnet));
    assert.match(detail, /\(\+3 more\)/);
  });
});

describe("groupAxonDays", () => {
  test("groups by netuid and sorts oldest first regardless of row order", () => {
    const grouped = groupAxonDays([
      { netuid: 5, date: "2026-08-02", with_axon: 2, neurons: 10 },
      { netuid: 5, date: "2026-08-01", with_axon: 1, neurons: 10 },
      { netuid: 6, date: "2026-08-01", with_axon: 9, neurons: 10 },
    ]);
    assert.deepEqual(
      grouped.get(5)?.map((d) => d.date),
      ["2026-08-01", "2026-08-02"],
    );
    assert.equal(grouped.get(6)?.length, 1);
  });

  test("unusable rows are dropped rather than defaulted into the series", () => {
    const grouped = groupAxonDays([
      { netuid: "nope", date: "2026-08-01", with_axon: 1, neurons: 1 },
      { netuid: 5, date: "", with_axon: 1, neurons: 1 },
      { netuid: 5, date: "2026-08-01", with_axon: "x", neurons: 1 },
      { netuid: 5, date: "2026-08-02", with_axon: 1, neurons: 1 },
    ]);
    assert.equal(grouped.size, 1);
    assert.equal(grouped.get(5)?.length, 1);
  });

  test("COUNT(*) arrives as a STRING from Postgres and is still counted", () => {
    // Verified against production Neon 2026-08-15: `COUNT(*)` is int8, and the
    // driver hands int8 back as a string. A reader that compared these without
    // coercing would silently measure nothing -- every ratio would be NaN and
    // `NaN < 0.7` is false, so the watchdog would report a permanently clean
    // sweep. See tests/pg-int8-shape.test.ts for the same trap elsewhere.
    const grouped = groupAxonDays([
      { netuid: 101, date: "2026-08-01", with_axon: "223", neurons: "256" },
    ]);
    assert.deepEqual(grouped.get(101), [
      { date: "2026-08-01", withAxon: 223, neurons: 256 },
    ]);
  });

  test("a string-typed series still produces a finding end to end", () => {
    // The composed version of the above: the failure mode is silence, so the
    // assertion has to be that something IS found.
    const rows = [
      ...Array.from({ length: 8 }, (_, i) => ({
        netuid: 101,
        date: `2026-08-0${i + 1}`,
        with_axon: "223",
        neurons: "256",
      })),
      { netuid: 101, date: "2026-08-09", with_axon: "129", neurons: "256" },
    ];
    const found = evaluateAxonAnnouncements(groupAxonDays(rows));
    assert.equal(found.length, 1);
    assert.equal(found[0].withAxon, 129);
    assert.equal(found[0].baseline, 223);
  });

  test("a null row set is empty, not a throw", () => {
    assert.equal(
      groupAxonDays(null as unknown as Record<string, unknown>[]).size,
      0,
    );
  });
});

describe("the defensive fallbacks, each exercised", () => {
  // These are the paths that only run when something upstream is already
  // malformed. Untested, they are where a watchdog quietly starts measuring
  // nothing — so each one gets its own case rather than being assumed.

  test("absent columns default rather than producing NaN rows", () => {
    // A row missing with_axon/neurons entirely (a schema change, a partial
    // projection) reads as zero rather than NaN. NaN would make every ratio
    // NaN, and `NaN < 0.7` is false — a permanently clean sweep.
    const grouped = groupAxonDays([{ netuid: 5, date: "2026-08-01" }]);
    assert.deepEqual(grouped.get(5), [
      { date: "2026-08-01", withAxon: 0, neurons: 0 },
    ]);
  });

  test("an absent date is skipped, not coerced to the string 'undefined'", () => {
    assert.equal(groupAxonDays([{ netuid: 5 }]).size, 0);
  });

  test("a neuron baseline that cannot be measured does not claim turnover", () => {
    // Every neuron reading in the window is unusable, so the median is null and
    // the fallback is 0 — which must NOT be read as "neurons collapsed to zero".
    const series: AxonDay[] = [
      ...Array.from({ length: 8 }, (_, i) => ({
        date: `2026-08-0${i + 1}`,
        withAxon: 100,
        neurons: Number.NaN,
      })),
      { date: "2026-09-01", withAxon: 10, neurons: 256 },
    ];
    const f = evaluateSubnetAxons(11, series);
    assert.ok(f);
    assert.equal(f.neuronBaseline, 0);
    assert.equal(
      f.kind,
      "mechanism-unknown",
      "an unmeasurable neuron baseline cannot assert the subnet turned over",
    );
  });

  test("a non-Error thrown by the store is still reported", async () => {
    pg.control.queries.length = 0;
    pg.control.answers.length = 0;
    pg.control.failNext = "connection went away" as unknown as Error;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => 1000,
      recordException: (async () => true) as never,
    })) as { ok: boolean; detail: string };
    assert.equal(result.ok, false);
    assert.match(result.detail, /connection went away/);
  });

  test("a failing exception recorder does not take the verdict down with it", async () => {
    // The verdict write is the durable half. A telemetry outage must not stop
    // it, which is the same contract recordLaneVerdict promises its callers.
    pg.control.queries.length = 0;
    pg.control.answers.length = 0;
    pg.control.answers.push({
      match: DAY_COUNTS,
      rows: [
        ...Array.from({ length: 8 }, (_, i) => ({
          netuid: 101,
          date: `2026-08-0${i + 1}`,
          with_axon: 223,
          neurons: 256,
        })),
        { netuid: 101, date: "2026-08-09", with_axon: 129, neurons: 256 },
      ],
    });
    pg.control.answers.push({ match: /.*/, rows: [] });
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => 1000,
      recordException: (async () => {
        throw new Error("posthog down");
      }) as never,
    })) as { ok: boolean; alerted: boolean };
    assert.equal(result.ok, true);
    assert.equal(result.alerted, true);
    assert.ok(
      pg.control.queries.some((q) =>
        q.text.includes("INSERT INTO ops.lane_verdicts"),
      ),
      "the verdict landed even though the exception capture threw",
    );
  });

  test("runs with no deps at all, taking its own clock and recorder", async () => {
    // The production call site passes none of them.
    pg.control.queries.length = 0;
    pg.control.answers.length = 0;
    pg.control.answers.push({ match: /.*/, rows: [] });
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv())) as {
      ok: boolean;
      alerted: boolean;
    };
    assert.equal(result.ok, true);
    assert.equal(result.alerted, false);
  });
});

describe("isoDaysAgo", () => {
  test("returns a snapshot_date-shaped string", () => {
    assert.equal(
      isoDaysAgo(Date.parse("2026-08-15T12:00:00Z"), 8),
      "2026-08-07",
    );
  });

  test("a broken clock degrades to now rather than producing NaN", () => {
    assert.match(isoDaysAgo(Number.NaN, 8), /^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("the watchdog tick", () => {
  beforeEach(() => {
    pg.control.queries.length = 0;
    pg.control.answers.length = 0;
    pg.control.rows = null;
    pg.control.failNext = null;
  });

  const answerWith = (rows: Record<string, unknown>[]) => {
    pg.control.answers.push({ match: DAY_COUNTS, rows });
    pg.control.answers.push({ match: /.*/, rows: [] });
  };

  const recordedVerdict = () => {
    const insert = pg.control.queries.find((q) =>
      q.text.includes("INSERT INTO ops.lane_verdicts"),
    );
    assert.ok(insert, "the tick recorded a verdict");
    return {
      lane: insert.values[0],
      verdict: insert.values[1],
      detail: insert.values[3],
    };
  };

  const rowsFor = (netuid: number, series: AxonDay[]) =>
    series.map((d) => ({
      netuid,
      date: d.date,
      with_axon: d.withAxon,
      neurons: d.neurons,
    }));

  test("records `stale` and NAMES the subnet when axons collapse", async () => {
    answerWith(rowsFor(101, then(flat(8, 223), [129, 256])));
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => 1000,
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as { ok: boolean; alerted: boolean; fleet_wide: boolean };

    assert.equal(result.ok, true);
    assert.equal(result.alerted, true);
    assert.equal(result.fleet_wide, false);
    const v = recordedVerdict();
    assert.equal(v.lane, "axon-announcement");
    assert.equal(v.verdict, "stale");
    assert.match(String(v.detail), /SN101 129\/223 axons/);
    assert.equal(
      (captured as unknown as { errorCode: string }).errorCode,
      "axon_announcements_dropped",
    );
    assert.equal(
      (captured as unknown as { route: string }).route,
      "watchdog:axon-announcement",
      "the route is NOT a lane-alarm or -staleness shape, so it still pages",
    );
  });

  test("records `ok` when nothing moved", async () => {
    answerWith(rowsFor(1, flat(9, 200)));
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => 1000,
      recordException: (async () => true) as never,
    })) as { alerted: boolean };
    assert.equal(result.alerted, false);
    assert.equal(recordedVerdict().verdict, "ok");
    assert.match(String(recordedVerdict().detail), /no subnet below baseline/);
  });

  test("many subnets at once is reported as OUR capture, not their outage", async () => {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < AXON_FLEET_WIDE_FLAGS; i += 1) {
      rows.push(...rowsFor(i + 1, then(flat(8, 100), [5, 256])));
    }
    answerWith(rows);
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => 1000,
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as { fleet_wide: boolean };

    assert.equal(result.fleet_wide, true);
    assert.equal(
      (captured as unknown as { errorCode: string }).errorCode,
      "axon_capture_suspect",
      "a different code, because it sends a reader to the poller not to a subnet",
    );
    assert.match(
      String((captured as unknown as { error: Error }).error.message),
      /capture failing rather than as subnets going dark/,
    );
  });

  test("a failing read is reported, not rendered as a clean sweep", async () => {
    pg.control.failNext = new Error("connection reset");
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => 1000,
      recordException: (async () => true) as never,
    })) as { ok: boolean; reason: string; detail: string };
    assert.equal(result.ok, false);
    assert.equal(result.reason, "query_failed");
    assert.match(result.detail, /connection reset/);
    assert.equal(recordedVerdict().verdict, "stale");
    assert.match(
      String(recordedVerdict().detail),
      /query failed: connection reset/,
    );
  });

  test("declines rather than reporting a clean sweep with no store", async () => {
    const result = (await runAxonAnnouncementWatchdog(undefined, {
      now: () => 1000,
      recordException: (async () => true) as never,
    })) as { ok: boolean; reason: string };
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no store bound");
  });

  test("the window it asks for covers the baseline plus the day under test", async () => {
    answerWith(rowsFor(1, flat(9, 200)));
    await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-15T12:00:00Z"),
      recordException: (async () => true) as never,
    });
    const read = pg.control.queries.find((q) => DAY_COUNTS.test(q.text));
    assert.ok(read);
    assert.equal(read.values[0], "2026-08-07");
  });

  test("it reads the native axon readings, never the Neon `neuron_daily` table", async () => {
    answerWith(rowsFor(1, flat(9, 200)));
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-15T12:00:00Z"),
      recordException: (async () => true) as never,
    })) as { ok: boolean };
    assert.equal(result.ok, true);
    assert.ok(pg.control.queries.some((q) => DAY_COUNTS.test(q.text)));
    assert.deepEqual(neuronDailyReads(), []);
  });

  test("a read store without the axon-transition store is no store", async () => {
    // The old portable arm read `FROM neuron_daily` through this read store,
    // a relation no migration creates.
    answerWith(rowsFor(1, flat(9, 200)));
    const result = (await runAxonAnnouncementWatchdog(readStoreEnv(), {
      now: () => 1000,
      recordException: (async () => true) as never,
    })) as { ok: boolean; reason: string };
    assert.equal(result.ok, false);
    assert.equal(result.reason, "no store bound");
    assert.deepEqual(pg.control.queries, []);
  });
});

describe("mechanism — WHAT happened, not just how much (#11369)", () => {
  // Measured 2026-08-16 over the watchdog's own 8-day window, per UID:
  //   SN25   via_reuse 67  same_hotkey  0   -> churn
  //   SN102  via_reuse 43  same_hotkey  0   -> churn
  //   SN101  via_reuse 64  same_hotkey 75   -> withdrawal
  // SN101 is the #11328 case and must stay `announcements-withdrawn`; the other
  // two had ZERO miners stop announcing, so calling them withdrawal asserted
  // the opposite of what happened.

  test("all losses via UID reuse is churn, not withdrawal", () => {
    assert.equal(
      classifyAxonMechanism(
        { viaReuse: 67, sameHotkey: 0 },
        "announcements-withdrawn",
      ),
      "churn-replaced",
    );
  });

  test("a majority of same-hotkey stops stays withdrawal (the SN101 shape)", () => {
    assert.equal(
      classifyAxonMechanism(
        { viaReuse: 64, sameHotkey: 75 },
        "announcements-withdrawn",
      ),
      "announcements-withdrawn",
    );
  });

  test("a tie resolves to withdrawal — the reading that asks for a human", () => {
    assert.equal(
      classifyAxonMechanism(
        { viaReuse: 5, sameHotkey: 5 },
        "announcements-withdrawn",
      ),
      "announcements-withdrawn",
    );
  });

  test("UNMEASURED keeps the default rather than guessing EITHER reading", () => {
    // Churn is the reading that does NOT send anyone looking, so inferring it
    // from an absent measurement would turn an unread number into an all-clear.
    // Withdrawal is no safer: it NAMES a cause, and the caller's default is
    // `mechanism-unknown` precisely so a failed read cannot publish one.
    for (const counts of [
      { viaReuse: null, sameHotkey: 3 },
      { viaReuse: 3, sameHotkey: null },
      { viaReuse: null, sameHotkey: null },
    ]) {
      assert.equal(
        classifyAxonMechanism(counts, "mechanism-unknown"),
        "mechanism-unknown",
      );
    }
  });

  test("a read that explains nothing is unknown, not withdrawal", () => {
    // Distinct from the failure above: this read SUCCEEDED and found no
    // transition of either shape. Same claim -- we cannot say why it fell.
    assert.equal(
      classifyAxonMechanism(
        { viaReuse: 0, sameHotkey: 0 },
        "mechanism-unknown",
      ),
      "mechanism-unknown",
    );
  });

  test("the fallback is honoured, so turnover is never reclassified", () => {
    assert.equal(
      classifyAxonMechanism(
        { viaReuse: 99, sameHotkey: 0 },
        "subnet-turned-over",
      ),
      "churn-replaced",
      "the classifier itself is unconditional -- the RUNNER guards turnover",
    );
  });

  test("the detail names the mechanism, not just the ratio", () => {
    const churn: AxonFinding = {
      netuid: 25,
      date: "2026-08-16",
      withAxon: 14,
      baseline: 80,
      ratio: 0.175,
      neurons: 256,
      neuronBaseline: 256,
      kind: "churn-replaced",
      lossesViaReuse: 67,
      lossesSameHotkey: 0,
      lossesMovedUnroutable: 0,
      lossesDistinctIps: null,
    };
    const detail = axonDetail([churn]);
    assert.match(detail, /SN25 14\/80 axons/);
    assert.match(
      detail,
      /churn-replaced: 67 of 67 losses were deregistrations/,
    );
  });

  test("a withdrawal detail says how many miners stopped", () => {
    const withdrawn: AxonFinding = {
      netuid: 101,
      date: "2026-08-16",
      withAxon: 125,
      baseline: 223,
      ratio: 0.56,
      neurons: 256,
      neuronBaseline: 256,
      kind: "announcements-withdrawn",
      lossesViaReuse: 64,
      lossesSameHotkey: 75,
      lossesMovedUnroutable: 0,
      lossesDistinctIps: null,
    };
    assert.match(axonDetail([withdrawn]), /75 miner\(s\) stopped announcing/);
  });
});

describe("loadAxonLossMechanisms", () => {
  beforeEach(() => {
    pg.control.queries.length = 0;
    pg.control.answers.length = 0;
    pg.control.rows = null;
    pg.control.failNext = null;
  });

  test("groups the split by netuid", async () => {
    pg.control.answers.push({
      match: /FROM seq/,
      rows: [
        { netuid: 25, via_reuse: 67, same_hotkey: 0, distinct_ips: 0 },
        { netuid: 101, via_reuse: 64, same_hotkey: 75, distinct_ips: 1 },
      ],
    });
    const out = await loadAxonLossMechanisms(
      pgLaneDb(),
      [25, 101],
      "2026-08-08",
    );
    assert.deepEqual(out[25], {
      viaReuse: 67,
      sameHotkey: 0,
      movedUnroutable: 0,
      distinctIps: 0,
    });
    assert.deepEqual(out[101], {
      viaReuse: 64,
      sameHotkey: 75,
      movedUnroutable: 0,
      distinctIps: 1,
    });
  });

  test("int8 counts arrive as STRINGS and are still counted", async () => {
    // Same Postgres shape as the main read: COUNT(*) is int8.
    pg.control.answers.push({
      match: /FROM seq/,
      rows: [
        {
          netuid: 25,
          via_reuse: "67",
          same_hotkey: "9",
          moved_unroutable: "4",
          distinct_ips: "0",
        },
      ],
    });
    const out = await loadAxonLossMechanisms(pgLaneDb(), [25], "2026-08-08");
    assert.deepEqual(out[25], {
      viaReuse: 67,
      sameHotkey: 9,
      movedUnroutable: 4,
      distinctIps: 0,
    });
  });

  test("moved is CLAMPED into the same-hotkey total it partitions", async () => {
    // `stopped` is rendered as sameHotkey - moved, so a moved count exceeding
    // its own superset would publish a negative number of miners going dark.
    pg.control.answers.push({
      match: /FROM seq/,
      rows: [
        { netuid: 25, via_reuse: 0, same_hotkey: 5, moved_unroutable: 99 },
      ],
    });
    const out = await loadAxonLossMechanisms(pgLaneDb(), [25], "2026-08-08");
    assert.equal(out[25]!.movedUnroutable, 5);
  });

  test("an unreadable moved count is 0, which keeps the pre-split answer", async () => {
    pg.control.answers.push({
      match: /FROM seq/,
      rows: [
        { netuid: 25, via_reuse: 0, same_hotkey: 5, moved_unroutable: "junk" },
      ],
    });
    const out = await loadAxonLossMechanisms(pgLaneDb(), [25], "2026-08-08");
    assert.equal(out[25]!.movedUnroutable, 0);
  });

  test("no netuids asks nothing at all", async () => {
    const out = await loadAxonLossMechanisms(pgLaneDb(), [], "2026-08-08");
    assert.deepEqual(out, {});
    assert.equal(pg.control.queries.length, 0, "no query for an empty list");
  });

  test("a failing read is unmeasured, not zero", async () => {
    pg.control.failNext = new Error("boom");
    assert.deepEqual(
      await loadAxonLossMechanisms(pgLaneDb(), [25], "2026-08-08"),
      {},
    );
  });

  test("no store bound yields nothing", async () => {
    assert.deepEqual(
      await loadAxonLossMechanisms(null, [25], "2026-08-08"),
      {},
    );
  });
});

describe("mechanism — the defensive edges", () => {
  beforeEach(() => {
    pg.control.queries.length = 0;
    pg.control.answers.length = 0;
    pg.control.rows = null;
    pg.control.failNext = null;
  });

  test("`?? 0` in the churn detail survives half-measured counts", () => {
    // Only reachable if a producer ever fills one side and not the other. The
    // string must still be readable rather than printing `null of null`.
    const half: AxonFinding = {
      netuid: 5,
      date: "2026-08-16",
      withAxon: 1,
      baseline: 50,
      ratio: 0.02,
      neurons: 256,
      neuronBaseline: 256,
      kind: "churn-replaced",
      lossesViaReuse: null,
      lossesSameHotkey: null,
      lossesMovedUnroutable: null,
      lossesDistinctIps: null,
    };
    assert.match(axonDetail([half]), /churn-replaced: 0 of 0 losses/);
  });

  test("a null netuid list is treated as empty rather than throwing", () => {
    assert.doesNotReject(async () => {
      await loadAxonLossMechanisms(
        pgLaneDb(),
        null as unknown as number[],
        "2026-08-08",
      );
    });
  });

  test("negative and non-integer netuids are filtered out", async () => {
    const out = await loadAxonLossMechanisms(
      pgLaneDb(),
      [-1, 1.5, Number.NaN] as number[],
      "2026-08-08",
    );
    assert.deepEqual(out, {});
    assert.equal(pg.control.queries.length, 0, "nothing usable, nothing asked");
  });

  test("malformed rows are skipped, not counted as zero", async () => {
    pg.control.answers.push({
      match: /FROM seq/,
      rows: [
        { netuid: "nope", via_reuse: 1, same_hotkey: 0, distinct_ips: 1 },
        { netuid: 25, via_reuse: "x", same_hotkey: 0, distinct_ips: 1 },
        { netuid: 26, via_reuse: 4, same_hotkey: 1, distinct_ips: 1 },
      ],
    });
    const out = await loadAxonLossMechanisms(
      pgLaneDb(),
      [25, 26],
      "2026-08-08",
    );
    assert.deepEqual(Object.keys(out), ["26"]);
  });

  test("a store returning nothing at all is unmeasured, not a throw", async () => {
    // The `?? []` guard: `query` promises an array, so this is a store breaking
    // its contract rather than an ordinary empty result. Same shape the sibling
    // groupAxonDays guards, and reached the same way.
    const out = await loadAxonLossMechanisms(
      { query: async () => null as unknown as unknown[] },
      [25],
      "2026-08-08",
    );
    assert.deepEqual(out, {});
  });

  test("an empty result set leaves every finding unmeasured", async () => {
    pg.control.answers.push({ match: /FROM seq/, rows: [] });
    assert.deepEqual(
      await loadAxonLossMechanisms(pgLaneDb(), [25], "2026-08-08"),
      {},
    );
  });
});

describe("the tick reports the mechanism it measured", () => {
  beforeEach(() => {
    pg.control.queries.length = 0;
    pg.control.answers.length = 0;
    pg.control.rows = null;
    pg.control.failNext = null;
  });

  const rowsFor = (netuid: number, series: AxonDay[]) =>
    series.map((d) => ({
      netuid,
      date: d.date,
      with_axon: d.withAxon,
      neurons: d.neurons,
    }));

  const answer = (
    days: Record<string, unknown>[],
    mech: Record<string, unknown>[],
  ) => {
    pg.control.answers.push({ match: /FROM seq/, rows: mech });
    pg.control.answers.push({ match: DAY_COUNTS, rows: days });
    pg.control.answers.push({ match: /.*/, rows: [] });
  };

  const verdict = () => {
    const insert = pg.control.queries.find((q) =>
      q.text.includes("INSERT INTO ops.lane_verdicts"),
    );
    assert.ok(insert);
    return String(insert.values[3]);
  };

  /** The VERDICT column, where `verdict()` above returns the detail. */
  const verdictValue = () => {
    const insert = pg.control.queries.find((q) =>
      q.text.includes("INSERT INTO ops.lane_verdicts"),
    );
    assert.ok(insert);
    return String(insert.values[1]);
  };

  test("PURE CHURN records its verdict and does NOT page (#11386)", async () => {
    // SN25's real shape. Churn means the announcing miners were deregistered
    // and their UIDs reused by miners that never served -- nobody went dark and
    // there is nobody to go looking for. Paging on it would have sent ~14
    // Discord alerts over the week SN25's baseline took to decay.
    answer(rowsFor(25, then(flat(8, 80), [14, 256])), [
      { netuid: 25, via_reuse: 67, same_hotkey: 0 },
    ]);
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as {
      findings: AxonFinding[];
      alerted: boolean;
      flagged: boolean;
      churn_only: boolean;
    };

    assert.equal(result.findings[0].kind, "churn-replaced");
    assert.equal(result.findings[0].lossesViaReuse, 67);
    assert.equal(captured, null, "pure churn must not raise an exception");
    assert.equal(result.alerted, false);
    // SUPPRESSING THE PAGE IS NOT SUPPRESSING THE FINDING. The durable record
    // still carries it, with the mechanism spelled out.
    assert.equal(result.flagged, true);
    assert.equal(result.churn_only, true);
    assert.match(verdict(), /churn-replaced: 67 of 67/);
    // AND THE VERDICT MATCHES THE PAGING DECISION (#11367). `stale` is this
    // enum's word for a fault, and the block above just concluded there is no
    // fault and nobody to go looking for. Writing it anyway made lane-alarm --
    // whose finding set is `Exclude<LaneVerdict, "ok">` and which never sees
    // the paging decision -- open an issue that then could not close, because
    // it closes on the first `ok` and churn keeps the lane off it.
    assert.equal(verdictValue(), "ok");
  });

  test("the four measured churn findings retain every detail without a capture alarm", async () => {
    // Every loss is measured deregistration churn. Stable membership fixtures
    // isolate the aggregate classification from turnover, and different loss
    // counts ensure that all four findings retain their own durable detail.
    const measured = [
      [37, 63, 3, 71],
      [22, 190, 16, 216],
      [101, 26, 8, 39],
      [102, 24, 14, 27],
    ];
    answer(
      measured.flatMap(([netuid, baseline, current]) =>
        rowsFor(netuid, then(flat(8, baseline), [current, 256])),
      ),
      measured.map(([netuid, , , losses]) => ({
        netuid,
        via_reuse: losses,
        same_hotkey: 0,
      })),
    );
    const recordException = vi.fn(async () => true);
    const result = await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-10-02T19:36:00Z"),
      recordException: recordException as never,
    });
    assert.equal(result.flagged, true);
    assert.equal(result.churn_only, true);
    assert.equal(result.explained_membership_only, true);
    assert.equal(result.fleet_wide, false);
    assert.equal(result.alerted, false);
    assert.equal(recordException.mock.calls.length, 0);
    assert.equal(verdictValue(), "ok");
    assert.equal((result.findings as AxonFinding[]).length, 4);
    for (const [netuid, baseline, current, losses] of measured) {
      assert.ok(verdict().includes(`SN${netuid} ${current}/${baseline} axons`));
      assert.ok(verdict().includes(`${losses} of ${losses} losses`));
    }
  });

  test("three churn findings cannot turn one real withdrawal into a capture failure", async () => {
    const churnIds = [22, 37, 102];
    answer(
      [
        ...churnIds.flatMap((netuid) =>
          rowsFor(netuid, then(flat(8, 80), [14, 256])),
        ),
        ...rowsFor(101, then(flat(8, 223), [129, 256])),
      ],
      [
        ...churnIds.map((netuid) => ({
          netuid,
          via_reuse: 67,
          same_hotkey: 0,
        })),
        { netuid: 101, via_reuse: 0, same_hotkey: 94 },
      ],
    );
    const recordException = vi.fn(async () => true);
    const result = await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-10-02T19:36:00Z"),
      recordException: recordException as never,
    });
    assert.equal(result.flagged, true);
    assert.equal(result.alerted, true);
    assert.equal(result.fleet_wide, false);
    assert.equal(result.explained_membership_only, false);
    assert.equal(verdictValue(), "stale");
    assert.equal(recordException.mock.calls.length, 1);
    const event = recordException.mock.calls[0] as unknown as [
      unknown,
      { errorCode: string; error: Error },
    ];
    assert.equal(event[1].errorCode, "axon_announcements_dropped");
    assert.match(event[1].error.message, /94 miner\(s\) stopped announcing/);
    assert.doesNotMatch(event[1].error.message, /capture failing/);
    assert.equal((result.findings as AxonFinding[]).length, 4);
  });

  test("four simultaneous empty metagraphs still raise the capture alarm", async () => {
    const ids = [20, 21, 22, 23];
    answer(
      ids.flatMap((netuid) => rowsFor(netuid, then(flat(8, 200), [0, 2]))),
      ids.map((netuid) => ({ netuid, via_reuse: 200, same_hotkey: 0 })),
    );
    const recordException = vi.fn(async () => true);
    const result = await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-10-02T19:36:00Z"),
      recordException: recordException as never,
    });
    assert.equal(result.fleet_wide, true);
    assert.equal(result.alerted, true);
    assert.equal(result.explained_membership_only, false);
    assert.equal(verdictValue(), "stale");
    assert.equal(recordException.mock.calls.length, 1);
    const event = recordException.mock.calls[0] as unknown as [
      unknown,
      { errorCode: string; error: Error },
    ];
    assert.equal(event[1].errorCode, "axon_capture_suspect");
    assert.match(event[1].error.message, /At least 4 subnets/);
    assert.match(event[1].error.message, /the subnet turned over/);
  });

  test.each([
    { actionable: 4, fleetWide: true, errorCode: "axon_capture_suspect" },
    {
      actionable: 3,
      fleetWide: false,
      errorCode: "axon_announcements_dropped",
    },
  ])(
    "$actionable same-day actionable findings plus churn preserve paging and every detail",
    async ({ actionable, fleetWide, errorCode }) => {
      const turnover = actionable === 4;
      answer(
        [
          ...[40, 41, 42, 44].flatMap((netuid) =>
            rowsFor(netuid, then(flat(8, 100), [20, 256])),
          ),
          ...(turnover ? rowsFor(43, then(flat(8, 100), [0, 2])) : []),
        ],
        [
          { netuid: 40, via_reuse: 0, same_hotkey: 80, distinct_ips: 2 },
          // No mechanism row for SN41: an unread cause remains actionable.
          { netuid: 42, via_reuse: 0, same_hotkey: 80, moved_unroutable: 80 },
          { netuid: 44, via_reuse: 80, same_hotkey: 0 },
          ...(turnover ? [{ netuid: 43, via_reuse: 100, same_hotkey: 0 }] : []),
        ],
      );
      const recordException = vi.fn(async () => true);
      const result = await runAxonAnnouncementWatchdog(pgMockEnv(), {
        now: () => Date.parse("2026-09-01T12:00:00Z"),
        recordException: recordException as never,
      });
      const findings = result.findings as AxonFinding[];
      assert.equal(result.flagged, true);
      assert.equal(result.fleet_wide, fleetWide);
      assert.equal(result.churn_only, false);
      assert.equal(result.explained_membership_only, false);
      assert.equal(result.alerted, true);
      assert.equal(verdictValue(), "stale");
      assert.equal(findings.length, actionable + 1);
      assert.ok(findings.every((finding) => finding.date === "2026-09-01"));
      assert.deepEqual(
        findings.map((finding) => [finding.netuid, finding.kind]),
        [
          ...(turnover ? [[43, "subnet-turned-over"]] : []),
          [40, "announcements-withdrawn"],
          [41, "mechanism-unknown"],
          [42, "moved-unroutable"],
          [44, "churn-replaced"],
        ],
      );
      assert.equal(recordException.mock.calls.length, 1);
      const event = recordException.mock.calls[0] as unknown as [
        unknown,
        { errorCode: string; error: Error },
      ];
      assert.equal(event[1].errorCode, errorCode);
      const message = event[1].error.message;
      const detail = verdict();
      for (const text of [
        "SN40 20/100 axons (20%, 80 miner(s) stopped announcing from 2 addresses)",
        "SN41 20/100 axons (20%, mechanism UNREAD",
        "SN42 20/100 axons (20%, 80 of 80 still announce",
        "SN44 20/100 axons (20%, churn-replaced: 80 of 80 losses",
        ...(turnover
          ? ["SN43 0/100 axons (0%, neurons 2/256 -- the subnet turned over)"]
          : []),
      ]) {
        assert.ok(detail.includes(text), `durable detail omitted ${text}`);
        assert.ok(message.includes(text), `exception detail omitted ${text}`);
      }
      if (fleetWide) {
        assert.match(message, /At least 4 subnets/);
        assert.match(message, /metagraph capture failing/);
        assert.doesNotMatch(message, /At least 5 subnets|5 subnets dropped/);
      } else {
        assert.match(message, /stopped publishing an axon/);
        assert.doesNotMatch(message, /capture failing/);
      }
    },
  );

  test("CHURN MIXED WITH A WITHDRAWAL is still stale, and still pages", async () => {
    // The bar that keeps #11367's change from suppressing a real fault. Churn
    // clears the verdict only when it is ALL of it -- `every`, the same bar the
    // page uses -- so one subnet whose miners actually went dark restores both
    // the exception and the `stale` verdict, even alongside a churning one.
    //
    // Without this, "no page for churn" would quietly become "no page whenever
    // any churn is present", which is the opposite reading.
    answer(
      [
        ...rowsFor(25, then(flat(8, 80), [14, 256])),
        ...rowsFor(101, then(flat(8, 223), [129, 256])),
      ],
      [
        { netuid: 25, via_reuse: 67, same_hotkey: 0 },
        { netuid: 101, via_reuse: 0, same_hotkey: 94 },
      ],
    );
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as { alerted: boolean; churn_only: boolean; flagged: boolean };

    assert.equal(result.flagged, true);
    assert.equal(result.churn_only, false, "one non-churn finding is enough");
    assert.equal(result.alerted, true, "the withdrawal still pages");
    assert.ok(captured, "and still records an exception");
    assert.equal(verdictValue(), "stale");
  });

  test("SN126's REAL shape: moved to an unroutable address, not gone dark", async () => {
    // Measured 2026-08-16 over 38 days. SN126 is the largest same-hotkey source
    // on the network -- 160 losses in 14 days, larger than the #11328 case --
    // and its miners never stopped announcing. They moved to addresses nothing
    // can reach. Network-wide the moves OUTNUMBER the stops, 166 to 105, so
    // calling this "stopped publishing an axon" is false for the majority.
    answer(rowsFor(126, then(flat(8, 80), [14, 256])), [
      { netuid: 126, via_reuse: 2, same_hotkey: 60, moved_unroutable: 58 },
    ]);
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as { findings: AxonFinding[]; alerted: boolean };

    assert.equal(result.findings[0].kind, "moved-unroutable");
    assert.equal(result.findings[0].lossesMovedUnroutable, 58);
    // It still pages -- reachability really did change, and nothing else says so.
    assert.equal(result.alerted, true);
    const message = String(
      (captured as unknown as { error: Error }).error.message,
    );
    assert.match(message, /still announcing/);
    assert.doesNotMatch(
      message,
      /stopped publishing an axon/,
      "they did not stop; the withdrawal wording must not cover a move",
    );
    assert.match(verdict(), /58 of 60 still announce/);
  });

  test("a MINORITY of moves stays withdrawal", async () => {
    // The split is decided by which mechanism dominates, so a subnet where
    // most miners genuinely went dark keeps the #11328 wording.
    answer(rowsFor(101, then(flat(8, 223), [125, 256])), [
      { netuid: 101, via_reuse: 10, same_hotkey: 75, moved_unroutable: 5 },
    ]);
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async () => true) as never,
    })) as { findings: AxonFinding[] };
    assert.equal(result.findings[0].kind, "announcements-withdrawn");
  });

  test("churn MIXED with a withdrawal still pages", async () => {
    // `every` is the bar, so one non-churn finding restores the page. A real
    // withdrawal must not be silenced by a churning neighbour on the same day.
    answer(
      [
        ...rowsFor(25, then(flat(8, 80), [14, 256])),
        ...rowsFor(101, then(flat(8, 223), [125, 256])),
      ],
      [
        { netuid: 25, via_reuse: 67, same_hotkey: 0 },
        { netuid: 101, via_reuse: 64, same_hotkey: 75 },
      ],
    );
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as {
      alerted: boolean;
      churn_only: boolean;
      findings: AxonFinding[];
    };

    // Pin the MIX, or this passes on a single withdrawal finding and says
    // nothing about churn failing to silence it.
    assert.equal(result.findings.length, 2);
    assert.deepEqual([...result.findings].map((f) => f.kind).sort(), [
      "announcements-withdrawn",
      "churn-replaced",
    ]);
    assert.equal(result.churn_only, false);
    assert.equal(result.alerted, true);
    assert.match(
      String((captured as unknown as { error: Error }).error.message),
      /stopped publishing an axon/,
    );
  });

  test("a withdrawal subnet keeps the #11328 wording", async () => {
    answer(rowsFor(101, then(flat(8, 223), [125, 256])), [
      { netuid: 101, via_reuse: 64, same_hotkey: 75 },
    ]);
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as { findings: AxonFinding[] };

    assert.equal(result.findings[0].kind, "announcements-withdrawn");
    assert.match(
      String((captured as unknown as { error: Error }).error.message),
      /stopped publishing an axon/,
    );
  });

  test("an UNREAD mechanism reports the drop and names no cause", async () => {
    // THE REGRESSION THIS PINS. `loadAxonLossMechanisms` returns `{}` on any
    // failure, and the old default was `announcements-withdrawn` -- so a broken
    // read published "miners that are still registered and still earning
    // stopped publishing an axon" having measured nothing at all. On SN25 that
    // sentence is inverted: 67 of 67 losses were deregistrations.
    answer(rowsFor(25, then(flat(8, 80), [14, 256])), []);
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as { findings: AxonFinding[] };

    assert.equal(result.findings[0].kind, "mechanism-unknown");
    assert.equal(result.findings[0].lossesViaReuse, null);
    // The alarm still fires -- an unread cause is not an all-clear.
    assert.equal(result.findings.length, 1);
    const message = String(
      (captured as unknown as { error: Error }).error.message,
    );
    assert.match(message, /reports the DROP only/);
    assert.doesNotMatch(
      message,
      /stopped publishing an axon|fell through CHURN/,
      "an unmeasured mechanism must not name one",
    );
    assert.match(verdict(), /mechanism UNREAD/);
  });

  test("turnover is never reclassified as churn", async () => {
    // SN103's shape: the metagraph emptied. Even with every loss via reuse --
    // which is what a mass deregistration looks like -- membership is the story.
    answer(rowsFor(103, then(flat(8, 252, 256), [0, 2])), [
      { netuid: 103, via_reuse: 250, same_hotkey: 0 },
    ]);
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as { findings: AxonFinding[] };
    assert.equal(result.findings[0].kind, "subnet-turned-over");
    assert.match(verdict(), /the subnet turned over/);
    assert.equal(
      captured,
      null,
      "membership turnover is recorded but is not an axon reachability fault",
    );
    assert.equal(verdictValue(), "ok");
  });

  test("turnover mixed with churn records both without opening an alarm", async () => {
    // The live #11732 shape: one subnet turned over while another lost axons
    // entirely through deregistration churn. Both are membership changes, not
    // registered miners becoming unreachable.
    answer(
      [
        ...rowsFor(59, then(flat(8, 245, 256), [0, 9])),
        ...rowsFor(101, then(flat(8, 223, 256), [129, 256])),
      ],
      [
        { netuid: 59, via_reuse: 245, same_hotkey: 0 },
        { netuid: 101, via_reuse: 177, same_hotkey: 99 },
      ],
    );
    let captured: Record<string, unknown> | null = null;
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async (_e: unknown, ev: Record<string, unknown>) => {
        captured = ev;
        return true;
      }) as never,
    })) as {
      alerted: boolean;
      flagged: boolean;
      churn_only: boolean;
      explained_membership_only: boolean;
      findings: AxonFinding[];
    };

    assert.deepEqual(result.findings.map((f) => f.kind).sort(), [
      "churn-replaced",
      "subnet-turned-over",
    ]);
    assert.equal(result.flagged, true);
    assert.equal(result.churn_only, false);
    assert.equal(result.explained_membership_only, true);
    assert.equal(result.alerted, false);
    assert.equal(captured, null);
    assert.equal(verdictValue(), "ok");
    assert.match(verdict(), /SN59 0\/245 axons/);
    assert.match(verdict(), /SN101 129\/223 axons/);
  });
});

describe("IP concentration — one host, or the subnet", () => {
  // SN101's 2026-08-11 event read as "75 of 256 miners went dark" -- 29% of the
  // metagraph, and subnet-shaped. All 75 announced from 152.53.149.254 across
  // four coldkeys, so it was one operator's host. Verified against production
  // 2026-08-16: the same query returns same_hotkey 75, distinct_ips 1.
  const withdrawal = (ips: number | null): AxonFinding => ({
    netuid: 101,
    date: "2026-08-16",
    withAxon: 125,
    baseline: 223,
    ratio: 0.56,
    neurons: 256,
    neuronBaseline: 256,
    kind: "announcements-withdrawn",
    lossesViaReuse: 64,
    lossesSameHotkey: 75,
    lossesMovedUnroutable: 0,
    lossesDistinctIps: ips,
  });

  test("one address says it is a host, not the subnet", () => {
    const detail = axonDetail([withdrawal(1)]);
    assert.match(detail, /75 miner\(s\) stopped announcing/);
    assert.match(detail, /ALL FROM ONE ADDRESS/);
    assert.match(detail, /one host rather than the subnet/);
  });

  test("many addresses reads as a genuine subnet-wide change", () => {
    const detail = axonDetail([withdrawal(63)]);
    assert.match(detail, /75 miner\(s\) stopped announcing from 63 addresses/);
    assert.doesNotMatch(detail, /ONE ADDRESS/);
  });

  test("unmeasured says nothing rather than implying one host", () => {
    // Null is "we did not count", and must not read as concentration.
    const detail = axonDetail([withdrawal(null)]);
    assert.match(detail, /75 miner\(s\) stopped announcing\)/);
    assert.doesNotMatch(detail, /address/);
  });

  test("churn findings do not claim an address count", () => {
    // Churn losses are deregistrations; the outgoing miner's address is not
    // the story, and printing it would imply a host failed.
    const churn: AxonFinding = {
      ...withdrawal(1),
      netuid: 25,
      kind: "churn-replaced",
      lossesViaReuse: 67,
      lossesSameHotkey: 0,
      lossesMovedUnroutable: 0,
    };
    const detail = axonDetail([churn]);
    assert.match(detail, /churn-replaced: 67 of 67/);
    assert.doesNotMatch(detail, /ONE ADDRESS/);
  });

  test("the read carries distinct_ips through, and null when unreadable", async () => {
    pg.control.queries.length = 0;
    pg.control.answers.length = 0;
    pg.control.answers.push({
      match: /FROM seq/,
      rows: [
        { netuid: 101, via_reuse: 65, same_hotkey: 75, distinct_ips: 1 },
        { netuid: 9, via_reuse: 1, same_hotkey: 2, distinct_ips: "nope" },
      ],
    });
    const out = await loadAxonLossMechanisms(
      pgLaneDb(),
      [101, 9],
      "2026-08-08",
    );
    assert.equal(out[101].distinctIps, 1);
    assert.equal(
      out[9].distinctIps,
      null,
      "unreadable is null, never 0 -- 'no addresses' is a different claim",
    );
  });

  test("the tick reports the concentration end to end", async () => {
    pg.control.queries.length = 0;
    pg.control.answers.length = 0;
    pg.control.answers.push({
      match: /FROM seq/,
      rows: [{ netuid: 101, via_reuse: 0, same_hotkey: 75, distinct_ips: 1 }],
    });
    pg.control.answers.push({
      match: DAY_COUNTS,
      rows: then(flat(8, 223), [125, 256]).map((d) => ({
        netuid: 101,
        date: d.date,
        with_axon: d.withAxon,
        neurons: d.neurons,
      })),
    });
    pg.control.answers.push({ match: /.*/, rows: [] });
    const result = (await runAxonAnnouncementWatchdog(pgMockEnv(), {
      now: () => Date.parse("2026-08-16T00:00:00Z"),
      recordException: (async () => true) as never,
    })) as { findings: AxonFinding[] };
    assert.equal(result.findings[0].kind, "announcements-withdrawn");
    assert.equal(result.findings[0].lossesDistinctIps, 1);
    const insert = pg.control.queries.find((q) =>
      q.text.includes("INSERT INTO ops.lane_verdicts"),
    );
    assert.match(String(insert?.values[3]), /ALL FROM ONE ADDRESS/);
  });
});

describe("routable axons only (#11373)", () => {
  // Measured 2026-08-16: 347 of 6,532 announced axons (5.3%) point at ranges
  // nobody can route to, and 246 of those miners earn. SN33 is almost all of
  // it -- 247 of 251 announcements are `192.0.2.1`, an RFC 5737 documentation
  // address, taking 99.82% of the subnet's incentive.
  //
  // Counting those as announcing made this watchdog blind in the one direction
  // it exists to watch: a subnet could lose every real endpoint and read as
  // healthy while its placeholder count held.

  test("the reserved and private ranges are not routable", () => {
    for (const axon of [
      "192.0.2.1:8091", // RFC 5737 TEST-NET-1 -- the SN33 case
      "198.51.100.7:8091", // TEST-NET-2
      "203.0.113.9:8091", // TEST-NET-3
      "127.0.0.1:8091", // loopback
      "10.0.0.5:8091", // RFC 1918
      "192.168.1.1:8091", // RFC 1918
      "172.16.0.1:8091", // RFC 1918 lower bound
      "172.31.255.254:8091", // RFC 1918 upper bound
      "0.0.0.0:0", // unspecified
    ]) {
      assert.equal(isRoutableAxon(axon), false, `${axon} must not be routable`);
    }
  });

  test("real addresses ARE routable, including the 172.x boundary", () => {
    for (const axon of [
      "152.53.149.254:8091", // SN101's shared host
      "3.33.133.240:8091",
      "172.32.0.1:8091", // just outside RFC 1918 -- must stay routable
      "172.15.0.1:8091", // just below it
      "193.0.2.1:8091", // one octet off TEST-NET-1
    ]) {
      assert.equal(isRoutableAxon(axon), true, `${axon} must be routable`);
    }
  });

  test("absent or malformed is not routable, and does not throw", () => {
    for (const axon of [null, undefined, "", 42, {}, ":8091"]) {
      assert.equal(isRoutableAxon(axon), false);
    }
  });

  test("both reads share ONE predicate, so they cannot disagree", () => {
    // The rule is enforced in SQL; a second copy would be free to drift from
    // the one the JS predicate documents and the tests above pin.
    assert.match(ROUTABLE_AXON_SQL, /axon IS NOT NULL/);
    // The address is everything before the LAST colon, so an IPv6 axon is not
    // read as its first hex group (#11373 follow-up).
    assert.match(ROUTABLE_AXON_SQL, /strpos\(reverse\(axon\), ':'\)/);
    assert.doesNotMatch(ROUTABLE_AXON_SQL, /split_part\(axon, ':', 1\)/);
    assert.match(ROUTABLE_AXON_SQL, /192\\\.0\\\.2\\\./);
  });

  test("the predicate the JS mirrors is the one the SQL embeds", () => {
    // Same source string on both sides -- if the pattern is retuned, both move.
    // The IPv4 pattern is the one after the ELSE branch.
    const embedded = ROUTABLE_AXON_SQL.match(/ELSE .+ !~ '(.+?)' END/)?.[1];
    assert.ok(embedded, "the SQL carries the IPv4 pattern inline");
    assert.equal(
      new RegExp(embedded).test("192.0.2.1"),
      true,
      "the embedded pattern matches what isRoutableAxon rejects",
    );
    assert.equal(new RegExp(embedded).test("152.53.149.254"), false);
  });
});

describe("IPv6 axons — the port is after the LAST colon", () => {
  // Measured 2026-08-16: three announcements are IPv6 (SN12, SN51, SN56), e.g.
  // `2607:fb90:2832:452:9369:e6b4:10f3:1036:10000`. Splitting on the FIRST
  // colon read `2607` as the address and `fb90` as the port. They classified
  // correctly only by accident -- `2607` matches no IPv4 unroutable prefix --
  // and an IPv6 loopback would have read as routable.

  test("splitAxon takes the port from the end, not position two", () => {
    assert.deepEqual(splitAxon("1.2.3.4:8091"), {
      address: "1.2.3.4",
      port: "8091",
    });
    assert.deepEqual(splitAxon("2607:fb90:1036:10000"), {
      address: "2607:fb90:1036",
      port: "10000",
    });
    assert.deepEqual(splitAxon("nocolon"), { address: "nocolon", port: "" });
  });

  test("the real production IPv6 announcements are routable", () => {
    for (const axon of [
      "2607:fb90:2832:452:9369:e6b4:10f3:1036:10000",
      "2607:fb92:480:5ab2:61d1:e593:914b:538d:8001",
      "2605:a141:2310:2189::1:20004",
    ]) {
      assert.equal(isRoutableAxon(axon), true, `${axon} is public IPv6`);
    }
  });

  test("IPv6 loopback, link-local and unique-local are NOT routable", () => {
    // The cases the first-colon split got wrong: each would have been read as
    // its leading hex group and passed the IPv4 prefix test.
    for (const axon of [
      "::1:8091", // loopback
      "fe80::1:8091", // link-local
      "fc00::1:8091", // unique-local
      "fd12:3456::1:8091", // unique-local, fd half of fc00::/7
      "FE80::1:8091", // case-insensitive
    ]) {
      assert.equal(isRoutableAxon(axon), false, `${axon} must not be routable`);
    }
  });

  test("a documentation IPv6 prefix is still routable — we only claim what we test", () => {
    // 2001:db8::/32 is RFC 3849 documentation space. It is NOT in the pattern,
    // and this pins that as a deliberate limit rather than an oversight: no
    // announcement in the measured window uses it, and claiming coverage we
    // have not measured would be worse than the gap.
    assert.equal(isRoutableAxon("2001:db8::1:8091"), true);
  });

  test("the SQL splits on the last colon and branches by family", () => {
    assert.match(ROUTABLE_AXON_SQL, /strpos\(reverse\(axon\), ':'\)/);
    assert.match(ROUTABLE_AXON_SQL, /LIKE '%:%'/);
    assert.match(ROUTABLE_AXON_SQL, /CASE WHEN/);
  });
});
