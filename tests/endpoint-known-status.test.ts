import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { handleRequest } from "../workers/api.ts";
import {
  catalogQueryUrl,
  catalogQueryError,
  catalogPageReceipt,
} from "../src/mcp-list-query.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import {
  KV_HEALTH_CURRENT,
  KV_HEALTH_META,
  KV_HEALTH_RPC_POOL,
} from "../src/kv-keys.ts";
import {
  API_ROUTES,
  API_QUERY_COLLECTIONS,
  QUERY_ENUMS,
} from "../src/contracts.ts";
import {
  applyQueryFilters,
  canonicalListSearch,
} from "../workers/list-query.ts";
import { providerEndpointsQueryUrl } from "../src/provider-endpoints-mcp.ts";
import {
  rpcEndpointsQueryUrl,
  loadRpcEndpointsList,
} from "../src/rpc-endpoints-mcp.ts";
import { subnetEndpointsQueryUrl } from "../src/subnet-endpoints-mcp.ts";
import { buildEndpointResourceArtifact } from "../scripts/lib/endpoint-artifacts.ts";
import type { Row } from "./row-type.ts";

const rows: Row[] = Array.from({ length: 350 }, (_, n) => ({
  id: `endpoint-${String(n).padStart(3, "0")}`,
  kind: "subnet-api",
  provider: "fixture",
  operator: "needle operator",
  url: `https://example.invalid/${n}`,
  netuid: 0,
  status: "unknown",
  latency_ms: n,
  score: 80,
  pool_eligible: false,
  publication_state: "monitored",
  layer: "subnet-app",
}));
for (const [n, status] of [
  [275, "ok"],
  [276, "degraded"],
  [277, "failed"],
  [278, "ok"],
] as const)
  rows[n].status = status;
rows[278].health_stale = true;

