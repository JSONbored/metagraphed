// GET /api/v1/internal/health-status-live (#9522), exercised END TO END
// against a REAL Postgres (pglite) through the real Worker fetch handler and
// the native relational read store, the only store the route has.
//
// This route is the prober's own continuity read, and it did not exist. Two
// callers in the main Worker have always requested it -- src/health-prober.ts
// with since=0 for the last known row per surface, src/health-serving.ts with
// a freshness cutoff for its KV-cold serving fallback -- and both got null on
// every call, because nothing answered the path AND the flag that gates the
// forward was not in FORWARDABLE_TIER_FLAGS.
//
// The consequence was not a missing field but a broken invariant: with an
// empty prior map the prober rewrote last_ok to null for every surface that
// was not ok this run, and restarted consecutive_failures at 1 -- capping it
// under the pool breaker's threshold of 2, so `sustained-down` eviction could
// never fire. Measured in production D1 before the fix: 0 of 109
// degraded/failed rows carried a last_ok while 85 had ok=1 rows in
// surface_checks, and consecutive_failures was 0 or 1 across all 635 rows.
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, test, vi } from "vitest";
import type { Row } from "./row-type.ts";
import { pgMockEnv, routeFallbackReads } from "./helpers/pg-mock.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import type { DataApiWorkerEnv } from "../workers/types.ts";

// This suite reaches the route through `worker.fetch(request, env, ctx)`, so
// there is nothing to inject a runner into -- the `pg` module under the mocked
// native read store IS the seam. See tests/helpers/pg-mock.ts for why it
// is a module mock rather than a production export, and why the controller has
// to be built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

const { default: worker } = await import("../workers/data-api.ts");

// The columns the route reads, at the integer widths the native store holds.
const SURFACE_STATUS = `CREATE TABLE surface_status (
  surface_id TEXT PRIMARY KEY,
  surface_key TEXT NOT NULL,
  netuid INTEGER,
  kind TEXT NOT NULL,
  url TEXT NOT NULL,
  provider TEXT,
  status TEXT NOT NULL,
  classification TEXT,
  latency_ms INTEGER,
  status_code INTEGER,
  last_checked BIGINT NOT NULL,
  last_ok BIGINT,
  consecutive_failures INTEGER NOT NULL,
  updated_at BIGINT NOT NULL
)`;

const PATH = "/api/v1/internal/health-status-live";

let db: PGlite;

function env(overrides: Record<string, unknown> = {}): DataApiWorkerEnv {
  return dataApiEnv({
    ...pgMockEnv(),
    ...routeFallbackReads(),
    ...overrides,
  });
}

/** A ctx with a real `waitUntil`, as the runtime always passes one. */
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;

function get(query = "", envOverride?: DataApiWorkerEnv) {
  return worker.fetch(
    new Request(`https://d${PATH}${query}`),
    envOverride ?? env(),
    ctx,
  );
}

