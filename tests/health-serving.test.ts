import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";

// One store since #10179: loadReliabilityAggregate reaches it through
// src/read-store.ts, which builds `new Client(...)` itself -- there is no
// binding to hand it. See tests/helpers/pg-mock.ts for why this is a module
// mock and why the controller is built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);
import { pgMockEnv } from "./helpers/pg-mock.ts";
import { HealthSubnetSurfaceSchema } from "../schemas-src/routes/health-surfaces.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { loadReliabilityAggregate } from "../src/reliability-badge.ts";
import {
  OPERATIONAL_KINDS,
  buildGlobalHealth,
  formatBulkTrends,
  formatGlobalIncidents,
  formatTrends,
  mergeFreshness,
  mergeRpcEndpoints,
  overlayArtifactEndpoints,
  overlayCatalogDetail,
  overlayCatalogIndex,
  overlayOverviewHealth,
  overlayRpcPoolEligibility,
  overlaySubnetHealth,
  formatUptime,
  loadSubnetReliability,
  resolveLiveHealth,
  subnetBadgeStatus,
  summarizeRows,
  utcWindowCutoffDay,
  PROBE_CADENCE_MS,
  MIN_INCIDENT_SAMPLES,
} from "../src/health-serving.ts";
import { computeReliability, scoreFromStats } from "../src/reliability.ts";
import { HEALTH_RANK } from "../src/endpoint-score.ts";
import { HealthStatusSchema } from "../schemas-src/shared.ts";
import {
  ErrorEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";
import { HealthSummaryArtifactSchema } from "../schemas-src/routes/health.ts";
import {
  BulkHealthTrendsArtifactSchema,
  GlobalIncidentsArtifactSchema,
  HealthSubnetArtifactSchema,
  HealthTrendsArtifactSchema,
  UptimeArtifactSchema,
} from "../schemas-src/routes/health-surfaces.ts";
import { RpcPoolsArtifactSchema } from "../schemas-src/routes/providers-rpc.ts";
import { SubnetOverviewArtifactSchema } from "../schemas-src/routes/subnet-overview.ts";
import {
  AgentCatalogArtifactSchema,
  AgentCatalogSubnetArtifactSchema,
} from "../schemas-src/routes/agent-catalog.ts";
import {
  SubnetDetailArtifactSchema,
  type EndpointResource,
  type SubnetDetailArtifact,
} from "../schemas-src/routes/subnet-detail.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleRequest } from "../workers/api.ts";
import { mockEnv, parseJsonBody, type Row } from "./row-type.ts";

// A recent prober run time for live KV fixtures that must pass resolveLiveHealth's
// freshness gate (KV health:current is rejected when last_run_at is older than the
// 25-min window). Worker-route tests go through handleRequest and cannot inject a
// clock, so the fixture must be fresh relative to Date.now().
const FRESH_RUN = new Date(Date.now() - 60_000).toISOString();

describe("overlaySubnetHealth", () => {
  test("builds per-subnet health from live rows without stale static surfaces", () => {
    const staticArtifact = {
      schema_version: 1,
      netuid: 7,
      slug: "acme",
      name: "Acme",
      summary: { status: "failed" },
      surfaces: [
        {
          surface_id: "sn7-api",
          kind: "subnet-api",
          status: "failed",
          last_checked: "old",
        },
        {
          surface_id: "sn7-docs",
          kind: "docs",
          status: "ok",
          last_checked: "old",
        },
      ],
    };
    const liveCurrent = {
      last_run_at: "2026-06-11T00:00:00.000Z",
      surfaces: [
        {
          surface_id: "sn7-api",
          netuid: 7,
          kind: "subnet-api",
          status: "ok",
          classification: "live",
          latency_ms: 50,
          last_checked: "2026-06-11T00:00:00.000Z",
          last_ok: "2026-06-11T00:00:00.000Z",
        },
      ],
    };
    const merged = overlaySubnetHealth(staticArtifact, liveCurrent, 7) as Row;
    const api = merged.surfaces.find((s: Row) => s.surface_id === "sn7-api");
    assert.equal(api.status, "ok"); // overlaid live
    assert.equal(api.observed_by, "live-cron-prober");
    assert.equal(
      merged.surfaces.some((s: Row) => s.surface_id === "sn7-docs"),
      false,
    );
    assert.equal(merged.summary.status, "ok"); // recomputed over live set
    assert.equal(merged.summary.ok_count, 1);
    assert.equal(merged.operational_observed_at, "2026-06-11T00:00:00.000Z");
  });

  test("carries the host's TLS state, and null where there is none (#11069)", () => {
    const tls = {
      not_after: "2026-12-11T12:00:00.000Z",
      expires_in_days: 9,
      issuer: "Let's Encrypt",
      san_match: true,
      self_signed: false,
      authorized: true,
      protocol: "TLSv1.3",
      cipher: "TLS_AES_256_GCM_SHA384",
      checked_at: "2026-12-02T00:00:00.000Z",
    };
    const live = (id: string, extra: Row) => ({
      surface_id: id,
      netuid: 7,
      kind: "subnet-api",
      provider: "acme",
      url: `https://${id}.example.dev`,
      status: "ok",
      ...extra,
    });
    const merged = overlaySubnetHealth(
      null,
      {
        last_run_at: "2026-12-02T00:00:00.000Z",
        surfaces: [live("a", { tls }), live("b", { tls: null }), live("c", {})],
      },
      7,
    ) as Row;
    const byId = new Map<string, Row>(
      merged.surfaces.map((row: Row): [string, Row] => [row.surface_id, row]),
    );
    assert.deepEqual(byId.get("a")!.tls, tls);
    assert.equal(byId.get("b")!.tls, null);
    assert.equal(byId.get("c")!.tls, null);
    for (const row of byId.values())
      assert.ok(
        HealthSubnetSurfaceSchema.safeParse(row).success,
        row.surface_id,
      );
  });

  test("returns null with no live snapshot (caller falls back to static)", () => {
    assert.equal(overlaySubnetHealth({ surfaces: [] }, null, 7) as Row, null);
  });
});

describe("buildGlobalHealth", () => {
  test("serves the live operational summary when present", () => {
    const live = {
      generated_at: "g",
      last_run_at: "r",
      summary: { surface_count: 2, status_counts: { ok: 2 } },
      subnets: [{ netuid: 7, status: "ok" }],
    };
    const out = buildGlobalHealth(live, { contract_version: "v" }) as Row;
    assert.equal(out.scope, "operational");
    assert.equal(out.source, "live-cron-prober");
    assert.deepEqual(out.subnets, [{ netuid: 7, status: "ok" }]);
  });

  test("returns null when cold so the caller serves static", () => {
    assert.equal(buildGlobalHealth(null, { subnets: [] }) as Row, null);
  });
});

describe("mergeRpcEndpoints", () => {
  test("overlays live status by id while preserving the artifact contract", () => {
    const stat = {
      schema_version: 1,
      generated_at: "old",
      summary: { total: 2 },
      endpoints: [
        { id: "a", status: "ok", health_source: "probe-derived" },
        { id: "b", status: "ok", health_source: "probe-derived" },
      ],
    };
    const live = {
      last_run_at: "r",
      generated_at: "g",
      endpoints: [
        {
          id: "a",
          status: "failed",
          classification: "dead",
          latency_ms: null,
          pool_eligible: false,
        },
      ],
    };
    const merged = mergeRpcEndpoints(stat, live) as Row;
    const a = merged.endpoints.find((e: Row) => e.id === "a");
    assert.equal(a.status, "failed");
    assert.equal(a.health_source, "probe-derived");
    assert.equal(a.pool_eligible, undefined);
    // Non-derived summary fields (anything besides by_status/archive_supported_count)
    // pass through from the static artifact unchanged.
    assert.equal(merged.summary.total, 2);
    assert.equal(merged.generated_at, "g");
    assert.equal(merged.operational_observed_at, "r");
    assert.equal(merged.endpoints.find((e: Row) => e.id === "b").status, "ok"); // no live → static
  });

  // #9538: `error` reached the served row from the STATIC build only, so a live
  // failing endpoint published error: null while reporting status: "failed" --
  // a consumer could not tell "no errors" from "errors dropped".
  test("overlays the live probe error, and clears a stale one on recovery", () => {
    const stat = {
      schema_version: 1,
      generated_at: "old",
      summary: { total: 2 },
      endpoints: [
        // A stale error baked by an earlier build, on an endpoint that is now ok.
        { id: "a", status: "failed", error: "connect ETIMEDOUT" },
        { id: "b", status: "ok", error: null },
      ],
    };
    const live = {
      last_run_at: "r",
      generated_at: "g",
      endpoints: [
        {
          id: "a",
          status: "ok",
          classification: null,
          latency_ms: 12,
          error: null,
        },
        {
          id: "b",
          status: "failed",
          classification: "dead",
          latency_ms: null,
          error: "probe threw",
        },
      ],
    };
    const merged = mergeRpcEndpoints(stat, live) as Row;
    const a = merged.endpoints.find((e: Row) => e.id === "a");
    const b = merged.endpoints.find((e: Row) => e.id === "b");
    // Recovered: the stale build-time string must NOT survive the overlay.
    assert.equal(a.status, "ok");
    assert.equal(a.error, null);
    // Newly failing: the live reason reaches the caller.
    assert.equal(b.status, "failed");
    assert.equal(b.error, "probe threw");
  });

  test("recomputes summary.by_status and archive_supported_count from the post-overlay endpoints, never the stale static build", () => {
    // Reproduces a live discrepancy: the static build's summary said 4 "degraded"
    // (the state at the last full artifact rebuild), but a later live sweep
    // recovered those same endpoints to "ok" — the served summary must reflect
    // the sweep, not the stale build, or it silently disagrees with the endpoint
    // rows served right alongside it.
    const stat = {
      schema_version: 1,
      summary: {
        endpoint_count: 3,
        by_kind: { "subtensor-rpc": 3 },
        by_status: { degraded: 2, unknown: 1 },
        archive_supported_count: 0,
      },
      endpoints: [
        { id: "a", status: "degraded", archive_support: false },
        { id: "b", status: "degraded", archive_support: false },
        { id: "c", status: "unknown", archive_support: null },
      ],
    };
    const live = {
      last_run_at: "r",
      endpoints: [
        {
          id: "a",
          status: "ok",
          classification: "live",
          archive_support: true,
        },
        {
          id: "b",
          status: "ok",
          classification: "live",
          archive_support: true,
        },
      ],
    };
    const merged = mergeRpcEndpoints(stat, live) as Row;
    assert.deepEqual(merged.summary.by_status, { ok: 2, unknown: 1 });
    assert.equal(merged.summary.archive_supported_count, 2);
    // Fields the overlay never touches (kind/provider are static-only) pass through.
    assert.deepEqual(merged.summary.by_kind, { "subtensor-rpc": 3 });
    assert.equal(merged.summary.endpoint_count, 3);
  });

  test("folds a row with no status into 'unknown' when tallying by_status", () => {
    const stat = {
      schema_version: 1,
      summary: {},
      endpoints: [{ id: "a" }],
    };
    const merged = mergeRpcEndpoints(stat, { endpoints: [] }) as Row;
    assert.deepEqual(merged.summary.by_status, { unknown: 1 });
  });

  test("folds unrecognized live status into unknown on the endpoint row", () => {
    const stat = {
      schema_version: 1,
      endpoints: [{ id: "a", status: "ok", health_source: "probe-derived" }],
    };
    const live = {
      last_run_at: "r",
      endpoints: [
        {
          id: "a",
          status: "throttled",
          classification: "rate-limited",
          latency_ms: 120,
        },
      ],
    };
    const a = (mergeRpcEndpoints(stat, live) as Row).endpoints.find(
      (e: Row) => e.id === "a",
    );
    assert.equal(a.status, "unknown");
  });

  test("a failing endpoint's observed_at is the sweep time, not its stale last_ok", () => {
    const stat = {
      schema_version: 1,
      endpoints: [{ id: "a", status: "ok", health_source: "probe-derived" }],
    };
    const live = {
      last_run_at: "2026-06-11T00:00:00Z",
      endpoints: [
        {
          id: "a",
          status: "failed",
          classification: "dead",
          latency_ms: null,
          // last successful probe was hours ago; the endpoint is failing now.
          last_ok: "2026-06-10T08:00:00Z",
        },
      ],
    };
    const a = (mergeRpcEndpoints(stat, live) as Row).endpoints.find(
      (e: Row) => e.id === "a",
    );
    // health_stale:false claims a fresh observation, so observed_at must be the
    // run time — not the stale last-success timestamp.
    assert.equal(a.health_stale, false);
    assert.equal(a.observed_at, "2026-06-11T00:00:00Z");
  });

  test("observed_at falls back to last_ok, then null, when the run time is absent", () => {
    const stat = {
      schema_version: 1,
      endpoints: [
        { id: "a", status: "ok" },
        { id: "b", status: "ok" },
      ],
    };
    // No last_run_at on the pool → fall back to the endpoint's last_ok, then null.
    const live = {
      endpoints: [
        { id: "a", status: "ok", last_ok: "2026-06-10T08:00:00Z" },
        { id: "b", status: "failed" },
      ],
    };
    const merged = (mergeRpcEndpoints(stat, live) as Row).endpoints;
    assert.equal(
      merged.find((e: Row) => e.id === "a").observed_at,
      "2026-06-10T08:00:00Z",
    );
    assert.equal(merged.find((e: Row) => e.id === "b").observed_at, null);
  });
});

describe("overlayRpcPoolEligibility", () => {
  const baseEndpoint = {
    kind: "subtensor-rpc",
    auth_required: false,
    public_safe: true,
  };
  const pool = {
    id: "finney-rpc",
    endpoints: [
      { ...baseEndpoint, id: "a", url: "https://a", pool_eligible: true },
      { ...baseEndpoint, id: "b", url: "https://b", pool_eligible: true },
    ],
  };
  // #9355. The overlay refreshed status/latency/eligibility but left score,
  // score_reasons, eligible_count and best_endpoint_id as the daily build wrote them.
  // These reproduce the live failure exactly.
  test("recomputes the score from the refreshed status, not the build's", () => {
    // Observed on api.metagraph.sh 2026-08-04: an endpoint serving status:"ok" while
    // carrying a stale `status-degraded` penalty and no `status-ok` bonus, so it
    // scored 0 while genuinely healthy.
    const stale = {
      id: "finney-rpc",
      endpoints: [
        {
          ...baseEndpoint,
          id: "healthy",
          url: "https://healthy",
          status: "degraded",
          score: 0,
          score_reasons: [{ reason: "status-degraded", points: -10 }],
        },
      ],
    };
    const live = {
      endpoints: [{ id: "healthy", status: "ok", latency_ms: 100 }],
    };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    const row = out.endpoints[0];
    assert.equal(row.status, "ok");
    assert.ok(
      row.score > 0,
      `a healthy endpoint must not score 0; got ${row.score}`,
    );
    assert.ok(
      row.score_reasons.some((r: Row) => r.reason === "status-ok"),
      "the refreshed reasons must credit status-ok",
    );
    assert.ok(
      !row.score_reasons.some((r: Row) => r.reason === "status-degraded"),
      "the build-time status-degraded penalty must not survive the overlay",
    );
  });

  test("refreshes archive_support, so the two overlays cannot contradict each other", () => {
    // Measured on production 2026-08-16: `opentensor-archive-rpc` and
    // `onfinality-finney-rpc` reported archive_support TRUE on
    // /api/v1/rpc/endpoints (probed 07:45) and FALSE on /api/v1/rpc/pools in
    // the same minute -- same endpoints, same prober row, two overlays, one of
    // which dropped the field and served the day-old build value.
    const stale = {
      id: "finney-rpc",
      endpoints: [
        {
          ...baseEndpoint,
          id: "archive",
          url: "https://archive",
          status: "ok",
          archive_support: false,
        },
      ],
    };
    const live = {
      endpoints: [
        { id: "archive", status: "ok", latency_ms: 100, archive_support: true },
      ],
    };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    const row = out.endpoints[0];
    assert.equal(row.archive_support, true);
    // NOT cosmetic: score is recomputed from this row, and endpoint-score gives
    // archive-support +15. A stale `false` deducted it from exactly the
    // endpoints an archive consumer should rank first.
    assert.ok(
      row.score_reasons.some((r: Row) => r.reason === "archive-support"),
      "the refreshed row must earn the archive-support bonus",
    );
  });

  test("a missing live observation keeps the build's archive_support", () => {
    // The probe omits the field entirely on a transport error. Reading that
    // absence as "not an archive" would demote a real archive node on one bad
    // sweep -- the same reason latency_ms falls back rather than nulling.
    const stale = {
      id: "finney-rpc",
      endpoints: [
        {
          ...baseEndpoint,
          id: "archive",
          url: "https://archive",
          status: "ok",
          archive_support: true,
        },
      ],
    };
    const live = { endpoints: [{ id: "archive", status: "ok" }] };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    assert.equal(out.endpoints[0].archive_support, true);
  });

  test("a dead endpoint never outranks a healthy one", () => {
    // The live shape: a decommissioned host (metagraphed-infra#225, Cloudflare 1033)
    // held a stale latency sample worth +16 and outranked four `ok` endpoints on 0.
    const stale = {
      id: "finney-rpc",
      endpoints: [
        {
          ...baseEndpoint,
          id: "dead",
          url: "https://dead",
          status: "ok",
          latency_ms: 412,
          score: 6,
        },
        {
          ...baseEndpoint,
          id: "healthy",
          url: "https://healthy",
          status: "degraded",
          latency_ms: 986,
          score: 0,
        },
      ],
    };
    const live = {
      endpoints: [
        { id: "dead", status: "degraded", latency_ms: 412 },
        { id: "healthy", status: "ok", latency_ms: 986 },
      ],
    };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    assert.equal(
      out.endpoints[0].id,
      "healthy",
      "the ok endpoint must sort above the degraded one despite worse latency",
    );
    assert.equal(out.best_endpoint_id, "healthy");
  });

  test("recomputes eligible_count and best_endpoint_id from the refreshed rows", () => {
    // Live `finney-rpc` served best_endpoint_id:null while four endpoints were
    // eligible -- the field was frozen at a build where none of them was.
    const stale = {
      id: "finney-rpc",
      endpoints: [
        { ...baseEndpoint, id: "a", url: "https://a", status: "failed" },
        { ...baseEndpoint, id: "b", url: "https://b", status: "failed" },
      ],
      eligible_count: 0,
      best_endpoint_id: null,
    };
    const live = {
      endpoints: [
        { id: "a", status: "ok", latency_ms: 50 },
        { id: "b", status: "ok", latency_ms: 900 },
      ],
    };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    assert.equal(out.eligible_count, 2);
    assert.equal(out.best_endpoint_id, "a", "lowest latency among equals wins");
  });

  test("an ineligible endpoint is never named best, however well it scores", () => {
    const stale = {
      id: "finney-rpc",
      endpoints: [
        {
          ...baseEndpoint,
          id: "gated",
          url: "https://gated",
          auth_required: true,
          status: "ok",
        },
        { ...baseEndpoint, id: "open", url: "https://open", status: "ok" },
      ],
    };
    const live = {
      endpoints: [
        { id: "gated", status: "ok", latency_ms: 10 },
        { id: "open", status: "ok", latency_ms: 800 },
      ],
    };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    assert.equal(out.best_endpoint_id, "open");
  });

  test("a confirmed-healthy endpoint outranks one that was healthy yesterday", () => {
    // A row the prober did not cover keeps the build's status, which can be up to a
    // day old. Ranking it equal to a just-confirmed `ok` is how a host that died
    // hours ago holds a top slot until the next rebuild.
    const stale = {
      id: "finney-rpc",
      endpoints: [
        {
          ...baseEndpoint,
          id: "yesterday",
          url: "https://yesterday",
          status: "ok",
          latency_ms: 10,
          score: 99,
        },
        {
          ...baseEndpoint,
          id: "confirmed",
          url: "https://confirmed",
          status: "ok",
          latency_ms: 900,
          score: 60,
        },
      ],
    };
    const live = {
      endpoints: [{ id: "confirmed", status: "ok", latency_ms: 900 }],
    };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    assert.equal(out.endpoints[0].id, "confirmed");
    assert.equal(out.endpoints[0].health_stale, false);
    assert.equal(out.endpoints[1].health_stale, true);
    assert.equal(out.best_endpoint_id, "confirmed");
  });

  test("an uncovered endpoint is rescored but never promoted into eligibility", () => {
    // Rescoring keeps every row on one scale. Re-deriving ELIGIBILITY without live
    // data would promote an endpoint the build excluded for a reason this overlay
    // does not model, which is widening a public pool on an absence of evidence.
    const stale = {
      id: "finney-rpc",
      endpoints: [
        {
          ...baseEndpoint,
          id: "excluded",
          url: "https://excluded",
          status: "ok",
          latency_ms: 100,
          score: 999,
          pool_eligible: false,
          pool_eligibility_reasons: ["status-degraded"],
        },
      ],
    };
    const out = overlayRpcPoolEligibility(stale, { endpoints: [] }) as Row;
    assert.equal(out.endpoints[0].pool_eligible, false);
    assert.notEqual(
      out.endpoints[0].score,
      999,
      "the build's score must not survive on a different scale to the rest",
    );
    assert.equal(out.eligible_count, 0);
    assert.equal(out.best_endpoint_id, null);
  });

  test("thirty days of reliability outranks one fast probe", () => {
    // The measured case (#9357): OnFinality answered an 87-byte system_health in 241ms
    // and took 78.6s for a 15.4 MB call, while entrypoint-finney probed at 510ms and
    // did the same call in 8.6s. With both `ok` and the same base score, the single
    // probe WAS the ranking.
    const stale = {
      id: "finney-wss",
      endpoints: [
        { ...baseEndpoint, id: "fast-probe-bad-neighbour", url: "wss://a" },
        { ...baseEndpoint, id: "steady", url: "wss://b" },
      ],
    };
    const live = {
      endpoints: [
        {
          id: "fast-probe-bad-neighbour",
          status: "ok",
          latency_ms: 241,
          reliability_score: 71,
        },
        { id: "steady", status: "ok", latency_ms: 510, reliability_score: 98 },
      ],
    };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    assert.equal(out.endpoints[0].id, "steady");
    assert.equal(out.best_endpoint_id, "steady");
  });

  test("latency still decides between endpoints with no history", () => {
    // Reliability is a refinement, not a replacement: a pool of brand-new endpoints
    // must still order by something rather than collapsing to id order.
    const stale = {
      id: "finney-wss",
      endpoints: [
        { ...baseEndpoint, id: "slow", url: "wss://a" },
        { ...baseEndpoint, id: "quick", url: "wss://b" },
      ],
    };
    const live = {
      endpoints: [
        { id: "slow", status: "ok", latency_ms: 900 },
        { id: "quick", status: "ok", latency_ms: 90 },
      ],
    };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    assert.equal(out.endpoints[0].id, "quick");
    assert.equal(out.endpoints[0].reliability_score, null);
  });

  test("an endpoint with no history never outranks one with a record", () => {
    // "No record" is not a neutral score. A new endpoint has not earned a position
    // ahead of one carrying thirty days of evidence, however well it just probed.
    const stale = {
      id: "finney-wss",
      endpoints: [
        { ...baseEndpoint, id: "newcomer", url: "wss://a" },
        { ...baseEndpoint, id: "proven", url: "wss://b" },
      ],
    };
    const live = {
      endpoints: [
        { id: "newcomer", status: "ok", latency_ms: 10 },
        { id: "proven", status: "ok", latency_ms: 800, reliability_score: 0 },
      ],
    };
    const out = overlayRpcPoolEligibility(stale, live) as Row;
    assert.equal(out.endpoints[0].id, "proven");
  });

  // Avoids hand-maintaining two lists: a status added to the zod enum without a rank
  // here would sort as `unknown` and nothing would say so.
  test("every declared health status has an explicit rank", () => {
    assert.deepEqual(
      Object.keys(HEALTH_RANK).sort(),
      [...HealthStatusSchema.options].sort(),
    );
  });

  test("drops endpoints only after sustained (>=2) consecutive failures", () => {
    const live = {
      endpoints: [
        { id: "a", status: "failed", consecutive_failures: 1 }, // transient blip → stays (hysteresis)
        { id: "b", status: "failed", consecutive_failures: 2 }, // sustained (~30 min at 15-min cadence) → drop
      ],
    };
    const out = overlayRpcPoolEligibility(pool, live) as Row;
    assert.equal(
      out.endpoints.find((e: Row) => e.id === "a").pool_eligible,
      true,
    );
    assert.equal(
      out.endpoints.find((e: Row) => e.id === "b").pool_eligible,
      false,
    );
    assert.deepEqual(
      out.endpoints.find((e: Row) => e.id === "b").pool_eligibility_reasons,
      ["sustained-down"],
    );
  });
  test("immediately drops wrong-chain endpoints from the proxy pool", () => {
    const live = {
      endpoints: [
        {
          id: "a",
          status: "failed",
          classification: "wrong-chain",
          consecutive_failures: 1,
        },
      ],
    };
    const out = overlayRpcPoolEligibility(pool, live) as Row;
    assert.equal(
      out.endpoints.find((e: Row) => e.id === "a").pool_eligible,
      false,
    );
    assert.equal(
      out.endpoints.find((e: Row) => e.id === "b").pool_eligible,
      true,
    );
  });

  test("folds unrecognized live status into unknown on the pool endpoint row", () => {
    const live = {
      endpoints: [
        {
          id: "a",
          status: "throttled",
          classification: "rate-limited",
          consecutive_failures: 0,
        },
      ],
    };
    const out = overlayRpcPoolEligibility(pool, live) as Row;
    assert.equal(
      out.endpoints.find((e: Row) => e.id === "a").status,
      "unknown",
    );
  });

  test("returns the static pool unchanged when live is cold", () => {
    assert.equal(overlayRpcPoolEligibility(pool, null) as Row, pool);
  });

  // Live-reproduced 2026-07-12: the static daily build had marked all 4
  // finney-rpc endpoints pool_eligible:false ("status-degraded"); the 15-min
  // live-cron-prober had since found them status:"ok" again, but the served
  // /rpc/pools output kept showing pool_eligible:false with the STALE reason
  // -- and POST /rpc/v1/finney genuinely 503'd ("No eligible public RPC
  // endpoint") because orderSafeRpcEndpoints filters on this same field. A
  // recovered endpoint must become eligible again from the live status, not
  // stay pinned to whatever the last daily rebuild happened to compute.
  test("restores eligibility once a previously-degraded endpoint's live status recovers to ok", () => {
    const degradedPool = {
      id: "finney-rpc",
      endpoints: [
        {
          ...baseEndpoint,
          id: "a",
          url: "https://a",
          pool_eligible: false,
          pool_eligibility_reasons: ["status-degraded"],
          status: "degraded",
        },
      ],
    };
    const live = {
      endpoints: [{ id: "a", status: "ok", consecutive_failures: 0 }],
    };
    const out = overlayRpcPoolEligibility(degradedPool, live) as Row;
    const a = out.endpoints.find((e: Row) => e.id === "a");
    assert.equal(a.status, "ok");
    assert.equal(a.pool_eligible, true);
    assert.deepEqual(a.pool_eligibility_reasons, ["eligible"]);
  });

  test("a single non-ok probe (below the sustained-down threshold) keeps eligibility (hysteresis)", () => {
    const live = {
      endpoints: [{ id: "a", status: "degraded", consecutive_failures: 1 }],
    };
    const out = overlayRpcPoolEligibility(pool, live) as Row;
    const a = out.endpoints.find((e: Row) => e.id === "a");
    assert.equal(a.pool_eligible, true);
    assert.deepEqual(a.pool_eligibility_reasons, ["eligible"]);
  });

  test("structural policy (auth_required/public_safe/kind) stays disqualifying regardless of live health", () => {
    const authedPool = {
      endpoints: [
        {
          ...baseEndpoint,
          id: "a",
          auth_required: true,
          pool_eligible: false,
        },
      ],
    };
    const live = {
      endpoints: [{ id: "a", status: "ok", consecutive_failures: 0 }],
    };
    const out = overlayRpcPoolEligibility(authedPool, live) as Row;
    const a = out.endpoints.find((e: Row) => e.id === "a");
    assert.equal(a.status, "ok"); // live status still refreshed for display
    assert.equal(a.pool_eligible, false); // but structural policy still excludes it
    assert.deepEqual(a.pool_eligibility_reasons, ["auth-required"]);
  });
});

describe("mergeFreshness", () => {
  test("marks surface-health current + warn from live meta", () => {
    const stat = {
      sources: [
        {
          id: "surface-health",
          as_of: null,
          status: "missing",
          stale_behavior: "block",
        },
        {
          id: "native-subnets",
          as_of: "x",
          status: "captured",
          stale_behavior: "block",
        },
      ],
      summary: {},
    };
    const out = mergeFreshness(stat, {
      last_run_at: "2026-06-11T00:00:00.000Z",
    }) as Row;
    const sh = out.sources.find((s: Row) => s.id === "surface-health");
    assert.equal(sh.as_of, "2026-06-11T00:00:00.000Z");
    assert.equal(sh.status, "current");
    assert.equal(sh.stale_behavior, "warn");
    // Other blocking sources are untouched.
    assert.equal(
      out.sources.find((s: Row) => s.id === "native-subnets").stale_behavior,
      "block",
    );
    assert.equal(out.summary.health_probe_as_of, "2026-06-11T00:00:00.000Z");
  });

  // The publish stamps only what IT captured, so the two freshest tiers —
  // economics (~3h, its own schedule) and the live chain reads (per request) — never
  // appeared here at all. A consumer gating on this route would have rejected data
  // hours newer than the number it was reading.
  describe("the lanes that move independently of the publish", () => {
    const NOW = Date.parse("2026-08-05T04:00:00.000Z");
    const base = {
      sources: [{ id: "surface-health", as_of: null, status: "missing" }],
      summary: {},
    };
    const merge = (lanes: Record<string, unknown>) =>
      mergeFreshness(
        base,
        { last_run_at: "2026-08-05T03:45:00.000Z" },
        {
          now: NOW,
          ...lanes,
        },
      ) as Row;

    test("reports the economics tier with the captured_at /economics returns", () => {
      const out = merge({ economicsCapturedAt: "2026-08-05T03:26:09.362Z" });
      const econ = out.sources.find((s: Row) => s.id === "economics-live");
      assert.equal(econ.lane, "economics");
      assert.equal(econ.as_of, "2026-08-05T03:26:09.362Z");
      assert.equal(econ.status, "current", "34 minutes old, inside the window");
      assert.equal(out.summary.economics_as_of, "2026-08-05T03:26:09.362Z");
    });

    test("reports the live-RPC tier with the queried_at /network/parameters returns", () => {
      const out = merge({ parametersQueriedAt: "2026-08-05T03:59:00.000Z" });
      const rpc = out.sources.find((s: Row) => s.id === "chain-parameters");
      assert.equal(rpc.lane, "live-rpc");
      assert.equal(rpc.status, "current");
      assert.equal(out.summary.live_rpc_as_of, "2026-08-05T03:59:00.000Z");
    });

    test("an economics blob past the serving window reads stale", () => {
      // The same 8h window resolveLiveEconomics itself gates on, so this route and the
      // serving tier can never disagree about whether economics is stale.
      const out = merge({ economicsCapturedAt: "2026-08-04T19:00:00.000Z" });
      assert.equal(
        out.sources.find((s: Row) => s.id === "economics-live").status,
        "stale",
      );
    });

    test("a cold tier reports missing, not an age it does not have", () => {
      const out = merge({});
      for (const id of ["economics-live", "chain-parameters"]) {
        const source = out.sources.find((s: Row) => s.id === id);
        assert.equal(source.status, "missing");
        assert.equal(source.as_of, null);
      }
      assert.equal(out.summary.economics_as_of, null);
    });

    test("an unparseable timestamp is missing rather than infinitely stale", () => {
      const out = merge({ economicsCapturedAt: "not-a-date" });
      assert.equal(
        out.sources.find((s: Row) => s.id === "economics-live").status,
        "missing",
      );
    });

    test("neither lane can block a publish it is not part of", () => {
      const out = merge({
        economicsCapturedAt: "2026-08-05T03:26:09.362Z",
        parametersQueriedAt: "2026-08-05T03:59:00.000Z",
      });
      for (const id of ["economics-live", "chain-parameters"]) {
        const source = out.sources.find((s: Row) => s.id === id);
        assert.equal(source.required_for_publish, false);
        assert.equal(source.stale_behavior, "warn");
      }
    });

    test("leaves the built sources untouched", () => {
      const out = merge({ economicsCapturedAt: "2026-08-05T03:26:09.362Z" });
      assert.equal(out.sources.length, 3, "one built source plus the two live");
      assert.equal(out.sources[0].id, "surface-health");
    });
  });
});

describe("formatTrends", () => {
  test("computes uptime_ratio + avg latency per window", () => {
    const out = formatTrends({
      netuid: 7,
      observedAt: "r",
      windows: {
        "7d": [
          { surface_id: "a", total: 100, ok_count: 95, avg_latency_ms: 50.4 },
        ],
        "30d": [
          { surface_id: "a", total: 400, ok_count: 380, avg_latency_ms: 60.9 },
        ],
      },
    }) as Row;
    assert.equal(out.windows["7d"].uptime_ratio, 0.95);
    assert.equal(out.windows["7d"].surfaces[0].avg_latency_ms, 50);
    assert.equal(out.windows["30d"].uptime_ratio, 0.95);
    assert.equal(out.netuid, 7);
  });
  test("clamps a sub-perfect uptime_ratio that would round up to 1", () => {
    const out = formatTrends({
      netuid: 7,
      observedAt: "r",
      windows: {
        "7d": [{ surface_id: "a", total: 25000, ok_count: 24999 }],
      },
    }) as Row;
    assert.equal(out.windows["7d"].uptime_ratio, 0.9999);
    assert.equal(out.windows["7d"].surfaces[0].uptime_ratio, 0.9999);
    const perfect = formatTrends({
      netuid: 7,
      observedAt: "r",
      windows: {
        "7d": [{ surface_id: "a", total: 25000, ok_count: 25000 }],
      },
    }) as Row;
    assert.equal(perfect.windows["7d"].uptime_ratio, 1);
  });
  test("empty windows yield null ratios (D1 cold)", () => {
    const out = formatTrends({
      netuid: 7,
      observedAt: null,
      windows: { "7d": [], "30d": [] },
    }) as Row;
    assert.equal(out.windows["7d"].uptime_ratio, null);
    assert.equal(out.windows["7d"].samples, 0);
    assert.equal(out.windows["7d"].latency_sample_count, 0);
  });
  test("exposes p50/p95/p99 tail + healthy-sample count per surface", () => {
    const out = formatTrends({
      netuid: 7,
      observedAt: "r",
      windows: {
        "7d": [
          {
            surface_id: "a",
            total: 100,
            ok_count: 96,
            latency_samples: 96,
            avg_latency_ms: 50.4,
            p50: 40.6,
            p95: 410.2,
            p99: 900,
          },
        ],
      },
    }) as Row;
    const surface = out.windows["7d"].surfaces[0];
    assert.equal(surface.avg_latency_ms, 50);
    assert.equal(surface.latency_sample_count, 96);
    assert.deepEqual(surface.latency_ms, { p50: 41, p95: 410, p99: 900 });
    // Window total rolls up the healthy-sample counts.
    assert.equal(out.windows["7d"].latency_sample_count, 96);
  });
});

describe("subnetBadgeStatus", () => {
  test("finds the subnet rollup", () => {
    const live = { subnets: [{ netuid: 7, status: "degraded" }] };
    assert.equal((subnetBadgeStatus(live, 7) as Row).status, "degraded");
    assert.equal(subnetBadgeStatus(live, 9) as Row, null);
  });
});

describe("summarizeRows / rollupStatus", () => {
  const row = (status: unknown, extra: Row = {}) => ({ status, ...extra });

  test("empty rows → unknown status, null aggregates", () => {
    const out = summarizeRows([]) as Row;
    assert.equal(out.status, "unknown");
    assert.equal(out.surface_count, 0);
    assert.equal(out.last_checked, null);
    assert.equal(out.last_ok, null);
    assert.equal(out.avg_latency_ms, null);
  });
  test("all-unknown → unknown", () => {
    assert.equal(
      (summarizeRows([row("unknown"), row("unknown")]) as Row).status,
      "unknown",
    );
  });
  test("all-ok → ok", () => {
    assert.equal((summarizeRows([row("ok"), row("ok")]) as Row).status, "ok");
  });
  test("ok + failed mix → degraded", () => {
    assert.equal(
      (summarizeRows([row("ok"), row("failed")]) as Row).status,
      "degraded",
    );
  });
  test("ok + degraded mix → degraded", () => {
    assert.equal(
      (summarizeRows([row("ok"), row("degraded")]) as Row).status,
      "degraded",
    );
  });
  test("degraded + failed (no ok) → degraded (right-hand OR operand)", () => {
    // ok=0 so the `(counts.ok||0)>0` left operand is false; degraded>0 carries it.
    assert.equal(
      (summarizeRows([row("degraded"), row("failed")]) as Row).status,
      "degraded",
    );
  });
  test("all-failed (no ok, no degraded) → failed", () => {
    const out = summarizeRows([row("failed"), row("failed")]) as Row;
    assert.equal(out.status, "failed");
    assert.equal(out.failed_count, 2);
  });
  test("unrecognized status values roll up as unknown, not ok", () => {
    const out = summarizeRows([row("weird"), row("weird")]) as Row;
    assert.equal(out.status, "unknown");
    assert.equal(out.unknown_count, 2);
    assert.equal(out.ok_count, 0);
    assert.equal(out.failed_count, 0);
  });
  test("null or missing status is treated as unknown", () => {
    const out = summarizeRows([row(null), { status: undefined }]) as Row;
    assert.equal(out.status, "unknown");
    assert.equal(out.unknown_count, 2);
  });
  test("aggregates latency (rounded), latest last_checked/last_ok", () => {
    const out = summarizeRows([
      row("ok", {
        latency_ms: 10,
        last_checked: "2026-06-11T00:00:00.000Z",
        last_ok: "2026-06-11T00:00:00.000Z",
      }),
      row("ok", {
        latency_ms: 25,
        last_checked: "2026-06-11T00:05:00.000Z",
        last_ok: "2026-06-10T23:00:00.000Z",
      }),
      // Non-finite latency is skipped from the average.
      row("ok", { latency_ms: null, last_checked: null, last_ok: null }),
    ]) as Row;
    assert.equal(out.avg_latency_ms, 18); // round((10+25)/2)
    assert.equal(out.latency_sample_count, 2); // the null-latency row is excluded
    assert.equal(out.last_checked, "2026-06-11T00:05:00.000Z"); // latest
    assert.equal(out.last_ok, "2026-06-11T00:00:00.000Z"); // latest non-null
  });
  test("avg_latency_ms counts ok probes only", () => {
    const out = summarizeRows([
      row("ok", { latency_ms: 100 }),
      row("failed", { latency_ms: 9000 }),
    ]) as Row;
    assert.equal(out.avg_latency_ms, 100);
    assert.equal(out.latency_sample_count, 1);
  });
});

describe("OPERATIONAL_KINDS export", () => {
  test("is a Set of the operational surface kinds", () => {
    assert.ok(OPERATIONAL_KINDS instanceof Set);
    assert.ok(OPERATIONAL_KINDS.has("subtensor-rpc"));
    assert.ok(OPERATIONAL_KINDS.has("data-artifact"));
    assert.equal(OPERATIONAL_KINDS.has("docs"), false);
  });
});

describe("overlaySubnetHealth (additional paths)", () => {
  test("null/empty live → null (no surfaces array)", () => {
    assert.equal(overlaySubnetHealth({ surfaces: [] }, null, 7) as Row, null);
    assert.equal(overlaySubnetHealth({ surfaces: [] }, {}, 7) as Row, null);
    assert.equal(
      overlaySubnetHealth({ surfaces: [] }, { surfaces: "nope" }, 7) as Row,
      null,
    );
  });

  test("no live rows for the netuid AND no static artifact → null", () => {
    const live = {
      surfaces: [{ surface_id: "x", netuid: 99, status: "ok" }],
    };
    assert.equal(overlaySubnetHealth(null, live, 7) as Row, null);
  });

  test("static null but live present → builds from live only", () => {
    const live = {
      last_run_at: "2026-06-11T00:00:00.000Z",
      surfaces: [
        {
          surface_id: "sn7-rpc",
          netuid: 7,
          kind: "subtensor-rpc",
          provider: "prov",
          url: "https://rpc",
          status: "ok",
          classification: "live",
          latency_ms: 30,
          status_code: 200,
          last_checked: "2026-06-11T00:00:00.000Z",
          last_ok: "2026-06-11T00:00:00.000Z",
        },
      ],
    };
    const out = overlaySubnetHealth(null, live, 7) as Row;
    assert.equal(out.netuid, 7);
    assert.equal(out.schema_version, 1); // default when no static
    assert.equal(out.surfaces.length, 1);
    const pushed = out.surfaces[0];
    assert.equal(pushed.surface_id, "sn7-rpc");
    assert.equal(pushed.kind, "subtensor-rpc");
    assert.equal(pushed.provider, "prov");
    assert.equal(pushed.url, "https://rpc");
    assert.equal(pushed.status_code, 200);
    assert.equal(pushed.observed_by, "live-cron-prober");
    assert.equal(out.summary.status, "ok");
  });

  test("folds unrecognized live status into unknown on each surface row", () => {
    const live = {
      last_run_at: "2026-06-13T00:00:00.000Z",
      surfaces: [
        {
          surface_id: "sn7-api",
          netuid: 7,
          kind: "subnet-api",
          provider: "prov",
          url: "https://api",
          status: "throttled",
          classification: "rate-limited",
          latency_ms: 120,
          last_checked: "2026-06-13T00:00:00.000Z",
          last_ok: "2026-06-13T00:00:00.000Z",
        },
      ],
    };
    const out = overlaySubnetHealth(null, live, 7) as Row;
    assert.equal(out.surfaces[0].status, "unknown");
    assert.equal(out.summary.status, "unknown");
    assert.equal(out.summary.unknown_count, 1);
  });

  test("static artifact without a surfaces array → treated as empty, live pushed", () => {
    const live = {
      last_run_at: null,
      surfaces: [
        {
          surface_id: "sn7-rpc",
          netuid: 7,
          kind: "subtensor-rpc",
          status: "ok",
        },
      ],
    };
    const out = overlaySubnetHealth({ schema_version: 2 }, live, 7) as Row;
    assert.equal(out.schema_version, 2);
    assert.equal(out.surfaces.length, 1);
    assert.equal(out.surfaces[0].observed_by, "live-cron-prober");
    assert.equal(out.operational_observed_at, null); // last_run_at falsy → null
  });

  test("live surfaces NOT in static get pushed as new operational surfaces", () => {
    const staticArtifact = {
      schema_version: 1,
      contract_version: "cv",
      generated_at: "ga",
      slug: "acme",
      name: "Acme",
      surfaces: [
        { surface_id: "sn7-api", kind: "subnet-api", status: "failed" },
      ],
    };
    const live = {
      last_run_at: "2026-06-11T00:00:00.000Z",
      surfaces: [
        // Matches an existing static surface (replace branch).
        {
          surface_id: "sn7-api",
          netuid: 7,
          kind: "subnet-api",
          status: "ok",
          latency_ms: 10,
        },
        // Brand new operational surface (push branch).
        {
          surface_id: "sn7-new",
          netuid: 7,
          kind: "sse",
          provider: "p2",
          url: "https://sse",
          status: "ok",
          classification: "live",
          latency_ms: 20,
          status_code: 200,
          last_checked: "2026-06-11T00:00:00.000Z",
          last_ok: "2026-06-11T00:00:00.000Z",
        },
        // Different netuid → ignored entirely.
        { surface_id: "other", netuid: 99, kind: "sse", status: "failed" },
      ],
    };
    const out = overlaySubnetHealth(staticArtifact, live, 7) as Row;
    assert.equal(out.contract_version, "cv");
    assert.equal(out.generated_at, "ga");
    assert.equal(out.slug, "acme");
    assert.equal(out.name, "Acme");
    const ids = out.surfaces.map((s: Row) => s.surface_id).sort();
    assert.deepEqual(ids, ["sn7-api", "sn7-new"]);
    const pushed = out.surfaces.find((s: Row) => s.surface_id === "sn7-new");
    assert.equal(pushed.observed_by, "live-cron-prober");
    assert.equal(pushed.netuid, 7);
    assert.equal(out.summary.status, "ok");
    assert.equal(out.summary.ok_count, 2);
  });
});

describe("buildGlobalHealth (additional paths)", () => {
  test("null live → null", () => {
    assert.equal(buildGlobalHealth(null, {}) as Row, null);
  });
  test("live without a summary → null", () => {
    assert.equal(buildGlobalHealth({ generated_at: "g" }, {}) as Row, null);
  });
  test("defaults subnets to [] and falls back last_run_at to null", () => {
    const out = buildGlobalHealth(
      { generated_at: "g", summary: { status: "ok" } },
      null,
    ) as Row;
    assert.deepEqual(out.subnets, []);
    assert.equal(out.operational_observed_at, null);
    assert.equal(out.contract_version, undefined);
  });
});

describe("subnetBadgeStatus (additional paths)", () => {
  test("null live → null", () => {
    assert.equal(subnetBadgeStatus(null, 7) as Row, null);
  });
  test("live without subnets array → null", () => {
    assert.equal(subnetBadgeStatus({ subnets: "nope" }, 7) as Row, null);
  });
});

describe("mergeRpcEndpoints (additional paths)", () => {
  test("null live or live without endpoints array → null", () => {
    assert.equal(mergeRpcEndpoints({ endpoints: [] }, null) as Row, null);
    assert.equal(mergeRpcEndpoints({ endpoints: [] }, {}) as Row, null);
    assert.equal(
      mergeRpcEndpoints({ endpoints: [] }, { endpoints: "nope" }) as Row,
      null,
    );
  });

  test("archive_support falls back to the static value when live omits it", () => {
    const stat = {
      schema_version: 3,
      contract_version: "cv",
      generated_at: "old",
      summary: { total: 1 },
      endpoints: [{ id: "a", status: "ok", archive_support: true }],
    };
    const live = {
      last_run_at: "r",
      generated_at: "g",
      endpoints: [
        // archive_support undefined → keep static true; last_ok null → use last_run_at.
        {
          id: "a",
          status: "ok",
          classification: "live",
          latency_ms: 5,
          last_ok: null,
          pool_eligible: true,
        },
      ],
    };
    const out = mergeRpcEndpoints(stat, live) as Row;
    assert.equal(out.schema_version, 3);
    assert.equal(out.contract_version, "cv");
    const a = out.endpoints.find((e: Row) => e.id === "a");
    assert.equal(a.archive_support, true); // fallback to static
    assert.equal(a.health_source, "probe-derived");
    assert.equal(a.health_stale, false);
    assert.equal(a.pool_eligible, undefined);
    assert.equal(out.summary.total, 1); // other static summary fields pass through
    assert.deepEqual(out.summary.by_status, { ok: 1 }); // recomputed, not stale-static
    assert.equal(out.summary.archive_supported_count, 1); // recomputed from the fallback value
    assert.equal(a.observed_at, "r"); // last_ok null → last_run_at
  });

  test("static WITHOUT an endpoints array → null so caller serves static", () => {
    const live = {
      last_run_at: "r",
      generated_at: "g",
      endpoints: [{ id: "x", status: "ok" }],
    };
    assert.equal(mergeRpcEndpoints({ schema_version: 1 }, live) as Row, null);
  });

  test("static null entirely → null so caller serves static", () => {
    const live = {
      last_run_at: null,
      generated_at: "g",
      endpoints: [{ id: "x", status: "ok" }],
    };
    assert.equal(mergeRpcEndpoints(null, live) as Row, null);
  });
});

describe("overlayRpcPoolEligibility (additional paths)", () => {
  test("null pool → returned unchanged (null)", () => {
    assert.equal(
      overlayRpcPoolEligibility(null, { endpoints: [] }) as Row,
      null,
    );
  });
  test("live without endpoints array → pool unchanged", () => {
    const pool = { endpoints: [{ id: "a", pool_eligible: true }] };
    assert.equal(
      overlayRpcPoolEligibility(pool, { endpoints: "nope" }) as Row,
      pool,
    );
    assert.equal(overlayRpcPoolEligibility(pool, {}) as Row, pool);
  });

  test("endpoint with no live match stays unchanged; latency fallback used", () => {
    const base = {
      kind: "subtensor-rpc",
      auth_required: false,
      public_safe: true,
    };
    const pool = {
      endpoints: [
        { ...base, id: "a", pool_eligible: true, latency_ms: 11 },
        { ...base, id: "no-live", pool_eligible: true, latency_ms: 99 },
      ],
    };
    const live = {
      endpoints: [
        // status ok → not sustained-down even if a stray failure count exists;
        // latency_ms missing → fall back to endpoint.latency_ms.
        { id: "a", status: "ok", consecutive_failures: 5 },
      ],
    };
    const out = overlayRpcPoolEligibility(pool, live) as Row;
    const a = out.endpoints.find((e: Row) => e.id === "a");
    assert.equal(a.pool_eligible, true); // status ok ⇒ not sustainedDown
    assert.equal(a.latency_ms, 11); // fallback to endpoint.latency_ms
    assert.equal(a.health_source, "live-cron-prober");
    const noLive = out.endpoints.find((e: Row) => e.id === "no-live");
    assert.equal(noLive.latency_ms, 99);
    assert.equal(noLive.health_source, undefined); // untouched
  });

  test("pool without an endpoints array → maps over [] (no throw)", () => {
    const out = overlayRpcPoolEligibility(
      { id: "p" },
      { endpoints: [] },
    ) as Row;
    assert.deepEqual(out.endpoints, []);
    assert.equal(out.id, "p");
  });

  test("sustained-down endpoint with explicit live latency drops eligibility", () => {
    const pool = {
      endpoints: [
        {
          id: "a",
          kind: "subtensor-rpc",
          auth_required: false,
          public_safe: true,
          pool_eligible: true,
          latency_ms: 5,
        },
      ],
    };
    const live = {
      endpoints: [
        { id: "a", status: "failed", consecutive_failures: 4, latency_ms: 70 },
      ],
    };
    const out = overlayRpcPoolEligibility(pool, live) as Row;
    const a = out.endpoints.find((e: Row) => e.id === "a");
    assert.equal(a.pool_eligible, false);
    assert.equal(a.latency_ms, 70); // explicit live latency wins
  });
});

describe("mergeFreshness (additional paths)", () => {
  test("null live meta or null static → null", () => {
    assert.equal(mergeFreshness({ sources: [] }, null) as Row, null);
    assert.equal(mergeFreshness(null, { last_run_at: "r" }) as Row, null);
  });

  test("sources NOT an array → passed through verbatim", () => {
    const stat = { sources: "nope", summary: { a: 1 } };
    const out = mergeFreshness(stat, { last_run_at: "r" }) as Row;
    assert.equal(out.sources, "nope");
    assert.equal(out.summary.health_probe_as_of, "r");
    assert.equal(out.summary.operational_probe_as_of, "r");
    assert.equal(out.summary.a, 1); // preserves existing summary keys
  });
});

describe("formatTrends (additional paths)", () => {
  test("surfaces are sorted by surface_id; null avg_latency passes through", () => {
    const out = formatTrends({
      netuid: 7,
      observedAt: "r",
      windows: {
        "7d": [
          { surface_id: "z", total: 10, ok_count: 5, avg_latency_ms: null },
          { surface_id: "a", total: 4, ok_count: 1, avg_latency_ms: 12.6 },
          // total 0 → uptime_ratio null for that surface.
          { surface_id: "m", total: 0, ok_count: 0, avg_latency_ms: 9 },
        ],
      },
    }) as Row;
    const w = out.windows["7d"];
    assert.deepEqual(
      w.surfaces.map((s: Row) => s.surface_id),
      ["a", "m", "z"],
    );
    assert.equal(
      w.surfaces.find((s: Row) => s.surface_id === "z").avg_latency_ms,
      null,
    );
    assert.equal(
      w.surfaces.find((s: Row) => s.surface_id === "a").avg_latency_ms,
      13,
    );
    assert.equal(
      w.surfaces.find((s: Row) => s.surface_id === "m").uptime_ratio,
      null,
    );
    assert.equal(w.samples, 14);
    assert.equal(w.uptime_ratio, Number((6 / 14).toFixed(4)));
  });

  test("observedAt omitted → null", () => {
    const out = formatTrends({ netuid: 1, windows: { "7d": [] } }) as Row;
    assert.equal(out.observed_at, null);
  });
});

describe("formatBulkTrends", () => {
  test("groups daily rows by subnet and sorts subnets/points", () => {
    const out = formatBulkTrends({
      observedAt: "2026-06-11T00:00:00.000Z",
      windowDays: { "7d": 7, "30d": 30 },
      windows: {
        "7d": [
          {
            netuid: 8,
            date: "2026-06-10",
            total: 4,
            ok_count: 2,
            avg_latency_ms: 10.2,
          },
          {
            netuid: 7,
            date: "2026-06-11",
            total: 10,
            ok_count: 9,
            avg_latency_ms: 50.4,
          },
          {
            netuid: 7,
            date: "2026-06-10",
            total: 5,
            ok_count: 5,
            avg_latency_ms: 30,
          },
        ],
        "30d": [],
      },
    }) as Row;

    assert.equal(out.schema_version, 1);
    assert.equal(out.source, "live-cron-prober");
    assert.equal(out.windows["7d"].days, 7);
    assert.equal(out.windows["7d"].granularity, "1d");
    assert.equal(out.windows["7d"].subnet_count, 2);
    assert.deepEqual(
      out.windows["7d"].subnets.map((entry: Row) => entry.netuid),
      [7, 8],
    );

    const sn7 = out.windows["7d"].subnets[0];
    assert.equal(sn7.samples, 15);
    assert.equal(sn7.uptime_ratio, Number((14 / 15).toFixed(4)));
    assert.equal(sn7.avg_latency_ms, 44);
    assert.deepEqual(
      sn7.points.map((point: Row) => point.date),
      ["2026-06-10", "2026-06-11"],
    );
    assert.equal(sn7.points[1].uptime_ratio, 0.9);
    assert.equal(sn7.points[1].avg_latency_ms, 50);
    assert.equal(out.windows["30d"].subnet_count, 0);
  });

  test("weights the mean by latency_samples (not total) and reports the count", () => {
    const out = formatBulkTrends({
      windowDays: { "7d": 7 },
      windows: {
        "7d": [
          // 100ms backed by 10 healthy readings, 200ms by 90 — failure-heavy day
          // one must NOT drag the mean toward 100 by its larger total.
          {
            netuid: 7,
            date: "2026-06-10",
            total: 100,
            ok_count: 10,
            avg_latency_ms: 100,
            latency_samples: 10,
          },
          {
            netuid: 7,
            date: "2026-06-11",
            total: 90,
            ok_count: 90,
            avg_latency_ms: 200,
            latency_samples: 90,
          },
        ],
      },
    }) as Row;
    const sn7 = out.windows["7d"].subnets[0];
    // (100*10 + 200*90) / 100 = 190, weighted by healthy readings.
    assert.equal(sn7.avg_latency_ms, 190);
    assert.equal(sn7.latency_sample_count, 100);
    assert.equal(sn7.points[0].latency_sample_count, 10);
    assert.equal(sn7.points[1].latency_sample_count, 90);
  });

  test("empty or invalid rows keep the schema-stable cold shape", () => {
    const out = formatBulkTrends({
      windows: {
        "7d": [
          { netuid: -1, date: "2026-06-10", total: 1, ok_count: 1 },
          { netuid: 7, date: "not-a-date", total: 1, ok_count: 1 },
        ],
      },
      windowDays: { "7d": 7 },
    }) as Row;
    assert.equal(out.observed_at, null);
    assert.equal(out.windows["7d"].days, 7);
    assert.equal(out.windows["7d"].subnet_count, 0);
    assert.deepEqual(out.windows["7d"].subnets, []);
  });

  test("covers zero-sample and omitted-window fallback branches", () => {
    const empty = formatBulkTrends({}) as Row;
    assert.deepEqual(empty.windows, {});

    const out = formatBulkTrends({
      windows: {
        "7d": null,
        cold: [
          {
            netuid: 7,
            date: "2026-06-10",
            total: 0,
            ok_count: undefined,
            avg_latency_ms: null,
          },
          {
            netuid: 7,
            date: "2026-06-11",
            total: undefined,
            ok_count: undefined,
            avg_latency_ms: "not-a-number",
          },
          { netuid: "bad", date: "2026-06-10", total: 1, ok_count: 1 },
          { netuid: 9, total: 1, ok_count: 1 },
        ],
      },
    } as unknown as Parameters<typeof formatBulkTrends>[0]) as Row;

    assert.equal(out.windows["7d"].days, 0);
    assert.equal(out.windows["7d"].subnet_count, 0);
    const sn7 = out.windows.cold.subnets[0];
    assert.equal(sn7.samples, 0);
    assert.equal(sn7.uptime_ratio, null);
    assert.equal(sn7.avg_latency_ms, null);
    assert.equal(sn7.points[0].uptime_ratio, null);
    assert.equal(sn7.points[0].avg_latency_ms, null);
    assert.equal(sn7.points[1].avg_latency_ms, null);
  });
});

// --- Worker integration: the LIVE path (mock KV + D1) -------------------------
function kvWith(entries: Row) {
  return {
    async get(key: string, opts?: Row) {
      if (!(key in entries)) return null;
      return opts?.type === "json"
        ? entries[key]
        : JSON.stringify(entries[key]);
    },
  };
}
function d1With(rows: Row[]) {
  return {
    prepare() {
      return {
        bind() {
          return {
            async all() {
              return { results: rows };
            },
          };
        },
      };
    },
  };
}
const req = (path: string) => new Request(`https://api.metagraph.sh${path}`);

// Minimal R2 archive binding that serves a single static rpc/pools.json fixture
// (the artifact is R2-only, so there is nothing on disk for createLocalArtifactEnv
// to read). Keyed on `latest/rpc/pools.json`, mirroring latestR2Key().
function rpcPoolsArchiveFixture(artifact: Row) {
  return {
    async get(key: string) {
      if (String(key).replace(/^latest\//, "") !== "rpc/pools.json")
        return null;
      return {
        async json() {
          return artifact;
        },
      };
    },
  };
}

describe("worker live health serving", () => {
  test("/api/v1/health serves the live operational summary from KV", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({
        "health:current": {
          generated_at: "2026-06-11T00:00:00.000Z",
          last_run_at: FRESH_RUN,
          summary: {
            surface_count: 58,
            status_counts: { ok: 57, degraded: 1 },
          },
          subnets: [
            {
              netuid: 0,
              status: "ok",
              surface_count: 1,
              ok_count: 1,
              degraded_count: 0,
              failed_count: 0,
              unknown_count: 0,
            },
          ],
        },
      }),
    });
    const res = await handleRequest(
      req("/api/v1/health"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(HealthSummaryArtifactSchema),
    );
    assert.equal(body.meta.source, "live-cron-prober");
    assert.equal(body.data.scope, "operational");
    assert.equal(body.meta.operational_observed_at, FRESH_RUN);
  });

  // D1 fully eliminated (2026-07-17): surface_checks/surface_uptime_daily are
  // Postgres-only now, so both trends routes are only ever reached on a
  // Postgres-tier miss and always serve the schema-stable empty shape.
  test("/api/v1/subnets/0/health/trends is schema-stable empty (D1 retired)", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({
        "health:meta": { last_run_at: "2026-06-11T00:00:00.000Z" },
      }),
    });
    const res = await handleRequest(
      req("/api/v1/subnets/0/health/trends"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(HealthTrendsArtifactSchema),
    );
    assert.equal(body.data.netuid, 0);
    assert.equal(body.data.windows["7d"].uptime_ratio, null);
    assert.deepEqual(body.data.windows["7d"].surfaces, []);
    assert.equal(body.data.source, "live-cron-prober");
  });

  test("/api/v1/health/trends rejects unsupported query parameters before the store", async () => {
    let queried = false;
    const env = createLocalArtifactEnv({
      METAGRAPH_HEALTH_DB: {
        prepare() {
          queried = true;
          return d1With([]).prepare();
        },
      },
    });
    const res = await handleRequest(
      req("/api/v1/health/trends?cacheBust=1"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    assert.equal(queried, false);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "invalid_query");
    assert.equal(body.meta.parameter, "cacheBust");
  });

  test("/api/v1/health/trends is schema-stable empty (D1 retired)", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({
        "health:meta": { last_run_at: "2026-06-11T00:00:00.000Z" },
      }),
    });
    const res = await handleRequest(
      req("/api/v1/health/trends"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(BulkHealthTrendsArtifactSchema),
    );
    assert.equal(body.meta.artifact_path, "/metagraph/health/trends.json");
    assert.equal(body.data.observed_at, "2026-06-11T00:00:00.000Z");
    assert.equal(body.data.windows["7d"].subnet_count, 0);
    assert.deepEqual(body.data.windows["7d"].subnets, []);
    assert.equal(body.data.windows["30d"].subnet_count, 0);
    assert.deepEqual(body.data.windows["30d"].subnets, []);
  });

  test("/api/v1/rpc/pools overlays live KV health so a dead upstream is marked ineligible", async () => {
    // The static R2 artifact still lists `dead` as pool_eligible (it was healthy
    // at build time). The wss-lb / proxy route off this served body, so without
    // the overlay they would keep routing to a node that has been down for ~30 min.
    const env = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: rpcPoolsArchiveFixture({
        schema_version: 1,
        generated_at: "1970-01-01T00:00:00.000Z",
        source: "rpc-endpoint-probes",
        pools: [
          {
            id: "finney-rpc",
            kind: "subtensor-rpc",
            endpoint_count: 2,
            eligible_count: 2,
            endpoints: [
              {
                id: "live",
                kind: "subtensor-rpc",
                url: "https://live.example.com",
                provider: "fixture",
                auth_required: false,
                public_safe: true,
                pool_eligible: true,
                status: "ok",
                score: 0,
                observed_at: null,
                last_ok: null,
                health_source: "probe-derived",
                health_stale: false,
              },
              {
                id: "dead",
                kind: "subtensor-rpc",
                url: "https://dead.example.com",
                provider: "fixture",
                auth_required: false,
                public_safe: true,
                pool_eligible: true,
                status: "ok",
                score: 0,
                observed_at: null,
                last_ok: null,
                health_source: "probe-derived",
                health_stale: false,
              },
            ],
          },
        ],
      }),
      METAGRAPH_CONTROL: kvWith({
        "health:rpc-pool": {
          schema_version: 1,
          last_run_at: FRESH_RUN,
          endpoints: [
            { id: "live", status: "ok", consecutive_failures: 0 },
            // Sustained-down (≥2 consecutive failed prober runs) → drop from pool.
            { id: "dead", status: "failed", consecutive_failures: 3 },
          ],
        },
      }),
    });
    const res = await handleRequest(
      req("/api/v1/rpc/pools"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(RpcPoolsArtifactSchema),
    );
    assert.equal(body.meta.source, "registry+live-cron-prober");
    assert.equal(body.meta.operational_observed_at, FRESH_RUN);
    const endpoints = body.data.pools[0].endpoints;
    const live = endpoints.find((endpoint) => endpoint.id === "live");
    const dead = endpoints.find((endpoint) => endpoint.id === "dead");
    assert.ok(live);
    assert.ok(dead);
    assert.equal(body.data.pools[0].endpoint_count, 2);
    assert.equal(body.data.pools[0].eligible_count, 1);
    assert.equal(live.pool_eligible, true);
    assert.equal(dead.pool_eligible, false);
    assert.equal(dead.status, "failed");
    assert.equal(dead.health_source, "live-cron-prober");
  });

  test("/api/v1/rpc/pools serves the static artifact when the live KV snapshot is cold", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: rpcPoolsArchiveFixture({
        schema_version: 1,
        generated_at: "1970-01-01T00:00:00.000Z",
        source: "rpc-endpoint-probes",
        pools: [
          {
            id: "finney-rpc",
            kind: "subtensor-rpc",
            endpoint_count: 1,
            eligible_count: 1,
            endpoints: [
              {
                id: "dead",
                kind: "subtensor-rpc",
                url: "https://dead.example.com",
                provider: "fixture",
                auth_required: false,
                public_safe: true,
                pool_eligible: true,
                status: "ok",
                score: 0,
                observed_at: null,
                last_ok: null,
                health_source: "probe-derived",
                health_stale: false,
              },
            ],
          },
        ],
      }),
      // No health:rpc-pool entry → cold live snapshot → static passthrough.
      METAGRAPH_CONTROL: kvWith({}),
    });
    const res = await handleRequest(
      req("/api/v1/rpc/pools"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(RpcPoolsArtifactSchema),
    );
    assert.equal(body.data.pools[0].endpoints[0].pool_eligible, true);
    assert.equal(body.data.pools[0].endpoint_count, 1);
    assert.equal(body.data.pools[0].eligible_count, 1);
  });
});

