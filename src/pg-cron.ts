import { randomUUID } from "node:crypto";
import { NativeScheduledBackgroundError } from "./native-api-process.ts";
import { parseNativeCron } from "./native-cron.ts";
import { createNativeWorkGroup } from "./native-work-group.ts";
import type { PgTransaction } from "./pg-pool.ts";
import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import { boundLockWaits } from "./pg-lock-bounds.ts";
import {
  recordUsageEvent,
  type RecordUsageEventDeps,
  type TelemetryEnv,
} from "./usage-telemetry.ts";

export type NativeCronOwner = "api" | "data" | "registry";
export interface NativeCronDefinition {
  owner: NativeCronOwner;
  cron: string;
}
export interface NativeCronLimits {
  maxConcurrent: number;
  leaseMilliseconds: number;
  executionTimeoutMillis: number;
  drainTimeoutMillis: number;
  maxAttempts: number;
  historyLimit: number;
}
export interface NativeCronEvent {
  cron: string;
  scheduledTime: number;
}
export type NativeCronOutcome =
  "succeeded" | "declined" | "handler-failed" | "background-failed" | "aborted";
export type NativeCronRunResult =
  | { status: "empty" | "capacity" }
  | (NativeCronDefinition & {
      status: "lease-exhausted";
      scheduledTime: number;
    })
  | (NativeCronDefinition & {
      status: "completed" | "stale";
      scheduledTime: number;
      outcome: NativeCronOutcome;
      /** Wall-clock ms the handler itself ran, measured around its
       * invocation -- the duration the run's analytics event reports. */
      durationMs: number;
      result: unknown;
      error?: unknown;
    });
interface ScheduleRow extends NativeCronDefinition {
  start_at_ms: string | number;
  cursor_ms: string | number;
  pending_at_ms: string | number | null;
}
interface ClaimRow extends ScheduleRow {
  active_at_ms: string | number | null;
  attempts: number | null;
}
/** The scheduler's only clock: the database's, read in each transaction, so
 * every peer plans the same minute. Exported for tests that pin it. */
export const PG_CRON_CLOCK_SQL =
  "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now";
const key = ({ owner, cron }: NativeCronDefinition) => `${owner}:${cron}`;
const clock = async (tx: PgTransaction) =>
  Number((await tx.first<{ now: string | number }>(PG_CRON_CLOCK_SQL))!.now);
const isBoolean = (value: unknown): value is boolean =>
  typeof value === "boolean";
function resultFlags(result: unknown) {
  const object =
    result !== null && typeof result === "object"
      ? (result as Record<string, unknown>)
      : {};
  return {
    ok: isBoolean(object.ok) ? object.ok : null,
    skipped: isBoolean(object.skipped) ? object.skipped : null,
  };
}

