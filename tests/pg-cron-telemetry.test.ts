import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  NATIVE_CRON_RUN_ROUTE_PREFIX,
  createPgCronDispatcher,
  type NativeCronRunResult,
  type NativeCronTelemetry,
} from "../src/pg-cron.ts";
import { POSTHOG_PROJECT_TOKEN_ENV } from "../src/usage-telemetry.ts";

interface PostedCall {
  url: string;
  body: { properties: Record<string, unknown> } & Record<string, unknown>;
}

function capturingFetch(posted: PostedCall[]): typeof fetch {
  return (async (url: unknown, init: RequestInit) => {
    posted.push({
      url: String(url),
      body: JSON.parse(String(init.body)),
    });
    return { ok: true } as Response;
  }) as typeof fetch;
}

const envWithToken = {
  [POSTHOG_PROJECT_TOKEN_ENV]: "phc_test_token",
} as unknown as Env;

function processes() {
  const scheduled: string[] = [];
  return {
    scheduled,
    handlers: {
      api: {
        scheduled: async (event: { cron: string }) => {
          scheduled.push(`api:${event.cron}`);
          return { ok: true };
        },
      },
      data: {
        scheduled: async (event: { cron: string }) => {
          scheduled.push(`data:${event.cron}`);
          return { ok: true };
        },
      },
      registry: {
        scheduled: async (event: { cron: string }) => {
          scheduled.push(`registry:${event.cron}`);
          return { ok: true };
        },
      },
    },
  };
}

async function dispatch(
  runResult: NativeCronRunResult | { status: "empty" | "capacity" },
  telemetry?: Parameters<typeof createPgCronDispatcher>[3],
): Promise<unknown> {
  const { handlers } = processes();
  const dispatcher = createPgCronDispatcher(
    // A stub scheduler: the dispatcher's analytics contract is over the run
    // RESULT, and the full scheduler needs a PostgreSQL fixture.
    { run: async () => runResult as NativeCronRunResult },
    handlers,
    () => {},
    telemetry,
  );
  return dispatcher();
}

type CompletedRun = Extract<
  NativeCronRunResult,
  { status: "completed" | "stale" }
>;

const completed = (extra: Partial<CompletedRun> = {}): NativeCronRunResult => ({
  status: "completed",
  owner: "api",
  cron: "5 * * * *",
  scheduledTime: 1000,
  outcome: "succeeded",
  durationMs: 250,
  result: { ok: true },
  ...extra,
});