describe("resolveLiveHealth (KV → Postgres → null)", () => {
  const liveKv = {
    last_run_at: FRESH_RUN,
    surfaces: [
      {
        surface_id: "7:subnet-api:x",
        surface_key: "srf-livekv00000000",
        netuid: 7,
        status: "ok",
      },
    ],
    subnets: [{ netuid: 7, status: "ok" }],
  };

  test("prefers KV health:current and labels the source", async () => {
    const live = (await resolveLiveHealth({
      readHealthKv: async (_e, key) =>
        key === "health:current" ? liveKv : null,
      env: mockEnv(),
    })) as Row;
    assert.equal(live.health_source, "live-cron-prober");
    assert.equal(live.surfaces[0].status, "ok");
  });

  test("rejects a stale KV health:current (wedged prober) and falls through", async () => {
    // KV has no TTL, so a wedged prober's last snapshot must not serve forever.
    const stale = { ...liveKv, last_run_at: "2020-01-01T00:00:00.000Z" };
    const live = (await resolveLiveHealth({
      readHealthKv: async (_e, key) =>
        key === "health:current" ? stale : null,
      env: mockEnv(), // no postgres tier → stale KV rejected → null (caller serves `unknown`)
    })) as Row;
    assert.equal(live, null);
  });

  describe("Postgres continuity through DATA_API", () => {
    test("serves Postgres surface_status rows through the bound service", async () => {
      let requestedUrl: string | undefined;
      const env = {
        DATA_API: {
          fetch: async (request: Request) => {
            requestedUrl = request.url;
            return new Response(
              JSON.stringify({
                rows: [
                  {
                    surface_id: "7:subnet-api:x",
                    surface_key: "srf-pgfallback0000",
                    netuid: 7,
                    kind: "subnet-api",
                    provider: "x",
                    url: "https://x",
                    status: "ok",
                    classification: "up",
                    latency_ms: 12,
                    status_code: 200,
                    last_checked: 1_700_000_000_000,
                    last_ok: 1_700_000_000_000,
                  },
                ],
              }),
              { status: 200 },
            );
          },
        },
      } as unknown as Env;
      const live = (await resolveLiveHealth({
        readHealthKv: async () => null,
        env,
        now: () => 1_700_000_600_000,
      })) as Row;
      assert.ok(
        requestedUrl!.includes("/api/v1/internal/health-status-live"),
        requestedUrl,
      );
      assert.equal(live.surfaces[0].surface_key, "srf-pgfallback0000");
      assert.equal(live.surfaces[0].status, "ok");
    });

    test("returns null when the Postgres tier returns no rows", async () => {
      const env = {
        DATA_API: {
          fetch: async () =>
            new Response(JSON.stringify({ rows: [] }), { status: 200 }),
        },
      } as unknown as Env;
      const live = (await resolveLiveHealth({
        readHealthKv: async () => null,
        env,
        now: () => 1_700_000_600_000,
      })) as Row;
      assert.equal(live, null);
    });

    test("returns null when the Postgres fetch fails", async () => {
      const env = {
        DATA_API: {
          fetch: async () => {
            throw new Error("network down");
          },
        },
      } as unknown as Env;
      const live = (await resolveLiveHealth({
        readHealthKv: async () => null,
        env,
        now: () => 1_700_000_600_000,
      })) as Row;
      assert.equal(live, null);
    });

    test("returns null when the service binding is absent", async () => {
      const live = (await resolveLiveHealth({
        readHealthKv: async () => null,
        env: mockEnv({ METAGRAPH_HEALTH_SOURCE: "data-api" }),
        now: () => 1_700_000_600_000,
      })) as Row;
      assert.equal(live, null);
    });
  });

  test("Postgres tier survives an out-of-range last_checked/last_ok (no RangeError)", async () => {
    // A finite but out-of-range epoch-ms (beyond the ±8.64e15 JS Date limit)
    // would make new Date().toISOString() throw a RangeError and 500 the live
    // health response. One corrupt cell must degrade to null, not crash the row.
    const env = {
      METAGRAPH_HEALTH_SOURCE: "data-api",
      DATA_API: {
        fetch: async () =>
          new Response(
            JSON.stringify({
              rows: [
                {
                  surface_id: "7:subnet-api:x",
                  surface_key: "srf-oob00000000000",
                  netuid: 7,
                  kind: "subnet-api",
                  provider: "x",
                  url: "https://x",
                  status: "ok",
                  classification: "up",
                  latency_ms: 10,
                  status_code: 200,
                  last_checked: 9e15, // out of the JS Date range
                  last_ok: 1_699_000_000_000,
                },
              ],
            }),
            { status: 200 },
          ),
      },
    } as unknown as Env;
    let live: Row | undefined;
    await assert.doesNotReject(async () => {
      live = (await resolveLiveHealth({
        readHealthKv: async () => null,
        env,
        now: () => 1_700_000_600_000,
      })) as Row;
    });
    assert.equal(live!.surfaces[0].last_checked, null);
    // The valid last_ok still renders as ISO.
    assert.match(live!.surfaces[0].last_ok, /^20\d\d-/);
  });

  test("folds unrecognized surface status into unknown in global status_counts", async () => {
    const env = {
      METAGRAPH_HEALTH_SOURCE: "data-api",
      DATA_API: {
        fetch: async () =>
          new Response(
            JSON.stringify({
              rows: [
                {
                  surface_id: "7:subnet-api:x",
                  surface_key: "srf-pgfallback0000",
                  netuid: 7,
                  kind: "subnet-api",
                  provider: "x",
                  url: "https://x",
                  status: "throttled",
                  classification: "rate-limited",
                  latency_ms: null,
                  status_code: 429,
                  last_checked: 1_700_000_000_000,
                  last_ok: null,
                },
              ],
            }),
            { status: 200 },
          ),
      },
    } as unknown as Env;
    const live = (await resolveLiveHealth({
      readHealthKv: async () => null,
      env,
      now: () => 1_700_000_600_000,
    })) as Row;
    assert.equal(live.summary.status_counts.unknown, 1);
    assert.equal(live.summary.status_counts.throttled, undefined);
    assert.equal(live.summary.surface_count, 1);
    assert.equal(live.surfaces[0].status, "unknown");
    assert.equal(live.subnets[0].status, "unknown");
  });

  test("returns null when neither KV nor Postgres has data", async () => {
    assert.equal(
      (await resolveLiveHealth({
        readHealthKv: async () => null,
        env: mockEnv(),
      })) as Row,
      null,
    );
  });

  test("KV throwing or returning a non-snapshot falls through to Postgres/null", async () => {
    // KV read throws → Postgres (no flag set here) → null.
    assert.equal(
      (await resolveLiveHealth({
        readHealthKv: async () => {
          throw new Error("kv down");
        },
        env: mockEnv(),
      })) as Row,
      null,
    );
    // KV returns an object without a surfaces array → falls through to null.
    assert.equal(
      (await resolveLiveHealth({
        readHealthKv: async () => ({ not: "a snapshot" }),
        env: mockEnv(),
      })) as Row,
      null,
    );
  });
});

