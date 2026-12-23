import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test, vi } from "vitest";
import {
  ACCOUNT_EVENT_LOOP_INTERVAL_MS,
  createNativeBackgroundLoops,
  TELEMETRY_FLAG_MEMO_MS,
  type NativeBackgroundOptions,
  type NativeBackgroundTelemetry,
} from "../src/native-background-loops.ts";
import { PG_QUEUE_CONCURRENCY, PG_QUEUE_NAMES } from "../src/pg-queue.ts";
import { pgCaller, pgCallerIsBackground } from "../src/pg-caller.ts";
import type {
  RecordUsageEventDeps,
  TelemetryEnv,
} from "../src/usage-telemetry.ts";
import { CACHE_SECONDS } from "../src/contract-constants.ts";

afterEach(() => {
  // Restore timer spies while their fake targets still belong to this test.
  // Otherwise later shared-registry cleanup can reinstall the stopped clock.
  vi.restoreAllMocks();
  vi.useRealTimers();
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
function fixture() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const calls: string[] = [];
  const errors: { error: unknown; loop: string }[] = [];
  const scheduled = (owner: string) => async () => {
    calls.push(`scheduled:${owner}`);
  };
  const consume = (owner: string) => async (batch: MessageBatch<unknown>) => {
    calls.push(`${owner}:${batch.queue}`);
  };
  let nextOwner = 0;
  const owners = ["api", "data", "registry"] as const;
  const options: Required<
    Omit<
      NativeBackgroundOptions,
      "role" | "alerts" | "warmAccounts" | "telemetry"
    >
  > = {
    cron: {
      async register(boundary) {
        calls.push(`register:${boundary}`);
      },
      async plan() {
        calls.push("plan");
        return { throughMs: 1, planned: [] };
      },
      async run(run) {
        calls.push("cron");
        await run(
          owners[nextOwner++ % owners.length]!,
          { cron: "* * * * *", scheduledTime: 1 },
          new AbortController().signal,
        );
        return { status: "empty" };
      },
    },
    queues: {
      async run(queue, run) {
        calls.push(`queue:${queue}`);
        await run(
          {
            queue,
            messages: [],
            metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
            ackAll() {},
            retryAll() {},
          },
          new AbortController().signal,
        );
        return {
          status: "empty",
          acknowledged: 0,
          retried: 0,
          deadLettered: 0,
          parked: 0,
        };
      },
    },
    owners: {
      api: { scheduled: scheduled("api"), queue: consume("api") },
      data: { scheduled: scheduled("data"), queue: consume("data") },
      registry: { scheduled: scheduled("registry") },
    },
    mcp: {
      async runDueAlarms(limit) {
        calls.push(`mcp:${limit}`);
        return { completed: 0, rearmed: 0, skipped: 0, failed: 0 };
      },
    },
    chain: {
      async runDueAlarm() {
        calls.push("chain");
        return "skipped";
      },
    },
    rpc: {
      async flush() {
        calls.push("flush");
        return 0;
      },
      async prune() {
        calls.push("prune");
        return 0;
      },
      async watch() {
        calls.push("watch");
      },
    },
    auth: {
      async pruneExpiredRates(limit) {
        calls.push(`auth:${limit}`);
        return 0;
      },
    },
    cadence: {
      cronPlan: 100,
      cronRun: 100,
      queues: 100,
      mcpAlarms: 100,
      chainAlarm: 100,
      rpcFlush: 100,
      rpcPrune: 100,
      authPrune: 100,
    },
    cronRunners: 3,
    mcpAlarmBatch: 7,
    authPruneBatch: 11,
    stopTimeoutMillis: 50,
    onError(error, loop) {
      errors.push({ error, loop });
    },
  };
  return { options, calls, errors };
}

test("requires complete bounded capabilities without starting work", async () => {
  const { options, calls } = fixture();
  for (const name of Object.keys(
    options.cadence,
  ) as (keyof typeof options.cadence)[])
    for (const value of [undefined, 0, 9, 3600001, NaN, 1.5])
      assert.throws(
        () =>
          createNativeBackgroundLoops({
            ...options,
            cadence: { ...options.cadence, [name]: value },
          }),
        RangeError,
      );
  for (const [name, maximum] of [
    ["cronRunners", 100],
    ["mcpAlarmBatch", 100],
    ["authPruneBatch", 10000],
    ["stopTimeoutMillis", 3600000],
  ] as const)
    for (const value of [0, maximum + 1, NaN, 1.5])
      assert.throws(
        () => createNativeBackgroundLoops({ ...options, [name]: value }),
        RangeError,
      );
  for (const name of ["register", "plan", "run"] as const)
    assert.throws(
      () =>
        createNativeBackgroundLoops({
          ...options,
          cron: { ...options.cron, [name]: undefined },
        } as unknown as NativeBackgroundOptions),
      /required/,
    );
  for (const [name, key] of [
    ["queues", "run"],
    ["mcp", "runDueAlarms"],
    ["chain", "runDueAlarm"],
    ["rpc", "flush"],
    ["rpc", "prune"],
    ["rpc", "watch"],
    ["auth", "pruneExpiredRates"],
  ] as const)
    assert.throws(
      () =>
        createNativeBackgroundLoops({
          ...options,
          [name]: { ...options[name], [key]: undefined },
        } as unknown as NativeBackgroundOptions),
      /required/,
    );
  for (const owner of ["api", "data", "registry"] as const)
    assert.throws(
      () =>
        createNativeBackgroundLoops({
          ...options,
          owners: { ...options.owners, [owner]: {} },
        } as unknown as NativeBackgroundOptions),
      /required/,
    );
  for (const owner of ["api", "data"] as const)
    assert.throws(
      () =>
        createNativeBackgroundLoops({
          ...options,
          owners: {
            ...options.owners,
            [owner]: { ...options.owners[owner], queue: undefined },
          },
        } as unknown as NativeBackgroundOptions),
      /required/,
    );
  assert.throws(
    () =>
      createNativeBackgroundLoops({
        ...options,
        onError: undefined,
      } as unknown as NativeBackgroundOptions),
    /reporter/,
  );
  const loops = createNativeBackgroundLoops(options);
  assert.equal(loops.state, "ready");
  assert.deepEqual(calls, []);
  assert.equal(vi.getTimerCount(), 0);
  await loops.stop();
  assert.equal(loops.state, "stopped");
  await assert.rejects(loops.start(0), /cannot start/);
});

test("registers one boundary then dispatches every owner, queue and maintenance lane", async () => {
  const { options, calls } = fixture();
  const loops = createNativeBackgroundLoops(options);
  assert(Object.isFrozen(loops));
  for (const value of [-1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => loops.start(value), RangeError);
  const starting = loops.start(123);
  assert.equal(loops.start(123), starting);
  assert.equal(loops.state, "starting");
  await assert.rejects(loops.start(124), /cannot start/);
  await starting;
  await settle();
  assert.equal(loops.state, "running");
  assert.equal(loops.start(123), starting);
  assert.equal(calls[0], "register:123");
  assert.equal(calls.filter((call) => call.startsWith("register:")).length, 1);
  for (const owner of ["api", "data", "registry"])
    assert(calls.includes(`scheduled:${owner}`));
  for (const name of PG_QUEUE_NAMES) {
    const count = PG_QUEUE_CONCURRENCY[name];
    assert.equal(
      calls.filter((call) => call === `queue:${name}`).length,
      count,
    );
    const owner = name.startsWith("sync-batches") ? "data" : "api";
    assert.equal(
      calls.filter((call) => call === `${owner}:${name}`).length,
      count,
    );
  }
  for (const expected of [
    "plan",
    "mcp:7",
    "chain",
    "flush",
    "watch",
    "prune",
    "auth:11",
  ])
    assert(calls.includes(expected));
  assert.equal(loops.stats().active, 0);
  assert.equal(loops.stats().failed, 0);
  assert.equal(vi.getTimerCount(), loops.stats().loops);
  await vi.advanceTimersByTimeAsync(99);
  assert.equal(calls.filter((call) => call === "plan").length, 1);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(calls.filter((call) => call === "plan").length, 2);
  const stopping = loops.stop();
  assert.equal(loops.stop(), stopping);
  await stopping;
  const count = calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  assert.equal(calls.length, count);
  assert.equal(vi.getTimerCount(), 0);
  assert.equal(loops.state, "stopped");
  await assert.rejects(loops.start(123), /cannot start/);
});

test("the first released worker admits cleanup once, even after failure", async () => {
  const { options, calls, errors } = fixture();
  const plan = deferred();
  const workers = deferred();
  const failure = new Error("plan failed");
  options.cron.plan = async () => {
    await plan.promise;
    throw failure;
  };
  const runCron = options.cron.run;
  const runQueue = options.queues.run;
  options.cron.run = async (...args) => {
    await workers.promise;
    return runCron(...args);
  };
  options.queues.run = async (...args) => {
    await workers.promise;
    return runQueue(...args);
  };
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "producer",
    cronRunners: 4,
  });
  await loops.start(1);
  await settle();
  assert.equal(loops.stats().active, 16);
  assert.equal(calls.includes("prune"), false);
  plan.resolve();
  await settle();
  assert.deepEqual(errors, [{ error: failure, loop: "cron-plan" }]);
  assert.equal(loops.stats().active, 15);
  const prunes = () => calls.filter((name) => name === "prune").length;
  assert.equal(prunes(), 1);
  workers.resolve();
  await settle();
  await vi.advanceTimersByTimeAsync(99);
  assert.equal(prunes(), 1);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(prunes(), 2);
  await loops.stop();
  assert.equal(vi.getTimerCount(), 0);
});

