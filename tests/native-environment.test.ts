import assert from "node:assert/strict";
import { beforeEach, afterEach, test, vi } from "vitest";
import type { NativeApplicationOptions } from "../src/native-application.ts";
import type {
  NativeSource,
  NativeSourceDefinition,
  NativeExecutionContext,
} from "../src/native-api-process.ts";
import type { NativeBackgroundOptions } from "../src/native-background-loops.ts";
import type { NativeSubnetStatusOptions } from "../src/pg-subnet-status-hub.ts";
import type { NativeOAuthModule } from "../src/native-oauth-provider.ts";
import {
  createNativeEnvironment,
  poolShares,
  requireComposedChain,
} from "../src/native-environment.ts";
import { nativeEnvironmentFixture } from "./helpers/native-environment-fixture.ts";

const state = vi.hoisted(() => ({
  applicationState: "ready" as "ready" | "closing" | "closed",
  hooks: [] as (() => Promise<void>)[],
  closed: [] as string[],
  channels: [] as { channel: string }[],
  loops: undefined as NativeBackgroundOptions | undefined,
  status: undefined as NativeSubnetStatusOptions | undefined,
  mutate: "" as "" | "extra" | "value",
  beforeReady: false,
  earlyError: "",
  failClose: "",
  mcpStatus: 200,
  background: vi.fn(),
  warmAccounts: vi.fn(),
  alerterRequests: [] as string[],
  scheduled: vi.fn(),
  queued: vi.fn(),
  applicationOptions: undefined as NativeApplicationOptions | undefined,
  environments: undefined as
    Record<string, Record<string, unknown>> | undefined,
}));
function close(name: string) {
  return async () => {
    state.closed.push(name);
    if (state.failClose === name) {
      state.failClose = "";
      throw new Error("fixture close rejected");
    }
  };
}
function source(definition: NativeSourceDefinition): NativeSource {
  const query = async <Row>(text: string) =>
    (text.includes("SELECT DISTINCT channel") ? state.channels : []) as Row[];
  const first = async <Row>() => null as Row | null;
  const run = async () => ({ changes: 1 });
  const transaction: NativeSource["transaction"] = async (callback) =>
    callback({ query, first, run });
  const sql: NativeSource["sql"] = Object.assign(async <Row>() => [] as Row[], {
    unsafe: query,
  });
  return {
    ...definition,
    sql,
    read: { query, first },
    producer: { query, first, run, transaction: async () => [] },
    transaction,
  };
}
vi.mock(import("../workers/data-api.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  warmServedAccountRanking: state.warmAccounts,
}));
vi.mock("../src/native-application.ts", () => ({
  createNativeApplication: vi.fn(async (options: NativeApplicationOptions) => {
    state.applicationOptions = options;
    const sources = new Map(
      options.sources.map((definition) => [
        definition.name,
        source(definition),
      ]),
    );
    const kv =
      typeof options.kv === "function"
        ? await options.kv({ sources })
        : options.kv;
    const services = {
      data: { fetch: async () => new Response("data") },
      registry: { fetch: async () => new Response("registry") },
    };
    const bindings = await options.compose({
      sources,
      kv,
      services,
      onStartupCleanup: (cleanup) => state.hooks.push(cleanup),
    });
    const environments = { ...bindings.environments };
    state.environments = bindings.environments as Record<
      string,
      Record<string, unknown>
    >;
    if (state.mutate === "extra")
      environments.api = { ...environments.api, unexpected: true };
    if (state.mutate === "value")
      environments.api = { ...environments.api, ASSETS: {} };
    bindings.assertEnvironment(environments);
    const owner = () => ({
      fetch: async () => new Response("owner"),
      scheduled: state.scheduled,
      queue: state.queued,
    });
    return {
      get state() {
        return state.applicationState;
      },
      fetch: async () => new Response("main"),
      owners: { api: owner(), data: owner(), registry: owner() },
      background: async <Result>(
        name: string,
        callback: (context: NativeExecutionContext) => Promise<Result>,
      ) => {
        state.background(name);
        return callback({
          active: true,
          signal: new AbortController().signal,
          waitUntil() {},
        });
      },
      close: async () => {
        state.applicationState = "closing";
        await bindings.stop();
        await bindings.close();
        state.applicationState = "closed";
      },
    };
  }),
}));
vi.mock("../src/sqlite-document-decoder.ts", () => ({
  createSqliteDocumentDecoder: () => ({ close: close("decoder") }),
}));
vi.mock("../src/pg-state-export.ts", () => ({
  createPgStateExport: () => ({ export: async () => new Response("export") }),
}));
vi.mock("../src/native-static-assets.ts", () => ({
  createNativeStaticAssets: async () => ({
    fetch: async () => new Response("asset"),
    close: close("assets"),
  }),
}));
vi.mock("../src/archive-content-fs.ts", () => ({
  createFilesystemArchiveContent: async () => ({
    get: async () => new Response("archive"),
  }),
}));
vi.mock("../src/native-ai-inference.ts", () => ({
  createNativeAiInference: () => ({ close: close("inference") }),
}));
vi.mock("../src/semantic-index-pg.ts", () => ({
  createPgSemanticIndex: async () => ({ query: async () => ({ matches: [] }) }),
}));
vi.mock("../src/pg-subnet-status-hub.ts", () => ({
  createPgSubnetStatusHub: async (
    _runtime: unknown,
    options: NativeSubnetStatusOptions,
  ) => {
    state.status = options;
    if (state.beforeReady) {
      try {
        await options.notify("early", "uri", new AbortController().signal);
      } catch (error) {
        state.earlyError = String(error);
      }
    }
    return {
      fetch: async () => new Response("status"),
      close: close("status"),
    };
  },
}));
vi.mock("../src/native-alerter.ts", () => ({
  createNativeAlerterOwner: async () => ({
    fetch: async (request: Request) => {
      state.alerterRequests.push(`${request.method} ${request.url}`);
      return new Response("alerter");
    },
    endSweep: () => {
      state.alerterRequests.push("end");
    },
    close: close("alerter"),
  }),
}));
vi.mock("../src/native-chain-firehose.ts", () => ({
  createNativeChainOwner: async () => ({
    fetch: async () => new Response("chain"),
    runDueAlarm: async () => 1,
    openSocket: async () => null,
    close: close("chain"),
  }),
}));
vi.mock("../src/native-mcp-sessions.ts", () => ({
  createNativeMcpSessions: async () => ({
    fetch: async () => new Response(null, { status: state.mcpStatus }),
    runDueAlarms: async () => 2,
    close: close("mcp"),
  }),
}));
vi.mock("../src/pg-queue.ts", () => ({
  createPgQueueTransport: async () => ({
    binding: (name: string) => ({ name, send: async () => {} }),
    run: async () => {},
    close: close("queues"),
  }),
}));
vi.mock("../src/pg-cron.ts", () => ({
  createPgCronScheduler: async () => ({
    register: async () => {},
    plan: async () => {},
    run: async () => {},
    close: close("cron"),
  }),
}));
vi.mock("../src/native-background-loops.ts", () => ({
  createNativeBackgroundLoops: (options: NativeBackgroundOptions) => {
    state.loops = options;
    if (state.beforeReady)
      assert.throws(
        () =>
          options.owners!.api.scheduled({ cron: "fixture", scheduledTime: 0 }),
        /not bound/,
      );
    return { start: async () => {}, stop: close("loops") };
  },
}));