function artifact(endpoints = rows) {
  return {
    schema_version: 1,
    generated_at: "2026-09-05T00:00:00Z",
    source: "artifact-build",
    summary: { endpoint_count: endpoints.length },
    endpoints,
  };
}
function envFor(blob = artifact(), live: Row | null = null): Env {
  return {
    METAGRAPH_ARCHIVE: { get: async () => ({ json: async () => blob }) },
    METAGRAPH_CONTROL: {
      get: async (key: string) => (key === "health:current" ? live : null),
    },
  } as unknown as Env;
}
async function rest(
  params: Record<string, string>,
  path = "/api/v1/endpoints",
  env = envFor(),
) {
  const url = new URL(path, "https://metagraph.sh");
  for (const [key, value] of Object.entries(params))
    url.searchParams.set(key, value);
  const response = await handleRequest(new Request(url), env, {});
  return { response, body: (await response.json()) as Row };
}
async function mcp(
  name: string,
  args: Row,
  blob: Row = artifact(),
  live: Row | null = null,
) {
  const response = await handleMcpRequest(
    new Request("https://metagraph.sh/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    {} as Env,
    {
      readArtifact: async () => ({
        ok: true,
        data: blob,
        source: "test",
        storage_tier: "git",
      }),
      readHealthKv: async (_env: Env, key: string) =>
        key === "health:current" ? live : null,
    },
  );
  return (await response.json()) as Row;
}
function transform(endpoints: Row[], known?: boolean) {
  const url = new URL("https://metagraph.sh/api/v1/endpoints");
  if (known !== undefined) url.searchParams.set("known_status", String(known));
  const result = applyQueryFilters(artifact(endpoints), url, "endpoints");
  assert.equal(result.error, undefined);
  return result.data as Row;
}

describe("catalog-wide known endpoint status", () => {
  test("uses the canonical status vocabulary, independent of classifications and freshness", () => {
    assert.deepEqual(
      API_QUERY_COLLECTIONS.endpoints.value_set_filters.known_status.values,
      QUERY_ENUMS.healthStatus.filter((status) => status !== "unknown"),
    );
    const values = [
      "ok",
      "degraded",
      "failed",
      "unknown",
      undefined,
      null,
      "live",
      "not-monitored",
      "OK",
      0,
    ];
    const fixture = values.map((status, n) => ({
      id: n,
      status,
      classification: "live",
      health_stale: true,
    }));
    assert.deepEqual(
      transform(fixture, true).endpoints.map((row: Row) => row.id),
      [0, 1, 2],
    );
    assert.deepEqual(
      transform(fixture, false).endpoints.map((row: Row) => row.id),
      [3, 4, 5, 6, 7, 8, 9],
    );
    assert.deepEqual(transform(fixture).endpoints, fixture);
  });

  test("producer keeps configured but never observed and disabled resources unknown", () => {
    const surfaces = [true, false].map((enabled, n) => ({
      id: `surface-${n}`,
      key: `key-${n}`,
      netuid: 0,
      kind: "subnet-api",
      subnet_slug: "root",
      subnet_name: "Root",
      provider: "fixture",
      url: `https://example.invalid/${n}`,
      public_safe: true,
      auth_required: false,
      probe: { enabled },
      source_urls: [],
    }));
    const result = buildEndpointResourceArtifact({
      surfaces,
      healthSurfaces: [
        {
          surface_id: "surface-1",
          status: "ok",
          classification: "live",
          last_checked: "2026-09-05T00:00:00Z",
        },
      ],
      generatedAt: "2026-09-05T00:00:00Z",
      contractVersion: "fixture",
      source: "test",
    });
    assert.deepEqual(
      result.endpoints.map((row: Row) => [row.monitoring_status, row.status]),
      [
        ["monitored", "unknown"],
        ["not_monitored", "unknown"],
      ],
    );
    assert.equal(transform(result.endpoints, true).endpoints.length, 0);
  });

  test("filters the entire REST catalog before pagination, projection and matching totals", async () => {
    for (const path of [
      "/api/v1/endpoints",
      "/api/v1/subnets/0/endpoints",
      "/api/v1/providers/fixture/endpoints",
      "/api/v1/rpc/endpoints",
    ]) {
      const first = await rest(
        { known_status: "true", q: "needle", fields: "id,status", limit: "2" },
        path,
      );
      assert.equal(first.response.status, 200, path);
      assert.deepEqual(first.body.data.endpoints, [
        { id: "endpoint-275", status: "ok" },
        { id: "endpoint-276", status: "degraded" },
      ]);
      assert.equal(first.body.meta.pagination.total, 4);
      assert.equal(first.body.meta.pagination.next_cursor, 2);
      assert.equal(first.body.data.summary.endpoint_count, 350);
      assert.match(
        first.response.headers.get("link") ?? "",
        /known_status=true/,
      );
      const next = await rest(
        { known_status: "true", cursor: "2", fields: "id", limit: "2" },
        path,
      );
      assert.deepEqual(next.body.data.endpoints, [
        { id: "endpoint-277" },
        { id: "endpoint-278" },
      ]);
      assert.equal(next.body.meta.pagination.next_cursor, null);
      const unknown = await rest({ known_status: "false", limit: "1" }, path);
      assert.equal(unknown.body.meta.pagination.total, 346);
    }
  });

  test("guarded REST pages reject a changed health-status matching set", async () => {
    const params = {
      known_status: "true",
      fields: "id,status",
      limit: "2",
      page_snapshot: "start",
    };
    const first = await rest(params);
    assert.equal(first.response.status, 200);
    const snapshot = first.body.meta.pagination.snapshot;
    assert.match(snapshot, /^v1\.[0-9a-f]{64}$/);
    const nextParams = { ...params, page_snapshot: snapshot, cursor: "2" };
    const unchanged = await rest(nextParams);
    assert.equal(unchanged.response.status, 200);
    assert.equal(unchanged.body.data.endpoints[0].id, "endpoint-277");
    const changed = rows.map((row) =>
      row.id === "endpoint-275" ? { ...row, status: "unknown" } : row,
    );
    const rejected = await rest(
      nextParams,
      "/api/v1/endpoints",
      envFor(artifact(changed)),
    );
    assert.equal(rejected.response.status, 400);
    assert.equal(rejected.body.error.code, "invalid_query");
    assert.equal(rejected.body.meta.parameter, "page_snapshot");
    assert.equal(rejected.body.data, null);
  });

  test("combines exact root netuid, q, health and capability facets without changing freshness", async () => {
    const result = await rest({
      known_status: "true",
      netuid: "0",
      q: "needle",
      status: "ok",
      pool_eligible: "false",
      provider: "fixture",
      kind: "subnet-api",
      min_latency_ms: "276",
      sort: "latency_ms",
      order: "desc",
      fields: "id,status,health_stale",
    });
    assert.deepEqual(result.body.data.endpoints, [
      { id: "endpoint-278", status: "ok", health_stale: true },
    ]);
    assert.equal(result.body.meta.pagination.total, 1);
    const incompatible = await rest({
      known_status: "true",
      status: "unknown",
    });
    assert.equal(incompatible.body.meta.pagination.total, 0);
  });

  test("all five MCP list consumers preserve true/false, paging and invalid-boolean contracts", async () => {
    for (const [name, base] of [
      ["list_endpoints", {}],
      ["list_rpc_endpoints", {}],
      ["get_subnet_endpoints", { netuid: 0 }],
      ["list_subnet_endpoints", { netuid: 0 }],
      ["list_provider_endpoints", { slug: "fixture" }],
    ] as const) {
      for (const known_status of [true, false]) {
        const result = await mcp(name, {
          ...base,
          known_status,
          q: "needle",
          cursor: 1,
          limit: 1,
          fields: "id",
          pool_eligible: false,
        });
        assert.equal(result.result.isError, false, JSON.stringify(result));
        assert.equal(
          result.result.structuredContent.total,
          known_status ? 4 : 346,
          name,
        );
        assert.deepEqual(result.result.structuredContent.endpoints, [
          { id: known_status ? "endpoint-276" : "endpoint-001" },
        ]);
      }
      const omitted = await mcp(name, { ...base, known_status: null });
      assert.equal(omitted.result.isError, false, name);
      assert.equal(omitted.result.structuredContent.total, 350, name);
      for (const known_status of ["yes", 1]) {
        const invalid = await mcp(name, { ...base, known_status });
        assert.equal(invalid.result.isError, true, name);
      }
    }
  });

  test("scoped query builders preserve Boolean words and reject unsupported values", () => {
    for (const [parse, base] of [
      [providerEndpointsQueryUrl, {}],
      [rpcEndpointsQueryUrl, {}],
      [subnetEndpointsQueryUrl, { netuid: 0 }],
    ] as const) {
      for (const known_status of [true, false])
        assert.equal(
          parse({ ...base, known_status }).searchParams.get("known_status"),
          String(known_status),
        );
      assert.throws(
        () => parse({ ...base, known_status: "yes" }),
        (error: Row) => error.code === "invalid_params",
      );
    }
  });

  test("REST rejects malformed flags before artifact reads and keeps distinct cache identities", async () => {
    let reads = 0;
    const env = {
      METAGRAPH_ARCHIVE: {
        get: async () => {
          reads++;
          throw new Error("must not read");
        },
      },
    } as unknown as Env;
    for (const known_status of ["yes", "1", "null", ""]) {
      const result = await rest({ known_status }, undefined, env);
      assert.equal(result.response.status, 400);
      assert.equal(result.body.error.code, "invalid_query");
    }
    assert.equal(reads, 0);
    const keys = ["", "known_status=true", "known_status=false"].map((query) =>
      canonicalListSearch(
        new URL("https://metagraph.sh/api/v1/endpoints?" + query),
        "endpoints",
      ),
    );
    assert.equal(new Set(keys).size, 3);
  });

  test("live overlay precedes known status filtering and missing readings stay unknown", async () => {
    const endpoints = rows.map((row, n) => ({
      ...row,
      surface_id: `surface-${n}`,
    }));
    const stamp = new Date().toISOString();
    const live = {
      last_run_at: stamp,
      surfaces: [
        {
          surface_id: "surface-301",
          netuid: 0,
          status: "failed",
          classification: "dead",
          last_checked: stamp,
        },
        {
          surface_id: "surface-302",
          netuid: 0,
          status: "unknown",
          classification: "live",
          last_checked: stamp,
        },
      ],
    };
    const blob = artifact(endpoints);
    const api = await rest(
      { known_status: "true", fields: "id,status", limit: "1" },
      undefined,
      envFor(blob, live),
    );
    assert.equal(api.body.meta.pagination.total, 1);
    assert.deepEqual(api.body.data.endpoints, [
      { id: "endpoint-301", status: "failed" },
    ]);
    for (const [name, args] of [
      ["list_endpoints", {}],
      ["get_subnet_endpoints", { netuid: 0 }],
      ["list_subnet_endpoints", { netuid: 0 }],
      ["list_provider_endpoints", { slug: "fixture" }],
    ] as const) {
      const result = await mcp(
        name,
        { ...args, known_status: true, fields: "id,status", limit: 1 },
        blob,
        live,
      );
      assert.deepEqual(
        result.result.structuredContent.endpoints,
        api.body.data.endpoints,
        name,
      );
    }
    const unavailable = await rest(
      { known_status: "true" },
      undefined,
      envFor(blob),
    );
    assert.equal(unavailable.body.meta.pagination.total, 0);
  });

  test("GraphQL root accepts Boolean variables and treats null as omission", async () => {
    for (const known of [true, false, null, undefined]) {
      const response = await handleGraphQLRequest(
        new Request("https://metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query:
              'query($known: Boolean) { endpoints(known_status: $known, netuid: 0, q: "needle", limit: 2) { total items { id } } }',
            variables: { known },
          }),
        }),
        envFor(),
        {},
      );
      const body = (await response.json()) as Row;
      assert.equal(body.errors, undefined, JSON.stringify(body));
      assert.equal(
        body.data.endpoints.total,
        known === true ? 4 : known === false ? 346 : 350,
      );
      assert.deepEqual(body.data.endpoints.items, [
        { id: known === true ? "endpoint-275" : "endpoint-000" },
        { id: known === true ? "endpoint-276" : "endpoint-001" },
      ]);
    }
  });

  test("scoped and GraphQL collections preserve current, missing, stale and disabled health evidence", async () => {
    const stamp = new Date().toISOString();
    const endpoints = [
      { ...rows[275], surface_id: "current" },
      { ...rows[276], surface_id: "missing" },
      {
        ...rows[277],
        surface_id: "disabled",
        status: "unknown",
        monitoring_status: "not_monitored",
        health_source: "not-monitored",
        health_stale: false,
        last_checked: null,
      },
    ];
    const fields = "id,status,health_source,health_stale,last_checked";
    const blob = {
      ...artifact(endpoints),
      subnet: { netuid: 0, name: "Root", slug: "root" },
      provider: { id: "fixture", name: "Fixture" },
      surfaces: [],
    };
    for (const state of ["current", "missing", "stale"] as const) {
      const live =
        state === "missing"
          ? null
          : {
              last_run_at: state === "stale" ? "2000-01-01T00:00:00Z" : stamp,
              surfaces: [
                {
                  surface_id: "current",
                  status: "failed",
                  last_checked: stamp,
                },
                { surface_id: "disabled", status: "ok", last_checked: stamp },
              ],
            };
      const env = envFor(blob, live);
      const all = await rest({ fields }, undefined, env);
      const expected = all.body.data.endpoints;
      assert.equal(
        expected[0].status,
        state === "current" ? "failed" : "unknown",
      );
      assert.equal(expected[0].health_stale, state !== "current");
      assert.equal(
        expected[0].last_checked,
        state === "current" ? stamp : null,
      );
      assert.equal(expected[1].status, "unknown");
      assert.equal(expected[1].health_source, "unavailable");
      assert.equal(expected[2].health_source, "not-monitored");
      assert.equal(expected[2].health_stale, false);

      for (const [path, name, args, field, subject] of [
        [
          "/api/v1/subnets/0/endpoints",
          "list_subnet_endpoints",
          { netuid: 0 },
          "subnet_endpoints",
          "netuid: 0",
        ],
        [
          "/api/v1/providers/fixture/endpoints",
          "list_provider_endpoints",
          { slug: "fixture" },
          "provider_endpoints",
          'slug: "fixture"',
        ],
      ] as const) {
        for (const known_status of [true, false]) {
          const wanted = expected.filter(
            (row: Row) => (row.status !== "unknown") === known_status,
          );
          const api = await rest(
            { known_status: String(known_status), fields },
            path,
            env,
          );
          assert.deepEqual(api.body.data.endpoints, wanted, `${state} ${path}`);
          const tool = await mcp(
            name,
            { ...args, known_status, fields },
            blob,
            live,
          );
          assert.deepEqual(
            tool.result.structuredContent.endpoints,
            wanted,
            `${state} ${name}`,
          );
          assert.equal(tool.result.structuredContent.total, wanted.length);
          const response = await handleGraphQLRequest(
            new Request("https://metagraph.sh/api/v1/graphql", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                query: `{ ${field}(${subject}, known_status: ${known_status}, fields: "${fields}") }`,
              }),
            }),
            env,
            {},
          );
          const body = (await response.json()) as Row;
          assert.equal(body.errors, undefined, JSON.stringify(body));
          assert.deepEqual(
            body.data[field].endpoints,
            wanted,
            `${state} ${field}`,
          );
        }
      }
      const response = await handleGraphQLRequest(
        new Request("https://metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: `{
          endpoints(known_status: true) { total items { id status health_source last_checked } }
          subnet(netuid: 0) { endpoints(known_status: true) { id status health_source last_checked } }
          provider(id: "fixture") { endpoints { id status health_source last_checked } }
        }`,
          }),
        }),
        env,
        {},
      );
      const body = (await response.json()) as Row;
      assert.equal(body.errors, undefined, JSON.stringify(body));
      const projected = expected.map(
        ({ id, status, health_source, last_checked }: Row) => ({
          id,
          status,
          health_source,
          last_checked,
        }),
      );
      const known = projected.filter((row: Row) => row.status !== "unknown");
      assert.deepEqual(body.data.endpoints.items, known, `${state} root`);
      assert.equal(body.data.endpoints.total, known.length);
      assert.deepEqual(
        body.data.subnet.endpoints,
        known,
        `${state} nested subnet`,
      );
      assert.deepEqual(
        body.data.provider.endpoints,
        projected,
        `${state} nested provider`,
      );
    }
  });

  test("RPC's existing overlay and static fallback are filtered without claiming freshness", async () => {
    const blob = artifact(rows.slice(275, 279));
    const result = await loadRpcEndpointsList(
      {
        env: {} as Env,
        readArtifact: async () => ({
          ok: true,
          data: blob,
          source: "r2",
          storage_tier: "r2",
        }),
        readHealthKv: async () => ({
          last_run_at: "2026-09-05T00:00:00Z",
          endpoints: [
            { id: "endpoint-275", status: "unknown", classification: "live" },
            { id: "endpoint-276", status: "failed", classification: "dead" },
          ],
        }),
      },
      { known_status: true, fields: "id,status,health_stale" },
    );
    assert.equal(result.total, 3);
    assert.deepEqual(
      result.endpoints.map((row) => row.id),
      ["endpoint-276", "endpoint-277", "endpoint-278"],
    );
    assert.equal(result.endpoints.at(-1)?.health_stale, true);
  });

  test("GraphQL scoped endpoint consumers forward the canonical Boolean flag", async () => {
    for (const [field, subject] of [
      ["provider_endpoints", 'slug: "fixture", '],
      ["subnet_endpoints", "netuid: 0, "],
      ["rpc_endpoints", ""],
    ]) {
      const response = await handleGraphQLRequest(
        new Request("https://metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: `{ ${field}(${subject}known_status: true, limit: 1) }`,
          }),
        }),
        envFor(),
        {},
      );
      const body = (await response.json()) as Row;
      assert.equal(body.errors, undefined, JSON.stringify(body));
      assert.equal(body.data[field].total, 4, field);
      assert.equal(body.data[field].endpoints[0].id, "endpoint-275", field);
    }
  });

  test("GraphQL memoizes health and unavailable fallback across root and nested endpoint fields", async () => {
    const stamp = new Date().toISOString();
    const blob = {
      ...artifact([{ ...rows[0], surface_id: "current" }]),
      providers: Array.from({ length: 3 }, (_, n) => ({ id: `provider-${n}` })),
      subnet: { netuid: 0, name: "Root", slug: "root" },
      surfaces: [],
    };
    for (const snapshot of ["current", "missing", "malformed"] as const) {
      let healthReads = 0;
      let fallbackReads = 0;
      const env = {
        ...envFor(blob),
        METAGRAPH_HEALTH_SOURCE: "data-api",
        DATA_API: {
          fetch: async (request: Request) => {
            assert.equal(
              new URL(request.url).pathname,
              "/api/v1/internal/health-status-live",
            );
            fallbackReads++;
            return new Response("unavailable", { status: 503 });
          },
        },
        METAGRAPH_CONTROL: {
          get: async (key: string) => {
            assert.equal(key, "health:current");
            healthReads++;
            if (snapshot === "missing") return null;
            if (snapshot === "malformed") return "invalid-snapshot";
            return {
              last_run_at: stamp,
              surfaces: [
                {
                  surface_id: "current",
                  status: "failed",
                  last_checked: stamp,
                },
              ],
            };
          },
        },
      } as unknown as Env;
      const response = await handleGraphQLRequest(
        new Request("https://metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: `{
        providers(limit: 3) { items { endpoints { id status } } }
        endpoints(known_status: true) { total }
        subnet(netuid: 0) { endpoints(known_status: true) { id } }
        provider_endpoints(slug: "fixture", known_status: true, fields: "id,status")
        subnet_endpoints(netuid: 0, known_status: true, fields: "id,status")
      }`,
          }),
        }),
        env,
        {},
      );
      const body = (await response.json()) as Row;
      assert.equal(body.errors, undefined, JSON.stringify(body));
      assert.equal(body.data.providers.items.length, 3);
      for (const provider of body.data.providers.items)
        assert.equal(
          provider.endpoints[0].status,
          snapshot === "current" ? "failed" : "unknown",
        );
      const total = snapshot === "current" ? 1 : 0;
      assert.equal(body.data.endpoints.total, total);
      assert.equal(body.data.subnet.endpoints.length, total);
      assert.equal(body.data.provider_endpoints.total, total);
      assert.equal(body.data.subnet_endpoints.total, total);
      assert.equal(healthReads, 1);
      assert.equal(fallbackReads, snapshot === "current" ? 0 : 1);
    }
  });

  test("nested GraphQL endpoint rows apply known status before paging", async () => {
    const blob = {
      ...artifact(),
      subnet: { netuid: 0, name: "Root", slug: "root" },
      surfaces: [],
    };
    const response = await handleGraphQLRequest(
      new Request("https://metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query:
            "{ subnet(netuid: 0) { endpoints(known_status: true, limit: 1) { id } } }",
        }),
      }),
      envFor(blob),
      {},
    );
    const body = (await response.json()) as Row;
    assert.equal(body.errors, undefined, JSON.stringify(body));
    assert.deepEqual(body.data.subnet.endpoints, [{ id: "endpoint-275" }]);
  });

  test("overlay cache keeps known and unknown result pages isolated", async () => {
    const globalCache = globalThis as unknown as { caches: unknown };
    const previous = globalCache.caches;
    const cached = new Map<string, Response>();
    globalCache.caches = {
      default: {
        match: async (request: Request) => cached.get(request.url)?.clone(),
        put: async (request: Request, response: Response) => {
          cached.set(request.url, response.clone());
        },
      },
    };
    const stamp = new Date().toISOString();
    let reads = 0;
    const env = {
      METAGRAPH_ARCHIVE: {
        get: async () => {
          reads++;
          return {
            json: async () =>
              artifact(rows.map((row) => ({ ...row, surface_id: row.id }))),
          };
        },
      },
      METAGRAPH_CONTROL: {
        get: async (key: string) =>
          key === "health:meta"
            ? { last_run_at: stamp }
            : key === "health:current"
              ? {
                  last_run_at: stamp,
                  surfaces: [
                    {
                      surface_id: "endpoint-275",
                      netuid: 0,
                      status: "ok",
                      last_checked: stamp,
                    },
                  ],
                  subnets: [],
                }
              : null,
      },
    } as unknown as Env;
    try {
      for (const known of [true, false, true]) {
        const pending: Promise<unknown>[] = [];
        const response = await handleRequest(
          new Request(
            `https://metagraph.sh/api/v1/endpoints?known_status=${known}&limit=1&fields=id`,
          ),
          env,
          {
            waitUntil: (promise: Promise<unknown>) => {
              pending.push(promise);
            },
          },
        );
        const body = (await response.json()) as Row;
        await Promise.all(pending);
        assert.equal(body.meta.pagination.total, known ? 1 : 349);
        assert.deepEqual(body.data.endpoints, [
          { id: known ? "endpoint-275" : "endpoint-000" },
        ]);
      }
      assert.equal(reads, 2);
      assert.equal(cached.size, 2);
    } finally {
      globalCache.caches = previous;
    }
  });
});

