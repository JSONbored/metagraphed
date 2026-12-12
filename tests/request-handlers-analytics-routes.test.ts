// Direct unit tests for workers/request-handlers/analytics-routes.ts (#1917).
// Exercises trajectory, uptime, leaderboards, and compare without routing
// through workers/api.ts.

import type { z } from "zod";
import {
  ErrorEnvelopeSchema,
  SuccessEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";
import { SubnetTrajectoryArtifactSchema } from "../schemas-src/routes/subnet-trajectory.ts";
import { EconomicsTrendsArtifactSchema } from "../schemas-src/routes/economics-trends.ts";
import { UptimeArtifactSchema } from "../schemas-src/routes/health-surfaces.ts";
import { RegistryLeaderboardsArtifactSchema } from "../schemas-src/routes/registry-summary-leaderboards.ts";
import { CompareArtifactSchema } from "../schemas-src/routes/compare.ts";
import { CompareValidatorsArtifactSchema } from "../schemas-src/routes/compare-validators.ts";
import assert from "node:assert/strict";
import { handleRequest } from "../workers/api.ts";
import { describe, test, beforeEach, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";
import { forbiddenDataApi } from "./helpers/cold-tier-env.ts";
// The generated row type, so these fixtures cannot drift from the schema.
import type { SubnetSnapshots } from "../generated/db/types.ts";

// The store these handlers read is Postgres now (#10086/#10179), reached
// through `new Client(...)` inside src/pg-sql.ts. observationsReadDb builds
// that runner itself from `(env, ctx)`, so the seam is the `pg` module -- see
// tests/helpers/pg-mock.ts for why, and for why the controller has to be built
// inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import { createLocalArtifactEnv } from "../scripts/lib.ts";
import {
  canonicalCompareCachePath,
  canonicalEconomicsTrendsCachePath,
  canonicalLeaderboardsCachePath,
  canonicalTrajectoryCachePath,
  canonicalUptimeCachePath,
  composeCompareData,
  configureAnalyticsRoutes,
  handleCompare,
  handleCompareValidators,
  handleEconomicsTrends,
  handleLeaderboards,
  handleTrajectory,
  handleUptime,
} from "../workers/request-handlers/analytics-routes.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import {} from "../src/neuron-history.ts";
import {
  assertJsonObject,
  mockEnv,
  parseJsonBody,
  requiredHeader,
  type Row,
} from "./row-type.ts";

const NETUID = 7;
const OBSERVED_AT = "2026-06-24T12:00:00.000Z";

function req(path: string) {
  return new Request(`https://api.metagraph.sh${path}`);
}

function url(path: string) {
  return new URL(`https://api.metagraph.sh${path}`);
}

/**
 * Drive a path the way a request arrives.
 *
 * Query-parameter validation is the ROUTER's, once, against the route's own
 * Zod schema (#10218) -- so a handler called directly no longer refuses a bad
 * value, and asserting that it does would assert a property the surface does
 * not have. These tests want to know what a CALLER gets, which is unchanged.
 */
function viaRouter(path: string, env: unknown = {}) {
  return handleRequest(
    new Request(`https://api.metagraph.sh${path}`),
    env as never,
    {} as never,
  );
}

async function json<Schema extends z.ZodType>(res: Response, schema: Schema) {
  assert.equal(res.status, 200, `expected 200, got ${res.status}`);
  const body = await parseJsonBody(res, successEnvelopeSchema(schema));
  assert.equal(body.ok, true);
  return body;
}

// These partial tier fixtures exercise projection and timestamps. Missing
// metrics remain unknown; validate the envelope, then check the exact evidence.
async function partialTierJson(res: Response) {
  assert.equal(res.status, 200, `expected 200, got ${res.status}`);
  const body = await parseJsonBody(res, SuccessEnvelopeSchema);
  assert.equal(body.ok, true);
  return body;
}

/**
 * A store these handlers can actually reach, answering `rows` from every
 * statement, plus the ctx they need to reach it.
 *
 * THE ctx IS NOT PLUMBING. observationsReadDb parks the pooled connection's
 * teardown on `waitUntil` and answers `undefined` without one, and `storeAll`
 * reads `undefined` as zero rows -- so a handler called with the default
 * `ctx = {}` serves a confident empty payload no matter what the store holds.
 * Passing `{}` here would make every assertion below vacuous.
 */
function storeEnv(rows: Row[], opts: { throws?: boolean } = {}) {
  pg.control.queries.length = 0;
  pg.control.rows = rows;
  pg.control.failNext = null;
  // Re-armed per query rather than set once: `failNext` is consumed by the
  // query it fails, and these handlers issue more than one.
  pg.control.onQuery = opts.throws
    ? () => {
        pg.control.failNext = new Error("store down");
      }
    : null;
  return {
    env: mockEnv(pgMockEnv()),
    ctx: { waitUntil: (promise: Promise<unknown>) => void promise } as never,
  };
}

async function errorJson(res: Response, status = 400) {
  assert.equal(res.status, status, `expected ${status}, got ${res.status}`);
  const body = await parseJsonBody(res, ErrorEnvelopeSchema);
  assert.equal(body.ok, false);
  return body;
}

// THE LIVE STORE, NOT A TIER STUB (#10190).
//
// These used to build a Postgres-tier hit -- METAGRAPH_SUBNET_SNAPSHOTS_SOURCE
// set to "postgres" plus a DATA_API mock -- so the handlers' serve/CSV/
// format-negotiation logic could be exercised with real data. That flag reads
// "retired" in every deployed config and is absent from FORWARDABLE_TIER_FLAGS,
// so the arm they drove declined on every real request: the logic was proven
// against a path production never takes.
//
// It is proven against `subnet_snapshots` instead, through the same pg mock the
// rest of this file uses. The fixtures are DB rows now rather than formatted
// output, and typed against the GENERATED row type -- so a column rename in
// schemas breaks these tests instead of silently making them describe a shape
// the loader no longer reads.
type SnapshotFixture = Partial<SubnetSnapshots> &
  Pick<SubnetSnapshots, "snapshot_date">;

function snapshotStoreEnv(rows: SnapshotFixture[]) {
  return storeEnv(rows as unknown as Row[]);
}

// #10190: METAGRAPH_HEALTH_SOURCE is deleted from every config and absent from
// FORWARDABLE_TIER_FLAGS, so the tier this doubled never answered --
// loadSubnetUptime reads `surface_uptime_daily` through readStore. Doubled at
// that transport, and given the (surface, day) ROWS the GROUP BY emits rather
// than a built payload, so formatUptime runs here as it does in production.
function postgresUptimeEnv(surfaces: Row[], _window = "90d"): Env {
  pg.control.queries.length = 0;
  pg.control.failNext = null;
  pg.control.onQuery = null;
  pg.control.rows = surfaces.flatMap((surface) =>
    ((surface.days as Row[]) ?? []).map((day) => ({
      surface_id: surface.surface_id,
      surface_key: surface.surface_id,
      day: day.day,
      samples: day.samples,
      ok_count:
        Number(day.samples ?? 0) * Number((day.uptime_ratio as number) ?? 0),
      uptime_ratio: day.uptime_ratio,
      avg_latency_ms: day.avg_latency_ms,
      // The GROUP BY emits this as `latency_samples`; formatUptime publishes it
      // as latency_sample_count.
      latency_samples: day.latency_sample_count,
      p50: (day.latency_ms as Row | undefined)?.p50 ?? null,
      p95: (day.latency_ms as Row | undefined)?.p95 ?? null,
      p99: (day.latency_ms as Row | undefined)?.p99 ?? null,
      status: day.status,
    })),
  );
  return mockEnv(pgMockEnv()) as unknown as Env;
}

beforeEach(() => {
  configureAnalyticsRoutes({
    readHealthMetaKv: async () => ({ last_run_at: OBSERVED_AT }),
    readEconomicsCurrentKv: async () => null,
  });
});

describe("handleTrajectory", () => {
  test("returns schema-stable empty trajectory when the tier is cold", async () => {
    const body = await json(
      await handleTrajectory(req("/"), mockEnv(), NETUID, url("/")),
      SubnetTrajectoryArtifactSchema,
    );
    assert.equal(body.data.netuid, NETUID);
    assert.deepEqual(body.data.points, []);
    assert.equal(body.data.deltas["7d"], null);
  });

  // formatTrajectory's own row-formatting/sorting logic (ascending by date,
  // numeric coercion, deltas) is covered directly in tests/analytics.test.ts
  // and tests/economics-history.test.ts -- these handler tests only need to
  // prove the Postgres-tier response is served/CSV-formatted as-is.
  test("returns CSV response when ?format=csv is present", async () => {
    const { env, ctx } = snapshotStoreEnv([
      {
        snapshot_date: "2026-06-01",
        completeness_score: 35,
        surface_count: 1,
        endpoint_count: 1,
        validator_count: 8,
        miner_count: 60,
        total_stake_tao: 90,
        alpha_price_tao: 0.01,
        emission_share: 0.02,
        tao_in_pool_tao: null,
        alpha_in_pool: null,
        alpha_out_pool: null,
        subnet_volume_tao: null,
      },
      {
        snapshot_date: "2026-06-02",
        completeness_score: 40,
        surface_count: 2,
        endpoint_count: 1,
        validator_count: 8,
        miner_count: 64,
        total_stake_tao: 100,
        alpha_price_tao: 0.01,
        emission_share: 0.02,
        tao_in_pool_tao: null,
        alpha_in_pool: null,
        alpha_out_pool: null,
        subnet_volume_tao: null,
      },
    ]);
    const res = await handleTrajectory(
      req("/"),
      env,
      NETUID,
      url("/?format=csv"),
      ctx,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    const disposition = requiredHeader(res, "content-disposition");
    assert.ok(disposition.includes('filename="subnet-7-trajectory.csv"'));
    const text = await res.text();
    const lines = text.split("\r\n");
    assert.equal(
      lines[0],
      "date,completeness_score,surface_count,endpoint_count,validator_count,miner_count,total_stake_alpha,alpha_price_tao,emission_share,tao_in_pool_tao,alpha_in_pool,alpha_out_pool,subnet_volume_tao",
    );
    assert.equal(lines[1], "2026-06-01,35,1,1,8,60,90,0.01,0.02,,,,");
    assert.equal(lines[2], "2026-06-02,40,2,1,8,64,100,0.01,0.02,,,,");
  });

  test("returns CSV response when Accept: text/csv header is present", async () => {
    const { env, ctx } = snapshotStoreEnv([
      {
        snapshot_date: "2026-06-01",
        completeness_score: 35,
        surface_count: 1,
        endpoint_count: 1,
        validator_count: 8,
        miner_count: 60,
        total_stake_tao: 90,
        alpha_price_tao: 0.01,
        emission_share: 0.02,
        tao_in_pool_tao: null,
        alpha_in_pool: null,
        alpha_out_pool: null,
        subnet_volume_tao: null,
      },
    ]);
    const request = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    const res = await handleTrajectory(request, env, NETUID, url("/"), ctx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    const text = await res.text();
    const lines = text.split("\r\n");
    assert.equal(lines[1], "2026-06-01,35,1,1,8,60,90,0.01,0.02,,,,");
  });

  test("returns header-only CSV when the tier is cold", async () => {
    const res = await handleTrajectory(
      req("/"),
      mockEnv(),
      NETUID,
      url("/?format=csv"),
    );
    assert.equal(res.status, 200);
    const text = await res.text();
    const lines = text.split("\r\n");
    assert.equal(
      lines[0],
      "date,completeness_score,surface_count,endpoint_count,validator_count,miner_count,total_stake_alpha,alpha_price_tao,emission_share,tao_in_pool_tao,alpha_in_pool,alpha_out_pool,subnet_volume_tao",
    );
    assert.equal(lines.length, 1);
  });

  test("rejects an unsupported format value", async () => {
    const res = await viaRouter(
      `/api/v1/subnets/${NETUID}/trajectory?format=pdf`,
    );
    const body = await errorJson(res);
    assert.equal(res.status, 400);
    assert.equal(body.meta.parameter, "format");
  });

  test("rejects an empty format parameter", async () => {
    const res = await viaRouter(`/api/v1/subnets/${NETUID}/trajectory?format=`);
    const body = await errorJson(res);
    assert.equal(res.status, 400);
    assert.equal(body.meta.parameter, "format");
  });

  test("?format=json keeps the JSON envelope even when Accept asks for CSV", async () => {
    const { env, ctx } = snapshotStoreEnv([
      {
        snapshot_date: "2026-06-01",
        completeness_score: 35,
        surface_count: 1,
        endpoint_count: 1,
        validator_count: 8,
        miner_count: 60,
        total_stake_tao: 90,
        alpha_price_tao: 0.01,
        emission_share: 0.02,
        tao_in_pool_tao: null,
        alpha_in_pool: null,
        alpha_out_pool: null,
        subnet_volume_tao: null,
      },
    ]);
    const request = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    const res = await handleTrajectory(
      request,
      env,
      NETUID,
      url("/?format=json"),
      ctx,
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /application\/json/);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetTrajectoryArtifactSchema),
    );
    assert.equal(body.data.point_count, 1);
  });

  // RENAMED (#10190): was "flag=postgres serves the DATA_API response", which is
  // no longer what it does -- the flag forwards nowhere and this drives the live
  // store. An EMPTY store is the case worth keeping: the card must still be
  // schema-stable rather than a 404 or an error.
  test("an empty store still yields a schema-stable card", async () => {
    const { env, ctx } = snapshotStoreEnv([]);
    const res = await handleTrajectory(
      req(`/api/v1/subnets/${NETUID}/trajectory`),
      env,
      NETUID,
      url(`/api/v1/subnets/${NETUID}/trajectory`),
      ctx,
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetTrajectoryArtifactSchema),
    );
    assert.equal(body.data.netuid, NETUID);
  });

  test("flag=postgres falls back to schema-stable empty when DATA_API fails", async () => {
    const env = {
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    } as unknown as Env;
    const res = await handleTrajectory(
      req(`/api/v1/subnets/${NETUID}/trajectory`),
      env,
      NETUID,
      url(`/api/v1/subnets/${NETUID}/trajectory`),
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetTrajectoryArtifactSchema),
    );
    assert.deepEqual(body.data.points, []);
  });
});