const oauth: NativeOAuthModule = {
  publicFetchProtection: true,
  OAuthProvider: class {
    async fetch() {
      return new Response("fixture");
    }
  },
  getOAuthApi() {
    throw new Error("unused OAuth fixture");
  },
};
const options = () =>
  nativeEnvironmentFixture(
    "postgresql://fixture-only",
    "fixture_owner",
    { assets: "fixture", archive: "fixture" },
    oauth,
  );
beforeEach(() => {
  state.applicationState = "ready";
  state.hooks = [];
  state.closed = [];
  state.channels = [];
  state.loops = undefined;
  state.status = undefined;
  state.mutate = "";
  state.beforeReady = false;
  state.earlyError = "";
  state.failClose = "";
  state.mcpStatus = 200;
  state.background.mockReset();
  state.scheduled.mockReset();
  state.queued.mockReset();
  state.warmAccounts.mockReset().mockResolvedValue(undefined);
  state.alerterRequests.length = 0;
});
afterEach(async () => {
  state.failClose = "";
  for (const cleanup of state.hooks.reverse()) await cleanup();
  vi.restoreAllMocks();
});

test("constructs a fixed complete environment and keeps internal owners guarded until ready", async () => {
  state.beforeReady = true;
  const application = await createNativeEnvironment(options());
  assert.match(state.earlyError, /MCP actor is not bound/);
  assert.equal(
    (await import("../src/native-conformance-contract.ts"))
      .NATIVE_CONFORMANCE_CONTRACT,
    application.conformance,
  );
  assert.equal(
    await (
      await application.fetch(new Request("https://fixture.example"))
    ).text(),
    "main",
  );
  await state.loops!.owners!.api.scheduled({
    cron: "fixture",
    scheduledTime: 0,
  });
  await state.loops!.owners!.data.scheduled({
    cron: "fixture",
    scheduledTime: 0,
  });
  await state.loops!.owners!.registry.scheduled({
    cron: "fixture",
    scheduledTime: 0,
  });
  await state.loops!.owners!.api.queue({} as MessageBatch<unknown>);
  await state.loops!.owners!.data.queue({} as MessageBatch<unknown>);
  assert.equal(state.scheduled.mock.calls.length, 3);
  assert.equal(state.queued.mock.calls.length, 2);
  await state.loops!.mcp!.runDueAlarms(3);
  await state.loops!.chain!.runDueAlarm();
  // The alerts' sweep is a job of its own, so its invocation lasts as long as
  // it does: under the chain alarm's it lost the data tier when that ended.
  const swept = await state.loops!.alerts!.sweepAccountEvents();
  assert.equal(await (swept as Response).text(), "alerter");
  assert.deepEqual(state.background.mock.calls, [["api"], ["api"], ["api"]]);
  state.loops!.alerts!.endSweep();
  assert.deepEqual(state.alerterRequests, [
    "POST https://alerter-hub.internal/account-events",
    "end",
  ]);
  // The writer watchdog judges this process's own store, on the api owner:
  // nothing served yet, so a healthy idle tick.
  assert.deepEqual(await state.loops!.rpc.watch(), {
    ok: true,
    alerted: false,
    stale: false,
    reason: null,
    served: 0,
    persisted: 0,
    rejected: 0,
    failures: 0,
    owed: 0,
    pending: 0,
  });
  assert.deepEqual(state.background.mock.calls.at(-1), ["api"]);
  await state.status!.notify("session", "uri", new AbortController().signal);
  state.mcpStatus = 500;
  await assert.rejects(
    state.status!.notify("session", "uri", new AbortController().signal),
    /notification was rejected/,
  );
  state.loops!.onError(new Error("fixture"), "fixture-loop");
  await application.startBackground(0);
  await application.close();
  assert.equal(application.state, "closed");
  assert.deepEqual(state.closed.slice(0, 8), [
    "loops",
    "loops",
    "cron",
    "queues",
    "mcp",
    "chain",
    "alerter",
    "status",
  ]);
  await application.close();
  assert.equal(state.closed.filter((name) => name === "decoder").length, 1);
  await assert.rejects(application.startBackground(0), /not ready/);
});