test("all eight classified MCP catalogs forward checked receipts, bind subjects and report churn", async () => {
  const cases = [
    ["list_endpoints", {}, "endpoints"],
    ["list_rpc_endpoints", {}, "endpoints"],
    ["list_provider_endpoints", { slug: "fixture" }, "endpoints"],
    ["get_subnet_endpoints", { netuid: 0 }, "endpoints"],
    ["list_subnet_endpoints", { netuid: 0 }, "endpoints"],
    ["list_surfaces", {}, "surfaces"],
    ["get_subnet_surfaces", { netuid: 0 }, "surfaces"],
    ["list_subnet_surfaces", { netuid: 0 }, "surfaces"],
  ] as const;
  for (const [name, base, key] of cases) {
    const values: Row[] = rows
      .slice(0, 3)
      .map((row) => ({ ...row, kind: "subtensor-rpc" }));
    const blob = { ...artifact(values), surfaces: values };
    const first = await mcp(
      name,
      { ...base, limit: 2, page_snapshot: "start" },
      blob,
    );
    assert.equal(first.result.isError, false, name);
    const content = first.result.structuredContent;
    assert.match(content.snapshot, /^v1\.[0-9a-f]{64}$/, name);
    assert.equal(content.total, 3, name);
    assert.equal(content[key].length, 2, name);
    const next = await mcp(
      name,
      {
        ...base,
        limit: 2,
        cursor: content.next_cursor,
        page_snapshot: content.snapshot,
      },
      blob,
    );
    assert.equal(
      next.result.structuredContent.snapshot,
      content.snapshot,
      name,
    );
    assert.deepEqual(
      next.result.structuredContent[key].map((row: Row) => row.id),
      [values[2].id],
      name,
    );
    const changed = {
      ...blob,
      [key]: values.map((row, i) =>
        i === 2 ? { ...row, latency_ms: 999 } : row,
      ),
    };
    const rejected = await mcp(
      name,
      { ...base, limit: 2, cursor: 2, page_snapshot: content.snapshot },
      changed,
    );
    assert.equal(rejected.result.isError, true, name);
    assert.equal(
      rejected.result.structuredContent.error.code,
      "catalog_restart_required",
      name,
    );
    assert.equal(
      rejected.result.structuredContent.error.parameter,
      "page_snapshot",
      name,
    );
    assert.deepEqual(
      rejected.result.structuredContent.error.catalog_paging,
      { reason: "catalog_changed" },
      name,
    );
    const invalid = await mcp(
      name,
      { ...base, page_snapshot: "invalid" },
      blob,
    );
    assert.equal(invalid.result.isError, true, name);
  }
});