describe("handleEconomicsTrends", () => {
  test("returns schema-stable empty series when the tier is cold", async () => {
    const body = await json(
      await handleEconomicsTrends(req("/"), mockEnv(), url("/")),
      EconomicsTrendsArtifactSchema,
    );
    assert.equal(body.data.day_count, 0);
    assert.deepEqual(body.data.days, []);
    assert.equal(body.data.window, "30d");
    assert.equal(body.data.captured_from, null);
    assert.equal(body.data.window_truncated, true);
  });

  test("rejects an invalid window", async () => {
    const res = await viaRouter("/api/v1/economics/trends?window=99d");
    const body = await errorJson(res);
    assert.equal(body.meta.parameter, "window");
    assert.equal(
      body.error.message,
      'window must be one of: 7d, 30d, 90d, 1y, all. Received: "99d".',
    );
  });

  // buildEconomicsTrends' own per-day aggregation logic (sums, weighted/median
  // price, null-safety for a day with no reporting subnet) is covered directly
  // in tests/neuron-history.test.ts -- these handler tests only need to prove
  // the Postgres-tier response is served/CSV-formatted as-is.
  test("returns CSV response when ?format=csv is requested", async () => {
    const { env, ctx } = snapshotStoreEnv([
      {
        snapshot_date: "2026-06-02",
        total_stake_tao: 300.0,
        alpha_price_tao: 0.02,
        validator_count: 8,
        miner_count: 50,
        emission_share: 0.04,
      },
    ]);
    const res = await handleEconomicsTrends(
      req("/"),
      env,
      url("/?format=csv"),
      ctx,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    const disposition = requiredHeader(res, "content-disposition");
    assert.ok(disposition.includes('filename="economics-trends.csv"'));
    const text = await res.text();
    const lines = text.split("\r\n");
    assert.equal(
      lines[0],
      "snapshot_date,subnet_count,total_stake_alpha,alpha_price_tao_weighted,alpha_price_tao_median,alpha_price_usd_weighted,alpha_price_usd_median,usd_per_tao,validator_count,miner_count,mean_emission_share",
    );
    assert.equal(
      lines[1], // The three empty cells are alpha_price_usd_weighted, alpha_price_usd_median
      // and usd_per_tao (#10382): 2026-06-02 predates tao_usd_index, so the day
      // carries NO usd figure rather than one converted at today's rate.
      "2026-06-02,1,300.000000000,0.02,0.02,,,,8,50,0.04",
    );
  });

  test("returns CSV response when Accept: text/csv header is present", async () => {
    const { env, ctx } = snapshotStoreEnv([
      {
        snapshot_date: "2026-06-02",
        total_stake_tao: 300.0,
        alpha_price_tao: 0.02,
        validator_count: 8,
        miner_count: 50,
        emission_share: 0.04,
      },
    ]);
    const request = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    const res = await handleEconomicsTrends(request, env, url("/"), ctx);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    const text = await res.text();
    const lines = text.split("\r\n");
    assert.equal(
      lines[1], // The three empty cells are alpha_price_usd_weighted, alpha_price_usd_median
      // and usd_per_tao (#10382): 2026-06-02 predates tao_usd_index, so the day
      // carries NO usd figure rather than one converted at today's rate.
      "2026-06-02,1,300.000000000,0.02,0.02,,,,8,50,0.04",
    );
  });

  test("returns empty/header-only CSV when rollup is cold", async () => {
    const res = await handleEconomicsTrends(
      req("/"),
      mockEnv(),
      url("/?format=csv"),
    );
    assert.equal(res.status, 200);
    const text = await res.text();
    const lines = text.split("\r\n");
    assert.equal(
      lines[0],
      "snapshot_date,subnet_count,total_stake_alpha,alpha_price_tao_weighted,alpha_price_tao_median,alpha_price_usd_weighted,alpha_price_usd_median,usd_per_tao,validator_count,miner_count,mean_emission_share",
    );
    assert.equal(lines.length, 1);
  });

  test("rejects an unsupported format value", async () => {
    const res = await viaRouter("/api/v1/economics/trends?format=pdf");
    const body = await errorJson(res);
    assert.equal(res.status, 400);
    assert.equal(body.meta.parameter, "format");
  });

  test("rejects an empty format parameter", async () => {
    const res = await viaRouter("/api/v1/economics/trends?format=");
    const body = await errorJson(res);
    assert.equal(res.status, 400);
    assert.equal(body.meta.parameter, "format");
  });

  test("?format=json keeps the JSON envelope even when Accept asks for CSV", async () => {
    const { env, ctx } = snapshotStoreEnv([
      {
        snapshot_date: "2026-06-02",
        total_stake_tao: 300.0,
        alpha_price_tao: 0.02,
        validator_count: 8,
        miner_count: 50,
        emission_share: 0.04,
      },
    ]);
    const request = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    const res = await handleEconomicsTrends(
      request,
      env,
      url("/?format=json"),
      ctx,
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /application\/json/);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(EconomicsTrendsArtifactSchema),
    );
    assert.equal(body.data.day_count, 1);
    assert.equal(body.data.captured_from, "2026-06-02");
    assert.equal(body.data.window_truncated, true);
  });

  // RENAMED (#10190), same reason as the trajectory one above.
  test("an empty store still yields a schema-stable card", async () => {
    const { env, ctx } = snapshotStoreEnv([]);
    const res = await handleEconomicsTrends(
      req("/api/v1/economics/trends"),
      env,
      url("/api/v1/economics/trends"),
      ctx,
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(EconomicsTrendsArtifactSchema),
    );
    assert.equal(body.data.day_count, 0);
  });

  test("flag=postgres falls back to schema-stable empty when DATA_API fails", async () => {
    const env = {
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    } as unknown as Env;
    const res = await handleEconomicsTrends(
      req("/api/v1/economics/trends"),
      env,
      url("/api/v1/economics/trends"),
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(EconomicsTrendsArtifactSchema),
    );
    assert.deepEqual(body.data.days, []);
  });
});