test("the serving environment primes account rankings during construction with a loop for refresh", async () => {
  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  const started = new Promise<void>((resolve) => (entered = resolve));
  state.warmAccounts.mockImplementationOnce(async () => {
    entered();
    await pending;
  });
  const instance = createNativeEnvironment({
    ...options(),
    scheduledWork: false,
  });
  let ready = false;
  void instance.then(() => {
    ready = true;
  });
  await started;
  assert.equal(ready, false);
  assert.equal(state.warmAccounts.mock.calls.length, 1);
  release();
  const application = await instance;
  await state.loops!.warmAccounts!();
  assert.equal(state.warmAccounts.mock.calls.length, 2);
  await application.close();
});

test("a ranking warmup failure does not hold the native listener", async () => {
  const error = new Error("ranking store unavailable");
  state.warmAccounts.mockRejectedValueOnce(error);
  const onBackgroundError = vi.fn(() => {
    throw new Error("reporter unavailable");
  });
  const application = await createNativeEnvironment({
    ...options(),
    profile: "serving",
    onBackgroundError,
  });
  assert.equal(application.state, "ready");
  assert.deepEqual(onBackgroundError.mock.calls, [[error]]);
  await state.loops!.warmAccounts!();
  assert.equal(state.warmAccounts.mock.calls.length, 2);
  await application.close();
});

