import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API_ROUTES } from "../src/contracts.ts";
import { CATALOG_MATCHED_ROWS_MAX } from "../src/route-limits.ts";
import { MAX_LIMIT } from "../workers/request-params.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { HISTORY_READ_TIMEOUT_MS } from "../src/history-readers.ts";
import { X402_VERSION, x402RequiresPayment } from "../src/x402.ts";
import { assertLiveApiStatus } from "./live-smoke-status.ts";
import { listCatalogTools } from "./mcp-catalog.ts";
import {
  CONVERGING_LIVE_ROUTES,
  DECLARED_LIVE_DEGRADATIONS,
} from "./lib/declared-live-degradations.ts";

// Live production response bodies (API envelopes, MCP JSON-RPC results) --
// every field below is read for assertion/reporting only, and an unexpected
// shape is exactly what these assertions exist to catch. Typing each hop
// through `unknown` would force a cast at every `?.` for no real safety gain
// over the assertions themselves. Mirrors the readJson/readArtifactJson
// precedent in lib.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const DEFAULT_BASE_URL = "https://api.metagraph.sh";
const baseUrl = normalizeBaseUrl(
  process.env.METAGRAPH_LIVE_BASE_URL || DEFAULT_BASE_URL,
);
/**
 * The client must outlast the SERVER's own query ceiling, or it measures its own
 * impatience (#11131).
 *
 * This was a flat 15000 -- byte for byte `HISTORY_READ_TIMEOUT_MS` in src/history-readers.ts.
 * So a request that hit the lakehouse ceiling could never be seen answering:
 * the server needs its full 15s plus response overhead to produce the degraded
 * card, and the client aborted at exactly 15s. Every such request was recorded
 * as "The operation was aborted due to timeout", and 4 of the last 11 completed
 * production publishes failed that way -- on routes the repo has ALREADY
 * declared slow in check-operation-latency's DECLARED list.
 *
 * Derived from the server constant rather than restated, so the two cannot
 * drift apart again, with 2x headroom for the response itself. This does not
 * weaken the gate: a route that answers, or that correctly declares
 * `x-metagraph-degraded` within its own budget, still passes; one that is
 * genuinely broken still fails. It only stops the client from calling a
 * server-side deadline its own failure.
 */
export const timeoutMs = Number(
  process.env.METAGRAPH_LIVE_SMOKE_TIMEOUT_MS || HISTORY_READ_TIMEOUT_MS * 2,
);

/**
 * An abort, however the runtime words it.
 *
 * `AbortSignal.timeout` raises a TimeoutError whose message is "The operation
 * was aborted due to timeout" on Node 22, and undici has said "This operation
 * was aborted" in the past. Matching the shape rather than one string keeps
 * this from silently classifying every failure as a wrong answer after a
 * runtime bump.
 */
export function isTimeout(message: string): boolean {
  return /abort|timeout/i.test(message);
}

