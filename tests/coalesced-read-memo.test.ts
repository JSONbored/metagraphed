import assert from "node:assert/strict";
import { test } from "vitest";
import { coalescedReadMemo } from "../src/coalesced-read-memo.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("ten simultaneous cold reads share one pending load and retain the original TTL", async () => {
  const flight = deferred<string | null>();
  let calls = 0;
  const memo = coalescedReadMemo(async () => {
      calls++;
      return flight.promise;
    }, 60000),
    env = {};
  const pending = Array.from({ length: 10 }, () => memo.read(env, 1000));
  await Promise.resolve();
  assert.equal(calls, 1);
  flight.resolve("value");
  assert.deepEqual(await Promise.all(pending), Array(10).fill("value"));
  await memo.read(env, 60999);
  assert.equal(calls, 1);
  await memo.read(env, 61000);
  assert.equal(calls, 2);
});

test("environment identity is isolated even when flights settle out of order", async () => {
  const a = deferred<string | null>(),
    b = deferred<string | null>(),
    envA = {},
    envB = {};
  const memo = coalescedReadMemo(
    async (env) => (env === envA ? a.promise : b.promise),
    60000,
  );
  const first = memo.read(envA, 1),
    second = memo.read(envB, 1);
  b.resolve("b");
  a.resolve("a");
  assert.equal(await first, "a");
  assert.equal(await second, "b");
  assert.equal(await memo.read(envA, 2), "a");
  assert.equal(await memo.read(envB, 2), "b");
});

test("null and rejected reads clear only their own flight and remain retryable", async () => {
  let calls = 0;
  const memo = coalescedReadMemo(async () => {
      calls++;
      if (calls === 1) return null;
      if (calls === 2) throw new Error("store unavailable");
      return "fresh";
    }, 60000),
    env = {};
  assert.deepEqual(await Promise.all([memo.read(env, 1), memo.read(env, 1)]), [
    null,
    null,
  ]);
  assert.equal(calls, 1);
  await assert.rejects(memo.read(env, 2), /unavailable/);
  assert.equal(await memo.read(env, 3), "fresh");
  assert.equal(calls, 3);
});

test("expired or reset flights cannot repopulate or erase a newer null/error/value result", async () => {
  for (const result of ["old", null, "error"] as const) {
    const old = deferred<string | null>(),
      fresh = deferred<string | null>();
    let calls = 0;
    const memo = coalescedReadMemo(
        async () => (++calls === 1 ? old.promise : fresh.promise),
        10,
      ),
      env = {};
    const first = memo.read(env, 1);
    await Promise.resolve();
    const newer = memo.read(env, 11);
    await Promise.resolve();
    fresh.resolve("new");
    assert.equal(await newer, "new");
    if (result === "error") {
      old.reject(new Error("old failure"));
      await assert.rejects(first);
    } else {
      old.resolve(result);
      await first;
    }
    assert.equal(await memo.read(env, 12), "new");
    assert.equal(calls, 2);
  }
  const old = deferred<string | null>();
  let calls = 0;
  const memo = coalescedReadMemo(
      async () => (++calls === 1 ? old.promise : "after-reset"),
      60000,
    ),
    env = {};
  const before = memo.read(env, 1);
  await Promise.resolve();
  memo.reset();
  assert.equal(await memo.read(env, 2), "after-reset");
  old.resolve(null);
  await before;
  assert.equal(await memo.read(env, 3), "after-reset");
  assert.equal(calls, 2);
});

test("a settled value answers stale past its TTL while one background read replaces it", async () => {
  const fresh = deferred<string | null>();
  let calls = 0;
  const memo = coalescedReadMemo(
      async () => (++calls === 1 ? "old" : fresh.promise),
      10,
      { staleMs: 100 },
    ),
    env = {};
  assert.equal(await memo.read(env, 0), "old");
  const handed: Promise<unknown>[] = [];
  const background = (refresh: Promise<unknown>) => handed.push(refresh);
  // Ten reads inside the stale window: every one answers at once with the
  // completed value, and only the first starts a replacement.
  const stale = await Promise.all(
    Array.from({ length: 10 }, () => memo.read(env, 50, background)),
  );
  assert.deepEqual(stale, Array(10).fill("old"));
  assert.equal(calls, 2);
  assert.equal(handed.length, 1);
  fresh.resolve("new");
  await handed[0];
  // The replacement's TTL runs from when it started, not from when it landed.
  assert.equal(await memo.read(env, 59), "new");
  assert.equal(calls, 2);
  assert.equal(await memo.read(env, 60), "new");
  assert.equal(calls, 3);
});

