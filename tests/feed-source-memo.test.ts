import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { sharedFeedLoad } from "../src/feed-source-memo.ts";

test("concurrent and repeated readers share one load for a minute", async () => {
  const env = {};
  let version = 0;
  const load = vi.fn(async () => ++version);
  const read = (now: number) => sharedFeedLoad(env, "revenue", load, now);
  assert.deepEqual(
    await Promise.all([read(0), read(0), read(59_999)]),
    [1, 1, 1],
  );
  assert.equal(await read(60_000), 2);
  assert.equal(load.mock.calls.length, 2);
});

test("sources and environments are kept apart", async () => {
  const env = {};
  const read = (target: object, key: string, value: string) =>
    sharedFeedLoad(target, key, async () => value, 0);
  assert.equal(await read(env, "news:1", "one"), "one");
  assert.equal(await read(env, "news:2", "two"), "two");
  assert.equal(await read({}, "news:1", "other"), "other");
  assert.equal(await read(env, "news:1", "unused"), "one");
});

test("a failed load is not reused", async () => {
  const env = {};
  const down = () => Promise.reject(new Error("store down"));
  await assert.rejects(sharedFeedLoad(env, "wallet", down, 0), /store down/);
  assert.equal(await sharedFeedLoad(env, "wallet", async () => "up", 0), "up");
});

test("a late failure leaves the load that replaced it", async () => {
  const env = {};
  let fail: (error: Error) => void = () => {};
  const slow = sharedFeedLoad(
    env,
    "wallet",
    () => new Promise<string>((_, reject) => (fail = reject)),
    0,
  );
  const next = sharedFeedLoad(env, "wallet", async () => "next", 60_000);
  fail(new Error("late"));
  await assert.rejects(slow, /late/);
  assert.equal(await next, "next");
  const unused = async () => "unused";
  assert.equal(await sharedFeedLoad(env, "wallet", unused, 60_001), "next");
});

test("the oldest source leaves once 256 are held", async () => {
  const env = {};
  const load = vi.fn(async () => "items");
  for (let netuid = 0; netuid <= 256; netuid++) {
    await sharedFeedLoad(env, `news:${netuid}`, load, 0);
  }
  await sharedFeedLoad(env, "news:256", load, 0);
  assert.equal(load.mock.calls.length, 257);
  await sharedFeedLoad(env, "news:0", load, 0);
  assert.equal(load.mock.calls.length, 258);
});
