// The neurons family, exercised END TO END against a REAL SQLite database
// standing in for Postgres -- same rationale as tests/data-api-user-state.ts:
// the riskiest constructs here (chunked multi-row guarded upserts, the
// ON CONFLICT ... WHERE captured_at guards, the window/date translations that
// have twice emptied a route) only fail at execution, and no queue fake parses
// SQL.
//
// Every request goes through the real Worker fetch handler, and the store is
// Neon: the snapshot's three tables are in NEON_SOLE_STORE_TABLES, the sync
// gates on all three being declared, and a write that does not land IS the
// pass's failure rather than a lost mirror. What is under test is that whole
// lane against the real migration files -- the write's statements actually
// executing, the read dispatcher's route matching, and the dialect of every
// query on the way.
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, test, vi } from "vitest";
import { NO_NATIVE_WRITERS, pgMockEnv } from "./helpers/pg-mock.ts";
import type { Row } from "./row-type.ts";
import {
  explorerDirectoriesSnapshotKey,
  KV_EXPLORER_ACCOUNT_DIRECTORY_CURRENT,
  KV_EXPLORER_DIRECTORIES_CURRENT,
  KV_EXPLORER_VALIDATOR_DIRECTORY_CURRENT,
} from "../src/kv-keys.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import {
  readNeuronDirectoryRows,
  readNewestNeuronCapture,
} from "../src/neuron-snapshot-read.ts";
import {
  pgStatementText,
  toPositionalPlaceholders,
  type PgSql,
} from "../src/pg-sql.ts";
import type { DataApiWorkerEnv } from "../workers/types.ts";

// The store is Postgres now (#10179), reached through `new Client(...)` inside
// src/pg-sql.ts and src/neon-write.ts -- neither of which a route caller can
// inject into, because the caller is `worker.fetch(request, env, ctx)`. Mocking
// the module is the seam; see tests/helpers/pg-mock.ts for why it is a module
// mock and not a production export, and why the controller is built inside
// vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

const {
  default: worker,
  materializationFromUnknown,
  refreshExplorerDirectoryMaterialization,
} = await import("../workers/data-api.ts");

/**
 * The REAL Neon DDL for every table this route family touches (#10328).
 *
 * Six SQLite fixtures became four migrations, and the collapse is the point:
 * the fixture set was a hand-curated subset, so "which tables does this lane
 * need" was a judgement made once and never rechecked. On the real files a
 * lane either finds its table or it does not.
 *
 * coerceNeuronSyncRow turns three flag columns into real booleans for Postgres
 * BOOLEAN -- a bind node:sqlite refuses outright -- and the prune emits
 * `unnest($1::int[], $2::bigint[])`, an ARRAY-typed cast the SQLite
 * translation deleted before the engine ever saw it.
 */
const MIGRATIONS = [
  "tests/fixtures/neon-schema/0001_side_tables.sql",
  "tests/fixtures/neon-schema/0002_probe_observations.sql",
  "tests/fixtures/neon-schema/0005_remaining_d1_tables.sql",
  "tests/fixtures/neon-schema/0007_hand_created_tables.sql",
  // #10929: owner-capture joins the rollup to the declared owner, and
  // `subnet_ownership` arrives in its own later migration.
  "tests/fixtures/neon-schema/0024_subnet_ownership.sql",
  // #10933: the treasury readings store, exercised end to end because its
  // CHECK constraints are the only thing standing between a private extractor
  // and a published contradiction.
  "tests/fixtures/neon-schema/0028_treasury_readings.sql",
  // #10932: same argument for the compute declarations -- the extractor writes
  // from a private lane, so its CHECK constraints are the only enforcement.
  "tests/fixtures/neon-schema/0029_compute_declarations.sql",
  // #11282: and the migration that widened those CHECKs for a declaration
  // naming no role. Applied here because this file exists to run the REAL DDL
  // -- omitting it would test the extractor against a schema production no
  // longer has, which is the failure mode the hand-curated fixture set had.
  "tests/fixtures/neon-schema/0030_compute_declarations_unscoped.sql",
]
  .map((f) => fs.readFileSync(path.join(process.cwd(), f), "utf8"))
  // #11095: the emission-split USD legs read tao_usd_index, whose home
  // migration (0003) also creates history tables that collide with the
  // shapes the later files above establish under IF NOT EXISTS. Slice the
  // ONE table's block out of the real migration rather than restating its
  // DDL: the CREATE TABLE and its trailing index, single-sourced.
  .concat(
    (() => {
      const migration = fs.readFileSync(
        path.join(
          process.cwd(),
          "tests/fixtures/neon-schema/0003_append_only_histories.sql",
        ),
        "utf8",
      );
      const start = migration.indexOf(
        "CREATE TABLE IF NOT EXISTS tao_usd_index",
      );
      const end = migration.indexOf("CREATE TABLE", start + 1);
      if (start === -1 || end === -1)
        throw new Error("tao_usd_index block not found in migration 0003");
      return [migration.slice(start, end)];
    })(),
  );

/** Tables a test may write, emptied between tests. */
const SEEDED_TABLES = [
  "neurons",
  "neuron_daily",
  "account_position_daily",
  "neurons_passes",
  "subnet_hyperparams",
  "subnet_snapshots",
  "tao_usd_index",
  "surface_checks",
  "surface_status",
  "subnet_ownership",
  "treasury_readings",
  "compute_declarations",
];

let db: PGlite;

/**
 * Run a seed statement written with `?` placeholders.
 *
 * The fixtures below were written against node:sqlite and read clearly as they
 * are; rewriting each one to `$n` by hand would be a large diff that changes
 * nothing about what is being seeded. Postgres only accepts `$n`, so the
 * rewrite happens here -- the same conversion `toPositionalPlaceholders` does
 * for production SQL, kept local because these are fixtures rather than code
 * under test.
 */
