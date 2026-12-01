// The chain-detail live lane's alarm (#9208) and its cron wiring.
//
// This lane fails more quietly than the neurons one it is modelled on: a
// stalled chain-detail lane keeps the block list live and merely starts
// DECLINING drill-down, which is correct per request and invisible in
// aggregate. The alarm is the only thing that makes it visible, so the edges
// below -- a late-but-covered lane stays quiet, an empty tier is never
// "healthy" -- are the whole contract.
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";

// The store is Postgres now (#10179), reached through `new Client(...)` inside
// src/read-store.ts and src/lane-health-store.ts -- neither of which this
// watchdog can be handed, because it selects its own store from `env`. Mocking
// the module is the seam; see tests/helpers/pg-mock.ts for why it is a module
// mock and why the controller has to be built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import {
  CHAIN_DETAIL_STALENESS_THRESHOLD_MS,
  readChainDetailHead,
  evaluateChainDetailStaleness,
  runChainDetailStalenessWatchdog,
} from "../src/chain-detail-staleness-watchdog.ts";
import { CHAIN_CORE_NEWEST_BLOCK_SQL as CHAIN_DETAIL_HEAD_SQL } from "../src/chain-core-read.ts";
import { runStalenessLane } from "./helpers/staleness-lane.ts";

const NOW = 1_785_800_000_000;
const HEAD = 8_762_600;

/** Clear the shared controller, so one test's canned answer cannot leak into
 * the next -- the mock is module state and outlives a test. */
function resetPg() {
  pg.control.queries.length = 0;
  pg.control.answers = [];
  pg.control.rows = null;
  pg.control.failNext = null;
  pg.control.onQuery = null;
}

/** The lane's one read, answered from the pg double, plus the env that points
 * the watchdog at it.
 *
 * `queries` is a LIVE view over the mock's log rather than a copy, because the
 * callers destructure it and read it after the tick has run -- a getter would
 * be evaluated once, at destructure time, and freeze empty.
 *
 * `latest` and `head` are deliberately untyped: two cases below hand in
 * unparseable text, which is exactly the column value a shim can produce and
 * the thing the rule has to survive. */
function fakeDb(latest: unknown, head: unknown = HEAD) {
  const queries: string[] = [];
  resetPg();
  return {
    queries,
    env: chainEnv(async (text, values) => {
      queries.push(`${text} ${JSON.stringify(values)}`);
      return head === null && latest === null ? [] : [{ latest, head }];
    }),
  };
}

/** The env the watchdog reads: the chain core's read store, with the pg double
 * kept beside it for the lane verdict it records. */
function chainEnv(
  query: (text: string, values?: unknown[]) => Promise<unknown[]>,
) {
  return { ...pgMockEnv(), NATIVE_CHAIN_READ_STORE: { store: { query } } };
}

/** A store whose read throws. `unknown` rather than `Error` because a driver
 * rejecting with a bare string is one of the cases under test. */
function failingDb(error: unknown) {
  resetPg();
  return chainEnv(async () => {
    throw error;
  });
}

function collector() {
  const recorded: { error?: Error; route?: string; errorCode?: string }[] = [];
  return {
    recorded,
    recordException: (async (_env: never, event: never) => {
      recorded.push(event);
      return true;
    }) as never,
  };
}