test("shutdown before the first worker settles cancels initial cleanup", async () => {
  const { options, calls } = fixture();
  const loops = createNativeBackgroundLoops({ ...options, role: "producer" });
  await loops.start(1);
  await loops.stop();
  await settle();
  assert.ok(calls.includes("plan"));
  assert.equal(calls.includes("prune"), false);
  assert.equal(vi.getTimerCount(), 0);
});

test("each turn is background work named by its loop", async () => {
  const { options } = fixture();
  const seen: string[] = [];
  const record = (label: string) => async () => {
    seen.push(`${label} ${pgCaller()} ${pgCallerIsBackground()}`);
    return 0;
  };
  options.rpc = {
    ...options.rpc,
    flush: record("flush"),
    prune: record("prune"),
  };
  const loops = createNativeBackgroundLoops(options);
  await loops.start(1);
  await settle();
  await loops.stop();
  assert.deepEqual(seen.sort(), [
    "flush loop rpc-flush true",
    "prune loop rpc-prune true",
  ]);
});

test("snapshots cadences, bounds, methods and receivers", async () => {
  const { options, calls } = fixture();
  options.rpc.flush = async function () {
    assert.equal(this, options.rpc);
    calls.push("captured");
    return 0;
  };
  const loops = createNativeBackgroundLoops(options);
  options.rpc.flush = async () => {
    throw new Error("replacement must not run");
  };
  options.owners.api.scheduled = async () => {
    throw new Error("replacement owner must not run");
  };
  options.cadence.rpcFlush = 10;
  options.mcpAlarmBatch = 99;
  options.authPruneBatch = 99;
  options.onError = () => {
    throw new Error("replacement reporter must not run");
  };
  await loops.start(0);
  await settle();
  assert(calls.includes("captured"));
  assert(calls.includes("mcp:7"));
  assert(calls.includes("auth:11"));
  assert.equal(loops.stats().failed, 0);
  await vi.advanceTimersByTimeAsync(99);
  assert.equal(calls.filter((call) => call === "captured").length, 1);
  await loops.stop();
});

