// A `pg` module double, for suites that used to hand a store binding to a route.
//
// ## Why this exists
//
// Before #10179 a route test built its store as `env.METAGRAPH_HEALTH_DB = <a
// prepare/bind/all fake over node:sqlite>`, and every selector took it. There
// is one store now, reached through `new Client({ connectionString })` inside
// src/read-store.ts, src/pg-sql.ts, src/producer-store.ts and
// src/lane-health-store.ts -- none of which a route caller can inject into,
// because the caller is `worker.fetch(request, env, ctx)`.
//
// Mocking the MODULE rather than adding a seam is deliberate. A
// `setClientFactoryForTests` export would put a hook in production code whose
// only caller is a test, and the thing it hooks -- "which client do we
// construct" -- is exactly what a module mock already owns. `vi.mock` is also
// per-test-file in vitest, so two suites installing different databases cannot
// see each other's.
//
// ## What the double has to get right
//
// PLACEHOLDERS. Postgres takes `$1, $2`; node:sqlite takes `?`. The code under
// test emits `$n` (pgStatementText, or toPositionalPlaceholders rewriting a
// handwritten `?`), so the SQL that arrives here is Postgres-shaped and has to
// be translated back before SQLite will parse it. Getting this wrong is silent:
// SQLite treats an unrecognised `$1` as a NAMED parameter and simply binds
// null, so a query would return zero rows rather than failing.
//
// RETURN SHAPE. `pg` answers `{ rows }`; D1 answered `{ results }`. Every
// caller in src/ reads `.rows` from this object, so that is what it returns --
// the `.results` shaping happens above, in the read store.
import { DatabaseSync } from "node:sqlite";
import type { LaneHealthDb } from "../../src/lane-health.ts";
import type { ObservationsSql } from "../../src/observations-neon.ts";
import type {
  ProducerStatement,
  ProducerStore,
} from "../../src/producer-store.ts";

export interface RecordedQuery {
  text: string;
  values: unknown[];
}

export interface PgMockController {
  /** Every query the code under test issued, in order, with its Postgres text
   * verbatim -- so a suite can still assert WHICH statement ran. */
  queries: RecordedQuery[];
  /** connect/end counts, so a leaked connection is visible: every one of these
   * modules is expected to close what it opens. */
  connects: number;
  ends: number;
  /** Answer the next query (and every one after it) from this list instead of
   * the database. Used by suites that never had a real engine to begin with. */
  rows: unknown[] | null;
  /** Per-statement canned answers, matched by substring against the SQL text.
   * First match wins; falls through to `rows`, then to the database. */
  answers: { match: string | RegExp; rows: unknown[] }[];
  /** Make the next query throw, so the failure path is reachable. */
  failNext: Error | null;
  /** Called with every query as it happens.
   *
   * A SUBSCRIPTION, not a getter, because the suites that need this destructure
   * their recorder -- `const { sql, params } = store(...)` -- and destructuring
   * evaluates a getter exactly once, at destructure time, freezing an empty
   * array. Pushing into arrays the suite already holds keeps them live. */
  onQuery: ((query: RecordedQuery) => void) | null;
  /** A real engine to answer from, when the suite has one. Assigned after
   * construction because `vi.hoisted` runs before anything else in the file. */
  db: DatabaseSync | null;
  /**
   * A REAL POSTGRES to answer from, taking precedence over `db` (#10328).
   *
   * `db` is node:sqlite, and reaching it costs a translation that only ever
   * subtracts meaning: `toQuestionMarks` rewrites the placeholders. A retired
   * companion, tests/helpers/pg-sqlite.ts, went further and DELETED EVERY `::`
   * cast so the statement would parse -- and those casts are load-bearing. A
   * bare parameter inside a `VALUES` list has no type context, so Postgres
   * resolves it to TEXT and the insert into an integer column fails, which
   * took the hotkey_alpha mirror down twice (#9832, #10000). A suite on that
   * path could not fail on it, because it never saw the cast. Every write-path
   * suite now uses `postgres` instead and the companion is gone.
   *
   * This seam takes the statement VERBATIM -- same `$n`, same casts, same
   * column-aliased VALUES relation -- so nothing between the code under test
   * and the engine can hide a dialect fault.
   *
   * Async because pglite is; `MockClient.query` was already async, so the
   * signature costs nothing. Suites still using `db` are untouched.
   */
  postgres: ((text: string, values: unknown[]) => Promise<unknown[]>) | null;
}