test("refuses mismatched identities, altered environments and missing delivery credentials", async () => {
  const tooSmall = options();
  tooSmall.postgres.maxConnections = 4;
  await assert.rejects(createNativeEnvironment(tooSmall), /at least five/);
  const mismatch = options();
  mismatch.semanticIndex.dimensions = 3;
  await assert.rejects(createNativeEnvironment(mismatch), /identities differ/);
  for (const change of ["extra", "value"] as const) {
    state.mutate = change;
    await assert.rejects(
      createNativeEnvironment(options()),
      /differs from its constructed/,
    );
  }
  state.mutate = "";
  state.channels = [{ channel: "telegram" }];
  await assert.rejects(
    createNativeEnvironment(options()),
    /TELEGRAM_BOT_TOKEN/,
  );
  state.channels = [{ channel: "unsupported" }];
  await assert.rejects(
    createNativeEnvironment(options()),
    /channel is unsupported/,
  );
  state.channels = [{ channel: "webhook" }, { channel: "discord" }];
  const application = await createNativeEnvironment(options());
  await application.close();
});

test("accepts configured stored delivery channels and refuses empty credentials", async () => {
  state.channels = [
    { channel: "telegram" },
    { channel: "email" },
    { channel: "webpush" },
  ];
  const configured = options();
  const settings = configured.settings as { api: Record<string, string> };
  for (const name of [
    "TELEGRAM_BOT_TOKEN",
    "RESEND_API_KEY",
    "RESEND_FROM_ADDRESS",
    "VAPID_PUBLIC_KEY",
    "VAPID_PRIVATE_KEY",
    "VAPID_SUBJECT",
  ])
    settings.api[name] = "fixture-delivery-value";
  const application = await createNativeEnvironment(configured);
  await application.close();
  settings.api.TELEGRAM_BOT_TOKEN = " ";
  await assert.rejects(
    createNativeEnvironment(configured),
    /TELEGRAM_BOT_TOKEN/,
  );
});

test("retains failed cleanup for retry rather than closing remaining adapters", async () => {
  const application = await createNativeEnvironment(options());
  state.failClose = "queues";
  await assert.rejects(application.close(), /fixture close rejected/);
  assert(!state.closed.includes("decoder"));
  await application.close();
  assert.equal(application.state, "closed");
  assert.equal(state.closed.filter((name) => name === "queues").length, 2);
  assert(state.closed.includes("decoder"));
});