async function runLiveSmoke(): Promise<void> {
  const healthDate = await discoverHealthHistoryDate();
  const fixtureSurfaceId =
    process.env.METAGRAPH_LIVE_FIXTURE_SURFACE_ID ||
    (await discoverFixtureSurfaceId());
  const evmTransactionHash = await discoverEvmTransactionHash();
  const apiChecks = [
    ...liveSmokeApiRoutes(fixtureSurfaceId).map((route) => ({
      expected: "public" as const,
      route: route.path,
      url: apiRouteUrl(route.path, healthDate, {
        surfaceId: fixtureSurfaceId,
        evmTransactionHash,
      }),
    })),
    ...liveSmokePaymentRoutes(fixtureSurfaceId).map((route) => ({
      expected: "payment" as const,
      route: route.path,
      url: apiRouteUrl(route.path, healthDate, {
        surfaceId: fixtureSurfaceId,
        evmTransactionHash,
      }),
    })),
  ];
  const rawArtifactChecks = [
    "/metagraph/openapi.json",
    "/metagraph/r2-manifest.json",
    "/metagraph/subnets/7.json",
    // Current-state health artifacts are retired (410); the durable daily
    // history snapshot is the live raw health artifact still served from R2.
    `/metagraph/health/history/${healthDate}.json`,
    "/metagraph/candidates.json",
    "/metagraph/review-queue.json",
  ];
  const results: Row[] = [];

  // EVERY FAILING ROUTE, NOT THE FIRST. Throwing on the first one turns a
  // broken smoke into a whack-a-mole: #9651 fixed /api/v1/ask, the very next
  // publish surfaced /api/v1/search/semantic, and each round trip costs a full
  // publish run to discover one route. Collecting means one run names them all.
  const failures: string[] = [];
  let timeouts = 0;
  for (const check of apiChecks) {
    try {
      const result = await fetchJson(check.url);
      if (check.expected === "payment") {
        assertX402Challenge(check.route, check.url, result);
        results.push({
          path: new URL(check.url).pathname,
          route: check.route,
          status: result.status,
          source: "x402-challenge",
        });
        continue;
      }
      const converging = CONVERGING_LIVE_ROUTES.get(check.route);
      const declared =
        DECLARED_LIVE_DEGRADATIONS.get(check.route) ?? converging;
      assertLiveApiStatus(result, declared, converging !== undefined);
      if (declared && result.status !== 200) {
        // The declared 503 has no ok envelope, data payload, or cacheable
        // headers to assert -- the contract above already pinned its exact
        // status and error code. Record it visibly and move on.
        results.push({
          path: new URL(check.url).pathname,
          route: check.route,
          status: result.status,
          source: "declared-degraded",
        });
        continue;
      }
      assertHeader(result, "access-control-allow-origin", "*", check.route);
      // AN ETAG IS REQUIRED OF CACHEABLE RESPONSES, not of all of them. A
      // route that answers `cache-control: no-store` is telling every cache not
      // to keep it, and a validator for a response nobody may store validates
      // nothing. /api/v1/search/semantic is the live case: it runs a query per
      // request and is deliberately no-store, so demanding an ETag there was
      // asserting a property the route correctly does not have.
      if (!/no-store/i.test(result.headers.get("cache-control") || "")) {
        assert.ok(
          result.headers.get("etag"),
          `${check.route}: missing ETag on a cacheable response`,
        );
      }
      assert.ok(
        result.headers.get("x-metagraph-contract-version"),
        `${check.route}: missing contract version header`,
      );
      assert.equal(
        result.body?.ok,
        true,
        `${check.route}: expected ok envelope`,
      );
      assert.equal(
        result.body?.schema_version,
        1,
        `${check.route}: expected schema_version 1`,
      );
      assert.ok(result.body?.data, `${check.route}: expected data payload`);
      assert.ok(result.body?.meta, `${check.route}: expected meta payload`);
      results.push({
        path: new URL(check.url).pathname,
        route: check.route,
        status: result.status,
        source: result.body.meta.source || null,
      });
    } catch (error) {
      const message = (error as Error)?.message || String(error);
      failures.push(`${check.route}: ${message}`);
      if (isTimeout(message)) timeouts += 1;
    }
  }
  if (failures.length) {
    // NAME WHICH KIND. A timeout means the route did not answer in time; the
    // publish itself already succeeded by the time smoke runs, so an operator
    // reading a red deploy should not have to guess whether R2/KV is stale.
    const kind =
      timeouts === failures.length
        ? " (all timeouts -- the routes did not answer in time; the publish itself already completed)"
        : timeouts > 0
          ? ` (${timeouts} timeout(s), ${failures.length - timeouts} wrong answer(s))`
          : " (wrong answers, not timeouts)";
    throw new Error(
      `${failures.length} live API route(s) failed${kind}:\n  ${failures.join("\n  ")}`,
    );
  }

  for (const artifactPath of rawArtifactChecks) {
    const result = await fetchJson(`${baseUrl}${artifactPath}`);
    assert.equal(result.status, 200, `${artifactPath}: expected HTTP 200`);
    assertHeader(result, "access-control-allow-origin", "*", artifactPath);
    assert.ok(result.headers.get("etag"), `${artifactPath}: missing ETag`);
    assert.ok(
      result.headers.get("x-metagraph-artifact-source"),
      `${artifactPath}: missing artifact source header`,
    );
    assert.ok(
      result.headers.get("x-metagraph-storage-tier"),
      `${artifactPath}: missing storage tier header`,
    );
    assert.equal(
      typeof result.body,
      "object",
      `${artifactPath}: expected JSON artifact body`,
    );
    results.push({
      path: artifactPath,
      route: artifactPath,
      status: result.status,
      source: result.headers.get("x-metagraph-artifact-source"),
      storage_tier: result.headers.get("x-metagraph-storage-tier"),
    });
  }

  const invalidQuery = await fetchJson(`${baseUrl}/api/v1/subnets?limit=0`);
  assert.equal(
    invalidQuery.status,
    400,
    "invalid query should return HTTP 400",
  );
  assert.equal(
    invalidQuery.body?.error?.code,
    "invalid_query",
    "invalid query should return invalid_query error",
  );

  // Registrations can change who owns a name. Read the current alias for the
  // same subnet used throughout the smoke from the resolver's published index.
  const netuid = 7;
  const subnetIndex = await fetchJson(`${baseUrl}/metagraph/subnets.json`);
  assert.equal(subnetIndex.status, 200, "subnet index should be available");
  const slug = subnetSlugFromIndex(subnetIndex.body, netuid);
  assert.ok(slug, `subnet index should publish a slug for netuid ${netuid}`);
  const slugPath = `/api/v1/subnets/${encodeURIComponent(slug)}`;
  const slugAlias = await fetchJson(`${baseUrl}${slugPath}`);
  assert.equal(slugAlias.status, 200, `slug alias ${slugPath} should resolve`);
  assert.equal(
    slugAlias.body?.data?.subnet?.netuid,
    netuid,
    `${slugPath} should resolve to netuid ${netuid}`,
  );
  results.push({
    path: slugPath,
    status: slugAlias.status,
    source: slugAlias.body.meta?.source ?? null,
  });

  // RPC proxy is enabled in production: a non-allowlisted method must be refused
  // (proves the proxy is live and the read-only allowlist holds, with no
  // dependency on a live upstream), and a safe read method must not report
  // "disabled". (The enable gate runs before the method check, so a disabled
  // proxy would 501 here rather than 403.)
  const blockedRpcProxy = await fetchJson(`${baseUrl}/rpc/v1/finney`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "author_submitExtrinsic",
      params: [],
    }),
  });
  assert.equal(
    blockedRpcProxy.status,
    403,
    "enabled RPC proxy must refuse non-allowlisted methods",
  );
  assert.equal(
    blockedRpcProxy.body?.error?.code,
    "rpc_method_blocked",
    "blocked RPC method should return rpc_method_blocked",
  );

  const safeRpcProxy = await fetchJson(`${baseUrl}/rpc/v1/finney`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "system_health",
      params: [],
    }),
  });
  assert.notEqual(
    safeRpcProxy.status,
    501,
    "enabled RPC proxy must not report rpc_proxy_disabled",
  );

  // The /wss route is WebSocket-only and cannot be HTTP-proxied; it must return a
  // clean client error, never a 500.
  const wssRpcProxy = await fetchJson(`${baseUrl}/rpc/v1/finney/wss`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "system_health",
      params: [],
    }),
  });
  assert.equal(
    wssRpcProxy.status,
    400,
    "the /wss RPC route must be rejected with a clean 400, not 500",
  );
  assert.equal(
    wssRpcProxy.body?.error?.code,
    "rpc_websocket_unsupported",
    "the /wss RPC route should return rpc_websocket_unsupported",
  );

  // Remote MCP server: /mcp and /mcp/core are OAuth 2.1 protected resources
  // (#12592) -- the designed anonymous behavior is the transport-level sign-in
  // challenge of #11563, not a handshake. A 200 for an anonymous initialize
  // would mean the auth gate is off in production. Deep handshake coverage
  // (serverInfo, the tool census, a live tools/call) needs an identity, so it
  // runs only when the smoke is given a credential.
  for (const mcpPath of ["/mcp", "/mcp/core"]) {
    const refusal = await fetchJson(`${baseUrl}${mcpPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
    });
    assert.equal(
      refusal.status,
      401,
      `anonymous POST ${mcpPath} initialize must be challenged with HTTP 401`,
    );
    assert.equal(
      refusal.body?.error,
      "invalid_token",
      `${mcpPath}: the challenge body must carry the invalid_token error code`,
    );
    assert.equal(
      refusal.headers.get("x-mcp-refusal"),
      "auth_required",
      `${mcpPath}: the refusal must be classified auth_required`,
    );
    const challenge = refusal.headers.get("www-authenticate") ?? "";
    assert.ok(
      challenge.startsWith('Bearer error="invalid_token"'),
      `${mcpPath}: www-authenticate must carry a Bearer invalid_token challenge, got: ${challenge || "none"}`,
    );
    // RFC 9728: the challenge points at the metadata document for the exact
    // resource path the caller used, and that document is itself public --
    // otherwise a spec-compliant client can never discover how to sign in.
    const metadataUrl = `${baseUrl}/.well-known/oauth-protected-resource${mcpPath}`;
    assert.ok(
      challenge.includes(`resource_metadata="${metadataUrl}"`),
      `${mcpPath}: the challenge must point at its own per-path protected-resource metadata`,
    );
    const metadataDoc = await fetchJson(metadataUrl);
    assert.equal(
      metadataDoc.status,
      200,
      `${mcpPath}: the protected-resource metadata document must be anonymously readable`,
    );
  }

  const mcpCredential = process.env.METAGRAPH_SMOKE_MCP_KEY;
  if (mcpCredential) {
    const mcpHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${mcpCredential}`,
    };
    const mcpInit = await fetchJson(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      }),
    });
    assert.equal(
      mcpInit.status,
      200,
      "authenticated POST /mcp initialize must return HTTP 200",
    );
    assert.equal(
      mcpInit.body?.result?.serverInfo?.name,
      "metagraphed",
      "MCP initialize must identify the metagraphed server",
    );

    // The bare /mcp lists only the four discovery tools, so the census reads
    // the full catalog through the listing every probe shares.
    const mcpTools = await listMcpCatalog(baseUrl, mcpCredential);
    assert.equal(
      mcpTools.length,
      MCP_TOOLS.length,
      `MCP tools/list?catalog=full must expose all ${MCP_TOOLS.length} tools`,
    );

    const mcpCall = await fetchJson(`${baseUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_subnet_apis", arguments: { netuid: 7 } },
      }),
    });
    assert.equal(
      mcpCall.body?.result?.isError,
      false,
      "MCP list_subnet_apis(7) must succeed against live data",
    );
    assert.ok(
      mcpCall.body?.result?.structuredContent?.service_count >= 1,
      "MCP list_subnet_apis(7) must return at least one service",
    );
  }

  // AI routes (semantic search + /ask). Tolerant of the kill-switch: a 503
  // ai_unavailable is an accepted "disabled" state; when enabled we validate the
  // envelope shape (results may be empty if the embedding index is still cold).
  let aiStatus = "disabled";
  const semantic = await fetchJson(
    `${baseUrl}/api/v1/search/semantic?q=image%20generation&limit=5`,
  );
  if (semantic.status === 200) {
    aiStatus = "enabled";
    assert.equal(
      semantic.body?.ok,
      true,
      "semantic search must return an ok envelope",
    );
    assert.ok(
      Array.isArray(semantic.body?.data?.results),
      "semantic search must return a results array",
    );

    const ask = await fetchJson(`${baseUrl}/api/v1/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "Which subnets expose a public API?" }),
    });
    assert.equal(
      ask.status,
      200,
      "ask must return HTTP 200 when AI is enabled",
    );
    assert.equal(
      typeof ask.body?.data?.answer,
      "string",
      "ask must return an answer string",
    );
    assert.ok(
      Array.isArray(ask.body?.data?.citations),
      "ask must return a citations array",
    );
  } else {
    assert.equal(
      semantic.status,
      503,
      "semantic search must be 200 (enabled) or 503 (disabled)",
    );
    assert.equal(semantic.body?.error?.code, "ai_unavailable");
  }

  // AI-crawler access regression check: Cloudflare's "Block AI bots" zone setting
  // once served 403s to AI user-agents on the exact endpoints built for them
  // (llms.txt, agent-catalog) — fatal for an AI-native registry, and invisible to
  // default-UA checks. Assert agent UAs are never blocked again.
  const AI_USER_AGENTS = [
    "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
    "Claude-User/1.0",
    "GPTBot/1.2",
  ];
  for (const userAgent of AI_USER_AGENTS) {
    for (const path of ["/llms.txt", "/api/v1/agent-catalog"]) {
      const response = await fetch(`${baseUrl}${path}`, {
        headers: { "user-agent": userAgent },
        signal: AbortSignal.timeout(timeoutMs),
      });
      await response.body?.cancel?.();
      assert.notEqual(
        response.status,
        403,
        `${path}: AI agent UA "${userAgent}" is blocked (403) — the Cloudflare AI-bot block has regressed`,
      );
      assert.equal(
        response.status,
        200,
        `${path}: expected 200 for AI agent UA "${userAgent}", got ${response.status}`,
      );
    }
  }

  // Rollup/detail self-consistency: a real, once-live bug had
  // /api/v1/endpoints' summary.by_status silently drift from the actual
  // endpoints[] rows in the SAME response -- schema-valid on both sides, the
  // values just didn't reconcile with each other, which no shape validator
  // catches. Recompute each rollup independently from the response's own
  // detail array. The summary describes all matching rows across pages.
  const { summary, endpoints } = await readEndpointCatalog(baseUrl);
  assertRollupsReconcile("/api/v1/endpoints", summary, endpoints, {
    by_status: "status",
    by_kind: "kind",
    by_provider: "provider",
  });

  // Second, distinct artifact with the same rollup+detail shape (not just a
  // second field on the same response) -- generalizes the check rather than
  // hardcoding one endpoint.
  const sampleProvider = Object.keys(summary.by_provider)[0];
  if (sampleProvider) {
    const providerEndpoints = await fetchJson(
      `${baseUrl}/api/v1/providers/${sampleProvider}/endpoints`,
    );
    assert.equal(
      providerEndpoints.status,
      200,
      `/api/v1/providers/${sampleProvider}/endpoints: expected HTTP 200`,
    );
    const scopedEndpoints = providerEndpoints.body?.data?.endpoints;
    assert.ok(
      Array.isArray(scopedEndpoints),
      `/api/v1/providers/${sampleProvider}/endpoints: expected data.endpoints array`,
    );
    assertRollupsReconcile(
      `/api/v1/providers/${sampleProvider}/endpoints`,
      providerEndpoints.body?.data?.summary,
      scopedEndpoints,
      { by_status: "status", by_kind: "kind" },
    );
  }

  console.log(
    JSON.stringify(
      {
        base_url: baseUrl,
        status: "passed",
        api_route_count: apiChecks.length,
        raw_artifact_count: rawArtifactChecks.length,
        mcp_tool_count: MCP_TOOLS.length,
        mcp_coverage: mcpCredential ? "credentialed" : "challenge-only",
        ai_status: aiStatus,
        ai_crawler_access: "unblocked",
        health_history_date: healthDate,
        checked_paths: results,
      },
      null,
      2,
    ),
  );
}

