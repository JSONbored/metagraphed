// The RPC-usage capture alarm (#9228), judged on the writer's own counters.
//
// The lane this watches once failed silently for over a day: the proxy kept
// serving, /api/v1/rpc/usage kept answering, and the requests it served were
// never captured. So these tests are about the one thing that separates a
// broken writer from a quiet one -- requests served but not written -- and
// about the tick never throwing, because a watchdog that crashes reports
// nothing at all.
//
// The age of the newest row cannot make that separation any more: measured
// 2026-12-02, the proxy served 21 requests in seven days, so a two-hour gap
// between rows was a quiet window and the old rule alarmed on a healthy writer.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  createRpcUsageStalenessWatchdog,
  evaluateRpcUsageWriter,
} from "../src/rpc-usage-staleness-watchdog.ts";
import type { LaneHealthRecord } from "../src/lane-health.ts";
import type { RpcUsageWriterStats } from "../src/rpc-usage-store.ts";
import type { Row } from "./row-type.ts";

const NOW = 1_785_600_000_000;

function stats(values: Partial<RpcUsageWriterStats> = {}) {
  const zero: RpcUsageWriterStats = {
    accepted: 0,
    persisted: 0,
    rejected: 0,
    failures: 0,
    pending: 0,
    pendingBytes: 0,
  };
  return { ...zero, ...values };
}

describe("evaluateRpcUsageWriter", () => {
  test("an idle window is healthy, not a stall", () => {
    // The 2026-12-02 shape: hours with no proxied request at all. Nothing
    // served, nothing waiting, nothing failed is a quiet writer.
    const empty = evaluateRpcUsageWriter({
      previous: stats(),
      current: stats(),
    });
    assert.deepEqual(empty, {
      stale: false,
      reason: null,
      served: 0,
      persisted: 0,
      rejected: 0,
      failures: 0,
      owed: 0,
      pending: 0,
    });
    const quiet = stats({ accepted: 21, persisted: 21 });
    const idle = evaluateRpcUsageWriter({ previous: quiet, current: quiet });
    assert.equal(idle.stale, false);
  });

  test("served and written is healthy, counted over the window only", () => {
    const verdict = evaluateRpcUsageWriter({
      previous: stats({ accepted: 100, persisted: 100 }),
      current: stats({ accepted: 103, persisted: 103 }),
    });
    assert.equal(verdict.stale, false);
    assert.equal(verdict.served, 3);
    assert.equal(verdict.persisted, 3);
  });

  test("a request pending at the check is owed by the next window", () => {
    // Served a second before the tick, before the next flush: not stale now.
    const verdict = evaluateRpcUsageWriter({
      previous: stats(),
      current: stats({ accepted: 1, pending: 1 }),
    });
    assert.equal(verdict.stale, false);
    assert.equal(verdict.pending, 1);
    // The next window writes it and stays healthy.
    const next = evaluateRpcUsageWriter({
      previous: stats({ accepted: 1, pending: 1 }),
      current: stats({ accepted: 1, persisted: 1 }),
    });
    assert.equal(next.stale, false);
  });

  test("served but refused capture is stale", () => {
    const verdict = evaluateRpcUsageWriter({
      previous: stats({ accepted: 5, persisted: 5 }),
      current: stats({ accepted: 5, persisted: 5, rejected: 2 }),
    });
    assert.equal(verdict.stale, true);
    assert.equal(verdict.reason, "unpersisted");
    assert.equal(verdict.served, 2);
    assert.equal(verdict.rejected, 2);
  });

  test("a flush failure is stale, ahead of every other reason", () => {
    const verdict = evaluateRpcUsageWriter({
      previous: stats({ pending: 4 }),
      current: stats({ accepted: 3, rejected: 1, failures: 2, pending: 7 }),
    });
    assert.equal(verdict.stale, true);
    assert.equal(verdict.reason, "flush_failed");
    assert.equal(verdict.failures, 2);
  });

  test("rows left unwritten for a whole window are a stall", () => {
    const stalled = evaluateRpcUsageWriter({
      previous: stats({ accepted: 3, pending: 3 }),
      current: stats({ accepted: 3, persisted: 2, pending: 1 }),
    });
    assert.equal(stalled.stale, true);
    assert.equal(stalled.reason, "backlog");
    assert.equal(stalled.owed, 3);
    assert.equal(stalled.persisted, 2);
    // Exactly the inherited rows written is enough.
    const drained = evaluateRpcUsageWriter({
      previous: stats({ accepted: 3, pending: 3 }),
      current: stats({ accepted: 3, persisted: 3 }),
    });
    assert.equal(drained.stale, false);
  });
});

/** A store fake whose counters a test moves between ticks. */
function writer(initial: Partial<RpcUsageWriterStats> = {}) {
  let current = stats(initial);
  const store = {
    record: () => true,
    load: async () => null,
    stats: () => ({ ...current }),
  };
  return {
    env: { RPC_USAGE_STORE: store } as unknown as Env,
    set(values: Partial<RpcUsageWriterStats>) {
      current = stats({ ...current, ...values });
    },
  };
}