describe("evaluateChainDetailStaleness", () => {
  test("a lane a few minutes behind is quiet; past the threshold it is a stall", () => {
    const late = evaluateChainDetailStaleness({
      latestObservedAtMs: NOW - 5 * 60_000,
      headBlock: HEAD,
      nowMs: NOW,
      thresholdMs: CHAIN_DETAIL_STALENESS_THRESHOLD_MS,
    });
    assert.equal(late.stale, false);
    assert.equal(late.reason, null);
    assert.equal(late.head_block, HEAD);

    const stalled = evaluateChainDetailStaleness({
      latestObservedAtMs: NOW - 21 * 60_000,
      headBlock: HEAD,
      nowMs: NOW,
      thresholdMs: CHAIN_DETAIL_STALENESS_THRESHOLD_MS,
    });
    assert.equal(stalled.stale, true);
    assert.equal(stalled.reason, "stale");
  });

  test("exactly at the threshold is NOT stale -- the boundary is inclusive-quiet", () => {
    const verdict = evaluateChainDetailStaleness({
      latestObservedAtMs: NOW - CHAIN_DETAIL_STALENESS_THRESHOLD_MS,
      headBlock: HEAD,
      nowMs: NOW,
      thresholdMs: CHAIN_DETAIL_STALENESS_THRESHOLD_MS,
    });
    assert.equal(verdict.stale, false);
  });

  test("an empty tier is a stall of infinite age, never a healthy quiet", () => {
    const verdict = evaluateChainDetailStaleness({
      latestObservedAtMs: null,
      headBlock: null,
      nowMs: NOW,
      thresholdMs: CHAIN_DETAIL_STALENESS_THRESHOLD_MS,
    });
    assert.equal(verdict.stale, true);
    assert.equal(verdict.reason, "no_rows");
    assert.equal(verdict.age_ms, null);
  });
});

describe("the threshold itself", () => {
  test("is five minutes, and that number is measured", () => {
    // Pinned as a literal so a change is deliberate, with the basis written
    // down -- the same rule the sibling coverage floors follow.
    //
    // Measured on production 2026-08-18 over the lane's full retained window
    // (1,858 writes, 6.2h): inter-write gaps p50 12.0s, p99 22.3s, p99.9 23.3s,
    // and EXACTLY ONE gap above 60s -- a 15m 06s stall that reached 15m 30s of
    // head age. Nothing at all falls between 23.3s and 906.6s.
    //
    // So the bound has to sit above the worst normal head age (~63s: p95 write
    // latency 40s plus a p99.9 gap) and below the stall it exists to report.
    // Five minutes is 4.8x clear of the first and well under the second; twenty
    // was above the stall entirely, which is why that stall never fired.
    assert.equal(CHAIN_DETAIL_STALENESS_THRESHOLD_MS, 5 * 60 * 1000);
    assert.ok(
      CHAIN_DETAIL_STALENESS_THRESHOLD_MS > 63_000,
      "must clear the worst normal head age, or it fires on healthy ticks",
    );
    assert.ok(
      CHAIN_DETAIL_STALENESS_THRESHOLD_MS < 906_600,
      "must sit below the measured stall, or it cannot report one",
    );
  });
});