test("each runner retains its slot until actual work settles and stop retains unfinished work", async () => {
  const { options, calls } = fixture();
  const held = deferred();
  options.rpc.flush = async () => {
    calls.push("held");
    await held.promise;
    return 0;
  };
  const loops = createNativeBackgroundLoops(options);
  await loops.start(0);
  await settle();
  assert.equal(loops.stats().active, 1);
  await vi.advanceTimersByTimeAsync(1000);
  assert.equal(calls.filter((call) => call === "held").length, 1);
  assert(calls.filter((call) => call === "plan").length > 1);
  const stopping = loops.stop();
  const failed = assert.rejects(stopping, /unfinished work remains/);
  assert.equal(loops.state, "stopping");
  await vi.advanceTimersByTimeAsync(50);
  await failed;
  assert.equal(loops.stats().active, 1);
  const count = calls.length;
  await vi.advanceTimersByTimeAsync(1000);
  assert.equal(calls.length, count);
  await assert.rejects(loops.start(0), /cannot start/);
  const retry = loops.stop();
  held.resolve();
  await retry;
  assert.equal(loops.state, "stopped");
  assert.equal(loops.stats().active, 0);
  assert.equal(vi.getTimerCount(), 0);
});

test("stop can finish after a timed-out attempt without another active waiter", async () => {
  const { options } = fixture();
  const held = deferred();
  options.rpc.flush = async () => {
    await held.promise;
    return 0;
  };
  const loops = createNativeBackgroundLoops(options);
  await loops.start(0);
  const rejected = assert.rejects(loops.stop(), /unfinished work/);
  await vi.advanceTimersByTimeAsync(50);
  await rejected;
  held.resolve();
  await settle();
  assert.equal(loops.state, "stopped");
  await loops.stop();
  assert.equal(loops.state, "stopped");
});

test("stopping during registration admits no background turns", async () => {
  const { options, calls } = fixture();
  const registration = deferred();
  options.cron.register = async () => {
    calls.push("register");
    await registration.promise;
  };
  const loops = createNativeBackgroundLoops(options);
  const starting = loops.start(0);
  const stopping = loops.stop();
  await settle();
  assert.deepEqual(calls, ["register"]);
  assert.equal(loops.state, "stopping");
  registration.resolve();
  await starting;
  await stopping;
  await vi.advanceTimersByTimeAsync(1000);
  assert.deepEqual(calls, ["register"]);
  assert.equal(loops.state, "stopped");
});