/** `$1, $2, ...` -> `?`, so node:sqlite can parse what Postgres was handed. */
export function toQuestionMarks(text: string): string {
  return text.replace(/\$(\d+)/g, "?");
}

/**
 * One bound value, as node:sqlite can accept it.
 *
 * A DRIVER-level type mapping, the same category as `$n` -> `?`, and not a
 * dialect rewrite. `pg` binds a JS boolean straight into a `boolean` column;
 * node:sqlite accepts no boolean at all -- it throws "Provided value cannot be
 * bound to SQLite parameter". So a statement that binds real booleans, which
 * every producer lane does now that Postgres is the only store (#10112's
 * storeBoolean always answers `true`/`false`), simply cannot execute against a
 * SQLite fixture without this. SQLite holds those columns as 0/1 and the
 * migrations' CHECK constraints are written against 0/1, so the mapping is
 * exact rather than lossy.
 *
 * `undefined` goes to null for the same reason on the other side: `pg` rejects
 * it outright, and a row merely missing a key is an ordinary shape here.
 *
 * THE RECORDED LOG KEEPS THE ORIGINAL VALUES -- this is applied on the way
 * into the engine only -- so a suite can still assert that a real boolean was
 * bound, which is the property the coercion would otherwise hide.
 */
function toSqliteValue(value: unknown): unknown {
  if (typeof value === "boolean") return value ? 1 : 0;
  return value === undefined ? null : value;
}

/** The Client of the suite's own `createPgMock()`, for helpers built outside it. */
type MockClientClass = new (config?: { connectionString?: string }) => {
  connect(): Promise<void>;
  end(): Promise<void>;
  query(text: string, values?: unknown[]): Promise<{ rows?: unknown[] }>;
};
let activeMockClient: MockClientClass | null = null;

/**
 * A `pg` double, answering from `control.db` (a node:sqlite database) or, when
 * there is none, from `control.answers` / `control.rows`.
 *
 * THE `vi.hoisted` WRAPPER IS NOT OPTIONAL. `vi.mock` is hoisted above every
 * import in the file, so a factory that closes over a plain `const` reads it
 * before initialisation and the suite fails to load. Build it like this:
 *
 *     const { pg } = await vi.hoisted(async () => ({
 *       pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
 *     }));
 *     vi.mock("pg", () => pg.module);
 *
 * Then assign the engine in a `beforeEach`: `pg.control.db = sqlite`.
 */
export function createPgMock() {
  const control: PgMockController = {
    queries: [],
    connects: 0,
    ends: 0,
    rows: null,
    answers: [],
    failNext: null,
    db: null,
    postgres: null,
    onQuery: null,
  };

  class MockClient {
    constructor(public config?: { connectionString?: string }) {}
    async connect() {
      control.connects += 1;
    }
    async end() {
      control.ends += 1;
    }
    async query(text: string, values: unknown[] = []) {
      const recorded = { text, values };
      control.queries.push(recorded);
      control.onQuery?.(recorded);
      if (control.failNext) {
        const error = control.failNext;
        control.failNext = null;
        throw error;
      }
      for (const answer of control.answers) {
        const hit =
          typeof answer.match === "string"
            ? text.includes(answer.match)
            : answer.match.test(text);
        if (hit) return { rows: answer.rows };
      }
      if (control.rows) return { rows: control.rows };
      // Postgres first: it needs no translation, so a suite that has one is
      // asking for the statement to be judged exactly as written.
      if (control.postgres) {
        return { rows: await control.postgres(text, values) };
      }
      if (!control.db) return { rows: [] };
      const statement = control.db.prepare(toQuestionMarks(text));
      const bound = values.map(toSqliteValue) as never[];
      // node:sqlite refuses `.all()` on a statement that returns nothing and
      // `.run()` on one that does, and the caller here does not know which it
      // has -- src/ issues INSERTs and SELECTs through the same `query`.
      try {
        return { rows: statement.all(...bound) };
      } catch {
        statement.run(...bound);
        return { rows: [] };
      }
    }
  }

  activeMockClient = MockClient;
  return {
    control,
    /** The shape `vi.mock("pg", () => ...)` must return. `types.setTypeParser`
     * is called at import time by src/pg-sql.ts, so it has to exist. */
    module: {
      Client: MockClient,
      types: { setTypeParser: () => undefined },
      default: {
        Client: MockClient,
        types: { setTypeParser: () => undefined },
      },
    },
  };
}

