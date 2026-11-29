// /mcp for an OAuth client-credentials caller (src/oauth-client-credentials.ts).
//
// The provider puts `{ oauthClientId, scope }` on ctx.props for a client token
// (tests/oauth-client-credentials.test.ts proves that end to end). This file
// pins what the MCP server does with it: the caller is authenticated without
// being an account, its token covers read-only tools and only the write tools
// its declaration names, and everything it does is attributed to the client.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
  handleMcpRequest,
  mcpToolPermittedForClient,
  toolCallNamesIn,
} from "../src/mcp-server.ts";
import { mockEnv, type Row } from "./row-type.ts";

const CLIENT = "automation-agent";
const READ_TOOL = "get_coverage";
const WRITE_TOOL = "write_subnet_surface";
const CREDENTIAL_TOOL = "list_surface_credentials";

function fixture() {
  const keyed = vi.fn(async (_options: { key: string }) => ({ success: true }));
  const anonymous = vi.fn(async (_options: { key: string }) => ({
    success: true,
  }));
  const dataPaths: string[] = [];
  const env = mockEnv({
    MCP_RATE_LIMITER: { limit: anonymous },
    MCP_RATE_LIMITER_KEYED: { limit: keyed },
    MCP_RATE_LIMITER_PAID: { limit: keyed },
    DATA_API: {
      fetch: async (request: Request) => {
        dataPaths.push(new URL(request.url).pathname);
        return Response.json({}, { status: 404 });
      },
    },
  } as Row);
  return { env, keyed, anonymous, dataPaths };
}

function client(scope: string[] = ["mcp:read"]) {
  const distinctIds: unknown[] = [];
  return {
    distinctIds,
    deps: {
      requireAuthentication: true,
      executionCtx: {
        waitUntil() {},
        props: { oauthClientId: CLIENT, scope },
      },
      recordMcpToolCallEvent: async (
        _env: unknown,
        _event: unknown,
        deps: { distinctId?: unknown },
      ) => {
        distinctIds.push(deps.distinctId);
        return true;
      },
    },
  };
}

function call(name: string, args: Row = {}, id = 1) {
  return {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  };
}

