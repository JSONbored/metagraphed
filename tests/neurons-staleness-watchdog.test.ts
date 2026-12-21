// The neurons live lane's alarm (src/neurons-staleness-watchdog.ts) and its
// cron wiring. The rule's edges are the point: one restarted container is a
// missed tick by design and must NOT alert; three missed ticks is a stall and
// MUST; and an empty table is a stall of infinite age, never a healthy quiet.
//
// The COVERAGE edge is not about time at all, and its unit is NETUIDS rather
// than rows: the writer prunes per-netuid, so a scan that dies partway through
// the netuid walk leaves the subnets it never reached completely untouched,
// behind a MAX(captured_at) that just advanced. Rows would hide that -- subnets
// run 64 to 256 UIDs, so a scan that died after the largest ones could show
// high row coverage having missed half the network.
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";

// The watchdog reads the native neuron state (NEURON_LIVE_STORE and
// NEURON_SUMMARY_STORE), which each case stands in below. The `pg` module is
// mocked because the lane_health verdict and the read store the env still
// carries run through `new Client(...)`; see tests/helpers/pg-mock.ts for why
// it is a module mock and why the controller has to be built inside
// vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import {
  NEURONS_COVERAGE_FLOOR_NETUIDS,
  NEURONS_EXPECTED_NETUIDS,
  NEURONS_STALENESS_THRESHOLD_MS,
  evaluateNeuronsStaleness,
  neuronsStalenessThresholdMs,
  runNeuronsStalenessWatchdog,
} from "../src/neurons-staleness-watchdog.ts";
import { handleScheduled } from "../workers/api.ts";
import { subnetStateStub } from "./helpers/subnet-state-stub.ts";
import { runStalenessLane } from "./helpers/staleness-lane.ts";

const NOW = 1_785_800_000_000;
/** A pass that covered the network, so coverage is never the thing under test
 * unless a case says so. */
const FULL = NEURONS_EXPECTED_NETUIDS;

/** The native neuron state the watchdog reads, over the full read-store env:
 * the live store's newest capture stamp (`latest`) and the summary store's
 * newest complete pass (`covered` distinct netuids, or the rows themselves).
 *
 * The read store stays bound and serves every table, so a fallback to the
 * Neon `neurons` table would be reachable here -- `queries` records every
 * statement that ran, and `asked` every native read.
 *
 * An `Error` or a string for `latest` makes both native reads throw it, as a
 * failing store does: the watchdog catches it and never reaches the
 * lane_health write. */
function fakeDb(
  latest: number | null | Error | string,
  covered: number | Record<string, unknown>[] = FULL,
) {
  const queries: { text: string; values: unknown[] }[] = [];
  const asked: string[] = [];
  const throws = typeof latest === "string" || latest instanceof Error;
  pg.control.queries.length = 0;
  pg.control.answers = [];
  pg.control.rows = null;
  pg.control.failNext = null;
  pg.control.onQuery = (q) => queries.push({ text: q.text, values: q.values });
  const read = async <T>(name: string, value: () => T): Promise<T> => {
    asked.push(name);
    // Cast rather than typed: a non-Error throw is one of the cases under
    // test below.
    if (throws) throw latest as Error;
    return value();
  };
  const rows = Array.isArray(covered)
    ? covered
    : Array.from({ length: covered }, (_, netuid) => ({
        netuid,
        block_number: 1,
      }));
  const env = {
    ...pgMockEnv(),
    NEURON_LIVE_STORE: {
      newestCapture: () =>
        read("newestCapture", () => (latest === null ? 0 : Number(latest))),
      economicsRows: async () => [],
      directoryRows: async () => [],
    },
    NEURON_SUMMARY_STORE: {
      completeRows: () => read("completeRows", () => rows),
      nominatorCounts: async () => [],
      dailyValidators: async () => [],
      dailyTotals: async () => [],
      subnetHistory: async () => [],
    },
  };
  return { queries, asked, env };
}