/**
 * The env every mocked suite needs.
 *
 * FOUR FLAGS, NOT ONE, and each answers a different question. Leaving any of
 * them out produces a suite that runs and asserts nothing:
 *
 *   HYPERDRIVE               can this isolate reach the store at all
 *   NEON_DUAL_WRITE_LANES    may a WRITER run for this lane
 *
 * The last one is the easiest to miss: without it `mirrorLedgerToNeon` and its
 * siblings answer `{ attempted: false }`, the queue consumer reads that as a
 * failed write and retries, and the suite sees a retry it will blame on the
 * consumer rather than on its own env.
 */
export function pgMockEnv(
  // Kept for call-site clarity about which tables a suite exercises; the
  // sole-store declaration this fed is gone (#10051).
  _tables: readonly string[] = ALL_TABLES,
  lanes: readonly string[] = ALL_LANES,
) {
  return {
    HYPERDRIVE: { connectionString: "postgresql://mock/db" },
    NEON_DUAL_WRITE_LANES: lanes.join(","),
    LANE_HEALTH_STORE: mockLaneHealthStore(),
    NATIVE_READ_STORE: { tables: EVERY_TABLE, store: mockReadStore() },
    OBSERVATIONS_STORE: mockObservationsStore(),
  };
}

/**
 * A native read store over the mocked `pg` client, one connection per
 * operation, as the retired Hyperdrive read handle was: so a suite still sees
 * every read in `control.queries`, `$n` and all.
 */
export function mockReadStore() {
  return {
    async query<Row = Record<string, unknown>>(
      text: string,
      values: unknown[] = [],
    ) {
      return (await mockQuery(text, values)) as Row[];
    },
    async first<Row = Record<string, unknown>>(
      text: string,
      values: unknown[] = [],
    ) {
      return ((await mockQuery(text, values))[0] ?? null) as Row | null;
    },
  };
}

/** The native observation store over the mocked `pg` client. Its writes are
 * the native ones: the ops schema's typed probe tables (migration 0098). */
export function mockObservationsStore(): ObservationsSql {
  const store: ObservationsSql = {
    nativePostgres: true,
    unsafe: mockQuery,
    async transaction(run) {
      return run(store);
    },
  };
  return store;
}

/**
 * `?` -> `$n`, outside quoted literals: src/pg-sql.ts's
 * `toPositionalPlaceholders`, restated. This module must import nothing that
 * imports `pg`: it is loaded inside `vi.hoisted`, before the suite's
 * `vi.mock("pg")` is registered, so a value import of src/pg-sql.ts would
 * evaluate that module against the real driver and every `src/` runner built
 * on it would dial the host `mock`.
 */
function dollarPlaceholders(sql: string): string {
  let n = 0;
  let out = "";
  let quote: string | null = null;
  for (const ch of sql) {
    if (quote) {
      if (ch === quote) quote = null;
      out += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === "?") {
      n += 1;
      out += "$" + String(n);
    } else out += ch;
  }
  return out;
}

/**
 * A SQL-shaped lane_health store over the mocked `pg` client, one connection
 * per operation, as the retired Hyperdrive lane store was: so a suite still
 * sees every verdict statement in `control.queries`, `$n` and all.
 *
 * It uses the Client of the suite's own `createPgMock()`: this module is
 * loaded inside `vi.hoisted`, before the suite's `vi.mock("pg")` is
 * registered, so an import of `pg` from here binds the real driver. A suite
 * with no pg mock gets the real driver, as the Hyperdrive store gave it.
 */