test("registration failure rejects startup without leaving loops or timers", async () => {
  const { options, calls, errors } = fixture();
  const failure = new Error("wrong source boundary");
  options.cron.register = async () => {
    throw failure;
  };
  const loops = createNativeBackgroundLoops(options);
  await assert.rejects(loops.start(1), failure);
  assert.equal(loops.state, "stopped");
  assert.deepEqual(errors, [{ error: failure, loop: "cron-register" }]);
  assert.deepEqual(calls, []);
  assert.equal(vi.getTimerCount(), 0);
  await assert.rejects(loops.start(1), /cannot start/);
  await loops.stop();
});

test("a dequeued timer cannot admit work after stop clears its timer", async () => {
  const { options, calls } = fixture();
  const timer = vi.spyOn(globalThis, "setTimeout");
  const loops = createNativeBackgroundLoops(options);
  await loops.start(0);
  await settle();
  const callbacks = timer.mock.calls.map(([callback]) => callback);
  await loops.stop();
  const count = calls.length;
  for (const callback of callbacks) {
    assert.equal(typeof callback, "function");
    if (typeof callback === "function") callback();
  }
  await settle();
  assert.equal(calls.length, count);
  assert.equal(loops.stats().active, 0);
  assert.equal(vi.getTimerCount(), 0);
});

test("failed registration during stop still rejects startup and completes drain", async () => {
  const { options, errors } = fixture();
  let rejectRegistration!: (error: unknown) => void;
  options.cron.register = () =>
    new Promise<void>((_resolve, reject) => {
      rejectRegistration = reject;
    });
  const loops = createNativeBackgroundLoops(options);
  const starting = loops.start(0);
  await settle();
  const stopping = loops.stop();
  const failure = new Error("registration failed during shutdown");
  const rejected = assert.rejects(starting, failure);
  rejectRegistration(failure);
  await rejected;
  await stopping;
  assert.equal(loops.state, "stopped");
  assert.deepEqual(errors, [{ error: failure, loop: "cron-register" }]);
  assert.equal(loops.stats().active, 0);
  assert.equal(vi.getTimerCount(), 0);
});

test("reports synchronous and asynchronous turn failures with bounded retries", async () => {
  const { options, errors, calls } = fixture();
  const failure = new Error("temporary database outage");
  options.rpc.flush = () => {
    calls.push("flush-failed");
    throw failure;
  };
  options.rpc.prune = async () => {
    calls.push("prune-failed");
    throw failure;
  };
  const report = options.onError;
  options.onError = (error, loop) => {
    report(error, loop);
    throw new Error("reporting outage");
  };
  const loops = createNativeBackgroundLoops(options);
  await loops.start(0);
  await settle();
  assert.deepEqual(errors.map((row) => row.loop).sort(), [
    "rpc-flush",
    "rpc-prune",
  ]);
  assert(errors.every((row) => row.error === failure));
  assert.equal(loops.stats().failed, 2);
  assert.equal(loops.stats().active, 0);
  await vi.advanceTimersByTimeAsync(99);
  assert.equal(errors.length, 2);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(errors.length, 4);
  assert(calls.includes("chain"));
  await loops.stop();
});

test("the serving role runs only its own loops and registers no cron", async () => {
  const { options, calls } = fixture();
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    // The producer surfaces are not bound at all on this side.
    cron: undefined,
    queues: undefined,
    owners: undefined,
  });
  await loops.start(7);
  await vi.advanceTimersByTimeAsync(2000);
  await loops.stop();
  assert.ok(!calls.some((call) => call.startsWith("register")));
  assert.ok(!calls.some((call) => call.startsWith("scheduled")));
  assert.ok(
    calls.some((call) => call.startsWith("mcp:")) ||
      calls.includes("flush") ||
      calls.length > 0,
  );
  // MCP alarms, the chain alarm, the RPC flush, its writer watchdog and the
  // rate prune.
  assert.equal(loops.stats().loops, 5);
});

test("the producer role runs the cron/queue/prune side and skips serving loops", async () => {
  const { options, calls } = fixture();
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "producer",
    mcp: undefined,
    chain: undefined,
    auth: undefined,
  });
  await loops.start(7);
  assert.deepEqual(
    calls.filter((call) => call.startsWith("register")),
    ["register:7"],
  );
  await loops.stop();
  const names = loops.stats().loops;
  // cron-plan + runners + queue workers + rpc-prune, none of the serving five.
  assert.ok(names > 1);
  const serving = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    cron: undefined,
    queues: undefined,
    owners: undefined,
  });
  assert.equal(
    serving.stats().loops + names,
    createNativeBackgroundLoops(options).stats().loops,
  );
});