// A snapshot covers all ordered rows before projection. Only transfer the
// three columns used below and refuse to reconcile a partial or mixed walk.
export async function readEndpointCatalog(
  base: string,
  read: (url: string) => Promise<{ status: number; body: Row }> = fetchJson,
): Promise<{ summary: Row; endpoints: Row[] }> {
  const url = new URL(`${base}/api/v1/endpoints`);
  url.searchParams.set("limit", String(MAX_LIMIT));
  url.searchParams.set("fields", "status,kind,provider");
  const endpoints: Row[] = [];
  let snapshot = "start";
  let summary: Row | undefined;
  for (
    let page = 0;
    page < Math.ceil(CATALOG_MATCHED_ROWS_MAX / MAX_LIMIT);
    page++
  ) {
    url.searchParams.set("cursor", String(endpoints.length));
    url.searchParams.set("page_snapshot", snapshot);
    const { status, body } = await read(url.href);
    assert.equal(status, 200, "/api/v1/endpoints: expected HTTP 200");
    const rows = body.data?.endpoints;
    const p = body.meta?.pagination;
    assert.ok(Array.isArray(rows), "Expected data.endpoints");
    assert.ok(p && Number.isSafeInteger(p.total), "Missing catalog total");
    assert.ok(p.total >= 0 && p.total <= CATALOG_MATCHED_ROWS_MAX);
    assert.equal(p.cursor, endpoints.length);
    assert.equal(p.returned, rows.length);
    assert.equal(rows.length, Math.min(MAX_LIMIT, p.total - endpoints.length));
    assert.match(p.snapshot, /^v1\.[0-9a-f]{64}$/);
    if (snapshot === "start") {
      snapshot = p.snapshot;
      summary = body.data.summary;
      assert.ok(summary?.by_status && summary.by_kind && summary.by_provider);
    }
    assert.equal(p.snapshot, snapshot, "Endpoint catalog snapshot changed");
    assert.ok(summary);
    assert.equal(p.total, summary.endpoint_count);
    assert.deepEqual(body.data.summary, summary);
    endpoints.push(...rows);
    const done = endpoints.length === p.total;
    assert.equal(p.next_cursor, done ? null : endpoints.length);
    if (done) return { summary, endpoints };
  }
  throw new Error("Endpoint catalog exceeded its page budget");
}