describe("native cron run telemetry", () => {
  test("a completed successful run records one bounded usage event with the job label and duration", async () => {
    const posted: PostedCall[] = [];
    const run = await dispatch(completed(), {
      env: envWithToken,
      deps: { fetch: capturingFetch(posted) },
    });
    assert.deepEqual(run, completed());
    assert.equal(posted.length, 1);
    assert.equal(posted[0]!.body.event, "usage_event");
    assert.equal(
      posted[0]!.body.properties.route,
      `${NATIVE_CRON_RUN_ROUTE_PREFIX}api`,
    );
    assert.equal(posted[0]!.body.properties.ok, true);
    assert.equal(posted[0]!.body.properties.duration_ms, 250);
    assert.equal(posted[0]!.body.properties.error_code, undefined);
  });

  test("the job label resolver names the lane, not the owner", async () => {
    const posted: PostedCall[] = [];
    await dispatch(completed(), {
      env: envWithToken,
      deps: { fetch: capturingFetch(posted) },
      label: (definition) => `${definition.owner}-lane`,
    });
    assert.equal(
      posted[0]!.body.properties.route,
      `${NATIVE_CRON_RUN_ROUTE_PREFIX}api-lane`,
    );
  });

  test.each([
    ["declined", "declined"],
    ["handler-failed", "handler-failed"],
    ["background-failed", "background-failed"],
    ["aborted", "aborted"],
  ] as const)(
    "a completed %s run records ok:false with the outcome as error_code",
    async (outcome, errorCode) => {
      const posted: PostedCall[] = [];
      await dispatch(completed({ outcome, result: { ok: false } }), {
        env: envWithToken,
        deps: { fetch: capturingFetch(posted) },
      });
      assert.equal(posted.length, 1);
      assert.equal(posted[0]!.body.properties.ok, false);
      assert.equal(posted[0]!.body.properties.error_code, errorCode);
      assert.equal(posted[0]!.body.properties.duration_ms, 250);
    },
  );

  test("a stale settle records ok:false as stale, whatever the handler reported", async () => {
    for (const outcome of ["succeeded", "handler-failed"] as const) {
      const posted: PostedCall[] = [];
      await dispatch(completed({ status: "stale", outcome }), {
        env: envWithToken,
        deps: { fetch: capturingFetch(posted) },
      });
      assert.equal(posted.length, 1);
      assert.equal(posted[0]!.body.properties.ok, false);
      assert.equal(posted[0]!.body.properties.error_code, "stale");
    }
  });

  test("a lease-exhausted claim records ok:false with no fabricated duration", async () => {
    const posted: PostedCall[] = [];
    await dispatch(
      {
        status: "lease-exhausted",
        owner: "data",
        cron: "0 * * * *",
        scheduledTime: 2000,
      } as NativeCronRunResult,
      { env: envWithToken, deps: { fetch: capturingFetch(posted) } },
    );
    assert.equal(posted.length, 1);
    assert.equal(
      posted[0]!.body.properties.route,
      `${NATIVE_CRON_RUN_ROUTE_PREFIX}data`,
    );
    assert.equal(posted[0]!.body.properties.ok, false);
    assert.equal(posted[0]!.body.properties.error_code, "lease-exhausted");
    assert.equal(posted[0]!.body.properties.duration_ms, 0);
  });

  test("turns that did no work record nothing", async () => {
    for (const status of ["empty", "capacity"] as const) {
      const posted: PostedCall[] = [];
      await dispatch(
        { status },
        {
          env: envWithToken,
          deps: { fetch: capturingFetch(posted) },
        },
      );
      assert.deepEqual(posted, []);
    }
  });

  test("an unconfigured environment records nothing", async () => {
    const posted: PostedCall[] = [];
    await dispatch(completed(), {
      env: {},
      deps: { fetch: capturingFetch(posted) },
    });
    assert.deepEqual(posted, []);
  });

  test("the rollout flag's verdict gates emission without affecting the dispatch", async () => {
    const posted: PostedCall[] = [];
    const result = await dispatch(completed(), {
      env: envWithToken,
      deps: { fetch: capturingFetch(posted) },
      admitted: () => false,
    });
    assert.deepEqual(result, completed());
    assert.deepEqual(posted, []);

    await dispatch(completed(), {
      env: envWithToken,
      deps: { fetch: capturingFetch(posted) },
      admitted: async () => true,
    });
    assert.equal(posted.length, 1);
  });

  test("a throwing label or admission never breaks the dispatch", async () => {
    const posted: PostedCall[] = [];
    const run = await dispatch(completed(), {
      env: envWithToken,
      deps: { fetch: capturingFetch(posted) },
      label: () => {
        throw new Error("bad resolver");
      },
    });
    assert.deepEqual(run, completed());
    assert.deepEqual(posted, []);

    await dispatch(completed(), {
      env: envWithToken,
      deps: { fetch: capturingFetch(posted) },
      admitted: () => {
        throw new Error("bad gate");
      },
    });
    assert.deepEqual(posted, []);
  });

  test("the memoized snapshot attaches to the run event as $feature/* properties", async () => {
    const posted: PostedCall[] = [];
    await dispatch(completed(), {
      env: envWithToken,
      deps: { fetch: capturingFetch(posted) },
      admitted: () => true,
      snapshot: () => ({
        "native-background-telemetry": true,
        "some-other-rollout": false,
      }),
    });
    assert.equal(posted.length, 1);
    assert.equal(
      posted[0]!.body.properties["$feature/native-background-telemetry"],
      true,
    );
    assert.equal(
      posted[0]!.body.properties["$feature/some-other-rollout"],
      false,
    );
    assert.deepEqual(posted[0]!.body.properties.$active_feature_flags, [
      "native-background-telemetry",
    ]);
  });

  test("the lease-exhausted event carries the same attachment", async () => {
    const posted: PostedCall[] = [];
    await dispatch(
      {
        status: "lease-exhausted",
        owner: "data",
        cron: "0 * * * *",
        scheduledTime: 2000,
      } as NativeCronRunResult,
      {
        env: envWithToken,
        deps: { fetch: capturingFetch(posted) },
        snapshot: async () => ({ "native-background-telemetry": true }),
      },
    );
    assert.equal(posted.length, 1);
    assert.equal(
      posted[0]!.body.properties["$feature/native-background-telemetry"],
      true,
    );
  });

  test("no snapshot accessor -- or a nullish one -- attaches nothing", async () => {
    const telemetries: NativeCronTelemetry[] = [
      { env: envWithToken },
      { env: envWithToken, snapshot: () => undefined },
      { env: envWithToken, snapshot: async () => null },
    ];
    for (const telemetry of telemetries) {
      const posted: PostedCall[] = [];
      await dispatch(completed(), {
        ...telemetry,
        deps: { fetch: capturingFetch(posted) },
      });
      assert.equal(posted.length, 1);
      assert.equal(
        Object.keys(posted[0]!.body.properties).some((key) =>
          key.startsWith("$feature"),
        ),
        false,
      );
    }
  });

  test("a throwing snapshot accessor costs the attachment, never the event", async () => {
    const posted: PostedCall[] = [];
    const run = await dispatch(completed(), {
      env: envWithToken,
      deps: { fetch: capturingFetch(posted) },
      snapshot: () => {
        throw new Error("broken snapshot");
      },
    });
    assert.deepEqual(run, completed());
    assert.equal(posted.length, 1);
    assert.equal(
      Object.keys(posted[0]!.body.properties).some((key) =>
        key.startsWith("$feature"),
      ),
      false,
    );
  });

  test("the gate and the attachment read one shared memo -- no duplicate evaluation", async () => {
    const posted: PostedCall[] = [];
    let evaluations = 0;
    let cached: Record<string, boolean> | undefined;
    // A stand-in for the loops' coarse memo: the first read "evaluates",
    // every later read replays the verdict.
    const memo = () => {
      if (cached === undefined) {
        evaluations += 1;
        cached = { "native-background-telemetry": true };
      }
      return cached;
    };
    const telemetry = {
      env: envWithToken,
      deps: { fetch: capturingFetch(posted) },
      admitted: async () => memo()["native-background-telemetry"] !== false,
      snapshot: async () => memo(),
    };
    await dispatch(completed(), telemetry);
    await dispatch(completed(), telemetry);
    assert.equal(posted.length, 2);
    // Two run events, each consulting the memo for both the gate and the
    // attachment -- and still exactly one evaluation behind it all.
    assert.equal(evaluations, 1);
    for (const call of posted) {
      assert.equal(
        call.body.properties["$feature/native-background-telemetry"],
        true,
      );
    }
  });

  test("no telemetry wiring records nothing", async () => {
    const run = await dispatch(completed(), undefined);
    assert.deepEqual(run, completed());
  });
});

test("telemetry without injected deps still records (the deps fallback)", async () => {
  const posted: PostedCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = capturingFetch(posted);
  try {
    await dispatch(completed(), { env: envWithToken });
    await dispatch(
      {
        status: "lease-exhausted",
        owner: "data",
        cron: "0 * * * *",
        scheduledTime: 2000,
      } as NativeCronRunResult,
      { env: envWithToken },
    );
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(posted.length, 2);
  assert.equal(posted[0]!.body.properties.ok, true);
  assert.equal(posted[1]!.body.properties.error_code, "lease-exhausted");
});