describe("composed-artifact health overlays", () => {
  const live = {
    last_run_at: "2026-06-13T00:00:00.000Z",
    health_source: "live-cron-prober",
    subnets: [{ netuid: 7, status: "failed", surface_count: 1, ok_count: 0 }],
    surfaces: [
      {
        surface_id: "7:subnet-api:renamed",
        surface_key: "srf-subnetapix0000",
        netuid: 7,
        status: "failed",
        classification: "down",
        latency_ms: null,
        last_ok: "2026-06-12T00:00:00.000Z",
        last_checked: "2026-06-13T00:00:00.000Z",
      },
    ],
  };

  test("overlayOverviewHealth replaces baked health with live (or unknown)", () => {
    const overview = { netuid: 7, health: { netuid: 7, status: "ok" } };
    const out = overlayOverviewHealth(overview, live, 7) as Row;
    assert.equal(out.health.status, "failed");
    assert.equal(out.health.observed_by, "live-cron-prober");
    assert.equal(out.operational_observed_at, live.last_run_at);
    assert.equal(out.health_source, "live-cron-prober");
    // subnet with no live rows → unknown, never the baked value.
    const unknown = overlayOverviewHealth(
      { netuid: 9, health: { status: "ok" } },
      live,
      9,
    ) as Row;
    assert.equal(unknown.health.status, "unknown");
    // no live snapshot → null (caller falls back).
    assert.equal(overlayOverviewHealth(overview, null, 7) as Row, null);
  });

  test("overlayCatalogDetail makes per-service health + callable live", () => {
    const detail = {
      netuid: 7,
      services: [
        {
          surface_id: "7:subnet-api:x",
          surface_key: "srf-subnetapix0000",
          base_url: "https://x",
          health: { status: "ok", stale: true },
          eligibility: { callable: true, reasons: [] },
        },
      ],
    };
    const out = overlayCatalogDetail(detail, live, 7) as Row;
    assert.equal(out.services[0].health.status, "failed");
    assert.equal(out.services[0].health.stale, false);
    // live status failed → not callable now, even though baked said callable.
    assert.equal(out.services[0].eligibility.callable, false);
    assert.equal(out.services[0].base_url, "https://x"); // structural kept
    assert.equal(out.health_source, "live-cron-prober");
    assert.equal(overlayCatalogDetail(detail, null, 7) as Row, null);
  });

  test("overlayCatalogDetail joins renamed services by stable surface_key", () => {
    const detail = {
      netuid: 7,
      services: [
        {
          surface_id: "7:subnet-api:old-name",
          surface_key: "srf-subnetapix0000",
          base_url: "https://x",
          health: { status: "ok", stale: true },
          eligibility: { callable: true },
        },
      ],
    };
    const out = overlayCatalogDetail(detail, live, 7) as Row;
    assert.equal(out.services[0].surface_id, "7:subnet-api:old-name");
    assert.equal(out.services[0].health.status, "failed");
    assert.equal(out.services[0].eligibility.callable, false);
  });

  test("overlayCatalogDetail marks a service with no live row as unknown", () => {
    const detail = {
      netuid: 7,
      services: [
        {
          surface_id: "7:subnet-api:other",
          base_url: "https://other",
          health: { status: "ok", classification: "live", stale: true },
          eligibility: { callable: true },
        },
      ],
    };
    const out = overlayCatalogDetail(detail, live, 7) as Row;
    assert.equal(out.services[0].health.status, "unknown");
    assert.equal(out.services[0].health.observed_by, "unavailable");
    // classification falls back to the static value when no live row exists.
    assert.equal(out.services[0].health.classification, "live");
    assert.equal(out.services[0].eligibility.callable, false);
  });

  test("overlayCatalogDetail gates readiness_verified on a live ok probe (#357)", () => {
    const readiness = {
      score: 100,
      readiness_tier: "buildable",
      readiness_version: 2,
      components: { has_callable_api: true },
    };
    const detail = {
      netuid: 7,
      readiness,
      services: [
        {
          surface_id: "7:subnet-api:x",
          surface_key: "srf-subnetapix0000",
          base_url: "https://x",
          health: { status: "ok", stale: true },
          eligibility: { callable: true },
        },
      ],
    };
    // live `x` probed "failed" → catalogued but NOT verified; score untouched.
    const dead = overlayCatalogDetail(detail, live, 7) as Row;
    assert.equal(dead.readiness.readiness_verified, false);
    assert.equal(dead.readiness.score, 100);
    assert.equal(dead.readiness.readiness_tier, "buildable");
    // same surface probed "ok" → verified.
    const okLive = {
      ...live,
      surfaces: [{ ...live.surfaces[0], status: "ok" }],
    };
    const verified = overlayCatalogDetail(detail, okLive, 7) as Row;
    assert.equal(verified.readiness.readiness_verified, true);
    // a detail with no readiness object → field simply absent (no crash).
    const bare = overlayCatalogDetail(
      { netuid: 7, services: detail.services },
      okLive,
      7,
    ) as Row;
    assert.equal(bare.readiness, undefined);
  });

  test("overlayCatalogIndex returns null without a live snapshot", () => {
    assert.equal(overlayCatalogIndex({ subnets: [] }, null) as Row, null);
  });

  test("overlayCatalogIndex overlays per-subnet status", () => {
    const index = { subnets: [{ netuid: 7, health: "ok", callable_count: 2 }] };
    const out = overlayCatalogIndex(index, live) as Row;
    assert.equal(out.subnets[0].health, "failed");
    assert.equal(out.subnets[0].callable_count, 2); // structural count untouched
    assert.equal(out.operational_observed_at, live.last_run_at);
  });

  test("overlayArtifactEndpoints replaces baked per-endpoint health with live", () => {
    const artifact = {
      netuid: 7,
      summary: { by_status: { ok: 2 }, pool_eligible_count: 2 },
      endpoints: [
        {
          surface_id: "7:subnet-api:x",
          surface_key: "srf-subnetapix0000",
          url: "https://x",
          status: "ok",
          classification: "live",
          health_source: "probe-derived",
          health_stale: false,
          observed_at: "BUILD",
          last_ok: "BUILD",
          latency_ms: 999,
          pool_eligible: true,
          error: null,
        },
        {
          surface_id: "7:docs:absent",
          url: "https://absent",
          status: "ok",
          health_source: "probe-derived",
          health_stale: false,
          observed_at: "BUILD",
          pool_eligible: true,
        },
      ],
    };
    const out = overlayArtifactEndpoints(artifact, live) as Row;
    // surface present in the live snapshot → live values, never the baked ones.
    const a = out.endpoints[0];
    assert.equal(a.status, "failed");
    assert.equal(a.health_source, "live-cron-prober");
    assert.equal(a.health_stale, false);
    assert.equal(a.observed_at, live.last_run_at ? a.observed_at : null);
    assert.equal(a.last_checked, "2026-06-13T00:00:00.000Z");
    assert.equal(a.pool_eligible, false); // live status failed → not eligible
    assert.equal(a.url, "https://x"); // structural kept
    // surface absent from the live snapshot → unknown, never the baked value.
    const b = out.endpoints[1];
    assert.equal(b.status, "unknown");
    assert.equal(b.health_source, "unavailable");
    assert.equal(b.health_stale, true);
    assert.equal(b.pool_eligible, false);
    assert.equal(b.url, "https://absent"); // structural kept
    // freshness + recomputed histogram surface at the top level.
    assert.equal(out.operational_observed_at, live.last_run_at);
    assert.equal(out.health_source, "live-cron-prober");
    assert.deepEqual(out.summary.by_status, { failed: 1, unknown: 1 });
    assert.equal(out.summary.pool_eligible_count, 0);
  });

  test("overlayArtifactEndpoints folds unrecognized live status into unknown in by_status", () => {
    const live = {
      last_run_at: "2026-06-13T00:00:00.000Z",
      health_source: "live-cron-prober",
      surfaces: [
        {
          surface_id: "7:subnet-api:x",
          surface_key: "srf-subnetapix0000",
          netuid: 7,
          status: "throttled",
          classification: "rate-limited",
          latency_ms: 120,
          last_checked: "2026-06-13T00:00:00.000Z",
          last_ok: "2026-06-13T00:00:00.000Z",
        },
      ],
    };
    const artifact = {
      summary: { by_status: { ok: 1 }, pool_eligible_count: 1 },
      endpoints: [
        {
          surface_id: "7:subnet-api:x",
          surface_key: "srf-subnetapix0000",
          url: "https://x",
          status: "ok",
          health_source: "probe-derived",
          health_stale: false,
          observed_at: "BUILD",
          pool_eligible: true,
        },
      ],
    };
    const out = overlayArtifactEndpoints(artifact, live) as Row;
    assert.equal(out.endpoints[0].status, "unknown");
    assert.deepEqual(out.summary.by_status, { unknown: 1 });
    assert.equal(out.summary.by_status.throttled, undefined);
    assert.equal(out.summary.pool_eligible_count, 0);
  });

  test("overlayArtifactEndpoints joins renamed endpoints by stable surface_key", () => {
    const out = overlayArtifactEndpoints(
      {
        endpoints: [
          {
            surface_id: "7:subnet-api:old-name",
            surface_key: "srf-subnetapix0000",
            status: "ok",
            health_source: "probe-derived",
            health_stale: false,
          },
        ],
      },
      live,
    ) as Row;
    assert.equal(out.endpoints[0].surface_id, "7:subnet-api:old-name");
    assert.equal(out.endpoints[0].status, "failed");
    assert.equal(out.endpoints[0].health_source, "live-cron-prober");
  });

  test("overlayArtifactEndpoints recomputes pool eligibility from live health and static constraints", () => {
    const liveOk = {
      last_run_at: "2026-06-13T00:00:00.000Z",
      health_source: "live-cron-prober",
      surfaces: [
        {
          surface_id: "rpc-ok",
          status: "ok",
          last_checked: "2026-06-13T00:00:00.000Z",
        },
        {
          surface_id: "api-ok",
          status: "ok",
          last_checked: "2026-06-13T00:00:00.000Z",
        },
        {
          surface_id: "auth-ok",
          status: "ok",
          last_checked: "2026-06-13T00:00:00.000Z",
        },
        {
          surface_id: "unsafe-ok",
          status: "ok",
          last_checked: "2026-06-13T00:00:00.000Z",
        },
      ],
    };
    const out = overlayArtifactEndpoints(
      {
        summary: { by_status: { failed: 4 }, pool_eligible_count: 0 },
        endpoints: [
          {
            surface_id: "rpc-ok",
            kind: "subtensor-rpc",
            auth_required: false,
            public_safe: true,
            status: "failed",
          },
          {
            surface_id: "api-ok",
            kind: "subnet-api",
            auth_required: false,
            public_safe: true,
            status: "failed",
          },
          {
            surface_id: "auth-ok",
            kind: "subtensor-rpc",
            auth_required: true,
            public_safe: true,
            status: "failed",
          },
          {
            surface_id: "unsafe-ok",
            kind: "subtensor-wss",
            auth_required: false,
            public_safe: false,
            status: "failed",
          },
        ],
      },
      liveOk,
    ) as Row;

    assert.equal(
      out.endpoints.find((e: Row) => e.surface_id === "rpc-ok").pool_eligible,
      true,
    );
    assert.deepEqual(
      out.endpoints.find((e: Row) => e.surface_id === "rpc-ok")
        .pool_eligibility_reasons,
      ["eligible"],
    );
    assert.equal(
      out.endpoints.find((e: Row) => e.surface_id === "api-ok").pool_eligible,
      false,
    );
    assert.deepEqual(
      out.endpoints.find((e: Row) => e.surface_id === "api-ok")
        .pool_eligibility_reasons,
      ["not-bittensor-base-layer"],
    );
    assert.equal(
      out.endpoints.find((e: Row) => e.surface_id === "auth-ok").pool_eligible,
      false,
    );
    assert.deepEqual(
      out.endpoints.find((e: Row) => e.surface_id === "auth-ok")
        .pool_eligibility_reasons,
      ["auth-required"],
    );
    assert.equal(
      out.endpoints.find((e: Row) => e.surface_id === "unsafe-ok")
        .pool_eligible,
      false,
    );
    assert.deepEqual(
      out.endpoints.find((e: Row) => e.surface_id === "unsafe-ok")
        .pool_eligibility_reasons,
      ["not-public-safe"],
    );
    assert.equal(out.summary.pool_eligible_count, 1);
  });

  test("overlayArtifactEndpoints blanks endpoints to unknown when the store is cold", () => {
    const artifact = {
      endpoints: [
        {
          surface_id: "7:subnet-api:x",
          status: "ok",
          health_source: "probe-derived",
          latency_ms: 10,
          pool_eligible: true,
        },
      ],
    };
    const out = overlayArtifactEndpoints(artifact, null) as Row;
    assert.equal(out.endpoints[0].status, "unknown");
    assert.equal(out.endpoints[0].health_source, "unavailable");
    assert.equal(out.endpoints[0].health_stale, true);
    assert.equal(out.endpoints[0].latency_ms, null);
    assert.equal(out.endpoints[0].pool_eligible, false);
    assert.equal(out.operational_observed_at, null);
    assert.equal(out.health_source, "unavailable");
  });

  test("overlayArtifactEndpoints returns null when there is no endpoints array", () => {
    assert.equal(overlayArtifactEndpoints({ netuid: 7 }, live) as Row, null);
    assert.equal(overlayArtifactEndpoints(null, live) as Row, null);
  });

  test("overlayArtifactEndpoints leaves not-monitored endpoints untouched", () => {
    const artifact = {
      endpoints: [
        {
          surface_id: "docs-1",
          monitoring_status: "not_monitored",
          status: "unknown",
          health_source: "not-monitored",
          health_stale: false,
          pool_eligible: false,
          url: "https://docs",
        },
        {
          surface_id: "mon-absent",
          monitoring_status: "monitored",
          status: "ok",
          health_source: "probe-derived",
          pool_eligible: true,
          url: "https://mon",
        },
      ],
    };
    const out = overlayArtifactEndpoints(artifact, live) as Row;
    // not-monitored is a stable classification, never overlaid to unavailable.
    assert.equal(out.endpoints[0].health_source, "not-monitored");
    assert.equal(out.endpoints[0].health_stale, false);
    assert.equal(out.endpoints[0].status, "unknown");
    // a monitored surface absent from the live snapshot does read unavailable.
    assert.equal(out.endpoints[1].health_source, "unavailable");
    assert.equal(out.endpoints[1].status, "unknown");
  });

  test("overlayArtifactEndpoints keeps a live-ok endpoint eligible and preserves a non-ok error", () => {
    const liveOk = {
      last_run_at: "2026-06-13T00:00:00.000Z",
      health_source: "live-cron-prober",
      surfaces: [
        {
          surface_id: "ok-one",
          status: "ok",
          classification: "live",
          latency_ms: 42,
          last_ok: "2026-06-13T00:00:00.000Z",
          last_checked: "2026-06-13T00:00:00.000Z",
        },
        {
          surface_id: "deg-one",
          status: "degraded",
          classification: "slow",
          latency_ms: null,
          last_ok: null,
          last_checked: "2026-06-13T00:00:00.000Z",
        },
      ],
    };
    const out = overlayArtifactEndpoints(
      {
        endpoints: [
          {
            surface_id: "ok-one",
            status: "failed",
            kind: "subtensor-rpc",
            auth_required: false,
            public_safe: true,
            pool_eligible: false,
          },
          { surface_id: "deg-one", status: "ok", error: "prev-error" },
        ],
      },
      liveOk,
    ) as Row;
    assert.equal(out.endpoints[0].status, "ok");
    assert.equal(out.endpoints[0].pool_eligible, true);
    assert.equal(out.endpoints[0].latency_ms, 42);
    assert.equal(out.endpoints[0].error, null); // ok → error cleared
    // non-ok live status keeps the static error and stays ineligible.
    assert.equal(out.endpoints[1].status, "degraded");
    assert.equal(out.endpoints[1].pool_eligible, false);
    assert.equal(out.endpoints[1].error, "prev-error");
  });
});