test("only serving loops sweep the account-event alerts, one sweep at a time", async () => {
  const { options } = fixture();
  let end!: () => void;
  const callers: string[] = [];
  const alerts = {
    endSweep: vi.fn(() => end()),
    sweepAccountEvents: () => {
      callers.push(pgCaller());
      return new Promise<void>((resolve) => {
        end = resolve;
      });
    },
  };
  const serving = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    alerts,
  });
  const producer = createNativeBackgroundLoops({
    ...options,
    role: "producer",
    alerts,
  });
  await producer.start(0);
  await serving.start(0);
  await settle();
  assert.deepEqual(callers, ["loop account-event-alerts"]);
  await vi.advanceTimersByTimeAsync(ACCOUNT_EVENT_LOOP_INTERVAL_MS * 3);
  assert.equal(callers.length, 1);
  end();
  await settle();
  await vi.advanceTimersByTimeAsync(ACCOUNT_EVENT_LOOP_INTERVAL_MS);
  assert.equal(callers.length, 2);
  // Told to end, the sweep under way is waited for like any other turn.
  await producer.stop();
  assert.equal(alerts.endSweep.mock.calls.length, 0);
  await serving.stop();
  assert.equal(alerts.endSweep.mock.calls.length, 1);
});

test("only serving loops refresh default account rankings within the short cache window", async () => {
  const { options } = fixture();
  const interval = (CACHE_SECONDS.short * 1000) / 3;
  const refreshes: string[] = [];
  const warmAccounts = async () => {
    assert.equal(pgCallerIsBackground(), true);
    refreshes.push(pgCaller());
  };
  const serving = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    warmAccounts,
  });
  const producer = createNativeBackgroundLoops({
    ...options,
    role: "producer",
    warmAccounts,
  });
  await producer.start(0);
  await serving.start(0);
  await settle();
  assert.deepEqual(refreshes, ["loop warm-accounts"]);
  await vi.advanceTimersByTimeAsync(interval - 1);
  assert.equal(refreshes.length, 1);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(refreshes.length, 2);
  await serving.stop();
  await producer.stop();
  await vi.advanceTimersByTimeAsync(interval);
  assert.equal(refreshes.length, 2);
});

test("a role still refuses by name a dependency it owns", () => {
  const { options } = fixture();
  assert.throws(
    () =>
      createNativeBackgroundLoops({
        ...options,
        role: "serving",
        mcp: undefined,
      }),
    /runDueAlarms is required/,
  );
  assert.throws(
    () =>
      createNativeBackgroundLoops({
        ...options,
        role: "producer",
        cron: undefined,
      }),
    /register is required/,
  );
});

test("an unknown role refuses before binding anything", () => {
  const { options } = fixture();
  assert.throws(
    () =>
      createNativeBackgroundLoops({
        ...options,
        role: "bogus" as never,
      }),
    /Invalid native background role/,
  );
});

// ─── Per-turn telemetry (#14205) ────────────────────────────────────────────

const TELEMETRY_FLAG = "native-background-telemetry";

interface PostedCall {
  url: string;
  body: { properties: Record<string, unknown> } & Record<string, unknown>;
}

/** Routes /flags evaluations and capture posts independently of each other. */
function telemetryFetch(
  posted: PostedCall[],
  flagEnabled?: boolean,
): typeof fetch {
  return (async (url: unknown, init: RequestInit) => {
    const urlText = String(url);
    const body = JSON.parse(String(init.body)) as PostedCall["body"];
    posted.push({ url: urlText, body });
    if (urlText.endsWith("/flags/?v=2")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          flags:
            flagEnabled === undefined
              ? {}
              : { [TELEMETRY_FLAG]: { enabled: flagEnabled } },
        }),
      } as Response;
    }
    return { ok: true, status: 200 } as Response;
  }) as typeof fetch;
}

