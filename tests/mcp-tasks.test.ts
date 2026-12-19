// MCP tasks (protocol 2025-11-25): a task-augmented tools/call, and the
// tasks/get, tasks/result, tasks/list and tasks/cancel that read it.
//
// Two layers: the store alone, with a fake clock and ids, for the lifecycle
// and the bounds; then the served path, so the capability, the tool
// declaration and the dispatcher are proven to agree with the store.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  classifyMcpTaskCreationError,
  createMcpTaskStore,
  McpTaskError,
  MCP_TASK_TTL_DEFAULT_MS,
  MCP_TASK_TTL_MAX_MS,
  RELATED_TASK_META_KEY,
  taskTtl,
  type McpTaskLifecycleEvent,
} from "../src/mcp-tasks.ts";
import {
  handleMcpRequest,
  listToolDefinitions,
  MCP_CAPABILITIES,
  MCP_SERVER_VERSION,
} from "../src/mcp-server.ts";
import type { Row } from "./row-type.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function store(now = { t: 0 }, ids = { n: 0 }, extra = {}) {
  return createMcpTaskStore({
    now: () => now.t,
    newId: () => `task-${++ids.n}`,
    ...extra,
  });
}

async function rejects(promise: Promise<unknown>, code: number) {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof McpTaskError && error.code === code,
  );
}

function throws(fn: () => unknown, code: number) {
  assert.throws(
    fn,
    (error: unknown) => error instanceof McpTaskError && error.code === code,
  );
}

