import { projectionComputeEnv } from "../src/projection-compute-context.ts";
import { installNativeSurfaceFixtures } from "./helpers/native-surface-fixtures.ts";
installNativeSurfaceFixtures();
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";

// The store is Postgres now (#10179), reached through `new Client(...)` inside
// src/read-store.ts and src/producer-store.ts -- neither of which a
// `handleRequest(request, env, ctx)` or `handleScheduled(...)` caller can
// inject into. Mocking the module is the seam; see tests/helpers/pg-mock.ts
// for why, and for why the controller has to be built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import { createLocalArtifactEnv } from "../scripts/lib.ts";
import {
  handleRequest,
  handleScheduled,
  proxyWithFailover,
  weightedPickEndpoint,
} from "../workers/api.ts";
import workerDefault from "../workers/api.ts";
import { EXPOSED_RESPONSE_HEADERS_VALUE } from "../workers/http.ts";
import { tieredRejectionResponse } from "../workers/tiered-rate-limit.ts";
import { API_ROUTES, compileRoutePattern } from "../src/contracts.ts";
import * as workerConfig from "../workers/config.ts";
import {
  PROJECTION_LANES,
  PROJECTION_NETWORKS,
  projectionKey,
} from "../src/projection-lanes.ts";
import { parseJsonBody, type AnyFn, type Row } from "./row-type.ts";
import type { RpcEndpoint } from "../workers/request-handlers/rpc-proxy.ts";
import {
  ErrorEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";
import { SubnetDetailArtifactSchema } from "../schemas-src/routes/subnet-detail.ts";
import {
  SubnetIndexEntrySchema,
  SubnetsArtifactSchema,
} from "../schemas-src/routes/subnets.ts";
import { FixtureArtifactSchema } from "../schemas-src/routes/fixtures.ts";
import { RpcEndpointsArtifactSchema } from "../schemas-src/routes/providers-rpc.ts";
import {
  FreshnessArtifactSchema,
  SearchIndexArtifactSchema,
} from "../schemas-src/routes/evidence-search.ts";
import { HealthSummaryArtifactSchema } from "../schemas-src/routes/health.ts";
import {
  BulkHealthTrendsArtifactSchema,
  HealthSubnetArtifactSchema,
  HealthTrendsArtifactSchema,
} from "../schemas-src/routes/health-surfaces.ts";
import { GapsArtifactSchema } from "../schemas-src/routes/curation-gaps.ts";
import { SubnetGapsArtifactSchema } from "../schemas-src/routes/review-gaps-profile.ts";
import { EconomicsArtifactSchema } from "../schemas-src/routes/economics.ts";
import { withAiCapabilities } from "./helpers/ai-capabilities.ts";

const req = (path: string, init?: RequestInit) =>
  new Request(`https://api.metagraph.sh${path}`, init);

function requiredHeader(res: Response, name: string): string {
  const value = res.headers.get(name);
  assert.ok(value !== null, `missing response header: ${name}`);
  return value;
}

function assertJsonObject(
  value: unknown,
): asserts value is Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object");
  assert.equal(Array.isArray(value), false);
}

// In-memory KV mock matching the Workers KV surface the worker uses.
function makeKv(entries: Row = {}) {
  const store = new Map(Object.entries(entries));
  return {
    store,
    async get(key: string, opts?: { type?: string }) {
      if (!store.has(key)) return null;
      const value = store.get(key);
      return opts?.type === "json" ? value : JSON.stringify(value);
    },
    async put(key: string, value: string) {
      store.set(key, JSON.parse(value));
    },
    async delete(key: string) {
      store.delete(key);
    },
  };
}

const RPC_POOL = {
  pools: [
    {
      id: "finney-rpc",
      endpoints: [
        {
          id: "fx",
          provider: "fx",
          pool_eligible: true,
          status: "ok",
          score: 100,
          url: "https://bittensor-finney.api.onfinality.io/public",
        },
      ],
    },
  ],
};

const COVERAGE_DEPTH_ARTIFACT = {
  schema_version: 1,
  generated_at: "1970-01-01T00:00:00.000Z",
  coverage_depth_version: 1,
  rows: [
    {
      netuid: 7,
      slug: "allways",
      name: 'Allways, "callable"',
      tier: "agent-ready",
      score: 77,
      priority_score: 86,
      agent_status: "callable",
      blocker_level: "none",
      top_gap_codes: ["missing-fixture"],
      recommended_next_action: "capture a sanitized fixture",
    },
    {
      netuid: 31,
      slug: "recall",
      name: "Recall",
      tier: "missing-interface",
      score: 18,
      priority_score: 67,
      agent_status: "blocked",
      blocker_level: "missing-data",
      top_gap_codes: ["missing-callable-service"],
      recommended_next_action: "find an official callable surface",
    },
  ],
  ranked_queue: [
    {
      rank: 1,
      netuid: 31,
      tier: "missing-interface",
      score: 18,
      priority_score: 67,
      severity: "missing-data",
      top_gap_codes: ["missing-callable-service"],
      recommended_next_action: "find an official callable surface",
    },
    {
      rank: 2,
      netuid: 7,
      tier: "agent-ready",
      score: 77,
      priority_score: 86,
      severity: "missing-data",
      top_gap_codes: ["missing-fixture"],
      recommended_next_action: "capture a sanitized fixture",
    },
  ],
};