/** Explicit durable cron custody; no registration, timer, loop or process activation. */
export async function createPgCronScheduler(
  runtime: Pick<PgStoreRuntime, "transaction">,
  requestedDefinitions: readonly NativeCronDefinition[],
  requestedLimits: NativeCronLimits,
) {
  const definitions = requestedDefinitions.map((definition) => ({
    ...definition,
  }));
  const limits = { ...requestedLimits };
  for (const [name, value, max] of [
    ["maxConcurrent", limits.maxConcurrent, 100],
    ["leaseMilliseconds", limits.leaseMilliseconds, 3600000],
    ["executionTimeoutMillis", limits.executionTimeoutMillis, 3600000],
    ["drainTimeoutMillis", limits.drainTimeoutMillis, 3600000],
    ["maxAttempts", limits.maxAttempts, 100],
    ["historyLimit", limits.historyLimit, 10000],
  ] as const)
    if (!Number.isSafeInteger(value) || value < 1 || value > max)
      throw new RangeError(`Invalid cron ${name}`);
  if (limits.executionTimeoutMillis >= limits.leaseMilliseconds)
    throw new RangeError("Cron execution deadline must precede lease expiry");
  if (definitions.length < 1 || definitions.length > 100)
    throw new RangeError(
      "Native cron inventory must contain 1 to 100 definitions",
    );
  const inventory = new Map<string, ReturnType<typeof parseNativeCron>>();
  for (const definition of definitions) {
    if (
      !["api", "data", "registry"].includes(definition.owner) ||
      inventory.has(key(definition))
    )
      throw new Error(
        "Native cron inventory has an invalid owner or duplicate",
      );
    inventory.set(key(definition), parseNativeCron(definition.cron));
  }
  const policyValues = [
    limits.maxConcurrent,
    limits.leaseMilliseconds,
    limits.executionTimeoutMillis,
    limits.maxAttempts,
    limits.historyLimit,
  ];
  const checkPolicy = async (tx: PgTransaction) => {
    const policy = await tx.first<{
      max_concurrent: number;
      lease_ms: number;
      execution_ms: number;
      max_attempts: number;
      history_limit: number;
    }>("SELECT * FROM jobs.cron_policy WHERE singleton");
    if (
      !policy ||
      JSON.stringify([
        policy.max_concurrent,
        policy.lease_ms,
        policy.execution_ms,
        policy.max_attempts,
        policy.history_limit,
      ]) !== JSON.stringify(policyValues)
    )
      throw new Error("Native cron policy differs");
  };
  // The policy is read, never locked: it is written once and compared, and
  // locking it FOR UPDATE made every cron transaction -- a claim, a plan, a
  // run's completion -- wait behind whichever was slowest (2026-12-01). A
  // claim, a plan and a registration take turns on the schedule rows they
  // lock; a completion touches its own run only. Every lock wait is bounded
  // (src/pg-lock-bounds.ts), so a waiter frees its pool slot in seconds.
  const transact = <T>(operation: (tx: PgTransaction) => Promise<T>) =>
    runtime.transaction(
      async (tx) => {
        await boundLockWaits(tx);
        await checkPolicy(tx);
        return operation(tx);
      },
      { isolation: "read committed" },
    );
  await runtime.transaction(
    async (tx) => {
      await tx.run(
        "INSERT INTO jobs.cron_policy(singleton,max_concurrent,lease_ms,execution_ms,max_attempts,history_limit) VALUES(true,?,?,?,?,?) ON CONFLICT(singleton) DO NOTHING",
        policyValues,
      );
      await checkPolicy(tx);
    },
    { isolation: "read committed" },
  );
  const work = createNativeWorkGroup({
    name: "Native cron",
    executionTimeoutMillis: limits.executionTimeoutMillis,
    drainTimeoutMillis: limits.drainTimeoutMillis,
  });
  const schedules = async (tx: PgTransaction) => {
    const rows = await tx.query<ScheduleRow>(
      "SELECT * FROM jobs.cron_schedules ORDER BY owner,cron FOR UPDATE",
    );
    if (
      rows.length &&
      (rows.length !== inventory.size ||
        rows.some((row) => !inventory.has(key(row))))
    )
      throw new Error("Native cron registered inventory differs");
    return rows;
  };
  const prune = async (tx: PgTransaction, row: NativeCronDefinition) => {
    await tx.run(
      `DELETE FROM jobs.cron_runs WHERE (owner,cron,scheduled_at_ms) IN (
      SELECT owner,cron,scheduled_at_ms FROM jobs.cron_runs WHERE owner=? AND cron=? AND state<>'running'
      ORDER BY scheduled_at_ms DESC OFFSET ?)`,
      [row.owner, row.cron, limits.historyLimit],
    );
    await tx.run(
      `DELETE FROM jobs.cron_skips WHERE (owner,cron,through_ms) IN (
      SELECT owner,cron,through_ms FROM jobs.cron_skips WHERE owner=? AND cron=? ORDER BY through_ms DESC OFFSET ?)`,
      [row.owner, row.cron, limits.historyLimit],
    );
  };
  const claim = () =>
    transact(async (tx) => {
      await schedules(tx);
      const now = await clock(tx);
      const active = await tx.first<{ count: string | number }>(
        "SELECT COUNT(*) AS count FROM jobs.cron_runs WHERE state='running' AND lease_until_ms>?",
        [now],
      );
      if (Number(active!.count) >= limits.maxConcurrent)
        return { status: "capacity" as const };
      const row = await tx.first<ClaimRow>(
        `SELECT s.*,r.scheduled_at_ms AS active_at_ms,r.attempts
      FROM jobs.cron_schedules s LEFT JOIN jobs.cron_runs r ON r.owner=s.owner AND r.cron=s.cron AND r.state='running'
      WHERE (r.lease_until_ms<=?) OR (r.owner IS NULL AND s.pending_at_ms<=?)
      ORDER BY COALESCE(r.scheduled_at_ms,s.pending_at_ms),s.owner,s.cron LIMIT 1`,
        [now, now],
      );
      if (!row) return { status: "empty" as const };
      if (row.active_at_ms !== null && row.attempts! >= limits.maxAttempts) {
        await tx.run(
          "UPDATE jobs.cron_runs SET state='lease-exhausted',finished_at_ms=? WHERE owner=? AND cron=? AND scheduled_at_ms=?",
          [now, row.owner, row.cron, row.active_at_ms],
        );
        await prune(tx, row);
        return {
          status: "lease-exhausted" as const,
          owner: row.owner,
          cron: row.cron,
          scheduledTime: Number(row.active_at_ms),
        };
      }
      const scheduledTime = Number(row.active_at_ms ?? row.pending_at_ms);
      const token = randomUUID();
      if (row.active_at_ms === null) {
        await tx.run(
          "INSERT INTO jobs.cron_runs(owner,cron,scheduled_at_ms,token,attempts,started_at_ms,lease_until_ms,state) VALUES(?,?,?,?,1,?,?,'running')",
          [
            row.owner,
            row.cron,
            scheduledTime,
            token,
            now,
            now + limits.leaseMilliseconds,
          ],
        );
        await tx.run(
          "UPDATE jobs.cron_schedules SET pending_at_ms=NULL WHERE owner=? AND cron=?",
          [row.owner, row.cron],
        );
      } else {
        await tx.run(
          "UPDATE jobs.cron_runs SET token=?,attempts=attempts+1,started_at_ms=?,lease_until_ms=? WHERE owner=? AND cron=? AND scheduled_at_ms=?",
          [
            token,
            now,
            now + limits.leaseMilliseconds,
            row.owner,
            row.cron,
            scheduledTime,
          ],
        );
      }
      return {
        status: "claimed" as const,
        owner: row.owner,
        cron: row.cron,
        scheduledTime,
        token,
      };
    });
  return {
    get state() {
      return work.state;
    },
    register(startAtMs: number): Promise<void> {
      if (!Number.isSafeInteger(startAtMs) || startAtMs < 0)
        return Promise.reject(
          new RangeError(
            "Native cron start boundary must be a nonnegative safe timestamp",
          ),
        );
      return work.track(() =>
        transact(async (tx) => {
          // A schedule this inventory no longer names is retired here, at the
          // one start-time write, with the run and skip history that
          // references it. Every other read still refuses a stored inventory
          // that differs, so a process built for the retired schedule stops
          // planning instead of running it again.
          for (const row of await tx.query<NativeCronDefinition>(
            "SELECT owner,cron FROM jobs.cron_schedules ORDER BY owner,cron FOR UPDATE",
          ))
            if (!inventory.has(key(row)))
              for (const table of ["cron_skips", "cron_runs", "cron_schedules"])
                await tx.run(
                  `DELETE FROM jobs.${table} WHERE owner=? AND cron=?`,
                  [row.owner, row.cron],
                );
          for (const definition of definitions)
            await tx.run(
              "INSERT INTO jobs.cron_schedules(owner,cron,start_at_ms,cursor_ms) VALUES(?,?,?,?) ON CONFLICT(owner,cron) DO NOTHING",
              [definition.owner, definition.cron, startAtMs, startAtMs - 1],
            );
          const rows = await schedules(tx);
          if (rows.some((row) => Number(row.start_at_ms) !== startAtMs))
            throw new Error("Native cron start boundary differs");
        }),
      );
    },
    plan() {
      return work.track(() =>
        transact(async (tx) => {
          const now = await clock(tx);
          const planned: (NativeCronDefinition & {
            scheduledTime: number;
            skipped: number;
          })[] = [];
          for (const row of await schedules(tx)) {
            const cursor = Number(row.cursor_ms);
            if (cursor >= now) continue;
            const due = inventory.get(key(row))!.window(cursor, now);
            if (!due.count) {
              await tx.run(
                "UPDATE jobs.cron_schedules SET cursor_ms=? WHERE owner=? AND cron=?",
                [now, row.owner, row.cron],
              );
              continue;
            }
            const skipped = due.count - 1 + Number(row.pending_at_ms !== null);
            if (skipped)
              await tx.run(
                "INSERT INTO jobs.cron_skips(owner,cron,through_ms,first_at_ms,last_at_ms,slot_count) VALUES(?,?,?,?,?,?)",
                [
                  row.owner,
                  row.cron,
                  now,
                  row.pending_at_ms ?? due.first,
                  due.previous ?? row.pending_at_ms,
                  skipped,
                ],
              );
            await tx.run(
              "UPDATE jobs.cron_schedules SET cursor_ms=?,pending_at_ms=?,skipped_count=skipped_count+? WHERE owner=? AND cron=?",
              [now, due.last, skipped, row.owner, row.cron],
            );
            await prune(tx, row);
            planned.push({
              owner: row.owner,
              cron: row.cron,
              scheduledTime: due.last!,
              skipped,
            });
          }
          return { throughMs: now, planned };
        }),
      );
    },
    run(
      consume: (
        owner: NativeCronOwner,
        event: NativeCronEvent,
        signal: AbortSignal,
      ) => Promise<unknown>,
    ): Promise<NativeCronRunResult> {
      return work.run<NativeCronRunResult>(
        "cron",
        limits.maxConcurrent,
        () => ({ status: "capacity" }),
        async (scope) => {
          const claimed = await claim();
          if (claimed.status !== "claimed") return claimed;
          let result: unknown;
          let error: unknown;
          let aborted = false;
          let outcome: NativeCronOutcome;
          const startedAt = Date.now();
          try {
            result = await scope.invoke(
              (signal) =>
                consume(
                  claimed.owner,
                  { cron: claimed.cron, scheduledTime: claimed.scheduledTime },
                  signal,
                ),
              () => {
                aborted = true;
              },
            );
            outcome =
              resultFlags(result).ok === false ||
              resultFlags(result).skipped === true
                ? "declined"
                : "succeeded";
          } catch (failure) {
            error = failure;
            if (failure instanceof NativeScheduledBackgroundError)
              result = failure.result;
            outcome = aborted
              ? "aborted"
              : failure instanceof NativeScheduledBackgroundError
                ? "background-failed"
                : "handler-failed";
          }
          // Measured around the handler alone: the settle transaction's own
          // latency is scheduler bookkeeping, not the job's runtime.
          const durationMs = Math.max(0, Date.now() - startedAt);
          const flags = resultFlags(result);
          const settled = await transact(async (tx) => {
            const now = await clock(tx);
            const updated = await tx.run(
              "UPDATE jobs.cron_runs SET state=?,finished_at_ms=?,result_ok=?,result_skipped=? WHERE owner=? AND cron=? AND scheduled_at_ms=? AND token=? AND state='running' AND lease_until_ms>?",
              [
                outcome,
                now,
                flags.ok,
                flags.skipped,
                claimed.owner,
                claimed.cron,
                claimed.scheduledTime,
                claimed.token,
                now,
              ],
            );
            await prune(tx, claimed);
            return updated.changes === 1;
          });
          return {
            status: settled ? "completed" : "stale",
            owner: claimed.owner,
            cron: claimed.cron,
            scheduledTime: claimed.scheduledTime,
            outcome,
            durationMs,
            result,
            error,
          };
        },
      );
    },
    close: work.close,
  };
}