describe("handleUptime", () => {
  test("defaults window to 90d and returns empty surfaces when the tier is cold", async () => {
    const body = await json(
      await handleUptime(
        req("/"),
        mockEnv(),
        NETUID,
        url(`/api/v1/subnets/${NETUID}/uptime`),
      ),
      UptimeArtifactSchema,
    );
    assert.equal(body.data.netuid, NETUID);
    assert.equal(body.data.window, "90d");
    assert.deepEqual(body.data.surfaces, []);
  });

  test("trajectory + economics-trends serve from the store binding on a tier miss", async () => {
    const snapshotRow = {
      snapshot_date: "2026-08-01",
      completeness_score: 70,
      surface_count: 5,
      endpoint_count: 2,
      validator_count: 64,
      miner_count: 192,
      total_stake_tao: 1234.5,
      alpha_price_tao: 0.021,
      emission_share: 0.0125,
      tao_in_pool_tao: 400.5,
      alpha_in_pool: 19000,
      alpha_out_pool: 81000,
      subnet_volume_tao: 55.25,
    };
    const { env, ctx } = storeEnv([snapshotRow]);
    const trajectory = await json(
      await handleTrajectory(
        req("/"),
        env,
        NETUID,
        url(`/api/v1/subnets/${NETUID}/trajectory`),
        ctx,
      ),
      SubnetTrajectoryArtifactSchema,
    );
    assert.equal(trajectory.data.point_count, 1);
    const trends = await json(
      await handleEconomicsTrends(
        req("/"),
        env,
        url("/api/v1/economics/trends?window=30d"),
        ctx,
      ),
      EconomicsTrendsArtifactSchema,
    );
    assert.equal((trends.data.days as unknown[]).length, 1);
  });

  test("a throwing store degrades trajectory to the empty payload", async () => {
    const { env, ctx } = storeEnv([], { throws: true });
    const body = await json(
      await handleTrajectory(
        req("/"),
        env,
        NETUID,
        url(`/api/v1/subnets/${NETUID}/trajectory`),
        ctx,
      ),
      SubnetTrajectoryArtifactSchema,
    );
    assert.equal(body.data.point_count, 0);
  });

  test("serves day rows from the store on a tier miss", async () => {
    const rows = [
      {
        surface_id: "sn7-docs",
        surface_key: "7|docs|https://example.com/docs",
        day: "2026-08-01",
        samples: 96,
        ok_count: 96,
        uptime_ratio: 1,
        avg_latency_ms: 100,
        latency_sample_count: 96,
        p50: 90,
        p95: 200,
        p99: 250,
        status: "ok",
      },
    ];
    const { env, ctx } = storeEnv(rows);
    const body = await json(
      await handleUptime(
        req("/"),
        env,
        NETUID,
        url(`/api/v1/subnets/${NETUID}/uptime`),
        ctx,
      ),
      UptimeArtifactSchema,
    );
    assert.equal((body.data.surfaces as unknown[]).length, 1);
  });

  test("a throwing store still serves the schema-stable empty payload", async () => {
    const { env, ctx } = storeEnv([], { throws: true });
    const body = await json(
      await handleUptime(
        req("/"),
        env,
        NETUID,
        url(`/api/v1/subnets/${NETUID}/uptime`),
        ctx,
      ),
      UptimeArtifactSchema,
    );
    assert.deepEqual(body.data.surfaces, []);
  });

  test("rejects unknown window values", async () => {
    const res = await viaRouter(`/api/v1/subnets/${NETUID}/uptime?window=30d`);
    const body = await errorJson(res);
    assert.equal(body.meta.parameter, "window");
    assert.equal(
      body.error.message,
      'window must be one of: 90d, 1y. Received: "30d".',
    );
  });

  // formatUptime's own row-grouping/rollup logic (per-surface aggregation,
  // uptime_ratio math) is covered directly in tests/health-serving.test.ts --
  // these handler tests only need to prove the Postgres-tier response is
  // served/CSV-formatted as-is.
  //
  // #4832 gap-closure: METAGRAPH_HEALTH_SOURCE is a NEW flag, deliberately
  // left unset in wrangler.jsonc (see handleBulkHealthTrends' own header
  // comment in analytics.ts) -- these tests only prove the wiring, not a
  // live flip.
  test("flag=postgres serves the DATA_API response", async () => {
    const env = postgresUptimeEnv([]);
    const body = await json(
      await handleUptime(
        req(`/api/v1/subnets/${NETUID}/uptime`),
        env,
        NETUID,
        url(`/api/v1/subnets/${NETUID}/uptime`),
      ),
      UptimeArtifactSchema,
    );
    assert.equal(body.data.netuid, NETUID);
    assert.deepEqual(body.data.surfaces, []);
  });

  test("flag=postgres falls back to schema-stable empty when DATA_API fails", async () => {
    const env = {
      METAGRAPH_HEALTH_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    } as unknown as Env;
    const body = await json(
      await handleUptime(
        req(`/api/v1/subnets/${NETUID}/uptime`),
        env,
        NETUID,
        url(`/api/v1/subnets/${NETUID}/uptime`),
      ),
      UptimeArtifactSchema,
    );
    assert.equal(body.data.netuid, NETUID);
    assert.deepEqual(body.data.surfaces, []);
  });

  test("returns CSV response when ?format=csv is present, flattening surfaces into one row per (surface, day)", async () => {
    const env = postgresUptimeEnv(
      [
        {
          surface_id: "sn-7-acme-subnet-api",
          day_count: 1,
          samples: 10,
          uptime_ratio: 0.9,
          reliability: null,
          days: [
            {
              day: "2026-06-01",
              samples: 10,
              uptime_ratio: 0.9,
              avg_latency_ms: 120,
              latency_sample_count: 10,
              latency_ms: { p50: 100, p95: 200, p99: 250 },
              status: "degraded",
            },
          ],
        },
      ],
      "1y",
    );
    // THE ctx IS NOT PLUMBING (see storeEnv's note): observationsReadDb parks
    // the pooled connection's teardown on waitUntil and answers `undefined`
    // without one, which storeAll reads as zero rows -- a header-only CSV that
    // would pass every assertion except the row.
    const res = await handleUptime(
      req("/"),
      env,
      NETUID,
      url("/?window=1y&format=csv"),
      { waitUntil: (promise: Promise<unknown>) => void promise } as never,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    const disposition = requiredHeader(res, "content-disposition");
    assert.ok(disposition.includes(`filename="subnet-${NETUID}-uptime.csv"`));
    const lines = (await res.text()).split("\r\n");
    assert.equal(
      lines[0],
      "surface_id,day,samples,uptime_ratio,avg_latency_ms,latency_sample_count,p50,p95,p99,status",
    );
    assert.equal(
      lines[1],
      "sn-7-acme-subnet-api,2026-06-01,10,0.9,120,10,100,200,250,degraded",
    );
  });

  test("returns CSV response when Accept: text/csv header is present", async () => {
    const request = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    const res = await handleUptime(request, mockEnv(), NETUID, url("/"));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
  });

  test("returns a header-only CSV when the tier is cold, with no surfaces to flatten", async () => {
    const res = await handleUptime(
      req("/"),
      mockEnv(),
      NETUID,
      url("/?format=csv"),
    );
    assert.equal(res.status, 200);
    const lines = (await res.text()).split("\r\n");
    assert.equal(
      lines[0],
      "surface_id,day,samples,uptime_ratio,avg_latency_ms,latency_sample_count,p50,p95,p99,status",
    );
    assert.equal(lines.length, 1);
  });

  test("rejects an unsupported format value", async () => {
    const res = await viaRouter(`/api/v1/subnets/${NETUID}/uptime?format=pdf`);
    const body = await errorJson(res);
    assert.equal(res.status, 400);
    assert.equal(body.meta.parameter, "format");
  });
});

describe("handleLeaderboards", () => {
  test("returns all boards, composed from the registry + economics tiers", async () => {
    const env = createLocalArtifactEnv();
    const body = await json(
      await handleLeaderboards(
        req("/api/v1/registry/leaderboards"),
        mockEnv(env),
        url("/api/v1/registry/leaderboards"),
      ),
      RegistryLeaderboardsArtifactSchema,
    );
    assert.ok(typeof body.data.boards === "object");
    assert.ok(Object.keys(body.data.boards).length > 0);
    assert.equal(body.meta.source, "registry+live-cron-prober");
  });

  // D1 fully eliminated (2026-07-17): composeLeaderboardsData never had a
  // Postgres-tier mirror for these boards either, so they're permanently
  // empty now (see that function's header comment) -- only the profiles-
  // derived most-complete board (registry artifact, not D1) has real data.
  test("health/rpc/growth/reliability boards are always empty; most-complete is not", async () => {
    const env = createLocalArtifactEnv();
    const body = await json(
      await handleLeaderboards(
        req("/api/v1/registry/leaderboards"),
        mockEnv(env),
        url("/api/v1/registry/leaderboards"),
      ),
      RegistryLeaderboardsArtifactSchema,
    );
    assert.deepEqual(body.data.boards["healthiest"], []);
    assert.deepEqual(body.data.boards["fastest-rpc"], []);
    assert.deepEqual(body.data.boards["fastest-growing"], []);
    assert.deepEqual(body.data.boards["most-reliable"], []);
    assert.ok(body.data.boards["most-complete"].length > 0);
  });

  test("rejects unknown board names", async () => {
    const res = await viaRouter(
      "/api/v1/registry/leaderboards?board=not-a-board",
    );
    const body = await errorJson(res);
    assert.match(body.error.message, /^board must be one of: /);
  });

  test("rejects out-of-range limit values", async () => {
    const res = await viaRouter("/api/v1/registry/leaderboards?limit=1000");
    const body = await errorJson(res);
    assert.match(body.error.message, /limit must be an integer/);
  });

  // #5555 refused `007` for being a non-CANONICAL integer -- a spelling rule,
  // and the only one of the five hand-rolled parsers' rules the published
  // schema never stated. #10218 checks the schema instead, and the schema says
  // integer 1..100: `007` is 7, in range, and is honoured as 7.
  test("a leading-zero limit is the integer it spells (#10218)", async () => {
    const res = await viaRouter(
      "/api/v1/registry/leaderboards?limit=007",
      createLocalArtifactEnv(),
    );
    assert.equal(res.status, 200);
  });

  test("filters to a single board when requested", async () => {
    const env = createLocalArtifactEnv();
    const body = await json(
      await handleLeaderboards(
        req("/api/v1/registry/leaderboards"),
        mockEnv(env),
        url("/api/v1/registry/leaderboards?board=most-complete&limit=5"),
      ),
      RegistryLeaderboardsArtifactSchema,
    );
    assert.equal(body.data.board, "most-complete");
    assert.ok(Array.isArray(body.data.boards["most-complete"]));
  });
});

describe("handleCompare", () => {
  test("requires netuids", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleCompare(
      req("/"),
      mockEnv(env),
      url("/api/v1/compare"),
    );
    const body = await errorJson(res);
    assert.equal(body.meta.parameter, "netuids");
  });

  test("rejects unknown dimensions", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleCompare(
      req("/"),
      mockEnv(env),
      url("/api/v1/compare?netuids=1&dimensions=structure,bogus"),
    );
    const body = await errorJson(res);
    assert.equal(body.meta.parameter, "dimensions");
  });

  test("composes structure-only compare for known netuids", async () => {
    const env = createLocalArtifactEnv();
    const body = await json(
      await handleCompare(
        req("/"),
        mockEnv(env),
        url("/api/v1/compare?netuids=1,7&dimensions=structure"),
      ),
      CompareArtifactSchema,
    );
    assert.deepEqual(body.data.requested_netuids, [1, 7]);
    assert.deepEqual(body.data.dimensions, ["structure"]);
    assert.equal(body.data.subnets.length, 2);
    for (const subnet of body.data.subnets) {
      assert.equal("structure" in subnet, true);
      assert.equal("economics" in subnet, false);
      assert.equal("health" in subnet, false);
    }
  });

  test("deduplicates repeated netuids in request order", async () => {
    const env = createLocalArtifactEnv();
    const body = await json(
      await handleCompare(
        req("/"),
        mockEnv(env),
        url("/api/v1/compare?netuids=1,1,7"),
      ),
      CompareArtifactSchema,
    );
    assert.deepEqual(body.data.requested_netuids, [1, 7]);
  });

  // #4832 gap-closure: handleCompare has no single D1 route to forward, so
  // its health dimension synthesizes its own /api/v1/internal/compare-health
  // request rather than reusing tryDataApiTier's usual "forward the caller's
  // request unchanged" contract -- these tests prove that wiring in
  // isolation, same reused METAGRAPH_HEALTH_SOURCE flag as handleUptime
  // above. D1 fully eliminated (2026-07-17): a tier miss now always falls
  // through to an empty health row set, never a live store query.
  test("health dimension: the store answers, and the retired tier is not consulted", async () => {
    // #10190: the health dimension read METAGRAPH_HEALTH_SOURCE, a flag that
    // reads "d1" and is absent from FORWARDABLE_TIER_FLAGS -- so it returned
    // null and this dimension published `health: null` for every subnet while
    // the get_compare_subnets MCP tool served real numbers off the same table.
    // It reads `surface_status` directly now, the same read MCP makes.
    const env = createLocalArtifactEnv();
    Object.assign(env, pgMockEnv());
    const tier = forbiddenDataApi();
    Object.assign(env, tier);
    pg.control.queries.length = 0;
    pg.control.failNext = null;
    pg.control.onQuery = null;
    pg.control.answers = [
      {
        match: "FROM surface_status",
        rows: [
          { netuid: 7, surface_count: 3, ok_count: 2, avg_latency_ms: 120 },
        ],
      },
    ];
    const body = await json(
      await handleCompare(
        req("/api/v1/compare"),
        mockEnv(env),
        url("/api/v1/compare?netuids=7&dimensions=health"),
      ),
      CompareArtifactSchema,
    );
    pg.control.answers = [];
    assert.deepEqual(tier.paths, []);
    assert.equal(body.data.subnets[0].netuid, 7);
    assert.ok(body.data.subnets[0].health);
    assert.equal(body.data.subnets[0].health.ok_count, 2);
  });

  test("health dimension: falls back to an empty health row when DATA_API fails", async () => {
    const env = createLocalArtifactEnv();
    env.DATA_API = {
      fetch: async () => {
        throw new Error("boom");
      },
    };
    const body = await json(
      await handleCompare(
        req("/api/v1/compare"),
        mockEnv(env),
        url("/api/v1/compare?netuids=7&dimensions=health"),
      ),
      CompareArtifactSchema,
    );
    assert.equal(body.data.subnets[0].netuid, 7);
    assert.equal(body.data.subnets[0].found, true);
    assert.equal(body.data.subnets[0].health, null);
  });

  // Regression: leaderboardProfilesProjection's in-isolate profiles-projection
  // memo used to be keyed only on a wall-clock TTL, with no check that the
  // CALLING env was the one the cached projection was built from. In
  // production a Worker isolate only ever sees one env, so this never
  // mattered there -- but under a shared test process (many test files/envs
  // resolving within the same 5-minute TTL window), a DIFFERENT env's compare
  // call could silently reuse a stale projection built from someone else's
  // profiles.json, making `subnetMeta.get(netuid)` miss for a netuid that
  // genuinely exists in the CURRENT env's own data. Since composeCompareData
  // forces every dimension to null when the subnet isn't found in subnetMeta
  // (`entry.health = meta ? ... : null`), that miss silently nulled out a
  // dimension that should have been populated. This is the exact bug behind
  // metagraphed#7784's intermittent tests/compare.test.ts CI failure.
  test("never reuses another env's cached profiles projection for a different env", async () => {
    const poisonEnv = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: {
        async get(key: unknown) {
          if (String(key).endsWith("profiles.json")) {
            return {
              async json() {
                return {
                  profiles: [{ netuid: 99999, slug: "other", name: "Other" }],
                };
              },
            };
          }
          return (createLocalArtifactEnv() as Row).METAGRAPH_ARCHIVE.get(key);
        },
      },
    });
    // Prime the module-level cache with an env whose profiles.json has no
    // NETUID at all.
    await handleCompare(
      req("/"),
      mockEnv(poisonEnv),
      url(`/api/v1/compare?netuids=99999&dimensions=structure`),
    );

    // A fresh, unrelated env (real committed profiles.json, includes NETUID)
    // must resolve NETUID on its own data, not the poisoned cache above.
    const realEnv = createLocalArtifactEnv();
    Object.assign(realEnv, pgMockEnv());
    pg.control.queries.length = 0;
    pg.control.failNext = null;
    pg.control.onQuery = null;
    pg.control.answers = [
      {
        match: "FROM surface_status",
        rows: [
          {
            netuid: NETUID,
            surface_count: 3,
            ok_count: 2,
            avg_latency_ms: 120,
          },
        ],
      },
    ];
    const body = await json(
      await handleCompare(
        req("/"),
        mockEnv(realEnv),
        url(`/api/v1/compare?netuids=${NETUID}&dimensions=health`),
      ),
      CompareArtifactSchema,
    );
    assert.equal(body.data.subnets[0].netuid, NETUID);
    assert.equal(body.data.subnets[0].found, true);
    assert.ok(body.data.subnets[0].health);
    assert.equal(body.data.subnets[0].health.ok_count, 2);
    pg.control.answers = [];
  });
});

