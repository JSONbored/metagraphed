// MCP tasks (protocol 2025-11-25): a tools/call that carries `params.task` is
// answered at once with a task, runs in the background, and its result is
// fetched later with tasks/result. tasks/get, tasks/list and tasks/cancel
// complete the utility.
//
// ## Where the tasks live, and why in memory
//
// The API is one process: the native application serves every /mcp request
// from a single Node runtime, so a bounded map in that process is the whole
// store. A restart loses the tasks it held, and a client polling one then
// reads "not found", which the spec allows: a task's result is kept up to a
// server-defined duration, and zero is a duration. Persisting a tool's result
// would mean writing every answer we serve to a table only to read it once.
//
// ## Who may read a task
//
// A task is bound to the identity that created it: the verified account when
// there is one, otherwise the Mcp-Session-Id. A caller with neither creates an
// UNBOUND task, readable by its id alone (a random UUID, unguessable) and never
// listed, because there is no identity to list it under. A bound task answers
// "not found" to anyone else, exactly as an expired one does, so its existence
// is not disclosed.
//
// ## Bounds
//
// At most MAX_TASKS live at once, MAX_TASKS_PER_OWNER held and
// MAX_WORKING_PER_OWNER running per identity; a creation past any of them is
// refused rather than evicting someone's work. Every unbound caller shares one
// identity for these bounds, so callers without a session cannot hold more
// than one identity's share between them.
//
// "Running" is the tool call, not the status: cancelling a task settles its
// status at once, but nothing can stop a tool call already under way, so the
// call keeps counting against its identity, and its entry is kept, until it
// returns. A finished task is kept for its ttl (default 15 minutes, at most an
// hour) from its creation, the spec's definition, and swept on every access
// once its call has returned.

type Row = Record<string, unknown>;

export type McpTaskStatus =
  "working" | "input_required" | "completed" | "failed" | "cancelled";

/** The wire shape of a task (MCP 2025-11-25 `Task`). */
export interface McpTask {
  taskId: string;
  status: McpTaskStatus;
  ttl: number | null;
  createdAt: string;
  lastUpdatedAt: string;
  pollInterval?: number;
  statusMessage?: string;
}

export const RELATED_TASK_META_KEY = "io.modelcontextprotocol/related-task";
export const MCP_TASK_TTL_DEFAULT_MS = 15 * 60_000;
export const MCP_TASK_TTL_MAX_MS = 60 * 60_000;
export const MCP_TASK_POLL_INTERVAL_MS = 1_000;
export const MCP_TASK_MAX_TASKS = 1_000;
export const MCP_TASK_MAX_WORKING_PER_OWNER = 16;
export const MCP_TASK_MAX_TASKS_PER_OWNER = 100;
export const MCP_TASK_LIST_PAGE = 50;

/** A failure the dispatcher answers as a JSON-RPC error with this code. */
export class McpTaskError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/** Final tool outcome attached to a settled task, bounded and safe to log. */
export interface McpTaskOutcome {
  isError: boolean;
  errorCode?: string;
  resultType?: string;
}

/**
 * Lifecycle notification for authoritative task telemetry. `meta` is opaque
 * caller-owned context (never serialized into the task wire shape).
 */
export interface McpTaskLifecycleEvent {
  type: "created" | "settled" | "cancelled";
  task: McpTask;
  meta?: unknown;
  queueDurationMs?: number;
  resultDurationMs?: number;
  elapsedMs?: number;
  cancelledWhileRunning?: boolean;
  outcome?: McpTaskOutcome;
}

interface Entry {
  task: McpTask;
  owner: string | null;
  expiresAt: number;
  createdAtMs: number;
  startedAtMs?: number;
  /** Whether the tool call is still under way, whatever the status says. */
  running: boolean;
  settled: Promise<void>;
  result?: Row;
  error?: { code: number; message: string };
  meta?: unknown;
  outcome?: McpTaskOutcome;
}

export interface McpTaskStoreOptions {
  now?: () => number;
  newId?: () => string;
  maxTasks?: number;
  maxWorkingPerOwner?: number;
  maxTasksPerOwner?: number;
  onLifecycle?: (event: McpTaskLifecycleEvent) => void;
}

/** Clamp a client's requested ttl into the store's range. */
export function taskTtl(requested: unknown): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) {
    return MCP_TASK_TTL_DEFAULT_MS;
  }
  return Math.min(Math.max(Math.trunc(requested), 1_000), MCP_TASK_TTL_MAX_MS);
}

/**
 * Whether a tool result is a failed task: a tool error is still a result
 * (CallToolResult with isError), so the task fails and tasks/result returns
 * that result rather than a protocol error.
 */
function isToolError(result: Row): boolean {
  return result.isError === true;
}