/** Route through each already-composed process; never open or close its pool. */
export function createPgCronDispatcher(
  scheduler: Pick<Awaited<ReturnType<typeof createPgCronScheduler>>, "run">,
  processes: Record<
    NativeCronOwner,
    {
      scheduled(event: NativeCronEvent, signal?: AbortSignal): Promise<unknown>;
    }
  >,
  report: (note: NativeCronOutcomeNote) => void = (note) =>
    console.warn(JSON.stringify(note)),
  telemetry?: NativeCronTelemetry | null,
) {
  return async () => {
    const run = await scheduler.run((owner, event, signal) =>
      processes[owner].scheduled(event, signal),
    );
    const note = nativeCronOutcomeNote(run);
    if (note) report(note);
    await recordNativeCronRunEvent(run, telemetry);
    return run;
  };
}

/** A memoized feature-flag snapshot as the telemetry wiring hands it over. */
type FeatureFlagSnapshot = Record<string, boolean> | null | undefined;

/** Optional analytics wiring for the dispatcher's per-run usage events. */
export interface NativeCronTelemetry {
  /** The telemetry environment (a no-op unless it carries a PostHog token). */
  env?: TelemetryEnv | null;
  /** Injectable capture dependencies (tests). */
  deps?: RecordUsageEventDeps;
  /** Closed-set job label for a definition (defaults to its owner). */
  label?: (definition: NativeCronDefinition) => string;
  /** Whether analytics may emit now -- the telemetry rollout flag's verdict,
   * resolved by the caller's coarse memo (never evaluated per run). */
  admitted?: () => boolean | Promise<boolean>;
  /** The caller's memoized RESOLVED feature-flag snapshot, attached to each
   * run event in the $feature/<key> + $active_feature_flags convention
   * (#14205) -- only flags whose verdict actually resolved; degraded flags
   * are omitted. Resolved through the same coarse memo as `admitted`, never
   * evaluated per run. Absent, or resolving nullish, attaches nothing; a
   * throwing accessor costs the attachment, never the event. */
  snapshot?: () => FeatureFlagSnapshot | Promise<FeatureFlagSnapshot>;
}