function withCoverageDepthArchive(overrides: Row = {}) {
  const env = createLocalArtifactEnv(overrides) as Row;
  const originalGet = env.METAGRAPH_ARCHIVE.get;
  env.METAGRAPH_ARCHIVE.get = async (key: string) => {
    const normalized = String(key).replace(/^latest\//, "");
    if (normalized === "coverage-depth.json") {
      const text = JSON.stringify(COVERAGE_DEPTH_ARTIFACT);
      return {
        async json() {
          return JSON.parse(text);
        },
        async text() {
          return text;
        },
      };
    }
    return originalGet(key);
  };
  return env;
}

// Fixed fixture for review/gap-priorities.json so this suite doesn't depend
// on at least one subnet in the live registry still being at
// curation_level "candidate-discovered" -- the accuracy-audit sweep across
// registry/subnets/*.json can (and eventually will) promote every subnet to
// maintainer-reviewed, which would otherwise make the real generated
// artifact always return zero candidate-discovered rows.
const REVIEW_GAP_PRIORITIES_ARTIFACT = {
  schema_version: 1,
  contract_version: "test-fixture",
  generated_at: "1970-01-01T00:00:00.000Z",
  priorities: [
    {
      netuid: 93,
      slug: "sn-93",
      name: "Fixture Candidate Subnet",
      curation_level: "candidate-discovered",
      review_state: "unreviewed",
      priority_score: 88,
      surface_count: 21,
      candidate_count: 12,
      verified_candidate_count: 6,
      missing_kinds: ["sse"],
      suggested_next_action:
        "review promoted surfaces and mark maintainer-reviewed where provenance is strong",
    },
    {
      netuid: 7,
      slug: "allways",
      name: "Fixture Reviewed Subnet",
      curation_level: "maintainer-reviewed",
      review_state: "maintainer-reviewed",
      priority_score: 12,
      surface_count: 5,
      candidate_count: 0,
      verified_candidate_count: 0,
      missing_kinds: [],
      suggested_next_action: "none",
    },
  ],
};

function withReviewGapPrioritiesArchive(overrides: Row = {}) {
  const env = createLocalArtifactEnv(overrides) as Row;
  const originalGet = env.METAGRAPH_ARCHIVE.get;
  env.METAGRAPH_ARCHIVE.get = async (key: string) => {
    const normalized = String(key).replace(/^latest\//, "");
    if (normalized === "review/gap-priorities.json") {
      const text = JSON.stringify(REVIEW_GAP_PRIORITIES_ARTIFACT);
      return {
        async json() {
          return JSON.parse(text);
        },
        async text() {
          return text;
        },
      };
    }
    return originalGet(key);
  };
  return env;
}

// RPC-proxy env that serves the pool artifact through ASSETS + R2.
function rpcEnv(overrides: Row = {}) {
  return {
    METAGRAPH_ENABLE_RPC_PROXY: "true",
    ASSETS: {
      async fetch(request: Request) {
        const url = new URL(request.url);
        if (url.pathname === "/metagraph/rpc/pools.json") {
          return Response.json(RPC_POOL);
        }
        return new Response("{}", { status: 404 });
      },
    },
    METAGRAPH_ARCHIVE: {
      async get() {
        return {
          async json() {
            return RPC_POOL;
          },
        };
      },
    },
    ...overrides,
  };
}

const SYNTHETIC_ENDPOINT_ROWS = Array.from({ length: 260 }, (_, index) => ({
  id: `ep-${index}`,
  netuid: index % 2 === 0 ? 7 : 11,
  provider: `provider-${index % 5}`,
  kind: index % 3 === 0 ? "openapi" : "subnet-api",
  layer: index % 4 === 0 ? "data-provider" : "subnet-app",
  status: index % 6 === 0 ? "degraded" : "ok",
  latency_ms: 25 + index,
}));

function endpointArtifact(value: Row) {
  return {
    async json() {
      return value;
    },
    async text() {
      return JSON.stringify(value);
    },
  };
}

function createEndpointCsvEnv() {
  const base = createLocalArtifactEnv() as Row;
  const artifacts = new Map([
    ["/metagraph/endpoints.json", { endpoints: SYNTHETIC_ENDPOINT_ROWS }],
    [
      "/metagraph/endpoints/7.json",
      { endpoints: SYNTHETIC_ENDPOINT_ROWS.filter((row) => row.netuid === 7) },
    ],
  ]);

  return {
    ...base,
    ASSETS: {
      async fetch(request: Request) {
        const pathname = new URL(request.url).pathname;
        if (artifacts.has(pathname)) {
          return Response.json(artifacts.get(pathname));
        }
        return base.ASSETS.fetch(request);
      },
    },
    METAGRAPH_ARCHIVE: {
      async get(key: string) {
        const pathname = `/metagraph/${String(key).replace(/^latest\//, "")}`;
        if (artifacts.has(pathname)) {
          return endpointArtifact(artifacts.get(pathname) as Row);
        }
        return base.METAGRAPH_ARCHIVE.get(key);
      },
    },
  };
}

const SYNTHETIC_CANDIDATE_ROWS = [
  {
    id: "cand-6-openapi-verified",
    netuid: 6,
    kind: "openapi",
    provider: "datura",
    name: "Verified OpenAPI",
    state: "verified",
    confidence: "high",
  },
  {
    id: "cand-6-subnet-api-schema-valid",
    netuid: 6,
    kind: "subnet-api",
    provider: "chutes",
    name: "Schema-valid API",
    state: "schema-valid",
    confidence: "medium",
  },
  {
    id: "cand-7-openapi-stale",
    netuid: 7,
    kind: "openapi",
    provider: "datura",
    name: "Stale OpenAPI",
    state: "stale",
    confidence: "low",
  },
];

function createCandidatesCsvEnv() {
  const base = createLocalArtifactEnv() as Row;
  const artifacts = new Map([
    [
      "/metagraph/candidates.json",
      {
        generated_at: "2026-01-01T00:00:00Z",
        candidates: SYNTHETIC_CANDIDATE_ROWS,
      },
    ],
    [
      "/metagraph/candidates/6.json",
      {
        generated_at: "2026-01-01T00:00:00Z",
        netuid: 6,
        candidates: SYNTHETIC_CANDIDATE_ROWS.filter((row) => row.netuid === 6),
      },
    ],
  ]);

  return {
    ...base,
    ASSETS: {
      async fetch(request: Request) {
        const pathname = new URL(request.url).pathname;
        if (artifacts.has(pathname)) {
          return Response.json(artifacts.get(pathname));
        }
        return base.ASSETS.fetch(request);
      },
    },
    METAGRAPH_ARCHIVE: {
      async get(key: string) {
        const pathname = `/metagraph/${String(key).replace(/^latest\//, "")}`;
        if (artifacts.has(pathname)) {
          return endpointArtifact(artifacts.get(pathname) as Row);
        }
        return base.METAGRAPH_ARCHIVE.get(key);
      },
    },
  };
}

// `caches` is `declare const caches: CacheStorage` -- a module-scope const,
// not a `globalThis` property -- so stubbing/restoring it for a test needs
// this cast (matches workers/request-handlers/analytics.ts's own precedent).
const globalWithCaches = globalThis as unknown as { caches: Row };

function withGlobals({ cache, fetchImpl }: Row, run: AnyFn) {
  const originalCaches = globalWithCaches.caches;
  const originalFetch = globalThis.fetch;
  if (cache !== undefined) globalWithCaches.caches = { default: cache };
  if (fetchImpl !== undefined) globalThis.fetch = fetchImpl;
  return Promise.resolve(run()).finally(() => {
    globalWithCaches.caches = originalCaches;
    globalThis.fetch = originalFetch;
  });
}

const rpcReq = (method: string, params: unknown[] = [], id = 1) =>
  req("/rpc/v1/finney", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

// --- top-level routing edges --------------------------------------------------
describe("handleRequest routing edges", () => {
  test("rejects POST to a GET-only route with 405 method_not_allowed", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets", { method: "POST" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 405);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "method_not_allowed");
    assert.equal(res.headers.get("allow"), "GET, HEAD, OPTIONS");
  });

  test("OPTIONS preflight on an api route returns 204", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "GET, HEAD, OPTIONS",
    );
  });

  test.each([
    "/api/v1/blocks?limit=12",
    "/api/v1/chain/activity?window=30d",
    "/api/v1/subnets/movers?window=30d&sort=emission&limit=15",
    "/api/v1/blocks/summary",
    "/api/v1/health/trends",
  ])("allows signed browser preflights on %s (#12889)", async (path) => {
    for (const requestedHeaders of [
      "signature, signature-input, signature-agent",
      "Signature, Signature-Input, Signature-Agent",
    ]) {
      const res = await handleRequest(
        req(path, {
          method: "OPTIONS",
          headers: {
            origin: "https://metagraph.sh",
            "access-control-request-method": "GET",
            "access-control-request-headers": requestedHeaders,
          },
        }),
        {} as Env,
        {},
      );
      assert.equal(res.status, 204);
      assert.equal(await res.text(), "");
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
      assert.equal(
        res.headers.get("access-control-allow-methods"),
        "GET, HEAD, OPTIONS",
      );
      assert.equal(res.headers.get("access-control-max-age"), "86400");
      assert.equal(res.headers.get("access-control-allow-credentials"), null);
      const allowedHeaders = requiredHeader(res, "access-control-allow-headers")
        .toLowerCase()
        .split(",")
        .map((header) => header.trim());
      for (const header of [
        "content-type",
        "if-none-match",
        "authorization",
        "mcp-session-id",
        "mcp-protocol-version",
        "signature",
        "signature-input",
        "signature-agent",
        "x-metagraph-webhook-secret",
        "x-metagraph-webhook-subscription-token",
        "x-alert-trigger-create-token",
        "x-alert-trigger-owner-token",
      ]) {
        assert.ok(allowedHeaders.includes(header), `${header} must be allowed`);
      }
    }
  });

  test("signed browser preflights do not reflect arbitrary headers (#12889)", async () => {
    const res = await handleRequest(
      req("/api/v1/blocks?limit=12", {
        method: "OPTIONS",
        headers: {
          origin: "https://metagraph.sh",
          "access-control-request-method": "GET",
          "access-control-request-headers": "signature, x-unapproved-header",
        },
      }),
      {} as Env,
      {},
    );
    assert.equal(res.status, 204);
    const allowedHeaders = requiredHeader(res, "access-control-allow-headers")
      .toLowerCase()
      .split(",")
      .map((header) => header.trim());
    assert.ok(allowedHeaders.includes("signature"));
    assert.ok(!allowedHeaders.includes("x-unapproved-header"));
    assert.ok(!allowedHeaders.includes("*"));
  });

  test("OPTIONS preflight on an rpc route advertises POST", async () => {
    const res = await handleRequest(
      req("/rpc/v1/finney", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "POST, OPTIONS",
    );
  });

  test("OPTIONS preflight on /mcp advertises GET/POST/DELETE and the session headers (#4983 MCP half)", async () => {
    const res = await handleRequest(
      req("/mcp", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "GET, POST, DELETE, OPTIONS",
    );
    const allowHeaders = requiredHeader(res, "access-control-allow-headers");
    assert.match(allowHeaders, /mcp-session-id/);
    assert.match(allowHeaders, /mcp-protocol-version/);
  });

  test("OPTIONS preflight on /api/v1/ask advertises POST only (unaffected by the /mcp GET/DELETE change)", async () => {
    const res = await handleRequest(
      req("/api/v1/ask", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "POST, OPTIONS",
    );
  });

  test("OPTIONS preflight on /api/v1/keys allows authorization and key CRUD methods (#8806)", async () => {
    const res = await handleRequest(
      req("/api/v1/keys", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "POST, GET, DELETE, OPTIONS",
    );
    assert.match(
      res.headers.get("access-control-allow-headers") ?? "",
      /\bauthorization\b/,
    );
  });

  test("OPTIONS preflight on /api/v1/keys/{prefix} inherits the keys method set (#8806)", async () => {
    const res = await handleRequest(
      req("/api/v1/keys/mg_abc", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "POST, GET, DELETE, OPTIONS",
    );
  });

  test("OPTIONS preflight on /api/v1/auth/wallet/challenge advertises POST (#8806)", async () => {
    const res = await handleRequest(
      req("/api/v1/auth/wallet/challenge", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "POST, OPTIONS",
    );
  });

  test("OPTIONS preflight on /api/v1/auth/wallet/verify advertises POST (#8806)", async () => {
    const res = await handleRequest(
      req("/api/v1/auth/wallet/verify", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "POST, OPTIONS",
    );
  });

  test("OPTIONS preflight on /api/v1/watch/challenges advertises POST (#8806)", async () => {
    const res = await handleRequest(
      req("/api/v1/watch/challenges", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "POST, OPTIONS",
    );
  });

  test("OPTIONS preflight on /api/v1/watch/tokens advertises POST (#8806)", async () => {
    const res = await handleRequest(
      req("/api/v1/watch/tokens", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "POST, OPTIONS",
    );
  });

  test("OPTIONS preflight on an unlisted api path keeps the GET/HEAD default (#8806)", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "GET, HEAD, OPTIONS",
    );
  });

  test("falls through to ASSETS for a non-api path", async () => {
    let assetCalled = false;
    const env = {
      ASSETS: {
        async fetch() {
          assetCalled = true;
          return new Response("ok", { status: 200 });
        },
      },
    };
    const res = await handleRequest(
      req("/index.html"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(assetCalled, true);
  });

  test("returns 404 not_found when no ASSETS binding is configured", async () => {
    const res = await handleRequest(
      req("/index.html"),
      {} as unknown as Env,
      {},
    );
    assert.equal(res.status, 404);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "not_found");
  });
});

// --- slug → netuid resolution -------------------------------------------------
describe("subnet slug resolution", () => {
  test("resolves a known slug to its netuid route", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets/gm"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    // gm → netuid 28; should resolve to the subnet detail payload.
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetDetailArtifactSchema),
    );
    assert.equal(body.data.subnet.netuid, 28);
  });

  test("404 subnet_not_found for an unknown slug", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets/this-slug-does-not-exist"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 404);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "subnet_not_found");
  });

  test("404 subnet_not_found for a malformed (undecodable) slug", async () => {
    // "%E0%A4%A" is an invalid percent-encoding → decodeURIComponent throws
    // URIError → decodeSlugPathSegment returns null → not_found.
    const res = await handleRequest(
      req("/api/v1/subnets/%E0%A4%A"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 404);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "subnet_not_found");
  });

  test("returns not_found when the slug index cannot be loaded (no prior copy)", async () => {
    // No ASSETS and no R2 → subnets.json cannot be read; lookupSubnetNetuid
    // returns null on the cold-start path. Use a slug guaranteed not numeric.
    const env = {
      ASSETS: {
        async fetch() {
          return new Response("nope", { status: 404 });
        },
      },
    };
    const res = await handleRequest(
      req("/api/v1/subnets/somename"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 404);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "subnet_not_found");
  });
});

// --- health readiness ---------------------------------------------------------
describe("/health readiness", () => {
  test("405 on a non-GET/HEAD method", async () => {
    const res = await handleRequest(
      req("/health", { method: "POST" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    // POST is not in [GET, HEAD], so the top-level gate returns 405 before
    // reaching handleHealthRequest. PUT also routes the same way.
    assert.equal(res.status, 405);
  });

  test("reports degraded + 503 when the KV latest pointer is stale", async () => {
    // Clearly past the 48h default max-age — not exactly on the boundary, which
    // raced (a few ms of test runtime decided 48.001h > 48h vs == 48h).
    const stale = new Date(Date.now() - 72 * 3_600_000).toISOString();
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "metagraph:latest": { published_at: stale },
        "health:meta": {
          last_run_at: new Date().toISOString(),
          probed_count: 5,
          status_counts: { ok: 5 },
        },
      }),
    });
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("x-metagraph-health"), "degraded");
    // A transient degraded 503 must not be edge-cached (it would pin the outage
    // for up to max-age + stale-while-revalidate after recovery).
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body: unknown = await res.json();
    assertJsonObject(body);
    assertJsonObject(body.freshness);
    assertJsonObject(body.operational_health);
    assert.equal(body.status, "degraded");
    assert.equal(body.freshness.stale, true);
    assert.equal(body.operational_health.probed_count, 5);
  });

  test("reports ok + 200 with a fresh pointer", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "metagraph:latest": { published_at: new Date().toISOString() },
      }),
    });
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assertJsonObject(body);
    assert.equal(body.status, "ok");
    // The healthy path stays edge-cacheable (short profile) for load relief.
    assert.match(requiredHeader(res, "cache-control"), /max-age=/);
  });

  /** A reachable native chain read store answering the heartbeat (#8700),
   * returned as the env fragment that makes it reachable. Its binding is what
   * `health_db` reports and what gates the whole chain_events block, so arming
   * the answers and binding the store are one step here. The pg double stays
   * bound to show it gates nothing. */
  function healthDb(row: { head: unknown; latest: unknown } | null) {
    pg.control.db = null;
    pg.control.failNext = null;
    pg.control.onQuery = null;
    pg.control.rows = row ? [row] : [];
    return {
      ...pgMockEnv(),
      NATIVE_CHAIN_READ_STORE: {
        store: { query: async () => (row ? [row] : []) },
      },
    };
  }

  test("reports chain-event index freshness (#1361, #5357)", async () => {
    const atMs = Date.now() - 18_000; // latest indexed event ~18s ago
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "metagraph:latest": { published_at: new Date().toISOString() },
      }),
      ...healthDb({ head: 8461200, latest: atMs }),
    });
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assertJsonObject(body);
    assertJsonObject(body.chain_events);
    assert.ok(typeof body.chain_events.age_seconds === "number");
    assert.ok(typeof body.chain_events.latest_event_at === "string");
    assert.equal(body.chain_events.latest_indexed_block, 8461200);
    assert.equal(typeof body.chain_events.age_seconds, "number");
    assert.ok(
      body.chain_events.age_seconds >= 17 &&
        body.chain_events.age_seconds <= 120,
      `age_seconds out of range: ${body.chain_events.age_seconds}`,
    );
    assert.ok(body.chain_events.latest_event_at.startsWith("20"));
  });

  // Number(null) and Number("") are both 0, which would publish an age of 56
  // years rather than "no heartbeat".
  test("chain_events treats a blank or zero timestamp as absent (#1361, #5357)", async () => {
    for (const at of ["", "   ", 0, "0", null]) {
      const env = createLocalArtifactEnv({
        METAGRAPH_CONTROL: makeKv({
          "metagraph:latest": { published_at: new Date().toISOString() },
        }),
        ...healthDb({ head: 8461200, latest: at }),
      });
      const res = await handleRequest(
        req("/health"),
        env as unknown as Env,
        {},
      );
      const body: unknown = await res.json();
      assertJsonObject(body);
      assertJsonObject(body.chain_events);
      assert.equal(
        body.chain_events.latest_indexed_block,
        null,
        `for ${JSON.stringify(at)}`,
      );
      assert.equal(body.chain_events.latest_event_at, null);
      assert.equal(body.chain_events.age_seconds, null);
    }
  });

  test("chain_events is schema-stable nulls when the lane is cold (#1361, #5357)", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "metagraph:latest": { published_at: new Date().toISOString() },
      }),
      ...healthDb({ head: null, latest: null }),
    });
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assertJsonObject(body);
    assertJsonObject(body.chain_events);
    assert.equal(body.chain_events.latest_indexed_block, null);
    assert.equal(body.chain_events.latest_event_at, null);
    assert.equal(body.chain_events.age_seconds, null);
  });

  test("the native chain read store alone reports chain_events, with no PostgreSQL binding", async () => {
    const atMs = Date.now() - 18_000;
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "metagraph:latest": { published_at: new Date().toISOString() },
      }),
      NATIVE_CHAIN_READ_STORE: {
        store: { query: async () => [{ head: 8461200, latest: atMs }] },
      },
    });
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assertJsonObject(body);
    assertJsonObject(body.bindings);
    assert.equal(body.bindings.health_db, true);
    assertJsonObject(body.chain_events);
    assert.equal(body.chain_events.latest_indexed_block, 8461200);
    assert.equal(body.chain_events.stale, false);
  });

  test("chain_events is null when only PostgreSQL is bound", async () => {
    const env = createLocalArtifactEnv({ ...pgMockEnv() });
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    const body: unknown = await res.json();
    assertJsonObject(body);
    assert.equal(body.chain_events, null);
  });

  test("chain_events is null when no store is bound (#1361, #5357)", async () => {
    const env = {
      ASSETS: {
        async fetch() {
          return new Response("{}", { status: 404 });
        },
      },
    };
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    const body: unknown = await res.json();
    assertJsonObject(body);
    assert.equal(body.chain_events, null);
  });

  test("chain_events is schema-stable nulls when the store read throws (#5357)", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "metagraph:latest": { published_at: new Date().toISOString() },
      }),
      ...healthDb(null),
    });
    // Re-armed from inside the subscription, which the double calls BEFORE it
    // consults failNext -- so every read throws, not merely the first.
    pg.control.onQuery = () => {
      pg.control.failNext = new Error("store unavailable");
    };
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assertJsonObject(body);
    assertJsonObject(body.chain_events);
    assert.equal(body.chain_events.latest_indexed_block, null);
    assert.equal(body.chain_events.latest_event_at, null);
    assert.equal(body.chain_events.age_seconds, null);
  });

  test("a PRESENT stale chain heartbeat gates the status (#13142 phase-0)", async () => {
    // The head froze at 9,420,866 on 2026-11-02 while /health answered 200 ok
    // for weeks. A heartbeat older than the limit is now degraded + 503, with
    // the same no-store posture as the stale publish pointer.
    const atMs = Date.now() - 2_000_000 * 1000; // weeks stale
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "metagraph:latest": { published_at: new Date().toISOString() },
      }),
      ...healthDb({ head: 9420866, latest: atMs }),
    });
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("x-metagraph-health"), "degraded");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body: unknown = await res.json();
    assertJsonObject(body);
    assertJsonObject(body.chain_events);
    assert.equal(body.status, "degraded");
    assert.equal(body.chain_events.stale, true);
    assert.equal(body.chain_events.max_age_seconds, 1800);
    // The publish pointer itself is fresh: the chain gate alone trips it.
    assertJsonObject(body.freshness);
    assert.equal(body.freshness.stale, false);
  });

  test("the chain gate honors METAGRAPH_HEALTH_CHAIN_MAX_AGE_SECONDS", async () => {
    const atMs = Date.now() - 3_000 * 1000; // ~50 minutes old
    const base = {
      METAGRAPH_CONTROL: makeKv({
        "metagraph:latest": { published_at: new Date().toISOString() },
      }),
    };
    // 50 minutes > the 1800s default: degraded.
    const defaulted = await handleRequest(
      req("/health"),
      createLocalArtifactEnv({
        ...base,
        ...healthDb({ head: 9420866, latest: atMs }),
      }) as unknown as Env,
      {},
    );
    assert.equal(defaulted.status, 503);
    // A raised limit of 2 hours keeps the same age healthy.
    const raised = await handleRequest(
      req("/health"),
      createLocalArtifactEnv({
        ...base,
        ...healthDb({ head: 9420866, latest: atMs }),
        METAGRAPH_HEALTH_CHAIN_MAX_AGE_SECONDS: "7200",
      }) as unknown as Env,
      {},
    );
    assert.equal(raised.status, 200);
    const body: unknown = await raised.json();
    assertJsonObject(body);
    assertJsonObject(body.chain_events);
    assert.equal(body.chain_events.stale, false);
    assert.equal(body.chain_events.max_age_seconds, 7200);
  });

  test("an absent heartbeat still does not gate (cold store stays 200)", async () => {
    // Same posture as the publish pointer: only a PRESENT stale value trips
    // the gate, so a cold lane or unbound store cannot 503 local/dev.
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "metagraph:latest": { published_at: new Date().toISOString() },
      }),
      ...healthDb({ head: null, latest: null }),
    });
    const res = await handleRequest(req("/health"), env as unknown as Env, {});
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assertJsonObject(body);
    assertJsonObject(body.chain_events);
    assert.equal(body.chain_events.stale, false);
    assert.equal(body.chain_events.age_seconds, null);
  });

  test("HEAD /health returns no body", async () => {
    const res = await handleRequest(
      req("/health", { method: "HEAD" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "");
  });
});

// --- raw artifact route -------------------------------------------------------
describe("raw artifact route", () => {
  const fixture = {
    schema_version: 1,
    generated_at: "1970-01-01T00:00:00.000Z",
    surface_id: "7:subnet-api:new_v2",
    netuid: 7,
    subnet_slug: "allways",
    subnet_name: "AllWays",
    kind: "subnet-api",
    captured_at: "2026-06-16T12:00:00.000Z",
    request: { method: "GET", url: "https://api.all-ways.io/health" },
    response: {
      status: 200,
      content_type: "application/json",
      body: { ok: true },
    },
  };

  function fixtureEnv() {
    return createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: {
        async get(key: string) {
          if (key === "latest/fixtures/7:subnet-api:new_v2.json") {
            const body = JSON.stringify(fixture);
            return {
              async json() {
                return fixture;
              },
              async text() {
                return body;
              },
            };
          }
          return null;
        },
      },
    });
  }

  test("serves a raw artifact with source + storage-tier headers", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/metagraph/subnets.json"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.ok(res.headers.get("x-metagraph-artifact-source"));
    assert.ok(res.headers.get("x-metagraph-storage-tier"));
    assert.ok(res.headers.get("etag"));
  });

  // #8301: the same diagnostics on the /api/v1 envelope route. They were set by
  // the raw builder ONLY, so an API consumer could not tell a fresh R2 read from
  // a committed-asset fallback or a pointer-miss fallback -- and that asymmetry
  // is what silently blinded the resolution alarm (#8287) until #8299 repointed
  // it at the raw routes. Assert BOTH surfaces so they cannot drift apart again.
  test("serves an /api/v1 artifact with the same source + storage-tier headers (#8301)", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/api/v1/subnets"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.ok(
      res.headers.get("x-metagraph-artifact-source"),
      "/api/v1 must report which tier served it, like /metagraph/*.json does",
    );
    assert.ok(res.headers.get("x-metagraph-storage-tier"));
  });

  test("304 on a matching if-none-match", async () => {
    const env = createLocalArtifactEnv();
    const first = await handleRequest(
      req("/metagraph/subnets.json"),
      env as unknown as Env,
      {},
    );
    const etag = requiredHeader(first, "etag");
    const res = await handleRequest(
      req("/metagraph/subnets.json", { headers: { "if-none-match": etag } }),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 304);
  });

  test("404 for a /metagraph/*.json path with no matching contract", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/metagraph/not-a-real-artifact.json"),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 404);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "not_found");
  });

  test("propagates the artifact read error when the contract matches but data is missing", async () => {
    // subnets.json matches a raw-artifact contract; remove both backends so the
    // read fails and the error is surfaced through the raw route.
    const env = {
      ASSETS: {
        async fetch() {
          return new Response("nope", { status: 404 });
        },
      },
    };
    const res = await handleRequest(
      req("/metagraph/subnets.json"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 404);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.meta.artifact_path, "/metagraph/subnets.json");
  });

  test("serves R2-only fixture details with rich surface ids", async () => {
    const res = await handleRequest(
      req("/metagraph/fixtures/7:subnet-api:new_v2.json"),
      fixtureEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-metagraph-storage-tier"), "r2");
    const body = await parseJsonBody(res, FixtureArtifactSchema);
    assert.equal(body.surface_id, "7:subnet-api:new_v2");
    assert.deepEqual(body.response.body, { ok: true });
  });
});