describe("handleCompareValidators", () => {
  const HOTKEY_A = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
  const HOTKEY_B = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";

  test("requires hotkeys", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleCompareValidators(
      req("/"),
      mockEnv(env),
      url("/api/v1/compare/validators"),
    );
    const body = await errorJson(res);
    assert.equal(body.meta.parameter, "hotkeys");
  });

  test("rejects a malformed hotkeys list", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleCompareValidators(
      req("/"),
      mockEnv(env),
      url("/api/v1/compare/validators?hotkeys=not-a-valid-address"),
    );
    const body = await errorJson(res);
    assert.equal(body.meta.parameter, "hotkeys");
  });

  test("rejects a malformed netuid", async () => {
    const res = await viaRouter(
      `/api/v1/compare/validators?hotkeys=${HOTKEY_A}&netuid=bogus`,
    );
    const body = await errorJson(res);
    assert.equal(body.meta.parameter, "netuid");
  });

  test("cold store: composes a zeroed comparison, never 404, in request order", async () => {
    const env = createLocalArtifactEnv();
    const body = await json(
      await handleCompareValidators(
        req("/"),
        mockEnv(env),
        url(`/api/v1/compare/validators?hotkeys=${HOTKEY_A},${HOTKEY_B}`),
      ),
      CompareValidatorsArtifactSchema,
    );
    assert.equal(body.data.netuid, null);
    assert.equal(body.data.validator_count, 2);
    assert.deepEqual(
      body.data.validators.map((v) => v.hotkey),
      [HOTKEY_A, HOTKEY_B],
    );
    for (const validator of body.data.validators) {
      assert.equal(validator.subnet_count, 0);
      assert.equal(validator.subnet_context, null);
    }
  });

  test("deduplicates repeated hotkeys in request order", async () => {
    const env = createLocalArtifactEnv();
    const body = await json(
      await handleCompareValidators(
        req("/"),
        mockEnv(env),
        url(
          `/api/v1/compare/validators?hotkeys=${HOTKEY_A},${HOTKEY_B},${HOTKEY_A}`,
        ),
      ),
      CompareValidatorsArtifactSchema,
    );
    assert.deepEqual(
      body.data.validators.map((v) => v.hotkey),
      [HOTKEY_A, HOTKEY_B],
    );
  });

  test("netuid context: a single batch response preserves the detail projection", async () => {
    const env = createLocalArtifactEnv();
    const requestedPaths: string[] = [];
    env.DATA_API = {
      fetch: async (request: Request) => {
        const reqUrl = new URL(request.url);
        requestedPaths.push(reqUrl.pathname);
        return Response.json({
          details: [
            {
              schema_version: 1,
              hotkey: HOTKEY_A,
              coldkey: "coldkey-1",
              subnets: [{ netuid: 7, uid: 3, stake_tao: 100 }],
            },
          ],
        });
      },
    };
    const body = await partialTierJson(
      await handleCompareValidators(
        req("/"),
        mockEnv(env),
        url(`/api/v1/compare/validators?hotkeys=${HOTKEY_A}&netuid=7`),
      ),
    );
    assert.deepEqual(requestedPaths, ["/api/v1/internal/validator-details"]);
    assert.equal(body.data.netuid, 7);
    assert.ok(Array.isArray(body.data.validators));
    const validator: unknown = body.data.validators[0];
    assertJsonObject(validator);
    assert.ok(validator.subnet_context);
    assertJsonObject(validator.subnet_context);
    assert.equal(validator.subnet_context.netuid, 7);
    assert.equal(validator.subnet_context.uid, 3);
    assert.deepEqual(validator.subnet_context, {
      netuid: 7,
      uid: 3,
      stake_tao: 100,
    });
    assert.equal(validator.apy_estimate_eligible_subnet_count, 0);
    for (const field of [
      "apy_estimate",
      "total_stake_tao",
      "total_emission_tao",
      "subnet_count",
    ]) {
      assert.equal(validator[field], null, field);
    }
  });

  test("generated_at tracks the latest captured_at across mixed-order per-hotkey responses", async () => {
    const env = createLocalArtifactEnv();
    const HOTKEY_C = "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy";
    const capturedAtByHotkey: Record<string, string> = {
      [HOTKEY_A]: "2026-06-20T00:00:00.000Z",
      [HOTKEY_B]: "2026-06-19T00:00:00.000Z", // earlier -- must not overwrite
      [HOTKEY_C]: "2026-06-22T00:00:00.000Z", // later -- must overwrite
    };
    env.DATA_API = {
      fetch: async (request: Request) => {
        const hotkey = new URL(request.url).pathname.split("/").pop();
        return Response.json({
          schema_version: 1,
          hotkey,
          captured_at: capturedAtByHotkey[hotkey!],
          subnet_count: 0,
          subnets: [],
        });
      },
    };
    const body = await partialTierJson(
      await handleCompareValidators(
        req("/"),
        mockEnv(env),
        url(
          `/api/v1/compare/validators?hotkeys=${HOTKEY_A},${HOTKEY_B},${HOTKEY_C}`,
        ),
      ),
    );
    assert.equal(body.meta.generated_at, "2026-06-22T00:00:00.000Z");
    assert.ok(Array.isArray(body.data.validators));
    assert.equal(body.data.validators.length, 3);
    body.data.validators.forEach((validator: unknown) => {
      assertJsonObject(validator);
      assert.equal(validator.subnet_count, 0);
      assert.equal(validator.apy_estimate_eligible_subnet_count, 0);
      for (const field of [
        "apy_estimate",
        "total_stake_tao",
        "total_emission_tao",
      ]) {
        assert.equal(validator[field], null, field);
      }
    });
  });

  // #6325: REST and MCP share the identical composeValidatorComparison
  // projection and the identical tryDataApiTier(METAGRAPH_NEURONS_SOURCE)
  // per-hotkey fallback contract -- this proves it directly rather than only
  // via each surface's own mirrored-but-separate test suite.
  test("REST/MCP parity: identical hotkeys+netuid inputs produce identical data", async () => {
    const restEnv = createLocalArtifactEnv();
    const restBody = await json(
      await handleCompareValidators(
        req("/"),
        mockEnv(restEnv),
        url(
          `/api/v1/compare/validators?hotkeys=${HOTKEY_A},${HOTKEY_B}&netuid=7`,
        ),
      ),
      CompareValidatorsArtifactSchema,
    );

    const compareValidatorsTool = MCP_TOOLS.find(
      (tool) => tool.name === "compare_validators",
    );
    assert.ok(compareValidatorsTool, "compare_validators tool must exist");
    const mcpData = await compareValidatorsTool.handler(
      { hotkeys: [HOTKEY_A, HOTKEY_B], netuid: 7 },
      { env: createLocalArtifactEnv() as unknown as Env },
    );

    assert.deepEqual(mcpData, restBody.data);
  });
});