// Recomputes each named rollup from `detail` (tallying `detail[row][field]`)
// and asserts it exactly matches `summary[rollupKey]` -- same key set, same
// counts. Deliberately limited to plain single-field count rollups
// (by_status/by_kind/by_provider): a derived/composite rollup (e.g.
// by_publication_state, which folds in auth/pool-eligibility rules) would
// need its derivation logic reimplemented here to check safely, which is
// its own bug surface -- skip those rather than guess.
export function reconcileRollups(
  summary: Row | null | undefined,
  detail: Row[],
  fieldsToKeys: Record<string, string>,
): Row[] {
  const mismatches: Row[] = [];
  for (const [rollupKey, field] of Object.entries(fieldsToKeys)) {
    const rollup = summary?.[rollupKey];
    if (!rollup || typeof rollup !== "object") continue;
    const actual: Record<string, number> = Object.create(null);
    for (const row of detail) {
      const value = row?.[field];
      if (value === undefined || value === null) continue;
      actual[value] = (actual[value] || 0) + 1;
    }
    const keysMatch =
      Object.keys(rollup).sort().join(",") ===
      Object.keys(actual).sort().join(",");
    const countsMatch = Object.keys(rollup).every(
      (key) => rollup[key] === actual[key],
    );
    if (!keysMatch || !countsMatch) {
      mismatches.push({ rollupKey, expected: rollup, actual: { ...actual } });
    }
  }
  return mismatches;
}

