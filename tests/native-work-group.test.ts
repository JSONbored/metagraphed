import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, test, vi } from "vitest";
import {
  createNativeWorkGroup,
  type NativeWorkScope,
} from "../src/native-work-group.ts";
import { queueDeferred } from "./helpers/queue-fixture.ts";
const options = {
  name: "Fixture",
  executionTimeoutMillis: 20,
  drainTimeoutMillis: 10,
};
afterEach(() => vi.useRealTimers());

test("validates deadlines and synchronous local admission", async () => {
  for (const key of ["executionTimeoutMillis", "drainTimeoutMillis"] as const)
    for (const value of [0, 3600001, 0.5, NaN])
      assert.throws(
        () => createNativeWorkGroup({ ...options, [key]: value }),
        RangeError,
      );
  const group = createNativeWorkGroup(options);
  for (const value of [0, 101, 0.5, NaN])
    await assert.rejects(
      group.run(
        "a",
        value,
        () => 0,
        async () => 1,
      ),
      RangeError,
    );
  assert.equal(group.state, "ready");
  const release = queueDeferred();
  const task = group.run(
    "a",
    1,
    () => 0,
    async () => {
      await release.promise;
      return 1;
    },
  );
  assert.equal(
    await group.run(
      "a",
      1,
      () => 0,
      async () => 2,
    ),
    0,
  );
  assert.equal(
    await group.run(
      "b",
      1,
      () => 0,
      async (scope) => scope.invoke(async () => 3),
    ),
    3,
  );
  release.resolve();
  assert.equal(await task, 1);
  assert.equal(await group.track(async () => 4), 4);
  const closing = group.close();
  assert.equal(group.close(), closing);
  await closing;
  assert.equal(group.state, "closed");
  await assert.rejects(
    group.track(async () => 1),
    /closed/,
  );
  await assert.rejects(
    group.run(
      "a",
      1,
      () => 0,
      async () => 1,
    ),
    /closed/,
  );
});

test("scope cannot be reused or escape its operation, and failure releases capacity", async () => {
  const group = createNativeWorkGroup(options);
  let saved!: NativeWorkScope;
  await group.run(
    "a",
    1,
    () => 0,
    async (scope) => {
      saved = scope;
      assert.equal(await scope.invoke(async () => 1), 1);
      await assert.rejects(
        scope.invoke(async () => 2),
        /scope is closed/,
      );
      return 3;
    },
  );
  await assert.rejects(
    saved.invoke(async () => 2),
    /scope is closed/,
  );
  await group.run(
    "a",
    1,
    () => 0,
    async (scope) => {
      saved = scope;
      return 3;
    },
  );
  await assert.rejects(
    saved.invoke(async () => 2),
    /scope is closed/,
  );
  await assert.rejects(
    group.run(
      "a",
      1,
      () => 0,
      async () => {
        throw new Error("failed");
      },
    ),
    /failed/,
  );
  assert.equal(
    await group.run(
      "a",
      1,
      () => 0,
      async () => 8,
    ),
    8,
  );
  await group.close();
});

test("unawaited consumer retains capacity after its outer operation ends", async () => {
  const group = createNativeWorkGroup(options),
    release = queueDeferred();
  let child!: Promise<number>;
  await group.run(
    "a",
    1,
    () => 0,
    async (scope) => {
      child = scope.invoke(async () => {
        await release.promise;
        return 4;
      });
      return 1;
    },
  );
  assert.equal(
    await group.run(
      "a",
      1,
      () => 0,
      async () => 5,
    ),
    0,
  );
  release.resolve();
  assert.equal(await child, 4);
  await group.close();
});