async function drain() {
  // The telemetry promises float beside the tracked task; enough microtask
  // rounds for evaluation (cache read, fetch, cache write, capture) plus the
  // capture itself to land.
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

const usageEvents = (posted: PostedCall[]) =>
  posted.filter((call) => call.body.event === "usage_event");

test("telemetry: each turn records one bounded usage event, and the rollout flag is evaluated once per process", async () => {
  const { options } = fixture();
  const posted: PostedCall[] = [];
  options.rpc.flush = async () => 0;
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    telemetry: {
      env: { POSTHOG_PROJECT_TOKEN: "phc_test_token" },
      deps: { fetch: telemetryFetch(posted, true) },
    },
  });
  await loops.start(1);
  await drain();
  await loops.stop();
  await drain();

  // Every serving loop's first turn reported itself.
  for (const name of [
    "mcp-alarms",
    "chain-alarm",
    "rpc-flush",
    "rpc-watchdog",
    "auth-prune",
  ]) {
    const event = usageEvents(posted).find(
      (call) => call.body.properties.route === `native-loop:${name}`,
    );
    assert.ok(event, `missing turn event for ${name}`);
    assert.equal(event.body.properties.ok, true);
    assert.equal(event.body.properties.error_code, undefined);
    assert.equal(typeof event.body.properties.duration_ms, "number");
    // The memoized flag snapshot rides every turn event in PostHog's
    // $feature/<key> + $active_feature_flags convention (#14205) -- the SAME
    // memo the gate read, not a second evaluation (the /flags count below).
    assert.equal(event.body.properties[`$feature/${TELEMETRY_FLAG}`], true);
    assert.deepEqual(event.body.properties.$active_feature_flags, [
      TELEMETRY_FLAG,
    ]);
  }
  // The rollout flag: evaluated exactly once for the whole burst (the
  // process-level memo), and the evaluation reported one flag-called event.
  assert.equal(
    posted.filter((call) => call.url.endsWith("/flags/?v=2")).length,
    1,
  );
  assert.equal(
    posted.filter((call) => call.body.event === "$feature_flag_called").length,
    1,
  );
  const called = posted.find(
    (call) => call.body.event === "$feature_flag_called",
  )!;
  assert.equal(called.body.properties.$feature_flag, TELEMETRY_FLAG);
  assert.equal(called.body.properties.$feature_flag_response, true);
  assert.equal(called.body.properties[`$feature/${TELEMETRY_FLAG}`], true);
  assert.deepEqual(called.body.properties.$active_feature_flags, [
    TELEMETRY_FLAG,
  ]);
});

test("telemetry: the rollout flag off stops every turn event but not the switch's own evaluation record", async () => {
  const { options } = fixture();
  const posted: PostedCall[] = [];
  options.rpc.flush = async () => 0;
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    telemetry: {
      env: { POSTHOG_PROJECT_TOKEN: "phc_test_token" },
      deps: { fetch: telemetryFetch(posted, false) },
    },
  });
  await loops.start(1);
  await drain();
  await loops.stop();
  await drain();

  assert.deepEqual(usageEvents(posted), []);
  // The evaluation itself was still reported -- the switch must stay visible
  // so an operator can see it was read.
  assert.equal(
    posted.filter((call) => call.body.event === "$feature_flag_called").length,
    1,
  );
  assert.equal(
    posted.find((call) => call.body.event === "$feature_flag_called")!.body
      .properties.$feature_flag_response,
    false,
  );
});

test("telemetry: a failed turn reports ok:false and still reaches the error reporter", async () => {
  const { options, errors } = fixture();
  const posted: PostedCall[] = [];
  const failure = new Error("flush exploded");
  options.rpc.flush = async () => {
    throw failure;
  };
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    telemetry: {
      env: { POSTHOG_PROJECT_TOKEN: "phc_test_token" },
      deps: { fetch: telemetryFetch(posted, true) },
    },
  });
  await loops.start(1);
  await drain();
  await loops.stop();
  await drain();

  const event = usageEvents(posted).find(
    (call) => call.body.properties.route === "native-loop:rpc-flush",
  );
  assert.ok(event);
  assert.equal(event.body.properties.ok, false);
  assert.equal(event.body.properties.error_code, "loop-failed");
  assert.deepEqual(errors, [{ error: failure, loop: "rpc-flush" }]);
});

test("telemetry: an unreachable evaluation degrades to the default-enabled verdict, memoized", async () => {
  const { options } = fixture();
  const posted: PostedCall[] = [];
  options.rpc.flush = async () => 0;
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    telemetry: {
      env: { POSTHOG_PROJECT_TOKEN: "phc_test_token" },
      deps: {
        fetch: (async (url: unknown, init: RequestInit) => {
          posted.push({
            url: String(url),
            body: JSON.parse(String(init.body)),
          });
          throw new Error("posthog unreachable");
        }) as unknown as typeof fetch,
      },
    },
  });
  await loops.start(1);
  await drain();
  await loops.stop();
  await drain();

  // Default-enabled: the switch's failure never silenced the telemetry.
  assert.ok(usageEvents(posted).length > 0);
  // The unreachable evaluation is DEGRADED: it admitted on the declared
  // default (ON), but attaches nothing -- no $feature/* property claims a
  // flag state the evaluation never confirmed.
  for (const call of usageEvents(posted)) {
    assert.equal(
      Object.keys(call.body.properties).some((key) =>
        key.startsWith("$feature"),
      ),
      false,
    );
  }
  // And the failed evaluation was attempted at most once across every turn
  // (bounded, not once per turn).
  assert.equal(
    posted.filter((call) => call.url.endsWith("/flags/?v=2")).length <= 1,
    true,
  );
});