function assertRollupsReconcile(
  routeLabel: string,
  summary: Row | null | undefined,
  detail: Row[],
  fieldsToKeys: Record<string, string>,
): void {
  const mismatches = reconcileRollups(summary, detail, fieldsToKeys);
  assert.deepEqual(
    mismatches,
    [],
    `${routeLabel}: summary rollup(s) don't reconcile against this response's own detail array: ${JSON.stringify(mismatches)}`,
  );
}

async function discoverHealthHistoryDate(): Promise<string> {
  // Current-state health is live-only — the static /metagraph/health/latest.json
  // artifact is retired (410). Bootstrap the probe date from the live
  // /api/v1/health endpoint, then walk backward to the most recent date that
  // actually has a daily health-history snapshot. History is sparse (some days
  // have no snapshot), so this keeps the downstream history check stable and
  // robust across the midnight boundary.
  const health = await fetchJson(`${baseUrl}/api/v1/health`);
  assert.equal(health.status, 200, "/api/v1/health: expected HTTP 200");
  const observedAt =
    health.body?.data?.operational_observed_at ||
    health.body?.data?.generated_at ||
    health.body?.meta?.published_at;
  assert.match(
    String(observedAt || ""),
    /^\d{4}-\d{2}-\d{2}T/,
    "/api/v1/health: expected an ISO operational timestamp",
  );
  const startMs = new Date(observedAt).getTime();
  for (let back = 0; back < 14; back += 1) {
    const date = new Date(startMs - back * 86400000).toISOString().slice(0, 10);
    const snapshot = await fetchJson(
      `${baseUrl}/api/v1/health/history/${date}`,
    );
    if (snapshot.status === 200 && snapshot.body?.ok) {
      return date;
    }
  }
  throw new assert.AssertionError({
    message:
      "no daily health-history snapshot found in the last 14 days via /api/v1/health/history/{date}",
  });
}