async function mockQuery(
  text: string,
  values: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const Client =
    activeMockClient ??
    ((await import("pg")).Client as unknown as MockClientClass);
  const client = new Client({ connectionString: "postgresql://mock/db" });
  try {
    await client.connect();
    const result = await client.query(dollarPlaceholders(text), values);
    const rows = result?.rows;
    return (Array.isArray(rows) ? rows : []) as Record<string, unknown>[];
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function mockLaneHealthStore(): LaneHealthDb {
  const exec = mockQuery;
  return {
    historyRowId: "ctid",
    query: exec,
    async run(text: string, values: unknown[] = []) {
      await exec(text, values);
      return { changes: 0 };
    },
  };
}

/** Every lane with a Neon writer, matching wrangler's own list. */
export const ALL_LANES = [
  "neurons",
  "nominator-positions",
  "account-balances",
  "hotkey-alpha",
  "validator-nominator-counts",
  "subnet-hyperparams",
  "account-identity",
  "chain-detail",
  "blocks-head",
  "raw-capture-state",
] as const;

/** Every table Neon solely owns, matching wrangler's own list -- so a suite
 * that does not care which tables it touches can just take all of them. */
export const ALL_TABLES = [
  "rpc_accounts",
  "github_accounts",
  "api_keys",
  "api_key_blocks",
  "api_key_usage_daily",
  "api_quota_daily",
  "api_usage_rollup",
  "chain_alert_triggers",
  "chain_alert_deliveries",
  "watch_push_subscriptions",
  "neurons",
  "neuron_daily",
  "account_position_daily",
  "surface_checks",
  "surface_status",
  "surface_uptime_daily",
  "surface_failure_daily",
  "subnet_snapshots",
  "subnet_hyperparams",
  "subnet_hyperparams_history",
  "account_identity",
  "account_identity_history",
  "validator_nominator_counts",
  "chain_concentration_daily",
  "subnet_burn_history",
  "tao_usd_index",
  "nominator_positions",
  "nominator_positions_passes",
  "blocks_head",
  "raw_capture_state",
  "chain_detail_blocks",
  "chain_detail_extrinsics",
  "chain_detail_chain_events",
  "chain_detail_account_events",
  "neurons_passes",
  "validator_nominator_counts_passes",
  "emission_gate_param_history",
  "subnet_emission_enabled_history",
  "subnet_lifecycle",
  "emission_flow_watch",
  "lane_health",
  "account_balances",
  "account_balances_passes",
  "hotkey_alpha",
  "hotkey_alpha_passes",
  "self_health_checks",
  "self_health_daily",
  // The registry cluster. Declared Neon-owned in both wrangler configs, and
  // easy to forget here because nothing in this list is generated -- but
  // readStore is ALL-OR-NOTHING, so a suite taking bare pgMockEnv() for a
  // reader that touches one of these silently gets `undefined` and asserts
  // nothing at all.
  "subnets",
  "surfaces",
  "providers",
  "surface_history",
] as const;

/**
 * The native producer bindings over the mocked `pg` client: a producer store
 * owning `tables` and one write runner per named lane, each statement sent
 * verbatim to `control` like the retired Hyperdrive runners' were. `pg` is
 * imported at call time for the reason `vi.hoisted` gives above.
 */
export function mockNativeProducer(
  tables: readonly string[],
  lanes: readonly string[] = [],
) {
  const exec = async (text: string, values: unknown[] = []) => {
    const Client =
      activeMockClient ??
      ((await import("pg")).Client as unknown as MockClientClass);
    const client = new Client({ connectionString: "postgresql://mock/db" });
    try {
      await client.connect();
      return ((await client.query(dollarPlaceholders(text), values))?.rows ??
        []) as Record<string, unknown>[];
    } finally {
      await client.end().catch(() => undefined);
    }
  };
  const store: Omit<ProducerStore, "close"> = {
    async query<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ) {
      return (await exec(text, values)) as Row[];
    },
    async first<Row = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ) {
      return ((await exec(text, values))[0] ?? null) as Row | null;
    },
    async run(text: string, values?: unknown[]) {
      await exec(text, values);
      return { changes: 0 };
    },
    async transaction(statements: readonly ProducerStatement[]) {
      const results: { changes: number }[] = [];
      for (const statement of statements) {
        await exec(statement.text, statement.values);
        results.push({ changes: 0 });
      }
      return results;
    },
  };
  const runner = { unsafe: exec };
  return {
    NATIVE_PRODUCER_STORE: {
      tables: tables === EVERY_TABLE ? EVERY_TABLE : [...tables],
      store,
    },
    NATIVE_WRITE_RUNNERS: Object.fromEntries(
      lanes.map((lane) => [lane, runner]),
    ),
  };
}

