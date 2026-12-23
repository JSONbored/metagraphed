import {
  createPgCronDispatcher,
  type NativeCronTelemetry,
  type createPgCronScheduler,
} from "./pg-cron.ts";
import {
  createPgQueueDispatcher,
  PG_QUEUE_CONCURRENCY,
  PG_QUEUE_NAMES,
  type createPgQueueTransport,
} from "./pg-queue.ts";
import type { createNativeMcpSessions } from "./native-mcp-sessions.ts";
import type { createNativeChainFirehose } from "./native-chain-firehose.ts";
import type { createPgRpcUsageStore } from "./pg-rpc-usage.ts";
import { RPC_USAGE_WATCHDOG_INTERVAL_MS } from "./rpc-usage-store.ts";
import type { createNativeAuthControls } from "./native-auth-controls.ts";
import { runAsPgBackground } from "./pg-caller.ts";
import { CACHE_SECONDS } from "./contract-constants.ts";
import {
  recordUsageEvent,
  type RecordUsageEventDeps,
  type TelemetryEnv,
} from "./usage-telemetry.ts";
import {
  evaluateNativeBackgroundTelemetry,
  nativeBackgroundTelemetryEnabled,
  type NativeBackgroundTelemetryEvaluation,
} from "./feature-flags.ts";

export interface NativeBackgroundCadence {
  cronPlan: number;
  cronRun: number;
  queues: number;
  mcpAlarms: number;
  chainAlarm: number;
  rpcFlush: number;
  rpcPrune: number;
  authPrune: number;
}
/** Which composition these loops belong to (infra#882 part 2). "all" is the
 * trusted single-process shape, unchanged. "serving" runs only the loops the
 * public composition owns (MCP/chain alarms, usage flush and its writer
 * watchdog, rate prune) and never binds the cron/queue/owner surfaces;
 * "producer" the complement. A role never silently skips a missing dependency
 * it DOES own -- binding still refuses by name. */
export type NativeBackgroundRole = "all" | "serving" | "producer";
/** Optional analytics wiring for per-turn success/failure/duration events
 * (#14205). A no-op unless `env` carries a PostHog token. */
export interface NativeBackgroundTelemetry {
  env?: TelemetryEnv | null;
  /** Injectable capture dependencies (tests). */
  deps?: RecordUsageEventDeps;
  /** Closed-set cron job label, forwarded to the cron dispatcher. */
  cronLabel?: NativeCronTelemetry["label"];
}
export interface NativeBackgroundOptions {
  role?: NativeBackgroundRole;
  warmAccounts?: () => Promise<void>;
  cron?: Pick<
    Awaited<ReturnType<typeof createPgCronScheduler>>,
    "register" | "plan" | "run"
  >;
  queues?: Pick<Awaited<ReturnType<typeof createPgQueueTransport>>, "run">;
  owners?: Parameters<typeof createPgCronDispatcher>[1] &
    Parameters<typeof createPgQueueDispatcher>[1];
  mcp?: Pick<
    Awaited<ReturnType<typeof createNativeMcpSessions>>,
    "runDueAlarms"
  >;
  chain?: Pick<
    Awaited<ReturnType<typeof createNativeChainFirehose>>,
    "runDueAlarm"
  >;
  /** The account-event alerts (src/alert-events.ts), in the process that owns
   * the alerter. A loop of their own: they read and send for longer than the
   * chain alarm may wait, and need an invocation that lasts as long. Stopping
   * the loops ends a sweep after the deliveries it has begun, which leaves the
   * rest of the process its share of the time it has to stop. */
  alerts?: { sweepAccountEvents(): Promise<unknown>; endSweep(): void };
  /** `watch` judges the writer whose counters this process holds -- the
   * serving side's, since that is the process the proxy records into. */
  rpc: Pick<ReturnType<typeof createPgRpcUsageStore>, "flush" | "prune"> & {
    watch(): Promise<unknown>;
  };
  auth?: Pick<ReturnType<typeof createNativeAuthControls>, "pruneExpiredRates">;
  cadence: NativeBackgroundCadence;
  cronRunners: number;
  mcpAlarmBatch: number;
  authPruneBatch: number;
  stopTimeoutMillis: number;
  onError(error: unknown, loop: string): void;
  telemetry?: NativeBackgroundTelemetry;
}

/** Route prefix the loops' per-turn events report under (#14205). Loop names
 * are the closed set constructed below, so the route vocabulary is bounded
 * by construction. */
export const NATIVE_LOOP_ROUTE_PREFIX = "native-loop:";