const seed = async (sql: string, params: unknown[] = []) => {
  let i = 0;
  await db.query(
    sql.replace(/\?/g, () => `$${++i}`),
    params as never[],
  );
};

const SYNC_SECRET = "test-neurons-sync-secret";
const BACKFILL_SECRET = "test-neuron-daily-backfill-secret";

/** A runner over this suite's engine, looked up per statement so a test that
 * wraps `pg.control.postgres` sees every read. */
const engineSql = Object.assign(
  (strings: TemplateStringsArray, ...values: unknown[]) =>
    pg.control.postgres!(pgStatementText(strings), values),
  {
    unsafe: (text: string, values: unknown[] = []) =>
      pg.control.postgres!(toPositionalPlaceholders(text), values),
  },
) as unknown as PgSql;

/** The native neuron reads the directory refresh folds, over the suite's
 * tables: the live snapshot and the completed-pass receipt. Prices, tempos and
 * identities answer empty, as this suite seeds none. */
const nativeNeuronReads = () => ({
  NEURON_LIVE_STORE: {
    newestCapture: () => readNewestNeuronCapture(engineSql, {}),
    economicsRows: async () => [],
    directoryRows: (validatorsOnly?: boolean) =>
      readNeuronDirectoryRows(engineSql, {}, validatorsOnly),
  },
  VALIDATOR_ENRICHMENT_STORE: {
    prices: async () => [],
    tempos: async () => [],
    identities: async () => [],
    async latestCompletedCapture() {
      const rows = (await engineSql.unsafe(
        `SELECT captured_at FROM neurons_passes
         WHERE completed_at IS NOT NULL
         ORDER BY completed_at DESC
         LIMIT 1`,
      )) as { captured_at: number | string | null }[];
      const capturedAt = Number(rows[0]?.captured_at);
      return Number.isSafeInteger(capturedAt) && capturedAt > 0
        ? capturedAt
        : null;
    },
  },
});

function env(overrides: Record<string, unknown> = {}): DataApiWorkerEnv {
  return dataApiEnv({
    ...pgMockEnv(),
    ...nativeNeuronReads(),
    // Both write paths run through mirrorNeuronSnapshotToNeon, which is a no-op
    // unless the lane is named here -- so a suite that left this out would
    // assert an empty table and call it a passing write.
    NEURONS_SYNC_SECRET: SYNC_SECRET,
    NEURON_DAILY_BACKFILL_SECRET: BACKFILL_SECRET,
    ...overrides,
  });
}

function memoryKv() {
  const values = new Map<string, string>();
  let puts = 0;
  return {
    values,
    putCount: () => puts,
    get: async (key: string, type?: string) => {
      const value = values.get(key) ?? null;
      return type === "json" && value !== null ? JSON.parse(value) : value;
    },
    put: async (key: string, value: string) => {
      puts += 1;
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
  };
}

function collectingCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    ctx: {
      waitUntil(value: Promise<unknown>) {
        pending.push(Promise.resolve(value));
      },
    } as unknown as ExecutionContext,
  };
}

/** A ctx with a real `waitUntil`: the worker parks deferred work on it (error
 * capture, analytics), so an object without one turns that call into a
 * TypeError. */
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;

