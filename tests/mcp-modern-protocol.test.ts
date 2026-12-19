import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  handleMcpRequest,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_PROTOCOL_VERSIONS,
  MCP_SERVER_INFO,
} from "../src/mcp-server.ts";
import type { Row } from "./row-type.ts";

const env = {} as unknown as Env;
const deps = {
  readArtifact: () => Promise.resolve(null),
  readHealthKv: () => Promise.resolve(null),
  executionCtx: { waitUntil() {} },
};

function modernRequest(
  method: string,
  params: Row = {},
  options: {
    id?: number | null;
    name?: string;
    headers?: Record<string, string>;
    meta?: Row;
    args?: Row;
  } = {},
) {
  const meta = options.meta ?? {
    "io.modelcontextprotocol/protocolVersion": MCP_MODERN_PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const body: Row = {
    jsonrpc: "2.0",
    method,
    params: { ...params, _meta: meta },
  };
  if (options.id !== null) body.id = options.id ?? 1;
  return new Request("https://api.metagraph.sh/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION,
      "mcp-method": method,
      ...(options.name ? { "mcp-name": options.name } : {}),
      ...(options.headers ?? {}),
    },
    body: JSON.stringify(body),
  });
}

async function call(request: Request) {
  const response = await handleMcpRequest(request, env, deps as never);
  const text = await response.text();
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as Row) : null,
  };
}

describe("MCP 2026-07-28 stateless transport", () => {
  test("server/discover advertises modern and legacy versions and caching", async () => {
    const { status, body } = await call(modernRequest("server/discover"));
    assert.equal(status, 200);
    const result = body!.result as Row;
    assert.equal(result.resultType, "complete");
    assert.equal(result.supportedVersions[0], MCP_MODERN_PROTOCOL_VERSION);
    for (const version of MCP_PROTOCOL_VERSIONS)
      assert.ok(result.supportedVersions.includes(version));
    assert.ok((result.capabilities as Row).tools);
    assert.deepEqual(
      (result._meta as Row)["io.modelcontextprotocol/serverInfo"],
      MCP_SERVER_INFO,
    );
    assert.equal(result.ttlMs, 300_000);
    assert.equal(result.cacheScope, "public");
  });

  test("tools/list and resources/list carry complete results with cache hints", async () => {
    const tools = await call(modernRequest("tools/list"));
    assert.equal(tools.status, 200);
    const toolsResult = tools.body!.result as Row;
    assert.equal(toolsResult.resultType, "complete");
    assert.ok(Array.isArray(toolsResult.tools));
    assert.equal(toolsResult.ttlMs, 300_000);
    assert.equal(toolsResult.cacheScope, "public");

    const resources = await call(modernRequest("resources/list"));
    assert.equal(resources.status, 200);
    const resourcesResult = resources.body!.result as Row;
    assert.equal(resourcesResult.resultType, "complete");
    assert.ok(Array.isArray(resourcesResult.resources));
    assert.equal(resourcesResult.ttlMs, 60_000);
    assert.equal(resourcesResult.cacheScope, "public");
  });

  test("tools/call returns a complete result and accepts base64 Mcp-Name", async () => {
    const request = modernRequest(
      "tools/call",
      { name: "search_tools", arguments: { query: "subnet" } },
      { name: "=?base64?c2VhcmNoX3Rvb2xz?=" },
    );
    const { status, body } = await call(request);
    assert.equal(status, 200);
    const result = body!.result as Row;
    assert.equal(result.resultType, "complete");
    assert.ok(Array.isArray(result.structuredContent?.tools));
  });

  test("input_required is promoted to the modern top-level result shape", async () => {
    const request = modernRequest(
      "tools/call",
      {
        name: "write_subnet_surface",
        arguments: { netuid: 1, surface_id: "x" },
      },
      {
        name: "write_subnet_surface",
        meta: {
          "io.modelcontextprotocol/protocolVersion":
            MCP_MODERN_PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
        },
      },
    );
    const { status, body } = await call(request);
    assert.equal(status, 200);
    const result = body!.result as Row;
    assert.equal(result.resultType, "input_required");
    assert.ok((result.inputRequests as Row).confirm_write);
  });

  test("rejects header/body mismatches, missing metadata, unknown methods and batches", async () => {
    const missingMethod = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "server/discover",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion":
                MCP_MODERN_PROTOCOL_VERSION,
            },
          },
        }),
      }),
      env,
      deps as never,
    );
    assert.equal(missingMethod.status, 400);
    assert.equal(((await missingMethod.json()) as Row).error?.code, -32020);

    const wrongName = await call(
      modernRequest(
        "tools/call",
        { name: "search_tools", arguments: { query: "x" } },
        { name: "get_contracts" },
      ),
    );
    assert.equal(wrongName.status, 400);
    assert.equal((wrongName.body!.error as Row).code, -32020);

    const missingName = await call(
      modernRequest("tools/call", {
        name: "search_tools",
        arguments: { query: "x" },
      }),
    );
    assert.equal(missingName.status, 400);

    const badBase64 = await call(
      modernRequest(
        "tools/call",
        { name: "search_tools", arguments: { query: "x" } },
        { name: "=?base64?***?=" },
      ),
    );
    assert.equal(badBase64.status, 400);

    const missingMeta = await call(
      modernRequest("tools/list", {}, { meta: {} }),
    );
    assert.equal(missingMeta.status, 400);
    assert.equal((missingMeta.body!.error as Row).code, -32020);

    const initialize = await call(modernRequest("initialize", {}));
    assert.equal(initialize.status, 404);
    assert.equal((initialize.body!.error as Row).code, -32601);

    const batch = await call(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION,
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 1,
            method: "server/discover",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion":
                  MCP_MODERN_PROTOCOL_VERSION,
              },
            },
          },
        ]),
      }),
    );
    assert.equal(batch.status, 400);

    const invalidBody = await call(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION,
        },
        body: JSON.stringify({ jsonrpc: "2.0" }),
      }),
    );
    assert.equal(invalidBody.status, 400);
    assert.equal((invalidBody.body!.error as Row).code, -32600);

    const headerlessModern = await call(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion":
                MCP_MODERN_PROTOCOL_VERSION,
            },
          },
        }),
      }),
    );
    assert.equal(headerlessModern.status, 400);
    assert.equal((headerlessModern.body!.error as Row).code, -32020);

    const batchBodyModern = await call(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 1,
            method: "server/discover",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion":
                  MCP_MODERN_PROTOCOL_VERSION,
              },
            },
          },
        ]),
      }),
    );
    assert.equal(batchBodyModern.status, 400);

    const badResource = await call(
      modernRequest(
        "resources/read",
        { uri: "metagraph://nope/invalid" },
        { name: "metagraph://nope/invalid" },
      ),
    );
    assert.equal(badResource.status, 200);
    assert.ok((badResource.body!.error as Row).code);

    const fullDiscover = await call(
      new Request("https://api.metagraph.sh/mcp?catalog=full", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION,
          "mcp-method": "server/discover",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "server/discover",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion":
                MCP_MODERN_PROTOCOL_VERSION,
            },
          },
        }),
      }),
    );
    assert.equal(fullDiscover.status, 200);
  });

  test("notifications return 202 and GET is not served on the modern transport", async () => {
    const notification = await call(
      modernRequest("tools/list", {}, { id: null }),
    );
    assert.equal(notification.status, 202);
    assert.equal(notification.body, null);

    const get = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "GET",
        headers: { "mcp-protocol-version": MCP_MODERN_PROTOCOL_VERSION },
      }),
      env,
      deps as never,
    );
    assert.equal(get.status, 405);
  });
});