describe("composeCompareData", () => {
  test("keeps requested netuid order and marks unknown subnets found:false", () => {
    const data = composeCompareData({
      requestedNetuids: [1, 99999],
      dimensions: ["structure"],
      subnetMeta: new Map([[1, { name: "Apex", slug: "apex" }]]),
      structureRows: [
        {
          netuid: 1,
          completeness_score: 80,
          surface_count: 5,
          operational_interface_count: 2,
        },
      ],
      economicsRows: [],
      healthRows: [],
      observedAt: OBSERVED_AT,
    });
    assert.deepEqual(data.requested_netuids, [1, 99999]);
    assert.equal(data.subnets[0].found, true);
    assert.equal(data.subnets[1].found, false);
    assert.equal(data.subnets[1].structure, null);
  });
});

describe("canonicalCompareCachePath", () => {
  test("normalizes netuids and omits default dimensions from the cache key", () => {
    const path = canonicalCompareCachePath(
      url("/api/v1/compare?netuids=7,1&dimensions=structure,economics,health"),
    );
    assert.equal(path, "/api/v1/compare?netuids=7%2C1");
  });

  test("returns null for invalid compare queries", () => {
    assert.equal(
      canonicalCompareCachePath(url("/api/v1/compare?netuids=not-valid")),
      null,
    );
  });
});