describe("worker live health overlay on composed routes", () => {
  const seedComposedArchive = ({
    overview = {
      schema_version: 1,
      generated_at: "2026-06-12T21:00:00.000Z",
      netuid: 7,
      profile: null,
      health: null,
      counts: { surfaces: 0, endpoints: 0, candidates: 0 },
    },
    catalog = {
      schema_version: 1,
      generated_at: "2026-06-12T21:00:00.000Z",
      netuid: 7,
      service_count: 0,
      services: [],
    },
  } = {}) => ({
    async get(key: string) {
      if (String(key).includes("overview/7.json")) {
        return {
          async json() {
            return overview;
          },
        };
      }
      if (String(key).includes("agent-catalog/7.json")) {
        return {
          async json() {
            return catalog;
          },
        };
      }
      return null;
    },
  });

  test("/api/v1/subnets/7/overview overlays live health from KV", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({
        "health:current": {
          last_run_at: FRESH_RUN,
          subnets: [
            { netuid: 7, status: "failed", surface_count: 1, ok_count: 0 },
          ],
          surfaces: [],
        },
      }),
      METAGRAPH_ARCHIVE: seedComposedArchive(),
    });
    const res = await handleRequest(
      req("/api/v1/subnets/7/overview"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetOverviewArtifactSchema),
    );
    assert.ok(body.data.health);
    assert.equal(body.data.health.status, "failed");
    assert.equal(body.meta.source, "registry+live-cron-prober");
    assert.equal(body.meta.operational_observed_at, FRESH_RUN);
  });

  test("/api/v1/agent-catalog/7 carries the live freshness contract", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({
        "health:current": {
          last_run_at: FRESH_RUN,
          subnets: [{ netuid: 7, status: "ok" }],
          surfaces: [],
        },
      }),
      METAGRAPH_ARCHIVE: seedComposedArchive(),
    });
    const res = await handleRequest(
      req("/api/v1/agent-catalog/7"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(AgentCatalogSubnetArtifactSchema),
    );
    assert.equal(body.meta.source, "registry+live-cron-prober");
    assert.equal(body.meta.operational_observed_at, FRESH_RUN);
  });

  test("/api/v1/agent-catalog overlays the index per-subnet status", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({
        "health:current": {
          last_run_at: FRESH_RUN,
          subnets: [{ netuid: 7, status: "degraded" }],
          surfaces: [],
        },
      }),
    });
    const res = await handleRequest(
      req("/api/v1/agent-catalog"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(AgentCatalogArtifactSchema),
    );
    assert.equal(body.meta.source, "registry+live-cron-prober");
  });

  test("live overlays preserve missing composed artifact 404s", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({
        "health:current": {
          last_run_at: FRESH_RUN,
          subnets: [{ netuid: 1, status: "ok" }],
          surfaces: [],
        },
      }),
      METAGRAPH_ARCHIVE: {
        async get() {
          return null;
        },
      },
    });

    const overview = await handleRequest(
      req("/api/v1/subnets/999999/overview"),
      env as unknown as Env,
      {},
    );
    assert.equal(overview.status, 404);
    const overviewBody = await parseJsonBody(overview, ErrorEnvelopeSchema);
    assert.equal(overviewBody.ok, false);

    const catalog = await handleRequest(
      req("/api/v1/agent-catalog/999999"),
      env as unknown as Env,
      {},
    );
    assert.equal(catalog.status, 404);
    const catalogBody = await parseJsonBody(catalog, ErrorEnvelopeSchema);
    assert.equal(catalogBody.ok, false);
  });

  test("composed routes fall back to the static artifact when KV+D1 are cold", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: seedComposedArchive(),
    });
    const res = await handleRequest(
      req("/api/v1/subnets/7/overview"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetOverviewArtifactSchema),
    );
    assert.notEqual(body.meta.source, "live-cron-prober");
  });

  const detailEndpointDefaults = {
    auth_required: false,
    public_safe: true,
    layer: "subnet-app",
    operator: "p",
    surface_key: "srf-s1fixture0000",
    score: 0,
    publication_state: "monitored",
    monitoring_status: "monitored",
    monitoring_policy: {
      enabled: true,
      expect: "json",
      method: "GET",
      source: "fixture",
    },
    last_ok: null,
  } as const;
  function detailFixture(endpoints: EndpointResource[]): SubnetDetailArtifact {
    const gaps = { gap_notes: [], missing_kinds: [], supported_kinds: [] };
    return {
      schema_version: 1,
      generated_at: "2026-06-12T21:00:00.000Z",
      candidate_surfaces: [],
      surfaces: [],
      gaps,
      subnet: {
        netuid: 7,
        name: "Subnet 7",
        slug: "subnet-7",
        status: "active",
        subnet_type: "application",
        coverage_level: "native-only",
        curation_level: "native",
        curation: { level: "native", review_state: "unreviewed" },
        links: [],
        provenance: {},
        surface_count: 0,
        gaps,
      },
      endpoints,
    };
  }
  const seedDetailArchive = (detail: SubnetDetailArtifact) => ({
    async get(key: string) {
      if (!String(key).includes("subnets/7.json")) return null;
      return {
        async json() {
          return detail;
        },
        async text() {
          return JSON.stringify(detail);
        },
      };
    },
  });

  test("/api/v1/subnets/7 overlays per-endpoint health live (no longer baked)", async () => {
    const detail = detailFixture([
      {
        ...detailEndpointDefaults,
        id: "endpoint-s1",
        surface_id: "s1",
        netuid: 7,
        kind: "subnet-api",
        url: "https://s1",
        provider: "p",
        status: "ok",
        classification: "live",
        health_source: "probe-derived",
        health_stale: false,
        observed_at: "2026-06-12T21:00:00.000Z",
        last_ok: "2026-06-12T21:00:00.000Z",
        last_checked: "2026-06-12T21:00:00.000Z",
        latency_ms: 900,
        pool_eligible: true,
      },
    ]);
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({
        "health:current": {
          last_run_at: FRESH_RUN,
          health_source: "live-cron-prober",
          surfaces: [
            {
              surface_id: "s1",
              netuid: 7,
              status: "failed",
              classification: "dead",
              latency_ms: 5,
              last_ok: "2026-06-12T23:00:00.000Z",
              last_checked: "2026-06-13T00:00:00.000Z",
            },
          ],
        },
      }),
      METAGRAPH_ARCHIVE: seedDetailArchive(detail),
    });
    const res = await handleRequest(
      req("/api/v1/subnets/7"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const clonedBody = await parseJsonBody(
      res.clone(),
      successEnvelopeSchema(SubnetDetailArtifactSchema),
    );
    assert.ok(clonedBody.data.endpoints);
    const ep = clonedBody.data.endpoints[0];
    assert.equal(ep.status, "failed"); // live status, not the baked "ok"
    assert.equal(ep.health_source, "live-cron-prober");
    assert.equal(ep.health_stale, false);
    assert.equal(ep.pool_eligible, false); // live failed → ineligible
    assert.equal(ep.observed_at, "2026-06-13T00:00:00.000Z");
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetDetailArtifactSchema),
    );
    assert.equal(body.meta.source, "registry+live-cron-prober");
  });

  test("/api/v1/subnets/7 names the economics capture only when it has the subnet", async () => {
    for (const [netuid, source] of [
      [7, "registry+economics+live-cron-prober"],
      [3, "registry+live-cron-prober"],
    ] as const) {
      resetModuleState();
      const res = await handleRequest(
        req("/api/v1/subnets/7"),
        createLocalArtifactEnv({
          METAGRAPH_CONTROL: kvWith({
            "health:current": {
              last_run_at: FRESH_RUN,
              health_source: "live-cron-prober",
              surfaces: [
                {
                  surface_id: "s1",
                  netuid: 7,
                  status: "ok",
                  classification: "live",
                  last_checked: FRESH_RUN,
                },
              ],
            },
            "economics:current": {
              captured_at: new Date().toISOString(),
              subnets: [{ netuid, emission_share: 1 }],
            },
          }),
          METAGRAPH_ARCHIVE: seedDetailArchive(
            detailFixture([
              {
                ...detailEndpointDefaults,
                id: "endpoint-s1",
                surface_id: "s1",
                netuid: 7,
                kind: "subnet-api",
                url: "https://s1",
                provider: "p",
                status: "ok",
                classification: "live",
                health_source: "probe-derived",
                health_stale: false,
                observed_at: FRESH_RUN,
                last_checked: FRESH_RUN,
                latency_ms: 900,
                pool_eligible: true,
              },
            ]),
          ),
        }) as unknown as Env,
        {},
      );
      assert.equal(res.status, 200);
      const { meta } = (await res.json()) as { meta: { source: string } };
      assert.equal(meta.source, source);
    }
  });

  test("/api/v1/subnets/7 endpoints read `unknown` when the live store is cold", async () => {
    const detail = detailFixture([
      {
        ...detailEndpointDefaults,
        id: "endpoint-s1",
        surface_id: "s1",
        netuid: 7,
        kind: "subnet-api",
        url: "https://s1",
        provider: "p",
        status: "ok",
        health_source: "probe-derived",
        health_stale: false,
        observed_at: "2026-06-12T21:00:00.000Z",
        pool_eligible: true,
      },
    ]);
    const env = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: seedDetailArchive(detail),
    });
    const res = await handleRequest(
      req("/api/v1/subnets/7"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetDetailArtifactSchema),
    );
    assert.ok(body.data.endpoints);
    const ep = body.data.endpoints[0];
    assert.equal(ep.status, "unknown"); // never the baked "ok"
    assert.equal(ep.health_source, "unavailable");
    assert.equal(ep.health_stale, true);
  });

  test("raw /metagraph/subnets/7.json overlays per-endpoint health live too", async () => {
    const detail = detailFixture([
      {
        ...detailEndpointDefaults,
        id: "endpoint-s1",
        surface_id: "s1",
        netuid: 7,
        kind: "subnet-api",
        url: "https://s1",
        provider: "p",
        status: "ok",
        health_source: "probe-derived",
        health_stale: false,
        observed_at: "2026-06-12T21:00:00.000Z",
        pool_eligible: true,
      },
    ]);
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({
        "health:current": {
          last_run_at: FRESH_RUN,
          health_source: "live-cron-prober",
          surfaces: [
            {
              surface_id: "s1",
              netuid: 7,
              status: "degraded",
              classification: "live",
              latency_ms: 50,
              last_ok: "2026-06-12T23:00:00.000Z",
              last_checked: "2026-06-13T00:00:00.000Z",
            },
          ],
        },
      }),
      METAGRAPH_ARCHIVE: seedDetailArchive(detail),
    });
    const res = await handleRequest(
      req("/metagraph/subnets/7.json"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(res, SubnetDetailArtifactSchema);
    assert.ok(body.endpoints);
    // Raw artifact path is no longer byte-identical: operational health is live.
    assert.equal(body.endpoints[0].status, "degraded");
    assert.equal(body.endpoints[0].health_source, "live-cron-prober");
    assert.equal(body.endpoints[0].health_stale, false);
  });

  test("/api/v1/health serves `unknown` when the live store is cold (live-only)", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/api/v1/health"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(HealthSummaryArtifactSchema),
    );
    assert.equal(body.meta.source, "unavailable");
    assert.equal(body.data.global.surface_count, 0);
    assert.deepEqual(body.data.subnets, []);
  });

  test("/api/v1/subnets/7/health is `unknown` when cold — never 404, never baked", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/api/v1/subnets/7/health"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(HealthSubnetArtifactSchema),
    );
    assert.equal(body.data.summary.status, "unknown");
    assert.equal(body.data.health_source, "unavailable");
    assert.equal(body.meta.source, "unavailable");
  });

  test("composed overview no longer embeds a baked health status", async () => {
    // The built artifact carries health:null; cold reads must not surface a
    // stale status (the overlay would set it live in prod).
    const env = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: seedComposedArchive(),
    });
    const res = await handleRequest(
      req("/api/v1/subnets/7/overview"),
      env as unknown as Env,
      {},
    );
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetOverviewArtifactSchema),
    );
    assert.equal(body.data.health, null);
  });
});

