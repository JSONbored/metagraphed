import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "vitest";
import {
  capacityRetryMs,
  createPgAccountUsage,
  isCalendarDay,
} from "../src/account-usage-pg.ts";
import { PgRuntimeAtCapacityError } from "../src/pg-admission.ts";
import type { PgStoreRuntime } from "../src/pg-store-runtime.ts";
import type { UsageRollupBucket } from "../src/usage-rollup.ts";

const bucket = {
  day: "2026-11-04",
  family: "fixture",
  cost_shape: "edge",
  request_count: 1,
  keyed_count: 1,
};

const digestOf = (buckets: readonly UsageRollupBucket[]) =>
  createHash("sha256").update(JSON.stringify(buckets)).digest("hex");

function fixture(
  buckets: readonly UsageRollupBucket[] = [bucket],
  options: {
    receipt?: { digest: string; applied: boolean; live: boolean } | null;
  } = {},
) {
  const writes: { text: string; values: unknown[] }[] = [];
  const locks: unknown[] = [];
  let calls = 0;
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(callback) {
      calls += 1;
      return callback({
        async query<Row>(text: string, values: unknown[] = []) {
          if (text.includes("pg_advisory_xact_lock"))
            locks.push(JSON.parse(String(values[0])));
          return [] as Row[];
        },
        async first<Row>(text: string) {
          if (text.includes("FROM app.route_usage_receipts"))
            return (
              Object.hasOwn(options, "receipt")
                ? options.receipt
                : { digest: digestOf(buckets), applied: false, live: true }
            ) as Row | null;
          throw new Error("Unexpected read");
        },
        async run(text, values = []) {
          writes.push({ text, values });
          return { changes: 1 };
        },
      });
    },
  };
  return {
    runtime,
    writes,
    locks,
    calls: () => calls,
    usage: createPgAccountUsage(runtime),
  };
}

const rollupWrites = (f: ReturnType<typeof fixture>) =>
  f.writes.filter((write) =>
    write.text.startsWith("INSERT INTO app.route_usage_daily"),
  );

test("a calendar day is the only day a counter takes", () => {
  for (const day of ["2026-11-04", "2024-02-29"]) assert.ok(isCalendarDay(day));
  for (const day of ["2026-02-31", "2026-13-01", "2026-1-4", "", 20261104])
    assert.ok(!isCalendarDay(day));
});

test("a daily increment adds one request or one refusal to the user's day, under the row's own lock", async () => {
  const f = fixture();
  await f.usage.increment({
    accountKind: "github",
    accountId: 42,
    day: bucket.day,
    route: "/fixture",
    rejected: false,
  });
  assert.deepEqual(f.locks, [
    ["account-usage", "github", "42", bucket.day, "/fixture"],
  ]);
  assert.match(
    f.writes[0]!.text,
    /^INSERT INTO app\.usage_daily \(user_kind, user_id, day, route, request_count, rejected_count\) VALUES \(\?, \?, \?::date, \?, \?, \?\) ON CONFLICT \(user_kind, user_id, day, route\) DO UPDATE SET request_count = usage_daily\.request_count \+ EXCLUDED\.request_count, rejected_count = usage_daily\.rejected_count \+ EXCLUDED\.rejected_count$/,
  );
  assert.deepEqual(f.writes[0]!.values, [
    "github",
    42,
    bucket.day,
    "/fixture",
    1,
    0,
  ]);
  await f.usage.increment({
    accountKind: "rpc",
    accountId: 7,
    day: bucket.day,
    route: "/fixture",
    rejected: true,
  });
  assert.deepEqual(f.writes[1]!.values.slice(4), [0, 1]);
});