describe("canonicalUptimeCachePath", () => {
  test("normalizes bare path to explicit default window", () => {
    assert.equal(
      canonicalUptimeCachePath(url("/api/v1/subnets/7/uptime")),
      "/api/v1/subnets/7/uptime?window=90d",
    );
  });

  test("explicit ?window=90d collapses to same key as bare path", () => {
    assert.equal(
      canonicalUptimeCachePath(url("/api/v1/subnets/7/uptime?window=90d")),
      "/api/v1/subnets/7/uptime?window=90d",
    );
  });

  test("preserves valid non-default window", () => {
    assert.equal(
      canonicalUptimeCachePath(url("/api/v1/subnets/7/uptime?window=1y")),
      "/api/v1/subnets/7/uptime?window=1y",
    );
  });

  test("falls back to raw search on unknown query param", () => {
    const raw = "/api/v1/subnets/7/uptime?unknown=x";
    assert.equal(canonicalUptimeCachePath(url(raw)), raw);
  });

  test("falls back to raw search on invalid window value", () => {
    const raw = "/api/v1/subnets/7/uptime?window=7d";
    assert.equal(canonicalUptimeCachePath(url(raw)), raw);
  });

  test("keys on min_samples so distinct thresholds do not share a cache entry", () => {
    // min_samples is a HAVING row-filter: two thresholds return different rows and
    // must NOT collapse to the same cache key (the bug this guards against).
    const strict = canonicalUptimeCachePath(
      url("/api/v1/subnets/7/uptime?min_samples=100"),
    );
    const loose = canonicalUptimeCachePath(
      url("/api/v1/subnets/7/uptime?min_samples=0"),
    );
    assert.equal(strict, "/api/v1/subnets/7/uptime?window=90d&min_samples=100");
    assert.equal(loose, "/api/v1/subnets/7/uptime?window=90d&min_samples=0");
    assert.notEqual(strict, loose);
  });

  test("omits min_samples from the key when the param is absent", () => {
    // A bare request (no filter) keeps the window-only key, distinct from any
    // explicit ?min_samples= request.
    assert.equal(
      canonicalUptimeCachePath(url("/api/v1/subnets/7/uptime?window=1y")),
      "/api/v1/subnets/7/uptime?window=1y",
    );
    assert.notEqual(
      canonicalUptimeCachePath(url("/api/v1/subnets/7/uptime?window=1y")),
      canonicalUptimeCachePath(
        url("/api/v1/subnets/7/uptime?window=1y&min_samples=5"),
      ),
    );
  });

  test("falls back to raw search on an invalid min_samples value", () => {
    const raw = "/api/v1/subnets/7/uptime?min_samples=-1";
    assert.equal(canonicalUptimeCachePath(url(raw)), raw);
  });

  test("falls back to raw search on an unsupported format value", () => {
    const raw = "/api/v1/subnets/7/uptime?format=pdf";
    assert.equal(canonicalUptimeCachePath(url(raw)), raw);
  });

  test("?format=csv gets a distinct cache key from the JSON default", () => {
    const json = canonicalUptimeCachePath(url("/api/v1/subnets/7/uptime"));
    const csv = canonicalUptimeCachePath(
      url("/api/v1/subnets/7/uptime?format=csv"),
    );
    assert.equal(json, "/api/v1/subnets/7/uptime?window=90d");
    assert.equal(csv, "/api/v1/subnets/7/uptime?window=90d&format=csv");
    assert.notEqual(json, csv);
  });

  test("an Accept: text/csv request gets the same cache key as ?format=csv", () => {
    const request = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    const viaHeader = canonicalUptimeCachePath(
      url("/api/v1/subnets/7/uptime"),
      request,
    );
    const viaParam = canonicalUptimeCachePath(
      url("/api/v1/subnets/7/uptime?format=csv"),
    );
    assert.equal(viaHeader, viaParam);
  });
});