function sinks() {
  const alerts: Row[] = [];
  const verdicts: LaneHealthRecord[] = [];
  async function recordException(_env: unknown, event: Row) {
    alerts.push(event);
    return true;
  }
  async function insert(record: LaneHealthRecord) {
    verdicts.push(record);
    return [record];
  }
  const tick = createRpcUsageStalenessWatchdog({
    now: () => NOW,
    recordException: recordException as never,
    laneHealthDb: { insert },
  });
  return { alerts, verdicts, tick };
}

describe("createRpcUsageStalenessWatchdog", () => {
  test("an idle writer alerts nothing and records an ok verdict", async () => {
    const { env } = writer();
    const { alerts, verdicts, tick } = sinks();
    const result = await tick(env);
    assert.equal(result.ok, true);
    assert.equal(result.alerted, false);
    assert.equal(result.served, 0);
    assert.equal(alerts.length, 0, "zero alerts is the correct steady state");
    const counts = "served=0, persisted=0, rejected=0, failures=0";
    assert.deepEqual(verdicts, [
      {
        lane: "rpc-usage-staleness",
        verdict: "ok",
        age_ms: null,
        detail: `${counts}, owed=0, pending=0`,
        checked_at: NOW,
      },
    ]);
  });

  test("served but unpersisted alerts once, verdict stale", async () => {
    const { env } = writer({ accepted: 4, persisted: 4, rejected: 2 });
    const { alerts, verdicts, tick } = sinks();
    const result = await tick(env);
    assert.equal(result.ok, true);
    assert.equal(result.alerted, true);
    assert.equal(result.reason, "unpersisted");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]!.route, "watchdog:rpc-usage-staleness");
    assert.equal(alerts[0]!.fingerprintDetail, "stale-lane");
    assert.equal(alerts[0]!.errorCode, "stale_lane");
    const message = String((alerts[0]!.error as Error).message);
    assert.match(message, /refused 2 served request\(s\) since the last/);
    assert.match(message, /\(served=6, persisted=4, rejected=2/);
    assert.equal(verdicts[0]!.verdict, "stale");
    assert.match(String(verdicts[0]!.detail), /^unpersisted \(served=6, /);
  });

  test("flush failures are stale", async () => {
    const { env } = writer({ accepted: 3, failures: 2, pending: 3 });
    const { alerts, verdicts, tick } = sinks();
    const result = await tick(env);
    assert.equal(result.reason, "flush_failed");
    assert.equal(alerts.length, 1);
    const message = String((alerts[0]!.error as Error).message);
    assert.match(message, /failed 2 flush/);
    assert.equal(verdicts[0]!.verdict, "stale");
  });

  test("the #9228 case still alarms: served, no row written", async () => {
    // The proxy serves; the writer accepts and never writes a row. The first
    // tick owes nothing yet; the next one finds the whole backlog unwritten.
    const proxy = writer();
    const { alerts, verdicts, tick } = sinks();
    proxy.set({ accepted: 5, pending: 5 });
    const first = await tick(proxy.env);
    assert.equal(first.alerted, false);
    proxy.set({ accepted: 9, pending: 9 });
    const result = await tick(proxy.env);
    assert.equal(result.alerted, true);
    assert.equal(result.reason, "backlog");
    assert.equal(result.served, 4);
    assert.equal(alerts.length, 1);
    const message = String((alerts[0]!.error as Error).message);
    assert.match(message, /left 5 of 5 waiting row\(s\) unwritten/);
    const states = verdicts.map((row) => row.verdict);
    assert.deepEqual(states, ["ok", "stale"]);
  });

  test("each tick judges only its own window", async () => {
    // So a recovered writer clears on the next tick.
    const proxy = writer({ accepted: 2, rejected: 1, persisted: 2 });
    const { alerts, tick } = sinks();
    const first = await tick(proxy.env);
    assert.equal(first.alerted, true);
    // Nothing new refused since: the old refusal is not re-alarmed.
    proxy.set({ accepted: 3, persisted: 3 });
    const result = await tick(proxy.env);
    assert.equal(result.alerted, false);
    assert.equal(result.served, 1);
    assert.equal(alerts.length, 1);
  });

  test("a store it has not read before is judged from zero", async () => {
    const first = writer({ accepted: 7, persisted: 7 });
    const { tick } = sinks();
    await tick(first.env);
    // A different writer: its counters are not a window over the first's.
    const second = writer({ accepted: 2, persisted: 2 });
    const result = await tick(second.env);
    assert.equal(result.alerted, false);
    assert.equal(result.served, 2);
    assert.equal(result.persisted, 2);
  });

  test("no writer in this process is a missed report", async () => {
    const { alerts, verdicts, tick } = sinks();
    const missed = { ok: false, reason: "no native writer bound" };
    for (const env of [null, undefined, {} as unknown as Env]) {
      assert.deepEqual(await tick(env), missed);
    }
    assert.equal(alerts.length, 0);
    assert.equal(verdicts.length, 0);
  });

  test("defaults to the real recorder and clock", async () => {
    // No seam is injected. Unconfigured telemetry makes recordExceptionEvent
    // a no-op returning false, and no lane-health store makes the verdict
    // write a no-op. The tick still completes and still reports.
    const { env } = writer({ accepted: 1, rejected: 1 });
    const result = await createRpcUsageStalenessWatchdog()(env);
    assert.equal(result.ok, true);
    assert.equal(result.alerted, true);
  });
});
