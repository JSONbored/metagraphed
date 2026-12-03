// The one full-catalog listing every live MCP probe shares, served here by a
// stand-in for the server that answers tools/list from this branch's own
// registry, per profile, exactly as src/mcp-server.ts does: the bare URL lists
// the discovery tools and `?catalog=full` lists everything.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  BRIDGE_TOOLS,
  catalogEndpoint,
  isCallableReadTool,
  listCatalogTools,
} from "../scripts/mcp-catalog.ts";
import { listLiveTools as listLatencyTools } from "../scripts/check-operation-latency.ts";
import { listMcpCatalog } from "../scripts/smoke-live-api.ts";
import {
  MCP_DISCOVERY_TOOL_NAMES,
  MCP_TOOLS,
  listToolDefinitions,
} from "../src/mcp-server.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

// Not the production origin, so the probe sends no credential and needs none.
const ENDPOINT = "https://mcp.test/mcp";

/** A server that lists by profile, paging the catalog `pageSize` at a time. */
function server(pageSize = Infinity) {
  const urls: string[] = [];
  const inits: RequestInit[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    inits.push(init ?? {});
    const request = JSON.parse(String(init?.body)) as Row;
    assert.equal(request.method, "tools/list");
    const tools = listToolDefinitions(
      url.searchParams.get("catalog") === "full" ? "full" : "discovery",
    ) as Row[];
    const start = Number(request.params?.cursor ?? 0);
    const end = start + pageSize;
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          tools: tools.slice(start, end),
          nextCursor: end < tools.length ? String(end) : null,
        },
      }),
    );
  }) as unknown as typeof fetch;
  return { urls, inits, fetchImpl };
}

describe("the shared full-catalog listing", () => {
  test("lists the whole catalog, every request at ?catalog=full", async () => {
    const { urls, fetchImpl } = server();
    const tools = await listCatalogTools(ENDPOINT, "mcp-conformance", {
      fetchImpl,
    });
    assert.equal(tools.length, listToolDefinitions("full").length);
    assert.ok(urls.length > 0);
    for (const url of urls) assert.equal(url, catalogEndpoint(ENDPOINT));
  });

  test("follows pagination to the end of the catalog", async () => {
    const { urls, fetchImpl } = server(50);
    const tools = await listCatalogTools(ENDPOINT, "mcp-conformance", {
      fetchImpl,
    });
    const full = listToolDefinitions("full") as Row[];
    assert.deepEqual(
      tools.map((t) => t.name),
      full.map((t) => t.name),
    );
    assert.equal(urls.length, Math.ceil(full.length / 50));
  });

  test("a tools/list error is thrown by name, never an empty catalog", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32603, message: "boom" },
        }),
      )) as unknown as typeof fetch;
    await assert.rejects(
      listCatalogTools(ENDPOINT, "mcp-conformance", { fetchImpl }),
      /tools\/list failed: .*boom/,
    );
  });

  test("a callable read tool is read-only and not a bridge", () => {
    const full = listToolDefinitions("full") as Row[];
    for (const tool of full) {
      assert.equal(
        isCallableReadTool(tool),
        !BRIDGE_TOOLS.has(tool.name) && tool.annotations?.readOnlyHint === true,
        tool.name,
      );
    }
    // A tool with no annotation is a write as far as a probe is concerned.
    assert.equal(isCallableReadTool({ name: "unannotated" }), false);
  });
});

describe("the latency sweep's MCP tools", () => {
  test("come from the full catalog: more than the discovery tools", async () => {
    const { urls, fetchImpl } = server();
    const tools = await listLatencyTools({ endpoint: ENDPOINT, fetchImpl });
    const names = new Set(tools.map((t) => t.name));
    const beyond = [...names].filter(
      (name) => !MCP_DISCOVERY_TOOL_NAMES.includes(name),
    );
    assert.ok(
      names.size > MCP_DISCOVERY_TOOL_NAMES.length,
      `the sweep sees ${names.size} tools, no more than the ${MCP_DISCOVERY_TOOL_NAMES.length} discovery tools`,
    );
    assert.ok(beyond.length > 0, "no tool beyond the discovery profile");
    for (const url of urls) assert.equal(url, catalogEndpoint(ENDPOINT));
  });

  test("the bare listing it replaced sees the discovery tools at most", () => {
    // The state in which the shared listing and the old one disagree, so the
    // test above cannot pass on a server that lists one profile for both.
    const bare = (listToolDefinitions("discovery") as Row[]).filter(
      isCallableReadTool,
    );
    assert.ok(bare.length <= MCP_DISCOVERY_TOOL_NAMES.length);
    assert.ok(bare.every((t) => MCP_DISCOVERY_TOOL_NAMES.includes(t.name)));
  });

  test("never times a write tool or a bridge", async () => {
    const { fetchImpl } = server();
    const tools = await listLatencyTools({ endpoint: ENDPOINT, fetchImpl });
    const full = new Map(
      (listToolDefinitions("full") as Row[]).map((t) => [t.name, t]),
    );
    const writes = [...full.values()]
      .filter((t) => t.annotations?.readOnlyHint !== true)
      .map((t) => t.name);
    assert.ok(writes.length > 0, "the registry has no write tool to exclude");
    for (const { name } of tools) {
      assert.ok(!BRIDGE_TOOLS.has(name), `${name} is a bridge`);
      assert.equal(
        full.get(name)?.annotations?.readOnlyHint,
        true,
        `${name} is not read-only`,
      );
    }
  });
});

describe("the live smoke's tool census", () => {
  test("reads the full catalog, so it can equal MCP_TOOLS again", async () => {
    const { urls, inits, fetchImpl } = server();
    const tools = await listMcpCatalog(
      "https://mcp.test",
      "mg_test",
      fetchImpl,
    );
    assert.equal(tools.length, MCP_TOOLS.length);
    assert.ok(tools.length > MCP_DISCOVERY_TOOL_NAMES.length);
    for (const url of urls)
      assert.equal(url, "https://mcp.test/mcp?catalog=full");
    for (const init of inits) {
      assert.equal(
        (init.headers as Record<string, string>).authorization,
        "Bearer mg_test",
      );
      // The smoke's key is a bearer too: it never follows a redirect.
      assert.equal(init.redirect, "error");
    }
  });
});