test("telemetry: an environment with no PostHog token records nothing", async () => {
  const { options } = fixture();
  const posted: PostedCall[] = [];
  options.rpc.flush = async () => 0;
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    telemetry: {
      env: {},
      deps: { fetch: telemetryFetch(posted, true) },
    },
  });
  await loops.start(1);
  await drain();
  await loops.stop();
  await drain();
  assert.deepEqual(posted, []);
});

test("telemetry: no wiring records nothing even when a fetch would answer", async () => {
  const { options } = fixture();
  const posted: PostedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = telemetryFetch(posted, true);
  try {
    options.rpc.flush = async () => 0;
    const loops = createNativeBackgroundLoops({ ...options, role: "serving" });
    await loops.start(1);
    await drain();
    await loops.stop();
    await drain();
    assert.deepEqual(posted, []);
  } finally {
    globalThis.fetch = original;
  }
});

test("telemetry: the cron dispatcher's run events ride the same gate and memo", async () => {
  const { options } = fixture();
  const posted: PostedCall[] = [];
  options.cron.run = async (run) => {
    await run(
      "api",
      { cron: "* * * * *", scheduledTime: 1 },
      new AbortController().signal,
    );
    return {
      status: "completed",
      owner: "api",
      cron: "* * * * *",
      scheduledTime: 1,
      outcome: "succeeded",
      durationMs: 5,
      result: { ok: true },
    };
  };
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "producer",
    cronRunners: 1,
    telemetry: {
      env: { POSTHOG_PROJECT_TOKEN: "phc_test_token" },
      deps: {
        fetch: telemetryFetch(posted, true),
      },
    },
  });
  await loops.start(1);
  await drain();
  await loops.stop();
  await drain();

  const event = usageEvents(posted).find((call) =>
    String(call.body.properties.route).startsWith("native-cron:"),
  );
  assert.ok(event);
  assert.equal(event.body.properties.route, "native-cron:api");
  assert.equal(event.body.properties.ok, true);
  assert.equal(event.body.properties.duration_ms, 5);
  // The cron run events carry the same memoized $feature/* attachment as the
  // loop turn events -- one memo, one evaluation, behind both dispatchers.
  assert.equal(event.body.properties[`$feature/${TELEMETRY_FLAG}`], true);
  assert.deepEqual(event.body.properties.$active_feature_flags, [
    TELEMETRY_FLAG,
  ]);
  assert.equal(
    posted.filter((call) => call.url.endsWith("/flags/?v=2")).length,
    1,
  );
});

test("telemetry: the rollout flag's memo expires and the next window re-evaluates", async () => {
  const { options } = fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const posted: PostedCall[] = [];
  options.rpc.flush = async () => 0;
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    cadence: { ...options.cadence, rpcFlush: 100 },
    telemetry: {
      env: { POSTHOG_PROJECT_TOKEN: "phc_test_token" },
      deps: { fetch: telemetryFetch(posted, true) },
    },
  });
  await loops.start(1);
  await drain();
  const flagsCalls = () =>
    posted.filter((call) => call.url.endsWith("/flags/?v=2")).length;
  assert.equal(flagsCalls(), 1);
  // Past the memo window, the next turn evaluates again -- at most once per
  // window, never once per turn.
  vi.setSystemTime(Date.now() + TELEMETRY_FLAG_MEMO_MS + 1);
  await vi.advanceTimersByTimeAsync(100);
  await drain();
  await loops.stop();
  await drain();
  assert.equal(flagsCalls(), 2);
});

test("telemetry: flipping the switch across memo windows stops and resumes turn events, attachment following the live verdict", async () => {
  const { options } = fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let enabled = false;
  const posted: PostedCall[] = [];
  options.rpc.flush = async () => 0;
  const flipFetch = (async (url: unknown, init: RequestInit) => {
    const urlText = String(url);
    posted.push({
      url: urlText,
      body: JSON.parse(String(init.body)) as PostedCall["body"],
    });
    if (urlText.endsWith("/flags/?v=2")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ flags: { [TELEMETRY_FLAG]: { enabled } } }),
      } as Response;
    }
    return { ok: true, status: 200 } as Response;
  }) as typeof fetch;
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    cadence: { ...options.cadence, rpcFlush: 100 },
    telemetry: {
      env: { POSTHOG_PROJECT_TOKEN: "phc_test_token" },
      deps: { fetch: flipFetch },
    },
  });
  await loops.start(1);
  await drain();
  // Window 1: switched off -- the turns run, but emit nothing.
  assert.deepEqual(usageEvents(posted), []);
  assert.equal(
    posted.find((call) => call.body.event === "$feature_flag_called")!.body
      .properties.$feature_flag_response,
    false,
  );
  // Window 2: switched on -- the next turn's event appears, carrying the
  // live snapshot.
  enabled = true;
  vi.setSystemTime(Date.now() + TELEMETRY_FLAG_MEMO_MS + 1);
  await vi.advanceTimersByTimeAsync(100);
  await drain();
  await loops.stop();
  await drain();
  const events = usageEvents(posted);
  assert.ok(events.length > 0);
  for (const event of events) {
    assert.equal(event.body.properties[`$feature/${TELEMETRY_FLAG}`], true);
    assert.deepEqual(event.body.properties.$active_feature_flags, [
      TELEMETRY_FLAG,
    ]);
  }
  // One evaluation per window (two windows, two evaluations).
  assert.equal(
    posted.filter((call) => call.url.endsWith("/flags/?v=2")).length,
    2,
  );
});