/**
 * How long one telemetry-flag verdict is reused per process (#14205).
 *
 * /flags calls are billable usage, so the switch is NEVER evaluated per
 * event, per request, or per cron run: the first admitted turn of a window
 * evaluates it once (single-flight), and every event in that window reuses
 * the snapshot. Worst case is one evaluation per process per window --
 * bounded, and a no-op entirely when no PostHog token is configured.
 */
export const TELEMETRY_FLAG_MEMO_MS = 300_000;
/** Claims are a minute apart whatever this is (workers/alerter-hub.ts); the
 * turns between send what is left and what was refused. */
export const ACCOUNT_EVENT_LOOP_INTERVAL_MS = 10_000;
type TelemetryFlagsAccessor =
  () => Promise<NativeBackgroundTelemetryEvaluation>;
type ResolvedFlagsAccessor = () => Promise<Record<string, boolean>>;
interface Loop {
  name: string;
  interval: number;
  run(): Promise<unknown>;
  timer?: ReturnType<typeof setTimeout>;
}

function bounded(value: number, min: number, max: number, name: string) {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError(`Invalid native background ${name}`);
}
function method<T extends object, K extends keyof T>(
  object: T | undefined,
  key: K,
): T[K] {
  const value = object?.[key];
  if (typeof value !== "function")
    throw new TypeError(`Native background ${String(key)} is required`);
  return value.bind(object) as T[K];
}

/** Explicit loop owner. Construction performs no registration, work or timers.
 * Stop recurring admission before draining requests; close adapters afterward. */