// --- fixture detail API --------------------------------------------------------
describe("fixture detail API", () => {
  const fixture = {
    schema_version: 1,
    generated_at: "1970-01-01T00:00:00.000Z",
    surface_id: "7:subnet-api:new_v2",
    netuid: 7,
    subnet_slug: "allways",
    subnet_name: "AllWays",
    kind: "subnet-api",
    captured_at: "2026-06-16T12:00:00.000Z",
    request: { method: "GET", url: "https://api.all-ways.io/health" },
    response: {
      status: 200,
      content_type: "application/json",
      body: { ok: true },
    },
  };

  function env() {
    return createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: {
        async get(key: string) {
          if (key === "latest/fixtures/7:subnet-api:new_v2.json") {
            return {
              async json() {
                return fixture;
              },
            };
          }
          return null;
        },
      },
    });
  }

  test("GET /api/v1/fixtures/{surface_id} returns an enveloped fixture", async () => {
    const res = await handleRequest(
      req("/api/v1/fixtures/7:subnet-api:new_v2"),
      env() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^application\/json/);

    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(FixtureArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(body.data.surface_id, "7:subnet-api:new_v2");
    assert.equal(body.data.request.method, "GET");
    assert.deepEqual(body.data.response.body, { ok: true });
    assert.equal(
      body.meta.artifact_path,
      "/metagraph/fixtures/7:subnet-api:new_v2.json",
    );
  });

  test("fixture detail route rejects traversal-like surface ids", async () => {
    const res = await handleRequest(
      req("/api/v1/fixtures/..%2Fsecrets"),
      env() as unknown as Env,
      {},
    );
    assert.equal(res.status, 404);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "not_found");
  });
});

// --- badge SVG ----------------------------------------------------------------
describe("badge SVG handler", () => {
  test("405 when posting to a badge", async () => {
    const res = await handleRequest(
      req("/metagraph/health/badges/7.svg", { method: "POST" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    // POST is not GET/HEAD → top-level gate 405.
    assert.equal(res.status, 405);
  });

  test("renders the static badge artifact when no live overlay", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/metagraph/health/badges/7.svg"),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /image\/svg\+xml/);
    const svg = await res.text();
    assert.match(svg, /<svg/);
  });

  test("304 on a matching if-none-match for a badge", async () => {
    const env = createLocalArtifactEnv();
    const first = await handleRequest(
      req("/metagraph/health/badges/7.svg"),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    const etag = requiredHeader(first, "etag");
    const res = await handleRequest(
      req("/metagraph/health/badges/7.svg", {
        headers: { "if-none-match": etag },
      }),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 304);
  });

  test("304 for a badge when if-none-match sends the strong (W/-less) validator", async () => {
    // weakEtag emits W/"…", but If-None-Match uses weak comparison (RFC 7232),
    // so the strong form "…" must also match. The previous strict === check
    // only matched the exact W/"…" echo and returned 200 here.
    const env = createLocalArtifactEnv();
    const first = await handleRequest(
      req("/metagraph/health/badges/7.svg"),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    const strong = requiredHeader(first, "etag").replace(/^W\//, "");
    const res = await handleRequest(
      req("/metagraph/health/badges/7.svg", {
        headers: { "if-none-match": strong },
      }),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 304);
  });

  test("304 for the MCP server card / agent-tools with the strong validator", async () => {
    // The same weak-comparison fix applies to the other two discovery handlers.
    const env = createLocalArtifactEnv();
    for (const path of [
      "/.well-known/mcp/server-card.json",
      "/.well-known/agent-tools/openai.json",
    ]) {
      const first = await handleRequest(req(path), env as unknown as Env, {});
      assert.equal(first.status, 200, `${path} first GET`);
      const strong = requiredHeader(first, "etag").replace(/^W\//, "");
      const res = await handleRequest(
        req(path, { headers: { "if-none-match": strong } }),
        env as unknown as Env,
        {},
      );
      assert.equal(res.status, 304, `${path} strong-form revalidation`);
    }
  });

  test("prefers the live KV overlay status when present", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "health:current": { subnets: [{ netuid: 7, status: "degraded" }] },
      }),
    });
    const res = await handleRequest(
      req("/metagraph/health/badges/7.svg"),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 200);
    const svg = await res.text();
    assert.match(svg, /degraded/);
    // SN7 label rendered from the live overlay branch.
    assert.match(svg, /SN7/);
  });

  test("renders a graceful 'unavailable' badge when nothing is available", async () => {
    const env = {
      ASSETS: {
        async fetch() {
          return new Response("nope", { status: 404 });
        },
      },
    };
    const res = await handleRequest(
      req("/metagraph/health/badges/999.svg"),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 200);
    const svg = await res.text();
    assert.match(svg, /unavailable/);
    // Graceful fallback uses the short cache profile.
    assert.match(requiredHeader(res, "cache-control"), /max-age=/);
  });

  test("HEAD on a badge returns no body", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/metagraph/health/badges/7.svg", { method: "HEAD" }),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "");
  });
});

// --- live health overlay branches --------------------------------------------
describe("live health overlay (rpc-endpoints + freshness)", () => {
  test("/api/v1/rpc/endpoints overlays the live KV rpc pool", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "health:rpc-pool": {
          last_run_at: "2026-06-11T00:00:00.000Z",
          generated_at: "2026-06-11T00:00:00.000Z",
          endpoints: [{ id: "any", status: "ok" }],
        },
      }),
    });
    const res = await handleRequest(
      req("/api/v1/rpc/endpoints"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(RpcEndpointsArtifactSchema),
    );
    assert.equal(body.meta.source, "live-cron-prober");
  });

  test("/api/v1/freshness overlays the live KV meta", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({
        "health:meta": { last_run_at: "2026-06-11T00:00:00.000Z" },
      }),
    });
    const res = await handleRequest(
      req("/api/v1/freshness"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(FreshnessArtifactSchema),
    );
    assert.equal(body.meta.source, "live-cron-prober");
  });

  test("/api/v1/health with KV bound but cold serves unknown, not static", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv({}),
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
    assert.equal(body.meta.source, "unavailable");
    assert.ok(body.data.global.status_counts);
    assert.equal(body.data.global.status_counts.unknown, 0);
  });

  test("retired raw current-health artifacts return 410 before stale R2 reads", async () => {
    let reads = 0;
    const env = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: {
        async get() {
          reads += 1;
          return {
            async json() {
              return { stale: true };
            },
          };
        },
      },
    });
    for (const path of [
      "/metagraph/health/latest.json",
      "/metagraph/health/summary.json",
      "/metagraph/health/subnets/7.json",
    ]) {
      const res = await handleRequest(req(path), env as unknown as Env, {});
      assert.equal(res.status, 410);
      const body = await parseJsonBody(res, ErrorEnvelopeSchema);
      assert.equal(body.error.code, "retired_artifact");
    }
    assert.equal(reads, 0);
  });

  // Computed-live artifacts with unbounded parameters have no file at any key
  // and never will, so reading R2 to discover that spent a GetObject miss (two
  // when the pointer names a run prefix) on a 404 the contract already knew.
  // /metagraph/blocks/{ref}.json is linked from the site's own block pages, so
  // crawlers walked it continuously and it became the largest single source of
  // R2 errors in the Worker log.
  test("a computed-live artifact answers from the contract, without touching R2", async () => {
    let reads = 0;
    const env = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: {
        async get() {
          reads += 1;
          return null;
        },
      },
    });
    for (const path of [
      "/metagraph/blocks/8090851.json",
      "/metagraph/accounts/5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY.json",
    ]) {
      const res = await handleRequest(req(path), env as unknown as Env, {});
      assert.equal(res.status, 404, path);
      const body = await parseJsonBody(res, ErrorEnvelopeSchema);
      assert.equal(body.error.code, "artifact_computed_live", path);
    }
    assert.equal(reads, 0, "the miss was knowable without asking the store");
  });

  test("a BOUNDED computed artifact is still read from R2", async () => {
    // {netuid} is enumerable, so bake-computed-artifacts DOES write this one --
    // the guard must key on unbounded parameters, not on `computed` alone, or
    // it would blind a tier that genuinely has files.
    let reads = 0;
    const env = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: {
        async get() {
          reads += 1;
          return null;
        },
      },
    });
    const res = await handleRequest(
      req("/metagraph/subnets/7.json"),
      env as unknown as Env,
      {},
    );
    const body = await parseJsonBody(
      res,
      SubnetDetailArtifactSchema.or(ErrorEnvelopeSchema),
    );
    assert.notEqual(
      "error" in body ? body.error.code : undefined,
      "artifact_computed_live",
      "a bounded computed artifact is baked and must still be read",
    );
    assert.ok(reads > 0, "R2 must still be consulted for artifacts that exist");
  });

  test("/api/v1/subnets/:netuid/health ignores stale static R2 objects", async () => {
    let reads = 0;
    const env = createLocalArtifactEnv({
      METAGRAPH_ARCHIVE: {
        async get() {
          reads += 1;
          return {
            async json() {
              return {
                netuid: 7,
                summary: { status: "ok" },
                surfaces: [{ surface_id: "stale", status: "ok" }],
              };
            },
          };
        },
      },
      METAGRAPH_CONTROL: makeKv({}),
    });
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
    assert.deepEqual(body.data.surfaces, []);
    assert.equal(reads, 0);
  });

  test("readHealthKv swallows a throwing KV get (serves static)", async () => {
    const env = createLocalArtifactEnv({
      METAGRAPH_CONTROL: {
        async get() {
          throw new Error("kv blew up");
        },
      },
    });
    const res = await handleRequest(
      req("/api/v1/freshness"),
      env as unknown as Env,
      {},
    );
    // Live overlay returns null on the KV throw → static artifact served.
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(FreshnessArtifactSchema),
    );
    assert.notEqual(body.meta.source, "live-cron-prober");
  });
});

// --- invalid query ------------------------------------------------------------
describe("invalid query handling", () => {
  test("400 invalid_query for an unsupported sort field", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?sort=not_a_field"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "invalid_query");
    assert.equal(body.meta.parameter, "sort");
  });

  test("400 invalid_query for a bad order value", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?order=sideways"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.meta.parameter, "order");
  });

  test("400 invalid_query for an unknown list query parameter", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?statuss=active"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "invalid_query");
    // #10065: ONE message for one condition. The 34 collection routes reached
    // this through validateListQuery's own wording while the other 168 used
    // the router's; now a single derived check answers for all 202, so the
    // message names the parameter the way it always did everywhere else.
    assert.match(body.error.message, /is not supported for this route/);
    assert.equal(body.meta.parameter, "statuss");
  });

  test("400 invalid_query for an unsupported format value on CSV list routes", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?format=xml"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "invalid_query");
    assert.equal(
      body.error.message,
      'format must be one of: json, csv. Received: "xml".',
    );
    assert.equal(body.meta.parameter, "format");
  });

  test("400 invalid_query for an unsupported projected field", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?fields=netuid,not_a_field"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "invalid_query");
    assert.equal(body.meta.parameter, "fields");
  });

  test("paginates with cursor + limit and reports next_cursor", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?limit=2&cursor=0&sort=netuid"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetsArtifactSchema),
    );
    assert.equal(body.data.subnets.length, 2);
    assert.ok(body.meta.pagination);
    assert.equal(body.meta.pagination.limit, 2);
    assert.equal(body.meta.pagination.cursor, 0);
  });

  test("?domain= filters subnets by derived/curated domain tag (#345)", async () => {
    const env = createLocalArtifactEnv();
    const allResponse = await handleRequest(
      req("/api/v1/subnets?limit=200"),
      env as unknown as Env,
      {},
    );
    const all = await parseJsonBody(
      allResponse,
      successEnvelopeSchema(SubnetsArtifactSchema),
    );
    const expected = all.data.subnets.filter(
      (s) =>
        (s.derived_categories || []).includes("inference") ||
        (s.categories || []).includes("inference"),
    );
    assert.ok(expected.length > 0, "fixture should have inference subnets");

    const res = await handleRequest(
      req("/api/v1/subnets?domain=inference&limit=200"),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetsArtifactSchema),
    );
    assert.equal(body.data.subnets.length, expected.length);
    assert.ok(body.meta.pagination);
    assert.equal(body.meta.pagination.total, expected.length);
    assert.ok(
      body.data.subnets.every(
        (s) =>
          (s.derived_categories || []).includes("inference") ||
          (s.categories || []).includes("inference"),
      ),
    );
  });

  test("400 invalid_query for an unknown ?domain= value (#345)", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?domain=not_a_domain"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "invalid_query");
    assert.equal(body.meta.parameter, "domain");
  });

  test("sorts by a string field (name) descending", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?sort=name&order=desc&limit=3"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetsArtifactSchema),
    );
    const names = body.data.subnets.map((s) => String(s.name));
    const sorted = [...names].sort((a, b) => b.localeCompare(a));
    assert.deepEqual(names, sorted);
  });
});

// --- CSV list export ----------------------------------------------------------
describe("subnets CSV export", () => {
  test("?format=csv returns text/csv with projected rows", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?format=csv&fields=netuid,name&sort=netuid&limit=2"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="subnets.csv"',
    );

    const nextMatch = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/);
    assert.ok(nextMatch, "CSV pagination should advertise the next page");
    const next = new URL(nextMatch[1]);
    assert.equal(next.searchParams.get("format"), "csv");
    assert.equal(next.searchParams.get("cursor"), "2");
    assert.equal(next.searchParams.get("limit"), "2");
    assert.equal(next.searchParams.get("sort"), "netuid");

    const lines = (await res.text()).split("\r\n");
    assert.equal(lines[0], "netuid,name");
    assert.equal(lines.length, 3);
    assert.match(lines[1], /^\d+,/);
    assert.match(lines[2], /^\d+,/);
  });

  test("Accept: text/csv negotiates CSV and honors filters", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?fields=netuid,status&status=active&limit=5", {
        headers: { accept: "application/json, text/csv" },
      }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);

    const lines = (await res.text()).split("\r\n");
    assert.equal(lines[0], "netuid,status");
    assert.ok(lines.length > 1);
    assert.equal(
      lines.slice(1).every((line: string) => line.endsWith(",active")),
      true,
    );
  });

  test("?format=json keeps the JSON envelope even when Accept asks for CSV", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?format=json&fields=netuid,name&limit=1", {
        headers: { accept: "text/csv" },
      }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^application\/json/);
    assert.equal(res.headers.get("content-disposition"), null);

    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(
        SubnetsArtifactSchema.extend({
          subnets: SubnetIndexEntrySchema.pick({
            netuid: true,
            name: true,
          }).array(),
        }),
      ),
    );
    assert.equal(body.ok, true);
    assert.equal(Array.isArray(body.data.subnets), true);
    assert.deepEqual(Object.keys(body.data.subnets[0]).sort(), [
      "name",
      "netuid",
    ]);

    const nextMatch = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/);
    assert.ok(nextMatch, "JSON pagination should advertise the next page");
    const next = new URL(nextMatch[1]);
    assert.equal(next.searchParams.get("format"), "json");

    const nextRes = await handleRequest(
      req(`${next.pathname}${next.search}`, {
        headers: { accept: "text/csv" },
      }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(nextRes.status, 200);
    assert.match(requiredHeader(nextRes, "content-type"), /^application\/json/);
    assert.equal(nextRes.headers.get("content-disposition"), null);
  });

  test("Accept: text/csv is ignored for non-collection routes", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets/7", {
        headers: { accept: "text/csv" },
      }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^application\/json/);

    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetDetailArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(body.data.subnet.netuid, 7);
  });

  test("Accept: text/csv is ignored for collection routes without CSV contracts", async () => {
    // /api/v1/gaps is a list route that intentionally has no CSV contract, so
    // content negotiation must fall through to the JSON envelope. (Providers had
    // this role until #5665 gave it a real CSV contract.)
    const res = await handleRequest(
      req("/api/v1/gaps?limit=1", {
        headers: { accept: "text/csv" },
      }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^application\/json/);

    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(GapsArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(Array.isArray(body.data.gaps), true);
  });

  test("empty projected CSV exports retain the requested header row", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets?format=csv&fields=netuid,name&netuids=99999"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    assert.equal(await res.text(), "netuid,name");
  });

  test("malformed list artifacts surface an artifact-shape error", async () => {
    const malformedList = { profiles: [] };
    const env = createLocalArtifactEnv({
      ASSETS: {
        async fetch() {
          return Response.json(malformedList);
        },
      },
      METAGRAPH_ARCHIVE: {
        async get() {
          return {
            async json() {
              return malformedList;
            },
            async text() {
              return JSON.stringify(malformedList);
            },
          };
        },
      },
    });

    const res = await handleRequest(
      req("/api/v1/subnets?format=csv"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 500);
    assert.match(requiredHeader(res, "content-type"), /^application\/json/);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "invalid_artifact");
    assert.equal(body.meta.artifact_path, "/metagraph/subnets.json");
    assert.equal(body.meta.collection, "subnets");
  });
});