async function insertStatus(overrides: Row = {}) {
  const row: Row = {
    surface_id: "sn7-api",
    surface_key: "srf-sn7apikey000000",
    netuid: 7,
    kind: "subnet-api",
    url: "https://example.com/api",
    provider: "example",
    status: "failed",
    classification: "dead",
    latency_ms: null,
    status_code: null,
    last_checked: 50_000,
    last_ok: 1_000,
    consecutive_failures: 2,
    updated_at: 50_000,
    ...overrides,
  };
  await db.query(
    `INSERT INTO surface_status (surface_id, surface_key, netuid, kind, url,
       provider, status, classification, latency_ms, status_code, last_checked,
       last_ok, consecutive_failures, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      row.surface_id,
      row.surface_key,
      row.netuid,
      row.kind,
      row.url,
      row.provider,
      row.status,
      row.classification,
      row.latency_ms,
      row.status_code,
      row.last_checked,
      row.last_ok,
      row.consecutive_failures,
      row.updated_at,
    ] as never[],
  );
}

beforeEach(async () => {
  db = new PGlite();
  await db.exec(SURFACE_STATUS);
  pg.control.queries.length = 0;
  pg.control.failNext = null;
  pg.control.postgres = async (text, values) =>
    (await db.query(text, values as never[])).rows;
});

test("serves the columns both callers read, including last_ok and the failure streak", async () => {
  await insertStatus();
  const res = await get("?since=0");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { rows: Row[] };
  assert.equal(body.rows.length, 1);
  const row = body.rows[0];
  // The two the prober needs for continuity -- the whole reason for the route.
  assert.equal(row.last_ok, 1_000);
  assert.equal(row.consecutive_failures, 2);
  // The rest is what liveFromStatusRows projects for the serving overlay; a
  // column dropped here silently degrades that fallback instead of failing it.
  assert.equal(row.surface_id, "sn7-api");
  assert.equal(row.surface_key, "srf-sn7apikey000000");
  assert.equal(row.netuid, 7);
  assert.equal(row.kind, "subnet-api");
  assert.equal(row.provider, "example");
  assert.equal(row.url, "https://example.com/api");
  assert.equal(row.status, "failed");
  assert.equal(row.classification, "dead");
  assert.equal(row.last_checked, 50_000);
});

// since=0 is the prober's call: it wants the last known row per surface even
// when that row is stale, because staleness is exactly what continuity spans.
test("since=0 returns every tracked surface regardless of age", async () => {
  await insertStatus({
    surface_id: "fresh",
    surface_key: "k-fresh",
    last_checked: 9_000_000,
  });
  await insertStatus({
    surface_id: "ancient",
    surface_key: "k-ancient",
    last_checked: 1,
  });
  const body = (await (await get("?since=0")).json()) as { rows: Row[] };
  assert.deepEqual(
    body.rows.map((r) => r.surface_id),
    ["ancient", "fresh"],
    "ordered by surface_id so the response is stable run to run",
  );
});

// A freshness cutoff is health-serving.ts's call: it deliberately wants only
// rows recent enough to serve, unlike the prober.
test("since filters on last_checked", async () => {
  await insertStatus({
    surface_id: "fresh",
    surface_key: "k-fresh",
    last_checked: 9_000_000,
  });
  await insertStatus({
    surface_id: "stale",
    surface_key: "k-stale",
    last_checked: 1,
  });
  const body = (await (await get("?since=100000")).json()) as { rows: Row[] };
  assert.deepEqual(
    body.rows.map((r) => r.surface_id),
    ["fresh"],
  );
});

// An absent or unparseable `since` must not become NaN in the comparison --
// that would filter everything out and silently reproduce the empty prior map
// this route exists to fix.
test("a missing or unparseable since is treated as 0, not NaN", async () => {
  await insertStatus({ last_checked: 5 });
  assert.equal(
    ((await (await get()).json()) as { rows: Row[] }).rows.length,
    1,
    "no since param",
  );
  assert.equal(
    ((await (await get("?since=not-a-number")).json()) as { rows: Row[] }).rows
      .length,
    1,
    "unparseable since",
  );
});

// The bound cutoff reaches the store as `$1`, not `?`. The handler writes
// SQLite's `?` and the native store rewrites it, binding the integer cutoff as
// an exact bigint; #9821 is what happens when it does not -- six routes served
// zero rows because `?` matched nothing.
test("the cutoff is bound as a Postgres placeholder, never left as `?`", async () => {
  await insertStatus({ last_checked: 5 });
  await get("?since=3");
  const [statement] = pg.control.queries;
  assert.match(statement!.text, /last_checked >= \$1::bigint/);
  assert.deepEqual(statement!.values, ["3"]);
});

test("an empty table is an empty row set, not an error", async () => {
  const res = await get("?since=0");
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()) as unknown, { rows: [] });
});

// A route with no store declines rather than answering an empty set that a
// caller would read as "no surfaces".
test("declines with 503 when no store is bound for the route", async () => {
  const res = await get(
    "?since=0",
    dataApiEnv({
      ...pgMockEnv(),
      // Not a DataApiEnv key: the native binding the runtime adds.
      ...({ NATIVE_READ_STORE: undefined } as object),
    }),
  );
  assert.equal(res.status, 503);
  assert.equal(
    ((await res.json()) as Row).error,
    "no store bound for this route",
  );
});

// A failing query answers an opaque 502 that leaks no DB detail -- the same
// envelope the neurons and hyperparams blocks use. It matters here because
// the caller reads a non-2xx as "this tier declines" and carries on with an
// empty prior map, which is the pre-fix behaviour: degraded, not broken.
test("a failing query is an opaque 502, never a leaked DB error", async () => {
  pg.control.failNext = new Error("no such table: surface_status");
  const res = await get("?since=0");
  assert.equal(res.status, 502);
  const body = (await res.json()) as Row;
  assert.equal(body.error, "data query failed");
  assert.equal(
    JSON.stringify(body).includes("surface_status"),
    false,
    "the underlying DB error must not reach the response",
  );
});