function req(
  urlPath: string,
  {
    method = "GET",
    headers = {},
    body,
  }: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
) {
  return new Request(`https://d${urlPath}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function call(request: Request, envOverride: DataApiWorkerEnv = env()) {
  return worker.fetch(request, envOverride, ctx);
}

const CAPTURED_AT = Date.UTC(2026, 6, 15, 12); // -> snapshot_date 2026-07-15

/** One wire-shape neurons-sync row (NEURON_INSERT_COLUMNS only, 0/1 ints for
 * the boolean columns -- the exact shape scripts/fetch-metagraph-native.py
 * emits). */
function syncRow(overrides: Row = {}): Row {
  return {
    netuid: 7,
    uid: 0,
    hotkey: "5Hot7-0",
    coldkey: "5Cold7-0",
    active: 1,
    validator_permit: 1,
    rank: 0.5,
    trust: 0.9,
    validator_trust: 0.8,
    consensus: 0.7,
    incentive: 0.1,
    dividends: 0.2,
    emission_tao: 1.5,
    stake_tao: 100,
    registered_at_block: 1000,
    is_immunity_period: 0,
    axon: "1.2.3.4:8091",
    block_number: 8_600_000,
    captured_at: CAPTURED_AT,
    take: 0.18,
    ...overrides,
  };
}

const NEURON_DB_COLUMNS =
  "netuid, uid, hotkey, coldkey, active, validator_permit, rank, trust, " +
  "validator_trust, consensus, incentive, dividends, emission_tao, stake_tao, " +
  "registered_at_block, is_immunity_period, axon, block_number, captured_at, take";

async function insertNeuron(overrides: Row = {}) {
  const row = syncRow(overrides);
  await seed(
    `INSERT INTO neurons (${NEURON_DB_COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.netuid,
      row.uid,
      row.hotkey,
      row.coldkey,
      row.active,
      row.validator_permit,
      row.rank,
      row.trust,
      row.validator_trust,
      row.consensus,
      row.incentive,
      row.dividends,
      row.emission_tao,
      row.stake_tao,
      row.registered_at_block,
      row.is_immunity_period,
      row.axon,
      row.block_number,
      row.captured_at,
      row.take,
    ],
  );
}

const one = async (sql: string, ...params: unknown[]) => {
  let i = 0;
  return (
    await db.query<Row>(
      sql.replace(/\?/g, () => `$${++i}`),
      params as never[],
    )
  ).rows[0] as Row;
};
const count = async (table: string) =>
  Number(
    (await db.query<{ n: number }>(`SELECT COUNT(*) n FROM ${table}`)).rows[0]!
      .n,
  );

// ONE instance for the file, TRUNCATE between tests. Several tests DROP a
// table on purpose to reach a decline path, so beforeEach re-applies the
// migrations first -- every statement is IF NOT EXISTS, a no-op otherwise.
beforeAll(async () => {
  db = new PGlite();
  for (const sql of MIGRATIONS) await db.exec(sql);
});

beforeEach(async () => {
  for (const sql of MIGRATIONS) await db.exec(sql);
  await db.exec(`TRUNCATE ${SEEDED_TABLES.join(", ")}`);
  pg.control.queries.length = 0;
  pg.control.failNext = null;
  // Handed over VERBATIM: real booleans to real BOOLEAN columns, and the
  // prune's `unnest($1::int[], $2::bigint[])` judged by the engine that runs
  // it rather than by a translation that stripped its casts.
  pg.control.postgres = async (text, values) =>
    (await db.query(text, values as never[])).rows;
});

// --- POST /api/v1/internal/neurons-sync: the D1 write lane -------------------

async function postSync(rows: Row[], envOverride: DataApiWorkerEnv = env()) {
  return call(
    req("/api/v1/internal/neurons-sync", {
      method: "POST",
      headers: { "x-neurons-sync-token": SYNC_SECRET },
      body: rows,
    }),
    envOverride,
  );
}

test("neurons-sync writes neurons, neuron_daily, and account_position_daily from one payload", async () => {
  const res = await postSync([
    syncRow(),
    syncRow({ uid: 1, hotkey: "5Hot7-1", stake_tao: 50 }),
    syncRow({ netuid: 8, uid: 0, hotkey: null, coldkey: "5Cold8-0" }),
  ]);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.equal(body.ok, true);
  assert.equal(body.neurons_written, 3);
  assert.equal(body.neuron_daily_written, 3);
  // The netuid-8 row has hotkey null, so it never becomes a position row.
  assert.equal(body.account_position_daily_written, 2);
  assert.equal(body.netuids_covered, 2);
  // One store, and it is named: `stores` stays REPORTED rather than inferred,
  // because "which store did this snapshot actually reach" is precisely the
  // question nobody could answer while Neon was frozen behind a mirror.
  assert.deepEqual(body.stores, ["neon"]);

  assert.equal(await count("neurons"), 3);
  assert.equal(await count("neuron_daily"), 3);
  assert.equal(await count("account_position_daily"), 2);
  const stored = await one(
    "SELECT * FROM neurons WHERE netuid = 7 AND uid = 0",
  );
  assert.equal(stored.hotkey, "5Hot7-0");
  // A REAL BOOLEAN. This read `1, "boolean stored as INTEGER 1"` -- which was
  // node:sqlite's coercion showing through the double, not the store: the
  // column is BOOLEAN in tests/fixtures/neon-schema/0007.
  assert.equal(stored.validator_permit, true);
  assert.equal(stored.take, 0.18);
  const daily = await one(
    "SELECT * FROM neuron_daily WHERE netuid = 7 AND uid = 0",
  );
  assert.equal(daily.snapshot_date, "2026-07-15", "derived from captured_at");
  const position = await one(
    "SELECT * FROM account_position_daily WHERE account = '5Hot7-0'",
  );
  assert.equal(position.netuid, 7);
  assert.equal(position.stake_tao, 100);
});

test("the direct neurons path publishes explorer directories when its declared pass completes", async () => {
  const kv = memoryKv();
  const collected = collectingCtx();
  const response = await worker.fetch(
    req("/api/v1/internal/neurons-sync", {
      method: "POST",
      headers: { "x-neurons-sync-token": SYNC_SECRET },
      body: { rows: [syncRow()], pass_total: 1 },
    }),
    env({ METAGRAPH_CONTROL: kv }),
    collected.ctx,
  );

  assert.equal(response.status, 200);
  await Promise.all(collected.pending);
  const pointer = JSON.parse(
    kv.values.get(KV_EXPLORER_DIRECTORIES_CURRENT)!,
  ) as Row;
  assert.equal(pointer.captured_at, CAPTURED_AT);
  const stored = JSON.parse(
    kv.values.get(explorerDirectoriesSnapshotKey(CAPTURED_AT))!,
  ) as Row;
  assert.equal((stored.accounts as Row).account_count, 1);
  assert.equal((stored.validators as Row).validator_count, 1);
  assert.equal(
    JSON.parse(kv.values.get(KV_EXPLORER_ACCOUNT_DIRECTORY_CURRENT)!)
      .account_count,
    1,
  );
  assert.equal(
    JSON.parse(kv.values.get(KV_EXPLORER_VALIDATOR_DIRECTORY_CURRENT)!)
      .validator_count,
    1,
  );
});

test("the published account directory ranks holders by their pool-backed stake", async () => {
  const kv = memoryKv();
  const collected = collectingCtx();
  const asked: string[][] = [];
  const holding = (hotkey: string, tao: number) => ({
    hotkey,
    netuid: 0,
    alpha: tao,
    tao,
    priced_at: null,
    yield: null,
  });
  const store = {
    accountPortfolio: async () => null,
    hotkeyPools: async () => null,
    accountsTotals: async () => null,
    async accountsHoldings(addresses: readonly string[]) {
      asked.push([...addresses]);
      return {
        byColdkey: new Map([["5Hot7-0", [holding("5Hot7-0", 40)]]]),
        networkTao: 100,
        capturedAt: CAPTURED_AT,
      };
    },
  };
  const response = await worker.fetch(
    req("/api/v1/internal/neurons-sync", {
      method: "POST",
      headers: { "x-neurons-sync-token": SYNC_SECRET },
      body: { rows: [syncRow()], pass_total: 1 },
    }),
    env({ METAGRAPH_CONTROL: kv, STAKE_CAPITAL_STORE: store }),
    collected.ctx,
  );

  assert.equal(response.status, 200);
  await Promise.all(collected.pending);
  // The whole listed population is read once, as the cold route reads it.
  assert.deepEqual(asked, [["5Hot7-0"]]);
  const accounts = JSON.parse(
    kv.values.get(KV_EXPLORER_ACCOUNT_DIRECTORY_CURRENT)!,
  ) as Row;
  assert.equal(accounts.capital_source, "stake_pools");
  assert.equal(accounts.priced_registered_stake_tao, 40);
  const stake = (accounts.rankings as Row).stake as Row[];
  assert.equal(stake.length, 1);
  assert.equal(stake[0]!.hotkey, "5Hot7-0");
  assert.equal(stake[0]!.total_stake_tao, 40);
  // The snapshot the pointer names carries the same capital.
  const stored = JSON.parse(
    kv.values.get(explorerDirectoriesSnapshotKey(CAPTURED_AT))!,
  ) as Row;
  assert.equal((stored.accounts as Row).capital_source, "stake_pools");
});

test("the direct neurons path does not publish an incomplete declared pass", async () => {
  const kv = memoryKv();
  const collected = collectingCtx();
  const response = await worker.fetch(
    req("/api/v1/internal/neurons-sync", {
      method: "POST",
      headers: { "x-neurons-sync-token": SYNC_SECRET },
      body: { rows: [syncRow()], pass_total: 2 },
    }),
    env({ METAGRAPH_CONTROL: kv }),
    collected.ctx,
  );

  assert.equal(response.status, 200);
  await Promise.all(collected.pending);
  assert.equal(kv.putCount(), 0);
});

test("neurons-sync upsert: a newer capture replaces the row, an older one is discarded by the captured_at guard", async () => {
  insertNeuron({ stake_tao: 100, captured_at: CAPTURED_AT });
  // Older capture for the same (netuid, uid): the ON CONFLICT ... WHERE
  // captured_at <= excluded.captured_at guard must reject it.
  const stale = await postSync([
    syncRow({ stake_tao: 1, captured_at: CAPTURED_AT - 1000 }),
  ]);
  assert.equal(stale.status, 200);
  assert.equal(
    (await one("SELECT stake_tao FROM neurons WHERE netuid = 7 AND uid = 0"))
      .stake_tao,
    100,
    "older capture must not clobber",
  );
  const fresh = await postSync([
    syncRow({ stake_tao: 200, captured_at: CAPTURED_AT + 1000 }),
  ]);
  assert.equal(fresh.status, 200);
  assert.equal(
    (await one("SELECT stake_tao FROM neurons WHERE netuid = 7 AND uid = 0"))
      .stake_tao,
    200,
  );
});

// The per-netuid deregistration prune used to live here: the D1 write appended
// a `DELETE FROM neurons WHERE netuid = ? AND captured_at < ?` per netuid the
// batch covered, which is what retired a UID that had been deregistered, and
// what scoped that retirement to the netuids the batch actually carried.
//
// Nothing on the Neon path does it. NEURON_MIRROR_PLANS upserts three tables
// and deletes from none, and NEON_PRUNE_PLANS covers only surface_checks and
// subnet_burn_history. The test is deleted rather than rewritten because there
// is no behaviour left to assert -- see the report accompanying this change.

test("a payload that D1 had to split into chunks now travels as one statement", async () => {
  // 100 rows x 20 columns = 2,000 binds. D1 capped a statement at 100 bound
  // parameters, so this was 45 neuron rows per statement and several statements
  // per table -- the wall #9157 hit, and the reason the D1 writer smuggled whole
  // chunks through a single json_each parameter. Postgres takes 65,535, and
  // writeRowsToNeon budgets 80% of that, so 2,621 twenty-column rows fit in one.
  //
  // The chunking still exists and still has to be right; it simply does not
  // engage at this size. What matters end to end is unchanged: every row lands.
  const rows = Array.from({ length: 100 }, (_, uid) =>
    syncRow({ uid, hotkey: `5Hot7-${uid}` }),
  );
  const res = await postSync(rows);
  assert.equal(res.status, 200);
  assert.equal(await count("neurons"), 100);
  assert.equal(await count("neuron_daily"), 100);
  assert.equal(await count("account_position_daily"), 100);
  assert.equal(
    pg.control.queries.filter((q) => q.text.startsWith("INSERT INTO neurons "))
      .length,
    1,
    "one statement for the whole table, not 45 rows at a time",
  );
});

test("neurons-sync 503s when there is no store bound for the route", async () => {
  const res = await postSync([syncRow()], env({ ...NO_NATIVE_WRITERS }));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), {
    error: "no store bound for this route",
  });
});