export function createNativeBackgroundLoops(options: NativeBackgroundOptions) {
  const role = options.role ?? "all";
  if (!["all", "serving", "producer"].includes(role))
    throw new TypeError("Invalid native background role");
  const producerSide = role !== "serving";
  const servingSide = role !== "producer";
  const cadence = { ...options.cadence };
  for (const name of [
    "cronPlan",
    "cronRun",
    "queues",
    "mcpAlarms",
    "chainAlarm",
    "rpcFlush",
    "rpcPrune",
    "authPrune",
  ] as const)
    bounded(cadence[name], 10, 3600000, name);
  bounded(options.cronRunners, 1, 100, "cron runners");
  bounded(options.mcpAlarmBatch, 1, 100, "MCP alarm batch");
  bounded(options.authPruneBatch, 1, 10000, "auth prune batch");
  bounded(options.stopTimeoutMillis, 1, 3600000, "stop timeout");
  if (typeof options.onError !== "function")
    throw new TypeError("Native background error reporter is required");
  const report = options.onError;
  const telemetry = options.telemetry;
  const stopTimeout = options.stopTimeoutMillis;
  // The telemetry rollout flag's coarse memo (#14205): one evaluation per
  // window per process, single-flight so concurrent turns share one read.
  // Evaluation failure cannot flip the gate -- the snapshot fails to the
  // declared default (ON), so the status quo holds until PostHog answers.
  // Undefined when there is no telemetry wiring at all.
  let telemetryEvaluation: NativeBackgroundTelemetryEvaluation | undefined;
  let telemetryEvaluationAt = Number.NEGATIVE_INFINITY;
  let telemetryRefreshing:
    Promise<NativeBackgroundTelemetryEvaluation> | undefined;
  // The memoized EVALUATION accessor: the one read every telemetry consumer
  // shares -- the loops' turn gate, the cron dispatcher's run gate, and the
  // $feature/* attachment on every emitted event -- so a window of events
  // costs at most one evaluation, never one per event or per consumer.
  const telemetryFlags: TelemetryFlagsAccessor | undefined = telemetry
    ? async () => {
        const now = Date.now();
        if (
          telemetryEvaluation !== undefined &&
          now - telemetryEvaluationAt < TELEMETRY_FLAG_MEMO_MS
        ) {
          return telemetryEvaluation;
        }
        telemetryRefreshing ??= evaluateNativeBackgroundTelemetry(
          telemetry.env,
          telemetry.deps ?? {},
        )
          .then(
            (evaluation) => {
              telemetryEvaluation = evaluation;
              telemetryEvaluationAt = Date.now();
              return evaluation;
            },
            () => {
              // An evaluation that somehow threw must neither wedge the
              // single-flight slot nor flip the gate: the declared default
              // (ON) holds via the empty snapshot, memoized for this window
              // so a failing PostHog is asked at most once per window rather
              // than once per turn -- and the empty resolved map attaches
              // nothing.
              const fallback: NativeBackgroundTelemetryEvaluation = {
                snapshot: {},
                resolved: {},
              };
              telemetryEvaluation = fallback;
              telemetryEvaluationAt = Date.now();
              return fallback;
            },
            // The slot is per-evaluation, not per-process: once a read
            // settles (either way), the next expired memo window evaluates
            // again.
          )
          .finally(() => {
            telemetryRefreshing = undefined;
          });
        return telemetryRefreshing;
      }
    : undefined;
  const telemetryAdmitted: (() => Promise<boolean>) | undefined = telemetryFlags
    ? async () =>
        nativeBackgroundTelemetryEnabled((await telemetryFlags()).snapshot)
    : undefined;
  // The resolved-only snapshot handed to recorders for $feature/* attachment:
  // a degraded evaluation still admits its events through the gate above, but
  // stamps no flag state it never confirmed.
  const telemetryResolved: ResolvedFlagsAccessor | undefined = telemetryFlags
    ? async () => (await telemetryFlags()).resolved
    : undefined;
  const loops: Loop[] = [];
  let register: ((boundary: number) => Promise<unknown>) | undefined;
  if (producerSide) {
    register = method(options.cron, "register");
    const plan = method(options.cron, "plan");
    const cron = createPgCronDispatcher(
      { run: method(options.cron, "run") },
      {
        api: { scheduled: method(options.owners?.api, "scheduled") },
        data: { scheduled: method(options.owners?.data, "scheduled") },
        registry: { scheduled: method(options.owners?.registry, "scheduled") },
      },
      undefined,
      telemetryAdmitted && telemetryResolved
        ? {
            env: telemetry?.env,
            deps: telemetry?.deps,
            label: telemetry?.cronLabel,
            admitted: telemetryAdmitted,
            snapshot: telemetryResolved,
          }
        : undefined,
    );
    const queue = createPgQueueDispatcher(
      { run: method(options.queues, "run") },
      {
        api: { queue: method(options.owners?.api, "queue") },
        data: { queue: method(options.owners?.data, "queue") },
      },
    );
    loops.push(
      { name: "cron-plan", interval: cadence.cronPlan, run: plan },
      ...Array.from({ length: options.cronRunners }, (_, index) => ({
        name: `cron-run:${index}`,
        interval: cadence.cronRun,
        run: cron,
      })),
      ...PG_QUEUE_NAMES.flatMap((name) =>
        Array.from({ length: PG_QUEUE_CONCURRENCY[name] }, (_, index) => ({
          name: `queue:${name}:${index}`,
          interval: cadence.queues,
          run: () => queue.run(name),
        })),
      ),
      {
        name: "rpc-prune",
        interval: cadence.rpcPrune,
        run: method(options.rpc, "prune"),
      },
    );
  }
  if (servingSide) {
    const alarms = method(options.mcp, "runDueAlarms");
    const mcpBatch = options.mcpAlarmBatch;
    const pruneRates = method(options.auth, "pruneExpiredRates");
    const authBatch = options.authPruneBatch;
    loops.push(
      {
        name: "mcp-alarms",
        interval: cadence.mcpAlarms,
        run: () => alarms(mcpBatch),
      },
      {
        name: "chain-alarm",
        interval: cadence.chainAlarm,
        run: method(options.chain, "runDueAlarm"),
      },
      {
        name: "rpc-flush",
        interval: cadence.rpcFlush,
        run: method(options.rpc, "flush"),
      },
      {
        name: "rpc-watchdog",
        interval: RPC_USAGE_WATCHDOG_INTERVAL_MS,
        run: method(options.rpc, "watch"),
      },
      {
        name: "auth-prune",
        interval: cadence.authPrune,
        run: () => pruneRates(authBatch),
      },
    );
  }
  if (servingSide && options.alerts) {
    loops.push({
      name: "account-event-alerts",
      interval: ACCOUNT_EVENT_LOOP_INTERVAL_MS,
      run: method(options.alerts, "sweepAccountEvents"),
    });
  }
  if (servingSide && options.warmAccounts) {
    loops.push({
      name: "warm-accounts",
      interval: (CACHE_SECONDS.short * 1000) / 3,
      run: options.warmAccounts,
    });
  }
  let state: "ready" | "starting" | "running" | "stopping" | "stopped" =
    "ready";
  let startBoundary: number | undefined;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let draining: Promise<void> | undefined;
  let completed = 0,
    failed = 0;
  const active = new Set<Promise<unknown>>();
  // One bounded usage event per loop turn (#14205): the loop name as route,
  // the turn's settle as ok, its wall-clock duration, and the memoized
  // RESOLVED feature-flag snapshot attached as $feature/<key> properties so a
  // rollout can be broken down by the flag state the turn ran under. A
  // degraded evaluation still admits the event through the default-enabled
  // gate, but its resolved map is empty so nothing unconfirmed is attached.
  // Failures are never sampled and successes ride the deployment's usage
  // sample rate, the same posture every other usage event already takes.
  // Gated by the telemetry rollout flag's memoized verdict -- never evaluated
  // per turn: one memo read serves both the gate and the attachment, and the
  // evaluation's own $feature_flag_called report posts straight to the
  // capture endpoint rather than through this path, so telemetry cannot
  // recurse.
  const recordTurn = (name: string, ok: boolean, startedAt: number) => {
    if (!telemetryFlags) return;
    void (async () => {
      const evaluation = await telemetryFlags();
      if (!nativeBackgroundTelemetryEnabled(evaluation.snapshot)) return;
      await recordUsageEvent(
        telemetry!.env,
        {
          route: `${NATIVE_LOOP_ROUTE_PREFIX}${name}`,
          ok,
          durationMs: Math.max(0, Date.now() - startedAt),
          ...(ok ? {} : { errorCode: "loop-failed" }),
          featureFlags: evaluation.resolved,
        },
        telemetry!.deps ?? {},
      );
    })().catch(() => {
      /* Telemetry must never surface into the loop path. */
    });
  };
  const track = (name: string, run: () => Promise<unknown>) => {
    // Each turn is background work named by its loop, so the pool keeps it
    // to the background budget and a refusal names the loop that held it.
    const startedAt = Date.now();
    const task = Promise.resolve().then(() =>
      runAsPgBackground(`loop ${name}`, run),
    );
    active.add(task);
    void task
      .then(
        () => {
          completed++;
          recordTurn(name, true, startedAt);
        },
        (error) => {
          failed++;
          recordTurn(name, false, startedAt);
          try {
            report(error, name);
          } catch {
            /* Reporting cannot discard work. */
          }
        },
      )
      .finally(() => active.delete(task));
    return task;
  };
  const turn = (loop: Loop): Promise<void> | undefined => {
    if (state !== "running") return;
    loop.timer = undefined;
    const finished = () => {
      if (state === "running") {
        loop.timer = setTimeout(() => void turn(loop), loop.interval);
        loop.timer.unref();
      }
    };
    return track(loop.name, loop.run).then(finished, finished);
  };
  return Object.freeze({
    get state() {
      return state;
    },
    stats() {
      return { active: active.size, completed, failed, loops: loops.length };
    },
    start(boundary: number): Promise<void> {
      bounded(boundary, 0, Number.MAX_SAFE_INTEGER, "start boundary");
      if (
        (state === "starting" || state === "running") &&
        boundary === startBoundary
      )
        return starting!;
      if (state !== "ready")
        return Promise.reject(
          new Error("Native background loops cannot start"),
        );
      state = "starting";
      startBoundary = boundary;
      // The serving composition registers no cron: registration is the
      // producer side's one start-time write.
      starting = track("cron-register", () =>
        register ? register(boundary) : Promise.resolve(),
      ).then(
        () => {
          if (state !== "starting") return;
          state = "running";
          // Planning, cron and queues can occupy every connection on startup.
          // Let one turn release its slot before the first hourly cleanup.
          // Failed turns also settle, and turn checks for intervening shutdown.
          const prune = loops.find((loop) => loop.name === "rpc-prune");
          const firstTurns = loops.filter((loop) => loop !== prune).map(turn);
          if (prune) void Promise.race(firstTurns).then(() => turn(prune));
        },
        (error) => {
          if (state === "starting") state = "stopped";
          throw error;
        },
      );
      return starting;
    },
    stop(): Promise<void> {
      if (stopping) return stopping;
      if (state === "stopped") return Promise.resolve();
      state = "stopping";
      for (const loop of loops) {
        clearTimeout(loop.timer);
        loop.timer = undefined;
      }
      if (servingSide) options.alerts?.endSweep();
      draining ??= (async () => {
        while (active.size) await Promise.allSettled([...active]);
        state = "stopped";
      })();
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "Native background stop deadline exceeded; unfinished work remains",
              ),
            ),
          stopTimeout,
        );
      });
      stopping = Promise.race([draining, deadline]).finally(() =>
        clearTimeout(timer),
      );
      void stopping.catch(() => {
        stopping = undefined;
      });
      return stopping;
    },
  });
}