describe("runChainDetailStalenessWatchdog", () => {
  test("a fresh lane reports quiet and records nothing", async () => {
    const { env, queries } = fakeDb(NOW - 60_000);
    const { recorded, recordException } = collector();
    const result = await runChainDetailStalenessWatchdog(env, {
      now: () => NOW,
      recordException,
    });
    assert.equal(result.ok, true);
    assert.equal(result.alerted, false);
    assert.deepEqual(recorded, []);
    // It measures the CHAIN's clock (the block's own time), not our write
    // clock: a poller re-POSTing the same two blocks forever must not read as
    // fresh. Mainnet's newest block, through the primary key.
    assert.equal(queries[0], `${CHAIN_DETAIL_HEAD_SQL} ["finney"]`);
    assert.match(CHAIN_DETAIL_HEAD_SQL, /COALESCE\(produced_at, observed_at\)/);
  });

  test("a stalled lane records ONE exception naming the age, threshold and head", async () => {
    const { env } = fakeDb(NOW - 90 * 60_000);
    const { recorded, recordException } = collector();
    const result = await runChainDetailStalenessWatchdog(env, {
      now: () => NOW,
      recordException,
    });
    assert.equal(result.alerted, true);
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].route, "watchdog:chain-detail-staleness");
    assert.equal(recorded[0].errorCode, "stale_lane");
    assert.match(String(recorded[0].error?.message), /90\.0 min behind/);
    assert.match(
      String(recorded[0].error?.message),
      new RegExp(
        `threshold ${CHAIN_DETAIL_STALENESS_THRESHOLD_MS / 60_000} min`,
      ),
    );
    assert.match(String(recorded[0].error?.message), new RegExp(String(HEAD)));
    assert.match(String(recorded[0].error?.message), /declining drill-down/);
  });

  test("an empty tier alerts with the no-blocks wording", async () => {
    const { env } = fakeDb(null, null);
    const { recorded, recordException } = collector();
    const result = await runChainDetailStalenessWatchdog(env, {
      now: () => NOW,
      recordException,
    });
    assert.equal(result.reason, "no_rows");
    assert.match(String(recorded[0].error?.message), /no blocks at all/);
    assert.match(String(recorded[0].error?.message), /head block none/);
  });

  test("a telemetry failure does not fail the tick", async () => {
    const { env } = fakeDb(NOW - 90 * 60_000);
    const result = await runChainDetailStalenessWatchdog(env, {
      now: () => NOW,
      recordException: (async () => {
        throw new Error("posthog down");
      }) as never,
    });
    assert.equal(result.ok, true);
    assert.equal(result.alerted, true);
  });

  test("the env threshold override wins over the default", async () => {
    const { env } = fakeDb(NOW - 6 * 60_000);
    const result = await runChainDetailStalenessWatchdog(
      {
        ...env,
        CHAIN_DETAIL_STALENESS_THRESHOLD_MS: "300000",
      },
      { now: () => NOW, recordException: (async () => true) as never },
    );
    assert.equal(result.alerted, true);
    assert.equal(result.threshold_ms, 300_000);
  });

  test("a missing binding and a failing query degrade to summaries, never throw", async () => {
    assert.deepEqual(await runChainDetailStalenessWatchdog({}), {
      ok: false,
      reason: "no store bound",
    });
    assert.deepEqual(await runChainDetailStalenessWatchdog(null), {
      ok: false,
      reason: "no store bound",
    });
    const result = await runChainDetailStalenessWatchdog(
      failingDb(new Error("the store exploded")),
      { now: () => NOW },
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "query_failed");
    assert.equal(result.detail, "the store exploded");
  });

  test("an unparseable observed_at reads as no rows, never as epoch 0", async () => {
    // Number("") is 0, which as an epoch is 1970 -- an age of 56 years, which
    // would alert with a wildly wrong number instead of the honest "no rows".
    const { env } = fakeDb("not-a-number" as never, "also-bad" as never);
    const { recorded, recordException } = collector();
    const result = await runChainDetailStalenessWatchdog(env, {
      now: () => NOW,
      recordException,
    });
    assert.equal(result.reason, "no_rows");
    assert.equal(result.head_block, null);
    assert.match(String(recorded[0].error?.message), /no blocks at all/);
  });

  test("the head read answers nothing without a chain core, for /health too", async () => {
    assert.deepEqual(await readChainDetailHead({}), {
      latestObservedAtMs: null,
      headBlock: null,
    });
  });

  test("a non-Error throw is still reported as a string", async () => {
    const result = await runChainDetailStalenessWatchdog(failingDb("boom"));
    assert.equal(result.detail, "boom");
  });

  test("uses the real clock and telemetry when no deps are injected", async () => {
    // The default branches (deps.now ?? Date.now, deps.recordException ??
    // recordExceptionEvent) are the ones production actually runs.
    const { env } = fakeDb(Date.now() - 1_000);
    const result = await runChainDetailStalenessWatchdog(env);
    assert.equal(result.ok, true);
    assert.equal(result.alerted, false);
  });
});

describe("the cron wiring", () => {
  test("the watchdog cron reaches the watchdog, and reports its verdict", async () => {
    const { env } = fakeDb(Date.now() - 1_000);
    const result = (await runStalenessLane(
      "chain-detail-staleness",
      env as never,
      {} as never,
    )) as Record<string, unknown>;
    assert.equal(result.ok, true);
    assert.equal(result.alerted, false);
  });
});