test("the serving profile composes no producer surface and refuses them by name", async () => {
  const application = await createNativeEnvironment({
    ...options(),
    profile: "serving",
  });
  assert.equal(state.loops!.role, "serving");
  assert.equal(state.loops!.cron, undefined);
  assert.equal(state.loops!.queues, undefined);
  assert.equal(state.loops!.owners, undefined);
  // Serving still serves.
  assert.equal(
    await (
      await application.fetch(new Request("https://fixture.example"))
    ).text(),
    "main",
  );
  await assert.rejects(
    application.owners.api.scheduled(
      { cron: "fixture", scheduledTime: 0 },
      new AbortController().signal,
    ),
    /not composed in the serving process/,
  );
  await application.close();
});

test("the producer profile composes no actor or listener and refuses them by name", async () => {
  const application = await createNativeEnvironment({
    ...options(),
    profile: "producer",
  });
  assert.equal(state.loops!.role, "producer");
  assert.equal(state.loops!.mcp, undefined);
  assert.equal(state.loops!.chain, undefined);
  await assert.rejects(
    application.fetch(new Request("https://fixture.example")),
    /public HTTP listener is not composed in the producer process/,
  );
  await assert.rejects(
    application.chain.fetch(new Request("https://chain.internal/")),
    /not composed in the producer process/,
  );
  // The producer side's own owners remain callable.
  await application.owners.api.scheduled(
    { cron: "fixture", scheduledTime: 0 },
    new AbortController().signal,
  );
  await application.close();
});

test("every refusal surface rejects by name, and the chain guard narrows only a composed actor", async () => {
  const producer = await createNativeEnvironment({
    ...options(),
    profile: "producer",
  });
  assert.throws(
    () => requireComposedChain(producer.chain),
    /not composed in this process/,
  );
  await producer.close();
  const serving = await createNativeEnvironment({
    ...options(),
    profile: "serving",
  });
  assert.equal(requireComposedChain(serving.chain), serving.chain);
  await assert.rejects(
    serving.owners.api.queue({} as MessageBatch<unknown>),
    /queue owner is not composed in the serving process/,
  );
  await assert.rejects(
    serving.owners.api.fetch(new Request("https://fixture.example")),
    /owner fetch is not composed in the serving process/,
  );
  await assert.rejects(
    serving.owners.registry.scheduled(
      { cron: "fixture", scheduledTime: 0 },
      new AbortController().signal,
    ),
    /registry scheduled owner is not composed/,
  );
  await serving.close();
});

test("a trusted process that hands off its scheduled work keeps its writes and enqueues, and runs no cron or queue", async () => {
  const application = await createNativeEnvironment({
    ...options(),
    profile: "trusted",
    scheduledWork: false,
  });
  assert.equal(state.loops!.role, "serving");
  assert.equal(state.loops!.cron, undefined);
  assert.equal(state.loops!.queues, undefined);
  assert.equal(state.loops!.owners, undefined);
  // The serving-side loops stay: MCP alarms, the chain alarm, the RPC flush.
  assert.ok(state.loops!.mcp);
  assert.ok(state.loops!.rpc);
  // Requests are served, and a request may still enqueue for the producer.
  assert.equal(
    await (
      await application.fetch(new Request("https://fixture.example"))
    ).text(),
    "main",
  );
  for (const binding of ["PROBE_JOBS", "WEBHOOK_DELIVERIES", "SYNC_BATCHES"])
    assert.ok(binding in state.environments!.api!);
  await application.close();
});