/** The snapshot attachment for one run event, resolved defensively: the
 * attachment decorates the event, so a misbehaving accessor must never take
 * the event itself down with it. */
async function telemetryFeatureFlags(
  telemetry: NativeCronTelemetry,
): Promise<Record<string, boolean> | undefined> {
  try {
    return (await telemetry.snapshot?.()) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Route prefix the native scheduler's own run events report under -- the
 * scheduler's perspective, deliberately distinct from the `cron:<lane>`
 * events a Worker's scheduled handler records for the same tick. */
export const NATIVE_CRON_RUN_ROUTE_PREFIX = "native-cron:";

/**
 * Record exactly one bounded usage event for a scheduler run that did work
 * (#14205): the job label as route, the outcome as ok/errorCode, and the
 * measured handler duration. Turns that did no work (`empty`, `capacity`)
 * emit nothing. The scheduler's outcome vocabulary is a closed set
 * (NativeCronOutcome plus `stale`/`lease-exhausted`), so the error_code
 * dimension stays bounded by construction.
 *
 * `stale` overrides the outcome: the handler may have succeeded, but the
 * settle lost the lease race, so the run was not durably recorded and will
 * be claimed again -- that is the fact an operator needs to see, and it is
 * not a success.
 */
async function recordNativeCronRunEvent(
  run: NativeCronRunResult,
  telemetry: NativeCronTelemetry | null | undefined,
): Promise<void> {
  if (!telemetry) return;
  try {
    // The rollout flag's verdict, read from the caller's memo -- never
    // evaluated per run (see feature-flags.ts's volume contract).
    if (telemetry.admitted && !(await telemetry.admitted())) return;
    // One more read of the SAME memo for the $feature/* attachment -- a memo
    // hit, not a second evaluation, so a run still costs no flag evaluation
    // of its own.
    const featureFlags = await telemetryFeatureFlags(telemetry);
    if (run.status === "completed" || run.status === "stale") {
      const label = telemetry.label?.(run) ?? run.owner;
      const ok = run.status === "completed" && run.outcome === "succeeded";
      await recordUsageEvent(
        telemetry.env,
        {
          route: `${NATIVE_CRON_RUN_ROUTE_PREFIX}${label}`,
          ok,
          durationMs: run.durationMs,
          ...(ok
            ? {}
            : {
                errorCode: run.status === "stale" ? "stale" : run.outcome,
              }),
          featureFlags,
        },
        telemetry.deps ?? {},
      );
      return;
    }
    if (run.status === "lease-exhausted") {
      const label = telemetry.label?.(run) ?? run.owner;
      await recordUsageEvent(
        telemetry.env,
        {
          route: `${NATIVE_CRON_RUN_ROUTE_PREFIX}${label}`,
          ok: false,
          // No handler ran for this outcome; a fabricated duration would
          // pollute the latency percentiles the completed runs feed.
          durationMs: 0,
          errorCode: "lease-exhausted",
          featureFlags,
        },
        telemetry.deps ?? {},
      );
    }
  } catch {
    // Telemetry must never surface into the scheduling path.
  }
}

/** What a run that did not succeed leaves for an operator to read.
 *
 * `jobs.cron_runs` keeps a run's state and its two flags, deliberately nothing
 * else of the result: a handler's return value is arbitrary and may hold a
 * credential. That left a declined run with no stated cause anywhere -- a lane
 * could decline every tick for days and the only evidence was a count. This is
 * the narrow thing that is safe to say: the handler's own short `reason` code
 * when it is one (a bounded string of plain characters), and an error's class
 * name, never its message. */
export interface NativeCronOutcomeNote {
  event: "native-cron-outcome";
  owner: NativeCronOwner;
  cron: string;
  outcome: Exclude<NativeCronOutcome, "succeeded">;
  reason?: string;
  error?: string;
}

const NOTE_REASON = /^[A-Za-z0-9][A-Za-z0-9 _.:,()/=-]{0,159}$/;

export function nativeCronOutcomeNote(
  run: unknown,
): NativeCronOutcomeNote | null {
  if (run === null || typeof run !== "object") return null;
  const value = run as Record<string, unknown>;
  const outcome = value.outcome;
  if (
    typeof outcome !== "string" ||
    outcome === "succeeded" ||
    typeof value.owner !== "string" ||
    typeof value.cron !== "string"
  )
    return null;
  const note: NativeCronOutcomeNote = {
    event: "native-cron-outcome",
    owner: value.owner as NativeCronOwner,
    cron: value.cron,
    outcome: outcome as NativeCronOutcomeNote["outcome"],
  };
  const result = value.result;
  if (result !== null && typeof result === "object") {
    const reason = (result as Record<string, unknown>).reason;
    if (typeof reason === "string" && NOTE_REASON.test(reason))
      note.reason = reason;
  }
  if (value.error instanceof Error) note.error = value.error.name;
  return note;
}