// --- Providers CSV export (#5665) --------------------------------------------
// The named-download + contract assertions ride the shared CSV_ROUTES lists
// above; these cover what's specific to this collection.
describe("providers CSV export", () => {
  test("?format=csv honours field projection", async () => {
    const res = await handleRequest(
      req("/api/v1/providers?format=csv&fields=id,name&limit=2"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    const lines = (await res.text()).split("\r\n").filter(Boolean);
    assert.equal(lines[0], "id,name");
    assert.equal(lines.length, 3);
  });

  test("the non-scalar provider fields (netuids array, social object) serialize into CSV cells", async () => {
    const res = await handleRequest(
      req("/api/v1/providers?format=csv&fields=id,netuids,social&limit=5"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    const text = await res.text();
    const lines = text.split("\r\n").filter(Boolean);
    assert.equal(lines[0], "id,netuids,social");
    // Nothing leaks a raw "[object Object]" — the shared serializer joins arrays
    // with ";" and JSON-encodes objects, so no `exclude` option is needed here.
    assert.ok(
      !text.includes("[object Object]"),
      "non-scalar cells must be serialized, not stringified via toString()",
    );
  });
});

// --- Review enrichment list CSV export (#2527) --------------------------------
describe("review enrichment list CSV export", () => {
  const parseCsv = async (res: Response) => {
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    const lines = (await res.text()).split("\r\n");
    const header = lines[0].split(",");
    const rows = lines
      .slice(1)
      .filter(Boolean)
      .map((line: string) => {
        const values = line.split(",");
        return Object.fromEntries(
          header.map((name: string, index: number) => [name, values[index]]),
        );
      });
    return { header, rows, lines };
  };

  test("review/gaps ?format=csv exports priority_score and honors curation_level", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/review/gaps?format=csv&fields=netuid,priority_score,curation_level&sort=priority_score&limit=5&curation_level=candidate-discovered",
      ),
      withReviewGapPrioritiesArchive() as unknown as Env,
      {},
    );
    const { header, rows } = await parseCsv(res);
    assert.equal(header.join(","), "netuid,priority_score,curation_level");
    assert.ok(rows.length > 0);
    assert.ok(
      rows.every((row: Row) => row.curation_level === "candidate-discovered"),
    );
    assert.ok(rows.every((row: Row) => /^\d+$/.test(row.netuid)));
    assert.ok(rows.every((row: Row) => row.priority_score !== ""));
  });

  // #6237: subnets/{netuid}/gaps is the netuid-scoped view of the SAME review-gap-priorities
  // collection as review/gaps above, but was the one bulk/per-subnet pair whose per-subnet half
  // never advertised the CSV contract, so ?format=csv silently returned JSON.
  test("subnets/{netuid}/gaps ?format=csv returns the same CSV contract as its bulk sibling", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/subnets/1/gaps?format=csv&fields=netuid,priority_score,curation_level&limit=5",
      ),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="subnet-gaps.csv"',
    );
    const { header, rows } = await parseCsv(res);
    assert.equal(header.join(","), "netuid,priority_score,curation_level");
    assert.ok(rows.length > 0);
    // netuid is simply constant for the one subnet -- the scoped view of the same row shape.
    assert.ok(rows.every((row: Row) => row.netuid === "1"));
    assert.ok(rows.every((row: Row) => row.priority_score !== ""));
  });

  test("subnets/{netuid}/gaps without format= keeps its existing JSON envelope", async () => {
    // Strictly additive: the default path must be untouched by the CSV wiring.
    const res = await handleRequest(
      req("/api/v1/subnets/1/gaps"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^application\/json/);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetGapsArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.equal(Array.isArray(body.data.priorities), true);
  });

  test("review/profile-completeness ?format=csv exports priority_score and honors identity_level", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/review/profile-completeness?format=csv&fields=netuid,priority_score,identity_level&sort=priority_score&limit=5&identity_level=partial",
      ),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    const { header, rows } = await parseCsv(res);
    assert.equal(header.join(","), "netuid,priority_score,identity_level");
    assert.ok(rows.length > 0);
    assert.ok(rows.every((row: Row) => row.identity_level === "partial"));
    assert.ok(rows.every((row: Row) => row.priority_score !== ""));
  });

  test("review/adapter-candidates ?format=csv exports priority_score and honors operational_kinds", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/review/adapter-candidates?format=csv&fields=netuid,priority_score,operational_kinds&sort=priority_score&limit=5&operational_kinds=openapi",
      ),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    const { header, rows } = await parseCsv(res);
    assert.equal(header.join(","), "netuid,priority_score,operational_kinds");
    assert.ok(rows.length > 0);
    assert.ok(
      rows.every((row: Row) => row.operational_kinds.includes("openapi")),
    );
    assert.ok(rows.every((row: Row) => row.priority_score !== ""));
  });

  test("review/enrichment-queue ?format=csv exports priority_score and honors lane", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/review/enrichment-queue?format=csv&fields=netuid,priority_score,lane&sort=priority_score&limit=5&lane=direct-submission",
      ),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    const { header, rows } = await parseCsv(res);
    assert.equal(header.join(","), "netuid,priority_score,lane");
    assert.ok(rows.length > 0);
    assert.ok(rows.every((row: Row) => row.lane === "direct-submission"));
    assert.ok(rows.every((row: Row) => row.priority_score !== ""));
  });
});

// --- registry list CSV export (#2521-#2526) -----------------------------------
describe("registry list CSV export", () => {
  const parseCsv = async (res: Response) => {
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    const text = await res.text();
    const lines = text.split("\r\n").filter(Boolean);
    const header = lines[0].split(",");
    const rows = lines.slice(1).map((line: string) => {
      const values = line.split(",");
      return Object.fromEntries(
        header.map((name: string, index: number) => [name, values[index]]),
      );
    });
    return { header, rows, lines };
  };

  const CSV_ROUTES = [
    "economics",
    "providers",
    "surfaces",
    "subnet-surfaces",
    "endpoints",
    "subnet-endpoints",
    "provider-endpoints",
    "candidates",
    "subnet-candidates",
    "profiles",
    "coverage-depth",
  ];

  test("every wired registry route advertises the CSV contract", () => {
    for (const id of CSV_ROUTES) {
      const entry = API_ROUTES.find((route) => route.id === id);
      assert.ok(entry, `route ${id} should exist`);
      assert.equal(entry.csv_response, true, `${id} should set csv_response`);
      const formatParam = (entry.query_parameters || []).find(
        (param: Row) => param.name === "format",
      );
      assert.ok(formatParam, `${id} should expose a format parameter`);
      assert.deepEqual((formatParam.schema as Row).enum, ["json", "csv"]);
    }
  });

  test("list routes without a CSV contract stay JSON-only", () => {
    for (const id of ["rpc-endpoints", "source-snapshots"]) {
      const entry = API_ROUTES.find((route) => route.id === id);
      assert.ok(entry, `route ${id} should exist`);
      assert.notEqual(entry.csv_response, true, `${id} must stay JSON-only`);
    }
  });

  // Each top-level route resolves a real local artifact, so ?format=csv returns
  // a text/csv attachment named after the route id with a header row.
  for (const [path, filename] of [
    ["/api/v1/economics", "economics.csv"],
    ["/api/v1/providers", "providers.csv"],
    ["/api/v1/surfaces", "surfaces.csv"],
    ["/api/v1/endpoints", "endpoints.csv"],
    ["/api/v1/candidates", "candidates.csv"],
    ["/api/v1/profiles", "profiles.csv"],
    ["/api/v1/coverage-depth", "coverage-depth.csv"],
  ]) {
    test(`${path}?format=csv returns a named text/csv download`, async () => {
      const res = await handleRequest(
        req(`${path}?format=csv&limit=3`),
        createLocalArtifactEnv() as unknown as Env,
        {},
      );
      assert.equal(res.status, 200);
      assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
      assert.equal(
        res.headers.get("content-disposition"),
        `attachment; filename="${filename}"`,
      );
      const [header] = (await res.text()).split("\r\n");
      assert.ok(header.length > 0, "CSV must include a header row");
      assert.ok(header.includes(","), "header should list multiple columns");
    });
  }

  test("profiles CSV export projects completeness columns and preserves descending score order (#2525)", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/profiles?format=csv&fields=netuid,completeness_score,curation_level,profile_level&sort=completeness_score&order=desc&limit=5",
      ),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="profiles.csv"',
    );

    const { header, rows } = await parseCsv(res);
    assert.equal(
      header.join(","),
      "netuid,completeness_score,curation_level,profile_level",
    );
    assert.ok(rows.length > 1);
    const scores = rows.map((row: Row) => Number(row.completeness_score));
    assert.ok(scores.every(Number.isFinite));
    assert.deepEqual(
      scores,
      [...scores].sort((a, b) => b - a),
    );
    assert.ok(rows.every((row: Row) => /^\d+$/.test(row.netuid)));
    assert.ok(rows.every((row: Row) => row.curation_level !== ""));
    assert.ok(rows.every((row: Row) => row.profile_level !== ""));
  });

  test("subnet-scoped surfaces export CSV for one netuid", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets/0/surfaces?format=csv"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="subnet-surfaces.csv"',
    );
  });

  test("surfaces CSV export projects kind/provider/name and honors kind filters (#2522)", async () => {
    const parseCsv = async (res: Response) => {
      assert.equal(res.status, 200);
      assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
      const lines = (await res.text()).split("\r\n").filter(Boolean);
      const header = lines[0].split(",");
      const rows = lines.slice(1).map((line: string) => {
        const values = line.split(",");
        return Object.fromEntries(
          header.map((name: string, index: number) => [name, values[index]]),
        );
      });
      return { header, rows };
    };

    const all = await handleRequest(
      req(
        "/api/v1/surfaces?format=csv&fields=kind,provider,name&kind=openapi&limit=5",
      ),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    const allCsv = await parseCsv(all);
    assert.equal(allCsv.header.join(","), "kind,provider,name");
    assert.ok(allCsv.rows.length > 0);
    assert.ok(allCsv.rows.every((row: Row) => row.kind === "openapi"));
    assert.ok(allCsv.rows.every((row: Row) => row.provider !== ""));
    assert.ok(allCsv.rows.every((row: Row) => row.name !== ""));

    const subnet = await handleRequest(
      req(
        "/api/v1/subnets/6/surfaces?format=csv&fields=kind,provider,name&kind=openapi",
      ),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    const subnetCsv = await parseCsv(subnet);
    assert.equal(subnetCsv.header.join(","), "kind,provider,name");
    assert.ok(subnetCsv.rows.length > 0);
    assert.ok(subnetCsv.rows.every((row: Row) => row.kind === "openapi"));
    assert.ok(subnetCsv.rows.every((row: Row) => row.provider !== ""));
    assert.ok(subnetCsv.rows.every((row: Row) => row.name !== ""));
  });

  test("candidates CSV export projects kind/provider/state/confidence and honors state filters (#2524)", async () => {
    const parseCsv = async (res: Response) => {
      assert.equal(res.status, 200);
      assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
      const lines = (await res.text()).split("\r\n").filter(Boolean);
      const header = lines[0].split(",");
      const rows = lines.slice(1).map((line: string) => {
        const values = line.split(",");
        return Object.fromEntries(
          header.map((name: string, index: number) => [name, values[index]]),
        );
      });
      return { header, rows };
    };

    const env = createCandidatesCsvEnv();

    const all = await handleRequest(
      req(
        "/api/v1/candidates?format=csv&fields=kind,provider,state,confidence&limit=5",
      ),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    const allCsv = await parseCsv(all);
    assert.equal(allCsv.header.join(","), "kind,provider,state,confidence");
    assert.ok(allCsv.rows.length > 0);
    assert.ok(allCsv.rows.every((row: Row) => row.kind !== ""));
    assert.ok(allCsv.rows.every((row: Row) => row.provider !== ""));
    assert.ok(allCsv.rows.every((row: Row) => row.state !== ""));
    assert.ok(allCsv.rows.every((row: Row) => row.confidence !== ""));

    const filtered = await handleRequest(
      req(
        "/api/v1/candidates?state=schema-valid&format=csv&fields=kind,provider,state,confidence&limit=5",
      ),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    const filteredCsv = await parseCsv(filtered);
    assert.ok(filteredCsv.rows.length > 0);
    assert.ok(
      filteredCsv.rows.every((row: Row) => row.state === "schema-valid"),
    );

    const verified = await handleRequest(
      req(
        "/api/v1/candidates?state=verified&format=csv&fields=kind,provider,state,confidence&limit=5",
      ),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    const verifiedCsv = await parseCsv(verified);
    assert.ok(verifiedCsv.rows.length > 0);
    assert.ok(verifiedCsv.rows.every((row: Row) => row.state === "verified"));

    const subnet = await handleRequest(
      req(
        "/api/v1/subnets/6/candidates?format=csv&fields=kind,provider,state,confidence&limit=5",
      ),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(
      subnet.headers.get("content-disposition"),
      'attachment; filename="subnet-candidates.csv"',
    );
    const subnetCsv = await parseCsv(subnet);
    assert.equal(subnetCsv.header.join(","), "kind,provider,state,confidence");
    assert.ok(subnetCsv.rows.length > 0);
    assert.ok(subnetCsv.rows.every((row: Row) => row.kind !== ""));
    assert.ok(subnetCsv.rows.every((row: Row) => row.provider !== ""));
    assert.ok(subnetCsv.rows.every((row: Row) => row.state !== ""));
    assert.ok(subnetCsv.rows.every((row: Row) => row.confidence !== ""));
  });

  test("endpoints CSV export filters, projects, and streams the large route path (#2523)", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/endpoints?format=csv&fields=netuid,provider,status&status=ok&limit=3",
      ),
      createEndpointCsvEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="endpoints.csv"',
    );
    assert.equal(res.headers.get("etag"), null);

    assert.ok(res.body);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    assert.equal(decoder.decode(first.value), "netuid,provider,status\r\n");

    let body = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      body += decoder.decode(chunk.value, { stream: true });
    }
    body += decoder.decode();

    const lines = body.split("\r\n");
    assert.equal(lines.length, 3);
    assert.equal(
      lines.every((line) => /^\d+,provider-\d+,ok$/.test(line)),
      true,
    );
  });

  test("subnet-endpoints CSV export keeps endpoint columns and honors projection (#2523)", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/subnets/7/endpoints?format=csv&fields=layer,kind,status,latency_ms&status=ok&limit=3",
      ),
      createEndpointCsvEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="subnet-endpoints.csv"',
    );
    assert.equal(res.headers.get("etag"), null);

    const lines = (await res.text()).split("\r\n");
    assert.equal(lines[0], "layer,kind,status,latency_ms");
    assert.equal(lines.length, 4);
    assert.equal(
      lines
        .slice(1)
        .every((line: string) =>
          /^(data-provider|subnet-app),(openapi|subnet-api),ok,\d+$/.test(line),
        ),
      true,
    );
  });

  test("Accept: text/csv negotiates CSV on a registry route", async () => {
    const res = await handleRequest(
      req("/api/v1/economics?limit=1", { headers: { accept: "text/csv" } }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
  });

  test("?format=json keeps the JSON envelope on a registry route", async () => {
    const res = await handleRequest(
      req("/api/v1/economics?format=json&limit=1", {
        headers: { accept: "text/csv" },
      }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.match(requiredHeader(res, "content-type"), /^application\/json/);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(EconomicsArtifactSchema),
    );
    assert.equal(body.ok, true);
    // The economics collection projects onto the shared `subnets` data key.
    assert.equal(Array.isArray(body.data.subnets), true);
  });
});

describe("coverage-depth CSV export", () => {
  const parseCsvRows = (text: string) => {
    const rows = [];
    let currentRow = [];
    let currentField = "";
    let inQuotes = false;

    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      const next = text[i + 1];

      if (char === '"') {
        if (inQuotes && next === '"') {
          currentField += '"';
          i += 1;
          continue;
        }
        inQuotes = !inQuotes;
        continue;
      }

      if (!inQuotes && char === ",") {
        currentRow.push(currentField);
        currentField = "";
        continue;
      }

      if (!inQuotes && char === "\r") {
        if (next === "\n") {
          i += 1;
        }
        currentRow.push(currentField);
        currentField = "";
        rows.push(currentRow);
        currentRow = [];
        continue;
      }

      if (!inQuotes && char === "\n") {
        currentRow.push(currentField);
        currentField = "";
        rows.push(currentRow);
        currentRow = [];
        continue;
      }

      currentField += char;
    }

    if (currentField.length > 0 || currentRow.length > 0) {
      currentRow.push(currentField);
    }

    if (currentRow.length > 0 && currentRow.some((value) => value !== "")) {
      rows.push(currentRow);
    }

    return rows;
  };

  const parseCoverageCsv = async (res: Response) => {
    assert.match(requiredHeader(res, "content-type"), /^text\/csv/);
    const text = await res.text();
    const lines = parseCsvRows(text).filter(
      (line) => line.length !== 0 && !line.every((value) => value === ""),
    );
    const header = lines[0];
    const rows = lines.slice(1).map((values, index) => {
      assert.equal(
        values.length,
        header.length,
        `row ${index + 1} should have the same number of columns as header`,
      );
      return Object.fromEntries(
        header.map((name, index) => [name, values[index] ?? ""]),
      );
    });
    return { header, rows, text };
  };

  test("?format=csv returns projected coverage-depth rows", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/coverage-depth?format=csv&fields=netuid,tier,agent_status,priority_score,score,name&sort=netuid&limit=2",
      ),
      withCoverageDepthArchive() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("content-disposition"),
      'attachment; filename="coverage-depth.csv"',
    );

    const { header, rows } = await parseCoverageCsv(res);
    assert.equal(
      header.join(","),
      "netuid,tier,agent_status,priority_score,score,name",
    );
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0], {
      netuid: "7",
      tier: "agent-ready",
      agent_status: "callable",
      priority_score: "86",
      score: "77",
      name: 'Allways, "callable"',
    });
    assert.deepEqual(rows[1], {
      netuid: "31",
      tier: "missing-interface",
      agent_status: "blocked",
      priority_score: "67",
      score: "18",
      name: "Recall",
    });
  });

  test("?tier=agent-ready&format=csv applies coverage-depth filter and keeps CSV escaping", async () => {
    const res = await handleRequest(
      req(
        "/api/v1/coverage-depth?tier=agent-ready&format=csv&fields=netuid,tier,name",
      ),
      withCoverageDepthArchive() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const { header, rows, text } = await parseCoverageCsv(res);
    assert.equal(
      text.includes('"Allways, ""callable""'),
      true,
      "escaped name must be emitted as quoted CSV text",
    );
    assert.equal(header.join(","), "netuid,tier,name");
    assert.deepEqual(rows, [
      {
        netuid: "7",
        tier: "agent-ready",
        name: 'Allways, "callable"',
      },
    ]);
  });
});