/** Statements that named the Neon neuron tables the native schema lacks. */
const neuronTableReads = (queries: { text: string }[]) =>
  queries.filter((q) => /\bneurons\b|\bneuron_daily\b/.test(q.text));

/** The rule's inputs with everything healthy, so each case overrides only the
 * one field it is about. */
function inputs(
  over: Partial<Parameters<typeof evaluateNeuronsStaleness>[0]> = {},
) {
  return {
    latestCapturedAtMs: NOW - 5 * 60_000,
    coveredNetuids: FULL,
    totalNetuids: FULL,
    nowMs: NOW,
    thresholdMs: NEURONS_STALENESS_THRESHOLD_MS,
    coverageFloorNetuids: NEURONS_COVERAGE_FLOOR_NETUIDS,
    ...over,
  };
}

describe("evaluateNeuronsStaleness", () => {
  test("one missed tick is quiet, three is a stall", () => {
    const oneTick = evaluateNeuronsStaleness(
      inputs({ latestCapturedAtMs: NOW - 20 * 60_000 }),
    );
    assert.equal(oneTick.stale, false);
    assert.equal(oneTick.reason, null);
    assert.equal(oneTick.age_ms, 20 * 60_000);

    const stalled = evaluateNeuronsStaleness(
      inputs({ latestCapturedAtMs: NOW - 46 * 60_000 }),
    );
    assert.equal(stalled.stale, true);
    assert.equal(stalled.reason, "stale");
  });

  test("an empty table is a stall of infinite age", () => {
    const verdict = evaluateNeuronsStaleness(
      inputs({ latestCapturedAtMs: null, coveredNetuids: 0, totalNetuids: 0 }),
    );
    assert.equal(verdict.stale, true);
    assert.equal(verdict.reason, "no_rows");
    assert.equal(verdict.age_ms, null);
  });

  test("HALF THE SUBNETS RECENTLY and ALL THE SUBNETS RECENTLY are told apart", () => {
    // The acceptance criterion. Both ticks carry an identically fresh
    // MAX(captured_at); the ONLY difference is how far into the netuid walk the
    // scan got, which is exactly what a timestamp cannot express.
    const half = evaluateNeuronsStaleness(
      inputs({ coveredNetuids: 64, totalNetuids: FULL }),
    );
    assert.equal(
      half.stale,
      true,
      "a half-scanned network must not read as ok",
    );
    assert.equal(half.reason, "partial");
    // Recent, not old -- caught WITHOUT any time passing.
    assert.equal(half.age_ms, 5 * 60_000);
    assert.ok(half.age_ms < half.threshold_ms);

    const whole = evaluateNeuronsStaleness(inputs());
    assert.equal(whole.stale, false);
    assert.equal(whole.reason, null);
    assert.equal(whole.age_ms, half.age_ms);
  });

  test("a scan that died at netuid 40 alerts, though every row it wrote is fresh", () => {
    // The concrete mechanism: the per-netuid prune touches only the netuids in
    // the payload, so 89 subnets keep a pass-old metagraph while MAX() advances.
    const verdict = evaluateNeuronsStaleness(
      inputs({ coveredNetuids: 40, totalNetuids: 129 }),
    );
    assert.equal(verdict.stale, true);
    assert.equal(verdict.reason, "partial");
    assert.equal(
      verdict.total_netuids,
      129,
      "the table still knows 129 subnets",
    );
  });

  test("a pass exactly at the floor is complete; one subnet under is not", () => {
    // Strictly-less, matching the threshold edge, so a lane landing exactly on
    // the floor never flaps.
    const atFloor = evaluateNeuronsStaleness(
      inputs({ coveredNetuids: NEURONS_COVERAGE_FLOOR_NETUIDS }),
    );
    assert.equal(atFloor.stale, false);
    assert.equal(atFloor.reason, null);

    const under = evaluateNeuronsStaleness(
      inputs({ coveredNetuids: NEURONS_COVERAGE_FLOOR_NETUIDS - 1 }),
    );
    assert.equal(under.stale, true);
    assert.equal(under.reason, "partial");
  });

  test("the fallback tolerates growth without a registration observation", () => {
    assert.ok(NEURONS_COVERAGE_FLOOR_NETUIDS < NEURONS_EXPECTED_NETUIDS);
    const grown = evaluateNeuronsStaleness(
      inputs({ coveredNetuids: 200, totalNetuids: 200 }),
    );
    assert.equal(grown.stale, false);
  });

  test("a stalled lane reports `stale`, not `partial`, even when also short", () => {
    // If the Container has missed three ticks, "it stopped" is the headline and
    // the coverage of its last attempt is a detail.
    const verdict = evaluateNeuronsStaleness(
      inputs({ latestCapturedAtMs: NOW - 3 * 60 * 60_000, coveredNetuids: 40 }),
    );
    assert.equal(verdict.reason, "stale");
  });
});