test("MCP checked receipts cannot cross a provider, subnet or public route with identical rows", async () => {
  const blob = { ...artifact(rows.slice(0, 3)), surfaces: rows.slice(0, 3) };
  for (const [from, to] of [
    [
      ["list_provider_endpoints", { slug: "fixture" }],
      ["list_provider_endpoints", { slug: "another" }],
    ],
    [
      ["get_subnet_endpoints", { netuid: 0 }],
      ["list_subnet_endpoints", { netuid: 1 }],
    ],
    [
      ["list_endpoints", {}],
      ["list_rpc_endpoints", {}],
    ],
    [
      ["get_subnet_surfaces", { netuid: 0 }],
      ["list_subnet_surfaces", { netuid: 1 }],
    ],
  ] as const) {
    const first = await mcp(
      from[0],
      { ...from[1], limit: 2, page_snapshot: "start" },
      blob,
    );
    assert.equal(first.result.isError, false, from[0]);
    const rejected = await mcp(
      to[0],
      {
        ...to[1],
        limit: 2,
        cursor: 2,
        page_snapshot: first.result.structuredContent.snapshot,
      },
      blob,
    );
    assert.equal(rejected.result.isError, true, to[0]);
    assert.equal(
      rejected.result.structuredContent.error.code,
      "catalog_restart_required",
      to[0],
    );
  }
});

