import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import {
  createPgRetentionStore,
  LANE_VERDICT_PRUNE_BATCH,
} from "../src/pg-retention.ts";
import { selectedNativeRetentionStore } from "../src/native-retention-store.ts";
import {
  MIN_RETENTION_MS,
  NEON_PRUNE_PLANS,
  runNeonPrune,
} from "../src/neon-prune.ts";
import type { PgTransaction, PgTransactionRunner } from "../src/pg-pool.ts";

afterEach(() => vi.restoreAllMocks());

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 4);

/** The app and ops sources: the app windows' impact read and delete, the
 * declared windows, the lane verdict prune and the recorded state. */
function fixture() {
  const calls: { text: string; values?: unknown[] }[] = [];
  const state: unknown[][] = [];
  let impact: unknown = { doomed: "2", survivors: "1" };
  let changes = 2;
  let verdictChanges = 3;
  let windows: unknown = [
    { relation: "app.surface_checks", keep_ms: String(30 * DAY) },
    { relation: "app.subnet_burn_history", keep_ms: 90 * DAY },
    { relation: "ops.lane_verdicts", keep_ms: String(90 * DAY) },
  ];
  let fail:
    | "impact"
    | "delete"
    | "raw"
    | "commit"
    | "windows"
    | "verdicts"
    | "state"
    | undefined;
  const transaction: PgTransactionRunner = async (run, options) => {
    assert.equal(options?.isolation, "read committed");
    const scope: PgTransaction = {
      async query<Row>() {
        return [] as Row[];
      },
      async first<Row>(text: string, values?: unknown[]) {
        calls.push({ text, values });
        if (fail === "impact") throw new Error("read rejected");
        return impact as Row;
      },
      async run(text, values) {
        calls.push({ text, values });
        if (text.includes("ops.lane_verdicts")) {
          if (fail === "verdicts") throw new Error("verdicts rejected");
          return { changes: verdictChanges };
        }
        if (
          text.startsWith("DELETE") &&
          fail &&
          ["delete", "raw"].includes(fail)
        ) {
          if (fail === "raw") throw "rejected";
          throw new Error("delete rejected");
        }
        return { changes };
      },
    };
    const result = await run(scope);
    if (fail === "commit") throw new Error("commit rejected");
    return result;
  };
  const app = {
    schema: "app",
    access: "read-write" as const,
    relations: ["surface_checks", "subnet_burn_history"],
    transaction,
    read: {
      async query<Row>(): Promise<Row[]> {
        throw new Error("app windows are read in their own transaction");
      },
      async first<Row>(): Promise<Row | null> {
        throw new Error("unused");
      },
    },
    producer: {} as never,
  };
  const ops = {
    schema: "ops",
    access: "read-write" as const,
    relations: [
      "lane_verdicts",
      "lanes",
      "retention_state",
      "retention_windows",
    ],
    transaction,
    read: {
      async query<Row>(text: string): Promise<Row[]> {
        calls.push({ text });
        if (fail === "windows") throw new Error("windows rejected");
        return windows as Row[];
      },
      async first<Row>(): Promise<Row | null> {
        throw new Error("unused");
      },
    },
    producer: {
      async run(text: string, values?: unknown[]) {
        if (fail === "state") throw new Error("state rejected");
        assert.match(text, /INSERT INTO ops\.retention_state/);
        state.push(values ?? []);
        return { changes: 1 };
      },
    } as never,
  };
  return {
    calls,
    state,
    app,
    ops,
    impact(value: unknown) {
      impact = value;
    },
    changes(value: number) {
      changes = value;
    },
    verdictChanges(value: number) {
      verdictChanges = value;
    },
    windows(value: unknown) {
      windows = value;
    },
    fail(value: typeof fail) {
      fail = value;
    },
  };
}

test("native retention selection requires a complete explicit capability", () => {
  for (const env of [null, undefined, 1, "", false, {}])
    assert.equal(selectedNativeRetentionStore(env), null);
  const f = fixture();
  const store = createPgRetentionStore(f.app, f.ops);
  assert.equal(
    selectedNativeRetentionStore({ NATIVE_RETENTION_STORE: store }),
    store,
  );
  for (const value of [null, false, {}, { prune: 1 }])
    assert.throws(
      () => selectedNativeRetentionStore({ NATIVE_RETENTION_STORE: value }),
      /incomplete/,
    );
});