export function apiRouteUrl(
  routePath: string,
  date: string,
  options: {
    surfaceId?: string | null;
    evmTransactionHash?: string | null;
  } = {},
): string {
  // D1-tier detail routes carry id placeholders beyond {netuid}/{slug}/{date}.
  // Substitute constant, dependency-free sample ids that resolve to a live 200:
  // uid 0 always exists; an all-zero hash / block 0 hit the cold→null wrapper
  // (still a 200 envelope); the accounts route requires a checksum-valid SS58, so
  // use the canonical dev address (Alice) rather than an arbitrary string (which
  // 404s on the checksum). Without these, the smoke step requests literal-
  // placeholder URLs that match no route and 404 (#1682).
  // The EVM transaction detail answers 404 for a hash it does not hold, as a
  // detail route should, so the all-zero hash below can never pass it: the
  // smoke asks the list for its newest transaction instead (see
  // discoverEvmTransactionHash). Without one the zero hash stands, and the
  // probe fails as it should when the chain core holds no EVM transaction.
  const evmHash =
    routePath === "/api/v1/evm/transactions/{hash}"
      ? options.evmTransactionHash
      : null;
  const route = routePath
    .replace("{hash}", evmHash || "{hash}")
    .replace("{netuid}", "7")
    // Adapter artifacts follow active subnet identities. Use the same
    // published adapter as validate-api; provider lookups keep their slug.
    .replace(
      "{slug}",
      routePath === "/api/v1/adapters/{slug}" ? "gm" : "allways",
    )
    .replace("{date}", date)
    .replace("{uid}", "0")
    // Crowdloan ids are dense from 0 (#8696); id 0 always exists while any
    // crowdloan has ever been created, and an absent id is still a 200.
    .replace("{crowdloan_id}", "0")
    .replace("{spec_version}", "602")
    .replace("{hash}", `0x${"0".repeat(64)}`)
    .replace("{ref}", "0")
    .replace("{surface_id}", options.surfaceId || "7:subnet-api:new_v2")
    .replace("{ss58}", "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM")
    .replace("{hotkey}", "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM")
    .replace("{tag}", "inference")
    // #9967. Synthetic and well-formed, the same shape {hash} and {h160} use:
    // a valid UUID v4 that resolves nowhere. A REAL subscription/trigger id is
    // another caller's private record and must never be committed, and there
    // is no listing route to discover a safe one -- so the two routes taking
    // this placeholder are excluded from the 200 sweep (see
    // CALLER_OWNED_ROUTE_IDS) and probed for their documented error by
    // scripts/validate-api.ts instead. This substitution exists so the URL is
    // still fully formed, which is what the #1682 guard actually checks.
    .replace("{id}", "00000000-0000-4000-8000-000000000000")
    .replace("{h160}", "0x0000000000000000000000000000000000000001");
  // Guard against the recurring #1682 class: any leftover `{` means a route
  // placeholder was never substituted, which silently 404s against a live URL
  // that matches no route. Fail fast with the offending path.
  if (route.includes("{")) {
    throw new Error(`unsubstituted placeholder in route ${routePath}`);
  }
  const url = new URL(route, baseUrl);
  if (routePath === "/api/v1/subnets") {
    url.searchParams.set("limit", "3");
    url.searchParams.set("sort", "netuid");
  } else if (routePath === "/api/v1/export/chain-events") {
    url.searchParams.set("limit", "1");
  } else if (routePath === "/api/v1/compare") {
    // compare requires `netuids` — a bare GET is a 400 (#1682).
    url.searchParams.set("netuids", "7,8");
  } else if (routePath === "/api/v1/subnets/{netuid}/stake-quote") {
    // stake-quote requires `amount` — a bare GET is a correct 400
    // invalid_amount, not a route failure (same #1682 class as compare above).
    url.searchParams.set("amount", "1");
  } else if (routePath === "/api/v1/subnets/{netuid}/swap-quote") {
    // swap-quote requires `direction` and `amount` (rao) -- a bare GET is a
    // correct 400 invalid_query, and it failed the 2026-12-03 publish smoke
    // (same #1682 class as stake-quote above).
    url.searchParams.set("direction", "tao_for_alpha");
    url.searchParams.set("amount", "1000000000");
  } else if (routePath === "/api/v1/chain/stake-fee") {
    // stake-fee requires `amount` and `origin_coldkey`, and at least one
    // position whose hotkey and netuid go together: here an add to Alice's
    // position on subnet 7, the same known-good SS58 and netuid substituted
    // above. A bare GET is a correct 400 invalid_query.
    const alice = "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM";
    url.searchParams.set("amount", "1000000000");
    url.searchParams.set("origin_coldkey", alice);
    url.searchParams.set("destination_hotkey", alice);
    url.searchParams.set("destination_netuid", "7");
  } else if (routePath === "/api/v1/search/semantic") {
    // semantic search requires `q` — a bare GET is a correct 400, not a route
    // failure (same #1682 class as compare/stake-quote above). This one reached
    // production: it failed the publish lane on 2026-08-06, immediately after
    // #9651 unblocked the step that had been hiding it.
    url.searchParams.set("q", "inference");
  } else if (routePath === "/api/v1/compare/validators") {
    // compare/validators requires `hotkeys` — a bare GET is a 400 invalid_query
    // (same #1682 class as compare/stake-quote above). Alice's address is the
    // same known-good SS58 already substituted for {ss58}/{hotkey} above.
    url.searchParams.set(
      "hotkeys",
      "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM",
    );
  } else if (routePath === "/api/v1/accounts/balances") {
    // The bulk balance read requires `accounts`: a bare GET is a 400.
    url.searchParams.set(
      "accounts",
      "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM",
    );
  } else if (
    [
      "/api/v1/surfaces",
      "/api/v1/endpoints",
      "/api/v1/candidates",
      "/api/v1/search",
    ].includes(routePath)
  ) {
    url.searchParams.set("limit", "3");
  }
  return url.toString();
}

export function liveSmokeApiRoutes(
  fixtureSurfaceId: string | null = null,
): Row[] {
  // Fixture detail is a live, R2-only detail route whose path requires a
  // currently published surface id. The smoke runner derives that id from the
  // fixture index when the deployment does not supply an explicit override.
  //
  // GET ROUTES ONLY (#9650). Every check below asserts a CACHEABLE READ
  // CONTRACT -- 200, `access-control-allow-origin`, an ETag, a contract-version
  // header -- and a route with a body has none of those by design. Until #9101
  // registered /api/v1/ask as POST, every route in the contract was a GET, so
  // fetching all of them was the same thing as fetching the read surface. It is
  // not any more: the runner's plain GET drew 405 from that one route and
  // failed the publish lane on every run from 2026-08-02, taking
  // `webhooks:dispatch` -- which runs later in the same job -- down with it.
  //
  // Skipping rather than POSTing is deliberate. A smoke POST to a grounded-RAG
  // endpoint would invoke the AI binding on every publish, to assert response
  // properties that endpoint does not promise.
  return liveSmokeGetRoutes(fixtureSurfaceId).filter(
    (route) => !x402RequiresPayment(route.path),
  );
}