test("checked MCP errors distinguish missing catalogs, exceeded budgets and invalid controls", async () => {
  const missing = await mcp("list_endpoints", { page_snapshot: "start" }, {});
  assert.equal(
    missing.result.structuredContent.error.code,
    "artifact_unavailable",
  );
  assert.deepEqual(missing.result.structuredContent.error.catalog_paging, {
    reason: "catalog_unavailable",
  });
  const tooMany = await mcp(
    "list_endpoints",
    { page_snapshot: "start", limit: 1 },
    artifact(
      Array.from({ length: 5001 }, (_, i) => ({ ...rows[0], id: String(i) })),
    ),
  );
  assert.equal(
    tooMany.result.structuredContent.error.code,
    "catalog_budget_exceeded",
  );
  assert.match(
    tooMany.result.structuredContent.error.message,
    /Narrow filters/,
  );
  assert.equal(tooMany.result.structuredContent.endpoints, undefined);
  assert.throws(
    () =>
      catalogQueryUrl(
        new URL("https://mcp.internal/endpoints"),
        { page_snapshot: "bad" },
        () => "/api/v1/endpoints",
      ),
    { code: "invalid_params", parameter: "page_snapshot" },
  );
  assert.equal(
    catalogQueryError({ parameter: "cursor", message: "bad cursor" }).code,
    "invalid_params",
  );
  assert.deepEqual(catalogPageReceipt(undefined), {});
  assert.deepEqual(catalogPageReceipt({ snapshot: 3 }), {});
});