/**
 * A table list that names every table, so a native selection's ownership
 * check passes for any request -- as the retired Hyperdrive store answered
 * for any table. A suite that cares which tables it touches lists them.
 */
class EveryTable extends Array<string> {
  override includes(): boolean {
    return true;
  }
}
export const EVERY_TABLE: readonly string[] = new EveryTable();

/** A runner set that holds `runner` under every lane name. */
function everyLane<T>(runner: T): Readonly<Record<string, T>> {
  return new Proxy({} as Record<string, T>, {
    get: (_target, key) => (typeof key === "string" ? runner : undefined),
    has: (_target, key) => typeof key === "string",
    getOwnPropertyDescriptor: (_target, key) =>
      typeof key === "string"
        ? {
            value: runner,
            writable: false,
            enumerable: true,
            configurable: true,
          }
        : undefined,
  });
}

/**
 * The native write bindings every lane needs, over this suite's mocked `pg`:
 * a producer store owning every table, a write runner under every lane, and
 * a neuron capture store. The runners issue the lanes' own statements, so a
 * suite sees them in `control.queries` as the retired Hyperdrive runners left
 * them. The capture store runs the neurons lane's statements through an
 * injected runner and commits all or nothing, as the native store does: any
 * table that fails fails the write.
 */
export function mockNativeWriters() {
  const producer = mockNativeProducer(EVERY_TABLE, []);
  const runner = { unsafe: producer.NATIVE_PRODUCER_STORE.store.query };
  return {
    NATIVE_PRODUCER_STORE: producer.NATIVE_PRODUCER_STORE,
    NATIVE_WRITE_RUNNERS: everyLane(runner),
    NEURON_CAPTURE_STORE: {
      async write(input: unknown, signal?: AbortSignal) {
        const { mirrorNeuronSnapshotToNeon } =
          await import("../../src/neurons-neon-write.ts");
        const outcome = await mirrorNeuronSnapshotToNeon(
          {} as never,
          signal ? ({ waitUntil: () => undefined, signal } as never) : null,
          input as never,
          { sql: runner },
        );
        const failed = Object.entries(outcome.results ?? {}).filter(
          ([, result]) => result && !result.ok,
        );
        if (failed.length)
          throw new Error(
            failed
              .map(([table, result]) => `${table}: ${result?.reason}`)
              .join(", "),
          );
        return Object.values(outcome.results ?? {}).reduce(
          (sum, result) => sum + (result?.statements ?? 0),
          0,
        );
      },
    },
  };
}

/** Spread after `mockNativeWriters()` to leave a suite with no native writer
 * at all: the "no store bound" case. */
export const NO_NATIVE_WRITERS = {
  NATIVE_PRODUCER_STORE: undefined,
  NATIVE_WRITE_RUNNERS: undefined,
  NEURON_CAPTURE_STORE: undefined,
};

/**
 * The native self-health store over the mocked `pg` client: its SQL reads go
 * through the mock, as the retired Hyperdrive runner's did; `record` lands
 * nothing, so a suite asserting the producer's writes injects its own.
 */
export function mockSelfHealthStore() {
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) =>
      mockQuery(
        strings.reduce(
          (text, chunk, i) => text + (i > 0 ? "$" + String(i) : "") + chunk,
          "",
        ),
        values,
      ),
    { unsafe: mockQuery },
  );
  return { sql, record: async () => undefined };
}

/**
 * Spread after `pgMockEnv()` in a suite whose data-api routes still reach
 * routeRunner's Hyperdrive fallback: no app read store, which would divert
 * those routes to the native relational SQL first, and a market read store
 * answering every other read, as the retired Hyperdrive reads did.
 */
export function routeFallbackReads(): object {
  return {
    NATIVE_READ_STORE: undefined,
    NATIVE_MARKET_READ_STORE: { tables: EVERY_TABLE, store: mockReadStore() },
  };
}