/**
 * GET routes that deliberately require payment from an anonymous caller.
 *
 * These still belong in the live publish smoke. They simply have a different
 * success contract: a complete, actionable x402 challenge rather than the
 * free route envelope asserted by `liveSmokeApiRoutes`.
 */
export function liveSmokePaymentRoutes(
  fixtureSurfaceId: string | null = null,
): Row[] {
  return liveSmokeGetRoutes(fixtureSurfaceId).filter((route) =>
    x402RequiresPayment(route.path),
  );
}

function liveSmokeGetRoutes(fixtureSurfaceId: string | null): Row[] {
  return API_ROUTES.filter(
    (route) =>
      (route.method ?? "GET") === "GET" &&
      (route.id !== "fixture-detail" || fixtureSurfaceId) &&
      !CALLER_OWNED_ROUTE_IDS.has(route.id),
  );
}

/** Validate the unpaid response from a route whose public contract is x402. */
export function assertX402Challenge(
  route: string,
  url: string,
  result: { body: Row; headers: Headers; status: number },
): void {
  assert.equal(result.status, 402, `${route}: expected HTTP 402`);
  assertHeader(result, "access-control-allow-origin", "*", route);
  assert.match(
    result.headers.get("cache-control") || "",
    /(?:^|,\s*)no-store(?:,|$)/i,
    `${route}: x402 challenge must not be cached`,
  );

  const encoded = result.headers.get("payment-required");
  assert.ok(encoded, `${route}: missing payment-required challenge header`);
  const headerChallenge = JSON.parse(
    Buffer.from(encoded, "base64").toString("utf8"),
  ) as Row;
  assert.deepEqual(
    headerChallenge,
    result.body,
    `${route}: payment-required header and JSON body disagree`,
  );

  assert.equal(
    result.body?.x402Version,
    X402_VERSION,
    `${route}: expected x402 v${X402_VERSION}`,
  );
  assert.equal(
    result.body?.resource?.url,
    url,
    `${route}: challenge resource does not match the requested URL`,
  );
  assert.equal(
    result.body?.resource?.mimeType,
    "application/json",
    `${route}: challenge resource must describe JSON`,
  );

  const accepts = result.body?.accepts;
  assert.ok(
    Array.isArray(accepts) && accepts.length > 0,
    `${route}: challenge must offer at least one payment leg`,
  );
  assert.ok(
    accepts.some(
      (leg: Row) =>
        typeof leg?.scheme === "string" &&
        typeof leg?.network === "string" &&
        /^[1-9]\d*$/.test(String(leg?.amount ?? "")) &&
        typeof leg?.asset === "string" &&
        typeof leg?.payTo === "string" &&
        Number(leg?.maxTimeoutSeconds) > 0,
    ),
    `${route}: challenge has no actionable payment leg`,
  );
}

/**
 * Routes this smoke structurally CANNOT assert a 200 on (#9967).
 *
 * Every check above asserts a cacheable public read. These two return one
 * CALLER's own record, reached by an identifier that is minted once and never
 * listed, behind a token only that caller holds:
 *
 *   /api/v1/webhooks/subscriptions/{id}  -- a UUID v4 handed back at creation
 *   /api/v1/alerts/triggers/{id}         -- an owner-token-gated trigger
 *
 * There is no id that both exists and is safe to commit: a real one is another
 * user's private record and would be a secret in the repo, and a synthetic one
 * correctly answers 404/503 rather than 200. Skipping is not a gap in coverage
 * -- `scripts/validate-api.ts` probes both at ids that resolve nowhere and
 * asserts the documented error, which is the whole of what this smoke could
 * honestly check anyway.
 *
 * Declared by id rather than filtered by shape so a new caller-owned route has
 * to opt in deliberately.
 */
const CALLER_OWNED_ROUTE_IDS = new Set([
  "webhook-subscription",
  "alert-trigger",
]);

/** The newest EVM transaction's hash the list route answers, or null. */
export async function discoverEvmTransactionHash(): Promise<string | null> {
  try {
    const result = await fetchJson(
      `${baseUrl}/api/v1/evm/transactions?limit=1`,
    );
    return evmTransactionHashFromList(result.body);
  } catch {
    return null;
  }
}

export function evmTransactionHashFromList(
  body: Row | null | undefined,
): string | null {
  const transactions = body?.data?.transactions;
  if (!Array.isArray(transactions)) {
    return null;
  }
  const hash = transactions[0]?.hash;
  return typeof hash === "string" && /^0x[0-9a-f]{64}$/i.test(hash)
    ? hash
    : null;
}

export async function discoverFixtureSurfaceId(): Promise<string | null> {
  const result = await fetchJson(`${baseUrl}/api/v1/fixtures`);
  return fixtureSurfaceIdFromIndex(result.body);
}