test("an increment no user row could hold is refused before the store is asked", async () => {
  const f = fixture();
  for (const input of [
    { accountKind: "other" },
    { accountId: 0 },
    { accountId: 0.1 },
    { accountId: 2 ** 60 },
    { day: "2026-02-31" },
  ])
    await assert.rejects(
      f.usage.increment({
        accountKind: "rpc",
        accountId: 1,
        day: bucket.day,
        route: "/fixture",
        rejected: false,
        ...input,
      } as Parameters<typeof f.usage.increment>[0]),
      /Invalid usage input/,
    );
  assert.equal(f.calls(), 0);
});

test("a rollup batch is bounded, and one with nothing a counter can hold writes nothing", async () => {
  const f = fixture();
  await f.usage.writeRollup([]);
  await f.usage.writeRollup([
    { ...bucket, day: "2026-02-31" },
    { ...bucket, request_count: 0 },
    { ...bucket, request_count: 0.5 },
    { ...bucket, keyed_count: -1 },
    { ...bucket, keyed_count: 0.5 },
  ]);
  await assert.rejects(
    f.usage.writeRollup(Array.from({ length: 10_001 }, () => bucket)),
    /bucket bound/,
  );
  assert.equal(f.calls(), 0);
});

test("a rollup adds each day, family and shape's counts once, in byte order, and marks its receipt", async () => {
  const rows = [
    bucket,
    { ...bucket, request_count: 2, keyed_count: 0 },
    { ...bucket, family: "another" },
    { ...bucket, request_count: 0.5 },
  ];
  const kept = rows.slice(0, 3);
  const f = fixture(kept);
  await f.usage.writeRollup(rows, { now: () => 1000, batchId: "fixture" });
  const groups = rollupWrites(f);
  assert.deepEqual(
    groups.map((write) => write.values),
    [
      [bucket.day, "another", "edge", "1", "1"],
      [bucket.day, "fixture", "edge", "3", "1"],
    ],
  );
  assert.match(
    groups[0]!.text,
    /ON CONFLICT \(day, route_family, cost_shape\) DO UPDATE SET request_count = route_usage_daily\.request_count \+ EXCLUDED\.request_count, keyed_count = route_usage_daily\.keyed_count \+ EXCLUDED\.keyed_count$/,
  );
  // The receipt names the batch, the digest of what it carries and its expiry.
  const receipt = f.writes.find((write) =>
    write.text.startsWith("INSERT INTO app.route_usage_receipts"),
  );
  assert.deepEqual(receipt!.values, [
    "fixture",
    digestOf(kept),
    new Date(601_000),
    new Date(601_000),
  ]);
  assert.ok(
    f.writes
      .at(-1)
      ?.text.startsWith(
        "UPDATE app.route_usage_receipts SET applied = true WHERE batch_id = ?",
      ),
  );
  assert.deepEqual(f.locks, [
    ["usage-batch", "fixture"],
    ["usage-rollup", bucket.day, "another", "edge"],
    ["usage-rollup", bucket.day, "fixture", "edge"],
  ]);
  // With no batch id or clock given, the batch names its own.
  const fresh = fixture();
  await fresh.usage.writeRollup([bucket]);
  const [, named] = fresh.writes;
  assert.match(String(named!.values[0]), /^[0-9a-f-]{36}$/);
  assert.ok((named!.values[2] as Date).getTime() > Date.now());
});

test("applied receipts do not increment again, and an unacknowledged or expired batch writes nothing", async () => {
  const replay = fixture([bucket], {
    receipt: { digest: digestOf([bucket]), applied: true, live: true },
  });
  await replay.usage.writeRollup([bucket]);
  assert.equal(rollupWrites(replay).length, 0);
  for (const receipt of [null, { digest: "other", applied: false, live: true }])
    await assert.rejects(
      fixture([bucket], { receipt }).usage.writeRollup([bucket]),
      /acknowledged/,
    );
  const expired = fixture([bucket], {
    receipt: { digest: digestOf([bucket]), applied: false, live: false },
  });
  await assert.rejects(expired.usage.writeRollup([bucket]), /expired/);
  assert.equal(rollupWrites(expired).length, 0);
});

