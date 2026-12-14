import assert from "node:assert/strict";
import { test } from "vitest";
import { createPgLaneHealth } from "../src/lane-health-pg.ts";
import { laneHealthStore } from "../src/lane-health-store.ts";
import {
  loadLatestLaneHealth,
  recordLaneVerdict,
  type LaneHealthRecord,
} from "../src/lane-health.ts";
import {
  loadLaneFaultRates,
  loadLaneMaxGap,
  loadLaneStaleRuns,
  loadLaneUnknownRuns,
  LANE_ALARM_MIN_CADENCE_SAMPLES,
} from "../src/lane-alarm.ts";

/** The ops source's two handles, recording what each is asked. */
function fixture() {
  const calls: { handle: string; text: string; values: unknown[] }[] = [];
  let rows: Record<string, unknown>[] = [];
  let failure: Error | undefined;
  const handle = (name: string) => ({
    async query<Row>(text: string, values: unknown[] = []) {
      calls.push({ handle: name, text, values });
      if (failure) throw failure;
      return rows as Row[];
    },
    async first<Row>(): Promise<Row | null> {
      throw new Error("receipt unavailable");
    },
  });
  const store = createPgLaneHealth({
    read: handle("read"),
    producer: {
      ...handle("producer"),
      async run() {
        throw new Error("the lane store takes no untyped statement");
      },
      async transaction() {
        throw new Error("the lane store opens no transaction");
      },
    },
  });
  return {
    store,
    calls,
    rows(value: typeof rows) {
      rows = value;
    },
    fail(error: Error) {
      failure = error;
    },
  };
}

const record: LaneHealthRecord = {
  lane: "blocks",
  verdict: "stale",
  age_ms: 1_500,
  detail: "behind",
  checked_at: 1_700_000_000_123,
};

test("explicit native lane capability keeps one owner and preserves explicit test injection", () => {
  const native = fixture().store;
  const injected = fixture().store;
  const env = { LANE_HEALTH_STORE: native };
  assert.equal(laneHealthStore(env), native);
  assert.equal(laneHealthStore(env, injected), injected);
  assert.equal(laneHealthStore({ LANE_HEALTH_STORE: undefined }), undefined);
  assert.equal(laneHealthStore(42), undefined);
  assert.equal(laneHealthStore(null), undefined);
});

test("the ops store takes no SQL: every operation is its own typed statement", () => {
  // Exactly the five named operations: no `query`/`run` (the SQL shape
  // retired with the D1/Neon stores), no retention hook, no handle to close.
  const { store } = fixture();
  assert.deepEqual(Object.keys(store).sort(), [
    "faultRates",
    "insert",
    "latest",
    "maxGaps",
    "verdictRuns",
  ]);
});

test("a verdict is written with its lane, in published units, and pruned by the retention lane", async () => {
  const f = fixture();
  f.rows([
    {
      lane: "blocks",
      verdict: "stale",
      age_ms: "1500",
      detail: "behind",
      checked_at: "1700000000123",
    },
  ]);
  assert.equal(await recordLaneVerdict(f.store, record), true);
  assert.equal(
    await recordLaneVerdict(f.store, record, { confirm: true }),
    true,
  );
  assert.equal(f.calls.length, 2, "no retention statement rides the write");
  for (const call of f.calls) {
    assert.equal(call.handle, "producer");
    assert.match(call.text, /INSERT INTO ops\.lanes \(lane\) VALUES \(\$1\)/);
    assert.match(call.text, /INSERT INTO ops\.lane_verdicts/);
    assert.match(call.text, /ops\.ms_instant\(\$5::bigint\)/);
    assert.match(call.text, /ops\.ms_span\(\$3::bigint\)/);
    assert.deepEqual(call.values, [
      "blocks",
      "stale",
      1_500,
      "behind",
      1_700_000_000_123,
    ]);
  }
});

test("a confirmed write checks the row the store returned", async () => {
  const f = fixture();
  const failures: string[] = [];
  const onFailure = (reason: string) => failures.push(reason);
  f.rows([]);
  assert.equal(
    await recordLaneVerdict(f.store, record, { confirm: true, onFailure }),
    false,
  );
  f.rows([{ ...record, verdict: "ok" }]);
  assert.equal(
    await recordLaneVerdict(f.store, record, { confirm: true, onFailure }),
    false,
  );
  assert.deepEqual(failures, ["returned_count", "returned_identity"]);
});

test("a missing receipt keeps every original verdict", async () => {
  const f = fixture();
  const lane = "subnet-history-backfill";
  const ok = { ...record, lane, verdict: "ok" };
  for (const detail of ["0 scanned, 0 written, 0 error(s)", "still working"]) {
    f.rows([{ ...record }, { ...ok, detail }]);
    assert.deepEqual(await loadLatestLaneHealth(f.store), {
      blocks: record,
      [lane]: { ...ok, detail },
    });
  }
});

test("the readers ask the ops tables by name, with their bounds as parameters", async () => {
  const f = fixture();
  f.rows([
    {
      lane: "blocks",
      verdict: "stale",
      age_ms: "2000",
      detail: null,
      checked_at: "1700000000000",
      n: "3",
      max_gap: "900000",
      since: "1699999000000",
      ticks: "4",
      sampled: "10",
      faulty: "4",
    },
  ]);
  assert.deepEqual(await loadLatestLaneHealth(f.store), {
    blocks: {
      lane: "blocks",
      verdict: "stale",
      age_ms: 2000,
      detail: null,
      checked_at: 1_700_000_000_000,
    },
  });
  assert.match(f.calls.at(-1)!.text, /FROM ops\.lanes l CROSS JOIN LATERAL/);
  assert.match(f.calls.at(-1)!.text, /WHEN 'stale' THEN 2/);
  assert.deepEqual(await loadLaneMaxGap(f.store, 10), { blocks: 900_000 });
  assert.match(f.calls.at(-1)!.text, /lag\(checked_at\)/);
  assert.deepEqual(f.calls.at(-1)!.values, [
    10,
    LANE_ALARM_MIN_CADENCE_SAMPLES,
  ]);
  assert.deepEqual(await loadLaneStaleRuns(f.store), {
    blocks: { since: 1_699_999_000_000, ticks: 4 },
  });
  assert.deepEqual(f.calls.at(-1)!.values, ["stale"]);
  await loadLaneUnknownRuns(f.store);
  assert.deepEqual(f.calls.at(-1)!.values, ["unknown"]);
  assert.deepEqual(await loadLaneFaultRates(f.store, 20), {
    blocks: { sampled: 10, faulty: 4, since: 1_699_999_000_000 },
  });
  assert.match(f.calls.at(-1)!.text, /verdict IN \('stale', 'unknown'\)/);
  assert.deepEqual(f.calls.at(-1)!.values, [20]);
  assert.ok(f.calls.every((call) => call.handle === "read"));
  assert.ok(f.calls.every((call) => !/\blane_health\b/.test(call.text)));
});

test("native failures retain the original error and never select another destination", async () => {
  const f = fixture();
  const failure = new Error("database unavailable");
  f.fail(failure);
  const selected = laneHealthStore({
    LANE_HEALTH_STORE: f.store,
  });
  await assert.rejects(selected!.latest!(), (error) => error === failure);
  assert.equal(await recordLaneVerdict(selected, record), false);
  assert.deepEqual(await loadLatestLaneHealth(selected), {});
  assert.deepEqual(await loadLaneFaultRates(selected, 0), {});
  assert.deepEqual(await loadLaneMaxGap(selected, 0), {});
  assert.deepEqual(await loadLaneStaleRuns(selected), {});
});