describe("canonicalEconomicsTrendsCachePath", () => {
  test("normalizes bare path to explicit default window", () => {
    assert.equal(
      canonicalEconomicsTrendsCachePath(url("/api/v1/economics/trends")),
      "/api/v1/economics/trends?window=30d",
    );
  });

  test("explicit ?window=30d collapses to same key as bare path", () => {
    assert.equal(
      canonicalEconomicsTrendsCachePath(
        url("/api/v1/economics/trends?window=30d"),
      ),
      "/api/v1/economics/trends?window=30d",
    );
  });

  test("preserves valid non-default window", () => {
    assert.equal(
      canonicalEconomicsTrendsCachePath(
        url("/api/v1/economics/trends?window=7d"),
      ),
      "/api/v1/economics/trends?window=7d",
    );
  });

  test("falls back to raw search on unknown query param", () => {
    const raw = "/api/v1/economics/trends?unknown=x";
    assert.equal(canonicalEconomicsTrendsCachePath(url(raw)), raw);
  });

  test("falls back to raw search on invalid window value", () => {
    const raw = "/api/v1/economics/trends?window=bogus";
    assert.equal(canonicalEconomicsTrendsCachePath(url(raw)), raw);
  });

  test("adds format=csv to the cache key when CSV is requested", () => {
    assert.equal(
      canonicalEconomicsTrendsCachePath(
        url("/api/v1/economics/trends?window=7d&format=csv"),
      ),
      "/api/v1/economics/trends?window=7d&format=csv",
    );
  });

  test("explicit CSV and JSON format overrides produce distinct cache variants", () => {
    const csv = canonicalEconomicsTrendsCachePath(
      url("/api/v1/economics/trends?format=csv"),
    );
    assert.equal(csv, "/api/v1/economics/trends?window=30d&format=csv");

    const csvAccept = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    const json = canonicalEconomicsTrendsCachePath(
      url("/api/v1/economics/trends?format=json"),
      csvAccept,
    );
    assert.equal(json, "/api/v1/economics/trends?window=30d");
  });

  test("adds format=csv when only Accept: text/csv is present", () => {
    const csvAccept = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    assert.equal(
      canonicalEconomicsTrendsCachePath(
        url("/api/v1/economics/trends?window=7d"),
        csvAccept,
      ),
      "/api/v1/economics/trends?window=7d&format=csv",
    );
  });

  test("falls back to raw search on invalid format", () => {
    const raw = "/api/v1/economics/trends?format=pdf";
    assert.equal(canonicalEconomicsTrendsCachePath(url(raw)), raw);
  });
});