test("drain abort reaches a late consumer and close can succeed after an expired deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const group = createNativeWorkGroup(options),
    release = queueDeferred(),
    entered = queueDeferred();
  let aborted = false;
  const pending = group.run(
    "a",
    1,
    () => 0,
    async (scope) => {
      entered.resolve();
      await release.promise;
      return scope.invoke(
        async () => 1,
        () => {
          aborted = true;
        },
      );
    },
  );
  const failed = assert.rejects(pending, /drain deadline/);
  await entered.promise;
  const closing = assert.rejects(group.close(), /drain deadline/);
  await vi.advanceTimersByTimeAsync(10);
  await closing;
  release.resolve();
  await failed;
  assert.equal(aborted, true);
  await group.close();
});

test("execution deadline without abort observer releases a cooperative consumer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const group = createNativeWorkGroup(options),
    entered = queueDeferred();
  const pending = assert.rejects(
    group.run(
      "a",
      1,
      () => 0,
      async (scope) =>
        scope.invoke(async (signal) => {
          entered.resolve();
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          return 1;
        }),
    ),
    /execution deadline/,
  );
  await entered.promise;
  await vi.advanceTimersByTimeAsync(20);
  await pending;
  await group.close();
});

test("runInTurn: waits for a place, first come first served, and never past the limit", async () => {
  const group = createNativeWorkGroup({
    ...options,
    executionTimeoutMillis: 60_000,
  });
  const { signal } = new AbortController();
  const gates = Array.from({ length: 5 }, () => queueDeferred());
  const begun: number[] = [];
  let running = 0;
  let most = 0;
  const all = Promise.all(
    gates.map((gate, index) =>
      group.runInTurn("a", 2, signal, (scope) =>
        scope.invoke(async () => {
          begun.push(index);
          most = Math.max(most, ++running);
          await gate.promise;
          running -= 1;
          return index;
        }),
      ),
    ),
  );
  await vi.waitFor(() => assert.deepEqual(begun, [0, 1]));
  // Another kind of work has places of its own.
  assert.equal(await group.runInTurn("b", 1, signal, async () => "b"), "b");
  gates[1]!.resolve();
  await vi.waitFor(() => assert.deepEqual(begun, [0, 1, 2]));
  for (const gate of gates) gate.resolve();
  assert.deepEqual(await all, [0, 1, 2, 3, 4]);
  assert.deepEqual(begun, [0, 1, 2, 3, 4]);
  assert.equal(most, 2);
  await group.close();
});

test("runInTurn: work begun by another's end keeps its own async context", async () => {
  const group = createNativeWorkGroup({
    ...options,
    executionTimeoutMillis: 60_000,
  });
  const context = new AsyncLocalStorage<string>();
  const gate = queueDeferred();
  const { signal } = new AbortController();
  const run = (name: string, before: Promise<unknown>) =>
    context.run(name, () =>
      group.runInTurn("a", 1, signal, (scope) =>
        scope.invoke(async () => {
          await before;
          return context.getStore();
        }),
      ),
    );
  const all = Promise.all([
    run("first", gate.promise),
    run("second", Promise.resolve()),
  ]);
  gate.resolve();
  assert.deepEqual(await all, ["first", "second"]);
  await group.close();
});

test("runInTurn: one that stops waiting, or outlives the group, never begins", async () => {
  const group = createNativeWorkGroup({
    ...options,
    executionTimeoutMillis: 60_000,
    drainTimeoutMillis: 60_000,
  });
  const held = queueDeferred();
  const first = group.runInTurn("a", 1, new AbortController().signal, () =>
    held.promise.then(() => "first"),
  );
  let begun = 0;
  const wait = (signal: AbortSignal) =>
    group.runInTurn("a", 1, signal, async () => {
      begun += 1;
    });
  const controller = new AbortController();
  const refused = assert.rejects(wait(controller.signal), /gave up/);
  const closed = assert.rejects(wait(new AbortController().signal), /closed/);
  controller.abort(new Error("gave up"));
  await refused;
  await assert.rejects(wait(controller.signal), /gave up/);
  const closing = group.close();
  await closed;
  held.resolve();
  assert.equal(await first, "first");
  await closing;
  assert.equal(begun, 0);
});