describe("the task store", () => {
  test("a task runs, completes, and returns its result with the related-task meta", async () => {
    const tasks = store();
    const run = deferred<Row>();
    const created = tasks.create("session:a", undefined, () => run.promise);
    assert.equal(created.status, "working");
    assert.equal(created.ttl, MCP_TASK_TTL_DEFAULT_MS);
    assert.equal(tasks.get(created.taskId, "session:a").status, "working");

    run.resolve({ content: [{ type: "text", text: "ok" }], isError: false });
    const result = await tasks.result(created.taskId, "session:a");
    assert.deepEqual(result.content, [{ type: "text", text: "ok" }]);
    assert.deepEqual((result._meta as Row)[RELATED_TASK_META_KEY], {
      taskId: created.taskId,
    });
    assert.equal(tasks.get(created.taskId, "session:a").status, "completed");
  });

  test("the settlement promise tracks the tool call, not a recorder", async () => {
    const tasks = store();
    const run = deferred<Row>();
    const created = tasks.create("session:a", undefined, () => run.promise);
    const settled = tasks.settled(created.taskId);
    assert.ok(settled);
    let finished = false;
    void settled!.then(() => {
      finished = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(finished, false);
    run.resolve({ content: [], isError: false });
    await settled;
    assert.equal(finished, true);
    await tasks.settled("missing-task");
    await tasks.settled(42);
  });

  test("task outcomes and thrown errors cover every classified shape", async () => {
    const events: McpTaskLifecycleEvent[] = [];
    const tasks = store(
      { t: 0 },
      { n: 0 },
      {
        onLifecycle: (event: McpTaskLifecycleEvent) => events.push(event),
      },
    );
    const outcomeFor = (taskId: string) =>
      events.find(
        (event) => event.type === "settled" && event.task.taskId === taskId,
      )?.outcome;

    const topLevelType = tasks.create("session:a", undefined, async () => ({
      resultType: "input_required",
    }));
    await tasks.result(topLevelType.taskId, "session:a");
    assert.equal(outcomeFor(topLevelType.taskId)?.resultType, "input_required");

    const structuredType = tasks.create("session:a", undefined, async () => ({
      structuredContent: { resultType: "input_required" },
    }));
    await tasks.result(structuredType.taskId, "session:a");
    assert.equal(
      outcomeFor(structuredType.taskId)?.resultType,
      "input_required",
    );

    const plain = tasks.create("session:a", undefined, async () => {
      throw "plain failure";
    });
    await rejects(tasks.result(plain.taskId, "session:a"), -32603);
    assert.equal(outcomeFor(plain.taskId)?.errorCode, "internal_error");

    const invalid = tasks.create("session:a", undefined, async () => {
      throw Object.assign(new Error("invalid"), {
        toolError: true,
        code: -32602,
      });
    });
    await rejects(tasks.result(invalid.taskId, "session:a"), -32602);
    assert.equal(outcomeFor(invalid.taskId)?.errorCode, "invalid_params");

    const missingMessage = tasks.create("session:a", undefined, async () => {
      throw { toolError: true, code: -32602 };
    });
    await assert.rejects(
      tasks.result(missingMessage.taskId, "session:a"),
      (error: unknown) =>
        error instanceof McpTaskError &&
        error.code === -32602 &&
        error.message === "Invalid params.",
    );

    const numericCodeOnly = tasks.create("session:a", undefined, async () => {
      throw Object.assign(new Error("not a tool error"), { code: -32602 });
    });
    await rejects(tasks.result(numericCodeOnly.taskId, "session:a"), -32603);
    assert.equal(
      outcomeFor(numericCodeOnly.taskId)?.errorCode,
      "internal_error",
    );

    const zeroCode = tasks.create("session:a", undefined, async () => {
      throw Object.assign(new Error("zero"), {
        toolError: true,
        code: 0,
      });
    });
    await rejects(tasks.result(zeroCode.taskId, "session:a"), -32602);

    const otherCode = tasks.create("session:a", undefined, async () => {
      throw Object.assign(new Error("other"), {
        toolError: true,
        code: -32001,
      });
    });
    await rejects(tasks.result(otherCode.taskId, "session:a"), -32001);
    assert.equal(outcomeFor(otherCode.taskId)?.errorCode, "-32001");

    const mcpError = tasks.create("session:a", undefined, async () => {
      throw new McpTaskError(-32602, "protocol failure");
    });
    await rejects(tasks.result(mcpError.taskId, "session:a"), -32602);
    assert.equal(outcomeFor(mcpError.taskId)?.errorCode, "invalid_params");

    const run = deferred<Row>();
    const cancelled = tasks.create("session:a", undefined, () => run.promise);
    tasks.cancel(cancelled.taskId, "session:a");
    run.reject(new Error("late failure"));
    await tasks.settled(cancelled.taskId);
    const cancelledOutcome = events.find(
      (event) =>
        event.type === "settled" && event.task.taskId === cancelled.taskId,
    );
    assert.equal(cancelledOutcome?.task.status, "cancelled");
    assert.equal(cancelledOutcome?.outcome?.isError, true);
  });

  test("a tool error fails the task, and its result is still the tool's result", async () => {
    const tasks = store();
    const created = tasks.create("session:a", undefined, async () => ({
      content: [],
      isError: true,
    }));
    const result = await tasks.result(created.taskId, "session:a");
    assert.equal(result.isError, true);
    assert.equal(tasks.get(created.taskId, "session:a").status, "failed");
  });

  test("a thrown protocol error fails the task and is rethrown by tasks/result", async () => {
    const tasks = store();
    const invalid = tasks.create("session:a", undefined, async () => {
      throw Object.assign(new Error("netuid must be an integer"), {
        toolError: true,
        code: -32602,
      });
    });
    await rejects(tasks.result(invalid.taskId, "session:a"), -32602);
    // An unexpected fault never leaks its message.
    const fault = tasks.create("session:a", undefined, async () => {
      throw new Error("secret internals");
    });
    await assert.rejects(
      tasks.result(fault.taskId, "session:a"),
      (error: unknown) =>
        error instanceof McpTaskError &&
        error.code === -32603 &&
        error.message === "Internal error.",
    );
  });

  test("task-creation error classification covers invalid params and internal faults", () => {
    assert.equal(
      classifyMcpTaskCreationError(new McpTaskError(-32602, "bounds")),
      "invalid_params",
    );
    assert.equal(
      classifyMcpTaskCreationError(new McpTaskError(-32603, "full")),
      "internal_error",
    );
    assert.equal(
      classifyMcpTaskCreationError(new Error("unexpected")),
      "internal_error",
    );
  });

  test("a bound task is invisible to another identity; an unbound one is never listed", async () => {
    const tasks = store();
    const mine = tasks.create("session:a", undefined, async () => ({}));
    throws(() => tasks.get(mine.taskId, "session:b"), -32602);
    throws(() => tasks.get(mine.taskId, null), -32602);
    throws(() => tasks.cancel(mine.taskId, "session:b"), -32602);
    await rejects(tasks.result(mine.taskId, "session:b"), -32602);

    const unbound = tasks.create(null, undefined, async () => ({}));
    assert.equal(tasks.get(unbound.taskId, "session:z").taskId, unbound.taskId);
    assert.deepEqual(tasks.list(null, undefined), { tasks: [] });
    assert.deepEqual(
      tasks.list("session:a", undefined).tasks.map((t) => t.taskId),
      [mine.taskId],
    );
  });

  test("cancel stops a working task once, and its result is never delivered", async () => {
    const tasks = store();
    const run = deferred<Row>();
    const created = tasks.create("session:a", undefined, () => run.promise);
    assert.equal(tasks.cancel(created.taskId, "session:a").status, "cancelled");
    throws(() => tasks.cancel(created.taskId, "session:a"), -32602);
    run.resolve({ content: [], isError: false });
    await rejects(tasks.result(created.taskId, "session:a"), -32602);
    assert.equal(tasks.get(created.taskId, "session:a").status, "cancelled");
  });

  test("a cancelled call keeps its slot and its entry until it returns", async () => {
    const now = { t: 0 };
    const tasks = store(now, { n: 0 }, { maxWorkingPerOwner: 1 });
    const run = deferred<Row>();
    const created = tasks.create("session:a", 1_000, () => run.promise);
    tasks.cancel(created.taskId, "session:a");
    // The call is still under way: it holds the identity's only slot, and the
    // cancelled entry survives its ttl rather than vanishing from the bounds.
    throws(
      () => tasks.create("session:a", undefined, () => run.promise),
      -32602,
    );
    now.t = 5_000;
    assert.equal(tasks.get(created.taskId, "session:a").status, "cancelled");
    // tasks/result answers the cancellation without waiting for the call.
    await rejects(tasks.result(created.taskId, "session:a"), -32602);

    run.resolve({ content: [], isError: false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    throws(() => tasks.get(created.taskId, "session:a"), -32602);
    tasks.create("session:a", undefined, async () => ({}));
  });

  test("a finished task expires after its ttl; a working one is never swept", async () => {
    const now = { t: 0 };
    const tasks = store(now);
    const done = tasks.create("session:a", 5_000, async () => ({}));
    const run = deferred<Row>();
    const working = tasks.create("session:a", 5_000, () => run.promise);
    await tasks.result(done.taskId, "session:a");
    now.t = 5_000;
    throws(() => tasks.get(done.taskId, "session:a"), -32602);
    assert.equal(tasks.get(working.taskId, "session:a").status, "working");
  });

  test("ttl is clamped; the store and per-identity bounds refuse instead of evicting", () => {
    assert.equal(taskTtl(undefined), MCP_TASK_TTL_DEFAULT_MS);
    assert.equal(taskTtl(10), 1_000);
    assert.equal(taskTtl(10 * MCP_TASK_TTL_MAX_MS), MCP_TASK_TTL_MAX_MS);

    const never = () => new Promise<Row>(() => {});
    const perOwner = store({ t: 0 }, { n: 0 }, { maxWorkingPerOwner: 2 });
    perOwner.create("session:a", undefined, never);
    perOwner.create("session:a", undefined, never);
    throws(() => perOwner.create("session:a", undefined, never), -32602);
    perOwner.create("session:b", undefined, never);

    // Unbound callers share one identity's bounds.
    const unbound = store({ t: 0 }, { n: 0 }, { maxWorkingPerOwner: 1 });
    unbound.create(null, undefined, never);
    throws(() => unbound.create(null, undefined, never), -32602);

    const held = store({ t: 0 }, { n: 0 }, { maxTasksPerOwner: 1 });
    held.create("session:a", undefined, async () => ({}));
    throws(() => held.create("session:a", undefined, never), -32602);

    const full = store({ t: 0 }, { n: 0 }, { maxTasks: 1 });
    full.create(null, undefined, never);
    throws(() => full.create(null, undefined, never), -32603);
    assert.equal(full.size(), 1);
  });

  test("tasks/list pages by cursor and refuses a malformed one", () => {
    const tasks = store({ t: 0 }, { n: 0 }, { maxWorkingPerOwner: 100 });
    for (let i = 0; i < 55; i += 1) {
      tasks.create("session:a", undefined, () => new Promise<Row>(() => {}));
    }
    const first = tasks.list("session:a", undefined);
    assert.equal(first.tasks.length, 50);
    assert.equal(first.nextCursor, "50");
    const second = tasks.list("session:a", first.nextCursor);
    assert.equal(second.tasks.length, 5);
    assert.equal(second.nextCursor, undefined);
    throws(() => tasks.list("session:a", "page-two"), -32602);
  });
});

describe("tasks on the served path", () => {
  const SESSION = "11111111-2222-4333-8444-555555555555";

  async function rpc(
    body: Row,
    session: string | null = SESSION,
    deps: Row = {},
  ) {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify(body),
      }),
      {} as unknown as Env,
      deps,
    );
    return (await res.json()) as Row;
  }

  const search = (extra: Row = {}) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "search_tools",
      arguments: { query: "account history" },
      ...extra,
    },
  });

  test("the handshake declares tasks, every tool may run as one, and the version is 2", () => {
    assert.deepEqual((MCP_CAPABILITIES as Row).tasks, {
      list: {},
      cancel: {},
      requests: { tools: { call: {} } },
    });
    assert.equal(MCP_SERVER_VERSION.split(".")[0], "2");
    const wrong = listToolDefinitions("full")
      .filter((t) => (t.execution as Row)?.taskSupport !== "optional")
      .map((t) => String(t.name));
    assert.deepEqual(wrong, []);
  });

  test("a task-augmented call answers with a task whose result equals the inline call", async () => {
    const inline = (await rpc(search())).result as Row;
    const created = await rpc(search({ task: { ttl: 60_000 } }));
    const task = (created.result as Row).task as Row;
    assert.equal(task.status, "working");
    assert.equal(task.ttl, 60_000);
    assert.equal(typeof task.taskId, "string");

    const fetched = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tasks/result",
      params: { taskId: task.taskId },
    });
    const result = fetched.result as Row;
    assert.deepEqual(result.structuredContent, inline.structuredContent);
    assert.deepEqual((result._meta as Row)[RELATED_TASK_META_KEY], {
      taskId: task.taskId,
    });

    const state = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tasks/get",
      params: { taskId: task.taskId },
    });
    assert.equal((state.result as Row).status, "completed");

    const listed = await rpc({ jsonrpc: "2.0", id: 4, method: "tasks/list" });
    assert.ok(
      ((listed.result as Row).tasks as Row[]).some(
        (t) => t.taskId === task.taskId,
      ),
    );
  });

  test("a task-augmented call preserves request-scoped analytics metadata", async () => {
    const events: Row[] = [];
    const meta = {
      "io.modelcontextprotocol/clientCapabilities": {
        elicitation: { form: {} },
      },
    };
    const created = await rpc(
      search({ task: { ttl: 60_000 }, _meta: meta }),
      SESSION,
      {
        recordMcpToolCallEvent: (_env: unknown, event: Row) => {
          events.push(event);
          return true;
        },
      },
    );
    assert.ok(created.result.task);
    await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tasks/result",
      params: { taskId: created.result.task.taskId },
    });
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].requestMeta, meta);
    assert.equal(events[0].toolName, "search_tools");
  });

  test("another session cannot read the task, and an unknown id is -32602", async () => {
    const created = await rpc(search({ task: {} }));
    const taskId = ((created.result as Row).task as Row).taskId;
    const foreign = await rpc(
      { jsonrpc: "2.0", id: 2, method: "tasks/get", params: { taskId } },
      "99999999-2222-4333-8444-555555555555",
    );
    assert.equal((foreign.error as Row).code, -32602);
    const unknown = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tasks/cancel",
      params: { taskId: "no-such-task" },
    });
    assert.equal((unknown.error as Row).code, -32602);
  });
});
