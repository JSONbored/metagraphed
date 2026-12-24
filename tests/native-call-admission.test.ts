import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
  CALL_WAIT_MS,
  CALL_WAITERS_PER_SLOT,
  createCallAdmission,
} from "../src/native-call-admission.ts";

const open = () => new AbortController().signal;

describe("internal call admission", () => {
  let lines: string[];
  beforeEach(() => {
    vi.useFakeTimers();
    lines = [];
    vi.spyOn(console, "warn").mockImplementation((line) => lines.push(line));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("a freed slot goes to the route that holds the fewest, then to the longest waiting", async () => {
    const admission = createCallAdmission(3, CALL_WAIT_MS);
    for (const name of ["busy", "busy", "other"])
      assert.equal(admission.admit(name, open(), true), true);
    const order: string[] = [];
    const wait = (name: string, label: string) =>
      Promise.resolve(admission.admit(name, open(), true)).then((admitted) =>
        order.push(`${label} ${admitted}`),
      );
    const all = [
      wait("busy", "busy-1"),
      wait("busy", "busy-2"),
      wait("quiet", "quiet"),
    ];
    // Of busy (one left), other and quiet, quiet holds none.
    admission.release("busy");
    await vi.advanceTimersByTimeAsync(0);
    assert.deepEqual(order, ["quiet true"]);
    admission.release("other");
    admission.release("quiet");
    await Promise.all(all);
    assert.deepEqual(order, ["quiet true", "busy-1 true", "busy-2 true"]);
    assert.deepEqual(lines, []);
  });

  test("a wait ends refused, and the refusal names who held the slots", async () => {
    const admission = createCallAdmission(1, CALL_WAIT_MS);
    admission.admit("GET /held", open(), true);
    const waited = admission.admit("GET /late", open(), true);
    await vi.advanceTimersByTimeAsync(CALL_WAIT_MS);
    assert.equal(await waited, false);
    assert.deepEqual(JSON.parse(lines[0]!), {
      event: "internal-call-refused",
      active: 1,
      max: 1,
      route: "GET /late",
      bound: "pool",
      refused: 1,
      holders: { "GET /held": 1 },
    });
    // The one that left is not handed the slot it no longer waits for.
    admission.release("GET /held");
    assert.equal(admission.admit("GET /next", open(), true), true);
  });

  test("an aborted wait leaves the queue without a refusal line", async () => {
    const admission = createCallAdmission(1, CALL_WAIT_MS);
    admission.admit("a", open(), true);
    const caller = new AbortController();
    const waited = admission.admit("b", caller.signal, true);
    caller.abort();
    assert.equal(await waited, false);
    assert.equal(vi.getTimerCount(), 0);
    assert.deepEqual(lines, []);
  });

  test("refuses at once a call that may not wait and one past the queue's bound", async () => {
    const admission = createCallAdmission(1, CALL_WAIT_MS);
    admission.admit("a", open(), true);
    assert.equal(admission.admit("nested", open(), false), false);
    const queued = Array.from({ length: CALL_WAITERS_PER_SLOT }, () =>
      admission.admit("b", open(), true),
    );
    assert.equal(admission.admit("b", open(), true), false);
    await vi.advanceTimersByTimeAsync(CALL_WAIT_MS);
    assert.deepEqual(
      await Promise.all(queued),
      queued.map(() => false),
    );
  });
});