function taskResultOutcome(result: Row): McpTaskOutcome {
  const structured = rowOrEmpty(result.structuredContent);
  const error = rowOrEmpty(structured.error);
  const resultType =
    typeof result.resultType === "string"
      ? result.resultType
      : typeof structured.resultType === "string"
        ? structured.resultType
        : undefined;
  return {
    isError: isToolError(result),
    ...(isToolError(result) && typeof error.code === "string"
      ? { errorCode: error.code }
      : {}),
    ...(resultType ? { resultType } : {}),
  };
}

function taskErrorOutcome(error: unknown): McpTaskOutcome {
  const row = error && typeof error === "object" ? (error as Row) : null;
  const isToolFailure =
    error instanceof McpTaskError || Boolean(row?.toolError);
  const code =
    isToolFailure && typeof row?.code === "number" ? row.code : undefined;
  return {
    isError: true,
    // Match the protocol error's public safe classification; never the raw
    // exception message.
    errorCode:
      code === undefined
        ? "internal_error"
        : code === INVALID_PARAMS
          ? "invalid_params"
          : String(code),
  };
}

/** Classify a task-creation failure for bounded telemetry (never raw messages). */
export function classifyMcpTaskCreationError(
  error: unknown,
): "invalid_params" | "internal_error" {
  return error instanceof McpTaskError && error.code === INVALID_PARAMS
    ? "invalid_params"
    : "internal_error";
}