describe("runNeuronsStalenessWatchdog", () => {
  test("a fresh lane reports quiet and records nothing", async () => {
    const { env } = fakeDb(NOW - 5 * 60_000);
    const recorded: unknown[] = [];
    const result = await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async (_env: never, event: unknown) => {
        recorded.push(event);
        return true;
      }) as never,
    });
    assert.equal(result.ok, true);
    assert.equal(result.alerted, false);
    assert.deepEqual(recorded, []);
  });

  test("only a completed walk can renew the capture clock or confirm membership", async () => {
    const deps = {
      now: () => NOW,
      recordException: (async () => true) as never,
    };
    const complete = Array.from({ length: FULL }, (_, netuid) => ({ netuid }));
    for (const [capturedAt, rows, reason, verdict] of [
      [NOW - 60 * 60_000, null, "stale", "stale"],
      [NOW - 60_000, null, "in_progress", "unknown"],
      [0, null, "no_rows", "stale"],
      [NOW, [], "partial", "stale"],
      [NOW, complete, null, "ok"],
    ] as const) {
      const { env, asked, queries } = fakeDb(NOW);
      const bound = {
        ...env,
        NEURON_SUMMARY_STORE: {
          ...env.NEURON_SUMMARY_STORE,
          observedPass: async () => ({ capturedAt, rows }),
        },
        ...(reason === "stale"
          ? {
              SUBNET_STATE_STORE: subnetStateStub({
                owners: async () => ({
                  rows: complete.map((row) => ({ ...row, owner_coldkey: "" })),
                  captured_at: new Date(NOW).toISOString(),
                }),
              }),
            }
          : {}),
      };
      const result = await runNeuronsStalenessWatchdog(bound, deps);
      assert.equal(result.latest_captured_at, capturedAt || null);
      assert.equal(result.reason, reason);
      assert.equal(result.alerted, verdict === "stale");
      if (rows === null) assert.equal(result.covered_netuids, null);
      if (reason === "stale") assert.equal(result.total_netuids, FULL);
      assert.deepEqual(asked, []);
      const written = queries.find((q) =>
        q.text.includes("INSERT INTO ops.lane_verdicts"),
      );
      assert.equal(written?.values[1], verdict);
    }
  });

  test("it reads the native neuron state, never the Neon `neurons` table", async () => {
    // A read store serving every table is bound alongside the native stores:
    // the old read ran `... FROM neurons` through it, a relation no migration
    // creates, and returned before recording any verdict in production.
    const { env, queries, asked } = fakeDb(NOW - 5 * 60_000);
    const result = await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async () => true) as never,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(asked.sort(), ["completeRows", "newestCapture"]);
    assert.deepEqual(neuronTableReads(queries), []);
    const verdict = queries.find((q) =>
      q.text.includes("INSERT INTO ops.lane_verdicts"),
    );
    assert.equal(verdict?.values[0], "neurons-staleness");
  });

  test("the read store alone is no store: it declines without reading `neurons`", async () => {
    const { env, queries } = fakeDb(NOW - 5 * 60_000);
    const { NEURON_LIVE_STORE: _live, ...summaryOnly } = env;
    const { NEURON_SUMMARY_STORE: _summary, ...liveOnly } = env;
    const {
      NEURON_LIVE_STORE: _l,
      NEURON_SUMMARY_STORE: _s,
      ...readStoreOnly
    } = env;
    for (const partial of [summaryOnly, liveOnly, readStoreOnly])
      assert.deepEqual(await runNeuronsStalenessWatchdog(partial), {
        ok: false,
        reason: "no store bound",
      });
    assert.deepEqual(queries, []);
  });

  test("coverage counts DISTINCT netuids of the complete pass, not its rows", async () => {
    // Rows would hide a scan that died after the largest subnets.
    const rows = Array.from({ length: 64 }, (_, i) => ({
      netuid: i % 32,
      block_number: 1,
    }));
    const { env } = fakeDb(NOW - 5 * 60_000, rows);
    const result = await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async () => true) as never,
    });
    assert.equal(result.covered_netuids, 32);
    assert.equal(result.total_netuids, 32);
    assert.equal(result.reason, "partial");
  });

  test("the population and floor follow active registrations, excluding retired IDs", async () => {
    const { env } = fakeDb(NOW, 112);
    const alerts: string[] = [];
    const deps = {
      now: () => NOW,
      recordException: (async (_env: unknown, event: { error: Error }) => {
        alerts.push(event.error.message);
        return true;
      }) as never,
    };
    const rows = Array.from({ length: 140 }, (_, i) => ({
      netuid: i === 7 ? 256 : i,
      owner_coldkey: "",
    }));
    const current = {
      ...env,
      SUBNET_STATE_STORE: subnetStateStub({
        owners: async () => ({
          rows,
          captured_at: new Date(NOW).toISOString(),
        }),
      }),
    };
    const result = await runNeuronsStalenessWatchdog(current, deps);
    assert.equal(result.membership_known, true);
    assert.equal(result.total_netuids, 140);
    assert.equal(result.covered_netuids, 111);
    assert.equal(result.coverage_floor_netuids, 112);
    assert.equal(result.reason, "partial");
    assert.match(alerts[0], /111 of 140 active networks/);
    const override = await runNeuronsStalenessWatchdog(
      { ...current, NEURONS_COVERAGE_FLOOR_NETUIDS: "111" },
      deps,
    );
    assert.equal(override.alerted, false);
    assert.equal(alerts.length, 1);
  });

  test("empty or failed registration reads keep the independent fallback", async () => {
    const { env } = fakeDb(NOW, 40);
    for (const owners of [
      async () => ({ rows: [], captured_at: new Date(NOW).toISOString() }),
      async () => ({
        rows: [{ netuid: 0, owner_coldkey: "" }],
        captured_at: new Date(NOW).toISOString(),
      }),
      async () => {
        throw new Error("unavailable");
      },
    ]) {
      const bound = { ...env, SUBNET_STATE_STORE: subnetStateStub({ owners }) };
      const result = await runNeuronsStalenessWatchdog(bound, {
        now: () => NOW,
        recordException: (async () => true) as never,
      });
      assert.equal(result.membership_known, false);
      assert.equal(result.reason, "partial");
      assert.equal(result.coverage_floor_netuids, 103);
    }
  });

  test("a recent but half-scanned network alerts, naming both counts", async () => {
    const { env } = fakeDb(NOW - 5 * 60_000, 64);
    const recorded: { error?: Error; route?: string; errorCode?: string }[] =
      [];
    const result = await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async (_env: never, event: never) => {
        recorded.push(event);
        return true;
      }) as never,
    });
    assert.equal(result.alerted, true);
    assert.equal(result.reason, "partial");
    assert.equal(result.covered_netuids, 64);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].errorCode, "stale_lane");
    const message = String(recorded[0].error?.message);
    // Distinct wording from the stalled case -- different place to go looking.
    assert.match(message, /Incomplete neuron coverage/);
    assert.match(message, /64 networks \(active population unavailable\)/);
    assert.match(message, /capture 5\.0 min old/);
    assert.doesNotMatch(message, /missed at least three ticks/);
  });

  test("the env coverage-floor override wins over the default", async () => {
    const { env } = fakeDb(NOW - 5 * 60_000, 110);
    const raised = await runNeuronsStalenessWatchdog(
      { ...env, NEURONS_COVERAGE_FLOOR_NETUIDS: "120" },
      { now: () => NOW, recordException: (async () => true) as never },
    );
    assert.equal(raised.alerted, true);
    assert.equal(raised.reason, "partial");
    assert.equal(raised.coverage_floor_netuids, 120);

    // Lowered under the same reading, the identical tick is quiet.
    const lowered = await runNeuronsStalenessWatchdog(
      {
        ...fakeDb(NOW - 5 * 60_000, 110).env,
        NEURONS_COVERAGE_FLOOR_NETUIDS: "100",
      },
      { now: () => NOW, recordException: (async () => true) as never },
    );
    assert.equal(lowered.alerted, false);
    assert.equal(lowered.coverage_floor_netuids, 100);
  });

  test("an uncountable netuid reads as NOT covered, never as covered", async () => {
    // Counted, it would lift a half-scanned network over the floor -- the
    // exact direction of failure this closes.
    const { env } = fakeDb(NOW - 5 * 60_000, [
      { netuid: null },
      { netuid: "not a number" },
      { netuid: 1.5 },
    ]);
    const result = await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async () => true) as never,
    });
    assert.equal(result.covered_netuids, 0);
    assert.equal(result.alerted, true);
    assert.equal(result.reason, "partial");
  });

  test("a stalled lane records ONE exception naming the age and threshold", async () => {
    const { env } = fakeDb(NOW - 3 * 60 * 60_000);
    const recorded: { error?: Error; route?: string; errorCode?: string }[] =
      [];
    const result = await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async (_env: never, event: never) => {
        recorded.push(event);
        return true;
      }) as never,
    });
    assert.equal(result.alerted, true);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].route, "watchdog:neurons-staleness");
    assert.equal(recorded[0].errorCode, "stale_lane");
    assert.match(String(recorded[0].error?.message), /180\.0 min old/);
    assert.match(String(recorded[0].error?.message), /threshold 45 min/);
  });

  test("an empty store alerts without claiming a capture time", async () => {
    const { env } = fakeDb(null, 0);
    const recorded: { error?: Error }[] = [];
    const result = await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async (_env: never, event: never) => {
        recorded.push(event);
        return true;
      }) as never,
    });
    assert.equal(result.alerted, true);
    assert.equal(result.reason, "no_rows");
    assert.match(String(recorded[0].error?.message), /no capture timestamp/);
  });

  test("the env threshold override wins over the default", async () => {
    const { env } = fakeDb(NOW - 10 * 60_000);
    const result = await runNeuronsStalenessWatchdog(
      { ...env, NEURONS_STALENESS_THRESHOLD_MS: "300000" },
      { now: () => NOW, recordException: (async () => true) as never },
    );
    assert.equal(result.alerted, true);
    assert.equal(result.threshold_ms, 300_000);
  });

  test("a missing binding and a failing query degrade to summaries, never throws", async () => {
    assert.deepEqual(await runNeuronsStalenessWatchdog({}), {
      ok: false,
      reason: "no store bound",
    });
    assert.deepEqual(await runNeuronsStalenessWatchdog(null), {
      ok: false,
      reason: "no store bound",
    });
    const { env } = fakeDb(new Error("state store unreachable"));
    const result = await runNeuronsStalenessWatchdog(env, {
      recordException: (async () => true) as never,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "query_failed");
    assert.match(String(result.detail), /state store unreachable/);

    // A non-Error throw (a driver rejecting with a bare string) still yields a
    // readable detail rather than "[object Object]".
    const nonError = await runNeuronsStalenessWatchdog(
      fakeDb("socket hangup").env,
      { recordException: (async () => true) as never },
    );
    assert.equal(nonError.reason, "query_failed");
    assert.equal(nonError.detail, "socket hangup");
  });

  test("a telemetry failure never fails the tick", async () => {
    const { env } = fakeDb(NOW - 2 * 60 * 60_000);
    const result = await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async () => {
        throw new Error("posthog down");
      }) as never,
    });
    assert.equal(result.ok, true);
    assert.equal(result.alerted, true);
  });

  test("the real recordExceptionEvent default engages and no-ops unconfigured", async () => {
    // No telemetry env configured: the real recorder returns false without
    // touching the network, so the default path is exercisable in-process.
    const { env } = fakeDb(NOW - 2 * 60 * 60_000);
    const result = await runNeuronsStalenessWatchdog(env, { now: () => NOW });
    assert.equal(result.ok, true);
    assert.equal(result.alerted, true);
  });
});