test("retention needs complete writable app and ops ownership and safe identifiers", () => {
  const f = fixture();
  for (const [app, ops] of [
    [{ ...f.app, schema: "jobs" }, f.ops],
    [{ ...f.app, access: "read" as const }, f.ops],
    [{ ...f.app, relations: ["surface_checks"] }, f.ops],
    [f.app, { ...f.ops, schema: "app" }],
    [f.app, { ...f.ops, relations: ["lane_verdicts", "retention_windows"] }],
  ] as const)
    assert.throws(
      () => createPgRetentionStore(app, ops),
      /complete writable app and ops/,
    );
  // The serving composition binds it over a read-only ops source.
  createPgRetentionStore(f.app, { ...f.ops, access: "read" as const });
  const plan = NEON_PRUNE_PLANS.surface_checks!;
  const saved = { ...plan };
  try {
    plan.column = "unsafe-column";
    assert.throws(() => createPgRetentionStore(f.app, f.ops), /identifier/i);
    plan.column = saved.column;
    plan.table = "unsafe-table";
    f.app.relations.push("unsafe-table");
    assert.throws(() => createPgRetentionStore(f.app, f.ops), /identifier/i);
  } finally {
    Object.assign(plan, saved);
  }
});

test("each window prunes at the cutoff its declared window sets, and records where it got to", async () => {
  const f = fixture();
  const native = createPgRetentionStore(f.app, f.ops);
  assert.deepEqual(await native.prune(NOW), [
    { table: "surface_checks", deleted: 2 },
    { table: "subnet_burn_history", deleted: 2 },
    { table: "lane_verdicts", deleted: 3 },
  ]);
  assert.match(f.calls[0]!.text, /FROM ops\.retention_windows/);
  for (const [index, owner, keep] of [
    [0, NEON_PRUNE_PLANS.surface_checks!, 30 * DAY],
    [1, NEON_PRUNE_PLANS.subnet_burn_history!, 90 * DAY],
  ] as const) {
    const [lock, count, deletion] = f.calls.slice(1 + index * 3, 4 + index * 3);
    assert.equal(
      lock!.text,
      `LOCK TABLE app.${owner.table} IN SHARE ROW EXCLUSIVE MODE`,
    );
    assert(count!.text.includes(`${owner.column}<$1`));
    assert.deepEqual(count!.values, [NOW - keep]);
    assert.equal(
      deletion!.text,
      `DELETE FROM app.${owner.table} WHERE ${owner.column}<$1`,
    );
    assert.deepEqual(deletion!.values, count!.values);
  }
  const verdicts = f.calls.at(-1)!;
  assert.match(verdicts.text, /DELETE FROM ops\.lane_verdicts/);
  // Never a lane's newest tick.
  assert.match(verdicts.text, /max\(n\.checked_at\)/);
  assert.deepEqual(verdicts.values, [NOW - 90 * DAY, LANE_VERDICT_PRUNE_BATCH]);
  assert.deepEqual(f.state, [
    ["app.surface_checks", NOW, NOW - 30 * DAY, 2, "pruned", null],
    ["app.subnet_burn_history", NOW, NOW - 90 * DAY, 2, "pruned", null],
    ["ops.lane_verdicts", NOW, NOW - 90 * DAY, 3, "pruned", null],
  ]);
  for (const now of [-1, 0.5, Infinity, NaN])
    await assert.rejects(native.prune(now), /timestamp is invalid/);
});

test("a window that is not declared, or not readable, or under its floor is never pruned", async () => {
  const f = fixture();
  const native = createPgRetentionStore(f.app, f.ops);
  f.windows([
    { relation: "app.surface_checks", keep_ms: String(MIN_RETENTION_MS - 1) },
    { relation: "ops.lane_verdicts", keep_ms: "not a span" },
  ]);
  assert.deepEqual(await native.prune(NOW), [
    {
      table: "surface_checks",
      deleted: 0,
      skipped: "declared window is below its safe floor",
    },
    { table: "subnet_burn_history", deleted: 0, skipped: "no declared window" },
    {
      table: "lane_verdicts",
      deleted: 0,
      skipped: "declared window is below its safe floor",
    },
  ]);
  f.fail("windows");
  assert(
    (await native.prune(NOW)).every(
      (outcome) => outcome.skipped === "windows unreadable",
    ),
  );
  // Only the declarations were read; nothing was deleted or recorded.
  assert(f.calls.every((call) => call.text.includes("ops.retention_windows")));
  assert.deepEqual(f.state, []);
});

