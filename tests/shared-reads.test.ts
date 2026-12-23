import assert from "node:assert/strict";
import { test } from "vitest";
import { createSharedReads } from "../src/shared-reads.ts";

/** Reads that finish when told to, in the order they started. */
function harness(options: { entries?: number; running?: number } = {}) {
  let now = 0;
  const started: string[] = [];
  const finish = new Map<string, ((value: string | Error) => void)[]>();
  const reads = createSharedReads<string>({
    ttlMs: 100,
    entries: options.entries ?? 4,
    running: options.running ?? 1,
    waiting: 1,
    keep: (value) => value !== "unstable",
    now: () => now,
  });
  return {
    started,
    ask: (key: string) =>
      reads.read(key, () => {
        started.push(key);
        return new Promise<string>((resolve, reject) => {
          const waiting = finish.get(key) ?? [];
          waiting.push((value) =>
            value instanceof Error ? reject(value) : resolve(value),
          );
          finish.set(key, waiting);
        });
      }),
    /** Finish the oldest read of a key. */
    end: (key: string, value: string | Error) =>
      finish.get(key)!.shift()!(value),
    advance: (ms: number) => (now += ms),
    settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
  };
}

test("the same key shares a read in flight, then its answer until it lapses", async () => {
  const h = harness();
  const both = Promise.all([h.ask("a"), h.ask("a")]);
  h.end("a", "one");
  assert.deepEqual(await both, ["one", "one"]);
  h.advance(99);
  assert.equal(await h.ask("a"), "one");
  assert.deepEqual(h.started, ["a"]);
  h.advance(1);
  const again = h.ask("a");
  h.end("a", "two");
  assert.equal(await again, "two");
  assert.deepEqual(h.started, ["a", "a"]);
});

test("a second key waits its turn, and a third is refused unread", async () => {
  const h = harness();
  const a = h.ask("a");
  const b = h.ask("b");
  assert.equal(await h.ask("c"), undefined);
  assert.deepEqual(h.started, ["a"]);
  h.end("a", "one");
  assert.equal(await a, "one");
  await h.settle();
  assert.deepEqual(h.started, ["a", "b"]);
  h.end("b", "two");
  assert.equal(await b, "two");
  // The slot came back: the refused key can be read now.
  const c = h.ask("c");
  h.end("c", "three");
  assert.equal(await c, "three");
});

test("a failed or unkept answer is read again, and gives its slot back", async () => {
  const h = harness();
  const failed = h.ask("a");
  h.end("a", new Error("offline"));
  await assert.rejects(failed, /offline/);
  const unstable = h.ask("a");
  h.end("a", "unstable");
  assert.equal(await unstable, "unstable");
  const kept = h.ask("a");
  h.end("a", "one");
  assert.equal(await kept, "one");
  assert.deepEqual(h.started, ["a", "a", "a"]);
});

test("the oldest answer makes room, and a late failure spares the newer one", async () => {
  const h = harness({ entries: 1, running: 3 });
  const first = h.ask("a");
  const other = h.ask("b");
  // "a" was dropped for "b", so asking again reads again.
  const second = h.ask("a");
  assert.deepEqual(h.started, ["a", "b", "a"]);
  h.end("a", new Error("offline"));
  await assert.rejects(first, /offline/);
  const shared = h.ask("a");
  assert.deepEqual(h.started, ["a", "b", "a"]);
  h.end("a", "one");
  h.end("b", "two");
  assert.deepEqual(await Promise.all([second, shared, other]), [
    "one",
    "one",
    "two",
  ]);
});