test("global JSON catalogs page by default and retain the full filtered total", async () => {
  const blob = {
    ...artifact(),
    candidates: rows,
    claims: rows,
    surfaces: rows,
  };
  for (const [path, key] of [
    ["/api/v1/candidates", "candidates"],
    ["/api/v1/endpoints", "endpoints"],
    ["/api/v1/evidence", "claims"],
    ["/api/v1/surfaces", "surfaces"],
  ] as const) {
    const env = envFor(blob);
    const first = await rest({}, path, env);
    assert.equal(first.response.status, 200, path);
    assert.equal(first.body.data[key].length, 100, path);
    assert.equal(first.body.meta.pagination.limit, 100, path);
    assert.equal(first.body.meta.pagination.total, rows.length, path);
    assert.equal(first.body.meta.pagination.next_cursor, 100, path);
    const next = first.response.headers
      .get("link")
      ?.match(/<([^>]+)>; rel="next"/);
    assert.ok(next, path);
    const response = await handleRequest(new Request(next[1]), env, {});
    assert.equal(response.status, 200, path);
    const body = (await response.json()) as Row;
    assert.equal(body.data[key][0].id, rows[100].id, path);
    assert.equal(body.meta.pagination.next_cursor, 200, path);

    const expanded = await rest({ limit: "300" }, path, env);
    assert.equal(expanded.body.data[key].length, 300, path);
    const tail = await rest({ cursor: "300" }, path, env);
    assert.equal(tail.body.data[key].length, 50, path);
    assert.equal(tail.body.meta.pagination.next_cursor, null, path);
    const scoped = await rest({}, path.replace("/v1/", "/v1/subnets/0/"), env);
    assert.equal(scoped.body.data[key].length, rows.length, path);
    assert.equal(scoped.body.meta.pagination.next_cursor, null, path);
  }
});