test("a process that hands off its scheduled work bounds each caller's and its background's share of the pool", async () => {
  const shares = () =>
    Object.fromEntries(
      Object.entries(state.applicationOptions!.postgres).filter(([name]) =>
        ["maxPerCaller", "backgroundMaxConnections"].includes(name),
      ),
    );
  const serving = await createNativeEnvironment({
    ...options(),
    profile: "trusted",
    scheduledWork: false,
  });
  // The fixture's pool is 8: no caller past 5 (one validator detail's reads),
  // background past 2.
  assert.deepEqual(shares(), {
    maxPerCaller: 5,
    backgroundMaxConnections: 2,
  });
  await serving.close();
  // A process that runs its scheduled work keeps the whole pool for it.
  const trusted = await createNativeEnvironment({
    ...options(),
    profile: "trusted",
  });
  assert.deepEqual(shares(), {});
  await trusted.close();
  // The API's own pool, and an explicit value winning.
  assert.deepEqual(poolShares({ maxConnections: 32 }, false), {
    maxPerCaller: 16,
    backgroundMaxConnections: 8,
  });
  assert.deepEqual(
    poolShares(
      { maxConnections: 32, maxPerCaller: 20, backgroundMaxConnections: 4 },
      false,
    ),
    { maxPerCaller: 20, backgroundMaxConnections: 4 },
  );
  assert.deepEqual(poolShares({ maxConnections: 5 }, false), {
    maxPerCaller: 5,
    backgroundMaxConnections: 1,
  });
});

test("only a trusted process may hand off or take on its scheduled work", async () => {
  await assert.rejects(
    createNativeEnvironment({
      ...options(),
      profile: "serving",
      scheduledWork: true,
    }),
    /serving process cannot hand off or take on scheduled work/,
  );
  await assert.rejects(
    createNativeEnvironment({
      ...options(),
      profile: "producer",
      scheduledWork: false,
    }),
    /producer process cannot hand off or take on scheduled work/,
  );
  await assert.rejects(
    createNativeEnvironment({
      ...options(),
      scheduledWork: "no" as unknown as boolean,
    }),
    /scheduledWork must be a boolean/,
  );
  // The defaults agree with each profile.
  for (const [profile, role] of [
    ["serving", "serving"],
    ["producer", "producer"],
    ["trusted", "all"],
  ] as const) {
    const application = await createNativeEnvironment({
      ...options(),
      profile,
      scheduledWork: profile !== "serving",
    });
    assert.equal(state.loops!.role, role);
    await application.close();
  }
});

test("the explicit trusted profile is the default composition", async () => {
  const application = await createNativeEnvironment({
    ...options(),
    profile: "trusted",
  });
  assert.equal(state.loops!.role, "all");
  assert.ok(state.loops!.cron);
  assert.ok(state.loops!.owners);
  assert.ok(state.loops!.mcp);
  await application.close();
});

test("binds the identity plane only when its logins are configured, each on its own pool closed with the process", async () => {
  const plain = await createNativeEnvironment(options());
  for (const owner of ["api", "data", "registry"])
    assert.equal("IDENTITY_PLANE" in state.environments![owner]!, false);
  await plain.close();

  const pools: { connectionString: string; ended: boolean }[] = [];
  const poolFactory = ((config: { connectionString?: string }) => {
    const pool = {
      connectionString: String(config.connectionString),
      ended: false,
    };
    pools.push(pool);
    return {
      on() {},
      async end() {
        pool.ended = true;
      },
    };
  }) as unknown as Parameters<typeof createNativeEnvironment>[1];
  const login = (connectionString: string) => ({
    connectionString,
    maxConnections: 2,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 5000,
    onIdleError() {},
  });
  const application = await createNativeEnvironment(
    {
      ...options(),
      identity: {
        app: login("postgresql://identity-app"),
        issuer: login("postgresql://identity-issuer"),
      },
    },
    poolFactory,
  );
  const plane = state.environments!.data!.IDENTITY_PLANE as Record<
    string,
    unknown
  >;
  assert.equal(typeof plane.authenticateApiKey, "function");
  assert.equal(state.environments!.api!.IDENTITY_PLANE, plane);
  assert.deepEqual(pools.map((pool) => pool.connectionString).sort(), [
    "postgresql://identity-app",
    "postgresql://identity-issuer",
  ]);
  await application.close();
  assert.deepEqual(
    pools.map((pool) => pool.ended),
    [true, true],
  );
});