export function fixtureSurfaceIdFromIndex(
  body: Row | null | undefined,
): string | null {
  const fixtures = body?.data?.fixtures;
  if (!Array.isArray(fixtures)) {
    return null;
  }
  return (
    fixtures.find((fixture) => typeof fixture?.surface_id === "string")
      ?.surface_id || null
  );
}

export function subnetSlugFromIndex(
  body: Row | null | undefined,
  netuid: number,
): string | null {
  if (!Array.isArray(body?.subnets)) return null;
  const subnet = body.subnets.find((row: Row) => row?.netuid === netuid);
  const slug = subnet?.slug;
  if (typeof slug !== "string" || !slug.trim() || /^\d+$/.test(slug)) {
    return null;
  }
  return slug;
}

/** The full MCP catalog at `base`, under the smoke's own API key. */
export function listMcpCatalog(
  base: string,
  credential: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Row[]> {
  return listCatalogTools(
    `${base}/mcp`,
    () => ({
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${credential}`,
      },
    }),
    { fetchImpl, timeoutMs },
  );
}

// A 429 IS "SLOW DOWN", NOT A WRONG ANSWER. The smoke walks every route from
// one anonymous address, so it can spend the anonymous per-minute budget part
// way through and read every later route as a failure. Each attempt then
// failed on a different set of 429s and the run passed only once a retry
// happened to stay under the budget. A 429 now waits the time the API names
// and repeats the identical request, a bounded number of times. Any other
// status, including a 429 after the last retry, is still the route's answer.
export const RATE_LIMIT_RETRIES = 3;
export const RATE_LIMIT_MAX_WAIT_MS = 60_000;
const RATE_LIMIT_DEFAULT_WAIT_MS = 10_000;

/** How long a 429 asks the caller to wait: Retry-After (seconds or an HTTP
 * date), else x-ratelimit-reset (seconds, or an epoch in seconds), else ten
 * seconds. Floored at one second and capped at RATE_LIMIT_MAX_WAIT_MS, so a
 * daily reset at UTC midnight never stalls a run for hours. */
export function rateLimitWaitMs(headers: Headers, now = Date.now()): number {
  const clamp = (ms: number) =>
    Math.min(RATE_LIMIT_MAX_WAIT_MS, Math.max(1_000, Math.ceil(ms)));
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+(\.\d+)?$/.test(retryAfter))
      return clamp(Number(retryAfter) * 1000);
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return clamp(at - now);
  }
  const reset = headers.get("x-ratelimit-reset")?.trim();
  if (reset && /^\d+(\.\d+)?$/.test(reset)) {
    const value = Number(reset);
    // Anything past 2001 in epoch seconds is a moment, not a duration.
    return clamp(value > 1e9 ? value * 1000 - now : value * 1000);
  }
  return RATE_LIMIT_DEFAULT_WAIT_MS;
}

/** One request, repeated after each 429 for the time it names, at most
 * RATE_LIMIT_RETRIES times. Each attempt has its own timeout. */
export async function fetchHonouringRateLimit(
  url: string,
  options: RequestInit = {},
  deps: {
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchImpl(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 429 || attempt >= RATE_LIMIT_RETRIES)
      return response;
    // Drain the refused body so its connection is released before the wait.
    await response.arrayBuffer().catch(() => undefined);
    await sleep(rateLimitWaitMs(response.headers));
  }
}

async function fetchJson(
  url: string,
  options: RequestInit = {},
): Promise<{ body: Row; headers: Headers; status: number }> {
  const response = await fetchHonouringRateLimit(url, options);
  const contentType = response.headers.get("content-type") || "";
  assert.match(
    contentType,
    /application\/json/,
    `${url}: expected JSON content-type, got ${contentType || "none"}`,
  );
  return {
    body: (await response.json()) as Row,
    headers: response.headers,
    status: response.status,
  };
}

function assertHeader(
  result: { headers: Headers },
  name: string,
  expected: string | null,
  route: string,
): void {
  assert.equal(
    result.headers.get(name),
    expected,
    `${route}: expected ${name}=${expected}`,
  );
}

function normalizeBaseUrl(value: string): string {
  const url = new URL(value);
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

// Only fire the live smoke when this file is executed directly (npm run
// smoke:live). Importing it for the PR-time substitution unit test must not hit
// the network.
//
// AT THE FOOT OF THE FILE, and that is load-bearing rather than tidiness. This
// call used to sit at line 29 of 709, which meant `runLiveSmoke` executed while
// every `const` below it was still in its temporal dead zone. Function
// DECLARATIONS hoist and initialise, so the call worked; `const` and `let` do
// not, so the script was correct only for as long as nothing it reached touched
// one.
//
// On 2026-08-08 something did. `CALLER_OWNED_ROUTE_IDS` was declared at line 646
// and read at 622, and the production publish gate died with
// `ReferenceError: Cannot access 'CALLER_OWNED_ROUTE_IDS' before initialization`
// on every attempt for two days -- while the retry wrapper reported it as
// "edge cache may still be revalidating" and burned four attempts and six
// minutes on a deterministic crash.
//
// Running last means every declaration in the module is initialised first, so
// the whole class is gone rather than this one instance of it. Do not move it
// back up to be near what it calls.
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runLiveSmoke();
}