export function createMcpTaskStore(options: McpTaskStoreOptions = {}) {
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const maxTasks = options.maxTasks ?? MCP_TASK_MAX_TASKS;
  const maxWorking =
    options.maxWorkingPerOwner ?? MCP_TASK_MAX_WORKING_PER_OWNER;
  const maxPerOwner = options.maxTasksPerOwner ?? MCP_TASK_MAX_TASKS_PER_OWNER;
  const entries = new Map<string, Entry>();

  const iso = (ms: number) => new Date(ms).toISOString();

  const notify = (event: McpTaskLifecycleEvent) => {
    try {
      options.onLifecycle?.(event);
    } catch {
      // Telemetry must never change task semantics.
    }
  };

  function sweep() {
    const at = now();
    for (const [id, entry] of entries) {
      if (!entry.running && entry.expiresAt <= at) {
        entries.delete(id);
      }
    }
  }

  function visible(id: unknown, owner: string | null): Entry {
    sweep();
    const entry = typeof id === "string" ? entries.get(id) : undefined;
    if (!entry || (entry.owner !== null && entry.owner !== owner)) {
      throw new McpTaskError(
        INVALID_PARAMS,
        "No task with this taskId: it never existed, has expired, or belongs " +
          "to another session.",
      );
    }
    return entry;
  }

  function settle(entry: Entry, status: McpTaskStatus, message?: string) {
    if (entry.task.status !== "working") return;
    entry.task.status = status;
    entry.task.lastUpdatedAt = iso(now());
    if (message) entry.task.statusMessage = message;
  }

  return {
    /**
     * Start `run` as a task owned by `owner` and return its first state.
     * `run` is called at once; its promise is the task's only progress signal.
     */
    create(
      owner: string | null,
      requestedTtl: unknown,
      run: (task: McpTask) => Promise<Row>,
      meta?: unknown,
    ): McpTask {
      sweep();
      if (entries.size >= maxTasks) {
        throw new McpTaskError(
          INTERNAL_ERROR,
          "The task store is full; call the tool without `task`, or retry " +
            "once running tasks finish.",
        );
      }
      // Unbound callers (owner null) are one identity for the bounds.
      let held = 0;
      let running = 0;
      for (const entry of entries.values()) {
        if (entry.owner !== owner) continue;
        held += 1;
        if (entry.running) running += 1;
      }
      if (running >= maxWorking) {
        throw new McpTaskError(
          INVALID_PARAMS,
          `At most ${maxWorking} tool calls may run as tasks at once per ` +
            "session; wait for one to return.",
        );
      }
      if (held >= maxPerOwner) {
        throw new McpTaskError(
          INVALID_PARAMS,
          `At most ${maxPerOwner} tasks may be held per session; wait for ` +
            "finished ones to expire.",
        );
      }
      const created = now();
      const ttl = taskTtl(requestedTtl);
      const task: McpTask = {
        taskId: newId(),
        status: "working",
        ttl,
        createdAt: iso(created),
        lastUpdatedAt: iso(created),
        pollInterval: MCP_TASK_POLL_INTERVAL_MS,
      };
      const entry: Entry = {
        task,
        owner,
        expiresAt: created + ttl,
        createdAtMs: created,
        running: true,
        settled: Promise.resolve(),
        meta,
      };
      let startedAtMs = created;
      const durations = () => ({
        queueDurationMs: startedAtMs - created,
        elapsedMs: now() - created,
        resultDurationMs: now() - startedAtMs,
      });
      entry.settled = Promise.resolve()
        .then(() => {
          startedAtMs = now();
          entry.startedAtMs = startedAtMs;
          return run({ ...task });
        })
        .then(
          (result) => {
            entry.running = false;
            const outcome = taskResultOutcome(result);
            entry.outcome = outcome;
            if (entry.task.status === "working") {
              entry.result = result;
              settle(
                entry,
                outcome.isError
                  ? "failed"
                  : outcome.resultType === "input_required"
                    ? "input_required"
                    : "completed",
                outcome.isError ? "The tool returned an error." : undefined,
              );
            }
            notify({
              type: "settled",
              task: { ...entry.task },
              meta: entry.meta,
              ...durations(),
              outcome,
            });
          },
          (error: unknown) => {
            entry.running = false;
            const outcome = taskErrorOutcome(error);
            entry.outcome = outcome;
            if (entry.task.status === "working") {
              const code =
                error instanceof McpTaskError ||
                (typeof (error as Row)?.code === "number" &&
                  (error as Row).toolError)
                  ? Number((error as Row).code) || INVALID_PARAMS
                  : INTERNAL_ERROR;
              const message =
                code === INTERNAL_ERROR
                  ? "Internal error."
                  : String((error as Error)?.message ?? "Invalid params.");
              entry.error = { code, message };
              settle(entry, "failed", message);
            }
            notify({
              type: "settled",
              task: { ...entry.task },
              meta: entry.meta,
              ...durations(),
              outcome,
            });
          },
        );
      entries.set(task.taskId, entry);
      const snapshot = { ...task };
      notify({
        type: "created",
        task: snapshot,
        meta: entry.meta,
        elapsedMs: 0,
      });
      return snapshot;
    },

    get(taskId: unknown, owner: string | null): McpTask {
      return { ...visible(taskId, owner).task };
    },

    /**
     * The actual tool-call settlement promise for a task, independent of
     * telemetry delivery. Callers may hold an invocation open on this without
     * ever tying task execution to a recorder promise.
     */
    settled(taskId: unknown): Promise<void> {
      if (typeof taskId !== "string") return Promise.resolve();
      return entries.get(taskId)?.settled ?? Promise.resolve();
    },

    /**
     * Wait for the task to finish and return what the original request would
     * have: its result, or the JSON-RPC error it would have raised, thrown.
     */
    async result(taskId: unknown, owner: string | null): Promise<Row> {
      const entry = visible(taskId, owner);
      // A cancelled task answers at once; its call may still be running.
      if (entry.task.status !== "cancelled") await entry.settled;
      const related = {
        [RELATED_TASK_META_KEY]: { taskId: entry.task.taskId },
      };
      if (entry.task.status === "cancelled") {
        throw new McpTaskError(INVALID_PARAMS, "The task was cancelled.");
      }
      if (entry.error) {
        throw new McpTaskError(entry.error.code, entry.error.message);
      }
      const result = entry.result ?? {};
      return { ...result, _meta: { ...rowOrEmpty(result._meta), ...related } };
    },

    list(
      owner: string | null,
      cursor: unknown,
    ): { tasks: McpTask[]; nextCursor?: string } {
      sweep();
      if (owner === null) return { tasks: [] };
      const mine = [...entries.values()]
        .filter((entry) => entry.owner === owner)
        .map((entry) => entry.task);
      if (
        cursor !== undefined &&
        cursor !== null &&
        !(typeof cursor === "string" && /^\d{1,6}$/.test(cursor))
      ) {
        throw new McpTaskError(INVALID_PARAMS, "Invalid cursor.");
      }
      const start = typeof cursor === "string" ? Number(cursor) : 0;
      const page = mine
        .slice(start, start + MCP_TASK_LIST_PAGE)
        .map((task) => ({ ...task }));
      const next = start + MCP_TASK_LIST_PAGE;
      return next < mine.length
        ? { tasks: page, nextCursor: String(next) }
        : { tasks: page };
    },

    cancel(taskId: unknown, owner: string | null): McpTask {
      const entry = visible(taskId, owner);
      if (entry.task.status !== "working") {
        throw new McpTaskError(
          INVALID_PARAMS,
          `The task is already ${entry.task.status} and cannot be cancelled.`,
        );
      }
      settle(entry, "cancelled", "Cancelled by the client.");
      const snapshot = { ...entry.task };
      notify({
        type: "cancelled",
        task: snapshot,
        meta: entry.meta,
        elapsedMs: now() - entry.createdAtMs,
        ...(entry.startedAtMs === undefined
          ? {}
          : { queueDurationMs: entry.startedAtMs - entry.createdAtMs }),
        cancelledWhileRunning: entry.running,
      });
      return snapshot;
    },

    /** How many tasks are held, for tests and telemetry. */
    size(): number {
      return entries.size;
    },
  };
}

function rowOrEmpty(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : {};
}