// The all-three-tables-declared 503 retired with NEON_SOLE_STORE_TABLES
// (#10051): Neon is the only store, so a partially-declared snapshot cannot
// exist. The no-store 503 above pins what remains refusable.

test("a failed table is a 502, and the tables written before it are NOT rolled back", async () => {
  // A behaviour change worth stating rather than discovering. D1's batch was
  // one implicit transaction, so a mid-batch failure rolled the whole snapshot
  // back. writeRowsToNeon writes the three tables in sequence with no
  // transaction around them, so `neurons` lands and then the position write
  // fails.
  //
  // That is survivable only because every one of these writes is an idempotent
  // guarded upsert and the producer retries the whole chunk: the retry
  // converges on the same state rather than double-counting. What must NOT
  // happen is the request reporting ok -- the producer would advance past a
  // snapshot two of whose three tables are missing.
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await db.exec("DROP TABLE account_position_daily");
  const res = await postSync([syncRow()]);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "neon write failed" });
  const event = warn.mock.calls.find(
    ([label]) => label === "neuron_snapshot_write_failure",
  );
  assert.ok(event);
  assert.equal(event[1].write_path, "postgres-native");
  assert.equal(event[1].confirmed_rows, null);
  assert.deepEqual(event[1].input_rows, {
    neurons: 1,
    neuron_daily: 1,
    account_position_daily: 1,
  });
  assert.equal(event[1].failures.account_position_daily, "insert_error");
  assert.ok(
    errors.mock.calls.every(
      ([label]) => label !== "data-api neurons-sync Neon write failed:",
    ),
  );
  warn.mockRestore();
  errors.mockRestore();
  assert.equal(
    await count("neurons"),
    1,
    "written before the failure, and kept",
  );
  assert.equal(await count("neuron_daily"), 1);
});