describe("formatUptime (daily uptime history)", () => {
  test("groups by surface, sorts days, rolls window uptime from ok_count/samples", () => {
    const out = formatUptime({
      netuid: 7,
      window: "90d",
      rows: [
        {
          surface_id: "b",
          day: "2026-06-12",
          samples: 100,
          ok_count: 100,
          uptime_ratio: 1,
          avg_latency_ms: 50,
          status: "ok",
        },
        {
          surface_id: "a",
          day: "2026-06-13",
          samples: 100,
          ok_count: 90,
          uptime_ratio: 0.9,
          avg_latency_ms: 70,
          status: "degraded",
        },
        {
          surface_id: "a",
          day: "2026-06-12",
          samples: 100,
          ok_count: 80,
          uptime_ratio: 0.8,
          avg_latency_ms: 60,
          status: "degraded",
        },
      ],
    }) as Row;
    assert.equal(out.netuid, 7);
    assert.equal(out.window, "90d");
    assert.equal(out.observed_at, null);
    assert.equal(out.source, "live-cron-prober");
    // sorted by surface_id (a before b)
    assert.equal(out.surfaces[0].surface_id, "a");
    assert.equal(out.surfaces[0].day_count, 2);
    assert.equal(out.surfaces[0].samples, 200);
    // window uptime = (80+90)/200 = 0.85, from summed counts (not avg of ratios)
    assert.equal(out.surfaces[0].uptime_ratio, 0.85);
    // days sorted ascending; internal ok_count dropped from the per-day series
    assert.equal(out.surfaces[0].days[0].day, "2026-06-12");
    assert.equal(out.surfaces[0].days[0].ok_count, undefined);
    assert.equal(out.surfaces[0].days[0].uptime_ratio, 0.8);
    // reliability is attached at the subnet level + per surface
    assert.equal(typeof out.reliability.score, "number");
    assert.equal(out.reliability.window, "90d");
    assert.equal(out.reliability.surface_count, 2);
    assert.equal(typeof out.surfaces[0].reliability.score, "number");
    assert.match(out.surfaces[0].reliability.grade, /^[A-F]$/);
  });

  test("groups renamed uptime rows by stable surface_key", () => {
    const out = formatUptime({
      netuid: 7,
      window: "90d",
      rows: [
        {
          surface_id: "7:api:old",
          surface_key: "srf-api0000000000",
          day: "2026-06-12",
          samples: 100,
          ok_count: 80,
          uptime_ratio: 0.8,
          avg_latency_ms: 60,
          status: "degraded",
        },
        {
          surface_id: "7:api:new",
          surface_key: "srf-api0000000000",
          day: "2026-06-13",
          samples: 100,
          ok_count: 100,
          uptime_ratio: 1,
          avg_latency_ms: 40,
          status: "ok",
        },
      ],
    }) as Row;
    assert.equal(out.surfaces.length, 1);
    assert.equal(out.surfaces[0].surface_id, "7:api:new");
    assert.equal(out.surfaces[0].samples, 200);
    assert.equal(out.surfaces[0].uptime_ratio, 0.9);
    assert.equal(out.reliability.surface_count, 1);
  });

  test("resolves a renamed surface_id to the newest day's alias in query order", () => {
    // The loader returns rows newest-first (ORDER BY day DESC). A renamed surface
    // shares one stable surface_key but carries a different surface_id per day;
    // the displayed alias must be the CURRENT one (newest day), never the oldest
    // row that happens to be processed last.
    const out = formatUptime({
      netuid: 7,
      window: "90d",
      rows: [
        {
          surface_id: "7:api:new",
          surface_key: "srf-api0000000000",
          day: "2026-06-13",
          samples: 100,
          ok_count: 100,
          uptime_ratio: 1,
          avg_latency_ms: 40,
          status: "ok",
        },
        {
          surface_id: "7:api:old",
          surface_key: "srf-api0000000000",
          day: "2026-06-12",
          samples: 100,
          ok_count: 80,
          uptime_ratio: 0.8,
          avg_latency_ms: 60,
          status: "degraded",
        },
      ],
    }) as Row;
    assert.equal(out.surfaces.length, 1);
    assert.equal(out.surfaces[0].surface_id, "7:api:new");
  });

  test("falls back past a newest-day row with no surface_id to the latest labelled alias", () => {
    // Newest-first rows where the current day's alias is missing: keep the most
    // recent non-empty surface_id rather than clobbering it to null.
    const out = formatUptime({
      netuid: 7,
      window: "90d",
      rows: [
        {
          surface_id: null,
          surface_key: "srf-api0000000000",
          day: "2026-06-13",
          samples: 100,
          ok_count: 100,
          status: "ok",
        },
        {
          surface_id: "7:api:labelled",
          surface_key: "srf-api0000000000",
          day: "2026-06-12",
          samples: 100,
          ok_count: 90,
          status: "ok",
        },
      ],
    }) as Row;
    assert.equal(out.surfaces.length, 1);
    assert.equal(out.surfaces[0].surface_id, "7:api:labelled");
  });

  test("returns an empty series + null reliability for no rows", () => {
    const out = formatUptime({ netuid: 7, window: "1y", rows: [] }) as Row;
    assert.deepEqual(out.surfaces, []);
    assert.equal(out.reliability, null);
  });

  test("propagates observedAt into observed_at", () => {
    const ts = "2026-06-22T00:00:00.000Z";
    const out = formatUptime({
      netuid: 7,
      window: "90d",
      observedAt: ts,
      rows: [],
    }) as Row;
    assert.equal(out.observed_at, ts);
  });

  test("clamps per-day uptime_ratio that SQL ROUND rounds up to 1 for sub-perfect days", () => {
    const out = formatUptime({
      netuid: 7,
      window: "90d",
      rows: [
        {
          surface_id: "a",
          day: "2026-06-12",
          samples: 25000,
          ok_count: 24999,
          uptime_ratio: 1, // SQL ROUND(24999/25000, 4) = 1.0
          avg_latency_ms: 50,
          status: "degraded",
        },
      ],
    }) as Row;
    // per-day series must not show 1 when samples < ok_count
    assert.equal(out.surfaces[0].days[0].uptime_ratio, 0.9999);
    // window-wide ratio must also be clamped
    assert.equal(out.surfaces[0].uptime_ratio, 0.9999);
  });

  test("handles null ratios/latency, missing status, zero samples, and no window", () => {
    const out = formatUptime({
      netuid: 7,
      rows: [
        {
          surface_id: "z",
          day: "2026-06-13",
          samples: 0,
          ok_count: 0,
          uptime_ratio: null,
          avg_latency_ms: null,
        },
      ],
    }) as Row;
    assert.equal(out.window, null); // window omitted → null
    assert.equal(out.surfaces[0].uptime_ratio, null); // samples 0 → null ratio
    assert.equal(out.surfaces[0].days[0].uptime_ratio, null);
    assert.equal(out.surfaces[0].days[0].avg_latency_ms, null);
    assert.equal(out.surfaces[0].days[0].status, "unknown"); // missing → unknown
  });
});