test("catalog default leaves CSV downloads and raw artifacts whole", async () => {
  const env = envFor();
  for (const [query, expected] of [
    ["", rows.length],
    ["&format=csv", rows.length],
    ["&format=csv&limit=2", 2],
    ["&format=csv&cursor=300", 50],
    ["&format=csv&page_snapshot=start", 100],
  ] as const) {
    const response = await handleRequest(
      new Request(`https://metagraph.sh/api/v1/endpoints?fields=id${query}`, {
        headers: { accept: "text/csv" },
      }),
      env,
      {},
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/csv/);
    assert.equal(
      (await response.text()).trim().split(/\r?\n/).length,
      expected + 1,
    );
  }
  const raw = await handleRequest(
    new Request("https://metagraph.sh/metagraph/endpoints.json"),
    env,
    {},
  );
  assert.equal(raw.status, 200);
  assert.equal(((await raw.json()) as Row).endpoints.length, rows.length);
});

test("all six REST catalog routes preserve checked links, projections, published formats and no-store", async () => {
  const values: Row[] = rows.slice(0, 3);
  const blob = { ...artifact(values), surfaces: values };
  for (const [path, key, operation] of [
    ["/api/v1/endpoints", "endpoints", "endpoints"],
    ["/api/v1/rpc/endpoints", "endpoints", "rpc-endpoints"],
    ["/api/v1/providers/fixture/endpoints", "endpoints", "provider-endpoints"],
    ["/api/v1/subnets/0/endpoints", "endpoints", "subnet-endpoints"],
    ["/api/v1/surfaces", "surfaces", "surfaces"],
    ["/api/v1/subnets/0/surfaces", "surfaces", "subnet-surfaces"],
  ] as const) {
    const env = envFor(blob);
    const first = await rest(
      { limit: "1", fields: "id", page_snapshot: "start" },
      path,
      env,
    );
    assert.equal(first.response.status, 200, path);
    const receipt = first.body.meta.pagination.snapshot;
    assert.match(receipt, /^v1\.[0-9a-f]{64}$/, path);
    assert.deepEqual(first.body.data[key], [{ id: values[0].id }], path);
    assert.equal(first.body.meta.pagination.total, 3, path);
    assert.equal(first.response.headers.get("cache-control"), "no-store", path);
    const next = await rest(
      { limit: "1", fields: "id", page_snapshot: receipt, cursor: "1" },
      path,
      env,
    );
    assert.deepEqual(next.body.data[key], [{ id: values[1].id }], path);
    assert.equal(next.body.meta.pagination.snapshot, receipt, path);
    const csv = await handleRequest(
      new Request(
        "https://metagraph.sh" +
          path +
          "?limit=1&fields=id&page_snapshot=start&format=csv",
      ),
      env,
      {},
    );
    assert.equal(csv.status, 200, path);
    assert.equal(csv.headers.get("cache-control"), "no-store", path);
    assert.match(
      csv.headers.get("link") ?? "",
      new RegExp(receipt.replace(".", "[.]")),
      path,
    );
    const declaration = API_ROUTES.find((entry) => entry.id === operation);
    assert.ok(declaration, operation);
    if (!declaration.csv_response) {
      assert.match(
        csv.headers.get("content-type") ?? "",
        /application\/json/,
        path,
      );
      const json = (await csv.json()) as Row;
      assert.equal(json.meta.pagination.snapshot, receipt, path);
      assert.deepEqual(json.data[key], [{ id: values[0].id }], path);
      continue;
    }
    assert.match(csv.headers.get("content-type") ?? "", /text\/csv/, path);
    const text = await csv.text();
    assert.ok(text.includes(String(values[0].id)), path);
    assert.ok(!text.includes(String(values[1].id)), path);
  }
});