function post(body: unknown) {
  return new Request("https://api.metagraph.sh/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  // The read tool runs without an artifact reader here; its handler failure is
  // logged and is beside the point -- reaching the handler is what is tested.
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("toolCallNamesIn", () => {
  test("resolves the invoke bridges to the tools they run", () => {
    assert.deepEqual(
      toolCallNamesIn([
        call(READ_TOOL),
        call("invoke_tool", { name: WRITE_TOOL, arguments: {} }),
        call("invoke_read_tool", { name: READ_TOOL, arguments: {} }),
        call("invoke_tool", { arguments: {} }),
        { jsonrpc: "2.0", id: 9, method: "tools/list" },
      ]),
      [READ_TOOL, WRITE_TOOL, READ_TOOL],
    );
  });
});

describe("mcpToolPermittedForClient", () => {
  test("read-only tools need mcp:read; write tools their own scope", () => {
    assert.equal(mcpToolPermittedForClient(["mcp:read"], READ_TOOL), true);
    assert.equal(mcpToolPermittedForClient(["mcp:read"], WRITE_TOOL), false);
    assert.equal(mcpToolPermittedForClient(["mcp:read"], "invoke_tool"), false);
    assert.equal(
      mcpToolPermittedForClient(["mcp:read"], "invoke_read_tool"),
      true,
    );
    assert.equal(
      mcpToolPermittedForClient([`mcp:tool:${WRITE_TOOL}`], WRITE_TOOL),
      true,
    );
    assert.equal(
      mcpToolPermittedForClient([`mcp:tool:${WRITE_TOOL}`], READ_TOOL),
      false,
    );
    // An ordinary unknown name takes the closed-world read-only default, and
    // then fails as an unknown tool rather than as a scope refusal.
    assert.equal(mcpToolPermittedForClient(["mcp:read"], "no_such_tool"), true);
  });

  test("the credential store is never a client's, whatever its scope", () => {
    for (const name of [
      CREDENTIAL_TOOL,
      "store_surface_credential",
      "delete_surface_credential",
    ])
      assert.equal(
        mcpToolPermittedForClient(["mcp:read", `mcp:tool:${name}`], name),
        false,
      );
  });
});

describe("a client-credentials caller at /mcp", () => {
  test("is authenticated without an account, and served read-only tools", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    const c = client();
    const response = await handleMcpRequest(
      post(call(READ_TOOL)),
      f.env,
      c.deps,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      result: { structuredContent: { error?: { code?: string } } };
    };
    assert.notEqual(
      body.result.structuredContent.error?.code,
      "insufficient_scope",
    );
    // No person or account was looked up for it.
    assert.equal(
      f.dataPaths.some((path) => /github|keys/.test(path)),
      false,
    );
  });

  test("is rate-limited in a bucket of its own, on the keyed ceiling", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    await handleMcpRequest(post(call(READ_TOOL)), f.env, client().deps);
    assert.equal(f.anonymous.mock.calls.length, 0);
    assert.deepEqual(f.keyed.mock.calls[0]![0], {
      key: `mcp:oauth-client:oauth-client:${CLIENT}`,
    });
  });

  test("is refused when its own bucket is spent", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    f.keyed.mockResolvedValueOnce({ success: false });
    const response = await handleMcpRequest(
      post(call(READ_TOOL)),
      f.env,
      client().deps,
    );
    assert.equal(response.status, 429);
  });

  test("is attributed to the client, never to a person", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    const c = client();
    await handleMcpRequest(
      post([call(READ_TOOL, {}, 1), call(READ_TOOL, {}, 2)]),
      f.env,
      c.deps,
    );
    assert.deepEqual(c.distinctIds, [
      `oauth-client:${CLIENT}`,
      `oauth-client:${CLIENT}`,
    ]);
    const audit = log.mock.calls
      .map((args) => {
        try {
          return JSON.parse(String(args[0])) as Row;
        } catch {
          return null;
        }
      })
      .find((line) => line?.event === "mcp_oauth_client_request");
    assert.deepEqual(audit, {
      level: "info",
      event: "mcp_oauth_client_request",
      client_id: CLIENT,
      methods: ["tools/call"],
      tools: [READ_TOOL, READ_TOOL],
    });
  });

  test("is refused a write tool its token does not cover, with 403 insufficient_scope", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    for (const [body, scope] of [
      [call(WRITE_TOOL), `mcp:tool:${WRITE_TOOL}`],
      [
        call("invoke_tool", { name: WRITE_TOOL, arguments: {} }),
        `mcp:tool:${WRITE_TOOL}`,
      ],
      [
        call("invoke_read_tool", { name: WRITE_TOOL, arguments: {} }),
        `mcp:tool:${WRITE_TOOL}`,
      ],
      [
        [call(READ_TOOL, {}, 1), call(WRITE_TOOL, {}, 2)],
        `mcp:tool:${WRITE_TOOL}`,
      ],
    ] as const) {
      const response = await handleMcpRequest(post(body), f.env, client().deps);
      assert.equal(response.status, 403, JSON.stringify(body));
      assert.equal(response.headers.get("x-mcp-refusal"), "insufficient_scope");
      assert.equal(
        response.headers.get("www-authenticate"),
        `Bearer error="insufficient_scope", error_description="The token does not cover this request", scope="${scope}"`,
      );
      assert.match(
        ((await response.json()) as { error_description: string })
          .error_description,
        new RegExp(WRITE_TOOL),
      );
    }
  });

  test("is refused the credential store with 403, not an invitation to sign in", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    const response = await handleMcpRequest(
      post(call(CREDENTIAL_TOOL)),
      f.env,
      client(["mcp:read", `mcp:tool:${CREDENTIAL_TOOL}`]).deps,
    );
    assert.equal(response.status, 403);
    assert.match(
      response.headers.get("www-authenticate")!,
      new RegExp(`scope="mcp:tool:${CREDENTIAL_TOOL}"`),
    );
  });

  test("a token carrying only a write tool needs mcp:read for reads", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    for (const name of [READ_TOOL, "no_such_tool"]) {
      const response = await handleMcpRequest(
        post(call(name)),
        f.env,
        client([`mcp:tool:${WRITE_TOOL}`]).deps,
      );
      assert.equal(response.status, 403, name);
      assert.match(
        response.headers.get("www-authenticate")!,
        /scope="mcp:read"/,
      );
    }
  });

  test("needs mcp:read for every other method that reads data", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    const writeOnly = client([`mcp:tool:${WRITE_TOOL}`]).deps;
    for (const method of [
      "resources/read",
      "resources/subscribe",
      "completion/complete",
      "prompts/get",
    ]) {
      const response = await handleMcpRequest(
        post({ jsonrpc: "2.0", id: 1, method, params: {} }),
        f.env,
        writeOnly,
      );
      assert.equal(response.status, 403, method);
      assert.match(
        response.headers.get("www-authenticate")!,
        /scope="mcp:read"/,
      );
    }
    // Listing and lifecycle methods describe the server and stay open.
    for (const method of ["tools/list", "resources/list", "ping"]) {
      const response = await handleMcpRequest(
        post({ jsonrpc: "2.0", id: 1, method, params: {} }),
        f.env,
        writeOnly,
      );
      assert.notEqual(response.status, 403, method);
    }
    // With mcp:read, a resource read is not a scope refusal.
    const read = await handleMcpRequest(
      post({
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "metagraph://missing" },
      }),
      f.env,
      client().deps,
    );
    assert.notEqual(read.status, 403);
  });

  test("needs mcp:read for the event stream", async () => {
    const f = fixture();
    const stream = () =>
      new Request("https://api.metagraph.sh/mcp", {
        method: "GET",
        headers: { accept: "text/event-stream" },
      });
    const refused = await handleMcpRequest(
      stream(),
      f.env,
      client([`mcp:tool:${WRITE_TOOL}`]).deps,
    );
    assert.equal(refused.status, 403);
    assert.match(
      ((await refused.json()) as { error_description: string })
        .error_description,
      /the event stream/,
    );
    const allowed = await handleMcpRequest(stream(), f.env, client().deps);
    assert.notEqual(allowed.status, 403);
    await allowed.body?.cancel();
  });

  test("bounds the audit line to names the batch limit could serve", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    const long = `get_${"x".repeat(200)}`;
    await handleMcpRequest(
      post(Array.from({ length: 60 }, (_, i) => call(long, {}, i + 1))),
      f.env,
      client().deps,
    );
    const audit = log.mock.calls
      .map((args) => {
        try {
          return JSON.parse(String(args[0])) as Row;
        } catch {
          return null;
        }
      })
      .find((line) => line?.event === "mcp_oauth_client_request")!;
    const tools = audit.tools as string[];
    assert.ok(tools.length < 60);
    assert.ok(tools.every((name) => name.length === 64));
  });

  test("reaches a write tool its declaration names", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    const response = await handleMcpRequest(
      post(call(WRITE_TOOL, { surface_id: "missing", method: "POST" })),
      f.env,
      client(["mcp:read", `mcp:tool:${WRITE_TOOL}`]).deps,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      result: { structuredContent: { error?: { code?: string } } };
    };
    assert.notEqual(
      body.result.structuredContent.error?.code,
      "insufficient_scope",
    );
  });

  test("the dispatcher refuses an uncovered tool that no pre-check named", async () => {
    // A malformed invoke_tool envelope names no target, so the pre-dispatch
    // check has nothing to refuse; the dispatcher still does, because
    // invoke_tool itself is a write-capable bridge.
    vi.spyOn(console, "log").mockImplementation(() => {});
    const f = fixture();
    const response = await handleMcpRequest(
      post(call("invoke_tool", { arguments: {} })),
      f.env,
      client().deps,
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      result: {
        isError: boolean;
        structuredContent: { error: { code: string; message: string } };
      };
    };
    assert.equal(body.result.isError, true);
    assert.deepEqual(body.result.structuredContent.error, {
      code: "insufficient_scope",
      message: "This client's token does not cover invoke_tool.",
    });
  });

  test("a person's OAuth token is unaffected by client scopes", async () => {
    const f = fixture();
    const response = await handleMcpRequest(post(call(WRITE_TOOL)), f.env, {
      requireAuthentication: true,
      executionCtx: { waitUntil() {}, props: { accountId: 7 } },
    });
    assert.notEqual(
      response.headers.get("x-mcp-refusal"),
      "insufficient_scope",
    );
  });
});