test("telemetry: a misbehaving telemetry bag cannot break the loop", async () => {
  const { options, calls } = fixture();
  options.rpc.flush = async () => {
    calls.push("flush");
    return 0;
  };
  const broken = {
    get env() {
      return {};
    },
    get deps(): never {
      throw new Error("broken telemetry bag");
    },
  } as unknown as NativeBackgroundTelemetry;
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    telemetry: broken,
  });
  await loops.start(1);
  await drain();
  await loops.stop();
  await drain();
  // The turn itself completed and was reported to the loop's own reporter.
  assert(calls.includes("flush"));
  assert.equal(loops.stats().failed, 0);
});

test("telemetry: an evaluation that rejects memoizes the default-enabled verdict", async () => {
  const { options } = fixture();
  // This one runs on the real clock: the cache key's identity digest hashes
  // through crypto.subtle, whose completion is an event-loop turn the fake
  // timers cannot flush.
  vi.useRealTimers();
  const posted: PostedCall[] = [];
  let cacheReads = 0;
  options.rpc.flush = async () => 0;
  // A clock that throws makes the evaluation itself reject -- but only when
  // the freshness check actually reads it, which needs a cached entry to
  // exist (an empty cache short-circuits before the clock is touched).
  const cacheKey = `feature-flag:${TELEMETRY_FLAG}:${createHash("sha256")
    .update("metagraphed-worker")
    .digest("hex")
    .slice(0, 16)}`;
  const loops = createNativeBackgroundLoops({
    ...options,
    role: "serving",
    telemetry: {
      env: {
        POSTHOG_PROJECT_TOKEN: "phc_test_token",
        METAGRAPH_CONTROL: {
          // Returns the RAW stored text, the way a real KV get without
          // options does; the flag cache parses it itself.
          get: async (key: string) => {
            cacheReads += 1;
            return key === cacheKey
              ? JSON.stringify({ value: true, fetchedAt: Date.now() })
              : null;
          },
          put: async () => {},
        },
      } as TelemetryEnv,
      deps: {
        fetch: telemetryFetch(posted, true),
        now: () => {
          throw new Error("broken clock");
        },
      } as unknown as RecordUsageEventDeps,
    },
  });
  await loops.start(1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await loops.stop();
  await new Promise((resolve) => setTimeout(resolve, 30));

  // Default-enabled: the rejected evaluation never silenced the telemetry.
  assert.ok(usageEvents(posted).length > 0);
  // A REJECTED evaluation memoizes the empty fallback snapshot, so the events
  // attach nothing rather than fabricating flag state.
  for (const call of usageEvents(posted)) {
    assert.equal(
      Object.keys(call.body.properties).some((key) =>
        key.startsWith("$feature"),
      ),
      false,
    );
  }
  // The rejection happened before the endpoint was ever contacted.
  assert.equal(
    posted.filter((call) => call.url.endsWith("/flags/?v=2")).length,
    0,
  );
  // And every concurrent first turn shared ONE evaluation (single-flight).
  assert.equal(cacheReads, 1);
});

test("telemetry: without injected deps the evaluation and events fall back to globalThis.fetch", async () => {
  const { options } = fixture();
  const posted: PostedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = telemetryFetch(posted, true);
  try {
    options.rpc.flush = async () => 0;
    const loops = createNativeBackgroundLoops({
      ...options,
      role: "serving",
      telemetry: { env: { POSTHOG_PROJECT_TOKEN: "phc_test_token" } },
    });
    await loops.start(1);
    await drain();
    await loops.stop();
    await drain();
    // The turn event AND the rollout-flag evaluation both ran through the
    // global fetch (the `?? {}` deps fallback in both paths).
    assert.ok(usageEvents(posted).length > 0);
    assert.equal(
      posted.filter((call) => call.url.endsWith("/flags/?v=2")).length,
      1,
    );
  } finally {
    globalThis.fetch = original;
  }
});