describe("worker /api/v1/subnets/{netuid}/uptime route", () => {
  // D1 fully eliminated (2026-07-17): surface_uptime_daily is Postgres-only
  // now, so this route always serves the schema-stable empty series.
  test("serves a schema-stable empty daily uptime rollup (D1 retired)", async () => {
    const UPTIME_RUN = "2026-06-22T01:00:00.000Z";
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: kvWith({ "health:meta": { last_run_at: UPTIME_RUN } }),
    });
    const res = await handleRequest(
      req("/api/v1/subnets/7/uptime?window=1y"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(UptimeArtifactSchema),
    );
    assert.equal(body.data.netuid, 7);
    assert.equal(body.data.window, "1y");
    assert.equal(body.data.observed_at, UPTIME_RUN);
    assert.deepEqual(body.data.surfaces, []);
    assert.equal(body.meta.source, "live-cron-prober");
    assert.equal(body.meta.generated_at, UPTIME_RUN);
  });

  test("defaults to 90d and returns an empty series when the store is cold", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/api/v1/subnets/7/uptime"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(UptimeArtifactSchema),
    );
    assert.equal(body.data.window, "90d");
    assert.deepEqual(body.data.surfaces, []);
  });

  test("rejects an invalid window with 400", async () => {
    const env = createLocalArtifactEnv();
    for (const windowParam of ["5y", "constructor", "__proto__"]) {
      const res = await handleRequest(
        req(`/api/v1/subnets/7/uptime?window=${windowParam}`),
        env as unknown as Env,
        {},
      );
      assert.equal(res.status, 400);
      const body = await parseJsonBody(res, ErrorEnvelopeSchema);
      assert.equal(body.error.code, "invalid_query");
      // Derived from the loop's own value: the echo (#10316) is the caller's
      // input, so a literal here would only ever be right for one iteration.
      assert.equal(
        body.error.message,
        `window must be one of: 90d, 1y. Received: "${windowParam}".`,
      );
      assert.equal(body.meta.parameter, "window");
    }
  });
});