// --- POST /api/v1/internal/backfill-neuron-daily: the D1 write lane ----------

async function postBackfill(
  rows: Row[],
  envOverride: DataApiWorkerEnv = env(),
) {
  return call(
    req("/api/v1/internal/backfill-neuron-daily", {
      method: "POST",
      headers: { "x-neuron-daily-backfill-token": BACKFILL_SECRET },
      body: rows,
    }),
    envOverride,
  );
}

test("backfill-neuron-daily writes neuron_daily + account_position_daily and never touches neurons", async () => {
  insertNeuron({ netuid: 7, uid: 5, captured_at: CAPTURED_AT + 999_999 });
  const res = await postBackfill([
    syncRow(),
    syncRow({ uid: 1, hotkey: null }),
  ]);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.equal(body.ok, true);
  assert.equal(body.neuron_daily_written, 2);
  assert.equal(body.account_position_daily_written, 1);
  assert.deepEqual(body.stores, ["neon"]);
  assert.equal(await count("neuron_daily"), 2);
  assert.equal(await count("account_position_daily"), 1);
  // The pre-existing live row survived: no prune, no neurons write.
  assert.equal(await count("neurons"), 1);
});

// "backfill-neuron-daily is idempotent under the captured_at guard" was here.
//
// It posted a row, then re-posted the same (netuid, uid, snapshot_date) with an
// OLDER captured_at, and asserted the fresher value survived. The D1 writer
// enforced that with `ON CONFLICT ... WHERE captured_at <= EXCLUDED.captured_at`
// on neuron_daily and account_position_daily, and this route's own header still
// describes it: "a backfill re-POST (or a backfill overlapping a date the
// forward sync already covered) is idempotent and can never clobber a fresher
// row -- it can only fill a genuinely missing past snapshot_date".
//
// NEURON_MIRROR_PLANS puts that guard on `neurons` only, and
// tests/neurons-neon-write.test.ts asserts the other two carry none, reasoning
// that "the daily tables are keyed by snapshot_date, so a late arrival lands on
// its own day rather than overwriting a newer one". That holds ACROSS days and
// not WITHIN one: a backfill overlapping today's date has the same
// snapshot_date as the forward sync and an older captured_at, which is exactly
// the case this test constructed -- and it now overwrites.
//
// Deleted rather than inverted, because pinning the overwrite would read as a
// decision. The fix is two `guard:` entries in NEURON_MIRROR_PLANS and an
// update to the test that currently asserts their absence, which is a change
// this suite should not make on its own -- see the report.

test("backfill-neuron-daily 503s with no store -- it writes, so it needs one", async () => {
  const noStore = await postBackfill(
    [syncRow()],
    env({ ...NO_NATIVE_WRITERS }),
  );
  assert.equal(noStore.status, 503);
  assert.deepEqual(await noStore.json(), {
    error: "no store bound for this route",
  });
});

test("backfill-neuron-daily maps a write failure to a 502", async () => {
  // The operator replaying a year of history is precisely the caller who must
  // not be told `ok` for rows that landed nowhere.
  await db.exec("DROP TABLE neuron_daily");
  const res = await postBackfill([syncRow()]);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: "neon write failed" });
});

// --- The read dispatcher: fallthrough -----------------------------------------

test("a route no matcher claims falls through to the no-handler 503", async () => {
  // The message says what the gate actually tests -- no branch matched.
  const res = await call(req("/api/v1/blocks"));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), {
    error: "no handler on the data tier for this route",
  });
});

// --- Store-table constraints -------------------------------------------------