// --- RFC 8288 pagination Link header (#1686) ----------------------------------
// /api/v1/subnets is the only end-to-end list fixture; the header is built once
// for every cursor-paginated collection in workers/list-query.ts, so proving it
// here proves the wiring for all of them. The fixture sorts to a stable netuid
// run, so limit=50 yields exactly three pages at cursors 0 / 50 / 100.
describe("pagination Link header", () => {
  // Only the PAGINATION relations. Every API response also carries a `service-desc`
  // pointer to the OpenAPI document, which is not part of the walk and would
  // otherwise show up in every relation-set assertion below.
  const PAGINATION_RELS = new Set(["first", "prev", "next", "last"]);
  const parseLink = (value: string | null) => {
    const links: Row = {};
    for (const part of String(value || "").split(",")) {
      const match = part.match(/<([^>]+)>;\s*rel="([^"]+)"/);
      if (match && PAGINATION_RELS.has(match[2])) {
        links[match[2]] = new URL(match[1]);
      }
    }
    return links;
  };
  const page = async (querySuffix: string, init?: RequestInit) => {
    const res = await handleRequest(
      req(`/api/v1/subnets?sort=netuid&${querySuffix}`, init),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    return { res, links: parseLink(res.headers.get("link")) };
  };

  test("first page advertises next + last, never prev/first", async () => {
    const { res, links } = await page("limit=50&cursor=0");
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(links).sort(), ["last", "next"]);
    assert.equal(links.next.origin, "https://api.metagraph.sh");
    assert.equal(links.next.searchParams.get("cursor"), "50");
    assert.equal(links.next.searchParams.get("limit"), "50");
    assert.equal(links.next.searchParams.get("sort"), "netuid");
    assert.equal(links.last.searchParams.get("cursor"), "100");
    // The Link header must be readable cross-origin (exposed via CORS), or a
    // browser link-follower could not walk the pages.
    assert.match(
      requiredHeader(res, "access-control-expose-headers"),
      /\blink\b/,
    );
  });

  test("page links reject ignored/tracker query params end-to-end", async () => {
    const { res } = await page(
      "limit=50&cursor=0&utm_campaign=evil&token=SECRET123",
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "invalid_query");
    // #10065: ONE message for one condition. The 34 collection routes reached
    // this through validateListQuery's own wording while the other 168 used
    // the router's; now a single derived check answers for all 202, so the
    // message names the parameter the way it always did everywhere else.
    assert.match(body.error.message, /is not supported for this route/);
    assert.equal(body.meta.parameter, "utm_campaign");
  });

  test("middle page advertises all four relations", async () => {
    const { links } = await page("limit=50&cursor=50");
    assert.deepEqual(Object.keys(links).sort(), [
      "first",
      "last",
      "next",
      "prev",
    ]);
    assert.equal(links.first.searchParams.get("cursor"), "0");
    assert.equal(links.prev.searchParams.get("cursor"), "0");
    assert.equal(links.next.searchParams.get("cursor"), "100");
    assert.equal(links.last.searchParams.get("cursor"), "100");
  });

  test("last page advertises first + prev, never next/last", async () => {
    const { links } = await page("limit=50&cursor=100");
    assert.deepEqual(Object.keys(links).sort(), ["first", "prev"]);
    assert.equal(links.first.searchParams.get("cursor"), "0");
    assert.equal(links.prev.searchParams.get("cursor"), "50");
  });

  test("last targets the final page, not past it, when total divides evenly", async () => {
    // The fixture is the committed chain snapshot, whose subnet count moves as
    // the chain registers subnets, so the even split is derived from its own
    // total: the largest limit that divides it into two or more whole pages.
    // `last` must then be total - limit (the final page's start), not total --
    // guarding the `(total - 1)` correction in the offset.
    const { res: probe } = await page("limit=1&cursor=0");
    const body = await parseJsonBody(
      probe,
      successEnvelopeSchema(SubnetsArtifactSchema),
    );
    assert.ok(body.meta.pagination);
    const { total } = body.meta.pagination;
    assert.ok(total >= 4, `the fixture holds ${total} subnets`);
    let limit = 1;
    for (let divisor = 2; divisor * divisor <= total; divisor += 1) {
      if (total % divisor === 0) {
        limit = total / divisor;
        break;
      }
    }
    assert.equal(total % limit, 0);
    const { links } = await page(`limit=${limit}&cursor=0`);
    assert.equal(links.last.searchParams.get("cursor"), String(total - limit));
  });

  test("empty result set advertises no page to walk to", async () => {
    // 65535 rather than 999999: a netuid past the u16 ceiling is now a 400
    // (#10073), and this test wants an EMPTY page, not a rejected request.
    // 65535 is a valid netuid with no subnet registered against it, which is
    // the condition being exercised.
    const { res, links } = await page("netuid=65535&limit=50");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetsArtifactSchema),
    );
    assert.ok(body.meta.pagination);
    assert.equal(body.meta.pagination.total, 0);
    assert.deepEqual(Object.keys(links), []);
    // The service-desc pointer still ships — it describes the API, not the page.
    assert.match(res.headers.get("link") ?? "", /rel="service-desc"/);
  });

  test("an unpaged request (no limit/cursor) advertises no page to walk to", async () => {
    const { res, links } = await page("order=asc");
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(links), []);
    assert.match(res.headers.get("link") ?? "", /rel="service-desc"/);
  });

  test("a HEAD request still carries the walkable Link header", async () => {
    const { res, links } = await page("limit=50&cursor=0", { method: "HEAD" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "");
    assert.equal(links.next.searchParams.get("cursor"), "50");
  });

  test("a 304 conditional response preserves the Link header", async () => {
    const env = createLocalArtifactEnv();
    const first = await handleRequest(
      req("/api/v1/subnets?sort=netuid&limit=50&cursor=0"),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    const res = await handleRequest(
      req("/api/v1/subnets?sort=netuid&limit=50&cursor=0", {
        headers: { "if-none-match": requiredHeader(first, "etag") },
      }),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 304);
    assert.match(requiredHeader(res, "link"), /rel="next"/);
  });
});

// --- slim search index route --------------------------------------------------
describe("/api/v1/search-index slim route", () => {
  test("serves the slim index without per-document token blobs", async () => {
    const res = await handleRequest(
      req("/api/v1/search-index?limit=5"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SearchIndexArtifactSchema),
    );
    assert.equal(body.ok, true);
    assert.ok(body.data.documents.length > 0);
    assert.equal(
      body.data.documents.every((document) => !("tokens" in document)),
      true,
      "slim route documents must omit the heavy tokens field",
    );
  });

  test("supports field projection and keyword search", async () => {
    const res = await handleRequest(
      req("/api/v1/search-index?fields=id,title,type&limit=3"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(
        SearchIndexArtifactSchema.extend({
          documents: SearchIndexArtifactSchema.shape.documents.element
            .pick({ id: true, title: true, type: true })
            .array(),
        }),
      ),
    );
    assertJsonObject(body.meta.projection);
    assert.deepEqual(body.meta.projection.fields, ["id", "title", "type"]);
    assert.equal(
      body.data.documents.every((document) =>
        Object.keys(document).every((key) =>
          ["id", "title", "type"].includes(key),
        ),
      ),
      true,
    );
  });
});

// --- 304 on api envelope ------------------------------------------------------
describe("api envelope 304", () => {
  test("304 when if-none-match matches the api etag", async () => {
    const env = createLocalArtifactEnv();
    const first = await handleRequest(
      req("/api/v1/subnets"),
      env as unknown as Env,
      {},
    );
    const etag = requiredHeader(first, "etag");
    const res = await handleRequest(
      req("/api/v1/subnets", { headers: { "if-none-match": etag } }),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 304);
  });

  test("HEAD on an api route returns no body", async () => {
    const env = createLocalArtifactEnv();
    const res = await handleRequest(
      req("/api/v1/subnets", { method: "HEAD" }),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "");
  });
});

// --- RPC proxy edges ----------------------------------------------------------
describe("RPC proxy edges", () => {
  test("405 for a non-POST RPC request", async () => {
    const res = await handleRequest(
      req("/rpc/v1/finney", { method: "GET" }),
      rpcEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 405);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "method_not_allowed");
  });

  test("501 when the RPC proxy is disabled", async () => {
    const res = await handleRequest(
      rpcReq("system_health"),
      rpcEnv({ METAGRAPH_ENABLE_RPC_PROXY: "false" }) as unknown as Env,
      {},
    );
    assert.equal(res.status, 501);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_proxy_disabled");
  });

  test("413 when content-length exceeds the body limit", async () => {
    const res = await handleRequest(
      req("/rpc/v1/finney", {
        method: "POST",
        headers: { "content-length": String(70000) },
        body: JSON.stringify({ jsonrpc: "2.0", method: "system_health" }),
      }),
      rpcEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 413);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_body_too_large");
  });

  test("400 when Content-Length is invalid before reading the body", async () => {
    const res = await handleRequest(
      req("/rpc/v1/finney", {
        method: "POST",
        headers: { "content-length": "-1" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "system_health" }),
      }),
      rpcEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_invalid_content_length");
  });

  test("413 when the decoded body byte length exceeds the limit", async () => {
    // content-length header omitted/0, but the actual body is oversized.
    const big = "x".repeat(70000);
    const res = await handleRequest(
      req("/rpc/v1/finney", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", method: "system_health", big }),
      }),
      rpcEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 413);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_body_too_large");
  });

  test("400 rpc_invalid_json for a non-JSON body", async () => {
    const res = await handleRequest(
      req("/rpc/v1/finney", { method: "POST", body: "{not json" }),
      rpcEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_invalid_json");
  });

  test("400 rpc_invalid_request for an array body", async () => {
    const res = await handleRequest(
      req("/rpc/v1/finney", {
        method: "POST",
        body: JSON.stringify([{ method: "system_health" }]),
      }),
      rpcEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_invalid_request");
  });

  test("403 rpc_method_blocked for a denied method", async () => {
    const res = await handleRequest(
      rpcReq("author_submitExtrinsic"),
      rpcEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 403);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_method_blocked");
  });

  test("400 rpc_websocket_unsupported for the /wss route", async () => {
    const res = await handleRequest(
      req("/rpc/v1/finney/wss", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "system_health",
        }),
      }),
      rpcEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_websocket_unsupported");
  });

  test("503 rpc_endpoint_unavailable when the pool has no eligible endpoints", async () => {
    const emptyPool = { pools: [{ id: "finney-rpc", endpoints: [] }] };
    const env = {
      METAGRAPH_ENABLE_RPC_PROXY: "true",
      ASSETS: {
        async fetch(request: Request) {
          const url = new URL(request.url);
          if (url.pathname === "/metagraph/rpc/pools.json") {
            return Response.json(emptyPool);
          }
          return new Response("{}", { status: 404 });
        },
      },
      METAGRAPH_ARCHIVE: {
        async get() {
          return {
            async json() {
              return emptyPool;
            },
          };
        },
      },
    };
    const res = await handleRequest(
      rpcReq("system_health"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 503);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_endpoint_unavailable");
  });

  test("502 rpc_endpoint_unsafe when the only eligible endpoint URL is unsafe", async () => {
    const unsafePool = {
      pools: [
        {
          id: "finney-rpc",
          endpoints: [
            {
              id: "evil",
              provider: "evil",
              pool_eligible: true,
              status: "ok",
              url: "https://evil.example.com/rpc",
            },
          ],
        },
      ],
    };
    const env = {
      METAGRAPH_ENABLE_RPC_PROXY: "true",
      ASSETS: {
        async fetch(request: Request) {
          const url = new URL(request.url);
          if (url.pathname === "/metagraph/rpc/pools.json") {
            return Response.json(unsafePool);
          }
          return new Response("{}", { status: 404 });
        },
      },
      METAGRAPH_ARCHIVE: {
        async get() {
          return {
            async json() {
              return unsafePool;
            },
          };
        },
      },
    };
    const res = await handleRequest(
      rpcReq("system_health"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 502);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "rpc_endpoint_unsafe");
  });

  test("propagates a pool-artifact read failure", async () => {
    const env = {
      METAGRAPH_ENABLE_RPC_PROXY: "true",
      ASSETS: {
        async fetch() {
          return new Response("nope", { status: 404 });
        },
      },
    };
    const res = await handleRequest(
      rpcReq("system_health"),
      env as unknown as Env,
      {},
    );
    // pools.json is r2-tier; with no R2 binding the read fails.
    assert.notEqual(res.status, 200);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.meta.artifact_path, "/metagraph/rpc/pools.json");
  });

  test("rate-limited with a limiter that allows passes through", async () => {
    const env = rpcEnv({
      RPC_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    });
    await withGlobals(
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: { peers: 1 } }),
            { status: 200 },
          ),
      },
      async () => {
        const res = await handleRequest(
          rpcReq("system_health"),
          env as unknown as Env,
          {},
        );
        assert.equal(res.status, 200);
      },
    );
  });

  test("cache miss with a non-200 upstream returns the status + miss header", async () => {
    const cache = {
      async match() {
        return undefined;
      },
      async put() {},
    };
    await withGlobals(
      {
        cache,
        fetchImpl: async () =>
          new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: 1 } }), {
            status: 400,
          }),
      },
      async () => {
        // chain_getBlockHash with a numeric arg is cacheable, so cacheKey is set;
        // an upstream 400 is fatal and short-circuits at the status!==200 branch.
        const res = await handleRequest(
          rpcReq("chain_getBlockHash", [5]),
          rpcEnv() as unknown as Env,
          {},
        );
        assert.equal(res.status, 400);
        assert.equal(res.headers.get("x-metagraph-rpc-cache"), "miss");
      },
    );
  });

  test("malformed cached entry is treated as a miss and re-fetched", async () => {
    const store = new Map();
    const cache = {
      async match(r: Row) {
        const hit = store.get(r.url);
        return hit ? hit.clone() : undefined;
      },
      async put(r: Row, resp: Response) {
        store.set(r.url, resp);
      },
    };
    let fetchCount = 0;
    await withGlobals(
      {
        cache,
        fetchImpl: async () => {
          fetchCount += 1;
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0xabc" }),
            { status: 200 },
          );
        },
      },
      async () => {
        // Seed a garbage cache entry by intercepting the first match() call so
        // the malformed-hit branch (JSON.parse throw → treated as a miss) runs.
        let firstMatch = true;
        cache.match = async () => {
          if (firstMatch) {
            firstMatch = false;
            return new Response("not json at all");
          }
          return undefined;
        };
        const waits: Promise<unknown>[] = [];
        const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p) };
        const res = await handleRequest(
          rpcReq("chain_getBlockHash", [9]),
          rpcEnv() as unknown as Env,
          ctx,
        );
        await Promise.all(waits);
        assert.equal(res.status, 200);
        // Malformed hit was discarded → upstream fetched.
        assert.equal(fetchCount, 1);
        assert.equal(res.headers.get("x-metagraph-rpc-cache"), "miss");
      },
    );
  });
});