test("rollup groups follow binary tuple order", async () => {
  const rows = [
    { ...bucket, day: "2026-11-05", family: "a" },
    { ...bucket, family: "\u{10000}" },
    { ...bucket, family: "" },
    { ...bucket, family: "a", cost_shape: "z" },
    { ...bucket, family: "a", cost_shape: "a" },
    { ...bucket, family: "\n" },
  ];
  const f = fixture(rows);
  await f.usage.writeRollup(rows);
  assert.deepEqual(
    rollupWrites(f).map((write) => write.values.slice(0, 3)),
    [
      [bucket.day, "\n", "edge"],
      [bucket.day, "a", "a"],
      [bucket.day, "a", "z"],
      [bucket.day, "", "edge"],
      [bucket.day, "\u{10000}", "edge"],
      ["2026-11-05", "a", "edge"],
    ],
  );
});

test("only connection failures retry a receipt-guarded rollup, at most once", async () => {
  for (const failure of [
    new Error("Connection terminated unexpectedly"),
    Object.assign(new Error("lost reply"), { code: "08006" }),
    Object.assign(new Error("reset"), { code: "ECONNRESET" }),
  ]) {
    const f = fixture();
    let calls = 0;
    const runtime: Pick<PgStoreRuntime, "transaction"> = {
      async transaction(callback, options) {
        calls += 1;
        if (calls === 1) throw failure;
        return f.runtime.transaction(callback, options);
      },
    };
    await createPgAccountUsage(runtime).writeRollup([bucket]);
    assert.equal(calls, 2);
  }
  for (const failure of [
    null,
    "failed",
    {},
    new Error("bad data"),
    { code: 7 },
    { code: "23514" },
  ]) {
    let calls = 0;
    const usage = createPgAccountUsage({
      async transaction() {
        calls += 1;
        throw failure;
      },
    });
    await assert.rejects(
      usage.writeRollup([bucket]),
      (error: unknown) => error === failure,
    );
    assert.equal(calls, 1);
  }
  let calls = 0;
  const failure = Object.assign(new Error("still unavailable"), {
    code: "EPIPE",
  });
  await assert.rejects(
    createPgAccountUsage({
      async transaction() {
        calls += 1;
        throw failure;
      },
    }).writeRollup([bucket]),
    /still unavailable/,
  );
  assert.equal(calls, 2);
});

test("a rollup refused at admission waits 1 to 2 s once, then writes under the same receipt", async () => {
  assert.equal(
    capacityRetryMs(() => 0),
    1_000,
  );
  assert.equal(
    capacityRetryMs(() => 0.999_999),
    1_999,
  );
  const f = fixture();
  let calls = 0;
  const waits: number[] = [];
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(callback, options) {
      calls += 1;
      if (calls === 1) throw new PgRuntimeAtCapacityError();
      return f.runtime.transaction(callback, options);
    },
  };
  await createPgAccountUsage(runtime).writeRollup([bucket], {
    batchId: "batch-1",
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  assert.equal(calls, 2);
  assert.equal(waits.length, 1);
  assert.ok(waits[0]! >= 1_000 && waits[0]! < 2_000, `waited ${waits[0]} ms`);
  assert.equal(rollupWrites(f).length, 1);
  assert.deepEqual(f.locks[0], ["usage-batch", "batch-1"]);
});

test("a rollup refused twice is not tried a third time, and the refusal reaches its caller", async () => {
  let calls = 0;
  const waits: number[] = [];
  await assert.rejects(
    createPgAccountUsage({
      async transaction() {
        calls += 1;
        throw new PgRuntimeAtCapacityError();
      },
    }).writeRollup([bucket], {
      wait: async (ms) => {
        waits.push(ms);
      },
    }),
    PgRuntimeAtCapacityError,
  );
  assert.equal(calls, 2);
  assert.equal(waits.length, 1);
});