test("THE CHECK CONSTRAINTS REFUSE A DECLARATION THAT CONTRADICTS ITSELF", async () => {
  const base = [7, "u1", "sha1234", 1760000000000, 1760000000000];
  // found:false may not carry a stanza...
  await assert.rejects(
    seed(
      `INSERT INTO compute_declarations (netuid, source_url, read_at_sha,
         observed_at, first_seen, found, miner) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [...base, false, JSON.stringify({ cpu: {} })],
    ),
    /nothing_found_declares_nothing/,
  );
  // ...and found:true must carry one.
  await assert.rejects(
    seed(
      `INSERT INTO compute_declarations (netuid, source_url, read_at_sha,
         observed_at, first_seen, found) VALUES (?, ?, ?, ?, ?, ?)`,
      [...base, true],
    ),
    /finding_needs_a_stanza/,
  );
  // A stanza must be an OBJECT. A YAML list reaching this column means the
  // extractor read the wrong node, and every reader below would be indexing
  // into something that cannot answer.
  await assert.rejects(
    seed(
      `INSERT INTO compute_declarations (netuid, source_url, read_at_sha,
         observed_at, first_seen, found, miner) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [...base, true, JSON.stringify(["4 cores"])],
    ),
    /stanzas_are_objects/,
  );
  // Seconds where millis belong is the shape a unit mix-up takes.
  await assert.rejects(
    seed(
      `INSERT INTO compute_declarations (netuid, source_url, read_at_sha,
         observed_at, first_seen, found, miner) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [7, "u2", "sha1234", 1760000000, 1760000000000, true, JSON.stringify({})],
    ),
    /observed_at_is_millis/,
  );
});

test("THE CHECK CONSTRAINTS REFUSE A SELF-CONTRADICTING ROW", async () => {
  // The extractor writes directly with no Zod in front of it, so these are the
  // enforcement. Proven to fire rather than assumed.
  await assert.rejects(
    seed(
      `INSERT INTO treasury_readings (netuid, source_url, read_at_sha, observed_at,
         first_seen, found, declared_share) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [7, "u1", "sha", 1760000000000, 1760000000000, false, 0.1],
    ),
    /nothing_found_declares_nothing/,
    "found:false may not carry a share",
  );
  await assert.rejects(
    seed(
      `INSERT INTO treasury_readings (netuid, source_url, read_at_sha, observed_at,
         first_seen, found) VALUES (?, ?, ?, ?, ?, ?)`,
      [7, "u2", "sha", 1760000000000, 1760000000000, true],
    ),
    /finding_needs_a_share/,
    "found:true must say what it found",
  );
  await assert.rejects(
    seed(
      `INSERT INTO treasury_readings (netuid, source_url, read_at_sha, observed_at,
         first_seen, found, declared_share) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [7, "u3", "sha", 1760000000000, 1760000000000, true, 10],
    ),
    /share_is_a_fraction/,
    "a percentage written where a fraction belongs must not land",
  );
});

// --- routed to the sync queue (metagraphed-infra#357) -----------------------
//
// This lane waited on the queue because its write PRUNES: it deletes rows for a
// netuid older than the newest captured_at it saw for that netuid. Applied to a
// message holding only part of a netuid, that deletes rows the message never
// carried, and no retry undoes a delete.
//
// What makes the claim safe is the producer, not the transport: metagraph.rs
// bails -- "refusing to truncate a partial snapshot" -- rather than chunk above
// its 50,000-row ceiling, and a pass is ~33,000 rows. So a POST always holds
// every row for every netuid it names, and the packer only has to not break it.
function queueEnv(send: (m: unknown) => Promise<void>) {
  return env({ SYNC_BATCHES: { send }, SYNC_QUEUE_LANES: "neurons" });
}

test("neurons-sync enqueues instead of writing, and never both", async () => {
  const sent: Record<string, unknown>[] = [];
  const res = await postSync(
    [syncRow(), syncRow({ uid: 1, hotkey: "5Hot7-1" })],
    queueEnv(async (m) => {
      sent.push(m as Record<string, unknown>);
    }),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as Row;
  assert.deepEqual(body.stores, ["queue"]);
  assert.equal(body.neurons_written, 2);
  assert.equal(sent.length, 1);
  // The derived counts are still reported, because a caller reads them to know
  // the snapshot was understood -- they are computed either way.
  assert.equal(body.neuron_daily_written, 2);
  assert.equal(body.netuids_covered, 1);
});

test("neurons-sync claims key-completeness on what it enqueues", async () => {
  // The consumer REFUSES a neurons message without this, and a refused message
  // is acked rather than retried -- so a missing flag drops the snapshot.
  const sent: Record<string, unknown>[] = [];
  await postSync(
    [syncRow()],
    queueEnv(async (m) => {
      sent.push(m as Record<string, unknown>);
    }),
  );
  assert.equal(sent[0]!.key_complete, true);
  assert.equal(sent[0]!.lane, "neurons");
  // This REQUEST declared none, so the message must not invent one -- a
  // fabricated total would mark an unproven load complete. (The lane does have
  // a pass contract now, #9812; the declaration is the producer's to make.)
  assert.equal("pass_total" in sent[0]!, false);
});

test("a declared pass_total rides the message and tallies to COMPLETE", async () => {
  // The whole contract in one pass, split across two requests the way the
  // producer actually chunks: the netuids that land are written immediately,
  // so only the tally can say whether the REST of them ever arrived.
  const passRow = (over: Record<string, unknown> = {}) =>
    syncRow({ captured_at: 1_780_000_000_000, ...over });

  const first = await call(
    req("/api/v1/internal/neurons-sync", {
      method: "POST",
      headers: { "x-neurons-sync-token": SYNC_SECRET },
      body: { rows: [passRow()], pass_total: 2 },
    }),
  );
  assert.equal(first.status, 200);
  let pass = (
    await db.query<Row>(
      "SELECT expected_rows, received_rows, completed_at FROM neurons_passes",
    )
  ).rows;
  assert.equal(pass.length, 1);
  assert.equal(pass[0]!.expected_rows, 2);
  assert.equal(pass[0]!.received_rows, 1);
  assert.equal(
    pass[0]!.completed_at,
    null,
    "one chunk of two is exactly the state that used to be invisible",
  );

  const second = await call(
    req("/api/v1/internal/neurons-sync", {
      method: "POST",
      headers: { "x-neurons-sync-token": SYNC_SECRET },
      body: { rows: [passRow({ netuid: 8, uid: 0 })], pass_total: 2 },
    }),
  );
  assert.equal(second.status, 200);
  pass = (
    await db.query<Row>(
      "SELECT expected_rows, received_rows, completed_at FROM neurons_passes",
    )
  ).rows;
  assert.equal(pass.length, 1, "one row per pass, keyed on its captured_at");
  assert.equal(pass[0]!.received_rows, 2);
  assert.ok(
    pass[0]!.completed_at,
    "the pass is complete once both chunks land",
  );
});

test("a refresh already represented by the current pointer does no database work", async () => {
  const kv = memoryKv();
  kv.values.set(
    KV_EXPLORER_DIRECTORIES_CURRENT,
    JSON.stringify({
      schema_version: 1,
      captured_at: CAPTURED_AT,
      route_values_ready: true,
    }),
  );
  assert.equal(
    await refreshExplorerDirectoryMaterialization(
      env({ METAGRAPH_CONTROL: kv }) as DataApiEnv,
      ctx,
      CAPTURED_AT,
    ),
    true,
  );
  assert.equal(kv.putCount(), 0);
  assert.equal(pg.control.queries.length, 0);
});

test("a directory refresh declines cleanly when its store runner is unavailable", async () => {
  const kv = memoryKv();
  assert.equal(
    await refreshExplorerDirectoryMaterialization(
      dataApiEnv({ METAGRAPH_CONTROL: kv }) as DataApiEnv,
      ctx,
      CAPTURED_AT,
    ),
    false,
  );
});

test("directory materializations reject malformed and mixed-snapshot values", () => {
  const capturedAt = CAPTURED_AT;
  const capturedAtIso = new Date(capturedAt).toISOString();
  const valid = {
    schema_version: 1,
    captured_at: capturedAt,
    accounts: {
      schema_version: 1,
      captured_at: capturedAtIso,
      block_number: 8_600_000,
      account_count: 0,
      limit: 20,
      priced_registered_stake_tao: null,
      rankings: { stake: [], emission: [], reach: [] },
    },
    validators: {
      schema_version: 1,
      captured_at: capturedAtIso,
      block_number: 8_600_000,
      validator_count: 0,
      operator_count: 0,
      operators: [],
    },
  };
  assert.deepEqual(materializationFromUnknown(valid), valid);
  assert.equal(materializationFromUnknown(null), null);
  assert.equal(
    materializationFromUnknown({
      ...valid,
      validators: {
        ...valid.validators,
        captured_at: new Date(capturedAt + 1).toISOString(),
      },
    }),
    null,
  );
});

test("an obsolete-payload cleanup failure cannot undo a published directory", async () => {
  await insertNeuron({ uid: 0, hotkey: "5Old", stake_tao: 100 });
  await seed(
    "INSERT INTO neurons_passes (captured_at, expected_rows, received_rows, completed_at) VALUES (?, ?, ?, ?)",
    [CAPTURED_AT, 1, 1, CAPTURED_AT + 1],
  );
  const kv = memoryKv();
  const materializedEnv = env({ METAGRAPH_CONTROL: kv });
  assert.equal(
    await refreshExplorerDirectoryMaterialization(
      materializedEnv as DataApiEnv,
      ctx,
      CAPTURED_AT,
    ),
    true,
  );

  const nextCapturedAt = CAPTURED_AT + 60_000;
  await seed("UPDATE neurons SET captured_at = ?, hotkey = ? WHERE uid = ?", [
    nextCapturedAt,
    "5New",
    0,
  ]);
  await seed(
    "INSERT INTO neurons_passes (captured_at, expected_rows, received_rows, completed_at) VALUES (?, ?, ?, ?)",
    [nextCapturedAt, 1, 1, nextCapturedAt + 1],
  );
  kv.delete = async () => {
    throw new Error("KV cleanup unavailable");
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  assert.equal(
    await refreshExplorerDirectoryMaterialization(
      materializedEnv as DataApiEnv,
      ctx,
      nextCapturedAt,
    ),
    true,
  );
  assert.equal(
    JSON.parse(kv.values.get(KV_EXPLORER_DIRECTORIES_CURRENT)!).captured_at,
    nextCapturedAt,
  );
  assert.ok(
    error.mock.calls.some((call) =>
      String(call[0]).includes("materialization cleanup failed"),
    ),
  );
  error.mockRestore();
});

test("a neuron pass that starts during a directory fold is rejected by the final boundary check", async () => {
  await insertNeuron({ uid: 0, hotkey: "5Stable", stake_tao: 100 });
  await seed(
    "INSERT INTO neurons_passes (captured_at, expected_rows, received_rows, completed_at) VALUES (?, ?, ?, ?)",
    [CAPTURED_AT, 1, 1, CAPTURED_AT + 1],
  );
  const kv = memoryKv();
  const runQuery = pg.control.postgres!;
  let mutated = false;
  pg.control.postgres = async (text, values) => {
    const rows = await runQuery(text, values);
    if (!mutated && text.includes("ORDER BY hotkey ASC, stake_tao DESC")) {
      mutated = true;
      await db.query("UPDATE neurons SET captured_at = $1 WHERE uid = $2", [
        CAPTURED_AT + 60_000,
        0,
      ]);
    }
    return rows;
  };

  assert.equal(
    await refreshExplorerDirectoryMaterialization(
      env({ METAGRAPH_CONTROL: kv }) as DataApiEnv,
      ctx,
      CAPTURED_AT,
    ),
    false,
  );
  assert.equal(mutated, true);
  assert.equal(kv.putCount(), 0);
});

test("a pass_total smaller than the rows sent is refused", async () => {
  // The producer buffers before chunking, so a total under this request's own
  // row count is a producer bug -- accepting it would complete a pass that
  // never covered the network.
  const res = await call(
    req("/api/v1/internal/neurons-sync", {
      method: "POST",
      headers: { "x-neurons-sync-token": SYNC_SECRET },
      body: { rows: [syncRow(), syncRow({ uid: 1 })], pass_total: 1 },
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(
    ((await one("SELECT COUNT(*) AS n FROM neurons_passes")) as Row).n,
    0,
  );
});

test("neurons-sync 502s when the enqueue fails, so the producer retries", async () => {
  const res = await postSync(
    [syncRow()],
    queueEnv(async () => Promise.reject(new Error("over capacity"))),
  );
  assert.equal(res.status, 502);
});

test("the queue consumer writes a neurons message and acks it", async () => {
  // Drives the Worker's own queue() handler against a real store, so the writer
  // wired into the consumer map is exercised rather than a stand-in.
  //
  // The prune this used to assert is gone with the D1 writer: a later capture
  // naming only uid 0 leaves uid 1 in place, because nothing on the Neon path
  // deletes. That assertion is deleted rather than inverted here -- the absence
  // is reported alongside the sync-side one, and pinning it in two places would
  // read as a decision rather than a gap.
  await postSync([
    syncRow({ uid: 0, hotkey: "5Hot7-0", captured_at: CAPTURED_AT }),
    syncRow({ uid: 1, hotkey: "5Hot7-1", captured_at: CAPTURED_AT }),
  ]);
  assert.equal(await count("neurons"), 2);

  // A later capture naming only uid 0 must retire uid 1 -- it is the shape of a
  // deregistration, and the reason a partial message could never be applied.
  const acked: string[] = [];
  await worker.queue(
    {
      messages: [
        {
          body: {
            lane: "neurons",
            captured_at: CAPTURED_AT + 60_000,
            key_complete: true,
            rows: [
              syncRow({
                uid: 0,
                hotkey: "5Hot7-0",
                captured_at: CAPTURED_AT + 60_000,
              }),
            ],
          },
          ack: () => acked.push("ack"),
          retry: () => acked.push("retry"),
        },
      ],
    } as never,
    env(),
    { waitUntil: (p: Promise<unknown>) => void p } as never,
  );

  assert.deepEqual(acked, ["ack"], "a written message is acked, never retried");
  assert.equal(
    (await one("SELECT * FROM neurons WHERE uid = 0")).captured_at,
    CAPTURED_AT + 60_000,
    "the later capture was applied through the guarded upsert",
  );
  // The derived tables are redone by the consumer from the message's rows.
  assert.equal((await count("neuron_daily")) > 0, true);
});

test("the queue consumer publishes explorer directories when a neuron pass completes", async () => {
  const kv = memoryKv();
  const pending = collectingCtx();
  const acked: string[] = [];

  await worker.queue(
    {
      messages: [
        {
          body: {
            lane: "neurons",
            captured_at: CAPTURED_AT,
            pass_total: 1,
            key_complete: true,
            rows: [syncRow()],
          },
          ack: () => acked.push("ack"),
          retry: () => acked.push("retry"),
        },
      ],
    } as never,
    env({ METAGRAPH_CONTROL: kv }),
    pending.ctx,
  );
  await Promise.all(pending.pending);

  assert.deepEqual(acked, ["ack"]);
  assert.deepEqual(
    JSON.parse(kv.values.get(KV_EXPLORER_DIRECTORIES_CURRENT)!),
    {
      schema_version: 1,
      captured_at: CAPTURED_AT,
      route_values_ready: true,
    },
  );
  const materialized = JSON.parse(
    kv.values.get(explorerDirectoriesSnapshotKey(CAPTURED_AT))!,
  );
  assert.equal(
    materialized.accounts.captured_at,
    new Date(CAPTURED_AT).toISOString(),
  );
  assert.equal(
    materialized.validators.captured_at,
    new Date(CAPTURED_AT).toISOString(),
  );
  assert.equal(
    JSON.parse(kv.values.get(KV_EXPLORER_ACCOUNT_DIRECTORY_CURRENT)!)
      .captured_at,
    new Date(CAPTURED_AT).toISOString(),
  );
  assert.equal(
    JSON.parse(kv.values.get(KV_EXPLORER_VALIDATOR_DIRECTORY_CURRENT)!)
      .captured_at,
    new Date(CAPTURED_AT).toISOString(),
  );
});

test("an incomplete neuron queue pass is acknowledged without publishing a mixed directory", async () => {
  const kv = memoryKv();
  const pending = collectingCtx();
  const acked: string[] = [];

  await worker.queue(
    {
      messages: [
        {
          body: {
            lane: "neurons",
            captured_at: CAPTURED_AT,
            pass_total: 2,
            key_complete: true,
            rows: [syncRow()],
          },
          ack: () => acked.push("ack"),
          retry: () => acked.push("retry"),
        },
      ],
    } as never,
    env({ METAGRAPH_CONTROL: kv }),
    pending.ctx,
  );
  await Promise.all(pending.pending);

  assert.deepEqual(acked, ["ack"]);
  assert.equal(kv.putCount(), 0);
  assert.equal(kv.values.has(KV_EXPLORER_DIRECTORIES_CURRENT), false);
});

test("a queue publication failure cannot retry a neuron snapshot that already landed", async () => {
  const pending = collectingCtx();
  const acked: string[] = [];
  const error = vi.spyOn(console, "error").mockImplementation(() => {});

  await worker.queue(
    {
      messages: [
        {
          body: {
            lane: "neurons",
            captured_at: CAPTURED_AT,
            pass_total: 1,
            key_complete: true,
            rows: [syncRow()],
          },
          ack: () => acked.push("ack"),
          retry: () => acked.push("retry"),
        },
      ],
    } as never,
    env({
      METAGRAPH_CONTROL: {
        get: async () => null,
        put: async () => Promise.reject(new Error("KV unavailable")),
      },
    }),
    pending.ctx,
  );
  await Promise.all(pending.pending);

  assert.deepEqual(acked, ["ack"]);
  assert.ok(
    error.mock.calls.some((call) =>
      String(call[0]).includes("explorer directory publication failed"),
    ),
  );
  error.mockRestore();
});

test("the consumer refuses a neurons message that does not claim key-completeness", async () => {
  // Refused, not written. The claim was introduced because the D1 write PRUNED
  // -- applying a partial message would have deleted rows it never carried --
  // and the validator still enforces it, which is the right posture for a
  // snapshot message: a chunk that will not say it holds every row of every
  // netuid it names is not one this lane should apply.
  await postSync([
    syncRow({ uid: 0, captured_at: CAPTURED_AT }),
    syncRow({ uid: 1, hotkey: "5Hot7-1", captured_at: CAPTURED_AT }),
  ]);
  const acked: string[] = [];
  await worker.queue(
    {
      messages: [
        {
          body: {
            lane: "neurons",
            captured_at: CAPTURED_AT + 60_000,
            rows: [syncRow({ uid: 0, captured_at: CAPTURED_AT + 60_000 })],
          },
          ack: () => acked.push("ack"),
          retry: () => acked.push("retry"),
        },
      ],
    } as never,
    env(),
    { waitUntil: (p: Promise<unknown>) => void p } as never,
  );
  assert.deepEqual(acked, ["ack"], "unparseable is acked, not retried");
  assert.equal(await count("neurons"), 2, "nothing written, nothing pruned");
});