// --- proxyWithFailover tee() inspection branch -------------------------------
describe("proxyWithFailover tee inspection", () => {
  const SAFE_A = "https://bittensor-finney.api.onfinality.io/public";
  const SAFE_B = "https://bittensor-public.nodies.app/rpc";
  const ep = (id: string, url: string) => ({
    id,
    url,
    provider: "fixture",
    pool_eligible: true,
    score: 100,
    status: "ok",
  });

  test("a 2xx upstream whose body is a node-internal error fails over via tee()", async () => {
    // A streaming body that yields a transient JSON-RPC error; because it has a
    // real .body.tee(), the inspect-and-classify tee branch runs and classifies
    // it transient (-32603) → fail over to the next endpoint.
    const healthMap = new Map();
    let calls = 0;
    const fetchFn = async (url: string) => {
      calls += 1;
      if (url === SAFE_A) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32603, message: "internal" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: "ok" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const res = await proxyWithFailover([ep("a", SAFE_A), ep("b", SAFE_B)], {
      bodyText: "{}",
      poolId: "finney-rpc",
      fetchFn: fetchFn as unknown as typeof fetch,
      healthMap,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-metagraph-rpc-endpoint-id"), "b");
    assert.equal(calls, 2);
    const failedEndpoint = healthMap.get("a");
    assert.ok(failedEndpoint);
    assert.equal(failedEndpoint.fails, 1);
  });

  test("a successful 2xx upstream with a real tee()-able body streams through", async () => {
    const fetchFn = async () =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { peers: 3 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const res = await proxyWithFailover([ep("a", SAFE_A)], {
      bodyText: "{}",
      poolId: "finney-rpc",
      fetchFn,
      healthMap: new Map(),
    });
    assert.equal(res.status, 200);
    const body: unknown = await res.json();
    assertJsonObject(body);
    assertJsonObject(body.result);
    assert.equal(body.result.peers, 3);
  });
});

// --- R2 timeout → static fallback --------------------------------------------
describe("R2 timeout and static fallback", () => {
  test("falls back to static assets when R2 times out and fallback is enabled", async () => {
    let assetHit = false;
    const env = {
      METAGRAPH_ALLOW_R2_STATIC_FALLBACK: "true",
      METAGRAPH_R2_TIMEOUT_MS: "10",
      METAGRAPH_DISABLE_REQUEST_LOGS: "true",
      ASSETS: {
        async fetch(request: Request) {
          const url = new URL(request.url);
          if (url.pathname === "/metagraph/rpc-endpoints.json") {
            assetHit = true;
            return Response.json({
              schema_version: 1,
              endpoints: [],
            });
          }
          return new Response("nope", { status: 404 });
        },
      },
      METAGRAPH_ARCHIVE: {
        async get() {
          // Never resolve → triggers the withTimeout race rejection.
          return new Promise(() => {});
        },
      },
    };
    const res = await handleRequest(
      req("/api/v1/rpc/endpoints"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(assetHit, true);
    assert.equal(res.headers.get("x-metagraph-cache-profile") !== null, true);
  });

  test("returns 504 r2_timeout when fallback is disabled", async () => {
    const env = {
      METAGRAPH_R2_TIMEOUT_MS: "10",
      ASSETS: {
        async fetch() {
          return new Response("nope", { status: 404 });
        },
      },
      METAGRAPH_ARCHIVE: {
        async get() {
          return new Promise(() => {});
        },
      },
    };
    const res = await handleRequest(
      req("/api/v1/rpc/endpoints"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 504);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "r2_timeout");
  });
});

// --- handleHealthTrends store throw ------------------------------------------
describe("health trends store error handling", () => {
  /** A store bound AND reachable, whose every read throws.
   *
   * BOTH HALVES MATTER. `health_db` is HYPERDRIVE's connection string now, and
   * observationsReadDb additionally needs a ctx with a real `waitUntil` to park
   * the connection teardown on -- without one it answers `undefined`, `storeAll`
   * reads that as zero rows, and the route returns the same empty payload for
   * a reason that has nothing to do with the failure under test. */
  function throwingStore() {
    pg.control.db = null;
    pg.control.rows = null;
    pg.control.answers = [];
    pg.control.failNext = null;
    // Re-armed per query: failNext is consumed by the query it fails, and
    // these routes issue one read per window.
    pg.control.onQuery = () => {
      pg.control.failNext = new Error("store down");
    };
    return {
      env: createLocalArtifactEnv(pgMockEnv()) as unknown as Env,
      ctx: {
        waitUntil: (promise: Promise<unknown>) => void promise,
      } as unknown as ExecutionContext,
    };
  }

  test("returns a schema-stable empty payload when the store throws", async () => {
    const { env, ctx } = throwingStore();
    const res = await handleRequest(
      req("/api/v1/subnets/0/health/trends"),
      env,
      ctx,
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(HealthTrendsArtifactSchema),
    );
    assert.equal(body.data.netuid, 0);
    assert.equal(body.data.windows["7d"].uptime_ratio, null);
  });

  // The "[storeAll] dark-serve contract (#2076)" regression test that used to live
  // here drove a D1-throwing scenario through handleHealthTrends and asserted
  // the swallowed error was logged via storeAll's own "[storeAll]" prefix. D1 is now
  // fully eliminated from this route (workers/request-handlers/analytics.ts's
  // handleHealthTrends goes tryDataApiTier -> loadSubnetHealthTrends with no
  // rows on any miss, never a live store read), so storeAll is never reached from
  // this route anymore -- the assertion tested dead wiring. storeAll itself
  // (still present, unchanged, and still exercised via other D1-mock tests in
  // this describe block) is not exported from workers/request-handlers/
  // analytics.ts, so there is no direct-unit-test alternative to keep; the
  // test was deleted rather than converted.

  test("bulk route returns a schema-stable empty payload when the store throws", async () => {
    const { env, ctx } = throwingStore();
    const res = await handleRequest(req("/api/v1/health/trends"), env, ctx);
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(BulkHealthTrendsArtifactSchema),
    );
    assert.equal(body.data.windows["7d"].subnet_count, 0);
    assert.deepEqual(body.data.windows["7d"].subnets, []);
  });

  test("bulk route accepts its three narrowing params and rejects others", async () => {
    // #9989: this route took NO query parameters and rejected every one, which
    // is why the tool mirroring it had no way to ask for less than ~487 KB.
    const env = createLocalArtifactEnv({});
    const ok = await handleRequest(
      req("/api/v1/health/trends?window=7d&limit=2&offset=1"),
      env as unknown as Env,
      {},
    );
    assert.equal(ok.status, 200);
    const body = await parseJsonBody(
      ok,
      successEnvelopeSchema(BulkHealthTrendsArtifactSchema),
    );
    assert.deepEqual(
      Object.keys(body.data.windows),
      ["7d"],
      "window must select one window, not merely filter the rows inside both",
    );

    for (const [query, parameter] of [
      ["?window=90d", "window"],
      ["?limit=0", "limit"],
      ["?offset=-1", "offset"],
      ["?sort=name", "sort"],
    ] as [string, string][]) {
      const res = await handleRequest(
        req(`/api/v1/health/trends${query}`),
        env as unknown as Env,
        {},
      );
      assert.equal(res.status, 400, query);
      const err = await parseJsonBody(res, ErrorEnvelopeSchema);
      assert.equal(err.error.code, "invalid_query", query);
      const details = "details" in err.error ? err.error.details : undefined;
      if (details !== undefined && details !== null) assertJsonObject(details);
      assert.equal(details?.parameter ?? parameter, parameter, query);
    }
  });

  // "bulk route treats a D1 response without results as empty" was DELETED
  // here. Its subject was D1's `{ results }` envelope arriving without the
  // key; on Postgres the store client answers rows the handler envelopes itself from
  // `res.rows ?? []`, so the shape it guarded against cannot occur and the
  // test could only have been restated as "an empty read is an empty payload"
  // -- which the two cases above already cover.
});

// --- readAsset with no ASSETS binding ----------------------------------------
describe("readAsset missing binding", () => {
  test("dual-tier read falls back to R2 when ASSETS is unbound", async () => {
    // subnets.json is dual-tier: readAsset returns asset_binding_missing (404),
    // then readR2 serves it.
    const env = {
      METAGRAPH_R2_LATEST_PREFIX: "latest/",
      METAGRAPH_ARCHIVE: createLocalArtifactEnv().METAGRAPH_ARCHIVE,
    };
    const res = await handleRequest(
      req("/api/v1/subnets"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-metagraph-cache-profile") !== null, true);
  });
});

// --- weightedPickEndpoint fallthrough ----------------------------------------
describe("weightedPickEndpoint", () => {
  test("returns the last endpoint when the cursor never goes negative", () => {
    // randomFn returns ~1 so cursor = total; subtracting each weight never goes
    // below zero until the loop ends → fallthrough returns the last endpoint.
    const endpoints = [
      { id: "a", score: 1 },
      { id: "b", score: 1 },
    ] as unknown as RpcEndpoint[];
    const picked = weightedPickEndpoint(endpoints, () => 0.999999999);
    assert.equal(picked.id, "b");
  });

  test("returns the final endpoint when randomFn lands exactly on the total (cursor never < 0)", () => {
    // randomFn() === 1 → cursor = total; subtracting each weight leaves cursor at
    // exactly 0 after the last endpoint, never < 0, so the loop never returns and
    // the post-loop fallthrough (return endpoints[len-1]) is taken.
    const endpoints = [
      { id: "a", score: 1 },
      { id: "b", score: 1 },
      { id: "c", score: 1 },
    ] as unknown as RpcEndpoint[];
    const picked = weightedPickEndpoint(endpoints, () => 1);
    assert.equal(picked.id, "c");
  });

  test("single-endpoint shortcut", () => {
    assert.equal(
      weightedPickEndpoint([{ id: "solo" }] as unknown as RpcEndpoint[]).id,
      "solo",
    );
  });
});

// --- scheduled handler --------------------------------------------------------
describe("handleScheduled", () => {
  test("the hourly prune cron prunes the time-series", async () => {
    // No D1 binding → pruneHealthHistory is a no-op but the branch is taken.
    const result = await handleScheduled(
      { cron: "0 * * * *" } as unknown as ScheduledController,
      {} as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.ok(result === undefined || typeof result === "object");
  });

  test("an undeclared cron is DECLINED, and does not run the health prober", async () => {
    // INVERTED BY #10815, and the old name said the bug out loud: "any other
    // cron runs the health prober". It did -- dispatchScheduled ran the prober
    // as its unconditional fall-through, so a typo'd or retired expression
    // wrote surface_checks, surface_status, surface_uptime_daily,
    // subnet_snapshots and lane_health on whatever cadence it happened to have.
    const result = (await handleScheduled(
      // Declared nowhere (*/2 became the live economics refresh's, #13609).
      { cron: "7 7 7 7 *" } as unknown as ScheduledController,
      {} as unknown as Env,
      { waitUntil() {} } as unknown as ExecutionContext,
    )) as Record<string, unknown>;
    assert.equal(result.skipped, true);
    assert.equal(result.reason, "unknown cron");
  });

  test("the health prober's own cron still reaches it", async () => {
    // The other half: declining unknowns must not decline the real one.
    const result = await handleScheduled(
      {
        cron: workerConfig.HEALTH_PROBER_CRON,
      } as unknown as ScheduledController,
      {} as unknown as Env,
      { waitUntil() {} } as unknown as ExecutionContext,
    );
    assert.ok(result === undefined || typeof result === "object");
  });

  test("the default export wires fetch + scheduled", async () => {
    const res = await workerDefault.fetch(
      req("/api/v1/subnets"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    await workerDefault.scheduled(
      { cron: "0 * * * *" } as unknown as ScheduledController,
      {} as unknown as Env,
      {} as unknown as ExecutionContext,
    );
  });
});

// --- handleScheduled ACCOUNT_EVENTS_ROLLUP_CRON (#4832, moved off GitHub
// Actions -- formerly rollup-account-events-daily.yml, retired) -------------
describe("handleScheduled EMISSION_DRIFT_CHECK_CRON", () => {
  test("returns the clean summary on a healthy tick against the fixture chain", async () => {
    const { fixtureFetch } = await import("./helpers/emission-fixture-rpc.ts");
    const fixture = (
      await import("./fixtures/emission-pipeline.json", {
        with: { type: "json" },
      })
    ).default;
    const realFetch = globalThis.fetch;
    globalThis.fetch = fixtureFetch().impl;
    try {
      const result = (await handleScheduled(
        {
          cron: workerConfig.EMISSION_DRIFT_CHECK_CRON,
        } as unknown as ScheduledController,
        { EMISSION_DRIFT_RPC_URL: "https://rpc.test" } as unknown as Env,
        {} as unknown as ExecutionContext,
      )) as Row;
      assert.equal(result.ok, true);
      assert.equal(result.block_number, fixture.block_number);
      assert.equal(result.identities_failed, 0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a divergence throws, so the scheduled-run scaffolding records it", async () => {
    // Valid unset storage is a real divergence shape (observed emission sums
    // to zero); the throw is the whole signal.
    const { fixtureFetch } = await import("./helpers/emission-fixture-rpc.ts");
    const realFetch = globalThis.fetch;
    globalThis.fetch = fixtureFetch((m) =>
      m === "state_queryStorageAt" ? [{ changes: [] }] : undefined,
    ).impl;
    try {
      await assert.rejects(
        () =>
          handleScheduled(
            {
              cron: workerConfig.EMISSION_DRIFT_CHECK_CRON,
            } as unknown as ScheduledController,
            {} as unknown as Env,
            {} as unknown as ExecutionContext,
          ),
        /emission drift/,
      );
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// The live-economics refresh (formerly refresh-economics.yml's 3-hourly
// schedule -- the last Actions data lane). Dispatch keys on the LITERAL cron
// string, so this asserts the string routes to that lane and not to the
// health prober every other unmatched cron falls through to.
describe("handleScheduled LIVE_ECONOMICS_REFRESH_CRON", () => {
  test("routes to the refresh, which declines rather than writing a degraded blob", async () => {
    const result = await handleScheduled(
      {
        cron: workerConfig.LIVE_ECONOMICS_REFRESH_CRON,
      } as unknown as ScheduledController,
      {} as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    // Reaching the module at all is the routing proof: an unmatched string
    // would have run the health prober and returned its probe summary.
    assert.deepEqual(result, { ok: false, reason: "kv_binding_missing" });
  });

  test("its cron string is unique across every trigger in workers/config.ts", () => {
    const crons = Object.entries(workerConfig)
      .filter(([name]) => name.endsWith("_CRON"))
      .map(([, value]) => value);
    assert.equal(
      crons.filter((cron) => cron === workerConfig.LIVE_ECONOMICS_REFRESH_CRON)
        .length,
      1,
    );
  });
});

describe("handleScheduled EMISSION_GATE_SAMPLE_CRON", () => {
  test("skips (does not throw) when EMISSION_GATE_SYNC_SECRET is not configured", async () => {
    const result = await handleScheduled(
      {
        cron: workerConfig.EMISSION_GATE_SAMPLE_CRON,
      } as unknown as ScheduledController,
      {} as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.deepEqual(result, {
      ok: false,
      skipped: true,
      reason: "EMISSION_GATE_SYNC_SECRET not configured",
    });
  });

  test("samples the chain and persists through the real sync handler", async () => {
    // End to end minus the network: a stubbed RPC chain on globalThis.fetch,
    // the REAL sync handler, and a REAL sqlite loaded with the emission-gate
    // migration -- the same wiring production runs, one tick.
    const { PGlite } = await import("@electric-sql/pglite");
    const fs = await import("node:fs");
    const db = new PGlite();
    // BOTH migrations: the lane appends to emission_gate_param_history (0003)
    // and reads emission_flow_watch (0005). The retired SQLite fixture carried
    // the pair in one file; on the real DDL they live apart, and omitting the
    // second one fails the write rather than the read -- the lane declines the
    // whole tick.
    for (const f of [
      "tests/fixtures/neon-schema/0003_append_only_histories.sql",
      "tests/fixtures/neon-schema/0005_remaining_d1_tables.sql",
    ])
      await db.exec(fs.readFileSync(f, "utf8"));
    // REAL POSTGRES, on the real Neon DDL, standing behind the pg double
    // (#10328).
    //
    // This is the case that most needed it. The SQLite fixture this replaced
    // carried CHECK constraints written against 0/1, while the gate lane has
    // written REAL BOOLEANS since #10112 -- node:sqlite takes no boolean at
    // all, so the double had to map the binds before the fixture would accept
    // them. The suite was therefore asserting that a translated write
    // satisfied a constraint production does not have.
    pg.control.postgres = async (text, values) =>
      (await db.query(text, values as never[])).rows;
    pg.control.rows = null;
    pg.control.answers = [];
    pg.control.failNext = null;
    pg.control.onQuery = null;
    const realFetch = globalThis.fetch;
    let unavailable = true;
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as {
        method: string;
        params: unknown[];
      };
      let result: unknown = null;
      if (body.method === "chain_getFinalizedHead")
        result = "0x" + "ab".repeat(32);
      else if (body.method === "chain_getHeader")
        result = { number: "0x85a1c8" };
      else if (body.method === "state_getKeysPaged") result = [];
      else if (body.method === "state_queryStorageAt" && !unavailable)
        result = [
          { changes: (body.params[0] as string[]).map((key) => [key, null]) },
        ];
      return {
        ok: true,
        json: async () => ({ result }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    try {
      await assert.rejects(
        () =>
          handleScheduled(
            {
              cron: workerConfig.EMISSION_GATE_SAMPLE_CRON,
            } as unknown as ScheduledController,
            {
              EMISSION_GATE_SYNC_SECRET: "cron-test-secret",
              ...pgMockEnv(),
            } as unknown as Env,
            {} as unknown as ExecutionContext,
          ),
        /state_queryStorageAt: pinned block unavailable/,
      );
      assert.equal(
        (
          await db.query<{ n: number }>(
            "SELECT count(*) AS n FROM emission_gate_param_history",
          )
        ).rows[0]?.n,
        0,
        "an unavailable sample must not write history through the real handler",
      );
      unavailable = false;
      const result = (await handleScheduled(
        {
          cron: workerConfig.EMISSION_GATE_SAMPLE_CRON,
        } as unknown as ScheduledController,
        {
          EMISSION_GATE_SYNC_SECRET: "cron-test-secret",
          ...pgMockEnv(),
        } as unknown as Env,
        {} as unknown as ExecutionContext,
      )) as Row;
      assert.equal(result.ok, true, JSON.stringify(result));
      const body = result.body as Row;
      assert.equal(body.block_number, 0x85a1c8);
      // First observation writes one history row PER gate parameter (bar,
      // quantile, exponent, halvings) -- proof the differs ran against the
      // real store, not merely that the handler returned 200.
      const rows = (
        await db.query<{ n: number }>(
          "SELECT count(*) AS n FROM emission_gate_param_history",
        )
      ).rows[0]!;
      assert.equal(Number(rows.n), 4);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// --- handleScheduled PROJECTION_LANES_CRON (#9146, scheduled projections) ---
describe("handleScheduled PROJECTION_LANES_CRON", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // The blocks-summary lane DECLINES on an empty read (it refuses to overwrite
  // a good card with a zeroed one), so a globally-empty stub would make it the
  // one lane that never writes and would flip the whole tick to ok:false. Give
  // its query real rows; every other lane still reads empty.
  const BLOCKS_ROW = {
    block_number: 8_760_000,
    author: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
    extrinsic_count: 3,
    event_count: 11,
    spec_version: 440,
    observed_at: 1_785_700_000_000,
  };
  // Match blocks-summary's read specifically, NOT every chain.blocks query --
  // chain-activity reads that table too and declines when handed rows it
  // cannot bucket by day. The author/count column list is unique to this lane.
  const isBlocksLaneQuery = (sql: string) =>
    sql.includes("author, extrinsic_count");

  // chain-deregistrations is the one lane reading RAW registration rows, and
  // it declines on an empty pull by design (30 days with no registration
  // anywhere is a failed read, not a quiet month) -- so it needs a row.
  const isDeregistrationLaneQuery = (sql: string) =>
    sql.includes("uid, hotkey, block_number, event_index");
  const REGISTRATION_ROW = {
    netuid: 5,
    uid: 216,
    hotkey: "5A",
    block_number: 10,
    event_index: 1,
    observed_at: Date.now(),
  };
  const ACTIVITY_DAY = Math.floor(Date.now() / 86_400_000);
  const activityDays = (values: Record<string, unknown>) => [
    { day_index: ACTIVITY_DAY, ...values },
    { day_index: ACTIVITY_DAY - 1, ...values },
  ];
  const laneRows = (sql: string) => {
    if (isBlocksLaneQuery(sql)) return [BLOCKS_ROW];
    if (isDeregistrationLaneQuery(sql)) return [REGISTRATION_ROW];
    if (sql.includes("AS extrinsic_count"))
      return activityDays({ extrinsic_count: 1, successful_extrinsics: 1 });
    if (sql.includes("AS unique_signers"))
      return activityDays({ unique_signers: 1 });
    if (sql.includes("AS block_count"))
      return activityDays({ block_count: 1, event_count: 1 });
    if (
      sql.includes("AS newest_observed") &&
      /FROM chain(?:_testnet)?\.blocks/.test(sql)
    ) {
      return [{ newest_observed: Date.now() - 1_000 }];
    }
    // The identity rollup's two ungrouped legs (#11418). Both always return
    // exactly one row from a real engine, so an empty result there is a
    // DECLINE by design -- feeding them is what makes chain-weight-setters
    // exercise its store path here rather than its failure path.
    if (sql.startsWith("SELECT netuid, sum(n) AS weight_sets")) return [];
    if (sql.includes("ORDER BY weight_sets DESC")) {
      // The identity rollup's GROUPED leg, matched on its ORDER BY rather than
      // its GROUP BY: the DISTINCT leg wraps the same `GROUP BY netuid, uid`
      // in a subquery, so the looser matcher answered that one too and the
      // lane declined on a denominator it never got.
      return [
        { netuid: 3, uid: 1, weight_sets: 30, last_set: Date.now() - 1000 },
      ];
    }
    if (sql.includes("AS newest_observed")) {
      return [{ weight_sets: 0, newest_observed: null }];
    }
    // One pair, matching the grouped leg: the setters lane stores a window
    // only when its rows are the whole population.
    if (sql.includes("AS distinct_setters")) return [{ distinct_setters: 1 }];
    return [];
  };

  function projectionTick(env: unknown) {
    return handleScheduled(
      {
        cron: workerConfig.PROJECTION_LANES_CRON,
      } as unknown as ScheduledController,
      env && typeof env === "object" && "NATIVE_HISTORY_FIXTURE" in env
        ? projectionComputeEnv(env as unknown as Env, {
            now: Date.now(),
            query: async (_env, query) => {
              const result = await fetch("https://projection-fixture.invalid", {
                method: "POST",
                body: JSON.stringify({ query }),
              });
              if (!result.ok) return null;
              const body: unknown = await result.json();
              assertJsonObject(body);
              assertJsonObject(body.result);
              assert.ok(Array.isArray(body.result.rows));
              return body.result.rows.map((row: unknown) => {
                assertJsonObject(row);
                return row;
              });
            },
          })
        : (env as Env),
      {} as unknown as ExecutionContext,
    );
  }

  test("skips quietly when R2 SQL is not configured — local/CI/self-hosters have no lakehouse", async () => {
    const result = await projectionTick({});
    assert.deepEqual(result, {
      ok: false,
      skipped: true,
      reason: "native projection producer not configured",
      lanes: {},
    });
  });

  test("recomputes and writes every registered lane's artifact on one tick", async () => {
    const puts: string[] = [];
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      const sql = String(JSON.parse(String(init?.body)).query);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: { rows: laneRows(sql) },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const result = await projectionTick({
      NATIVE_HISTORY_FIXTURE: "cfut_test",
      METAGRAPH_ARCHIVE: {
        async put(key: string) {
          puts.push(key);
        },
      },
    });
    // Derived from the registry, NOT a hand-written list. A hardcoded roster
    // is what red-lined main when #9195 registered blocks-summary: the lane
    // and the runner were both correct, and the TEST was the thing that had
    // to be edited in lockstep. Deriving means registering a lane can never
    // again break this by omission -- it can only fail if the lane genuinely
    // did not run or did not write, which is what this test is for.
    // Every lane x every network (#9412): mainnet keeps the bare lane name,
    // each other chain is suffixed, so a testnet failure is never reported
    // under the mainnet lane's name.
    const registered = PROJECTION_NETWORKS.flatMap((network) =>
      PROJECTION_LANES.map((lane) =>
        network === "mainnet" ? lane.name : `${lane.name}:${network}`,
      ),
    );
    const outcome = result as {
      ok: boolean;
      lanes: Record<string, number | null>;
    };
    assert.deepEqual(
      Object.keys(outcome.lanes).sort(),
      [...registered].sort(),
      "every registered lane must appear in the tick summary",
    );
    // A lane reporting null DECLINED (compute returned null, previous artifact
    // left in place). Name them, because "ok: false" alone sends the next
    // reader hunting through ten lanes.
    const declined = registered.filter((name) => outcome.lanes[name] === null);
    assert.deepEqual(
      declined,
      [],
      `these lanes declined instead of writing: ${declined.join(", ")}. ` +
        `If a newly registered lane declines on an empty read, give its query ` +
        `rows in the stub above -- do not weaken this assertion.`,
    );
    assert.equal(outcome.ok, true);
    assert.deepEqual(
      puts.sort(),
      PROJECTION_NETWORKS.flatMap((network) =>
        [
          ...PROJECTION_LANES.map((lane) => lane.artifactKey),
          // The one lane that fans its single computed body across THREE
          // objects, one per read scope (src/chain-deregistrations-artifact.ts's
          // headers say why): the rollup, the per-hotkey index the account
          // scope reads, and the per-uid index the subnet scope reads (#9873).
          "metagraph/projections/chain-deregistrations-by-hotkey.json",
          "metagraph/projections/chain-deregistrations-by-uid.json",
        ].map((key) => projectionKey(key, network)),
      ).sort(),
      "each lane writes its own artifact key per network, plus any split it declares",
    );
  });

  test("a failed lane reports ok:false without aborting the tick or the sibling lane", async () => {
    const puts: string[] = [];
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      const sql = String(JSON.parse(String(init?.body)).query);
      if (sql.includes("'Transfer'")) {
        return { ok: false, status: 500 } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: { rows: laneRows(sql) },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const result = await projectionTick({
      NATIVE_HISTORY_FIXTURE: "cfut_test",
      METAGRAPH_ARCHIVE: {
        async put(key: string) {
          puts.push(key);
        },
      },
    });
    // Both Transfer-filtered lanes (chain-transfers, chain-transfer-pairs)
    // failed; every other lane still ran and wrote.
    const lanes = (result as { ok: boolean; lanes: Record<string, unknown> })
      .lanes;
    assert.equal((result as { ok: boolean }).ok, false);
    assert.equal(lanes["chain-transfers"], null);
    assert.equal(lanes["chain-transfer-pairs"], null);
    assert.equal(lanes["chain-stake-flow"], 0);
    assert.equal(lanes["chain-stake-moves"], 0);
    // The failed lanes wrote nothing — their previous artifacts survive.
    assert.ok(!puts.includes("metagraph/projections/chain-transfers.json"));
    assert.ok(
      !puts.includes("metagraph/projections/chain-transfer-pairs.json"),
    );
    // The Transfer filter is network-agnostic, so every projected chain's
    // copies of those two lanes fail: two per network, plus the two extra
    // objects the chain-deregistrations split writes beyond its own lane key
    // on each.
    const failedPerNetwork = 2;
    const splitExtraPerNetwork = 2;
    assert.equal(
      puts.length,
      Object.keys(lanes).length -
        failedPerNetwork * PROJECTION_NETWORKS.length +
        splitExtraPerNetwork * PROJECTION_NETWORKS.length,
    );
    assert.ok(puts.includes("metagraph/projections/chain-stake-flow.json"));
    // And mainnet's verdict is what set ok:false. Testnet is not projected at
    // all: nothing ingests it, so it has no lanes to fail.
    assert.equal("chain-transfers:testnet" in lanes, false);
  });
});

// --- Internal sync write-path HTTP dispatch -----------------------------------
//
// Regression coverage for a real gap found live (2026-07-19): data-api.ts's
// own handleAccountBalancesSync existed and was fully tested at that layer,
// but nothing in this public-facing Worker's handleRequest ever forwarded
// POST /api/v1/internal/account-balances-sync to it -- every real
// data-refresh-cron run since #6742 shipped 405'd on this exact path, so
// account_balances never received a row from any caller. Each of these
// routes is a thin `if (url.pathname === "...") return handleXProxy(...)`
// registration with no dedicated test of its own confirming handleRequest
// actually reaches it -- asserting the dispatch (not just the downstream
// handler) is what would have caught this.
//
// Scoped to ONLY the routes with a real EXTERNAL caller (a box-side
// data-refresh-cron script hitting the public domain, since it has no
// service-binding access) -- deliberately excludes the many other
// /api/v1/internal/* routes in data-api.ts (health-checks-sync,
// subnet-identity-sync, subnet-snapshot-sync, rpc-usage-sync/-prune,
// compare-health, health-status-live, latest-block-number, ...): those are
// each documented at their own definition as "own hourly cron, direct
// env.DATA_API.fetch() service-binding call... not an external GitHub
// Actions workflow" -- correctly reached only via a direct service-binding
// call from elsewhere in THIS SAME Worker's code (src/health-prober.ts,
// src/subnet-identity-history.ts, etc.), never through this public HTTP
// dispatcher. Adding a public proxy for those would be unnecessary surface,
// not a fix -- verified live (2026-07-19) that none of them have any
// caller, in this repo or metagraphed-infra, that hits the public domain.
describe("internal sync routes reach DATA_API through handleRequest", () => {
  const INTERNAL_SYNC_ROUTES = [
    "/api/v1/internal/neurons-sync",
    "/api/v1/internal/account-identity-sync",
    "/api/v1/internal/subnet-hyperparams-sync",
  ];

  for (const path of INTERNAL_SYNC_ROUTES) {
    test(`POST ${path} forwards to DATA_API (not a 405 fallthrough)`, async () => {
      let received = false;
      const env = {
        ...createLocalArtifactEnv(),
        DATA_API: {
          fetch(request: Request) {
            received = true;
            assert.equal(new URL(request.url).pathname, path);
            assert.equal(request.method, "POST");
            return Response.json({ ok: true });
          },
        },
      };
      const res = await handleRequest(
        req(path, { method: "POST", headers: { "x-test-token": "x" } }),
        env as unknown as Env,
        {},
      );
      assert.equal(received, true, `${path} never reached DATA_API`);
      assert.notEqual(
        res.status,
        405,
        `${path} fell through to the generic method-not-allowed handler`,
      );
    });
  }

  // The stake ledgers' four sync routes retired with their lanes (MET-7467):
  // their readers answer from the chain-derived state tables, so a stray
  // producer's POST must no longer reach a writer. The account-balances
  // route followed with its lane (state.balances).
  for (const path of [
    "/api/v1/internal/account-balances-sync",
    "/api/v1/internal/validator-nominator-counts-sync",
    "/api/v1/internal/nominator-positions-sync",
    "/api/v1/internal/self-stake-sync",
    "/api/v1/internal/hotkey-alpha-sync",
  ]) {
    test(`POST ${path} is retired and never reaches DATA_API`, async () => {
      let received = false;
      const env = {
        ...createLocalArtifactEnv(),
        DATA_API: {
          fetch() {
            received = true;
            return Response.json({ ok: true });
          },
        },
      };
      await handleRequest(
        req(path, { method: "POST", headers: { "x-test-token": "x" } }),
        env as unknown as Env,
        {},
      );
      assert.equal(received, false, `${path} still reaches DATA_API`);
    });
  }
});

// --- logEvent disabled --------------------------------------------------------
describe("logEvent", () => {
  test("R2 timeout with logs disabled still produces a 504 (no log spam)", async () => {
    const env = {
      METAGRAPH_DISABLE_REQUEST_LOGS: "true",
      METAGRAPH_R2_TIMEOUT_MS: "10",
      ASSETS: {
        async fetch() {
          return new Response("nope", { status: 404 });
        },
      },
      METAGRAPH_ARCHIVE: {
        async get() {
          return new Promise(() => {});
        },
      },
    };
    const res = await handleRequest(
      req("/api/v1/rpc/endpoints"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 504);
  });
});

// --- overlay edge-cache (cacheable overlay route) -----------------------------
describe("overlay edge-cache", () => {
  test("serves an overlay cache hit and honors if-none-match (304)", async () => {
    const env = {
      ...createLocalArtifactEnv(),
      METAGRAPH_CONTROL: makeKv({
        "health:meta": { last_run_at: "2026-06-15T00:00:00.000Z" },
      }),
    };
    const etag = '"overlay-test-etag"';
    const cachedBody = JSON.stringify({ ok: true, data: { endpoints: [] } });
    const cache = {
      async match() {
        return new Response(cachedBody, {
          status: 200,
          headers: { etag, "content-type": "application/json" },
        });
      },
      async put() {},
    };
    await withGlobals({ cache }, async () => {
      // (a) no if-none-match → the cached overlay response is returned as-is.
      const hit = await handleRequest(
        req("/api/v1/endpoints"),
        env as unknown as Env,
        {},
      );
      assert.equal(hit.status, 200);
      assert.equal(hit.headers.get("etag"), etag);
      // (b) matching if-none-match → 304 Not Modified.
      const notModified = await handleRequest(
        req("/api/v1/endpoints", { headers: { "if-none-match": etag } }),
        env as unknown as Env,
        {},
      );
      assert.equal(notModified.status, 304);
    });
  });
});

// --- HEAD probe on an AI route -------------------------------------------------
describe("semantic-search HEAD probe", () => {
  test("HEAD returns a headers-only 200 without running inference", async () => {
    const env = withAiCapabilities({
      ...createLocalArtifactEnv(),
      METAGRAPH_ENABLE_AI: "true",
      MODEL_STUB: { run: async () => ({}) },
      INDEX_STUB: { query: async () => ({ matches: [] }) },
    });
    const res = await handleRequest(
      req("/api/v1/search/semantic?q=x", { method: "HEAD" }),
      env as unknown as Env,
      {} as unknown as ExecutionContext,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(await res.text(), "");
  });
});

// --- Access-Control-Expose-Headers --------------------------------------------
// Cross-origin scripts can only read the Fetch safelist unless the server names
// the rest in Access-Control-Expose-Headers. Assert the canonical list rides on
// each CORS-open surface: the standard builder (list), the error path (ask), and
// the hand-rolled SSE headers. RPC and MCP are covered in their own suites.
describe("Access-Control-Expose-Headers", () => {
  const expose = (res: Response) =>
    res.headers.get("access-control-expose-headers");

  test("list endpoint exposes the canonical custom-header list", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(expose(res), EXPOSED_RESPONSE_HEADERS_VALUE);
  });

  test("the ask error path exposes the list", async () => {
    // AI is disabled locally, so this is the 503 path through the shared builder.
    const res = await handleRequest(
      req("/api/v1/ask", { method: "POST", body: "{}" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(expose(res), EXPOSED_RESPONSE_HEADERS_VALUE);
  });

  test("the SSE event surface exposes the list", async () => {
    const res = await handleRequest(
      req("/api/v1/events"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.match(requiredHeader(res, "content-type"), /text\/event-stream/);
    assert.equal(expose(res), EXPOSED_RESPONSE_HEADERS_VALUE);
  });

  // #8813: rate-limit headers added by tiered-rate-limit must be readable
  // cross-origin (named in Access-Control-Expose-Headers).
  test("exposes the four rate-limit headers added by the tiered limiter", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    const value = expose(res);
    assert.ok(value !== null);
    for (const name of [
      "x-ratelimit-reset",
      "x-ratelimit-scope",
      "x-ratelimit-tier",
      "x-api-key-block-reason",
    ]) {
      assert.match(value, new RegExp(`(?:^|, )${name}(?:,|$)`));
    }
  });

  test("still exposes the previously-named CORS-readable headers", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets"),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    const value = expose(res);
    assert.ok(value !== null);
    for (const name of [
      "retry-after",
      "x-ratelimit-limit",
      "x-ratelimit-remaining",
      "x-ratelimit-policy",
      "etag",
      "link",
      "mcp-session-id",
    ]) {
      assert.match(value, new RegExp(`(?:^|, )${name}(?:,|$)`));
    }
  });

  test("every header tieredRejectionResponse emits is CORS-exposed", () => {
    const policy = {
      envVar: "TEST_LIMITER",
      limit: 60,
      windowSeconds: 60,
    };
    const blocked = tieredRejectionResponse(
      {
        allowed: false,
        policy,
        tier: "free",
        accountId: "1",
        accountKind: "rpc" as const,
        block: {
          blocked: true,
          reasonCode: "abuse_manual",
          message: "Blocked.",
        },
      },
      { code: "rate_limited", message: "x" },
    )!;
    const perMinute = tieredRejectionResponse(
      {
        allowed: false,
        policy,
        tier: "paid",
        accountId: "1",
        accountKind: "rpc" as const,
      },
      { code: "rate_limited", message: "Too many requests." },
    )!;
    const daily = tieredRejectionResponse(
      {
        allowed: false,
        policy,
        tier: "free",
        accountId: "1",
        accountKind: "rpc" as const,
        quota: {
          allowed: false,
          used: 1000,
          limit: 1000,
          remaining: 0,
          resetAt: "2026-08-01T00:00:00.000Z",
        },
      },
      { code: "rate_limited", message: "Daily quota exhausted." },
    )!;

    const exposed = new Set(
      EXPOSED_RESPONSE_HEADERS_VALUE.split(",").map((s) => s.trim()),
    );
    for (const rejection of [blocked, perMinute, daily]) {
      for (const header of Object.keys(rejection.headers)) {
        assert.ok(
          exposed.has(header.toLowerCase()),
          `rejection header ${header} missing from Access-Control-Expose-Headers`,
        );
      }
    }
  });
});

// --- inverse contract coverage ------------------------------------------------
// The FORWARD direction (every contract route is reachable + serves a 200) is
// covered by validate-api.ts + smoke-route-substitution. This is the INVERSE: a
// /api/v1 path dispatched by workers/api.ts that has NO matching API_ROUTES entry
// in contracts.ts is invisible to OpenAPI/types/SDK. That gap let the chain-events
// routes ship dispatched-but-uncontracted; this guard fails CI on any new one.
//
// Two complementary checks: (A) every literal `=== "/api/v1/…"` dispatch in the
// source either resolves to a contract route or is on the explicit non-contract
// allowlist; (B) every config `*_PATH_PATTERN` anchoring /api/v1 backs at least one
// contract route. A representative path for each contract route is built by
// substituting the path placeholders with the same sample ids the live smoke uses.
describe("inverse contract coverage (dispatched ⊆ contracted)", () => {
  const apiSource = readFileSync(
    fileURLToPath(new URL("../workers/api.ts", import.meta.url)),
    "utf8",
  );

  // Paths workers/api.ts dispatches that are intentionally NOT contract routes:
  // POST/internal/special-protocol surfaces (no GET artifact envelope), the
  // network-prefix rewrite, and the SSE/icon/feeds operational endpoints. Each is
  // listed with the reason it is excluded from the OpenAPI contract.
  const NON_CONTRACT_PATHS = new Set([
    "/api/v1/ask", // grounded-RAG POST, degrades to 503; not a GET artifact
    "/api/v1/auth/wallet/challenge", // ADR 0021 wallet login: stateful POST action (KV nonce), no backing artifact
    "/api/v1/auth/wallet/verify", // ADR 0021 wallet login: stateful POST action (Postgres upsert + session mint), no backing artifact
    "/api/v1/watch/challenges", // #8374 wallet-verified watch-token issuance: stateful POST action (KV nonce), no backing artifact
    "/api/v1/watch/tokens", // #8374 wallet-verified watch-token issuance: stateful POST action (stateless token mint), no backing artifact
    "/api/v1/chain/stream", // realtime firehose (#4982): SSE or WS, not a JSON artifact (OpenAPI-documented as its own non-envelope path since #11045, still not an API_ROUTES entry)
    "/api/v1/events", // SSE change feed (text/event-stream)
    "/api/v1/feeds/", // SSE/webhook feed prefix
    "/api/v1/graphql", // GraphQL POST layer over the same artifacts
    "/api/v1/icon", // image proxy (binary), not a JSON artifact
    "/api/v1/search/semantic", // AI-gated semantic search, mainnet-only special
    "/api/v1/testnet/subnets", // network-prefix rewrite, not its own route
  ]);
  const NON_CONTRACT_PREFIXES = [
    "/api/v1/internal/", // secret-gated ingest write paths
    "/api/v1/webhooks/", // subscription management (POST/DELETE/GET)
  ];

  function buildSamplePath(routePath: string) {
    return (
      routePath
        .replace("{netuid}", "7")
        .replace("{slug}", "allways")
        .replace("{date}", "2026-06-24")
        .replace("{uid}", "0")
        // A crowdloan id is a u32 (#8696) — numeric, same as {uid}.
        .replace("{crowdloan_id}", "0")
        .replace("{hash}", `0x${"0".repeat(64)}`)
        .replace("{ref}", "0")
        .replace("{ss58}", "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM")
        .replace("{hotkey}", "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM")
        .replace("{tag}", "inference")
    );
  }

  // One concrete sample pathname per contract route (placeholders substituted).
  const contractSamplePaths = API_ROUTES.map((route) =>
    buildSamplePath(route.path),
  );

  function pathIsContracted(pathname: string) {
    return API_ROUTES.some((route) =>
      compileRoutePattern(route.path).test(pathname),
    );
  }

  // (A) Extract every literal `=== "/api/v1/…"` equality dispatch from the source.
  const literalDispatchPaths = [
    ...apiSource.matchAll(/===\s*"(\/api\/v1\/[^"]*)"/g),
  ].map((match) => match[1]);

  test("source has literal /api/v1 dispatches to assert over", () => {
    // Guard the regex itself: if the dispatch style changes and this finds nothing,
    // the per-path assertions below would vacuously pass.
    assert.ok(
      literalDispatchPaths.length >= 5,
      `expected several literal /api/v1 dispatches, found ${literalDispatchPaths.length}`,
    );
  });

  for (const dispatched of [...new Set(literalDispatchPaths)]) {
    test(`dispatched literal ${dispatched} is contracted or allowlisted`, () => {
      if (
        NON_CONTRACT_PATHS.has(dispatched) ||
        NON_CONTRACT_PREFIXES.some((prefix) => dispatched.startsWith(prefix))
      ) {
        return;
      }
      assert.ok(
        pathIsContracted(dispatched),
        `workers/api.ts dispatches ${dispatched} but no API_ROUTES entry in src/contracts.ts matches it — add a route() so it is visible to OpenAPI/types/SDK (or add it to NON_CONTRACT_PATHS with a reason if it is intentionally uncontracted).`,
      );
    });
  }

  // (B) Every config path-pattern that anchors /api/v1 must back a contract route.
  const apiPathPatterns = Object.entries(workerConfig).filter(
    ([name, value]) =>
      name.endsWith("_PATH_PATTERN") &&
      value instanceof RegExp &&
      value.source.includes("\\/api\\/v1\\/"),
  );

  test("config exposes /api/v1 path patterns to assert over", () => {
    assert.ok(
      apiPathPatterns.length >= 10,
      `expected the block-explorer/analytics path patterns, found ${apiPathPatterns.length}`,
    );
  });

  for (const [name, pattern] of apiPathPatterns) {
    test(`config ${name} backs a contract route`, () => {
      assert.ok(
        contractSamplePaths.some((sample) => (pattern as RegExp).test(sample)),
        `workers/config.ts ${name} dispatches a /api/v1 path that no API_ROUTES entry covers — add the matching route() in src/contracts.ts.`,
      );
    });
  }
});

// The read-only method gate answers 405 ("this resource exists, but not with that
// method") only for paths that exist. It used to answer 405 for everything, which sent
// an MCP client hunting for a method that would work on a route that was never there.
//
// The distinction is resolved by asking the ROUTER — a list of "paths that exist"
// maintained beside the dispatch would be a second copy of the routing table, and two
// copies of one route disagreeing by a single character is the bug that started this.
describe("non-GET methods: 405 for a real route, 404 for a path that is not one", () => {
  const post = (path: string) =>
    handleRequest(
      req(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );

  test("a read route that exists answers 405 and says what it takes", async () => {
    // Deliberately spans all three kinds of surface: a declarative API route, a
    // Worker-generated singleton in no route table, and the api index itself. A
    // hand-kept registry would have had to know about each; the router already does.
    for (const path of [
      "/api/v1/subnets",
      "/api/v1/freshness",
      "/api/v1",
      "/health",
      "/og.png",
      "/.well-known/api-catalog",
    ]) {
      const res = await post(path);
      assert.equal(res.status, 405, path);
      assert.equal(res.headers.get("allow"), "GET, HEAD, OPTIONS", path);
    }
  });

  test("a path that is not a route at all answers 404", async () => {
    for (const path of [
      "/mcp/sse",
      "/mcpx",
      "/api/v1/nope",
      "/nope",
      "/api/v1/subnets/9999999/nope",
    ]) {
      const res = await post(path);
      assert.equal(res.status, 404, path);
      assert.equal(
        res.headers.get("allow"),
        null,
        `${path}: allow names what a resource accepts, and this one does not exist`,
      );
      const body = await parseJsonBody(res, ErrorEnvelopeSchema);
      assert.equal(body.error.code, "not_found", path);
    }
  });

  test("the existence probe is not counted as a call", async () => {
    // The probe re-enters the router; if it charged usage, every bot POST to a
    // nonexistent path would bill twice and pollute the rollup.
    const recorded: unknown[] = [];
    const env = {
      ...(createLocalArtifactEnv() as unknown as Record<string, unknown>),
      METAGRAPH_USAGE: {
        writeDataPoint: (point: unknown) => recorded.push(point),
      },
    } as unknown as Env;
    await handleRequest(
      req("/api/v1/nope", { method: "POST", body: "{}" }),
      env,
      {},
    );
    assert.ok(
      recorded.length <= 1,
      `one request must not produce ${recorded.length} usage rows`,
    );
  });

  test("OPTIONS still preflights rather than falling into the gate", async () => {
    const res = await handleRequest(
      req("/api/v1/subnets", { method: "OPTIONS" }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get("access-control-allow-methods"),
      "GET, HEAD, OPTIONS",
    );
  });

  test("a write route is unaffected — it returns before the gate", async () => {
    // /api/v1/graphql takes POST; reaching the gate at all would break it.
    const res = await handleRequest(
      req("/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "{ __typename }" }),
      }),
      createLocalArtifactEnv() as unknown as Env,
      {},
    );
    assert.notEqual(res.status, 405);
    assert.notEqual(res.status, 404);
  });
});