describe("computeReliability (score from uptime history)", () => {
  test("returns null subnet score when there is no probe data", () => {
    assert.equal(computeReliability([]).subnet, null);
    assert.deepEqual(computeReliability([]).surfaces, {});
  });

  test("scores sample-weighted uptime with a mild latency penalty", () => {
    const out = computeReliability(
      [
        {
          surface_id: "a",
          day: "2026-06-12",
          samples: 720,
          ok_count: 720,
          avg_latency_ms: 200,
        },
        {
          surface_id: "a",
          day: "2026-06-13",
          samples: 720,
          ok_count: 700,
          avg_latency_ms: 300,
        },
        {
          surface_id: "b",
          day: "2026-06-12",
          samples: 720,
          ok_count: 360,
          avg_latency_ms: 1500,
        },
      ],
      { window: "30d", now: "2026-06-13T00:00:00.000Z" },
    );
    // subnet aggregate: (720+700+360)/2160 = 0.8241
    assert.equal(out.subnet!.uptime_ratio, 0.8241);
    assert.equal(out.subnet!.sample_count, 2160);
    assert.equal(out.subnet!.surface_count, 2);
    assert.equal(out.subnet!.window, "30d");
    assert.equal(out.subnet!.computed_at, "2026-06-13T00:00:00.000Z");
    // healthy surface a -> high score; failing+slow surface b -> low
    assert.ok(out.surfaces.a!.score > out.surfaces.b!.score);
    assert.equal(out.surfaces.b!.grade, "F");
  });

  test("aggregates a renamed surface as ONE bucket via stable surface_key", () => {
    // The same physical surface across a rename: one stable surface_key, two
    // different surface_id values on either side of the rename boundary. It must
    // NOT split into two surfaces (which would inflate surface_count and
    // fragment the per-surface score).
    const out = computeReliability(
      [
        {
          surface_id: "7:api:old",
          surface_key: "srf-stableapi0000",
          day: "2026-06-12",
          samples: 100,
          ok_count: 80,
          avg_latency_ms: 100,
        },
        {
          surface_id: "7:api:new",
          surface_key: "srf-stableapi0000",
          day: "2026-06-13",
          samples: 100,
          ok_count: 100,
          avg_latency_ms: 100,
        },
      ],
      { window: "30d", now: "2026-06-13T00:00:00.000Z" },
    );
    assert.equal(out.subnet!.surface_count, 1);
    assert.equal(out.subnet!.sample_count, 200);
    // surfaces map is keyed by the stable surface_key, not either surface_id.
    assert.deepEqual(Object.keys(out.surfaces), ["srf-stableapi0000"]);
    assert.equal(out.surfaces["srf-stableapi0000"]!.uptime_ratio, 0.9);
    assert.equal(out.surfaces["7:api:old"], undefined);
  });

  test("weights latency by healthy readings and reports latency_sample_count", () => {
    const out = computeReliability(
      [
        // Same day-means as a samples-weighted view, but the failure-heavy day
        // carries few healthy readings, so it must barely move the mean.
        {
          surface_id: "a",
          day: "2026-06-12",
          samples: 720,
          ok_count: 36,
          avg_latency_ms: 100,
          latency_samples: 36,
        },
        {
          surface_id: "a",
          day: "2026-06-13",
          samples: 720,
          ok_count: 720,
          avg_latency_ms: 200,
          latency_samples: 720,
        },
      ],
      { window: "30d", now: "2026-06-13T00:00:00.000Z" },
    );
    // (100*36 + 200*720) / 756 = 195 (healthy-weighted), NOT 150 (samples-weighted).
    assert.equal(out.subnet!.avg_latency_ms, 195);
    assert.equal(out.subnet!.latency_sample_count, 756);
    assert.equal(out.surfaces.a!.latency_sample_count, 756);
    // sample_count remains the total probe count behind uptime.
    assert.equal(out.subnet!.sample_count, 1440);
  });

  test("legacy rows without latency_samples fall back to total samples", () => {
    const out = computeReliability([
      {
        surface_id: "a",
        day: "2026-06-12",
        samples: 100,
        ok_count: 90,
        avg_latency_ms: 300,
      },
    ]);
    assert.equal(out.subnet!.avg_latency_ms, 300);
    assert.equal(out.subnet!.latency_sample_count, 100);
  });

  test("latency penalty is bounded and only applies above 500ms", () => {
    // perfect uptime, fast -> 100
    assert.equal(
      scoreFromStats({ samples: 100, okCount: 100, avgLatencyMs: 200 })!.score,
      100,
    );
    // perfect uptime, 1500ms -> 100 - (1000/100) = 90
    assert.equal(
      scoreFromStats({ samples: 100, okCount: 100, avgLatencyMs: 1500 })!.score,
      90,
    );
    // penalty caps at 15 even at extreme latency
    assert.equal(
      scoreFromStats({ samples: 100, okCount: 100, avgLatencyMs: 99999 })!
        .score,
      85,
    );
    // no samples -> null
    assert.equal(
      scoreFromStats({ samples: 0, okCount: 0, avgLatencyMs: 10 }),
      null,
    );
  });

  test("a sub-perfect ratio that rounds to 1 is not reported as a perfect 1", () => {
    // 24999/25000 = 0.99996; (0.99996).toFixed(4) === "1.0000", which would
    // otherwise overstate a 99.996%-uptime subnet as a perfect-uptime "100%"
    // badge. Clamp the displayed ratio to the largest 4-decimal value below 1.
    assert.equal(
      scoreFromStats({ samples: 25000, okCount: 24999, avgLatencyMs: null })!
        .uptime_ratio,
      0.9999,
    );
    // a genuine okCount === samples ratio still reports an exact 1.
    assert.equal(
      scoreFromStats({ samples: 25000, okCount: 25000, avgLatencyMs: null })!
        .uptime_ratio,
      1,
    );
    // an ordinary sub-1 ratio is unchanged (rounded to 4 decimals as before).
    assert.equal(
      scoreFromStats({ samples: 10000, okCount: 9983, avgLatencyMs: null })!
        .uptime_ratio,
      0.9983,
    );
  });

  test("a sub-perfect ratio that rounds to 100 is not reported as a perfect score", () => {
    // 199/200 = 0.995 uptime, zero latency penalty → uptimeScore 99.5, and
    // `Math.round(99.5) === 100`, which would otherwise headline a flawless
    // score: 100 / grade A for a surface that actually had downtime — directly
    // contradicting its own sub-1 uptime_ratio. Clamp the would-be-100 score to
    // 99 (still grade A), mirroring the uptime_ratio and turnover guards.
    const subPerfect = scoreFromStats({
      samples: 200,
      okCount: 199,
      avgLatencyMs: 100,
    });
    assert.equal(subPerfect!.score, 99);
    assert.equal(subPerfect!.grade, "A");
    assert.equal(subPerfect!.uptime_ratio, 0.995);
    // a genuine okCount === samples window with no latency penalty still reports
    // the perfect 100.
    assert.equal(
      scoreFromStats({ samples: 200, okCount: 200, avgLatencyMs: 100 })!.score,
      100,
    );
  });

  test("covers grade B, null latency, missing day, and nullish rows", () => {
    // grade B (95-98)
    assert.equal(
      scoreFromStats({ samples: 100, okCount: 97, avgLatencyMs: 200 })!.grade,
      "B",
    );
    // null latency -> no penalty, avg_latency_ms reported null
    const noLatency = scoreFromStats({
      samples: 100,
      okCount: 90,
      avgLatencyMs: null,
    });
    assert.equal(noLatency!.avg_latency_ms, null);
    assert.equal(noLatency!.score, 90);
    // nullish rows -> empty result (no throw)
    assert.equal(computeReliability(undefined).subnet, null);
    assert.equal(computeReliability(null).subnet, null);
    // a row with no day + no latency still scores from uptime
    const out = computeReliability([
      { surface_id: "a", samples: 100, ok_count: 100 },
    ]);
    assert.equal(out.subnet!.score, 100);
    assert.equal(out.subnet!.avg_latency_ms, null);
    assert.equal(out.subnet!.day_count, 0);
  });
});

