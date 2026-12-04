import { Pool, type PoolConfig } from "pg";
import { toPositionalPlaceholders } from "./pg-sql.ts";
import { PgRuntimeAtCapacityError } from "./pg-admission.ts";
import { pgCaller, pgCallerIsBackground } from "./pg-caller.ts";
import type { ProducerStatement, ProducerStore } from "./producer-store.ts";

type QueryResult = { rows?: unknown[]; rowCount?: number | null };

export interface PooledPgClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
  release(discard?: boolean): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
}

export interface PgPool {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
  connect(): Promise<PooledPgClient>;
  end(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface PooledPgOptions {
  connectionString: string;
  maxConnections: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  statementTimeoutMillis: number;
  /**
   * The most slots one caller (src/pg-caller.ts) may hold at once; absent, the
   * whole pool. A burst from one route, loop or job is refused at this bound
   * and leaves the rest of the pool to every other caller.
   */
  maxPerCaller?: number;
  /** The most slots background work (loops and background jobs) may hold at
   * once; absent, the whole pool. */
  backgroundMaxConnections?: number;
  /** The process owns reporting idle-connection errors without logging credentials. */
  onIdleError: (error: Error) => void;
}

/** At most one refusal line a second, carrying the refusals it stands for. */
const REFUSAL_LOG_INTERVAL_MS = 1_000;
/** Callers named on a refusal line, the most-holding first. */
const REFUSAL_HOLDERS = 8;

/** Which bound refused: the whole pool, the refused caller's own share, or
 * the background budget. */
type RefusalBound = "pool" | "caller" | "background";

/**
 * The line an admission refusal writes: how many operations were active of how
 * many allowed, which caller was refused and by which bound, and which callers
 * held the slots -- the refused caller is the victim of a full pool, its
 * holders the cause.
 */
function refusalLog(capacity: number) {
  let lastAt = -Infinity;
  let unlogged = 0;
  return (
    active: ReadonlyMap<Promise<unknown>, { name: string }>,
    bound: RefusalBound,
  ) => {
    unlogged += 1;
    const at = Date.now();
    if (at - lastAt < REFUSAL_LOG_INTERVAL_MS) return;
    // Each caller's count, most first; equal counts stay in name order, as
    // the sort is stable. At most `capacity` holders, so counting by filter
    // is cheap.
    const holders = [...active.values()].map((holder) => holder.name);
    const held = [...new Set(holders)]
      .sort()
      .map((name) => [name, holders.filter((h) => h === name).length] as const)
      .sort((a, b) => b[1] - a[1]);
    console.warn(
      JSON.stringify({
        event: "pg-admission-refused",
        active: active.size,
        max: capacity,
        route: pgCaller(),
        bound,
        refused: unlogged,
        holders: Object.fromEntries(held.slice(0, REFUSAL_HOLDERS)),
      }),
    );
    lastAt = at;
    unlogged = 0;
  };
}

export interface PooledPgRuntime {
  /** Shared across requests; individual requests cannot close the process pool. */
  store: Omit<ProducerStore, "close">;
  transaction: PgTransactionRunner;
  close(): Promise<void>;
}

export type PgTransaction = Pick<ProducerStore, "query" | "first" | "run">;
export interface PgTransactionOptions {
  isolation?: "read committed" | "repeatable read";
}
export type PgTransactionRunner = <T>(
  callback: (transaction: PgTransaction) => Promise<T>,
  options?: PgTransactionOptions,
) => Promise<T>;

/**
 * Process-owned PostgreSQL access for a long-running server. Existing Worker
 * adapters keep their Hyperdrive lifecycle; this runtime is explicitly selected
 * by its caller. Admission is capped at the connection count, with no unbounded
 * waiter queue. Callers decide how to reject or defer work when at capacity.
 */
export function createPooledPgRuntime(
  options: PooledPgOptions,
  poolFactory: (config: PoolConfig) => PgPool = (config) => new Pool(config),
): PooledPgRuntime {
  if (!options.connectionString.trim()) {
    throw new Error("PostgreSQL connection string is required");
  }
  for (const [name, value] of Object.entries({
    maxConnections: options.maxConnections,
    connectionTimeoutMillis: options.connectionTimeoutMillis,
    idleTimeoutMillis: options.idleTimeoutMillis,
    statementTimeoutMillis: options.statementTimeoutMillis,
  })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive safe integer`);
    }
  }
  for (const [name, value] of Object.entries({
    maxPerCaller: options.maxPerCaller,
    backgroundMaxConnections: options.backgroundMaxConnections,
  })) {
    if (
      value !== undefined &&
      (!Number.isSafeInteger(value) ||
        value <= 0 ||
        value > options.maxConnections)
    ) {
      throw new Error(
        `${name} must be a positive safe integer no larger than maxConnections`,
      );
    }
  }
  const pool = poolFactory({
    connectionString: options.connectionString,
    max: options.maxConnections,
    connectionTimeoutMillis: options.connectionTimeoutMillis,
    idleTimeoutMillis: options.idleTimeoutMillis,
    statement_timeout: options.statementTimeoutMillis,
  });
  const capacity = options.maxConnections;
  const perCaller = options.maxPerCaller ?? capacity;
  const backgroundCapacity = options.backgroundMaxConnections ?? capacity;
  // Each admitted operation's caller, so a refusal can say who held the pool;
  // the counts beside it are what the two shares are judged on.
  const active = new Map<
    Promise<unknown>,
    { name: string; background: boolean }
  >();
  const held = new Map<string, number>();
  let backgroundActive = 0;
  const refusals = refusalLog(capacity);
  let closing: Promise<void> | undefined;
  // A connection that ends after shutdown begins is the shutdown itself, not a
  // fault: pg-pool resolves end() before each removed socket has closed, and
  // its idle listener stays attached, so the server terminating that socket
  // (a database dropped behind it, a server stopping) arrives here after the
  // owner has already let the runtime go.
  pool.on("error", (error: Error) => {
    if (!closing) options.onIdleError(error);
  });
  const admit = <T>(operation: () => Promise<T>): Promise<T> => {
    if (closing)
      return Promise.reject(new Error("PostgreSQL runtime is closed"));
    const name = pgCaller();
    const background = pgCallerIsBackground();
    // The pool first, so a full pool always reads as one, then the refused
    // caller's own bounds: no one caller, and no background work together,
    // can take the slots every other caller needs.
    const bound: RefusalBound | undefined =
      active.size >= capacity
        ? "pool"
        : (held.get(name) ?? 0) >= perCaller
          ? "caller"
          : background && backgroundActive >= backgroundCapacity
            ? "background"
            : undefined;
    if (bound) {
      refusals(active, bound);
      return Promise.reject(new PgRuntimeAtCapacityError());
    }
    const pending = (async () => operation())();
    active.set(pending, { name, background });
    held.set(name, (held.get(name) ?? 0) + 1);
    if (background) backgroundActive += 1;
    const settle = () => {
      active.delete(pending);
      const count = held.get(name)! - 1;
      if (count) held.set(name, count);
      else held.delete(name);
      if (background) backgroundActive -= 1;
    };
    void pending.then(settle, settle);
    return pending;
  };

  const query = (text: string, values: unknown[] = []) =>
    pool.query(toPositionalPlaceholders(text), values);
  const transaction = <T>(
    callback: (transaction: PgTransaction) => Promise<T>,
    transactionOptions: PgTransactionOptions = {},
  ): Promise<T> => {
    const isolation = transactionOptions.isolation ?? "read committed";
    if (isolation !== "read committed" && isolation !== "repeatable read") {
      return Promise.reject(
        new Error("Unsupported PostgreSQL transaction isolation"),
      );
    }
    return admit(async () => {
      const client = await pool.connect();
      let phase: "begin" | "statements" | "commit" = "begin";
      let discard = false;
      let connectionError: Error | undefined;
      let open = true;
      let operationFailure: { error: unknown } | undefined;
      const pending = new Set<Promise<unknown>>();
      const onError = (error: Error) => {
        connectionError ??= error;
        discard = true;
      };
      client.on("error", onError);
      const execute = async (text: string, values?: unknown[]) => {
        if (connectionError) throw connectionError;
        const result = await client.query(text, values);
        if (connectionError) throw connectionError;
        return result;
      };
      const issue = <T>(operation: () => Promise<T>): Promise<T> => {
        if (!open)
          return Promise.reject(
            new Error("PostgreSQL transaction scope is closed"),
          );
        const result = (async () => operation())();
        pending.add(result);
        void result.then(
          () => pending.delete(result),
          (error: unknown) => {
            operationFailure ??= { error };
            pending.delete(result);
          },
        );
        return result;
      };
      const scoped: PgTransaction = {
        query: <Row>(text: string, values: unknown[] = []) =>
          issue(
            async () =>
              ((await execute(toPositionalPlaceholders(text), values)).rows ??
                []) as Row[],
          ),
        first: <Row>(text: string, values: unknown[] = []) =>
          issue(
            async () =>
              ((await execute(toPositionalPlaceholders(text), values))
                .rows?.[0] ?? null) as Row | null,
          ),
        run: (text: string, values: unknown[] = []) =>
          issue(async () => ({
            changes:
              (await execute(toPositionalPlaceholders(text), values))
                .rowCount ?? 0,
          })),
      };
      try {
        await execute(
          isolation === "read committed"
            ? "BEGIN ISOLATION LEVEL READ COMMITTED"
            : "BEGIN ISOLATION LEVEL REPEATABLE READ",
        );
        phase = "statements";
        let result: { value: T } | undefined;
        let callbackFailure: { error: unknown } | undefined;
        try {
          result = { value: await callback(scoped) };
        } catch (error) {
          callbackFailure = { error };
        }
        open = false;
        // Scope admission ends with the callback. Every operation already
        // issued through it must settle before either transaction terminator.
        await Promise.allSettled([...pending]);
        if (callbackFailure) throw callbackFailure.error;
        if (operationFailure) throw operationFailure.error;
        phase = "commit";
        await execute("COMMIT");
        return result!.value;
      } catch (error) {
        if (phase === "statements" && !connectionError) {
          try {
            await execute("ROLLBACK");
          } catch {
            discard = true;
          }
        } else {
          // COMMIT may have reached the server. Preserve uncertainty and
          // discard the connection without retrying the write.
          discard = true;
        }
        throw error;
      } finally {
        open = false;
        try {
          client.release(discard);
        } finally {
          client.removeListener("error", onError);
        }
      }
    });
  };
  return {
    store: {
      query: <Row>(text: string, values: unknown[] = []) =>
        admit(async () => ((await query(text, values)).rows ?? []) as Row[]),
      first: <Row>(text: string, values: unknown[] = []) =>
        admit(
          async () =>
            ((await query(text, values)).rows?.[0] ?? null) as Row | null,
        ),
      run: (text: string, values: unknown[] = []) =>
        admit(async () => ({
          changes: (await query(text, values)).rowCount ?? 0,
        })),
      transaction: (statements: readonly ProducerStatement[]) =>
        transaction(async (scoped) => {
          const results = [];
          for (const statement of statements) {
            results.push(await scoped.run(statement.text, statement.values));
          }
          return results;
        }),
    },
    transaction,
    close() {
      closing ??= (async () => {
        await Promise.allSettled([...active.keys()]);
        await pool.end();
      })();
      return closing;
    },
  };
}