test("a null or failed replacement keeps the stale value answering until the window closes", async () => {
  let calls = 0;
  const results: (string | null | Error)[] = [
    null,
    new Error("busy"),
    new Error("unowned"),
    "late",
  ];
  const memo = coalescedReadMemo(
      async () => {
        if (++calls === 1) return "old";
        const next = results.shift()!;
        if (next instanceof Error) throw next;
        return next;
      },
      10,
      { staleMs: 100 },
    ),
    env = {};
  assert.equal(await memo.read(env, 0), "old");
  // A null replacement is not installed; the next read retries.
  const nullRefresh: Promise<unknown>[] = [];
  assert.equal(
    await memo.read(env, 20, (refresh) => nullRefresh.push(refresh)),
    "old",
  );
  await nullRefresh[0];
  // A failed replacement rejects to its owner, is observed here without one,
  // and leaves the stale value answering.
  const failed: Promise<unknown>[] = [];
  assert.equal(
    await memo.read(env, 30, (refresh) => failed.push(refresh)),
    "old",
  );
  await assert.rejects(failed[0], /busy/);
  // With no owner the rejection is still observed: no unhandled rejection.
  assert.equal(await memo.read(env, 40), "old");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await memo.read(env, 109), "old");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await memo.read(env, 110), "late");
  assert.equal(calls, 5);
  // Past TTL + staleMs a read no longer answers stale: it waits for a load.
  const waited = coalescedReadMemo(
      async () => (++calls === 6 ? "first" : "fresh"),
      10,
      { staleMs: 100 },
    ),
    other = {};
  assert.equal(await waited.read(other, 0), "first");
  assert.equal(await waited.read(other, 110), "fresh");
});

test("a reset or a newer entry is never replaced by an older stale refresh", async () => {
  const refresh = deferred<string | null>();
  let calls = 0;
  const memo = coalescedReadMemo(
      async () => {
        calls++;
        if (calls === 1) return "old";
        if (calls === 2) return refresh.promise;
        return "after-reset";
      },
      10,
      { staleMs: 100 },
    ),
    env = {};
  assert.equal(await memo.read(env, 0), "old");
  const handed: Promise<unknown>[] = [];
  assert.equal(await memo.read(env, 20, (value) => handed.push(value)), "old");
  memo.reset();
  assert.equal(await memo.read(env, 21), "after-reset");
  refresh.resolve("stale-refresh");
  await handed[0];
  assert.equal(await memo.read(env, 22), "after-reset");
  assert.equal(calls, 3);
});

test("only a completed value answers stale: an expired pending flight is replaced as before", async () => {
  const slow = deferred<string | null>();
  let calls = 0;
  const memo = coalescedReadMemo(
      async () => (++calls === 1 ? slow.promise : "fresh"),
      10,
      { staleMs: 100 },
    ),
    env = {};
  const first = memo.read(env, 0);
  await Promise.resolve();
  assert.equal(await memo.read(env, 20), "fresh");
  slow.resolve("slow");
  assert.equal(await first, "slow");
  assert.equal(await memo.read(env, 21), "fresh");
  assert.equal(calls, 2);
});

test("warming starts a shared replacement before expiry without changing request freshness", async () => {
  const next = deferred<string | null>();
  let calls = 0;
  const memo = coalescedReadMemo(
    async () => (++calls === 1 ? "first" : next.promise),
    100,
    { staleMs: 300 },
  );
  const env = {};
  assert.equal(await memo.warm(env, 30, 0), "first");
  assert.equal(await memo.warm(env, 30, 69), "first");
  assert.equal(calls, 1);

  const warming = memo.warm(env, 30, 70);
  assert.equal(memo.warm(env, 30, 71), warming);
  assert.equal(await memo.read(env, 71), "first");
  const handed: Promise<unknown>[] = [];
  assert.equal(await memo.read(env, 100, (task) => handed.push(task)), "first");
  assert.equal(handed.length, 0);
  assert.equal(calls, 2);
  next.resolve("second");
  assert.equal(await warming, "second");
  assert.equal(await memo.read(env, 101), "second");
});

test("warming after a stale value expires waits for a new flight", async () => {
  let calls = 0;
  const memo = coalescedReadMemo(async () => ++calls, 10, { staleMs: 20 });
  const env = {};
  assert.equal(await memo.warm(env, 5, 0), 1);
  assert.equal(await memo.warm(env, 5, 30), 2);
  assert.equal(await memo.read(env, 31), 2);
});