test("checked endpoint routes hash effective health even when every observation stamp is unchanged", async () => {
  const stamp = new Date().toISOString();
  const values: Row[] = rows
    .slice(0, 3)
    .map((row, index) => ({ ...row, surface_id: `surface-${index}` }));
  const blob = artifact(values);
  for (const path of [
    "/api/v1/endpoints",
    "/api/v1/rpc/endpoints",
    "/api/v1/providers/fixture/endpoints",
    "/api/v1/subnets/0/endpoints",
  ]) {
    let changed = false;
    const env = {
      METAGRAPH_ARCHIVE: { get: async () => ({ json: async () => blob }) },
      METAGRAPH_CONTROL: {
        get: async (key: string) => {
          if (key === KV_HEALTH_META) return { last_run_at: stamp };
          const live = values.map((row, i) => ({
            id: row.id,
            surface_id: row.surface_id,
            netuid: 0,
            status: changed && i === 0 ? "failed" : "ok",
            last_checked: stamp,
            latency_ms: 1,
          }));
          if (key === KV_HEALTH_CURRENT)
            return { last_run_at: stamp, surfaces: live };
          if (key === KV_HEALTH_RPC_POOL)
            return { last_run_at: stamp, endpoints: live };
          return null;
        },
      },
    } as unknown as Env;
    const first = await rest(
      { limit: "1", fields: "id", page_snapshot: "start" },
      path,
      env,
    );
    assert.equal(first.response.status, 200, path);
    const receipt = first.body.meta.pagination.snapshot;
    changed = true;
    const next = await rest(
      { limit: "1", fields: "id", page_snapshot: receipt, cursor: "1" },
      path,
      env,
    );
    assert.equal(next.response.status, 400, path);
    assert.deepEqual(
      next.body.meta.catalog_paging,
      { reason: "catalog_changed" },
      path,
    );
    assert.equal(next.body.data, null, path);
  }
});