test("retention refuses unreadable or all-stale impacts and counts actual deletion", async () => {
  const f = fixture();
  const native = createPgRetentionStore(f.app, f.ops);
  const app = async () => (await native.prune(NOW)).slice(0, 2);
  for (const impact of [
    null,
    { doomed: "bad", survivors: "1" },
    { doomed: -1, survivors: 1 },
    { doomed: 1, survivors: -1 },
    { doomed: 1, survivors: 0.5 },
  ]) {
    f.impact(impact);
    assert(
      (await app()).every((outcome) => outcome.skipped === "impact unreadable"),
    );
  }
  f.impact({ doomed: "0", survivors: "0" });
  assert(
    (await app()).every((outcome) => outcome.deleted === 0 && !outcome.skipped),
  );
  f.impact({ doomed: "2", survivors: "0" });
  assert(
    (await app()).every(
      (outcome) =>
        outcome.skipped ===
        "refused: every one of 2 row(s) is older than the cutoff",
    ),
  );
  assert.equal(f.state.at(-2)![4], "refused");
  f.impact({ doomed: "2", survivors: "1" });
  f.changes(1);
  assert((await app()).every((outcome) => outcome.deleted === 1));
  f.changes(-1);
  assert(
    (await app()).every(
      (outcome) =>
        outcome.skipped ===
        "delete not acknowledged: Invalid native retention deletion receipt",
    ),
  );
  assert.equal(f.state.at(-2)![4], "failed");
  f.changes(2);
  for (const [failure, message] of [
    ["impact", "impact unreadable"],
    ["delete", "delete not acknowledged: delete rejected"],
    ["raw", "delete not acknowledged: rejected"],
    ["commit", "delete not acknowledged: commit rejected"],
  ] as const) {
    f.fail(failure);
    assert((await app()).every((outcome) => outcome.skipped === message));
  }
});

test("a lane verdict prune that fails or miscounts is reported, and a state that cannot be written says so", async () => {
  const f = fixture();
  const native = createPgRetentionStore(f.app, f.ops);
  const verdicts = async () => (await native.prune(NOW)).at(-1);
  f.verdictChanges(-1);
  assert.deepEqual(await verdicts(), {
    table: "lane_verdicts",
    deleted: 0,
    skipped:
      "delete not acknowledged: Invalid native retention deletion receipt",
  });
  f.fail("verdicts");
  assert.deepEqual(await verdicts(), {
    table: "lane_verdicts",
    deleted: 0,
    skipped: "delete not acknowledged: verdicts rejected",
  });
  assert.deepEqual(f.state.at(-1), [
    "ops.lane_verdicts",
    NOW,
    NOW - 90 * DAY,
    0,
    "failed",
    "delete not acknowledged: verdicts rejected",
  ]);
  f.verdictChanges(3);
  f.fail("state");
  assert.deepEqual(await native.prune(NOW), [
    {
      table: "surface_checks",
      deleted: 2,
      skipped: "state not recorded: state rejected",
    },
    {
      table: "subnet_burn_history",
      deleted: 2,
      skipped: "state not recorded: state rejected",
    },
    {
      table: "lane_verdicts",
      deleted: 3,
      skipped: "state not recorded: state rejected",
    },
  ]);
  f.fail(undefined);
  f.verdictChanges(-1);
  f.fail("state");
  assert.deepEqual(await verdicts(), {
    table: "lane_verdicts",
    deleted: 0,
    skipped:
      "delete not acknowledged: Invalid native retention deletion receipt; state not recorded: state rejected",
  });
});

test("the prune lane selects native storage and preserves health verdicts", async () => {
  const writes: unknown[][] = [];
  const env = {
    NATIVE_RETENTION_STORE: {
      async prune(at: number) {
        assert.equal(at, 42);
        return [{ table: "surface_checks", deleted: 2 }];
      },
    },
    D1_STATE_TABLES: "surface_checks,subnet_burn_history",
    D1_STATE: {
      prepare() {
        throw new Error("legacy selected");
      },
      async batch() {
        throw new Error("legacy selected");
      },
    },
  };
  const deps = {
    now: () => 42,
    laneHealthDb: {
      async query() {
        return [];
      },
      async run(_text: string, values?: unknown[]) {
        writes.push(values ?? []);
        return { changes: 1 };
      },
    },
  };
  assert.deepEqual(await runNeonPrune(env, { waitUntil() {} }, deps), {
    attempted: true,
    outcomes: [{ table: "surface_checks", deleted: 2 }],
  });
  assert(writes[0]!.includes("ok"));
  env.NATIVE_RETENTION_STORE.prune = async () => [
    { table: "surface_checks", deleted: 0, skipped: "impact unreadable" },
  ];
  vi.spyOn(Date, "now").mockReturnValue(42);
  await runNeonPrune(
    env,
    { waitUntil() {} },
    { laneHealthDb: deps.laneHealthDb },
  );
  assert(writes.some((values) => values.includes("stale")));
});
