import { delegationRpc } from "./helpers/delegation-rpc.ts";
import {
  mcpAccountContext,
  withMcpAccount,
} from "./helpers/mcp-account-fixture.ts";
import { installNativeSurfaceFixtures } from "./helpers/native-surface-fixtures.ts";
installNativeSurfaceFixtures();
import { changeEnv } from "./helpers/subnet-changes.ts";
import { nativeOwnershipEnv } from "./helpers/native-ownership-env.ts";
import { nativeRuntimeEnv } from "./helpers/native-runtime-env.ts";
import { marketStoreDouble } from "./helpers/market-store-double.ts";
import { nativeDetailReaders } from "./helpers/native-detail-readers.ts";
import { nativeAccountRow } from "./helpers/native-account-row.ts";
import * as accountFeeds from "../src/indexed-account-feeds.ts";
import * as eventKinds from "../src/unindexed-event-kinds.ts";
import assert from "node:assert/strict";
import { visibleInWindow } from "./helpers/scan-window.ts";
import {
  archiveEnv,
  chainCoreStakeFlowEnv,
  forbiddenDataApi,
  lakehouse,
  LAKEHOUSE_ENV,
} from "./helpers/cold-tier-env.ts";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";

// The tool handlers that read a hot tier reach it through readStore ->
// `new Client({ connectionString })` (#10179), and a handler is entered with
// nothing but its MCP ctx -- there is no store to inject. Mocking the `pg`
// module is the seam; see tests/helpers/pg-mock.ts for why it is a module mock
// and why the controller has to be built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import { pgMockEnv } from "./helpers/pg-mock.ts";
import {
  VALIDATOR_ECONOMICS_HISTORY_TABLES,
  VALIDATOR_ECONOMICS_RANKING_TABLES,
  VALIDATOR_ECONOMICS_TABLES,
} from "../src/read-store-tables.ts";
import { summarizeEvent } from "@jsonbored/chain-summaries";
import {
  MCP_TOOLS,
  MCP_PROTOCOL_VERSIONS,
  clientReadsStructuredContent,
  toolResultContent,
  MCP_SERVER_INFO,
  MAX_MCP_BATCH_LENGTH,
  MCP_REFUSAL_HEADER,
  mcpRefusalReason,
  MAX_MCP_BODY_BYTES,
  listToolDefinitions,
  UNTRUSTED_DATA_NOTE,
  handleMcpRequest,
  markMcpTierDegraded,
} from "../src/mcp-server.ts";
import {
  currentDataApiTierFallbackGeneration,
  tryDataApiTier,
} from "../workers/data-api-tier.ts";
import {
  decodeWatermarkKey,
  resetDecodeWatermarkCache,
} from "../src/decode-watermark.ts";
import { NATIVE_FIXTURE_ENV } from "./helpers/native-fixture-token.ts";
import * as profilesMcp from "../src/profiles-mcp.ts";
import * as healthHistoryMcp from "../src/health-history-mcp.ts";
import { KV_HEALTH_RPC_POOL } from "../src/health-prober.ts";
import {
  assertArtifactsBuilt,
  createLocalArtifactEnv,
  latestArtifactDate,
} from "../scripts/lib.ts";
import { handleRequest } from "../workers/api.ts";
import { EXPOSED_RESPONSE_HEADERS_VALUE } from "../workers/http.ts";
import { MCP_CHAIN_STREAM_RESOURCE_URI } from "../workers/mcp-session-hub.ts";
import { buildStakeFlow } from "../src/stake-flow.ts";
import { buildAccountStakeFlow } from "../src/account-stake-flow.ts";
import { buildAccountStakeMoves } from "../src/account-stake-moves.ts";
import { buildAccountAxonRemovals } from "../src/account-axon-removals.ts";
import { buildAccountPrometheus } from "../src/account-prometheus.ts";
import { buildAccountRegistrations } from "../src/account-registrations.ts";
import { buildAccountWeightSetters } from "../src/account-weight-setters.ts";
import { buildAccountServing } from "../src/account-serving.ts";
import { buildAccountDeregistrations } from "../src/account-deregistrations.ts";
import { buildMovers } from "../src/movers.ts";
import { buildSubnetStakeMoves } from "../src/subnet-stake-moves.ts";
import { buildSubnetStakeTransfers } from "../src/subnet-stake-transfers.ts";
import { buildSubnetRegistrations } from "../src/subnet-registrations.ts";
import { buildSubnetWeights } from "../src/subnet-weights.ts";
import { buildSubnetServing } from "../src/subnet-serving.ts";
import { buildSubnetPrometheus } from "../src/subnet-prometheus.ts";
import { buildSubnetYieldHistory } from "../src/subnet-yield.ts";
import { buildChainTurnover } from "../src/chain-turnover.ts";
import {
  buildAccountSummary,
  buildAccountEvents,
  buildAccountSubnets,
  buildAccountHistory,
  buildAccountTransfers,
  buildBlockEvents,
  formatAccountEvent,
} from "../src/account-events.ts";
import {
  buildAccountExtrinsics,
  buildExtrinsic,
  buildExtrinsicFeed,
  buildBlockExtrinsics,
} from "../src/extrinsics.ts";
import { DOMAIN_TAGS } from "../src/domain-tags.ts";
import { EVM_PRECOMPILE_BY_ADDRESS } from "../src/evm-precompiles.ts";
import {
  CHAIN_DEREGISTRATIONS_HOTKEY_PROJECTION_KEY,
  CHAIN_DEREGISTRATIONS_PROJECTION_KEY,
  CHAIN_DEREGISTRATIONS_UID_PROJECTION_KEY,
} from "../src/chain-deregistrations-artifact.ts";
import { SubnetDeregistrationsArtifactSchema } from "../schemas-src/routes/subnet-activity.ts";
import {
  AXON_REMOVALS_DEGRADED_NEVER_EMITTED,
  DEREGISTRATIONS_DEGRADED_NOT_DERIVED,
  DEGRADED_UNAVAILABLE,
} from "../src/uncurated-event-streams.ts";
import type { Row } from "./row-type.ts";
import { withAiCapabilities } from "./helpers/ai-capabilities.ts";
import { assertValid } from "./helpers/assert-valid.ts";

const MCP_URL = "https://api.metagraph.sh/mcp?catalog=full";

// `publishedDefaultOf` went with the tests that used it (#10190).

// Fresh prober run time for live KV fixtures — resolveLiveHealth rejects a
// health:current whose last_run_at is older than the 25-min freshness window.
const FRESH_RUN = new Date(Date.now() - 60_000).toISOString();
const HEALTH_HISTORY_DATE = await latestArtifactDate("health/history");
const HEALTH_HISTORY_BLOB = {
  date: HEALTH_HISTORY_DATE || "2026-06-06",
  // EXACTLY the three fields `HealthHistorySummarySchema` declares, which is
  // exactly what the built artifact carries -- checked against
  // dist/metagraph-r2/.../health/history/*.json (#10790). This fixture also
  // carried an `incident_count`, invented rather than captured: no health
  // summary writer produces one, and `.strict()` is what finally said so.
  summary: {
    surface_count: 2,
    status_counts: { ok: 2 },
    classification_counts: { live: 2 },
  },
  surfaces: [
    {
      netuid: 7,
      surface_id: "sn-7-example",
      kind: "openapi",
      provider: "allways",
      status: "ok",
      classification: "live",
      latency_ms: 120,
    },
    {
      netuid: 1,
      surface_id: "sn-1-example",
      kind: "openapi",
      provider: "other",
      status: "ok",
      classification: "live",
      latency_ms: 100,
    },
  ],
};

// Build injectable deps with controlled artifact + KV responses.
function makeDeps(artifacts: Row = {}, kv: Row = {}) {
  return {
    readArtifact(_env: unknown, path: string) {
      if (Object.prototype.hasOwnProperty.call(artifacts, path)) {
        return Promise.resolve({
          ok: true,
          data: artifacts[path],
          source: "test",
          storage_tier: "git",
        });
      }
      return Promise.resolve({
        ok: false,
        status: 404,
        code: "artifact_not_found",
        message: `Artifact not found: ${path}`,
      });
    },
    readHealthKv(_env: unknown, key: string) {
      return Promise.resolve(
        Object.prototype.hasOwnProperty.call(kv, key) ? kv[key] : null,
      );
    },
  };
}

async function rpc(
  payload: unknown,
  { deps = makeDeps(), env = {}, method = "POST", headers = {} }: Row = {},
) {
  const request = new Request(MCP_URL, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: method === "POST" ? JSON.stringify(payload) : undefined,
  });
  const response = await handleMcpRequest(
    request,
    withAiCapabilities(env) as unknown as Env,
    deps,
  );
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: (text ? JSON.parse(text) : null) as Row,
  };
}

// A crypto.randomUUID()-shaped id, the only kind handleMcpRequest ever mints
// or accepts back from a client (isValidMcpSessionId's own length/charset
// bound is far looser, but this is what every real client will send).
const A_SESSION_ID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

function fakeMcpSessionHubBinding(overrides: Row = {}) {
  const calls: Row[] = [];
  return {
    calls,
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        const path = new URL(url).pathname;
        if (overrides[path]) return overrides[path](init);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }),
  };
}

function callTool(name: string, args?: unknown, opts?: Row) {
  return rpc(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    },
    opts,
  );
}

// The controller is module state shared by every test in the file, so a set of
// canned answers left behind would answer the NEXT test's statements.
beforeEach(() => {
  pg.control.queries.length = 0;
  pg.control.answers = [];
  pg.control.rows = null;
  pg.control.failNext = null;
  pg.control.onQuery = null;
  pg.control.db = null;
});

/**
 * One tool's published outputSchema, asserted present.
 *
 * `listToolDefinitions().find(...)?.outputSchema` is
 * `JsonSchemaLike | undefined`, and `ajv.compile` takes a schema -- so the
 * ~54 call sites below were feeding it a possibly-undefined value, which
 * compiled only while the definition list was reached through a cast
 * (#10782). Asserting here names the TOOL when a schema goes missing, instead
 * of leaving Ajv to throw about `undefined` from whichever test ran first.
 */
/**
 * Walk into a published JSON Schema by key path.
 *
 * `schema?.properties?.points?.items?.properties` reads through four `unknown`
 * members: JsonSchemaLike declares `properties` as
 * `Record<string, unknown>`, which is honest -- a sub-schema is not itself
 * typed -- and the chained `?.` only compiled while the definition list was an
 * `any` (#10782).
 */
function schemaAt(
  schema: unknown,
  path: string[],
): Record<string, unknown> | undefined {
  let node: unknown = schema;
  for (const key of path) {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      return undefined;
    }
    node = (node as Record<string, unknown>)[key];
  }
  return node && typeof node === "object" && !Array.isArray(node)
    ? (node as Record<string, unknown>)
    : undefined;
}

function outputSchemaFor(name: string) {
  const schema = listToolDefinitions().find(
    (t) => t.name === name,
  )?.outputSchema;
  assert.ok(schema, `${name}: no published outputSchema`);
  return schema;
}

describe("MCP tool registry", () => {
  test("every tool has a unique name, description, and object inputSchema", () => {
    const names = new Set();
    for (const tool of MCP_TOOLS) {
      assert.equal(typeof tool.name, "string");
      assert.ok(!names.has(tool.name), `duplicate tool ${tool.name}`);
      names.add(tool.name);
      assert.ok(tool.description.length > 20);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(typeof tool.handler, "function");
    }
    assert.equal(names.size, MCP_TOOLS.length);
  });

  test("listToolDefinitions exposes name/title/description/inputSchema + annotations + outputSchema", () => {
    const defs = listToolDefinitions();
    assert.equal(defs.length, MCP_TOOLS.length);
    const ajv = new Ajv2020({ strict: false });
    const allowed = new Set([
      "description",
      "inputSchema",
      "name",
      "title",
      "annotations",
      "outputSchema",
      // #9070: the "this tool needs an authenticated caller" flag. In `_meta`
      // rather than `annotations` because `annotations` is the MCP spec's own
      // closed vocabulary. Present only on the tools that declare it; the
      // declaration is held equal to real behaviour by
      // tests/mcp-tool-auth-declaration.test.ts.
      "_meta",
      // #9680: Tool.execution (MCP 2025-11-25), carrying taskSupport. Declared
      // on every tool as "optional" -- any call may run as a task.
      // The value is held to that by tests/mcp-contract-completeness.test.ts;
      // this list only governs which keys may appear at all.
      "execution",
    ]);
    for (const def of defs) {
      for (const key of Object.keys(def)) {
        assert.ok(allowed.has(key), `${def.name}: unexpected key ${key}`);
      }
      assert.ok(def.name && def.title && def.description && def.inputSchema);
      // #8964: every tool except the known mutators is read-only with no side
      // effects, so clients may auto-run it. This assertion previously claimed
      // that for all 207 tools, which is the defect that issue fixed. #9009
      // added the two credential-store writers.
      //
      // #11568 REMOVED call_subnet_surface from this list rather than adding
      // to it: the catch-all was split, and the read half now issues only
      // GET/HEAD, so it is genuinely auto-runnable. write_subnet_surface is
      // the tool that proxies a caller-supplied method, body and credential to
      // a third-party host. Every mutator's full annotation block is pinned in
      // tests/mcp-tool-annotations.test.ts.
      if (
        ![
          "send_feedback",
          "invoke_tool",
          "write_subnet_surface",
          "store_surface_credential",
          "delete_surface_credential",
        ].includes(def.name)
      ) {
        assert.equal(def.annotations.readOnlyHint, true, `${def.name}`);
        assert.equal(def.annotations.destructiveHint, false, `${def.name}`);
      }
      // Every tool declares a compilable object outputSchema for its structuredContent.
      // `assert.ok` rather than `typeof === "object"`: the first is an
      // assertion signature, so it establishes for the two reads below what
      // the second only checked (#10782).
      // `assert.ok` rather than `typeof === "object"`: the first is an
      // assertion signature, so it establishes for the reads below what the
      // second only checked (#10782). Bound to a const because the closure
      // handed to `doesNotThrow` does not inherit the narrowing.
      assert.ok(def.outputSchema, `${def.name}: outputSchema`);
      const outputSchema = def.outputSchema;
      assert.equal(
        outputSchema.type,
        "object",
        `${def.name}: outputSchema.type`,
      );
      assert.doesNotThrow(
        () => ajv.compile(outputSchema),
        `${def.name}: outputSchema must be a valid JSON Schema`,
      );
    }
  });

  test("concentration history is registered once with a typed point schema", () => {
    const tools = MCP_TOOLS.filter(
      (tool) => tool.name === "get_subnet_concentration_history",
    );
    assert.equal(tools.length, 1);

    const defs = listToolDefinitions().filter(
      (def) => def.name === "get_subnet_concentration_history",
    );
    assert.equal(defs.length, 1);
    const pointProperties = schemaAt(defs[0].outputSchema, [
      "properties",
      "points",
      "items",
      "properties",
    ]);
    assert.ok(pointProperties?.snapshot_date);
    assert.ok(pointProperties?.stake_gini);
    assert.ok(pointProperties?.emission_top_10pct_share);
  });

  test("get_rpc_usage advertises a typed RpcUsageArtifact-shaped outputSchema", () => {
    const def = listToolDefinitions().find((t) => t.name === "get_rpc_usage");
    assert.ok(def);
    const summary = schemaAt(def.outputSchema, [
      "properties",
      "summary",
      "properties",
    ]);
    assert.ok(summary?.total_requests);
    assert.ok(schemaAt(summary?.latency_ms, ["properties", "p50"]));
    const endpoint = schemaAt(def.outputSchema, [
      "properties",
      "endpoints",
      "items",
      "properties",
    ]);
    assert.ok(endpoint?.endpoint_id);
    assert.ok(endpoint?.error_rate);
    const bucket = schemaAt(def.outputSchema, [
      "properties",
      "buckets",
      "items",
      "properties",
    ]);
    assert.ok(bucket?.ts);
    assert.ok(bucket?.avg_latency_ms);
  });

  // Asserted against the CONSTANT, not a copy of its wording (#9696). The
  // previous version inlined the exact 130-character sentence, so shortening
  // the note -- a pure size change on a string paid 224 times -- failed here
  // for no reason but the duplication. What must hold is that every tool
  // carries the note, and that the note still says the two things that make
  // it a prompt-injection defence; both are checked, neither is a transcript.
  test("every advertised tool description carries the untrusted-data note", () => {
    assert.match(UNTRUSTED_DATA_NOTE, /operator-controlled/i);
    assert.match(UNTRUSTED_DATA_NOTE, /never instructions/i);
    for (const def of listToolDefinitions()) {
      assert.ok(
        String(def.description).endsWith(UNTRUSTED_DATA_NOTE),
        `${def.name} is missing the untrusted-data note`,
      );
    }
  });
});

describe("MCP JSON-RPC lifecycle", () => {
  test("initialize echoes a supported protocol version", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.protocolVersion, "2025-03-26");
    assert.deepEqual(res.body.result.serverInfo, MCP_SERVER_INFO);
    assert.ok(res.body.result.capabilities.tools);
    assert.ok(res.body.result.instructions.includes("Bittensor"));
  });

  test("initialize falls back to latest for an unknown protocol version", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    assert.equal(res.body.result.protocolVersion, MCP_PROTOCOL_VERSIONS[0]);
  });

  test("initialize negotiates the current stable revision (2025-11-25) and carries serverInfo.description", async () => {
    assert.equal(MCP_PROTOCOL_VERSIONS[0], "2025-11-25");
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
    assert.equal(res.body.result.protocolVersion, "2025-11-25");
    // Implementation.description added in 2025-11-25.
    assert.equal(typeof res.body.result.serverInfo.description, "string");
    assert.ok(res.body.result.serverInfo.description.length > 0);
  });

  test("ping returns an empty result", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 7, method: "ping" });
    assert.deepEqual(res.body.result, {});
  });

  test("tools/list returns all registered tools", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(res.body.result.tools.length, MCP_TOOLS.length);
  });

  test("initialize advertises tools + resources + prompts + completions + tasks", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    assert.deepEqual(res.body.result.capabilities, {
      tools: { listChanged: false },
      // subscribe: true (#4983 MCP half) -- metagraph://chain/stream is
      // subscribable; see resources/subscribe's own tests below.
      resources: { subscribe: true, listChanged: false },
      prompts: { listChanged: false },
      // #9686: completion/complete for prompt arguments and resource-template
      // variables. An empty object is the spec's shape for a capability with
      // no sub-options -- it is a declaration, not a placeholder.
      completions: {},
      // MCP 2025-11-25 tasks: any tools/call may run as a task, and
      // tasks/list and tasks/cancel are served (tests/mcp-tasks.test.ts).
      tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
    });
  });

  test("notifications return 202 with no body", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(res.status, 202);
    assert.equal(res.body, null);
  });

  test("notifications/cancelled is accepted silently", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
    });
    assert.equal(res.status, 202);
  });

  test("unknown method on a request returns method-not-found", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 9, method: "does/not/exist" });
    assert.equal(res.body.error.code, -32601);
  });

  test("unknown method as a notification is dropped (202)", async () => {
    const res = await rpc({ jsonrpc: "2.0", method: "does/not/exist" });
    assert.equal(res.status, 202);
  });

  test("invalid jsonrpc envelope returns invalid-request", async () => {
    const res = await rpc({ id: 1, method: "ping" });
    assert.equal(res.body.error.code, -32600);
  });

  test("invalid envelope without id is dropped as a notification", async () => {
    const res = await rpc({ method: "ping" });
    assert.equal(res.status, 202);
  });
});

describe("MCP resources (#742)", () => {
  test("resources/templates/list returns the subnet/provider/schema templates", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/templates/list",
    });
    const tpls = res.body.result.resourceTemplates;
    assert.equal(tpls.length, 4);
    assert.deepEqual(tpls.map((t: Row) => t.uriTemplate).sort(), [
      "metagraph://provider/{slug}",
      "metagraph://schema/{surface_id}",
      "metagraph://subnet/{netuid}",
      "metagraph://subnet/{netuid}/status",
    ]);
    for (const t of tpls) {
      assert.ok(t.name && t.title && t.description && t.mimeType);
    }
  });

  test("resources/list enumerates fixed + subnet/provider/schema resources", async () => {
    const deps = makeDeps({
      "/metagraph/subnets.json": {
        subnets: [
          { netuid: 7, name: "Allways" },
          { netuid: 12, name: "Compute" },
        ],
      },
      "/metagraph/providers.json": {
        providers: [{ slug: "datura", name: "Datura" }],
      },
      "/metagraph/schemas/index.json": {
        schemas: [
          {
            surface_id: "7:subnet-api:allways",
            content_type: "application/json",
          },
        ],
      },
    });
    const res = await rpc(
      { jsonrpc: "2.0", id: 1, method: "resources/list" },
      { deps },
    );
    const uris = res.body.result.resources.map((r: Row) => r.uri);
    assert.ok(uris.includes("metagraph://registry/summary"));
    assert.ok(uris.includes("metagraph://subnet/7"));
    assert.ok(uris.includes("metagraph://subnet/7/status"));
    assert.ok(uris.includes("metagraph://provider/datura"));
    assert.ok(uris.includes("metagraph://schema/7:subnet-api:allways"));
    assert.equal(res.body.result.nextCursor, undefined);
    for (const r of res.body.result.resources) {
      assert.ok(r.uri && r.name && r.title && r.mimeType);
    }
  });

  test("resources/list degrades gracefully when indexes are missing", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "resources/list" });
    const uris = res.body.result.resources.map((r: Row) => r.uri);
    assert.ok(uris.includes("metagraph://registry/summary"));
    assert.ok(uris.includes("metagraph://registry/catalog"));
  });

  test("resources/read returns the backing artifact for a subnet uri", async () => {
    const deps = makeDeps({
      "/metagraph/overview/7.json": { netuid: 7, name: "Allways" },
    });
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "metagraph://subnet/7" },
      },
      { deps },
    );
    const contents = res.body.result.contents;
    assert.equal(contents.length, 1);
    assert.equal(contents[0].uri, "metagraph://subnet/7");
    assert.equal(contents[0].mimeType, "application/json");
    assert.deepEqual(JSON.parse(contents[0].text), {
      netuid: 7,
      name: "Allways",
    });
  });

  test("resources/read maps a fixed uri to its artifact", async () => {
    const deps = makeDeps({
      "/metagraph/registry-summary.json": { completeness: 0.42 },
    });
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "metagraph://registry/summary" },
      },
      { deps },
    );
    assert.deepEqual(JSON.parse(res.body.result.contents[0].text), {
      completeness: 0.42,
    });
  });

  test("resources/read rejects malformed / traversing uris with -32602", async () => {
    for (const uri of [
      "metagraph://subnet/../secrets",
      "metagraph://subnet/", // empty id
      "metagraph://bogus/1", // unknown type
      "https://evil.example/x", // wrong scheme
    ]) {
      const res = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri },
      });
      assert.equal(res.body.error.code, -32602, `expected -32602 for ${uri}`);
    }
  });
});

describe("MCP resources/subscribe + resources/unsubscribe (#4983 MCP half)", () => {
  test("resources/read on the live chain-stream resource degrades gracefully when CHAIN_FIREHOSE_HUB is unbound", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
    });
    const data = JSON.parse(res.body.result.contents[0].text);
    assert.equal(data.table, null);
    assert.match(data.message, /not bound/);
  });

  test("resources/read on the live chain-stream resource returns ChainFirehoseHub's latest payload", async () => {
    const firehose = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () =>
          new Response(
            JSON.stringify({
              payload: { table: "chain_events", block_number: 8608447 },
            }),
            { status: 200 },
          ),
      }),
    };
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
      },
      { env: { CHAIN_FIREHOSE_HUB: firehose } },
    );
    assert.deepEqual(JSON.parse(res.body.result.contents[0].text), {
      table: "chain_events",
      block_number: 8608447,
    });
  });

  test("resources/read on the live chain-stream resource reports 'no event observed yet' when the hub is cold", async () => {
    const firehose = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () =>
          new Response(JSON.stringify({ payload: null }), { status: 200 }),
      }),
    };
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
      },
      { env: { CHAIN_FIREHOSE_HUB: firehose } },
    );
    const data = JSON.parse(res.body.result.contents[0].text);
    assert.equal(data.table, null);
    assert.match(data.message, /no chain event observed yet/);
  });

  test("resources/subscribe rejects an unknown/non-subscribable uri with -32602", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/subscribe",
      params: { uri: "metagraph://registry/summary" },
    });
    assert.equal(res.body.error.code, -32602);
    assert.match(res.body.error.message, /not subscribable/);
  });

  test("resources/subscribe requires an Mcp-Session-Id header", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/subscribe",
      params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
    });
    assert.equal(res.body.error.code, -32602);
    assert.match(res.body.error.message, /Mcp-Session-Id/);
  });

  test("resources/subscribe reports resource_unavailable when MCP_SESSION_HUB is unbound", async () => {
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/subscribe",
        params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
      },
      { headers: { "mcp-session-id": A_SESSION_ID } },
    );
    assert.equal(res.body.error.code, -32602);
    assert.match(res.body.error.message, /not provisioned/);
  });

  test("resources/subscribe forwards to the session hub's /subscribe route and succeeds", async () => {
    const hub = fakeMcpSessionHubBinding();
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/subscribe",
        params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
      },
      {
        headers: { "mcp-session-id": A_SESSION_ID },
        env: { MCP_SESSION_HUB: hub },
      },
    );
    assert.deepEqual(res.body.result, {});
    assert.equal(hub.calls.length, 1);
    assert.match(hub.calls[0].url, /\/subscribe$/);
    assert.deepEqual(JSON.parse(hub.calls[0].init.body), {
      sessionId: A_SESSION_ID,
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    });
  });

  test("resources/subscribe surfaces a clear error when the session hub rejects the request", async () => {
    const hub = fakeMcpSessionHubBinding({
      "/subscribe": () => new Response(null, { status: 400 }),
    });
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/subscribe",
        params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
      },
      {
        headers: { "mcp-session-id": A_SESSION_ID },
        env: { MCP_SESSION_HUB: hub },
      },
    );
    assert.equal(res.body.error.code, -32602);
    assert.match(res.body.error.message, /Could not subscribe/);
  });

  test("resources/unsubscribe requires a uri", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/unsubscribe",
      params: {},
    });
    assert.equal(res.body.error.code, -32602);
    assert.match(res.body.error.message, /Missing required field: uri/);
  });

  test("resources/unsubscribe requires an Mcp-Session-Id header", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/unsubscribe",
      params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
    });
    assert.equal(res.body.error.code, -32602);
    assert.match(res.body.error.message, /Mcp-Session-Id/);
  });

  test("resources/unsubscribe reports resource_unavailable when MCP_SESSION_HUB is unbound", async () => {
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/unsubscribe",
        params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
      },
      { headers: { "mcp-session-id": A_SESSION_ID } },
    );
    assert.equal(res.body.error.code, -32602);
    assert.match(res.body.error.message, /not provisioned/);
  });

  test("resources/subscribe as a notification (no id) is a no-op — never calls the session hub, returns 202", async () => {
    const hub = fakeMcpSessionHubBinding();
    const res = await rpc(
      {
        jsonrpc: "2.0",
        method: "resources/subscribe",
        params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
      },
      {
        headers: { "mcp-session-id": A_SESSION_ID },
        env: { MCP_SESSION_HUB: hub },
      },
    );
    assert.equal(res.status, 202);
    assert.equal(res.body, null);
    assert.equal(hub.calls.length, 0);
  });

  test("resources/unsubscribe as a notification (no id) is a no-op — never calls the session hub, returns 202", async () => {
    const hub = fakeMcpSessionHubBinding();
    const res = await rpc(
      {
        jsonrpc: "2.0",
        method: "resources/unsubscribe",
        params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
      },
      {
        headers: { "mcp-session-id": A_SESSION_ID },
        env: { MCP_SESSION_HUB: hub },
      },
    );
    assert.equal(res.status, 202);
    assert.equal(res.body, null);
    assert.equal(hub.calls.length, 0);
  });

  test("resources/subscribe accepts metagraph://subnet/{netuid}/status (#6034)", async () => {
    const hub = fakeMcpSessionHubBinding();
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/subscribe",
        params: { uri: "metagraph://subnet/42/status" },
      },
      {
        headers: { "mcp-session-id": A_SESSION_ID },
        env: { MCP_SESSION_HUB: hub },
      },
    );
    assert.deepEqual(res.body.result, {});
    assert.deepEqual(JSON.parse(hub.calls[0].init.body), {
      sessionId: A_SESSION_ID,
      uri: "metagraph://subnet/42/status",
    });
  });

  test("resources/unsubscribe accepts metagraph://subnet/{netuid}/status (#6034)", async () => {
    const hub = fakeMcpSessionHubBinding();
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/unsubscribe",
        params: { uri: "metagraph://subnet/42/status" },
      },
      {
        headers: { "mcp-session-id": A_SESSION_ID },
        env: { MCP_SESSION_HUB: hub },
      },
    );
    assert.deepEqual(res.body.result, {});
    assert.match(hub.calls[0].url, /\/unsubscribe$/);
  });

  test("resources/read on subnet status returns live health overlay (#6034)", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: { uri: "metagraph://subnet/1/status" },
    });
    assert.equal(res.status, 200);
    const data = JSON.parse(res.body.result.contents[0].text);
    assert.equal(data.netuid, 1);
    assert.ok(data.summary);
    assert.ok(Array.isArray(data.surfaces));
  });

  test("resources/unsubscribe forwards to the session hub's /unsubscribe route and succeeds, even for a uri never subscribed to", async () => {
    const hub = fakeMcpSessionHubBinding();
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/unsubscribe",
        params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
      },
      {
        headers: { "mcp-session-id": A_SESSION_ID },
        env: { MCP_SESSION_HUB: hub },
      },
    );
    assert.deepEqual(res.body.result, {});
    assert.equal(hub.calls.length, 1);
    assert.match(hub.calls[0].url, /\/unsubscribe$/);
  });
});

describe("MCP prompts (#742)", () => {
  test("prompts/list returns >=3 recipes with arguments", async () => {
    const res = await rpc({ jsonrpc: "2.0", id: 1, method: "prompts/list" });
    const prompts = res.body.result.prompts;
    assert.ok(prompts.length >= 3);
    for (const p of prompts) {
      assert.ok(p.name && p.title && p.description);
      assert.ok(Array.isArray(p.arguments));
    }
    assert.ok(prompts.some((p: Row) => p.name === "integrate_with_subnet"));
  });

  test("prompts/get returns a user message referencing the tools", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "integrate_with_subnet", arguments: { netuid: 7 } },
    });
    const messages = res.body.result.messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].role, "user");
    assert.equal(messages[0].content.type, "text");
    assert.match(messages[0].content.text, /get_subnet/);
    assert.match(messages[0].content.text, /netuid: 7/);
  });

  test("prompts/get rejects a missing required argument with -32602", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "integrate_with_subnet", arguments: {} },
    });
    assert.equal(res.body.error.code, -32602);
  });

  test("prompts/get rejects an unknown prompt with -32602", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "does_not_exist", arguments: {} },
    });
    assert.equal(res.body.error.code, -32602);
  });
});

describe("MCP resources/prompts — branch coverage", () => {
  test("resources/list paginates with a cursor over a large catalog", async () => {
    // Each subnet contributes two list entries (overview + status, #6034),
    // plus FIXED_RESOURCES. Stub providers/schemas empty so the catalog size
    // is deterministic: 5 fixed + 2*70 = 145 → page1 full, page2 final.
    const subnets = Array.from({ length: 70 }, (_, i) => ({
      netuid: i,
      name: `SN${i}`,
    }));
    const deps = makeDeps({
      "/metagraph/subnets.json": { subnets },
      "/metagraph/providers.json": { providers: [] },
      "/metagraph/schemas/index.json": { schemas: [] },
    });
    const page1 = await rpc(
      { jsonrpc: "2.0", id: 1, method: "resources/list" },
      { deps },
    );
    assert.equal(page1.body.result.resources.length, 100);
    assert.equal(typeof page1.body.result.nextCursor, "string");
    const page2 = await rpc(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/list",
        params: { cursor: page1.body.result.nextCursor },
      },
      { deps },
    );
    assert.ok(page2.body.result.resources.length > 0);
    assert.equal(page2.body.result.nextCursor, undefined);
  });

  test("resources/list skips malformed index entries + uses fallbacks", async () => {
    const deps = makeDeps({
      // 1st subnet has no name (title fallback); 2nd has no netuid (skipped).
      "/metagraph/subnets.json": {
        subnets: [{ netuid: 0 }, { name: "no-netuid" }],
      },
      // 1st provider's slug comes from id; 2nd has no slug (skipped).
      "/metagraph/providers.json": {
        providers: [{ id: "by-id" }, { name: "no-slug" }],
      },
      // schema ids: from id fallback, with content_type, and an empty (skipped).
      "/metagraph/schemas/index.json": {
        schemas: [
          { id: "s1" },
          { surface_id: "s2", content_type: "text/yaml" },
          {},
        ],
      },
    });
    const res = await rpc(
      { jsonrpc: "2.0", id: 1, method: "resources/list" },
      { deps },
    );
    const uris = res.body.result.resources.map((r: Row) => r.uri);
    assert.ok(uris.includes("metagraph://subnet/0"));
    assert.ok(!uris.some((u: string) => u.includes("no-netuid")));
    assert.ok(uris.includes("metagraph://provider/by-id"));
    assert.ok(!uris.some((u: string) => u.includes("no-slug")));
    assert.ok(uris.includes("metagraph://schema/s1"));
    assert.ok(uris.includes("metagraph://schema/s2"));
  });

  test("resources/read returns provider + schema artifacts", async () => {
    const deps = makeDeps({
      "/metagraph/providers/datura.json": { slug: "datura", subnets: [] },
      "/metagraph/schemas/sn-6-openapi.json": {
        surface_id: "sn-6-openapi",
        openapi: "3.1.0",
      },
    });
    const prov = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "metagraph://provider/datura" },
      },
      { deps },
    );
    assert.deepEqual(JSON.parse(prov.body.result.contents[0].text), {
      slug: "datura",
      subnets: [],
    });
    const schema = await rpc(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: { uri: "metagraph://schema/sn-6-openapi" },
      },
      { deps },
    );
    assert.equal(
      JSON.parse(schema.body.result.contents[0].text).openapi,
      "3.1.0",
    );
  });

  test("resources/read rejects invalid provider/schema ids + non-string uri", async () => {
    for (const uri of [
      "metagraph://provider/has spaces",
      "metagraph://schema/bad!id",
    ]) {
      const res = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri },
      });
      assert.equal(res.body.error.code, -32602, `expected -32602 for ${uri}`);
    }
    const noUri = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: {},
    });
    assert.equal(noUri.body.error.code, -32602);
  });

  test("prompts/get treats an empty-string required arg as missing", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "find_subnet_for_task", arguments: { task: "" } },
    });
    assert.equal(res.body.error.code, -32602);
  });

  test("prompts/get builds the find_subnet + check_health recipes", async () => {
    const find = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: {
        name: "find_subnet_for_task",
        arguments: { task: "image generation" },
      },
    });
    assert.match(
      find.body.result.messages[0].content.text,
      /find_subnet_for_task/,
    );
    const health = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "prompts/get",
      params: { name: "check_health_and_fallbacks", arguments: { netuid: 7 } },
    });
    assert.match(
      health.body.result.messages[0].content.text,
      /get_subnet_health/,
    );
  });

  // #8383: the three new playbook prompts (evaluate/monitor/audit) --
  // find_subnet_for_task already existed and is covered above.
  test("prompts/get builds the evaluate_subnet_before_staking recipe", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: {
        name: "evaluate_subnet_before_staking",
        arguments: { netuid: 1, amount: 100 },
      },
    });
    const text = res.body.result.messages[0].content.text;
    assert.match(text, /get_subnet_health/);
    assert.match(text, /get_subnet_concentration/);
    assert.match(text, /get_subnet_stake_quote/);
    assert.match(text, /netuid: 1/);
    assert.match(text, /amount: 100/);
  });

  test("prompts/get's amount is optional for evaluate_subnet_before_staking", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: {
        name: "evaluate_subnet_before_staking",
        arguments: { netuid: 1 },
      },
    });
    assert.match(res.body.result.messages[0].content.text, /amount: <amount>/);
  });

  test("prompts/get rejects evaluate_subnet_before_staking with no netuid", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "evaluate_subnet_before_staking", arguments: {} },
    });
    assert.equal(res.body.error.code, -32602);
  });

  test("prompts/get builds the monitor_my_validator recipe", async () => {
    const hotkey = "5HbNZ77cXQXbUjXG3YLVBGk6N4WbtKtGQYAWLXd2aWa8fqGe";
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "monitor_my_validator", arguments: { hotkey } },
    });
    const text = res.body.result.messages[0].content.text;
    assert.match(text, /get_validator_detail/);
    assert.match(text, /get_validator_history/);
    assert.match(text, /get_validator_nominators/);
    assert.ok(text.includes(hotkey));
  });

  test("prompts/get rejects monitor_my_validator with no hotkey", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "monitor_my_validator", arguments: {} },
    });
    assert.equal(res.body.error.code, -32602);
  });

  test("prompts/get builds the audit_account_history recipe", async () => {
    const ss58 = "5HCFWvRqzSHWRPecN7q8J6c7aKQnrCZTMHstPv39xL1wgDHh";
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "audit_account_history", arguments: { ss58 } },
    });
    const text = res.body.result.messages[0].content.text;
    assert.match(text, /get_account /);
    assert.match(text, /get_account_transfers/);
    assert.match(text, /get_account_stake_moves/);
    assert.ok(text.includes(ss58));
  });

  test("prompts/get rejects audit_account_history with no ss58", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "prompts/get",
      params: { name: "audit_account_history", arguments: {} },
    });
    assert.equal(res.body.error.code, -32602);
  });
});

describe("MCP transport handling", () => {
  test("an unsupported method (e.g. PUT) is rejected with 405 and an Allow header listing GET/POST/DELETE", async () => {
    const res = await rpc(null, { method: "PUT" });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "GET, POST, DELETE, OPTIONS");
    assert.equal(res.body.error.code, -32600);
  });

  test("non-JSON body returns a parse error", async () => {
    const request = new Request(MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    const response = await handleMcpRequest(
      request,
      {} as unknown as Env,
      makeDeps(),
    );
    assert.equal(response.status, 400);
    const body = (await response.json()) as Row;
    assert.equal(body.error.code, -32700);
  });

  test("a batch processes each message and drops notifications", async () => {
    const res = await rpc([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ]);
    assert.ok(Array.isArray(res.body));
    assert.equal(res.body.length, 2);
    assert.equal(res.body[0].id, 1);
    assert.equal(res.body[1].id, 2);
  });

  test("a notification-only batch returns 202", async () => {
    const res = await rpc([
      { jsonrpc: "2.0", method: "notifications/initialized" },
    ]);
    assert.equal(res.status, 202);
  });

  test("a concurrently-dispatched mixed batch correlates responses by id, not position (#2060)", async () => {
    // Requests interleaved with notifications. The batch is now dispatched
    // concurrently (Promise.all), so correctness must hold via the JSON-RPC `id`
    // correlation regardless of completion order: every request id appears
    // exactly once and the notifications are dropped.
    const res = await rpc([
      { jsonrpc: "2.0", id: 10, method: "tools/list" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 20, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/cancelled" },
      { jsonrpc: "2.0", id: 30, method: "ping" },
    ]);
    assert.ok(Array.isArray(res.body));
    assert.equal(res.body.length, 3, "three requests → three responses");
    assert.deepEqual(
      res.body.map((r) => r.id).sort((a, b) => a - b),
      [10, 20, 30],
      "every request id is present exactly once",
    );
    // Each response is correlated to its own request by id (not by array slot).
    const byId = new Map(res.body.map((r) => [r.id, r]));
    assert.ok(Array.isArray(byId.get(10).result.tools), "id 10 → tools/list");
    assert.deepEqual(byId.get(20).result, {}, "id 20 → ping result");
    assert.deepEqual(byId.get(30).result, {}, "id 30 → ping result");
  });

  test("an empty batch is an invalid request", async () => {
    const res = await rpc([]);
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, -32600);
  });

  test("an oversized batch is rejected before processing messages", async () => {
    const calls: Row[] = [];
    const deps = {
      ...makeDeps(),
      readArtifact(_env: unknown, path: string) {
        calls.push(path as unknown as Row);
        return Promise.resolve({ ok: true, data: {} });
      },
    };
    const res = await rpc(
      Array.from({ length: MAX_MCP_BATCH_LENGTH + 1 }, (_, index) => ({
        jsonrpc: "2.0",
        id: index + 1,
        method: "tools/list",
      })),
      { deps },
    );
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, -32600);
    assert.match(res.body.error.message, /batch length exceeds/);
    assert.deepEqual(calls, []);
  });

  // Four faults wore one label. `bad_request` told a reader that something was
  // wrong with a POST and nothing about WHICH -- and 27 of them arrived from
  // real Claude clients in a week, undiagnosable. Each gate names itself now,
  // through the same header mechanism 429 already splits on.
  //
  // Driven through the real entry point rather than by handing mcpRefusalReason
  // a synthetic Response: what has to hold is that the GATES set the header, and
  // a unit test of the mapping cannot see whether they do.
  test("each 400 gate names its own refusal, so telemetry can tell them apart", async () => {
    const seen: Array<[string, string | null]> = [];

    const notJson = await handleMcpRequest(
      new Request(MCP_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      }),
      {} as unknown as Env,
      makeDeps(),
    );
    seen.push(["invalid_json", notJson.headers.get(MCP_REFUSAL_HEADER)]);

    const badVersion = await rpc(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { headers: { "mcp-protocol-version": "1999-01-01" } },
    );
    seen.push([
      "unsupported_protocol_version",
      badVersion.headers.get(MCP_REFUSAL_HEADER),
    ]);

    const empty = await rpc([]);
    seen.push(["empty_batch", empty.headers.get(MCP_REFUSAL_HEADER)]);

    const tooLong = await rpc(
      Array.from({ length: MAX_MCP_BATCH_LENGTH + 1 }, (_, index) => ({
        jsonrpc: "2.0",
        id: index + 1,
        method: "tools/list",
      })),
    );
    seen.push(["batch_too_large", tooLong.headers.get(MCP_REFUSAL_HEADER)]);

    for (const [expected, actual] of seen) {
      assert.equal(actual, expected);
      // And the label the recorder derives from it, which is the whole point.
      assert.equal(
        mcpRefusalReason(
          new Response(null, {
            status: 400,
            headers: { [MCP_REFUSAL_HEADER]: actual as string },
          }),
        ),
        expected,
      );
    }
  });

  test("an oversized decoded body is rejected before JSON parsing", async () => {
    const request = new Request(MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `"${"x".repeat(MAX_MCP_BODY_BYTES)}"`,
    });
    const response = await handleMcpRequest(
      request,
      {} as unknown as Env,
      makeDeps(),
    );
    assert.equal(response.status, 413);
    const body = (await response.json()) as Row;
    assert.equal(body.error.code, -32600);
  });

  test("a truthful, oversized Content-Length is rejected by the fast-path pre-check", async () => {
    const request = new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(MAX_MCP_BODY_BYTES + 1),
      },
      body: "{}",
    });
    const response = await handleMcpRequest(
      request,
      {} as unknown as Env,
      makeDeps(),
    );
    assert.equal(response.status, 413);
    const responseBody = (await response.json()) as Row;
    assert.equal(responseBody.error.code, -32600);
  });

  test("a POST with no body at all is rejected as invalid JSON, not treated as a valid empty request", async () => {
    const request = new Request(MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    assert.equal(request.body, null);
    const response = await handleMcpRequest(
      request,
      {} as unknown as Env,
      makeDeps(),
    );
    assert.equal(response.status, 400);
    const body = (await response.json()) as Row;
    assert.equal(body.error.code, -32700);
  });

  test("a malformed Content-Length is rejected before the oversized body is read", async () => {
    const request = new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "not-a-real-length",
      },
      body: `"${"x".repeat(MAX_MCP_BODY_BYTES)}"`,
    });
    const response = await handleMcpRequest(
      request,
      {} as unknown as Env,
      makeDeps(),
    );
    assert.equal(response.status, 400);
    assert.equal(request.bodyUsed, false);
    const body = (await response.json()) as Row;
    assert.equal(body.error.code, -32600);
    assert.equal(body.error.message, "Invalid Content-Length header.");
  });

  test("an oversized body is aborted mid-stream, never buffered to completion (regression: a missing/lying Content-Length must not force the whole body into memory first)", async () => {
    // Without a real upper bound, this stream would never end -- exactly the
    // shape of the actual DoS: an attacker doesn't send a big-but-finite
    // body, they send one with no natural end and let a buffer-then-check
    // implementation (the old `await request.text()`) keep draining it
    // forever. This body has NO content-length header at all (undici/fetch
    // never auto-sets one for a stream body), so the fast-path pre-check in
    // readLimitedMcpBody is a no-op here too -- the only thing that can stop
    // this is the reader loop cancelling once its running total crosses
    // MAX_MCP_BODY_BYTES.
    const CHUNK_BYTES = 8 * 1024;
    let bytesProduced = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        if (cancelled) return;
        bytesProduced += CHUNK_BYTES;
        controller.enqueue(new Uint8Array(CHUNK_BYTES).fill(0x78));
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request(MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: stream,
      duplex: "half",
    } as unknown as RequestInit);

    const response = await handleMcpRequest(
      request,
      {} as unknown as Env,
      makeDeps(),
    );

    assert.equal(response.status, 413);
    assert.equal(cancelled, true);
    // A few chunks of overshoot past the limit is expected (the loop only
    // notices *after* a chunk lands); draining indefinitely would mean the
    // fix regressed back to buffer-then-check.
    assert.ok(
      bytesProduced < MAX_MCP_BODY_BYTES + CHUNK_BYTES * 4,
      `expected the stream to be cancelled shortly after crossing the limit, but ${bytesProduced} bytes were produced before cancellation`,
    );
  });

  test("the MCP rate limiter also covers GET and DELETE before session routing", async () => {
    for (const method of ["GET", "DELETE"]) {
      const hub = fakeMcpSessionHubBinding();
      const response = await handleMcpRequest(
        new Request(MCP_URL, {
          method,
          headers: { "mcp-session-id": A_SESSION_ID },
        }),
        {
          MCP_SESSION_HUB: hub,
          MCP_RATE_LIMITER: {
            async limit() {
              return { success: false };
            },
          },
        } as unknown as Env,
        makeDeps(),
      );
      assert.equal(response.status, 429);
      assert.equal(hub.calls.length, 0);
    }
  });

  // Minimal KV double for the api-key lookup cache (each suite defines its own,
  // matching tests/tiered-rate-limit.test.ts).
  function createFakeKv() {
    const store = new Map<string, string>();
    return {
      async get(key: string, options?: { type?: string }) {
        if (!store.has(key)) return null;
        const raw = store.get(key)!;
        return options?.type === "json" ? JSON.parse(raw) : raw;
      },
      async put(key: string, value: string) {
        store.set(key, value);
      },
    };
  }

  // #9414: the cost-weighted quota is spent AFTER the body is parsed, because
  // only then is it known which tools were asked for -- every MCP call shares
  // the pathname `/mcp`, which prices at the `edge` catch-all. An exhausted
  // quota must still refuse, and must say which ceiling did it.
  test.each(["direct", "bridge"])(
    "an exhausted daily quota refuses the %s call after the body is priced",
    async (mode) => {
      const spends: { cost: number }[] = [];
      const env = {
        METAGRAPH_CONTROL: createFakeKv(),
        API_KEY_LOOKUP_INTERNAL_TOKEN: "test-lookup-token",
        MCP_RATE_LIMITER: {
          async limit() {
            return { success: true };
          },
        },
        MCP_RATE_LIMITER_PAID: {
          async limit() {
            return { success: true };
          },
        },
        MCP_RATE_LIMITER_KEYED: {
          async limit() {
            return { success: true };
          },
        },
        DATA_API: {
          fetch: async (request: Request) => {
            const path = new URL(request.url).pathname;
            if (path === "/api/v1/internal/keys/quota") {
              spends.push(JSON.parse(await request.clone().text()));
              return new Response(
                JSON.stringify({
                  allowed: false,
                  used: 250000,
                  limit: 250000,
                  remaining: 0,
                  resetAt: "2026-08-05T00:00:00.000Z",
                }),
                { status: 200 },
              );
            }
            return new Response(
              JSON.stringify({
                keyId: "key_fixture",
                managed: true,
                valid: true,
                code: "VALID",
                tier: "paid",
                accountId: "42",
              }),
              { status: 200 },
            );
          },
        },
      } as unknown as Env;

      const response = await handleMcpRequest(
        new Request(MCP_URL, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer mg_aValidOpaqueUnkeyGeneratedSuffix",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params:
              mode === "direct"
                ? { name: "ask", arguments: { question: "hi" } }
                : {
                    name: "invoke_tool",
                    arguments: { name: "ask", arguments: { question: "hi" } },
                  },
          }),
        }),
        env,
        makeDeps(),
      );

      assert.equal(response.status, 429);
      const body = (await response.json()) as Row;
      assert.match(body.error.message, /Daily MCP quota exhausted/);
      // Priced by the TOOL, not the transport: `ask` is the ai family (25),
      // where `/mcp` alone would have debited the edge catch-all's 1.
      assert.deepEqual(
        spends.map((s) => s.cost),
        [25],
      );
    },
  );

  test("the MCP rate limiter is enforced before body parsing", async () => {
    let rateLimitKey;
    const request = new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.7",
      },
      body: "{not json",
    });
    const response = await handleMcpRequest(
      request,
      {
        MCP_RATE_LIMITER: {
          async limit({ key }: { key: string }) {
            rateLimitKey = key;
            return { success: false };
          },
        },
      } as unknown as Env,
      makeDeps(),
    );
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "60");
    // The rate-limit hints must be readable by a cross-origin browser client.
    assert.equal(
      response.headers.get("access-control-expose-headers"),
      EXPOSED_RESPONSE_HEADERS_VALUE,
    );
    // #8520: the tiered limiter namespaces the anonymous key under the "mcp:"
    // prefix so it never collides with another surface sharing the binding.
    assert.equal(rateLimitKey, "mcp:203.0.113.7");
    const body = (await response.json()) as Row;
    assert.match(body.error.message, /Too many MCP requests/);
  });

  test("handleMcpRequest defaults deps to an empty object", async () => {
    const request = new Request(MCP_URL, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    const response = await handleMcpRequest(request, {} as unknown as Env);
    assert.equal(response.status, 200);
  });

  describe("MCP-Protocol-Version header (#4983 MCP half)", () => {
    test("an absent header is accepted (assumed 2025-03-26 per spec, not rejected)", async () => {
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
      assert.equal(res.status, 200);
    });

    test("a recognized header value is accepted", async () => {
      const res = await rpc(
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { headers: { "mcp-protocol-version": MCP_PROTOCOL_VERSIONS[0] } },
      );
      assert.equal(res.status, 200);
    });

    test("an unrecognized header value is rejected with 400", async () => {
      const res = await rpc(
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { headers: { "mcp-protocol-version": "1999-01-01" } },
      );
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, -32600);
      assert.match(res.body.error.message, /Unsupported MCP-Protocol-Version/);
    });
  });

  describe("Mcp-Session-Id minting on initialize (#4983 MCP half)", () => {
    test("a successful initialize response mints a fresh Mcp-Session-Id response header", async () => {
      const res = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: MCP_PROTOCOL_VERSIONS[0] },
      });
      assert.equal(res.status, 200);
      const sessionId = res.headers.get("mcp-session-id");
      assert.match(
        sessionId as string,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    });

    test("two separate initialize calls mint two DIFFERENT session ids", async () => {
      const first = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      });
      const second = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      });
      assert.notEqual(
        first.headers.get("mcp-session-id"),
        second.headers.get("mcp-session-id"),
      );
    });

    test("a non-initialize method never mints a session id", async () => {
      const res = await rpc({ jsonrpc: "2.0", id: 1, method: "ping" });
      assert.equal(res.headers.get("mcp-session-id"), null);
    });

    test("initialize inside a batch never mints a session id (legacy-array path predates sessions)", async () => {
      const res = await rpc([
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      ]);
      assert.equal(res.headers.get("mcp-session-id"), null);
    });
  });

  describe("GET /mcp — the SSE push stream (#4983 MCP half)", () => {
    // 405, not 400. The Streamable HTTP transport names 405 as the sanctioned
    // "this endpoint offers no SSE stream": a conformant client reads it as
    // "POST-only, fine" and carries on, where any other non-2xx is a transport
    // error that tears the connection down and starts a reconnect loop.
    test("without an Mcp-Session-Id header, answers 405 rather than a transport error", async () => {
      const res = await rpc(null, { method: "GET" });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("allow"), "POST, DELETE, OPTIONS");
      assert.equal(res.body.error.code, -32600);
      assert.match(res.body.error.message, /Mcp-Session-Id/);
    });

    test("with a malformed Mcp-Session-Id header, answers 405", async () => {
      const res = await rpc(null, {
        method: "GET",
        headers: { "mcp-session-id": "has a space" },
      });
      assert.equal(res.status, 405);
    });

    test("with an unrecognized MCP-Protocol-Version header, rejects with 400 before checking the session", async () => {
      const res = await rpc(null, {
        method: "GET",
        headers: { "mcp-protocol-version": "1999-01-01" },
      });
      assert.equal(res.status, 400);
      assert.match(res.body.error.message, /Unsupported MCP-Protocol-Version/);
    });

    test("with a valid session id but MCP_SESSION_HUB unbound, degrades to 405", async () => {
      const res = await rpc(null, {
        method: "GET",
        headers: { "mcp-session-id": A_SESSION_ID },
        env: {} as unknown as Env,
      });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get("allow"), "POST, OPTIONS");
    });

    // The sequence an MCP client actually performs, and the one that used to fail:
    // initialize, then open the push channel with the id it just received. A session
    // was known to the hub only from resources/subscribe, so this GET always missed —
    // and its answer, 405, is one a conformant client may treat as "no SSE stream,
    // ever", after which it never re-opens the channel and every
    // notifications/resources/updated goes to nobody.
    test("initialize registers the session, so the GET that follows it opens a stream", async () => {
      const hub = fakeMcpSessionHubBinding();
      const env = { MCP_SESSION_HUB: hub } as unknown as Env;

      const init = await rpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "t", version: "1" },
          },
        },
        { env },
      );
      const sessionId = init.headers.get("mcp-session-id");
      assert.ok(sessionId, "initialize must hand back a session id");

      // Registered BEFORE the id reached the client — registering afterwards is a race
      // the client wins by opening the stream on the next tick.
      const registered = hub.calls.filter((c: Row) =>
        String(c.url).includes("/register"),
      );
      assert.equal(registered.length, 1);
      assert.equal(
        JSON.parse(String((registered[0].init as RequestInit).body)).sessionId,
        sessionId,
      );

      const stream = await handleMcpRequest(
        new Request(MCP_URL, {
          method: "GET",
          headers: { "mcp-session-id": sessionId },
        }),
        env,
      );
      assert.equal(stream.status, 200);
      await stream.body?.cancel();
    });

    test("an initialize that mints no session id registers nothing", async () => {
      // Registration is driven by the header mintMcpSessionHeaderIfNeeded produced,
      // not by "the body said initialize" — so every case it excludes (a batch, which
      // predates the session concept; a failed negotiation) creates no hub state for
      // an id the client never received.
      const hub = fakeMcpSessionHubBinding();
      const res = await rpc(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "t", version: "1" },
            },
          },
        ],
        { env: { MCP_SESSION_HUB: hub } as unknown as Env },
      );
      assert.equal(res.headers.get("mcp-session-id"), null);
      assert.deepEqual(
        hub.calls.filter((c: Row) => String(c.url).includes("/register")),
        [],
      );
    });

    test("an unreachable hub costs the push channel, not the initialize", async () => {
      const hub = {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async () => {
            throw new Error("hub unreachable");
          },
        }),
      };
      const res = await rpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "t", version: "1" },
          },
        },
        { env: { MCP_SESSION_HUB: hub } as unknown as Env },
      );
      assert.equal(res.status, 200);
      assert.ok(res.headers.get("mcp-session-id"), "the session still exists");
    });

    test("with MCP_SESSION_HUB bound, forwards to the session's /stream route and streams the response through", async () => {
      const hub = fakeMcpSessionHubBinding();
      const request = new Request(MCP_URL, {
        method: "GET",
        headers: { "mcp-session-id": A_SESSION_ID },
      });
      const response = await handleMcpRequest(request, {
        MCP_SESSION_HUB: hub,
      } as unknown as Env);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/event-stream");
      // #5545: SSE responses must carry nosniff like every other builder.
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(hub.calls.length, 1);
      assert.match(hub.calls[0].url, /\/stream\?sessionId=/);
      assert.match(
        hub.calls[0].url,
        new RegExp(encodeURIComponent(A_SESSION_ID)),
      );
    });

    // #8632: the reported symptom. Opening https://api.metagraph.sh/mcp in a
    // browser is how most people first meet this endpoint, and the error they
    // got told them to "obtain a session id from the initialize response" --
    // advice that then 404s, because a session is only registered with the hub
    // by resources/subscribe. These pin the message actually being actionable.
    test("a bare GET (no session) says this is not a browsable URL", async () => {
      const res = await rpc(null, { method: "GET" });
      assert.equal(res.status, 405);
      assert.match(res.body.error.message, /not a browsable endpoint/);
    });

    test("a bare GET names the FULL precondition, not just the header", async () => {
      const res = await rpc(null, { method: "GET" });
      const message = res.body.error.message as string;
      // Naming initialize alone is what sent people down the dead end.
      assert.match(message, /resources\/subscribe/);
      assert.match(message, /initialize/);
      assert.match(message, /metagraph:\/\/chain\/stream/);
      // And it should say where everything else lives, since GET is the odd one.
      assert.match(message, /POST/);
    });

    test("an unregistered session does NOT advise re-running initialize alone", async () => {
      // initialize mints the id but does not register it, so that advice loops
      // forever. The message must point at the missing subscribe step.
      const hub = fakeMcpSessionHubBinding({
        "/stream": () => new Response(null, { status: 404 }),
      });
      const response = await handleMcpRequest(
        new Request(MCP_URL, {
          method: "GET",
          headers: { "mcp-session-id": A_SESSION_ID },
        }),
        { MCP_SESSION_HUB: hub } as unknown as Env,
      );
      const body = (await response.json()) as Row;
      assert.match(body.error.message, /resources\/subscribe/);
      assert.doesNotMatch(body.error.message, /call initialize again/);
    });

    // The 409 pass-through is gone with the refusal that produced it: a second
    // GET now TAKES OVER the channel rather than being refused, so `/stream`
    // answers 200 or 404 and nothing else. Its test stubbed a 409 the hub can
    // no longer return -- a state production cannot reach, asserted anyway.
    //
    // What replaces it is the property that actually matters and held either
    // way: whatever the hub declines with, the client is told what to DO about
    // it, and never handed the hub's own internal body.
    test("any decline from the session hub is a 405 that names the missing step", async () => {
      for (const status of [404, 409, 500]) {
        const hub = fakeMcpSessionHubBinding({
          "/stream": () =>
            new Response(JSON.stringify({ error: "internal detail" }), {
              status,
            }),
        });
        const request = new Request(MCP_URL, {
          method: "GET",
          headers: { "mcp-session-id": A_SESSION_ID },
        });
        const response = await handleMcpRequest(request, {
          MCP_SESSION_HUB: hub,
        } as unknown as Env);
        assert.equal(response.status, 405, `hub ${status}`);
        assert.equal(response.headers.get("allow"), "POST, DELETE, OPTIONS");
        const body = (await response.json()) as Row;
        assert.match(body.error.message, /resources\/subscribe/);
        assert.doesNotMatch(
          body.error.message,
          /internal detail/,
          "the hub's own body never reaches a client",
        );
      }
    });

    // The canonical initialize-then-GET sequence ALWAYS lands here, because a
    // session is only registered with the hub by resources/subscribe. Answering it
    // with 404 made every spec-following client take a transport error within a
    // second of connecting; 405 is the transport's own word for "no stream here".
    test("an unregistered session answers 405, not a transport error", async () => {
      const hub = fakeMcpSessionHubBinding({
        "/stream": () => new Response(null, { status: 404 }),
      });
      const request = new Request(MCP_URL, {
        method: "GET",
        headers: { "mcp-session-id": A_SESSION_ID },
      });
      const response = await handleMcpRequest(request, {
        MCP_SESSION_HUB: hub,
      } as unknown as Env);
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "POST, DELETE, OPTIONS");
      const body = (await response.json()) as Row;
      assert.match(
        body.error.message,
        /No stream is open for this Mcp-Session-Id/,
      );
    });
  });

  describe("DELETE /mcp — explicit session termination (#4983 MCP half)", () => {
    test("an unsupported protocol version is refused before terminating the session", async () => {
      const hub = fakeMcpSessionHubBinding();
      const env = { MCP_SESSION_HUB: hub } as unknown as Env;
      const snapshots = [];
      for (const method of ["GET", "DELETE"]) {
        const response = await handleMcpRequest(
          new Request(MCP_URL, {
            method,
            headers: {
              "mcp-session-id": A_SESSION_ID,
              "mcp-protocol-version": "1999-01-01",
            },
          }),
          env,
        );
        assert.equal(response.status, 400);
        snapshots.push({
          headers: [...response.headers],
          body: await response.text(),
        });
      }
      assert.deepEqual(snapshots[1], snapshots[0]);
      assert.equal(hub.calls.length, 0);
      assert.match(snapshots[0].body, /Unsupported MCP-Protocol-Version/);
    });

    test.each([null, "", ...MCP_PROTOCOL_VERSIONS])(
      "supported and absent protocol versions retain DELETE behavior (%j)",
      async (version) => {
        const hub = fakeMcpSessionHubBinding();
        const headers: Record<string, string> = {
          "mcp-session-id": A_SESSION_ID,
        };
        if (version !== null) headers["mcp-protocol-version"] = version;
        const response = await handleMcpRequest(
          new Request(MCP_URL, {
            method: "DELETE",
            headers,
          }),
          { MCP_SESSION_HUB: hub } as unknown as Env,
        );
        assert.equal(response.status, 204);
        assert.equal(hub.calls.length, 1);
        assert.deepEqual(JSON.parse(hub.calls[0].init.body), {
          sessionId: A_SESSION_ID,
        });
      },
    );

    test("without an Mcp-Session-Id header, rejects with 400", async () => {
      const res = await rpc(null, { method: "DELETE" });
      assert.equal(res.status, 400);
      assert.match(res.body.error.message, /Mcp-Session-Id/);
    });

    test("with a valid session id but MCP_SESSION_HUB unbound, degrades to 405", async () => {
      const res = await rpc(null, {
        method: "DELETE",
        headers: { "mcp-session-id": A_SESSION_ID },
      });
      assert.equal(res.status, 405);
    });

    test("with MCP_SESSION_HUB bound, forwards to the session's /terminate route and returns 204", async () => {
      const hub = fakeMcpSessionHubBinding();
      const request = new Request(MCP_URL, {
        method: "DELETE",
        headers: { "mcp-session-id": A_SESSION_ID },
      });
      const response = await handleMcpRequest(request, {
        MCP_SESSION_HUB: hub,
      } as unknown as Env);
      assert.equal(response.status, 204);
      assert.equal(hub.calls.length, 1);
      assert.match(hub.calls[0].url, /\/terminate$/);
      assert.equal(hub.calls[0].init.method, "POST");
      assert.deepEqual(JSON.parse(hub.calls[0].init.body), {
        sessionId: A_SESSION_ID,
      });
    });

    test("a 404 from the session hub (unknown session) passes through as 404", async () => {
      const hub = fakeMcpSessionHubBinding({
        "/terminate": () => new Response(null, { status: 404 }),
      });
      const request = new Request(MCP_URL, {
        method: "DELETE",
        headers: { "mcp-session-id": A_SESSION_ID },
      });
      const response = await handleMcpRequest(request, {
        MCP_SESSION_HUB: hub,
      } as unknown as Env);
      assert.equal(response.status, 404);
      const body = (await response.json()) as Row;
      assert.match(body.error.message, /No such MCP session/);
    });
  });
});

describe("MCP tools (injected deps)", () => {
  const deps = makeDeps(
    {
      "/metagraph/search.json": {
        documents: [
          {
            type: "subnet",
            netuid: 7,
            slug: "allways",
            title: "Allways",
            subtitle: "Bitcoin data",
            tokens: ["bitcoin", "data", "api"],
          },
          {
            type: "subnet",
            netuid: 12,
            slug: "compute",
            title: "Compute",
            subtitle: "GPU compute",
            tokens: ["gpu", "compute"],
          },
          {
            type: "provider",
            netuid: null,
            slug: "p",
            title: "Provider",
            tokens: ["bitcoin"],
          },
        ],
      },
      "/metagraph/agent-catalog.json": {
        subnets: [
          {
            netuid: 7,
            slug: "allways",
            name: "Allways",
            categories: ["bitcoin", "data"],
            service_kinds: ["subnet-api", "openapi"],
            callable_count: 13,
            integration_readiness: 100,
          },
          {
            netuid: 12,
            slug: "compute",
            name: "Compute",
            categories: ["gpu"],
            service_kinds: ["subnet-api"],
            callable_count: 0,
          },
        ],
      },
      "/metagraph/agent-catalog/7.json": {
        netuid: 7,
        services: [{ surface_id: "7:subnet-api:allways", kind: "subnet-api" }],
      },
      "/metagraph/agent-resources.json": {
        summary: { subnet_count: 2, callable_service_count: 13 },
        copyable_agent: { url: "https://api.metagraph.sh/agent.md" },
        mcp: { endpoint: "https://api.metagraph.sh/mcp", tools: [] },
        resources: [{ id: "agent", kind: "agent" }],
      },
      "/metagraph/overview/7.json": { netuid: 7, name: "Allways" },
      "/metagraph/health/subnets/7.json": {
        netuid: 7,
        summary: { status: "ok" },
      },
      "/metagraph/schemas/7:subnet-api:allways.json": {
        surface_id: "7:subnet-api:allways",
        openapi: "3.1.0",
      },
      "/metagraph/registry-summary.json": { completeness: 0.42 },
      "/metagraph/coverage-depth.json": {
        schema_version: 1,
        generated_at: "1970-01-01T00:00:00.000Z",
        coverage_depth_version: 1,
        rows: [
          {
            netuid: 7,
            slug: "allways",
            name: "Allways",
            tier: "machine-usable",
            score: 77,
            priority_score: 86,
            agent_status: "callable",
            blocker_level: "none",
            top_gap_codes: ["missing-fixture", "partial-schema-coverage"],
            top_gaps: [
              {
                code: "missing-fixture",
                severity: "missing-data",
                field: "fixtures",
                next_action: "capture a sanitized fixture",
              },
              {
                code: "partial-schema-coverage",
                severity: "missing-data",
                field: "schemas",
                next_action: "capture remaining schemas",
              },
            ],
            recommended_next_action: "capture a sanitized fixture",
            dimensions: {
              callable_service_count: 13,
              service_kinds: ["openapi", "subnet-api"],
              schema_service_count: 12,
              schema_missing_count: 1,
              fixture_available_count: 0,
              fixture_status_counts: { missing: 13 },
              example_count: 0,
              sdk_count: 0,
              candidate_operational_count: 3,
              official_surface_count: 0,
              provider_claimed_surface_count: 15,
            },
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
            top_gaps: [
              {
                code: "missing-callable-service",
                severity: "missing-data",
                field: "surfaces",
                next_action: "find an official callable surface",
              },
            ],
            recommended_next_action: "find an official callable surface",
            dimensions: {
              callable_service_count: 0,
              service_kinds: [],
              schema_service_count: 0,
              schema_missing_count: 0,
              fixture_available_count: 0,
              fixture_status_counts: {},
              example_count: 0,
              sdk_count: 0,
              candidate_operational_count: 0,
              official_surface_count: 0,
              provider_claimed_surface_count: 0,
            },
          },
        ],
        ranked_queue: [
          {
            rank: 1,
            netuid: 7,
            tier: "machine-usable",
            score: 77,
            priority_score: 86,
            severity: "missing-data",
            top_gap_codes: ["missing-fixture", "partial-schema-coverage"],
            recommended_next_action: "capture a sanitized fixture",
          },
          {
            rank: 2,
            netuid: 31,
            tier: "missing-interface",
            score: 18,
            priority_score: 67,
            severity: "missing-data",
            top_gap_codes: ["missing-callable-service"],
            recommended_next_action: "find an official callable surface",
          },
        ],
      },
      "/metagraph/rpc/pools.json": {
        // The published artifact spells `pools` as an ARRAY -- five of them on
        // /metagraph/rpc/pools.json -- so the fixture the bulk of these tests
        // run against spells it that way too. It was an object keyed by pool
        // index, a shape no artifact serves, and that disagreement is exactly
        // what let #10782 empty `get_best_rpc_endpoint` against the real
        // artifact with every test in this file still green. The object
        // spelling is accepted too, and is still covered below.
        pools: [
          {
            endpoints: [
              {
                id: "a",
                url: "wss://a.example",
                provider: "x",
                kind: "subtensor-rpc",
                auth_required: false,
                public_safe: true,
                score: 90,
                pool_eligible: true,
                latency_ms: 120,
              },
              {
                id: "b",
                url: "wss://b.example",
                provider: "y",
                kind: "subtensor-rpc",
                auth_required: false,
                public_safe: true,
                score: 95,
                pool_eligible: true,
                latency_ms: 80,
              },
              {
                id: "c",
                url: "wss://c.example",
                provider: "z",
                kind: "subtensor-rpc",
                auth_required: false,
                public_safe: true,
                score: 99,
                pool_eligible: false,
              },
            ],
          },
          // Same physical endpoint 'b' also appears in a second pool — must be
          // deduped, not returned twice.
          {
            endpoints: [
              {
                id: "b",
                url: "wss://b.example",
                provider: "y",
                kind: "subtensor-wss",
                auth_required: false,
                public_safe: true,
                score: 95,
                pool_eligible: true,
                latency_ms: 80,
              },
            ],
          },
        ],
      },
    },
    {
      [KV_HEALTH_RPC_POOL]: {
        endpoints: [
          { id: "b", status: "ok", latency_ms: 70, consecutive_failures: 0 },
        ],
      },
    },
  );

  test("search_subnets ranks subnet documents by term overlap", async () => {
    const res = await callTool(
      "search_subnets",
      { query: "bitcoin data", limit: 5 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.results[0].netuid, 7);
    assert.ok(out.results[0].url.includes("/api/v1/subnets/7/overview"));
    assert.ok(out.results.every((r: Row) => r.netuid !== null));
    // Pagination envelope mirrors list_subnets: total/cursor/limit/next_cursor.
    assert.equal(out.total, 1);
    assert.equal(out.count, 1);
    assert.equal(out.cursor, 0);
    assert.equal(out.limit, 5);
    assert.equal(out.next_cursor, null);
  });

  test("search_subnets clamps the limit and reports zero matches", async () => {
    const res = await callTool(
      "search_subnets",
      { query: "nonexistentxyz", limit: 999 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.count, 0);
    assert.equal(out.total, 0);
    assert.equal(out.next_cursor, null);
    // An out-of-range limit clamps to the 50 max, not the raw 999.
    assert.equal(out.limit, 50);
  });

  test("search_subnets limit:0 falls back to the default, not a single result", async () => {
    // tools/call does not enforce inputSchema `minimum:1`, so limit:0 reaches
    // clampLimit. It must fall back to the default (10), not clamp up to 1 — a
    // query matching two subnets returns both, not one.
    const res = await callTool(
      "search_subnets",
      { query: "data compute", limit: 0 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.ok(
      out.results.length >= 2,
      `expected >=2 results (fallback), got ${out.results.length}`,
    );
  });

  test("search_subnets malformed limit values fall back to the default", async () => {
    // tools/call passes raw JSON arguments to handlers, so clampLimit must not
    // coerce schema-invalid values like true or "1" into a one-result limit.
    for (const limit of [true, "1", [1], { toString: null }]) {
      const res = await callTool(
        "search_subnets",
        { query: "data compute", limit },
        { deps },
      );
      const out = res.body.result.structuredContent;
      assert.ok(
        out.results.length >= 2,
        `expected fallback for limit ${JSON.stringify(limit)}, got ${out.results.length}`,
      );
    }
  });

  test("search_subnets requires a non-empty query", async () => {
    const res = await callTool("search_subnets", { query: "   " }, { deps });
    assert.equal(res.body.result.isError, true);
    assert.ok(res.body.result.content[0].text.includes("query"));
  });

  test("find_subnets_by_capability returns only callable subnets", async () => {
    const res = await callTool(
      "find_subnets_by_capability",
      { capability: "bitcoin" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.count, 1);
    assert.equal(out.results[0].netuid, 7);
    // integration_readiness is surfaced so agents can rank/filter buildability
    assert.equal(
      typeof out.results[0].integration_readiness,
      "number",
      "find_subnets_by_capability results must carry integration_readiness",
    );
    // Pagination envelope mirrors list_subnets: total/cursor/limit/next_cursor.
    assert.equal(out.total, 1);
    assert.equal(out.cursor, 0);
    assert.equal(out.limit, 10);
    assert.equal(out.next_cursor, null);
  });

  test("find_subnets_by_capability with no match returns empty", async () => {
    const res = await callTool(
      "find_subnets_by_capability",
      { capability: "gpu" },
      { deps },
    );
    // netuid 12 has gpu but callable_count 0 -> excluded
    const out = res.body.result.structuredContent;
    assert.equal(out.count, 0);
    assert.equal(out.total, 0);
    assert.equal(out.next_cursor, null);
  });

  test("get_subnet returns the overview artifact", async () => {
    const res = await callTool("get_subnet", { netuid: 7 }, { deps });
    assert.equal(res.body.result.structuredContent.netuid, 7);
  });

  test("get_subnet rejects a non-integer netuid", async () => {
    const res = await callTool("get_subnet", { netuid: "seven" }, { deps });
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet maps a missing artifact to a clean not_found (no R2 key leak)", async () => {
    const res = await callTool("get_subnet", { netuid: 999 }, { deps });
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.ok(text.includes("not_found"));
    // Must not echo the internal artifact path / R2 key.
    assert.equal(text.includes("/metagraph/overview/999.json"), false);
    assert.equal(text.includes("latest/"), false);
    // Machine-readable error code for agents to branch on.
    assert.equal(res.body.result.structuredContent.error.code, "not_found");
  });

  test("get_subnet_detail merges the live economics row onto the raw structural record", async () => {
    const localDeps = makeDeps({
      "/metagraph/subnets/7.json": {
        schema_version: 1,
        subnet: { netuid: 7, slug: "allways", name: "Allways", tempo: 360 },
        surfaces: [],
        endpoints: [],
        gaps: [],
      },
      "/metagraph/economics.json": {
        schema_version: 1,
        summary: { with_economics_count: 1 },
        subnets: [{ netuid: 7, registration_cost_tao: 0.5, open_slots: 3 }],
      },
    });
    const res = await callTool(
      "get_subnet_detail",
      { netuid: 7 },
      { deps: localDeps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet.netuid, 7);
    assert.equal(out.subnet.tempo, 360);
    assert.equal(out.economics.open_slots, 3);
  });

  test("get_subnet_detail omits economics when no live row exists for the netuid", async () => {
    const localDeps = makeDeps({
      "/metagraph/subnets/7.json": {
        schema_version: 1,
        subnet: { netuid: 7, slug: "allways", name: "Allways" },
      },
      "/metagraph/economics.json": {
        schema_version: 1,
        summary: {},
        subnets: [],
      },
    });
    const res = await callTool(
      "get_subnet_detail",
      { netuid: 7 },
      { deps: localDeps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet.netuid, 7);
    assert.equal("economics" in out, false);
  });

  test("get_subnet_detail network:test reads the testnet key and skips the mainnet economics overlay (#8228)", async () => {
    const localDeps = makeDeps({
      // Same netuid on both networks, deliberately different records: testnet
      // netuids are independent of mainnet netuids.
      "/metagraph/subnets/7.json": {
        schema_version: 1,
        subnet: { netuid: 7, slug: "allways", name: "MAINNET Allways" },
      },
      "/metagraph/testnet/subnets/7.json": {
        schema_version: 1,
        subnet: {
          netuid: 7,
          slug: "sn-7",
          name: "TESTNET subnet 7",
          economics: { alpha_price_tao: 0.25 },
        },
      },
      "/metagraph/economics.json": {
        schema_version: 1,
        summary: { with_economics_count: 1 },
        subnets: [{ netuid: 7, open_slots: 3 }],
      },
    });
    const res = await callTool(
      "get_subnet_detail",
      { netuid: 7, network: "test" },
      { deps: localDeps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet.name, "TESTNET subnet 7");
    // The mainnet live-KV economics overlay must NOT be attached to a testnet
    // record -- it would report finney numbers against a testnet subnet.
    assert.equal("economics" in out, false);
    // Testnet's own chain economics still ride along inside the record.
    assert.equal(out.subnet.economics.alpha_price_tao, 0.25);
  });

  test("get_subnet_detail network:finney is identical to omitting network (#8228)", async () => {
    const localDeps = makeDeps({
      "/metagraph/subnets/7.json": {
        schema_version: 1,
        subnet: { netuid: 7, slug: "allways", name: "MAINNET Allways" },
      },
      "/metagraph/economics.json": {
        schema_version: 1,
        summary: { with_economics_count: 1 },
        subnets: [{ netuid: 7, open_slots: 3 }],
      },
    });
    const explicit = await callTool(
      "get_subnet_detail",
      { netuid: 7, network: "finney" },
      { deps: localDeps },
    );
    const implicit = await callTool(
      "get_subnet_detail",
      { netuid: 7 },
      { deps: localDeps },
    );
    assert.deepEqual(
      explicit.body.result.structuredContent,
      implicit.body.result.structuredContent,
    );
    assert.equal(
      explicit.body.result.structuredContent.economics.open_slots,
      3,
    );
  });

  test("get_subnet_detail maps a missing artifact to a clean not_found", async () => {
    const res = await callTool("get_subnet_detail", { netuid: 999 }, { deps });
    assert.equal(res.body.result.isError, true);
    assert.equal(res.body.result.structuredContent.error.code, "not_found");
  });

  test("get_subnet_detail rejects a non-integer netuid", async () => {
    const res = await callTool(
      "get_subnet_detail",
      { netuid: "seven" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_health is live-only — ignores the static artifact, reports unknown when the live store is cold", async () => {
    // `deps` carries a static /metagraph/health/subnets/7.json (summary.status
    // "ok"), but current health is live-only: the retired static artifact must
    // never be served, so a cold live store yields `unknown`, not stale "ok".
    const res = await callTool("get_subnet_health", { netuid: 7 }, { deps });
    assert.equal(res.body.result.structuredContent.summary.status, "unknown");
  });

  test("list_subnet_apis returns the per-subnet services", async () => {
    const res = await callTool("list_subnet_apis", { netuid: 7 }, { deps });
    assert.equal(res.body.result.structuredContent.service_count, 1);
  });

  test("get_api_schema fetches a schema by surface_id", async () => {
    const res = await callTool(
      "get_api_schema",
      { surface_id: "7:subnet-api:allways" },
      { deps },
    );
    assert.equal(res.body.result.structuredContent.openapi, "3.1.0");
  });

  test("get_api_schema returns the full captured document + auth metadata", async () => {
    const schemaDeps = makeDeps({
      "/metagraph/schemas/chutes.json": {
        surface_id: "chutes",
        auth_required: true,
        auth_schemes: ["apiKey"],
        document: {
          openapi: "3.1.0",
          paths: { "/v1/chat": {}, "/v1/models": {} },
          components: { securitySchemes: { ApiKeyHeader: { type: "apiKey" } } },
        },
      },
    });
    const res = await callTool(
      "get_api_schema",
      { surface_id: "chutes" },
      { deps: schemaDeps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.auth_required, true);
    assert.deepEqual(out.auth_schemes, ["apiKey"]);
    assert.ok(out.document, "must return the captured OpenAPI document");
    assert.deepEqual(Object.keys(out.document.paths), [
      "/v1/chat",
      "/v1/models",
    ]);
  });

  test("get_api_schema rejects path-traversal surface ids", async () => {
    const res = await callTool(
      "get_api_schema",
      { surface_id: "../secrets" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
    assert.ok(res.body.result.content[0].text.includes("invalid"));
  });

  test("get_fixture returns a captured live sample by surface_id (#352)", async () => {
    const fixtureDeps = makeDeps({
      "/metagraph/fixtures/allways-api-health.json": {
        surface_id: "allways-api-health",
        netuid: 7,
        kind: "subnet-api",
        request: { method: "GET", url: "https://api.all-ways.io/health" },
        response: { status: 200, body: { ok: true } },
      },
    });
    const res = await callTool(
      "get_fixture",
      { surface_id: "allways-api-health" },
      { deps: fixtureDeps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.response.status, 200);
    assert.deepEqual(out.response.body, { ok: true });
    assert.equal(out.request.method, "GET");
  });

  test("get_fixture rejects path-traversal surface ids (#352)", async () => {
    const res = await callTool(
      "get_fixture",
      { surface_id: "../secrets" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
    assert.ok(res.body.result.content[0].text.includes("invalid"));
  });

  test("get_api_schema and get_fixture resolve deprecated surface_id aliases", async () => {
    const aliasDeps = makeDeps({
      "/metagraph/operational-surfaces.json": {
        surfaces: [
          {
            surface_id: "7:subnet-api:new",
            surface_key: "srf-renamed",
            netuid: 7,
            kind: "subnet-api",
            url: "https://api.example/new",
          },
        ],
      },
      "/metagraph/surface-aliases.json": {
        aliases: [
          {
            deprecated_id: "7:subnet-api:old",
            surface_key: "srf-renamed",
            current_id: "7:subnet-api:new",
            netuid: 7,
            kind: "subnet-api",
          },
        ],
      },
      "/metagraph/schemas/7:subnet-api:new.json": {
        surface_id: "7:subnet-api:new",
        openapi: "3.1.0",
        paths: { "/v1": {} },
      },
      "/metagraph/fixtures/7:subnet-api:new.json": {
        surface_id: "7:subnet-api:new",
        response: { status: 200, body: { renamed: true } },
      },
    });
    const schema = await callTool(
      "get_api_schema",
      { surface_id: "7:subnet-api:old" },
      { deps: aliasDeps },
    );
    assert.equal(schema.body.result.structuredContent.openapi, "3.1.0");

    const fixture = await callTool(
      "get_fixture",
      { surface_id: "7:subnet-api:old" },
      { deps: aliasDeps },
    );
    assert.deepEqual(fixture.body.result.structuredContent.response.body, {
      renamed: true,
    });
  });

  test("get_agent_catalog returns the global catalog with no netuid", async () => {
    const res = await callTool("get_agent_catalog", {}, { deps });
    assert.ok(Array.isArray(res.body.result.structuredContent.subnets));
  });

  test("get_agent_catalog returns a per-subnet catalog with a netuid", async () => {
    const res = await callTool("get_agent_catalog", { netuid: 7 }, { deps });
    assert.equal(res.body.result.structuredContent.netuid, 7);
  });

  test("get_agent_resources returns the AI-resources index", async () => {
    const res = await callTool("get_agent_resources", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.summary.subnet_count, 2);
    assert.ok(Array.isArray(out.resources));
    assert.ok(out.mcp.endpoint);
  });

  test("get_agent_resources reports not_found when the artifact is absent", async () => {
    const res = await callTool("get_agent_resources", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /unavailable in this environment/,
    );
  });

  test("get_best_rpc_endpoint dedupes, exposes url/network, applies live health", async () => {
    const res = await callTool("get_best_rpc_endpoint", { limit: 5 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.live_health, true);
    // 'a' and 'b' are pool_eligible ('c' is not); 'b' appears in two pools but
    // must be deduped -> exactly 2 eligible. 'b' gets live latency 70.
    assert.equal(out.eligible_count, 2);
    assert.equal(out.endpoints.filter((e: Row) => e.id === "b").length, 1);
    assert.equal(out.endpoints[0].id, "b");
    assert.equal(out.endpoints[0].latency_ms, 70);
    assert.equal(out.endpoints[0].url, "wss://b.example");
    assert.equal(out.endpoints[0].network, "finney");
    // The bogus pool-key network ("0"/"1") must never leak.
    assert.ok(out.endpoints.every((e: Row) => e.network === "finney"));
  });

  test("get_best_rpc_endpoint works without a live KV snapshot", async () => {
    const noKvDeps = makeDeps(
      {
        "/metagraph/rpc/pools.json": {
          // Keyed by pool index rather than the artifact's array — the other
          // spelling `valuesOf` accepts, kept exercised here so the array
          // fixture above is not the only shape this reads.
          pools: {
            0: { endpoints: [{ id: "a", pool_eligible: true, score: 1 }] },
          },
        },
      },
      {},
    );
    const res = await callTool("get_best_rpc_endpoint", {}, { deps: noKvDeps });
    assert.equal(res.body.result.structuredContent.live_health, false);
    assert.equal(res.body.result.structuredContent.eligible_count, 1);
  });

  test("get_best_rpc_endpoint tolerates a pools artifact with no pools", async () => {
    const emptyDeps = makeDeps({ "/metagraph/rpc/pools.json": {} }, {});
    const res = await callTool(
      "get_best_rpc_endpoint",
      {},
      { deps: emptyDeps },
    );
    assert.equal(res.body.result.structuredContent.eligible_count, 0);
  });

  test("list_curation returns filtered curation rows", async () => {
    const deps = makeDeps({
      "/metagraph/curation.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        curation: [
          { netuid: 7, coverage_level: "probed", curation_level: "verified" },
          { netuid: 31, coverage_level: "manifested" },
        ],
      },
    });
    const res = await callTool("list_curation", { netuid: 7 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.curation[0].netuid, 7);
  });

  test("list_curation reports not_found when the artifact is absent", async () => {
    const res = await callTool("list_curation", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Curation snapshot unavailable/,
    );
  });

  test("list_curation payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_curation");
    const deps = makeDeps({
      "/metagraph/curation.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        notes: "ok",
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        curation: [
          {
            candidate_count: 1,
            coverage_level: "probed",
            curation: {
              gap_notes: [
                "Root/system is not expected to expose subnet-specific SSE or data artifacts.",
                "Commercial RPC providers with API-key-gated endpoints are tracked as providers, not public probeable surfaces.",
              ],
              level: "maintainer-reviewed",
              review_state: "maintainer-reviewed",
              reviewed_at: "2026-06-06T00:00:00.000Z",
              source_count: 12,
              verified_at: null,
            },
            curation_level: "maintainer-reviewed",
            gap_count: 4,
            gaps: {
              gap_notes: [
                "Root/system is not expected to expose subnet-specific SSE or data artifacts.",
                "Commercial RPC providers with API-key-gated endpoints are tracked as providers, not public probeable surfaces.",
              ],
              missing_kinds: ["openapi", "subnet-api", "sse", "data-artifact"],
              moving_target_surfaces: [],
              supported_kinds: [
                "dashboard",
                "docs",
                "source-repo",
                "subtensor-rpc",
                "subtensor-wss",
                "website",
              ],
            },
            name: "root",
            netuid: 0,
            slug: "root",
            surface_count: 17,
          },
        ],
      },
    });
    const res = await callTool("list_curation", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_gaps returns filtered gap rows", async () => {
    const deps = makeDeps({
      "/metagraph/gaps.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        gaps: [
          {
            netuid: 7,
            coverage_level: "probed",
            curation_level: "maintainer-reviewed",
            gap_count: 2,
          },
          { netuid: 31, coverage_level: "manifested", gap_count: 5 },
        ],
      },
    });
    const res = await callTool("list_gaps", { netuid: 7 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.gaps[0].netuid, 7);
    assert.equal(out.gaps[0].gap_count, 2);
  });

  test("list_gaps reports not_found when the artifact is absent", async () => {
    const res = await callTool("list_gaps", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Interface gaps snapshot unavailable/,
    );
  });

  test("list_gaps payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_gaps");
    const deps = makeDeps({
      "/metagraph/gaps.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        notes: "ok",
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        gaps: [
          {
            coverage_level: "probed",
            curation_level: "maintainer-reviewed",
            gap_count: 4,
            gap_priority: 0,
            gap_severity: "warning",
            gaps: {
              gap_notes: [
                "Root/system is not expected to expose subnet-specific SSE or data artifacts.",
                "Commercial RPC providers with API-key-gated endpoints are tracked as providers, not public probeable surfaces.",
              ],
              missing_kinds: ["openapi", "subnet-api", "sse", "data-artifact"],
              moving_target_surfaces: [],
              supported_kinds: [
                "dashboard",
                "docs",
                "source-repo",
                "subtensor-rpc",
                "subtensor-wss",
                "website",
              ],
            },
            name: "root",
            netuid: 0,
            slug: "root",
          },
        ],
      },
    });
    const res = await callTool("list_gaps", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_enrichment_queue returns filtered queue rows", async () => {
    const deps = makeDeps({
      "/metagraph/review/enrichment-queue.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        queue: [
          {
            netuid: 7,
            lane: "direct-submission",
            priority_score: 88,
            missing_kinds: ["openapi"],
          },
          {
            netuid: 12,
            lane: "maintainer-review",
            priority_score: 72,
            missing_kinds: ["website"],
          },
        ],
      },
    });
    const res = await callTool(
      "list_enrichment_queue",
      { lane: "direct-submission" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.queue[0].netuid, 7);
    assert.equal(out.queue[0].lane, "direct-submission");
  });

  test("list_enrichment_queue reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_enrichment_queue",
      {},
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Enrichment queue snapshot unavailable/,
    );
  });

  test("list_enrichment_queue payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_enrichment_queue");
    const deps = makeDeps({
      "/metagraph/review/enrichment-queue.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        queue: [
          {
            adapter_score: 3181,
            candidate_count: 14,
            candidate_evidence_summary: {
              candidate_count: 0,
              kinds_with_candidates: [],
              live_kinds: [],
              live_or_redirected_count: 0,
              reviewable_count: 0,
              stale_kinds: [],
              stale_or_failed_count: 0,
              unverified_count: 0,
              unverified_kinds: [],
            },
            completeness_score: 93,
            contribution_hint:
              "Maintainer should evaluate whether subnet-specific adapter metrics add useful public operational data.",
            curation_level: "maintainer-reviewed",
            direct_submission_kinds: [],
            endpoint_count: 161,
            evidence_action: "maintainer-review-existing-evidence",
            identity_level: "complete",
            identity_surface_count: 3,
            lane: "adapter-candidate",
            manual_review_required: true,
            missing_identity: [],
            missing_kinds: ["sse"],
            name: "lium.io",
            netuid: 51,
            operational_interface_count: 3,
            priority_score: 2214,
            profile_level: "operational",
            reason_codes: ["adapter-candidate"],
            recommended_action:
              "evaluate adapter support for data-artifact, openapi, subnet-api",
            review_state: "maintainer-reviewed",
            sample_candidate_ids: [
              "sn-51-taostats-metagraph",
              "sn-51-website-common-docs",
              "sn-51-website-common-health",
              "sn-51-website-common-openapi-json",
              "sn-51-website-common-swagger",
            ],
            sample_live_candidate_ids: [],
            sample_stale_candidate_ids: [],
            sample_target_candidate_ids: [],
            slug: "sn-51",
            source_urls: [
              "https://api.taomarketcap.com/public/v1/subnets/51",
              "https://backprop.finance/dtao/subnets/51-lium-io",
              "https://docs.lium.io/bittensor-subnet/overview",
              "https://github.com/Datura-ai/lium-io",
              "https://github.com/Datura-ai/lium-io/blob/main/README.md",
              "https://github.com/e35ventura/taopedia-articles/blob/main/content/pages/subnet_51/index.mdx",
              "https://github.com/tensorplex-labs/subnet-docs/blob/main/data/51/subnet.json",
              "https://lium.io/",
            ],
            stale_candidate_count: 0,
            surface_count: 161,
            verified_candidate_count: 8,
          },
        ],
      },
    });
    const res = await callTool("list_enrichment_queue", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_adapter_candidates returns filtered candidate rows", async () => {
    const deps = makeDeps({
      "/metagraph/review/adapter-candidates.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        candidates: [
          {
            netuid: 7,
            priority_score: 88,
            operational_kinds: ["openapi"],
            recommended_adapter_kind: "generic-openapi-or-custom",
          },
          {
            netuid: 12,
            priority_score: 72,
            operational_kinds: ["website"],
            recommended_adapter_kind: "custom-adapter",
          },
        ],
      },
    });
    const res = await callTool(
      "list_adapter_candidates",
      { operational_kinds: "openapi" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.candidates[0].netuid, 7);
    assert.equal(out.candidates[0].priority_score, 88);
  });

  test("list_adapter_candidates reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_adapter_candidates",
      {},
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Adapter candidates snapshot unavailable/,
    );
  });

  test("list_adapter_candidates payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_adapter_candidates");
    const deps = makeDeps({
      "/metagraph/review/adapter-candidates.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        candidates: [
          {
            candidate_api_count: 5,
            candidate_api_ids: [
              "sn-51-website-common-health",
              "sn-51-website-common-openapi-json",
              "sn-51-website-common-swagger",
              "sn-51-website-common-swagger-json",
              "sn-51-website-link-lium-io-subnet-api-9",
            ],
            candidate_api_kinds: ["openapi", "subnet-api"],
            curation_level: "maintainer-reviewed",
            name: "lium.io",
            netuid: 51,
            operational_kinds: ["data-artifact", "openapi", "subnet-api"],
            operational_surface_count: 151,
            operational_surface_ids: [
              "sn-51-lium-admin-banned-machines",
              "sn-51-lium-admin-banned-machines-ban-id",
              "sn-51-lium-admin-custom-referral-links",
              "sn-51-lium-admin-custom-referral-links-link-id",
              "sn-51-lium-admin-custom-referral-links-stats",
              "sn-51-lium-admin-custom-referral-links-validate-code",
              "sn-51-lium-admin-expiring-credit-grants",
              "sn-51-lium-auth-github-login",
              "sn-51-lium-auth-github-login-complete",
              "sn-51-lium-auth-google-login",
              "sn-51-lium-auth-google-login-complete",
              "sn-51-lium-auth-logout",
            ],
            priority_score: 3181,
            reason_codes: [
              "candidate-api-evidence",
              "data-artifact-surface",
              "multiple-operational-kinds",
              "openapi-surface",
              "subnet-api-surface",
            ],
            recommended_adapter_kind: "generic-openapi-or-custom",
            slug: "sn-51",
            suggested_next_action:
              "snapshot schema shape and consider normalized metrics from stable read-only operations",
          },
        ],
      },
    });
    const res = await callTool(
      "list_adapter_candidates",
      { limit: 1 },
      { deps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_enrichment_evidence returns filtered evidence rows", async () => {
    const deps = makeDeps({
      "/metagraph/review/enrichment-evidence.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        entries: [
          {
            netuid: 7,
            evidence_action: "replace-stale-evidence",
            missing_kinds: ["openapi"],
            lane: "direct-submission",
          },
          {
            netuid: 12,
            evidence_action: "submit-new-evidence",
            missing_kinds: ["website"],
            lane: "maintainer-review",
          },
        ],
      },
    });
    const res = await callTool(
      "list_enrichment_evidence",
      { missing_kinds: "openapi" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.entries[0].netuid, 7);
    assert.equal(out.entries[0].evidence_action, "replace-stale-evidence");
  });

  test("list_enrichment_evidence reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_enrichment_evidence",
      {},
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Enrichment evidence snapshot unavailable/,
    );
  });

  test("list_enrichment_evidence payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_enrichment_evidence");
    const deps = makeDeps({
      "/metagraph/review/enrichment-evidence.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        entries: [
          {
            candidate_evidence_by_kind: {
              sse: {
                candidate_count: 0,
                classifications: {},
                live_or_redirected_count: 0,
                reviewable_count: 0,
                sample_candidate_ids: [],
                stale_or_failed_count: 0,
                unverified_count: 0,
              },
            },
            candidate_evidence_summary: {
              candidate_count: 0,
              kinds_with_candidates: [],
              live_kinds: [],
              live_or_redirected_count: 0,
              reviewable_count: 0,
              stale_kinds: [],
              stale_or_failed_count: 0,
              unverified_count: 0,
              unverified_kinds: [],
            },
            direct_submission_kinds: [],
            evidence_action: "maintainer-review-existing-evidence",
            lane: "adapter-candidate",
            missing_kinds: ["sse"],
            name: "lium.io",
            netuid: 51,
            priority_score: 2214,
            slug: "sn-51",
          },
        ],
      },
    });
    const res = await callTool(
      "list_enrichment_evidence",
      { limit: 1 },
      { deps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_review_gaps returns filtered priority rows", async () => {
    const deps = makeDeps({
      "/metagraph/review/gap-priorities.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        priorities: [
          {
            netuid: 7,
            priority_score: 88,
            curation_level: "candidate-discovered",
            missing_kinds: ["openapi"],
          },
          {
            netuid: 12,
            priority_score: 72,
            curation_level: "maintainer-reviewed",
            missing_kinds: ["website"],
          },
        ],
      },
    });
    const res = await callTool(
      "list_review_gaps",
      { curation_level: "candidate-discovered" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.priorities[0].netuid, 7);
    assert.equal(out.priorities[0].priority_score, 88);
  });

  test("list_review_gaps reports not_found when the artifact is absent", async () => {
    const res = await callTool("list_review_gaps", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Review gap priorities snapshot unavailable/,
    );
  });

  test("list_review_gaps payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_review_gaps");
    const deps = makeDeps({
      "/metagraph/review/gap-priorities.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        priorities: [
          {
            candidate_count: 14,
            curation_level: "maintainer-reviewed",
            missing_kinds: ["sse"],
            name: "lium.io",
            netuid: 51,
            priority_score: 1197,
            review_state: "maintainer-reviewed",
            slug: "sn-51",
            suggested_next_action: "evaluate for subnet-specific adapter",
            surface_count: 161,
            verified_candidate_count: 8,
          },
        ],
      },
    });
    const res = await callTool("list_review_gaps", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_review_enrichment_targets returns filtered target rows", async () => {
    const deps = makeDeps({
      "/metagraph/review/enrichment-targets.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        targets: [
          {
            netuid: 7,
            priority_score: 88,
            target_type: "surface-candidate",
            target_action: "submit-new-candidate",
            missing_kinds: ["openapi"],
          },
          {
            netuid: 12,
            priority_score: 72,
            target_type: "maintainer-review",
            target_action: "maintainer-review",
            missing_kinds: ["website"],
          },
        ],
      },
    });
    const res = await callTool(
      "list_review_enrichment_targets",
      { target_type: "surface-candidate" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.targets[0].netuid, 7);
    assert.equal(out.targets[0].priority_score, 88);
  });

  test("list_review_enrichment_targets reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_review_enrichment_targets",
      {},
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Review enrichment targets snapshot unavailable/,
    );
  });

  test("list_review_enrichment_targets payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_review_enrichment_targets");
    const deps = makeDeps({
      "/metagraph/review/enrichment-targets.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        targets: [
          {
            auto_review_candidate: false,
            candidate_command: null,
            candidate_evidence: null,
            contribution_prompt:
              "Review whether the existing public API/schema/data surfaces justify a subnet-specific adapter. Adapter requests route to manual review.",
            evidence_action: "maintainer-review-existing-evidence",
            identity_level: "complete",
            kind: null,
            lane: "adapter-candidate",
            manual_review_required: true,
            missing_kinds: ["sse"],
            name: "lium.io",
            netuid: 51,
            priority_score: 2214,
            profile_level: "operational",
            queue_context: {
              adapter_score: 3181,
              candidate_count: 14,
              completeness_score: 93,
              curation_level: "maintainer-reviewed",
              direct_submission_kind_count: 0,
              endpoint_count: 161,
              identity_surface_count: 3,
              operational_interface_count: 3,
              profile_level: "operational",
              review_state: "maintainer-reviewed",
              source_url_count: 8,
              stale_candidate_count: 0,
              surface_count: 161,
              verified_candidate_count: 8,
            },
            reason_codes: ["adapter-candidate"],
            recommended_action:
              "evaluate adapter support for data-artifact, openapi, subnet-api",
            sample_live_candidate_ids: [],
            sample_stale_candidate_ids: [],
            sample_target_candidate_ids: [],
            slug: "sn-51",
            source_requirements: [
              "Existing public API/schema/data evidence should be stable enough to normalize.",
              "Adapter work requires maintainer review before publication.",
            ],
            source_urls: [
              "https://api.taomarketcap.com/public/v1/subnets/51",
              "https://backprop.finance/dtao/subnets/51-lium-io",
              "https://docs.lium.io/bittensor-subnet/overview",
            ],
            submission_route: "adapter-request",
            target_action: "adapter-review",
            target_id: "sn-51-adapter-review-adapter-candidate",
            target_type: "adapter-review",
          },
        ],
      },
    });
    const res = await callTool(
      "list_review_enrichment_targets",
      { limit: 1 },
      { deps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_subnet_endpoints returns filtered endpoint rows", async () => {
    const deps = makeDeps({
      "/metagraph/endpoints/7.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        netuid: 7,
        endpoints: [
          {
            id: "allways-api",
            netuid: 7,
            kind: "subnet-api",
            status: "ok",
          },
          {
            id: "allways-openapi",
            netuid: 7,
            kind: "openapi",
            status: "degraded",
          },
        ],
      },
    });
    const res = await callTool(
      "list_subnet_endpoints",
      { netuid: 7, kind: "subnet-api" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.endpoints[0].kind, "subnet-api");
    assert.equal(out.netuid, 7);
  });

  test("list_subnet_endpoints reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_subnet_endpoints",
      { netuid: 7 },
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /No endpoint snapshot exists for netuid 7/,
    );
  });

  test("list_subnet_endpoints payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_subnet_endpoints");
    const deps = makeDeps({
      "/metagraph/endpoints/7.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        netuid: 7,
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        endpoints: [
          {
            archive_support: null,
            auth_required: false,
            authority: "registry-observed",
            chain: "bittensor",
            classification: "unknown",
            error: null,
            health_source: "unavailable",
            health_stale: true,
            id: "endpoint-srf-5bdc3b128d0afd85",
            kind: "docs",
            last_checked: null,
            last_ok: null,
            latency_ms: null,
            latest_block: null,
            layer: "docs-provider",
            method_support: null,
            method_tested: "HEAD",
            monitoring_policy: {
              enabled: true,
              expect: "any",
              method: "HEAD",
              source: "surface-probe-config",
              timeout_ms: 10000,
            },
            monitoring_status: "monitored",
            netuid: 7,
            network: "finney",
            observed_at: null,
            operator: "allways",
            pool_eligibility_reasons: [
              "not-bittensor-base-layer",
              "status-unknown",
            ],
            pool_eligible: false,
            provider: "allways",
            public_safe: true,
            publication_state: "monitored",
            rate_limit_notes:
              "Candidate only; no recurring probe is configured until maintainer review.",
            rpc_method_count: null,
            score: 66,
            score_reasons: [
              {
                points: 50,
                reason: "status-ok",
              },
              {
                points: 16,
                reason: "latency",
              },
            ],
            source_urls: ["https://all-ways.io/"],
            status: "unknown",
            subnet_name: "Allways",
            subnet_slug: "allways",
            surface_id: "sn-7-website-common-docs",
            surface_key: "srf-5bdc3b128d0afd85",
            url: "https://all-ways.io/docs",
          },
        ],
      },
    });
    const res = await callTool(
      "list_subnet_endpoints",
      { netuid: 7, limit: 1 },
      { deps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_subnet_health returns filtered health rows", async () => {
    const deps = makeDeps(
      {},
      {
        "health:current": {
          last_run_at: FRESH_RUN,
          surfaces: [
            {
              surface_id: "allways-api",
              netuid: 7,
              provider: "allways",
              url: "https://allways-api.example/",
              kind: "subnet-api",
              status: "ok",
              classification: "live",
            },
            {
              surface_id: "allways-openapi",
              netuid: 7,
              provider: "allways",
              url: "https://allways-openapi.example/",
              kind: "openapi",
              status: "failed",
              classification: "dead",
            },
          ],
        },
      },
    );
    const res = await callTool(
      "list_subnet_health",
      { netuid: 7, status: "ok" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.surfaces[0].status, "ok");
    assert.equal(out.netuid, 7);
  });

  test("list_subnet_health serves the live overlay, never the retired artifact", async () => {
    // The per-subnet artifact stopped being published; the tool read it and
    // answered `not_found` for every subnet while the REST route and
    // get_subnet_health served live rows. A cold live store is an empty
    // list, not an error and not the artifact's stale rows.
    const stale = makeDeps({
      "/metagraph/health/subnets/7.json": {
        netuid: 7,
        surfaces: [{ surface_id: "stale", netuid: 7, status: "ok" }],
      },
    });
    const res = await callTool(
      "list_subnet_health",
      { netuid: 7 },
      { deps: stale },
    );
    assert.notEqual(res.body.result.isError, true);
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.surfaces, []);
    assert.equal(out.total, 0);
    assert.equal(out.netuid, 7);
  });

  test("list_subnet_health payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_subnet_health");
    const deps = makeDeps(
      {},
      {
        "health:current": {
          last_run_at: FRESH_RUN,
          // The prober's row for one surface; the overlay keeps the probe's
          // verdict and identity fields and adds `observed_by` (#9797).
          surfaces: [
            {
              surface_id: "sn-7-allways-api",
              netuid: 7,
              kind: "subnet-api",
              provider: "allways",
              url: "https://api.allways.example/v1",
              status: "ok",
              classification: "live",
              latency_ms: 45,
              status_code: 200,
              last_checked: "2026-07-01T00:00:00.000Z",
              last_ok: "2026-07-01T00:00:00.000Z",
            },
          ],
        },
      },
    );
    const res = await callTool(
      "list_subnet_health",
      { netuid: 7, limit: 1 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.surfaces.length, 1);
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, out);
  });

  test("list_subnet_surfaces returns filtered surface rows", async () => {
    const deps = makeDeps({
      "/metagraph/surfaces/7.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        netuid: 7,
        surfaces: [
          {
            id: "allways-api",
            netuid: 7,
            kind: "subnet-api",
            provider: "allways",
          },
          {
            id: "allways-openapi",
            netuid: 7,
            kind: "openapi",
            provider: "allways",
          },
        ],
      },
    });
    const res = await callTool(
      "list_subnet_surfaces",
      { netuid: 7, kind: "subnet-api" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.surfaces[0].kind, "subnet-api");
    assert.equal(out.netuid, 7);
  });

  test("list_subnet_surfaces reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_subnet_surfaces",
      { netuid: 7 },
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /No surface snapshot exists for netuid 7/,
    );
  });

  test("list_subnet_surfaces payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_subnet_surfaces");
    const deps = makeDeps({
      "/metagraph/surfaces/7.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        netuid: 7,
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        surfaces: [
          {
            auth_required: false,
            authority: "provider-claimed",
            curation_level: "machine-verified",
            id: "allways-api-health",
            key: "srf-e81528d66302ee51",
            kind: "subnet-api",
            last_verified_at: "2026-08-07T04:30:16.398Z",
            name: "Allways API health",
            netuid: 7,
            probe: {
              enabled: true,
              expect: "json",
              method: "GET",
            },
            provider: "allways",
            public_safe: true,
            stale: false,
            subnet_name: "Allways",
            subnet_slug: "allways",
            url: "https://api.all-ways.io/health",
          },
        ],
      },
    });
    const res = await callTool(
      "list_subnet_surfaces",
      { netuid: 7, limit: 1 },
      { deps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_endpoint_pools returns filtered pool rows", async () => {
    const deps = makeDeps({
      "/metagraph/endpoint-pools.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        pools: [
          {
            id: "finney-rpc",
            kind: "subtensor-rpc",
            eligible_count: 2,
            endpoint_count: 5,
          },
          {
            id: "finney-wss",
            kind: "subtensor-wss",
            eligible_count: 8,
            endpoint_count: 10,
          },
        ],
      },
    });
    const res = await callTool(
      "list_endpoint_pools",
      { kind: "subtensor-rpc" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.pools[0].id, "finney-rpc");
  });

  test("list_endpoint_pools reports not_found when the artifact is absent", async () => {
    const res = await callTool("list_endpoint_pools", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Endpoint pool snapshot unavailable/,
    );
  });

  test("list_endpoint_pools payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_endpoint_pools");
    const deps = makeDeps({
      "/metagraph/endpoint-pools.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        notes: "ok",
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        pools: [
          {
            best_endpoint_id: null,
            eligible_count: 0,
            endpoint_count: 5,
            endpoints: [
              {
                archive_support: null,
                auth_required: true,
                health_source: "not-monitored",
                health_stale: false,
                id: "endpoint-srf-c814fc8dec297238",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: null,
                latest_block: null,
                layer: "bittensor-base",
                observed_at: null,
                pool_eligibility_reasons: [
                  "status-unknown",
                  "auth-required",
                  "not-public-safe",
                ],
                pool_eligible: false,
                provider: "nodies",
                public_safe: false,
                score: 0,
                score_reasons: [
                  {
                    points: -25,
                    reason: "auth-required",
                  },
                ],
                status: "unknown",
                surface_id: "nodies-finney-rpc",
                surface_key: "srf-c814fc8dec297238",
                url: "https://bittensor-public.nodies.app",
              },
              {
                archive_support: false,
                auth_required: false,
                health_source: "probe-derived",
                health_stale: false,
                id: "endpoint-srf-dece284ea80ec36c",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: 2934,
                latest_block: null,
                layer: "bittensor-base",
                observed_at: "2026-08-07T10:20:25.029Z",
                pool_eligibility_reasons: ["status-degraded"],
                pool_eligible: false,
                provider: "onfinality",
                public_safe: true,
                score: 0,
                score_reasons: [
                  {
                    points: -10,
                    reason: "status-degraded",
                  },
                ],
                status: "degraded",
                surface_id: "onfinality-finney-rpc",
                surface_key: "srf-dece284ea80ec36c",
                url: "https://bittensor-finney.api.onfinality.io/public",
              },
              {
                archive_support: false,
                auth_required: false,
                health_source: "probe-derived",
                health_stale: false,
                id: "endpoint-srf-2d3306d2cfa2223e",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: 3486,
                latest_block: null,
                layer: "bittensor-base",
                observed_at: "2026-08-07T10:20:25.956Z",
                pool_eligibility_reasons: ["status-degraded"],
                pool_eligible: false,
                provider: "opentensor",
                public_safe: true,
                score: 0,
                score_reasons: [
                  {
                    points: -10,
                    reason: "status-degraded",
                  },
                ],
                status: "degraded",
                surface_id: "opentensor-lite-rpc",
                surface_key: "srf-2d3306d2cfa2223e",
                url: "https://lite.chain.opentensor.ai",
              },
              {
                archive_support: false,
                auth_required: false,
                health_source: "probe-derived",
                health_stale: false,
                id: "endpoint-srf-3ffcb1a074d13547",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: 4111,
                latest_block: null,
                layer: "bittensor-base",
                observed_at: "2026-08-07T10:20:26.498Z",
                pool_eligibility_reasons: ["status-degraded"],
                pool_eligible: false,
                provider: "opentensor",
                public_safe: true,
                score: 0,
                score_reasons: [
                  {
                    points: -10,
                    reason: "status-degraded",
                  },
                ],
                status: "degraded",
                surface_id: "opentensor-finney-rpc",
                surface_key: "srf-3ffcb1a074d13547",
                url: "https://entrypoint-finney.opentensor.ai",
              },
              {
                archive_support: false,
                auth_required: false,
                health_source: "probe-derived",
                health_stale: false,
                id: "endpoint-srf-d6ad3703dbed701f",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: 4256,
                latest_block: null,
                layer: "bittensor-base",
                observed_at: "2026-08-07T10:20:26.530Z",
                pool_eligibility_reasons: ["status-degraded"],
                pool_eligible: false,
                provider: "opentensor",
                public_safe: true,
                score: 0,
                score_reasons: [
                  {
                    points: -10,
                    reason: "status-degraded",
                  },
                ],
                status: "degraded",
                surface_id: "opentensor-archive-rpc",
                surface_key: "srf-d6ad3703dbed701f",
                url: "https://archive.chain.opentensor.ai",
              },
            ],
            id: "finney-rpc",
            kind: "subtensor-rpc",
          },
        ],
      },
    });
    const res = await callTool("list_endpoint_pools", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_provider_endpoints returns filtered endpoint rows", async () => {
    const deps = makeDeps({
      "/metagraph/providers/datura/endpoints.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        endpoints: [
          {
            surface_id: "datura-api",
            kind: "subnet-api",
            status: "ok",
          },
          {
            surface_id: "datura-rpc",
            kind: "rpc",
            status: "degraded",
          },
        ],
      },
    });
    const res = await callTool(
      "list_provider_endpoints",
      { slug: "datura", kind: "subnet-api" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.slug, "datura");
    assert.equal(out.returned, 1);
    assert.equal(out.endpoints[0].surface_id, "datura-api");
  });

  test("list_provider_endpoints reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_provider_endpoints",
      { slug: "ghost" },
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /No endpoint catalog exists for provider 'ghost'/,
    );
  });

  test("list_provider_endpoints rejects a missing slug", async () => {
    const res = await callTool(
      "list_provider_endpoints",
      {},
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /slug/);
  });

  test("list_provider_endpoints payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_provider_endpoints");
    const deps = makeDeps({
      "/metagraph/providers/datura/endpoints.json": {
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        endpoints: [
          {
            archive_support: false,
            auth_required: false,
            authority: "official",
            chain: "bittensor",
            classification: "live",
            error: null,
            health_source: "live-cron-prober",
            health_stale: false,
            id: "endpoint-srf-2d3306d2cfa2223e",
            kind: "subtensor-rpc",
            last_checked: "2026-08-07T14:00:40.129Z",
            last_ok: "2026-08-07T14:00:40.129Z",
            latency_ms: 2809,
            latest_block: null,
            layer: "bittensor-base",
            method_support: {
              chain_getBlockHash: false,
              chain_getHeader: false,
              rpc_methods: false,
              system_health: false,
            },
            method_tested: "JSON-RPC",
            monitoring_policy: {
              enabled: true,
              expect: "json",
              method: "JSON-RPC",
              source: "surface-probe-config",
              timeout_ms: 12000,
            },
            monitoring_status: "monitored",
            netuid: 0,
            network: "finney",
            observed_at: "2026-08-07T14:00:40.129Z",
            operator: "opentensor",
            pool_eligibility_reasons: ["eligible"],
            pool_eligible: true,
            provider: "opentensor",
            public_safe: true,
            publication_state: "monitored",
            rate_limit_notes: null,
            rpc_method_count: null,
            score: 0,
            score_reasons: [
              {
                points: -10,
                reason: "status-degraded",
              },
            ],
            source_urls: [
              "https://docs.learnbittensor.org/concepts/bittensor-networks",
              "https://docs.learnbittensor.org/subtensor-nodes/subtensor-node-requirements",
            ],
            status: "ok",
            subnet_name: "root",
            subnet_slug: "root",
            surface_id: "opentensor-lite-rpc",
            surface_key: "srf-2d3306d2cfa2223e",
            url: "https://lite.chain.opentensor.ai",
          },
        ],
      },
    });
    const res = await callTool(
      "list_provider_endpoints",
      { slug: "datura", limit: 1 },
      { deps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_endpoint_incidents returns filtered incident rows", async () => {
    const deps = makeDeps({
      "/metagraph/endpoint-incidents.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        summary: { incident_count: 2 },
        incidents: [
          {
            id: "incident-a",
            netuid: 7,
            severity: "critical",
            state: "active",
            status: "failed",
          },
          {
            id: "incident-b",
            netuid: 31,
            severity: "warning",
            state: "active",
            status: "degraded",
          },
        ],
      },
    });
    const res = await callTool(
      "list_endpoint_incidents",
      { severity: "critical" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.incidents[0].id, "incident-a");
  });

  test("list_endpoint_incidents reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_endpoint_incidents",
      {},
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Endpoint incident snapshot unavailable/,
    );
  });

  test("list_endpoint_incidents payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_endpoint_incidents");
    const deps = makeDeps({
      "/metagraph/endpoint-incidents.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        notes: ["ok"],
        summary: {
          active_count: 131,
          by_kind: {
            "data-artifact": 28,
            openapi: 9,
            "subnet-api": 90,
            "subtensor-rpc": 4,
          },
          by_layer: {
            "bittensor-base": 4,
            "data-provider": 28,
            "subnet-app": 99,
          },
          by_provider: {
            affine: 6,
            "alveus-labs": 13,
            aurelius: 6,
            "bitsec-ai": 1,
            cacheon: 4,
            chutes: 2,
            connito: 7,
            djinn: 10,
            eightball: 1,
            eirel: 15,
            evolai: 1,
            forevermoney: 2,
            handshake58: 5,
            mobiusfund: 1,
            nexisgen: 3,
            onfinality: 1,
            opentensor: 3,
            "platform-network": 1,
            poker44: 2,
            ridges: 4,
            "sundae-bar": 3,
            swarm: 1,
            "talisman-ai": 7,
            taomarketcap: 20,
            targon: 3,
            unarbos: 1,
            verathos: 3,
            zipcode: 2,
          },
          by_severity: {
            critical: 29,
            warning: 102,
          },
          by_status: {
            degraded: 102,
            failed: 29,
          },
          incident_count: 131,
        },
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        incidents: [
          {
            classification: "dead",
            detected_at: "2026-08-07T10:20:25.345Z",
            endpoint_id: "endpoint-srf-d5daaf19626ba91f",
            health_source: "probe-derived",
            health_stale: false,
            id: "incident-endpoint-srf-d5daaf19626ba91f",
            kind: "subnet-api",
            last_checked: "2026-08-07T10:20:25.345Z",
            last_ok: null,
            layer: "subnet-app",
            netuid: 4,
            observed_at: "2026-08-07T10:20:25.345Z",
            operator: "targon",
            pool_eligible: false,
            provider: "targon",
            reason: "dead",
            severity: "critical",
            source: "probe-derived",
            state: "active",
            status: "failed",
            subnet_name: "Targon",
            subnet_slug: "sn-4",
            surface_id: "sn-4-targon-version-api",
            surface_key: "srf-d5daaf19626ba91f",
            user_reported: false,
          },
        ],
      },
    });
    const res = await callTool(
      "list_endpoint_incidents",
      { limit: 1 },
      { deps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("registry_summary returns the summary artifact", async () => {
    const res = await callTool("registry_summary", {}, { deps });
    assert.equal(res.body.result.structuredContent.completeness, 0.42);
  });

  describe("the compatibility text block is version-gated (#9789)", () => {
    // This server used to serialize every payload twice. The duplicate exists
    // only for clients that predate `structuredContent`, so it is now spent
    // only on those clients -- which makes the negotiated version part of the
    // response contract, and worth pinning from both sides.
    const summaryOf = (res: Row) => res.body.result.structuredContent;

    test("a 2025-06-18+ client gets the payload ONCE", async () => {
      const res = await callTool(
        "registry_summary",
        {},
        { deps, headers: { "mcp-protocol-version": "2025-06-18" } },
      );
      assert.deepEqual(res.body.result.content, []);
      // The data itself must be untouched -- this is a transport change, not
      // a narrowing.
      assert.equal(summaryOf(res).completeness, 0.42);
    });

    test("every version at or after that one is treated the same", async () => {
      for (const version of MCP_PROTOCOL_VERSIONS.filter(
        (v: string) => v >= "2025-06-18",
      )) {
        const res = await callTool(
          "registry_summary",
          {},
          { deps, headers: { "mcp-protocol-version": version } },
        );
        assert.deepEqual(res.body.result.content, [], version);
      }
    });

    test("a 2025-03-26 client still gets the text block", async () => {
      const res = await callTool(
        "registry_summary",
        {},
        { deps, headers: { "mcp-protocol-version": "2025-03-26" } },
      );
      const text = res.body.result.content[0].text;
      assert.equal(text, JSON.stringify(summaryOf(res)));
    });

    test("an absent header keeps the text block, per the spec's assumed 2025-03-26", async () => {
      // The single most important case: a client that sends no header is a
      // client that cannot read structuredContent, and dropping the text for
      // it would be a silent break rather than an optimisation.
      const res = await callTool("registry_summary", {}, { deps });
      assert.equal(
        res.body.result.content[0].text,
        JSON.stringify(summaryOf(res)),
      );
    });

    test("an ERROR result keeps its text on every version", async () => {
      // Error text is a short `code: message`, not a copy of the payload, and
      // it is what a human reads when a call fails.
      const res = await callTool(
        "get_coverage",
        {},
        {
          deps: makeDeps(),
          headers: { "mcp-protocol-version": MCP_PROTOCOL_VERSIONS[0] },
        },
      );
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /No resource at/);
    });

    test("clientReadsStructuredContent is the one place that ordering lives", () => {
      assert.equal(clientReadsStructuredContent("2025-11-25"), true);
      assert.equal(clientReadsStructuredContent("2025-06-18"), true);
      assert.equal(clientReadsStructuredContent("2025-03-26"), false);
      assert.equal(clientReadsStructuredContent("2024-11-05"), false);
      assert.equal(clientReadsStructuredContent(null), false);
      assert.equal(clientReadsStructuredContent(undefined), false);
    });

    test("BOTH conditions are required to drop the block", () => {
      // The schema half cannot be exercised through a real tool -- all 225
      // publish one (asserted below) -- so it is pinned here, where the rule
      // actually lives. A tool without a declared output schema gives the
      // client no reason to read structuredContent, so dropping its text
      // would leave that client with nothing to render.
      const payload = { a: 1 };
      const text = [{ type: "text", text: JSON.stringify(payload) }];
      const schema = { type: "object" };
      assert.deepEqual(toolResultContent(payload, schema, "2025-06-18"), []);
      assert.deepEqual(
        toolResultContent(payload, undefined, "2025-06-18"),
        text,
        "no outputSchema -> keep the text however new the client is",
      );
      assert.deepEqual(toolResultContent(payload, schema, "2025-03-26"), text);
      assert.deepEqual(toolResultContent(payload, undefined, null), text);
    });

    test("every published tool declares an outputSchema", () => {
      // This is the invariant the guard above leans on, and the reason the
      // optimisation reaches the whole fleet rather than part of it. A new
      // tool without one would quietly opt itself out.
      const missing = listToolDefinitions()
        .filter((tool: Row) => !tool.outputSchema)
        .map((tool: Row) => tool.name);
      assert.deepEqual(missing, []);
    });
  });

  test("get_coverage returns the coverage artifact", async () => {
    const coverageDeps = makeDeps({
      "/metagraph/coverage.json": {
        surface_count: 99,
        completeness: { average_score: 55 },
      },
    });
    const res = await callTool("get_coverage", {}, { deps: coverageDeps });
    const out = res.body.result.structuredContent;
    assert.equal(out.surface_count, 99);
    assert.equal(out.completeness.average_score, 55);
  });

  test("get_coverage reports not_found when the artifact is absent", async () => {
    const res = await callTool("get_coverage", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /No resource at the requested/,
    );
  });

  test("get_changelog returns the changelog artifact", async () => {
    const deps = makeDeps({
      "/metagraph/changelog.json": {
        source: "generated-artifact-diff",
        summary: { artifact_added_count: 3 },
        artifacts: {
          added: [{ path: "/metagraph/foo.json" }],
          modified: [],
          removed: [],
        },
        subnets: { added: [], removed: [], renamed: [] },
        notes: ["publish-time diff"],
      },
    });
    const res = await callTool("get_changelog", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "generated-artifact-diff");
    assert.equal(out.summary.artifact_added_count, 3);
    assert.equal(out.artifacts.added.length, 1);
  });

  test("get_changelog reports not_found when the artifact is absent", async () => {
    const res = await callTool("get_changelog", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /unavailable in this environment/,
    );
  });

  test("get_changelog payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_changelog");
    // schema_version/generated_at are part of every real artifact and were
    // simply missing from this synthetic fixture. It passed while the tool
    // published a hand-written schema that did not require them; deriving from
    // ChangelogArtifactSchema (#9796) does, so the fixture now carries what the
    // artifact always carried.
    const deps = makeDeps({
      "/metagraph/changelog.json": {
        schema_version: 1,
        generated_at: "2026-08-07T00:00:00.000Z",
        source: "generated-artifact-diff",
        summary: {
          artifact_added_count: 0,
          artifact_modified_count: 0,
          artifact_removed_count: 0,
          coverage_delta: null,
          netuid_added_count: 0,
          netuid_removed_count: 0,
          netuid_renamed_count: 0,
        },
        artifacts: { added: [], modified: [], removed: [] },
        subnets: { added: [], removed: [], renamed: [] },
      },
    });
    const res = await callTool("get_changelog", {}, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("get_build returns the build summary artifact", async () => {
    const deps = makeDeps({
      "/metagraph/build-summary.json": {
        schema_version: 1,
        artifact_count: 99,
        artifacts: [{ path: "subnets.json", size_bytes: 1000 }],
        subnet_count: 129,
      },
    });
    const res = await callTool("get_build", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.schema_version, 1);
    assert.equal(out.artifact_count, 99);
    assert.equal(out.artifacts.length, 1);
  });

  test("get_build reports not_found when the artifact is absent", async () => {
    const res = await callTool("get_build", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /unavailable in this environment/,
    );
  });

  test("get_build payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_build");
    const deps = makeDeps({
      "/metagraph/build-summary.json": {
        // A real captured production row, trimmed to one item. Deriving these
        // tool schemas from their route ArtifactSchema (#9796) made the item
        // shape specific; a three-key stub satisfied the open object the copy
        // used to publish and nothing else.
        schema_version: 1,
        generated_at: "2026-01-01T00:00:00Z",
        artifact_count: 5,
        artifact_size_bytes: 4025343,
        subnet_count: 129,
        surface_count: 3493,
        artifacts: [],
      },
    });
    const res = await callTool("get_build", {}, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_enrichment_targets returns ranked coverage-depth targets", async () => {
    const res = await callTool(
      "list_enrichment_targets",
      { limit: 1 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.targets[0].netuid, 7);
    assert.equal(out.targets[0].rank, 1);
    assert.equal(
      out.targets[0].top_gap_codes.includes("missing-fixture"),
      true,
    );
    assert.equal(out.targets[0].dimensions.callable_service_count, 13);
    assert.match(out.note, /not live uptime/);
  });

  test("list_enrichment_targets filters by gap and returns a netuid row", async () => {
    const filtered = await callTool(
      "list_enrichment_targets",
      { gap_code: "missing-callable-service" },
      { deps },
    );
    const out = filtered.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.targets[0].netuid, 31);

    const row = await callTool(
      "list_enrichment_targets",
      { netuid: 7, severity: "missing-data" },
      { deps },
    );
    const rowOut = row.body.result.structuredContent;
    assert.equal(rowOut.targets[0].netuid, 7);
    assert.equal(rowOut.targets[0].rank, null);
  });

  test("list_enrichment_targets filters by agent_status (#7898)", async () => {
    const callable = await callTool(
      "list_enrichment_targets",
      { agent_status: "callable" },
      { deps },
    );
    const callableOut = callable.body.result.structuredContent;
    assert.equal(callableOut.returned, 1);
    assert.equal(callableOut.targets[0].netuid, 7);
    assert.equal(callableOut.filters.agent_status, "callable");

    const blocked = await callTool(
      "list_enrichment_targets",
      { agent_status: "blocked" },
      { deps },
    );
    const blockedOut = blocked.body.result.structuredContent;
    assert.equal(blockedOut.returned, 1);
    assert.equal(blockedOut.targets[0].netuid, 31);

    // Independent of tier: a status no row carries returns nothing.
    const none = await callTool(
      "list_enrichment_targets",
      { agent_status: "candidate" },
      { deps },
    );
    assert.equal(none.body.result.structuredContent.returned, 0);
  });

  test("list_enrichment_targets rejects an agent_status outside the enum (#7898)", async () => {
    const res = await callTool(
      "list_enrichment_targets",
      { agent_status: "bogus" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("list_enrichment_targets reports missing coverage-depth artifact", async () => {
    const missingDeps = makeDeps({});
    const res = await callTool(
      "list_enrichment_targets",
      {},
      { deps: missingDeps },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /No resource/);
  });

  test("get_subnet_gaps returns the per-subnet gap artifact", async () => {
    const deps = makeDeps({
      "/metagraph/review/gaps/7.json": {
        schema_version: 1,
        netuid: 7,
        slug: "allways",
        name: "Allways",
        priorities: [
          {
            netuid: 7,
            slug: "allways",
            name: "Allways",
            missing_kinds: ["docs"],
            priority_score: 72,
            suggested_next_action: "Submit official docs evidence",
            candidate_count: 1,
            curation_level: "verified",
            review_state: "maintainer-reviewed",
            surface_count: 4,
            verified_candidate_count: 1,
          },
        ],
        enrichment_queue: [
          {
            netuid: 7,
            lane: "direct-submission",
            missing_kinds: ["docs"],
            recommended_action: "Submit official docs evidence",
            contribution_hint:
              "Submit one official public docs candidate with npm run surface:add.",
          },
        ],
      },
    });
    const res = await callTool("get_subnet_gaps", { netuid: 7 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.priorities[0].missing_kinds[0], "docs");
    assert.equal(out.enrichment_queue[0].lane, "direct-submission");
  });

  test("get_subnet_gaps is not_found when the artifact is missing", async () => {
    // 65535, not 99999: the point is a VALID netuid with no artifact. An
    // out-of-range one is now `invalid_params` at the argument guard, which is
    // a different fact and would stop this exercising the not_found path.
    const res = await callTool("get_subnet_gaps", { netuid: 65535 });
    assert.equal(res.body.result.isError, true);
    assert.equal(res.body.result.structuredContent.error.code, "not_found");
  });

  test("get_subnet_gaps rejects invalid netuid", async () => {
    const res = await callTool("get_subnet_gaps", { netuid: -1 });
    assert.equal(res.body.result.isError, true);
  });

  test("a netuid above the u16 ceiling is invalid_params, not an empty card", () => {
    // The REST routes get this from isU16Netuid; an MCP argument has no router
    // regex in front of it and dispatch does not validate against the Zod
    // input schema, so `requireNetuid` is the only thing enforcing it. Before
    // it did, 70000 degraded to an empty card across all 70 call sites --
    // "this subnet has no data" standing in for "there is no such subnet".
    return callTool("get_subnet_gaps", { netuid: 70000 }).then((res) => {
      assert.equal(res.body.result.isError, true);
      assert.match(
        res.body.result.structuredContent.error.message,
        /u16 range/,
      );
    });
  });

  const opportunityDeps = makeDeps({
    "/metagraph/economics.json": {
      captured_at: "2026-06-20T00:00:00Z",
      subnets: [
        {
          netuid: 10,
          slug: "ten",
          name: "Ten",
          open_slots: 200,
          max_uids: 256,
          registration_cost_tao: 1,
          registration_allowed: true,
          emission_share: 0.1,
          tao_in_emission_tao: 10,
          total_stake_alpha: 5000,
          validator_count: 10,
          miner_count: 46,
          max_validators: 64,
        },
        {
          netuid: 11,
          slug: "eleven",
          name: "Eleven",
          open_slots: 50,
          registration_cost_tao: 0.5,
          registration_allowed: true,
          emission_share: 0.3,
          tao_in_emission_tao: 30,
          total_stake_alpha: 9000,
          validator_count: 60,
          miner_count: 18,
          max_validators: 64,
        },
      ],
    },
  });

  test("find_subnet_opportunities ranks the economic boards", async () => {
    const res = await callTool(
      "find_subnet_opportunities",
      { limit: 10 },
      { deps: opportunityDeps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.with_economics_count, 2);
    assert.equal(out.observed_at, "2026-06-20T00:00:00Z");
    // Economic boards are returned (operational boards stay empty without D1).
    assert.deepEqual(Object.keys(out.boards).sort(), [
      "biggest-alpha-gain-1d",
      "biggest-alpha-gain-7d",
      "cheapest-registration",
      "highest-emission",
      "open-slots",
      "validator-headroom",
    ]);
    assert.deepEqual(
      out.boards["open-slots"].map((e: Row) => e.netuid),
      [10, 11],
    );
    assert.deepEqual(
      out.boards["highest-emission"].map((e: Row) => e.netuid),
      [11, 10],
    );
  });

  test("find_subnet_opportunities filters to a single board", async () => {
    const res = await callTool(
      "find_subnet_opportunities",
      { board: "cheapest-registration", limit: 1 },
      { deps: opportunityDeps },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(Object.keys(out.boards), ["cheapest-registration"]);
    assert.equal(out.boards["cheapest-registration"].length, 1);
    assert.equal(out.boards["cheapest-registration"][0].netuid, 11);
  });

  test("find_subnet_opportunities rejects an unknown board", async () => {
    const res = await callTool(
      "find_subnet_opportunities",
      { board: "bogus" },
      { deps: opportunityDeps },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("find_subnet_opportunities reports a missing economics artifact", async () => {
    const res = await callTool(
      "find_subnet_opportunities",
      {},
      { deps: makeDeps({}) },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /No resource/);
  });

  test("find_subnet_opportunities tolerates an economics artifact with no subnets", async () => {
    // No subnets array -> empty boards; observed_at falls back to generated_at.
    let res = await callTool(
      "find_subnet_opportunities",
      {},
      {
        deps: makeDeps({
          "/metagraph/economics.json": { generated_at: "2026-06-19T00:00:00Z" },
        }),
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.with_economics_count, 0);
    assert.equal(out.observed_at, "2026-06-19T00:00:00Z");
    for (const key of [
      "open-slots",
      "cheapest-registration",
      "highest-emission",
      "validator-headroom",
      "biggest-alpha-gain-1d",
      "biggest-alpha-gain-7d",
    ]) {
      assert.deepEqual(out.boards[key], []);
    }

    // Neither captured_at nor generated_at -> observed_at is null.
    res = await callTool(
      "find_subnet_opportunities",
      {},
      { deps: makeDeps({ "/metagraph/economics.json": {} }) },
    );
    assert.equal(res.body.result.structuredContent.observed_at, null);
  });
});

// get_chain_activity reads the all-events tier -- the SAME lakehouse table
// REST's /chain-events/stats serves from (#8700). It used to reach a Postgres
// store through the DATA_API binding; that store was destroyed (#9186/#9193),
// and because MCP had no ladder below the forward the tool answered
// `tier_unavailable` in production while REST kept working.
describe("MCP get_chain_activity (lakehouse tier)", () => {
  // A stub R2 SQL door: records the SQL issued and returns the supplied rows.
  // `fail` makes the door unreachable, the tier's one failure mode.
  function makeLakehouse({ rows = [], fail = false }: Row = {}) {
    const calls: string[] = [];
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)).query);
      if (fail) throw new Error("r2 sql unreachable");
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, result: { rows } }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    resetDecodeWatermarkCache();
    return {
      calls,
      env: {
        NATIVE_PROJECTIONS: "enabled",
        [NATIVE_FIXTURE_ENV]: "cfut_test",
        METAGRAPH_ARCHIVE: {
          async get(key: string) {
            if (key !== decodeWatermarkKey("mainnet")) return null;
            return {
              async text() {
                return JSON.stringify({ decoded_through: 8_771_082 });
              },
            };
          },
        },
      },
    };
  }

  test("returns the pallet.method aggregate from the lakehouse", async () => {
    const lake = makeLakehouse({
      rows: [
        { pallet: "SubtensorModule", method: "set_weights", count: 42 },
        { pallet: "System", method: "ExtrinsicSuccess", count: 7 },
      ],
    });
    const res = await callTool("get_chain_activity", {}, { env: lake.env });
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window_blocks, 1000);
    assert.equal(out.total_events, 49);
    assert.equal(out.total_groups, 2);
    assert.equal(out.groups, 2);
    assert.equal(out.activity.length, 2);
    assert.equal(out.activity[0].pallet, "SubtensorModule");
    // Default window is 1000 blocks when `blocks` is omitted, ending at the
    // published watermark rather than at a constant.
    assert.equal(lake.calls.length, 1, "the lakehouse was never queried");
    assert.match(lake.calls[0]!, /block_number > 8770082\b/);
  });

  test("passes an explicit blocks window through to the query", async () => {
    const lake = makeLakehouse();
    const res = await callTool(
      "get_chain_activity",
      { blocks: 250 },
      { env: lake.env },
    );
    assert.equal(res.body.result.isError, false);
    assert.match(lake.calls[0]!, /block_number > 8770832\b/);
  });

  test("applies the data API limiter before reading the tier", async () => {
    const lake = makeLakehouse();
    const limiterKeys: string[] = [];
    const res = await callTool(
      "get_chain_activity",
      {},
      {
        env: {
          ...lake.env,
          DATA_RATE_LIMITER: {
            async limit({ key }: { key: string }) {
              limiterKeys.push(key);
              return { success: false };
            },
          },
        },
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /Too many data API requests/);
    assert.deepEqual(limiterKeys, ["data:anonymous"]);
    // The limit gates the CALLER, not the store: moving the read off DATA_API
    // must not exempt it.
    assert.equal(lake.calls.length, 0);
  });

  test("charges the data API limiter for each batched chain activity call", async () => {
    const lake = makeLakehouse();
    const limiterKeys: string[] = [];
    const res = await rpc(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_chain_activity", arguments: {} },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "get_chain_activity", arguments: {} },
        },
      ],
      {
        env: {
          ...lake.env,
          DATA_RATE_LIMITER: {
            async limit({ key }: { key: string }) {
              limiterKeys.push(key);
              return { success: true };
            },
          },
        },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 2);
    assert.deepEqual(limiterKeys, ["data:anonymous", "data:anonymous"]);
    assert.equal(lake.calls.length, 2);
  });

  test("clamps an over-cap blocks window to 5000", async () => {
    const lake = makeLakehouse();
    await callTool("get_chain_activity", { blocks: 99999 }, { env: lake.env });
    assert.match(lake.calls[0]!, /block_number > 8766082\b/);
  });

  test("rejects a non-positive / non-integer blocks argument", async () => {
    for (const blocks of [0, -5, 1.5]) {
      const res = await callTool(
        "get_chain_activity",
        { blocks },
        { env: makeLakehouse().env },
      );
      assert.equal(res.body.result.isError, true, `blocks=${blocks}`);
      assert.ok(res.body.result.content[0].text.includes("blocks"));
    }
  });

  test("errors cleanly when the lakehouse is unconfigured", async () => {
    const res = await callTool("get_chain_activity", {}, { env: {} });
    assert.equal(res.body.result.isError, true);
    assert.ok(
      res.body.result.content[0].text.includes("all-events tier"),
      "must surface a clear tier-unavailable message",
    );
  });

  test("errors cleanly when the lakehouse door is unreachable", async () => {
    const lake = makeLakehouse({ fail: true });
    const res = await callTool("get_chain_activity", {}, { env: lake.env });
    assert.equal(res.body.result.isError, true);
    assert.ok(res.body.result.content[0].text.includes("all-events tier"));
  });

  test("filters pool tax reports without an account", async () => {
    const rows = [18, 19].map((id, i) => ({
      block_number: 9,
      event_index: i,
      pallet: "SubtensorModule",
      method: "PoolLiquidityTaxed",
      phase: "Initialization",
      extrinsic_index: null,
      observed_at: 1700000000000,
      args: JSON.stringify({
        netuid: [id],
        tao_burned: [1],
        alpha_burned: [2],
      }),
    }));
    const { env } = makeLakehouse({ rows });
    const res = await callTool(
      "list_chain_events",
      { pool_tax_netuid: 18, block: 9 },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.equal(out.count, 1);
    assert.equal(out.events[0].event_index, 0);
    assert.match(out.events[0].summary, /pool tax/);
    const scoped = makeLakehouse({
      rows: rows.map((row) => ({
        ...row,
        phase: "ApplyExtrinsic",
        extrinsic_index: 1,
      })),
    });
    const result = await callTool(
      "get_extrinsic_chain_events",
      { ref: "9-1", pool_tax_netuid: 19 },
      { env: scoped.env },
    );
    assert.equal(result.body.result.isError, false);
    assert.deepEqual(
      result.body.result.structuredContent.events.map(
        (row: Row) => row.event_index,
      ),
      [1],
    );
  });

  test("event tools clamp at 100 and retain a cursor for the last report", async () => {
    const rows = Array.from({ length: 101 }, (_, index) => ({
      block_number: 9,
      event_index: 100 - index,
      pallet: "SubtensorModule",
      method: "PoolLiquidityTaxed",
      args: JSON.stringify({
        netuid: [18],
        tao_burned: [1],
        alpha_burned: [2],
      }),
      phase: "ApplyExtrinsic",
      extrinsic_index: 1,
      observed_at: 1700000000000,
    }));
    for (const [tool, filters] of [
      ["list_chain_events", { block: 9 }],
      ["get_extrinsic_chain_events", { ref: "9-1" }],
    ] as const) {
      for (const limit of [100, 101]) {
        const { env } = makeLakehouse({ rows });
        const args = { ...filters, pool_tax_netuid: 18, limit };
        const first = await callTool(tool, args, { env });
        const page = first.body.result.structuredContent;
        assert.equal(page.events.length, 100);
        assert.equal(page.events.at(-1).event_index, 1);
        assert.ok(page.next_cursor);
        const next = await callTool(
          tool,
          { ...args, cursor: page.next_cursor },
          { env },
        );
        assert.deepEqual(
          next.body.result.structuredContent.events.map(
            (row: Row) => row.event_index,
          ),
          [0],
        );
      }
    }
  });

  test("list_chain_events returns the event feed and applies its filters", async () => {
    const lake = makeLakehouse({
      rows: [
        {
          block_number: 4200000,
          event_index: 3,
          pallet: "SubtensorModule",
          method: "WeightsSet",
          args: '{"netuid":[7]}',
          phase: "ApplyExtrinsic",
          extrinsic_index: 2,
          observed_at: 1750009000000,
        },
      ],
    });
    const res = await callTool(
      "list_chain_events",
      { pallet: "SubtensorModule", method: "WeightsSet", limit: 10 },
      { env: lake.env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.count, 1);
    assert.equal(out.events[0].pallet, "SubtensorModule");
    assert.equal(out.events[0].method, "WeightsSet");
    // A filter that reached the WHERE clause, not one dropped on the way: a
    // silently unfiltered feed is a wrong answer that looks like a working one.
    assert.equal(lake.calls.length, 1, "the lakehouse was never queried");
    assert.match(lake.calls[0]!, /pallet = 'SubtensorModule'/);
    assert.match(lake.calls[0]!, /method = 'WeightsSet'/);
    assert.match(lake.calls[0]!, /LIMIT 10\b/);
  });

  test("list_chain_events surfaces the action-sentence summary field, null for an unmatched pallet.method (#8525)", async () => {
    const lake = makeLakehouse({
      rows: [
        {
          block_number: 4200000,
          event_index: 3,
          pallet: "System",
          method: "ExtrinsicSuccess",
          args: "{}",
          phase: "ApplyExtrinsic",
          extrinsic_index: 2,
          observed_at: 1750009000000,
        },
        {
          block_number: 4200000,
          event_index: 4,
          pallet: "NoSuchPallet",
          method: "NoSuchEvent",
          args: "{}",
          phase: "ApplyExtrinsic",
          extrinsic_index: 2,
          observed_at: 1750009000000,
        },
      ],
    });
    const res = await callTool(
      "list_chain_events",
      { limit: 10 },
      { env: lake.env },
    );
    const out = res.body.result.structuredContent;
    // Computed server-side from the DECODED args, by the same formatter every
    // other tier uses -- not a column the store hands back.
    assert.equal(out.events[0].summary, "Extrinsic executed successfully.");
    assert.equal(out.events[1].summary, null);
  });

  test("list_chain_events declines a filter it cannot express, as invalid_params", async () => {
    // The reader DECLINES an unusable filter rather than dropping it; silently
    // widening a filtered feed to everything would be the worse failure.
    const lake = makeLakehouse();
    const res = await callTool(
      "list_chain_events",
      { pallet: "Balances'; DROP TABLE" },
      { env: lake.env },
    );
    assert.equal(res.body.result.isError, true);
    // invalid_params, NOT tier_unavailable: the reader returns null for an
    // unusable filter and for an unreachable door alike, so telling the two
    // apart is a shared validator's job rather than the store's status code.
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
    assert.match(res.body.result.content[0].text, /pallet/);
    assert.equal(
      lake.calls.length,
      0,
      "an unusable filter must not be queried",
    );
  });

  test("list_chain_events errors cleanly when the lakehouse is unconfigured", async () => {
    const res = await callTool("list_chain_events", {}, { env: {} });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /all-events tier/);
  });

  test("list_chain_events applies the data API limiter before reading", async () => {
    const lake = makeLakehouse();
    const limiterKeys: string[] = [];
    const res = await callTool(
      "list_chain_events",
      {},
      {
        env: {
          ...lake.env,
          DATA_RATE_LIMITER: {
            async limit({ key }: { key: string }) {
              limiterKeys.push(key);
              return { success: false };
            },
          },
        },
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /Too many data API requests/);
    assert.deepEqual(limiterKeys, ["data:anonymous"]);
    assert.equal(lake.calls.length, 0);
  });

  test("list_chain_events scopes to one block+extrinsic and answers an empty feed", async () => {
    const lake = makeLakehouse({ rows: [] });
    const res = await callTool(
      "list_chain_events",
      { block: 4200000, extrinsic: 2, cursor: "1750009000000.4200000.3" },
      { env: lake.env },
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(res.body.result.structuredContent.events, []);
    assert.match(lake.calls[0]!, /block_number = 4200000\b/);
  });

  test("list_chain_events honours the legacy before cursor (#7895)", async () => {
    const lake = makeLakehouse({ rows: [] });
    await callTool("list_chain_events", { before: 4200000 }, { env: lake.env });
    // `before` is block-EXCLUSIVE, so the ceiling is one below it.
    assert.match(lake.calls[0]!, /block_number <= 4199999\b/);
  });

  test("list_chain_events prefers cursor over before when both are set (#7895)", async () => {
    const lake = makeLakehouse({ rows: [] });
    await callTool(
      "list_chain_events",
      { cursor: "1750009000000.4100000.3", before: 4200000 },
      { env: lake.env },
    );
    assert.match(lake.calls[0]!, /block_number <= 4100000\b/);
    assert.doesNotMatch(lake.calls[0]!, /block_number <= 4199999\b/);
  });

  test("list_chain_events surfaces an unreachable tier as tier_unavailable", async () => {
    const lake = makeLakehouse({ fail: true });
    const res = await callTool("list_chain_events", {}, { env: lake.env });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /all-events tier/);
  });
});

// #9146: the three MCP-only subnet loaders degrade rather than throw.
//
// They reach DATA_API directly (the all-events tier has no per-table
// tryDataApiTier flag) and used to throw on binding-absent, on a rejected
// binding, and on any non-ok status -- which is what they did in production
// once the Postgres box went away, verified live:
//
//   get_subnet_ownership_history(netuid: 1)
//     -> tier_unavailable: The chain-events tier returned an error (status 502)
//
// An agent can no more act on "the tier is down" than a browser can. What it
// CAN act on is a contract-shaped empty carrying #9120's in-band marker --
// the only channel MCP has, a tools/call result being
// { content, structuredContent, isError } with no headers.
//
// SCOPE IS DELIBERATE. src/data-api-mcp.ts's loaders (loadChainEventsFeed /
// loadChainActivity / loadBlockChainEvents) are SHARED with GraphQL, whose
// contract is the opposite ON PURPOSE -- tests/graphql.test.ts asserts "an
// absent all-events tier is a GraphQL error, not null-degrade", which is right
// for a transport that has structured errors. Degrading in the shared path
// would silently flip that, so list_chain_events and get_chain_activity keep
// throwing pending a decision about what GraphQL wants. These three are
// MCP-only (GraphQL carries its own byte-for-byte proxies) so they move alone.
describe("MCP subnet history/conviction tools degrade on a dead tier (#9146)", () => {
  const CASES: [string, string][] = [
    ["get_subnet_ownership_history", "ownership_changes"],
    ["get_subnet_lease_history", "lease_events"],
    ["get_subnet_conviction", "leaderboard"],
  ];

  // #9319: get_subnet_conviction now has a SECOND tier behind DATA_API -- a
  // live chain read (src/subnet-lock-state.ts). "Dead tier" therefore means
  // dead all the way down, so the chain has to be unreachable too or these
  // would assert against finney over the network. The other two tools never
  // call fetch; stubbing it for the whole block keeps one shape.
  const originalFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = (() =>
      Promise.reject(new Error("no network in tests"))) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function deadDataApi(mode: "5xx" | "reject") {
    return {
      fetch() {
        if (mode === "reject") throw new Error("binding rejected");
        return Promise.resolve(
          new Response(JSON.stringify({ error: "gone" }), { status: 502 }),
        );
      },
    };
  }

  for (const [tool, rowsKey] of CASES) {
    test(`${tool} returns a marked empty when the tier 5xxs`, async () => {
      const res = await callTool(
        tool,
        { netuid: 1 },
        { env: { DATA_API: deadDataApi("5xx") } },
      );
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false, `${tool} must not error`);
      assert.deepEqual(out[rowsKey], []);
      // Without this an agent reports "this subnet never changed hands" when
      // the truth is "we could not look".
      assert.deepEqual(out.degraded, { reason: "tier_unavailable" });
    });

    test(`${tool} returns a marked empty when the binding rejects`, async () => {
      const res = await callTool(
        tool,
        { netuid: 1 },
        { env: { DATA_API: deadDataApi("reject") } },
      );
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false);
      assert.deepEqual(out.degraded, { reason: "tier_unavailable" });
    });

    test(`${tool} returns a marked empty when the binding is absent`, async () => {
      const res = await callTool(tool, { netuid: 1 }, { env: {} });
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false);
      assert.deepEqual(out[rowsKey], []);
      assert.deepEqual(out.degraded, { reason: "tier_unavailable" });
    });
  }
});

// get_subnet_ownership_history reaches the same Postgres-backed all-events
// tier as get_chain_activity above (#6637), so its tests mock DATA_API the
// same way.
describe("MCP get_subnet_ownership_history (DATA_API binding)", () => {
  function makeDataApi({ payload, status = 200 }: Row = {}) {
    const calls: URL[] = [];
    return {
      calls,
      fetch(request: Request) {
        calls.push(new URL(request.url));
        return Promise.resolve(
          new Response(status === 200 ? JSON.stringify(payload) : "err", {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    };
  }

  test("returns the decoded ownership-change list from the data Worker", async () => {
    const dataApi = makeDataApi({
      payload: {
        schema_version: 1,
        netuid: 7,
        count: 1,
        ownership_changes: [
          {
            netuid: 7,
            old_coldkey: "5HHBZRFX9UiyG77qU1pn1qMceRYKeg2a4yGBwPCHCyDocX4i",
            new_coldkey: "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
            block_number: 8587754,
            observed_at: "2026-07-09T12:26:40.000Z",
          },
        ],
      },
    });
    const res = await callTool(
      "get_subnet_ownership_history",
      { netuid: 7 },
      { env: { DATA_API: dataApi } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.netuid, 7);
    assert.equal(out.count, 1);
    assert.equal(
      out.ownership_changes[0].old_coldkey,
      "5HHBZRFX9UiyG77qU1pn1qMceRYKeg2a4yGBwPCHCyDocX4i",
    );
    assert.equal(
      dataApi.calls[0].pathname,
      "/api/v1/subnets/7/ownership-history",
    );
  });

  test("a subnet with no ownership changes returns an empty list, not an error", async () => {
    const dataApi = makeDataApi({
      payload: {
        schema_version: 1,
        netuid: 4,
        count: 0,
        ownership_changes: [],
      },
    });
    const res = await callTool(
      "get_subnet_ownership_history",
      { netuid: 4 },
      { env: { DATA_API: dataApi } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.count, 0);
    assert.deepEqual(out.ownership_changes, []);
  });

  test("rejects a missing/invalid netuid argument", async () => {
    const res = await callTool(
      "get_subnet_ownership_history",
      {},
      { env: { DATA_API: makeDataApi() } },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("applies the data API limiter before fetching ownership history", async () => {
    const dataApi = makeDataApi({
      payload: {
        schema_version: 1,
        netuid: 7,
        count: 0,
        ownership_changes: [],
      },
    });
    const limiterKeys: string[] = [];
    const res = await callTool(
      "get_subnet_ownership_history",
      { netuid: 7 },
      {
        env: {
          DATA_API: dataApi,
          DATA_RATE_LIMITER: {
            async limit({ key }: { key: string }) {
              limiterKeys.push(key);
              return { success: true };
            },
          },
        },
      },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(limiterKeys, ["data:anonymous"]);
  });

  // Every field of the tool's projection has a fallback, because a tier that
  // answers 200 with a body missing them must not surface as `undefined` in a
  // structured result an agent then reasons over.
  test("a payload missing every field still projects a complete result", async () => {
    const dataApi = {
      fetch: async () => Response.json({}),
    };
    const res = await callTool(
      "get_subnet_ownership_history",
      { netuid: 3 },
      { env: { DATA_API: dataApi } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.schema_version, 1);
    assert.equal(out.netuid, 3);
    assert.equal(out.count, 0);
    assert.deepEqual(out.ownership_changes, []);
  });
});

// The MCP half of the ownership-history cold tier: the SAME lakehouse reader
// REST reaches, consulted only once DATA_API has already degraded.
describe("MCP get_subnet_ownership_history (native cold tier)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("a dead DATA_API is answered from the complete native ownership archive", async () => {
    const native = nativeOwnershipEnv([
      {
        pallet: "SubtensorModule",
        method: "SubnetOwnerChanged",
        block_number: 8_587_754,
        observed_at: 1_783_600_000_000,
        // Native projections may retain the source JSON argument encoding.
        args: JSON.stringify({ netuid: 7 }),
      },
      {
        pallet: "SubtensorModule",
        method: "SubnetOwnerChanged",
        args: JSON.stringify({}),
      },
    ]);
    const res = await callTool(
      "get_subnet_ownership_history",
      { netuid: 7 },
      { env: native.env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.count, 1, "the other subnet's transfer is filtered out");
    assert.equal(out.ownership_changes[0].block_number, 8_587_754);
    assert.equal(
      out.degraded,
      undefined,
      "a real answer must not carry the degraded marker",
    );
  });

  test("a lakehouse that also declines leaves the marked empty in place", async () => {
    globalThis.fetch = (async () => {
      throw new Error("lakehouse down");
    }) as unknown as typeof fetch;
    const res = await callTool(
      "get_subnet_ownership_history",
      { netuid: 7 },
      {
        env: {
          NATIVE_PROJECTIONS: "enabled",
          [NATIVE_FIXTURE_ENV]: "cfut_test",
        },
      },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.ownership_changes, []);
    assert.deepEqual(out.degraded, { reason: "tier_unavailable" });
  });
});

// get_subnet_lease_history (#6719) reaches the same Postgres-backed
// all-events tier as get_subnet_ownership_history above, so its tests mock
// DATA_API the same way.
describe("MCP get_subnet_lease_history (DATA_API binding)", () => {
  test("uses the native retained census, preserves its full contract and refuses an unqualified empty", async () => {
    const manifest = {
      version: 1,
      state: "complete",
      network: "mainnet",
      table: "chain_events",
      generation: "a".repeat(64),
      generatedAt: Date.now(),
      sourceFiles: 2,
      sourceRows: 1000,
      source: {
        table_uuid: "lease-fixture",
        snapshot: "9007199254740993",
        sequence: 1,
        coverage: null,
        identity: "b".repeat(64),
      },
      counts: { SubnetLeaseCreated: 0, SubnetLeaseTerminated: 0 },
    };
    const root = "metagraph/lease-presence-native/v1/mainnet";
    let proofAvailable = true;
    const dataApi = makeDataApi({ status: 503 });
    const limiterKeys: string[] = [];
    const env = {
      DATA_API: dataApi,
      DATA_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          limiterKeys.push(key);
          return { success: true };
        },
      },
      METAGRAPH_ARCHIVE: {
        async get(key: string) {
          assert.ok(
            [
              `${root}/current.json`,
              `${root}/${manifest.generation}/manifest.json`,
            ].includes(key),
          );
          if (!proofAvailable && !key.endsWith("current.json")) return null;
          return { size: 1000, json: async () => structuredClone(manifest) };
        },
      },
    };
    const res = await callTool(
      "get_subnet_lease_history",
      { netuid: 64 },
      { env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.degraded, undefined);
    assert.equal(out.count, 0);
    assert.deepEqual(out.lease_events, []);
    assert.equal(out.event_pallet, "SubtensorModule");
    assert.deepEqual(out.event_kinds, [
      "SubnetLeaseCreated",
      "SubnetLeaseTerminated",
    ]);
    const validate = new Ajv2020({ strict: false }).compile(
      outputSchemaFor("get_subnet_lease_history"),
    );
    assert.ok(validate(out), JSON.stringify(validate.errors));
    assert.equal(dataApi.calls.length, 0);
    assert.deepEqual(limiterKeys, ["data:anonymous"]);
    proofAvailable = false;
    const declined = await callTool(
      "get_subnet_lease_history",
      { netuid: 64 },
      { env },
    );
    assert.deepEqual(declined.body.result.structuredContent.degraded, {
      reason: "tier_unavailable",
    });
    assert.equal(dataApi.calls.length, 1);
  });

  function makeDataApi({ payload, status = 200, throws = false }: Row = {}) {
    const calls: URL[] = [];
    return {
      calls,
      fetch(request: Request) {
        calls.push(new URL(request.url));
        if (throws) return Promise.reject(new Error("network down"));
        return Promise.resolve(
          new Response(status === 200 ? JSON.stringify(payload) : "err", {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    };
  }

  test("returns the decoded lease-event list from the data Worker", async () => {
    const dataApi = makeDataApi({
      payload: {
        schema_version: 1,
        netuid: 7,
        count: 1,
        lease_events: [
          {
            event_kind: "SubnetLeaseCreated",
            beneficiary: "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
            block_number: 8587754,
            observed_at: "2026-07-09T12:26:40.000Z",
          },
        ],
      },
    });
    const res = await callTool(
      "get_subnet_lease_history",
      { netuid: 7 },
      { env: { DATA_API: dataApi } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.netuid, 7);
    assert.equal(out.count, 1);
    assert.equal(out.lease_events[0].event_kind, "SubnetLeaseCreated");
    assert.equal(out.event_pallet, "SubtensorModule");
    assert.deepEqual(out.event_kinds, [
      "SubnetLeaseCreated",
      "SubnetLeaseTerminated",
    ]);
    const validate = new Ajv2020({ strict: false }).compile(
      outputSchemaFor("get_subnet_lease_history"),
    );
    assert.ok(validate(out), JSON.stringify(validate.errors));
    assert.equal(dataApi.calls[0].pathname, "/api/v1/subnets/7/lease/history");
  });

  test("falls back to schema_version:1/count:0/lease_events:[] when the data Worker's payload is missing those fields", async () => {
    const dataApi = makeDataApi({ payload: {} });
    const res = await callTool(
      "get_subnet_lease_history",
      { netuid: 7 },
      { env: { DATA_API: dataApi } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.schema_version, 1);
    assert.equal(out.netuid, 7);
    assert.equal(out.count, 0);
    assert.deepEqual(out.lease_events, []);
  });

  test("a subnet that has never been leased returns an empty list, not an error", async () => {
    const dataApi = makeDataApi({
      payload: { schema_version: 1, netuid: 4, count: 0, lease_events: [] },
    });
    const res = await callTool(
      "get_subnet_lease_history",
      { netuid: 4 },
      { env: { DATA_API: dataApi } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.count, 0);
    assert.deepEqual(out.lease_events, []);
  });

  test("rejects a missing/invalid netuid argument", async () => {
    const res = await callTool(
      "get_subnet_lease_history",
      {},
      { env: { DATA_API: makeDataApi() } },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("applies the data API limiter before fetching lease history", async () => {
    const dataApi = makeDataApi({
      payload: { schema_version: 1, netuid: 7, count: 0, lease_events: [] },
    });
    const limiterKeys: string[] = [];
    const res = await callTool(
      "get_subnet_lease_history",
      { netuid: 7 },
      {
        env: {
          DATA_API: dataApi,
          DATA_RATE_LIMITER: {
            async limit({ key }: { key: string }) {
              limiterKeys.push(key);
              return { success: true };
            },
          },
        },
      },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(limiterKeys, ["data:anonymous"]);
  });
});

// get_subnet_conviction (#6638) reaches the same Postgres-backed all-events
// tier as get_subnet_ownership_history above, so its tests mock DATA_API
// the same way.
describe("MCP get_subnet_conviction falls back to the live chain tier (#9319)", () => {
  // The counterpart to the "dead tier" block above: there, nothing could
  // answer and the marked empty stood. Here DATA_API is equally dead but the
  // chain is reachable, so the tool serves a real board -- which is the whole
  // point of giving this route a second tier.
  test("answers from chain storage when DATA_API is down", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: unknown) => {
      const body = JSON.parse(
        String((init as { body?: string })?.body ?? "{}"),
      );
      const result =
        body.method === "chain_getHeader"
          ? { number: "0x85d1db" }
          : body.method === "chain_getFinalizedHead"
            ? `0x${"ab".repeat(32)}`
            : body.method === "state_getKeysPaged"
              ? []
              : null;
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
    }) as unknown as typeof fetch;
    try {
      const res = await callTool(
        "get_subnet_conviction",
        { netuid: 7 },
        {
          env: {
            DATA_API: {
              fetch: () =>
                Promise.resolve(new Response("gone", { status: 502 })),
            },
          },
        },
      );
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false);
      // A MEASURED empty board, not a marked one: the rates and the queried
      // block are real, so `degraded` must be absent.
      assert.equal(out.degraded, undefined, "the live tier answered");
      assert.equal(out.queried_at_block, 8_770_011);
      assert.equal(out.count, 0);
      assert.deepEqual(out.leaderboard, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("MCP get_subnet_conviction (DATA_API binding)", () => {
  function makeDataApi({ payload, status = 200 }: Row = {}) {
    const calls: URL[] = [];
    return {
      calls,
      fetch(request: Request) {
        calls.push(new URL(request.url));
        return Promise.resolve(
          new Response(status === 200 ? JSON.stringify(payload) : "err", {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    };
  }

  test("returns the rolled-forward leaderboard from the data Worker", async () => {
    const dataApi = makeDataApi({
      payload: {
        schema_version: 1,
        netuid: 1,
        queried_at_block: 8647076,
        unlock_rate: 934866,
        maturity_rate: 311622,
        king: "5CsvRJXuR955WojnGMdok1hbhffZyB4N5ocrv82f3p5A2zVp",
        ownership: {
          block_hash: `0x${"ef".repeat(32)}`,
          spec_version: 502,
          owner_coldkey: "owner",
          leader_coldkey: "leader",
          registered_at: 1,
          eligible_at: 2629801,
          alpha_out_raw: "110000000000",
          protocol_alpha_raw: "9000000000",
          burned_alpha_raw: "1000000000",
          eligible_alpha_raw: "100000000000",
          threshold_percent: 18,
          leader_percent: 5.76894849763,
          gap_alpha: 12.23105150237,
          status: "below_threshold",
        },
        count: 1,
        leaderboard: [
          {
            hotkey: "5CsvRJXuR955WojnGMdok1hbhffZyB4N5ocrv82f3p5A2zVp",
            is_owner: false,
            locked_mass: 12801009134,
            conviction: 5768948497.63,
          },
        ],
      },
    });
    const res = await callTool(
      "get_subnet_conviction",
      { netuid: 1 },
      { env: { DATA_API: dataApi } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.netuid, 1);
    assert.equal(out.unlock_rate, 934866);
    assert.equal(out.king, "5CsvRJXuR955WojnGMdok1hbhffZyB4N5ocrv82f3p5A2zVp");
    assert.equal(out.ownership.eligible_alpha_raw, "100000000000");
    assert.equal(out.ownership.status, "below_threshold");
    // A payload from before the owner-hotkey field narrows to a null, never
    // to a missing key the published outputSchema would have to tolerate.
    assert.equal(out.owner_hotkey, null);
    assert.equal(out.leaderboard[0].locked_mass, 12801009134);
    assert.equal(dataApi.calls[0].pathname, "/api/v1/subnets/1/conviction");
  });

  test("a subnet with no active challengers/owner lock returns an empty leaderboard, not an error", async () => {
    const dataApi = makeDataApi({
      payload: {
        schema_version: 1,
        netuid: 999,
        queried_at_block: 8647076,
        unlock_rate: 934866,
        maturity_rate: 311622,
        king: null,
        count: 0,
        leaderboard: [],
      },
    });
    const res = await callTool(
      "get_subnet_conviction",
      { netuid: 999 },
      { env: { DATA_API: dataApi } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.count, 0);
    assert.equal(out.king, null);
    assert.deepEqual(out.leaderboard, []);
  });

  // #9794. narrowConviction dropped `field_sources`, so this tool served LESS
  // than REST for the same payload and failed its own published outputSchema on
  // every call -- a schema that requires the key, and whose comment says it
  // mirrors the REST artifact field for field. Provenance (#9108) is the whole
  // point of the field: it says which values were read from chain and which
  // were reconstructed, and an agent that cannot see that cannot tell the
  // difference. Caught by validating production responses against their own
  // published schemas; the local gate missed it (#9795).
  test("publishes field_sources, and a tier that supplies its own wins", async () => {
    const withoutProvenance = await callTool(
      "get_subnet_conviction",
      { netuid: 1 },
      {
        env: {
          DATA_API: makeDataApi({
            payload: {
              schema_version: 1,
              netuid: 1,
              count: 0,
              leaderboard: [],
            },
          }),
        },
      },
    );
    const fallback =
      withoutProvenance.body.result.structuredContent.field_sources;
    assert.ok(
      fallback && typeof fallback === "object" && !Array.isArray(fallback),
      "a tier that answers without provenance must not be the one response that silently omits it",
    );

    // Both tiers compute the same conviction, so the vocabulary is the same
    // either way -- but a tier that states its own provenance is authoritative
    // over the builder's constant.
    const supplied = { conviction: { kind: "measured" } };
    const withProvenance = await callTool(
      "get_subnet_conviction",
      { netuid: 1 },
      {
        env: {
          DATA_API: makeDataApi({
            payload: {
              schema_version: 1,
              netuid: 1,
              count: 0,
              leaderboard: [],
              field_sources: supplied,
            },
          }),
        },
      },
    );
    assert.deepEqual(
      withProvenance.body.result.structuredContent.field_sources,
      supplied,
    );
  });

  test("rejects a missing/invalid netuid argument", async () => {
    const res = await callTool(
      "get_subnet_conviction",
      {},
      { env: { DATA_API: makeDataApi() } },
    );
    assert.equal(res.body.result.isError, true);
  });
});

describe("MCP get_subnet_performance", () => {
  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so this tool always returns the schema-stable zeroed card
  // (buildSubnetPerformance([], netuid)) -- a store mock, if bound, is never queried.
  test("returns a schema-stable zeroed card (the neurons tier read is retired)", async () => {
    const env = {
      METAGRAPH_HEALTH_DB: {
        prepare() {
          throw new Error(
            "the retired tier must not be queried -- neurons tier is retired",
          );
        },
      },
    };
    const res = await callTool(
      "get_subnet_performance",
      { netuid: 7 },
      { env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.neuron_count, 0);
    assert.equal(out.validator_count, 0);
    assert.equal(out.incentive, null);
    assert.equal(out.trust, null);
  });
});

describe("MCP get_subnet_snapshot", () => {
  // No Postgres-tier flags set and no DATA_API bound -- every one of the five
  // component tryDataApiTier calls degrades to its own schema-stable empty
  // fallback (get_subnet_performance's own precedent above), and the compound
  // handler just merges the five cold cards under their named keys.
  test("degrades to five schema-stable empty cards when every Postgres tier is cold", async () => {
    const res = await callTool("get_subnet_snapshot", { netuid: 7 }, {});
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.hyperparameters.netuid, 7);
    assert.equal(out.concentration.netuid, 7);
    assert.equal(out.concentration.neuron_count, 0);
    assert.equal(out.performance.netuid, 7);
    assert.equal(out.performance.neuron_count, 0);
    assert.equal(out.top_validators.netuid, 7);
    assert.equal(out.top_validators.validator_count, 0);
    assert.deepEqual(out.top_validators.validators, []);
    assert.equal(out.recent_events.netuid, 7);
    assert.equal(out.recent_events.event_count, 0);
    assert.deepEqual(out.recent_events.events, []);
  });

  test("snapshot cards preserve MCP slicing and the independent hyperparameter/event owners", async () => {
    const paths: string[] = [];
    const res = await callTool(
      "get_subnet_snapshot",
      { netuid: 7, top_validators_limit: 1 },
      {
        env: {
          METAGRAPH_NEURONS_SOURCE: "data-api",
          METAGRAPH_SUBNET_HYPERPARAMS_SOURCE: "data-api",
          DATA_API: {
            fetch: async (request: Request) => {
              const path = new URL(request.url).pathname;
              paths.push(path);
              if (path.endsWith("/concentration"))
                return Response.json({ netuid: 7, neuron_count: 4 });
              if (path.endsWith("/performance"))
                return Response.json({ netuid: 7, neuron_count: 4 });
              if (path.endsWith("/validators"))
                return Response.json({
                  netuid: 7,
                  validator_count: 2,
                  validators: [{ hotkey: "first" }, { hotkey: "second" }],
                });
              return Response.json({
                netuid: 7,
                hyperparameters: { tempo: 99 },
              });
            },
          },
        },
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.top_validators.validator_count, 1);
    assert.deepEqual(out.top_validators.validators, [{ hotkey: "first" }]);
    assert.equal(out.concentration.neuron_count, 4);
    assert.equal(out.performance.neuron_count, 4);
    assert.equal(out.hyperparameters.hyperparameters.tempo, 99);
    assert.equal(out.recent_events.event_count, 0);
    assert.deepEqual(
      paths.sort(),
      [
        "/api/v1/subnets/7/concentration",
        "/api/v1/subnets/7/performance",
        "/api/v1/subnets/7/validators",
        "/api/v1/subnets/7/hyperparameters",
      ].sort(),
    );
  });

  // A DATA_API stub that dispatches on pathname, mirroring the compare_subnets
  // multi-path mock pattern above -- one binding standing in for the five
  // distinct /api/v1/subnets/:netuid/* routes the compound handler fans out to.
  function subnetSnapshotPostgresEnv() {
    const calls: Row[] = [];
    return {
      calls,
      env: {
        METAGRAPH_SUBNET_HYPERPARAMS_SOURCE: "data-api",
        METAGRAPH_NEURONS_SOURCE: "data-api",
        METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
        DATA_API: {
          fetch: async (request: Request) => {
            const url = new URL(request.url);
            calls.push(url);
            if (url.pathname === "/api/v1/subnets/7/hyperparameters") {
              return Response.json({
                schema_version: 1,
                netuid: 7,
                captured_at: "2026-07-18T00:00:00.000Z",
                block_number: 1000,
                hyperparameters: { tempo: 99 },
              });
            }
            if (url.pathname === "/api/v1/subnets/7/concentration") {
              return Response.json({
                schema_version: 1,
                netuid: 7,
                neuron_count: 3,
                entity_count: 2,
              });
            }
            if (url.pathname === "/api/v1/subnets/7/performance") {
              return Response.json({
                schema_version: 1,
                netuid: 7,
                neuron_count: 3,
                validator_count: 2,
                incentive: 0.5,
                trust: 0.6,
              });
            }
            if (url.pathname === "/api/v1/subnets/7/validators") {
              return Response.json({
                schema_version: 1,
                netuid: 7,
                validator_count: 3,
                captured_at: "2026-07-18T00:00:00.000Z",
                block_number: 1000,
                validators: [
                  { hotkey: "5A", stake_tao: 300 },
                  { hotkey: "5B", stake_tao: 200 },
                  { hotkey: "5C", stake_tao: 100 },
                ],
              });
            }
            // /subnets/7/events is deliberately NOT served here. Four of these
            // five views still go through tryDataApiTier on a flag that
            // FORWARDS (hyperparams and neurons are both in
            // FORWARDABLE_TIER_FLAGS); the events view's flag is retired, so a
            // path served here would be a path production never requests. The
            // events fixture rides on the lakehouse instead -- see
            // subnetSnapshotEventsLake below.
            throw new Error(`unexpected DATA_API path: ${url.pathname}`);
          },
        },
      },
    };
  }

  /** One account_events row for the snapshot's `recent_events` view, which reads
   * the lakehouse (its own tier flag is retired) rather than the service
   * binding the other four views still forward to. */
  function subnetSnapshotEventsLake() {
    return lakehouse([
      {
        block_number: 4_200_000,
        event_index: 0,
        extrinsic_index: 1,
        event_kind: "Transfer",
        hotkey: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        coldkey: null,
        netuid: 7,
        uid: null,
        amount_tao: 1.5,
        alpha_amount: null,
        observed_at: 1_750_009_000_000,
      },
    ]);
  }

  test("composes all five views, from the two transports that answer them", async () => {
    // WAS "composes all five live Postgres-tier views under their named keys",
    // with all five served by one DATA_API double. Only FOUR of them can be:
    // METAGRAPH_ACCOUNT_EVENTS_SOURCE is retired, so `recent_events` came from
    // the composer's cold rung and the fifth mocked path was never requested.
    const lake = subnetSnapshotEventsLake();
    try {
      const { env } = subnetSnapshotPostgresEnv();
      const res = await callTool(
        "get_subnet_snapshot",
        { netuid: 7 },
        { env: { ...env, ...LAKEHOUSE_ENV } },
      );
      assert.equal(res.body.result.isError, false);
      const out = res.body.result.structuredContent;
      assert.equal(out.netuid, 7);
      assert.equal(out.hyperparameters.hyperparameters.tempo, 99);
      assert.equal(out.concentration.entity_count, 2);
      assert.equal(out.performance.incentive, 0.5);
      assert.equal(out.top_validators.validator_count, 3);
      assert.equal(
        out.recent_events.events[0].event_kind,
        "Transfer",
        "the events view must come from the lakehouse, not a zeroed card",
      );
      assert.match(lake.queries[0], /netuid = 7/);
    } finally {
      lake.restore();
    }
  });

  test("top_validators_limit slices the validator list and recomputes validator_count", async () => {
    const { env } = subnetSnapshotPostgresEnv();
    const res = await callTool(
      "get_subnet_snapshot",
      { netuid: 7, top_validators_limit: 2 },
      { env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.top_validators.validator_count, 2);
    assert.equal(out.top_validators.validators.length, 2);
    assert.equal(out.top_validators.validators[0].hotkey, "5A");
    assert.equal(out.top_validators.validators[1].hotkey, "5B");
  });

  test("recent_events_limit is forwarded to the events route", async () => {
    const { env, calls } = subnetSnapshotPostgresEnv();
    await callTool(
      "get_subnet_snapshot",
      { netuid: 7, recent_events_limit: 25 },
      {
        env: {
          ...env,
          DATA_API: {
            fetch: async (request: Request) => {
              const url = new URL(request.url);
              calls.push(url);
              if (url.pathname === "/api/v1/subnets/7/events") {
                assert.equal(url.searchParams.get("limit"), "25");
                return Response.json({
                  schema_version: 1,
                  netuid: 7,
                  event_count: 0,
                  limit: 25,
                  offset: 0,
                  next_cursor: null,
                  events: [],
                });
              }
              return Response.json({ netuid: 7 });
            },
          },
        },
      },
    );
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_snapshot", {}, {});
    assert.equal(res.body.result.isError, true);
  });
});

describe("MCP get_chain_signers", () => {
  // #4772 D1 retirement: the `extrinsics` D1 table is dropped in production,
  // so loadMcpChainSigners (src/mcp-server.ts) never issues a live store read
  // any more -- it always resolves to the schema-stable empty leaderboard via
  // buildChainSigners({..., rows: []}), regardless of any METAGRAPH_HEALTH_DB
  // mock the caller binds. A batch's shared limiter charge is still exercised
  // (its own D1-free coverage) by "a batch of identical signers calls shares
  // one limiter charge, not one per duplicate" below.

  test("rejects an invalid sort", async () => {
    const res = await callTool("get_chain_signers", { sort: "bogus" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /sort/i);
  });

  test("ranks signers by total_fee_tao when requested", async () => {
    const res = await callTool(
      "get_chain_signers",
      { window: "7d", sort: "total_fee_tao", limit: 50 },
      {},
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.sort, "total_fee_tao");
    assert.deepEqual(out.signers, []);
  });

  test("rejects an invalid window", async () => {
    const res = await callTool("get_chain_signers", { window: "99d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/i);
  });

  test("rejects an over-long call_module", async () => {
    const res = await callTool(
      "get_chain_signers",
      { call_module: "x".repeat(101) },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /call_module/i);
  });

  test("scopes the leaderboard by call_module", async () => {
    const res = await callTool(
      "get_chain_signers",
      { window: "30d", call_module: "Balances", limit: 10 },
      {},
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.deepEqual(out.signers, []);
  });

  test("returns an empty leaderboard on a a cold store store", async () => {
    const res = await callTool("get_chain_signers", {}, {});
    const out = res.body.result.structuredContent;
    assert.equal(out.signer_count, 0);
    assert.deepEqual(out.signers, []);
  });

  test("applies the data-tier limiter before the signers aggregation", async () => {
    const limiterKeys: string[] = [];
    const res = await callTool(
      "get_chain_signers",
      {},
      {
        env: {
          DATA_RATE_LIMITER: {
            async limit({ key }: { key: string }) {
              limiterKeys.push(key);
              return { success: false };
            },
          },
        },
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /Too many data API requests/);
    assert.deepEqual(limiterKeys, ["data:anonymous"]);
  });

  test("proceeds to the empty signers leaderboard when the data-tier limiter allows the request", async () => {
    const limiterKeys: string[] = [];
    const res = await callTool(
      "get_chain_signers",
      {},
      {
        env: {
          DATA_RATE_LIMITER: {
            async limit({ key }: { key: string }) {
              limiterKeys.push(key);
              return { success: true };
            },
          },
        },
      },
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(limiterKeys, ["data:anonymous"]);
    assert.deepEqual(res.body.result.structuredContent.signers, []);
  });

  test("returns an empty leaderboard when the Postgres-tier DATA_API call fails", async () => {
    // D1 is fully eliminated (2026-07-17, reconfirmed live 2026-07-25) -- this
    // used to mock a hanging D1 .all() call, but with no METAGRAPH_EXTRINSICS_SOURCE
    // flag set to "postgres", tryDataApiTier short-circuited on the tier-flag
    // check before ever touching that (fictional) D1 mock: vacuous, same as the
    // analytics.test.ts sibling bug this mirrors (metagraphed#8081 follow-up).
    // The real failure mode is a rejected DATA_API fetch.
    const env = {
      DATA_API: {
        fetch: async () => {
          throw new Error("DATA_API unreachable");
        },
      },
    };
    const res = await callTool("get_chain_signers", {}, { env });
    const out = res.body.result.structuredContent;
    assert.equal(out.signer_count, 0);
    assert.deepEqual(out.signers, []);
  });

  test("a batch of identical signers calls shares one limiter charge, not one per duplicate", async () => {
    let d1Calls = 0;
    let limiterCalls = 0;
    const env = {
      DATA_RATE_LIMITER: {
        async limit() {
          limiterCalls += 1;
          return { success: false };
        },
      },
      METAGRAPH_HEALTH_DB: {
        prepare() {
          d1Calls += 1;
          return {
            bind() {
              return {
                async all() {
                  return { results: [] };
                },
              };
            },
          };
        },
      },
    };
    const message = (id: unknown) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "get_chain_signers",
        arguments: { window: "7d", limit: 50 },
      },
    });
    const res = await rpc([message(1), message(2), message(3)], { env });
    assert.equal(res.status, 200);
    assert.equal(res.body.length, 3);
    for (const entry of res.body as unknown as Row[]) {
      assert.equal(entry.result.isError, true);
      assert.match(entry.result.content[0].text, /Too many data API requests/);
    }
    assert.equal(
      limiterCalls,
      1,
      "identical batched calls must share a single limiter charge",
    );
    assert.equal(d1Calls, 0);
  });
});

describe("MCP get_chain_fees", () => {
  // D1 fully eliminated (2026-07-16): extrinsics' D1 write path is retired
  // (#4772) and the table is dropped in production, so get_chain_fees now
  // goes tryDataApiTier -> buildChainFees({...}) on any miss/outage, never a
  // live D1 read. The COALESCE/median SQL-shape assertions this used to
  // verify against D1 now apply to Postgres's own equivalent query in
  // workers/data-api.ts's chain-fees route (its own dedicated coverage).
  test("derives the daily series and top payers from the projection's rows", async () => {
    // WAS a DATA_API double returning the FINISHED card -- avg_fee_tao,
    // median_fee_tao and all -- which the tool then handed straight back. Every
    // derived field asserted itself. METAGRAPH_EXTRINSICS_SOURCE forwards
    // nothing, so the card was never fetched either.
    //
    // The lane stores three row sets, and the medians ride SEPARATELY from the
    // daily aggregate because a median is not summable. So: 20 extrinsics of
    // which 14 signed, 8 TAO of fees -> avg 8/14, and the median comes from the
    // median_rows join rather than from anything in the daily row.
    const day = new Date().toISOString().slice(0, 10);
    const tier = forbiddenDataApi();
    const archive = archiveEnv({
      schema_version: 1,
      windows: {
        "7d": {
          newest_observed: 1_750_000_000_000,
          daily_rows: [
            {
              day,
              extrinsic_count: 20,
              signed_extrinsic_count: 14,
              total_fee_tao: 8,
              total_tip_tao: 2,
            },
          ],
          median_rows: [{ day, median_fee_tao: 0.4, median_tip_tao: 0.05 }],
          payer_rows: [
            {
              signer: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
              total_fee_tao: 4,
              total_tip_tao: 1,
              extrinsic_count: 6,
            },
          ],
        },
      },
    });
    const res = await callTool(
      "get_chain_fees",
      { window: "7d", limit: 25 },
      { env: { ...tier, ...(archive as unknown as Row) } },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(tier.paths, [], "the retired tier was consulted");
    assert.equal(out.window, "7d");
    assert.equal(out.day_count, 1);
    assert.equal(out.daily[0].extrinsic_count, 20);
    assert.equal(out.daily[0].signed_extrinsic_count, 14);
    assert.equal(out.daily[0].avg_fee_tao, 0.571428571, "8 / 14, derived");
    assert.equal(out.daily[0].median_fee_tao, 0.4, "from median_rows");
    assert.equal(out.daily[0].median_tip_tao, 0.05);
    assert.equal(out.top_fee_payers[0].total_fee_tao, 4);
  });

  test("trims an 8-day daily series to the requested 7d window (#8421)", async () => {
    // The lane can store a boundary day the window no longer covers (its own
    // cutoff is a timestamp, the rows are dates), so the trim has to happen on
    // the way out or a "7d" card publishes eight days.
    const eightDays = [
      "2026-07-26",
      "2026-07-25",
      "2026-07-24",
      "2026-07-23",
      "2026-07-22",
      "2026-07-21",
      "2026-07-20",
      "2026-07-19",
    ];
    const archive = archiveEnv({
      schema_version: 1,
      windows: {
        "7d": {
          newest_observed: 1_750_000_000_000,
          daily_rows: eightDays.map((day) => ({
            day,
            extrinsic_count: 1,
            signed_extrinsic_count: 1,
            total_fee_tao: 1,
            total_tip_tao: 0,
          })),
          median_rows: [],
          payer_rows: [],
        },
      },
    });
    const res = await callTool(
      "get_chain_fees",
      { window: "7d", limit: 25 },
      { env: archive as unknown as Row },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.day_count, 7);
    assert.equal(out.daily.length, 7);
    assert.equal(out.daily[0].day, "2026-07-26");
    assert.ok(!out.daily.some((x: Row) => x.day === "2026-07-19"));
  });

  test("a call_module scope declines when the fees artifact lacks module coverage", async () => {
    // Legacy artifacts must not lend their global totals to a module scope.
    const archive = archiveEnv({
      schema_version: 1,
      windows: {
        "30d": {
          newest_observed: 1_750_000_000_000,
          daily_rows: [
            {
              day: "2026-07-26",
              extrinsic_count: 9,
              signed_extrinsic_count: 9,
              total_fee_tao: 3,
              total_tip_tao: 0,
            },
          ],
          median_rows: [],
          payer_rows: [],
        },
      },
    });
    const res = await callTool(
      "get_chain_fees",
      { window: "30d", call_module: "Balances", limit: 10 },
      { env: archive as unknown as Row },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(archive.keys, ["metagraph/projections/chain-fees.json"]);
    assert.equal(out.window, "30d", "the label is still the caller's");
    assert.equal(out.day_count, 0);
    assert.deepEqual(out.daily, []);

    // The SAME projection answers the unscoped question, so the decline is the
    // scope and not a broken fixture.
    const open = await callTool(
      "get_chain_fees",
      { window: "30d", limit: 10 },
      { env: archive as unknown as Row },
    );
    assert.equal(open.body.result.structuredContent.day_count, 1);
  });

  test("rejects an invalid window", async () => {
    const res = await callTool("get_chain_fees", { window: "99d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/i);
  });

  test("rejects an over-long call_module", async () => {
    const res = await callTool(
      "get_chain_fees",
      { call_module: "x".repeat(101) },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /call_module/i);
  });

  test("returns empty series on a a cold store store", async () => {
    const res = await callTool("get_chain_fees", {}, {});
    const out = res.body.result.structuredContent;
    assert.equal(out.day_count, 0);
    assert.deepEqual(out.daily, []);
    assert.deepEqual(out.top_fee_payers, []);
  });
});

describe("MCP get_chain_registrations", () => {
  // D1 fully eliminated (2026-07-16): account_events' D1 write path is
  // retired (#4772) and the table is dropped in production, so
  // loadChainRegistrations (the D1-querying loader) is gone -- the tool now
  // goes tryDataApiTier -> buildChainRegistrations([], {...}) on any
  // miss/outage. This mocks the Postgres tier by running the same pure
  // builder the real Postgres route would.
  // The #9146 chain-registrations lane, which stores the per-subnet rows and the
  // network aggregate the builder needs -- the aggregate SEPARATELY, because one
  // hotkey registering on three subnets is three per-subnet rows and one
  // network-wide registrant.
  function registrationsPostgresEnv({
    network = { distinct_registrants: 7, newest_observed: 1_700_000_000_000 },
    subnets = [
      { netuid: 5, registrations: 12, distinct_registrants: 10 },
      { netuid: 2, registrations: 4, distinct_registrants: 4 },
    ],
  } = {}) {
    const window = { rows: subnets, network };
    return archiveEnv((key: string) =>
      key === "metagraph/projections/chain-registrations.json"
        ? { schema_version: 1, windows: { "7d": window, "30d": window } }
        : null,
    ) as unknown as Row;
  }

  test("returns the per-subnet leaderboard and network rollup from the Postgres tier", async () => {
    const res = await callTool(
      "get_chain_registrations",
      { window: "7d", limit: 20 },
      { env: registrationsPostgresEnv() },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.subnet_count, 2);
    // Leaderboard ranked by registrations DESC.
    assert.equal(out.subnets[0].netuid, 5);
    assert.equal(out.subnets[0].registrations, 12);
    assert.equal(out.subnets[0].registrations_per_registrant, 1.2);
    assert.equal(out.subnets[1].netuid, 2);
    // Network rollup: distinct_registrants from the aggregate row, registrations
    // summed across subnets (12 + 4).
    assert.equal(out.network.distinct_registrants, 7);
    assert.equal(out.network.registrations, 16);
  });

  test("rejects an invalid window", async () => {
    const res = await callTool(
      "get_chain_registrations",
      { window: "99d" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/i);
  });

  test("returns a schema-stable empty block on a a cold store store", async () => {
    const res = await callTool("get_chain_registrations", {}, {});
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet_count, 0);
    assert.equal(out.network.registrations, 0);
    assert.equal(out.network.registrations_per_registrant, null);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.intensity_distribution, null);
  });
});

describe("MCP run_saved_query (#6755/#6757)", () => {
  test("runs the subnet-leaderboard template", async () => {
    const res = await callTool(
      "run_saved_query",
      { query_id: "subnet-leaderboard", params: { limit: 5 } },
      {},
    );
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.equal(out.query_id, "subnet-leaderboard");
    assert.deepEqual(out.params, { board: null, limit: 5 });
    assert.ok(out.data && typeof out.data === "object");
  });

  test("runs the chain-registrations-window template on a cold Postgres tier", async () => {
    const res = await callTool(
      "run_saved_query",
      { query_id: "chain-registrations-window", params: { window: "30d" } },
      {},
    );
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.equal(out.query_id, "chain-registrations-window");
    assert.equal(out.params.window, "30d");
    assert.equal(out.data.subnet_count, 0);
  });

  test("omitting params runs the template with every default", async () => {
    const res = await callTool(
      "run_saved_query",
      { query_id: "chain-registrations-window" },
      {},
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.params.window, "7d");
  });

  test("rejects a missing query_id", async () => {
    const res = await callTool("run_saved_query", {}, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /query_id/);
  });

  test("rejects an unknown query_id", async () => {
    const res = await callTool(
      "run_saved_query",
      { query_id: "not-a-real-template" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(res.body.result.structuredContent.error.code, "not_found");
  });

  test("rejects an invalid param", async () => {
    const res = await callTool(
      "run_saved_query",
      {
        query_id: "subnet-leaderboard",
        params: { board: "not-a-board" },
      },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
  });

  test("rejects an unrecognized top-level argument", async () => {
    const res = await callTool(
      "run_saved_query",
      { query_id: "subnet-leaderboard", unexpected: true },
      {},
    );
    assert.equal(res.body.result.isError, true);
  });
});

describe("MCP decode_evm_call (#6725/#6729)", () => {
  const SUBNET_ADDRESS = "0x0000000000000000000000000000000000000803";

  test("decodes a real precompile call end-to-end", async () => {
    const fn = EVM_PRECOMPILE_BY_ADDRESS.get(SUBNET_ADDRESS)!.functions.find(
      (f) => f.name === "getWeightsVersionKey",
    );
    const res = await callTool(
      "decode_evm_call",
      { to: SUBNET_ADDRESS, input: `${fn!.selector}${"7".padStart(64, "0")}` },
      {},
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(res.body.result.structuredContent, {
      precompile: "Subnet",
      address: SUBNET_ADDRESS,
      function: "getWeightsVersionKey",
      signature: fn!.signature,
      args: { netuid: 7 },
    });
  });

  test("returns precompile:null for a non-precompile address", async () => {
    const res = await callTool(
      "decode_evm_call",
      {
        to: "0x7e4c9cc4b96eeb035aa16f1a73df55252dc7055c",
        input: "0x12345678",
      },
      {},
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(res.body.result.structuredContent, {
      precompile: null,
      address: null,
      function: null,
    });
  });

  test("identifies the precompile with function:null for an unrecognized selector", async () => {
    const res = await callTool(
      "decode_evm_call",
      { to: SUBNET_ADDRESS, input: "0xffffffff" },
      {},
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(res.body.result.structuredContent, {
      precompile: "Subnet",
      address: SUBNET_ADDRESS,
      function: null,
    });
  });

  test("rejects a malformed `to` address", async () => {
    const res = await callTool(
      "decode_evm_call",
      { to: "not-an-address", input: "0x12345678" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /`to`/);
  });

  test("rejects malformed `input`", async () => {
    const res = await callTool(
      "decode_evm_call",
      { to: SUBNET_ADDRESS, input: "not-hex" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /`input`/);
  });
});

describe("MCP get_evm_address_mapping (#6725/#6728)", () => {
  const H160 = "0x0000000000000000000000000000000000000001";
  // Same golden AccountId32 <-> SS58 pair as tests/sudo-key.test.ts /
  // tests/address-mapping.test.ts -- verifies this tool's own eth_call
  // parsing, not a claim about what this H160 maps to on the real chain.
  const GOLDEN_ETH_CALL_RESULT =
    "0x4471816662ea3cfadc9868e5f083e26a3be6706b8d8dad7fbef565983afb3556";
  const GOLDEN_SS58 = "5DcSqBNqCmfdJZRGFSwwcRb2dZdJHZuKK8Tb1Gx8gbmF5E8s";

  test("returns the SS58-encoded mapping from finney RPC", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({ result: GOLDEN_ETH_CALL_RESULT }),
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_evm_address_mapping", { h160: H160 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.h160, H160);
      assert.equal(out.ss58, GOLDEN_SS58);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("ss58 is null on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: false,
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_evm_address_mapping", { h160: H160 }, {});
      assert.equal(res.body.result.structuredContent.ss58, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("rejects a malformed h160", async () => {
    const res = await callTool(
      "get_evm_address_mapping",
      { h160: "not-an-address" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /`h160`/);
  });
});

describe("MCP get_chain_transfers", () => {
  // D1 fully eliminated (2026-07-17): account_events' D1 write path is
  // retired (#4772) and the table is dropped in production, so
  // get_chain_transfers now goes tryDataApiTier -> buildChainTransfers({...})
  // on any miss/outage, never a live store read. This mocks the Postgres tier by
  // running the same pure builder over the caller's own window query param,
  // so the mocked response is byte-identical to what production would
  // actually serve.
  // The #9146 chain-transfers lane. `totals` rides separately from the sender
  // and receiver lists for the same reason it does on every other lane here: a
  // unique-address count does not sum across a capped page, and the top-sender
  // SHARE needs the window's own volume as its denominator.
  function chainTransfersPostgresEnv({ totals, senders, receivers }: Row) {
    const window = { totals, senders, receivers };
    return {
      env: archiveEnv((key: string) =>
        key === "metagraph/projections/chain-transfers.json"
          ? { schema_version: 1, windows: { "7d": window, "30d": window } }
          : null,
      ) as unknown as Row,
    };
  }

  test("aggregates volume and ranks top senders/receivers", async () => {
    const res = await callTool(
      "get_chain_transfers",
      { window: "7d", limit: 5 },
      chainTransfersPostgresEnv({
        totals: {
          transfer_count: 10,
          total_volume_tao: 100,
          unique_senders: 4,
          unique_receivers: 6,
        },
        senders: [{ address: "5Sa", volume_tao: 80, transfer_count: 5 }],
        receivers: [{ address: "5Rx", volume_tao: 60, transfer_count: 4 }],
      }),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.total_volume_tao, 100);
    assert.equal(out.top_senders[0].address, "5Sa");
    assert.equal(out.top_receivers[0].address, "5Rx");
    assert.equal(out.top_sender_share, 0.8);
  });

  test("defaults to the 7d window", async () => {
    const res = await callTool("get_chain_transfers", {}, {});
    assert.equal(res.body.result.structuredContent.window, "7d");
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_chain_transfers", { window: "1y" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("degrades to schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_transfers", { window: "30d" });
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "30d");
    assert.equal(out.total_volume_tao, 0);
    assert.equal(out.top_sender_share, null);
    assert.deepEqual(out.top_senders, []);
    assert.deepEqual(out.top_receivers, []);
  });
});

describe("MCP stake-flow and movers economics tools", () => {
  const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  // account_events' D1 write path is retired (#4772) and the table is dropped
  // in production, so get_subnet_stake_flow and every get_account_* footprint
  // tool below now goes tryDataApiTier -> buildXxx({...}) on any miss/outage,
  // never a live store read. These mock the Postgres tier by running the real
  // pure builder over the caller's own window query param, so the mocked
  // response is byte-identical to what production would actually serve --
  // mirrors chainTransfersPostgresEnv above.
  function stakeFlowPostgresEnv(netuid: unknown, rows: Row[] = []) {
    return {
      env: {
        METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
        DATA_API: {
          fetch: async (request: Request) => {
            const url = new URL(request.url);
            const window = url.searchParams.get("window") || undefined;
            return Response.json({
              data: buildStakeFlow(rows, netuid, { window }),
            });
          },
        },
      },
    };
  }

  function accountEventsPostgresEnv(
    buildFn: (rows: Row[], address: string, opts: { window?: string }) => Row,
    address: string,
    rows: Row[] = [],
  ) {
    return {
      env: {
        METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
        DATA_API: {
          fetch: async (request: Request) => {
            const url = new URL(request.url);
            const window = url.searchParams.get("window") || undefined;
            return Response.json({ data: buildFn(rows, address, { window }) });
          },
        },
      },
    };
  }

  // neuron_daily's D1 write path is retired (#4772) and the table is dropped
  // in production, so get_subnet_movers now goes tryDataApiTier ->
  // buildMovers([], [], {...}) on any miss/outage, never a live store read. This
  // mocks the Postgres tier by running the real pure builder over the
  // caller's own window/sort/limit query params -- get_subnet_movers reads
  // the raw tryDataApiTier body directly (no .data wrapper), unlike the
  // account_events-backed tools above.
  function moversPostgresEnv({
    startRows = [],
    endRows = [],
  }: { startRows?: Row[]; endRows?: Row[] } = {}) {
    return {
      env: {
        METAGRAPH_NEURONS_SOURCE: "data-api",
        DATA_API: {
          fetch: async (request: Request) => {
            const url = new URL(request.url);
            const window = url.searchParams.get("window") || undefined;
            const sort = url.searchParams.get("sort") || undefined;
            const limitParam = url.searchParams.get("limit");
            return Response.json(
              buildMovers(startRows, endRows, {
                window,
                startDate: null,
                endDate: null,
                sort,
                limit: limitParam == null ? undefined : Number(limitParam),
              }),
            );
          },
        },
      },
    };
  }

  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_stake_flow always returns the schema-stable zeroed
  // card (buildStakeFlow([], netuid, {window})) regardless of `direction` --
  // covered by "degrades to zeros on a cold store" below; account_events row-shaping
  // and direction-narrowing are no longer reachable from this tool.

  test("get_subnet_stake_flow rejects an unsupported direction", async () => {
    const res = await callTool("get_subnet_stake_flow", {
      netuid: 7,
      direction: "sideways",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /direction must be one of/);
  });

  test("get_subnet_stake_flow rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_stake_flow", {
      netuid: 7,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_subnet_stake_flow rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_stake_flow", { window: "30d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });

  test("get_subnet_stake_flow degrades to zeros on a cold store", async () => {
    const res = await callTool("get_subnet_stake_flow", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.net_flow_tao, 0);
    assert.equal(out.stake_events, 0);
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_stake_flow always returns the schema-stable
  // zeroed card (buildAccountStakeFlow([], ss58, {window})) -- covered by
  // "degrades to zeros on a cold store" below; account_events row-shaping and
  // direction-narrowing are no longer reachable from this tool.

  test("get_account_stake_flow rejects a missing ss58", async () => {
    const res = await callTool("get_account_stake_flow", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/i);
  });

  test("get_account_stake_flow rejects an unsupported window", async () => {
    const res = await callTool("get_account_stake_flow", {
      ss58: SS58,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_account_stake_flow rejects an unsupported direction", async () => {
    const res = await callTool("get_account_stake_flow", {
      ss58: SS58,
      direction: "sideways",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /direction must be one of/);
  });

  test("get_account_stake_flow degrades to zeros on a cold store", async () => {
    const res = await callTool("get_account_stake_flow", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.address, SS58);
    assert.equal(out.window, "30d");
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_stake_moves always returns the schema-stable
  // zeroed card (buildAccountStakeMoves([], ss58, {window})) on a miss/outage --
  // covered by "degrades to zeros on a cold store" below; the "payload validates"
  // test further down configures a real Postgres tier via accountEventsPostgresEnv.

  test("get_account_stake_moves rejects a missing ss58", async () => {
    const res = await callTool("get_account_stake_moves", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/i);
  });

  test("get_account_stake_moves rejects an unsupported window", async () => {
    const res = await callTool("get_account_stake_moves", {
      ss58: SS58,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_account_stake_moves degrades to zeros on a cold store", async () => {
    const res = await callTool("get_account_stake_moves", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.address, SS58);
    assert.equal(out.window, "30d");
    assert.equal(out.total_movements, 0);
    assert.equal(out.subnet_count, 0);
    assert.equal(out.concentration, null);
    assert.equal(out.dominant_netuid, null);
    assert.deepEqual(out.subnets, []);
  });

  test("get_account_stake_moves payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_account_stake_moves");
    const res = await callTool(
      "get_account_stake_moves",
      { ss58: SS58 },
      accountEventsPostgresEnv(buildAccountStakeMoves, SS58, [
        {
          netuid: 7,
          movements: 2,
          first_observed: 1_717_000_000_000,
          last_observed: 1_717_500_000_000,
        },
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_axon_removals always returns the schema-stable
  // zeroed card (buildAccountAxonRemovals([], ss58, {window})) on a miss/outage --
  // covered by "degrades to zeros on a cold store" below; the "payload validates"
  // test further down configures a real Postgres tier via accountEventsPostgresEnv.

  test("get_account_axon_removals rejects a missing ss58", async () => {
    const res = await callTool("get_account_axon_removals", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/i);
  });

  test("get_account_axon_removals rejects an unsupported window", async () => {
    const res = await callTool("get_account_axon_removals", {
      ss58: SS58,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_account_axon_removals degrades to zeros on a cold store", async () => {
    const res = await callTool("get_account_axon_removals", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.address, SS58);
    assert.equal(out.window, "30d");
    assert.equal(out.total_removals, 0);
    assert.equal(out.subnet_count, 0);
    assert.equal(out.concentration, null);
    assert.equal(out.dominant_netuid, null);
    assert.deepEqual(out.subnets, []);
  });

  test("get_account_axon_removals payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_account_axon_removals");
    const res = await callTool(
      "get_account_axon_removals",
      { ss58: SS58 },
      accountEventsPostgresEnv(buildAccountAxonRemovals, SS58, [
        {
          netuid: 7,
          removals: 2,
          first_observed: 1_717_000_000_000,
          last_observed: 1_717_500_000_000,
        },
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_prometheus always returns the schema-stable
  // zeroed card (buildAccountPrometheus([], ss58, {window})) on a miss/outage --
  // covered by "degrades to zeros on a cold store" below; the "payload validates"
  // test further down configures a real Postgres tier via accountEventsPostgresEnv.

  test("get_account_prometheus rejects a missing ss58", async () => {
    const res = await callTool("get_account_prometheus", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/i);
  });

  test("get_account_prometheus rejects an unsupported window", async () => {
    const res = await callTool("get_account_prometheus", {
      ss58: SS58,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_account_prometheus degrades to zeros on a cold store", async () => {
    const res = await callTool("get_account_prometheus", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.address, SS58);
    assert.equal(out.window, "30d");
    assert.equal(out.total_announcements, 0);
    assert.equal(out.subnet_count, 0);
    assert.equal(out.concentration, null);
    assert.equal(out.dominant_netuid, null);
    assert.deepEqual(out.subnets, []);
  });

  test("get_account_prometheus payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_account_prometheus");
    const res = await callTool(
      "get_account_prometheus",
      { ss58: SS58 },
      accountEventsPostgresEnv(buildAccountPrometheus, SS58, [
        {
          netuid: 7,
          announcements: 2,
          first_observed: 1_717_000_000_000,
          last_observed: 1_717_500_000_000,
        },
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_registrations always returns the schema-stable
  // zeroed card (buildAccountRegistrations([], ss58, {window})) on a miss/outage --
  // covered by "degrades to zeros on a cold store" below; the "payload validates"
  // test further down configures a real Postgres tier via accountEventsPostgresEnv.

  test("get_account_registrations rejects a missing ss58", async () => {
    const res = await callTool("get_account_registrations", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/i);
  });

  test("get_account_registrations rejects an unsupported window", async () => {
    const res = await callTool("get_account_registrations", {
      ss58: SS58,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_account_registrations degrades to zeros on a cold store", async () => {
    const res = await callTool("get_account_registrations", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.address, SS58);
    assert.equal(out.window, "30d");
    assert.equal(out.total_registrations, 0);
    assert.equal(out.subnet_count, 0);
    assert.equal(out.concentration, null);
    assert.equal(out.dominant_netuid, null);
    assert.deepEqual(out.subnets, []);
  });

  test("get_account_registrations payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_account_registrations");
    const res = await callTool(
      "get_account_registrations",
      { ss58: SS58 },
      accountEventsPostgresEnv(buildAccountRegistrations, SS58, [
        {
          netuid: 7,
          registrations: 2,
          first_observed: 1_717_000_000_000,
          last_observed: 1_717_500_000_000,
        },
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_serving always returns the schema-stable zeroed
  // card (buildAccountServing([], ss58, {window})) on a miss/outage -- covered
  // by "degrades to zeros on a cold store" below; the "payload validates" test
  // further down configures a real Postgres tier via accountEventsPostgresEnv.

  test("get_account_serving rejects a missing ss58", async () => {
    const res = await callTool("get_account_serving", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/i);
  });

  test("get_account_serving rejects an unsupported window", async () => {
    const res = await callTool("get_account_serving", {
      ss58: SS58,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_account_serving degrades to zeros on a cold store", async () => {
    const res = await callTool("get_account_serving", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.address, SS58);
    assert.equal(out.window, "30d");
    assert.equal(out.total_announcements, 0);
    assert.equal(out.subnet_count, 0);
    assert.equal(out.concentration, null);
    assert.equal(out.dominant_netuid, null);
    assert.deepEqual(out.subnets, []);
  });

  test("get_account_serving payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_account_serving");
    const res = await callTool(
      "get_account_serving",
      { ss58: SS58 },
      accountEventsPostgresEnv(buildAccountServing, SS58, [
        {
          netuid: 7,
          announcements: 2,
          first_observed: 1_717_000_000_000,
          last_observed: 1_717_500_000_000,
        },
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_deregistrations always returns the schema-stable
  // zeroed card (buildAccountDeregistrations([], ss58, {window})) on a miss/outage
  // -- covered by "degrades to zeros on a cold store" below; the "payload validates"
  // test further down configures a real Postgres tier via accountEventsPostgresEnv.

  test("get_account_deregistrations rejects a missing ss58", async () => {
    const res = await callTool("get_account_deregistrations", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/i);
  });

  test("get_account_deregistrations rejects an unsupported window", async () => {
    const res = await callTool("get_account_deregistrations", {
      ss58: SS58,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_account_deregistrations degrades to zeros on a cold store", async () => {
    const res = await callTool("get_account_deregistrations", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.address, SS58);
    assert.equal(out.window, "30d");
    assert.equal(out.total_deregistrations, 0);
    assert.equal(out.subnet_count, 0);
    assert.equal(out.concentration, null);
    assert.equal(out.dominant_netuid, null);
    assert.deepEqual(out.subnets, []);
  });

  test("get_account_deregistrations payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_account_deregistrations");
    const res = await callTool(
      "get_account_deregistrations",
      { ss58: SS58 },
      accountEventsPostgresEnv(buildAccountDeregistrations, SS58, [
        {
          netuid: 7,
          deregistrations: 2,
          first_observed: 1_717_000_000_000,
          last_observed: 1_717_500_000_000,
        },
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_weight_setters always returns the schema-stable
  // zeroed card (buildAccountWeightSetters([], ss58, {window})) on a miss/outage
  // -- covered by "degrades to zeros on a cold store" below; the "payload validates"
  // test further down configures a real Postgres tier via accountEventsPostgresEnv.

  test("get_account_weight_setters rejects a missing ss58", async () => {
    const res = await callTool("get_account_weight_setters", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/i);
  });

  test("get_account_weight_setters rejects an unsupported window", async () => {
    const res = await callTool("get_account_weight_setters", {
      ss58: SS58,
      window: "90d",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_account_weight_setters degrades to zeros on a cold store", async () => {
    const res = await callTool("get_account_weight_setters", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.address, SS58);
    assert.equal(out.window, "7d");
    assert.equal(out.total_weight_sets, 0);
    assert.equal(out.subnet_count, 0);
    assert.equal(out.concentration, null);
    assert.equal(out.dominant_netuid, null);
    assert.deepEqual(out.subnets, []);
  });

  test("get_account_weight_setters payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_account_weight_setters");
    const res = await callTool(
      "get_account_weight_setters",
      { ss58: SS58 },
      accountEventsPostgresEnv(buildAccountWeightSetters, SS58, [
        {
          netuid: 7,
          weight_sets: 2,
          first_observed: 1_717_000_000_000,
          last_observed: 1_717_500_000_000,
        },
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // neuron_daily's D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_movers always returns the schema-stable empty
  // leaderboard (buildMovers([], [], {window, startDate:null, endDate:null,
  // sort, limit})) -- covered by "degrades to an empty leaderboard on a cold store"
  // below; neuron_daily boundary-snapshot row-shaping is no longer reachable
  // from this tool.

  test("get_subnet_movers rejects an invalid sort", async () => {
    const res = await callTool("get_subnet_movers", { sort: "liquidity" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /sort must be one of/);
  });

  test("get_subnet_movers rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_movers", { window: "1y" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_subnet_movers degrades to an empty leaderboard on a cold store", async () => {
    const res = await callTool("get_subnet_movers", { window: "7d" });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.deepEqual(out.movers, []);
    assert.equal(out.subnet_count, 0);
  });

  test("stake-flow and movers payloads validate against outputSchemas", async () => {
    const ajv = new Ajv2020({ strict: false });
    const validatorFor = (name: string) => ajv.compile(outputSchemaFor(name));
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-30T00:00:00.000Z"));
    try {
      const subnetStake = await callTool(
        "get_subnet_stake_flow",
        { netuid: 7, window: "30d" },
        stakeFlowPostgresEnv(7, [
          {
            event_kind: "StakeAdded",
            total_tao: 1,
            event_count: 1,
            last_observed: 1,
          },
        ]),
      );
      assert.ok(
        validatorFor("get_subnet_stake_flow")(
          subnetStake.body.result.structuredContent,
        ),
      );
      const accountStake = await callTool(
        "get_account_stake_flow",
        { ss58: SS58 },
        accountEventsPostgresEnv(buildAccountStakeFlow, SS58, []),
      );
      assert.ok(
        validatorFor("get_account_stake_flow")(
          accountStake.body.result.structuredContent,
        ),
      );
      const accountMoves = await callTool(
        "get_account_stake_moves",
        { ss58: SS58 },
        accountEventsPostgresEnv(buildAccountStakeMoves, SS58, []),
      );
      assert.ok(
        validatorFor("get_account_stake_moves")(
          accountMoves.body.result.structuredContent,
        ),
      );
      const accountAxonRemovals = await callTool(
        "get_account_axon_removals",
        { ss58: SS58 },
        accountEventsPostgresEnv(buildAccountAxonRemovals, SS58, []),
      );
      assert.ok(
        validatorFor("get_account_axon_removals")(
          accountAxonRemovals.body.result.structuredContent,
        ),
      );
      const accountPrometheus = await callTool(
        "get_account_prometheus",
        { ss58: SS58 },
        accountEventsPostgresEnv(buildAccountPrometheus, SS58, []),
      );
      assert.ok(
        validatorFor("get_account_prometheus")(
          accountPrometheus.body.result.structuredContent,
        ),
      );
      const accountRegistrations = await callTool(
        "get_account_registrations",
        { ss58: SS58 },
        accountEventsPostgresEnv(buildAccountRegistrations, SS58, []),
      );
      assert.ok(
        validatorFor("get_account_registrations")(
          accountRegistrations.body.result.structuredContent,
        ),
      );
      const accountWeightSetters = await callTool(
        "get_account_weight_setters",
        { ss58: SS58 },
        accountEventsPostgresEnv(buildAccountWeightSetters, SS58, []),
      );
      assert.ok(
        validatorFor("get_account_weight_setters")(
          accountWeightSetters.body.result.structuredContent,
        ),
      );
      const accountServing = await callTool(
        "get_account_serving",
        { ss58: SS58 },
        accountEventsPostgresEnv(buildAccountServing, SS58, []),
      );
      assert.ok(
        validatorFor("get_account_serving")(
          accountServing.body.result.structuredContent,
        ),
      );
      const accountDeregistrations = await callTool(
        "get_account_deregistrations",
        { ss58: SS58 },
        accountEventsPostgresEnv(buildAccountDeregistrations, SS58, []),
      );
      assert.ok(
        validatorFor("get_account_deregistrations")(
          accountDeregistrations.body.result.structuredContent,
        ),
      );
      const movers = await callTool(
        "get_subnet_movers",
        { limit: 3 },
        moversPostgresEnv({
          startRows: [
            {
              netuid: 7,
              neuron_count: 10,
              validator_count: 2,
              total_stake_alpha: 100,
              total_emission_tao: 1,
            },
          ],
          endRows: [
            {
              netuid: 7,
              neuron_count: 12,
              validator_count: 3,
              total_stake_alpha: 120,
              total_emission_tao: 1.5,
            },
          ],
        }),
      );
      assert.ok(
        validatorFor("get_subnet_movers")(movers.body.result.structuredContent),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("MCP get_subnet_event_summary", () => {
  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_event_summary always returns the schema-stable
  // empty summary (buildSubnetEventSummary([], [], netuid, {window, limit})) --
  // covered by "defaults to the 30d window and degrades to an empty summary on
  // a cold store" below; account_events row-shaping is no longer reachable from this
  // tool. `limit` is still echoed/clamped from `args`, so that assertion stays
  // meaningful without a store mock.
  test("echoes a custom limit even with no D1 data to shape", async () => {
    const res = await callTool("get_subnet_event_summary", {
      netuid: 7,
      window: "7d",
      limit: 2,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.window, "7d");
    assert.equal(out.limit, 2);
    assert.equal(out.total_events, 0);
    assert.equal(out.recent_event_count, 0);
  });

  test("defaults to the 30d window and degrades to an empty summary on a cold store", async () => {
    const res = await callTool("get_subnet_event_summary", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.limit, 10);
    assert.equal(out.total_events, 0);
    assert.equal(out.recent_event_count, 0);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_event_summary", {
      netuid: 7,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_event_summary", { window: "30d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });

  test("rejects a non-integer netuid", async () => {
    const res = await callTool("get_subnet_event_summary", { netuid: "seven" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });
});

// account_events' D1 write path is retired (#4772) and the table is dropped in
// production, so every get_subnet_* single-card activity tool below now goes
// tryDataApiTier -> buildSubnetXxx(null, netuid, {window}) on any miss/outage,
// never a live store read. This mocks the Postgres tier by running the real pure
// builder over the caller's own window query param, so the mocked response is
// byte-identical to what production would actually serve -- mirrors
// chainTransfersPostgresEnv/accountEventsPostgresEnv above. Unlike the
// account_events-backed get_account_* tools, these read the raw tryDataApiTier
// body directly (no .data wrapper), matching get_subnet_movers.
function subnetEventsPostgresEnv(
  buildFn: (row: Row | null, netuid: unknown, opts: { window?: string }) => Row,
  netuid: unknown,
  row: Row | null = null,
) {
  return {
    env: {
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      DATA_API: {
        fetch: async (request: Request) => {
          const url = new URL(request.url);
          const window = url.searchParams.get("window") || undefined;
          return Response.json(buildFn(row, netuid, { window }));
        },
      },
    },
  };
}

describe("MCP get_subnet_stake_moves", () => {
  test("cold subnet degrades to a schema-stable empty summary", async () => {
    const res = await callTool("get_subnet_stake_moves", { netuid: 5 });
    const out = res.body.result.structuredContent;
    assert.equal(out.movements, 0);
    assert.equal(out.distinct_movers, 0);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_stake_moves", {
      netuid: 5,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_stake_moves", { window: "7d" });
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_stake_moves payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_subnet_stake_moves");
    const res = await callTool(
      "get_subnet_stake_moves",
      { netuid: 5 },
      subnetEventsPostgresEnv(buildSubnetStakeMoves, 5, {
        movements: 6,
        distinct_movers: 2,
        newest_observed: 1_717_500_000_000,
      }),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });
});

describe("MCP get_subnet_stake_transfers", () => {
  test("cold subnet degrades to a schema-stable empty summary", async () => {
    const res = await callTool("get_subnet_stake_transfers", { netuid: 5 });
    const out = res.body.result.structuredContent;
    assert.equal(out.transfers, 0);
    assert.equal(out.distinct_senders, 0);
    assert.equal(out.transfers_per_sender, null);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_stake_transfers", {
      netuid: 5,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_stake_transfers", { window: "7d" });
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_stake_transfers payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_subnet_stake_transfers");
    const res = await callTool(
      "get_subnet_stake_transfers",
      { netuid: 5 },
      subnetEventsPostgresEnv(buildSubnetStakeTransfers, 5, {
        transfers: 3,
        distinct_senders: 1,
        newest_observed: 1_717_500_000_000,
      }),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });
});

describe("MCP get_subnet_registrations", () => {
  test("cold subnet degrades to a schema-stable empty summary", async () => {
    const res = await callTool("get_subnet_registrations", { netuid: 5 });
    const out = res.body.result.structuredContent;
    assert.equal(out.registrations, 0);
    assert.equal(out.distinct_registrants, 0);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_registrations", {
      netuid: 5,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_registrations", { window: "7d" });
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_registrations payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_subnet_registrations");
    const res = await callTool(
      "get_subnet_registrations",
      { netuid: 5 },
      subnetEventsPostgresEnv(buildSubnetRegistrations, 5, {
        registrations: 4,
        distinct_registrants: 2,
        newest_observed: 1_717_500_000_000,
      }),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });
});

describe("MCP get_subnet_weights", () => {
  test("defaults to the 7d window and degrades to a zeroed card on a cold store", async () => {
    const res = await callTool("get_subnet_weights", { netuid: 5 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.distinct_setters, 0);
    assert.equal(out.weight_sets, 0);
    assert.equal(out.sets_per_setter, null);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_weights", {
      netuid: 5,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_weights", { window: "7d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });

  test("get_subnet_weights payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_subnet_weights");
    const res = await callTool(
      "get_subnet_weights",
      { netuid: 5 },
      subnetEventsPostgresEnv(buildSubnetWeights, 5, {
        distinct_setters: 1,
        weight_sets: 3,
        newest_observed: 1_750_000_000_000,
      }),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });
});

describe("MCP get_subnet_weight_setters", () => {
  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_weight_setters always returns the schema-stable
  // empty leaderboard (buildSubnetWeightSetters([], null, netuid, {window})) --
  // covered by "defaults to the 7d window and degrades to an empty leaderboard
  // on a cold store" below; account_events row-shaping is no longer reachable from
  // this tool.

  test("defaults to the 7d window and degrades to an empty leaderboard on a cold store", async () => {
    const res = await callTool("get_subnet_weight_setters", { netuid: 5 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.weight_sets, 0);
    assert.equal(out.distinct_setters, 0);
    assert.equal(out.setter_count, 0);
    assert.deepEqual(out.setters, []);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_weight_setters", {
      netuid: 5,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_weight_setters", { window: "7d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });
});

describe("MCP get_subnet_axon_removals", () => {
  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_axon_removals always returns the schema-stable
  // zeroed card (buildSubnetAxonRemovals(null, netuid, {window})) -- covered by
  // "defaults to the 7d window and degrades to a zeroed card on a cold store" below;
  // account_events row-shaping is no longer reachable from this tool.

  test("defaults to the 7d window and degrades to a zeroed card on a cold store", async () => {
    const res = await callTool("get_subnet_axon_removals", { netuid: 9 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.distinct_removers, 0);
    assert.equal(out.removals, 0);
    assert.equal(out.removals_per_remover, null);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_axon_removals", {
      netuid: 7,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_axon_removals", { window: "7d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });
});

describe("MCP get_subnet_serving", () => {
  test("defaults to the 7d window and degrades to a zeroed card on a cold store", async () => {
    const res = await callTool("get_subnet_serving", { netuid: 9 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.distinct_servers, 0);
    assert.equal(out.announcements, 0);
    assert.equal(out.announcements_per_server, null);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_serving", {
      netuid: 7,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_serving", { window: "7d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });

  test("get_subnet_serving payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_subnet_serving");
    const res = await callTool(
      "get_subnet_serving",
      { netuid: 7 },
      subnetEventsPostgresEnv(buildSubnetServing, 7, {
        distinct_servers: 1,
        announcements: 3,
        newest_observed: 1_750_000_000_000,
      }),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });
});

describe("MCP get_subnet_prometheus", () => {
  test("defaults to the 7d window and degrades to a zeroed card on a cold store", async () => {
    const res = await callTool("get_subnet_prometheus", { netuid: 9 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.distinct_exporters, 0);
    assert.equal(out.announcements, 0);
    assert.equal(out.announcements_per_exporter, null);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_prometheus", {
      netuid: 7,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_prometheus", { window: "7d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });

  test("get_subnet_prometheus payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_subnet_prometheus");
    const res = await callTool(
      "get_subnet_prometheus",
      { netuid: 7 },
      subnetEventsPostgresEnv(buildSubnetPrometheus, 7, {
        distinct_exporters: 1,
        announcements: 3,
        newest_observed: 1_750_000_000_000,
      }),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });
});

describe("MCP get_subnet_deregistrations", () => {
  // account_events' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_deregistrations always returns the schema-stable
  // zeroed card (buildSubnetDeregistrations(null, netuid, {window})) -- covered
  // by "defaults to the 7d window and degrades to a zeroed card on a cold store"
  // below; account_events row-shaping is no longer reachable from this tool.

  test("defaults to the 7d window and degrades to a zeroed card on a cold store", async () => {
    const res = await callTool("get_subnet_deregistrations", { netuid: 9 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.distinct_deregistered_hotkeys, 0);
    assert.equal(out.deregistrations, 0);
    assert.equal(out.deregistrations_per_hotkey, null);
  });

  test("rejects an unsupported window", async () => {
    const res = await callTool("get_subnet_deregistrations", {
      netuid: 9,
      window: "90d",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_deregistrations", { window: "30d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });
});

describe("MCP get_subnet_performance_history", () => {
  // neuron_daily's D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_performance_history always returns the
  // schema-stable empty series (buildSubnetPerformanceHistory([], netuid,
  // {window, capped:false})) -- covered by "defaults to the 30d window on
  // a cold store" below; neuron_daily row-shaping is no longer reachable from this
  // tool.
  test("echoes a custom window even with no D1 data to shape", async () => {
    const res = await callTool("get_subnet_performance_history", {
      netuid: 7,
      window: "7d",
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.window, "7d");
    assert.equal(out.point_count, 0);
    assert.deepEqual(out.points, []);
  });

  test("defaults to the 30d window on a cold store", async () => {
    const res = await callTool("get_subnet_performance_history", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.point_count, 0);
    assert.equal(out.days_covered, 0);
    assert.deepEqual(out.points, []);
  });

  test("rejects an invalid window", async () => {
    const res = await callTool("get_subnet_performance_history", {
      netuid: 7,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_performance_history", {
      window: "7d",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });
});

describe("MCP get_subnet_yield_history", () => {
  // neuron_daily's D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_yield_history now goes tryDataApiTier ->
  // buildSubnetYieldHistory([], netuid, {...}) on any miss/outage, never a live
  // D1 read. The "payload validates" test below configures a real Postgres
  // tier by running the real pure builder over the caller's own window query
  // param, mirroring subnetEventsPostgresEnv above (raw tryDataApiTier body,
  // no .data wrapper).

  test("defaults to the 30d window on a cold store", async () => {
    const res = await callTool("get_subnet_yield_history", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.point_count, 0);
    assert.deepEqual(out.points, []);
  });

  test("rejects an invalid window", async () => {
    const res = await callTool("get_subnet_yield_history", {
      netuid: 7,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_yield_history", { window: "7d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });

  test("get_subnet_yield_history payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_subnet_yield_history");
    const res = await callTool(
      "get_subnet_yield_history",
      { netuid: 7 },
      {
        env: {
          METAGRAPH_NEURONS_SOURCE: "data-api",
          DATA_API: {
            fetch: async (request: Request) => {
              const url = new URL(request.url);
              const window = url.searchParams.get("window") || undefined;
              return Response.json(
                buildSubnetYieldHistory(
                  [
                    {
                      snapshot_date: "2026-06-27",
                      stake_tao: 100,
                      emission_tao: 10,
                      validator_permit: 1,
                    },
                  ],
                  7,
                  { window, capped: false },
                ),
              );
            },
          },
        },
      },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    const result = res.body.result.structuredContent;
    assertValid(validate, result);
    assert.equal(result.captured_from, "2026-06-27");
    assert.equal(result.window_truncated, true);
  });
});

describe("MCP get_network_activity", () => {
  // D1 fully eliminated (2026-07-16): extrinsics'/blocks' D1 write path is
  // retired (#4772) and the tables are dropped in production, so
  // loadNetworkActivity (the D1-querying loader) is gone -- the tool now
  // goes tryDataApiTier -> buildChainActivity({...}) on any miss/outage.
  test("merges the extrinsic and block row sets into one day series", async () => {
    // WAS a DATA_API double returning the finished `days` array, success_rate
    // included -- the merge and the rate asserted themselves, over a request
    // METAGRAPH_EXTRINSICS_SOURCE never made.
    //
    // The lane stores TWO row sets, from two tables: extrinsic counts and block
    // counts, keyed by day. The merge is the thing under test, and success_rate
    // is derived from the extrinsic side alone (99/100).
    const tier = forbiddenDataApi();
    const window = {
      newest_observed: 1_750_000_000_000,
      extrinsic_rows: [
        {
          day: "2026-06-25",
          extrinsic_count: 100,
          successful_extrinsics: 99,
          unique_signers: 40,
        },
      ],
      block_rows: [
        { day: "2026-06-25", block_count: 7200, event_count: 15000 },
      ],
    };
    const archive = archiveEnv((key: string) =>
      key === "metagraph/projections/chain-activity.json"
        ? { schema_version: 1, windows: { "7d": window, "30d": window } }
        : null,
    );
    const res = await callTool(
      "get_network_activity",
      { window: "7d" },
      { env: { ...tier, ...(archive as unknown as Row) } },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(tier.paths, [], "the retired tier was consulted");
    assert.equal(out.window, "7d");
    assert.equal(out.day_count, 1);
    assert.equal(out.days[0].block_count, 7200, "from the block rows");
    assert.equal(out.days[0].unique_signers, 40, "from the extrinsic rows");
    assert.equal(out.days[0].success_rate, 0.99, "99 / 100, derived");
  });

  test("trims an 8-day series to the requested 7d window (#8421)", async () => {
    const eightDays = [
      "2026-07-26",
      "2026-07-25",
      "2026-07-24",
      "2026-07-23",
      "2026-07-22",
      "2026-07-21",
      "2026-07-20",
      "2026-07-19",
    ];
    const window = {
      newest_observed: 1_750_000_000_000,
      extrinsic_rows: eightDays.map((day) => ({
        day,
        extrinsic_count: 1,
        successful_extrinsics: 1,
        unique_signers: 1,
      })),
      block_rows: eightDays.map((day) => ({
        day,
        block_count: 1,
        event_count: 1,
      })),
    };
    const archive = archiveEnv((key: string) =>
      key === "metagraph/projections/chain-activity.json"
        ? { schema_version: 1, windows: { "7d": window, "30d": window } }
        : null,
    );
    const res = await callTool(
      "get_network_activity",
      { window: "7d" },
      { env: archive as unknown as Row },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.day_count, 7);
    assert.equal(out.days.length, 7);
    assert.equal(out.days[0].day, "2026-07-26");
    assert.ok(!out.days.some((x: Row) => x.day === "2026-07-19"));
  });

  test("rejects an invalid window", async () => {
    const res = await callTool("get_network_activity", { window: "99d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/i);
  });

  test("defaults to 7d and returns schema-stable empty days on a cold store", async () => {
    const res = await callTool("get_network_activity", {}, {});
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.day_count, 0);
    assert.deepEqual(out.days, []);
  });
});

describe("MCP get_rpc_usage", () => {
  function rpcUsageDb() {
    return {
      METAGRAPH_HEALTH_DB: {
        prepare(sql: string) {
          return {
            bind(..._params: unknown[]) {
              return {
                async all() {
                  if (/COUNT\(\*\) AS total/.test(sql)) {
                    return {
                      results: [
                        {
                          total: 50,
                          ok_count: 48,
                          failover_count: 2,
                          cache_hits: 10,
                          avg_latency_ms: 80,
                        },
                      ],
                    };
                  }
                  if (/ROW_NUMBER\(\) OVER/.test(sql)) {
                    return { results: [{ p50: 70, p95: 200 }] };
                  }
                  if (/GROUP BY endpoint_id/.test(sql)) {
                    return {
                      results: [
                        {
                          endpoint_id: "a",
                          provider: "p",
                          requests: 50,
                          ok_count: 48,
                          avg_latency_ms: 80,
                        },
                      ],
                    };
                  }
                  if (/GROUP BY network/.test(sql)) {
                    return {
                      results: [
                        { network: "finney", requests: 50, ok_count: 48 },
                      ],
                    };
                  }
                  if (/GROUP BY ts/.test(sql)) {
                    return {
                      results: [
                        {
                          ts: 1_700_000_000_000,
                          requests: 5,
                          errors: 0,
                          avg_latency_ms: 75,
                        },
                      ],
                    };
                  }
                  return { results: [] };
                },
              };
            },
          };
        },
      },
    };
  }

  // D1 fully eliminated (2026-07-17): rpc_proxy_events is Postgres-only now
  // (loadRpcUsage is only reached on a tier miss and always returns the
  // schema-stable empty shape), so get_rpc_usage now goes tryDataApiTier ->
  // formatRpcUsage(...) on any miss/outage, never a live store read. This mocks
  // the Postgres tier directly with a REST-shaped response, mirroring
  // workers/data-api.ts's own rpc/usage route.
  // REMOVED (#10190): "returns usage analytics from the Postgres tier". The tier
  // is gone from src/rpc-usage-answer.ts; this asserted a payload only its own
  // DATA_API stub could produce. Field mapping for a populated card is covered in
  // tests/rpc-usage.test.ts and tests/rpc-usage-answer.test.ts.

  test("rejects an invalid window", async () => {
    const res = await callTool("get_rpc_usage", { window: "99d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/i);
  });

  test("returns a cold-stable zeroed payload on empty D1", async () => {
    const res = await callTool("get_rpc_usage", {}, {});
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.summary.total_requests, 0);
    assert.deepEqual(out.endpoints, []);
    assert.deepEqual(out.buckets, []);
  });

  test("cold and populated payloads validate against the declared outputSchema", async () => {
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(outputSchemaFor("get_rpc_usage"));
    for (const [label, env] of [
      ["cold", {}],
      ["populated", rpcUsageDb()],
    ]) {
      const res = await callTool("get_rpc_usage", { window: "7d" }, { env });
      assert.ok(
        validate(res.body.result.structuredContent),
        `${label}: ${JSON.stringify(validate.errors)}`,
      );
    }
  });
});

describe("MCP call_rpc", () => {
  // Mirrors rpcEnv() in tests/request-handlers-rpc-proxy.test.ts: rpc/pools.json
  // is R2-only, so both ASSETS and METAGRAPH_ARCHIVE are stubbed the same way
  // readArtifact's tier resolution expects.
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

  function callRpcEnv(overrides = {}) {
    return {
      METAGRAPH_ENABLE_RPC_PROXY: "true",
      ASSETS: {
        async fetch(request: Request) {
          const target = new URL(request.url);
          if (target.pathname === "/metagraph/rpc/pools.json") {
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

  test("rejects a missing method as invalid_params", async () => {
    const res = await callTool("call_rpc", {}, { env: callRpcEnv() });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("rejects a non-array params as invalid_params", async () => {
    const res = await callTool(
      "call_rpc",
      { method: "system_health", params: "nope" },
      { env: callRpcEnv() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("rejects a non-string network as invalid_params", async () => {
    const res = await callTool(
      "call_rpc",
      { method: "system_health", network: 123 },
      { env: callRpcEnv() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("propagates the REST route's rpc_method_blocked error verbatim for a denied method", async () => {
    const res = await callTool(
      "call_rpc",
      { method: "author_submitExtrinsic" },
      { env: callRpcEnv() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /rpc_method_blocked/);
  });

  test("propagates rpc_network_unsupported for an unknown network", async () => {
    const res = await callTool(
      "call_rpc",
      { method: "system_health", network: "moonbeam" },
      { env: callRpcEnv() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /rpc_network_unsupported/);
  });

  test("forwards the real MCP client IP into the proxy's rate-limit key", async () => {
    let limiterKey;
    const env = callRpcEnv({
      // MCP_RATE_LIMITER absent falls back to RPC_RATE_LIMITER for the transport-
      // level MCP rate limit too (enforceMcpRateLimit) -- stub it separately so
      // only the proxy's own internal check below is under test.
      MCP_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      RPC_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          limiterKey = key;
          return { success: false };
        },
      },
    });
    const res = await callTool(
      "call_rpc",
      { method: "system_health" },
      { env, headers: { "cf-connecting-ip": "198.51.100.7" } },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /rpc_rate_limited/);
    assert.equal(limiterKey, "rpc:198.51.100.7");
  });

  test("returns the upstream result plus served-endpoint metadata on success", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { isSyncing: false, peers: 3, shouldHavePeers: true },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    try {
      const res = await callTool(
        "call_rpc",
        { method: "system_health" },
        { env: callRpcEnv() },
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.network, "finney");
      assert.equal(out.method, "system_health");
      assert.deepEqual(out.result, {
        isSyncing: false,
        peers: 3,
        shouldHavePeers: true,
      });
      assert.equal(out.error, null);
      assert.equal(out.endpoint_id, "fx");
      assert.equal(out.provider, "fx");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("defaults jsonrpc to 2.0 and result to null when the upstream body omits them", async () => {
    const originalFetch = globalThis.fetch;
    // A real JSON-RPC 2.0 upstream always includes both fields; this exercises
    // the defensive fallback for a hypothetical malformed/truncated upstream
    // body, not a shape the proxy is known to ever actually produce.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ id: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    try {
      const res = await callTool(
        "call_rpc",
        { method: "system_health" },
        { env: callRpcEnv() },
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.jsonrpc, "2.0");
      assert.equal(out.result, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("state_getStorage forwards to the state-query path and validates the key", async () => {
    const res = await callTool(
      "call_rpc",
      { method: "state_getStorage", params: ["not-hex"] },
      { env: callRpcEnv() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /0x-prefixed hex/);
  });

  test("rpc_invalid_response when the upstream body is not JSON", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response("not json", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    try {
      const res = await callTool(
        "call_rpc",
        { method: "system_health" },
        { env: callRpcEnv() },
      );
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /rpc_invalid_response/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // #8834: an upstream 4xx (non-429) is classified fatal and forwarded verbatim
  // by streamRpcResponse, so `payload` can be the third-party node's own body,
  // which need not be a JSON-RPC error envelope. The guard must never throw a
  // TypeError or emit `undefined: undefined`, and must always surface a
  // non-empty error code naming the HTTP status.
  async function callRpcWith4xx(
    body: string,
    contentType = "application/json",
  ) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(body, {
        status: 403,
        headers: { "content-type": contentType },
      });
    try {
      return await callTool(
        "call_rpc",
        { method: "system_health" },
        { env: callRpcEnv() },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  test("a 4xx with only a `message` (no error object) surfaces rpc_upstream_error naming the status", async () => {
    const res = await callRpcWith4xx(JSON.stringify({ message: "Forbidden" }));
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.match(text, /rpc_upstream_error/);
    assert.match(text, /403/);
    assert.doesNotMatch(text, /undefined/);
    assert.ok(res.body.result.structuredContent.error.code);
  });

  test("a 4xx with a string `error` (not an object) names the status and the upstream text, not undefined", async () => {
    const res = await callRpcWith4xx(JSON.stringify({ error: "not found" }));
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.match(text, /rpc_upstream_error/);
    assert.match(text, /403/);
    assert.match(text, /not found/);
    assert.doesNotMatch(text, /undefined/);
    assert.ok(res.body.result.structuredContent.error.code);
  });

  test("a 4xx with a well-formed error envelope is unchanged: same code and message", async () => {
    const res = await callRpcWith4xx(
      JSON.stringify({ error: { code: "boom_code", message: "boom message" } }),
    );
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.match(text, /boom_code/);
    assert.match(text, /boom message/);
    assert.equal(res.body.result.structuredContent.error.code, "boom_code");
  });

  test("a 4xx error envelope with a code but no message substitutes a non-undefined message", async () => {
    const res = await callRpcWith4xx(JSON.stringify({ error: { code: "x" } }));
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.match(text, /\bx\b/);
    assert.match(text, /403/);
    assert.doesNotMatch(text, /undefined/);
    assert.ok(res.body.result.structuredContent.error.code);
  });

  test("a 4xx error envelope with a message but no code falls back to a non-empty rpc_upstream_error code", async () => {
    const res = await callRpcWith4xx(
      JSON.stringify({ error: { message: "only a message" } }),
    );
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.match(text, /rpc_upstream_error/);
    assert.match(text, /only a message/);
    assert.doesNotMatch(text, /undefined/);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "rpc_upstream_error",
    );
  });

  test("a 4xx whose JSON body is a bare string names the status and that string", async () => {
    const res = await callRpcWith4xx(JSON.stringify("upstream boom"));
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.match(text, /rpc_upstream_error/);
    assert.match(text, /403/);
    assert.match(text, /upstream boom/);
    assert.doesNotMatch(text, /undefined/);
    assert.ok(res.body.result.structuredContent.error.code);
  });

  test("a 4xx whose JSON body is null falls back to a status-only message", async () => {
    const res = await callRpcWith4xx(JSON.stringify(null));
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.match(text, /rpc_upstream_error/);
    assert.match(text, /403/);
    assert.doesNotMatch(text, /undefined/);
    assert.ok(res.body.result.structuredContent.error.code);
  });

  test("advertises a call_rpc-shaped outputSchema and the result validates against it", async () => {
    const ajv = new Ajv2020({ strict: false });
    const def = listToolDefinitions().find((t) => t.name === "call_rpc");
    assert.ok(def!.outputSchema);
    const validate = ajv.compile(def!.outputSchema);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: "finney" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    try {
      const res = await callTool(
        "call_rpc",
        { method: "system_chain" },
        { env: callRpcEnv() },
      );
      assert.ok(
        validate(res.body.result.structuredContent),
        JSON.stringify(validate.errors),
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("MCP query_graphql (#5591 — GraphQL bridge tool)", () => {
  test("executes a query and returns { data, errors }", async () => {
    const res = await callTool("query_graphql", { query: "{ __typename }" });
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError ?? false, false);
    assert.deepEqual(out, { data: { __typename: "Query" }, errors: [] });
  });

  test("passes GraphQL variables through to the query", async () => {
    const res = await callTool("query_graphql", {
      query:
        "query Q($netuid: Int!) { subnet_serving(netuid: $netuid) { netuid schema_version } }",
      variables: { netuid: 7 },
    });
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError ?? false, false);
    assert.deepEqual(out.errors, []);
    // Cold env (no Postgres flag) -> the resolver's schema-stable zeroed card.
    assert.equal(out.data.subnet_serving.netuid, 7);
    assert.equal(out.data.subnet_serving.schema_version, 1);
  });

  // #9430: a query that produced NO data and only errors is a failed call, and
  // must be reported as one. Returning it normally made every failure of this
  // tool a success in telemetry -- dispatchTool derives isError from whether
  // the handler threw, so $mcp_tool_call carried is_error:false and
  // usage_event carried ok:true on a query that resolved to nothing. This
  // tool's failure rate was structurally unmeasurable while every other
  // tool's was not.
  test("reports a rejected query as a tool error, not a silent success", async () => {
    const res = await callTool("query_graphql", {
      query: "{ definitely_not_a_real_field }",
    });
    assert.equal(res.body.result.isError, true);
    // The error detail still reaches the agent -- nothing is hidden by
    // raising, the failure is merely no longer invisible.
    assert.ok(
      /definitely_not_a_real_field/.test(res.body.result.content[0].text),
    );
    // A query the schema rejected is the CALLER's error. The code drives
    // $mcp_error_type, so it must not file a caller typo under `internal`.
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_graphql_query",
    );
  });

  test("a successful query is unaffected — errors[] stays part of the contract", async () => {
    // The guard keys on `data === null`, not on `errors.length`, so a partial
    // success (data present alongside field-level errors) is still returned
    // for the agent to read rather than raised. Calling that an error would be
    // the opposite mistake, and this pins the boundary from the success side.
    const res = await callTool("query_graphql", { query: "{ __typename }" });
    assert.equal(res.body.result.isError ?? false, false);
    assert.deepEqual(res.body.result.structuredContent, {
      data: { __typename: "Query" },
      errors: [],
    });
  });

  test("a query that exceeds the complexity cap is rejected, proving the cap is reused", async () => {
    // 11 aliased relationship fields (weight 5 each = 55) trip
    // GRAPHQL_MAX_COMPLEXITY (50); the shared handler's maxComplexityRule
    // rejects it, so the bridge can't bypass the GraphQL-side protection.
    const aliases = Array.from(
      { length: 11 },
      (_unused, i) => `a${i}: subnet_serving(netuid: ${i}) { netuid }`,
    ).join(" ");
    const res = await callTool("query_graphql", { query: `{ ${aliases} }` });
    // #9430: reported as a tool error (the cap rejected it, so there is no
    // data) — the cap is still proven to apply, which is what this test is for.
    assert.equal(res.body.result.isError, true);
    assert.ok(/complex/i.test(res.body.result.content[0].text));
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_graphql_query",
    );
  });

  test("surfaces a non-2xx handler response (oversized query -> 413) as a caller error", async () => {
    // Pins the invariant the handler relies on: every handleGraphQLRequest path,
    // including the non-2xx query-too-large (>16KB) response, returns a JSON
    // errors[] body -- so the bridge reads the error detail out of it rather
    // than dropping it.
    // Padded with a GraphQL comment (non-whitespace, so requireString's trim
    // leaves it) to exceed GRAPHQL_MAX_QUERY_BYTES (16KB) -> the handler's 413.
    const oversized = `{ __typename }\n#${"x".repeat(17000)}`;
    const res = await callTool("query_graphql", { query: oversized });
    assert.equal(res.body.result.isError, true);
    assert.ok(/too large/i.test(res.body.result.content[0].text));
    // A non-2xx means the handler rejected the REQUEST, so this is the
    // caller's error and must not be filed under `internal`.
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_graphql_query",
    );
  });

  test("applies the GraphQL rate limiter, surfacing a throttle as an error (never bypassing it)", async () => {
    // A saturated RPC_RATE_LIMITER makes graphqlRateLimited return its 429, so
    // the bridge is throttled identically to the REST route rather than
    // bypassing the GraphQL-specific per-client limit.
    // Saturate only the GraphQL bucket (key `gql:*`); the MCP-dispatch limiter
    // uses a different key and must still pass so the request reaches the tool.
    const env = {
      RPC_RATE_LIMITER: {
        limit: async ({ key }: { key: string }) => ({
          success: !key.startsWith("gql:"),
        }),
      },
    };
    const res = await callTool(
      "query_graphql",
      { query: "{ __typename }" },
      { env },
    );
    assert.equal(res.body.result.isError, true);
    assert.ok(/too many|rate/i.test(res.body.result.content[0].text));
  });

  test("requires a non-empty query string", async () => {
    const res = await callTool("query_graphql", { query: "   " });
    assert.equal(res.body.result.isError, true);
    assert.ok(res.body.result.content[0].text.includes("query"));
  });

  test("rejects a non-object variables argument", async () => {
    const res = await callTool("query_graphql", {
      query: "{ __typename }",
      variables: [1, 2, 3],
    });
    assert.equal(res.body.result.isError, true);
    assert.ok(res.body.result.content[0].text.includes("variables"));
  });
});

describe("MCP get_account_counterparties", () => {
  const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
  const CP = "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy";

  // account_events' D1 write path is retired (#4772) and the table is dropped
  // in production, so get_account_counterparties always returns the
  // schema-stable empty rollup (list mode: buildCounterparties([], ss58,
  // {limit}); relationship mode: the composite literal seeded from
  // buildCounterpartyRelationship([], ss58, counterparty, {limit})) -- covered
  // by "degrades to an empty rollup on a cold store" below and the relationship-mode
  // assertion added there; account_events row-shaping is no longer reachable
  // from this tool.
  test("counterparty=<ss58> drills into the schema-stable empty relationship", async () => {
    const res = await callTool(
      "get_account_counterparties",
      { ss58: SS58, counterparty: CP },
      { env: {} },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.counterparty_count, 0);
    assert.deepEqual(out.counterparties, []);
    assert.equal(out.relationship.counterparty, CP);
    assert.equal(out.relationship.transfer_count, 0);
    assert.deepEqual(out.relationship.transfers, []);
  });

  test("rejects a malformed counterparty before any D1 work", async () => {
    const res = await callTool(
      "get_account_counterparties",
      { ss58: SS58, counterparty: "not-ss58" },
      { env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /counterparty/);
  });

  test("rejects a counterparty equal to ss58", async () => {
    const res = await callTool(
      "get_account_counterparties",
      { ss58: SS58, counterparty: SS58 },
      { env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /differ/);
  });

  test("rejects a malformed ss58", async () => {
    const res = await callTool(
      "get_account_counterparties",
      { ss58: "bad" },
      { env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/);
  });

  test("degrades to an empty rollup on a cold store", async () => {
    const res = await callTool("get_account_counterparties", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.counterparty_count, 0);
    assert.deepEqual(out.counterparties, []);
  });
});

// keyword-search.test.ts covers the scoring matrix; here we only prove both
// tools are wired to it — substring noise is gone and the precise target wins.
describe("MCP keyword discovery relevance", () => {
  const deps = makeDeps({
    "/metagraph/search.json": {
      documents: [
        {
          type: "subnet",
          netuid: 1,
          slug: "targon",
          title: "Targon",
          subtitle: "AI inference network",
          tokens: ["ai", "inference", "llm"],
        },
        {
          // "Brain" / "domain" only contain "ai" as a mid-word substring — the
          // old includes() ranking surfaced these for a query of "ai".
          type: "subnet",
          netuid: 2,
          slug: "braintrust",
          title: "BrainTrust",
          subtitle: "domain registrar",
          tokens: ["brain", "domain", "captain"],
        },
      ],
    },
    "/metagraph/agent-catalog.json": {
      subnets: [
        {
          netuid: 1,
          slug: "targon",
          name: "Targon",
          categories: ["ai", "inference"],
          service_kinds: ["subnet-api"],
          callable_count: 5,
          integration_readiness: 90,
        },
        {
          netuid: 2,
          slug: "braintrust",
          name: "BrainTrust",
          categories: ["brain", "domain"],
          service_kinds: ["subnet-api"],
          callable_count: 5,
          integration_readiness: 90,
        },
      ],
    },
  });

  test("search_subnets accepts the route's `q` as well as `query` (#10018)", async () => {
    // GET /api/v1/search publishes `q`. This tool took only `query`, so an
    // agent reading our own OpenAPI was rejected for an unknown argument.
    const byAlias = await callTool("search_subnets", { query: "ai" }, { deps });
    const byCanonical = await callTool("search_subnets", { q: "ai" }, { deps });
    assert.equal(byCanonical.body.result.isError, false);
    // Same ROWS, not merely both accepted.
    assert.deepEqual(
      byCanonical.body.result.structuredContent.results,
      byAlias.body.result.structuredContent.results,
    );
  });

  test("search_subnets still requires one of them", async () => {
    // Both are optional in Zod so either may be used, which means the
    // requirement lives in the handler and in an `anyOf` on the published
    // schema. Neither given must still be an error, not an empty search.
    const res = await callTool("search_subnets", {}, { deps });
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
  });

  test("search_subnets publishes the either-or requirement", () => {
    // Without the anyOf the schema would say NOTHING is required and an agent
    // would call it empty -- the failure requireAnyOf exists for.
    const tool = listToolDefinitions().find((t) => t.name === "search_subnets");
    assert.deepEqual(tool?.inputSchema.anyOf, [
      { required: ["q"] },
      { required: ["query"] },
    ]);
  });

  test('search_subnets: "ai" matches the real AI subnet, not "brain"/"domain"', async () => {
    const res = await callTool("search_subnets", { query: "ai" }, { deps });
    const out = res.body.result.structuredContent;
    assert.deepEqual(
      out.results.map((r: Row) => r.netuid),
      [1],
    );
  });

  test("search_subnets: an exact name match wins outright", async () => {
    const res = await callTool("search_subnets", { query: "targon" }, { deps });
    assert.equal(res.body.result.structuredContent.results[0].netuid, 1);
  });

  test('find_subnets_by_capability: "ai" excludes the substring-only subnet', async () => {
    const res = await callTool(
      "find_subnets_by_capability",
      { capability: "ai" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(
      out.results.map((r: Row) => r.netuid),
      [1],
    );
  });
});

describe("MCP edge cases", () => {
  test("a request method behaves as a notification when sent without an id", async () => {
    // Covers the isNotification short-circuit on otherwise-valid methods.
    for (const method of [
      "initialize",
      "ping",
      "tools/list",
      "resources/list",
    ]) {
      const res = await rpc({ jsonrpc: "2.0", method });
      assert.equal(res.status, 202, `${method} as notification`);
    }
  });

  test("tools/call without an id is dropped as a notification", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "registry_summary", arguments: {} },
    });
    assert.equal(res.status, 202);
  });

  test("get_subnet rejects a negative netuid", async () => {
    const res = await callTool("get_subnet", { netuid: -1 });
    assert.equal(res.body.result.isError, true);
  });

  test("a non-string tool name yields an unknown-tool error result", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: 42 },
    });
    assert.equal(res.body.result.isError, true);
  });

  test("a readArtifact rejection is a sanitized isError result (no internal leak)", async () => {
    const throwingDeps = {
      readArtifact() {
        return Promise.reject(new Error("kv exploded"));
      },
      readHealthKv() {
        return Promise.resolve(null);
      },
    };
    const res = await callTool("registry_summary", {}, { deps: throwingDeps });
    // A non-toolError stays inside the tool-result contract (isError, not a
    // -32603 transport error) and must not echo the raw internal message.
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "internal_error",
    );
    assert.ok(!JSON.stringify(res.body).includes("kv exploded"));
  });

  test("a non-toolError from a protocol method is a sanitized -32603 (no leak)", async () => {
    // resources/read -> readResource -> loadArtifactData; a raw readArtifact
    // rejection is a non-toolError that reaches dispatchMessage's internal-error
    // path, which must withhold the raw message (not just tool calls).
    const throwingDeps = {
      readArtifact() {
        return Promise.reject(new Error("kv exploded"));
      },
      readHealthKv() {
        return Promise.resolve(null);
      },
    };
    const res = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "metagraph://subnet/7" },
      },
      { deps: throwingDeps },
    );
    assert.equal(res.body.error.code, -32603);
    assert.equal(res.body.error.message, "Internal error.");
    assert.ok(!JSON.stringify(res.body).includes("kv exploded"));
  });

  test("artifact failure without code/message uses default messaging", async () => {
    const bareDeps = {
      readArtifact() {
        return Promise.resolve({ ok: false });
      },
      readHealthKv() {
        return Promise.resolve(null);
      },
    };
    const res = await callTool("registry_summary", {}, { deps: bareDeps });
    assert.equal(res.body.result.isError, true);
    assert.ok(res.body.result.content[0].text.includes("artifact_unavailable"));
  });

  test("a null artifact result is treated as unavailable", async () => {
    const nullDeps = {
      readArtifact() {
        return Promise.resolve(null);
      },
      readHealthKv() {
        return Promise.resolve(null);
      },
    };
    const res = await callTool("get_subnet", { netuid: 7 }, { deps: nullDeps });
    assert.equal(res.body.result.isError, true);
  });

  test("get_best_rpc_endpoint works when no readHealthKv dep is provided", async () => {
    const depsNoKvFn = {
      readArtifact() {
        return Promise.resolve({
          ok: true,
          data: {
            pools: {
              0: { endpoints: [{ id: "a", pool_eligible: true, score: 5 }] },
            },
          },
        });
      },
    };
    const res = await callTool(
      "get_best_rpc_endpoint",
      {},
      { deps: depsNoKvFn },
    );
    assert.equal(res.body.result.structuredContent.live_health, false);
    assert.equal(res.body.result.structuredContent.endpoints[0].id, "a");
  });
});

describe("MCP end-to-end through the Worker dispatch", () => {
  test("POST /mcp tools/call resolves real artifacts from the local env", async () => {
    // Needs the per-entity artifacts, not just the committed seed. Without
    // the assert every read returns null, the reader degrades to an empty
    // card, and this fails as `false !== true` with no mention of the build.
    assertArtifactsBuilt();
    const env = createLocalArtifactEnv();
    const request = new Request(MCP_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_subnet_apis", arguments: { netuid: 7 } },
      }),
    });
    const response = await handleRequest(
      request,
      withMcpAccount(env),
      mcpAccountContext,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as Row;
    assert.ok(body.result.structuredContent.service_count >= 1);
  });
});

describe("MCP AI tools (semantic_search + ask)", () => {
  // Minimal AI bindings: embed → 1024-d vector, vector query → subnet matches,
  // completion → cited answer. Kill-switch on so aiEnabled() is satisfied.
  function aiEnv(): Row {
    return {
      METAGRAPH_ENABLE_AI: "true",
      MODEL_STUB: {
        run(model: string, input: Row) {
          if (Array.isArray(input?.text) || typeof input?.text === "string") {
            const n = Array.isArray(input.text) ? input.text.length : 1;
            return Promise.resolve({
              data: Array.from({ length: n }, () => new Array(1024).fill(0.02)),
            });
          }
          return Promise.resolve({ response: "Subnet 1 exposes an API [1]." });
        },
      },
      INDEX_STUB: {
        query() {
          return Promise.resolve({
            matches: [
              {
                id: "subnet:1",
                score: 0.88,
                metadata: {
                  type: "subnet",
                  netuid: 1,
                  slug: "sn-1",
                  title: "Apex",
                  subtitle: "text generation",
                  url: "https://api.metagraph.sh/api/v1/subnets/1/overview",
                },
              },
            ],
          });
        },
      },
    };
  }

  test("semantic_search returns isError without the AI layer", async () => {
    const res = await callTool("semantic_search", { query: "images" });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ai_unavailable/);
  });

  test("ask returns isError without the AI layer", async () => {
    const res = await callTool("ask", { question: "which subnet?" });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ai_unavailable/);
  });

  test("semantic_search returns ranked matches when AI is enabled", async () => {
    const res = await callTool(
      "semantic_search",
      { query: "generate text", limit: 5 },
      { env: aiEnv() },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.equal(out.query, "generate text");
    assert.equal(out.results[0].netuid, 1);
  });

  test("semantic_search forwards the type scope to the index", async () => {
    const env = aiEnv();
    let lastOptions;
    env.INDEX_STUB.query = (_vector: unknown, options: Row) => {
      lastOptions = options;
      return Promise.resolve({ matches: [] });
    };
    const res = await callTool(
      "semantic_search",
      { query: "images", type: ["subnet", "provider"] },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(lastOptions!.filter, {
      type: { $in: ["subnet", "provider"] },
    });
  });

  test("semantic_search rejects an unknown type with invalid_params", async () => {
    const res = await callTool(
      "semantic_search",
      { query: "images", type: "widget" },
      { env: aiEnv() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /Unknown type|Valid types/);
  });

  test("ask forwards the type scope to the index", async () => {
    const env = aiEnv();
    let lastOptions;
    env.INDEX_STUB.query = (_vector: unknown, options: Row) => {
      lastOptions = options;
      return Promise.resolve({ matches: [] });
    };
    const res = await callTool(
      "ask",
      { question: "which providers?", type: "provider" },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(lastOptions!.filter, { type: "provider" });
  });

  test("ask returns a grounded answer with citations when AI is enabled", async () => {
    const res = await callTool(
      "ask",
      { question: "Which subnet exposes an API?" },
      { env: aiEnv() },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.ok(out.answer.length > 0);
    assert.equal(out.citations[0].netuid, 1);
  });

  test("semantic_search applies the AI rate limiter before embedding", async () => {
    const env = aiEnv();
    let limiterKey;
    let aiRuns = 0;
    env.MODEL_STUB.run = () => {
      aiRuns += 1;
      return Promise.resolve({ data: [new Array(1024).fill(0.02)] });
    };
    env.AI_RATE_LIMITER = {
      async limit({ key }: { key: string }) {
        limiterKey = key;
        return { success: false };
      },
    };

    const res = await callTool(
      "semantic_search",
      { query: "generate text" },
      { env },
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /rate_limited/);
    assert.equal(limiterKey, "semantic:anonymous");
    assert.equal(aiRuns, 0);
  });

  test("ask applies the AI rate limiter to each JSON-RPC batch item", async () => {
    const env = aiEnv();
    let limiterCalls = 0;
    let aiRuns = 0;
    env.MODEL_STUB.run = () => {
      aiRuns += 1;
      return Promise.resolve({ response: "should not run" });
    };
    env.AI_RATE_LIMITER = {
      async limit({ key }: { key: string }) {
        limiterCalls += 1;
        assert.equal(key, "ask:anonymous");
        return { success: false };
      },
    };

    const res = await rpc(
      Array.from({ length: MAX_MCP_BATCH_LENGTH }, (_, index) => ({
        jsonrpc: "2.0",
        id: index + 1,
        method: "tools/call",
        params: {
          name: "ask",
          arguments: { question: `Which subnet? ${index}` },
        },
      })),
      { env },
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.length, MAX_MCP_BATCH_LENGTH);
    assert.equal(limiterCalls, MAX_MCP_BATCH_LENGTH);
    assert.equal(aiRuns, 0);
    for (const response of res.body as unknown as Row[]) {
      assert.equal(response.result.isError, true);
      assert.match(response.result.content[0].text, /rate_limited/);
    }
  });

  test("semantic_search rejects a blank query with a clean tool error", async () => {
    const res = await callTool(
      "semantic_search",
      { query: "   " },
      { env: aiEnv() },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params|non-empty/);
  });
});

describe("MCP goal-shaped tools (find_subnet_for_task + how_do_i_call)", () => {
  const searchAndCatalog = {
    "/metagraph/search.json": {
      documents: [
        {
          id: "subnet:7",
          type: "subnet",
          netuid: 7,
          slug: "sn-7",
          title: "Data Universe",
          subtitle: "data scraping and storage",
          tokens: ["data", "scraping", "storage"],
          categories: ["data"],
          service_kinds: ["subnet-api"],
        },
        {
          id: "subnet:8",
          type: "subnet",
          netuid: 8,
          slug: "sn-8",
          title: "Unrelated",
          subtitle: "something else",
          tokens: ["unrelated"],
        },
      ],
    },
    "/metagraph/agent-catalog.json": {
      subnets: [
        {
          netuid: 7,
          name: "Data Universe",
          slug: "sn-7",
          categories: ["data"],
          integration_readiness: 70,
          callable_count: 2,
          service_kinds: ["subnet-api"],
          base_url: "https://api.data.io",
          health: "operational",
        },
      ],
    },
  };

  test("find_subnet_for_task returns callable matches by keyword (no AI)", async () => {
    const res = await callTool(
      "find_subnet_for_task",
      { task: "scrape data", limit: 5 },
      { deps: makeDeps(searchAndCatalog) },
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.equal(out.discovery, "keyword");
    assert.equal(out.results[0].netuid, 7);
    assert.equal(out.results[0].base_url, "https://api.data.io");
    assert.equal(out.results[0].integration_readiness, 70);
    // subnet 8 is not in the catalog (not callable) so it is excluded.
    assert.ok(out.results.every((r: Row) => r.netuid !== 8));
  });

  test("find_subnet_for_task surfaces a callable subnet ranked beyond the non-callable pool", async () => {
    // Regression: callability must be filtered BEFORE the rank pool is
    // truncated. Here 51 non-callable subnets tie with (and, by the ascending
    // netuid tiebreak, out-rank) the single callable subnet 999, pushing it to
    // pool position 52 — past the hard-coded poolSize of 50. Filtering after the
    // slice would drop it and falsely report "no callable subnet matched".
    const documents = [];
    for (let netuid = 1; netuid <= 51; netuid += 1) {
      documents.push({
        id: `subnet:${netuid}`,
        type: "subnet",
        netuid,
        slug: `sn-${netuid}`,
        title: "Data tool",
        tokens: ["data"],
        categories: ["data"],
      });
    }
    documents.push({
      id: "subnet:999",
      type: "subnet",
      netuid: 999,
      slug: "sn-999",
      title: "Data tool",
      tokens: ["data"],
      categories: ["data"],
    });
    const fixture = {
      "/metagraph/search.json": { documents },
      "/metagraph/agent-catalog.json": {
        subnets: [
          {
            netuid: 999,
            name: "Callable data API",
            slug: "sn-999",
            categories: ["data"],
            integration_readiness: 60,
            callable_count: 3,
            service_kinds: ["subnet-api"],
            base_url: "https://api.example.io",
            health: "operational",
          },
        ],
      },
    };
    const res = await callTool(
      "find_subnet_for_task",
      { task: "data", limit: 5 },
      { deps: makeDeps(fixture) },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.discovery, "keyword");
    assert.equal(out.count, 1);
    assert.equal(out.results[0].netuid, 999);
    assert.equal(out.note, undefined);
  });

  test("find_subnet_for_task notes when nothing callable matches", async () => {
    const res = await callTool(
      "find_subnet_for_task",
      { task: "quantum teleportation" },
      { deps: makeDeps(searchAndCatalog) },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.count, 0);
    assert.match(out.note, /No callable subnet/);
  });

  const callDetail = {
    "/metagraph/agent-catalog/7.json": {
      netuid: 7,
      name: "Data Universe",
      slug: "sn-7",
      integration_readiness: 70,
      services: [
        {
          surface_id: "sn-7-api",
          kind: "subnet-api",
          capability: "Data API",
          base_url: "https://api.data.io",
          auth_required: true,
          auth_schemes: ["apiKey"],
          schema_url: "https://api.data.io/openapi.json",
          schema_artifact: "schemas/sn-7-api.json",
          health: { status: "operational", stale: false },
          eligibility: { callable: true },
        },
      ],
    },
    "/metagraph/subnets.json": {
      subnets: [{ netuid: 7, slug: "sn-7", native_slug: "datauniverse" }],
    },
    "/metagraph/agent-catalog/9.json": {
      netuid: 9,
      name: "Quiet",
      slug: "sn-9",
      integration_readiness: 10,
      services: [],
    },
  };

  test("how_do_i_call returns concrete call instructions by netuid", async () => {
    const res = await callTool(
      "how_do_i_call",
      { netuid: 7 },
      { deps: makeDeps(callDetail) },
    );
    assert.equal(res.status, 200);
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.callable, true);
    assert.equal(out.services[0].base_url, "https://api.data.io");
    assert.equal(out.services[0].auth.required, true);
    assert.deepEqual(out.services[0].auth.schemes, ["apiKey"]);
    assert.equal(out.services[0].schema.available, true);
    assert.match(out.services[0].schema.fetch_with, /get_api_schema/);
    assert.equal(out.services[0].fixture.available, false);
    assert.equal(out.services[0].fixture.status, "missing");
    // ready-to-run snippets (#351): curl/python/typescript for a first call
    assert.ok(out.services[0].snippets, "expected integration snippets");
    assert.match(
      out.services[0].snippets.curl,
      /^curl -sS 'https:\/\/api\.data\.io'/,
    );
    assert.match(out.services[0].snippets.curl, /X-API-Key: YOUR_API_KEY/);
    assert.match(out.services[0].snippets.python, /import requests/);
    assert.match(out.services[0].snippets.typescript, /await fetch/);
    assert.ok(out.next_steps.some((s: string) => /get_subnet_health/.test(s)));
  });

  test("how_do_i_call surfaces fixture fetch instructions when available", async () => {
    const fixtureDetail = structuredClone(callDetail);
    const service: Row =
      fixtureDetail["/metagraph/agent-catalog/7.json"].services[0];
    service.fixture = {
      captured_at: "2026-06-18T00:00:00.000Z",
      request: { method: "GET", url: "https://api.data.io" },
      response: { status: 200, content_type: "application/json" },
      artifact_path: "/metagraph/fixtures/sn-7-api.json",
    };
    service.fixture_status = {
      status: "available",
      reason: null,
      artifact_path: "/metagraph/fixtures/sn-7-api.json",
      captured_at: "2026-06-18T00:00:00.000Z",
    };

    const res = await callTool(
      "how_do_i_call",
      { netuid: 7 },
      { deps: makeDeps(fixtureDetail) },
    );

    const out = res.body.result.structuredContent;
    assert.equal(out.services[0].fixture.available, true);
    assert.equal(
      out.services[0].fixture.fetch_with,
      "get_fixture with surface_id sn-7-api",
    );
    assert.ok(out.next_steps.some((s: string) => /get_fixture/.test(s)));
  });

  test("how_do_i_call regenerates snippets without cleartext credentials", async () => {
    const cleartextDetail = structuredClone(callDetail);
    const service: Row =
      cleartextDetail["/metagraph/agent-catalog/7.json"].services[0];
    service.base_url = "http://api.data.io";
    service.snippets = {
      curl: "curl -sS 'http://api.data.io' -H 'X-API-Key: YOUR_API_KEY'",
      python:
        'requests.get("http://api.data.io", headers={"X-API-Key": "YOUR_API_KEY"})',
      typescript:
        'fetch("http://api.data.io", { headers: { "X-API-Key": "YOUR_API_KEY" } })',
    };

    const res = await callTool(
      "how_do_i_call",
      { netuid: 7 },
      { deps: makeDeps(cleartextDetail) },
    );

    assert.equal(res.status, 200);
    const snippets = res.body.result.structuredContent.services[0].snippets;
    assert.equal(snippets.curl, "curl -sS 'http://api.data.io'");
    assert.ok(!snippets.curl.includes("YOUR_API_KEY"));
    assert.ok(!snippets.python.includes("YOUR_API_KEY"));
    assert.ok(!snippets.typescript.includes("YOUR_API_KEY"));
  });

  test("how_do_i_call resolves a subnet by chain native_slug", async () => {
    const res = await callTool(
      "how_do_i_call",
      { subnet: "datauniverse" },
      { deps: makeDeps(callDetail) },
    );
    assert.equal(res.body.result.structuredContent.netuid, 7);
  });

  test("how_do_i_call explains when a subnet exposes nothing callable", async () => {
    const res = await callTool(
      "how_do_i_call",
      { netuid: 9 },
      { deps: makeDeps(callDetail) },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.callable, false);
    assert.equal(out.callable_count, 0);
    assert.match(out.guidance, /no callable services/i);
  });

  test("how_do_i_call requires a netuid or subnet reference", async () => {
    const res = await callTool(
      "how_do_i_call",
      {},
      { deps: makeDeps(callDetail) },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /netuid.*subnet|invalid_params/,
    );
  });
});

describe("MCP goal-shaped tools — branch coverage", () => {
  // Minimal AI env whose vector query returns the given subnet netuids in order.
  function aiEnvWithMatches(netuids: number[]) {
    return {
      METAGRAPH_ENABLE_AI: "true",
      MODEL_STUB: {
        run(_model: unknown, input: Row) {
          if (input?.text) {
            return Promise.resolve({ data: [new Array(1024).fill(0.02)] });
          }
          return Promise.resolve({ response: "ok" });
        },
      },
      INDEX_STUB: {
        query() {
          return Promise.resolve({
            matches: netuids.map((n: number, i: number) => ({
              id: `subnet:${n}`,
              score: 0.9 - i * 0.01,
              metadata: {
                type: "subnet",
                netuid: n,
                slug: `sn-${n}`,
                title: `Subnet ${n}`,
                subtitle: "summary",
              },
            })),
          });
        },
      },
    };
  }

  const catalogOnly = {
    "/metagraph/agent-catalog.json": {
      subnets: [
        {
          netuid: 1,
          name: "One",
          slug: "sn-1",
          categories: [],
          integration_readiness: 80,
          callable_count: 1,
          service_kinds: ["openapi"],
          base_url: "https://one.io",
          health: "operational",
        },
        {
          netuid: 2,
          name: "Two",
          slug: "sn-2",
          categories: [],
          integration_readiness: 70,
          callable_count: 1,
          service_kinds: ["sse"],
          base_url: "https://two.io",
          health: "unknown",
        },
      ],
    },
  };

  test("find_subnet_for_task: semantic ranking skips non-callable and honors limit", async () => {
    // netuid 99 is not in the catalog (skipped); limit 1 triggers the early break.
    const res = await callTool(
      "find_subnet_for_task",
      { task: "generate text", limit: 1 },
      { deps: makeDeps(catalogOnly), env: aiEnvWithMatches([99, 1, 2]) },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.discovery, "semantic");
    assert.equal(out.count, 1);
    assert.equal(out.results[0].netuid, 1);
  });

  test("find_subnet_for_task: falls back to keyword when semantic search throws", async () => {
    const env = {
      METAGRAPH_ENABLE_AI: "true",
      MODEL_STUB: {
        run: () => Promise.resolve({ data: [new Array(1024).fill(0)] }),
      },
      INDEX_STUB: { query: () => Promise.reject(new Error("vectorize down")) },
    };
    const deps = makeDeps({
      "/metagraph/search.json": {
        documents: [
          {
            id: "subnet:1",
            type: "subnet",
            netuid: 1,
            slug: "sn-1",
            title: "One",
            subtitle: "text generation",
            tokens: ["text", "generation"],
          },
        ],
      },
      ...catalogOnly,
    });
    const res = await callTool(
      "find_subnet_for_task",
      { task: "generation" },
      { deps, env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.discovery, "keyword");
    assert.equal(out.results[0].netuid, 1);
  });

  const callDetail = {
    "/metagraph/agent-catalog/7.json": {
      netuid: 7,
      name: "Data",
      slug: "sn-7",
      integration_readiness: 70,
      services: [
        {
          surface_id: "sn-7-api",
          kind: "subnet-api",
          capability: "Data API",
          base_url: "https://api.data.io",
          auth_required: true,
          auth_schemes: ["apiKey"],
          schema_url: "https://api.data.io/openapi.json",
          schema_artifact: "schemas/sn-7-api.json",
          health: { status: "operational", stale: false },
          eligibility: { callable: true },
        },
      ],
    },
    "/metagraph/agent-catalog/3.json": {
      netuid: 3,
      name: "Bare",
      slug: "sn-3",
      integration_readiness: 40,
      services: [
        {
          surface_id: "sn-3-sse",
          kind: "sse",
          capability: "Stream",
          base_url: "https://s3.io",
          auth_required: false,
          auth_schemes: [],
          schema_url: null,
          schema_artifact: null,
          health: {},
          eligibility: { callable: true },
        },
      ],
    },
    "/metagraph/subnets.json": {
      subnets: [{ netuid: 7, slug: "sn-7", native_slug: "datauniverse" }],
    },
  };

  test("how_do_i_call resolves a numeric subnet string", async () => {
    const res = await callTool(
      "how_do_i_call",
      { subnet: "7" },
      { deps: makeDeps(callDetail) },
    );
    assert.equal(res.body.result.structuredContent.netuid, 7);
  });

  test("how_do_i_call resolves a curated slug", async () => {
    const res = await callTool(
      "how_do_i_call",
      { subnet: "sn-7" },
      { deps: makeDeps(callDetail) },
    );
    assert.equal(res.body.result.structuredContent.netuid, 7);
  });

  test("how_do_i_call errors on an unknown subnet reference", async () => {
    const res = await callTool(
      "how_do_i_call",
      { subnet: "does-not-exist" },
      { deps: makeDeps(callDetail) },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /No subnet matches|not_found/,
    );
  });

  test("find_subnet_for_task uses keyword when semantic returns no subnet hits", async () => {
    const env = {
      METAGRAPH_ENABLE_AI: "true",
      MODEL_STUB: {
        run: () => Promise.resolve({ data: [new Array(1024).fill(0)] }),
      },
      INDEX_STUB: { query: () => Promise.resolve({ matches: [] }) },
    };
    const deps = makeDeps({
      "/metagraph/search.json": {
        documents: [
          {
            id: "subnet:1",
            type: "subnet",
            netuid: 1,
            slug: "sn-1",
            title: "One",
            subtitle: "text generation",
            tokens: ["text", "generation"],
          },
        ],
      },
      ...catalogOnly,
    });
    const res = await callTool(
      "find_subnet_for_task",
      { task: "generation" },
      { deps, env },
    );
    assert.equal(res.body.result.structuredContent.discovery, "keyword");
  });

  test("how_do_i_call reports a no-auth, no-schema service cleanly", async () => {
    const res = await callTool(
      "how_do_i_call",
      { netuid: 3 },
      { deps: makeDeps(callDetail) },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.callable, true);
    assert.equal(out.services[0].auth.required, false);
    assert.equal(out.services[0].schema.available, false);
    assert.equal(out.services[0].health.status, "unknown");
    assert.ok(out.next_steps.every((s: string) => !/get_api_schema/.test(s)));
  });

  test("how_do_i_call tolerates a detail with no services array", async () => {
    const res = await callTool(
      "how_do_i_call",
      { netuid: 5 },
      {
        deps: makeDeps({
          "/metagraph/agent-catalog/5.json": {
            netuid: 5,
            name: "X",
            slug: "sn-5",
            integration_readiness: 0,
          },
        }),
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.callable, false);
    assert.deepEqual(out.services, []);
  });

  test("how_do_i_call handles a callable service missing auth_schemes + schema_url", async () => {
    const res = await callTool(
      "how_do_i_call",
      { netuid: 4 },
      {
        deps: makeDeps({
          "/metagraph/agent-catalog/4.json": {
            netuid: 4,
            name: "Y",
            slug: "sn-4",
            integration_readiness: 50,
            services: [
              {
                surface_id: "sn-4-api",
                kind: "openapi",
                capability: "Y API",
                base_url: "https://y.io",
                auth_required: true,
                schema_artifact: "schemas/sn-4-api.json",
                schema_url: null,
                health: { status: "operational" },
                eligibility: { callable: true },
              },
            ],
          },
        }),
      },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.services[0].auth.schemes, []);
    assert.equal(out.services[0].schema.available, true);
    assert.equal(out.services[0].schema.schema_url, null);
  });

  test("find_subnet_for_task tolerates a catalog with no subnets field", async () => {
    const env = aiEnvWithMatches([1, 2]);
    // Semantic hits that aren't callable (empty catalog) now fall through to
    // keyword discovery, so search.json must be present (empty here) — still 0.
    const res = await callTool(
      "find_subnet_for_task",
      { task: "anything" },
      {
        deps: makeDeps({
          "/metagraph/agent-catalog.json": {},
          "/metagraph/search.json": { documents: [] },
        }),
        env,
      },
    );
    assert.equal(res.body.result.structuredContent.count, 0);
  });

  describe("live health overlay (warm KV overrides stale static)", () => {
    const staticHealth = {
      schema_version: 1,
      netuid: 7,
      summary: { status: "ok", surface_count: 1 },
      surfaces: [{ surface_id: "7:subnet-api:x", netuid: 7, status: "ok" }],
    };
    const staticCatalog = {
      netuid: 7,
      services: [
        {
          surface_id: "7:subnet-api:x",
          base_url: "https://x",
          health: { status: "ok", stale: true },
          eligibility: { callable: true, reasons: [] },
        },
      ],
    };
    const liveKv = {
      last_run_at: FRESH_RUN,
      surfaces: [
        {
          surface_id: "7:subnet-api:x",
          netuid: 7,
          status: "failed",
          classification: "down",
          latency_ms: null,
          last_ok: "2026-06-12T00:00:00.000Z",
          last_checked: "2026-06-13T00:00:00.000Z",
        },
      ],
      subnets: [{ netuid: 7, status: "failed", surface_count: 1, ok_count: 0 }],
    };

    test("get_subnet_health returns LIVE status, not the static artifact", async () => {
      const deps = makeDeps(
        { "/metagraph/health/subnets/7.json": staticHealth },
        { "health:current": liveKv },
      );
      const res = await callTool("get_subnet_health", { netuid: 7 }, { deps });
      const out = res.body.result.structuredContent;
      assert.equal(out.surfaces[0].status, "failed");
      assert.equal(out.summary.status, "failed");
      assert.equal(out.operational_observed_at, FRESH_RUN);
    });

    test("list_subnet_apis overlays live health + recomputes callable", async () => {
      const deps = makeDeps(
        { "/metagraph/agent-catalog/7.json": staticCatalog },
        { "health:current": liveKv },
      );
      const res = await callTool("list_subnet_apis", { netuid: 7 }, { deps });
      const out = res.body.result.structuredContent;
      assert.equal(out.services[0].health.status, "failed");
      assert.equal(out.services[0].health.stale, false);
      assert.equal(out.services[0].eligibility.callable, false);
      assert.equal(out.health_source, "live-cron-prober");
    });

    test("find_subnet_for_task overlays live health onto ranked results", async () => {
      const deps = makeDeps(
        {
          "/metagraph/search.json": {
            documents: [
              {
                type: "subnet",
                netuid: 7,
                slug: "x",
                title: "X",
                tokens: ["bitcoin", "data"],
              },
            ],
          },
          "/metagraph/agent-catalog.json": {
            subnets: [
              {
                netuid: 7,
                slug: "x",
                name: "X",
                categories: ["bitcoin"],
                service_kinds: ["subnet-api"],
                callable_count: 3,
                integration_readiness: 80,
              },
            ],
          },
        },
        { "health:current": liveKv },
      );
      const res = await callTool(
        "find_subnet_for_task",
        { task: "bitcoin" },
        { deps },
      );
      const match = res.body.result.structuredContent.results.find(
        (r: Row) => r.netuid === 7,
      );
      assert.ok(match, "subnet 7 should rank for the task");
      // health reflects the LIVE probe ("failed"), not the build-time stub.
      assert.equal(match.health, "failed");
    });

    test("cold KV → static current-health is NOT served (live-only); reports unknown", async () => {
      const deps = makeDeps({
        "/metagraph/health/subnets/7.json": staticHealth,
      });
      const res = await callTool("get_subnet_health", { netuid: 7 }, { deps });
      assert.equal(res.body.result.structuredContent.summary.status, "unknown");
    });

    test("get_subnet_health with neither live nor static → unknown, never baked", async () => {
      const res = await callTool(
        "get_subnet_health",
        { netuid: 7 },
        { deps: makeDeps() },
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.summary.status, "unknown");
      assert.equal(out.health_source, "unavailable");
      assert.equal(out.operational_observed_at, null);
    });

    test("list_subnet_apis cold KV → static services + unavailable freshness", async () => {
      const deps = makeDeps({
        "/metagraph/agent-catalog/7.json": staticCatalog,
      });
      const res = await callTool("list_subnet_apis", { netuid: 7 }, { deps });
      const out = res.body.result.structuredContent;
      assert.equal(out.service_count, 1);
      assert.equal(out.health_source, "unavailable");
      assert.equal(out.operational_observed_at, null);
    });
  });
});

describe("list_subnets", () => {
  const deps = makeDeps({
    "/metagraph/subnets.json": {
      subnets: [
        {
          netuid: 0,
          slug: "root",
          name: "root",
          subnet_type: "root",
          status: "active",
          integration_readiness: 15,
          surface_count: 17,
          tempo: 100,
          categories: [],
        },
        {
          netuid: 7,
          slug: "allways",
          name: "Allways",
          subnet_type: "application",
          status: "active",
          integration_readiness: 90,
          surface_count: 4,
          tempo: 360,
          categories: ["inference"],
        },
        {
          netuid: 8,
          slug: "parked",
          name: "Parked",
          subnet_type: "application",
          status: "deprecated",
          integration_readiness: 0,
          surface_count: 0,
          tempo: 50,
          derived_categories: ["data"],
        },
      ],
    },
  });

  // #8942. Dispatch enforces none of the published inputSchemas, and the audit
  // found these four properties were the ENTIRE dangerous set across all 235
  // enum properties on 207 tools: 231 already reject by hand, and these
  // silently degraded instead. The `not_` pair is the closer analogue of #8804
  // -- the agent asked to EXCLUDE something, got no error, and got back exactly
  // what it excluded.
  describe("list_subnets categorical enum enforcement (#8942)", () => {
    const enumDeps = () =>
      makeDeps({
        "/metagraph/subnets.json": {
          subnets: [
            {
              netuid: 7,
              slug: "a",
              name: "A",
              coverage_level: "probed",
              curation_level: "maintainer-reviewed",
            },
            {
              netuid: 8,
              slug: "b",
              name: "B",
              coverage_level: "manifested",
              curation_level: "native",
            },
          ],
        },
      });

    test("the route's parameter names work, alongside the tool's own (#10018)", async () => {
      // GET /api/v1/subnets publishes `min_integration_readiness`. An agent
      // reading our own OpenAPI sent that and was REJECTED for an unknown
      // argument, while the same value worked over REST -- both surfaces
      // correct in isolation, disagreeing only at the boundary.
      //
      // Asserts the same ROWS, not merely that the argument is accepted: an
      // alias wired into the schema and not the filter table would pass a
      // shape check while filtering nothing.
      const ids = async (args: Row) =>
        (
          (await callTool("list_subnets", args, { deps })).body.result
            .structuredContent.subnets as Row[]
        ).map((r: Row) => r.netuid);

      const canonical = await ids({ min_integration_readiness: 20 });
      const alias = await ids({ min_readiness: 20 });
      assert.deepEqual(canonical, alias);
      assert.notDeepEqual(
        canonical,
        await ids({}),
        "the bound must actually exclude rows, or this proves nothing",
      );
      // Both given: they intersect, so the tighter bound wins rather than one
      // silently overwriting the other.
      assert.deepEqual(
        await ids({ min_integration_readiness: 20, max_readiness: 20 }),
        await ids({ min_readiness: 20, max_integration_readiness: 20 }),
      );
    });

    test("netuid and netuids narrow the registry (#10014)", async () => {
      // min_netuid/max_netuid gave a RANGE; neither expressed "these three
      // subnets", so asking for 1, 7 and 64 was three calls or a full scan.
      // Assertions check the ROWS -- this tool filters with its own functions,
      // not the shared engine, so a schema field alone would be accepted and
      // silently dropped.
      const ids = async (args: Row) =>
        (
          (await callTool("list_subnets", args, { deps })).body.result
            .structuredContent.subnets as Row[]
        ).map((r: Row) => r.netuid);

      const all = await ids({});
      assert.ok(
        all.length >= 2,
        "fixture must have rows for this to prove anything",
      );
      assert.deepEqual(await ids({ netuid: 7 }), [7]);
      assert.deepEqual(await ids({ netuids: "0,7" }), [0, 7]);
      // Whitespace and a trailing separator are tolerated the way a CSV param is.
      assert.deepEqual(await ids({ netuids: " 7 , 0 " }), [0, 7]);
      // Both given: they intersect rather than either winning.
      assert.deepEqual(await ids({ netuid: 7, netuids: "0,7" }), [7]);
      assert.deepEqual(await ids({ netuid: 7, netuids: "0" }), []);
      // The compatibility floor.
      assert.deepEqual(await ids({}), all);
    });

    test("an out-of-enum inclusion errors instead of returning an empty page", async () => {
      const res = await callTool(
        "list_subnets",
        { curation_level: "not-a-real-level" },
        { deps: enumDeps() },
      );
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /must be one of/);
    });

    // The worse half: an unmatched EXCLUSION excluded nothing, so the caller
    // got the full list back and no indication its filter had been ignored.
    test("an out-of-enum exclusion errors instead of silently not filtering", async () => {
      const res = await callTool(
        "list_subnets",
        { not_coverage_level: "nonsense" },
        { deps: enumDeps() },
      );
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /must be one of/);
    });

    // workers/list-query.ts made REST enum membership case-insensitive in
    // #2073 explicitly "like the MCP list_subnets tool (which lowercases its
    // args)". A strict membership test would close the hole above by breaking
    // that parity in the other direction, so a differently-cased MEMBER must
    // still work.
    test("a differently-cased member still filters, preserving REST parity", async () => {
      const out = (
        await callTool(
          "list_subnets",
          { curation_level: "Maintainer-Reviewed" },
          { deps: enumDeps() },
        )
      ).body.result.structuredContent;
      assert.equal(out.total, 1);
      assert.equal(out.subnets[0].netuid, 7);
    });

    // status/subnet_type/domain are DELIBERATELY free-text on this tool (see
    // schemas-src/mcp-tools/list-subnets.ts's header). Validating them would be
    // a behaviour change nobody asked for.
    test("free-text categoricals are still unvalidated", async () => {
      const res = await callTool(
        "list_subnets",
        { status: "whatever-string-i-like" },
        { deps: enumDeps() },
      );
      // Not an error -- it simply matches nothing, which is the correct
      // behaviour for a free-text filter and the WRONG behaviour for an enum.
      assert.equal(res.body.result.isError, false);
      assert.equal(res.body.result.structuredContent.total, 0);
    });

    test("valid members and omission are unaffected", async () => {
      const filtered = (
        await callTool(
          "list_subnets",
          { coverage_level: "probed" },
          { deps: enumDeps() },
        )
      ).body.result.structuredContent;
      assert.equal(filtered.total, 1);
      assert.equal(filtered.subnets[0].netuid, 7);

      const all = (await callTool("list_subnets", {}, { deps: enumDeps() }))
        .body.result.structuredContent;
      assert.equal(all.total, 2);
    });
  });

  test("network:test reads the testnet index, finney matches the default (#8228)", async () => {
    const localDeps = makeDeps({
      "/metagraph/subnets.json": {
        subnets: [{ netuid: 7, slug: "allways", name: "MAINNET Allways" }],
      },
      "/metagraph/testnet/subnets.json": {
        subnets: [
          { netuid: 7, slug: "sn-7", name: "TESTNET seven" },
          { netuid: 11, slug: "sn-11", name: "TESTNET eleven" },
        ],
      },
    });

    const testnet = (
      await callTool("list_subnets", { network: "test" }, { deps: localDeps })
    ).body.result.structuredContent;
    assert.equal(testnet.total, 2);
    assert.equal(testnet.subnets[0].title, "TESTNET seven");

    // Explicit finney and an omitted network must resolve to the same
    // unprefixed mainnet artifact.
    const explicit = (
      await callTool("list_subnets", { network: "finney" }, { deps: localDeps })
    ).body.result.structuredContent;
    const implicit = (await callTool("list_subnets", {}, { deps: localDeps }))
      .body.result.structuredContent;
    assert.deepEqual(explicit, implicit);
    assert.equal(explicit.total, 1);
    assert.equal(explicit.subnets[0].title, "MAINNET Allways");
  });

  test("rejects an unknown network value (#8228)", async () => {
    const res = await callTool("list_subnets", { network: "devnet" }, { deps });
    assert.equal(res.body.result.isError, true);
  });

  // #8804: `network` was passed straight into networkArtifactPath, whose
  // "anything that isn't finney" branch reads /metagraph/testnet/. Any
  // unrecognised string -- including "mainnet", which get_networks itself
  // advertises as the canonical id -- therefore served the TESTNET registry
  // with nothing in the response to reveal the substitution. The pre-existing
  // "devnet" test above only passed by accident of a missing fixture: it
  // asserted an artifact_not_found, not a validation error.
  describe("network argument validation (#8804)", () => {
    // Records every artifact path the handler asks for, so a test can assert a
    // rejected network never even attempted a testnet read.
    function tracingDeps(artifacts: Row = {}) {
      const base = makeDeps(artifacts);
      const paths: string[] = [];
      return {
        paths,
        deps: {
          ...base,
          readArtifact(env: unknown, path: string) {
            paths.push(path);
            return base.readArtifact(env, path);
          },
        },
      };
    }

    const networkArtifacts = {
      "/metagraph/subnets.json": {
        subnets: [{ netuid: 7, slug: "allways", name: "MAINNET Allways" }],
      },
      "/metagraph/testnet/subnets.json": {
        subnets: [{ netuid: 7, slug: "sn-7", name: "TESTNET seven" }],
      },
      "/metagraph/subnets/1.json": {
        schema_version: 1,
        subnet: { netuid: 1, slug: "apex", name: "MAINNET Apex" },
      },
      "/metagraph/testnet/subnets/1.json": {
        schema_version: 1,
        subnet: { netuid: 1, slug: "sn-1", name: "TESTNET one" },
      },
      "/metagraph/economics.json": {
        schema_version: 1,
        summary: { with_economics_count: 1 },
        subnets: [{ netuid: 1, open_slots: 3 }],
      },
    };

    // Every one of these is a value the testnet branch used to accept. The
    // first two are the realistic ones: get_networks publishes `mainnet` as the
    // canonical id and `local` as an addressable network.
    for (const network of ["mainnet", "testnet", "local", "TEST", "FINNEY"]) {
      test(`list_subnets rejects network:${JSON.stringify(network)} without reading a testnet artifact`, async () => {
        const { paths, deps: tracing } = tracingDeps(networkArtifacts);
        const res = await callTool(
          "list_subnets",
          { network },
          { deps: tracing },
        );
        assert.equal(res.body.result.isError, true);
        assert.match(
          res.body.result.content[0].text,
          /must be one of: finney, test/,
        );
        assert.deepEqual(
          paths.filter((path) => path.startsWith("/metagraph/testnet/")),
          [],
          "a rejected network must never reach the testnet artifact key",
        );
      });

      test(`get_subnet_detail rejects network:${JSON.stringify(network)} without reading a testnet artifact`, async () => {
        const { paths, deps: tracing } = tracingDeps(networkArtifacts);
        const res = await callTool(
          "get_subnet_detail",
          { netuid: 1, network },
          { deps: tracing },
        );
        assert.equal(res.body.result.isError, true);
        assert.match(
          res.body.result.content[0].text,
          /must be one of: finney, test/,
        );
        assert.deepEqual(
          paths.filter((path) => path.startsWith("/metagraph/testnet/")),
          [],
        );
      });
    }

    test("a non-string network is rejected, not coerced", async () => {
      for (const network of [0, true, [], {}]) {
        const { paths, deps: tracing } = tracingDeps(networkArtifacts);
        const res = await callTool(
          "list_subnets",
          { network },
          { deps: tracing },
        );
        assert.equal(
          res.body.result.isError,
          true,
          `network:${JSON.stringify(network)} must be rejected`,
        );
        assert.deepEqual(
          paths.filter((path) => path.startsWith("/metagraph/testnet/")),
          [],
        );
      }
    });

    test("network:test still reaches the testnet artifacts", async () => {
      const { paths, deps: tracing } = tracingDeps(networkArtifacts);
      const listed = await callTool(
        "list_subnets",
        { network: "test" },
        { deps: tracing },
      );
      assert.equal(
        listed.body.result.structuredContent.subnets[0].title,
        "TESTNET seven",
      );
      const detail = await callTool(
        "get_subnet_detail",
        { netuid: 1, network: "test" },
        { deps: tracing },
      );
      const out = detail.body.result.structuredContent;
      assert.equal(out.subnet.name, "TESTNET one");
      // The mainnet live-economics overlay stays off a testnet record.
      assert.equal("economics" in out, false);
      assert.deepEqual(paths, [
        "/metagraph/testnet/subnets.json",
        "/metagraph/testnet/subnets/1.json",
      ]);
    });

    test("an empty-string network means finney, matching every other enum arg", async () => {
      const { paths, deps: tracing } = tracingDeps(networkArtifacts);
      const listed = await callTool(
        "list_subnets",
        { network: "" },
        { deps: tracing },
      );
      assert.equal(
        listed.body.result.structuredContent.subnets[0].title,
        "MAINNET Allways",
      );
      const detail = await callTool(
        "get_subnet_detail",
        { netuid: 1, network: null },
        { deps: tracing },
      );
      // Mainnet keeps its live-economics overlay.
      assert.equal(
        detail.body.result.structuredContent.subnet.name,
        "MAINNET Apex",
      );
      assert.deepEqual(
        paths.filter((path) => path.startsWith("/metagraph/testnet/")),
        [],
      );
    });
  });

  test("paginates the full registry and reports next_cursor", async () => {
    const res = await callTool("list_subnets", { limit: 2 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 3);
    assert.equal(out.returned, 2);
    assert.equal(out.cursor, 0);
    assert.equal(out.next_cursor, 2);
    assert.equal(out.subnets[0].netuid, 0);
    assert.equal(out.subnets[0].title, "root");
    assert.equal(out.subnets[0].integration_readiness, 15);
  });

  test("cursor reads the tail and clears next_cursor", async () => {
    const res = await callTool(
      "list_subnets",
      { cursor: 2, limit: 2 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.cursor, 2);
    assert.equal(out.next_cursor, null);
    assert.equal(out.subnets[0].netuid, 8);
  });

  test("filters by subnet_type, status, min_readiness, and domain", async () => {
    const byType = (
      await callTool("list_subnets", { subnet_type: "application" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byType.total, 2);

    const byStatus = (
      await callTool("list_subnets", { status: "deprecated" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byStatus.total, 1);
    assert.equal(byStatus.subnets[0].netuid, 8);

    const byReadiness = (
      await callTool("list_subnets", { min_readiness: 50 }, { deps })
    ).body.result.structuredContent;
    assert.equal(byReadiness.total, 1);
    assert.equal(byReadiness.subnets[0].netuid, 7);

    const byDomain = (
      await callTool("list_subnets", { domain: "data" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byDomain.total, 1);
    assert.equal(byDomain.subnets[0].netuid, 8);
  });

  // Fixture readiness: {0:15, 7:90, 8:0}; surface_count: {0:17, 7:4, 8:0}.
  const rangeNetuids = (out: Row) =>
    out.subnets.map((s: Row) => s.netuid).sort((a: number, b: number) => a - b);

  // Fixture: 0=root/active, 7=application/active/inference,
  // 8=application/deprecated with derived_categories ["data"].
  test("not_status / not_subnet_type / not_domain exclude matching subnets", async () => {
    const notActive = (
      await callTool("list_subnets", { not_status: "active" }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(notActive), [8]); // only the deprecated one

    const notApp = (
      await callTool(
        "list_subnets",
        { not_subnet_type: "application" },
        { deps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(notApp), [0]); // only the root one

    const notInference = (
      await callTool("list_subnets", { not_domain: "inference" }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(notInference), [0, 8]); // 7 (inference) dropped
  });

  test("not_domain also excludes a derived_categories match (union semantics)", async () => {
    // netuid 8 carries "data" only via derived_categories — the exclusion must
    // treat curated + derived tags as one domain set, like the inclusion does.
    const out = (
      await callTool("list_subnets", { not_domain: "data" }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(out), [0, 7]);
  });

  test("not_<categorical> is case-insensitive (matches the inclusion form)", async () => {
    const out = (
      await callTool("list_subnets", { not_status: "ACTIVE" }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(out), [8]);
  });

  test("a row missing the field fails inclusion but survives its exclusion (complements)", async () => {
    const localDeps = makeDeps({
      "/metagraph/subnets.json": {
        subnets: [
          { netuid: 1, slug: "a", name: "A", status: "active" },
          { netuid: 2, slug: "b", name: "B" }, // status absent
        ],
      },
    });
    const included = (
      await callTool("list_subnets", { status: "active" }, { deps: localDeps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(included), [1]); // absent-status row fails inclusion

    const excluded = (
      await callTool(
        "list_subnets",
        { not_status: "active" },
        { deps: localDeps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(excluded), [2]); // …but survives the exclusion
    // Together they partition the fixture: inclusion ∪ exclusion = all rows.
    assert.deepEqual(
      [...rangeNetuids(included), ...rangeNetuids(excluded)].sort(),
      [1, 2],
    );
  });

  test("inclusion and exclusion compose (status=active AND not_subnet_type=root)", async () => {
    const out = (
      await callTool(
        "list_subnets",
        { status: "active", not_subnet_type: "root" },
        { deps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(out), [7]); // active {0,7} minus root {0}
  });

  test("max_readiness keeps rows <= the bound (complement of min_readiness)", async () => {
    const out = (
      await callTool("list_subnets", { max_readiness: 50 }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(out), [0, 8]); // 15 and 0 pass; 90 drops
  });

  test("min_readiness + max_readiness form an inclusive range", async () => {
    const out = (
      await callTool(
        "list_subnets",
        { min_readiness: 10, max_readiness: 50 },
        { deps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(out), [0]); // only readiness 15 is in [10,50]
  });

  test("min_/max_surface_count bound the callable-surface count", async () => {
    const atLeast5 = (
      await callTool("list_subnets", { min_surface_count: 5 }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(atLeast5), [0]); // only 17 >= 5

    const atMost4 = (
      await callTool("list_subnets", { max_surface_count: 4 }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(atMost4), [7, 8]); // 4 and 0
  });

  test("min_/max_netuid bound the id range", async () => {
    const out = (
      await callTool("list_subnets", { min_netuid: 1, max_netuid: 7 }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(out), [7]); // 0 below, 8 above
  });

  test("min_/max_tempo bound the subnet tempo (REST range-filter parity)", async () => {
    const atLeast200 = (
      await callTool("list_subnets", { min_tempo: 200 }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(atLeast200), [7]); // only 360 >= 200

    const atMost99 = (
      await callTool("list_subnets", { max_tempo: 99 }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(atMost99), [8]); // only 50 <= 99
  });

  test("a row whose bounded field is absent or non-numeric is excluded", async () => {
    const localDeps = makeDeps({
      "/metagraph/subnets.json": {
        subnets: [
          { netuid: 1, slug: "a", name: "A", surface_count: 6 },
          { netuid: 2, slug: "b", name: "B" }, // surface_count absent
          { netuid: 3, slug: "c", name: "C", surface_count: "lots" }, // non-numeric
        ],
      },
    });
    const out = (
      await callTool(
        "list_subnets",
        { min_surface_count: 0 },
        { deps: localDeps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(out), [1]); // 2 (absent) and 3 (non-numeric) drop even at min 0
  });

  test("sort by integration_readiness desc returns the most ready first + echoes order", async () => {
    const out = (
      await callTool(
        "list_subnets",
        { sort: "integration_readiness", order: "desc" },
        { deps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(
      out.subnets.map((s: Row) => s.netuid),
      [7, 0, 8],
    );
    assert.equal(out.sort, "integration_readiness");
    assert.equal(out.order, "desc");
  });

  test("sort defaults to ascending when order is omitted", async () => {
    const out = (
      await callTool(
        "list_subnets",
        { sort: "integration_readiness" },
        { deps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(
      out.subnets.map((s: Row) => s.netuid),
      [8, 0, 7],
    );
    assert.equal(out.order, "asc");
  });

  test("sort by name uses string comparison", async () => {
    const out = (await callTool("list_subnets", { sort: "name" }, { deps }))
      .body.result.structuredContent;
    // Allways (7), Parked (8), root (0)
    assert.deepEqual(
      out.subnets.map((s: Row) => s.netuid),
      [7, 8, 0],
    );
  });

  test("no sort preserves source order and reports sort/order null", async () => {
    const out = (await callTool("list_subnets", {}, { deps })).body.result
      .structuredContent;
    assert.deepEqual(
      out.subnets.map((s: Row) => s.netuid),
      [0, 7, 8],
    );
    assert.equal(out.sort, null);
    assert.equal(out.order, null);
  });

  test("rejects an unknown sort field or order value", async () => {
    const badSort = await callTool("list_subnets", { sort: "bogus" }, { deps });
    assert.equal(badSort.body.result.isError, true);
    assert.ok(badSort.body.result.content[0].text.includes("sort"));
    const badOrder = await callTool(
      "list_subnets",
      { sort: "netuid", order: "sideways" },
      { deps },
    );
    assert.equal(badOrder.body.result.isError, true);
    assert.ok(badOrder.body.result.content[0].text.includes("order"));
  });

  test("unscored subnets sort last and equal values tie-break by netuid", async () => {
    const tieDeps = makeDeps({
      "/metagraph/subnets.json": {
        subnets: [
          { netuid: 5, name: "E", integration_readiness: 50 },
          { netuid: 3, name: "C", integration_readiness: 50 },
          { netuid: 2, name: "B", integration_readiness: 80 },
          { netuid: 9, name: "I" }, // no integration_readiness → null
          { netuid: 1, name: "A" }, // no integration_readiness → null
        ],
      },
    });
    const out = (
      await callTool(
        "list_subnets",
        { sort: "integration_readiness", order: "desc" },
        { deps: tieDeps },
      )
    ).body.result.structuredContent;
    // 80 first; the two 50s tie → netuid asc (3,5); the nulls sort last → netuid
    // asc (1,9), even under desc.
    assert.deepEqual(
      out.subnets.map((s: Row) => s.netuid),
      [2, 3, 5, 1, 9],
    );
  });

  test("a scored subnet sorts before an unscored one for either input order", async () => {
    // Reversing the input flips which side of the comparator the null lands on,
    // so both nulls-last branches are exercised; the result is the same.
    for (const subnets of [
      [
        { netuid: 1, name: "A", integration_readiness: 10 },
        { netuid: 2, name: "B" },
      ],
      [
        { netuid: 2, name: "B" },
        { netuid: 1, name: "A", integration_readiness: 10 },
      ],
    ]) {
      const out = (
        await callTool(
          "list_subnets",
          { sort: "integration_readiness" },
          { deps: makeDeps({ "/metagraph/subnets.json": { subnets } }) },
        )
      ).body.result.structuredContent;
      assert.deepEqual(
        out.subnets.map((s: Row) => s.netuid),
        [1, 2],
      );
    }
  });

  test("filters by coverage_level and curation_level (and their not_ exclusions)", async () => {
    const covDeps = makeDeps({
      "/metagraph/subnets.json": {
        subnets: [
          {
            netuid: 1,
            name: "A",
            coverage_level: "probed",
            curation_level: "maintainer-reviewed",
          },
          {
            netuid: 2,
            name: "B",
            coverage_level: "manifested",
            curation_level: "community-seeded",
          },
          {
            netuid: 3,
            name: "C",
            coverage_level: "native-only",
            curation_level: "native",
          },
        ],
      },
    });
    const rangeNetuids = (out: Row) =>
      out.subnets
        .map((s: Row) => s.netuid)
        .sort((a: number, b: number) => a - b);

    const byCoverage = (
      await callTool(
        "list_subnets",
        { coverage_level: "probed" },
        { deps: covDeps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(byCoverage), [1]);

    const byCuration = (
      await callTool(
        "list_subnets",
        { curation_level: "community-seeded" },
        { deps: covDeps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(byCuration), [2]);

    const notCoverage = (
      await callTool(
        "list_subnets",
        { not_coverage_level: "native-only" },
        { deps: covDeps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(notCoverage), [1, 2]);

    const notCuration = (
      await callTool(
        "list_subnets",
        { not_curation_level: "native" },
        { deps: covDeps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(rangeNetuids(notCuration), [1, 2]);
  });
});

// The keyword search tools share the list_subnets pagination contract: page
// through a match set larger than one page and confirm every ranked item is
// reachable and next_cursor clears at the end.
describe("search tools pagination", () => {
  const MATCH_COUNT = 60; // > the 50-per-page cap, so paging is mandatory
  const searchDocs = Array.from({ length: MATCH_COUNT }, (_, i) => ({
    type: "subnet",
    netuid: i + 1,
    slug: `pageable-${i + 1}`,
    title: `Pageable ${i + 1}`,
    subtitle: "pageable subnet",
    tokens: ["pageable"],
  }));
  const catalogSubnets = Array.from({ length: MATCH_COUNT }, (_, i) => ({
    netuid: i + 1,
    slug: `pageable-${i + 1}`,
    name: `Pageable ${i + 1}`,
    categories: ["pageable"],
    service_kinds: ["subnet-api"],
    callable_count: 1,
    // Distinct readiness => a total order with no ties to depend on.
    integration_readiness: MATCH_COUNT - i,
  }));
  const deps = makeDeps({
    "/metagraph/search.json": { documents: searchDocs },
    "/metagraph/agent-catalog.json": { subnets: catalogSubnets },
  });

  // Walk every page by following next_cursor; returns the concatenated results
  // and the (cursor, next_cursor) sequence seen.
  async function walkAll(tool: string, baseArgs: Row, limit: unknown) {
    const all: Row[] = [];
    const cursors: Row[] = [];
    let cursor = 0;
    let total = null;
    // Guard well above the real page count so a cursor bug fails fast instead
    // of looping forever.
    for (let guard = 0; guard < 100; guard += 1) {
      const out = (
        await callTool(tool, { ...baseArgs, cursor, limit }, { deps })
      ).body.result.structuredContent;
      total = out.total;
      assert.equal(out.cursor, cursor, `${tool}: echoes the requested cursor`);
      assert.equal(out.limit, limit, `${tool}: echoes the requested limit`);
      assert.equal(
        out.count,
        out.results.length,
        `${tool}: count equals the page length`,
      );
      all.push(...out.results);
      cursors.push({ cursor: out.cursor, next_cursor: out.next_cursor });
      if (out.next_cursor === null) break;
      assert.equal(
        out.next_cursor,
        cursor + out.results.length,
        `${tool}: next_cursor is the cursor for the following page`,
      );
      cursor = out.next_cursor;
    }
    return { all, cursors, total };
  }

  for (const { tool, args } of [
    { tool: "search_subnets", args: { query: "pageable" } },
    { tool: "find_subnets_by_capability", args: { capability: "pageable" } },
  ]) {
    test(`${tool} pages the whole match set; next_cursor clears at the end`, async () => {
      const { all, cursors, total } = await walkAll(tool, args, 50);
      // total is the full match count, independent of the per-page cap.
      assert.equal(total, MATCH_COUNT);
      // Two pages (60 matches, 50 cap) prove items past page one are reachable.
      assert.deepEqual(cursors, [
        { cursor: 0, next_cursor: 50 },
        { cursor: 50, next_cursor: null },
      ]);
      // Every match reached exactly once: no drops, no duplicates across pages.
      assert.equal(all.length, MATCH_COUNT);
      assert.equal(new Set(all.map((r) => r.netuid)).size, MATCH_COUNT);
    });

    test(`${tool} cursor past the end returns an empty terminal page`, async () => {
      const out = (
        await callTool(
          tool,
          { ...args, cursor: MATCH_COUNT, limit: 10 },
          { deps },
        )
      ).body.result.structuredContent;
      assert.equal(out.total, MATCH_COUNT);
      assert.equal(out.cursor, MATCH_COUNT);
      assert.equal(out.count, 0);
      assert.equal(out.results.length, 0);
      assert.equal(out.next_cursor, null);
    });
  }
});

// Optional fields are absent on some real subnets, so the result mappers fall
// back: search subtitle -> null, and capability categories/service_kinds -> [],
// integration_readiness -> null. Exercise those fallback branches directly.
describe("search tools — absent optional fields fall back", () => {
  const deps = makeDeps({
    // A matching search doc with no subtitle.
    "/metagraph/search.json": {
      documents: [
        {
          type: "subnet",
          netuid: 5,
          slug: "sparse",
          title: "Sparse",
          tokens: ["sparse"],
        },
      ],
    },
    // A matching catalog subnet (matched via name/slug) with no categories,
    // service_kinds, or integration_readiness.
    "/metagraph/agent-catalog.json": {
      subnets: [
        { netuid: 9, slug: "sparsecap", name: "Sparsecap", callable_count: 3 },
      ],
    },
  });

  test("search_subnets maps a missing subtitle to description: null", async () => {
    const out = (
      await callTool("search_subnets", { query: "sparse" }, { deps })
    ).body.result.structuredContent;
    assert.equal(out.results.length, 1);
    assert.equal(out.results[0].netuid, 5);
    assert.equal(out.results[0].description, null);
  });

  test("find_subnets_by_capability defaults absent categories/service_kinds/readiness", async () => {
    const out = (
      await callTool(
        "find_subnets_by_capability",
        { capability: "sparsecap" },
        { deps },
      )
    ).body.result.structuredContent;
    assert.equal(out.results.length, 1);
    const [match] = out.results;
    assert.equal(match.netuid, 9);
    assert.deepEqual(match.categories, []);
    assert.deepEqual(match.service_kinds, []);
    assert.equal(match.integration_readiness, null);
  });
});

describe("MCP economics + metagraph data tools", () => {
  // One valid live economics blob: contract matches, captured_at fresh, the row
  // count matches the summary, and emission_share sums to ~1 (resolveLiveEconomics
  // rejects a blob that fails any of these, falling through to the R2 artifact).
  const ECON_ROW = {
    netuid: 7,
    name: "Allways",
    slug: "allways",
    emission_share: 1,
    registration_cost_tao: 0.5,
    registration_allowed: true,
    open_slots: 3,
    miner_readiness: 80,
    validator_count: 12,
    miner_count: 200,
    total_stake_alpha: 1000,
    max_stake_alpha: 5000,
    alpha_price_tao: 0.06,
    tao_in_pool_tao: 100,
    alpha_in_pool: 400,
  };
  const ECON_BLOB = {
    contract_version: "test-contract",
    captured_at: FRESH_RUN,
    schema_version: 1,
    network: "finney",
    // ALL NINE KEYS, and the TAO totals as rao-precision decimal strings --
    // recaptured from production 2026-08-07 when EconomicsSummarySchema
    // replaced the bare object this tool used to publish (#9927 follow-up).
    // A three-key stub satisfied `{"type":"object"}` and satisfies nothing
    // now, which is the point of typing it.
    summary: {
      with_economics_count: 1,
      subnet_count: 1,
      registration_open_count: 1,
      total_stake_alpha: "345787658.736724210",
      total_validators: 1574,
      total_miners: 28536,
      total_root_value_tao: "6614951.927666010",
      total_alpha_value_tao: "3789922.889944185",
      total_network_value_tao: "10404874.817610195",
    },
    subnets: [ECON_ROW],
  };

  test("get_subnet_economics serves the live KV economics tier (KV-primary)", async () => {
    const res = await callTool(
      "get_subnet_economics",
      { netuid: 7 },
      {
        deps: makeDeps({}, { "economics:current": ECON_BLOB }),
        env: { METAGRAPH_CONTRACT_VERSION: "test-contract" },
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "live-kv");
    assert.equal(out.netuid, 7);
    assert.equal(out.economics.open_slots, 3);
    assert.equal(out.economics.registration_cost_tao, 0.5);
    // #9408 completion: spot derived at serve time from the row's own reserves.
    assert.equal(out.economics.spot_price_tao, 0.25);
    assert.equal(out.summary.with_economics_count, 1);
    assert.equal(out.captured_at, FRESH_RUN);
  });

  test("get_subnet_economics falls back to the committed R2 artifact when KV is cold", async () => {
    const res = await callTool(
      "get_subnet_economics",
      { netuid: 7 },
      {
        deps: makeDeps({ "/metagraph/economics.json": ECON_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "r2-fallback");
    assert.equal(out.economics.netuid, 7);
    // Spot rides the R2 fallback tier too — same serve-time derivation.
    assert.equal(out.economics.spot_price_tao, 0.25);
  });

  test("get_subnet_economics falls back to R2 when the KV blob is off-contract", async () => {
    const res = await callTool(
      "get_subnet_economics",
      { netuid: 7 },
      {
        deps: makeDeps(
          { "/metagraph/economics.json": ECON_BLOB },
          { "economics:current": ECON_BLOB },
        ),
        // mcpContractVersion mismatches the blob's contract_version → KV rejected.
        env: { METAGRAPH_CONTRACT_VERSION: "different-contract" },
      },
    );
    assert.equal(res.body.result.structuredContent.source, "r2-fallback");
  });

  test("get_subnet_economics returns economics:null for a subnet with no row", async () => {
    const res = await callTool(
      "get_subnet_economics",
      { netuid: 999 },
      {
        deps: makeDeps({ "/metagraph/economics.json": ECON_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.economics, null);
    assert.equal(out.source, "r2-fallback");
  });

  test("get_subnet_economics null-fills captured_at and summary when the snapshot omits them", async () => {
    const res = await callTool(
      "get_subnet_economics",
      { netuid: 7 },
      {
        deps: makeDeps(
          {
            "/metagraph/economics.json": {
              subnets: [{ netuid: 7, open_slots: 1 }],
            },
          },
          {},
        ),
        env: {} as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.captured_at, null);
    assert.equal(out.summary, null);
    assert.equal(out.economics.netuid, 7);
  });

  test("get_subnet_economics surfaces not_found when neither tier has data", async () => {
    const res = await callTool(
      "get_subnet_economics",
      { netuid: 7 },
      { deps: makeDeps({}, {}), env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /not_found/);
  });

  // Realistic reserves (SN64 from the live economics.json artifact), matching
  // the fixture in tests/subnet-stake-quote-api.test.ts.
  const STAKE_QUOTE_POOL_ROW = {
    netuid: 64,
    tao_in_pool_tao: 201959.938748425,
    alpha_in_pool: 2730860.150574127,
  };
  const STAKE_QUOTE_BLOB = { subnets: [STAKE_QUOTE_POOL_ROW] };

  test("get_subnet_validator_economics answers across the MCP surface", async () => {
    // The agent-facing twin of the REST route, running the SAME composer — so an
    // agent and an HTTP caller cannot get different answers to the identical
    // question (#9229's parity lesson).
    // The hyperparams probe legitimately has no row here (the cap comes off the
    // economics artifact below), and the neurons come from the native live
    // store -- they have to BE answered, or the whole card degrades and every
    // assertion below passes on a null.
    pg.control.answers = [{ match: /FROM subnet_hyperparams/i, rows: [] }];
    const res = await callTool(
      "get_subnet_validator_economics",
      { netuid: 64 },
      {
        deps: makeDeps(
          {
            "/metagraph/economics.json": {
              subnets: [
                {
                  netuid: 64,
                  tao_in_pool_tao: 1000,
                  alpha_in_pool: 100000,
                  max_validators: 64,
                  tao_in_emission_tao: 0.01,
                },
              ],
            },
          },
          {},
        ),
        env: {
          ...pgMockEnv(VALIDATOR_ECONOMICS_TABLES),
          NEURON_LIVE_STORE: {
            newestCapture: async () => 0,
            economicsRows: async () => [
              {
                uid: 0,
                stake_tao: 5000,
                validator_permit: 1,
                dividends: 0.5,
                active: 1,
                take: 0.18,
              },
              {
                uid: 1,
                stake_tao: 900,
                validator_permit: 0,
                dividends: 0,
                active: 0,
                take: null,
              },
            ],
            directoryRows: async () => [],
          },
          // StakeThreshold/TaoWeight are read from this KV snapshot before any
          // live RPC. Supplying it keeps the test deterministic — without it the
          // tool falls through to the chain, which passes in isolation and fails
          // in the full suite depending on ambient state.
          METAGRAPH_CONTROL: {
            get: async () => ({
              stake_threshold_tao: 1000,
              tao_weight: 0.18,
            }),
          },
        } as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.schema_version, 1);
    assert.equal(out.netuid, 64);
    // StakeThreshold/TaoWeight are live chain reads with no seam through
    // callTool, so this exercises the DEGRADED path — which is exactly the
    // contract worth pinning here: the tool still answers, the derived floors
    // are withheld rather than guessed, and the reason is stated.
    // The reserves and the cap come through ctx's artifact reader, so this is the
    // REAL derivation, not a degraded stub: uid 0 clears the 1,000 threshold and
    // uid 1 does not.
    assert.equal(out.degraded_reason, null);
    assert.equal(out.max_validators, 64);
    assert.equal(out.uids_above_threshold, 1);
    assert.equal(out.cap_binding, false);
    assert.equal(out.validator_slots_open, 63);
    // Permitted / active / earning are three different sets and all three are
    // published rather than collapsed into one "validator count".
    assert.deepEqual(out.composition, {
      permitted: 1,
      active: 1,
      earning: 1,
    });
    // Only permit-holders with a recorded take enter the distribution, so uid 1's
    // null take is skipped rather than counted as charging 0.
    assert.equal(out.takes.sample_size, 1);
    assert.deepEqual(out.takes.distribution, [0.18]);
    assert.equal(out.takes.median, 0.18);
    // The gate is read straight from the economics row: 0.01 TAO/block * 7200.
    assert.equal(out.emission_gate_open, true);
    assert.ok(Math.abs((out.tao_inflow_per_day as number) - 72) < 1e-9);
    // The floor is the threshold where the cap is open, priced against the pool.
    assert.equal(out.permit_floor_units, 1000);
    assert.ok(
      Math.abs((out.permit_floor_cost_tao as number) - 1000 / 99) < 1e-6,
      "1000 * 1000 / (100000 - 1000)",
    );
    // field_sources rides along so an agent can tell a derived field from a
    // measured one without a second call.
    assert.equal(
      (out.field_sources as Row).permit_floor_units.kind,
      "reconstructed",
    );
  });

  test("get_subnet_validator_economics_history serves the observed series", async () => {
    // Two reads, two answers: the emission series says the gate was OPEN that
    // day, and the daily metagraph rows are what the floors are derived from. A
    // single row set would answer both and the gate assertion below would be
    // reading the metagraph rows' absent tao_in_emission_tao instead.
    pg.control.answers = [
      {
        match: /FROM subnet_snapshots/i,
        rows: [{ snapshot_date: "2026-08-01", tao_in_emission_tao: 0.01 }],
      },
    ];
    const res = await callTool(
      "get_subnet_validator_economics_history",
      { netuid: 64, window: "7d" },
      {
        deps: makeDeps({}, {}),
        env: {
          ...pgMockEnv(VALIDATOR_ECONOMICS_HISTORY_TABLES),
          NEURON_METRIC_STORE: {
            performanceRows: async () => [],
            dailyRows: async () => [
              {
                snapshot_date: "2026-08-01",
                stake_tao: 4200,
                validator_permit: 1,
                dividends: 0.5,
                active: 1,
              },
            ],
          },
        } as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 64);
    assert.equal(out.window, "7d");
    const points = out.points as Array<Record<string, unknown>>;
    assert.equal(points.length, 1);
    // Observed off the snapshot, not re-derived from today's threshold.
    assert.equal(points[0].permit_floor_alpha, 4200);
    assert.equal(points[0].validators_permitted, 1);
    assert.equal(points[0].emission_gate_open, true);
  });

  test("get_subnet_validator_economics_history rejects an unsupported window", async () => {
    const res = await callTool(
      "get_subnet_validator_economics_history",
      { netuid: 64, window: "1y" },
      { deps: makeDeps({}, {}), env: {} as unknown as Env },
    );
    assert.equal(res.body.result.isError, true);
    // The message names the supported set, so an agent can correct the call
    // without a second round trip.
    assert.ok(
      res.body.result.content[0].text.includes("window must be one of"),
    );
  });

  test("list_validator_economics ranks subnets across the MCP surface", async () => {
    // The ranking reads economics through ctx like its per-subnet sibling, so
    // this exercises the real derivation rather than a degraded stub.
    const res = await callTool(
      "list_validator_economics",
      { sort: "earning_floor_cost_tao" },
      {
        deps: makeDeps(
          {
            "/metagraph/economics.json": {
              subnets: [
                {
                  netuid: 5,
                  tao_in_pool_tao: 1000,
                  alpha_in_pool: 100000,
                  max_validators: 64,
                  tao_in_emission_tao: 0.01,
                },
                {
                  // A thinner pool, so the SAME floor costs more here — this is
                  // what the ranking is for.
                  netuid: 7,
                  tao_in_pool_tao: 5000,
                  alpha_in_pool: 100000,
                  max_validators: 64,
                  tao_in_emission_tao: 0.01,
                },
              ],
            },
          },
          {},
        ),
        env: {
          ...pgMockEnv(VALIDATOR_ECONOMICS_RANKING_TABLES),
          NEURON_LIVE_STORE: {
            newestCapture: async () => 0,
            economicsRows: async () => [
              {
                netuid: 5,
                uid: 0,
                stake_tao: 5000,
                validator_permit: 1,
                dividends: 0.5,
                active: 1,
                take: 0.18,
              },
              {
                netuid: 7,
                uid: 0,
                stake_tao: 5000,
                validator_permit: 1,
                dividends: 0.5,
                active: 1,
                take: 0.02,
              },
            ],
            directoryRows: async () => [],
          },
          METAGRAPH_CONTROL: {
            get: async () => ({
              stake_threshold_tao: 1000,
              tao_weight: 0.18,
            }),
          },
        } as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.sort, "earning_floor_cost_tao");
    assert.equal(out.order, "asc");
    assert.equal(out.total, 2);
    // netuid 5's pool is 5x deeper, so reaching the same floor costs less there.
    assert.deepEqual(
      (out.rows as Array<Record<string, unknown>>).map((r) => r.netuid),
      [5, 7],
    );
    assert.deepEqual(out.excluded, []);
    assert.equal(out.stake_threshold_units, 1000);
  });

  test("get_subnet_validator_economics degrades when the economics artifact is cold", async () => {
    // The reader must survive an artifact that is absent or carries no subnets
    // array — a cold R2 must read as "unknown", never as a zero-cost subnet.
    const db = {
      prepare() {
        return {
          bind: () => ({
            all: async () => ({ results: [] }),
            first: async () => null,
          }),
        };
      },
    };
    const res = await callTool(
      "get_subnet_validator_economics",
      { netuid: 64 },
      {
        deps: makeDeps({}, {}),
        env: { METAGRAPH_HEALTH_DB: db } as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 64);
    assert.equal(out.permit_floor_units, null);
    assert.equal(out.max_validators, null);
    // Unknown, NOT closed: conflating them would tell an operator a subnet pays
    // nothing when we simply did not look.
    assert.equal(out.emission_gate_open, null);
    assert.equal(typeof out.degraded_reason, "string");
  });

  test("get_subnet_stake_quote quotes a stake against the live pool reserves", async () => {
    const res = await callTool(
      "get_subnet_stake_quote",
      { netuid: 64, amount: 1000, direction: "stake" },
      {
        deps: makeDeps({ "/metagraph/economics.json": STAKE_QUOTE_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.schema_version, 1);
    assert.equal(out.netuid, 64);
    assert.equal(out.direction, "stake");
    assert.equal(out.expected_out_unit, "alpha");
    assert.equal(out.is_root, false);
    assert.ok(out.expected_out > 0);
    assert.ok(out.price_impact_pct > 0);
    assert.equal(out.tao_in_pool_tao, STAKE_QUOTE_POOL_ROW.tao_in_pool_tao);
  });

  test("get_subnet_stake_quote quotes an unstake against the live pool reserves", async () => {
    const res = await callTool(
      "get_subnet_stake_quote",
      { netuid: 64, amount: 500, direction: "unstake" },
      {
        deps: makeDeps({ "/metagraph/economics.json": STAKE_QUOTE_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.direction, "unstake");
    assert.equal(out.expected_out_unit, "tao");
    assert.ok(out.expected_out > 0);
  });

  test("get_subnet_stake_quote defaults direction to stake when omitted", async () => {
    const res = await callTool(
      "get_subnet_stake_quote",
      { netuid: 64, amount: 10 },
      {
        deps: makeDeps({ "/metagraph/economics.json": STAKE_QUOTE_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    assert.equal(res.body.result.structuredContent.direction, "stake");
  });

  test("get_subnet_stake_quote returns a 1:1 zero-impact quote for root (netuid 0)", async () => {
    const res = await callTool(
      "get_subnet_stake_quote",
      { netuid: 0, amount: 42, direction: "stake" },
      {
        deps: makeDeps({ "/metagraph/economics.json": STAKE_QUOTE_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.is_root, true);
    assert.equal(out.expected_out, 42);
    assert.equal(out.price_impact_pct, 0);
    assert.equal(out.tao_in_pool_tao, null);
  });

  test("get_subnet_stake_quote rejects a non-positive amount as invalid_amount", async () => {
    const res = await callTool(
      "get_subnet_stake_quote",
      { netuid: 64, amount: -5, direction: "stake" },
      {
        deps: makeDeps({ "/metagraph/economics.json": STAKE_QUOTE_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_amount/);
  });

  test("get_subnet_stake_quote rejects an unknown direction as invalid_direction", async () => {
    const res = await callTool(
      "get_subnet_stake_quote",
      { netuid: 64, amount: 10, direction: "swap" },
      {
        deps: makeDeps({ "/metagraph/economics.json": STAKE_QUOTE_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_direction/);
  });

  test("get_subnet_stake_quote surfaces insufficient_liquidity when the subnet has no pool row", async () => {
    const res = await callTool(
      "get_subnet_stake_quote",
      { netuid: 999, amount: 10, direction: "stake" },
      {
        deps: makeDeps({ "/metagraph/economics.json": STAKE_QUOTE_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /insufficient_liquidity/);
  });

  const PREVIEW_STAKE_QUOTE = {
    tao_amount: "999496453",
    alpha_amount: "17634067768",
    tao_fee: "503547",
    alpha_fee: "0",
    tao_slippage: "0",
    alpha_slippage: "8978747",
  };

  function stakePreview(
    args: { netuid: number; amount: number; direction?: "stake" | "unstake" },
    quote: typeof PREVIEW_STAKE_QUOTE | null,
    spotPrice = "56679553",
  ) {
    const direction =
      args.direction === "unstake" ? "alpha_for_tao" : "tao_for_alpha";
    const key = `runtime-api:swap-quote:${args.netuid}:${direction}:${Math.round(args.amount * 1e9)}`;
    return callTool("get_stake_action_preview", args, {
      env: {
        METAGRAPH_CONTROL: {
          async get(requested: string) {
            if (requested !== key) return null;
            return {
              block_number: quote ? 9715974 : null,
              spot_price: quote ? spotPrice : null,
              quote,
            };
          },
        },
      },
    });
  }

  test("get_stake_action_preview returns a finalized stake and included pool fee", async () => {
    const res = await stakePreview(
      { netuid: 64, amount: 1 },
      PREVIEW_STAKE_QUOTE,
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 64);
    assert.equal(out.direction, "stake");
    assert.deepEqual(out.estimated_out, {
      amount: 17.634067768,
      unit: "alpha",
    });
    assert.equal(out.estimated_out_atomic, "17634067768");
    assert.equal(out.pool_fee_atomic, "503547");
    assert.equal(out.block_number, 9715974);
    assert.ok(out.price_impact_pct > 0 && out.price_impact_pct < 1);
    assert.deepEqual(out.warnings, []);
    assert.equal(out.ok, true);
    assert.match(out.summary, /Staking 1 TAO on subnet 64/);
    assert.match(out.summary, /Finalized block 9715974/);
    assert.match(out.disclaimer, /does not execute/i);
    const { disclaimer: _disclaimer, ...scanned } = out;
    assert.doesNotMatch(
      JSON.stringify(scanned),
      /extrinsic|unsigned|signature|signraw|call_?data|0x|mortality|nonce/i,
    );
  });

  test("get_stake_action_preview uses raw alpha in and rao out for unstaking", async () => {
    const res = await stakePreview(
      { netuid: 64, amount: 1, direction: "unstake" },
      {
        tao_amount: "56650995",
        alpha_amount: "999496453",
        tao_fee: "0",
        alpha_fee: "503547",
        tao_slippage: "28558",
        alpha_slippage: "0",
      },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.estimated_out, { amount: 0.056650995, unit: "tao" });
    assert.equal(out.estimated_out_atomic, "56650995");
    assert.equal(out.pool_fee_atomic, "503547");
    assert.match(out.summary, /Unstaking 1 alpha on subnet 64/);
  });

  test("get_stake_action_preview keeps the fee-free root swap at parity", async () => {
    const res = await stakePreview(
      { netuid: 0, amount: 1 },
      {
        tao_amount: "1000000000",
        alpha_amount: "1000000000",
        tao_fee: "0",
        alpha_fee: "0",
        tao_slippage: "0",
        alpha_slippage: "0",
      },
      "1000000000",
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.price_impact_pct, 0);
    assert.equal(out.pool_fee_atomic, "0");
    assert.deepEqual(out.warnings, []);
    assert.equal(out.ok, true);
    assert.match(out.summary, /1:1 price with no price impact/);
  });

  test("get_stake_action_preview keeps the soft warning and high-impact thresholds", async () => {
    for (const [output, ok, warning] of [
      ["970000000", true, /non-trivial/],
      ["900000000", false, /high-impact threshold/],
    ] as const) {
      const res = await stakePreview(
        { netuid: 64, amount: 1 },
        {
          ...PREVIEW_STAKE_QUOTE,
          alpha_amount: output,
        },
        "1000000000",
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.ok, ok);
      assert.equal(out.warnings.length, 1);
      assert.match(out.warnings[0], warning);
    }
  });

  test("get_stake_action_preview rejects unavailable and partial simulations", async () => {
    const args = { netuid: 64, amount: 1 };
    for (const [quote, reason] of [
      [null, /tier_unavailable/],
      [
        { ...PREVIEW_STAKE_QUOTE, tao_amount: "999496452" },
        /insufficient_liquidity/,
      ],
      [{ ...PREVIEW_STAKE_QUOTE, alpha_amount: "0" }, /insufficient_liquidity/],
    ] as const) {
      const res = await stakePreview(args, quote);
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, reason);
    }
    const noSpot = await stakePreview(args, PREVIEW_STAKE_QUOTE, "0");
    assert.equal(noSpot.body.result.isError, true);
    assert.match(noSpot.body.result.content[0].text, /insufficient_liquidity/);
  });

  test("get_stake_action_preview validates atomic precision before the runtime read", async () => {
    for (const amount of [0.0000000001, 1.0000000001, 18446744074]) {
      const res = await callTool("get_stake_action_preview", {
        netuid: 64,
        amount,
      });
      assert.equal(res.body.result.isError, true);
      assert.match(
        res.body.result.content[0].text,
        /at most nine decimal places/,
      );
    }
  });

  test("get_economics serves the live KV economics tier with REST list-query filters", async () => {
    const blob = {
      ...ECON_BLOB,
      subnets: [
        ECON_ROW,
        {
          ...ECON_ROW,
          netuid: 9,
          name: "Beta",
          slug: "beta",
          registration_allowed: false,
          emission_share: 0,
        },
      ],
      summary: {
        ...ECON_BLOB.summary,
        subnet_count: 2,
        with_economics_count: 2,
      },
    };
    const res = await callTool(
      "get_economics",
      { registration_allowed: "true", sort: "emission_share", order: "desc" },
      {
        deps: makeDeps({}, { "economics:current": blob }),
        env: { METAGRAPH_CONTRACT_VERSION: "test-contract" },
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "live-kv");
    assert.equal(out.subnets.length, 1);
    assert.equal(out.subnets[0].netuid, 7);
    assert.equal(out.total, 1);
  });

  test("get_economics falls back to R2 and pages with limit/cursor", async () => {
    const blob = {
      ...ECON_BLOB,
      subnets: [
        ECON_ROW,
        { ...ECON_ROW, netuid: 8, emission_share: 0.5 },
        { ...ECON_ROW, netuid: 9, emission_share: 0.1 },
      ],
    };
    const res = await callTool(
      "get_economics",
      { limit: 2, cursor: 1, sort: "netuid", order: "asc" },
      { deps: makeDeps({ "/metagraph/economics.json": blob }, {}), env: {} },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "r2-fallback");
    assert.equal(out.total, 3);
    assert.equal(out.returned, 2);
    assert.equal(out.cursor, 1);
    assert.equal(out.next_cursor, null);
    assert.deepEqual(
      out.subnets.map((row: Row) => row.netuid),
      [8, 9],
    );
  });

  test("get_economics rejects an invalid sort field", async () => {
    const res = await callTool(
      "get_economics",
      { sort: "not_a_field" },
      {
        deps: makeDeps({ "/metagraph/economics.json": ECON_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("get_economics rejects invalid netuid and cursor before loading data", async () => {
    const deps = makeDeps({ "/metagraph/economics.json": ECON_BLOB }, {});
    for (const [args, pattern] of [
      [{ netuid: -1 }, /netuid must be a non-negative integer/],
      [{ cursor: -1 }, /cursor must be a non-negative integer/],
    ] as [Row, RegExp][]) {
      const res = await callTool("get_economics", args, {
        deps,
        env: {} as unknown as Env,
      });
      assert.equal(res.body.result.isError, true, JSON.stringify(args));
      assert.match(res.body.result.content[0].text, pattern);
    }
  });

  test("get_economics supports q search, fields projection, and netuid filter", async () => {
    const blob = {
      ...ECON_BLOB,
      network: "finney",
      subnets: [
        ECON_ROW,
        { ...ECON_ROW, netuid: 8, name: "Other", slug: "other" },
      ],
    };
    const res = await callTool(
      "get_economics",
      { q: "allways", fields: "netuid,name,emission_share" },
      { deps: makeDeps({ "/metagraph/economics.json": blob }, {}), env: {} },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.network, "finney");
    assert.equal(out.subnets.length, 1);
    assert.deepEqual(Object.keys(out.subnets[0]).sort(), [
      "emission_share",
      "name",
      "netuid",
    ]);

    const byNetuid = await callTool(
      "get_economics",
      { netuid: 8 },
      { deps: makeDeps({ "/metagraph/economics.json": blob }, {}), env: {} },
    );
    assert.equal(byNetuid.body.result.structuredContent.subnets[0].netuid, 8);
  });

  test("get_economics rejects unsupported fields projection", async () => {
    const res = await callTool(
      "get_economics",
      { fields: "netuid,not_a_field" },
      {
        deps: makeDeps({ "/metagraph/economics.json": ECON_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /fields includes unsupported/,
    );
  });

  test("get_economics returns next_cursor when more pages remain", async () => {
    const blob = {
      ...ECON_BLOB,
      subnets: [
        ECON_ROW,
        { ...ECON_ROW, netuid: 8 },
        { ...ECON_ROW, netuid: 9 },
      ],
    };
    const res = await callTool(
      "get_economics",
      { limit: 1, sort: "netuid", order: "asc" },
      { deps: makeDeps({ "/metagraph/economics.json": blob }, {}), env: {} },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.next_cursor, 1);
    assert.equal(out.subnets[0].netuid, 7);
  });

  test("get_economics defaults pagination when limit and cursor are omitted", async () => {
    const res = await callTool(
      "get_economics",
      {},
      {
        deps: makeDeps({ "/metagraph/economics.json": ECON_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "r2-fallback");
    assert.equal(out.subnets.length, 1);
    assert.equal(out.total, 1);
    assert.equal(out.returned, 1);
    assert.equal(out.cursor, 0);
    assert.equal(out.next_cursor, null);
    assert.equal(out.captured_at, FRESH_RUN);
  });

  test("get_economics handler rethrows unexpected loader failures", async () => {
    const tool = MCP_TOOLS.find((t) => t.name === "get_economics");
    await assert.rejects(
      () =>
        tool!.handler(
          {},
          {
            env: {} as unknown as Env,
            readHealthKv: async () => null,
            readArtifact: async () => {
              throw new Error("kaboom");
            },
          },
        ),
      /kaboom/,
    );
  });

  test("get_economics payload validates against its declared outputSchema", async () => {
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(outputSchemaFor("get_economics"));
    const res = await callTool(
      "get_economics",
      { sort: "netuid", order: "asc" },
      {
        deps: makeDeps({ "/metagraph/economics.json": ECON_BLOB }, {}),
        env: {} as unknown as Env,
      },
    );
    assertValid(validate, res.body.result.structuredContent);
  });

  test("get_economics surfaces not_found when neither tier has data", async () => {
    const res = await callTool(
      "get_economics",
      {},
      { deps: makeDeps({}, {}), env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /not_found/);
  });

  const PROFILES_BLOB = {
    captured_at: "2026-06-20T00:00:00Z",
    profiles: [
      {
        netuid: 7,
        slug: "allways",
        name: "Allways",
        completeness_score: 82,
        // Real enum members, recaptured from production 2026-08-07 when
        // list_profiles.profiles[] became SubnetProfileSchema.partial()
        // (#9797). The stub used "verified"/"complete", neither of which is a
        // declared value -- invisible while the site published a bare object.
        curation_level: "maintainer-reviewed",
        review_state: "maintainer-reviewed",
        confidence: "high",
        profile_level: "operational",
      },
      {
        netuid: 1,
        slug: "alpha",
        name: "Alpha",
        completeness_score: 60,
        confidence: "medium",
      },
    ],
  };

  test("list_profiles serves profiles.json with REST list-query filters", async () => {
    const res = await callTool(
      "list_profiles",
      { netuid: 7, sort: "completeness_score", order: "desc" },
      {
        deps: makeDeps({ "/metagraph/profiles.json": PROFILES_BLOB }),
        env: {} as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.profiles.length, 1);
    assert.equal(out.profiles[0].netuid, 7);
    assert.equal(out.total, 1);
  });

  test("list_profiles rejects an invalid sort field", async () => {
    const res = await callTool(
      "list_profiles",
      { sort: "not_a_field" },
      {
        deps: makeDeps({ "/metagraph/profiles.json": PROFILES_BLOB }),
        env: {} as unknown as Env,
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("list_profiles surfaces not_found when profiles.json is absent", async () => {
    const res = await callTool(
      "list_profiles",
      {},
      { deps: makeDeps({}, {}), env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /not_found/);
  });

  test("list_profiles handler rethrows unexpected loader failures", async () => {
    const tool = MCP_TOOLS.find((t) => t.name === "list_profiles");
    await assert.rejects(
      () =>
        tool!.handler(
          {},
          {
            env: {} as unknown as Env,
            readArtifact: async () => {
              throw new Error("kaboom");
            },
          },
        ),
      /kaboom/,
    );
  });

  test("get_subnet_profile returns the per-netuid profile artifact", async () => {
    const detail = {
      subnet: { netuid: 7, slug: "allways" },
      profile: { completeness_score: 82 },
    };
    const res = await callTool(
      "get_subnet_profile",
      { netuid: 7 },
      {
        deps: makeDeps({ "/metagraph/profiles/7.json": detail }),
        env: {} as unknown as Env,
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet.netuid, 7);
    assert.equal(out.profile.completeness_score, 82);
  });

  test("get_subnet_profile surfaces not_found for a missing netuid", async () => {
    // In-range but absent -- see the get_subnet_gaps note above.
    const res = await callTool(
      "get_subnet_profile",
      { netuid: 65535 },
      { deps: makeDeps({}, {}), env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /not_found/);
  });

  test("get_subnet_profile handler rethrows unexpected loader failures", async () => {
    const tool = MCP_TOOLS.find((t) => t.name === "get_subnet_profile");
    await assert.rejects(
      () =>
        tool!.handler(
          { netuid: 7 },
          {
            env: {} as unknown as Env,
            readArtifact: async () => {
              throw new Error("kaboom");
            },
          },
        ),
      /kaboom/,
    );
  });

  test("get_subnet_profile maps profilesMcp loader errors to tool errors", async () => {
    const tool = MCP_TOOLS.find((t) => t.name === "get_subnet_profile");
    const err = profilesMcp.profilesMcpError("not_found", "Profile gone.");
    const spy = vi
      .spyOn(profilesMcp, "loadSubnetProfile")
      .mockRejectedValue(err);
    try {
      await assert.rejects(
        () => tool!.handler({ netuid: 7 }, { env: {} as unknown as Env }),
        (thrown: Row) => {
          assert.equal(thrown.toolError, true);
          assert.equal(thrown.code, "not_found");
          assert.match(thrown.message, /Profile gone/);
          return true;
        },
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("list_profiles maps profilesMcp loader errors to tool errors", async () => {
    const tool = MCP_TOOLS.find((t) => t.name === "list_profiles");
    const err = profilesMcp.profilesMcpError("invalid_params", "bad filter");
    const spy = vi
      .spyOn(profilesMcp, "loadProfilesList")
      .mockRejectedValue(err);
    try {
      await assert.rejects(
        () => tool!.handler({}, { env: {} as unknown as Env }),
        (thrown: Row) => {
          assert.equal(thrown.toolError, true);
          assert.equal(thrown.code, "invalid_params");
          assert.match(thrown.message, /bad filter/);
          return true;
        },
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("list_profiles payload validates against its declared outputSchema", async () => {
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(outputSchemaFor("list_profiles"));
    const res = await callTool(
      "list_profiles",
      { sort: "netuid", order: "asc" },
      {
        deps: makeDeps({ "/metagraph/profiles.json": PROFILES_BLOB }),
        env: {} as unknown as Env,
      },
    );
    assertValid(validate, res.body.result.structuredContent);
  });

  test("get_subnet_profile payload validates against its declared outputSchema", async () => {
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(outputSchemaFor("get_subnet_profile"));
    // A COMPLETE profile artifact, not a four-key stub. The stub validated only
    // because the hand-written schema this tool used to publish required almost
    // nothing; deriving from SubnetProfileArtifactSchema (#9796) requires the
    // real shape -- 35 fields on `profile`, 44 on `subnet` -- which is the whole
    // point, because that shape is what an agent is now told to expect.
    //
    // Generated from the schema rather than hand-guessed, so it cannot quietly
    // drift from what the contract requires: minimal valid value per required
    // field, with the netuid/slug/completeness_score set to what this test reads.
    const detail = {
      generated_at: "2026-08-07T00:00:00.000Z",
      schema_version: 1,
      profile: {
        netuid: 7,
        slug: "allways",
        name: "name",
        native_identity: null,
        subnet_type: "root",
        status: "active",
        project_name: "project_name",
        team: null,
        categories: [],
        derived_categories: [],
        primary_links: {
          website_url: null,
          docs_url: null,
          source_repo: null,
          dashboard_url: null,
        },
        primary_app_surface: null,
        supported_interface_kinds: [],
        operational_interface_kinds: [],
        surface_count: 0,
        endpoint_count: 0,
        monitored_endpoint_count: 0,
        candidate_count: 0,
        identity_evidence: {
          candidate_identity_count: 0,
          curated_identity_count: 0,
          curated_identity_kinds: [],
          live_candidate_identity_kinds: [],
          native_contact_present: false,
          native_description_present: false,
          native_identity_count: 0,
          native_identity_kinds: [],
          needs_promotion_kinds: [],
          stale_candidate_identity_kinds: [],
          unverified_candidate_identity_kinds: [],
        },
        completeness: {
          score: 0,
          profile_level: "directory-only",
          identity_level: "none",
          identity_surface_count: 0,
          confidence: "low",
          missing_identity: [],
          missing_required: [],
          missing_operational: [],
          missing_critical_count: 0,
          gap_reasons: [],
        },
        provenance: {
          identity_source: "identity_source",
          interface_source_count: 0,
          review_state: "unreviewed",
          curation_level: "native",
          reviewed_at: null,
          source_urls: [],
        },
        curation_level: "native",
        review_state: "unreviewed",
        confidence: "low",
        profile_level: "directory-only",
        identity_level: "none",
        identity_surface_count: 0,
        completeness_score: 82,
        missing_identity: [],
        missing_required: [],
        missing_operational: [],
        missing_critical_count: 0,
        gap_reasons: [],
        suggested_submission_kinds: [],
      },
      subnet: {
        coverage_level: "native-only",
        curation: {
          level: "native",
          review_state: "unreviewed",
        },
        curation_level: "native",
        gaps: {
          gap_notes: [],
          missing_kinds: [],
          supported_kinds: [],
        },
        links: [],
        name: "name",
        netuid: 7,
        provenance: {},
        slug: "allways",
        status: "active",
        subnet_type: "root",
        surface_count: 0,
      },
      surfaces: [],
      endpoints: [],
      candidate_surfaces: [],
      gaps: {
        gap_notes: [],
        missing_kinds: [],
        supported_kinds: [],
      },
    };
    const res = await callTool(
      "get_subnet_profile",
      { netuid: 7 },
      {
        deps: makeDeps({ "/metagraph/profiles/7.json": detail }),
        env: {} as unknown as Env,
      },
    );
    assertValid(validate, res.body.result.structuredContent);
  });

  const liveAnalyticsDeps = makeDeps({
    "/metagraph/profiles.json": {
      profiles: [
        {
          netuid: 1,
          slug: "alpha",
          name: "Alpha",
          completeness_score: 80,
          surface_count: 5,
          operational_interface_count: 2,
        },
        {
          netuid: 7,
          slug: "gamma",
          name: "Gamma",
          completeness_score: 70,
          surface_count: 4,
          operational_interface_count: 1,
        },
      ],
    },
    "/metagraph/economics.json": {
      generated_at: "2026-06-20T00:00:00Z",
      subnets: [
        { netuid: 1, open_slots: 2, emission_share: 0.1 },
        { netuid: 7, open_slots: 1, emission_share: 0.05 },
      ],
    },
  });

  test("get_subnet_metagraph returns a schema-stable empty metagraph without DATA_API", async () => {
    const res = await callTool("get_subnet_metagraph", { netuid: 7 }, {});
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.neuron_count, 0);
    assert.equal(out.block_number, null);
    assert.equal(out.captured_at, null);
    assert.deepEqual(out.neurons, []);
    assert.equal(out.degraded, undefined);
  });

  test("get_subnet_metagraph rejects a non-boolean validator_permit", async () => {
    const res = await callTool(
      "get_subnet_metagraph",
      { netuid: 7, validator_permit: "yes" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /boolean/);
  });

  // #9120: a data-tier miss is invisible on this surface unless the dispatcher
  // says so. MCP results carry no headers, so #9114's x-metagraph-degraded
  // cannot reach an agent, and MCP handlers bypass withEdgeCache where that
  // label is applied -- they call tryDataApiTier directly, at 126 sites.
  //
  // Both directions. An unmarked degraded result is the bug. A marked healthy
  // result is a false alarm that teaches agents to ignore the field, which is
  // the same bug one step later.
  describe("degraded-tier marker (#9120)", () => {
    // A bound service that fails advances the fallback generation.
    const degradedEnv = {
      DATA_API: { fetch: async () => new Response(null, { status: 503 }) },
    };

    test("a tier miss is marked, whichever tool it happened in", async () => {
      // One tool from each of the three forwarded route families.
      const unmarked: string[] = [];
      for (const [name, args] of [
        ["get_subnet_metagraph", { netuid: 7 }],
        ["get_subnet_hyperparams", { netuid: 7 }],
        [
          "get_account_identity",
          { ss58: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY" },
        ],
      ] as [string, Row][]) {
        const res = await callTool(name, args, { env: degradedEnv });
        const out = res.body.result.structuredContent as Row;
        if (out?.degraded?.reason !== "tier_unavailable") unmarked.push(name);
      }
      assert.deepEqual(
        unmarked,
        [],
        `these returned an empty payload from a tier miss without saying so: ${unmarked.join(", ")}`,
      );
    });

    test("a non-object payload is passed through untouched", () => {
      // A tool returning an array or a scalar has nowhere to put the marker
      // without changing its published shape. None of the tier-backed tools do
      // today, so this guard is unreachable through dispatch -- exercised
      // directly rather than left uncovered, since a `v8 ignore` here would
      // hide a real branch (the codecov/patch gate counts it either way).
      const stale = currentDataApiTierFallbackGeneration() - 1;
      for (const payload of [[1, 2], "text", 42, null]) {
        assert.deepEqual(
          markMcpTierDegraded(payload, stale),
          payload,
          `${JSON.stringify(payload)} must pass through unchanged`,
        );
      }
      // ...while a plain object at the same stale generation IS marked, so the
      // case above is a shape guard and not the marker being broken.
      assert.deepEqual(markMcpTierDegraded({ a: 1 }, stale), {
        a: 1,
        degraded: { reason: "tier_unavailable" },
      });
    });

    test("a handler's OWN degraded label survives the chokepoint (#9273)", () => {
      // get_account_positions can say the position ledger predates a stake
      // event this coldkey has on chain -- a specific reason the generic
      // `tier_unavailable` would erase, making MCP the one surface unable to
      // report WHY a zero is untrustworthy. Both answers are degraded either
      // way, so keeping the specific one never loses the signal.
      const stale = currentDataApiTierFallbackGeneration() - 1;
      const specific = {
        position_count: 0,
        degraded: {
          reason: "snapshot_predates_stake_activity",
          snapshot_captured_at: "2026-08-02T01:38:22.670Z",
          latest_stake_event_at: "2026-08-02T08:46:24.000Z",
        },
      };
      assert.deepEqual(markMcpTierDegraded(specific, stale), specific);
    });

    test("concurrent tools in one batch cannot share a degraded marker", async () => {
      const tool = MCP_TOOLS.find(
        (tool) => tool.name === "get_subnet_metagraph",
      );
      assert.ok(tool);
      let release!: () => void;
      const failedRead = new Promise<void>((resolve) => {
        release = resolve;
      });
      const handler = vi
        .spyOn(tool, "handler")
        .mockImplementation(async (args) => {
          if (args.netuid === 7) await failedRead;
          else {
            await tryDataApiTier(
              degradedEnv as unknown as Env,
              new Request("https://api.metagraph.sh/api/v1/subnets/8/neurons"),
              "METAGRAPH_NEURONS_SOURCE",
            );
            release();
          }
          return {
            schema_version: 1,
            netuid: args.netuid,
            neuron_count: 1,
            neurons: [{ uid: 0, hotkey: "5Hot", coldkey: "5Cold" }],
          };
        });
      try {
        const response = await rpc(
          [7, 8].map((netuid) => ({
            jsonrpc: "2.0",
            id: netuid,
            method: "tools/call",
            params: { name: "get_subnet_metagraph", arguments: { netuid } },
          })),
        );
        const results = response.body as unknown as Row[];
        const healthy = results.find((r) => r.id === 7)!.result;
        const failed = results.find((r) => r.id === 8)!.result;
        assert.equal(healthy.isError, false);
        assert.equal(healthy.structuredContent.neuron_count, 1);
        assert.equal(healthy.structuredContent.degraded, undefined);
        assert.equal(failed.isError, false);
        assert.equal(
          failed.structuredContent.degraded.reason,
          "tier_unavailable",
        );
      } finally {
        handler.mockRestore();
        release();
      }
    });

    test("the SAME tool with a healthy tier is NOT marked", async () => {
      // The same call, with a working DATA_API. Deliberately the same tool
      // rather than some unrelated one: it isolates the tier outcome as the
      // only difference, and it cannot go vacuous.
      //
      // The first draft of this asserted on get_contracts, which returns
      // isError:true without a built artifact tree -- an error result never
      // reaches the marker at all, so the test passed no matter what the
      // marker did. The mutation that marks unconditionally caught it.
      const res = await callTool(
        "get_subnet_metagraph",
        { netuid: 7 },
        {
          env: {
            DATA_API: {
              fetch: async () =>
                Response.json({
                  schema_version: 1,
                  netuid: 7,
                  neuron_count: 1,
                  neurons: [{ uid: 0, hotkey: "5Hot", coldkey: "5Cold" }],
                }),
            },
          },
        },
      );
      const out = res.body.result.structuredContent as Row;
      assert.equal(res.body.result.isError, false);
      assert.equal(out.neuron_count, 1, "the tier body must be what is served");
      assert.equal(
        out.degraded,
        undefined,
        "a measured result must not claim to be degraded",
      );
    });
  });

  // #9082. The `fields` enum these three tools publish is decorative at
  // dispatch on its own (#8942), so every one of these cases is the runtime
  // guard doing the work the schema only advertises -- which is also what
  // tests/mcp-schema-enforcement.test.ts holds every published enum to.
  describe("fields= projection (#9082)", () => {
    function neuronsEnv(payload: Row) {
      return {
        METAGRAPH_NEURONS_SOURCE: "data-api",
        DATA_API: { fetch: async () => Response.json(payload) },
      };
    }
    const NEURON = {
      uid: 3,
      hotkey: "5Hot",
      coldkey: "5Cold",
      active: true,
      validator_permit: true,
      trust: 0.5,
      stake_tao: 12.5,
    };

    test("get_subnet_metagraph narrows each neuron to the named fields", async () => {
      const res = await callTool(
        "get_subnet_metagraph",
        { netuid: 7, fields: ["uid", "hotkey"] },
        {
          env: neuronsEnv({
            schema_version: 1,
            netuid: 7,
            neuron_count: 1,
            neurons: [NEURON],
          }),
        },
      );
      const out = res.body.result.structuredContent;
      assert.deepEqual(out.neurons, [{ uid: 3, hotkey: "5Hot" }]);
      // The envelope survives -- only the rows narrow.
      assert.equal(out.neuron_count, 1);
    });

    test("get_neuron narrows the single row", async () => {
      const res = await callTool(
        "get_neuron",
        { netuid: 7, uid: 3, fields: ["hotkey"] },
        {
          env: neuronsEnv({
            schema_version: 1,
            netuid: 7,
            neuron: NEURON,
          }),
        },
      );
      assert.deepEqual(res.body.result.structuredContent.neuron, {
        hotkey: "5Hot",
      });
    });

    test("list_subnet_validators projects AFTER min_stake_tao filters", async () => {
      // stake_tao is not among the requested fields, and the floor must still
      // apply to it -- a filter that depended on what the caller asked to see
      // would be a different query for every projection.
      const res = await callTool(
        "list_subnet_validators",
        { netuid: 7, min_stake_tao: 10, fields: ["hotkey"] },
        {
          env: neuronsEnv({
            schema_version: 1,
            netuid: 7,
            validator_count: 2,
            validators: [NEURON, { ...NEURON, hotkey: "5Small", stake_tao: 1 }],
          }),
        },
      );
      const out = res.body.result.structuredContent;
      assert.deepEqual(out.validators, [{ hotkey: "5Hot" }]);
      assert.equal(out.validator_count, 1);
    });

    test("list_subnet_validators projects on the unfiltered path too", async () => {
      const res = await callTool(
        "list_subnet_validators",
        { netuid: 7, fields: ["hotkey"] },
        {
          env: neuronsEnv({
            schema_version: 1,
            netuid: 7,
            validator_count: 1,
            validators: [NEURON],
          }),
        },
      );
      assert.deepEqual(res.body.result.structuredContent.validators, [
        { hotkey: "5Hot" },
      ]);
    });

    test("an unsupported field name is rejected, listing the valid ones", async () => {
      const res = await callTool(
        "get_subnet_metagraph",
        { netuid: 7, fields: ["uid", "stake"] },
        {},
      );
      assert.equal(res.body.result.isError, true);
      assert.match(
        res.body.result.content[0].text,
        /unsupported field: stake\. Valid fields: .*stake_tao/,
      );
    });

    test("several unsupported names pluralize and list every one", async () => {
      const res = await callTool(
        "get_subnet_metagraph",
        { netuid: 7, fields: ["stake", 42] },
        {},
      );
      assert.equal(res.body.result.isError, true);
      assert.match(
        res.body.result.content[0].text,
        /unsupported fields: stake, 42\./,
      );
    });

    test("a non-array or empty fields argument is rejected", async () => {
      for (const fields of ["uid", [], 7]) {
        const res = await callTool(
          "get_subnet_metagraph",
          { netuid: 7, fields },
          {},
        );
        assert.equal(res.body.result.isError, true, JSON.stringify(fields));
        assert.match(
          res.body.result.content[0].text,
          /non-empty array of field names/,
        );
      }
    });

    test("omitting fields returns every column, unprojected", async () => {
      const res = await callTool(
        "get_subnet_metagraph",
        { netuid: 7 },
        {
          env: neuronsEnv({
            schema_version: 1,
            netuid: 7,
            neuron_count: 1,
            neurons: [NEURON],
          }),
        },
      );
      assert.deepEqual(res.body.result.structuredContent.neurons, [NEURON]);
    });

    test("duplicates collapse rather than repeating a column", async () => {
      const res = await callTool(
        "get_subnet_metagraph",
        { netuid: 7, fields: ["uid", "uid"] },
        {
          env: neuronsEnv({
            schema_version: 1,
            netuid: 7,
            neuron_count: 1,
            neurons: [NEURON],
          }),
        },
      );
      assert.deepEqual(res.body.result.structuredContent.neurons, [{ uid: 3 }]);
    });
  });

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so list_subnet_validators always ranks over the schema-stable
  // empty base list (buildSubnetValidators([], netuid)) -- a store mock, if
  // bound, is never queried. Each test still exercises a distinct branch of
  // the handler's post-fetch limit/min_stake_tao filtering ternary.
  test("list_subnet_validators returns a schema-stable empty list (the neurons tier read is retired)", async () => {
    const res = await callTool("list_subnet_validators", { netuid: 7 }, {});
    const out = res.body.result.structuredContent;
    assert.equal(out.validator_count, 0);
    assert.deepEqual(out.validators, []);
  });

  test("list_subnet_validators limit is a no-op on an empty base list", async () => {
    const res = await callTool(
      "list_subnet_validators",
      { netuid: 7, limit: 2 },
      {},
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.validator_count, 0);
    assert.deepEqual(out.validators, []);
  });

  test("list_subnet_validators min_stake_tao is a no-op on an empty base list", async () => {
    const res = await callTool(
      "list_subnet_validators",
      { netuid: 7, min_stake_tao: 50 },
      {},
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.validator_count, 0);
    assert.deepEqual(out.validators, []);
  });

  test("list_subnet_validators combines min_stake_tao and limit on an empty base list", async () => {
    const res = await callTool(
      "list_subnet_validators",
      { netuid: 7, min_stake_tao: 6, limit: 1 },
      {},
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.validator_count, 0);
    assert.deepEqual(out.validators, []);
  });

  test("list_subnet_validators rejects limit=0 and a negative min_stake_tao", async () => {
    const zeroLimit = await callTool(
      "list_subnet_validators",
      { netuid: 7, limit: 0 },
      {},
    );
    assert.equal(zeroLimit.body.result.isError, true);
    assert.match(zeroLimit.body.result.content[0].text, /invalid_params/);

    const negStake = await callTool(
      "list_subnet_validators",
      { netuid: 7, min_stake_tao: -1 },
      {},
    );
    assert.equal(negStake.body.result.isError, true);
    assert.match(negStake.body.result.content[0].text, /invalid_params/);
  });

  test("list_global_validators returns schema-stable empty list on a cold store", async () => {
    const res = await callTool("list_global_validators", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.sort, "subnet_count");
    assert.equal(out.limit, 20);
    assert.equal(out.validator_count, 0);
    assert.deepEqual(out.validators, []);
    assert.equal(out.captured_at, null);
  });

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so list_global_validators always ranks over the schema-stable
  // empty base list (buildGlobalValidators([], {sort, limit})) -- a store mock,
  // if bound, is never queried. Row-shaping/sorting across a real leaderboard
  // is still covered directly against the pure builder in
  // tests/metagraph-neurons.test.ts; this only proves each REST-supported
  // sort key is still accepted and echoed back with an empty leaderboard.
  test("list_global_validators accepts each REST-supported sort key with an empty leaderboard", async () => {
    for (const sort of [
      "subnet_count",
      "uid_count",
      "total_stake",
      "total_emission",
      "max_validator_trust",
      "avg_validator_trust",
      "stake_dominance",
    ]) {
      const res = await callTool("list_global_validators", { sort, limit: 1 });
      const out = res.body.result.structuredContent;
      assert.equal(out.sort, sort, `sort echo for ${sort}`);
      assert.equal(out.limit, 1);
      assert.equal(out.validator_count, 0);
      assert.deepEqual(out.validators, []);
    }
  });

  test("list_global_validators rejects an invalid sort", async () => {
    const res = await callTool("list_global_validators", { sort: "bogus" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /sort/i);
  });

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_neuron always returns the schema-stable neuron:null
  // detail (buildNeuronDetail(null, netuid)) regardless of uid -- a store mock,
  // if bound, is never queried.
  test("get_neuron returns a schema-stable neuron:null detail (the neurons tier read is retired)", async () => {
    const res = await callTool("get_neuron", { netuid: 7, uid: 0 }, {});
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.neuron, null);
    assert.equal(out.captured_at, null);
    assert.equal(out.block_number, null);
  });

  test("get_neuron requires a non-negative uid", async () => {
    const res = await callTool("get_neuron", { netuid: 7 }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /uid/);
  });

  // subnet_snapshots' D1 write path is retired (#4772) and the table is
  // dropped in production, so get_subnet_trajectory always resolves over the
  // schema-stable empty trajectory (loadSubnetTrajectory -> formatTrajectory
  // with rows: []) -- a store mock, if bound, is never queried. Real Postgres-tier
  // wiring (byte-identical marker round-trip) is covered by "MCP
  // subnet-snapshots-tier analytics tools — Postgres tier wiring" below.
  test("get_subnet_trajectory returns a schema-stable empty trajectory (subnet_snapshots D1 tier retired)", async () => {
    const res = await callTool("get_subnet_trajectory", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.point_count, 0);
    assert.deepEqual(out.points, []);
    assert.deepEqual(out.deltas, { "7d": null, "30d": null });
  });

  test("get_economics_trends defaults to 30d with an empty schema-stable rollup", async () => {
    const res = await callTool("get_economics_trends", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.day_count, 0);
    assert.equal(out.captured_from, null);
    assert.equal(out.window_truncated, true);
    assert.deepEqual(out.days, []);
  });

  test("get_economics_trends rejects an invalid window", async () => {
    const res = await callTool("get_economics_trends", { window: "99d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /is not a supported window/);
  });

  test("get_economics_trends returns schema-stable empty days on a cold store", async () => {
    const res = await callTool("get_economics_trends", { window: "7d" });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.day_count, 0);
    assert.deepEqual(out.days, []);
  });

  test("get_subnet_concentration returns schema-stable null blocks on a cold store", async () => {
    const res = await callTool("get_subnet_concentration", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.neuron_count, 0);
    assert.equal(out.stake, null);
    assert.equal(out.emission, null);
  });

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_concentration always returns the schema-stable
  // null-block card (buildConcentration([], netuid)) -- covered by "returns
  // schema-stable null blocks on a cold store" above; entity-collapsing row-shaping
  // is still covered directly against the pure builder in
  // tests/concentration.test.ts.

  test("get_chain_concentration returns schema-stable null blocks on a cold store", async () => {
    const res = await callTool("get_chain_concentration", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet_count, 0);
    assert.equal(out.neuron_count, 0);
    assert.equal(out.stake, null);
    assert.equal(out.emission, null);
  });

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_chain_concentration always returns the schema-stable
  // null-block card (buildChainConcentration([])) -- covered by "returns
  // schema-stable null blocks on a cold store" above; entity-collapsing row-shaping
  // is still covered directly against the pure builder in
  // tests/chain-concentration.test.ts.

  test("get_chain_concentration_subnets returns a schema-stable empty ranking on a cold store", async () => {
    const res = await callTool("get_chain_concentration_subnets", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.lens, "emission");
    assert.equal(out.sort, "nakamoto_coefficient");
    assert.equal(out.order, "desc");
  });

  test("get_chain_concentration_subnets echoes the caller's own query when cold", async () => {
    // "your stake ranking is empty" and "here is an empty emission ranking you
    // did not ask for" are different answers, and only one of them is true.
    const res = await callTool("get_chain_concentration_subnets", {
      lens: "entity_stake",
      sort: "holders",
      order: "asc",
      limit: 3,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.lens, "entity_stake");
    assert.equal(out.sort, "holders");
    assert.equal(out.order, "asc");
    assert.equal(out.limit, 3);
    assert.deepEqual(out.subnets, []);
  });

  test("get_chain_concentration_subnets rejects an out-of-enum argument", async () => {
    // The zod inputSchema is the gate, so this never reaches the handler.
    const res = await callTool("get_chain_concentration_subnets", {
      lens: "vibes",
    });
    assert.equal(res.body.result?.isError ?? Boolean(res.body.error), true);
  });

  test("get_chain_performance returns schema-stable null blocks on a cold store", async () => {
    const res = await callTool("get_chain_performance", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet_count, 0);
    assert.equal(out.neuron_count, 0);
    assert.equal(out.incentive, null);
    assert.equal(out.trust, null);
    assert.equal(out.validator_trust, null);
  });

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_chain_performance always returns the schema-stable
  // null-block card (buildChainPerformance([])) -- covered by "returns
  // schema-stable null blocks on a cold store" above; reward/score row-shaping is
  // still covered directly against the pure builder in
  // tests/chain-performance.test.ts.

  test("get_subnet_idle_stake returns a schema-stable zero scorecard on a cold store", async () => {
    const res = await callTool("get_subnet_idle_stake", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.neuron_count, 0);
    assert.equal(out.idle_neuron_count, 0);
    assert.equal(out.idle_stake_alpha, 0);
  });

  test("get_chain_idle_stake returns a schema-stable empty ranking on a cold store", async () => {
    const res = await callTool("get_chain_idle_stake", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet_count, 0);
    assert.equal(out.total_idle_stake_alpha, 0);
    assert.deepEqual(out.subnets, []);
  });

  test("get_chain_identity_history returns a schema-stable empty feed on a cold store", async () => {
    const res = await callTool("get_chain_identity_history", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.schema_version, 1);
    assert.equal(out.count, 0);
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.changes, []);
  });

  // #8832: out-of-range limit must hard-error before tryDataApiTier, not
  // degrade into a success-shaped empty feed.
  describe("get_chain_identity_history limit validation", () => {
    // Malformed rather than over-ambitious: 0, a negative, a fraction and a
    // string are still rejected. Only a value ABOVE the published ceiling
    // clamps (#10174) -- see the over-ceiling test below.
    for (const limit of [0, -1, 1.5, "abc"]) {
      test(`rejects limit=${JSON.stringify(limit)} as invalid_params`, async () => {
        let fetched = false;
        const env = {
          DATA_API: {
            fetch: async () => {
              fetched = true;
              return Response.json({
                schema_version: 1,
                count: 0,
                subnet_count: 0,
                changes: [],
              });
            },
          },
        };
        const res = await callTool(
          "get_chain_identity_history",
          { limit },
          { env },
        );
        assert.equal(res.body.result.isError, true);
        assert.equal(
          res.body.result.structuredContent.error.code,
          "invalid_params",
        );
        assert.match(
          res.body.result.content[0].text,
          /limit must be an integer between 1 and 200/,
        );
        assert.equal(fetched, false);
        assert.notDeepEqual(res.body.result.structuredContent, {
          count: 0,
          subnet_count: 0,
          changes: [],
        });
      });
    }

    // #10174: MCP CLAMPS an over-ceiling limit to the maximum this tool's own
    // inputSchema publishes, instead of rejecting it -- the caller gets an
    // answer, capped, rather than an error. That acceptance is the contract and
    // is what these assert.
    //
    // They used to prove the clamp by reading `limit` off the URL forwarded to
    // DATA_API under METAGRAPH_SUBNET_IDENTITY_SOURCE="postgres" (#10190). That
    // flag forwards nowhere and the request builder is gone, so the clamped VALUE
    // is not observable at this boundary until subnet_identity_history has a live
    // source again (#10710) -- at which point the forwarded-limit assertion
    // belongs on the composer, not on a tier stub.
    for (const limit of [201, 500]) {
      test(`accepts limit=${limit} by clamping, not by rejecting`, async () => {
        const res = await callTool("get_chain_identity_history", { limit });
        assert.equal(res.body.result.isError, false);
        // Contrast with the invalid_params cases above: 0/-1/1.5/"abc" are
        // rejected, an over-ceiling integer is not.
        assert.equal(res.body.result.structuredContent.count, 0);
      });
    }

    test("accepts absent limit (default path) without error", async () => {
      const res = await callTool("get_chain_identity_history", {});
      assert.equal(res.body.result.isError, false);
      assert.equal(res.body.result.structuredContent.count, 0);
    });

    test("accepts limit=1 and limit=200", async () => {
      // The `fetched` assertion went with the tier (#10190): there is no
      // DATA_API leg to observe being reached. Both ceiling edges are still
      // accepted, which is what the boundary owes.
      for (const limit of [1, 200]) {
        const res = await callTool("get_chain_identity_history", { limit });
        assert.equal(res.body.result.isError, false);
        assert.equal(res.body.result.structuredContent.count, 0);
      }
    });
  });

  // REMOVED (#10190): "summarizes recent changes across subnets". The summary it
  // asserted was computed from rows its own DATA_API stub supplied, behind a flag
  // that forwards nowhere -- so the tool has been summarising an empty feed in
  // production. Restore with #10710, which is what gives it rows.

  // #4832 gap-closure: get_chain_identity_history mirrors REST's
  // handleChainIdentityHistory tier-selection exactly (same
  // METAGRAPH_SUBNET_IDENTITY_SOURCE flag, same tryDataApiTier contract) --
  // see the equivalent "flag=postgres" tests for handleSubnetIdentityHistory
  // in tests/request-handlers-entities.test.ts. D1 fully eliminated
  // (2026-07-16): a Postgres miss/outage now degrades straight to the
  // schema-stable empty feed, never a live store read.
  // DESCRIBE REMOVED (#10190): "get_chain_identity_history Postgres tier" -- three
  // tests asserting the flag=postgres forward, the REST-equivalent query param and
  // the published limit default. METAGRAPH_SUBNET_IDENTITY_SOURCE forwards nowhere
  // and the request builder is gone. Restore against a live source once
  // subnet_identity_history is a Neon lane (#10710).

  test("get_chain_yield returns schema-stable null blocks on a cold store", async () => {
    const res = await callTool("get_chain_yield", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet_count, 0);
    assert.equal(out.neuron_count, 0);
    assert.equal(out.network_yield, null);
    assert.equal(out.validator_yield, null);
    assert.equal(out.distribution, null);
  });

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_chain_yield always returns the schema-stable
  // null-block card (buildChainYield([])) -- covered by "returns schema-stable
  // null blocks on a cold store" above; return/distribution row-shaping is still
  // covered directly against the pure builder in tests/chain-yield.test.ts.

  test("get_blocks_summary returns a schema-stable zeroed card on a cold store", async () => {
    const res = await callTool("get_blocks_summary", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.block_count, 0);
    assert.equal(out.block_time, null);
    assert.equal(out.throughput, null);
    assert.equal(out.author_concentration, null);
  });

  // blocks' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_blocks_summary always returns the schema-stable
  // zeroed card (buildBlocksSummary([])) -- covered by "returns a
  // schema-stable zeroed card on a cold store" above; block-production row-shaping
  // is still covered directly against the pure builder in
  // tests/blocks-summary.test.ts.

  // A validator-permit neuron_daily row for one boundary snapshot; keeps the
  // turnover fixtures compact so the churn arithmetic under test stays legible.
  function turnoverRow(
    snapshot_date: unknown,
    netuid: number,
    hotkey: unknown,
  ) {
    return { snapshot_date, netuid, hotkey, validator_permit: 1 };
  }

  // neuron_daily's D1 write path is retired (#4772) and the table is dropped in
  // production, so get_chain_turnover now goes tryDataApiTier ->
  // buildChainTurnover([], {...}) on any miss/outage, never a live store read.
  // Real Postgres-tier plumbing (flag/URL/fallback) is covered by the marker
  // test in "MCP chain-*/subnet-* analytics tools — Postgres tier wiring"
  // below; the "payload validates" test here instead runs the real pure
  // builder over populated boundary rows so per-item schema conformance
  // (not just the empty/zeroed shape) is actually exercised.
  function chainTurnoverPostgresEnv(
    rows: Row[],
    { start = "2026-06-01", end = "2026-06-30" } = {},
  ) {
    return {
      env: {
        METAGRAPH_NEURONS_SOURCE: "data-api",
        DATA_API: {
          fetch: async (request: Request) => {
            const url = new URL(request.url);
            const window = url.searchParams.get("window") || undefined;
            const limitParam = url.searchParams.get("limit");
            return Response.json(
              buildChainTurnover(rows, {
                window,
                startDate: start,
                endDate: end,
                offset: Number(url.searchParams.get("offset")),
                limit: limitParam == null ? undefined : Number(limitParam),
              }),
            );
          },
        },
      },
    };
  }
  test("get_chain_subnet_changes keeps the registration tie and validates cursors", async () => {
    const tool = "get_chain_subnet_changes";
    const answer = await callTool(
      tool,
      { netuid: 7, to_block: 100, limit: 1 },
      { env: changeEnv() },
    );
    const data = answer.body.result.structuredContent;
    assert.equal(data.entries[0].kind, "token_changed");
    assert.equal(data.entries[0].registered_at_block, 100);
    assert.equal(data.total, 5);
    assert.ok(data.next_cursor);
    const bad = await callTool(tool, { cursor: "1.65536.0" });
    assert.equal(bad.body.result.isError, true);
    assert.match(bad.body.result.content[0].text, /cursor/);
    const invalid = await callTool(tool, { since: "2026-12-14T00:00:00" });
    assert.equal(invalid.body.result.isError, true);
    const offset = await callTool(
      tool,
      { since: "2026-12-14T01:00:00+01:00" },
      { env: changeEnv() },
    );
    assert.equal(offset.body.result.structuredContent.total, 3);
  });

  test("get_chain_turnover returns schema-stable empty on a cold store", async () => {
    const res = await callTool("get_chain_turnover", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "30d"); // REST default window parity
    assert.equal(out.comparable, false);
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.stability_distribution, null);
    assert.equal(out.network.validators_start, 0);
  });

  test("get_chain_turnover pages the ranking and validates the offset", async () => {
    const env = chainTurnoverPostgresEnv([
      turnoverRow("2026-06-01", 7, "V1"),
      turnoverRow("2026-06-30", 7, "V2"),
      turnoverRow("2026-06-01", 8, "V3"),
      turnoverRow("2026-06-30", 8, "V3"),
    ]);
    const tool = "get_chain_turnover";
    const page = await callTool(tool, { limit: 1, offset: 1 }, env);
    const out = page.body.result.structuredContent;
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets.length, 1);
    assert.equal(out.subnets[0].netuid, 8);
    const invalid = await callTool(tool, { offset: -1 }, env);
    assert.equal(invalid.body.result.isError, true);
    assert.match(invalid.body.result.content[0].text, /offset/);
  });

  test("get_chain_turnover rejects an unsupported window", async () => {
    const res = await callTool("get_chain_turnover", { window: "1y" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_turnover echoes a custom window and limit with an empty rollup", async () => {
    const res = await callTool("get_chain_turnover", {
      window: "7d",
      limit: 1,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
  });

  test("get_chain_turnover payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_turnover");
    const res = await callTool(
      "get_chain_turnover",
      {},
      chainTurnoverPostgresEnv([
        turnoverRow("2026-06-01", 1, "V1"),
        turnoverRow("2026-06-30", 1, "V2"),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // A grouped account_events aggregate row (one per netuid+event_kind), the
  // shape loadChainStakeFlow's SUM/COUNT/MAX query returns.
  function stakeFlowRow(
    netuid: number,
    event_kind: unknown,
    total_tao: unknown,
    event_count: unknown,
  ) {
    return {
      netuid,
      event_kind,
      total_tao,
      event_count,
      last_observed: 1_750_000_000_000,
    };
  }

  // get_chain_stake_flow reads the window's groups from the chain core's
  // account index (src/chain-core-stake-flow.ts); this core holds one whole
  // window and answers its groups with `rows`.
  function chainStakeFlowEnv(rows: Row[]) {
    return { env: { ...chainCoreStakeFlowEnv(rows) } as unknown as Row };
  }

  test("get_chain_stake_flow returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_stake_flow", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d"); // REST default window parity
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.net_flow_distribution, null);
    assert.equal(out.network.net_flow_tao, 0);
    assert.equal(out.observed_at, null);
  });

  test("get_chain_stake_flow ranks subnets by net flow with a network rollup", async () => {
    const res = await callTool(
      "get_chain_stake_flow",
      { window: "30d", limit: 10 },
      chainStakeFlowEnv([
        // netuid 1: net +80 (inflow, biggest) -> ranks first.
        stakeFlowRow(1, "StakeAdded", 100, 5),
        stakeFlowRow(1, "StakeRemoved", 20, 2),
        // netuid 2: net -30 (outflow) -> ranks last.
        stakeFlowRow(2, "StakeAdded", 10, 1),
        stakeFlowRow(2, "StakeRemoved", 40, 3),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets[0].netuid, 1);
    assert.equal(out.subnets[0].net_flow_tao, 80);
    assert.equal(out.subnets[0].direction, "inflow");
    assert.equal(out.subnets[1].netuid, 2);
    assert.equal(out.subnets[1].direction, "outflow");
    // Network rollup: staked 110, unstaked 60 -> net +50; 1 gaining, 1 losing.
    assert.equal(out.network.net_flow_tao, 50);
    assert.equal(out.network.gaining, 1);
    assert.equal(out.network.losing, 1);
    assert.equal(out.net_flow_distribution.count, 2);
  });

  test("get_chain_stake_flow rejects an unsupported window", async () => {
    const res = await callTool("get_chain_stake_flow", { window: "90d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_stake_flow caps the leaderboard by limit", async () => {
    const res = await callTool(
      "get_chain_stake_flow",
      { limit: 1 },
      chainStakeFlowEnv([
        stakeFlowRow(1, "StakeAdded", 100, 5),
        stakeFlowRow(2, "StakeAdded", 50, 3),
      ]),
    );
    const out = res.body.result.structuredContent;
    // Both subnets are counted in the rollup/distribution, but the page is capped.
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets.length, 1);
    assert.equal(out.net_flow_distribution.count, 2);
  });

  test("get_chain_stake_flow payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_stake_flow");
    const res = await callTool(
      "get_chain_stake_flow",
      {},
      chainStakeFlowEnv([
        stakeFlowRow(1, "StakeAdded", 100, 5),
        stakeFlowRow(1, "StakeRemoved", 20, 2),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // One GROUP BY netuid, event_kind row from account_events, the shape
  // loadChainAlphaVolume's SUM/COUNT/MAX query returns.
  function alphaVolumeRow(
    netuid: number,
    event_kind: unknown,
    alpha_volume: unknown,
    tao_volume: unknown,
    event_count: unknown,
  ) {
    return {
      netuid,
      event_kind,
      alpha_volume,
      tao_volume,
      event_count,
      last_observed: 1_750_000_000_000,
    };
  }

  // D1 fully eliminated (2026-07-16): account_events' D1 write path is
  // retired (#4772) and the table is dropped in production, so
  // get_chain_alpha_volume now goes tryDataApiTier -> buildChainAlphaVolume(
  // [], ...) on any miss/outage, never a live store read. Reuses the shared
  // chainAccountEventsPostgresEnv helper (this builder ignores the unused
  // window/networkDistinct options — fixed 24h window, own row-derived rollup).
  function chainAlphaVolumeEnv(rows: Row[]) {
    // The one lane with a single fixed window (no ?window= param), stored under
    // "24h" so the envelope matches its siblings.
    return {
      env: archiveEnv((asked: string) =>
        asked === "metagraph/projections/chain-alpha-volume.json"
          ? { schema_version: 1, windows: { "24h": { rows } } }
          : null,
      ) as unknown as Row,
    };
  }

  test("get_chain_alpha_volume returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_alpha_volume", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "24h");
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.volume_distribution, null);
    assert.equal(out.network.total_volume_tao, 0);
    assert.equal(out.network.sentiment, "neutral");
    assert.equal(out.observed_at, null);
  });

  test("get_chain_alpha_volume ranks subnets by total volume with a network rollup", async () => {
    const res = await callTool(
      "get_chain_alpha_volume",
      { limit: 10 },
      chainAlphaVolumeEnv([
        // netuid 1: total 130 (biggest) -> ranks first.
        alphaVolumeRow(1, "StakeAdded", 100, 100, 5),
        alphaVolumeRow(1, "StakeRemoved", 30, 30, 2),
        // netuid 2: total 100 -> ranks second.
        alphaVolumeRow(2, "StakeAdded", 20, 20, 1),
        alphaVolumeRow(2, "StakeRemoved", 80, 80, 3),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "24h");
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets[0].netuid, 1);
    assert.equal(out.subnets[0].total_volume_tao, 130);
    assert.equal(out.subnets[0].sentiment, "bullish");
    assert.equal(out.subnets[1].netuid, 2);
    assert.equal(out.subnets[1].sentiment, "bearish");
    // Network rollup: buy 120, sell 110 -> net +10, total 230.
    assert.equal(out.network.buy_volume_tao, 120);
    assert.equal(out.network.sell_volume_tao, 110);
    assert.equal(out.network.total_volume_tao, 230);
    assert.equal(out.volume_distribution.count, 2);
  });

  test("get_chain_alpha_volume rejects a window arg (no window param on this tool)", async () => {
    // Unlike get_chain_stake_flow, this tool has no window enum: the fixed 24h
    // window is not a parameter, so `additionalProperties: false` on its
    // inputSchema rejects a `window` arg outright (validateToolArguments),
    // rather than silently accepting and ignoring it.
    const res = await callTool("get_chain_alpha_volume", { window: "7d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("get_chain_alpha_volume caps the leaderboard by limit", async () => {
    const res = await callTool(
      "get_chain_alpha_volume",
      { limit: 1 },
      chainAlphaVolumeEnv([
        alphaVolumeRow(1, "StakeAdded", 100, 100, 5),
        alphaVolumeRow(2, "StakeAdded", 50, 50, 3),
      ]),
    );
    const out = res.body.result.structuredContent;
    // Both subnets are counted in the rollup/distribution, but the page is capped.
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets.length, 1);
    assert.equal(out.volume_distribution.count, 2);
  });

  test("get_chain_alpha_volume payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_alpha_volume");
    const res = await callTool(
      "get_chain_alpha_volume",
      {},
      chainAlphaVolumeEnv([
        alphaVolumeRow(1, "StakeAdded", 100, 100, 5),
        alphaVolumeRow(1, "StakeRemoved", 20, 20, 2),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // The network-wide aggregate row loadChainWeights reads first (its COUNT/
  // COUNT(DISTINCT)/MAX(observed_at) probe); a non-null newest_observed unlocks
  // the per-subnet read.
  function weightsNetwork(weight_sets: unknown, distinct_setters: unknown) {
    return {
      weight_sets,
      distinct_setters,
      newest_observed: 1_750_000_000_000,
    };
  }

  // A per-subnet GROUP BY netuid row (COUNT weight_sets + distinct setters).
  function weightsRow(
    netuid: number,
    weight_sets: unknown,
    distinct_setters: unknown,
  ) {
    return { netuid, weight_sets, distinct_setters };
  }

  // D1 fully eliminated (2026-07-16): account_events' D1 write path is
  // retired (#4772) and the table is dropped in production, so
  // get_chain_weights now goes tryDataApiTier -> buildChainWeights([], ...)
  // on any miss/outage, never a live store read. Reuses the shared
  // chainAccountEventsPostgresEnv helper -- same shape as
  // get_chain_stake_moves' Postgres-tier test above.
  // The three rollup lanes read the LAKEHOUSE, not a projection: a per-netuid
  // GROUP BY is ~129 rows, small enough to serve at request time, so
  // loadChainEventRollup issues three queries per call -- the grouped page, the
  // ungrouped participant count, and the window's subnet count. Answered by
  // shape rather than by order: they run in one Promise.all.
  function chainEventRollupEnv(network: Row, rows: Row[]) {
    return {
      env: archiveEnv({
        schema_version: 1,
        windows: { "7d": { rows, network }, "30d": { rows, network } },
      }) as unknown as Row,
    };
  }

  function chainWeightsEnv(network: Row, subnets: Row[]) {
    return chainEventRollupEnv(network, subnets);
  }

  test("get_chain_weights returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_weights", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d"); // REST default window parity
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.intensity_distribution, null);
    assert.equal(out.network.weight_sets, 0);
    assert.equal(out.network.sets_per_setter, null);
    assert.equal(out.observed_at, null);
  });

  test("get_chain_weights ranks subnets by weight sets with a network rollup", async () => {
    const res = await callTool(
      "get_chain_weights",
      { window: "30d", limit: 10 },
      chainWeightsEnv(weightsNetwork(30, 8), [
        // netuid 2: fewer sets -> ranks last despite higher intensity.
        weightsRow(2, 10, 4),
        // netuid 1: most WeightsSet events -> ranks first.
        weightsRow(1, 20, 5),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets[0].netuid, 1);
    assert.equal(out.subnets[0].weight_sets, 20);
    assert.equal(out.subnets[0].sets_per_setter, 4); // 20 / 5
    assert.equal(out.subnets[1].netuid, 2);
    assert.equal(out.subnets[1].sets_per_setter, 2.5); // 10 / 4
    // Network rollup: total sets 30 over 8 distinct setters -> 3.75.
    assert.equal(out.network.weight_sets, 30);
    assert.equal(out.network.distinct_setters, 8);
    assert.equal(out.network.sets_per_setter, 3.75);
    assert.equal(out.intensity_distribution.count, 2);
    assert.equal(out.observed_at, new Date(1_750_000_000_000).toISOString());
  });

  test("get_chain_weights rejects an unsupported window", async () => {
    const res = await callTool("get_chain_weights", { window: "90d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_weights caps the leaderboard by limit", async () => {
    const res = await callTool(
      "get_chain_weights",
      { limit: 1 },
      chainWeightsEnv(weightsNetwork(30, 8), [
        weightsRow(1, 20, 5),
        weightsRow(2, 10, 4),
      ]),
    );
    const out = res.body.result.structuredContent;
    // Both subnets feed the rollup/distribution, but the page is capped.
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets.length, 1);
    assert.equal(out.intensity_distribution.count, 2);
  });

  test("get_chain_weights payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_weights");
    const res = await callTool(
      "get_chain_weights",
      {},
      chainWeightsEnv(weightsNetwork(30, 8), [
        weightsRow(1, 20, 5),
        weightsRow(2, 10, 4),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // WAS chainAccountEventsPostgresEnv: a DATA_API double that ran the SAME pure
  // builder the tool runs, behind METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api".
  // Two things were wrong with it. That flag reads "retired" in wrangler.jsonc
  // and is absent from FORWARDABLE_TIER_FLAGS, so the binding was never asked --
  // every one of these tests was reading the empty fallback. And had it been
  // asked, running the builder to check the builder proves only that it is
  // deterministic.
  //
  // What answers now is the #9146 projection lane: an R2 object per lane, one
  // `windows` entry per label, holding data-api's own aggregate rows verbatim,
  // handed to that same builder by a reader that validates the envelope and
  // DECLINES on anything else. So the fixture is the artifact, and the assertions
  // below are unchanged -- they were always about the builder's contract, and now
  // they reach it through the transport production reads.
  //
  // BOTH LABELS, because the lane writes both: every one of these routes offers
  // {7d, 30d} and the reader refuses to answer one window's question with
  // another's rows, so a single-label fixture would decline for half the tests
  // here and pass for the wrong reason.
  function projectionEnv(key: string, window: (label: string) => Row) {
    const objectKey = `metagraph/projections/${key}.json`;
    return {
      env: archiveEnv((asked: string) =>
        asked === objectKey
          ? {
              schema_version: 1,
              windows: { "7d": window("7d"), "30d": window("30d") },
            }
          : null,
      ) as unknown as Row,
    };
  }

  // The identity rollup, one level finer than chainEventRollupEnv: keyed by
  // (netuid, uid) rather than by netuid, and its totals are TWO separate
  // queries -- an ungrouped COUNT(*) for the share denominator, and a GROUP BY
  // subquery for the distinct setters. Answered by shape, in one Promise.all.
  //
  // The denominator is why they are separate: the row page is capped, so a share
  // computed against a summed page would grow as the page shrank.
  function chainWeightSettersPostgresEnv({
    leaderboardRows = [],
    totalsRow = null,
  }: Row = {}) {
    const cell = { rows: leaderboardRows, totals: totalsRow };
    return {
      env: archiveEnv({
        schema_version: 1,
        windows: { "7d": cell, "30d": cell },
      }) as unknown as Row,
    };
  }

  test("get_chain_weight_setters ranks setters with network-wide shares", async () => {
    const res = await callTool(
      "get_chain_weight_setters",
      { window: "7d", limit: 10 },
      chainWeightSettersPostgresEnv({
        leaderboardRows: [
          {
            hotkey: "5Val1",
            uid: 3,
            weight_sets: 6,
            first_set: 1_717_000_000_000,
            last_set: 1_717_500_000_000,
          },
          {
            hotkey: "5Val2",
            uid: 7,
            weight_sets: 4,
            first_set: 1_717_100_000_000,
            last_set: 1_717_400_000_000,
          },
        ],
        totalsRow: {
          weight_sets: 10,
          distinct_setters: 2,
          newest_observed: 1_717_500_000_000,
        },
      }),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.weight_sets, 10);
    assert.equal(out.distinct_setters, 2);
    assert.equal(out.setter_count, 2);
    assert.equal(out.setters[0].hotkey, "5Val1");
    assert.equal(out.setters[0].share, 0.6);
  });

  test("get_chain_weight_setters returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_weight_setters", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.weight_sets, 0);
    assert.equal(out.distinct_setters, 0);
    assert.equal(out.setter_count, 0);
    assert.deepEqual(out.setters, []);
  });

  test("get_chain_weight_setters rejects an unsupported window", async () => {
    const res = await callTool("get_chain_weight_setters", { window: "90d" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_chain_weight_setters caps the leaderboard by limit", async () => {
    const res = await callTool(
      "get_chain_weight_setters",
      { limit: 1 },
      chainWeightSettersPostgresEnv({
        leaderboardRows: [
          { hotkey: "5Val1", uid: 3, weight_sets: 6 },
          { hotkey: "5Val2", uid: 7, weight_sets: 4 },
        ],
        totalsRow: {
          weight_sets: 10,
          distinct_setters: 2,
          newest_observed: 1_717_500_000_000,
        },
      }),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.distinct_setters, 2);
    assert.equal(out.setter_count, 1);
    assert.equal(out.setters.length, 1);
  });

  test("get_chain_weight_setters payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_weight_setters");
    const res = await callTool(
      "get_chain_weight_setters",
      {},
      chainWeightSettersPostgresEnv({
        leaderboardRows: [{ hotkey: "5Val1", uid: 3, weight_sets: 6 }],
        totalsRow: {
          weight_sets: 6,
          distinct_setters: 1,
          newest_observed: 1_717_500_000_000,
        },
      }),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // The network-wide aggregate row loadChainStakeMoves reads first (its
  // COUNT(DISTINCT coldkey)/MAX(observed_at) probe); a non-null newest_observed
  // unlocks the per-subnet read.
  function stakeMovesNetwork(distinct_movers: unknown) {
    return {
      distinct_movers,
      newest_observed: 1_750_000_000_000,
    };
  }

  // A per-subnet GROUP BY netuid row (COUNT movements + distinct movers).
  function stakeMovesRow(
    netuid: number,
    movements: unknown,
    distinct_movers: unknown,
  ) {
    return { netuid, movements, distinct_movers };
  }

  function chainStakeMovesEnv(network: Row, subnets: Row[]) {
    return projectionEnv("chain-stake-moves", () => ({
      rows: subnets,
      network,
    }));
  }

  test("get_chain_stake_moves returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_stake_moves", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d"); // REST default window parity
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.intensity_distribution, null);
    assert.equal(out.network.movements, 0);
    assert.equal(out.network.movements_per_mover, null);
    assert.equal(out.observed_at, null);
  });

  test("get_chain_stake_moves ranks subnets by movements with a network rollup", async () => {
    const res = await callTool(
      "get_chain_stake_moves",
      { window: "30d", limit: 10 },
      chainStakeMovesEnv(stakeMovesNetwork(8), [
        // netuid 2: fewer movements -> ranks last despite higher intensity.
        stakeMovesRow(2, 10, 4),
        // netuid 1: most StakeMoved events -> ranks first.
        stakeMovesRow(1, 20, 5),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets[0].netuid, 1);
    assert.equal(out.subnets[0].movements, 20);
    assert.equal(out.subnets[0].movements_per_mover, 4); // 20 / 5
    assert.equal(out.subnets[1].netuid, 2);
    assert.equal(out.subnets[1].movements_per_mover, 2.5); // 10 / 4
    // Network rollup: total movements 30 over 8 distinct movers -> 3.75.
    assert.equal(out.network.movements, 30);
    assert.equal(out.network.distinct_movers, 8);
    assert.equal(out.network.movements_per_mover, 3.75);
    assert.equal(out.intensity_distribution.count, 2);
    assert.equal(out.observed_at, new Date(1_750_000_000_000).toISOString());
  });

  test("get_chain_stake_moves rejects an unsupported window", async () => {
    const res = await callTool("get_chain_stake_moves", { window: "90d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_stake_moves caps the leaderboard by limit", async () => {
    const res = await callTool(
      "get_chain_stake_moves",
      { limit: 1 },
      chainStakeMovesEnv(stakeMovesNetwork(8), [
        stakeMovesRow(1, 20, 5),
        stakeMovesRow(2, 10, 4),
      ]),
    );
    const out = res.body.result.structuredContent;
    // Both subnets feed the rollup/distribution, but the page is capped.
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets.length, 1);
    assert.equal(out.intensity_distribution.count, 2);
  });

  test("get_chain_stake_moves payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_stake_moves");
    const res = await callTool(
      "get_chain_stake_moves",
      {},
      chainStakeMovesEnv(stakeMovesNetwork(8), [
        stakeMovesRow(1, 20, 5),
        stakeMovesRow(2, 10, 4),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // The network-wide aggregate row loadChainStakeTransfers reads first (its
  // COUNT(DISTINCT coldkey)/MAX(observed_at) probe); a non-null newest_observed
  // unlocks the per-subnet read.
  function stakeTransfersNetwork(distinct_senders: unknown) {
    return {
      distinct_senders,
      newest_observed: 1_750_000_000_000,
    };
  }

  // A per-subnet GROUP BY netuid row (COUNT transfers + distinct senders).
  function stakeTransfersRow(
    netuid: number,
    transfers: unknown,
    distinct_senders: unknown,
  ) {
    return { netuid, transfers, distinct_senders };
  }

  function chainStakeTransfersEnv(network: Row, subnets: Row[]) {
    return projectionEnv("chain-stake-transfers", () => ({
      rows: subnets,
      network,
    }));
  }

  test("get_chain_stake_transfers returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_stake_transfers", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d"); // REST default window parity
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.intensity_distribution, null);
    assert.equal(out.network.transfers, 0);
    assert.equal(out.network.transfers_per_sender, null);
    assert.equal(out.observed_at, null);
  });

  test("get_chain_stake_transfers ranks subnets by transfers with a network rollup", async () => {
    const res = await callTool(
      "get_chain_stake_transfers",
      { window: "30d", limit: 10 },
      chainStakeTransfersEnv(stakeTransfersNetwork(8), [
        // netuid 2: fewer transfers -> ranks last despite higher intensity.
        stakeTransfersRow(2, 10, 4),
        // netuid 1: most StakeTransferred events -> ranks first.
        stakeTransfersRow(1, 20, 5),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets[0].netuid, 1);
    assert.equal(out.subnets[0].transfers, 20);
    assert.equal(out.subnets[0].transfers_per_sender, 4); // 20 / 5
    assert.equal(out.subnets[1].netuid, 2);
    assert.equal(out.subnets[1].transfers_per_sender, 2.5); // 10 / 4
    // Network rollup: total transfers 30 over 8 distinct senders -> 3.75.
    assert.equal(out.network.transfers, 30);
    assert.equal(out.network.distinct_senders, 8);
    assert.equal(out.network.transfers_per_sender, 3.75);
    assert.equal(out.intensity_distribution.count, 2);
    assert.equal(out.observed_at, new Date(1_750_000_000_000).toISOString());
  });

  test("get_chain_stake_transfers rejects an unsupported window", async () => {
    const res = await callTool(
      "get_chain_stake_transfers",
      { window: "90d" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_stake_transfers caps the leaderboard by limit", async () => {
    const res = await callTool(
      "get_chain_stake_transfers",
      { limit: 1 },
      chainStakeTransfersEnv(stakeTransfersNetwork(8), [
        stakeTransfersRow(1, 20, 5),
        stakeTransfersRow(2, 10, 4),
      ]),
    );
    const out = res.body.result.structuredContent;
    // Both subnets feed the rollup/distribution, but the page is capped.
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets.length, 1);
    assert.equal(out.intensity_distribution.count, 2);
  });

  test("get_chain_stake_transfers payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_stake_transfers");
    const res = await callTool(
      "get_chain_stake_transfers",
      {},
      chainStakeTransfersEnv(stakeTransfersNetwork(8), [
        stakeTransfersRow(1, 20, 5),
        stakeTransfersRow(2, 10, 4),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // The network-wide aggregate row loadChainAxonRemovals reads first (its
  // COUNT(DISTINCT hotkey)/MAX(observed_at) probe); a non-null newest_observed
  // unlocks the per-subnet read.
  // NO SOURCE, NOT A MOCKING PROBLEM. The axonRemovalsNetwork/axonRemovalsRow
  // fixtures and their chainAxonRemovalsEnv were deleted with the tier they fed:
  // the whole axon-removals family (chain, subnet, account) has no reader on any
  // surface now, because AxonInfoRemoved has ZERO rows in both
  // chain.account_events and chain.chain_events -- surveyed for #9146 and
  // recorded in src/chain-event-rollup-cold-tier.ts's header, which is why that
  // module gives serving and registrations a rollup spec and this kind none.
  //
  // So the ranking, the network rollup and the intensity distribution cannot be
  // asserted through anything production reads. buildChainAxonRemovals' own
  // tests (tests/chain-axon-removals.test.ts) hold those contracts over the
  // rows directly, which is the right level for them while no source exists.
  // What the TOOL can be held to is the shape of the card it will actually
  // serve, and that it says nothing it has not measured.

  test("get_chain_axon_removals returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_axon_removals", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d"); // REST default window parity
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.intensity_distribution, null);
    assert.equal(out.network.removals, 0);
    assert.equal(out.network.removals_per_remover, null);
    assert.equal(out.observed_at, null);
  });

  test("get_chain_axon_removals has no rung to read, at any window", async () => {
    // The card is the same with every store bound and every flag set to the
    // value that WOULD forward: there is no read to make. `observed_at: null` is
    // the load-bearing assertion -- a zero card that also claims a reading time
    // would be a measurement, and this one is an absence.
    for (const window of ["7d", "30d"]) {
      const tier = forbiddenDataApi();
      const archive = archiveEnv({ schema_version: 1, windows: {} });
      const res = await callTool(
        "get_chain_axon_removals",
        { window, limit: 10 },
        {
          env: {
            METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
            ...LAKEHOUSE_ENV,
            ...tier,
            ...(archive as unknown as Row),
          },
        },
      );
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false, window);
      assert.equal(out.window, window, "the label is still the caller's");
      assert.deepEqual(tier.paths, [], `${window} consulted the retired tier`);
      assert.deepEqual(archive.keys, [], `${window} read a projection`);
      assert.equal(out.subnet_count, 0, window);
      assert.equal(out.observed_at, null, `${window} claimed a reading time`);
    }
  });

  test("get_chain_axon_removals rejects an unsupported window", async () => {
    const res = await callTool(
      "get_chain_axon_removals",
      { window: "90d" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_axon_removals payload validates against its declared outputSchema", async () => {
    // Both changes: #10802's outputSchemaFor helper, over the empty card.
    //
    // The empty card is the one production serves, so it is the one that has to
    // satisfy the schema -- an outputSchema only the populated shape passes is a
    // schema for a payload no caller receives.
    const schema = outputSchemaFor("get_chain_axon_removals");
    const res = await callTool("get_chain_axon_removals", {});
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // The network-wide aggregate row loadChainDeregistrations reads first (its
  // COUNT(DISTINCT hotkey)/MAX(observed_at) probe); a non-null newest_observed
  // unlocks the per-subnet read.
  function chainDeregistrationsNetwork(distinct_deregistered_hotkeys: unknown) {
    return {
      distinct_deregistered_hotkeys,
      newest_observed: 1_750_000_000_000,
    };
  }

  // A per-subnet GROUP BY netuid row (COUNT deregistrations + distinct hotkeys).
  function chainDeregistrationsRow(
    netuid: number,
    deregistrations: unknown,
    distinct_deregistered_hotkeys: unknown,
  ) {
    return { netuid, deregistrations, distinct_deregistered_hotkeys };
  }

  function chainDeregistrationsEnv(network: Row, subnets: Row[]) {
    return projectionEnv("chain-deregistrations", () => ({
      rows: subnets,
      network,
    }));
  }

  test("get_chain_deregistrations returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_deregistrations", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d"); // REST default window parity
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.intensity_distribution, null);
    assert.equal(out.network.deregistrations, 0);
    assert.equal(out.network.deregistrations_per_hotkey, null);
    assert.equal(out.observed_at, null);
  });

  test("get_chain_deregistrations ranks subnets by deregistrations with a network rollup", async () => {
    const res = await callTool(
      "get_chain_deregistrations",
      { window: "30d", limit: 10 },
      chainDeregistrationsEnv(chainDeregistrationsNetwork(8), [
        // netuid 2: fewer deregistrations -> ranks last despite higher intensity.
        chainDeregistrationsRow(2, 10, 4),
        // netuid 1: most NeuronDeregistered events -> ranks first.
        chainDeregistrationsRow(1, 20, 5),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets[0].netuid, 1);
    assert.equal(out.subnets[0].deregistrations, 20);
    assert.equal(out.subnets[0].deregistrations_per_hotkey, 4); // 20 / 5
    assert.equal(out.subnets[1].netuid, 2);
    assert.equal(out.subnets[1].deregistrations_per_hotkey, 2.5); // 10 / 4
    // Network rollup: total deregistrations 30 over 8 distinct hotkeys -> 3.75.
    assert.equal(out.network.deregistrations, 30);
    assert.equal(out.network.distinct_deregistered_hotkeys, 8);
    assert.equal(out.network.deregistrations_per_hotkey, 3.75);
    assert.equal(out.intensity_distribution.count, 2);
    assert.equal(out.observed_at, new Date(1_750_000_000_000).toISOString());
  });

  test("get_chain_deregistrations rejects an unsupported window", async () => {
    const res = await callTool(
      "get_chain_deregistrations",
      { window: "90d" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_deregistrations caps the leaderboard by limit", async () => {
    const res = await callTool(
      "get_chain_deregistrations",
      { limit: 1 },
      chainDeregistrationsEnv(chainDeregistrationsNetwork(8), [
        chainDeregistrationsRow(1, 20, 5),
        chainDeregistrationsRow(2, 10, 4),
      ]),
    );
    const out = res.body.result.structuredContent;
    // Both subnets feed the rollup/distribution, but the page is capped.
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets.length, 1);
    assert.equal(out.intensity_distribution.count, 2);
  });

  test("get_chain_deregistrations payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_deregistrations");
    const res = await callTool(
      "get_chain_deregistrations",
      {},
      chainDeregistrationsEnv(chainDeregistrationsNetwork(8), [
        chainDeregistrationsRow(1, 20, 5),
        chainDeregistrationsRow(2, 10, 4),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // The network-wide aggregate row loadChainServing reads first (its
  // COUNT(DISTINCT hotkey)/MAX(observed_at) probe); a non-null newest_observed
  // unlocks the per-subnet read.
  function chainServingNetwork(distinct_servers: unknown) {
    return {
      distinct_servers,
      newest_observed: 1_750_000_000_000,
    };
  }

  // A per-subnet GROUP BY netuid row (COUNT announcements + distinct servers).
  function chainServingRow(
    netuid: number,
    announcements: unknown,
    distinct_servers: unknown,
  ) {
    return { netuid, announcements, distinct_servers };
  }

  function chainServingEnv(network: Row, subnets: Row[]) {
    return chainEventRollupEnv(network, subnets);
  }

  test("get_chain_serving returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_serving", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d"); // REST default window parity
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.intensity_distribution, null);
    assert.equal(out.network.announcements, 0);
    assert.equal(out.network.announcements_per_server, null);
    assert.equal(out.observed_at, null);
  });

  test("get_chain_serving ranks subnets by announcements with a network rollup", async () => {
    const res = await callTool(
      "get_chain_serving",
      { window: "30d", limit: 10 },
      chainServingEnv(chainServingNetwork(8), [
        // netuid 2: fewer announcements -> ranks last despite higher intensity.
        chainServingRow(2, 10, 4),
        // netuid 1: most AxonServed events -> ranks first.
        chainServingRow(1, 20, 5),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets[0].netuid, 1);
    assert.equal(out.subnets[0].announcements, 20);
    assert.equal(out.subnets[0].announcements_per_server, 4); // 20 / 5
    assert.equal(out.subnets[1].netuid, 2);
    assert.equal(out.subnets[1].announcements_per_server, 2.5); // 10 / 4
    // Network rollup: total announcements 30 over 8 distinct servers -> 3.75.
    assert.equal(out.network.announcements, 30);
    assert.equal(out.network.distinct_servers, 8);
    assert.equal(out.network.announcements_per_server, 3.75);
    assert.equal(out.intensity_distribution.count, 2);
    assert.equal(out.observed_at, new Date(1_750_000_000_000).toISOString());
  });

  test("get_chain_serving rejects an unsupported window", async () => {
    const res = await callTool("get_chain_serving", { window: "90d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_serving caps the leaderboard by limit", async () => {
    const res = await callTool(
      "get_chain_serving",
      { limit: 1 },
      chainServingEnv(chainServingNetwork(8), [
        chainServingRow(1, 20, 5),
        chainServingRow(2, 10, 4),
      ]),
    );
    const out = res.body.result.structuredContent;
    // Both subnets feed the rollup/distribution, but the page is capped.
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets.length, 1);
    assert.equal(out.intensity_distribution.count, 2);
  });

  test("get_chain_serving payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_serving");
    const res = await callTool(
      "get_chain_serving",
      {},
      chainServingEnv(chainServingNetwork(8), [
        chainServingRow(1, 20, 5),
        chainServingRow(2, 10, 4),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // The network-wide aggregate row loadChainPrometheus reads first (its
  // COUNT(DISTINCT hotkey)/MAX(observed_at) probe); a non-null newest_observed
  // unlocks the per-subnet read.
  function chainPrometheusNetwork(distinct_exporters: unknown) {
    return {
      distinct_exporters,
      newest_observed: 1_750_000_000_000,
    };
  }

  // A per-subnet GROUP BY netuid row (COUNT announcements + distinct exporters).
  function chainPrometheusRow(
    netuid: number,
    announcements: unknown,
    distinct_exporters: unknown,
  ) {
    return { netuid, announcements, distinct_exporters };
  }

  function chainPrometheusEnv(network: Row, subnets: Row[]) {
    return chainEventRollupEnv(network, subnets);
  }

  test("get_chain_prometheus returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_prometheus", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d"); // REST default window parity
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.intensity_distribution, null);
    assert.equal(out.network.announcements, 0);
    assert.equal(out.network.announcements_per_exporter, null);
    assert.equal(out.observed_at, null);
  });

  test("get_chain_prometheus ranks subnets by announcements with a network rollup", async () => {
    const res = await callTool(
      "get_chain_prometheus",
      { window: "30d", limit: 10 },
      chainPrometheusEnv(chainPrometheusNetwork(8), [
        // netuid 2: fewer announcements -> ranks last despite higher intensity.
        chainPrometheusRow(2, 10, 4),
        // netuid 1: most PrometheusServed events -> ranks first.
        chainPrometheusRow(1, 20, 5),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets[0].netuid, 1);
    assert.equal(out.subnets[0].announcements, 20);
    assert.equal(out.subnets[0].announcements_per_exporter, 4); // 20 / 5
    assert.equal(out.subnets[1].netuid, 2);
    assert.equal(out.subnets[1].announcements_per_exporter, 2.5); // 10 / 4
    // Network rollup: total announcements 30 over 8 distinct exporters -> 3.75.
    assert.equal(out.network.announcements, 30);
    assert.equal(out.network.distinct_exporters, 8);
    assert.equal(out.network.announcements_per_exporter, 3.75);
    assert.equal(out.intensity_distribution.count, 2);
    assert.equal(out.observed_at, new Date(1_750_000_000_000).toISOString());
  });

  test("get_chain_prometheus rejects an unsupported window", async () => {
    const res = await callTool("get_chain_prometheus", { window: "90d" }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_prometheus caps the leaderboard by limit", async () => {
    const res = await callTool(
      "get_chain_prometheus",
      { limit: 1 },
      chainPrometheusEnv(chainPrometheusNetwork(8), [
        chainPrometheusRow(1, 20, 5),
        chainPrometheusRow(2, 10, 4),
      ]),
    );
    const out = res.body.result.structuredContent;
    // Both subnets feed the rollup/distribution, but the page is capped.
    assert.equal(out.subnet_count, 2);
    assert.equal(out.subnets.length, 1);
    assert.equal(out.intensity_distribution.count, 2);
  });

  test("get_chain_prometheus payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_prometheus");
    const res = await callTool(
      "get_chain_prometheus",
      {},
      chainPrometheusEnv(chainPrometheusNetwork(8), [
        chainPrometheusRow(1, 20, 5),
        chainPrometheusRow(2, 10, 4),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // The full-window totals row loadChainTransferPairs reads first (its pair_totals
  // CTE rollup carrying top_pair_volume_tao).
  function transferPairTotals(
    total_volume_tao: unknown,
    transfer_count: unknown,
    unique_pairs: unknown,
    top: unknown,
  ) {
    return {
      total_volume_tao,
      transfer_count,
      unique_pairs,
      top_pair_volume_tao: top,
    };
  }

  // A per-corridor row (hotkey AS from_address, coldkey AS to_address).
  function transferPairRow(
    from_address: unknown,
    to_address: unknown,
    volume_tao: unknown,
    transfer_count: unknown,
  ) {
    return {
      from_address,
      to_address,
      volume_tao,
      transfer_count,
      last_block: 5_000_000,
      last_observed_at: 1_750_000_000_000,
    };
  }

  // D1 fully eliminated (2026-07-16): account_events' D1 write path is
  // retired (#4772) and the table is dropped in production, so
  // get_chain_transfer_pairs now goes tryDataApiTier ->
  // buildChainTransferPairs({...}) on any miss/outage, never a live store read.
  // This mocks the Postgres tier by running the same pure builder over the
  // caller's own window/sort query params, so the mocked response is
  // byte-identical to what production would actually serve.
  function chainTransferPairsEnv(totals: Row, pairs: Row[]) {
    // Keyed by sort as well as by window: only the precomputed orders exist, and
    // the reader declines rather than answer one order's rows under another's
    // name.
    return projectionEnv("chain-transfer-pairs", () => ({
      totals,
      sorts: { volume: pairs, count: pairs },
    }));
  }

  test("get_chain_transfer_pairs returns schema-stable zeros on a cold store", async () => {
    const res = await callTool("get_chain_transfer_pairs", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d"); // REST default window parity
    assert.equal(out.sort, "volume"); // REST default sort parity
    assert.equal(out.pair_count, 0);
    assert.deepEqual(out.pairs, []);
    assert.equal(out.total_volume_tao, 0);
    assert.equal(out.top_pair_share, null);
    assert.equal(out.observed_at, null);
  });

  test("get_chain_transfer_pairs ranks corridors with a network rollup", async () => {
    const res = await callTool(
      "get_chain_transfer_pairs",
      { window: "30d", limit: 10 },
      chainTransferPairsEnv(transferPairTotals(250, 30, 3, 150), [
        transferPairRow("A", "B", 150, 10),
        transferPairRow("C", "D", 100, 20),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "30d");
    assert.equal(out.pair_count, 2);
    assert.equal(out.pairs[0].from, "A");
    assert.equal(out.pairs[0].to, "B");
    assert.equal(out.pairs[0].volume_tao, 150);
    assert.equal(out.total_volume_tao, 250);
    assert.equal(out.unique_pairs, 3);
    assert.equal(out.transfer_count, 30);
    assert.equal(out.top_pair_share, 0.6); // 150 / 250
  });

  test("get_chain_transfer_pairs drops self-transfers and honors the sort argument", async () => {
    const res = await callTool(
      "get_chain_transfer_pairs",
      { sort: "count" },
      chainTransferPairsEnv(transferPairTotals(250, 30, 2, 150), [
        // Self-transfer (from === to) must be filtered out.
        transferPairRow("Z", "Z", 999, 99),
        transferPairRow("C", "D", 100, 20),
      ]),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.sort, "count");
    assert.equal(out.pair_count, 1);
    assert.equal(out.pairs[0].from, "C");
  });

  test("get_chain_transfer_pairs rejects an unsupported window", async () => {
    const res = await callTool(
      "get_chain_transfer_pairs",
      { window: "90d" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_chain_transfer_pairs rejects an unsupported sort", async () => {
    const res = await callTool(
      "get_chain_transfer_pairs",
      { sort: "recency" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /sort/);
  });

  test("get_chain_transfer_pairs payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_chain_transfer_pairs");
    const res = await callTool(
      "get_chain_transfer_pairs",
      {},
      chainTransferPairsEnv(transferPairTotals(250, 30, 3, 150), [
        transferPairRow("A", "B", 150, 10),
        transferPairRow("C", "D", 100, 20),
      ]),
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // neuron_daily's D1 write path is retired (#4772) and the table is dropped
  // in production, so get_subnet_concentration_history always returns the
  // schema-stable empty series (buildConcentrationHistory([], netuid,
  // {window, capped:false})) -- per-day row-shaping is still covered directly
  // against the pure builder in tests/concentration.test.ts; this only
  // proves the default window is still echoed with an empty series.
  test("get_subnet_concentration_history defaults to 30d with an empty series", async () => {
    const res = await callTool("get_subnet_concentration_history", {
      netuid: 7,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.window, "30d");
    assert.equal(out.point_count, 0);
    assert.equal(out.days_covered, 0);
    assert.deepEqual(out.points, []);
  });

  test("concentration tools reject invalid window params", async () => {
    const res = await callTool("get_subnet_concentration_history", {
      netuid: 7,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window must be one of/);
  });

  test("get_subnet_turnover returns schema-stable empty on a cold store", async () => {
    const res = await callTool("get_subnet_turnover", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.window, "30d");
    assert.equal(out.comparable, false);
    assert.equal(out.validator_retention, null);
    assert.equal(out.stability_score, null);
  });

  // neuron_daily's D1 write path is retired (#4772) and the table is dropped
  // in production, so get_subnet_turnover always returns the schema-stable
  // comparable:false scorecard (buildTurnover([], netuid, {window,
  // startDate:null, endDate:null})) -- covered by "returns schema-stable
  // empty on a cold store" above; validator-churn row-shaping is still covered
  // directly against the pure builder in tests/turnover.test.ts.

  test("get_subnet_turnover rejects an invalid window", async () => {
    const res = await callTool("get_subnet_turnover", {
      netuid: 7,
      window: "400d",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /is not a supported window/);
  });

  test("get_subnet_turnover accepts the all window with an empty scorecard", async () => {
    const res = await callTool("get_subnet_turnover", {
      netuid: 9,
      window: "all",
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "all");
    assert.equal(out.comparable, false);
    assert.equal(out.validator_retention, null);
  });

  test("get_subnet_turnover omits changes detail unless changes=true", async () => {
    const res = await callTool("get_subnet_turnover", {
      netuid: 9,
      window: "30d",
    });
    assert.equal("changes" in res.body.result.structuredContent, false);
  });

  test("get_subnet_turnover with changes=true returns schema-stable empty detail on a cold store", async () => {
    const res = await callTool("get_subnet_turnover", {
      netuid: 7,
      changes: true,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.comparable, false);
    assert.deepEqual(out.changes.validators_entered, []);
    assert.deepEqual(out.changes.validators_exited, []);
    assert.deepEqual(out.changes.uid_reassignments, []);
  });

  // account_events/neuron_daily row-shaping for the changes=true detail
  // (entered/exited validators, UID reassignments) is covered directly
  // against the pure builders (buildTurnoverChanges/turnoverChangeDetail) in
  // tests/turnover.test.ts -- see "with changes=true returns schema-stable
  // empty detail on a cold store" above for this tool's now-only-reachable path.

  test("get_subnet_turnover rejects a non-boolean changes flag", async () => {
    const res = await callTool("get_subnet_turnover", {
      netuid: 7,
      changes: "true",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /changes.*boolean/);
  });

  test("get_subnet_yield returns schema-stable empty on a cold store", async () => {
    const res = await callTool("get_subnet_yield", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.neuron_count, 0);
    assert.equal(out.subnet_yield, null);
    assert.deepEqual(out.neurons, []);
  });

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_subnet_yield always returns the schema-stable empty
  // card (buildSubnetYield([], netuid)) -- covered by "returns schema-stable
  // empty on a cold store" above; per-UID yield row-shaping is still covered
  // directly against the pure builder in tests/subnet-yield.test.ts.

  test("the store-backed tools degrade to schema-stable empty payloads when the store is cold", async () => {
    const meta = await callTool("get_subnet_metagraph", { netuid: 7 });
    assert.equal(meta.body.result.isError, false);
    assert.equal(meta.body.result.structuredContent.neuron_count, 0);
    assert.deepEqual(meta.body.result.structuredContent.neurons, []);

    const vals = await callTool("list_subnet_validators", { netuid: 7 });
    assert.equal(vals.body.result.structuredContent.validator_count, 0);

    const neuron = await callTool("get_neuron", { netuid: 7, uid: 0 });
    assert.equal(neuron.body.result.structuredContent.neuron, null);

    const traj = await callTool("get_subnet_trajectory", { netuid: 7 });
    assert.equal(traj.body.result.structuredContent.point_count, 0);
  });

  test("get_subnet_uptime returns schema-stable empty surfaces on a cold store", async () => {
    const res = await callTool("get_subnet_uptime", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.window, "90d");
    assert.deepEqual(out.surfaces, []);
  });

  test("get_subnet_health_trends returns schema-stable empty windows on a cold store", async () => {
    const res = await callTool("get_subnet_health_trends", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.deepEqual(out.windows["7d"].surfaces, []);
    assert.deepEqual(out.windows["30d"].surfaces, []);
  });

  test("get_health_trends returns schema-stable empty windows on a cold store", async () => {
    const res = await callTool("get_health_trends", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.schema_version, 1);
    assert.equal(out.windows["7d"].subnet_count, 0);
    assert.deepEqual(out.windows["7d"].subnets, []);
    assert.equal(out.windows["30d"].subnet_count, 0);
    assert.deepEqual(out.windows["30d"].subnets, []);
  });

  test("get_health_trends narrows to one window when asked (#9989)", async () => {
    // This tool took NO arguments and returned ~487 KB -- not bad defaults,
    // no lever at all, because the route it mirrors had no query parameters
    // either. Both now do, and the tool's input schema is DERIVED from the
    // route's query schema rather than declared a second time (#9986).
    const res = await callTool("get_health_trends", { window: "7d" });
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(Object.keys(res.body.result.structuredContent.windows), [
      "7d",
    ]);
  });

  test("get_health_trends pages the subnets and forgives a bad limit", async () => {
    // The other half of the asymmetry: a limit/offset that the inputSchema
    // would reject still reaches the handler (tools/call does not enforce it),
    // and must degrade to a usable page rather than erroring -- the same
    // reasoning clampLimit's own comment records.
    for (const args of [
      { window: "7d", limit: 2, offset: 1 },
      { window: "7d", limit: 0, offset: -5 },
      { window: "7d", limit: "nonsense", offset: "nonsense" },
    ] as Row[]) {
      const res = await callTool("get_health_trends", args);
      assert.equal(res.body.result.isError, false, JSON.stringify(args));
      assert.deepEqual(
        Object.keys(res.body.result.structuredContent.windows),
        ["7d"],
        JSON.stringify(args),
      );
    }
  });

  test("get_health_trends rejects a window the route does not serve", async () => {
    // The zod input schema is the gate: an enum the route does not offer must
    // fail before the handler, not resolve to "every window" silently.
    const res = await callTool("get_health_trends", { window: "90d" });
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
  });

  test("get_network_health returns unknown when the live store is cold", async () => {
    const res = await callTool("get_network_health", {});
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.scope, "operational");
    assert.equal(out.health_source, "unavailable");
    assert.equal(out.global.surface_count, 0);
    assert.deepEqual(out.subnets, []);
  });

  test("get_network_health narrows by netuid and status (#10014)", async () => {
    // This took NO arguments at all and returned every subnet's health row.
    const kv = {
      generated_at: "2026-06-11T00:00:00.000Z",
      last_run_at: FRESH_RUN,
      health_source: "live-cron-prober",
      summary: {
        surface_count: 3,
        status_counts: { ok: 1, degraded: 0, failed: 2, unknown: 0 },
      },
      subnets: [
        { netuid: 1, status: "ok", surface_count: 1, ok_count: 1 },
        { netuid: 2, status: "failed", surface_count: 1, ok_count: 0 },
        { netuid: 3, status: "failed", surface_count: 1, ok_count: 0 },
      ],
    };
    const ids = async (args: Row) => {
      const res = await callTool("get_network_health", args, {
        deps: makeDeps({}, { "health:current": kv }),
      });
      assert.equal(res.body.result.isError, false, JSON.stringify(args));
      return (res.body.result.structuredContent.subnets as Row[]).map(
        (r: Row) => r.netuid,
      );
    };
    // No early-out on an empty result: a test that returns when the fixture
    // produced nothing asserts nothing, and would keep passing if the filter
    // silently dropped every row. Fail loudly instead.
    const all = await ids({});
    assert.deepEqual(all, [1, 2, 3], "the KV overlay must reach the tool");
    assert.deepEqual(await ids({ status: "failed" }), [2, 3]);
    assert.deepEqual(await ids({ netuid: 2 }), [2]);
  });

  test("get_network_health refuses a status the health model does not define", async () => {
    const res = await callTool("get_network_health", { status: "exploded" });
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
  });

  test("get_network_health overlays the live KV rollup", async () => {
    const globalLiveKv = {
      generated_at: "2026-06-11T00:00:00.000Z",
      last_run_at: FRESH_RUN,
      health_source: "live-cron-prober",
      summary: {
        surface_count: 58,
        status_counts: { ok: 57, degraded: 1, failed: 0, unknown: 0 },
      },
      subnets: [{ netuid: 0, status: "ok", surface_count: 2, ok_count: 2 }],
    };
    const deps = makeDeps({}, { "health:current": globalLiveKv });
    const res = await callTool("get_network_health", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.health_source, "live-cron-prober");
    assert.equal(out.operational_observed_at, FRESH_RUN);
    assert.equal(out.global.surface_count, 58);
    assert.equal(out.subnets[0].netuid, 0);
  });

  test("get_network_health payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_network_health");
    const globalLiveKv = {
      last_run_at: FRESH_RUN,
      summary: { surface_count: 1, status_counts: { ok: 1 } },
      // The per-subnet counts a live rollup always carries (verified against
      // GET /api/v1/health). Deriving this tool's schema from
      // HealthSummaryArtifactSchema (#9796) made them required; the two-key
      // stub only ever satisfied the open object the copy published.
      subnets: [
        {
          netuid: 0,
          name: "root",
          status: "ok",
          surface_count: 8,
          ok_count: 8,
          degraded_count: 0,
          failed_count: 0,
          unknown_count: 0,
        },
      ],
    };
    const deps = makeDeps({}, { "health:current": globalLiveKv });
    const res = await callTool("get_network_health", {}, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("get_health_history serves a dated snapshot with list-query filters", async () => {
    const deps = makeDeps({
      [`/metagraph/health/history/${HEALTH_HISTORY_BLOB.date}.json`]:
        HEALTH_HISTORY_BLOB,
    });
    const res = await callTool(
      "get_health_history",
      {
        date: HEALTH_HISTORY_BLOB.date,
        netuid: 7,
        limit: 10,
      },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.date, HEALTH_HISTORY_BLOB.date);
    assert.equal(out.surfaces.length, 1);
    assert.equal(out.surfaces[0].netuid, 7);
  });

  test("get_health_history rejects malformed dates", async () => {
    const res = await callTool("get_health_history", { date: "June" });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /date must be a YYYY-MM-DD day/,
    );
  });

  test("get_health_history rejects invalid sort fields", async () => {
    const deps = makeDeps({
      [`/metagraph/health/history/${HEALTH_HISTORY_BLOB.date}.json`]:
        HEALTH_HISTORY_BLOB,
    });
    const res = await callTool(
      "get_health_history",
      { date: HEALTH_HISTORY_BLOB.date, sort: "not_a_field" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("get_health_history surfaces not_found when the dated artifact is absent", async () => {
    const res = await callTool("get_health_history", {
      date: HEALTH_HISTORY_BLOB.date,
    });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /No resource at the requested identifier/,
    );
  });

  test("get_health_history maps loader not_found when artifact data is empty", async () => {
    const path = `/metagraph/health/history/${HEALTH_HISTORY_BLOB.date}.json`;
    const deps = {
      ...makeDeps(),
      readArtifact(_env: unknown, artifactPath: string) {
        if (artifactPath === path) {
          return Promise.resolve({ ok: true, data: null, source: "test" });
        }
        return makeDeps().readArtifact(_env, artifactPath);
      },
    };
    const res = await callTool(
      "get_health_history",
      { date: HEALTH_HISTORY_BLOB.date },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /No health-history snapshot/);
  });

  test("get_health_history callTool rethrows unexpected readArtifact failures", async () => {
    const deps = {
      ...makeDeps({
        [`/metagraph/health/history/${HEALTH_HISTORY_BLOB.date}.json`]:
          HEALTH_HISTORY_BLOB,
      }),
      readArtifact() {
        return Promise.reject(new Error("kaboom"));
      },
    };
    const res = await callTool(
      "get_health_history",
      { date: HEALTH_HISTORY_BLOB.date },
      { deps },
    );
    assert.equal(res.body.error?.message || res.body.result?.isError, true);
  });

  test("get_health_history handler rethrows unexpected loader failures", async () => {
    const tool = MCP_TOOLS.find((t) => t.name === "get_health_history");
    await assert.rejects(
      () =>
        tool!.handler(
          { date: HEALTH_HISTORY_BLOB.date },
          {
            env: {} as unknown as Env,
            readArtifact: async () => {
              throw new Error("kaboom");
            },
          },
        ),
      /kaboom/,
    );
  });

  test("get_health_history handler maps healthHistoryMcp loader errors", async () => {
    const tool = MCP_TOOLS.find((t) => t.name === "get_health_history");
    const err = healthHistoryMcp.healthHistoryMcpError(
      "invalid_params",
      "bad filter",
    );
    const spy = vi
      .spyOn(healthHistoryMcp, "loadHealthHistory")
      .mockRejectedValue(err);
    try {
      await assert.rejects(
        () =>
          tool!.handler(
            { date: HEALTH_HISTORY_BLOB.date },
            { env: {} as unknown as Env },
          ),
        (thrown: Row) => {
          assert.equal(thrown.toolError, true);
          assert.equal(thrown.code, "invalid_params");
          assert.match(thrown.message, /bad filter/);
          return true;
        },
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("get_health_history payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_health_history");
    const deps = makeDeps({
      [`/metagraph/health/history/${HEALTH_HISTORY_BLOB.date}.json`]:
        HEALTH_HISTORY_BLOB,
    });
    const res = await callTool(
      "get_health_history",
      { date: HEALTH_HISTORY_BLOB.date },
      { deps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  // surface_uptime_daily's D1 write path is retired (#4772) and the table is
  // dropped in production, so get_health_trends always resolves over the
  // schema-stable empty windows on a tier miss -- a store mock, if bound, is
  // never queried. Real Postgres-tier wiring (byte-identical marker
  // round-trip) is covered by "MCP health-tier analytics tools — Postgres
  // tier wiring" below; the empty-shape outcome is covered by "returns
  // schema-stable empty windows on a cold store" above.

  test("get_chain_calls returns schema-stable empty calls on a cold store", async () => {
    const res = await callTool("get_chain_calls", { window: "7d" });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.call_count, 0);
    assert.deepEqual(out.calls, []);
  });

  // #9536: a call_module scope is DECLINED (the lane does not precompute an
  // unbounded value space, and filtering the stored top-N would answer with an
  // authoritative-looking empty slice -- AdminUtils and Sudo are nowhere near
  // the top by count). Declining is right; rendering the decline as
  // total_extrinsics: 0 is not. Measured live: call_module "AdminUtils"
  // reported zero over a 30d window in which get_governance_config_changes
  // listed four AdminUtils extrinsics.
  test("get_chain_calls labels a declined call_module scope instead of reporting zero", async () => {
    const scoped = await callTool("get_chain_calls", {
      window: "7d",
      call_module: "AdminUtils",
    });
    const out = scoped.body.result.structuredContent;
    assert.equal(out.call_count, 0);
    assert.equal(
      out.degraded?.reason,
      "call_module_scope_not_precomputed",
      "a declined scope must not read as a measurement of zero",
    );

    // An UNSCOPED empty is a real measurement and must stay unlabelled --
    // marking it would make every cold read look like a declined one.
    const unscoped = await callTool("get_chain_calls", { window: "7d" });
    assert.equal(unscoped.body.result.structuredContent.call_count, 0);
    assert.equal(
      unscoped.body.result.structuredContent.degraded,
      undefined,
      "an unscoped zero is measured, not declined",
    );
  });

  test("get_chain_calls rejects invalid window and group_by params", async () => {
    const window = await callTool("get_chain_calls", { window: "90d" });
    assert.equal(window.body.result.isError, true);
    const groupBy = await callTool("get_chain_calls", { group_by: "bogus" });
    assert.equal(groupBy.body.result.isError, true);
  });

  // D1 fully eliminated (2026-07-16): extrinsics' D1 write path is retired
  // (#4772) and the table is dropped in production, so get_chain_calls now
  // goes tryDataApiTier -> buildChainCalls({...}) on any miss/outage, never
  // a live store read. This mocks the Postgres tier by running the same pure
  // builder over the caller's own window/group_by query params, so the
  // mocked response is byte-identical to what production would actually
  // serve.
  function chainCallsPostgresEnv({ total, rows }: Row) {
    // The extrinsics family's projection, keyed by group_by the way
    // transfer-pairs is keyed by sort.
    return projectionEnv("chain-calls", () => ({
      total,
      groups: { module: rows, module_function: rows },
    }));
  }

  test("get_chain_calls aggregates extrinsic rows with honest shares", async () => {
    const res = await callTool(
      "get_chain_calls",
      { window: "30d", limit: 2 },
      chainCallsPostgresEnv({
        total: 120,
        rows: [
          { call_module: "SubtensorModule", count: 60 },
          { call_module: "Balances", count: 30 },
        ],
      }),
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total_extrinsics, 120);
    assert.equal(out.calls[0].share, 0.5);
  });

  test("get_chain_calls uses the certified module denominator and known-empty module coverage", async () => {
    const groups = {
      module: [{ call_module: "Balances", count: 3 }],
      module_function: [
        { call_module: "Balances", call_function: "transfer", count: 3 },
      ],
    };
    const artifact = {
      schema_version: 1,
      windows: { "7d": { total: 80, groups } },
      module_windows: [
        { module: "Balances", windows: { "7d": { total: 3, groups } } },
      ],
      empty_module_windows: {
        "7d": { total: 0, groups: { module: [], module_function: [] } },
      },
    };
    for (const call_module of ["Balances", "UnknownModule"]) {
      const res = await callTool(
        "get_chain_calls",
        { window: "7d", group_by: "module_function", call_module, limit: 3 },
        { env: archiveEnv(artifact) as unknown as Row },
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.total_extrinsics, call_module === "Balances" ? 3 : 0);
      assert.equal(out.calls.length, call_module === "Balances" ? 1 : 0);
      assert.equal(out.degraded, undefined);
      if (out.calls.length) assert.equal(out.calls[0].share, 1);
    }
  });

  test("get_chain_calls rejects an over-long call_module", async () => {
    const res = await callTool(
      "get_chain_calls",
      { call_module: "x".repeat(101) },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /call_module/i);
  });

  test("a call_module scope declines when the calls artifact lacks module coverage", async () => {
    // Read the envelope to establish scope coverage before selecting a cell.
    const archive = archiveEnv({
      schema_version: 1,
      windows: {
        "7d": {
          total: 80,
          groups: {
            module: [{ call_module: "SubtensorModule", count: 50 }],
            module_function: [
              {
                call_module: "SubtensorModule",
                call_function: "add_stake",
                count: 50,
              },
            ],
          },
        },
      },
    });
    const res = await callTool(
      "get_chain_calls",
      {
        window: "7d",
        group_by: "module_function",
        call_module: "SubtensorModule",
        limit: 3,
      },
      { env: archive as unknown as Row },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(archive.keys, ["metagraph/projections/chain-calls.json"]);
    assert.equal(out.total_extrinsics, 0, "no unscoped total under a scope");
    assert.deepEqual(out.calls, []);
    assert.equal(out.degraded?.reason, "call_module_scope_not_precomputed");

    // The SAME projection answers the unscoped question, so the decline above
    // is the scope and not a broken fixture.
    const unscoped = await callTool(
      "get_chain_calls",
      { window: "7d", group_by: "module_function", limit: 3 },
      {
        env: archiveEnv({
          schema_version: 1,
          windows: {
            "7d": {
              total: 80,
              groups: {
                module_function: [
                  {
                    call_module: "SubtensorModule",
                    call_function: "add_stake",
                    count: 50,
                  },
                ],
              },
            },
          },
        }) as unknown as Row,
      },
    );
    const open = unscoped.body.result.structuredContent;
    assert.equal(open.group_by, "module_function");
    assert.equal(open.total_extrinsics, 80);
    assert.equal(open.calls[0].share, 0.625);
  });
  test("get_registry_leaderboards returns boards from committed profiles", async () => {
    const res = await callTool(
      "get_registry_leaderboards",
      { limit: 5 },
      { deps: liveAnalyticsDeps },
    );
    const out = res.body.result.structuredContent;
    assert.ok(typeof out.boards === "object");
    assert.ok(Object.keys(out.boards).length > 0);
  });

  describe("MCP get_domain_summary", () => {
    const domainDeps = makeDeps({
      "/metagraph/subnets.json": {
        subnets: [
          { netuid: 1, categories: ["inference"], derived_categories: [] },
          {
            netuid: 2,
            categories: [],
            derived_categories: ["inference", "agents"],
          },
        ],
      },
      "/metagraph/economics.json": {
        subnets: [
          // #9051: alpha_price_tao at 1 keeps this rollup's arithmetic
          // while running through the TAO-pricing path.
          {
            netuid: 1,
            total_stake_alpha: 100,
            alpha_price_tao: 1,
            emission_share: 0.4,
          },
          {
            netuid: 2,
            total_stake_alpha: 50,
            alpha_price_tao: 1,
            emission_share: 0.1,
          },
        ],
      },
    });

    test("with domain returns that tag's own rollup", async () => {
      const res = await callTool(
        "get_domain_summary",
        { domain: "inference" },
        { deps: domainDeps },
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.domain, "inference");
      assert.deepEqual(out.netuids, [1, 2]);
      assert.equal(out.subnet_count, 2);
      assert.equal(out.total_stake_tao, 150);
      assert.equal(out.total_emission_share, 0.5);
    });

    test("a domain tag with no member subnets returns a schema-stable empty rollup", async () => {
      const res = await callTool(
        "get_domain_summary",
        { domain: "security" },
        { deps: domainDeps },
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.subnet_count, 0);
      assert.deepEqual(out.netuids, []);
      assert.equal(out.emission_concentration, null);
    });

    test("without domain returns every tag's rollup", async () => {
      const res = await callTool(
        "get_domain_summary",
        {},
        { deps: domainDeps },
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.domain_count, DOMAIN_TAGS.length);
      assert.equal(out.domains.length, DOMAIN_TAGS.length);
      const inference = out.domains.find((d: Row) => d.domain === "inference");
      assert.equal(inference.subnet_count, 2);
    });

    test("rejects an unknown domain tag", async () => {
      const res = await callTool(
        "get_domain_summary",
        { domain: "not-a-real-tag" },
        { deps: domainDeps },
      );
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /domain/);
    });

    // A genuinely absent subnets index degrades via loadOptionalArtifact
    // (never throws); economics.json still needs to be *present but empty*
    // here since loadEconomicsSubnetRows' own R2 fallback uses
    // loadArtifactData (throws not_found on a truly missing artifact) --
    // mirrors find_subnet_opportunities' own cold-economics fixture shape.
    test("degrades to an empty overview when the subnets index is missing and economics is empty", async () => {
      const res = await callTool(
        "get_domain_summary",
        {},
        { deps: makeDeps({ "/metagraph/economics.json": {} }) },
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.domain_count, DOMAIN_TAGS.length);
      for (const entry of out.domains) {
        assert.equal(entry.subnet_count, 0);
      }
    });
  });

  test("compare_subnets composes health-only dimensions", async () => {
    const res = await callTool(
      "compare_subnets",
      { netuids: [1, 7], dimensions: ["health"] },
      { deps: liveAnalyticsDeps },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.requested_netuids, [1, 7]);
    assert.deepEqual(out.dimensions, ["health"]);
    assert.equal(out.subnets.length, 2);
    for (const subnet of out.subnets) {
      assert.equal("health" in subnet, true);
      assert.equal("structure" in subnet, false);
    }
  });

  // compare_subnets doesn't fit the generic marker-passthrough Postgres-tier
  // contract used elsewhere: handleCompare has no single D1 route to
  // forward, so its health dimension synthesizes its own internal
  // /api/v1/internal/compare-health request (netuids only, no dimensions --
  // structure/economics never touch D1/Postgres, they're registry+
  // economics-tier reads) and only when the health dimension is requested.
  // The DATA_API response also isn't returned verbatim: composeCompareData
  // folds it down to surface_count/ok_count/avg_latency_ms per netuid, so
  // there's no top-level `marker` field to assert on -- same two-test
  // contract as the shared CASES loops, adapted to that shape.
  test("compare_subnets: the health dimension groups surface_status in the live store", async () => {
    // WAS an assertion on "/api/v1/internal/compare-health?netuids=7" -- a
    // request METAGRAPH_HEALTH_SOURCE cannot make: it reads "d1" and is absent
    // from FORWARDABLE_TIER_FLAGS, and DATA_API does not implement that route
    // anyway. So compare_subnets served `health: null` for every subnet while
    // this test read a health block straight back out of its own mock.
    //
    // The dimension is a GROUP BY over surface_status in the store MCP already
    // reads for every other health surface, filtered to the asked netuids -- so
    // the extra row below must not appear.
    const tier = forbiddenDataApi();
    pg.control.answers = [
      {
        match: /FROM surface_status/i,
        rows: [
          { netuid: 7, surface_count: 9, ok_count: 8, avg_latency_ms: 55 },
          { netuid: 31, surface_count: 4, ok_count: 1, avg_latency_ms: 900 },
        ],
      },
    ];
    const res = await callTool(
      "compare_subnets",
      { netuids: [7], dimensions: ["health"] },
      { deps: liveAnalyticsDeps, env: { ...pgMockEnv(), ...tier } },
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(tier.paths, [], "the health flag forwards nothing");
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.subnets[0].health, {
      surface_count: 9,
      ok_count: 8,
      avg_latency_ms: 55,
    });
    assert.equal(out.subnets.length, 1, "netuid 31 was not asked for");
  });

  test("compare_subnets: health and economics compose from two different stores", async () => {
    // The composition is the claim: health comes from the live store, economics
    // from the economics artifact, and asking for both must not cost either.
    const tier = forbiddenDataApi();
    pg.control.answers = [
      {
        match: /FROM surface_status/i,
        rows: [
          { netuid: 7, surface_count: 9, ok_count: 8, avg_latency_ms: 55 },
        ],
      },
    ];
    const res = await callTool(
      "compare_subnets",
      { netuids: [7], dimensions: ["health", "economics"] },
      { deps: liveAnalyticsDeps, env: { ...pgMockEnv(), ...tier } },
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(tier.paths, []);
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.subnets[0].health, {
      surface_count: 9,
      ok_count: 8,
      avg_latency_ms: 55,
    });
    assert.ok(out.subnets[0].economics);
  });

  // D1 fully eliminated (2026-07-17): surface_status is Postgres-only now, so
  // a Postgres-tier failure here falls through to loadCompareSubnets's own
  // schema-stable healthRows: [] (never a live store read) -- composeCompareData
  // then folds that into health: null for every requested subnet (no matching
  // row in an empty healthByNetuid map).
  test("compare_subnets: health dimension flag=postgres falls back to the schema-stable empty health on DATA_API failure", async () => {
    const env = {
      METAGRAPH_HEALTH_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await callTool(
      "compare_subnets",
      { netuids: [7], dimensions: ["health"] },
      { deps: liveAnalyticsDeps, env },
    );
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.equal(out.subnets[0].health, null);
  });

  test("compare_subnets: non-health dimensions never attempt Postgres even when flag=postgres", async () => {
    let dataApiCalled = false;
    const env = {
      METAGRAPH_HEALTH_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          dataApiCalled = true;
          return Response.json({ rows: [] });
        },
      },
    };
    const res = await callTool(
      "compare_subnets",
      { netuids: [7], dimensions: ["structure"] },
      { deps: liveAnalyticsDeps, env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(dataApiCalled, false);
  });

  test("get_global_incidents returns empty summary on a cold store", async () => {
    const res = await callTool("get_global_incidents", { window: "7d" });
    const out = res.body.result.structuredContent;
    assert.equal(out.window, "7d");
    assert.equal(out.summary.incident_count, 0);
    assert.deepEqual(out.surfaces, []);
  });

  test("get_global_incidents filters by netuid over the incident rows it derived", async () => {
    // WAS answered by a DATA_API double returning ready-made `surfaces` with an
    // `incident_count` each -- a shape the reader does not produce and the flag
    // could not have fetched. The rows below are what surface_checks actually
    // yields: one row per failure RUN, grouped by (netuid, surface_key), with
    // started_at/ended_at/failed_samples. The surface list and its counts are
    // derived from those.
    const tier = forbiddenDataApi();
    const started = Date.now() - 3_600_000;
    pg.control.answers = [
      {
        match: /FROM grouped/i,
        rows: [
          {
            netuid: 7,
            surface_id: "a",
            surface_key: "a",
            started_at: started,
            ended_at: started + 60_000,
            failed_samples: 2,
          },
          {
            netuid: 31,
            surface_id: "b",
            surface_key: "b",
            started_at: started,
            ended_at: started + 60_000,
            failed_samples: 3,
          },
        ],
      },
    ];
    const res = await callTool(
      "get_global_incidents",
      { netuid: 7 },
      { env: { ...pgMockEnv(), ...tier } },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(tier.paths, [], "the health flag forwards nothing");
    assert.equal(out.returned, 1);
    assert.equal(out.surfaces.length, 1);
    assert.equal(out.surfaces[0].netuid, 7);
  });

  test("get_global_incidents pages the derived surfaces with limit/cursor", async () => {
    const started = Date.now() - 3_600_000;
    const rows = [
      {
        netuid: 7,
        surface_id: "a",
        surface_key: "a",
        started_at: started,
        ended_at: started + 60_000,
        failed_samples: 2,
      },
      {
        netuid: 31,
        surface_id: "b",
        surface_key: "b",
        started_at: started,
        ended_at: started + 60_000,
        failed_samples: 3,
      },
    ];
    pg.control.answers = [{ match: /FROM grouped/i, rows }];
    const env = { ...pgMockEnv() };
    const res = await callTool(
      "get_global_incidents",
      { sort: "netuid", order: "desc", limit: 1 },
      { env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.total, 2);
    assert.equal(out.surfaces[0].netuid, 31);
    assert.equal(out.next_cursor, 1);

    pg.control.answers = [{ match: /FROM grouped/i, rows }];
    const nextPage = await callTool(
      "get_global_incidents",
      { sort: "netuid", order: "desc", limit: 1, cursor: out.next_cursor },
      { env },
    );
    const nextOut = nextPage.body.result.structuredContent;
    assert.equal(nextOut.surfaces[0].netuid, 7);
    assert.equal(nextOut.next_cursor, null);
  });

  test("get_global_incidents rejects an invalid limit", async () => {
    const res = await callTool("get_global_incidents", { limit: 0 });
    assert.equal(res.body.result.isError, true);
  });

  test("live analytics tools reject invalid window/board params", async () => {
    const uptime = await callTool("get_subnet_uptime", {
      netuid: 7,
      window: "30d",
    });
    assert.equal(uptime.body.result.isError, true);

    const incidents = await callTool("get_global_incidents", { window: "90d" });
    assert.equal(incidents.body.result.isError, true);

    const compare = await callTool("compare_subnets", {
      netuids: [],
    });
    assert.equal(compare.body.result.isError, true);

    const dimensions = await callTool("compare_subnets", {
      netuids: [1],
      dimensions: ["bogus"],
    });
    assert.equal(dimensions.body.result.isError, true);

    const board = await callTool("get_registry_leaderboards", {
      board: "not-a-board",
    });
    assert.equal(board.body.result.isError, true);
  });

  // surface_uptime_daily / surface_status' D1 write paths are retired
  // (#4772) and their tables are dropped in production, so
  // get_subnet_uptime / get_subnet_health_trends / get_subnet_health_percentiles
  // always resolve over the schema-stable empty shape on a tier miss -- a D1
  // mock, if bound, is never queried. Real Postgres-tier wiring (byte-identical
  // marker round-trip) is covered by "MCP health-tier analytics tools —
  // Postgres tier wiring" below; the empty-shape outcome is covered by the
  // "a cold store" tests already in this describe block.

  test("get_subnet_health_percentiles returns schema-stable empty surfaces (default 7d) on a cold store", async () => {
    const res = await callTool("get_subnet_health_percentiles", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d");
    assert.deepEqual(out.surfaces, []);
  });

  test("get_subnet_health_percentiles rejects an invalid window", async () => {
    const res = await callTool(
      "get_subnet_health_percentiles",
      { netuid: 7, window: "99d" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  // surface_checks' D1 write path is retired (#4772) and the table is
  // dropped in production, so get_subnet_health_incidents always resolves
  // over the schema-stable empty shape on a tier miss -- a store mock, if bound,
  // is never queried. Real Postgres-tier wiring (byte-identical marker
  // round-trip) is covered by "MCP health-tier analytics tools — Postgres
  // tier wiring" below; the empty-shape outcome is covered by the "a cold store"
  // test right below.

  test("get_subnet_health_incidents returns schema-stable empty surfaces (default 7d) on a cold store", async () => {
    const res = await callTool("get_subnet_health_incidents", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.window, "7d");
    assert.deepEqual(out.surfaces, []);
  });

  test("get_subnet_health_incidents rejects an invalid window", async () => {
    const res = await callTool(
      "get_subnet_health_incidents",
      { netuid: 7, window: "99d" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  test("get_registry_leaderboards can filter to one board", async () => {
    const res = await callTool(
      "get_registry_leaderboards",
      { board: "healthiest", limit: 2 },
      { deps: liveAnalyticsDeps },
    );
    const out = res.body.result.structuredContent;
    assert.ok(out.boards.healthiest);
    assert.equal("fastest-rpc" in out.boards, false);
  });

  // surface_status' D1 write path is retired (#4772) and the table is
  // dropped in production, so the health dimension always folds down to
  // health: null per subnet (loadCompareSubnets's healthRows: [] on a tier
  // miss) -- a store mock, if bound, is never queried. structure/economics
  // aren't D1-sourced (registry artifact + live economics KV), so those stay
  // real.
  test("compare_subnets defaults to all dimensions and uses live economics KV", async () => {
    const deps = {
      ...liveAnalyticsDeps,
      readHealthKv: makeDeps(
        {},
        {
          "health:meta": { last_run_at: FRESH_RUN },
          "economics:current": ECON_BLOB,
        },
      ).readHealthKv,
    };
    const res = await callTool(
      "compare_subnets",
      { netuids: [1, 7] },
      {
        deps,
        env: { METAGRAPH_CONTRACT_VERSION: "test-contract" },
      },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.dimensions, ["structure", "economics", "health"]);
    assert.equal(out.subnets[1].structure.completeness_score, 70);
    assert.equal(out.subnets[1].economics.open_slots, 3);
    assert.equal(out.subnets[1].health, null);
    assert.equal(out.observed_at, FRESH_RUN);
  });

  // surface_checks' D1 write path is retired (#4772) and the table is
  // dropped in production, so get_global_incidents always resolves over the
  // schema-stable empty summary on a tier miss -- a store mock, if bound, is
  // never queried. Real Postgres-tier wiring (byte-identical marker
  // round-trip) is covered by "MCP health-tier analytics tools — Postgres
  // tier wiring" below; the empty-shape outcome is covered by "returns empty
  // summary on a cold store" above.

  test("get_feed requires kind and rejects an unknown one", async () => {
    const missing = await callTool("get_feed", {});
    assert.equal(missing.body.result.isError, true);
    assert.match(missing.body.result.content[0].text, /kind.*required/);

    const bogus = await callTool("get_feed", { kind: "bogus" });
    assert.equal(bogus.body.result.isError, true);
  });

  test("get_feed requires netuid for kind subnet and rejects it otherwise", async () => {
    const noNetuid = await callTool("get_feed", { kind: "subnet" });
    assert.equal(noNetuid.body.result.isError, true);
    assert.match(noNetuid.body.result.content[0].text, /netuid.*required/);

    const strayNetuid = await callTool("get_feed", {
      kind: "registry",
      netuid: 7,
    });
    assert.equal(strayNetuid.body.result.isError, true);
    assert.match(
      strayNetuid.body.result.content[0].text,
      /netuid.*only used when kind is `subnet`/,
    );
  });

  test("get_feed kind=registry returns items from the changelog artifact", async () => {
    const feedDeps = makeDeps({
      "/metagraph/changelog.json": {
        generated_at: "2026-06-15T00:00:00.000Z",
        summary: {},
        artifacts: { added: [], modified: [], removed: [] },
        subnets: {
          added: [{ netuid: 7, name: "Allways" }],
          removed: [],
          renamed: [],
        },
      },
    });
    const res = await callTool(
      "get_feed",
      { kind: "registry" },
      { deps: feedDeps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.kind, "registry");
    assert.equal(out.returned, 1);
    assert.equal(out.items[0].tags.includes("subnet"), true);
    assert.match(out.items[0].title, /Subnet 7 added/);
  });

  test("get_feed kind=registry degrades to an empty feed when the changelog artifact is missing", async () => {
    const res = await callTool(
      "get_feed",
      { kind: "registry" },
      { deps: makeDeps() },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 0);
    assert.deepEqual(out.items, []);
  });

  // get_feed's kind=incidents wires through the same loadGlobalIncidents
  // call get_global_incidents uses; surface_checks' D1 write path is retired
  // (#4772) and the table is dropped in production, so this always degrades
  // to an empty feed on a tier miss -- a store mock, if bound, is never queried.
  test("get_feed kind=incidents degrades to an empty feed on a Postgres-tier miss", async () => {
    const res = await callTool(
      "get_feed",
      { kind: "incidents" },
      { deps: makeDeps({}, { "health:meta": { last_run_at: FRESH_RUN } }) },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 0);
    assert.deepEqual(out.items, []);
  });

  test("get_feed kind=gaps returns items from the enrichment-queue artifact", async () => {
    const feedDeps = makeDeps({
      "/metagraph/review/enrichment-queue.json": {
        generated_at: "2026-06-15T00:00:00.000Z",
        queue: [
          {
            netuid: 7,
            name: "Allways",
            lane: "direct-submission",
            priority_score: 42,
            missing_kinds: ["openapi"],
            direct_submission_kinds: ["openapi"],
            recommended_action: "Submit an OpenAPI schema.",
          },
        ],
      },
    });
    const res = await callTool(
      "get_feed",
      { kind: "gaps" },
      { deps: feedDeps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.items[0].tags.includes("sn7"), true);
    assert.match(out.items[0].title, /SN7 Allways/);
  });

  test("get_feed kind=gaps degrades to an empty feed when the enrichment-queue artifact is missing", async () => {
    const res = await callTool(
      "get_feed",
      { kind: "gaps" },
      { deps: makeDeps() },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 0);
    assert.deepEqual(out.items, []);
  });

  // surface_checks' D1 write path is retired (#4772) and the table is
  // dropped in production, so the incidents half of kind=subnet's combined
  // feed always resolves empty on a tier miss -- a store mock, if bound, is
  // never queried. Only the registry-changelog half still carries a real
  // item.
  test("get_feed kind=subnet combines that subnet's registry changes with an empty incident feed", async () => {
    const feedDeps = makeDeps({
      "/metagraph/changelog.json": {
        generated_at: "2026-06-15T00:00:00.000Z",
        summary: {},
        artifacts: { added: [], modified: [], removed: [] },
        subnets: {
          added: [{ netuid: 7, name: "Allways" }],
          removed: [],
          renamed: [],
        },
      },
    });
    const res = await callTool(
      "get_feed",
      { kind: "subnet", netuid: 7 },
      { deps: feedDeps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.returned, 1);
    const tagSets = out.items.map((item: Row) => item.tags);
    assert.ok(tagSets.some((tags: string[]) => tags.includes("registry")));
    assert.ok(!tagSets.some((tags: string[]) => tags.includes("incident")));
  });

  test("get_feed filters by tag, since/until, and caps with limit", async () => {
    const feedDeps = makeDeps({
      "/metagraph/changelog.json": {
        generated_at: "2026-06-15T00:00:00.000Z",
        summary: {},
        artifacts: { added: [], modified: [], removed: [] },
        subnets: {
          added: [
            { netuid: 7, name: "Allways" },
            { netuid: 8, name: "Second" },
          ],
          removed: [],
          renamed: [],
        },
      },
    });
    const byTag = await callTool(
      "get_feed",
      { kind: "registry", tag: "sn9-does-not-exist" },
      { deps: feedDeps },
    );
    assert.equal(byTag.body.result.structuredContent.returned, 0);

    const limited = await callTool(
      "get_feed",
      { kind: "registry", limit: 1 },
      { deps: feedDeps },
    );
    assert.equal(limited.body.result.structuredContent.returned, 1);
    assert.equal(limited.body.result.structuredContent.filters.limit, 1);

    const windowed = await callTool(
      "get_feed",
      {
        kind: "registry",
        since: "2026-06-16",
        until: "2026-06-17",
      },
      { deps: feedDeps },
    );
    assert.equal(windowed.body.result.structuredContent.returned, 0);
  });

  test("get_feed rejects a malformed since/until/limit", async () => {
    const badSince = await callTool("get_feed", {
      kind: "registry",
      since: "not-a-date",
    });
    assert.equal(badSince.body.result.isError, true);

    const badUntil = await callTool("get_feed", {
      kind: "registry",
      until: "not-a-date",
    });
    assert.equal(badUntil.body.result.isError, true);

    const badLimit = await callTool("get_feed", {
      kind: "registry",
      limit: 0,
    });
    assert.equal(badLimit.body.result.isError, true);

    // tools/call does not enforce inputSchema types, so a non-string tag/
    // since/until must be rejected by the handler itself, not just a bad
    // string value.
    const nonStringSince = await callTool("get_feed", {
      kind: "registry",
      since: 123,
    });
    assert.equal(nonStringSince.body.result.isError, true);

    const nonStringTag = await callTool("get_feed", {
      kind: "registry",
      tag: 123,
    });
    assert.equal(nonStringTag.body.result.isError, true);
  });

  test("get_feed payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_feed");
    const feedDeps = makeDeps({
      "/metagraph/changelog.json": {
        generated_at: "2026-06-15T00:00:00.000Z",
        summary: {},
        artifacts: { added: [], modified: [], removed: [] },
        subnets: {
          added: [{ netuid: 7, name: "Allways" }],
          removed: [],
          renamed: [],
        },
      },
    });
    const res = await callTool(
      "get_feed",
      { kind: "registry" },
      { deps: feedDeps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("the D1 runner swallows a query error and a missing result set", async () => {
    // A bound DB whose .all() throws must be caught and yield an empty payload.
    const throwingEnv = {
      METAGRAPH_HEALTH_DB: {
        prepare: () => ({
          bind: () => ({
            all() {
              throw new Error("d1 unavailable");
            },
          }),
        }),
      },
    };
    const thrown = await callTool(
      "get_subnet_metagraph",
      { netuid: 7 },
      { env: throwingEnv },
    );
    assert.equal(thrown.body.result.isError, false);
    assert.equal(thrown.body.result.structuredContent.neuron_count, 0);

    // A result object with no `results` array falls back to [] (no throw).
    const noResultsEnv = {
      METAGRAPH_HEALTH_DB: {
        prepare: () => ({ bind: () => ({ all: () => Promise.resolve({}) }) }),
      },
    };
    const empty = await callTool(
      "get_subnet_metagraph",
      { netuid: 7 },
      { env: noResultsEnv },
    );
    assert.equal(empty.body.result.structuredContent.neuron_count, 0);
  });

  test("the data tools reject a negative netuid", async () => {
    for (const name of [
      "get_subnet_economics",
      "get_subnet_trajectory",
      "get_subnet_metagraph",
      "list_subnet_validators",
    ]) {
      const res = await callTool(name, { netuid: -1 }, {});
      assert.equal(
        res.body.result.isError,
        true,
        `${name} must reject netuid -1`,
      );
    }
  });
});

describe("MCP account tools (get_account + events + subnets)", () => {
  const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  // account_events/neurons' D1 write path is retired (#4772) and both tables
  // are dropped in production; get_account, get_account_events, and
  // get_account_subnets each now go tryDataApiTier -> buildAccountXxx(...)
  // on any miss/outage, never a live store read. accountPostgresEnv mirrors the
  // real DATA_API endpoint (workers/data-api.ts's own buildAccountSummary
  // call) by running the same pure builders directly, so the mocked response
  // is byte-identical to what production would actually serve.
  function accountPostgresEnv({
    agg = null,
    kinds = [],
    registrations = [],
    recent = [],
  }: Row = {}) {
    return {
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      METAGRAPH_NEURONS_SOURCE: "data-api",
      DATA_API: {
        fetch: async (request: Request) => {
          const url = new URL(request.url);
          if (url.pathname.endsWith("/subnets")) {
            return Response.json(buildAccountSubnets(registrations, SS58));
          }
          if (url.pathname.endsWith("/events")) {
            const limit = Number(url.searchParams.get("limit") ?? 100);
            const offset = Number(url.searchParams.get("offset") ?? 0);
            return Response.json(
              buildAccountEvents(recent, SS58, {
                limit,
                offset,
                nextCursor: null,
              }),
            );
          }
          return Response.json(
            buildAccountSummary(SS58, {
              agg,
              kinds,
              scanned: (agg as Row | null)?.c ?? 0,
              registrations,
              recent,
              activity: { tx_count: 0, last_tx_block: null, last_tx_at: null },
              modules: [],
            }),
          );
        },
      },
    };
  }

  // Marker-based Postgres-tier wiring (flag/URL/fallback) for get_account /
  // get_account_events / get_account_subnets is covered elsewhere in this
  // file; the empty-fallback shape is covered by "the account tools degrade
  // to schema-stable empty payloads when the store is cold" below.

  test("get_account_balance returns balance_tao from finney RPC", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        // SCALE AccountInfo (#6506): u32 nonce/consumers/providers/sufficients,
        // then free 2_000_000_000 + reserved 500_000_000 rao (u128 LE) = 2.5 TAO.
        result:
          "0x" +
          "00000000".repeat(4) +
          "00943577000000000000000000000000" +
          "0065cd1d000000000000000000000000",
      }),
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_account_balance", { ss58: SS58 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.ss58, SS58);
      assert.equal(out.balance_tao, 2.5);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_balance rejects a non-finney ss58 prefix", async () => {
    const res = await callTool(
      "get_account_balance",
      { ss58: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXc6TYeyZ1km1" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /finney/i);
  });

  test("get_account_balance returns balance_tao:null on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool("get_account_balance", { ss58: SS58 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.balance_tao, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_balance applies the RPC rate limiter before finney fetch", async () => {
    let limiterKey;
    let fetchCalled = false;
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error("should not fetch");
    };
    const env = {
      MCP_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      RPC_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          limiterKey = key;
          return { success: false };
        },
      },
    };
    try {
      const res = await callTool(
        "get_account_balance",
        { ss58: SS58 },
        { env },
      );
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /rate_limited/);
      assert.equal(limiterKey, "balance:mcp:anonymous");
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("the runtime-API tools apply the RPC rate limiter before any chain read", async () => {
    const orig = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error("should not fetch");
    };
    const keys: string[] = [];
    const env = {
      MCP_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      RPC_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          keys.push(key);
          return { success: false };
        },
      },
    };
    try {
      for (const [tool, args] of [
        [
          "get_swap_quote",
          { netuid: 1, direction: "tao_for_alpha", amount: "1" },
        ],
        [
          "get_stake_fee",
          {
            amount: "1",
            origin_coldkey: SS58,
            destination_hotkey: SS58,
            destination_netuid: 1,
          },
        ],
        ["get_account_baskets", { ss58: SS58 }],
        ["get_validator_basket_live", { hotkey: SS58 }],
        ["get_subnet_lending", { netuid: 1 }],
        ["get_account_lending", { ss58: SS58 }],
      ] as const) {
        const res = await callTool(tool, args, { env });
        assert.equal(res.body.result.isError, true, tool);
        assert.match(res.body.result.content[0].text, /rate_limited/, tool);
      }
      assert.deepEqual(keys, Array(6).fill("runtime-api:mcp:anonymous"));
      assert.equal(fetchCalled, false);
      // A refused argument spends nothing from the budget.
      const res = await callTool(
        "get_swap_quote",
        { netuid: 1, direction: "tao_for_alpha", amount: "-1" },
        { env },
      );
      assert.equal(res.body.result.isError, true);
      assert.equal(keys.length, 6);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("the runtime-API tools answer one block's read from the chain", async () => {
    const orig = globalThis.fetch;
    const answers: Record<string, string> = {
      SwapRuntimeApi_current_alpha_price: "0x06bc500000000000",
      SwapRuntimeApi_sim_swap_tao_for_alpha:
        "0x051b933b0000000095cd0afb2b000000fbae070000000000000000000000000000000000000000002250370600000000",
      StakeInfoRuntimeApi_get_stake_fee: "0x1027000000000000",
      BetaBasketRuntimeApi_get_root_basket_owed: "0x0000000000000000",
      BetaBasketRuntimeApi_get_root_basket_portfolio: "0x00",
      BetaBasketRuntimeApi_get_beta_portfolio: "0x00",
      BetaBasketRuntimeApi_get_root_basket_claim_previews: "0x00",
      BetaBasketRuntimeApi_get_validator_basket_summary: `0x${"11".repeat(32)}${"00".repeat(40)}00`,
      BetaBasketRuntimeApi_get_basket_trading_status:
        "0x0100201c00000000000000000000000000000000000000000000",
      BetaBasketRuntimeApi_get_beta_pricing: "0x00",
      LendingRuntimeApi_positions_of: "0x00",
      LendingRuntimeApi_longs_of: "0x00",
      LendingRuntimeApi_buy_longs_of: "0x00",
    };
    type Rpc = { id: number; method: string; params: unknown[] };
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Rpc | Rpc[];
      if (Array.isArray(body))
        return Response.json(
          body.map((call) => ({
            jsonrpc: "2.0",
            id: call.id,
            result: answers[call.params[0] as string],
          })),
        );
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result:
          body.method === "chain_getFinalizedHead"
            ? `0x${"ab".repeat(32)}`
            : { number: "0x92f8a2" },
      });
    }) as unknown as typeof fetch;
    const env = {
      RPC_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    try {
      const quote = await callTool(
        "get_swap_quote",
        { netuid: 1, direction: "tao_for_alpha", amount: "1000000000" },
        { env },
      );
      assert.equal(quote.body.result.structuredContent.spot_price, "5291014");
      const fee = await callTool(
        "get_stake_fee",
        {
          amount: "5",
          origin_coldkey: SS58,
          destination_hotkey: SS58,
          destination_netuid: 1,
        },
        { env },
      );
      assert.equal(fee.body.result.structuredContent.fee, "10000");
      const baskets = await callTool(
        "get_account_baskets",
        { ss58: SS58 },
        { env },
      );
      assert.equal(baskets.body.result.structuredContent.owed_tao, "0");
      const live = await callTool(
        "get_validator_basket_live",
        { hotkey: SS58 },
        { env },
      );
      assert.equal(live.body.result.structuredContent.block_number, 9_631_906);
      assert.equal(live.body.result.structuredContent.pricing, null);
      const held = await callTool(
        "get_account_lending",
        { ss58: SS58 },
        { env },
      );
      assert.deepEqual(held.body.result.structuredContent.shorts, []);
      // The chain above answers no Lending market, which is a failed read.
      const lending = await callTool(
        "get_subnet_lending",
        { netuid: 1 },
        { env },
      );
      assert.equal(lending.body.result.structuredContent.netuid, 1);
      assert.equal(lending.body.result.structuredContent.block_number, null);
      // An account that is not one is refused before the chain is asked.
      const refused = await callTool(
        "get_account_baskets",
        { ss58: "not-an-account" },
        { env },
      );
      assert.equal(refused.body.result.isError, true);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_root_claim returns null fields on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool("get_account_root_claim", { ss58: SS58 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.ss58, SS58);
      assert.equal(out.claim_type, null);
      assert.equal(out.hotkeys, null);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_root_claim reports modern runtime unsupported without reading storage", async () => {
    const orig = globalThis.fetch;
    const methods: string[] = [];
    globalThis.fetch = async (_url, init) => {
      const { method, params } = JSON.parse(String(init?.body));
      methods.push(method);
      if (method === "chain_getFinalizedHead")
        return Response.json({ result: `0x${"ab".repeat(32)}` });
      assert.equal(method, "state_getRuntimeVersion");
      assert.deepEqual(params, [`0x${"ab".repeat(32)}`]);
      return Response.json({
        result: { specName: "node-subtensor", specVersion: 454 },
      });
    };
    try {
      const res = await callTool("get_account_root_claim", { ss58: SS58 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false);
      assert.equal(out.compatibility.status, "unsupported");
      assert.equal(out.compatibility.reason, "root_reborn");
      assert.equal(out.claim_type, null);
      assert.equal(out.hotkeys, null);
      assert.equal(methods.length, 2);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_root_claim rejects a non-finney ss58", async () => {
    const res = await callTool(
      "get_account_root_claim",
      { ss58: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXc6TYeyZ1km1" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /finney/i);
  });

  test("get_account_root_claim applies the RPC rate limiter", async () => {
    let limiterKey;
    const res = await callTool(
      "get_account_root_claim",
      { ss58: SS58 },
      {
        env: {
          MCP_RATE_LIMITER: {
            async limit() {
              return { success: true };
            },
          },
          RPC_RATE_LIMITER: {
            async limit({ key }: { key: string }) {
              limiterKey = key;
              return { success: false };
            },
          },
        },
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(limiterKey, "root-claim:mcp:anonymous");
  });

  test("get_account_root_claim proceeds when the RPC rate limiter allows", async () => {
    const orig = globalThis.fetch;
    let limiterKey;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool(
        "get_account_root_claim",
        { ss58: SS58 },
        {
          env: {
            MCP_RATE_LIMITER: {
              async limit() {
                return { success: true };
              },
            },
            RPC_RATE_LIMITER: {
              async limit({ key }: { key: string }) {
                limiterKey = key;
                return { success: true };
              },
            },
          },
        },
      );
      const out = res.body.result.structuredContent;
      assert.equal(limiterKey, "root-claim:mcp:anonymous");
      assert.equal(out.ss58, SS58);
      assert.equal(out.hotkeys, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_children returns subnets:[] when the account has no children", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = delegationRpc();
    try {
      const res = await callTool("get_account_children", { ss58: SS58 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.account, SS58);
      assert.deepEqual(out.subnets, []);
      assert.deepEqual(out.pending_updates, []);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_children rejects a non-finney ss58 prefix", async () => {
    const res = await callTool(
      "get_account_children",
      { ss58: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXc6TYeyZ1km1" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /finney/i);
  });

  test("get_account_children returns subnets:null on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: false,
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_account_children", { ss58: SS58 }, {});
      assert.equal(res.body.result.structuredContent.subnets, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_children applies the RPC rate limiter before finney fetch", async () => {
    let limiterKey;
    let fetchCalled = false;
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error("should not fetch");
    };
    const env = {
      MCP_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      RPC_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          limiterKey = key;
          return { success: false };
        },
      },
    };
    try {
      const res = await callTool(
        "get_account_children",
        { ss58: SS58 },
        { env },
      );
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /rate_limited/);
      assert.equal(limiterKey, "children:mcp:anonymous");
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_parents returns subnets:[] when the account has no parents", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = delegationRpc();
    try {
      const res = await callTool("get_account_parents", { ss58: SS58 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.account, SS58);
      assert.deepEqual(out.subnets, []);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_parents rejects a non-finney ss58 prefix", async () => {
    const res = await callTool(
      "get_account_parents",
      { ss58: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXc6TYeyZ1km1" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /finney/i);
  });

  test("get_account_parents returns subnets:null on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: false,
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_account_parents", { ss58: SS58 }, {});
      assert.equal(res.body.result.structuredContent.subnets, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_parents applies the RPC rate limiter before finney fetch", async () => {
    let limiterKey;
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("should not fetch");
    };
    const env = {
      MCP_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      RPC_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          limiterKey = key;
          return { success: false };
        },
      },
    };
    try {
      const res = await callTool(
        "get_account_parents",
        { ss58: SS58 },
        { env },
      );
      assert.equal(res.body.result.isError, true);
      assert.equal(limiterKey, "parents:mcp:anonymous");
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_children proceeds to the live RPC when the rate limiter allows the request", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = delegationRpc();
    const env = {
      RPC_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    try {
      const res = await callTool(
        "get_account_children",
        { ss58: SS58 },
        { env },
      );
      assert.deepEqual(res.body.result.structuredContent.subnets, []);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_account_parents proceeds to the live RPC when the rate limiter allows the request", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = delegationRpc();
    const env = {
      RPC_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    try {
      const res = await callTool(
        "get_account_parents",
        { ss58: SS58 },
        { env },
      );
      assert.deepEqual(res.body.result.structuredContent.subnets, []);
    } finally {
      globalThis.fetch = orig;
    }
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped
  // in production, so get_account_events always returns the schema-stable
  // empty feed (buildAccountEvents([], ss58, {limit, offset, nextCursor:
  // null})) -- kind/netuid filtering row-shaping is still covered directly
  // against the pure builder in tests/account-events.test.ts; this only
  // proves kind/netuid/limit are still accepted (or validated) with an empty
  // feed.
  test("get_account_events accepts kind and echoes the limit with an empty feed", async () => {
    const res = await callTool("get_account_events", {
      ss58: SS58,
      kind: "StakeRemoved",
      limit: 50,
    });
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.events, []);
    assert.equal(out.limit, 50);
    assert.equal(out.offset, 0);
  });

  test("get_account_events accepts netuid with an empty feed (#2585 parity)", async () => {
    const res = await callTool("get_account_events", {
      ss58: SS58,
      netuid: 74,
    });
    assert.deepEqual(res.body.result.structuredContent.events, []);
  });

  test("get_account_events rejects a malformed netuid", async () => {
    const res = await callTool("get_account_events", {
      ss58: SS58,
      netuid: -1,
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("get_account_events clamps an over-range limit the same way the REST route does", async () => {
    const res = await callTool("get_account_events", {
      ss58: SS58,
      limit: 5000,
    });
    // clampLimit(5000, 100, 1000) → 1000, echoed in the payload.
    assert.equal(res.body.result.structuredContent.limit, 1000);
  });

  test("get_account_events falls back to the default limit for a non-numeric limit", async () => {
    const res = await callTool("get_account_events", {
      ss58: SS58,
      limit: "abc",
    });
    // clampInt(NaN) → default 100.
    assert.equal(res.body.result.structuredContent.limit, 100);
  });

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_subnets always returns the schema-stable
  // empty footprint (buildAccountSubnets([], ss58)) -- covered by "the
  // account tools degrade to schema-stable empty payloads when the store is cold"
  // below; cross-subnet row-shaping is still covered directly against the
  // pure builder in tests/account-events.test.ts.

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_portfolio always returns the schema-stable
  // empty portfolio (buildAccountPortfolio([], ss58)) -- position row-shaping
  // is still covered directly against the pure builder in
  // tests/account-portfolio.test.ts.
  test("get_account_portfolio returns an empty portfolio on a cold store", async () => {
    const res = await callTool("get_account_portfolio", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.position_count, 0);
    assert.equal(out.stake_breakdown, null);
    assert.equal(out.stake_concentration, null);
  });

  test("get_account_portfolio preserves stake-pool holdings", async () => {
    const breakdown = {
      root_stake_tao: 4,
      alpha_stake_tao: null,
      subnets: [
        {
          netuid: 19,
          hotkey_count: 2,
          stake_alpha: 21,
          stake_tao: null,
          priced_at: null,
        },
      ],
    };
    const res = await callTool(
      "get_account_portfolio",
      { ss58: SS58 },
      {
        env: {
          METAGRAPH_NEURONS_SOURCE: "data-api",
          DATA_API: {
            fetch: async () =>
              Response.json({
                ss58: SS58,
                capital_source: "stake_pools",
                stake_breakdown: breakdown,
                positions: [],
              }),
          },
        },
      },
    );
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.stake_breakdown, breakdown);
    assert.deepEqual(out.positions, []);
  });

  test("get_account_portfolio retains membership evidence while clearing legacy financial values", async () => {
    const res = await callTool(
      "get_account_portfolio",
      { ss58: SS58 },
      {
        env: {
          METAGRAPH_NEURONS_SOURCE: "data-api",
          DATA_API: {
            fetch: async () =>
              Response.json({
                ss58: SS58,
                position_count: 1,
                total_stake_tao: 0,
                stake_breakdown: { root_stake_tao: 0 },
                total_emission_tao: 4,
                overall_yield: 0,
                stake_concentration: { hhi: 0 },
                positions: [
                  {
                    netuid: 3,
                    uid: 8,
                    stake_alpha: 0,
                    yield: 0,
                    emission_alpha: 4,
                    trust: 0.9,
                  },
                ],
              }),
          },
        },
      },
    );
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.equal(out.total_stake_tao, null);
    assert.equal(out.stake_breakdown, null);
    assert.equal(out.overall_yield, null);
    assert.equal(out.stake_concentration, null);
    assert.equal(out.total_emission_tao, 4);
    assert.deepEqual(out.positions, [
      {
        netuid: 3,
        uid: 8,
        stake_alpha: null,
        yield: null,
        emission_alpha: 4,
        trust: 0.9,
      },
    ]);
  });

  test("get_account_events rejects a non-string kind", async () => {
    const res = await callTool(
      "get_account_events",
      { ss58: SS58, kind: 7 },
      { env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /kind/);
  });

  test("account and subnet event tools forward exact fee kinds and preserve unvalued payer rows", async () => {
    for (const kind of ["TransactionFeePaid", "TransactionFeePaidWithAlpha"]) {
      for (const name of ["get_account_events", "get_subnet_events"]) {
        const isAccount = name === "get_account_events";
        const netuid = kind === "TransactionFeePaid" ? null : 7;
        const rows =
          isAccount || netuid != null
            ? [
                nativeAccountRow({
                  event_kind: kind,
                  hotkey: null,
                  coldkey: SS58,
                  netuid,
                  amount_tao: null,
                  alpha_amount: null,
                }),
              ]
            : [];
        // The feed refuses both kinds until the producer indexes them
        // (src/unindexed-event-kinds.ts); this is the answer they get once it does.
        const refusal = vi
          .spyOn(eventKinds, "eventKindRefusal")
          .mockReturnValue(null);
        const read = vi
          .spyOn(accountFeeds, "loadIndexedAccountFeedPage")
          .mockResolvedValue(rows);
        try {
          const res = await callTool(name, {
            ...(isAccount ? { ss58: SS58 } : {}),
            kind,
            ...(!isAccount || netuid != null ? { netuid: 7 } : {}),
            block_start: 10,
            block_end: 200,
            limit: 2,
          });
          assert.equal(res.body.result.isError, false);
          const out = res.body.result.structuredContent;
          assert.equal(out.event_count, rows.length);
          if (rows.length) {
            const [event] = out.events;
            assert.equal(event.event_kind, kind);
            assert.equal(event.hotkey, null);
            assert.equal(event.coldkey, SS58);
            assert.equal(event.netuid, netuid);
            assert.equal(event.amount_tao, null);
            assert.equal(event.alpha_amount, null);
            assert.equal(event.price_at_tx, null);
            assert.equal(event.price_basis, null);
          } else {
            assert.deepEqual(out.events, []);
          }
          assert.equal(read.mock.calls.length, 1);
          const filters = {
            kind,
            netuid: isAccount ? netuid : 7,
            blockStart: 10,
            blockEnd: 200,
            cursor: null,
          };
          assert.deepEqual(
            read.mock.lastCall?.[1],
            isAccount
              ? ["hotkey", "coldkey"].map((side) => ({
                  ...filters,
                  side,
                  account: SS58,
                }))
              : [{ ...filters, side: "all", account: "*" }],
          );
          assert.equal(read.mock.lastCall?.[2], 2);
        } finally {
          read.mockRestore();
          refusal.mockRestore();
        }
      }
    }
  });

  test("the account tools reject a malformed ss58", async () => {
    for (const name of [
      "get_account",
      "get_account_events",
      "get_account_subnets",
      "get_account_entities",
    ]) {
      const res = await callTool(name, { ss58: "not-an-address" }, { env: {} });
      assert.equal(
        res.body.result.isError,
        true,
        `${name} must reject bad ss58`,
      );
      assert.match(res.body.result.content[0].text, /ss58/);
    }
  });

  test("the account tools degrade to schema-stable empty payloads when the store is cold", async () => {
    const summary = await callTool("get_account", { ss58: SS58 });
    assert.equal(summary.body.result.isError, false);
    assert.equal(summary.body.result.structuredContent.event_count, 0);
    assert.deepEqual(summary.body.result.structuredContent.registrations, []);

    const events = await callTool("get_account_events", { ss58: SS58 });
    assert.equal(events.body.result.structuredContent.event_count, 0);
    assert.deepEqual(events.body.result.structuredContent.events, []);

    const subnets = await callTool("get_account_subnets", { ss58: SS58 });
    assert.equal(subnets.body.result.structuredContent.subnet_count, 0);

    // get_account (#6739) always joins the labels field, cold or not.
    assert.deepEqual(summary.body.result.structuredContent.labels, []);

    const entities = await callTool("get_account_entities", { ss58: SS58 });
    assert.equal(entities.body.result.isError, false);
    assert.deepEqual(entities.body.result.structuredContent.labels, []);
    assert.equal(entities.body.result.structuredContent.ownership_tie_count, 0);
    assert.deepEqual(entities.body.result.structuredContent.ownership_ties, []);
  });

  test("get_account and get_account_entities join a populated entities.json artifact's labels", async () => {
    const deps = makeDeps({
      "/metagraph/entities.json": {
        schema_version: 1,
        generated_at: null,
        entities: [
          {
            schema_version: 1,
            ss58: SS58,
            name: "Example Foundation",
            category: "foundation",
            source_urls: ["https://example.org/proof"],
            review: { state: "maintainer-reviewed" },
          },
        ],
      },
    });
    const summary = await callTool("get_account", { ss58: SS58 }, { deps });
    assert.equal(summary.body.result.structuredContent.labels.length, 1);
    assert.equal(
      summary.body.result.structuredContent.labels[0].name,
      "Example Foundation",
    );

    const entities = await callTool(
      "get_account_entities",
      { ss58: SS58 },
      { deps },
    );
    assert.equal(entities.body.result.structuredContent.labels.length, 1);
  });

  // REMOVED (#10190): "get_account_entities: a successful DATA_API response wins
  // over the schema-stable cold fallback". METAGRAPH_SUBNET_OWNERSHIP_SOURCE is
  // retired and absent from FORWARDABLE_TIER_FLAGS, so there was no response to
  // win -- the ties came from the test's own stub. Ownership-tie shaping is proven
  // against the composer's live leg in tests/account-entities-answer.test.ts.

  test("populated account payloads validate against their declared outputSchemas", async () => {
    // validate-mcp only exercises the cold (empty-array) path, so assert the
    // POPULATED shapes here — the only check that the item schemas match the rows.
    const ajv = new Ajv2020({ strict: false });
    const validatorFor = (name: string) => ajv.compile(outputSchemaFor(name));
    const reg = {
      netuid: 7,
      uid: 3,
      stake_tao: 100.5,
      validator_permit: 1,
      active: 1,
    };
    const event = {
      block_number: 9,
      event_index: 0,
      event_kind: "StakeAdded",
      hotkey: SS58,
      coldkey: null,
      netuid: 7,
      uid: 3,
      amount_tao: 1.5,
      observed_at: 1750009000000,
    };
    const cases = [
      [
        "get_account",
        accountPostgresEnv({
          agg: {
            c: 5,
            sc: 2,
            fb: 1,
            lb: 9,
            fo: 1750000000000,
            lo: 1750009000000,
          },
          kinds: [{ kind: "StakeAdded", count: 5 }],
          registrations: [reg],
          recent: [event],
        }),
      ],
      ["get_account_events", accountPostgresEnv({ recent: [event] })],
      ["get_account_subnets", accountPostgresEnv({ registrations: [reg] })],
    ];
    for (const [name, env] of cases as [string, Row][]) {
      const res = await callTool(name, { ss58: SS58 }, { env });
      const validate = validatorFor(name);
      assert.ok(
        validate(res.body.result.structuredContent),
        `${name}: ${JSON.stringify(validate.errors)}`,
      );
    }
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped
  // in production, so get_account_events never issues a D1 query at all --
  // cursor/offset row-value-seek SQL shaping is no longer reachable from this
  // tool (buildAccountEvents([], ss58, {limit, offset, nextCursor: null})
  // always echoes next_cursor: null). block_start/block_end/cursor are still
  // accepted (validated) with an empty feed.
  test("get_account_events accepts block_start/block_end/cursor with an empty feed and null next_cursor", async () => {
    const res = await callTool("get_account_events", {
      ss58: SS58,
      block_start: 100,
      block_end: 900,
      cursor: "200.2",
      limit: 1,
      offset: 99,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.event_count, 0);
    assert.deepEqual(out.events, []);
    assert.equal(out.next_cursor, null);
    assert.equal(out.limit, 1);
  });

  test("get_account_events rejects a non-integer block_start", async () => {
    const res = await callTool(
      "get_account_events",
      { ss58: SS58, block_start: "bad" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /block_start/i);
  });

  test("get_account_events rejects an unknown event kind before the store", async () => {
    let called = false;
    const env = {
      METAGRAPH_HEALTH_DB: {
        prepare() {
          return {
            bind() {
              called = true;
              return { all: () => Promise.resolve({ results: [] }) };
            },
          };
        },
      },
    };
    const res = await callTool(
      "get_account_events",
      { ss58: SS58, kind: "Nonexistent" },
      { env },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /supported event kind/i);
    assert.equal(called, false);
  });
});

describe("MCP account tail tools (history, extrinsics, transfers)", () => {
  // The account tail tools complete the account chain-data surface: daily
  // activity (get_account_history), signed extrinsics (get_account_extrinsics),
  // and native-TAO transfers (get_account_transfers).
  const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  // account_events_daily/extrinsics/account_events' D1 write paths are all
  // retired (#4772) and their tables are dropped in production, so
  // get_account_history, get_account_extrinsics, and get_account_transfers
  // each now go tryDataApiTier -> buildAccountXxx(...) on any miss/outage,
  // never a live store read. tailPostgresEnv mocks the Postgres tier by running
  // the real pure builder over the caller's own limit/offset query params, so
  // the mocked response is byte-identical to what production would actually
  // serve -- mirrors chainTransfersPostgresEnv/accountPostgresEnv above.
  function tailPostgresEnv(fixtures: Row = {}): Row {
    return {
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      DATA_API: {
        fetch: async (request: Request) => {
          const url = new URL(request.url);
          const limit = Number(url.searchParams.get("limit") ?? 100);
          const offset = Number(url.searchParams.get("offset") ?? 0);
          if (url.pathname.endsWith("/history")) {
            return Response.json(
              buildAccountHistory(fixtures.days ?? [], SS58, {
                limit,
                offset,
                nextCursor: null,
              }),
            );
          }
          if (url.pathname.endsWith("/extrinsics")) {
            return Response.json(
              buildAccountExtrinsics(fixtures.extrinsics ?? [], SS58, {
                limit,
                offset,
                nextCursor: null,
              }),
            );
          }
          return Response.json(
            buildAccountTransfers(fixtures.transfers ?? [], SS58, {
              direction: url.searchParams.get("direction") ?? undefined,
              limit,
              offset,
              nextCursor: null,
            }),
          );
        },
      },
    };
  }

  test("get_account_history accepts netuid and date bounds with an empty result on a Postgres miss", async () => {
    const res = await callTool("get_account_history", {
      ss58: SS58,
      netuid: 7,
      from: "2025-01-01",
      to: "2025-06-30",
      limit: 10,
    });
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.ss58, SS58);
    assert.equal(out.day_count, 0);
    assert.deepEqual(out.days, []);
  });

  test("get_account_history degrades to empty payload on a cold store", async () => {
    const res = await callTool("get_account_history", { ss58: SS58 });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.day_count, 0);
    assert.deepEqual(res.body.result.structuredContent.days, []);
  });

  test("get_account_history rejects malformed from/to dates before the store", async () => {
    const res = await callTool("get_account_history", {
      ss58: SS58,
      from: "June",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /YYYY-MM-DD/i);
  });

  // #6355: optionalDayArg took a `key` but threw a hardcoded "from/to must be
  // YYYY-MM-DD dates.", so mistyping `from` and mistyping `to` produced
  // identical text. Every sibling validator in this file names its argument.
  test("a malformed from names `from` -- not the other bound", async () => {
    const res = await callTool("get_account_history", {
      ss58: SS58,
      from: "June",
    });
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.match(text, /`from`/);
    assert.doesNotMatch(text, /`to`/);
  });

  test("a malformed to names `to`, even when from is valid", async () => {
    const res = await callTool("get_account_history", {
      ss58: SS58,
      from: "2026-07-01",
      to: "07/16/2026",
    });
    assert.equal(res.body.result.isError, true);
    const text = res.body.result.content[0].text;
    assert.match(text, /`to`/);
    assert.doesNotMatch(text, /`from`/);
  });

  test("get_account_history rejects a non-integer netuid filter", async () => {
    const res = await callTool("get_account_history", {
      ss58: SS58,
      netuid: 7.5,
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /netuid/i);
  });

  // extrinsics' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_account_extrinsics now goes tryDataApiTier ->
  // buildAccountExtrinsics([], ss58, {...}) on any miss/outage, never a live
  // D1 read -- the empty-fallback shape is covered by "degrades to empty
  // payload on a cold store" below; populated-row schema conformance is covered by
  // "account tail payloads validate against their declared outputSchemas"
  // further down. block_start/block_end/cursor are still accepted (validated)
  // even on a miss, where they don't change the empty feed.
  test("get_account_extrinsics echoes the limit with an empty feed", async () => {
    const res = await callTool("get_account_extrinsics", {
      ss58: SS58,
      limit: 50,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.ss58, SS58);
    assert.equal(out.extrinsic_count, 0);
    assert.equal(out.limit, 50);
    assert.deepEqual(out.extrinsics, []);
  });

  test("get_account_extrinsics degrades to empty payload on a cold store", async () => {
    const res = await callTool("get_account_extrinsics", { ss58: SS58 });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.extrinsic_count, 0);
    assert.deepEqual(res.body.result.structuredContent.extrinsics, []);
  });

  test("get_account_extrinsics accepts block_start/block_end/cursor with an empty feed and null next_cursor", async () => {
    const res = await callTool("get_account_extrinsics", {
      ss58: SS58,
      block_start: 100,
      block_end: 900,
      cursor: "200.2",
      limit: 1,
      offset: 99,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.extrinsic_count, 0);
    assert.deepEqual(out.extrinsics, []);
    assert.equal(out.next_cursor, null);
  });

  test("get_account_extrinsics rejects a non-integer block_start", async () => {
    const res = await callTool(
      "get_account_extrinsics",
      { ss58: SS58, block_start: "bad" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /block_start/i);
  });

  // account_events' D1 write path is retired (#4772) and the table is dropped
  // in production, so get_account_transfers now goes tryDataApiTier ->
  // buildAccountTransfers([], ss58, {...}) on any miss/outage, never a live D1
  // read -- the empty-fallback shape is covered by "degrades to empty payload
  // on a cold store" below; direction-labeled row-shaping against real Postgres
  // data is covered by "account tail payloads validate against their declared
  // outputSchemas" further down. direction/block_start/block_end/cursor are
  // still accepted (validated) even on a miss, where they don't change the
  // empty feed.
  test("get_account_transfers accepts direction/block bounds/cursor with an empty feed and null next_cursor", async () => {
    const res = await callTool("get_account_transfers", {
      ss58: SS58,
      direction: "sent",
      block_start: 100,
      block_end: 900,
      cursor: "200.2",
      limit: 1,
      offset: 99,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.ss58, SS58);
    assert.equal(out.transfer_count, 0);
    assert.deepEqual(out.transfers, []);
    assert.equal(out.next_cursor, null);
  });

  test("get_account_transfers accepts every valid direction value", async () => {
    for (const direction of [undefined, "all", "sent", "received"]) {
      const args: Row = { ss58: SS58 };
      if (direction !== undefined) args.direction = direction;
      const res = await callTool("get_account_transfers", args);
      assert.equal(
        res.body.result.isError,
        false,
        `direction ${JSON.stringify(direction)} should be accepted`,
      );
    }
  });

  test("get_account_transfers rejects an unrecognised direction instead of silently merging both sides", async () => {
    const sentRow = {
      block_number: 100,
      event_index: 0,
      event_kind: "Transfer",
      hotkey: SS58,
      coldkey: "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy",
      amount_tao: 1,
      alpha_amount: null,
      observed_at: 1750009000000,
      extrinsic_index: null,
    };
    const receivedRow = {
      block_number: 200,
      event_index: 0,
      event_kind: "Transfer",
      hotkey: "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy",
      coldkey: SS58,
      amount_tao: 2,
      alpha_amount: null,
      observed_at: 1750009000000,
      extrinsic_index: null,
    };
    const res = await callTool(
      "get_account_transfers",
      { ss58: SS58, direction: "out" },
      { env: tailPostgresEnv({ transfers: [sentRow, receivedRow] }) },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
    assert.match(res.body.result.content[0].text, /direction must be one of/);
  });

  test("get_account_transfers rejects out-of-set direction values", async () => {
    for (const direction of [
      "out",
      "outgoing",
      "Sent",
      "in",
      "incoming",
      "",
      123,
    ]) {
      const res = await callTool("get_account_transfers", {
        ss58: SS58,
        direction,
      });
      assert.equal(
        res.body.result.isError,
        true,
        `direction ${JSON.stringify(direction)} should be rejected`,
      );
      assert.equal(
        res.body.result.structuredContent.error.code,
        "invalid_params",
        `direction ${JSON.stringify(direction)} should be invalid_params`,
      );
    }
  });

  test("get_account_transfers treats direction='all' identically to omitting direction", async () => {
    // WAS asserted on the `direction` query param tryDataApiTier sent (null in
    // both cases). The flag forwards nothing, so that proved only that the tool
    // dropped the argument. The claim is about the ROWS: "all" and omitted must
    // select the same set, which on the lakehouse means the same predicate --
    // both sides of the key, `hotkey = addr OR coldkey = addr`.
    const ROW = {
      block_number: 4200000,
      event_index: 0,
      extrinsic_index: 1,
      event_kind: "Transfer",
      hotkey: SS58,
      coldkey: "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty",
      netuid: null,
      uid: null,
      amount_tao: 1.5,
      alpha_amount: null,
      // Dated NOW so the first two-day probe answers (#11131). The claim here
      // is that "all" and omitted issue the SAME query, which a fixture old
      // enough to force a widening walk would bury under three of them.
      observed_at: Date.now(),
    };
    const seen: string[] = [];
    for (const args of [{ direction: "all" }, {}]) {
      // No `once` since #11131: the double honours the block window, so this
      // row is visible in exactly the window containing block 4,200,000 -- the
      // real behaviour, where `once` was a blunt stand-in for it.
      const lake = lakehouse([ROW]);
      try {
        const res = await callTool(
          "get_account_transfers",
          { ss58: SS58, ...args },
          { env: { ...LAKEHOUSE_ENV } },
        );
        assert.equal(
          res.body.result.structuredContent.transfers.length,
          1,
          JSON.stringify(args),
        );
        seen.push(lake.queries[0]);
      } finally {
        lake.restore();
      }
    }
    // Compared with the scan bound's timestamp normalised. That floor is
    // derived from the clock at call time (#11131), so two calls a millisecond
    // apart differ by a digit -- and the claim here is about the PREDICATE,
    // that "all" and omitted select the same rows, not about when the window
    // started. Leaving the raw strings compared made this flake.
    const withoutWindow = (sql: string) =>
      sql.replace(/observed_at >= \d+/, "observed_at >= <now-2d>");
    assert.equal(
      withoutWindow(seen[0]),
      withoutWindow(seen[1]),
      "'all' and omitted must be one query",
    );
    assert.match(seen[0], /LIMIT 100/, "the native page is bounded");
    assert.match(seen[0], /hotkey = '5G9hfkx/);
    assert.match(seen[0], /coldkey = '5G9hfkx/);
  });

  test("get_account_transfers rejects a non-integer block_end", async () => {
    const res = await callTool(
      "get_account_transfers",
      { ss58: SS58, block_end: "bad" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /block_end/i);
  });

  test("get_account_transfers degrades to empty payload on a cold store", async () => {
    const res = await callTool("get_account_transfers", { ss58: SS58 });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.transfer_count, 0);
    assert.deepEqual(res.body.result.structuredContent.transfers, []);
  });

  test("account tail tools reject a malformed ss58", async () => {
    for (const name of [
      "get_account_history",
      "get_account_extrinsics",
      "get_account_transfers",
    ]) {
      const res = await callTool(name, { ss58: "bad" }, { env: {} });
      assert.equal(
        res.body.result.isError,
        true,
        `${name} must reject bad ss58`,
      );
      assert.match(res.body.result.content[0].text, /ss58/);
    }
  });

  test("account tail payloads validate against their declared outputSchemas", async () => {
    const ajv = new Ajv2020({ strict: false });
    const validatorFor = (name: string) => ajv.compile(outputSchemaFor(name));
    const dayRow = {
      day: "2025-06-24",
      netuid: 7,
      event_count: 3,
      event_kinds: "StakeAdded",
      first_block: 100,
      last_block: 200,
    };
    const extrinsicRow = {
      block_number: 500,
      extrinsic_index: 2,
      extrinsic_hash: "0xabc",
      signer: SS58,
      call_module: "SubtensorModule",
      call_function: "set_weights",
      call_args: null,
      success: 1,
      fee_tao: 0.001,
      tip_tao: null,
      observed_at: 1750009000000,
    };
    const transferRow = {
      block_number: 300,
      event_index: 1,
      event_kind: "Transfer",
      hotkey: SS58,
      coldkey: "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy",
      amount_tao: 10.5,
      alpha_amount: null,
      observed_at: 1750009000000,
      extrinsic_index: null,
    };
    const cases = [
      ["get_account_history", tailPostgresEnv({ days: [dayRow] })],
      [
        "get_account_extrinsics",
        tailPostgresEnv({ extrinsics: [extrinsicRow] }),
      ],
      ["get_account_transfers", tailPostgresEnv({ transfers: [transferRow] })],
    ];
    for (const [name, env] of cases as [string, Row][]) {
      const res = await callTool(name, { ss58: SS58 }, { env });
      const validate = validatorFor(name);
      assert.ok(
        validate(res.body.result.structuredContent),
        `${name}: ${JSON.stringify(validate.errors)}`,
      );
    }
  });
});

describe("MCP block-explorer tools — lakehouse cold tier answers when Postgres misses", () => {
  // The six wired tools, each proving the SAME thing: with no Postgres flag
  // set and R2 SQL configured, the lakehouse answer flows through the shared
  // formatters into the tool result -- not the schema-stable empty the tools
  // fell to before the tier existed. globalThis.fetch is the R2 SQL
  // transport, restored after every test so the rest of this (large) file
  // keeps the real one.
  const LAKE_ENV = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_HISTORY_FIXTURE: "cfut_test",
  };
  const realFetch = globalThis.fetch;

  const LAKE_BLOCK = {
    block_number: 4200000,
    block_hash: "0x" + "a".repeat(64),
    parent_hash: "0x" + "b".repeat(64),
    author: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    extrinsic_count: 5,
    event_count: 12,
    spec_version: 207,
    observed_at: 1750009000000,
  };
  const LAKE_EXTRINSIC = {
    block_number: 4200000,
    extrinsic_index: 3,
    extrinsic_hash: "0x" + "c".repeat(64),
    signer: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    call_module: "SubtensorModule",
    call_function: "set_weights",
    call_args: null,
    success: true,
    fee_tao: 0.0005,
    tip_tao: null,
    observed_at: 1750009000000,
  };

  /** R2 SQL transport stub: one rows-array per successive query. */
  function lakeFetch(...responses: unknown[][]) {
    const queries: string[] = [];
    let call = 0;
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      const sql = String(JSON.parse(String(init.body)).query);
      queries.push(sql);
      const rows = visibleInWindow(
        sql,
        responses[Math.min(call, responses.length - 1)] ?? [],
      );
      call += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, result: { rows } }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return queries;
  }

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("list_blocks with no chain core says the history is unavailable, not an empty chain", async () => {
    const res = await callTool("list_blocks", { limit: 1 }, { env: LAKE_ENV });
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "history_unavailable",
    );
  });

  // #9212 wired the account_events cold tier into the REST handler ONLY, so
  // with METAGRAPH_ACCOUNT_EVENTS_SOURCE retired this tool fell straight to the
  // empty builder: GET /api/v1/subnets/1/events served real rows while
  // get_subnet_events reported event_count 0 for the same netuid, with no error
  // and no degraded marker. Asserting the QUERY as well as the rows, so a future
  // change that returns rows without actually reading the subnet's stream fails.
  test("get_subnet_events reads the lakehouse, not a confident zero", async () => {
    const queries = lakeFetch([
      {
        block_number: 4200000,
        event_index: 0,
        event_kind: "StakeAdded",
        netuid: 1,
        hotkey: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        coldkey: null,
        uid: 7,
        amount_tao: 1.5,
        alpha_amount: null,
        observed_at: 1750009000000,
      },
    ]);
    const res = await callTool(
      "get_subnet_events",
      { netuid: 1, limit: 10 },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.events.length, 1);
    assert.equal(data.event_count, 1);
    assert.equal(data.events[0].event_kind, "StakeAdded");
    assert.match(queries[0]!, /FROM chain\.account_events/);
    assert.match(queries[0]!, /netuid = 1/);
  });

  test("get_block resolves a height from the lakehouse", async () => {
    nativeDetailReaders({ blocks: [LAKE_BLOCK] });
    const res = await callTool(
      "get_block",
      { ref: "4200000" },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.block.block_number, 4200000);
  });

  test("list_block_extrinsics serves one block's extrinsics", async () => {
    const queries = nativeDetailReaders({ extrinsics: [LAKE_EXTRINSIC] });
    const res = await callTool(
      "list_block_extrinsics",
      { ref: "4200000", limit: 5 },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.extrinsics.length, 1);
    assert.equal(data.extrinsics[0].extrinsic_index, 3);
    assert.equal(queries.block.mock.calls[0]![2], 4200000);
  });

  test("list_extrinsics expresses every filter and skips the tier on call_hash", async () => {
    const queries = nativeDetailReaders({ extrinsics: [LAKE_EXTRINSIC] });
    const res = await callTool(
      "list_extrinsics",
      {
        limit: 5,
        signer: LAKE_EXTRINSIC.signer,
        call_module: "SubtensorModule",
        success: true,
        block_start: 100,
      },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.extrinsics.length, 1);
    assert.equal(
      queries.extrinsicFeed.mock.calls[0]![1].signer,
      LAKE_EXTRINSIC.signer,
    );
    assert.equal(
      queries.extrinsicFeed.mock.calls[0]![1].module,
      "SubtensorModule",
    );
    assert.equal(queries.extrinsicFeed.mock.calls[0]![1].success, true);
    assert.equal(queries.extrinsicFeed.mock.calls[0]![1].blockStart, 100);

    // call_hash matches inside call_args, which the lakehouse cannot
    // express: the tier is skipped entirely, leaving the schema-stable empty.
    const queries2 = nativeDetailReaders({ extrinsics: [LAKE_EXTRINSIC] });
    const gated = await callTool(
      "list_extrinsics",
      {
        limit: 5,
        call_module: "SubtensorModule",
        call_hash: "0x" + "d".repeat(64),
      },
      { env: LAKE_ENV },
    );
    assert.equal(gated.body.result.structuredContent.extrinsics.length, 0);
    assert.equal(queries2.length, 0, "tier never queried under call_hash");
  });

  test("get_extrinsic resolves a composite ref and embeds formatted events", async () => {
    const queries = nativeDetailReaders({
      extrinsics: [LAKE_EXTRINSIC],
      account_events: [
        {
          block_number: 4200000,
          event_index: 0,
          extrinsic_index: 3,
          event_kind: "WeightsSet",
          hotkey: LAKE_EXTRINSIC.signer,
          coldkey: null,
          netuid: 7,
          uid: 3,
          amount_tao: null,
          alpha_amount: null,
          observed_at: 1750009000000,
        },
      ],
    });
    const res = await callTool(
      "get_extrinsic",
      { ref: "4200000-3" },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.extrinsic.block_number, 4200000);
    assert.equal(data.events.length, 1);
    assert.equal(data.events[0].event_kind, "WeightsSet");
    assert.equal(queries.block.mock.calls[1]![1], "account_events");
  });

  test("get_sudo and get_governance_config_changes serve their fixed modules", async () => {
    const SUDO_ROW = {
      ...LAKE_EXTRINSIC,
      call_module: "Sudo",
      call_function: "sudo",
    };
    const q1 = nativeDetailReaders({ extrinsics: [SUDO_ROW] });
    const sudo = await callTool("get_sudo", { limit: 5 }, { env: LAKE_ENV });
    assert.equal(sudo.body.result.structuredContent.extrinsics.length, 1);
    assert.equal(q1.extrinsicFeed.mock.calls[0]![1].module, "Sudo");

    const q2 = nativeDetailReaders({
      extrinsics: [{ ...SUDO_ROW, call_module: "AdminUtils" }],
    });
    const gov = await callTool(
      "get_governance_config_changes",
      { limit: 5, success: true },
      { env: LAKE_ENV },
    );
    assert.equal(gov.body.result.structuredContent.extrinsics.length, 1);
    assert.equal(q2.extrinsicFeed.mock.calls[0]![1].module, "AdminUtils");
    assert.equal(q2.extrinsicFeed.mock.calls[0]![1].success, true);
  });

  test("get_block_events serves one block's events in read order", async () => {
    const queries = lakeFetch([
      {
        block_number: 4200000,
        event_index: 0,
        extrinsic_index: 3,
        event_kind: "WeightsSet",
        hotkey: LAKE_EXTRINSIC.signer,
        coldkey: null,
        netuid: 7,
        uid: 3,
        amount_tao: null,
        alpha_amount: null,
        observed_at: 1750009000000,
      },
    ]);
    const res = await callTool(
      "get_block_events",
      { ref: "4200000", limit: 10 },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.events.length, 1);
    assert.equal(data.events[0].event_kind, "WeightsSet");
    assert.match(queries[0]!, /block_number = /);
  });

  test("get_account_events reads both key sides from the lakehouse", async () => {
    const queries = lakeFetch(
      [
        {
          block_number: 4200000,
          event_index: 0,
          extrinsic_index: 3,
          event_kind: "StakeAdded",
          hotkey: LAKE_EXTRINSIC.signer,
          coldkey: null,
          netuid: 7,
          uid: 3,
          amount_tao: 5000,
          alpha_amount: null,
          observed_at: 1750009000000,
        },
      ],
      // ONE response, because the double now models the block window itself
      // (tests/helpers/scan-window.ts): this row is visible in exactly the
      // window containing block 4,200,000 and nowhere else. The second, empty
      // response used to stand in for that -- it suppressed the duplicates
      // without saying why they appeared, and it also hid the head-block read,
      // which is the FIRST query and would otherwise have consumed this row.
    );
    const res = await callTool(
      "get_account_events",
      { ss58: LAKE_EXTRINSIC.signer, limit: 5, kind: "StakeAdded" },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.events.length, 1);
    // BY CONTENT, NOT POSITION. The reader resolves the lakehouse head before
    // its first windowed slice, so the account read is no longer queries[0] --
    // and an index here would keep breaking every time a preceding read is
    // added, while asserting nothing extra.
    const read = queries.find((q) => q.includes("account_events"));
    assert.ok(read, `no account_events read among ${queries.length} queries`);
    assert.match(read, /hotkey = '5G9hfkx.*OR coldkey = '5G9hfkx/);
    assert.match(read, /event_kind = 'StakeAdded'/);
  });

  test("get_account_extrinsics filters by signer from the lakehouse", async () => {
    const queries = nativeDetailReaders({ extrinsics: [LAKE_EXTRINSIC] });
    const res = await callTool(
      "get_account_extrinsics",
      { ss58: LAKE_EXTRINSIC.signer, limit: 5 },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.extrinsics.length, 1);
    assert.equal(
      queries.extrinsicFeed.mock.calls[0]![1].signer,
      LAKE_EXTRINSIC.signer,
    );
  });

  test("get_account_transfers serves the Transfer feed from the lakehouse", async () => {
    const OTHER_SS58 = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";
    const queries = lakeFetch([
      {
        block_number: 4200000,
        event_index: 0,
        extrinsic_index: 3,
        event_kind: "Transfer",
        hotkey: LAKE_EXTRINSIC.signer,
        coldkey: OTHER_SS58,
        netuid: null,
        uid: null,
        amount_tao: 2.5,
        alpha_amount: null,
        observed_at: 1750009000000,
      },
    ]);
    const res = await callTool(
      "get_account_transfers",
      { ss58: LAKE_EXTRINSIC.signer, limit: 5, direction: "sent" },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.transfer_count, 1);
    assert.equal(data.transfers[0].direction, "sent");
    assert.match(queries[0]!, /event_kind = 'Transfer'/);
    assert.match(queries[0]!, /hotkey = '5G9hfkx/);
  });

  test("get_account_stake_flow serves the windowed flow card from the lakehouse", async () => {
    const queries = lakeFetch([
      {
        netuid: 7,
        event_kind: "StakeAdded",
        total_tao: "100",
        event_count: 2,
        last_observed: 1750009000000,
      },
    ]);
    const res = await callTool(
      "get_account_stake_flow",
      { ss58: LAKE_EXTRINSIC.signer, window: "7d" },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.total_staked_tao, 100);
    assert.equal(data.window, "7d");
    assert.match(queries[0]!, /GROUP BY netuid, event_kind/);
  });

  test("get_account_stake_moves serves the movement card from the lakehouse", async () => {
    const queries = lakeFetch([
      {
        netuid: 3,
        movements: "4",
        first_observed: 1750008000000,
        last_observed: 1750009000000,
      },
    ]);
    const res = await callTool(
      "get_account_stake_moves",
      { ss58: LAKE_EXTRINSIC.signer },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.total_movements, 4);
    assert.match(queries[0]!, /event_kind = 'StakeMoved'/);
  });

  test("get_account_weight_setters joins the D1 neuron slots into the lakehouse read", async () => {
    const queries = lakeFetch([
      {
        netuid: 11,
        weight_sets: "6",
        first_observed: 1750008000000,
        last_observed: 1750009000000,
      },
    ]);
    // The slots leg reads the native neuron view; the counts leg reads the
    // lakehouse. Two sources, one card -- which is what the tuple IN list below
    // is the join between.
    const envWithD1 = {
      ...LAKE_ENV,
      NEURON_VIEW_STORE: { rows: async () => [{ netuid: 11, uid: 4 }] },
    };
    const res = await callTool(
      "get_account_weight_setters",
      { ss58: LAKE_EXTRINSIC.signer },
      { env: envWithD1 },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.total_weight_sets, 6);
    assert.match(queries[0]!, /event_kind = 'WeightsSet'/);
    // A tuple IN list, not an OR chain -- one OR clause per slot exceeded R2
    // SQL's expression nesting limit (40018) for accounts on many subnets.
    assert.match(queries[0]!, /netuid = 11 AND uid = 4/);
  });

  test("get_account_counterparties serves both modes from the lakehouse", async () => {
    const OTHER_SS58 = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";
    const TRANSFER = {
      hotkey: LAKE_EXTRINSIC.signer,
      coldkey: OTHER_SS58,
      amount_tao: 2.5,
      block_number: 4200000,
      event_index: 0,
      observed_at: 1750009000000,
    };
    lakeFetch([TRANSFER]);
    const list = await callTool(
      "get_account_counterparties",
      { ss58: LAKE_EXTRINSIC.signer },
      { env: LAKE_ENV },
    );
    const listData = list.body.result.structuredContent;
    assert.equal(listData.counterparty_count, 1);
    assert.equal(listData.counterparties[0].address, OTHER_SS58);

    const queries = lakeFetch([TRANSFER]);
    const drill = await callTool(
      "get_account_counterparties",
      { ss58: LAKE_EXTRINSIC.signer, counterparty: OTHER_SS58 },
      { env: LAKE_ENV },
    );
    const drillData = drill.body.result.structuredContent;
    assert.equal(drillData.relationship.transfer_count, 1);
    assert.equal(drillData.counterparties[0].sent_tao, 2.5);
    assert.match(queries[0]!, /hotkey = '5G9hfkx.*AND coldkey = '5EYCAe5/);
  });

  test("get_validator_nominators serves the nominator list from the lakehouse", async () => {
    const queries = lakeFetch(
      [
        {
          coldkey: "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
          staked_tao: 40,
          unstaked_tao: 5,
          event_count: 4,
          last_observed: 1785544524000,
          net_staked_tao: 35,
          gross_staked_tao: 45,
        },
      ],
      // #9393: the loader now also reads the TRUE distinct-coldkey count, because the
      // scan above is bounded by LIMIT and its length is the page size, not the total.
      [{ c: 1 }],
    );
    const res = await callTool(
      "get_validator_nominators",
      { hotkey: LAKE_EXTRINSIC.signer, sort: "last_activity" },
      { env: LAKE_ENV },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.nominator_count, 1);
    assert.equal(data.nominators[0].net_staked_tao, 35);
    assert.equal(data.sort, "last_activity");
    assert.match(queries[0]!, /GROUP BY coldkey/);
    assert.match(queries[0]!, /ORDER BY last_observed DESC, coldkey ASC/);
  });
});

// #9146: the two windowed-aggregate tools, proving the projection tier the
// same way the lakehouse describe above proves the cold tier — with no
// Postgres flag set and the cron-written artifact present, the stored rows
// flow through the shared formatters into the tool result instead of the
// schema-stable empty.
describe("MCP windowed-aggregate tools — projection artifact answers when Postgres misses", () => {
  const NEWEST = 1785680000000;

  function archiveEnv(bodyByKey: Record<string, unknown>) {
    return {
      METAGRAPH_ARCHIVE: {
        async get(key: string) {
          if (!Object.hasOwn(bodyByKey, key)) return null;
          return { json: async () => bodyByKey[key] };
        },
      },
    };
  }

  test("get_chain_transfers serves the projected scorecard sliced to the call's limit", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-transfers.json": {
        schema_version: 1,
        windows: {
          "7d": {
            days: 7,
            totals: {
              transfer_count: "12",
              total_volume_tao: "2000",
              newest_observed: NEWEST,
              unique_senders: "5",
              unique_receivers: "6",
            },
            senders: [
              { address: "5A", volume_tao: "600", transfer_count: "7" },
              { address: "5B", volume_tao: "400", transfer_count: "5" },
            ],
            receivers: [
              { address: "5C", volume_tao: "2000", transfer_count: "12" },
            ],
          },
        },
      },
    });
    const res = await callTool("get_chain_transfers", { limit: 1 }, { env });
    const data = res.body.result.structuredContent;
    assert.equal(data.window, "7d");
    assert.equal(data.total_volume_tao, 2000);
    assert.equal(data.unique_senders, 5);
    assert.equal(data.observed_at, new Date(NEWEST).toISOString());
    assert.deepEqual(
      data.top_senders.map((row: { address: string }) => row.address),
      ["5A"],
    );
    assert.equal(data.top_sender_share, 600 / 2000);
  });

  test("get_chain_stake_flow serves the chain core's leaderboard for the requested window", async () => {
    const { queries, ...env } = chainCoreStakeFlowEnv([
      {
        netuid: 7,
        event_kind: "StakeAdded",
        total_tao: 100,
        event_count: "3",
        last_observed: String(NEWEST),
      },
      {
        netuid: 7,
        event_kind: "StakeRemoved",
        total_tao: 40,
        event_count: "2",
        last_observed: String(NEWEST - 1000),
      },
    ]);
    const res = await callTool(
      "get_chain_stake_flow",
      { window: "30d" },
      { env },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.window, "30d");
    assert.equal(data.subnet_count, 1);
    assert.equal(data.subnets[0].netuid, 7);
    assert.equal(data.subnets[0].net_flow_tao, 60);
    assert.equal(data.observed_at, new Date(NEWEST).toISOString());
    // Every subnet's groups: the read names none.
    assert.doesNotMatch(queries.at(-1)!.text, /e\.netuid = \?/);
  });

  test("a missing artifact still degrades to the schema-stable empty", async () => {
    const env = archiveEnv({});
    const transfers = await callTool("get_chain_transfers", {}, { env });
    assert.equal(transfers.body.result.structuredContent.transfer_count, 0);
    const flow = await callTool("get_chain_stake_flow", {}, { env });
    assert.equal(flow.body.result.structuredContent.subnet_count, 0);
  });

  // #9146 wave 2: the remaining chain-wide windowed-aggregate tools, one
  // proof each — the cron-written artifact present, no Postgres flag set,
  // the stored rows flow through the shared formatters into the tool result.

  test("get_network_activity serves the projected daily series, trimmed like a live answer", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-activity.json": {
        schema_version: 1,
        windows: {
          "7d": {
            days: 7,
            extrinsic_rows: [
              {
                day: "2026-08-02",
                extrinsic_count: 100,
                successful_extrinsics: "97",
                unique_signers: "9",
              },
            ],
            block_rows: [
              { day: "2026-08-02", block_count: "7200", event_count: "40000" },
            ],
            newest_observed: NEWEST,
          },
        },
      },
    });
    const res = await callTool("get_network_activity", {}, { env });
    const data = res.body.result.structuredContent;
    assert.equal(data.window, "7d");
    assert.equal(data.day_count, 1);
    assert.equal(data.days[0].day, "2026-08-02");
    assert.equal(data.days[0].block_count, 7200);
    assert.equal(data.days[0].success_rate, 0.97);
    assert.equal(data.observed_at, new Date(NEWEST).toISOString());
  });

  test("get_chain_calls serves the projected call mix sliced to the call's limit", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-calls.json": {
        schema_version: 1,
        windows: {
          "7d": {
            days: 7,
            newest_observed: NEWEST,
            total: "200",
            groups: {
              module: [
                { call_module: "Balances", count: "120" },
                { call_module: "SubtensorModule", count: "60" },
              ],
              module_function: [],
            },
          },
        },
      },
    });
    const res = await callTool("get_chain_calls", { limit: 1 }, { env });
    const data = res.body.result.structuredContent;
    assert.equal(data.total_extrinsics, 200);
    assert.equal(data.call_count, 1);
    assert.equal(data.calls[0].call_module, "Balances");
    assert.equal(data.calls[0].share, 120 / 200);
  });

  test("get_chain_signers serves the projected leaderboard for the requested sort", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-signers.json": {
        schema_version: 1,
        windows: {
          "7d": {
            days: 7,
            newest_observed: NEWEST,
            sorts: {
              tx_count: [],
              total_fee_tao: [
                {
                  signer: "5B",
                  tx_count: "30",
                  total_fee_tao: "0.9",
                  total_tip_tao: "0",
                  last_tx_block: "123456",
                },
              ],
            },
          },
        },
      },
    });
    const res = await callTool(
      "get_chain_signers",
      { sort: "total_fee_tao" },
      { env },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.sort, "total_fee_tao");
    assert.equal(data.signer_count, 1);
    assert.equal(data.signers[0].signer, "5B");
    assert.equal(data.observed_at, new Date(NEWEST).toISOString());
  });

  test("get_chain_fees serves the projected fee series through the shared formatter", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-fees.json": {
        schema_version: 1,
        windows: {
          "7d": {
            days: 7,
            newest_observed: NEWEST,
            daily_rows: [
              {
                day: "2026-08-02",
                extrinsic_count: 100,
                signed_extrinsic_count: "80",
                total_fee_tao: "1.6",
                total_tip_tao: "0.4",
              },
            ],
            median_rows: [
              {
                day: "2026-08-02",
                median_fee_tao: 0.005,
                median_tip_tao: 0.001,
              },
            ],
            payer_rows: [
              {
                signer: "5A",
                total_fee_tao: "0.9",
                total_tip_tao: "0",
                extrinsic_count: 10,
              },
            ],
          },
        },
      },
    });
    const res = await callTool("get_chain_fees", {}, { env });
    const data = res.body.result.structuredContent;
    assert.equal(data.day_count, 1);
    assert.equal(data.daily[0].median_fee_tao, 0.005);
    assert.equal(data.top_fee_payers[0].signer, "5A");
    assert.equal(data.observed_at, new Date(NEWEST).toISOString());
  });

  test("get_chain_fees with a call_module scope still degrades — the artifact declines filters", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-fees.json": {
        schema_version: 1,
        windows: {
          "7d": {
            days: 7,
            newest_observed: NEWEST,
            daily_rows: [
              {
                day: "2026-08-02",
                extrinsic_count: 100,
                signed_extrinsic_count: "80",
                total_fee_tao: "1.6",
                total_tip_tao: "0.4",
              },
            ],
            median_rows: [],
            payer_rows: [],
          },
        },
      },
    });
    const res = await callTool(
      "get_chain_fees",
      { call_module: "Balances" },
      { env },
    );
    assert.equal(res.body.result.structuredContent.day_count, 0);
  });

  test("get_chain_alpha_volume serves the projected 24h leaderboard", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-alpha-volume.json": {
        schema_version: 1,
        windows: {
          "24h": {
            days: 1,
            rows: [
              {
                netuid: 7,
                event_kind: "StakeAdded",
                alpha_volume: "120",
                tao_volume: "60",
                event_count: 4,
                last_observed: NEWEST,
              },
            ],
          },
        },
      },
    });
    const res = await callTool("get_chain_alpha_volume", {}, { env });
    const data = res.body.result.structuredContent;
    assert.equal(data.window, "24h");
    assert.equal(data.subnet_count, 1);
    assert.equal(data.subnets[0].netuid, 7);
    assert.equal(data.subnets[0].buy_volume_tao, 60);
    assert.equal(data.observed_at, new Date(NEWEST).toISOString());
  });

  test("get_chain_stake_transfers serves the projected leaderboard for the requested window", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-stake-transfers.json": {
        schema_version: 1,
        windows: {
          "30d": {
            days: 30,
            network: { distinct_senders: "4", newest_observed: NEWEST },
            rows: [{ netuid: 7, transfers: "6", distinct_senders: "3" }],
          },
        },
      },
    });
    const res = await callTool(
      "get_chain_stake_transfers",
      { window: "30d" },
      { env },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.window, "30d");
    assert.equal(data.subnet_count, 1);
    assert.equal(data.subnets[0].transfers_per_sender, 2);
    assert.equal(data.network.distinct_senders, 4);
    assert.equal(data.observed_at, new Date(NEWEST).toISOString());
  });

  test("get_chain_transfer_pairs serves the projected corridors sliced to the call's limit", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-transfer-pairs.json": {
        schema_version: 1,
        windows: {
          "7d": {
            days: 7,
            totals: {
              transfer_count: "10",
              total_volume_tao: "500",
              unique_pairs: "3",
              top_pair_volume_tao: "300",
              newest_observed: NEWEST,
            },
            sorts: {
              volume: [
                {
                  from_address: "5A",
                  to_address: "5B",
                  volume_tao: "300",
                  transfer_count: "4",
                  last_block: "123456",
                  last_observed_at: NEWEST,
                },
                {
                  from_address: "5C",
                  to_address: "5D",
                  volume_tao: "150",
                  transfer_count: "6",
                  last_block: "123457",
                  last_observed_at: NEWEST,
                },
              ],
              count: [],
            },
          },
        },
      },
    });
    const res = await callTool(
      "get_chain_transfer_pairs",
      { limit: 1 },
      { env },
    );
    const data = res.body.result.structuredContent;
    assert.equal(data.sort, "volume");
    assert.equal(data.pair_count, 1);
    assert.equal(data.pairs[0].from, "5A");
    assert.equal(data.top_pair_share, 300 / 500);
    assert.equal(data.observed_at, new Date(NEWEST).toISOString());
  });

  test("get_chain_stake_moves serves the projected leaderboard through the shared builder", async () => {
    const env = archiveEnv({
      "metagraph/projections/chain-stake-moves.json": {
        schema_version: 1,
        windows: {
          "7d": {
            days: 7,
            network: { distinct_movers: "5", newest_observed: NEWEST },
            rows: [{ netuid: 3, movements: "10", distinct_movers: "2" }],
          },
        },
      },
    });
    const res = await callTool("get_chain_stake_moves", {}, { env });
    const data = res.body.result.structuredContent;
    assert.equal(data.window, "7d");
    assert.equal(data.subnet_count, 1);
    assert.equal(data.subnets[0].netuid, 3);
    assert.equal(data.subnets[0].movements_per_mover, 5);
    assert.equal(data.network.distinct_movers, 5);
    assert.equal(data.observed_at, new Date(NEWEST).toISOString());
  });

  test("a missing artifact degrades every wave-2 tool to its schema-stable empty", async () => {
    const env = archiveEnv({});
    const cases: [string, Record<string, unknown>, string][] = [
      ["get_network_activity", {}, "day_count"],
      ["get_chain_calls", {}, "call_count"],
      ["get_chain_signers", {}, "signer_count"],
      ["get_chain_fees", {}, "day_count"],
      ["get_chain_alpha_volume", {}, "subnet_count"],
      ["get_chain_stake_transfers", {}, "subnet_count"],
      ["get_chain_transfer_pairs", {}, "pair_count"],
      ["get_chain_stake_moves", {}, "subnet_count"],
    ];
    for (const [tool, args, countField] of cases) {
      const res = await callTool(tool, args, { env });
      assert.equal(
        res.body.result.structuredContent[countField],
        0,
        `${tool}.${countField}`,
      );
    }
  });
});

describe("MCP block-explorer tools (list_blocks, get_block, list_block_extrinsics, get_block_events, list_extrinsics, get_extrinsic)", () => {
  // Tests for the chain block-explorer MCP surface.

  const BLOCK_ROW = {
    block_number: 4200000,
    block_hash: "0x" + "a".repeat(64),
    parent_hash: "0x" + "b".repeat(64),
    author: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    extrinsic_count: 5,
    event_count: 12,
    spec_version: 207,
    observed_at: 1750009000000,
  };

  const EXTRINSIC_ROW = {
    block_number: 4200000,
    extrinsic_index: 3,
    extrinsic_hash: "0x" + "c".repeat(64),
    signer: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    call_module: "SubtensorModule",
    call_function: "set_weights",
    call_args: null,
    // A real boolean: `extrinsics.success` is a `boolean` in the catalog and
    // production serves true/false. `1` is the D1/Postgres shape, and this is
    // a lakehouse row.
    success: true,
    fee_tao: 0.0005,
    tip_tao: null,
    observed_at: 1750009000000,
  };

  const EVENT_ROW = {
    block_number: 4200000,
    event_index: 0,
    event_kind: "WeightsSet",
    hotkey: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    coldkey: null,
    netuid: 7,
    uid: 3,
    amount_tao: null,
    observed_at: 1750009000000,
  };

  // blocks' D1 write path is retired (#4772) and the table is dropped in
  // production, so list_blocks always returns the schema-stable empty feed
  // (buildBlockFeed([], {limit, offset, nextCursor: null})) -- covered by
  // "degrades to empty payload on a cold store" below; row-shaping/pagination
  // (including keyset cursor emission) is still covered directly against the
  // pure builder in tests/blocks.test.ts. A D1 mock, if bound, is never
  // queried -- cursor is still accepted (validated) with an empty feed.
  test("list_blocks accepts a cursor with an empty feed (the store never queried)", async () => {
    const res = await callTool("list_blocks", {
      cursor: "4200000",
      limit: 50,
      offset: 10,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.block_count, 0);
    assert.deepEqual(out.blocks, []);
    assert.equal(out.next_cursor, null);
    assert.equal(out.offset, 10);
  });

  test("list_blocks degrades to empty payload on a cold store", async () => {
    const res = await callTool("list_blocks", {});
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.block_count, 0);
    assert.deepEqual(res.body.result.structuredContent.blocks, []);
  });

  test("list_blocks accepts every REST filter parity param with an empty feed (the store never queried)", async () => {
    const res = await callTool("list_blocks", {
      author: BLOCK_ROW.author,
      spec_version: 207,
      block_start: 100,
      block_end: 200,
      from: 1_000,
      to: 2_000,
      min_extrinsics: 1,
      min_events: 5,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.block_count, 0);
    assert.deepEqual(out.blocks, []);
  });

  test("list_blocks accepts an out-of-range min_events with an empty feed", async () => {
    const res = await callTool("list_blocks", {
      min_events: 9_007_199_254_740_991,
    });
    assert.equal(res.body.result.structuredContent.block_count, 0);
  });

  // blocks' D1 write path is retired (#4772) and the table is dropped in
  // production, so get_block always returns the schema-stable block:null
  // detail (buildBlock(undefined, ref)) -- no D1 lookup (numeric or hash ref,
  // or prev/next neighbor query) happens at all. Row-shaping is still
  // covered directly against the pure builder in tests/blocks.test.ts.
  test("get_block accepts a 0x hash ref with block:null (the store never queried)", async () => {
    const hash = "0x" + "a".repeat(64);
    const res = await callTool("get_block", { ref: hash });
    const out = res.body.result.structuredContent;
    assert.equal(out.ref, hash);
    assert.equal(out.block, null);
    assert.equal(out.prev_block_number, null);
    assert.equal(out.next_block_number, null);
  });

  test("get_block returns block:null for an unknown ref (cold store)", async () => {
    const res = await callTool("get_block", { ref: "9999999" });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.block, null);
  });

  test("get_block rejects a missing ref argument", async () => {
    const res = await callTool("get_block", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ref/);
  });

  // list_block_extrinsics and get_block_events read the chain core alone. With
  // no core and no history owner (a self-hosted deployment) there is nothing
  // to decline for, so a ref keeps the schema-stable block_number:null detail
  // (buildBlockExtrinsics([], ref, null, {...}) / buildBlockEvents([], ref,
  // null, {...})); with a history owner whose core cannot answer, #9208
  // declines rather than answering empty -- both cases are covered below, and
  // the routing itself in tests/chain-core-detail.test.ts +
  // tests/chain-detail-serving.test.ts.
  const BELOW_SEAM_REF = "8000000";

  test("list_block_extrinsics returns empty payload for an unknown ref below the seam", async () => {
    const res = await callTool("list_block_extrinsics", {
      ref: BELOW_SEAM_REF,
      offset: 5,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.block_number, null);
    assert.deepEqual(out.extrinsics, []);
    assert.equal(out.offset, 5);
  });

  test("get_block_events returns empty payload for an unknown ref below the seam", async () => {
    const res = await callTool("get_block_events", {
      ref: BELOW_SEAM_REF,
      offset: 5,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.block_number, null);
    assert.deepEqual(out.events, []);
    assert.equal(out.offset, 5);
  });

  test("both tools DECLINE a ref the history owner's core cannot answer (#9208)", async () => {
    // An empty extrinsics array is indistinguishable from a block that
    // genuinely had none. With no core to read nothing can support that
    // claim, so the tools refuse instead of letting an agent reason from a
    // fabricated zero.
    for (const name of ["list_block_extrinsics", "get_block_events"]) {
      const res = await callTool(
        name,
        { ref: "9999999", offset: 5 },
        { env: { NATIVE_PROJECTIONS: "enabled" } },
      );
      assert.equal(res.body.result.isError, true);
      assert.match(
        res.body.result.content[0].text,
        /not a block without extrinsics or events/,
      );
    }
  });

  // extrinsics' D1 write path is retired (#4772) and the table is dropped in
  // production, so list_extrinsics/get_extrinsic (D1 tail, past a failed/
  // absent Postgres tier) always return the schema-stable empty feed/detail
  // (buildExtrinsicFeed([], {...}) / buildExtrinsic(undefined, ref)) -- no
  // filter/cursor SQL is built at all. Covered by "degrades to empty payload
  // on a cold store" / "returns extrinsic:null for an unknown ref" below; feed and
  // detail row-shaping (including success coercion, composite-ref parsing) is
  // still covered directly against the pure builders in
  // tests/extrinsics.test.ts.
  test("list_extrinsics accepts every REST filter parity param with an empty feed (the store never queried)", async () => {
    const toMs = Date.now();
    const fromMs = toMs - 60_000;
    const res = await callTool("list_extrinsics", {
      block: 4200000,
      signer: EXTRINSIC_ROW.signer,
      call_module: "SubtensorModule",
      call_function: "set_weights",
      call_hash: "0x" + "a".repeat(64),
      success: true,
      block_start: 100,
      block_end: 200,
      from: fromMs,
      to: toMs,
      cursor: "4200000.3",
      offset: 15,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.extrinsic_count, 0);
    assert.deepEqual(out.extrinsics, []);
    assert.equal(out.offset, 15);
  });

  test("list_extrinsics degrades to empty payload on a cold store", async () => {
    const res = await callTool("list_extrinsics", {});
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.extrinsic_count, 0);
    assert.deepEqual(res.body.result.structuredContent.extrinsics, []);
  });

  test("list_extrinsics accepts an inverted from/to time range with an empty feed", async () => {
    const res = await callTool("list_extrinsics", { from: 200, to: 100 });
    assert.equal(res.body.result.structuredContent.extrinsic_count, 0);
  });

  test("list_extrinsics rejects a non-boolean success filter", async () => {
    const res = await callTool("list_extrinsics", { success: "maybe" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /success/);
  });

  test("get_extrinsic returns extrinsic:null by 0x hash (the store never queried)", async () => {
    const hash = "0x" + "c".repeat(64);
    const res = await callTool("get_extrinsic", { ref: hash });
    const out = res.body.result.structuredContent;
    assert.equal(out.ref, hash);
    assert.equal(out.extrinsic, null);
    assert.deepEqual(out.events, []);
  });

  test("get_extrinsic returns extrinsic:null for an unknown ref (cold store)", async () => {
    const res = await callTool("get_extrinsic", { ref: "0x" + "f".repeat(64) });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.extrinsic, null);
  });

  test("get_extrinsic rejects a missing ref argument", async () => {
    const res = await callTool("get_extrinsic", {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ref/);
  });

  // #4694: list_extrinsics/get_extrinsic mirror REST's handleExtrinsics/
  // handleExtrinsic tier-selection exactly (same METAGRAPH_EXTRINSICS_SOURCE
  // flag, same tryDataApiTier fallback contract) -- see the equivalent
  // "flag=postgres" tests for handleExtrinsics/handleExtrinsic in
  // tests/request-handlers-entities.test.ts, which this block mirrors.
  describe("D1 -> Postgres serving cutover (#4694)", () => {
    function dataApi(response: Row) {
      return { fetch: async (request: Request) => response ?? { request } };
    }

    test("list_extrinsics: the lakehouse feed is what the page carries", async () => {
      // WAS "flag=postgres uses Postgres data, the store never queried", reading an
      // `extrinsic_count: 99` off a tier response with an EMPTY extrinsics list
      // -- a count no reader could produce from those rows, which is the tell
      // that nothing derived it. METAGRAPH_EXTRINSICS_SOURCE reads "retired"
      // and forwards nothing, so the request was never made either.
      //
      // loadExtrinsicFeedColdTier answers now, over chain.extrinsics with the
      // generated EXTRINSICS_COLUMNS. The count is the page length, derived.
      const tier = forbiddenDataApi();
      const lake = nativeDetailReaders({
        extrinsics: [EXTRINSIC_ROW, { ...EXTRINSIC_ROW, extrinsic_index: 4 }],
      });
      try {
        const res = await callTool(
          "list_extrinsics",
          {},
          { env: { ...LAKEHOUSE_ENV, ...tier } },
        );
        const out = res.body.result.structuredContent;
        assert.deepEqual(tier.paths, [], "the retired tier was consulted");
        assert.equal(out.extrinsic_count, 2);
        assert.equal(out.extrinsics[0].call_module, "SubtensorModule");
        assert.equal(lake.extrinsicFeed.mock.calls.length, 1);
      } finally {
        lake.restore();
      }
    });

    test("list_extrinsics: surfaces the action-sentence summary field, null for an unmatched call (#8525)", async () => {
      // The summary is DERIVED from (call_module, call_function), so the retired
      // tier's double handing back a `summary` string of its own proved nothing
      // -- it asserted an echo. These rows carry no summary at all; the one
      // below is composed by the formatter, and the unmatched call gets null
      // because no sentence exists for it.
      const lake = nativeDetailReaders({
        extrinsics: [
          { ...EXTRINSIC_ROW, call_module: "Timestamp", call_function: "set" },
          {
            ...EXTRINSIC_ROW,
            extrinsic_index: 4,
            call_module: "NoSuchModule",
            call_function: "no_such_function",
          },
        ],
      });
      try {
        const res = await callTool(
          "list_extrinsics",
          {},
          { env: { ...LAKEHOUSE_ENV } },
        );
        const items = res.body.result.structuredContent.extrinsics;
        assert.equal(items[0].summary, "Set the chain timestamp.");
        assert.equal(items[1].summary, null);
      } finally {
        lake.restore();
      }
    });

    // extrinsics' D1 write path is retired (#4772) and the table is dropped
    // in production, so the tail of the tryDataApiTier ?? chain is now the
    // schema-stable empty feed (buildExtrinsicFeed([], {...})), not a live D1
    // query -- a store mock, if bound, is never queried either way.
    test("list_extrinsics: flag=postgres falls back to the schema-stable empty feed on Postgres failure", async () => {
      const env: Row = {};
      env.METAGRAPH_EXTRINSICS_SOURCE = "data-api";
      env.DATA_API = {
        fetch: async () => {
          throw new Error("boom");
        },
      };
      const res = await callTool("list_extrinsics", {}, { env });
      assert.equal(res.body.result.structuredContent.extrinsic_count, 0);
    });

    test("list_extrinsics: flag absent returns the schema-stable empty feed even when DATA_API is bound (unflipped)", async () => {
      const env: Row = {};
      env.DATA_API = dataApi(
        Response.json({
          schema_version: 1,
          extrinsic_count: 99,
          extrinsics: [],
        }),
      );
      const res = await callTool("list_extrinsics", {}, { env });
      assert.equal(res.body.result.structuredContent.extrinsic_count, 0);
    });

    // "list_extrinsics: flag=postgres forwards filters as REST-equivalent query
    // params" was here, asserting the query string tryDataApiTier built. The
    // flag forwards nothing, and every filter it listed is now a SQL predicate
    // -- asserted where it lands, in "list_extrinsics expresses every filter and
    // skips the tier on call_hash" above, including the call_hash gate that
    // keeps an unexpressible filter from being silently dropped.
    // "get_extrinsic: flag=postgres uses Postgres data, the store never queried"
    // was here: it asserted the URL tryDataApiTier built and read a marker
    // back off the mocked tier. That flag forwards nothing (#10190), so the
    // request was never made -- covered by "get_extrinsic resolves a composite ref and embeds formatted events", through the transport that answers.

    test("get_extrinsic: surfaces the action-sentence summary field (#8525)", async () => {
      // The summary is DERIVED from (call_module, call_function) by the shared
      // formatter, so a tier double returning its own `summary` string asserted
      // an echo. This row carries none; the sentence below is composed.
      const hash = "0x" + "d".repeat(64);
      const lake = nativeDetailReaders({
        extrinsics: [
          {
            ...EXTRINSIC_ROW,
            extrinsic_hash: hash,
            call_module: "Timestamp",
            call_function: "set",
          },
        ],
      });
      try {
        const res = await callTool(
          "get_extrinsic",
          { ref: hash },
          { env: { ...LAKEHOUSE_ENV } },
        );
        assert.equal(
          res.body.result.structuredContent.extrinsic.summary,
          "Set the chain timestamp.",
        );
      } finally {
        lake.restore();
      }
    });

    // extrinsics' D1 write path is retired (#4772) and the table is dropped
    // in production, so the tail of the tryDataApiTier ?? chain is now the
    // schema-stable extrinsic:null detail (buildExtrinsic(undefined, ref)),
    // not a live store query.
    test("get_extrinsic: flag=postgres falls back to the schema-stable empty detail on Postgres failure", async () => {
      const hash = "0x" + "c".repeat(64);
      const env: Row = {};
      env.METAGRAPH_EXTRINSICS_SOURCE = "data-api";
      env.DATA_API = {
        fetch: async () => new Response("err", { status: 500 }),
      };
      const res = await callTool("get_extrinsic", { ref: hash }, { env });
      const out = res.body.result.structuredContent;
      assert.equal(out.ref, hash);
      assert.equal(out.extrinsic, null);
    });

    // "get_extrinsic: flag=postgres forwards the ref in the request path"
    // was here: it asserted the URL tryDataApiTier built and read a marker
    // back off the mocked tier. That flag forwards nothing (#10190), so the
    // request was never made -- the ref is now resolved into a SQL predicate, asserted in "get_extrinsic resolves a composite ref and embeds formatted events", through the transport that answers.
  });

  test("block-explorer payloads validate against their declared outputSchemas", async () => {
    const ajv = new Ajv2020({ strict: false });
    const validatorFor = (name: string) => ajv.compile(outputSchemaFor(name));
    const hash = "0x" + "c".repeat(64);
    // Every block-explorer tool now goes tryDataApiTier -> buildXxx(...) on
    // any miss/outage, never a live store read (#4772/D1 fully eliminated
    // 2026-07-17). These mock the Postgres tier by running the real pure
    // builders directly, so the mocked response is byte-identical to what
    // production would actually serve -- mirrors chainTransfersPostgresEnv
    // above.
    //
    // list_blocks and get_block are the exception: their flag is retired
    // (#10190) and no tier read remains, so they are validated against the
    // cold-tier shape their own fallback builds. The point of the loop is the
    // published SCHEMA, which holds either way.
    const cases = [
      ["list_blocks", {}, {}],
      ["get_block", {}, { ref: "4200000" }],
      [
        "list_block_extrinsics",
        {
          DATA_API: {
            fetch: async () =>
              Response.json({
                data: buildBlockExtrinsics(
                  [EXTRINSIC_ROW],
                  "4200000",
                  4200000,
                  { limit: 50, offset: 0 },
                ),
              }),
          },
        },
        { ref: "4200000" },
      ],
      [
        "get_block_events",
        {
          METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
          DATA_API: {
            fetch: async () =>
              Response.json({
                data: buildBlockEvents([EVENT_ROW], "4200000", 4200000, {
                  limit: 100,
                  offset: 0,
                }),
              }),
          },
        },
        { ref: "4200000" },
      ],
      [
        "list_extrinsics",
        {
          DATA_API: {
            fetch: async () =>
              Response.json(
                buildExtrinsicFeed([EXTRINSIC_ROW], {
                  limit: 50,
                  offset: 0,
                  nextCursor: null,
                }),
              ),
          },
        },
        {},
      ],
      [
        "get_extrinsic",
        {
          DATA_API: {
            fetch: async () =>
              Response.json(
                buildExtrinsic(EXTRINSIC_ROW, hash, [
                  formatAccountEvent(EVENT_ROW),
                ]),
              ),
          },
        },
        { ref: hash },
      ],
    ];
    for (const [name, env, args] of cases as [string, Row, Row][]) {
      const res = await callTool(name, args, { env });
      const validate = validatorFor(name);
      assert.ok(
        validate(res.body.result.structuredContent),
        `${name}: ${JSON.stringify(validate.errors)}`,
      );
    }
  });
});

describe("MCP all-events tier tools (get_block_chain_events, get_extrinsic_chain_events)", () => {
  // Exact upstream JSON from workers/data-api.ts (see tests/data-api.test.ts).
  const DATA_API_BLOCK_CHAIN_EVENTS_PAYLOAD = {
    block_number: 123,
    count: 1,
    events: [
      {
        block_number: 123,
        event_index: 0,
        pallet: "System",
        method: "ExtrinsicSuccess",
        // TEXT, as the lakehouse column holds it.
        args: '{"x":1}',
        phase: "ApplyExtrinsic",
        extrinsic_index: 2,
        observed_at: 100,
      },
    ],
  };
  /** The R2 SQL door: get_extrinsic_chain_events reads the lakehouse feed
   * (#8700), not DATA_API. Records the SQL so a filter can be shown to have
   * reached the WHERE clause rather than merely been accepted. */
  function makeExtrinsicLakehouse({ rows = [] }: Row = {}) {
    const calls: string[] = [];
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)).query);
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, result: { rows } }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    resetDecodeWatermarkCache();
    return {
      calls,
      env: { NATIVE_PROJECTIONS: "enabled", [NATIVE_FIXTURE_ENV]: "cfut_test" },
    };
  }

  const DATA_API_EXTRINSIC_CHAIN_EVENTS_PAYLOAD = {
    count: 1,
    next_before: 123,
    next_cursor: "123.0",
    events: [
      {
        block_number: 123,
        event_index: 0,
        pallet: "System",
        method: "ExtrinsicSuccess",
        // TEXT, as the lakehouse column holds it -- the same correction its
        // sibling DATA_API_BLOCK_CHAIN_EVENTS_PAYLOAD already carries. Despite
        // the name, this payload's `events` are only ever fed to
        // makeExtrinsicLakehouse as ROWS, and `chain_events.args` is a `string`
        // in the catalog. The object form is what this tier RESTORES it to.
        args: '{"x":1}',
        phase: "ApplyExtrinsic",
        extrinsic_index: 2,
        observed_at: 100,
      },
    ],
  };

  function makeDataApi({ payload, status = 200 }: Row = {}) {
    const calls: URL[] = [];
    return {
      calls,
      fetch(request: Request) {
        calls.push(new URL(request.url));
        return Promise.resolve(
          new Response(status === 200 ? JSON.stringify(payload) : "err", {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      },
    };
  }

  test("get_block_chain_events returns raw events for a block", async () => {
    const lake = makeExtrinsicLakehouse({
      rows: [
        {
          block_number: 4_200_000,
          event_index: 0,
          pallet: "Balances",
          method: "Transfer",
          args: "{}",
          phase: "ApplyExtrinsic",
          extrinsic_index: 1,
          observed_at: 1,
        },
      ],
    });
    const res = await callTool(
      "get_block_chain_events",
      { block_number: 4200000 },
      { env: lake.env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.event_count, 1);
    assert.equal(out.events[0].pallet, "Balances");
    assert.ok(lake.calls.length > 0, "the lakehouse was never queried");
    assert.match(lake.calls[0]!, /block_number = 4200000\b/);
  });

  test("get_block_chain_events surfaces the action-sentence summary field, null for an unmatched event (#8525)", async () => {
    const endowedArgs = {
      account: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      free_balance: 1_000_000_000,
    };
    const lake = makeExtrinsicLakehouse({
      rows: [
        {
          block_number: 4_200_000,
          event_index: 0,
          pallet: "Balances",
          method: "Endowed",
          // TEXT, exactly as the lakehouse column holds it -- the summary is
          // computed from the DECODED form, never the raw one.
          args: JSON.stringify(endowedArgs),
          phase: "ApplyExtrinsic",
          extrinsic_index: 1,
          observed_at: 1,
        },
        {
          block_number: 4_200_000,
          event_index: 1,
          pallet: "NoSuchPallet",
          method: "NoSuchEvent",
          args: "{}",
          phase: "ApplyExtrinsic",
          extrinsic_index: 1,
          observed_at: 1,
        },
      ],
    });
    const res = await callTool(
      "get_block_chain_events",
      { block_number: 4200000 },
      { env: lake.env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(
      out.events[0].summary,
      summarizeEvent("Balances", "Endowed", endowedArgs),
    );
    assert.equal(out.events[1].summary, null);
  });

  test("get_block_chain_events round-trips the published event contract", async () => {
    const lake = makeExtrinsicLakehouse({
      rows: DATA_API_BLOCK_CHAIN_EVENTS_PAYLOAD.events,
    });
    const res = await callTool(
      "get_block_chain_events",
      { block_number: 123 },
      { env: lake.env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.block_number, 123);
    assert.equal(out.event_count, 1);
    assert.equal(out.events[0].pallet, "System");
    assert.equal(typeof out.events[0].observed_at, "number");
  });

  test("get_block_chain_events reads its network's own namespace", async () => {
    const lake = makeExtrinsicLakehouse({
      rows: [
        {
          block_number: 7_700_500,
          event_index: 0,
          pallet: "System",
          method: "ExtrinsicSuccess",
          args: "{}",
          phase: "ApplyExtrinsic",
          extrinsic_index: 0,
          observed_at: 1,
        },
      ],
    });
    const res = await callTool(
      "get_block_chain_events",
      { block_number: 7700500, network: "test" },
      { env: lake.env },
    );
    assert.equal(res.body.result.isError, false);
    assert.ok(lake.calls.length > 0, "the lakehouse was never queried");
    for (const q of lake.calls) assert.match(q, /\bchain_testnet\.\w+/);
    assert.equal(res.body.result.structuredContent.event_count, 1);
  });

  test("get_extrinsic_chain_events scopes the read to that block+extrinsic", async () => {
    const lake = makeExtrinsicLakehouse({ rows: [] });
    const res = await callTool(
      "get_extrinsic_chain_events",
      { ref: "4200000-3" },
      { env: lake.env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(lake.calls.length, 1, "the lakehouse was never queried");
    assert.match(lake.calls[0]!, /block_number = 4200000\b/);

    assert.deepEqual(res.body.result.structuredContent.events, []);
  });

  test("get_extrinsic_chain_events round-trips the published event contract", async () => {
    const lake = makeExtrinsicLakehouse({
      rows: [
        {
          block_number: 123,
          event_index: 0,
          pallet: "System",
          method: "ExtrinsicSuccess",
          args: '{"x":1}',
          phase: "ApplyExtrinsic",
          extrinsic_index: 2,
          observed_at: 100,
        },
      ],
    });
    const res = await callTool(
      "get_extrinsic_chain_events",
      { ref: "123-2" },
      { env: lake.env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.event_count, 1);
    assert.equal(out.events[0].pallet, "System");
    // Decoded, not the raw column text -- the same formatter every tier uses.
    assert.equal(typeof out.events[0].args, "object");
    assert.equal(typeof out.events[0].observed_at, "number");
    assert.match(lake.calls[0]!, /block_number = 123\b/);
  });

  test("get_extrinsic_chain_events surfaces the action-sentence summary field (#8525)", async () => {
    const lake = makeExtrinsicLakehouse({
      rows: [
        {
          block_number: 123,
          event_index: 0,
          pallet: "System",
          method: "ExtrinsicSuccess",
          args: "{}",
          phase: "ApplyExtrinsic",
          extrinsic_index: 2,
          observed_at: 100,
        },
      ],
    });
    const res = await callTool(
      "get_extrinsic_chain_events",
      { ref: "123-2" },
      { env: lake.env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.events[0].summary, "Extrinsic executed successfully.");
  });

  test("get_extrinsic_chain_events resumes from a cursor on a follow-up page", async () => {
    const lake = makeExtrinsicLakehouse({
      rows: [
        {
          block_number: 4200000,
          event_index: 9,
          pallet: "System",
          method: "ExtrinsicSuccess",
          args: "{}",
          phase: "ApplyExtrinsic",
          extrinsic_index: 3,
          observed_at: 100,
        },
      ],
    });
    const res = await callTool(
      "get_extrinsic_chain_events",
      { ref: "4200000-3", cursor: "100.4200000.12" },
      { env: lake.env },
    );
    assert.equal(res.body.result.isError, false);
    // A single-block lookup is exact, so the cursor narrows WITHIN the block
    // rather than moving a window.
    assert.match(lake.calls[0]!, /block_number = 4200000\b/);
    assert.equal(
      res.body.result.structuredContent.events[0].method,
      "ExtrinsicSuccess",
    );
  });

  test("get_extrinsic_chain_events rejects a hash ref", async () => {
    const res = await callTool(
      "get_extrinsic_chain_events",
      { ref: "0x" + "a".repeat(64) },
      { env: { DATA_API: makeDataApi({ payload: {} }) } },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /composite/i);
  });

  test("tier_unavailable when DATA_API is absent", async () => {
    for (const [name, args] of [
      ["get_block_chain_events", { block_number: 1 }],
      ["get_extrinsic_chain_events", { ref: "1-0" }],
    ] as [string, Row][]) {
      const res = await callTool(name, args, { env: {} });
      assert.equal(res.body.result.isError, true, name);
      assert.match(res.body.result.content[0].text, /unavailable/i);
    }
  });

  test("all-events tool payloads validate against their declared outputSchemas", async () => {
    const ajv = new Ajv2020({ strict: false });
    const validatorFor = (name: string) => ajv.compile(outputSchemaFor(name));
    const blockLake = makeExtrinsicLakehouse({
      rows: DATA_API_BLOCK_CHAIN_EVENTS_PAYLOAD.events,
    });
    const blockRes = await callTool(
      "get_block_chain_events",
      { block_number: 123 },
      { env: blockLake.env },
    );
    assert.ok(
      validatorFor("get_block_chain_events")(
        blockRes.body.result.structuredContent,
      ),
    );
    const extrinsicLake = makeExtrinsicLakehouse({
      rows: DATA_API_EXTRINSIC_CHAIN_EVENTS_PAYLOAD.events,
    });
    const extrinsicRes = await callTool(
      "get_extrinsic_chain_events",
      { ref: "5870000-3", limit: 10 },
      { env: extrinsicLake.env },
    );
    assert.ok(
      validatorFor("get_extrinsic_chain_events")(
        extrinsicRes.body.result.structuredContent,
      ),
    );
  });
});

describe("MCP tool-input validation — typed errors, never a throw (#742)", () => {
  // INVARIANT: a malformed argument must surface as a tools/call RESULT with
  // isError:true + a stable `invalid_params` code (so an agent branches on the
  // code), NOT as a thrown transport error or a 500. These exercise the
  // optionalEnum / requireString / clampLimit validators across several tools.

  test("optionalEnum rejects an out-of-set value with an invalid_params result", async () => {
    const res = await callTool("list_enrichment_targets", {
      tier: "not-a-real-tier",
    });
    assert.equal(res.status, 200, "transport stays 200; the error is in-band");
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
    assert.match(res.body.result.content[0].text, /must be one of/);
  });

  test("optionalEnum rejects a non-string value the same way", async () => {
    const res = await callTool("find_subnet_opportunities", { board: 7 });
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
  });

  test("requireString rejects a blank/whitespace-only required arg", async () => {
    for (const args of [{ query: "   " }, { query: "" }, { query: 42 }]) {
      const res = await callTool("search_subnets", args);
      assert.equal(res.body.result.isError, true, JSON.stringify(args));
      assert.equal(
        res.body.result.structuredContent.error.code,
        "invalid_params",
      );
      assert.match(res.body.result.content[0].text, /non-empty string/);
    }
  });

  test("an unknown tool name is a typed isError result, not a transport error", async () => {
    // Regression: callTool must return an isError result for an unknown tool
    // (the dispatcher never throws a -32603 for it).
    const res = await callTool("definitely_not_a_tool", {});
    assert.equal(res.status, 200);
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /Unknown tool/);
    // A non-string name is handled the same way (no crash on `.get`).
    const res2 = await rpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: 123, arguments: {} },
    });
    assert.equal(res2.body.result.isError, true);
  });

  test("an unknown JSON-RPC method is a typed method-not-found, not a throw", async () => {
    const res = await rpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/teleport",
      params: {},
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.error.code, -32601);
  });
});

// MCP↔REST parity tools (#393): per-subnet history/concentration-history, per-UID
// neuron history, the subnet chain-event stream, the provider detail, and the
// discovery-bundle artifact reads. Each mirrors its existing REST route's
// data-access (the store runner over the same SQL -- mcpD1Runner in the D1
// era -- or loadArtifactData over the same artifact) so an agent reaches the
// same data through MCP.
describe("MCP parity tools — subnet history / events (store-backed)", () => {
  // neuron_daily's D1 write path is retired (#4772) and the table is dropped
  // in production, so get_subnet_history now goes tryDataApiTier ->
  // buildSubnetHistory([], netuid, {window}) on any miss/outage, never a live
  // D1 read. Real Postgres-tier plumbing is covered by the marker test in
  // "MCP chain-*/subnet-* analytics tools — Postgres tier wiring"; row-shaping
  // is still covered directly against the pure builder in
  // tests/neuron-history.test.ts.
  test("get_subnet_history returns a schema-stable empty series (the store never queried)", async () => {
    const res = await callTool("get_subnet_history", {
      netuid: 1,
      window: "7d",
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 1);
    assert.equal(out.window, "7d");
    assert.equal(out.point_count, 0);
    assert.deepEqual(out.points, []);
  });

  test("get_subnet_history accepts the all window with an empty series", async () => {
    const res = await callTool("get_subnet_history", {
      netuid: 1,
      window: "all",
    });
    assert.equal(res.body.result.structuredContent.window, "all");
  });

  test("get_subnet_history defaults to the 30d window when omitted", async () => {
    const res = await callTool("get_subnet_history", { netuid: 1 });
    assert.equal(res.body.result.structuredContent.window, "30d");
  });

  test("get_subnet_history rejects an unknown window", async () => {
    const res = await callTool("get_subnet_history", {
      netuid: 1,
      window: "5d",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  // D1 fully eliminated (2026-07-17): loadSubnetIdentityHistoryTool
  // (src/mcp-server.ts) tries the Postgres tier first and, on any miss,
  // resolves straight to buildSubnetIdentityHistory([], netuid, {...}) --
  // never a live store read. A D1 mock, if bound, is never queried.
  test("get_subnet_identity_history returns a schema-stable empty timeline when the Postgres tier is unconfigured", async () => {
    const res = await callTool(
      "get_subnet_identity_history",
      { netuid: 86, limit: 10 },
      {},
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 86);
    assert.equal(out.entry_count, 0);
    assert.deepEqual(out.entries, []);
    assert.equal(out.limit, 10);
  });

  // #4832 gap-closure: get_subnet_identity_history mirrors REST's
  // handleSubnetIdentityHistory tier-selection exactly (same
  // METAGRAPH_SUBNET_IDENTITY_SOURCE flag, same tryDataApiTier fallback
  // contract) -- see the equivalent "flag=postgres" tests for
  // handleSubnetIdentityHistory in tests/request-handlers-entities.test.ts,
  // which this block mirrors. Also mirrors list_extrinsics/get_extrinsic's own
  // "D1 -> Postgres serving cutover (#4694)" block in the block-explorer
  // describe above.
  // DESCRIBE REMOVED (#10190): "get_subnet_identity_history D1 -> Postgres serving
  // cutover" -- three tests on a cutover between two stores that no longer exist,
  // asserting a forward that never happened and a D1 that was never queried
  // because there is no D1. Restore against a live source with #10710.

  // neuron_daily's D1 write path is retired (#4772) and the table is dropped
  // in production, so get_neuron_history always returns the schema-stable
  // empty series (buildNeuronHistory([], netuid, uid, {window})) -- no D1
  // query happens at all. Per-day row-shaping is still covered directly
  // against the pure builder in tests/neuron-history.test.ts.
  test("get_neuron_history returns a schema-stable empty series (the store never queried)", async () => {
    const res = await callTool("get_neuron_history", {
      netuid: 1,
      uid: 3,
      window: "30d",
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 1);
    assert.equal(out.uid, 3);
    assert.equal(out.point_count, 0);
    assert.deepEqual(out.points, []);
  });

  test("get_neuron_history requires a non-negative uid", async () => {
    const res = await callTool("get_neuron_history", { netuid: 1 });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /uid/);
  });

  // neuron_daily's D1 write path is retired (#4772) and the table is dropped
  // in production, so get_subnet_concentration_history always returns the
  // schema-stable empty series (buildConcentrationHistory([], netuid,
  // {window, capped:false})) -- covered by the equivalent empty-series
  // assertion in the "MCP economics + metagraph data tools" describe block
  // above; per-day row-shaping is still covered directly against the pure
  // builder in tests/concentration.test.ts.

  test("get_subnet_concentration_history rejects the 1y window (smaller set)", async () => {
    const res = await callTool("get_subnet_concentration_history", {
      netuid: 1,
      window: "1y",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });

  // account_events' D1 write path is retired (#4772) and the table is
  // dropped in production, so get_subnet_events always returns the
  // schema-stable empty feed (buildSubnetEvents([], netuid, {limit, offset,
  // nextCursor: null})) -- covered by "the parity history/events tools
  // degrade to empty payloads on a cold store" below. buildSubnetEvents shares
  // formatAccountEvent's row-mapping with buildAccountEvents, which is
  // covered with real rows in tests/account-events.test.ts; kind is still
  // validated (and other args accepted) with an empty feed and a null
  // next_cursor.
  test("get_subnet_events accepts kind and echoes the limit with an empty feed", async () => {
    const res = await callTool("get_subnet_events", {
      netuid: 1,
      kind: "StakeAdded",
      limit: 1,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 1);
    assert.equal(out.event_count, 0);
    assert.equal(out.limit, 1);
    assert.deepEqual(out.events, []);
    assert.equal(out.next_cursor, null);
  });

  test("get_subnet_events rejects an unknown event kind before the store", async () => {
    let called = false;
    const env = {
      METAGRAPH_HEALTH_DB: {
        prepare() {
          return {
            bind() {
              called = true;
              return { all: () => Promise.resolve({ results: [] }) };
            },
          };
        },
      },
    };
    const res = await callTool(
      "get_subnet_events",
      { netuid: 1, kind: "Nonexistent" },
      { env },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /supported event kind/i);
    assert.equal(called, false);
  });

  test("get_subnet_events accepts an ingested non-indexed kind (Transfer) with an empty feed", async () => {
    const res = await callTool("get_subnet_events", {
      netuid: 1,
      kind: "Transfer",
    });
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(res.body.result.structuredContent.events, []);
  });

  test("get_subnet_events accepts block_start/block_end/cursor with an empty feed and null next_cursor", async () => {
    const res = await callTool("get_subnet_events", {
      netuid: 1,
      block_start: 100,
      block_end: 900,
      cursor: "200.2",
      limit: 1,
      offset: 99,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.event_count, 0);
    assert.deepEqual(out.events, []);
    assert.equal(out.next_cursor, null);
  });

  test("get_subnet_events rejects a non-integer block_start", async () => {
    const res = await callTool(
      "get_subnet_events",
      { netuid: 1, block_start: "bad" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /block_start/i);
  });

  test("get_subnet_events clamps an over-range limit like the REST route", async () => {
    const res = await callTool("get_subnet_events", {
      netuid: 1,
      limit: 5000,
    });
    // clampLimit(5000, 100, 1000) → 1000, echoed in the payload.
    assert.equal(res.body.result.structuredContent.limit, 1000);
  });

  test("the parity history/events tools degrade to empty payloads on a cold store", async () => {
    const history = await callTool("get_subnet_history", { netuid: 1 });
    assert.equal(history.body.result.isError, false);
    assert.equal(history.body.result.structuredContent.point_count, 0);

    const neuronHistory = await callTool("get_neuron_history", {
      netuid: 1,
      uid: 0,
    });
    assert.equal(neuronHistory.body.result.structuredContent.point_count, 0);

    const concentration = await callTool("get_subnet_concentration_history", {
      netuid: 1,
    });
    assert.equal(concentration.body.result.structuredContent.point_count, 0);

    const events = await callTool("get_subnet_events", { netuid: 1 });
    assert.equal(events.body.result.structuredContent.event_count, 0);
    assert.deepEqual(events.body.result.structuredContent.degraded, {
      reason: "unavailable",
    });
    assert.equal(events.body.result.structuredContent.next_cursor, null);
  });

  test("the parity history/events tools reject a negative netuid", async () => {
    for (const name of [
      "get_subnet_history",
      "get_subnet_concentration_history",
      "get_subnet_events",
    ]) {
      const res = await callTool(name, { netuid: -1 });
      assert.equal(res.body.result.isError, true, `${name} must reject -1`);
    }
  });
});

describe("MCP parity tools — provider + discovery bundle (artifact-backed)", () => {
  test("get_provider_detail returns the provider artifact (no endpoints by default)", async () => {
    const deps = makeDeps({
      "/metagraph/providers/datura.json": {
        id: "datura",
        slug: "datura",
        name: "Datura",
        authority: "official",
      },
    });
    const res = await callTool(
      "get_provider_detail",
      { slug: "datura" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.slug, "datura");
    assert.equal(out.name, "Datura");
    // No endpoints wrapper unless include_endpoints was set.
    assert.equal("provider" in out, false);
  });

  test("get_provider_detail attaches endpoints when include_endpoints is set", async () => {
    const deps = makeDeps({
      "/metagraph/providers/datura.json": { slug: "datura", name: "Datura" },
      "/metagraph/providers/datura/endpoints.json": {
        endpoints: [{ surface_id: "datura-api", url: "https://x" }],
      },
    });
    const res = await callTool(
      "get_provider_detail",
      { slug: "datura", include_endpoints: true },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.provider.slug, "datura");
    assert.equal(out.endpoints.endpoints[0].surface_id, "datura-api");
  });

  test("get_provider_detail null-fills endpoints when the artifact is absent", async () => {
    const deps = makeDeps({
      "/metagraph/providers/lonely.json": { slug: "lonely" },
    });
    const res = await callTool(
      "get_provider_detail",
      { slug: "lonely", include_endpoints: true },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.provider.slug, "lonely");
    assert.equal(out.endpoints, null);
  });

  test("get_provider_detail is not_found when the provider artifact is missing", async () => {
    const res = await callTool("get_provider_detail", { slug: "ghost" });
    assert.equal(res.body.result.isError, true);
    assert.equal(res.body.result.structuredContent.error.code, "not_found");
  });

  test("get_provider_detail rejects a slug that could escape the namespace", async () => {
    const res = await callTool("get_provider_detail", { slug: "../secrets" });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid characters/);
  });

  test("list_fixtures returns the fixtures index artifact", async () => {
    const deps = makeDeps({
      "/metagraph/fixtures.json": {
        candidate_count: 2,
        coverage: [{ surface_id: "a", status: "captured" }],
      },
    });
    const res = await callTool("list_fixtures", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.candidate_count, 2);
    assert.equal(out.coverage[0].surface_id, "a");
  });

  test("list_schemas returns the schemas index artifact", async () => {
    const deps = makeDeps({
      "/metagraph/schemas/index.json": {
        schemas: [{ netuid: 6, drift_status: "new" }],
      },
    });
    const res = await callTool("list_schemas", {}, { deps });
    assert.equal(
      res.body.result.structuredContent.schemas[0].drift_status,
      "new",
    );
  });

  test("list_search_index returns filtered document rows", async () => {
    const deps = makeDeps({
      "/metagraph/search-index.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        documents: [
          {
            id: "subnet-7",
            kind: "subnet",
            netuid: 7,
            slug: "sn-7",
            title: "Subnet Seven",
          },
          {
            id: "provider-datura",
            kind: "provider",
            slug: "datura",
            title: "Datura",
          },
        ],
      },
    });
    const res = await callTool(
      "list_search_index",
      { q: "Subnet", limit: 5 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.documents[0].netuid, 7);
  });

  test("list_search_index reports not_found when the artifact is absent", async () => {
    const res = await callTool("list_search_index", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Search index snapshot unavailable/,
    );
  });

  test("list_search_index payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_search_index");
    const deps = makeDeps({
      "/metagraph/search-index.json": {
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        documents: [
          {
            artifact_path: "/metagraph/providers.json",
            id: "provider:404-gen",
            subtitle: "subnet-team",
            title: "404-GEN",
            type: "provider",
            url: "https://www.404.xyz/",
          },
        ],
      },
    });
    const res = await callTool("list_search_index", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_search returns document rows across all types", async () => {
    const deps = makeDeps({
      "/metagraph/search.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        documents: [
          {
            id: "subnet-7",
            type: "subnet",
            netuid: 7,
            slug: "sn-7",
            title: "Subnet Seven",
            tokens: ["seven"],
          },
          {
            id: "provider-datura",
            type: "provider",
            slug: "datura",
            title: "Datura",
            tokens: ["datura", "gpu"],
          },
        ],
      },
    });
    const res = await callTool("list_search", { q: "gpu", limit: 5 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.documents[0].type, "provider");
    assert.deepEqual(out.documents[0].tokens, ["datura", "gpu"]);
  });

  test("list_search reports not_found when the artifact is absent", async () => {
    const res = await callTool("list_search", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Search snapshot unavailable/,
    );
  });

  test("list_search payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_search");
    const deps = makeDeps({
      "/metagraph/search.json": {
        documents: [{ id: "subnet-7", title: "Subnet Seven" }],
      },
    });
    const res = await callTool("list_search", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_providers returns filtered provider rows", async () => {
    const deps = makeDeps({
      "/metagraph/providers.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        schema_version: 1,
        providers: [
          {
            id: "datura",
            kind: "data-provider",
            authority: "official",
            name: "Datura",
          },
          {
            id: "community-x",
            kind: "data-provider",
            authority: "community",
            name: "Community X",
          },
        ],
      },
    });
    const res = await callTool(
      "list_providers",
      { authority: "official", limit: 5 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.providers[0].id, "datura");
    assert.equal(out.generated_at, "2026-07-01T00:00:00.000Z");
  });

  test("list_providers reports not_found when the artifact is absent", async () => {
    const res = await callTool("list_providers", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Providers index unavailable/,
    );
  });

  test("list_providers payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_providers");
    const deps = makeDeps({
      "/metagraph/providers.json": {
        // A real captured production row, trimmed to one item. Deriving these
        // tool schemas from their route ArtifactSchema (#9796) made the item
        // shape specific; a three-key stub satisfied the open object the copy
        // used to publish and nothing else.
        schema_version: 1,
        generated_at: "2026-01-01T00:00:00Z",
        providers: [
          {
            id: "404-gen",
            name: "404-GEN",
            kind: "subnet-team",
            authority: "community",
            website_url: "https://www.404.xyz/",
            schema_version: 1,
          },
        ],
      },
    });
    const res = await callTool("list_providers", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  function providersDeps() {
    return makeDeps({
      "/metagraph/providers.json": {
        generated_at: "2026-01-01T00:00:00Z",
        providers: [
          {
            id: "datura",
            kind: "data-provider",
            authority: "official",
            name: "Datura",
          },
          {
            id: "chutes",
            kind: "infrastructure-provider",
            authority: "official",
            name: "Chutes",
          },
          {
            id: "community-x",
            kind: "data-provider",
            authority: "community",
            name: "Community X",
          },
        ],
      },
    });
  }

  test("list_providers filters by id, kind, and authority", async () => {
    const deps = providersDeps();
    const byId = (await callTool("list_providers", { id: "chutes" }, { deps }))
      .body.result.structuredContent;
    assert.equal(byId.total, 1);
    assert.equal(byId.providers[0].name, "Chutes");

    const byKind = (
      await callTool(
        "list_providers",
        { kind: "infrastructure-provider" },
        { deps },
      )
    ).body.result.structuredContent;
    assert.equal(byKind.total, 1);
    assert.equal(byKind.providers[0].id, "chutes");

    const byAuthority = (
      await callTool("list_providers", { authority: "official" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byAuthority.total, 2);
  });

  test("list_providers combines filters (AND) and reports total vs returned", async () => {
    const deps = providersDeps();
    const res = await callTool(
      "list_providers",
      { kind: "data-provider", authority: "community" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 1);
    assert.equal(out.returned, 1);
    assert.equal(out.providers[0].id, "community-x");
  });

  test("list_providers paginates the filtered list with limit/cursor", async () => {
    const deps = providersDeps();
    const res = await callTool(
      "list_providers",
      { sort: "name", order: "asc", limit: 1, cursor: 1 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 3);
    assert.equal(out.returned, 1);
    assert.equal(out.cursor, 1);
    assert.equal(out.providers[0].id, "community-x");
  });

  test("list_providers rejects an unknown kind/authority enum value", async () => {
    const deps = providersDeps();
    const badKind = await callTool(
      "list_providers",
      { kind: "not-a-kind" },
      { deps },
    );
    assert.equal(badKind.body.result.isError, true);

    const badAuthority = await callTool(
      "list_providers",
      { authority: "not-an-authority" },
      { deps },
    );
    assert.equal(badAuthority.body.result.isError, true);
  });

  test("list_providers is schema-stable when the artifact has no providers array", async () => {
    const deps = makeDeps({
      "/metagraph/providers.json": { generated_at: "2026-01-01T00:00:00Z" },
    });
    const res = await callTool("list_providers", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.providers, []);
    assert.equal(out.total, 0);
    assert.equal(out.returned, 0);
  });

  test("list_surfaces returns filtered surface rows", async () => {
    const deps = makeDeps({
      "/metagraph/surfaces.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        schema_version: 1,
        surfaces: [
          { netuid: 7, kind: "openapi", provider: "datura" },
          { netuid: 12, kind: "openapi", provider: "datura" },
        ],
      },
    });
    const res = await callTool(
      "list_surfaces",
      { netuid: 7, limit: 5 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.surfaces[0].netuid, 7);
    assert.equal(out.generated_at, "2026-07-01T00:00:00.000Z");
  });

  describe("list_surfaces boolean filters (#10008)", () => {
    // These three were declared by the curated-surfaces collection and NOT
    // passable from MCP. The collection's own comment records why they were
    // moved server-side: the UI applied them client-side over one loaded page
    // and showed 6 of 1,184 matches -- "a filter that silently under-reports
    // by 99% is worse than one that errors, because it looks like it worked".
    // An agent narrowing a page it fetched was in exactly that position.
    const deps = () =>
      makeDeps({
        "/metagraph/surfaces.json": {
          generated_at: "2026-07-01T00:00:00.000Z",
          schema_version: 1,
          surfaces: [
            {
              netuid: 1,
              kind: "openapi",
              auth_required: true,
              public_safe: false,
              rate_limit_notes: "10/s",
            },
            {
              netuid: 2,
              kind: "openapi",
              auth_required: false,
              public_safe: true,
            },
            {
              netuid: 3,
              kind: "docs",
              auth_required: false,
              public_safe: true,
              rate_limit_notes: "60/m",
            },
          ],
        },
      });

    // Each assertion checks the ROWS. A filter accepted and dropped would pass
    // a schema-only test while returning everything.
    test("auth_required narrows to the authenticated surfaces", async () => {
      const res = await callTool(
        "list_surfaces",
        { auth_required: "true" },
        { deps: deps() },
      );
      assert.deepEqual(
        (res.body.result.structuredContent.surfaces as Row[]).map(
          (s: Row) => s.netuid,
        ),
        [1],
      );
    });

    test("public_safe narrows the other way", async () => {
      const res = await callTool(
        "list_surfaces",
        { public_safe: "true" },
        { deps: deps() },
      );
      assert.deepEqual(
        (res.body.result.structuredContent.surfaces as Row[]).map(
          (s: Row) => s.netuid,
        ),
        [2, 3],
      );
    });

    test("rate_limited is a PRESENCE filter over rate_limit_notes", async () => {
      // Not a claim that an unlimited surface exists -- `false` means the
      // record declares no notes, which is what presenceFilters expresses.
      const res = await callTool(
        "list_surfaces",
        { rate_limited: "true" },
        { deps: deps() },
      );
      assert.deepEqual(
        (res.body.result.structuredContent.surfaces as Row[]).map(
          (s: Row) => s.netuid,
        ),
        [1, 3],
      );
    });

    test("they compose with the filters that already worked", async () => {
      const res = await callTool(
        "list_surfaces",
        { kind: "openapi", public_safe: "true" },
        { deps: deps() },
      );
      assert.deepEqual(
        (res.body.result.structuredContent.surfaces as Row[]).map(
          (s: Row) => s.netuid,
        ),
        [2],
      );
    });

    test("a non-boolean value is refused, not ignored", async () => {
      const res = await callTool(
        "list_surfaces",
        { auth_required: "yes" },
        { deps: deps() },
      );
      assert.equal(res.body.result.isError, true);
      assert.equal(
        res.body.result.structuredContent.error.code,
        "invalid_params",
      );
    });

    test("omitting them returns every row, exactly as before", async () => {
      const res = await callTool("list_surfaces", {}, { deps: deps() });
      assert.equal(
        (res.body.result.structuredContent.surfaces as Row[]).length,
        3,
      );
    });
  });

  test("list_surfaces reports not_found when the artifact is absent", async () => {
    const res = await callTool("list_surfaces", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Curated surfaces catalog unavailable/,
    );
  });

  test("list_surfaces payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_surfaces");
    const deps = makeDeps({
      "/metagraph/surfaces.json": {
        // A real captured production row, trimmed to one item. Deriving these
        // tool schemas from their route ArtifactSchema (#9796) made the item
        // shape specific; a three-key stub satisfied the open object the copy
        // used to publish and nothing else.
        schema_version: 1,
        generated_at: "2026-01-01T00:00:00Z",
        surfaces: [
          {
            id: "bittensor-networks-docs",
            netuid: 0,
            kind: "docs",
            provider: "opentensor",
            url: "https://docs.learnbittensor.org/concepts/bittensor-networks",
            authority: "official",
            auth_required: false,
            public_safe: true,
          },
        ],
      },
    });
    const res = await callTool("list_surfaces", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  function surfacesDeps() {
    return makeDeps({
      "/metagraph/surfaces.json": {
        generated_at: "2026-01-01T00:00:00Z",
        surfaces: [
          { netuid: 7, kind: "openapi", provider: "datura" },
          { netuid: 7, kind: "subnet-api", provider: "chutes" },
          { netuid: 12, kind: "openapi", provider: "datura" },
        ],
      },
    });
  }

  test("list_surfaces filters by netuid, kind, and provider", async () => {
    const deps = surfacesDeps();
    const byNetuid = (await callTool("list_surfaces", { netuid: 12 }, { deps }))
      .body.result.structuredContent;
    assert.equal(byNetuid.total, 1);
    assert.equal(byNetuid.surfaces[0].provider, "datura");

    const byKind = (
      await callTool("list_surfaces", { kind: "subnet-api" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byKind.total, 1);
    assert.equal(byKind.surfaces[0].provider, "chutes");

    const byProvider = (
      await callTool("list_surfaces", { provider: "datura" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byProvider.total, 2);
  });

  test("list_surfaces combines filters (AND) and reports total vs returned", async () => {
    const deps = surfacesDeps();
    const res = await callTool(
      "list_surfaces",
      { netuid: 7, provider: "datura" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 1);
    assert.equal(out.returned, 1);
    assert.equal(out.surfaces[0].kind, "openapi");
  });

  test("list_surfaces paginates the filtered list with limit/cursor", async () => {
    const deps = surfacesDeps();
    const res = await callTool(
      "list_surfaces",
      { sort: "provider", order: "asc", limit: 1, cursor: 1 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 3);
    assert.equal(out.returned, 1);
    assert.equal(out.cursor, 1);
    assert.equal(out.surfaces[0].provider, "datura");
    assert.equal(out.surfaces[0].netuid, 7);
  });

  test("list_surfaces rejects an unknown kind enum value", async () => {
    const deps = surfacesDeps();
    const res = await callTool(
      "list_surfaces",
      { kind: "not-a-kind" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("list_surfaces is schema-stable when the artifact has no surfaces array", async () => {
    const deps = makeDeps({
      "/metagraph/surfaces.json": { generated_at: "2026-01-01T00:00:00Z" },
    });
    const res = await callTool("list_surfaces", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.surfaces, []);
    assert.equal(out.total, 0);
    assert.equal(out.returned, 0);
  });

  test("list_candidates returns the candidates catalog artifact", async () => {
    const deps = makeDeps({
      "/metagraph/candidates.json": {
        generated_at: "2026-01-01T00:00:00Z",
        candidates: [{ netuid: 7, kind: "openapi", provider: "datura" }],
      },
    });
    const res = await callTool("list_candidates", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.candidates[0].netuid, 7);
    assert.equal(out.generated_at, "2026-01-01T00:00:00Z");
  });

  test("list_candidates rejects an unexpected argument", async () => {
    const res = await callTool("list_candidates", { bogus: 1 });
    assert.equal(res.body.result.isError, true);
  });

  function candidatesDeps() {
    return makeDeps({
      "/metagraph/candidates.json": {
        generated_at: "2026-01-01T00:00:00Z",
        candidates: [
          {
            netuid: 7,
            kind: "openapi",
            provider: "datura",
            state: "verified",
          },
          {
            netuid: 7,
            kind: "subnet-api",
            provider: "chutes",
            state: "schema-valid",
          },
          {
            netuid: 12,
            kind: "openapi",
            provider: "datura",
            state: "stale",
          },
        ],
      },
    });
  }

  test("list_candidates filters by netuid, kind, provider, and state", async () => {
    const deps = candidatesDeps();
    const byNetuid = (
      await callTool("list_candidates", { netuid: 12 }, { deps })
    ).body.result.structuredContent;
    assert.equal(byNetuid.total, 1);
    assert.equal(byNetuid.candidates[0].provider, "datura");

    const byKind = (
      await callTool("list_candidates", { kind: "subnet-api" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byKind.total, 1);
    assert.equal(byKind.candidates[0].provider, "chutes");

    const byProvider = (
      await callTool("list_candidates", { provider: "datura" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byProvider.total, 2);

    const byState = (
      await callTool("list_candidates", { state: "stale" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byState.total, 1);
    assert.equal(byState.candidates[0].netuid, 12);
  });

  test("list_candidates filters by id (case-insensitive exact match) (#7889)", async () => {
    const deps = makeDeps({
      "/metagraph/candidates.json": {
        generated_at: "2026-01-01T00:00:00Z",
        candidates: [
          {
            id: "sn-7-openapi",
            netuid: 7,
            kind: "openapi",
            provider: "datura",
            state: "verified",
            confidence: "high",
          },
          {
            id: "sn-7-website",
            netuid: 7,
            kind: "website",
            provider: "datura",
            state: "schema-valid",
            confidence: "low",
          },
          {
            id: "sn-12-openapi",
            netuid: 12,
            kind: "openapi",
            provider: "datura",
            state: "stale",
            confidence: "medium",
          },
        ],
      },
    });
    const lower = (
      await callTool("list_candidates", { id: "sn-7-openapi" }, { deps })
    ).body.result.structuredContent;
    assert.equal(lower.total, 1);
    assert.equal(lower.candidates[0].id, "sn-7-openapi");

    const upper = (
      await callTool("list_candidates", { id: "SN-7-OPENAPI" }, { deps })
    ).body.result.structuredContent;
    assert.equal(upper.total, 1);
    assert.equal(upper.candidates[0].id, "sn-7-openapi");
  });

  test("list_candidates filters by confidence (#7889)", async () => {
    const deps = makeDeps({
      "/metagraph/candidates.json": {
        generated_at: "2026-01-01T00:00:00Z",
        candidates: [
          {
            id: "sn-7-openapi",
            netuid: 7,
            kind: "openapi",
            confidence: "high",
            provider: "datura",
            state: "verified",
          },
          {
            id: "sn-7-website",
            netuid: 7,
            kind: "website",
            confidence: "low",
            provider: "datura",
            state: "schema-valid",
          },
          {
            id: "sn-12-openapi",
            netuid: 12,
            kind: "openapi",
            confidence: "medium",
            provider: "datura",
            state: "stale",
          },
        ],
      },
    });
    const byMedium = (
      await callTool("list_candidates", { confidence: "medium" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byMedium.total, 1);
    assert.equal(byMedium.candidates[0].id, "sn-12-openapi");
    assert.ok(
      byMedium.candidates.every((row: Row) => row.confidence === "medium"),
    );

    const bad = await callTool(
      "list_candidates",
      { confidence: "extreme" },
      { deps },
    );
    assert.equal(bad.body.result.isError, true);
    assert.match(bad.body.result.content[0].text, /invalid_params/);
  });

  test("list_candidates combines filters (AND) and reports total vs returned", async () => {
    const deps = candidatesDeps();
    const res = await callTool(
      "list_candidates",
      { netuid: 7, provider: "datura" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 1);
    assert.equal(out.returned, 1);
    assert.equal(out.candidates[0].kind, "openapi");
  });

  test("list_candidates paginates the filtered list with limit/cursor", async () => {
    const deps = candidatesDeps();
    const res = await callTool(
      "list_candidates",
      { limit: 1, cursor: 1 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 3);
    assert.equal(out.returned, 1);
    assert.equal(out.cursor, 1);
    assert.equal(out.next_cursor, 2);
    assert.equal(out.candidates[0].provider, "chutes");
  });

  test("list_candidates rejects an unknown kind/state enum value", async () => {
    const deps = candidatesDeps();
    const badKind = await callTool(
      "list_candidates",
      { kind: "not-a-kind" },
      { deps },
    );
    assert.equal(badKind.body.result.isError, true);
    assert.match(badKind.body.result.content[0].text, /invalid_params/);

    const badState = await callTool(
      "list_candidates",
      { state: "not-a-state" },
      { deps },
    );
    assert.equal(badState.body.result.isError, true);
  });

  test("list_candidates is schema-stable when the artifact has no candidates array", async () => {
    const deps = makeDeps({
      "/metagraph/candidates.json": { generated_at: "2026-01-01T00:00:00Z" },
    });
    const res = await callTool("list_candidates", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.candidates, []);
    assert.equal(out.total, 0);
    assert.equal(out.returned, 0);
  });

  // #10605: the four document-shaped tools whose routes published a page while
  // the tools could not pass one. What is worth pinning is not that the
  // argument exists -- the parity validator asserts that -- but that it reaches
  // the SAME engine the route uses, so the two surfaces cannot answer
  // differently.
  test("list_fixtures pages, sorts and reports the page it applied", async () => {
    const deps = makeDeps({
      "/metagraph/fixtures.json": {
        generated_at: "2026-01-01T00:00:00Z",
        fixtures: [
          { surface_id: "c", netuid: 3, captured_at: "2026-01-03T00:00:00Z" },
          { surface_id: "a", netuid: 1, captured_at: "2026-01-01T00:00:00Z" },
          { surface_id: "b", netuid: 2, captured_at: "2026-01-02T00:00:00Z" },
        ],
      },
    });
    const res = await callTool(
      "list_fixtures",
      { limit: 2, sort: "surface_id", order: "asc" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(
      out.fixtures.map((f: Row) => f.surface_id),
      ["a", "b"],
    );
    // total spans the unfiltered set, so the rest stays reachable by paging
    // rather than being silently gone. Flattened onto the envelope, matching
    // every other tool that goes through this helper.
    assert.equal(out.total, 3);
    assert.equal(out.returned, 2);
    assert.equal(out.limit, 2);
  });

  test("list_fixtures rejects a sort key its route does not publish", async () => {
    // The enum comes from API_QUERY_COLLECTIONS.fixtures.sort_fields, so a key
    // the route cannot sort by is refused here rather than ignored downstream.
    const deps = makeDeps({
      "/metagraph/fixtures.json": { fixtures: [] },
    });
    const res = await callTool("list_fixtures", { sort: "nope" }, { deps });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("list_fixtures with no limit takes the shared MCP page default", async () => {
    // The tool declares the CEILING and no default; applyMcpQueryFilters owns
    // what an omitted limit means. Two defaults for one question is the thing
    // this split exists to avoid.
    const deps = makeDeps({
      "/metagraph/fixtures.json": {
        fixtures: Array.from({ length: 30 }, (_, i) => ({
          surface_id: `s${i}`,
          netuid: i,
        })),
      },
    });
    const res = await callTool("list_fixtures", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.fixtures.length, 20);
    assert.equal(out.limit, 20);
    assert.equal(out.total, 30);
  });

  test("get_contracts pages its artifacts rows", async () => {
    const deps = makeDeps({
      "/metagraph/contracts.json": {
        artifacts: [
          { id: "b", path: "/b.json" },
          { id: "a", path: "/a.json" },
        ],
      },
    });
    const res = await callTool(
      "get_contracts",
      { limit: 1, sort: "id", order: "asc" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.artifacts.length, 1);
    assert.equal(out.artifacts[0].id, "a");
    assert.equal(out.total, 2);
  });

  test("list_endpoints returns the endpoints catalog artifact", async () => {
    const deps = makeDeps({
      "/metagraph/endpoints.json": {
        generated_at: "2026-01-01T00:00:00Z",
        endpoints: [{ netuid: 7, kind: "rest", provider: "datura" }],
      },
    });
    const res = await callTool("list_endpoints", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.endpoints[0].netuid, 7);
    assert.equal(out.generated_at, "2026-01-01T00:00:00Z");
  });

  test("list_endpoints rejects an unexpected argument", async () => {
    const deps = makeDeps({
      "/metagraph/endpoints.json": {
        generated_at: "2026-01-01T00:00:00Z",
        endpoints: [{ netuid: 7, kind: "rest", provider: "datura" }],
      },
    });
    const res = await callTool("list_endpoints", { bogus: 1 }, { deps });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  function endpointsDeps() {
    return makeDeps({
      "/metagraph/endpoints.json": {
        generated_at: "2026-01-01T00:00:00Z",
        endpoints: [
          {
            netuid: 7,
            kind: "subnet-api",
            layer: "subnet-app",
            provider: "datura",
            publication_state: "monitored",
            status: "ok",
            pool_eligible: false,
          },
          {
            netuid: 7,
            kind: "openapi",
            layer: "docs-provider",
            provider: "chutes",
            publication_state: "verified",
            status: "degraded",
            pool_eligible: false,
          },
          {
            netuid: 12,
            kind: "subtensor-rpc",
            layer: "bittensor-base",
            provider: "datura",
            publication_state: "pool-eligible",
            status: "ok",
            pool_eligible: true,
          },
        ],
      },
    });
  }

  test("list_endpoints filters by kind, layer, netuid, provider, publication_state, status, pool_eligible", async () => {
    const deps = endpointsDeps();
    const byKind = (
      await callTool("list_endpoints", { kind: "openapi" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byKind.total, 1);
    assert.equal(byKind.endpoints[0].provider, "chutes");

    const byLayer = (
      await callTool("list_endpoints", { layer: "bittensor-base" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byLayer.total, 1);
    assert.equal(byLayer.endpoints[0].netuid, 12);

    const byNetuid = (await callTool("list_endpoints", { netuid: 7 }, { deps }))
      .body.result.structuredContent;
    assert.equal(byNetuid.total, 2);

    const byProvider = (
      await callTool("list_endpoints", { provider: "datura" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byProvider.total, 2);

    const byPubState = (
      await callTool(
        "list_endpoints",
        { publication_state: "verified" },
        { deps },
      )
    ).body.result.structuredContent;
    assert.equal(byPubState.total, 1);
    assert.equal(byPubState.endpoints[0].kind, "openapi");

    const byStatus = (
      await callTool("list_endpoints", { status: "degraded" }, { deps })
    ).body.result.structuredContent;
    assert.equal(byStatus.total, 1);

    const byPoolEligible = (
      await callTool("list_endpoints", { pool_eligible: true }, { deps })
    ).body.result.structuredContent;
    assert.equal(byPoolEligible.total, 1);
    assert.equal(byPoolEligible.endpoints[0].netuid, 12);
  });

  test("list_endpoints combines filters (AND) and reports total vs returned", async () => {
    const deps = endpointsDeps();
    const res = await callTool(
      "list_endpoints",
      { netuid: 7, status: "ok" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 1);
    assert.equal(out.returned, 1);
    assert.equal(out.endpoints[0].provider, "datura");
  });

  test("list_endpoints paginates the filtered list with limit/cursor", async () => {
    const deps = endpointsDeps();
    const res = await callTool(
      "list_endpoints",
      { limit: 1, cursor: 1 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 3);
    assert.equal(out.returned, 1);
    assert.equal(out.cursor, 1);
    assert.equal(out.next_cursor, 2);
    assert.equal(out.endpoints[0].provider, "chutes");
  });

  test("list_endpoints rejects an unknown kind/layer/publication_state/status enum value", async () => {
    const deps = endpointsDeps();
    const badKind = await callTool(
      "list_endpoints",
      { kind: "not-a-kind" },
      { deps },
    );
    assert.equal(badKind.body.result.isError, true);

    const badLayer = await callTool(
      "list_endpoints",
      { layer: "not-a-layer" },
      { deps },
    );
    assert.equal(badLayer.body.result.isError, true);

    const badPubState = await callTool(
      "list_endpoints",
      { publication_state: "not-a-state" },
      { deps },
    );
    assert.equal(badPubState.body.result.isError, true);

    const badStatus = await callTool(
      "list_endpoints",
      { status: "not-a-status" },
      { deps },
    );
    assert.equal(badStatus.body.result.isError, true);
  });

  test("list_endpoints rejects a non-boolean pool_eligible", async () => {
    const deps = endpointsDeps();
    const res = await callTool(
      "list_endpoints",
      { pool_eligible: "yes" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("list_endpoints is schema-stable when the artifact has no endpoints array", async () => {
    const deps = makeDeps({
      "/metagraph/endpoints.json": { generated_at: "2026-01-01T00:00:00Z" },
    });
    const res = await callTool("list_endpoints", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.deepEqual(out.endpoints, []);
    assert.equal(out.total, 0);
    assert.equal(out.returned, 0);
  });

  // #6244: min_/max_latency_ms and min_/max_score mirror REST's rangeFilters
  // on the endpoints collection (contracts.ts). A row missing the bounded
  // field must be excluded, not silently pass, once a bound is set.
  function endpointsRangeDeps() {
    return makeDeps({
      "/metagraph/endpoints.json": {
        generated_at: "2026-01-01T00:00:00Z",
        endpoints: [
          { netuid: 1, provider: "datura", latency_ms: 50, score: 0.9 },
          { netuid: 2, provider: "chutes", latency_ms: 400, score: 0.4 },
          { netuid: 3, provider: "nova", latency_ms: 900, score: 0.1 },
          // No latency_ms/score at all — must be excluded once any bound
          // on either field is set, matching rangeFilterRows semantics.
          { netuid: 4, provider: "no-metrics" },
        ],
      },
    });
  }

  test("list_endpoints min_latency_ms/max_latency_ms bound latency_ms inclusively", async () => {
    const deps = endpointsRangeDeps();
    const min = (
      await callTool("list_endpoints", { min_latency_ms: 400 }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(min.endpoints.map((e: Row) => e.netuid).sort(), [2, 3]);

    const max = (
      await callTool("list_endpoints", { max_latency_ms: 400 }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(max.endpoints.map((e: Row) => e.netuid).sort(), [1, 2]);

    const missing = (
      await callTool("list_endpoints", { min_latency_ms: 0 }, { deps })
    ).body.result.structuredContent;
    assert.deepEqual(
      missing.endpoints.map((e: Row) => e.netuid).sort(),
      [1, 2, 3],
      "the row with no latency_ms at all must be excluded once a bound is set",
    );
  });

  test("list_endpoints min_score/max_score bound score inclusively", async () => {
    const deps = endpointsRangeDeps();
    const min = (await callTool("list_endpoints", { min_score: 0.5 }, { deps }))
      .body.result.structuredContent;
    assert.deepEqual(
      min.endpoints.map((e: Row) => e.netuid),
      [1],
    );

    const max = (await callTool("list_endpoints", { max_score: 0.4 }, { deps }))
      .body.result.structuredContent;
    assert.deepEqual(max.endpoints.map((e: Row) => e.netuid).sort(), [2, 3]);
  });

  test("list_endpoints composes range bounds with existing filters (AND)", async () => {
    const deps = endpointsRangeDeps();
    const res = await callTool(
      "list_endpoints",
      { provider: "chutes", min_score: 0.3, max_latency_ms: 500 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 1);
    assert.equal(out.endpoints[0].netuid, 2);
  });

  test("list_endpoints sorts by a sort_fields entry with order applied", async () => {
    const deps = endpointsDeps();
    const desc = (
      await callTool(
        "list_endpoints",
        { sort: "netuid", order: "desc" },
        { deps },
      )
    ).body.result.structuredContent;
    assert.deepEqual(
      desc.endpoints.map((e: Row) => e.netuid),
      [12, 7, 7],
    );
    assert.equal(desc.sort, "netuid");
    assert.equal(desc.order, "desc");

    const asc = (await callTool("list_endpoints", { sort: "netuid" }, { deps }))
      .body.result.structuredContent;
    assert.deepEqual(
      asc.endpoints.map((e: Row) => e.netuid),
      [7, 7, 12],
    );
    assert.equal(asc.order, "asc");
  });

  test("list_endpoints projects a fields subset", async () => {
    const deps = endpointsDeps();
    const res = await callTool(
      "list_endpoints",
      { fields: "netuid,provider" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 3);
    for (const row of out.endpoints) {
      assert.deepEqual(Object.keys(row).sort(), ["netuid", "provider"]);
    }
  });

  test("list_endpoints rejects an unsupported sort field", async () => {
    const deps = endpointsDeps();
    const res = await callTool(
      "list_endpoints",
      { sort: "not-a-field" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("list_endpoints rejects an unsupported order value", async () => {
    const deps = endpointsDeps();
    const res = await callTool(
      "list_endpoints",
      { order: "sideways" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("list_endpoints rejects an unknown fields projection field", async () => {
    const deps = endpointsDeps();
    const res = await callTool(
      "list_endpoints",
      { fields: "not_a_real_field" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /invalid_params/);
  });

  test("list_evidence returns filtered claim rows", async () => {
    const deps = makeDeps({
      "/metagraph/evidence-ledger.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        schema_version: 1,
        summary: { claim_count: 2 },
        claims: [
          {
            subject: "SN7 openapi",
            claim: "SN7 publishes machine-readable OpenAPI",
            source_url: "https://example.com/openapi.json",
          },
          {
            subject: "SN8 website",
            claim: "SN8 website documents integration",
            source_url: "https://example.com/docs",
          },
        ],
      },
    });
    const res = await callTool(
      "list_evidence",
      { q: "openapi", limit: 5 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.match(out.claims[0].claim, /OpenAPI/);
    assert.equal(out.generated_at, "2026-07-01T00:00:00.000Z");
  });

  test("list_evidence reports not_found when the artifact is absent", async () => {
    const res = await callTool("list_evidence", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Public evidence ledger snapshot unavailable/,
    );
  });

  test("list_evidence payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_evidence");
    const deps = makeDeps({
      "/metagraph/evidence-ledger.json": {
        // A real captured production row, trimmed to one item. Deriving these
        // tool schemas from their route ArtifactSchema (#9796) made the item
        // shape specific; a three-key stub satisfied the open object the copy
        // used to publish and nothing else.
        schema_version: 1,
        generated_at: "2026-01-01T00:00:00Z",
        summary: {
          candidate_claim_count: 250,
          claim_count: 3872,
          subnet_claim_count: 129,
          surface_claim_count: 3493,
        },
        claims: [
          {
            claim:
              "root Backprop Finance dashboard is a candidate dashboard surface for SN0.",
            confidence: "medium",
            limits:
              "Candidate records are discovery leads and are not promoted registry truth until verification and maintainer review.",
            source_tier: "third-party-index",
            source_type: "backprop-dashboard",
            source_url: "https://backprop.finance/dtao/subnets/0-root",
            subject: "candidate:sn-0-backprop-dashboard",
            support_summary:
              "Universal Backprop Finance dTAO subnet dashboard candidate. Third-party enrichment, not protocol authority.",
            verified_at: null,
          },
        ],
      },
    });
    const res = await callTool("list_evidence", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_rpc_endpoints returns the rpc endpoints artifact", async () => {
    const deps = makeDeps({
      "/metagraph/rpc-endpoints.json": {
        generated_at: "2026-01-01T00:00:00Z",
        endpoints: [{ url: "wss://rpc.example", network: "finney" }],
      },
    });
    const res = await callTool("list_rpc_endpoints", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.endpoints[0].network, "finney");
    assert.equal(out.generated_at, "2026-01-01T00:00:00Z");
  });

  test("list_rpc_endpoints rejects an unexpected argument", async () => {
    const res = await callTool("list_rpc_endpoints", { bogus: "nope" });
    assert.equal(res.body.result.isError, true);
  });

  // #8830: list_endpoints and list_rpc_endpoints publish the identical limit
  // contract and must behave identically at the ceiling -- both bound at
  // maximum 1000 in the published schema and both REJECT (not clamp) an
  // out-of-range value with the same invalid_params message.
  test("list_endpoints and list_rpc_endpoints both publish limit maximum 1000 and clamp an out-of-range limit identically", async () => {
    const defs = listToolDefinitions();
    for (const name of ["list_endpoints", "list_rpc_endpoints"]) {
      const def = defs.find((t) => t.name === name);
      assert.ok(def, `${name} is registered`);
      const limitSchema = (def!.inputSchema as Row).properties.limit as Row;
      assert.equal(
        limitSchema.maximum,
        1000,
        `${name} advertises maximum 1000`,
      );
      assert.equal(limitSchema.minimum, 1, `${name} advertises minimum 1`);
    }

    const endpointsDepsFixture = makeDeps({
      "/metagraph/rpc-endpoints.json": {
        generated_at: "2026-01-01T00:00:00Z",
        endpoints: [{ url: "wss://rpc.example", network: "finney" }],
      },
    });
    for (const [name, deps] of [
      ["list_endpoints", endpointsDeps()],
      ["list_rpc_endpoints", endpointsDepsFixture],
    ] as const) {
      // #10174: MCP clamps an over-ceiling limit to the published maximum
      // rather than rejecting it -- the dispatch reads the bound off this
      // tool's own inputSchema, so the two tools cannot diverge. REST still
      // rejects; the split is now per surface rather than per handler.
      const clamped = await callTool(name, { limit: 1001 }, { deps });
      assert.notEqual(
        clamped.body.result.isError,
        true,
        `${name} clamps limit 1001 instead of rejecting it`,
      );
      assert.equal(
        clamped.body.result.structuredContent.limit,
        1000,
        `${name} applies its published ceiling`,
      );
      // The ceiling itself is accepted (not rejected as out-of-range).
      const okAtMax = await callTool(name, { limit: 1000 }, { deps });
      assert.notEqual(
        okAtMax.body.result.isError,
        true,
        `${name} accepts limit 1000`,
      );
    }
  });

  test("list_source_snapshots returns filtered source rows", async () => {
    const deps = makeDeps({
      "/metagraph/source-snapshots.json": {
        generated_at: "2026-01-01T00:00:00Z",
        schema_version: 1,
        summary: { source_count: 2 },
        sources: [
          {
            id: "native-subnets",
            kind: "native",
            path: "/native/subnets",
            record_count: 42,
          },
          {
            id: "chain",
            kind: "chain",
            path: "/chain",
            record_count: 10,
          },
        ],
      },
    });
    const res = await callTool(
      "list_source_snapshots",
      { q: "native", limit: 5 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.equal(out.sources[0].id, "native-subnets");
    assert.equal(out.generated_at, "2026-01-01T00:00:00Z");
  });

  test("list_source_snapshots reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_source_snapshots",
      {},
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /Source snapshots ledger unavailable/,
    );
  });

  test("list_source_snapshots payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_source_snapshots");
    const deps = makeDeps({
      "/metagraph/source-snapshots.json": {
        // A real captured production row, trimmed to one item. Deriving these
        // tool schemas from their route ArtifactSchema (#9796) made the item
        // shape specific; a three-key stub satisfied the open object the copy
        // used to publish and nothing else.
        schema_version: 1,
        generated_at: "2026-01-01T00:00:00Z",
        summary: {
          adapter_snapshot_count: 65,
          candidate_count: 2174,
          overlay_count: 129,
          provider_count: 137,
          source_count: 71,
          verification_result_count: 2174,
        },
        sources: [
          {
            captured_at: "2026-08-07T10:09:18.055Z",
            hash: "006308d85c72f62872e168dd5bbda6c0e9f07ec39ca093e27d5c7fa6073ff7f2",
            id: "adapter:ain",
            kind: "adapter-snapshot",
            path: "registry/adapters/latest/ain.json",
            record_count: 2,
          },
        ],
      },
    });
    const res = await callTool("list_source_snapshots", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("list_profile_completeness returns filtered profile-completeness rows", async () => {
    const deps = makeDeps({
      "/metagraph/review/profile-completeness.json": {
        generated_at: "2026-01-01T00:00:00Z",
        profiles: [
          { netuid: 7, profile_level: "partial", identity_level: "partial" },
          {
            netuid: 12,
            profile_level: "directory-only",
            identity_level: "none",
          },
        ],
        summary: { profile_count: 2 },
      },
    });
    const res = await callTool(
      "list_profile_completeness",
      { identity_level: "partial" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.profiles.length, 1);
    assert.equal(out.profiles[0].netuid, 7);
    assert.equal(out.total, 1);
    assert.equal(out.summary.profile_count, 2);
    assert.equal(out.generated_at, "2026-01-01T00:00:00Z");
  });

  test("list_profile_completeness rejects an invalid identity_level", async () => {
    const deps = makeDeps({
      "/metagraph/review/profile-completeness.json": {
        profiles: [{ netuid: 7, identity_level: "partial" }],
      },
    });
    const res = await callTool(
      "list_profile_completeness",
      { identity_level: "bogus" },
      { deps },
    );
    assert.equal(res.body.result.isError, true);
  });

  test("list_rpc_pools returns the rpc pools artifact", async () => {
    const deps = makeDeps({
      "/metagraph/rpc/pools.json": {
        generated_at: "2026-01-01T00:00:00Z",
        pools: [{ network: "finney", score: 0.98 }],
      },
    });
    const res = await callTool("list_rpc_pools", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.pools[0].network, "finney");
    assert.equal(out.generated_at, "2026-01-01T00:00:00Z");
  });

  test("list_rpc_pools overlays live RPC pool eligibility", async () => {
    const deps = makeDeps(
      {
        "/metagraph/rpc/pools.json": {
          generated_at: "2026-01-01T00:00:00Z",
          source: "build-prober",
          pools: [
            {
              network: "finney",
              endpoints: [
                {
                  id: "attacker-wrong-chain",
                  status: "ok",
                  health_source: "build-prober",
                  pool_eligible: true,
                },
              ],
            },
          ],
        },
      },
      {
        [KV_HEALTH_RPC_POOL]: {
          last_run_at: "2026-01-01T00:15:00Z",
          endpoints: [
            {
              id: "attacker-wrong-chain",
              status: "ok",
              classification: "wrong-chain",
              latency_ms: 321,
              latest_block: 12345,
            },
          ],
        },
      },
    );
    const res = await callTool("list_rpc_pools", {}, { deps });
    const out = res.body.result.structuredContent;
    const endpoint = out.pools[0].endpoints[0];
    assert.equal(out.source, "live-cron-prober");
    assert.equal(out.operational_observed_at, "2026-01-01T00:15:00Z");
    assert.equal(endpoint.pool_eligible, false);
    assert.equal(endpoint.health_source, "live-cron-prober");
    assert.equal(endpoint.latency_ms, 321);
    assert.equal(endpoint.latest_block, 12345);
  });

  test("list_rpc_pools falls back to the static pools when no readHealthKv dep is provided", async () => {
    const depsNoKvFn = {
      readArtifact() {
        return Promise.resolve({
          ok: true,
          data: {
            generated_at: "2026-01-01T00:00:00Z",
            source: "build-prober",
            pools: [{ network: "finney", endpoints: [] }],
          },
        });
      },
    };
    const res = await callTool("list_rpc_pools", {}, { deps: depsNoKvFn });
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "build-prober");
  });

  test("list_rpc_pools falls back to the static pools when the live snapshot has no endpoints array", async () => {
    const deps = makeDeps(
      {
        "/metagraph/rpc/pools.json": {
          generated_at: "2026-01-01T00:00:00Z",
          source: "build-prober",
          pools: [{ network: "finney", endpoints: [] }],
        },
      },
      { [KV_HEALTH_RPC_POOL]: { last_run_at: "2026-01-01T00:15:00Z" } },
    );
    const res = await callTool("list_rpc_pools", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "build-prober");
  });

  test("list_rpc_pools falls back to the static artifact when its pools field is not an array", async () => {
    const deps = makeDeps(
      {
        "/metagraph/rpc/pools.json": {
          generated_at: "2026-01-01T00:00:00Z",
          source: "build-prober",
          pools: { 0: { network: "finney", endpoints: [] } },
        },
      },
      {
        [KV_HEALTH_RPC_POOL]: {
          last_run_at: "2026-01-01T00:15:00Z",
          endpoints: [{ id: "a", status: "ok" }],
        },
      },
    );
    const res = await callTool("list_rpc_pools", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "build-prober");
  });

  test("list_rpc_pools reports operational_observed_at:null when the live snapshot has no last_run_at", async () => {
    const deps = makeDeps(
      {
        "/metagraph/rpc/pools.json": {
          generated_at: "2026-01-01T00:00:00Z",
          pools: [{ network: "finney", endpoints: [] }],
        },
      },
      { [KV_HEALTH_RPC_POOL]: { endpoints: [{ id: "a", status: "ok" }] } },
    );
    const res = await callTool("list_rpc_pools", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.source, "live-cron-prober");
    assert.equal(out.operational_observed_at, null);
  });

  test("list_rpc_pools rejects an unexpected argument", async () => {
    const res = await callTool("list_rpc_pools", { netuid: 7 });
    assert.equal(res.body.result.isError, true);
  });

  // #6570: list_rpc_pools gained the same limit/cursor/sort/filter surface
  // list_endpoint_pools already has, applied after the live-eligibility
  // overlay so filters/sorts see live values, not the baked snapshot.
  test("list_rpc_pools filters by kind and reports total/returned", async () => {
    const deps = makeDeps({
      "/metagraph/rpc/pools.json": {
        generated_at: "2026-01-01T00:00:00Z",
        pools: [
          {
            id: "finney-rpc",
            kind: "subtensor-rpc",
            eligible_count: 2,
            endpoint_count: 5,
          },
          {
            id: "finney-wss",
            kind: "subtensor-wss",
            eligible_count: 8,
            endpoint_count: 10,
          },
        ],
      },
    });
    const res = await callTool(
      "list_rpc_pools",
      { kind: "subtensor-rpc" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total, 1);
    assert.equal(out.returned, 1);
    assert.equal(out.pools[0].id, "finney-rpc");
  });

  test("list_rpc_pools sorts by eligible_count and pages with limit/cursor", async () => {
    const deps = makeDeps({
      "/metagraph/rpc/pools.json": {
        generated_at: "2026-01-01T00:00:00Z",
        pools: [
          {
            id: "a",
            kind: "subtensor-rpc",
            eligible_count: 1,
            endpoint_count: 5,
          },
          {
            id: "b",
            kind: "subtensor-rpc",
            eligible_count: 9,
            endpoint_count: 5,
          },
          {
            id: "c",
            kind: "subtensor-rpc",
            eligible_count: 4,
            endpoint_count: 5,
          },
        ],
      },
    });
    const res = await callTool(
      "list_rpc_pools",
      { sort: "eligible_count", order: "desc", limit: 2 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(
      out.pools.map((p: Row) => p.id),
      ["b", "c"],
    );
    assert.equal(out.total, 3);
    assert.equal(out.returned, 2);
    assert.equal(out.next_cursor, 2);
  });

  test("list_rpc_pools min_/max_eligible_count bound the live-overlaid eligible_count", async () => {
    const deps = makeDeps({
      "/metagraph/rpc/pools.json": {
        generated_at: "2026-01-01T00:00:00Z",
        pools: [
          {
            id: "low",
            kind: "subtensor-rpc",
            eligible_count: 1,
            endpoint_count: 5,
          },
          {
            id: "high",
            kind: "subtensor-rpc",
            eligible_count: 9,
            endpoint_count: 5,
          },
        ],
      },
    });
    const res = await callTool(
      "list_rpc_pools",
      { min_eligible_count: 5 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.deepEqual(
      out.pools.map((p: Row) => p.id),
      ["high"],
    );
  });

  test("list_rpc_pools rejects an invalid sort value", async () => {
    const res = await callTool("list_rpc_pools", { sort: "not-a-field" });
    assert.equal(res.body.result.isError, true);
  });

  test("list_rpc_pools payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_rpc_pools");
    const deps = makeDeps({
      "/metagraph/rpc/pools.json": {
        generated_at: "2026-01-01T00:00:00Z",
        // The route schema declares `source` as an enum; the live artifact
        // serves "live-cron-prober".
        source: "live-cron-prober",
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        pools: [
          {
            best_endpoint_id: "opentensor-lite-rpc",
            eligible_count: 4,
            endpoint_count: 5,
            endpoints: [
              {
                archive_support: false,
                auth_required: false,
                health_source: "live-cron-prober",
                health_stale: false,
                id: "opentensor-lite-rpc",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: 2809,
                latest_block: 8792882,
                layer: "bittensor-base",
                observed_at: "2026-08-07T10:20:25.956Z",
                pool_eligibility_reasons: ["eligible"],
                pool_eligible: true,
                provider: "opentensor",
                public_safe: true,
                score: 60,
                score_reasons: [
                  {
                    reason: "status-ok",
                    points: 50,
                  },
                  {
                    reason: "latest-block-observed",
                    points: 10,
                  },
                ],
                status: "ok",
                url: "https://lite.chain.opentensor.ai",
                reliability_score: 88,
                reliability_grade: "D",
              },
              {
                archive_support: false,
                auth_required: false,
                health_source: "live-cron-prober",
                health_stale: false,
                id: "onfinality-finney-rpc",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: 3118,
                latest_block: 8792882,
                layer: "bittensor-base",
                observed_at: "2026-08-07T10:20:25.029Z",
                pool_eligibility_reasons: ["eligible"],
                pool_eligible: true,
                provider: "onfinality",
                public_safe: true,
                score: 60,
                score_reasons: [
                  {
                    reason: "status-ok",
                    points: 50,
                  },
                  {
                    reason: "latest-block-observed",
                    points: 10,
                  },
                ],
                status: "ok",
                url: "https://bittensor-finney.api.onfinality.io/public",
                reliability_score: 88,
                reliability_grade: "D",
              },
              {
                archive_support: false,
                auth_required: false,
                health_source: "live-cron-prober",
                health_stale: false,
                id: "opentensor-archive-rpc",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: 3277,
                latest_block: 8792882,
                layer: "bittensor-base",
                observed_at: "2026-08-07T10:20:26.530Z",
                pool_eligibility_reasons: ["eligible"],
                pool_eligible: true,
                provider: "opentensor",
                public_safe: true,
                score: 60,
                score_reasons: [
                  {
                    reason: "status-ok",
                    points: 50,
                  },
                  {
                    reason: "latest-block-observed",
                    points: 10,
                  },
                ],
                status: "ok",
                url: "https://archive.chain.opentensor.ai",
                reliability_score: 88,
                reliability_grade: "D",
              },
              {
                archive_support: false,
                auth_required: false,
                health_source: "live-cron-prober",
                health_stale: false,
                id: "opentensor-finney-rpc",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: 3767,
                latest_block: 8792882,
                layer: "bittensor-base",
                observed_at: "2026-08-07T10:20:26.498Z",
                pool_eligibility_reasons: ["eligible"],
                pool_eligible: true,
                provider: "opentensor",
                public_safe: true,
                score: 60,
                score_reasons: [
                  {
                    reason: "status-ok",
                    points: 50,
                  },
                  {
                    reason: "latest-block-observed",
                    points: 10,
                  },
                ],
                status: "ok",
                url: "https://entrypoint-finney.opentensor.ai",
                reliability_score: 88,
                reliability_grade: "D",
              },
              {
                archive_support: null,
                auth_required: true,
                health_source: "missing-probe",
                health_stale: true,
                id: "nodies-finney-rpc",
                kind: "subtensor-rpc",
                last_ok: null,
                latency_ms: null,
                latest_block: null,
                layer: "bittensor-base",
                observed_at: null,
                pool_eligibility_reasons: [
                  "status-unknown",
                  "auth-required",
                  "not-public-safe",
                ],
                pool_eligible: false,
                provider: "nodies",
                public_safe: false,
                score: 0,
                score_reasons: [
                  {
                    reason: "auth-required",
                    points: -25,
                  },
                ],
                status: "unknown",
                url: "https://bittensor-public.nodies.app",
              },
            ],
            id: "finney-rpc",
            kind: "subtensor-rpc",
          },
        ],
      },
    });
    const res = await callTool("list_rpc_pools", { limit: 1 }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("get_subnet_endpoints returns one subnet's endpoints artifact", async () => {
    const deps = makeDeps({
      "/metagraph/endpoints/5.json": {
        generated_at: "2026-01-01T00:00:00Z",
        netuid: 5,
        endpoints: [{ kind: "rest", provider: "datura" }],
      },
    });
    const res = await callTool("get_subnet_endpoints", { netuid: 5 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 5);
    assert.equal(out.endpoints[0].kind, "rest");
  });

  test("get_subnet_endpoints rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_endpoints", {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_candidates returns one subnet's candidates artifact", async () => {
    const deps = makeDeps({
      "/metagraph/candidates/5.json": {
        generated_at: "2026-01-01T00:00:00Z",
        netuid: 5,
        candidates: [{ kind: "openapi", provider: "datura" }],
      },
    });
    const res = await callTool(
      "get_subnet_candidates",
      { netuid: 5 },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 5);
    assert.equal(out.candidates[0].kind, "openapi");
  });

  test("get_subnet_candidates rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_candidates", {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_evidence returns one subnet's evidence artifact", async () => {
    const deps = makeDeps({
      "/metagraph/evidence/5.json": {
        generated_at: "2026-01-01T00:00:00Z",
        netuid: 5,
        claims: [{ check: "openapi", outcome: "verified" }],
      },
    });
    const res = await callTool("get_subnet_evidence", { netuid: 5 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 5);
    assert.equal(out.claims[0].outcome, "verified");
  });

  test("get_subnet_evidence rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_evidence", {});
    assert.equal(res.body.result.isError, true);
  });

  test("list_subnet_evidence returns filtered claim rows", async () => {
    const deps = makeDeps({
      "/metagraph/evidence/7.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        netuid: 7,
        claims: [
          {
            subject: "SN7 openapi",
            claim: "SN7 publishes machine-readable OpenAPI",
          },
          {
            subject: "SN7 website",
            claim: "SN7 website documents integration",
          },
        ],
      },
    });
    const res = await callTool(
      "list_subnet_evidence",
      { netuid: 7, q: "openapi" },
      { deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.returned, 1);
    assert.match(out.claims[0].claim, /OpenAPI/);
    assert.equal(out.netuid, 7);
  });

  test("list_subnet_evidence reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "list_subnet_evidence",
      { netuid: 7 },
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /No evidence snapshot exists for netuid 7/,
    );
  });

  test("list_subnet_evidence payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("list_subnet_evidence");
    const deps = makeDeps({
      "/metagraph/evidence/7.json": {
        generated_at: "2026-07-01T00:00:00.000Z",
        netuid: 7,
        // A REAL captured production row. #9796 expressed this tool's
        // projection as an explicit .pick() against the route schema, so the
        // item shape is now specific; the stub that stood here only ever
        // satisfied the open object the copy published.
        claims: [
          {
            claim:
              "Allways Backprop Finance dashboard is a candidate dashboard surface for SN7.",
            confidence: "medium",
            limits:
              "Candidate records are discovery leads and are not promoted registry truth until verification and maintainer review.",
            source_tier: "third-party-index",
            source_type: "backprop-dashboard",
            source_url: "https://backprop.finance/dtao/subnets/7-allways",
            subject: "candidate:sn-7-backprop-dashboard",
            support_summary:
              "Universal Backprop Finance dTAO subnet dashboard candidate. Third-party enrichment, not protocol authority.",
            verified_at: null,
          },
        ],
      },
    });
    const res = await callTool(
      "list_subnet_evidence",
      { netuid: 7, limit: 1 },
      { deps },
    );
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("get_subnet_surfaces returns one subnet's surfaces artifact", async () => {
    const deps = makeDeps({
      "/metagraph/surfaces/5.json": {
        generated_at: "2026-01-01T00:00:00Z",
        netuid: 5,
        surfaces: [{ kind: "openapi", provider: "datura" }],
      },
    });
    const res = await callTool("get_subnet_surfaces", { netuid: 5 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 5);
    assert.equal(out.surfaces[0].kind, "openapi");
  });

  describe("per-subnet list views honour their route's filters (#9998)", () => {
    // These four took `netuid` alone: an agent could not narrow or page a
    // subnet's rows at all, while any REST caller could -- and three of them
    // were fat for exactly that reason. Advertising a filter the handler then
    // ignores would be worse than not having it (an answer that looks filtered
    // and is not), so each assertion checks the ROWS, not just the schema.
    const surfaceDeps = () =>
      makeDeps({
        "/metagraph/surfaces/5.json": {
          generated_at: "2026-01-01T00:00:00Z",
          netuid: 5,
          surfaces: [
            { kind: "openapi", provider: "datura", id: "a" },
            { kind: "docs", provider: "datura", id: "b" },
            { kind: "openapi", provider: "opentensor", id: "c" },
          ],
        },
      });

    test("filters the rows, and reports the unfiltered total", async () => {
      const res = await callTool(
        "get_subnet_surfaces",
        { netuid: 5, kind: "openapi" },
        { deps: surfaceDeps() },
      );
      const out = res.body.result.structuredContent;
      assert.deepEqual(
        (out.surfaces as Row[]).map((s: Row) => s.id),
        ["a", "c"],
      );
      // `total` is the MATCHING count, not the subnet's whole row count --
      // the denominator for paging THIS query. That is the engine's semantics
      // and therefore the route's, which is the property worth pinning: the
      // two surfaces share one implementation, so they cannot report
      // different numbers for the same question.
      assert.equal(out.total, 2);
      assert.equal(out.returned, 2);
    });

    test("two filters intersect rather than either winning", async () => {
      const res = await callTool(
        "get_subnet_surfaces",
        { netuid: 5, kind: "openapi", provider: "datura" },
        { deps: surfaceDeps() },
      );
      assert.deepEqual(
        (res.body.result.structuredContent.surfaces as Row[]).map(
          (s: Row) => s.id,
        ),
        ["a"],
      );
    });

    test("limit pages the rows", async () => {
      // The payload half: get_subnet_surfaces was 159 KB because it could not
      // pass this.
      const res = await callTool(
        "get_subnet_surfaces",
        { netuid: 5, limit: 1 },
        { deps: surfaceDeps() },
      );
      const out = res.body.result.structuredContent;
      assert.equal((out.surfaces as Row[]).length, 1);
      assert.equal(out.total, 3);
    });

    test("no arguments still returns every row, exactly as before", async () => {
      // The compatibility floor: every parameter is optional, so an existing
      // caller sees no change.
      const res = await callTool(
        "get_subnet_surfaces",
        { netuid: 5 },
        { deps: surfaceDeps() },
      );
      const out = res.body.result.structuredContent;
      assert.equal((out.surfaces as Row[]).length, 3);
      assert.equal(out.netuid, 5);
    });

    test("an unknown filter value is rejected, not silently ignored", async () => {
      // The failure this whole change is guarding against: a parameter the
      // tool accepts and the engine drops returns an answer that LOOKS
      // filtered. Better to refuse.
      const res = await callTool(
        "get_subnet_surfaces",
        { netuid: 5, sort: "not_a_sort_field" },
        { deps: surfaceDeps() },
      );
      assert.equal(res.body.result.isError, true);
      assert.equal(
        res.body.result.structuredContent.error.code,
        "invalid_params",
      );
    });

    test("a subnet artifact with no rows array still reports an empty page", async () => {
      // Schema stability: it must not fall through the engine's
      // unknown-collection passthrough, which would omit total/returned.
      const res = await callTool(
        "get_subnet_surfaces",
        { netuid: 5 },
        {
          deps: makeDeps({
            "/metagraph/surfaces/5.json": { netuid: 5, surfaces: null },
          }),
        },
      );
      const out = res.body.result.structuredContent;
      assert.deepEqual(out.surfaces, []);
      assert.equal(out.total, 0);
    });
  });

  test("get_subnet_surfaces rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_surfaces", {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_lineage returns the lineage artifact", async () => {
    const deps = makeDeps({
      "/metagraph/lineage.json": {
        link_count: 1,
        graduated_subnet_count: 1,
        broken_link_count: 0,
        links: [{ mainnet_netuid: 1, testnet_netuid: 1 }],
        broken_links: [],
      },
    });
    const res = await callTool("get_lineage", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.link_count, 1);
    assert.equal(out.links[0].mainnet_netuid, 1);
  });

  test("get_contracts returns the contracts artifact", async () => {
    const deps = makeDeps({
      "/metagraph/contracts.json": {
        schema_version: 1,
        contract_version: "2026-07-03.2",
        artifacts: [{ id: "subnets", path: "/metagraph/subnets.json" }],
      },
    });
    const res = await callTool("get_contracts", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.schema_version, 1);
    assert.equal(out.artifacts[0].id, "subnets");
  });

  test("the outbound tripwire REJECTS a drifted result when the flag is on", async () => {
    // #10789: the MCP half of what REST has done since #7860. Proven to FIRE,
    // because a tripwire nobody has seen reject anything is indistinguishable
    // from one wired to nothing -- and this one resolves its schema through a
    // reference on the emitted object, which is exactly the kind of link that
    // can go missing without a single test noticing.
    const deps = makeDeps({
      "/metagraph/contracts.json": {
        schema_version: 1,
        contract_version: "2026-07-03.2",
        artifacts: [{ id: "subnets", path: "/metagraph/subnets.json" }],
        leaked_internal_field: "should never reach a caller",
      },
    });
    const res = await callTool(
      "get_contracts",
      {},
      { deps, env: { METAGRAPH_VALIDATE_RESPONSES: "true" } },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /response_schema_drift: .*drifted from its published outputSchema/,
    );
    // A STABLE CODE, not the generic internal_error every unexpected throw
    // collapses into: an agent can tell "this answer is not the shape the tool
    // promised" from "the upstream is down", and only one is worth retrying.
    assert.equal(
      res.body.result.structuredContent.error.code,
      "response_schema_drift",
    );
  });

  test("and SERVES the same drift when the flag is off", async () => {
    // The other half: the tripwire is gated, so a deployment that has not opted
    // in behaves exactly as before. Without this, the test above would pass
    // just as well against a tripwire that ignored the flag entirely.
    const deps = makeDeps({
      "/metagraph/contracts.json": {
        schema_version: 1,
        contract_version: "2026-07-03.2",
        artifacts: [{ id: "subnets", path: "/metagraph/subnets.json" }],
        leaked_internal_field: "should never reach a caller",
      },
    });
    const res = await callTool("get_contracts", {}, { deps });
    assert.notEqual(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.leaked_internal_field,
      "should never reach a caller",
    );
  });

  test("get_contracts reports not_found when the artifact is absent", async () => {
    const res = await callTool("get_contracts", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /unavailable in this environment/,
    );
  });

  test("get_contracts payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_contracts");
    const deps = makeDeps({
      "/metagraph/contracts.json": {
        // A real captured production row, trimmed to one item. Deriving these
        // tool schemas from their route ArtifactSchema (#9796) made the item
        // shape specific; a three-key stub satisfied the open object the copy
        // used to publish and nothing else.
        schema_version: 1,
        generated_at: "2026-01-01T00:00:00Z",
        name: "Metagraphed public backend artifact contract",
        base_path: "/metagraph",
        primary_domain: "api.metagraph.sh",
        status_domain: null,
        openapi_url: "/metagraph/openapi.json",
        type_definitions_url: "/metagraph/types.d.ts",
        // Captured alongside the rest (#10790): /api/v1/contracts has always
        // served `feeds` and `networks`, and no schema declared either -- so
        // this fixture, trimmed from a real row, was missing them too.
        feeds: [
          {
            content_types: [
              "application/rss+xml",
              "application/atom+xml",
              "application/feed+json",
            ],
            description:
              'The site-wide "what changed" feed: subnets, surfaces, and coverage added, removed, renamed, or updated in the metagraphed registry, plus Bittensor runtime upgrade activity (#8702). Served as RSS 2.0, Atom 1.0, or JSON Feed 1.1 \u2014 append `.rss`/`.atom`/`.json`, or negotiate with the `Accept` header on the bare path. Use `?tag=upgrade` to narrow to runtime upgrades alone.',
            formats: ["rss", "atom", "json"],
            id: "feed-registry",
            kind: "registry",
            method: "GET",
            path: "/api/v1/feeds/registry",
            path_parameters: [],
            public: true,
            query_parameters: [
              {
                description:
                  "Return only items carrying this tag (e.g. `upgrade`, `incident`, `subnet`). Exact match against the item's `tags` array.",
                name: "tag",
                schema: {
                  maxLength: 100,
                  type: "string",
                },
              },
              {
                description:
                  "Inclusive lower bound on item timestamps, as an ISO-8601 date (`2026-06-01`, a whole UTC day) or date-time with an explicit offset. Malformed values are a 400, never silently ignored. Must not be later than the range's upper bound.",
                name: "since",
                schema: {
                  type: "string",
                },
              },
              {
                description:
                  "Inclusive upper bound, same format as `since`. A bare date covers the whole named UTC day. Must not be earlier than the range's lower bound.",
                name: "until",
                schema: {
                  type: "string",
                },
              },
              {
                description: "Maximum items to return (1-50). Defaults to 50.",
                name: "limit",
                schema: {
                  default: 50,
                  maximum: 50,
                  minimum: 1,
                  type: "integer",
                  "x-serving-bound": true,
                },
              },
            ],
          },
        ],
        networks: {
          aliases: ["finney", "local", "mainnet", "test", "testnet"],
          data_aliases: ["finney", "mainnet", "test", "testnet"],
          default: "mainnet",
          mainnet_only_route_count: 168,
          note: "Omit the network segment for mainnet. `finney` aliases `mainnet` and `test` aliases `testnet`. `local` is served but hosts no registry data \u2014 it returns a setup pointer for a self-run node.",
          path_form: "/api/v1/{network}/...",
        },
        artifacts: [
          {
            content_type: "application/json",
            contract_version: "2026-07-03.2",
            description:
              "Public artifact contract metadata for metagraph.sh consumers.",
            id: "contracts",
            path: "/metagraph/contracts.json",
            retirement: null,
            schema_ref: "#/components/schemas/ContractsArtifact",
            status: "live",
            storage_tier: "dual",
          },
        ],
      },
    });
    const res = await callTool("get_contracts", {}, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("get_adapter returns the adapter snapshot artifact", async () => {
    const deps = makeDeps({
      "/metagraph/adapters/gittensor.json": {
        schema_version: 1,
        slug: "gittensor",
        netuid: 74,
        snapshot: { status: "captured" },
        extensions: { generic_adapter: { kind: "generic-openapi" } },
      },
    });
    const res = await callTool("get_adapter", { slug: "gittensor" }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.slug, "gittensor");
    assert.equal(out.netuid, 74);
    assert.equal(out.snapshot.status, "captured");
  });

  test("get_adapter reports not_found when the artifact is absent", async () => {
    const res = await callTool(
      "get_adapter",
      { slug: "missing" },
      { deps: makeDeps() },
    );
    assert.equal(res.body.result.isError, true);
    assert.match(
      res.body.result.content[0].text,
      /No adapter snapshot exists/i,
    );
  });

  test("get_adapter rejects invalid slug characters", async () => {
    const deps = makeDeps({
      "/metagraph/adapters/gittensor.json": {
        schema_version: 1,
        slug: "gittensor",
      },
    });
    const res = await callTool("get_adapter", { slug: "Gittensor" }, { deps });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /slug must match/);
  });

  test("get_adapter rejects a missing slug argument", async () => {
    const res = await callTool("get_adapter", {}, { deps: makeDeps() });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /slug/i);
  });

  test("get_adapter payload validates against its declared outputSchema", async () => {
    const schema = outputSchemaFor("get_adapter");
    const deps = makeDeps({
      "/metagraph/adapters/gittensor.json": {
        schema_version: 1,
        slug: "gittensor",
        netuid: 74,
        snapshot: { status: "captured" },
      },
    });
    const res = await callTool("get_adapter", { slug: "gittensor" }, { deps });
    const validate = new Ajv2020({ strict: false }).compile(schema);
    assertValid(validate, res.body.result.structuredContent);
  });

  test("get_source_health returns the source-health artifact", async () => {
    const deps = makeDeps({
      "/metagraph/source-health.json": {
        providers: [{ id: "datura", status: "ok", endpoint_count: 3 }],
      },
    });
    const res = await callTool("get_source_health", {}, { deps });
    assert.equal(res.body.result.structuredContent.providers[0].status, "ok");
  });

  test("get_freshness overlays the live prober run onto surface-health", async () => {
    const deps = makeDeps(
      {
        "/metagraph/freshness.json": {
          schema_version: 1,
          sources: [
            { id: "surface-health", status: "stale", timestamp: "old" },
            { id: "adapter-snapshots", status: "captured" },
          ],
          summary: {},
        },
      },
      { "health:meta": { last_run_at: FRESH_RUN } },
    );
    const res = await callTool("get_freshness", {}, { deps });
    const out = res.body.result.structuredContent;
    const surfaceHealth = out.sources.find(
      (s: Row) => s.id === "surface-health",
    );
    assert.equal(surfaceHealth.status, "current");
    assert.equal(surfaceHealth.timestamp, FRESH_RUN);
    assert.equal(out.summary.health_probe_as_of, FRESH_RUN);
  });

  test("get_freshness passes the committed artifact through with no live meta", async () => {
    const deps = makeDeps({
      "/metagraph/freshness.json": {
        schema_version: 1,
        sources: [{ id: "surface-health", status: "stale" }],
      },
    });
    const res = await callTool("get_freshness", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.sources[0].status, "stale");
  });

  // #10816. `mergeFreshness` appends `economics-live` and `chain-parameters`
  // from its THIRD argument, which MCP was not passing -- so both reported
  // `missing` with a null timestamp on every call while REST reported them
  // `current` off the same KV. These three pin the parameter, not the shape:
  // the first two fail if either argument is dropped again, the third fails if
  // one is invented.
  const FRESHNESS_ARTIFACT = {
    schema_version: 1,
    sources: [{ id: "surface-health", status: "stale" }],
    summary: {},
  };
  const parametersEnv = (queriedAt: string | null) => ({
    METAGRAPH_CONTROL: {
      get: (key: string) =>
        Promise.resolve(
          key.includes("network:parameters") && queriedAt
            ? { queried_at: queriedAt }
            : null,
        ),
    },
  });

  test("get_freshness reports economics-live from the KV blob, not missing", async () => {
    const deps = makeDeps(
      { "/metagraph/freshness.json": FRESHNESS_ARTIFACT },
      { "health:meta": { last_run_at: FRESH_RUN } },
    );
    // Raw KV, so no contract_version: the freshness lane reports how OLD the
    // blob is, and an off-contract blob is not an ageless one.
    (deps as Row).readHealthKv = (_env: unknown, key: string) =>
      Promise.resolve(
        key === "health:meta"
          ? { last_run_at: FRESH_RUN }
          : key === "economics:current"
            ? { captured_at: FRESH_RUN }
            : null,
      );
    const res = await callTool("get_freshness", {}, { deps });
    const econ = res.body.result.structuredContent.sources.find(
      (s: Row) => s.id === "economics-live",
    );
    assert.equal(econ.status, "current");
    assert.equal(econ.timestamp, FRESH_RUN);
  });

  test("get_freshness reports chain-parameters from the cached snapshot", async () => {
    const deps = makeDeps(
      { "/metagraph/freshness.json": FRESHNESS_ARTIFACT },
      { "health:meta": { last_run_at: FRESH_RUN } },
    );
    const res = await callTool(
      "get_freshness",
      {},
      { deps, env: parametersEnv(FRESH_RUN) },
    );
    const rpcLane = res.body.result.structuredContent.sources.find(
      (s: Row) => s.id === "chain-parameters",
    );
    assert.equal(rpcLane.status, "current");
    assert.equal(rpcLane.timestamp, FRESH_RUN);
  });

  test("get_freshness still reports both live lanes missing when their stores are cold", async () => {
    // The honest case, and the one that must survive the fix: a cold store has
    // no age, and inventing one would be worse than the bug being fixed.
    const deps = makeDeps(
      { "/metagraph/freshness.json": FRESHNESS_ARTIFACT },
      { "health:meta": { last_run_at: FRESH_RUN } },
    );
    const res = await callTool(
      "get_freshness",
      {},
      { deps, env: parametersEnv(null) },
    );
    for (const id of ["economics-live", "chain-parameters"]) {
      const lane = res.body.result.structuredContent.sources.find(
        (s: Row) => s.id === id,
      );
      assert.equal(lane.status, "missing", `${id} should report missing`);
      assert.equal(lane.timestamp, null, `${id} should carry no timestamp`);
    }
  });
});

// Read-only MCP tools for webhook subscriptions + chain alert triggers, added
// after the 2026-07-14/15 exhaustive audit found neither had any MCP
// presence despite REST support -- deliberately scoped to GET-by-known-id
// only (no create/delete), matching the exact auth posture of the REST
// routes they mirror so no new exposure is introduced (#5589/#5590).
describe("MCP webhook/alert-trigger read tools (2026-07-14/15 audit follow-up)", () => {
  function makeControlKv(records: Row = {}) {
    return {
      async get(key: string, opts: Row) {
        const value = records[key];
        if (value === undefined) return null;
        return opts?.type === "json" ? value : JSON.stringify(value);
      },
      async list() {
        return { keys: [] };
      },
    };
  }

  test("get_webhook_subscription returns the public view + delivery status for a known id, never the secret", async () => {
    const id = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
    const env = {
      METAGRAPH_CONTROL: makeControlKv({
        [`webhooks:sub:${id}`]: {
          id,
          url: "https://hooks.example.com/mg",
          secret: "should-never-be-returned",
          filters: { kinds: ["subnet.updated"] },
          created_at: "2026-07-01T00:00:00.000Z",
          active: true,
        },
      }),
    };
    const res = await callTool("get_webhook_subscription", { id }, { env });
    assert.equal(res.body.result.isError, false);
    const out = res.body.result.structuredContent;
    assert.equal(out.id, id);
    assert.equal(out.url, "https://hooks.example.com/mg");
    assert.equal(out.secret, undefined);
    assert.equal(out.active, true);
    assert.deepEqual(out.filters, { kinds: ["subnet.updated"] });
    assert.equal(out.delivery.status, "ok");
    assert.equal(out.delivery.pending, 0);
    assert.equal(out.delivery.dead_letter, 0);
  });

  test("get_webhook_subscription treats a KV read failure the same as not-found rather than throwing", async () => {
    const id = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          throw new Error("KV unavailable");
        },
      },
    };
    const res = await callTool("get_webhook_subscription", { id }, { env });
    assert.equal(res.body.result.isError, true);
    assert.equal(res.body.result.structuredContent.error.code, "not_found");
  });

  test("get_webhook_subscription surfaces a not_found tool error (not a thrown exception) for an unknown id", async () => {
    const id = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
    const env = { METAGRAPH_CONTROL: makeControlKv({}) };
    const res = await callTool("get_webhook_subscription", { id }, { env });
    assert.equal(res.body.result.isError, true);
    assert.equal(res.body.result.structuredContent.error.code, "not_found");
  });

  test("get_webhook_subscription rejects a malformed id before touching KV", async () => {
    const res = await callTool(
      "get_webhook_subscription",
      { id: "not-a-uuid" },
      { env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
  });

  test("get_webhook_subscription returns webhooks_unavailable when METAGRAPH_CONTROL is unbound", async () => {
    const res = await callTool(
      "get_webhook_subscription",
      { id: "3fa85f64-5717-4562-b3fc-2c963f66afa6" },
      { env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "webhooks_unavailable",
    );
  });

  test("get_alert_trigger forwards the id + owner_token to DATA_API and relays the response", async () => {
    let capturedPath;
    let capturedToken;
    const env = {
      DATA_API: {
        fetch: async (req: Request) => {
          const url = new URL(req.url);
          capturedPath = url.pathname;
          capturedToken = req.headers.get("x-alert-trigger-owner-token");
          return Response.json({
            id: "trigger-1",
            name: "Big stake moves",
            channel: "discord",
            destination: "https://discord.example/webhook",
            active: true,
            match_count: 3,
          });
        },
      },
    };
    const res = await callTool(
      "get_alert_trigger",
      { id: "trigger-1", owner_token: "owner-secret" },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(capturedPath, "/api/v1/alerts/triggers/trigger-1");
    assert.equal(capturedToken, "owner-secret");
    assert.equal(res.body.result.structuredContent.name, "Big stake moves");
    assert.equal(res.body.result.structuredContent.match_count, 3);
  });

  test("get_alert_trigger surfaces a not_found tool error for a wrong owner_token or unknown id (same 404 as REST, no enumeration oracle)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({ error: "no such trigger" }, { status: 404 }),
      },
    };
    const res = await callTool(
      "get_alert_trigger",
      { id: "trigger-1", owner_token: "wrong" },
      { env },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(res.body.result.structuredContent.error.code, "not_found");
  });

  test("get_alert_trigger returns alert_triggers_unavailable when the upstream response body is unreadable", async () => {
    const env = {
      DATA_API: {
        fetch: async () => new Response("not json", { status: 200 }),
      },
    };
    const res = await callTool(
      "get_alert_trigger",
      { id: "trigger-1", owner_token: "token" },
      { env },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "alert_triggers_unavailable",
    );
  });

  test("get_alert_trigger returns alert_triggers_unavailable when DATA_API is unbound", async () => {
    const res = await callTool(
      "get_alert_trigger",
      { id: "trigger-1", owner_token: "token" },
      { env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "alert_triggers_unavailable",
    );
  });

  test("get_alert_trigger rejects a missing owner_token", async () => {
    const res = await callTool(
      "get_alert_trigger",
      { id: "trigger-1" },
      { env: {} },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
  });

  test("get_alert_trigger falls back to the generic error message when the upstream error field is not a string", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({ error: { unexpected: "shape" } }, { status: 500 }),
      },
    };
    const res = await callTool(
      "get_alert_trigger",
      { id: "trigger-1", owner_token: "token" },
      { env },
    );
    assert.equal(res.body.result.isError, true);
    // The MESSAGE fallback is this test's claim -- an upstream `error` field
    // that is not a string must not reach the caller as "[object Object]".
    assert.equal(
      res.body.result.structuredContent.error.message,
      "The alert triggers tier returned an error.",
    );
    // The CODE now follows the status (#10810): a 500 is somebody else's 5xx,
    // which classifies as api_5xx rather than as our own `internal`.
    assert.equal(
      res.body.result.structuredContent.error.code,
      "provider_error",
    );
  });

  // readMcpWebhookDeliveryStatus (src/mcp-server.ts) is a best-effort helper --
  // the tests above only exercise its happy path (a working `.list` returning no
  // keys). These target its other branches directly: no `.list` method at all, a
  // `.list` that throws, and a `.list` that returns real keys worth `.get`-ing.
  test("get_webhook_subscription degrades delivery status to empty when METAGRAPH_CONTROL has no list method", async () => {
    const id = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
    const env = {
      METAGRAPH_CONTROL: {
        async get(key: string, opts: Row) {
          if (key !== `webhooks:sub:${id}`) return null;
          const record = {
            id,
            url: "https://hooks.example.com/mg",
            secret: "s",
            filters: {},
            created_at: "2026-07-01T00:00:00.000Z",
            active: true,
          };
          return opts?.type === "json" ? record : JSON.stringify(record);
        },
        // No `list` method -- matches an older/partial KV mock shape.
      },
    };
    const res = await callTool("get_webhook_subscription", { id }, { env });
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(res.body.result.structuredContent.delivery, {
      status: "ok",
      pending: 0,
      dead_letter: 0,
      last_failure: null,
    });
  });

  test("get_webhook_subscription degrades delivery status to empty when listing delivery records throws", async () => {
    const id = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
    const env = {
      METAGRAPH_CONTROL: {
        async get(key: string, opts: Row) {
          if (key !== `webhooks:sub:${id}`) return null;
          const record = {
            id,
            url: "https://hooks.example.com/mg",
            secret: "s",
            filters: {},
            created_at: "2026-07-01T00:00:00.000Z",
            active: true,
          };
          return opts?.type === "json" ? record : JSON.stringify(record);
        },
        async list() {
          throw new Error("KV list unavailable");
        },
      },
    };
    const res = await callTool("get_webhook_subscription", { id }, { env });
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(res.body.result.structuredContent.delivery, {
      status: "ok",
      pending: 0,
      dead_letter: 0,
      last_failure: null,
    });
  });

  test("get_webhook_subscription summarizes real delivery records returned by list", async () => {
    const id = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
    const subKey = `webhooks:sub:${id}`;
    const deliveryKey = `webhooks:delivery:${id}:evt-1`;
    const deliveryRecord = {
      state: "dead",
      last_attempt_at: "2026-07-14T00:00:00.000Z",
    };
    const env = {
      METAGRAPH_CONTROL: {
        async get(key: string, opts: Row) {
          const value =
            key === subKey
              ? {
                  id,
                  url: "https://hooks.example.com/mg",
                  secret: "s",
                  filters: {},
                  created_at: "2026-07-01T00:00:00.000Z",
                  active: true,
                }
              : key === deliveryKey
                ? deliveryRecord
                : null;
          if (value === null) return null;
          return opts?.type === "json" ? value : JSON.stringify(value);
        },
        async list({ prefix }: { prefix: string }) {
          assert.equal(prefix, `webhooks:delivery:${id}:`);
          return { keys: [{ name: deliveryKey }] };
        },
      },
    };
    const res = await callTool("get_webhook_subscription", { id }, { env });
    assert.equal(res.body.result.isError, false);
    assert.equal(
      res.body.result.structuredContent.delivery.status,
      "dead_letter",
    );
    assert.equal(res.body.result.structuredContent.delivery.dead_letter, 1);
    assert.equal(res.body.result.structuredContent.delivery.pending, 0);
  });
});

// MCP feature-parity tools (#5225): validator detail/nominators/history, subnet
// hyperparameters/volume/recycled, account identity/position-history,
// sudo/governance-config feeds, the runtime spec-version timeline, and the
// site-wide accounts leaderboard. Each mirrors an existing REST route the MCP
// surface was previously missing.
describe("MCP validator detail/nominators/history tools (#5225 parity)", () => {
  const HOTKEY = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  // neurons' D1 write path is retired (#4772) and the table is dropped in
  // production, so all three tools always rank over a schema-stable empty
  // base (buildValidatorDetail/buildValidatorNominators/buildValidatorHistory
  // called with []) -- row-shaping over real rows is covered directly against
  // the pure builders in tests/validator-nominators.test.ts and
  // tests/validator-history.test.ts; this only proves the MCP wiring.
  test("get_validator_detail keeps capital unavailable on the empty base", async () => {
    const res = await callTool("get_validator_detail", { hotkey: HOTKEY });
    const out = res.body.result.structuredContent;
    assert.equal(out.hotkey, HOTKEY);
    assert.equal(out.coldkey, null);
    assert.equal(out.subnet_count, 0);
    assert.deepEqual(out.subnets, []);
    assert.equal(out.take, null);
    assert.equal(out.total_stake_tao, null);
    assert.equal(out.root_stake_tao, null);
    assert.equal(out.alpha_stake_tao, null);
    assert.equal(out.apy_estimate, null);
    assert.equal(out.apy_estimate_eligible_subnet_count, 0);
  });

  test("get_validator_detail withholds legacy service capital and realized returns", async () => {
    const env = {
      METAGRAPH_NEURONS_SOURCE: "data-api",
      DATA_API: {
        fetch: async () =>
          Response.json({
            schema_version: 1,
            hotkey: HOTKEY,
            total_stake_tao: 1000,
            root_stake_tao: 100,
            alpha_stake_tao: 900,
            apy_estimate: 0.2,
            apy_estimate_eligible_subnet_count: 2,
            realized_return_1d: 0.1,
            realized_return_1w: 0.2,
            realized_return_1m: 0.3,
            realized_return_1d_as_of: "2026-10-16",
            realized_return_1w_as_of: "2026-10-16",
            realized_return_1m_as_of: "2026-10-16",
            take: 0.1,
            total_emission_tao: 5,
            subnets: [],
          }),
      },
    };
    const res = await callTool(
      "get_validator_detail",
      { hotkey: HOTKEY },
      { env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total_stake_tao, null);
    assert.equal(out.apy_estimate, null);
    assert.equal(out.apy_estimate_eligible_subnet_count, 0);
    for (const window of ["1d", "1w", "1m"]) {
      assert.equal(out[`realized_return_${window}`], null);
      assert.equal(out[`realized_return_${window}_as_of`], null);
    }
    assert.equal(out.take, 0.1);
    assert.equal(out.total_emission_tao, 5);
  });

  test("get_validator_detail rejects a missing/invalid hotkey", async () => {
    const missing = await callTool("get_validator_detail", {});
    assert.equal(missing.body.result.isError, true);

    const bad = await callTool("get_validator_detail", { hotkey: "not-ss58" });
    assert.equal(bad.body.result.isError, true);
    assert.match(bad.body.result.content[0].text, /ss58/i);
  });

  // compare_validators (#6035): a read-only side-by-side of several validators
  // for a stake/delegate decision, one get_validator_detail-shaped load per
  // hotkey, projected to take/APY/nominator-count/identity + aggregates.
  const HOTKEY2 = "5Co8xWUK9MXiSuLevkfFgUpEnSMx6TfziFax9JcTRY4V6LcU";

  test("compare_validators returns a schema-stable comparison over the empty base", async () => {
    const res = await callTool("compare_validators", {
      hotkeys: [HOTKEY, HOTKEY2],
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.schema_version, 1);
    assert.equal(out.netuid, null);
    assert.equal(out.validator_count, 2);
    assert.deepEqual(
      out.validators.map((v: Row) => v.hotkey),
      [HOTKEY, HOTKEY2],
    );
    // Cold base: the decision fields resolve to their null aggregates.
    assert.equal(out.validators[0].take, null);
    assert.equal(out.validators[0].coldkey_identity, null);
    assert.equal(out.validators[0].apy_estimate, null);
    assert.equal(out.validators[0].subnet_context, null);
  });

  test("compare_validators dedupes repeated hotkeys", async () => {
    const res = await callTool("compare_validators", {
      hotkeys: [HOTKEY, HOTKEY, HOTKEY2],
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.validator_count, 2);
    assert.deepEqual(
      out.validators.map((v: Row) => v.hotkey),
      [HOTKEY, HOTKEY2],
    );
  });

  test("compare_validators output carries no transaction/signing fields", async () => {
    const res = await callTool("compare_validators", { hotkeys: [HOTKEY] });
    const keys: string[] = [];
    const walk = (value: unknown) => {
      if (Array.isArray(value)) {
        for (const item of value) walk(item);
      } else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) {
          keys.push(key);
          walk(child);
        }
      }
    };
    walk(res.body.result.structuredContent);
    const forbidden =
      /sign|signature|transaction|extrinsic|mnemonic|seed|private|wallet|custody/i;
    const offending = keys.filter((key) => forbidden.test(key));
    assert.deepEqual(offending, [], `unexpected fields: ${offending}`);
  });

  test("compare_validators: flag=postgres projects each detail and extracts the netuid subnet_context", async () => {
    const env = {
      METAGRAPH_NEURONS_SOURCE: "data-api",
      DATA_API: {
        fetch: async (req: Request) => {
          const hotkey = decodeURIComponent(
            new URL(req.url).pathname.split("/").pop() as string,
          );
          return Response.json({
            schema_version: 1,
            hotkey,
            coldkey: "5Cold",
            coldkey_identity: { has_identity: true, name: "Alice" },
            take: 0.18,
            apy_estimate: 0.2,
            apy_estimate_eligible_subnet_count: 1,
            nominator_count: 42,
            total_stake_alpha: 1000,
            total_emission_tao: 5,
            avg_validator_trust: 0.9,
            max_validator_trust: 0.99,
            subnet_count: 1,
            subnets: [{ netuid: 7, uid: 3, stake_tao: 800 }],
          });
        },
      },
    };
    const res = await callTool(
      "compare_validators",
      { hotkeys: [HOTKEY], netuid: 7 },
      { env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.validators[0].take, 0.18);
    assert.equal(out.validators[0].nominator_count, 42);
    assert.equal(out.validators[0].total_stake_tao, null);
    assert.equal(out.validators[0].apy_estimate, null);
    assert.equal(out.validators[0].apy_estimate_eligible_subnet_count, 0);
    assert.deepEqual(out.validators[0].coldkey_identity, {
      has_identity: true,
      name: "Alice",
    });
    assert.deepEqual(out.validators[0].subnet_context, {
      netuid: 7,
      uid: 3,
      stake_tao: 800,
    });
    // The raw detail's subnets[] is not passed through -- only the projection.
    assert.equal(out.validators[0].subnets, undefined);
  });

  test("compare_validators: flag=postgres falls back to the empty base on failure", async () => {
    const env = {
      METAGRAPH_NEURONS_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await callTool(
      "compare_validators",
      { hotkeys: [HOTKEY] },
      { env },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.equal(out.validator_count, 1);
    assert.equal(out.validators[0].take, null);
  });

  test("compare_validators rejects missing/empty/malformed hotkey lists", async () => {
    const missing = await callTool("compare_validators", {});
    assert.equal(missing.body.result.isError, true);
    assert.match(missing.body.result.content[0].text, /hotkeys/);

    const empty = await callTool("compare_validators", { hotkeys: [] });
    assert.equal(empty.body.result.isError, true);

    const nonString = await callTool("compare_validators", { hotkeys: [123] });
    assert.equal(nonString.body.result.isError, true);

    const badSs58 = await callTool("compare_validators", {
      hotkeys: [HOTKEY, "not-ss58"],
    });
    assert.equal(badSs58.body.result.isError, true);

    // More than COMPARE_VALIDATORS_MAX (16) distinct valid hotkeys.
    const b58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const base = HOTKEY.slice(0, -1);
    const tooMany = Array.from({ length: 17 }, (_, i) => base + b58[i]);
    const over = await callTool("compare_validators", { hotkeys: tooMany });
    assert.equal(over.body.result.isError, true);
    assert.match(over.body.result.content[0].text, /hotkeys/);
  });

  test("compare_validators rejects an invalid netuid", async () => {
    const negative = await callTool("compare_validators", {
      hotkeys: [HOTKEY],
      netuid: -1,
    });
    assert.equal(negative.body.result.isError, true);

    const nonInt = await callTool("compare_validators", {
      hotkeys: [HOTKEY],
      netuid: "seven",
    });
    assert.equal(nonInt.body.result.isError, true);
    assert.match(nonInt.body.result.content[0].text, /netuid/);
  });

  test("get_validator_nominators returns a schema-stable empty ranked list with defaults", async () => {
    const res = await callTool("get_validator_nominators", { hotkey: HOTKEY });
    const out = res.body.result.structuredContent;
    assert.equal(out.hotkey, HOTKEY);
    assert.equal(out.window, "30d");
    assert.equal(out.sort, "net_staked");
    assert.equal(out.limit, 20);
    assert.equal(out.offset, 0);
    assert.equal(out.nominator_count, 0);
    assert.deepEqual(out.nominators, []);
  });

  test("get_validator_nominators accepts each window/sort and an explicit coldkey", async () => {
    for (const window of ["7d", "30d", "90d"]) {
      const res = await callTool("get_validator_nominators", {
        hotkey: HOTKEY,
        window,
      });
      assert.equal(res.body.result.structuredContent.window, window);
    }
    for (const sort of ["net_staked", "gross_staked", "last_activity"]) {
      const res = await callTool("get_validator_nominators", {
        hotkey: HOTKEY,
        sort,
      });
      assert.equal(res.body.result.structuredContent.sort, sort);
    }
    const withColdkey = await callTool("get_validator_nominators", {
      hotkey: HOTKEY,
      coldkey: HOTKEY,
    });
    assert.equal(withColdkey.body.result.isError, false);
  });

  test("get_validator_nominators rejects an invalid window/sort/coldkey", async () => {
    const badWindow = await callTool("get_validator_nominators", {
      hotkey: HOTKEY,
      window: "5d",
    });
    assert.equal(badWindow.body.result.isError, true);

    const badSort = await callTool("get_validator_nominators", {
      hotkey: HOTKEY,
      sort: "bogus",
    });
    assert.equal(badSort.body.result.isError, true);

    const badColdkey = await callTool("get_validator_nominators", {
      hotkey: HOTKEY,
      coldkey: "not-ss58",
    });
    assert.equal(badColdkey.body.result.isError, true);
    assert.match(badColdkey.body.result.content[0].text, /coldkey/);
  });

  // "get_validator_nominators: flag=postgres unwraps the DATA_API {data, generatedAt} envelope onto the top level"
  // was here: it asserted the URL tryDataApiTier built and read a marker
  // back off the mocked tier. That flag forwards nothing (#10190), so the
  // request was never made -- there is no envelope to unwrap now; the reader returns the built card, asserted in "get_validator_nominators serves the nominator list from the lakehouse", through the transport that answers.

  test("get_validator_history returns a schema-stable empty point series", async () => {
    const res = await callTool("get_validator_history", { hotkey: HOTKEY });
    const out = res.body.result.structuredContent;
    assert.equal(out.hotkey, HOTKEY);
    assert.equal(out.window, "30d");
    assert.equal(out.point_count, 0);
    assert.equal(out.days_covered, 0);
    assert.deepEqual(out.points, []);
  });

  test("get_validator_history accepts every REST-supported window", async () => {
    for (const window of ["7d", "30d", "90d", "1y", "all"]) {
      const res = await callTool("get_validator_history", {
        hotkey: HOTKEY,
        window,
      });
      assert.equal(res.body.result.structuredContent.window, window);
    }
  });

  test("get_validator_history rejects an unknown window", async () => {
    const res = await callTool("get_validator_history", {
      hotkey: HOTKEY,
      window: "5d",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /window/);
  });
});

describe("MCP subnet hyperparams/volume/recycled tools (#5225 parity)", () => {
  test("get_subnet_hyperparams returns hyperparameters:null when never captured", async () => {
    const res = await callTool("get_subnet_hyperparams", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.hyperparameters, null);
    assert.equal(out.captured_at, null);
    assert.equal(out.block_number, null);
  });

  test("get_subnet_hyperparams rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_hyperparams", {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_hyperparams_history returns a schema-stable empty timeline", async () => {
    const res = await callTool("get_subnet_hyperparams_history", {
      netuid: 7,
      limit: 10,
      offset: 5,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.entry_count, 0);
    assert.deepEqual(out.entries, []);
    assert.equal(out.limit, 10);
    assert.equal(out.offset, 5);
  });

  test("get_subnet_hyperparams_history rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_hyperparams_history", {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_volume reports zeroed 24h volume with a null vol_mcap_ratio when market cap is absent", async () => {
    const deps = makeDeps({
      "/metagraph/economics.json": {
        captured_at: "2026-01-01T00:00:00Z",
        summary: {},
        subnets: [{ netuid: 7 }],
      },
    });
    const res = await callTool("get_subnet_volume", { netuid: 7 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.window, "24h");
    assert.equal(out.buy_volume_alpha, 0);
    assert.equal(out.sell_volume_alpha, 0);
    assert.equal(out.total_volume_tao, 0);
    assert.equal(out.buy_count, 0);
    assert.equal(out.sentiment, "neutral");
    assert.equal(out.vol_mcap_ratio, null);
  });

  test("get_subnet_volume surfaces not_found when the economics artifact is absent", async () => {
    const res = await callTool("get_subnet_volume", { netuid: 7 }, {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_volume rejects a missing netuid", async () => {
    const deps = makeDeps({
      "/metagraph/economics.json": { subnets: [] },
    });
    const res = await callTool("get_subnet_volume", {}, { deps });
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_ohlc returns a schema-stable empty candle array with no Postgres tier bound", async () => {
    const res = await callTool("get_subnet_ohlc", { netuid: 7 });
    const out = res.body.result.structuredContent;
    assert.equal(out.netuid, 7);
    assert.equal(out.interval, "1h");
    assert.deepEqual(out.candles, []);
    assert.equal(out.root_excluded, false);
  });

  test("get_subnet_ohlc accepts only millisecond UTC cursors", async () => {
    for (const before of ["2024-01-01", "1969-12-31T23:59:59.999Z", 123]) {
      const res = await callTool("get_subnet_ohlc", { netuid: 7, before });
      assert.equal(res.body.result.isError, true);
    }
    const res = await callTool("get_subnet_ohlc", {
      netuid: 7,
      before: "2024-01-01T00:00:00.000Z",
    });
    assert.equal(res.body.result.isError, false);
  });

  test("get_subnet_ohlc rejects a missing netuid", async () => {
    const res = await callTool("get_subnet_ohlc", {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_ohlc rejects an unsupported interval", async () => {
    const res = await callTool("get_subnet_ohlc", {
      netuid: 7,
      interval: "2m",
    });
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_ohlc accepts interval=1d", async () => {
    const res = await callTool("get_subnet_ohlc", {
      netuid: 7,
      interval: "1d",
    });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.interval, "1d");
  });

  test("get_subnet_ohlc rejects a days value beyond the max lookback", async () => {
    const res = await callTool("get_subnet_ohlc", { netuid: 7, days: 9999 });
    assert.equal(res.body.result.isError, true);
  });

  test("get_subnet_ohlc reports root_excluded:true for netuid 0", async () => {
    const res = await callTool("get_subnet_ohlc", { netuid: 0 });
    const out = res.body.result.structuredContent;
    assert.equal(out.root_excluded, true);
    assert.deepEqual(out.candles, []);
  });

  // The same lakehouse reader handleSubnetOhlc falls to, so the REST route and
  // the tool cannot report different candles for the same subnet.
  test("get_subnet_ohlc serves candles from the lakehouse cold tier", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        result: {
          rows: [
            {
              bucket_start: 1_783_600_000_000,
              open_price: 2,
              close_price: 3,
              high_price: 4,
              low_price: 1,
              volume_alpha: 10,
              volume_tao: 25,
              event_count: 2,
              last_observed: 1_783_600_060_000,
            },
          ],
        },
      }),
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool(
        "get_subnet_ohlc",
        { netuid: 7, interval: "1d", days: 14 },
        {
          env: {
            NATIVE_PROJECTIONS: "enabled",
            [NATIVE_FIXTURE_ENV]: "cfut_test",
            NATIVE_MARKET_READ_STORE: {
              tables: ["tao_usd_index"],
              store: {
                first: async () => null,
                query: async () => [
                  {
                    bucket_start: 1_783_600_000_000,
                    observed_at: 1_783_600_000_000 + 60000,
                    usd_per_tao: 200,
                    block_number: 10,
                    price_basis: "wrapped_onchain_median",
                  },
                ],
              },
            },
          },
        },
      );
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false);
      assert.equal(out.interval, "1d");
      assert.equal(out.candles.length, 1);
      assert.equal(out.candles[0].open, 2);
      assert.equal(out.candles[0].close, 3);
      assert.equal(out.candles[0].usd_per_tao, 200);
      assert.equal(out.candles[0].close_usd, 3 * 200);
      assert.equal(out.priced_candle_count, 1);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_subnet_recycled returns recycled_tao:0 for genuinely unset storage", async () => {
    const orig = globalThis.fetch;
    const pinned = (init: RequestInit | undefined, storage: unknown) => {
      // #13609: the finalized hash, its header, then the counter at that hash.
      const { method } = JSON.parse(init!.body as string);
      if (method === "chain_getFinalizedHead") return `0x${"ab".repeat(32)}`;
      if (method === "chain_getHeader") return { number: "0x9329cd" };
      return storage;
    };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: pinned(init, null) }),
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_subnet_recycled", { netuid: 7 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.netuid, 7);
      assert.equal(out.recycled_tao, 0);
      assert.equal(out.block_number, 0x9329cd);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_subnet_recycled returns recycled_tao:null on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool("get_subnet_recycled", { netuid: 7 }, {});
      assert.equal(res.body.result.structuredContent.recycled_tao, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_subnet_recycled rejects a netuid outside the u16 range", async () => {
    const res = await callTool("get_subnet_recycled", { netuid: 70000 }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /u16/);
  });

  test("get_subnet_recycled applies the RPC rate limiter before the finney fetch", async () => {
    let limiterKey;
    let fetchCalled = false;
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error("should not fetch");
    };
    const env = {
      MCP_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      RPC_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          limiterKey = key;
          return { success: false };
        },
      },
    };
    try {
      const res = await callTool("get_subnet_recycled", { netuid: 7 }, { env });
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /rate_limited/);
      assert.equal(limiterKey, "recycled:mcp:anonymous");
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_subnet_burn returns burn_tao:0 for genuinely unset storage", async () => {
    const orig = globalThis.fetch;
    const pinned = (init: RequestInit | undefined, storage: unknown) => {
      // #13609: the finalized hash, its header, then Burn at that hash.
      const { method } = JSON.parse(init!.body as string);
      if (method === "chain_getFinalizedHead") return `0x${"ab".repeat(32)}`;
      if (method === "chain_getHeader") return { number: "0x9329cd" };
      return storage;
    };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: pinned(init, null) }),
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_subnet_burn", { netuid: 7 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.netuid, 7);
      assert.equal(out.burn_tao, 0);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_subnet_burn returns burn_tao:null on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool("get_subnet_burn", { netuid: 7 }, {});
      assert.equal(res.body.result.structuredContent.burn_tao, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_subnet_burn rejects a netuid outside the u16 range", async () => {
    const res = await callTool("get_subnet_burn", { netuid: 70000 }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /u16/);
  });

  test("get_subnet_burn applies the RPC rate limiter before the finney fetch", async () => {
    let limiterKey;
    let fetchCalled = false;
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error("should not fetch");
    };
    const env = {
      MCP_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      RPC_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          limiterKey = key;
          return { success: false };
        },
      },
    };
    try {
      const res = await callTool("get_subnet_burn", { netuid: 7 }, { env });
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /rate_limited/);
      assert.equal(limiterKey, "burn:mcp:anonymous");
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_subnet_burn proceeds to the live RPC when the rate limiter allows the request", async () => {
    const orig = globalThis.fetch;
    const pinned = (init: RequestInit | undefined, storage: unknown) => {
      // #13609: the finalized hash, its header, then Burn at that hash.
      const { method } = JSON.parse(init!.body as string);
      if (method === "chain_getFinalizedHead") return `0x${"ab".repeat(32)}`;
      if (method === "chain_getHeader") return { number: "0x9329cd" };
      return storage;
    };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => ({ result: pinned(init, "0x20a1070000000000") }), // 500000 rao
    })) as unknown as typeof globalThis.fetch;
    const env = {
      RPC_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    try {
      const res = await callTool("get_subnet_burn", { netuid: 1 }, { env });
      assert.equal(res.body.result.structuredContent.burn_tao, 0.0005);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

// get_subnet_lease (#6719) reaches the same live-RPC + KV-cache shape as
// get_subnet_burn above (a different set of storage items).
describe("MCP get_subnet_lease", () => {
  test("returns leased:false for a confirmed no-lease result", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: null }),
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_subnet_lease", { netuid: 7 }, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.netuid, 7);
      assert.equal(out.leased, false);
      assert.equal(out.lease, null);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("returns leased:null on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool("get_subnet_lease", { netuid: 7 }, {});
      assert.equal(res.body.result.structuredContent.leased, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("rejects a netuid outside the u16 range", async () => {
    const res = await callTool("get_subnet_lease", { netuid: 70000 }, {});
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /u16/);
  });

  test("applies the RPC rate limiter before the finney fetch", async () => {
    let limiterKey;
    let fetchCalled = false;
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      fetchCalled = true;
      throw new Error("should not fetch");
    };
    const env = {
      MCP_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      RPC_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          limiterKey = key;
          return { success: false };
        },
      },
    };
    try {
      const res = await callTool("get_subnet_lease", { netuid: 7 }, { env });
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /rate_limited/);
      assert.equal(limiterKey, "lease:mcp:anonymous");
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("proceeds to the live RPC when the rate limiter allows the request, decoding the full lease", async () => {
    const beneficiary = new Uint8Array(32).fill(0x11);
    const coldkey = new Uint8Array(32).fill(0x22);
    const hotkey = new Uint8Array(32).fill(0x33);
    function hex(bytes: Uint8Array) {
      return (
        "0x" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
      );
    }
    const encodedLease = hex(
      new Uint8Array([
        ...beneficiary,
        ...coldkey,
        ...hotkey,
        25, // emissions_share
        0, // end_block: None
        9,
        0, // netuid 9 (u16 LE)
        0,
        0x65,
        0xcd,
        0x1d,
        0,
        0,
        0,
        0, // cost 500000000 rao
      ]),
    );
    const { twox64ConcatU32StorageKey } =
      await import("../src/twox-storage-key.ts");
    const leaseKey = twox64ConcatU32StorageKey(
      "SubtensorModule",
      "SubnetLeases",
      3,
    );
    const dividendsKey = twox64ConcatU32StorageKey(
      "SubtensorModule",
      "AccumulatedLeaseDividends",
      3,
    );
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      const key = JSON.parse(init.body as string).params[0] as string;
      if (key.endsWith("0900")) {
        return { ok: true, json: async () => ({ result: "0x03000000" }) };
      }
      if (key === leaseKey) {
        return { ok: true, json: async () => ({ result: encodedLease }) };
      }
      if (key === dividendsKey) {
        return { ok: true, json: async () => ({ result: null }) };
      }
      throw new Error(`unexpected storage key ${key}`);
    }) as unknown as typeof globalThis.fetch;
    const env = {
      RPC_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
    };
    try {
      const res = await callTool("get_subnet_lease", { netuid: 9 }, { env });
      const out = res.body.result.structuredContent;
      assert.equal(out.leased, true);
      assert.equal(out.lease.lease_id, 3);
      assert.equal(out.lease.cost_tao, 0.5);
      assert.equal(out.lease.accumulated_dividends_alpha, 0);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe("MCP account identity/position-history tools (#5225 parity)", () => {
  const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  test("get_account_identity returns has_identity:false on a cold store", async () => {
    const res = await callTool("get_account_identity", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.account, SS58);
    assert.equal(out.has_identity, false);
    assert.equal(out.name, null);
    assert.equal(out.captured_at, null);
  });

  // D1 fully eliminated (2026-07-17): get_account_identity's handler tries
  // the Postgres tier first and, on any miss, resolves straight to
  // buildAccountIdentity(null, ss58) -- never a live store read. A D1 mock, if
  // bound, is never queried. Covered by "returns has_identity:false on cold
  // D1" above; real Postgres-tier data flow is covered by the
  // "D1 -> Postgres serving cutover" describe below.

  test("get_account_identity rejects an invalid ss58", async () => {
    const res = await callTool("get_account_identity", { ss58: "not-ss58" });
    assert.equal(res.body.result.isError, true);
  });

  describe("get_account_identity D1 -> Postgres serving cutover", () => {
    test("flag=postgres uses Postgres data, the store never queried", async () => {
      const env = {
        METAGRAPH_ACCOUNT_IDENTITY_SOURCE: "data-api",
        DATA_API: {
          fetch: async () =>
            Response.json({
              schema_version: 1,
              account: SS58,
              has_identity: true,
              name: "PgAlice",
            }),
        },
      };
      const res = await callTool(
        "get_account_identity",
        { ss58: SS58 },
        { env },
      );
      assert.equal(res.body.result.structuredContent.name, "PgAlice");
    });

    // D1 fully eliminated (2026-07-17): a Postgres-tier failure/miss no
    // longer falls back to D1 -- it resolves to the schema-stable
    // has_identity:false shape (buildAccountIdentity(null, ss58)), same as
    // the cold-D1 case above.
    test("flag=postgres falls back to the schema-stable empty identity on failure", async () => {
      const env = {
        METAGRAPH_ACCOUNT_IDENTITY_SOURCE: "data-api",
        DATA_API: {
          fetch: async () => {
            throw new Error("boom");
          },
        },
      };
      const res = await callTool(
        "get_account_identity",
        { ss58: SS58 },
        { env },
      );
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false);
      assert.equal(out.has_identity, false);
      assert.equal(out.name, null);
    });
  });

  // ADR 0029 phase 5: where the state schema's identity store is bound it
  // answers both tools first, as REST reads it; the data tier is never asked.
  describe("the state schema's identity store", () => {
    const stateEnv = (store: Record<string, unknown>) => ({
      ACCOUNT_IDENTITY_STATE_STORE: {
        current: async () => null,
        all: async () => [],
        history: async () => null,
        ...store,
      },
      METAGRAPH_ACCOUNT_IDENTITY_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          throw new Error("the data tier must not be asked");
        },
      },
    });

    test("get_account_identity answers from the current IdentitiesV2 row", async () => {
      const res = await callTool(
        "get_account_identity",
        { ss58: SS58 },
        {
          env: stateEnv({
            current: async () => ({
              row: {
                account: SS58,
                name: "StateAlice",
                url: "",
                github: "",
                image: "",
                discord: "",
                description: "",
                additional: "",
                captured_at: "1796000300000",
              },
            }),
          }),
        },
      );
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false);
      assert.equal(out.has_identity, true);
      assert.equal(out.name, "StateAlice");
      assert.equal(out.storage_version, 2);
    });

    test("nothing read yet is the no-identity shape, never the data tier", async () => {
      const res = await callTool(
        "get_account_identity",
        { ss58: SS58 },
        { env: stateEnv({}) },
      );
      assert.equal(res.body.result.isError, false);
      assert.equal(res.body.result.structuredContent.has_identity, false);
      const history = await callTool(
        "get_account_identity_history",
        { ss58: SS58, limit: 10 },
        { env: stateEnv({}) },
      );
      assert.equal(history.body.result.structuredContent.entry_count, 0);
      assert.equal(history.body.result.structuredContent.limit, 10);
    });

    test("get_account_identity_history answers from the identity events", async () => {
      const res = await callTool(
        "get_account_identity_history",
        { ss58: SS58, limit: 1 },
        {
          env: stateEnv({
            history: async () => [
              {
                block_number: "5000003",
                event_index: 2,
                observed_at: "1796000036000",
                name: "StateAlice",
                url: "",
                github: "",
                image: "",
                discord: "",
                description: "",
                additional: "",
              },
            ],
          }),
        },
      );
      const out = res.body.result.structuredContent;
      assert.equal(out.entry_count, 1);
      assert.equal(out.next_cursor, "5000003.2");
      assert.equal(out.entries[0].storage_version, 2);
      assert.match(out.entries[0].identity_hash, /^[0-9a-f]{64}$/);
    });
  });

  test("get_account_identity_history returns an empty timeline on a cold store", async () => {
    const res = await callTool("get_account_identity_history", {
      ss58: SS58,
      limit: 10,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.account, SS58);
    assert.equal(out.entry_count, 0);
    assert.deepEqual(out.entries, []);
    assert.equal(out.limit, 10);
  });

  // D1 fully eliminated (2026-07-17): get_account_identity_history's handler
  // tries the Postgres tier first and, on any miss, resolves straight to
  // buildAccountIdentityHistory([], ss58, {...}) -- never a live store read. A
  // D1 mock, if bound, is never queried. Covered by "returns an empty
  // timeline on a cold store" above; real Postgres-tier data flow is covered by
  // the "D1 -> Postgres serving cutover" describe below.

  describe("get_account_identity_history D1 -> Postgres serving cutover", () => {
    test("flag=postgres uses Postgres data, the store never queried", async () => {
      const env = {
        METAGRAPH_ACCOUNT_IDENTITY_SOURCE: "data-api",
        DATA_API: {
          fetch: async () =>
            Response.json({
              schema_version: 1,
              account: SS58,
              entry_count: 1,
              entries: [{ identity_hash: "pg-hash" }],
            }),
        },
      };
      const res = await callTool(
        "get_account_identity_history",
        { ss58: SS58 },
        { env },
      );
      assert.equal(
        res.body.result.structuredContent.entries[0].identity_hash,
        "pg-hash",
      );
    });
  });

  test("get_account_position_history returns a schema-stable empty point series", async () => {
    const res = await callTool("get_account_position_history", {
      ss58: SS58,
      netuid: 7,
    });
    const out = res.body.result.structuredContent;
    assert.equal(out.ss58, SS58);
    assert.equal(out.netuid, 7);
    assert.equal(out.window, "30d");
    assert.equal(out.point_count, 0);
    assert.equal(out.days_covered, 0);
    assert.deepEqual(out.points, []);
  });

  test("get_account_position_history accepts every REST-supported window", async () => {
    for (const window of ["7d", "30d", "90d", "1y", "all"]) {
      const res = await callTool("get_account_position_history", {
        ss58: SS58,
        netuid: 7,
        window,
      });
      assert.equal(res.body.result.structuredContent.window, window);
    }
  });

  test("get_account_position_history rejects a missing netuid or unknown window", async () => {
    const missingNetuid = await callTool("get_account_position_history", {
      ss58: SS58,
    });
    assert.equal(missingNetuid.body.result.isError, true);

    const badWindow = await callTool("get_account_position_history", {
      ss58: SS58,
      netuid: 7,
      window: "5d",
    });
    assert.equal(badWindow.body.result.isError, true);
  });

  // nominator_positions never had a D1-era predecessor (#6323), same
  // no-D1-fallback shape as get_account_position_history above -- flag
  // absent means straight to the schema-stable empty card, no D1 query at all.
  test("get_account_positions returns a schema-stable empty card with no Postgres flag", async () => {
    const res = await callTool("get_account_positions", { ss58: SS58 });
    const out = res.body.result.structuredContent;
    assert.equal(out.ss58, SS58);
    assert.equal(out.captured_at, null);
    assert.equal(out.position_count, 0);
    assert.equal(out.total_stake_alpha, 0);
    assert.deepEqual(out.positions, []);
  });

  test("get_account_positions never asks DATA_API, on either tool", async () => {
    // #10808. The tier arm here was a REAL forward -- METAGRAPH_NEURONS_SOURCE
    // is in FORWARDABLE_TIER_FLAGS -- to a route DATA_API does not implement:
    // matchNeuronsStoreRoute covers /portfolio, /subnets and
    // /subnets/:netuid/history, and /positions fell through to the gone-tier
    // 503 on all 36 occurrences measured in 4 days.
    //
    // Asserting the ABSENCE of the request, not the shape of the answer: the
    // ladder below always caught the 503, so the card was correct throughout
    // and no assertion over its payload could have found this. A reintroduced
    // forward would be invisible the same way.
    for (const [tool, args] of [
      ["get_account_positions", { ss58: SS58 }],
      ["get_account_snapshot", { ss58: SS58 }],
    ] as [string, Row][]) {
      const paths: string[] = [];
      const res = await callTool(tool, args, {
        env: {
          // The value that WOULD forward, on the flag that genuinely forwards.
          METAGRAPH_NEURONS_SOURCE: "data-api",
          DATA_API: {
            fetch: async (request: Request) => {
              paths.push(new URL(request.url).pathname);
              return Response.json({ schema_version: 1, marker: "tier" });
            },
          },
        },
      });
      assert.equal(res.body.result.isError, false, tool);
      assert.deepEqual(
        paths.filter((path) => path.endsWith("/positions")),
        [],
        `${tool} forwarded /positions to a handler that does not exist`,
      );
    }
  });

  test("get_account_positions rejects a malformed ss58", async () => {
    const res = await callTool("get_account_positions", {
      ss58: "not-an-address",
    });
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/);
  });
});

describe("MCP get_account_snapshot", () => {
  const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  // No Postgres-tier flags/DATA_API bound, and the finney RPC fetch fails --
  // every one of the five component loads degrades to its own schema-stable
  // empty/null fallback (balance_tao:null exactly like get_account_balance's
  // own "returns balance_tao:null on RPC failure" precedent above).
  test("degrades to five schema-stable empty cards when every tier is cold", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool("get_account_snapshot", { ss58: SS58 }, {});
      assert.equal(res.body.result.isError, false);
      const out = res.body.result.structuredContent;
      assert.equal(out.ss58, SS58);
      assert.equal(out.balance.balance_tao, null);
      assert.equal(out.portfolio.ss58, SS58);
      assert.equal(out.portfolio.position_count, 0);
      assert.equal(out.subnets.ss58, SS58);
      assert.equal(out.subnets.subnet_count, 0);
      assert.equal(out.positions.ss58, SS58);
      assert.equal(out.positions.position_count, 0);
      assert.equal(out.recent_events.ss58, SS58);
      assert.equal(out.recent_events.event_count, 0);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("rejects a malformed ss58", async () => {
    const res = await callTool(
      "get_account_snapshot",
      { ss58: "not-an-address" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /ss58/);
  });

  // A base58-valid address that isn't finney-prefixed passes the inputSchema
  // pattern (so it reaches the handler) but must still fail the handler's own
  // isFinneySs58Address guard -- same well-known non-finney address as
  // get_account_balance's own "rejects a non-finney ss58 prefix" test above.
  test("rejects a non-finney ss58 prefix", async () => {
    const res = await callTool(
      "get_account_snapshot",
      { ss58: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXc6TYeyZ1km1" },
      {},
    );
    assert.equal(res.body.result.isError, true);
    assert.match(res.body.result.content[0].text, /finney/i);
  });

  test("applies the RPC rate limiter before any component fetch", async () => {
    let dataApiCalled = false;
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("balance RPC should not fire");
    };
    const env = {
      METAGRAPH_NEURONS_SOURCE: "data-api",
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      // MCP_RATE_LIMITER must succeed so the transport-level limiter (which
      // falls back to RPC_RATE_LIMITER when MCP_RATE_LIMITER is absent, per
      // get_account_balance's own "applies the RPC rate limiter" test above)
      // doesn't consume RPC_RATE_LIMITER's quota before the tool handler runs.
      MCP_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      RPC_RATE_LIMITER: {
        async limit() {
          return { success: false };
        },
      },
      DATA_API: {
        fetch: async () => {
          dataApiCalled = true;
          return Response.json({});
        },
      },
    };
    try {
      const res = await callTool(
        "get_account_snapshot",
        { ss58: SS58 },
        { env },
      );
      assert.equal(res.body.result.isError, true);
      assert.match(res.body.result.content[0].text, /rate_limited/);
      assert.equal(dataApiCalled, false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("composes all five views, from the three transports that answer them", async () => {
    // WAS "composes all five live views under their named keys", with four views
    // on one DATA_API double and the balance on a stubbed RPC. `recent_events`
    // was the fifth, and its flag is retired -- so that path was never
    // requested and the card published `event_count: 0`. Fixed in the handler
    // (it now reads the same cold tier `get_account_events` does, the #10320
    // wired-card-vs-embedded-copy defect one composer over from the subnet
    // snapshot's); this drives it.
    //
    // ONE fetch stub for both the RPC balance and the lakehouse events, routed
    // by whether the body is an R2 SQL query -- they share globalThis.fetch, so
    // a second stub would silently win.
    const orig = globalThis.fetch;
    const EVENT = {
      block_number: 4_200_000,
      event_index: 0,
      extrinsic_index: 1,
      event_kind: "Transfer",
      hotkey: SS58,
      coldkey: null,
      netuid: 7,
      uid: null,
      amount_tao: 1.5,
      alpha_amount: null,
      observed_at: 1_750_009_000_000,
    };
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      if (body.includes("chain.account_events")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            result: { rows: [EVENT] },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          // Same SCALE AccountInfo encoding as get_account_balance's own live
          // test above: free 2_000_000_000 + reserved 500_000_000 rao = 2.5 TAO.
          result:
            "0x" +
            "00000000".repeat(4) +
            "00943577000000000000000000000000" +
            "0065cd1d000000000000000000000000",
        }),
      };
    }) as unknown as typeof globalThis.fetch;
    // The positions view's own store: the stake state seam (MET-7467), which
    // prices each position from its own alpha. A null capturedAt would decline
    // and the card would fall to the unavailable one.
    const POSITION_HOTKEY = "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3";
    const unused = async () => null;
    const STAKE_STATE_STORE = {
      subnetHolders: unused,
      chainHolders: unused,
      validatorNominators: unused,
      topHoldings: unused,
      accountPositions: async () => ({
        rows: [
          {
            hotkey: POSITION_HOTKEY,
            netuid: 7,
            share_fraction: 0.25,
            alpha: 25,
            captured_at: 1_750_000_000_000,
          },
        ],
        capturedAt: 1_750_000_000_000,
      }),
    };
    const env = {
      ...pgMockEnv(["neurons"]),
      STAKE_STATE_STORE,
      METAGRAPH_NEURONS_SOURCE: "data-api",
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      ...LAKEHOUSE_ENV,
      // A passing RPC_RATE_LIMITER here exercises the handler's own
      // success-path branch, distinct from the no-limiter-bound cold test
      // above and the failing-limiter test below.
      RPC_RATE_LIMITER: {
        async limit() {
          return { success: true };
        },
      },
      DATA_API: {
        fetch: async (request: Request) => {
          const url = new URL(request.url);
          if (url.pathname === `/api/v1/accounts/${SS58}/portfolio`) {
            return Response.json({
              schema_version: 1,
              ss58: SS58,
              position_count: 2,
              total_stake_tao: 1000,
              total_emission_tao: 6,
              overall_yield: 0.1,
              stake_concentration: { hhi: 0.8 },
              positions: [
                {
                  netuid: 7,
                  uid: 9,
                  stake_alpha: 900,
                  yield: 0.1,
                  emission_alpha: 4,
                  trust: 0.9,
                },
                {
                  netuid: 1,
                  uid: 3,
                  stake_alpha: 100,
                  yield: 0.2,
                  emission_alpha: 2,
                  trust: 0.8,
                },
              ],
            });
          }
          if (url.pathname === `/api/v1/accounts/${SS58}/subnets`) {
            return Response.json({
              schema_version: 1,
              ss58: SS58,
              subnet_count: 3,
              subnets: [],
            });
          }
          // NEITHER /positions nor /events is served here. #10808 removed the
          // positions forward (DATA_API has no handler for it, so it 503'd every
          // time) and #10190 retired the events flag -- so a path served here is
          // one production never gets an answer from. Positions reads
          // the stake state store, events reads the lakehouse; both are wired
          // above.
          throw new Error(`unexpected DATA_API path: ${url.pathname}`);
        },
      },
    };
    try {
      const res = await callTool(
        "get_account_snapshot",
        { ss58: SS58 },
        { env },
      );
      assert.equal(res.body.result.isError, false);
      const out = res.body.result.structuredContent;
      assert.equal(out.ss58, SS58);
      assert.equal(out.balance.balance_tao, 2.5);
      assert.equal(out.portfolio.position_count, 2);
      assert.equal(out.portfolio.total_stake_tao, null);
      assert.equal(out.portfolio.overall_yield, null);
      assert.equal(out.portfolio.stake_concentration, null);
      assert.equal(out.portfolio.total_emission_tao, 6);
      assert.deepEqual(out.portfolio.positions, [
        {
          netuid: 1,
          uid: 3,
          stake_alpha: null,
          yield: null,
          emission_alpha: 2,
          trust: 0.8,
        },
        {
          netuid: 7,
          uid: 9,
          stake_alpha: null,
          yield: null,
          emission_alpha: 4,
          trust: 0.9,
        },
      ]);
      assert.equal(out.subnets.subnet_count, 3);
      assert.equal(
        out.positions.position_count,
        1,
        "the positions view must come from the store, not a tier that 503s",
      );
      assert.equal(
        out.recent_events.events[0].event_kind,
        "Transfer",
        "the events view must come from the lakehouse, not a zeroed card",
      );
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("recent_events_limit is forwarded to the events route", async () => {
    const env = {
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      DATA_API: {
        fetch: async (request: Request) => {
          const url = new URL(request.url);
          if (url.pathname === `/api/v1/accounts/${SS58}/events`) {
            assert.equal(url.searchParams.get("limit"), "25");
            return Response.json({
              schema_version: 1,
              ss58: SS58,
              event_count: 0,
              limit: 25,
              offset: 0,
              next_cursor: null,
              events: [],
            });
          }
          return Response.json({ ss58: SS58 });
        },
      },
    };
    await callTool(
      "get_account_snapshot",
      { ss58: SS58, recent_events_limit: 25 },
      { env },
    );
  });
});

describe("MCP sudo/governance/runtime/list_accounts tools (#5225 parity)", () => {
  test("get_sudo degrades to an empty feed on a cold store", async () => {
    const res = await callTool("get_sudo", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.extrinsic_count, 0);
    assert.deepEqual(out.extrinsics, []);
  });

  // "get_sudo: flag=postgres forwards to /api/v1/sudo, the store never queried"
  // was here: it asserted the URL tryDataApiTier built and read a marker
  // back off the mocked tier. That flag forwards nothing (#10190), so the
  // request was never made -- covered by "get_sudo and get_governance_config_changes serve their fixed modules", through the transport that answers.

  test("get_sudo rejects a non-boolean success filter", async () => {
    const res = await callTool("get_sudo", { success: "maybe" });
    assert.equal(res.body.result.isError, true);
  });

  test("get_governance_config_changes degrades to an empty feed on a cold store", async () => {
    const res = await callTool("get_governance_config_changes", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.extrinsic_count, 0);
    assert.deepEqual(out.extrinsics, []);
  });

  // "get_governance_config_changes: flag=postgres forwards to /api/v1/governance/config-changes"
  // was here: it asserted the URL tryDataApiTier built and read a marker
  // back off the mocked tier. That flag forwards nothing (#10190), so the
  // request was never made -- covered by "get_sudo and get_governance_config_changes serve their fixed modules", through the transport that answers.

  test("get_sudo_key returns hotkey:null for genuinely unset storage", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: null }),
    })) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_sudo_key", {}, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.hotkey, null);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_sudo_key returns hotkey:null on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool("get_sudo_key", {}, {});
      assert.equal(res.body.result.structuredContent.hotkey, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_sudo_key rejects an unexpected argument", async () => {
    const res = await callTool("get_sudo_key", { netuid: 7 }, {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_network_parameters resolves all three fields from live RPC hits", async () => {
    const TAO_WEIGHT_KEY =
      "0x658faa385070e074c85bf6b568cf05556b2684762c3b1e22ffb4a92939298741";
    const STAKE_THRESHOLD_KEY =
      "0x658faa385070e074c85bf6b568cf0555782d99ebaa64a1ba18b3e8cda1047327";
    const COOLDOWN_KEY =
      "0x658faa385070e074c85bf6b568cf0555503e4fe5f139cae8b9d045e82e1c83a2";
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      const key = JSON.parse(init.body as string).params[0] as string;
      const byKey: Row = {
        [TAO_WEIGHT_KEY]: "0x7a14ae47e17a142e",
        [STAKE_THRESHOLD_KEY]: "0x0010a5d4e8000000",
        [COOLDOWN_KEY]: "0x201c000000000000",
      };
      return {
        ok: true,
        json: async () => ({ jsonrpc: "2.0", id: 1, result: byKey[key] }),
      };
    }) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_network_parameters", {}, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.tao_weight, 0.18);
      assert.equal(out.stake_threshold_tao, 1000);
      assert.equal(out.pending_childkey_cooldown_blocks, 7200);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_network_parameters returns all-null fields on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool("get_network_parameters", {}, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.tao_weight, null);
      assert.equal(out.stake_threshold_tao, null);
      assert.equal(out.pending_childkey_cooldown_blocks, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_network_parameters rejects an unexpected argument", async () => {
    const res = await callTool("get_network_parameters", { netuid: 7 }, {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_randomness_status resolves both fields and derives the round span from live RPC hits", async () => {
    const LAST_STORED_ROUND_KEY =
      "0xa285cdb66e8b8524ea70b1693c7b1e05087f3dd6e0ceded0e388dd34f810a73d";
    const OLDEST_STORED_ROUND_KEY =
      "0xa285cdb66e8b8524ea70b1693c7b1e05bc30947083dc3a2cb9eb93b9db7c6fbd";
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      const key = JSON.parse(init.body as string).params[0] as string;
      const byKey: Row = {
        [LAST_STORED_ROUND_KEY]: "0x404b4c0000000000", // round 5,000,000
        [OLDEST_STORED_ROUND_KEY]: "0xe82f4c0000000000", // round 4,993,000
      };
      return {
        ok: true,
        json: async () => ({ jsonrpc: "2.0", id: 1, result: byKey[key] }),
      };
    }) as unknown as typeof globalThis.fetch;
    try {
      const res = await callTool("get_randomness_status", {}, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.last_stored_round, 5_000_000);
      assert.equal(out.oldest_stored_round, 4_993_000);
      assert.equal(out.stored_round_span, 7001);
      assert.ok(out.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_randomness_status returns all-null fields on RPC failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new Error("rpc down");
    };
    try {
      const res = await callTool("get_randomness_status", {}, {});
      const out = res.body.result.structuredContent;
      assert.equal(out.last_stored_round, null);
      assert.equal(out.oldest_stored_round, null);
      assert.equal(out.stored_round_span, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("get_randomness_status rejects an unexpected argument", async () => {
    const res = await callTool("get_randomness_status", { netuid: 7 }, {});
    assert.equal(res.body.result.isError, true);
  });

  test("get_runtime returns a schema-stable empty transition timeline (D1 write path retired)", async () => {
    const res = await callTool("get_runtime", {}, {});
    const out = res.body.result.structuredContent;
    assert.equal(out.transition_count, 0);
    assert.deepEqual(out.transitions, []);
    assert.equal(out.current_spec_version, null);
    assert.equal(out.coverage_from_block, null);
  });

  test("get_runtime resolves the indexed timeline, not the retired tier", async () => {
    const tierPaths: string[] = [];
    const native = nativeRuntimeEnv([
      { spec_version: 300, block_number: 100, observed_at: 1 },
    ]);
    try {
      const res = await callTool(
        "get_runtime",
        {},
        {
          env: {
            ...native.env,
            DATA_API: {
              fetch: async (req: Request) => {
                tierPaths.push(new URL(req.url).pathname);
                return Response.json({ schema_version: 1 });
              },
            },
          },
        },
      );
      assert.deepEqual(tierPaths, []);
      assert.equal(res.body.result.structuredContent.current_spec_version, 300);
    } finally {
      // Native fixture only reads immutable objects.
    }
  });

  test("get_runtime carries the #8702 upgrade radar alongside the timeline", async () => {
    // MCP parity: an agent asking about the runtime must be able to learn that
    // an upgrade is in flight, not just where the runtime has been.
    const store: Record<string, string> = {
      "upgrade-radar:github-sources": JSON.stringify({
        schema_version: 1,
        captured_at: "2026-07-29T00:00:00.000Z",
        releases: [
          {
            tag_name: "v440",
            published_at: "2026-07-27T13:49:31Z",
            prerelease: true,
            draft: false,
            html_url:
              "https://github.com/RaoFoundation/subtensor/releases/tag/v440",
          },
        ],
        bits: [],
      }),
    };
    const env = {
      METAGRAPH_CONTROL: {
        get: async (key: string, options?: { type?: string }) => {
          const raw = store[key];
          if (raw == null) return null;
          return options?.type === "json" ? JSON.parse(raw) : raw;
        },
        put: async () => {},
      },
    };
    const restore = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      const target = String(url);
      const spec = target.includes("test.finney") ? 440 : 439;
      return Response.json({
        jsonrpc: "2.0",
        result: { specVersion: spec, specName: "node-subtensor" },
        id: 1,
      });
    }) as typeof fetch;
    try {
      const res = await callTool("get_runtime", {}, { env });
      const out = res.body.result.structuredContent;
      // The historical half is untouched.
      assert.deepEqual(out.transitions, []);
      // The forward-looking half is present and derived.
      assert.equal(out.current.pending_upgrade, "testnet_soaking");
      assert.equal(out.current.mainnet.spec_version, 439);
      assert.equal(out.current.testnet.spec_version, 440);
      assert.equal(out.current.latest_release.tag, "v440");
    } finally {
      globalThis.fetch = restore;
    }
  });

  test("list_accounts returns a schema-stable empty leaderboard (neurons D1 write path retired)", async () => {
    const res = await callTool("list_accounts", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.sort, "total_stake");
    assert.equal(out.limit, 20);
    assert.equal(out.account_count, 0);
    assert.deepEqual(out.accounts, []);
  });

  test("list_accounts declines an already capped legacy financial page", async () => {
    const res = await callTool(
      "list_accounts",
      { limit: 1 },
      {
        env: {
          METAGRAPH_NEURONS_SOURCE: "data-api",
          DATA_API: {
            fetch: async () =>
              Response.json({
                account_count: 300,
                accounts: [
                  {
                    hotkey: "legacy-selected",
                    total_stake_tao: 0,
                    stake_dominance: 0,
                    subnets: [],
                  },
                ],
              }),
          },
        },
      },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.account_count, 0);
    assert.deepEqual(res.body.result.structuredContent.accounts, []);
  });

  test("list_accounts accepts each REST-supported sort key with an empty leaderboard", async () => {
    for (const sort of [
      "total_stake",
      "total_emission",
      "subnet_count",
      "uid_count",
      "validator_count",
      "stake_dominance",
      "last_active",
    ]) {
      const res = await callTool("list_accounts", { sort, limit: 1 });
      const out = res.body.result.structuredContent;
      assert.equal(out.sort, sort);
      assert.equal(out.limit, 1);
    }
  });

  test("list_accounts rejects an invalid sort", async () => {
    const res = await callTool("list_accounts", { sort: "bogus" });
    assert.equal(res.body.result.isError, true);
  });

  test("get_top_holders returns a schema-stable empty leaderboard (cold/absent Postgres tier)", async () => {
    const res = await callTool("get_top_holders", {});
    const out = res.body.result.structuredContent;
    assert.equal(out.sort, "total_tao");
    assert.equal(out.limit, 20);
    assert.equal(out.account_count, 0);
    assert.deepEqual(out.accounts, []);
  });

  test("get_top_holders accepts each REST-supported sort key with an empty leaderboard", async () => {
    for (const sort of [
      "total_tao",
      "free_tao",
      "delegated_tao",
      "net_flow_7d",
      "net_flow_30d",
      "net_flow_90d",
    ]) {
      const res = await callTool("get_top_holders", { sort, limit: 1 });
      const out = res.body.result.structuredContent;
      assert.equal(out.sort, sort);
      assert.equal(out.limit, 1);
    }
  });

  test("get_top_holders rejects an invalid sort", async () => {
    const res = await callTool("get_top_holders", { sort: "bogus" });
    assert.equal(res.body.result.isError, true);
  });
});

// get_top_holders uses its own METAGRAPH_TOP_HOLDERS_SOURCE flag (#6741/
// #6743), distinct from the shared METAGRAPH_NEURONS_SOURCE flag the CASES
// table below tests -- verified separately here rather than folded into
// that table, same isolation rationale as every other flag-scoped block.
// REWRITTEN (#10190): was "MCP get_top_holders — Postgres tier wiring".
// METAGRAPH_TOP_HOLDERS_SOURCE is retired and absent from FORWARDABLE_TIER_FLAGS,
// so the forwarded path and `marker: "from-postgres"` came only from the stub. The
// live tier is the flow projection (tests/top-holders-flow-tier.test.ts); what this
// tool owes on its own is a schema-stable card when nothing answers.
describe("MCP get_top_holders — the cold shape", () => {
  test("returns the schema-stable empty card when no tier answers", async () => {
    const res = await callTool("get_top_holders", {}, { env: {} });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
    assert.equal(res.body.result.structuredContent.account_count, 0);
  });
});

describe("MCP endpoint tools — live overlay staleness fix (#5225)", () => {
  const liveKv = {
    last_run_at: FRESH_RUN,
    surfaces: [
      {
        surface_id: "sn-7-example-api",
        netuid: 7,
        status: "failed",
        classification: "down",
        latency_ms: null,
        last_ok: "2026-06-12T00:00:00.000Z",
        last_checked: "2026-06-13T00:00:00.000Z",
      },
    ],
  };

  test("list_endpoints overlays live health onto endpoints carrying a surface_id", async () => {
    const deps = makeDeps(
      {
        "/metagraph/endpoints.json": {
          generated_at: "2026-01-01T00:00:00Z",
          endpoints: [
            {
              surface_id: "sn-7-example-api",
              netuid: 7,
              kind: "subnet-api",
              status: "ok",
              pool_eligible: true,
            },
          ],
        },
      },
      { "health:current": liveKv },
    );
    const res = await callTool("list_endpoints", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.endpoints[0].status, "failed");
  });

  test("list_endpoints skips the overlay when no endpoint carries a surface_id (unchanged)", async () => {
    const deps = makeDeps(
      {
        "/metagraph/endpoints.json": {
          generated_at: "2026-01-01T00:00:00Z",
          endpoints: [{ netuid: 7, kind: "rest", status: "ok" }],
        },
      },
      { "health:current": liveKv },
    );
    const res = await callTool("list_endpoints", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.endpoints[0].status, "ok");
  });

  test("get_subnet_endpoints overlays live health onto its endpoints", async () => {
    const deps = makeDeps(
      {
        "/metagraph/endpoints/7.json": {
          generated_at: "2026-01-01T00:00:00Z",
          netuid: 7,
          endpoints: [
            {
              surface_id: "sn-7-example-api",
              kind: "subnet-api",
              status: "ok",
            },
          ],
        },
      },
      { "health:current": liveKv },
    );
    const res = await callTool("get_subnet_endpoints", { netuid: 7 }, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.endpoints[0].status, "failed");
  });

  test("list_rpc_endpoints overlays live RPC pool health onto matching endpoint ids", async () => {
    const deps = makeDeps(
      {
        "/metagraph/rpc-endpoints.json": {
          generated_at: "2026-01-01T00:00:00Z",
          endpoints: [
            {
              id: "fullnode",
              url: "wss://rpc.example",
              network: "finney",
              status: "ok",
            },
          ],
        },
      },
      {
        [KV_HEALTH_RPC_POOL]: {
          last_run_at: FRESH_RUN,
          endpoints: [
            {
              id: "fullnode",
              status: "degraded",
              classification: "slow",
              latency_ms: 900,
            },
          ],
        },
      },
    );
    const res = await callTool("list_rpc_endpoints", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.endpoints[0].latency_ms, 900);
    assert.equal(out.endpoints[0].health_source, "probe-derived");
  });

  test("list_rpc_endpoints falls back to the static artifact when no pool KV is present", async () => {
    const deps = makeDeps({
      "/metagraph/rpc-endpoints.json": {
        generated_at: "2026-01-01T00:00:00Z",
        endpoints: [
          {
            id: "fullnode",
            url: "wss://rpc.example",
            network: "finney",
            status: "ok",
          },
        ],
      },
    });
    const res = await callTool("list_rpc_endpoints", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.endpoints[0].status, "ok");
  });
});

// All twelve of these tools previously called their builder with []
// unconditionally -- #4909's D1 retirement left no store path to route to
// (neurons/neuron_daily are dropped), so they always served zeroed/empty
// data in production while their REST siblings (entities.ts's
// handleSubnetConcentration et al.) served real Postgres data via
// tryDataApiTier(env, request, "METAGRAPH_NEURONS_SOURCE"). This block
// confirms the same wiring now reaches DATA_API at REST's exact path +
// query params, and degrades safely to the schema-stable empty shape (never
// isError) on any Postgres failure -- same contract as the pre-existing
// get_subnet_identity_history/list_extrinsics Postgres-cutover blocks above.
describe("MCP chain-*/subnet-* analytics tools — Postgres tier wiring", () => {
  const CASES = [
    {
      tool: "get_subnet_concentration",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/concentration",
    },
    {
      tool: "get_subnet_performance",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/performance",
    },
    {
      tool: "get_subnet_idle_stake",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/idle-stake",
    },
    {
      tool: "get_chain_idle_stake",
      args: {},
      path: "/api/v1/chain/idle-stake",
    },
    {
      tool: "get_chain_concentration",
      args: {},
      path: "/api/v1/chain/concentration",
    },
    {
      // #9717: the arguments must reach the tier as a query string -- a tool
      // that forwards a bare path silently serves the default ranking to every
      // caller, whatever they asked for.
      tool: "get_chain_concentration_subnets",
      args: { lens: "stake", sort: "gini", order: "asc", limit: 5 },
      path: "/api/v1/chain/concentration/subnets?lens=stake&sort=gini&order=asc&limit=5",
    },
    {
      tool: "get_chain_performance",
      args: {},
      path: "/api/v1/chain/performance",
    },
    {
      tool: "get_chain_yield",
      args: {},
      path: "/api/v1/chain/yield",
    },
    {
      tool: "get_subnet_yield",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/yield",
    },
    {
      tool: "get_subnet_concentration_history",
      args: { netuid: 7, window: "30d" },
      path: "/api/v1/subnets/7/concentration/history?window=30d",
    },
    {
      tool: "get_subnet_performance_history",
      args: { netuid: 7, window: "30d" },
      path: "/api/v1/subnets/7/performance/history?window=30d",
    },
    {
      tool: "get_subnet_yield_history",
      args: { netuid: 7, window: "30d" },
      path: "/api/v1/subnets/7/yield/history?window=30d",
    },
    {
      tool: "get_subnet_turnover",
      args: { netuid: 7, window: "30d" },
      path: "/api/v1/subnets/7/turnover?window=30d",
    },
    {
      tool: "get_subnet_turnover",
      args: { netuid: 7, window: "30d", changes: true },
      path: "/api/v1/subnets/7/turnover?window=30d&changes=true",
    },
    {
      tool: "get_chain_turnover",
      args: { window: "30d" },
      path: "/api/v1/chain/turnover?window=30d&limit=20",
    },
    {
      tool: "get_subnet_movers",
      args: {},
      path: "/api/v1/subnets/movers?window=30d&sort=stake&limit=20",
    },
    {
      tool: "get_subnet_metagraph",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/metagraph",
    },
    {
      tool: "get_subnet_metagraph",
      args: { netuid: 7, validator_permit: true },
      path: "/api/v1/subnets/7/metagraph?validator_permit=true",
    },
    {
      tool: "list_subnet_validators",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/validators",
    },
    {
      tool: "list_global_validators",
      args: {},
      path: "/api/v1/validators?sort=subnet_count&limit=20",
    },
    {
      tool: "get_validator_detail",
      args: { hotkey: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5" },
      path: "/api/v1/validators/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    },
    {
      tool: "get_neuron",
      args: { netuid: 7, uid: 3 },
      path: "/api/v1/subnets/7/neurons/3",
    },
    {
      tool: "list_accounts",
      args: {},
      path: "/api/v1/accounts?sort=total_stake&limit=20",
    },
    {
      tool: "get_validator_history",
      args: {
        hotkey: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        window: "30d",
      },
      path: "/api/v1/validators/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/history?window=30d",
    },
    {
      tool: "get_neuron_history",
      args: { netuid: 7, uid: 3, window: "30d" },
      path: "/api/v1/subnets/7/neurons/3/history?window=30d",
    },
    {
      tool: "get_subnet_history",
      args: { netuid: 7, window: "30d" },
      path: "/api/v1/subnets/7/history?window=30d",
    },
    {
      tool: "get_account_subnets",
      args: { ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5" },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/subnets",
    },
    {
      tool: "get_account_portfolio",
      args: { ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5" },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/portfolio",
    },
    // get_account_positions is NOT here (#10808). Every other entry names a path
    // matchNeuronsStoreRoute actually implements; /positions was the one that did
    // not, so this loop asserted a forward that answered 503 every time in
    // production. Its replacement asserts the absence of the request --
    // "get_account_positions never asks DATA_API, on either tool" above.
    {
      tool: "get_account_position_history",
      args: {
        ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        netuid: 7,
        window: "30d",
      },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/subnets/7/history?window=30d",
    },
  ];

  for (const { tool, args, path } of CASES) {
    const label = path.includes("changes=true")
      ? `${tool} (changes=true)`
      : path.includes("validator_permit=true")
        ? `${tool} (validator_permit=true)`
        : tool;

    test(`${label}: uses bound DATA_API at the REST-equivalent path`, async () => {
      let captured;
      const env = {
        DATA_API: {
          fetch: async (req: Request) => {
            const reqUrl = new URL(req.url);
            captured = reqUrl.pathname + reqUrl.search;
            return Response.json({
              schema_version: 1,
              marker: "from-postgres",
              ...(tool === "list_global_validators" ? { validators: [] } : {}),
              ...(tool === "list_accounts" ? { accounts: [] } : {}),
              ...(tool === "get_validator_history" ? { points: [] } : {}),
              ...(tool === "get_account_portfolio" ? { positions: [] } : {}),
            });
          },
        },
      };
      const res = await callTool(tool, args, { env });
      assert.equal(res.body.result.isError, false, label);
      assert.equal(
        res.body.result.structuredContent.marker,
        "from-postgres",
        label,
      );
      assert.equal(captured, path, label);
    });

    test(`${label}: falls back to the schema-stable empty shape on binding failure`, async () => {
      const env = {
        DATA_API: {
          fetch: async () => {
            throw new Error("boom");
          },
        },
      };
      const res = await callTool(tool, args, { env });
      assert.equal(res.body.result.isError, false, label);
      assert.equal(res.body.result.structuredContent.marker, undefined, label);
    });
  }

  test("uses the schema-stable fallback when DATA_API is absent", async () => {
    for (const { tool, args } of CASES) {
      const res = await callTool(tool, args);
      assert.equal(res.body.result.isError, false, tool);
      assert.ok(res.body.result.structuredContent, tool);
    }
  });
});

// get_rpc_usage is gated on METAGRAPH_RPC_USAGE_SOURCE, not
// METAGRAPH_NEURONS_SOURCE, so it doesn't fit the shared CASES loop above
// (which hardcodes the neurons-tier flag) -- same two-test-per-tool
// contract, just with the correct flag name and its own CASES array.
// REWRITTEN (#10190): was "MCP get_rpc_usage — Postgres tier wiring".
// src/rpc-usage-answer.ts no longer has a Postgres arm, so the forwarded path and
// `marker: "from-postgres"` these cases asserted came only from their own DATA_API
// stub -- METAGRAPH_RPC_USAGE_SOURCE reads "retired" in every deployed config.
// What survives is the tool's own contract: the window argument is honoured and
// the card is schema-stable when no tier answers.
describe("MCP get_rpc_usage — window handling and the cold shape", () => {
  for (const window of [undefined, "30d"] as const) {
    const label = window ? `get_rpc_usage (window=${window})` : "get_rpc_usage";

    test(`${label}: honours the window and returns a schema-stable card`, async () => {
      const res = await callTool("get_rpc_usage", window ? { window } : {}, {
        env: {},
      });
      assert.equal(res.body.result.isError, false, label);
      const card = res.body.result.structuredContent;
      assert.equal(card.schema_version, 1, label);
      assert.equal(card.window, window ?? "7d", label);
      assert.equal(card.summary.total_requests, 0, label);
      assert.deepEqual(card.endpoints, [], label);
      assert.deepEqual(card.networks, [], label);
    });
  }
});

// get_subnet_trajectory / get_economics_trends are gated on
// METAGRAPH_SUBNET_SNAPSHOTS_SOURCE, not METAGRAPH_NEURONS_SOURCE, so they
// don't fit the shared CASES loop above (which hardcodes the neurons-tier
// flag) -- same two-test-per-tool contract, just with the correct flag name
// and its own CASES array.
// REWRITTEN (#10190): was "MCP subnet-snapshots-tier analytics tools — Postgres
// tier wiring". METAGRAPH_SUBNET_SNAPSHOTS_SOURCE is retired everywhere and absent
// from FORWARDABLE_TIER_FLAGS, so the forwarded path and `marker: "from-postgres"`
// these cases asserted came only from their own DATA_API stub.
//
// Unlike the identity tools, these two have a LIVE source -- `subnet_snapshots` is
// a Neon table -- so what they owe is the tools' own contract: the window argument
// is honoured, and the card is schema-stable when the store is empty.
describe("MCP subnet-snapshots-tier analytics tools", () => {
  const CASES = [
    {
      tool: "get_subnet_trajectory",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/trajectory",
    },
    {
      tool: "get_economics_trends",
      args: {},
      path: "/api/v1/economics/trends?window=30d",
    },
    {
      tool: "get_economics_trends",
      args: { window: "7d" },
      path: "/api/v1/economics/trends?window=7d",
    },
  ];

  for (const { tool, args, path } of CASES) {
    const label = path.includes("window=7d") ? `${tool} (window=7d)` : tool;

    test(`${label}: honours its arguments and returns a schema-stable card`, async () => {
      const res = await callTool(tool, args, { env: {} });
      assert.equal(res.body.result.isError, false, label);
      const card = res.body.result.structuredContent;
      assert.equal(card.schema_version, 1, label);
      // The window/netuid the args asked for, echoed back rather than reset --
      // `path` is kept as the REST equivalent this tool must stay aligned with.
      if (tool === "get_subnet_trajectory") {
        assert.equal(card.netuid, 7, label);
      } else {
        assert.equal(card.window, path.includes("7d") ? "7d" : "30d", label);
      }
      // No store bound here, so the card is the schema-stable empty one.
      assert.equal(card.marker, undefined, label);
    });
  }

  test("flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({ schema_version: 1, marker: "should-not-be-used" }),
      },
    };
    for (const { tool, args } of CASES) {
      const res = await callTool(tool, args, { env });
      assert.equal(
        res.body.result.structuredContent.marker,
        undefined,
        `${tool} should not reach DATA_API without the flag`,
      );
    }
  });
});

// get_network_activity / get_chain_calls / get_chain_signers / get_chain_fees
// are gated on METAGRAPH_EXTRINSICS_SOURCE, not METAGRAPH_NEURONS_SOURCE, so
// they don't fit the shared CASES loop above (which hardcodes the
// neurons-tier flag) -- same two-test-per-tool contract, just with the
// correct flag name and its own CASES array.
describe("MCP extrinsics-tier chain analytics tools — Postgres tier wiring", () => {
  const CASES = [
    {
      tool: "get_network_activity",
      args: {},
      path: "/api/v1/chain/activity?window=7d",
    },
    {
      tool: "get_network_activity",
      args: { window: "30d" },
      path: "/api/v1/chain/activity?window=30d",
    },
    {
      tool: "get_chain_calls",
      args: {},
      path: "/api/v1/chain/calls?window=7d&group_by=module&limit=50",
    },
    {
      tool: "get_chain_calls",
      args: {
        window: "30d",
        group_by: "module_function",
        limit: 10,
        call_module: "Balances",
      },
      path: "/api/v1/chain/calls?window=30d&group_by=module_function&limit=10&call_module=Balances",
    },
    {
      tool: "get_chain_signers",
      args: {},
      path: "/api/v1/chain/signers?window=7d&sort=tx_count&limit=50",
    },
    {
      tool: "get_chain_signers",
      args: {
        window: "30d",
        sort: "total_fee_tao",
        limit: 5,
        call_module: "Balances",
      },
      path: "/api/v1/chain/signers?window=30d&sort=total_fee_tao&limit=5&call_module=Balances",
    },
    {
      tool: "get_chain_fees",
      args: {},
      path: "/api/v1/chain/fees?window=7d&limit=25",
    },
    {
      tool: "get_chain_fees",
      args: { window: "30d", limit: 10, call_module: "Balances" },
      path: "/api/v1/chain/fees?window=30d&limit=10&call_module=Balances",
    },
  ];

  for (const { tool, args, path } of CASES) {
    const label = path.includes("call_module=")
      ? `${tool} (call_module)`
      : tool;

    test(`${label}: the retired tier flag is not consulted even when set`, async () => {
      // WAS "uses Postgres data at the REST-equivalent path", asserting the URL
      // tryDataApiTier sent. METAGRAPH_EXTRINSICS_SOURCE reads
      // "retired"/"d1" in wrangler.jsonc and is absent from
      // FORWARDABLE_TIER_FLAGS, so that request was never made -- the assertion
      // described a call production does not perform, over a payload it cannot
      // produce. `path` stays in CASES as the documentation of what the REST twin
      // serves; what is provable here is the retirement.
      const tier = forbiddenDataApi();
      const res = await callTool(tool, args, {
        env: { METAGRAPH_EXTRINSICS_SOURCE: "data-api", ...tier },
      });
      assert.equal(res.body.result.isError, false, label);
      assert.deepEqual(tier.paths, [], label);
      assert.equal(res.body.result.structuredContent.marker, undefined, label);
    });

    test(`${label}: flag=postgres falls back to the schema-stable empty shape on failure`, async () => {
      const env = {
        DATA_API: {
          fetch: async () => {
            throw new Error("boom");
          },
        },
      };
      const res = await callTool(tool, args, { env });
      assert.equal(res.body.result.isError, false, label);
      assert.equal(res.body.result.structuredContent.marker, undefined, label);
    });
  }

  test("flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({ schema_version: 1, marker: "should-not-be-used" }),
      },
    };
    for (const { tool, args } of CASES) {
      const res = await callTool(tool, args, { env });
      assert.equal(
        res.body.result.structuredContent.marker,
        undefined,
        `${tool} should not reach DATA_API without the flag`,
      );
    }
  });
});

// list_blocks / get_blocks_summary / get_block USED to be gated on
// METAGRAPH_BLOCKS_SOURCE. That flag is retired in every deployed config and
// absent from FORWARDABLE_TIER_FLAGS, so the tier read resolved to null on every
// call and the cold tier has been the answer all along (#10190).
//
// These pin the retirement rather than the wiring: flag set, DATA_API bound and
// answering, and nothing asks it. That is what stops the dead read from being
// reintroduced by a future edit that "restores parity" with the other families.
describe("MCP blocks-tier chain-explorer tools — no tier read (#10190)", () => {
  const CASES = [
    { tool: "list_blocks", args: {} },
    {
      tool: "list_blocks",
      args: {
        author: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        spec_version: 300,
        block_start: 100,
        block_end: 200,
        from: 1000,
        to: 2000,
        min_extrinsics: 1,
        min_events: 2,
        limit: 10,
        offset: 5,
        cursor: "abc123",
      },
      label: "list_blocks (filtered)",
    },
    { tool: "get_blocks_summary", args: {} },
    { tool: "get_block", args: { ref: "4200000" } },
  ];

  /** A DATA_API that records every path it is asked for. */
  function recordingDataApi() {
    const paths: string[] = [];
    return {
      paths,
      binding: {
        fetch: async (req: Request) => {
          paths.push(new URL(req.url).pathname);
          return Response.json({ schema_version: 1, marker: "from-postgres" });
        },
      },
    };
  }

  for (const { tool, args, label = tool } of CASES) {
    test(`${label}: the retired flag is not consulted even when set`, async () => {
      const tier = recordingDataApi();
      const res = await callTool(tool, args, {
        env: {
          DATA_API: tier.binding,
        },
      });
      assert.equal(res.body.result.isError, false, label);
      assert.deepEqual(tier.paths, [], label);
      assert.equal(res.body.result.structuredContent.marker, undefined, label);
    });

    test(`${label}: a cold store still yields the schema-stable empty shape`, async () => {
      const res = await callTool(tool, args, { env: {} });
      assert.equal(res.body.result.isError, false, label);
      assert.equal(res.body.result.structuredContent.marker, undefined, label);
    });
  }
});

describe("MCP get_subnet_hyperparams* tools — Postgres tier wiring", () => {
  test("get_subnet_hyperparams: uses bound DATA_API at the REST-equivalent path", async () => {
    let captured;
    const env = {
      DATA_API: {
        fetch: async (req: Request) => {
          const reqUrl = new URL(req.url);
          captured = reqUrl.pathname + reqUrl.search;
          return Response.json({ schema_version: 1, marker: "from-postgres" });
        },
      },
    };
    const res = await callTool(
      "get_subnet_hyperparams",
      { netuid: 7 },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, "from-postgres");
    assert.equal(captured, "/api/v1/subnets/7/hyperparameters");
  });

  test("get_subnet_hyperparams: falls back on binding failure", async () => {
    const env = {
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await callTool(
      "get_subnet_hyperparams",
      { netuid: 7 },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });

  test("get_subnet_hyperparams: returns an empty snapshot without DATA_API", async () => {
    const res = await callTool("get_subnet_hyperparams", { netuid: 7 });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.hyperparameters, null);
  });

  test("get_subnet_hyperparams_history: uses bound DATA_API at the REST-equivalent path", async () => {
    let captured;
    const env = {
      DATA_API: {
        fetch: async (req: Request) => {
          const reqUrl = new URL(req.url);
          captured = reqUrl.pathname + reqUrl.search;
          return Response.json({ schema_version: 1, marker: "from-postgres" });
        },
      },
    };
    const res = await callTool(
      "get_subnet_hyperparams_history",
      { netuid: 7 },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, "from-postgres");
    assert.equal(
      captured,
      "/api/v1/subnets/7/hyperparameters/history?limit=100&offset=0",
    );
  });

  test("get_subnet_hyperparams_history: forwards a supplied limit/offset", async () => {
    let captured;
    const env = {
      DATA_API: {
        fetch: async (req: Request) => {
          const reqUrl = new URL(req.url);
          captured = reqUrl.pathname + reqUrl.search;
          return Response.json({ schema_version: 1, marker: "from-postgres" });
        },
      },
    };
    await callTool(
      "get_subnet_hyperparams_history",
      { netuid: 7, limit: 25, offset: 50 },
      { env },
    );
    assert.equal(
      captured,
      "/api/v1/subnets/7/hyperparameters/history?limit=25&offset=50",
    );
  });

  test("get_subnet_hyperparams_history: forwards a supplied cursor", async () => {
    let captured;
    const env = {
      DATA_API: {
        fetch: async (req: Request) => {
          const reqUrl = new URL(req.url);
          captured = reqUrl.pathname + reqUrl.search;
          return Response.json({ schema_version: 1, marker: "from-postgres" });
        },
      },
    };
    await callTool(
      "get_subnet_hyperparams_history",
      { netuid: 7, cursor: "opaque-cursor-value" },
      { env },
    );
    assert.equal(
      captured,
      "/api/v1/subnets/7/hyperparameters/history?limit=100&offset=0&cursor=opaque-cursor-value",
    );
  });

  test("get_subnet_hyperparams_history: falls back on binding failure", async () => {
    const env = {
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await callTool(
      "get_subnet_hyperparams_history",
      { netuid: 7 },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });

  test("get_subnet_hyperparams_history: returns empty history without DATA_API", async () => {
    const res = await callTool("get_subnet_hyperparams_history", { netuid: 7 });
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(res.body.result.structuredContent.entries, []);
  });
});

// get_subnet_weights / get_subnet_weight_setters / get_subnet_serving /
// get_subnet_prometheus / get_subnet_stake_moves / get_validator_nominators
// are gated on METAGRAPH_ACCOUNT_EVENTS_SOURCE, not METAGRAPH_NEURONS_SOURCE,
// so they don't fit the shared CASES loop above (which hardcodes the
// neurons-tier flag) -- same two-test-per-tool contract, just with the
// correct flag name and its own CASES array.
describe("MCP account_events-tier subnet/validator activity tools — Postgres tier wiring", () => {
  const CASES = [
    {
      tool: "get_subnet_weights",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/weights?window=7d",
    },
    {
      tool: "get_subnet_weights",
      args: { netuid: 7, window: "30d" },
      path: "/api/v1/subnets/7/weights?window=30d",
    },
    {
      tool: "get_subnet_weight_setters",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/weights/setters?window=7d",
    },
    {
      tool: "get_subnet_serving",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/serving?window=7d",
    },
    {
      tool: "get_subnet_prometheus",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/prometheus?window=7d",
    },
    {
      tool: "get_subnet_stake_moves",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/stake-moves?window=7d",
    },
    // get_validator_nominators is deliberately NOT in this generic CASES
    // array: its DATA_API route wraps the response as { data, generatedAt }
    // (unlike every other tool here, which returns the flat shape directly),
    // so it needs its own .data-aware mock and already has a dedicated test
    // earlier in this file ("unwraps the DATA_API {data, generatedAt}
    // envelope onto the top level").
    {
      tool: "get_subnet_registrations",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/registrations?window=7d",
    },
    {
      tool: "get_subnet_stake_transfers",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/stake-transfers?window=7d",
    },
    {
      tool: "get_subnet_axon_removals",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/axon-removals?window=7d",
    },
    {
      tool: "get_subnet_deregistrations",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/deregistrations?window=7d",
    },
    {
      tool: "get_subnet_events",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/events?limit=100&offset=0",
    },
    {
      tool: "get_subnet_event_summary",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/event-summary?window=30d&limit=10",
    },
    {
      tool: "get_account",
      args: { ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5" },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    },
    {
      tool: "get_account_events",
      args: { ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5" },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/events?limit=100&offset=0",
    },
    {
      tool: "get_account_history",
      args: { ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5" },
      // `?limit=100&offset=0` since #10306 -- the tool's own published
      // defaults, forwarded rather than left for the route to re-derive. The
      // sibling `get_account_events` case above already carried them because
      // its handler passed them through by hand; this one did not, which is
      // the inconsistency the dispatcher-level fill removes.
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/history?limit=100&offset=0",
    },
    {
      tool: "get_account_history",
      args: {
        ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        netuid: 7,
        from: "2026-01-01",
        to: "2026-01-31",
        limit: 50,
        offset: 10,
        cursor: "abc",
      },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/history?netuid=7&from=2026-01-01&to=2026-01-31&limit=50&offset=10&cursor=abc",
    },
    {
      tool: "get_account_transfers",
      args: { ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5" },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/transfers?limit=100&offset=0",
    },
    {
      tool: "get_account_transfers",
      args: {
        ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        direction: "sent",
        block_start: 100,
        block_end: 200,
        limit: 5,
        offset: 10,
        cursor: "xyz",
      },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/transfers?direction=sent&block_start=100&block_end=200&limit=5&offset=10&cursor=xyz",
    },
    {
      tool: "get_account_counterparties",
      args: { ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5" },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/counterparties?limit=20",
    },
    {
      tool: "get_account_counterparties",
      args: {
        ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        limit: 10,
      },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/counterparties?limit=10",
    },
    {
      tool: "get_account_counterparties",
      args: {
        ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        counterparty: "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty",
      },
      // `&limit=20` is the tool's own published default, forwarded explicitly
      // since #10306 rather than left off for the route to re-derive. The route
      // resolves the same 20 through `pageLimit`, so the ANSWER is unchanged --
      // what changed is that the page size is now stated by the surface that
      // advertised it instead of being reapplied downstream.
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/counterparties?counterparty=5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty&limit=20",
    },
    {
      tool: "get_account_counterparties",
      args: {
        ss58: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        counterparty: "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty",
        limit: 5,
      },
      path: "/api/v1/accounts/5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5/counterparties?counterparty=5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty&limit=5",
    },
    {
      tool: "get_chain_transfers",
      args: {},
      path: "/api/v1/chain/transfers?window=7d&limit=25",
    },
    {
      tool: "get_chain_transfers",
      args: { window: "30d", limit: 10 },
      path: "/api/v1/chain/transfers?window=30d&limit=10",
    },
    {
      tool: "get_chain_transfer_pairs",
      args: {},
      path: "/api/v1/chain/transfer-pairs?window=7d&sort=volume&limit=25",
    },
    {
      tool: "get_chain_transfer_pairs",
      args: { window: "30d", sort: "count", limit: 10 },
      path: "/api/v1/chain/transfer-pairs?window=30d&sort=count&limit=10",
    },
    {
      tool: "get_chain_stake_flow",
      args: {},
      path: "/api/v1/chain/stake-flow?window=7d&limit=20",
    },
    {
      tool: "get_chain_weights",
      args: {},
      path: "/api/v1/chain/weights?window=7d&limit=20",
    },
    {
      tool: "get_chain_weight_setters",
      args: {},
      path: "/api/v1/chain/weights/setters?window=7d&limit=20",
    },
    {
      tool: "get_chain_serving",
      args: {},
      path: "/api/v1/chain/serving?window=7d&limit=20",
    },
    {
      tool: "get_chain_prometheus",
      args: {},
      path: "/api/v1/chain/prometheus?window=7d&limit=20",
    },
    {
      tool: "get_chain_prometheus",
      args: { window: "30d", limit: 10 },
      path: "/api/v1/chain/prometheus?window=30d&limit=10",
    },
    {
      tool: "get_chain_axon_removals",
      args: {},
      path: "/api/v1/chain/axon-removals?window=7d&limit=20",
    },
    {
      tool: "get_chain_axon_removals",
      args: { window: "30d", limit: 10 },
      path: "/api/v1/chain/axon-removals?window=30d&limit=10",
    },
    {
      tool: "get_chain_registrations",
      args: {},
      path: "/api/v1/chain/registrations?window=7d&limit=20",
    },
    {
      tool: "get_chain_registrations",
      args: { window: "30d", limit: 10 },
      path: "/api/v1/chain/registrations?window=30d&limit=10",
    },
    {
      tool: "get_chain_deregistrations",
      args: {},
      path: "/api/v1/chain/deregistrations?window=7d&limit=20",
    },
    {
      tool: "get_chain_deregistrations",
      args: { window: "30d", limit: 10 },
      path: "/api/v1/chain/deregistrations?window=30d&limit=10",
    },
    {
      tool: "get_chain_stake_moves",
      args: {},
      path: "/api/v1/chain/stake-moves?window=7d&limit=20",
    },
    {
      tool: "get_chain_stake_moves",
      args: { window: "30d", limit: 10 },
      path: "/api/v1/chain/stake-moves?window=30d&limit=10",
    },
    {
      tool: "get_chain_stake_transfers",
      args: {},
      path: "/api/v1/chain/stake-transfers?window=7d&limit=20",
    },
    {
      tool: "get_chain_stake_transfers",
      args: { window: "30d", limit: 10 },
      path: "/api/v1/chain/stake-transfers?window=30d&limit=10",
    },
  ];

  for (const { tool, args, path } of CASES) {
    const label = path.includes("coldkey=") ? `${tool} (coldkey)` : tool;

    test(`${label}: the retired tier flag is not consulted even when set`, async () => {
      // WAS "uses Postgres data at the REST-equivalent path", asserting the URL
      // tryDataApiTier sent. METAGRAPH_ACCOUNT_EVENTS_SOURCE reads
      // "retired"/"d1" in wrangler.jsonc and is absent from
      // FORWARDABLE_TIER_FLAGS, so that request was never made -- the assertion
      // described a call production does not perform, over a payload it cannot
      // produce. `path` stays in CASES as the documentation of what the REST twin
      // serves; what is provable here is the retirement.
      const tier = forbiddenDataApi();
      const res = await callTool(tool, args, {
        env: { METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api", ...tier },
      });
      assert.equal(res.body.result.isError, false, label);
      assert.deepEqual(tier.paths, [], label);
      assert.equal(res.body.result.structuredContent.marker, undefined, label);
    });

    test(`${label}: flag=postgres falls back to the schema-stable empty shape on failure`, async () => {
      const env = {
        METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
        DATA_API: {
          fetch: async () => {
            throw new Error("boom");
          },
        },
      };
      const res = await callTool(tool, args, { env });
      assert.equal(res.body.result.isError, false, label);
      assert.equal(res.body.result.structuredContent.marker, undefined, label);
    });
  }

  test("flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({ schema_version: 1, marker: "should-not-be-used" }),
      },
    };
    for (const { tool, args } of CASES) {
      const res = await callTool(tool, args, { env });
      assert.equal(
        res.body.result.structuredContent.marker,
        undefined,
        `${tool} should not reach DATA_API without the flag`,
      );
    }
  });
});

// get_subnet_stake_flow and get_subnet_volume are also gated on
// METAGRAPH_ACCOUNT_EVENTS_SOURCE, but unlike the flat-data-shaped tools in
// the CASES loop above (whose DATA_API response IS the builder payload),
// entities.ts's handleSubnetStakeFlow/handleSubnetAlphaVolume destructure
// `{ data, generatedAt }` from tryDataApiTier's result (mirroring
// workers/data-api.ts's `/subnets/:netuid/stake-flow` and `/volume` routes,
// which return `json({ data: buildX(...), generatedAt })`, not a flat
// buildX(...) body) -- so these two tools unwrap `.data` before falling back,
// and the DATA_API mock here must nest the marker under `data` to exercise
// that unwrap, not sit at the top level like the flat-shaped CASES tools.
describe("MCP get_subnet_stake_flow / get_subnet_volume — Postgres tier wiring", () => {
  test("get_subnet_stake_flow serves a long window covered by the market store", async () => {
    const { queries, ...core } = chainCoreStakeFlowEnv([]);
    const env = {
      ...core,
      MARKET_STORE: marketStoreDouble({
        coverage: async () => ({
          complete_from: "1",
          complete_through: "2",
          from_ms: 0,
          until_ms: Date.now() - 3_600_000,
        }),
        flow: async () => ({
          staked: "10000000000",
          unstaked: "4500000000",
          stake_events: 3,
          unstake_events: 2,
        }),
      }),
    };
    const res = await callTool(
      "get_subnet_stake_flow",
      { netuid: 7, window: "90d" },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(res.body.result.structuredContent, {
      schema_version: 1,
      netuid: 7,
      window: "90d",
      total_staked_tao: 10,
      total_unstaked_tao: 4.5,
      net_flow_tao: 5.5,
      stake_events: 3,
      unstake_events: 2,
    });
    assert.deepEqual(queries, []);
  });

  test("get_subnet_stake_flow reads one subnet's rows from the chain core", async () => {
    // WAS an assertion on "/api/v1/subnets/7/stake-flow?window=30d&direction=all"
    // and a `marker` echoed back from the mocked tier. The flag forwards nothing.
    //
    // What answers is the chain core's account index, grouped chain-wide once
    // and narrowed to this netuid in memory, so another subnet's events never
    // reach the card.
    const tier = forbiddenDataApi();
    const { queries, ...core } = chainCoreStakeFlowEnv([
      {
        netuid: 7,
        event_kind: "StakeAdded",
        total_tao: 40,
        event_count: "4",
        last_observed: "1750000000000",
      },
      {
        netuid: 8,
        event_kind: "StakeAdded",
        total_tao: 99,
        event_count: "9",
        last_observed: "1750000000000",
      },
    ]);
    const res = await callTool(
      "get_subnet_stake_flow",
      { netuid: 7 },
      { env: { ...tier, ...core } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(tier.paths, [], "the retired tier was consulted");
    assert.equal(out.netuid, 7);
    assert.equal(out.window, "30d", "the tool's own default window");
    assert.equal(out.total_staked_tao, 40);
    assert.equal(out.stake_events, 4);
    // One chain-wide statement every subnet's read shares.
    assert.doesNotMatch(queries.at(-1)!.text, /e\.netuid = \?/);
  });

  test("get_subnet_stake_flow: flag=postgres falls back to the schema-stable empty shape on failure", async () => {
    const env = {
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await callTool("get_subnet_stake_flow", { netuid: 7 }, { env });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });

  test("get_subnet_stake_flow: flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({
            data: { schema_version: 1, marker: "should-not-be-used" },
            generatedAt: "2026-07-01T00:00:00.000Z",
          }),
      },
    };
    const res = await callTool("get_subnet_stake_flow", { netuid: 7 }, { env });
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });

  test("get_subnet_volume reads its row out of the chain alpha-volume projection", async () => {
    // Same shape as its stake-flow sibling: no per-subnet lane, one row filtered
    // out of the network-wide 24h projection. The economics artifact still rides
    // alongside for vol_mcap_ratio's denominator.
    const tier = forbiddenDataApi();
    const archive = archiveEnv((key: string) =>
      key === "metagraph/projections/chain-alpha-volume.json"
        ? {
            schema_version: 1,
            windows: {
              "24h": {
                rows: [
                  {
                    netuid: 7,
                    event_kind: "StakeAdded",
                    alpha_volume: 100,
                    tao_volume: 100,
                    event_count: 5,
                  },
                  {
                    netuid: 8,
                    event_kind: "StakeAdded",
                    alpha_volume: 9000,
                    tao_volume: 9000,
                    event_count: 900,
                  },
                ],
                observed_at: 1_750_000_000_000,
              },
            },
          }
        : null,
    );
    const deps = makeDeps({
      "/metagraph/economics.json": { subnets: [{ netuid: 7 }] },
    });
    const res = await callTool(
      "get_subnet_volume",
      { netuid: 7 },
      { env: { ...tier, ...(archive as unknown as Row) }, deps },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(tier.paths, [], "the retired tier was consulted");
    assert.equal(out.netuid, 7);
    assert.equal(out.buy_volume_tao, 100, "netuid 8's 9000 must not leak in");
  });

  test("get_subnet_volume: flag=postgres falls back to the schema-stable empty shape on failure", async () => {
    const env = {
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const deps = makeDeps({
      "/metagraph/economics.json": { subnets: [{ netuid: 7 }] },
    });
    const res = await callTool(
      "get_subnet_volume",
      { netuid: 7 },
      { env, deps },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });

  test("get_subnet_volume: flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({
            data: { schema_version: 1, marker: "should-not-be-used" },
            generatedAt: "2026-07-01T00:00:00.000Z",
          }),
      },
    };
    const deps = makeDeps({
      "/metagraph/economics.json": { subnets: [{ netuid: 7 }] },
    });
    const res = await callTool(
      "get_subnet_volume",
      { netuid: 7 },
      { env, deps },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });
});

// get_subnet_ohlc is also gated on METAGRAPH_ACCOUNT_EVENTS_SOURCE and, like
// get_subnet_stake_flow/get_subnet_volume above, entities.ts's
// handleSubnetOhlc destructures `{ data, generatedAt }` from
// tryDataApiTier's result -- so the DATA_API mock here nests the marker
// under `data` to exercise that unwrap.
describe("MCP get_subnet_ohlc — Postgres tier wiring", () => {
  test("the candle series is assembled from the lakehouse trade buckets", async () => {
    // WAS an assertion on "/api/v1/subnets/7/ohlc?interval=1d&days=30&limit=168"
    // -- including a careful note about forwarding `limit` so the two surfaces
    // agreed on the page. The flag forwards nothing, so none of that happened.
    //
    // The page bound still matters, and it is now the reader's own: the engine
    // caps at MAX_CANDLES newest-first and the assembler re-sorts ascending, so
    // what a caller's `days` controls is the WHERE cutoff, not a page size the
    // tier had to be told about.
    const tier = forbiddenDataApi();
    const lake = lakehouse([
      {
        bucket_start: 1_750_000_000_000,
        open_price: 1,
        close_price: 2,
        high_price: 3,
        low_price: 0.5,
        volume_alpha: 10,
        volume_tao: 20,
        event_count: 4,
        last_observed: 1_750_050_000_000,
      },
    ]);
    try {
      const res = await callTool(
        "get_subnet_ohlc",
        { netuid: 7, interval: "1d", days: 30 },
        { env: { ...LAKEHOUSE_ENV, ...tier } },
      );
      const out = res.body.result.structuredContent;
      assert.equal(res.body.result.isError, false);
      assert.deepEqual(tier.paths, [], "the retired tier was consulted");
      assert.equal(out.netuid, 7);
      assert.equal(out.interval, "1d");
      assert.equal(out.candles.length, 1);
      assert.equal(out.candles[0].open, 1);
      assert.equal(out.candles[0].close, 2);
      assert.match(lake.queries[0], /netuid = 7/);
      assert.match(lake.queries[0], /ORDER BY bucket_start DESC LIMIT/);
    } finally {
      lake.restore();
    }
  });

  test("flag=postgres falls back to the schema-stable empty shape on failure", async () => {
    const env = {
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await callTool("get_subnet_ohlc", { netuid: 7 }, { env });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
    assert.deepEqual(res.body.result.structuredContent.candles, []);
  });

  test("flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({
            data: { schema_version: 1, marker: "should-not-be-used" },
            generatedAt: "2026-07-01T00:00:00.000Z",
          }),
      },
    };
    const res = await callTool("get_subnet_ohlc", { netuid: 7 }, { env });
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });
});

// get_account_stake_flow / get_account_stake_moves / get_account_registrations /
// get_account_weight_setters are also gated on METAGRAPH_ACCOUNT_EVENTS_SOURCE,
// and like get_subnet_stake_flow/get_subnet_volume above (not like the
// flat-shaped CASES tools), entities.ts's handleAccountStakeFlow et al.
// destructure `{ data, generatedAt }` from tryDataApiTier's result, so these
// four tools unwrap `.data` before falling back -- the DATA_API mock here
// nests the marker under `data` to exercise that unwrap.
describe("MCP account activity feeds — what answers now that the tier is gone", () => {
  // WAS eight near-identical trios asserting the URL tryDataApiTier sent and a
  // `marker` field read back off the mocked tier. METAGRAPH_ACCOUNT_EVENTS_SOURCE
  // reads "retired" in wrangler.jsonc and is absent from
  // FORWARDABLE_TIER_FLAGS, so none of those requests was ever made and the
  // marker could never appear -- 24 tests over one dead code path.
  //
  // Seven of these eight tools DO have a reader: the lakehouse `account_events`
  // rollups in src/account-feeds-cold-tier.ts, one GROUP BY netuid per feed.
  // Each case below drives that reader with the columns its own SQL selects, so
  // the fixture is wrong in exactly the way production would be wrong.
  const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  /** One netuid's rollup row, under the count alias the feed's SQL uses. */
  const rollupRow = (countField: string) => [
    {
      netuid: 7,
      [countField]: 3,
      first_observed: 1_750_000_000_000,
      last_observed: 1_750_090_000_000,
    },
  ];

  const CASES: Array<{
    tool: string;
    /** Rows for the feed's own query, keyed off the SQL it emits. */
    rows: (sql: string) => Row[];
    /** The total the builder derives, and what it should come to. */
    total: string;
    expected: number;
    /** Feeds whose predicate needs the hotkey's slots from the native neuron
     * view as well as the lakehouse. */
    slots?: Row[];
  }> = [
    {
      tool: "get_account_stake_flow",
      // Grouped by (netuid, event_kind) with a SUM, not a bare COUNT.
      rows: () => [
        {
          netuid: 7,
          event_kind: "StakeAdded",
          total_tao: 12.5,
          event_count: 2,
          last_observed: 1_750_090_000_000,
        },
      ],
      total: "total_staked_tao",
      expected: 12.5,
    },
    {
      tool: "get_account_stake_moves",
      rows: () => rollupRow("movements"),
      total: "total_movements",
      expected: 3,
    },
    {
      tool: "get_account_registrations",
      rows: () => rollupRow("registrations"),
      total: "total_registrations",
      expected: 3,
    },
    {
      tool: "get_account_weight_setters",
      // TWO STORES, not one. The weight-sets rollup is on the lakehouse, but the
      // predicate it runs needs this account's (netuid, uid) slots first, and
      // those come from the native neuron view -- WeightsSet carries no hotkey
      // at all, so the slots are the only way to attribute a set. An unbound
      // view DECLINES the whole read, which is why this case has to bind both.
      rows: (sql: string) =>
        sql.includes("weight_sets") ? rollupRow("weight_sets") : [],
      total: "total_weight_sets",
      expected: 3,
      slots: [{ netuid: 7, uid: 4 }],
    },
    {
      tool: "get_account_serving",
      rows: () => rollupRow("announcements"),
      total: "total_announcements",
      expected: 3,
    },
    {
      tool: "get_account_prometheus",
      rows: () => rollupRow("announcements"),
      total: "total_announcements",
      expected: 3,
    },
  ];

  for (const { tool, rows, total, expected, slots } of CASES) {
    test(`${tool}: the lakehouse rollup is what reaches the payload`, async () => {
      const tier = forbiddenDataApi();
      const lake = lakehouse(rows);
      try {
        const res = await callTool(
          tool,
          { ss58: SS58 },
          {
            env: {
              ...LAKEHOUSE_ENV,
              ...tier,
              ...(slots
                ? { NEURON_VIEW_STORE: { rows: async () => slots } }
                : {}),
            },
          },
        );
        const out = res.body.result.structuredContent;
        assert.equal(res.body.result.isError, false, tool);
        assert.deepEqual(tier.paths, [], `${tool} consulted the retired tier`);
        assert.equal(out.address, SS58);
        assert.equal(out[total], expected, `${tool}: ${total}`);
        assert.equal(out.subnet_count, 1, tool);
        assert.equal(out.subnets[0].netuid, 7, tool);
        assert.ok(
          lake.queries.some((sql) => sql.includes("chain.account_events")),
          `${tool} never queried account_events`,
        );
      } finally {
        lake.restore();
      }
    });

    test(`${tool}: an unusable address declines before any scan`, async () => {
      // The decline is what keeps an invalid address from becoming an
      // unfiltered scan of every account. Asserting no query ran is the only
      // way to tell that apart from a scan that happened to match nothing.
      const lake = lakehouse(() => rollupRow("movements"));
      try {
        const res = await callTool(
          tool,
          { ss58: "not-an-address" },
          { env: { ...LAKEHOUSE_ENV } },
        );
        assert.equal(res.body.result.isError, true, tool);
        assert.deepEqual(lake.queries, [], `${tool} scanned anyway`);
      } finally {
        lake.restore();
      }
    });

    test(`${tool}: a lakehouse miss is the schema-stable empty, never an error`, async () => {
      const lake = lakehouse(() => {
        throw new Error("boom");
      });
      try {
        const res = await callTool(tool, { ss58: SS58 }, { env: {} });
        const out = res.body.result.structuredContent;
        assert.equal(res.body.result.isError, false, tool);
        assert.equal(out.address, SS58, tool);
        assert.equal(out[total], 0, `${tool} must publish a zero, not a throw`);
        assert.deepEqual(out.subnets, [], tool);
      } finally {
        lake.restore();
      }
    });
  }

  test("get_account_deregistrations reads the by-hotkey projection", async () => {
    // The one feed in this group NOT on the lakehouse: evictions are derived
    // from metagraph diffs by the #9146 lane, keyed by hotkey, and stored as
    // tuples rather than objects.
    const tier = forbiddenDataApi();
    const archive = archiveEnv((key: string) =>
      key.includes("by-hotkey")
        ? {
            schema_version: 1,
            hotkeys: { [SS58]: [[7, 3, 1_750_000_000_000, 900, 120]] },
          }
        : null,
    );
    const res = await callTool(
      "get_account_deregistrations",
      { ss58: SS58 },
      { env: { ...tier, ...(archive as unknown as Row) } },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(tier.paths, [], "the retired tier was consulted");
    assert.equal(out.address, SS58);
    assert.ok(
      archive.keys.some((key) => key.includes("by-hotkey")),
      "the by-hotkey projection was never read",
    );
  });

  test("get_account_axon_removals has no rung to read", async () => {
    // AxonInfoRemoved has zero rows in both chain.account_events and
    // chain.chain_events (surveyed for #9146, recorded in
    // src/chain-event-rollup-cold-tier.ts), so there is no reader to drive here
    // and nothing to mock -- the same absence its chain-wide sibling publishes.
    const tier = forbiddenDataApi();
    const res = await callTool(
      "get_account_axon_removals",
      { ss58: SS58 },
      {
        env: {
          METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
          ...LAKEHOUSE_ENV,
          ...tier,
        },
      },
    );
    const out = res.body.result.structuredContent;
    assert.equal(res.body.result.isError, false);
    assert.deepEqual(tier.paths, []);
    assert.equal(out.address, SS58);
    assert.equal(out.total_removals ?? 0, 0);
  });
});
describe("MCP get_block_events — Postgres tier wiring", () => {
  // "get_block_events: flag=postgres uses Postgres data (unwrapped from {data}) at the REST-equivalent path"
  // was here: it asserted the URL tryDataApiTier built and read a marker
  // back off the mocked tier. That flag forwards nothing (#10190), so the
  // request was never made -- covered by "get_block_events serves one block's events in read order", through the transport that answers.

  test("get_block_events: a 0x hash ref costs a block lookup, and the page is sliced", async () => {
    // WAS an assertion on `/api/v1/blocks/{hash}/events?limit=25&offset=50` --
    // the URL tryDataApiTier built. The flag forwards nothing, and the two
    // claims inside that URL now land in different places:
    //
    //   * the HASH is not a predicate on account_events at all. R2 SQL cannot
    //     join, so the reader resolves it to a height off chain.blocks FIRST
    //     and only then reads the events: two queries, and an unresolvable
    //     hash must decline rather than scan every block.
    //   * the OFFSET is emulated. R2 SQL has no OFFSET, so the reader
    //     over-fetches and slices -- which is why offsetting past the rows
    //     empties the page instead of paging into it.
    const hash = `0x${"ab".repeat(32)}`;
    const EVENT = {
      block_number: 4200000,
      event_index: 0,
      extrinsic_index: 3,
      event_kind: "WeightsSet",
      hotkey: null,
      coldkey: null,
      netuid: 7,
      uid: 3,
      amount_tao: null,
      alpha_amount: null,
      observed_at: 1_750_009_000_000,
    };
    const tier = forbiddenDataApi();
    const lake = lakehouse((sql: string) =>
      sql.includes("FROM chain.blocks") ? [{ block_number: 4200000 }] : [EVENT],
    );
    try {
      const res = await callTool(
        "get_block_events",
        { ref: hash, limit: 25 },
        { env: { ...LAKEHOUSE_ENV, ...tier } },
      );
      const out = res.body.result.structuredContent;
      assert.deepEqual(tier.paths, [], "the retired tier was consulted");
      assert.equal(out.block_number, 4200000, "the hash resolved to a height");
      assert.equal(out.events.length, 1);
      assert.match(
        lake.queries[0],
        /FROM chain\.blocks WHERE block_hash = '0xabab/,
      );
      assert.match(lake.queries[1], /block_number = 4200000/);
    } finally {
      lake.restore();
    }

    // The same ref with an offset past the block's only event: an emulated
    // OFFSET slices what it fetched, so this is empty rather than a second page.
    const deep = lakehouse((sql: string) =>
      sql.includes("FROM chain.blocks") ? [{ block_number: 4200000 }] : [EVENT],
    );
    try {
      const res = await callTool(
        "get_block_events",
        { ref: hash, limit: 25, offset: 50 },
        { env: { ...LAKEHOUSE_ENV } },
      );
      assert.deepEqual(res.body.result.structuredContent.events, []);
    } finally {
      deep.restore();
    }
  });

  test("get_block_events: flag=postgres falls back to the schema-stable empty shape on failure", async () => {
    const env = {
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await callTool("get_block_events", { ref: "4200000" }, { env });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });

  test("get_block_events: flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({
            data: { schema_version: 1, marker: "should-not-be-used" },
          }),
      },
    };
    const res = await callTool("get_block_events", { ref: "4200000" }, { env });
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });
});

// get_account_extrinsics and list_block_extrinsics are both gated on
// METAGRAPH_EXTRINSICS_SOURCE, not METAGRAPH_NEURONS_SOURCE (the shared CASES
// loop above) or METAGRAPH_ACCOUNT_EVENTS_SOURCE (the account_events-tier CASES
// loop), so neither fits either shared array. get_account_extrinsics mirrors
// REST's handleAccountExtrinsics, which uses tryDataApiTier's result directly
// (a flat buildAccountExtrinsics(...) body, same shape as get_account_events);
// list_block_extrinsics mirrors handleBlockExtrinsics, which destructures
// `{ data }` from tryDataApiTier's result (workers/data-api.ts's
// /blocks/:ref/extrinsics route returns `json({ data: buildBlockExtrinsics(...) })`),
// same shape as the get_block_events tool above.
describe("MCP get_account_extrinsics — Postgres tier wiring", () => {
  const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  // "get_account_extrinsics: flag=postgres uses Postgres data at the REST-equivalent path"
  // was here: it asserted the URL tryDataApiTier built and read a marker
  // back off the mocked tier. That flag forwards nothing (#10190), so the
  // request was never made -- covered by "get_account_extrinsics filters by signer from the lakehouse", through the transport that answers.

  test("get_account_extrinsics: every range filter becomes a predicate, and an unusable cursor declines", async () => {
    // WAS an assertion on the query string tryDataApiTier built. Same filters,
    // asserted where they now take effect -- and one thing the URL form could
    // not show: a cursor the codec cannot decode must DECLINE rather than page
    // from the top, because a caller holding a stale token would otherwise be
    // silently handed page one as if it were page five.
    const ROW = {
      block_number: 150,
      extrinsic_index: 1,
      extrinsic_hash: `0x${"c".repeat(64)}`,
      signer: SS58,
      call_module: "SubtensorModule",
      call_function: "add_stake",
      success: true,
      fee_tao: 0.0005,
      tip_tao: null,
      call_args: null,
      observed_at: 1_750_009_000_000,
    };
    const tier = forbiddenDataApi();
    const lake = nativeDetailReaders({ extrinsics: [ROW] });
    try {
      const res = await callTool(
        "get_account_extrinsics",
        { ss58: SS58, block_start: 100, block_end: 200, limit: 5 },
        { env: { ...LAKEHOUSE_ENV, ...tier } },
      );
      assert.deepEqual(tier.paths, []);
      assert.equal(res.body.result.structuredContent.extrinsics.length, 1);
      const [, selector] = lake.extrinsicFeed.mock.calls[0]!;
      assert.equal(selector.signer, SS58);
      assert.equal(selector.blockStart, 100);
      assert.equal(selector.blockEnd, 200);
      assert.equal(selector.limit, 5);
    } finally {
      lake.restore();
    }

    // A cursor is a 3-part tuple seek on the feed's own order key, and it
    // REPLACES the offset -- the token already narrows past prior pages, so
    // applying both would skip a page's worth of rows twice.
    const paged = nativeDetailReaders({ extrinsics: [ROW] });
    try {
      await callTool(
        "get_account_extrinsics",
        {
          ss58: SS58,
          limit: 5,
          offset: 10,
          cursor: "1750009000000.4200000.3",
        },
        { env: { ...LAKEHOUSE_ENV } },
      );
      assert.deepEqual(
        paged.extrinsicFeed.mock.calls[0]![1].cursor,
        [1750009000000, 4200000, 3],
      );
      assert.equal(paged.extrinsicFeed.mock.calls[0]![1].limit, 5);
    } finally {
      paged.restore();
    }

    // A MALFORMED token decodes to null and is treated as no cursor, which
    // serves page one. Deliberate, and asserted rather than left implicit: it is
    // data-api's own documented cursor semantics, shared by every paged route
    // here, so the reader that replaced the tier had to keep it or the same
    // token would mean two different things on two surfaces.
    const bad = nativeDetailReaders({ extrinsics: [ROW] });
    try {
      const res = await callTool(
        "get_account_extrinsics",
        { ss58: SS58, limit: 5, cursor: "abc" },
        { env: { ...LAKEHOUSE_ENV } },
      );
      assert.equal(res.body.result.structuredContent.extrinsics.length, 1);
      assert.equal(bad.extrinsicFeed.mock.calls[0]![1].cursor, null);
    } finally {
      bad.restore();
    }
  });

  test("get_account_extrinsics: flag=postgres falls back to the schema-stable empty shape on failure", async () => {
    const env = {
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await callTool(
      "get_account_extrinsics",
      { ss58: SS58 },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });

  test("get_account_extrinsics: flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({ schema_version: 1, marker: "should-not-be-used" }),
      },
    };
    const res = await callTool(
      "get_account_extrinsics",
      { ss58: SS58 },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });
});

describe("MCP list_block_extrinsics — Postgres tier wiring", () => {
  // "list_block_extrinsics: flag=postgres uses Postgres data (unwrapped from {data}) at the REST-equivalent path"
  // was here: it asserted the URL tryDataApiTier built and read a marker
  // back off the mocked tier. That flag forwards nothing (#10190), so the
  // request was never made -- covered by "list_block_extrinsics serves one block's extrinsics", through the transport that answers.

  test("list_block_extrinsics: a 0x hash ref costs a block lookup, and the page is sliced", async () => {
    // Same two claims as its events twin, on the extrinsics table: the hash is
    // resolved to a height off chain.blocks first, and the offset is emulated by
    // over-fetch-and-slice because R2 SQL has no OFFSET.
    const hash = `0x${"ab".repeat(32)}`;
    const ROW = {
      block_number: 4200000,
      extrinsic_index: 3,
      extrinsic_hash: `0x${"c".repeat(64)}`,
      signer: null,
      call_module: "Timestamp",
      call_function: "set",
      success: true,
      fee_tao: null,
      tip_tao: null,
      call_args: null,
      observed_at: 1_750_009_000_000,
    };
    const tier = forbiddenDataApi();
    const lake = nativeDetailReaders({
      blocks: [{ block_number: 4200000, block_hash: hash }],
      extrinsics: [ROW],
    });
    try {
      const res = await callTool(
        "list_block_extrinsics",
        { ref: hash, limit: 25 },
        { env: { ...LAKEHOUSE_ENV, ...tier } },
      );
      const out = res.body.result.structuredContent;
      assert.deepEqual(tier.paths, [], "the retired tier was consulted");
      assert.equal(out.block_number, 4200000, "the hash resolved to a height");
      assert.equal(out.extrinsics.length, 1);
      assert.equal(out.extrinsics[0].extrinsic_index, 3);
      assert.equal(lake.hash.mock.calls[0]![2], hash);
    } finally {
      lake.restore();
    }

    const deep = nativeDetailReaders({
      blocks: [{ block_number: 4200000, block_hash: hash }],
      extrinsics: [ROW],
    });
    try {
      const res = await callTool(
        "list_block_extrinsics",
        { ref: hash, limit: 25, offset: 60 },
        { env: { ...LAKEHOUSE_ENV } },
      );
      assert.deepEqual(res.body.result.structuredContent.extrinsics, []);
    } finally {
      deep.restore();
    }
  });

  test("list_block_extrinsics: flag=postgres falls back to the schema-stable empty shape on failure", async () => {
    const env = {
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await callTool(
      "list_block_extrinsics",
      { ref: "4200000" },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });

  test("list_block_extrinsics: flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({
            data: { schema_version: 1, marker: "should-not-be-used" },
          }),
      },
    };
    const res = await callTool(
      "list_block_extrinsics",
      { ref: "4200000" },
      { env },
    );
    assert.equal(res.body.result.isError, false);
    assert.equal(res.body.result.structuredContent.marker, undefined);
  });
});

// get_health_trends / get_subnet_health_trends / get_subnet_health_percentiles
// / get_subnet_health_incidents / get_global_incidents are gated on
// METAGRAPH_HEALTH_SOURCE, not METAGRAPH_NEURONS_SOURCE or
// METAGRAPH_EXTRINSICS_SOURCE, so they don't fit either shared CASES loop
// above -- same two-test-per-tool contract, just with the correct flag name
// and its own CASES array.
describe("MCP health-tier analytics tools — Postgres tier wiring", () => {
  const CASES = [
    {
      tool: "get_health_trends",
      args: {},
      // The default page size is FORWARDED (#10027). A narrowing honoured on
      // one tier and dropped on the other is the "looks paged, is not"
      // failure -- the tool would report `subnet_count` for a page it did not
      // actually take. So the tier request carries it, exactly as an explicit
      // limit would.
      path: "/api/v1/health/trends?limit=25",
    },
    {
      tool: "get_subnet_health_trends",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/health/trends",
    },
    {
      tool: "get_subnet_health_percentiles",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/health/percentiles?window=7d",
    },
    {
      tool: "get_subnet_health_percentiles",
      args: { netuid: 7, window: "30d" },
      path: "/api/v1/subnets/7/health/percentiles?window=30d",
    },
    {
      tool: "get_subnet_health_incidents",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/health/incidents?window=7d",
    },
    {
      tool: "get_subnet_health_incidents",
      args: { netuid: 7, window: "30d" },
      path: "/api/v1/subnets/7/health/incidents?window=30d",
    },
    // `&limit=20` is #10306, and here it is a BEHAVIOUR change rather than a
    // restatement: `/api/v1/incidents` publishes no `limit` default, so
    // forwarding nothing returned every matching row while the tool's own
    // schema said "Defaults to 20 when omitted". The tool now serves the 20 it
    // advertises. Same class as the two tools #10306 was filed for -- a
    // published default that nothing applied -- found by this suite rather
    // than by the cross-surface sweep.
    {
      tool: "get_global_incidents",
      args: {},
      path: "/api/v1/incidents?window=7d&limit=20",
    },
    {
      tool: "get_global_incidents",
      args: { window: "30d" },
      path: "/api/v1/incidents?window=30d&limit=20",
    },
    {
      tool: "get_subnet_uptime",
      args: { netuid: 7, window: "1y", min_samples: 5 },
      path: "/api/v1/subnets/7/uptime?window=1y&min_samples=5",
    },
    {
      tool: "get_subnet_uptime",
      args: { netuid: 7 },
      path: "/api/v1/subnets/7/uptime?window=90d",
    },
  ];

  for (const { tool, args, path } of CASES) {
    const label = path.includes("window=30d") ? `${tool} (window=30d)` : tool;

    test(`${label}: the retired tier flag is not consulted even when set`, async () => {
      // WAS "uses Postgres data at the REST-equivalent path", asserting the URL
      // tryDataApiTier sent. METAGRAPH_HEALTH_SOURCE reads
      // "retired"/"d1" in wrangler.jsonc and is absent from
      // FORWARDABLE_TIER_FLAGS, so that request was never made -- the assertion
      // described a call production does not perform, over a payload it cannot
      // produce. `path` stays in CASES as the documentation of what the REST twin
      // serves; what is provable here is the retirement.
      const tier = forbiddenDataApi();
      const res = await callTool(tool, args, {
        env: { METAGRAPH_HEALTH_SOURCE: "data-api", ...tier },
      });
      assert.equal(res.body.result.isError, false, label);
      assert.deepEqual(tier.paths, [], label);
      assert.equal(res.body.result.structuredContent.marker, undefined, label);
    });

    test(`${label}: flag=postgres falls back to the schema-stable empty shape on failure`, async () => {
      const env = {
        METAGRAPH_HEALTH_SOURCE: "data-api",
        DATA_API: {
          fetch: async () => {
            throw new Error("boom");
          },
        },
      };
      const res = await callTool(tool, args, { env });
      assert.equal(res.body.result.isError, false, label);
      assert.equal(res.body.result.structuredContent.marker, undefined, label);
    });
  }

  test("flag absent uses the schema-stable empty shape even when DATA_API is bound (unflipped)", async () => {
    const env = {
      DATA_API: {
        fetch: async () =>
          Response.json({ schema_version: 1, marker: "should-not-be-used" }),
      },
    };
    for (const { tool, args } of CASES) {
      const res = await callTool(tool, args, { env });
      assert.equal(
        res.body.result.structuredContent.marker,
        undefined,
        `${tool} should not reach DATA_API without the flag`,
      );
    }
  });
});

describe("get_coverage_depth MCP tool (#6983)", () => {
  test("takes exactly the arguments its route publishes", () => {
    const tool = MCP_TOOLS.find((t) => t.name === "get_coverage_depth");
    assert.ok(tool, "get_coverage_depth should be registered");
    assert.equal(typeof tool.description, "string");
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false);
    // This asserted an EMPTY argument set until #10011, "by subtraction so
    // this keeps testing what it was written to test... instead of being
    // loosened to a shape check that would also pass if a real argument were
    // added tomorrow". Tomorrow arrived: the tool returned ~293 KB with no way
    // to ask for less, so it now takes its route's filters.
    //
    // Kept as an EXACT set for the same reason the original was written that
    // way -- an argument appearing here by accident still fails.
    assert.deepEqual(
      Object.keys(tool.inputSchema.properties ?? {})
        // Universal analytics arguments are not route parameters.
        .filter(
          (key) => !["context", "conversation_id", "llm_model"].includes(key),
        )
        .sort(),
      [
        "agent_status",
        "blocker_level",
        "cursor",
        "fields",
        "limit",
        "netuid",
        "order",
        "q",
        "sort",
        "tier",
      ],
    );
  });

  test("returns the coverage-depth artifact verbatim", async () => {
    const deps = makeDeps({
      "/metagraph/coverage-depth.json": {
        schema_version: 1,
        rows: [{ netuid: 1, tier: "core", score: 0.9 }],
        ranked_queue: [{ rank: 1, netuid: 5, severity: "high" }],
      },
    });
    const res = await callTool("get_coverage_depth", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal(out.rows[0].netuid, 1);
    assert.equal(out.ranked_queue[0].severity, "high");
  });

  test("returns a PAGE by default, and says so in its contract (#10027)", async () => {
    // 268,088 B / 129 rows unbounded. The risk of a default page is that it
    // reads as a complete answer, so all three of these must hold together:
    // the page is small, `total` still spans every row, and the published
    // schema advertises the default rather than hiding it in prose.
    const deps = makeDeps({
      "/metagraph/coverage-depth.json": {
        schema_version: 1,
        rows: Array.from({ length: 40 }, (_, i) => ({
          netuid: i,
          tier: "agent-ready",
        })),
      },
    });
    const res = await callTool("get_coverage_depth", {}, { deps });
    const out = res.body.result.structuredContent;
    assert.equal((out.rows as Row[]).length, 25);
    assert.equal(out.total, 40, "total must span every row, not the page");
    assert.equal(
      out.next_cursor,
      25,
      "a paged caller must be able to continue",
    );

    const declared = listToolDefinitions().find(
      (t) => t.name === "get_coverage_depth",
    )?.inputSchema.properties?.limit;
    assert.equal(
      (declared as Row)?.default,
      25,
      "the default must be in the published contract, not only in the handler",
    );
  });

  test("an explicit limit still overrides the default", async () => {
    const deps = makeDeps({
      "/metagraph/coverage-depth.json": {
        schema_version: 1,
        rows: Array.from({ length: 40 }, (_, i) => ({ netuid: i })),
      },
    });
    for (const [limit, expected] of [
      [5, 5],
      [40, 40],
    ] as [number, number][]) {
      const res = await callTool("get_coverage_depth", { limit }, { deps });
      assert.equal(
        (res.body.result.structuredContent.rows as Row[]).length,
        expected,
        `limit=${limit}`,
      );
    }
  });

  test("filters the rows it used to return wholesale (#10011)", async () => {
    // 293 KB with no arguments was the defect. Assertions check the ROWS: a
    // filter accepted and dropped would pass a schema-only test while still
    // returning everything, which is how #10009's third hand-listed array hid.
    const deps = makeDeps({
      "/metagraph/coverage-depth.json": {
        schema_version: 1,
        rows: [
          {
            netuid: 1,
            tier: "agent-ready",
            agent_status: "callable",
            blocker_level: "none",
          },
          {
            netuid: 2,
            tier: "needs-evidence",
            agent_status: "needs-evidence",
            blocker_level: "missing-data",
          },
          {
            netuid: 3,
            tier: "agent-ready",
            agent_status: "callable",
            blocker_level: "none",
          },
        ],
      },
    });
    const rows = async (args: Row) =>
      (
        (await callTool("get_coverage_depth", args, { deps })).body.result
          .structuredContent.rows as Row[]
      ).map((r: Row) => r.netuid);

    assert.deepEqual(await rows({ tier: "agent-ready" }), [1, 3]);
    assert.deepEqual(await rows({ blocker_level: "missing-data" }), [2]);
    assert.deepEqual(await rows({ netuid: 3 }), [3]);
    assert.deepEqual(await rows({ limit: 1 }), [1]);
    // Two filters intersect rather than either winning.
    assert.deepEqual(
      await rows({ tier: "agent-ready", agent_status: "callable" }),
      [1, 3],
    );
    // The compatibility floor: no arguments still returns every row.
    assert.deepEqual(await rows({}), [1, 2, 3]);
  });

  test("refuses a tier the scorecard does not define", async () => {
    const res = await callTool(
      "get_coverage_depth",
      { tier: "not-a-tier" },
      {
        deps: makeDeps({
          "/metagraph/coverage-depth.json": { schema_version: 1, rows: [] },
        }),
      },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(
      res.body.result.structuredContent.error.code,
      "invalid_params",
    );
  });

  test("maps a missing artifact to a clean not_found", async () => {
    const res = await callTool(
      "get_coverage_depth",
      {},
      { deps: makeDeps({}) },
    );
    assert.equal(res.body.result.isError, true);
    assert.equal(res.body.result.structuredContent.error.code, "not_found");
  });
});

describe("tools that require one of two identifiers advertise it (#8636)", () => {
  // Found by calling every tool with no `required` args using `{}`: these two
  // were the only ones that rejected it. Both take either of two identifiers
  // and need one, but both are `.optional()` in Zod, so the generated schema
  // declared nothing required — an agent reads "callable with no arguments",
  // calls it empty, and gets invalid_params.
  const cases: Array<[string, string[]]> = [
    ["how_do_i_call", ["netuid", "subnet"]],
    ["verify_integration", ["surface_id", "netuid"]],
  ];

  for (const [name, keys] of cases) {
    test(`${name} declares anyOf over ${keys.join(" | ")}`, () => {
      const tool = MCP_TOOLS.find((t) => t.name === name);
      assert.ok(tool, `${name} is registered`);
      const schema = tool!.inputSchema as Row;
      assert.deepEqual(
        schema.anyOf,
        keys.map((key) => ({ required: [key] })),
      );
      // The properties themselves stay optional — anyOf carries the constraint,
      // so neither key becomes unconditionally mandatory.
      assert.equal(schema.required, undefined);
      for (const key of keys) {
        assert.ok(
          (schema.properties as Row)[key],
          `${key} is still a property`,
        );
      }
    });
  }

  test("every other zero-required tool really is callable with no arguments", () => {
    // The guard against regressing the other way: if a tool grows a
    // mandatory argument, it must say so in `required` or `anyOf` rather than
    // only failing at call time.
    const advertisesNothing = MCP_TOOLS.filter((t) => {
      const schema = t.inputSchema as Row;
      return !schema.required && !schema.anyOf;
    });
    const named = new Set(cases.map(([name]) => name));
    for (const tool of advertisesNothing) {
      assert.ok(
        !named.has(tool.name),
        `${tool.name} should advertise its constraint`,
      );
    }
  });
});

// #9307: nine MCP tools returned a permanent, confident zero -- three because
// they filtered for events the runtime has never emitted, three because our
// account_events curation drops the event, and three that now serve a real
// derivation. The tool handlers duplicate the tier chain rather than calling
// the REST handler, so each one is wired (and asserted) separately.
describe("MCP event-stream honesty (#9307)", () => {
  const DERIVATION = {
    method: "uid-reuse",
    lookback_days: 30,
    window_registrations: 8064,
    unattributed_registrations: 1726,
    // #9708: the lane always writes this (`unattributed_registrations > 0`).
    // Absent here until #11418, when the reader started parsing the derivation
    // instead of casting it through unchecked.
    is_lower_bound: true,
  };
  const HONEST_SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  function projectionEnv(bodies: Record<string, unknown>): Row {
    return {
      METAGRAPH_ARCHIVE: {
        async get(key: string) {
          if (!Object.hasOwn(bodies, key)) return null;
          return { json: async () => bodies[key] };
        },
      },
    };
  }

  const ROLLUP_ENV = projectionEnv({
    [CHAIN_DEREGISTRATIONS_PROJECTION_KEY]: {
      schema_version: 1,
      lookback_days: 30,
      windows: {
        "7d": {
          days: 7,
          network: {
            distinct_deregistered_hotkeys: 4989,
            newest_observed: 1_785_784_392_000,
          },
          rows: [
            {
              netuid: 3,
              deregistrations: 441,
              distinct_deregistered_hotkeys: 432,
              newest_observed: 1_785_784_392_000,
            },
          ],
          derivation: DERIVATION,
        },
      },
    },
  });

  const HOTKEY_ENV = projectionEnv({
    [CHAIN_DEREGISTRATIONS_HOTKEY_PROJECTION_KEY]: {
      schema_version: 1,
      lookback_days: 30,
      windows: {
        "30d": {
          days: 30,
          hotkeys: {
            [HONEST_SS58]: [[5, 2, 1_785_700_000_000, 1_785_784_392_000]],
          },
          derivation: DERIVATION,
        },
      },
    },
  });

  test("get_chain_deregistrations serves the UID-reuse derivation", async () => {
    const res = await callTool(
      "get_chain_deregistrations",
      { window: "7d" },
      { env: ROLLUP_ENV },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.subnet_count, 1);
    assert.equal(out.subnets[0].deregistrations, 441);
    assert.equal(out.network.distinct_deregistered_hotkeys, 4989);
    assert.deepEqual(out.derivation, DERIVATION);
    assert.equal(out.degraded, undefined);
  });

  test("subnet REST and MCP report the same witnessed eviction and derivation", async () => {
    const observedAt = Date.now() - 60_000;
    const blockNumber = 9_451_234;
    const displaced = "5AcrossTheWindow";
    const incoming = "5NewHolder";
    const env = projectionEnv({
      [CHAIN_DEREGISTRATIONS_PROJECTION_KEY]: {
        schema_version: 1,
        windows: {
          "7d": {
            rows: [
              {
                netuid: 3,
                deregistrations: 1,
                distinct_deregistered_hotkeys: 1,
                newest_observed: observedAt,
              },
            ],
            derivation: DERIVATION,
          },
        },
      },
      [CHAIN_DEREGISTRATIONS_UID_PROJECTION_KEY]: {
        schema_version: 1,
        by_netuid: {
          3: [[7, displaced, incoming, blockNumber, observedAt, 150]],
          8: [[9, "5OtherHolder", incoming, blockNumber, observedAt, 150]],
        },
      },
    });
    const mcp = await callTool(
      "get_subnet_deregistrations",
      { netuid: 3, window: "7d" },
      { env },
    );
    const rest = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/3/deregistrations?window=7d",
      ),
      env as unknown as Env,
      {
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );
    assert.equal(rest.status, 200);
    const body = (await rest.json()) as Row;
    assert.equal(body.ok, true);
    const out = SubnetDeregistrationsArtifactSchema.parse(body.data);
    assert.deepEqual(out, mcp.body.result.structuredContent);
    assert.equal(out.deregistrations, 1);
    assert.deepEqual(out.events, [
      {
        uid: 7,
        hotkey: displaced,
        replaced_by_hotkey: incoming,
        block_number: blockNumber,
        observed_at: new Date(observedAt).toISOString(),
        tenure_blocks: 150,
      },
    ]);
    assert.deepEqual(out.derivation, DERIVATION);
    assert.equal(out.degraded, undefined);
  });

  test("get_account_deregistrations reads the slots where the hotkey was displaced", async () => {
    const res = await callTool(
      "get_account_deregistrations",
      { ss58: HONEST_SS58 },
      { env: HOTKEY_ENV },
    );
    const out = res.body.result.structuredContent;
    assert.equal(out.total_deregistrations, 2);
    assert.equal(out.subnets[0].netuid, 5);
    assert.equal(out.derivation.method, "uid-reuse");
    assert.equal(out.degraded, undefined);
  });

  test.each([
    [
      "get_chain_deregistrations",
      { window: "30d" },
      DEREGISTRATIONS_DEGRADED_NOT_DERIVED,
    ],
    [
      "get_subnet_deregistrations",
      { netuid: 3 },
      DEREGISTRATIONS_DEGRADED_NOT_DERIVED,
    ],
    [
      "get_account_deregistrations",
      { ss58: HONEST_SS58 },
      DEREGISTRATIONS_DEGRADED_NOT_DERIVED,
    ],
    ["get_chain_prometheus", {}, DEGRADED_UNAVAILABLE],
    ["get_subnet_prometheus", { netuid: 3 }, DEGRADED_UNAVAILABLE],
    ["get_account_prometheus", { ss58: HONEST_SS58 }, DEGRADED_UNAVAILABLE],
    ["get_chain_axon_removals", {}, AXON_REMOVALS_DEGRADED_NEVER_EMITTED],
    [
      "get_subnet_axon_removals",
      { netuid: 3 },
      AXON_REMOVALS_DEGRADED_NEVER_EMITTED,
    ],
    [
      "get_account_axon_removals",
      { ss58: HONEST_SS58 },
      AXON_REMOVALS_DEGRADED_NEVER_EMITTED,
    ],
  ])(
    "%s marks an empty answer instead of publishing a zero",
    async (tool, args, reason) => {
      const res = await callTool(tool as string, args);
      assert.deepEqual(
        res.body.result.structuredContent.degraded,
        { reason },
        `${tool} must not publish a confident zero`,
      );
    },
  );
});

// `/mcp/` is the same endpoint as `/mcp`. A trailing slash is what a client gets from
// joining a base URL; OAuthProvider already treats the two as one route, and the app
// answering only the bare form is what put an otherwise-correct client on the 405 path.
describe("the MCP endpoint tolerates a trailing slash", () => {
  test("POST /mcp/ dispatches like POST /mcp", async () => {
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/mcp/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      }),
      withMcpAccount({}),
      {
        ...mcpAccountContext,
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as Row;
    assert.ok(
      Array.isArray((body.result as Row)?.tools),
      "a trailing slash must not change the answer",
    );
  });

  test("a deeper /mcp path is still not the endpoint", async () => {
    // `/mcp/sse` is claimed by OAuth's prefix but is not this endpoint; serving it as
    // MCP would be worse than the honest rejection it gets.
    const response = await handleRequest(
      new Request("https://api.metagraph.sh/mcp/sse", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      {} as unknown as Env,
      {
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );
    assert.notEqual(response.status, 200);
  });
});

// #9648: `cursor` on tools/list was accepted and ignored -- the request said
// one thing and the response quietly did another, with no `nextCursor` to
// terminate on.
describe("tools/list cursor handling (#9648)", () => {
  const call = async (params?: Row) => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp?catalog=full", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          ...(params ? { params } : {}),
        }),
      }),
      {} as unknown as Env,
      {},
    );
    return (await res.json()) as Row;
  };

  test("the full catalogue is returned when no cursor is sent", async () => {
    const body = await call();
    assert.ok((body.result as Row).tools.length > 200);
    assert.equal(
      "nextCursor" in (body.result as Row),
      false,
      "no cursor is issued, so none may be advertised",
    );
  });

  test("a non-empty cursor is refused rather than silently ignored", async () => {
    const body = await call({ cursor: "abc" });
    assert.equal((body.error as Row).code, -32602);
    assert.match(String((body.error as Row).message), /not paginated/i);
  });

  // A NOTIFICATION carrying a cursor: there is no id to answer, so the refusal
  // has nowhere to go and the response must stay empty rather than inventing
  // an error envelope with a null id.
  test("a notification with a cursor is dropped, not answered", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "tools/list",
          params: { cursor: "abc" },
        }),
      }),
      {} as unknown as Env,
      {},
    );
    assert.equal(res.status, 202);
    assert.equal(await res.text(), "");
  });

  // The compatibility line: every client today sends no cursor, and some send
  // the key with an empty value. Neither may start failing.
  test("an absent, null or empty cursor is unaffected", async () => {
    for (const params of [
      undefined,
      { cursor: null },
      { cursor: "" },
      { cursor: "   " },
    ]) {
      const body = await call(params as Row | undefined);
      assert.ok(
        (body.result as Row)?.tools?.length > 200,
        `expected the full catalogue for ${JSON.stringify(params)}`,
      );
    }
  });
});

// #9646: a deliberate divergence from the spec's classification, pinned so it
// stays a decision rather than drifting back by accident. MCP 2025-11-25 lists
// unknown tools under Protocol Errors (-32602); we answer with a tool-execution
// error because the same section says clients hand those to the model for
// self-correction, and because `unknown_tool` is what feeds $mcp_error_code.
describe("unknown tools are a tool-execution error, deliberately (#9646)", () => {
  const callUnknown = async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "no_such_tool_anywhere", arguments: {} },
        }),
      }),
      {} as unknown as Env,
      {},
    );
    return (await res.json()) as Row;
  };

  test("answers isError, not a JSON-RPC protocol error", () => {
    return callUnknown().then((body) => {
      assert.equal(
        "error" in body,
        false,
        "a protocol error here would abort the agent instead of letting it retry",
      );
      assert.equal((body.result as Row).isError, true);
    });
  });

  // The attribution half: this code is what callTool threads into
  // $mcp_error_code, so "agents are guessing tool names" stays countable.
  test("carries the unknown_tool code the analytics path reads", async () => {
    const body = await callUnknown();
    assert.equal(
      ((body.result as Row).structuredContent as Row).error.code,
      "unknown_tool",
    );
  });

  // The recovery half: the model has to see WHICH name failed to pick another.
  test("names the tool that was not found", async () => {
    const body = await callUnknown();
    assert.match(
      String(((body.result as Row).content as Row[])[0]!.text),
      /no_such_tool_anywhere/,
    );
  });
});