describe("the neurons lane, reached through the watchdog registry", () => {
  test("dispatches to the watchdog and returns its summary", async () => {
    const { env, queries, asked } = fakeDb(Date.now());
    const result = (await runStalenessLane(
      "neurons-staleness",
      env as unknown as Parameters<typeof handleScheduled>[1],
      {} as unknown as ExecutionContext,
    )) as { ok: boolean; alerted: boolean };
    assert.equal(result.ok, true);
    assert.equal(result.alerted, false);
    // The watchdog's two native reads ran. The subnet-lifecycle detection
    // folded into this tick (#10262) reads the same complete pass, so
    // `completeRows` may be asked more than once; neither lane reads the Neon
    // neuron tables.
    assert.ok(asked.includes("newestCapture"));
    assert.ok(asked.includes("completeRows"));
    assert.deepEqual(neuronTableReads(queries), []);
    // The durable record is the whole point: a healthy tick must be recorded
    // too, or "the watchdog stopped running" stays invisible.
    const verdicts = queries
      .filter((q) => q.text.includes("INSERT INTO ops.lane_verdicts"))
      .map((q) => q.values[0]);
    assert.ok(verdicts.includes("neurons-staleness"), String(verdicts));
  });
});

// ---- the threshold is the bare three-missed-ticks bound ----
//
// Every Neon write lane writes straight through its native runner: the write
// buffer that once held `neurons` rows for a flush interval is retired, so
// no write-visibility lag is added to the bound.
describe("the staleness threshold", () => {
  test("is the bare three-missed-ticks bound", () => {
    assert.equal(
      neuronsStalenessThresholdMs({}),
      NEURONS_STALENESS_THRESHOLD_MS,
    );
  });

  test("the env override is the bound", () => {
    assert.equal(
      neuronsStalenessThresholdMs({ NEURONS_STALENESS_THRESHOLD_MS: "300000" }),
      300_000,
    );
  });

  test("a lane past the bare bound alarms", async () => {
    // 50 minutes: over the 45-minute threshold, which no flush widens now.
    const recorded: { error?: Error }[] = [];
    const { env } = fakeDb(NOW - 50 * 60_000);
    const result = await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async (_e: never, event: never) => {
        recorded.push(event);
        return true;
      }) as never,
    });
    assert.equal(result.alerted, true);
    assert.equal(result.reason, "stale");
    assert.equal(result.threshold_ms, NEURONS_STALENESS_THRESHOLD_MS);
    assert.match(String(recorded[0].error?.message), /Neuron capture age/);
  });
});

describe("the stall message names what was measured, not a cause", () => {
  test("it reports the age without inferring a producer failure", async () => {
    const recorded: { error?: Error }[] = [];
    const { env } = fakeDb(NOW - 5 * 60 * 60_000);
    await runNeuronsStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async (_e: never, event: never) => {
        recorded.push(event);
        return true;
      }) as never,
    });
    const message = String(recorded[0].error?.message);
    assert.doesNotMatch(message, /stopped capturing/);
    assert.match(message, /300\.0 min old/);
    assert.ok(!message.includes("write buffer"));
    assert.ok(
      !message.includes("missed at least three ticks"),
      "the retired claim asserted a cause this watchdog cannot see",
    );
  });
});