// D1 fully eliminated (2026-07-17): surface_uptime_daily has no Postgres-tier
// mirror wired for either read yet, so both loaders always return null now
// (out of scope for D1 retirement to add new tier plumbing) -- callers already
// treat a null reliability as the no-data case (matches the prior cold-D1
// behavior exactly), so the reliability badge/health-score renders "n/a".
describe("loadSubnetReliability (D1 retired, no Postgres-tier mirror yet)", () => {
  test("always returns null", async () => {
    assert.equal(await loadSubnetReliability(), null);
  });
});

// #8329: no longer a stub. It reads surface_uptime_daily through the same
// loadSubnetUptime the /api/v1/subnets/{netuid}/uptime route calls -- the mirror
// the old comment said didn't exist actually did, just under the uptime route
// rather than a badge-specific one.
//
// It reached that route by SYNTHESIZING an internal request through
// tryDataApiTier(METAGRAPH_HEALTH_SOURCE), which is how the badge came to
// publish "n/a" again once that flag stopped forwarding (#10190): measured on
// production 2026-08-11, /api/v1/subnets/64/badge.svg?metric=uptime said
// "metagraphed: n/a" while /api/v1/subnets/64/uptime reported grade C at 0.9296
// over 78,896 samples from the same table in the same second. These now drive
// the loader, so the fixture is the table's own daily rows.
describe("loadReliabilityAggregate", () => {
  beforeEach(() => {
    pg.control.queries.length = 0;
    pg.control.answers = [];
    pg.control.rows = null;
    pg.control.postgres = null;
  });

  /** No store bound: readStore hands the loader nothing and it degrades to the
   * schema-stable empty payload, which carries no reliability block. */
  const coldEnv = {} as unknown as Parameters<
    typeof loadReliabilityAggregate
  >[0];

  /** One day-row of surface_uptime_daily, as the loader's own GROUP BY yields
   * it -- the ratio is a column there, computed in SQL from the two sums. */
  const dayRow = (surface: string, samples: number, ok: number) => ({
    surface_id: surface,
    surface_key: surface,
    day: "2026-08-10",
    samples,
    ok_count: ok,
    uptime_ratio: samples > 0 ? ok / samples : null,
    avg_latency_ms: 400,
    latency_samples: samples,
    p50: 400,
    p95: 400,
    p99: 400,
    status: ok === samples ? "ok" : ok === 0 ? "failed" : "degraded",
  });

  test("returns null for an empty netuid list rather than querying", async () => {
    assert.equal(
      await loadReliabilityAggregate(coldEnv, { netuids: [] }),
      null,
    );
    assert.deepEqual(pg.control.queries, [], "no netuids, no query");
  });

  test("returns null when the store is cold, so the badge renders n/a", async () => {
    assert.equal(
      await loadReliabilityAggregate(coldEnv, { netuids: [64] }),
      null,
    );
  });

  test("weights by sample count and re-derives the grade from the composite", async () => {
    // A 100%-uptime subnet with 40 probes must not drag a 90%/30,000-probe
    // subnet up to a mean of 95% -- weighting is the whole point.
    // `postgres`, not `answers`: both reads issue the SAME statement and differ
    // only in the bound netuid, so a substring match cannot tell them apart.
    pg.control.postgres = async (_text: string, values: unknown[]) =>
      Number(values?.[0]) === 1
        ? [dayRow("a", 30000, 27000)]
        : [dayRow("a", 40, 40)];
    const out = await loadReliabilityAggregate(
      pgMockEnv() as unknown as Parameters<typeof loadReliabilityAggregate>[0],
      { netuids: [1, 2] },
    );
    assert.ok(out);
    // (0.9*30000 + 1*40) / 30040 ≈ 0.9001, not the 0.95 an unweighted mean gives.
    assert.ok(out.uptime_ratio > 0.9 && out.uptime_ratio < 0.905);
    // 90.01 with no latency penalty (400ms is under the free threshold) → "C".
    assert.equal(out.grade, "C");
    assert.equal(pg.control.queries.length, 2, "one read per netuid");
    assert.match(pg.control.queries[0]!.text, /FROM surface_uptime_daily/);
  });

  test("skips subnets with no probe samples instead of counting them as failures", async () => {
    pg.control.postgres = async (_text: string, values: unknown[]) =>
      Number(values?.[0]) === 1 ? [dayRow("a", 100, 100)] : [dayRow("a", 0, 0)];
    const out = await loadReliabilityAggregate(
      pgMockEnv() as unknown as Parameters<typeof loadReliabilityAggregate>[0],
      { netuids: [1, 2] },
    );
    assert.ok(out);
    assert.equal(out.uptime_ratio, 1);
    assert.equal(out.grade, "A");
  });
});

describe("formatGlobalIncidents (cross-subnet ledger)", () => {
  test("groups incidents by netuid+surface and summarizes", () => {
    const out = formatGlobalIncidents({
      window: "30d",
      observedAt: "2026-06-13T00:00:00.000Z",
      maxIncidents: 1000,
      incidentRows: [
        {
          netuid: 7,
          surface_id: "a",
          started_at: 1000,
          ended_at: 5000,
          failed_samples: 3,
        },
        {
          netuid: 7,
          surface_id: "a",
          started_at: 20000,
          ended_at: 26000,
          failed_samples: 2,
        },
        {
          netuid: 23,
          surface_id: "b",
          started_at: 8000,
          ended_at: 9000,
          failed_samples: 1,
        },
      ],
    }) as Row;
    assert.equal(out.summary.incident_count, 3);
    assert.equal(out.summary.affected_surface_count, 2);
    assert.equal(out.surfaces[0].netuid, 7); // sorted by netuid
    const sn7 = out.surfaces.find((s: Row) => s.netuid === 7);
    assert.equal(sn7.incident_count, 2);
    // #8824: each incident's duration_ms extends by PROBE_CADENCE_MS (A1).
    assert.equal(sn7.downtime_ms, 10000 + 2 * PROBE_CADENCE_MS); // 4000 + 6000 + 2*cadence
    assert.equal(out.min_incident_samples, MIN_INCIDENT_SAMPLES);
    assert.equal(sn7.transient_failure_count, 0);
    assert.equal(sn7.transient_failed_samples, 0);
  });

  test("empty rows -> empty ledger; caps at maxIncidents", () => {
    assert.deepEqual(
      (formatGlobalIncidents({ incidentRows: [] }) as Row).surfaces,
      [],
    );
    const capped = formatGlobalIncidents({
      maxIncidents: 1,
      incidentRows: [
        {
          netuid: 1,
          surface_id: "x",
          started_at: 1,
          ended_at: 2,
          failed_samples: 1,
        },
        {
          netuid: 1,
          surface_id: "x",
          started_at: 3,
          ended_at: 4,
          failed_samples: 1,
        },
      ],
    }) as Row;
    assert.equal(capped.summary.incident_count, 1);
  });

  // #8824 requirement 8: cold path still emits min_incident_samples.
  test("empty ledger still emits min_incident_samples", () => {
    const out = formatGlobalIncidents({ incidentRows: [] }) as Row;
    assert.equal(out.min_incident_samples, MIN_INCIDENT_SAMPLES);
  });

  // #8824 requirement B/4: a transient (sub-threshold) row attaches its
  // rollup onto the matching surface already present from a real incident.
  test("attaches transient_failure_count/transient_failed_samples to a surface with a qualifying incident", () => {
    const out = formatGlobalIncidents({
      incidentRows: [
        {
          netuid: 7,
          surface_id: "a",
          started_at: 1000,
          ended_at: 2000,
          failed_samples: 2,
        },
        {
          netuid: 7,
          surface_id: "a",
          row_kind: "transient",
          failed_samples: 3,
          transient_islands: 3,
        },
      ],
    }) as Row;
    const sn7 = out.surfaces.find((s: Row) => s.netuid === 7);
    assert.equal(sn7.transient_failure_count, 3);
    assert.equal(sn7.transient_failed_samples, 3);
  });

  test("a transient row with a missing island/sample count defaults to 0, not NaN", () => {
    const out = formatGlobalIncidents({
      incidentRows: [
        {
          netuid: 7,
          surface_id: "a",
          started_at: 1000,
          ended_at: 2000,
          failed_samples: 2,
        },
        { netuid: 7, surface_id: "a", row_kind: "transient" },
      ],
    }) as Row;
    const sn7 = out.surfaces.find((s: Row) => s.netuid === 7);
    assert.equal(sn7.transient_failure_count, 0);
    assert.equal(sn7.transient_failed_samples, 0);
  });
});

describe("global incidents route", () => {
  test("serves a schema-stable empty ledger when the store is cold", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/api/v1/incidents"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(GlobalIncidentsArtifactSchema),
    );
    assert.equal(Array.isArray(body.data.surfaces), true);
    assert.equal(body.data.summary.incident_count, 0);
    assert.equal(body.meta.source, "live-cron-prober");
  });

  test("rejects an unsupported window", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/api/v1/incidents?window=5y"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
  });
});

describe("utcWindowCutoffDay (#8814)", () => {
  // The request instant is mid-day so a UTC-vs-local-truncation bug would show.
  const now = Date.parse("2026-07-30T14:00:00Z");

  test("returns the oldest day of an inclusive N-day window", () => {
    // days=7 ending on (and including) 07-30 => 07-24..07-30 = 7 dates.
    assert.equal(utcWindowCutoffDay(now, 7), "2026-07-24");
    assert.equal(utcWindowCutoffDay(now, 30), "2026-07-01");
    assert.equal(utcWindowCutoffDay(now, 90), "2026-05-02");
  });

  test("days=1 is the current UTC day itself (a >= filter yields one date)", () => {
    assert.equal(utcWindowCutoffDay(now, 1), "2026-07-30");
  });

  test("is exactly one day tighter than the old now-days*DAY_MS floor it replaces", () => {
    // Regression guard: the former `new Date(now - days*DAY_MS).slice(0,10)`
    // returned 07-23 for a 7d window, so `>= cutoff` served 8 days, not 7.
    const oldFloor = new Date(now - 7 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    assert.equal(oldFloor, "2026-07-23");
    assert.equal(utcWindowCutoffDay(now, 7), "2026-07-24");
  });

  test("derives the day in UTC, independent of the local timezone", () => {
    // 23:30Z is still 07-30 in UTC even where local time has rolled to 07-31.
    const lateUtc = Date.parse("2026-07-30T23:30:00Z");
    assert.equal(utcWindowCutoffDay(lateUtc, 1), "2026-07-30");
    assert.equal(utcWindowCutoffDay(lateUtc, 7), "2026-07-24");
  });

  test("rolls back across month and year boundaries", () => {
    const mar1 = Date.parse("2026-03-01T09:00:00Z");
    assert.equal(utcWindowCutoffDay(mar1, 1), "2026-03-01");
    assert.equal(utcWindowCutoffDay(mar1, 2), "2026-02-28"); // 2026 is not a leap year
    const jan1 = Date.parse("2026-01-01T00:00:00Z");
    assert.equal(utcWindowCutoffDay(jan1, 2), "2025-12-31");
  });
});