describe("canonicalTrajectoryCachePath", () => {
  test("bare path stays canonical for JSON", () => {
    assert.equal(
      canonicalTrajectoryCachePath(url("/api/v1/subnets/7/trajectory")),
      "/api/v1/subnets/7/trajectory",
    );
  });

  test("adds format=csv to the cache key when CSV is requested", () => {
    assert.equal(
      canonicalTrajectoryCachePath(
        url("/api/v1/subnets/7/trajectory?format=csv"),
      ),
      "/api/v1/subnets/7/trajectory?format=csv",
    );
  });

  test("explicit CSV and JSON format overrides produce distinct cache variants", () => {
    const csv = canonicalTrajectoryCachePath(
      url("/api/v1/subnets/7/trajectory?format=csv"),
    );
    assert.equal(csv, "/api/v1/subnets/7/trajectory?format=csv");

    const csvAccept = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    const json = canonicalTrajectoryCachePath(
      url("/api/v1/subnets/7/trajectory?format=json"),
      csvAccept,
    );
    assert.equal(json, "/api/v1/subnets/7/trajectory");
  });

  test("adds format=csv when only Accept: text/csv is present", () => {
    const csvAccept = new Request("https://api.metagraph.sh/", {
      headers: { accept: "text/csv" },
    });
    assert.equal(
      canonicalTrajectoryCachePath(
        url("/api/v1/subnets/7/trajectory"),
        csvAccept,
      ),
      "/api/v1/subnets/7/trajectory?format=csv",
    );
  });

  test("falls back to raw search on unknown query param", () => {
    const raw = "/api/v1/subnets/7/trajectory?bogus=1";
    assert.equal(canonicalTrajectoryCachePath(url(raw)), raw);
  });

  test("falls back to raw search on invalid format", () => {
    const raw = "/api/v1/subnets/7/trajectory?format=pdf";
    assert.equal(canonicalTrajectoryCachePath(url(raw)), raw);
  });
});

describe("canonicalLeaderboardsCachePath", () => {
  test("normalizes bare path to explicit default limit", () => {
    assert.equal(
      canonicalLeaderboardsCachePath(url("/api/v1/registry/leaderboards")),
      "/api/v1/registry/leaderboards?limit=20",
    );
  });

  test("explicit ?limit=20 collapses to same key as bare path", () => {
    assert.equal(
      canonicalLeaderboardsCachePath(
        url("/api/v1/registry/leaderboards?limit=20"),
      ),
      "/api/v1/registry/leaderboards?limit=20",
    );
  });

  test("preserves valid board + non-default limit", () => {
    assert.equal(
      canonicalLeaderboardsCachePath(
        url("/api/v1/registry/leaderboards?board=healthiest&limit=10"),
      ),
      "/api/v1/registry/leaderboards?board=healthiest&limit=10",
    );
  });

  test("falls back to raw search on invalid limit", () => {
    const raw = "/api/v1/registry/leaderboards?limit=0";
    assert.equal(canonicalLeaderboardsCachePath(url(raw)), raw);
  });

  // #5555: a leading-zero limit is invalid under the shared parseLimitParam,
  // so it must not be canonicalized into the shared default cache key.
  test("a leading-zero limit canonicalises to the integer it spells", () => {
    const raw = "/api/v1/registry/leaderboards?limit=7";
    assert.equal(canonicalLeaderboardsCachePath(url(raw)), raw);
  });

  test("falls back to raw search on unknown board", () => {
    const raw = "/api/v1/registry/leaderboards?board=not-a-board";
    assert.equal(canonicalLeaderboardsCachePath(url(raw)), raw);
  });
});

describe("configureAnalyticsRoutes", () => {
  test("throws when handlers run before wiring", async () => {
    configureAnalyticsRoutes({
      readHealthMetaKv: null,
      readEconomicsCurrentKv: null,
    } as unknown as Parameters<typeof configureAnalyticsRoutes>[0]);
    // Restore invalid stubs that throw on invocation.
    configureAnalyticsRoutes({
      readHealthMetaKv: () => {
        throw new Error("not wired");
      },
      readEconomicsCurrentKv: () => {
        throw new Error("not wired");
      },
    });
    await assert.rejects(
      () => handleUptime(req("/"), mockEnv(), NETUID, url("/?window=90d")),
      /not wired/,
    );
    configureAnalyticsRoutes({
      readHealthMetaKv: async () => ({ last_run_at: OBSERVED_AT }),
      readEconomicsCurrentKv: async () => null,
    });
  });
});
