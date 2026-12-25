import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import {
  POSTHOG_EXCEPTION_STORM_WINDOW_MS_ENV,
  POSTHOG_PROJECT_TOKEN_ENV,
  USAGE_EVENT_DISTINCT_ID,
  logTelemetryDeliveryFailure,
  recordExceptionEvent,
  recordMcpMissingCapabilityEvent,
  recordMcpTaskEvent,
  recordMcpToolCallEvent,
  recordMcpUnknownToolEvent,
  recordUsageEvent,
  usageEventProperties,
} from "../src/usage-telemetry.ts";
import {
  MCP_TOOLS,
  handleMcpRequest,
  listToolDefinitions,
  mcpMonotonicNow,
  mcpSafeErrorSummary,
  scheduleMcpRefusalEvent,
} from "../src/mcp-server.ts";
import type { Row } from "./row-type.ts";

const CONFIGURED_ENV = { [POSTHOG_PROJECT_TOKEN_ENV]: "phc_test_token" };
const SESSION = "11111111-2222-4333-8444-555555555555";

function makeDeps(extra: Row = {}) {
  return {
    readArtifact: (_env: Row, path: string) =>
      Promise.resolve({
        ok: true,
        data: { schema_version: 1, path },
        source: "test",
        storage_tier: "git",
      }),
    readHealthKv: () => Promise.resolve(null),
    executionCtx: { waitUntil: () => {} },
    ...extra,
  };
}

async function rpc(
  body: Row,
  options: {
    headers?: Record<string, string>;
    deps?: Row;
    env?: Row;
    session?: string | null;
  } = {},
) {
  const waited: Promise<unknown>[] = [];
  const response = await handleMcpRequest(
    new Request("https://api.metagraph.sh/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(options.session === null
          ? {}
          : { "mcp-session-id": options.session ?? SESSION }),
        ...options.headers,
      },
      body: JSON.stringify(body),
    }),
    (options.env ?? CONFIGURED_ENV) as unknown as Env,
    makeDeps({
      executionCtx: {
        waitUntil: (p: Promise<unknown>) => waited.push(p),
      },
      ...options.deps,
    }),
  );
  const text = await response.text();
  let parsedBody: Row | null;
  try {
    parsedBody = text ? (JSON.parse(text) as Row) : null;
  } catch {
    parsedBody = null;
  }
  return { response, body: parsedBody, waited };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("condition was not reached");
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function postingFetch(events: Row[]) {
  return (async (_url: unknown, init?: RequestInit) => {
    events.push(JSON.parse(String(init?.body ?? "{}")) as Row);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
}

describe("completion, progress and malformed envelopes", () => {
  test("completion/complete is a labelled protocol method, not unknown", async () => {
    const usage: Row[] = [];
    const { body } = await rpc(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "completion/complete",
        params: {
          ref: { type: "ref/prompt", name: "integrate_with_subnet" },
          argument: { name: "netuid", value: "1" },
        },
      },
      {
        deps: {
          recordUsageEvent: (_env: unknown, event: Row) => {
            usage.push(event);
            return true;
          },
        },
      },
    );
    assert.ok((body?.result as Row)?.completion);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].route, "mcp:completion/complete");
    assert.equal(usage[0].ok, true);
  });

  test("progress notifications are accepted and counted as known methods", async () => {
    const usage: Row[] = [];
    const { response } = await rpc(
      {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "p-1", progress: 1 },
      },
      {
        deps: {
          recordUsageEvent: (_env: unknown, event: Row) => {
            usage.push(event);
            return true;
          },
        },
      },
    );
    assert.equal(response.status, 202);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].route, "mcp:notifications/progress");
    assert.equal(usage[0].ok, true);
  });

  test("malformed JSON-RPC keeps its 200 reply and records invalid_request", async () => {
    const usage: Row[] = [];
    const request = await rpc(
      { jsonrpc: "2.0", id: 3, params: {} },
      {
        deps: {
          recordUsageEvent: (_env: unknown, event: Row) => {
            usage.push(event);
            return true;
          },
        },
      },
    );
    assert.equal(request.response.status, 200);
    assert.equal((request.body?.error as Row)?.code, -32600);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].route, "mcp:invalid_request");
    assert.equal(usage[0].ok, false);
    assert.equal(usage[0].errorCode, "invalid_request");

    const notification = await rpc(
      { jsonrpc: "2.0" },
      {
        deps: {
          recordUsageEvent: (_env: unknown, event: Row) => {
            usage.push(event);
            return true;
          },
        },
      },
    );
    assert.equal(notification.response.status, 202);
    assert.equal(usage.length, 2);
    assert.equal(usage[1].route, "mcp:invalid_request");
    assert.equal(usage[1].ok, false);
  });

  test("a mixed legacy batch still answers the valid member and records the malformed one", async () => {
    const usage: Row[] = [];
    const response = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { jsonrpc: "2.0", id: 2 },
        ]),
      }),
      CONFIGURED_ENV as unknown as Env,
      makeDeps({
        recordUsageEvent: (_env: unknown, event: Row) => {
          usage.push(event);
          return true;
        },
      }),
    );
    const body = (await response.json()) as Row[];
    assert.equal(response.status, 200);
    assert.equal(body.length, 2);
    const routes = usage.map((event) => event.route).sort();
    assert.deepEqual(routes, ["mcp:invalid_request", "mcp:ping"]);
  });
  test("malformed envelope telemetry carries client and auth tier when present", async () => {
    const usage: Row[] = [];
    const request = await rpc(
      { jsonrpc: "2.0", id: 3, params: {} },
      {
        headers: { "user-agent": "probe/1.0" },
        deps: {
          recordUsageEvent: (_env: unknown, event: Row) => {
            usage.push(event);
            return true;
          },
        },
      },
    );
    assert.equal(request.response.status, 200);
    assert.equal(usage.length, 1);
    assert.equal(usage[0].client, "probe");
    assert.equal(usage[0].authTier, "anonymous");
  });
});

describe("rich bounded unknown-tool events", () => {
  test("carry duration, outcome and redacted bounded payloads without raw names", async () => {
    const posted: Row[] = [];
    const ok = await recordMcpUnknownToolEvent(
      CONFIGURED_ENV,
      {
        toolName: "unregistered_tool",
        durationMs: 12.6,
        isError: true,
        errorCode: "unknown_tool",
        parameters: {
          credential: "secret-value-must-not-leak",
          huge: "y".repeat(9000),
          nested: { token: "another-secret" },
        },
        sessionId: "sess-1",
        clientName: "claude-code",
        clientVersion: "2.1.0",
        clientNameSource: "user_agent",
        authTier: "anonymous",
        timestampMs: 1_700_000_000_000,
      },
      { fetch: postingFetch(posted), distinctId: "github:octocat" },
    );
    assert.equal(ok, true);
    assert.equal(posted.length, 1);
    const event = posted[0];
    assert.equal(event.event, "$mcp_unknown_tool");
    const properties = event.properties as Row;
    assert.equal(properties.$mcp_tool_name, "unregistered_tool");
    assert.equal(Object.hasOwn(properties, "$mcp_requested_tool_name"), false);
    assert.equal(properties.$mcp_duration_ms, 13);
    assert.equal(properties.$mcp_is_error, true);
    assert.equal(properties.$mcp_error_code, "unknown_tool");
    assert.equal(properties.$mcp_error_type, "validation");
    assert.equal(properties.$mcp_source, "posthog_mcp_analytics");
    assert.equal(properties.$process_person_profile, true);
    assert.equal(properties.$session_id, "sess-1");
    const serialized = JSON.stringify(event);
    assert.equal(serialized.includes("secret-value-must-not-leak"), false);
    assert.equal(serialized.includes("another-secret"), false);
    assert.equal(serialized.includes("x".repeat(300)), false);
    assert.equal((properties.$mcp_parameters as Row).truncated, true);
    assert.ok(
      String((properties.$mcp_parameters as Row).preview).length <= 4096,
    );
    assert.ok(serialized.length < 100_000, "capture must remain bounded");

    const smallPosted: Row[] = [];
    await recordMcpUnknownToolEvent(
      CONFIGURED_ENV,
      {
        toolName: "unregistered_tool",
        parameters: {
          credential: "[REDACTED_SECRET_11_8fa0c8d3]",
          nested: { token: "[REDACTED_SECRET_12_94c0a1bd]" },
        },
      },
      { fetch: postingFetch(smallPosted) },
    );
    const smallProperties = smallPosted[0].properties as Row;
    assert.equal(
      Object.hasOwn(smallProperties, "$mcp_requested_tool_name"),
      false,
    );
    const small = smallProperties.$mcp_parameters as Row;
    assert.equal(small.credential, "[redacted]");
    assert.equal((small.nested as Row).token, "[redacted]");
  });

  test("covers error-message, response, suppression and missing-capability branches", async () => {
    const posted: Row[] = [];
    const fetch = postingFetch(posted);
    assert.equal(
      await recordMcpUnknownToolEvent(
        CONFIGURED_ENV,
        {
          toolName: "unregistered_tool",
          isError: true,
          errorMessage: "  bad args  ",
        },
        { fetch },
      ),
      true,
    );
    assert.equal(
      await recordMcpUnknownToolEvent(
        CONFIGURED_ENV,
        {
          toolName: "unregistered_tool",
          isError: true,
          errorCode: "   ",
          errorMessage: "",
        },
        { fetch },
      ),
      true,
    );
    assert.equal(
      await recordMcpUnknownToolEvent(
        CONFIGURED_ENV,
        {
          toolName: "unregistered_tool",
          isError: false,
          durationMs: 0,
          response: { ok: true },
          suppressedOccurrences: 5,
        },
        { fetch },
      ),
      true,
    );
    for (const suppressedOccurrences of [1.5, 0, -1]) {
      assert.equal(
        await recordMcpUnknownToolEvent(
          CONFIGURED_ENV,
          { toolName: "unregistered_tool", suppressedOccurrences },
          { fetch },
        ),
        true,
      );
    }
    const events = posted.map((event) => event.properties as Row);
    assert.equal(events[0].$mcp_error_code, undefined);
    assert.equal(events[0].$mcp_error_type, "validation");
    assert.equal(events[0].$mcp_error_message, "bad args");
    assert.equal(events[1].$mcp_error_code, undefined);
    assert.equal(events[1].$mcp_error_message, undefined);
    assert.equal(events[1].$mcp_error_type, "internal");
    assert.equal(events[2].$mcp_duration_ms, 0);
    assert.deepEqual(events[2].$mcp_response, { ok: true });
    assert.equal(events[2].suppressed_occurrences, 5);
    assert.equal(events[2].$mcp_is_error, false);
    for (let index = 3; index < 6; index += 1) {
      assert.equal(
        Object.hasOwn(events[index], "suppressed_occurrences"),
        false,
      );
    }
    const missingPosted: Row[] = [];
    assert.equal(
      await recordMcpMissingCapabilityEvent(CONFIGURED_ENV, null as never, {
        fetch: postingFetch(missingPosted),
      }),
      false,
    );
    assert.deepEqual(missingPosted, []);
  });

  test("arbitrary unknown names cannot create a requested-name property", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      const names = [
        "phc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        `missing_${"x".repeat(1000)}`,
        "arbitrary-tool-name-with-no-bucket",
      ];
      for (const name of names) {
        const waited: Promise<unknown>[] = [];
        await handleMcpRequest(
          new Request("https://api.metagraph.sh/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "mcp-session-id": SESSION,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: {} },
            }),
          }),
          CONFIGURED_ENV as unknown as Env,
          makeDeps({
            executionCtx: {
              waitUntil: (p: Promise<unknown>) => waited.push(p),
            },
          }),
        );
        await Promise.all(waited);
      }
      const unknowns = posted.filter(
        (event) => event.event === "$mcp_unknown_tool",
      );
      assert.equal(unknowns.length, names.length);
      for (let index = 0; index < unknowns.length; index += 1) {
        const event = unknowns[index];
        const properties = event.properties as Row;
        assert.equal(properties.$mcp_tool_name, "unregistered_tool");
        assert.equal(
          Object.hasOwn(properties, "$mcp_requested_tool_name"),
          false,
        );
        assert.equal(properties.$mcp_is_error, true);
        assert.equal(properties.$mcp_error_code, "unknown_tool");
        assert.equal(typeof properties.$mcp_duration_ms, "number");
        assert.equal(
          JSON.stringify(event).includes(names[index]),
          false,
          "the caller-supplied name must not appear anywhere on the event",
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("pre-dispatch refusal identity and suppression accounting", () => {
  test("the wire event carries resolved identity, error classification and suppression", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      const env = {
        [POSTHOG_PROJECT_TOKEN_ENV]: "phc_test_token",
        [POSTHOG_EXCEPTION_STORM_WINDOW_MS_ENV]: "1000",
      } as unknown as Env;
      const scheduled: Promise<unknown>[] = [];
      const request = new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: {
          "user-agent": "probe/1.0",
          "mcp-session-id": "sess-1",
          authorization: "Bearer super-secret-token",
        },
      });
      const deps = {
        executionCtx: {
          waitUntil: (p: Promise<unknown>) => scheduled.push(p),
        },
      };
      const fire = (at: number) =>
        scheduleMcpRefusalEvent(
          request,
          env,
          deps,
          new Response("no", { status: 429 }),
          at,
          { authTier: "free", accountId: "42" },
        );
      fire(0);
      fire(10);
      fire(1000);
      await Promise.all(scheduled);

      const usage = posted.filter((event) => event.event === "usage_event");
      const refusals = posted.filter(
        (event) => event.event === "mcp_request_refused",
      );
      assert.equal(usage.length, 2);
      assert.equal(refusals.length, 2);
      assert.equal(usage[0].distinct_id, "account:42");
      assert.equal(
        (usage[0].properties as Row).auth_tier,
        "free",
        "resolved auth tier reaches the usage event",
      );
      assert.equal((usage[0].properties as Row).status_class, "4xx");
      assert.equal((usage[0].properties as Row).error_code, "rate_limited");
      assert.equal(
        Object.hasOwn(usage[0].properties as Row, "suppressed_occurrences"),
        false,
      );
      assert.equal(
        (usage[1].properties as Row).suppressed_occurrences,
        1,
        "suppressed count is emitted on the wire on the next window",
      );
      assert.equal(refusals[0].distinct_id, "account:42");
      const refusalProperties = refusals[0].properties as Row;
      assert.equal(refusalProperties.$mcp_auth_tier, "free");
      assert.equal(refusalProperties.$mcp_error_code, "rate_limited");
      assert.equal(refusalProperties.$mcp_error_type, "rate_limited");
      assert.equal(refusalProperties.$mcp_error_status, 429);
      assert.equal(refusalProperties.$session_id, "sess-1");
      assert.equal(refusalProperties.$process_person_profile, true);
      assert.equal(
        Object.hasOwn(refusalProperties, "suppressed_occurrences"),
        false,
      );
      assert.equal(refusals[1].properties.suppressed_occurrences, 1);
      assert.equal(
        JSON.stringify(posted).includes("super-secret-token"),
        false,
        "authorization credentials never leak into refusal telemetry",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("real refusals resolve session identity and anonymous tier without hashing a missing address", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      const waited: Promise<unknown>[] = [];
      const response = await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "mcp-session-id": SESSION,
          },
          body: "{not json",
        }),
        CONFIGURED_ENV as unknown as Env,
        makeDeps({
          executionCtx: {
            waitUntil: (p: Promise<unknown>) => waited.push(p),
          },
        }),
      );
      await Promise.all(waited);
      assert.equal(response.status, 400);
      const refusal = posted.find(
        (event) => event.event === "mcp_request_refused",
      );
      assert.ok(refusal);
      assert.equal(refusal.distinct_id, `mcp-session:${SESSION}`);
      const properties = refusal.properties as Row;
      assert.equal(properties.$mcp_auth_tier, "anonymous");
      assert.equal(properties.$mcp_error_code, "invalid_json");
      assert.equal(properties.$session_id, SESSION);
      assert.equal(properties.$process_person_profile, false);
      const usage = posted.find((event) => event.event === "usage_event");
      assert.ok(usage);
      assert.equal(usage.distinct_id, `mcp-session:${SESSION}`);
      assert.equal((usage.properties as Row).auth_tier, "anonymous");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("an invalid session header is not promoted to identity or session", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      const waited: Promise<unknown>[] = [];
      await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "mcp-session-id": "not a valid session id",
          },
          body: "{not json",
        }),
        CONFIGURED_ENV as unknown as Env,
        makeDeps({
          executionCtx: {
            waitUntil: (p: Promise<unknown>) => waited.push(p),
          },
        }),
      );
      await Promise.all(waited);
      const refusal = posted.find(
        (event) => event.event === "mcp_request_refused",
      );
      assert.ok(refusal);
      assert.equal(
        Object.hasOwn(refusal.properties as Row, "$session_id"),
        false,
      );
      assert.equal(refusal.distinct_id, "metagraphed-worker");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  test("refusal identity resolution covers oauth clients and salted anonymous addresses", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      const run = async (request: Request, env: Row, identity: Row = {}) => {
        const scheduled: Promise<unknown>[] = [];
        scheduleMcpRefusalEvent(
          request,
          env as unknown as Env,
          {
            executionCtx: {
              waitUntil: (p: Promise<unknown>) => scheduled.push(p),
            },
          },
          new Response("no", { status: 418 }),
          Date.now(),
          identity as never,
        );
        await Promise.all(scheduled);
      };
      await run(
        new Request("https://api.metagraph.sh/mcp", { method: "POST" }),
        CONFIGURED_ENV,
        { oauthClientId: "client-1" },
      );
      const oauthUsage = posted.find((event) => event.event === "usage_event");
      assert.ok(oauthUsage);
      assert.equal(oauthUsage.distinct_id, "oauth-client:client-1");

      const salted = {
        ...CONFIGURED_ENV,
        USAGE_DISTINCT_ID_SALT: "test-salt",
      };
      for (const withSession of [true, false]) {
        const headers = new Headers();
        headers.set("cf-connecting-ip", "203.0.113.5");
        if (withSession) headers.set("mcp-session-id", "sess-1");
        const before = posted.length;
        await run(
          new Request("https://api.metagraph.sh/mcp", {
            method: "POST",
            headers,
          }),
          salted,
        );
        const fresh = posted.slice(before);
        const usage = fresh.find((event) => event.event === "usage_event");
        const refusal = fresh.find(
          (event) => event.event === "mcp_request_refused",
        );
        assert.ok(usage);
        assert.ok(refusal);
        assert.match(String(usage.distinct_id), /^ip:[0-9a-f]{16}$/);
        assert.equal(refusal.distinct_id, usage.distinct_id);
      }

      const beforeNoIp = posted.length;
      await run(
        new Request("https://api.metagraph.sh/mcp", { method: "POST" }),
        salted,
      );
      const noIpUsage = posted
        .slice(beforeNoIp)
        .find((event) => event.event === "usage_event");
      assert.ok(noIpUsage);
      assert.equal(noIpUsage.distinct_id, USAGE_EVENT_DISTINCT_ID);

      const asyncScheduled: Promise<unknown>[] = [];
      scheduleMcpRefusalEvent(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: { "cf-connecting-ip": "203.0.113.5" },
        }),
        salted as unknown as Env,
        {
          executionCtx: {
            waitUntil: (p: Promise<unknown>) => asyncScheduled.push(p),
          },
          recordUsageEvent: () => Promise.reject(new Error("posthog down")),
          recordMcpToolCallEvent: () => true,
        },
        new Response("no", { status: 418 }),
      );
      assert.deepEqual(await Promise.all(asyncScheduled), [false, true]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("production input_required flow", () => {
  const capabilityMeta = {
    "io.modelcontextprotocol/clientCapabilities": {
      elicitation: { form: {} },
    },
  };
  const writeArgs = {
    surface_id: "sn-1-example",
    path: "/v1/items",
    method: "POST",
    body: { name: "example" },
  };

  function writeCall(extra: Row = {}) {
    return {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "write_subnet_surface",
        arguments: writeArgs,
        _meta: capabilityMeta,
        ...extra,
      },
    };
  }

  test("asks for confirmation, does not write, then accepts the retry", async () => {
    const tool = MCP_TOOLS.find(
      (entry) => entry.name === "write_subnet_surface",
    );
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockResolvedValue({
      written: true,
    });
    try {
      const inputRequired: Row[] = [];
      const toolCalls: Row[] = [];
      const usage: Row[] = [];
      const deps = {
        recordMcpInputRequiredEvent: (_env: unknown, event: Row) => {
          inputRequired.push(event);
          return true;
        },
        recordMcpToolCallEvent: (_env: unknown, event: Row) => {
          toolCalls.push(event);
          return true;
        },
        recordUsageEvent: (_env: unknown, event: Row) => {
          usage.push(event);
          return true;
        },
      };

      const first = await rpc(writeCall(), { deps });
      assert.equal(handler.mock.calls.length, 0);
      const firstResult = first.body?.result as Row;
      assert.equal(firstResult.isError, false);
      assert.equal(
        (firstResult.structuredContent as Row).resultType,
        "input_required",
      );
      const requests = (firstResult.structuredContent as Row)
        .inputRequests as Row;
      assert.equal(
        ((requests.confirm_write as Row).params as Row).mode,
        "form",
      );
      assert.equal(
        (requests.confirm_write as Row).method,
        "elicitation/create",
      );
      assert.equal(inputRequired.length, 1);
      assert.equal(toolCalls.length, 0);
      assert.equal(usage.length, 0);
      assert.equal(
        JSON.stringify(firstResult.content).includes("conversation_id"),
        false,
      );

      const retry = await rpc(
        writeCall({
          inputResponses: {
            confirm_write: { action: "accept", content: { confirm: true } },
          },
        }),
        { deps },
      );
      assert.equal(handler.mock.calls.length, 1);
      const retryResult = retry.body?.result as Row;
      assert.equal(retryResult.isError, false);
      assert.deepEqual(retryResult.structuredContent, { written: true });
      assert.equal(inputRequired.length, 1, "retry is a completed tool call");
      assert.equal(toolCalls.length, 1);
      assert.equal(toolCalls[0].isError, false);
      assert.deepEqual(toolCalls[0].inputResponses, {
        confirm_write: { action: "accept" },
      });
      assert.equal(usage.length, 1);
      assert.equal(usage[0].mcpTool, "write_subnet_surface");
      assert.equal(usage[0].ok, true);
    } finally {
      handler.mockRestore();
    }
  });

  test("the real production round posts canonical PostHog events without answers", async () => {
    const tool = MCP_TOOLS.find(
      (entry) => entry.name === "write_subnet_surface",
    );
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockResolvedValue({
      written: true,
      body: "provider sentinel",
    });
    const originalFetch = globalThis.fetch;
    const posted: Row[] = [];
    globalThis.fetch = postingFetch(posted);
    try {
      const create = async (extra: Row = {}) => {
        const waited: Promise<unknown>[] = [];
        const response = await handleMcpRequest(
          new Request("https://api.metagraph.sh/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "mcp-session-id": SESSION,
            },
            body: JSON.stringify(writeCall(extra)),
          }),
          CONFIGURED_ENV as unknown as Env,
          makeDeps({
            executionCtx: {
              waitUntil: (p: Promise<unknown>) => waited.push(p),
            },
          }),
        );
        await Promise.all(waited);
        return (await response.json()) as Row;
      };
      const first = await create();
      assert.equal(
        ((first.result as Row).structuredContent as Row).resultType,
        "input_required",
      );
      const round = posted.find(
        (event) => event.event === "$mcp_input_required",
      );
      assert.ok(round);
      assert.equal(
        posted.some((event) => event.event === "$mcp_tool_call"),
        false,
      );
      const roundProperties = round.properties as Row;
      assert.equal(roundProperties.$mcp_tool_name, "write_subnet_surface");
      assert.equal(roundProperties.$mcp_source, "posthog_mcp_analytics");
      assert.equal(roundProperties.$mcp_interface, "mcp");
      assert.equal(roundProperties.$session_id, SESSION);
      assert.deepEqual(roundProperties.$mcp_input_request_methods, [
        "elicitation/create",
      ]);
      assert.equal(
        ((roundProperties.$mcp_input_requests as Row).confirm_write as Row)
          .method,
        "elicitation/create",
      );
      assert.ok(
        Array.isArray(roundProperties.$mcp_client_capabilities) &&
          roundProperties.$mcp_client_capabilities.includes("elicitation.form"),
      );
      assert.equal(
        (roundProperties.$mcp_parameters as Row).surface_id,
        "sn-1-example",
      );
      assert.equal(roundProperties.$process_person_profile, false);

      posted.length = 0;
      await create({
        arguments: {
          ...writeArgs,
          body: { name: "caller sentinel" },
          context: "intent sentinel",
        },
        inputResponses: {
          confirm_write: {
            action: "accept",
            content: { confirm: true, note: "private note text" },
          },
        },
      });
      const retry = posted.find((event) => event.event === "$mcp_tool_call");
      assert.ok(retry);
      assert.equal(
        posted.some((event) => event.event === "$mcp_input_required"),
        false,
      );
      const retryProperties = retry.properties as Row;
      assert.deepEqual(retryProperties.$mcp_parameters, {
        surface_id: writeArgs.surface_id,
        method: "POST",
      });
      assert.doesNotMatch(JSON.stringify(posted), /sentinel/);
      assert.deepEqual(retryProperties.$mcp_input_responses, {
        confirm_write: { action: "accept" },
      });
      assert.equal(
        JSON.stringify(posted).includes("private note text"),
        false,
        "elicitation content is never captured",
      );
      assert.equal(handler.mock.calls.length, 1);
    } finally {
      globalThis.fetch = originalFetch;
      handler.mockRestore();
    }
  });

  test("URL-only elicitation capability still gets the confirmation round", async () => {
    const tool = MCP_TOOLS.find(
      (entry) => entry.name === "write_subnet_surface",
    );
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockResolvedValue({
      written: true,
    });
    try {
      const inputRequired: Row[] = [];
      const { body } = await rpc(
        writeCall({
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {
              elicitation: { url: {} },
            },
          },
        }),
        {
          deps: {
            recordMcpInputRequiredEvent: (_env: unknown, event: Row) => {
              inputRequired.push(event);
              return true;
            },
            recordMcpToolCallEvent: () => true,
            recordUsageEvent: () => true,
          },
        },
      );
      assert.equal(handler.mock.calls.length, 0);
      assert.equal(
        ((body?.result as Row).structuredContent as Row).resultType,
        "input_required",
      );
      assert.equal(inputRequired.length, 1);
    } finally {
      handler.mockRestore();
    }
  });

  test("decline and cancel never execute the write", async () => {
    const tool = MCP_TOOLS.find(
      (entry) => entry.name === "write_subnet_surface",
    );
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockResolvedValue({
      written: true,
    });
    try {
      for (const action of ["decline", "cancel"]) {
        const inputRequired: Row[] = [];
        const toolCalls: Row[] = [];
        const { body } = await rpc(
          writeCall({
            inputResponses: { confirm_write: { action } },
          }),
          {
            deps: {
              recordMcpInputRequiredEvent: (_env: unknown, event: Row) => {
                inputRequired.push(event);
                return true;
              },
              recordMcpToolCallEvent: (_env: unknown, event: Row) => {
                toolCalls.push(event);
                return true;
              },
              recordUsageEvent: () => true,
            },
          },
        );
        assert.equal(handler.mock.calls.length, 0);
        const result = body?.result as Row;
        assert.equal(result.isError, true);
        assert.equal(
          ((result.structuredContent as Row).error as Row).code,
          "confirmation_declined",
        );
        assert.equal(inputRequired.length, 0);
        assert.equal(toolCalls.length, 1);
        assert.equal(toolCalls[0].isError, true);
        assert.equal(toolCalls[0].errorCode, "confirmation_declined");
      }
    } finally {
      handler.mockRestore();
    }
  });

  test("unknown or missing actions ask again and clients without elicitation keep the old flow", async () => {
    const tool = MCP_TOOLS.find(
      (entry) => entry.name === "write_subnet_surface",
    );
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockResolvedValue({
      written: true,
    });
    try {
      const inputRequired: Row[] = [];
      const asksAgain = await rpc(
        writeCall({
          inputResponses: { confirm_write: { action: "maybe" } },
        }),
        {
          deps: {
            recordMcpInputRequiredEvent: (_env: unknown, event: Row) => {
              inputRequired.push(event);
              return true;
            },
            recordMcpToolCallEvent: () => true,
            recordUsageEvent: () => true,
          },
        },
      );
      assert.equal(handler.mock.calls.length, 0);
      assert.equal(
        ((asksAgain.body?.result as Row).structuredContent as Row).resultType,
        "input_required",
      );
      assert.equal(inputRequired.length, 1);

      const noCapability = await rpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "write_subnet_surface",
            arguments: writeArgs,
          },
        },
        {
          deps: {
            recordMcpToolCallEvent: () => true,
            recordUsageEvent: () => true,
          },
        },
      );
      assert.equal(handler.mock.calls.length, 1);
      assert.deepEqual((noCapability.body?.result as Row).structuredContent, {
        written: true,
      });
    } finally {
      handler.mockRestore();
    }
  });
});

describe("task lifecycle correlation and native late delivery", () => {
  test("correlates task ID, status, durations and final tool outcome", async () => {
    const tool = MCP_TOOLS.find((entry) => entry.name === "get_contracts");
    assert.ok(tool);
    const run = deferred<Row>();
    const handler = vi.spyOn(tool, "handler").mockReturnValue(run.promise);
    try {
      const taskEvents: Row[] = [];
      const toolEvents: Row[] = [];
      const usage: Row[] = [];
      let nativeFinished = false;
      const scheduled: Promise<unknown>[] = [];
      const executionCtx = {
        waitUntil: (p: Promise<unknown>) => {
          if (nativeFinished) throw new Error("Native invocation has finished");
          scheduled.push(p);
        },
      };
      const deps = {
        executionCtx,
        recordMcpTaskEvent: (_env: unknown, event: Row) => {
          taskEvents.push(event);
          return true;
        },
        recordMcpToolCallEvent: (_env: unknown, event: Row) => {
          toolEvents.push(event);
          return true;
        },
        recordUsageEvent: (_env: unknown, event: Row) => {
          usage.push(event);
          return true;
        },
      };
      const created = await rpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_contracts",
            arguments: {},
            task: { ttl: 60_000 },
          },
        },
        { deps },
      );
      const task = (created.body?.result as Row).task as Row;
      assert.equal(task.status, "working");
      assert.equal(taskEvents.length, 1);
      assert.equal(taskEvents[0].phase, "created");
      assert.equal(taskEvents[0].taskId, task.taskId);
      assert.equal(taskEvents[0].toolName, "get_contracts");
      assert.equal(taskEvents[0].status, "working");
      assert.equal(taskEvents[0].ownerScope, "session");

      // The HTTP response is complete and its native invocation has finished
      // before the background tool call returns.
      nativeFinished = true;
      run.resolve({ contracts: [{ slug: "example" }] });
      await waitFor(() =>
        taskEvents.some((event) => event.phase === "settled"),
      );
      const settled = taskEvents.find((event) => event.phase === "settled")!;
      assert.equal(settled.taskId, task.taskId);
      assert.equal(settled.status, "completed");
      assert.equal(settled.isError, false);
      assert.ok(settled.queueDurationMs >= 0);
      assert.ok(settled.resultDurationMs >= 0);
      assert.ok(settled.elapsedMs >= 0);
      assert.equal(toolEvents.length, 1);
      assert.equal(toolEvents[0].toolName, "get_contracts");
      assert.equal(toolEvents[0].taskId, task.taskId);
      assert.equal(toolEvents[0].isError, false);
      assert.equal(usage.length, 1);
      assert.equal(usage[0].taskId, task.taskId);

      const resultResponse = await rpc(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tasks/result",
          params: { taskId: task.taskId },
        },
        { deps },
      );
      const result = resultResponse.body?.result as Row;
      assert.deepEqual(result.structuredContent, {
        contracts: [{ slug: "example" }],
      });
      const resultEvent = taskEvents.find((event) => event.phase === "result")!;
      assert.equal(resultEvent.taskId, task.taskId);
      assert.equal(resultEvent.status, "completed");
      assert.equal(resultEvent.isError, false);
      assert.ok(resultEvent.resultWaitMs >= 0);
      assert.equal(toolEvents.length, 1, "no duplicate tool-call event");
      const drained = await Promise.allSettled(scheduled);
      assert.ok(
        drained.every((entry) => entry.status === "fulfilled"),
        "the task invocation holds only the store settlement promise",
      );
    } finally {
      handler.mockRestore();
    }
  });

  test("a never-settling telemetry recorder cannot hold task settlement or waitUntil", async () => {
    const tool = MCP_TOOLS.find((entry) => entry.name === "get_contracts");
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockResolvedValue({
      contracts: [{ slug: "example" }],
    });
    try {
      const waited: Promise<unknown>[] = [];
      const deps = {
        executionCtx: {
          waitUntil: (p: Promise<unknown>) => waited.push(p),
        },
        recordMcpTaskEvent: () => new Promise(() => {}),
        recordMcpToolCallEvent: () => true,
        recordMcpInputRequiredEvent: () => true,
        recordUsageEvent: () => true,
      };
      const created = await rpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_contracts",
            arguments: {},
            task: { ttl: 60_000 },
          },
        },
        { deps },
      );
      const taskId = ((created.body?.result as Row).task as Row).taskId;
      assert.equal(typeof taskId, "string");
      await Promise.all(waited);
      const result = await rpc(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tasks/result",
          params: { taskId },
        },
        { deps },
      );
      assert.deepEqual((result.body?.result as Row).structuredContent, {
        contracts: [{ slug: "example" }],
      });
    } finally {
      handler.mockRestore();
    }
  });

  test("rejecting and throwing task recorders cannot hold task settlement", async () => {
    const tool = MCP_TOOLS.find((entry) => entry.name === "get_contracts");
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockResolvedValue({
      contracts: [],
    });
    try {
      const recorders = [
        () => Promise.reject(new Error("posthog down")),
        () => {
          throw new Error("recorder threw");
        },
      ];
      for (const recordMcpTaskEvent of recorders) {
        const deps = {
          recordMcpTaskEvent,
          recordMcpToolCallEvent: () => true,
          recordUsageEvent: () => true,
          executionCtx: { waitUntil: () => {} },
        };
        const created = await rpc(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "get_contracts",
              arguments: {},
              task: { ttl: 60_000 },
            },
          },
          { deps },
        );
        const taskId = ((created.body?.result as Row).task as Row).taskId;
        const result = await rpc(
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tasks/result",
            params: { taskId },
          },
          { deps },
        );
        assert.deepEqual((result.body?.result as Row).structuredContent, {
          contracts: [],
        });
      }
    } finally {
      handler.mockRestore();
    }
  });

  test("cancellation records its status and the eventual tool outcome once", async () => {
    const tool = MCP_TOOLS.find((entry) => entry.name === "search_tools");
    assert.ok(tool);
    const run = deferred<Row>();
    const handler = vi.spyOn(tool, "handler").mockReturnValue(run.promise);
    try {
      const taskEvents: Row[] = [];
      const deps = {
        recordMcpTaskEvent: (_env: unknown, event: Row) => {
          taskEvents.push(event);
          return true;
        },
        recordMcpToolCallEvent: () => true,
        recordUsageEvent: () => true,
      };
      const created = await rpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "search_tools",
            arguments: { query: "subnet", context: "private search sentinel" },
            task: { ttl: 60_000 },
          },
        },
        { deps },
      );
      const taskId = ((created.body?.result as Row).task as Row).taskId;
      const cancelStarted = Date.now();
      const cancelled = await rpc(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tasks/cancel",
          params: { taskId },
        },
        { deps },
      );
      assert.equal((cancelled.body?.result as Row).status, "cancelled");
      const cancelEvent = taskEvents.find(
        (event) => event.phase === "cancelled",
      )!;
      assert.equal(cancelEvent.taskId, taskId);
      assert.equal(cancelEvent.status, "cancelled");
      assert.equal(cancelEvent.cancelledWhileRunning, true);

      run.reject(
        Object.assign(new Error("gone"), {
          toolError: true,
          code: "not_found",
        }),
      );
      await waitFor(() =>
        taskEvents.some((event) => event.phase === "settled"),
      );
      const settled = taskEvents.find((event) => event.phase === "settled")!;
      assert.equal(settled.status, "cancelled");
      assert.ok(Number(cancelEvent.timestampMs) >= cancelStarted);
      assert.ok(Number(settled.timestampMs) >= Number(cancelEvent.timestampMs));
      assert.doesNotMatch(
        JSON.stringify(taskEvents),
        /private search sentinel/,
      );
      assert.equal(settled.isError, true);
      assert.equal(settled.errorCode, "not_found");

      const result = await rpc(
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tasks/result",
          params: { taskId },
        },
        { deps },
      );
      assert.equal((result.body?.error as Row)?.code, -32602);
      assert.equal(
        taskEvents.some((event) => event.phase === "result"),
        false,
        "a rejected tasks/result must not emit a native task event",
      );
    } finally {
      handler.mockRestore();
    }
  });

  test("a task whose tool result is input_required keeps that status", async () => {
    const tool = MCP_TOOLS.find(
      (entry) => entry.name === "write_subnet_surface",
    );
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockResolvedValue({
      written: true,
    });
    try {
      const taskEvents: Row[] = [];
      const toolEvents: Row[] = [];
      const deps = {
        recordMcpTaskEvent: (_env: unknown, event: Row) => {
          taskEvents.push(event);
          return true;
        },
        recordMcpToolCallEvent: (_env: unknown, event: Row) => {
          toolEvents.push(event);
          return true;
        },
        recordMcpInputRequiredEvent: () => true,
        recordUsageEvent: () => true,
      };
      const created = await rpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "write_subnet_surface",
            arguments: {
              surface_id: "sn-1-example",
              path: "/v1/items",
              method: "POST",
              body: {},
            },
            _meta: {
              "io.modelcontextprotocol/clientCapabilities": {
                elicitation: { form: {} },
              },
            },
            task: { ttl: 60_000 },
          },
        },
        { deps },
      );
      const taskId = ((created.body?.result as Row).task as Row).taskId;
      await waitFor(() =>
        taskEvents.some((event) => event.phase === "settled"),
      );
      const settled = taskEvents.find((event) => event.phase === "settled")!;
      assert.equal(settled.taskId, taskId);
      assert.equal(settled.status, "input_required");
      assert.equal(settled.resultType, "input_required");
      assert.equal(handler.mock.calls.length, 0);
      assert.equal(toolEvents.length, 0, "round is not a completed tool call");

      const result = await rpc(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tasks/result",
          params: { taskId },
        },
        { deps },
      );
      assert.equal(
        ((result.body?.result as Row).structuredContent as Row).resultType,
        "input_required",
      );
      const resultEvent = taskEvents.find((event) => event.phase === "result")!;
      assert.equal(resultEvent.status, "input_required");
      assert.equal(resultEvent.resultType, "input_required");
    } finally {
      handler.mockRestore();
    }
  });

  test("a failed task result records its outcome on the result event", async () => {
    const tool = MCP_TOOLS.find((entry) => entry.name === "get_contracts");
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockRejectedValue(
      Object.assign(new Error("missing"), {
        toolError: true,
        code: "not_found",
      }),
    );
    try {
      const taskEvents: Row[] = [];
      const deps = {
        recordMcpTaskEvent: (_env: unknown, event: Row) => {
          taskEvents.push(event);
          return true;
        },
        recordMcpToolCallEvent: () => true,
        recordUsageEvent: () => true,
      };
      const created = await rpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_contracts",
            arguments: {},
            task: { ttl: 60_000 },
          },
        },
        { deps },
      );
      const taskId = ((created.body?.result as Row).task as Row).taskId;
      await waitFor(() =>
        taskEvents.some((event) => event.phase === "settled"),
      );
      const settled = taskEvents.find((event) => event.phase === "settled")!;
      assert.equal(settled.isError, true);
      assert.equal(settled.errorCode, "not_found");
      const result = await rpc(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tasks/result",
          params: { taskId },
        },
        { deps },
      );
      assert.equal((result.body?.result as Row).isError, true);
      const resultEvent = taskEvents.find((event) => event.phase === "result")!;
      assert.equal(resultEvent.status, "failed");
      assert.equal(resultEvent.isError, true);
      assert.equal(resultEvent.errorCode, "not_found");
    } finally {
      handler.mockRestore();
    }
  });

  test("task lifecycle records unbound and account owner scopes and task intent", async () => {
    const tool = MCP_TOOLS.find((entry) => entry.name === "get_contracts");
    assert.ok(tool);
    const handler = vi.spyOn(tool, "handler").mockResolvedValue({
      contracts: [],
    });
    try {
      const taskEvents: Row[] = [];
      const baseDeps = {
        recordMcpTaskEvent: (_env: unknown, event: Row) => {
          taskEvents.push(event);
          return true;
        },
        recordMcpToolCallEvent: () => true,
        recordUsageEvent: () => true,
      };
      const unbound = await rpc(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_contracts",
            arguments: {},
            task: { ttl: 60_000 },
          },
        },
        { deps: baseDeps, session: null },
      );
      assert.ok((unbound.body?.result as Row).task);
      await waitFor(() =>
        taskEvents.some(
          (event) =>
            event.phase === "settled" && event.ownerScope === "unbound",
        ),
      );

      const account = await rpc(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "get_contracts",
            arguments: { context: "account task check" },
            task: { ttl: 60_000 },
          },
        },
        {
          session: null,
          deps: {
            ...baseDeps,
            executionCtx: {
              waitUntil: () => {},
              props: { accountId: "42" },
            },
          },
        },
      );
      assert.ok((account.body?.result as Row).task);
      await waitFor(() =>
        taskEvents.some(
          (event) =>
            event.phase === "created" && event.ownerScope === "account",
        ),
      );
      const accountCreated = taskEvents.find(
        (event) => event.phase === "created" && event.ownerScope === "account",
      )!;
      assert.equal(accountCreated.intent, "account task check");
    } finally {
      handler.mockRestore();
    }
  });

  test("a refused task creation records a failed usage event", async () => {
    const tool = MCP_TOOLS.find((entry) => entry.name === "get_contracts");
    assert.ok(tool);
    const handler = vi
      .spyOn(tool, "handler")
      .mockImplementation(() => new Promise<Row>(() => {}));
    try {
      const usage: Row[] = [];
      const deps = {
        recordMcpTaskEvent: () => true,
        recordMcpToolCallEvent: () => true,
        recordUsageEvent: (_env: unknown, event: Row) => {
          usage.push(event);
          return true;
        },
        executionCtx: { waitUntil: () => {} },
      };
      const capacitySession = "capacity-owner-session";
      for (let index = 0; index < 16; index += 1) {
        const created = await rpc(
          {
            jsonrpc: "2.0",
            id: index,
            method: "tools/call",
            params: {
              name: "get_contracts",
              arguments: {},
              task: { ttl: 60_000 },
            },
          },
          { deps, session: capacitySession },
        );
        assert.equal(
          ((created.body?.result as Row).task as Row).status,
          "working",
        );
      }
      const refused = await rpc(
        {
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: {
            name: "get_contracts",
            arguments: {},
            task: { ttl: 60_000 },
          },
        },
        { deps, session: capacitySession },
      );
      assert.equal((refused.body?.error as Row)?.code, -32602);
      assert.equal(usage.length, 1);
      assert.equal(usage[0].ok, false);
      assert.equal(usage[0].taskCreationRefused, true);
      assert.equal(usage[0].mcpTool, "get_contracts");
      assert.equal(usage[0].errorCode, "invalid_params");
    } finally {
      handler.mockRestore();
    }
  });

  test("a notification-shaped tasks/result returns 202 without task telemetry", async () => {
    const taskEvents: Row[] = [];
    const response = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": SESSION,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "tasks/result",
          params: { taskId: "not-a-real-task" },
        }),
      }),
      CONFIGURED_ENV as unknown as Env,
      makeDeps({
        recordMcpTaskEvent: (_env: unknown, event: Row) => {
          taskEvents.push(event);
          return true;
        },
        recordUsageEvent: () => true,
      }),
    );
    assert.equal(response.status, 202);
    assert.deepEqual(taskEvents, []);
  });

  test("the custom task event contract is bounded, redacted and non-$", async () => {
    const posted: Row[] = [];
    const ok = await recordMcpTaskEvent(
      CONFIGURED_ENV,
      {
        phase: "settled",
        taskId: "task-123",
        status: "completed",
        ownerScope: "account",
        toolName: "get_subnet",
        queueDurationMs: 4.4,
        resultDurationMs: 2_000_000_000,
        resultWaitMs: -5,
        isError: true,
        errorCode: "not_found",
        resultType: "input_required",
        parameters: { credential: "task-secret", huge: "z".repeat(9000) },
        sessionId: "sess-1",
        authTier: "free",
        timestampMs: 1_700_000_000_000,
      },
      { fetch: postingFetch(posted), distinctId: "github:octocat" },
    );
    assert.equal(ok, true);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].event, "mcp_task_settled");
    assert.equal(posted[0].event.startsWith("$"), false);
    const properties = posted[0].properties as Row;
    assert.equal(properties.$mcp_task_id, "task-123");
    assert.equal(properties.$mcp_task_status, "completed");
    assert.equal(properties.$mcp_task_owner, "account");
    assert.equal(properties.$mcp_queue_duration_ms, 4);
    assert.equal(properties.$mcp_result_duration_ms, 86_400_000);
    assert.equal(
      Object.hasOwn(properties, "$mcp_result_wait_ms"),
      false,
      "invalid durations are omitted",
    );
    assert.equal(properties.$mcp_is_error, true);
    assert.equal(properties.$mcp_error_code, "not_found");
    assert.equal(properties.$mcp_error_type, "missing_context");
    assert.equal(properties.$mcp_task_result_type, "input_required");
    assert.equal(properties.$mcp_tool_name, "get_subnet");
    assert.equal(properties.$mcp_source, "posthog_mcp_analytics");
    assert.equal(properties.$session_id, "sess-1");
    assert.equal(properties.$process_person_profile, true);
    assert.equal(JSON.stringify(posted[0]).includes("task-secret"), false);

    assert.equal(
      await recordMcpTaskEvent(
        CONFIGURED_ENV,
        {
          phase: "bogus" as never,
          taskId: "task-1",
          status: "working",
        },
        { fetch: postingFetch(posted) },
      ),
      false,
    );
    assert.equal(posted.length, 1);
  });
  test("task recorder rejects invalid identifiers and covers outcome and response branches", async () => {
    const posted: Row[] = [];
    const fetch = postingFetch(posted);
    assert.equal(
      await recordMcpTaskEvent(
        CONFIGURED_ENV,
        { phase: "created", taskId: "", status: "working" },
        { fetch },
      ),
      false,
    );
    assert.equal(
      await recordMcpTaskEvent(
        CONFIGURED_ENV,
        { phase: "created", taskId: "t", status: "  " },
        { fetch },
      ),
      false,
    );
    assert.equal(
      await recordMcpTaskEvent(
        CONFIGURED_ENV,
        {
          phase: "cancelled",
          taskId: "t1",
          status: "cancelled",
          cancelledWhileRunning: true,
          isError: true,
          response: { cancelled: true },
          ttlMs: null,
        },
        { fetch },
      ),
      true,
    );
    assert.equal(
      await recordMcpTaskEvent(
        CONFIGURED_ENV,
        {
          phase: "settled",
          taskId: "t2",
          status: "working",
          isError: false,
          errorCode: "custom_code",
          elapsedMs: 0,
          response: { done: true },
        },
        { fetch },
      ),
      true,
    );
    assert.equal(
      await recordMcpTaskEvent(
        CONFIGURED_ENV,
        {
          phase: "result",
          taskId: "t3",
          status: "completed",
          errorCode: "   ",
          resultType: "completed",
        },
        { fetch },
      ),
      true,
    );
    const props = posted.map((event) => event.properties as Row);
    assert.equal(props[0].$mcp_is_error, true);
    assert.equal(props[0].$mcp_task_cancelled_while_running, true);
    assert.deepEqual(props[0].$mcp_response, { cancelled: true });
    assert.equal(Object.hasOwn(props[0], "$mcp_error_code"), false);
    assert.equal(Object.hasOwn(props[0], "$mcp_task_ttl_ms"), false);
    assert.equal(props[1].$mcp_error_code, "custom_code");
    assert.equal(props[1].$mcp_task_elapsed_ms, 0);
    assert.deepEqual(props[1].$mcp_response, { done: true });
    assert.equal(props[2].$mcp_error_code, undefined);
    assert.equal(props[2].$mcp_task_result_type, "completed");
  });

  test("unverified task IDs never create task telemetry properties", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      const taskIds = [
        "phc_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        `arbitrary-task-${"x".repeat(500)}`,
        "not-a-task-id",
      ];
      for (const method of ["tasks/result", "tasks/get", "tasks/cancel"]) {
        for (const taskId of taskIds) {
          const waited: Promise<unknown>[] = [];
          const response = await handleMcpRequest(
            new Request("https://api.metagraph.sh/mcp", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "mcp-session-id": SESSION,
              },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method,
                params: { taskId },
              }),
            }),
            CONFIGURED_ENV as unknown as Env,
            makeDeps({
              executionCtx: {
                waitUntil: (p: Promise<unknown>) => waited.push(p),
              },
            }),
          );
          await Promise.all(waited);
          const body = (await response.json()) as Row;
          assert.equal((body.error as Row).code, -32602);
        }
      }
      const usage = posted.filter((event) => event.event === "usage_event");
      for (const route of [
        "mcp:tasks/result",
        "mcp:tasks/get",
        "mcp:tasks/cancel",
      ]) {
        assert.ok(
          usage.some(
            (event) =>
              (event.properties as Row).route === route &&
              (event.properties as Row).ok === false,
          ),
          `generic failure telemetry remains for ${route}`,
        );
      }
      assert.equal(
        posted.some(
          (event) =>
            typeof event.event === "string" &&
            event.event.startsWith("mcp_task_"),
        ),
        false,
        "no native task event may be emitted for an unverified ID",
      );
      for (const event of posted) {
        assert.equal(
          Object.hasOwn((event.properties ?? {}) as Row, "$mcp_task_id"),
          false,
        );
      }
      for (const taskId of taskIds) {
        assert.equal(
          JSON.stringify(posted).includes(taskId),
          false,
          "an unverified task ID must never appear in telemetry",
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("recorder delivery health", () => {
  test("network and HTTP failures log one bounded, throttled diagnostic without credentials", async () => {
    const logs: string[] = [];
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((line: unknown) => {
        logs.push(String(line));
      });
    try {
      const throwing = (async () => {
        throw new Error("connect failed to https://us.i.posthog.com");
      }) as unknown as typeof fetch;
      assert.equal(
        await recordUsageEvent(
          CONFIGURED_ENV,
          { route: "subnets", ok: true, durationMs: 1 },
          { fetch: throwing, distinctId: "github:octocat" },
        ),
        false,
      );
      assert.equal(logs.length, 1);
      const network = JSON.parse(logs[0]) as Row;
      assert.deepEqual(network, {
        event: "telemetry_delivery_failed",
        capture_event: "usage_event",
        outcome: "network_error",
      });
      // Throttled per event/outcome.
      await recordUsageEvent(
        CONFIGURED_ENV,
        { route: "subnets", ok: true, durationMs: 1 },
        { fetch: throwing },
      );
      assert.equal(logs.length, 1);

      const rejected = (async () =>
        new Response("bad gateway", {
          status: 503,
        })) as unknown as typeof fetch;
      assert.equal(
        await recordMcpToolCallEvent(
          CONFIGURED_ENV,
          { toolName: "get_subnet", isError: false, durationMs: 2 },
          { fetch: rejected },
        ),
        false,
      );
      assert.equal(logs.length, 2);
      const http = JSON.parse(logs[1]) as Row;
      assert.deepEqual(http, {
        event: "telemetry_delivery_failed",
        capture_event: "$mcp_tool_call",
        outcome: "http_error",
        status_class: "5xx",
      });
      assert.equal(JSON.stringify(logs).includes("phc_test_token"), false);
      assert.equal(JSON.stringify(logs).includes("us.i.posthog.com"), false);

      const ok = postingFetch([]);
      await recordUsageEvent(
        CONFIGURED_ENV,
        { route: "subnets", ok: true, durationMs: 1 },
        { fetch: ok },
      );
      assert.equal(logs.length, 2, "successful captures log nothing");
    } finally {
      spy.mockRestore();
    }
  });

  test("a capture fetch that ignores abort is bounded by the timeout signal", async () => {
    const logs: string[] = [];
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((line: unknown) => {
        logs.push(String(line));
      });
    try {
      const hangingFetch = (async (_url: unknown, init?: RequestInit) => {
        const signal = init?.signal;
        assert.ok(signal, "capture fetch carries an AbortSignal");
        return await new Promise<Response>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(signal.reason ?? new Error("aborted")),
            { once: true },
          );
        });
      }) as unknown as typeof fetch;
      const started = Date.now();
      const recorded = await recordUsageEvent(
        CONFIGURED_ENV,
        { route: "subnets", ok: true, durationMs: 1 },
        { fetch: hangingFetch, captureTimeoutMs: 5 },
      );
      assert.equal(recorded, false);
      assert.ok(Date.now() - started < 1_000);
      assert.equal(logs.length, 1);
      const line = JSON.parse(logs[0]) as Row;
      assert.deepEqual(line, {
        event: "telemetry_delivery_failed",
        capture_event: "usage_event",
        outcome: "timeout",
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("usage event projection and delivery failure throttle bounds", () => {
  test("task correlation and suppression dimensions cover present and absent values", () => {
    const plain = usageEventProperties({ ok: true, durationMs: 1 });
    assert.equal(plain?.task_id, undefined);
    const task = usageEventProperties({
      ok: true,
      durationMs: 1,
      taskId: "task-1",
      execToolCallName: "inner_tool",
    });
    assert.equal(task?.task_id, "task-1");
    assert.equal(task?.exec_tool_call_name, "inner_tool");
    for (const value of [undefined, 0, -1, 1.5]) {
      const properties = usageEventProperties({
        ok: false,
        durationMs: 0,
        suppressedOccurrences: value,
      });
      assert.equal(properties?.suppressed_occurrences, undefined);
    }
    assert.equal(
      usageEventProperties({
        ok: false,
        durationMs: 0,
        suppressedOccurrences: 5,
      })?.suppressed_occurrences,
      5,
    );
  });

  test("a synchronous fetch throw is logged as a network failure path", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const syncThrow = (() => {
        throw new Error("sync transport failure");
      }) as unknown as typeof fetch;
      assert.equal(
        await recordUsageEvent(
          CONFIGURED_ENV,
          { route: "subnets", ok: true, durationMs: 1 },
          { fetch: syncThrow },
        ),
        false,
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("delivery failure distinct keys re-log after the throttle window", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      logTelemetryDeliveryFailure("throttle_window_test", "network_error");
      nowSpy.mockReturnValue(61_000);
      logTelemetryDeliveryFailure("throttle_window_test", "network_error");
      assert.equal(spy.mock.calls.length, 2);
    } finally {
      nowSpy.mockRestore();
      spy.mockRestore();
    }
  });

  test("delivery failure diagnostics stay bounded when many keys fail", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (let index = 0; index < 200; index += 1) {
        logTelemetryDeliveryFailure(`throttle_cap_${index}`, "network_error");
      }
      assert.equal(spy.mock.calls.length, 200);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("handled and unhandled exception semantics", () => {
  test("uncaught boundary captures are marked handled:false while defaults stay handled:true", async () => {
    const posted: Row[] = [];
    const env = {
      [POSTHOG_PROJECT_TOKEN_ENV]: "phc_test_token",
      [POSTHOG_EXCEPTION_STORM_WINDOW_MS_ENV]: "0",
    };
    await recordExceptionEvent(
      env,
      {
        error: new Error("boundary boom"),
        route: "subnet-detail",
        handled: false,
      },
      { fetch: postingFetch(posted) },
    );
    await recordExceptionEvent(
      env,
      {
        error: new Error("handled boom"),
        route: "other-route",
      },
      { fetch: postingFetch(posted) },
    );
    assert.equal(posted.length, 2);
    assert.equal(
      (posted[0].properties as Row).$exception_list[0].mechanism.handled,
      false,
    );
    assert.equal(
      (posted[1].properties as Row).$exception_list[0].mechanism.handled,
      true,
    );
  });
});

describe("shared dispatch coverage for the full catalogue", () => {
  test("all 308 registered tools stay on the shared analytics argument contract", () => {
    const tools = listToolDefinitions("full") as Row[];
    assert.equal(tools.length, 308);
    assert.equal(new Set(tools.map((tool) => tool.name)).size, 308);
    for (const tool of tools) {
      const properties = ((tool.inputSchema as Row)?.properties ?? {}) as Row;
      for (const argument of ["context", "conversation_id", "llm_model"]) {
        assert.ok(
          Object.hasOwn(properties, argument),
          `${String(tool.name)} must keep ${argument}`,
        );
      }
    }
  });
});

describe("native PostHog query compatibility and wrapper attribution", () => {
  test("single-exec wrappers preserve raw tool name and expose the effective tool for coalesce", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      const run = async (params: Row) => {
        const waited: Promise<unknown>[] = [];
        await handleMcpRequest(
          new Request("https://api.metagraph.sh/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "mcp-session-id": SESSION,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params,
            }),
          }),
          CONFIGURED_ENV as unknown as Env,
          makeDeps({
            executionCtx: {
              waitUntil: (promise: Promise<unknown>) => waited.push(promise),
            },
          }),
        );
        await Promise.all(waited);
      };
      await run({ name: "get_contracts", arguments: {} });
      await run({
        name: "invoke_tool",
        arguments: {
          name: "get_contracts",
          arguments: { context: "checking contracts" },
        },
      });
      await run({
        name: "invoke_read_tool",
        arguments: { name: "get_contracts", arguments: {} },
      });

      const calls = posted
        .filter((event) => event.event === "$mcp_tool_call")
        .map((event) => event.properties as Row);
      assert.equal(calls.length, 3);
      const advertised = listToolDefinitions("full").find(
        (definition: Row) => definition.name === "get_contracts",
      ) as Row;

      const [direct, called, read] = calls;
      assert.equal(direct.$mcp_tool_name, "get_contracts");
      assert.equal(Object.hasOwn(direct, "$mcp_exec_tool_call_name"), false);
      for (const [raw, properties] of [
        ["invoke_tool", called],
        ["invoke_read_tool", read],
      ] as const) {
        assert.equal(properties.$mcp_tool_name, raw);
        assert.equal(properties.$mcp_resource_name, raw);
        assert.equal(properties.$mcp_exec_tool_call_name, "get_contracts");
        // The native tool-quality query resolves the effective tool this way.
        assert.equal(
          properties.$mcp_exec_tool_call_name || properties.$mcp_tool_name,
          "get_contracts",
        );
        // Effective-tool attribution stays on the inner tool.
        assert.equal(properties.$mcp_tool_description, advertised.description);
        assert.deepEqual(properties.$mcp_parameters, {});
      }
      assert.equal(
        called.$mcp_intent,
        "checking contracts",
        "outer intent still reaches the single target event",
      );
      for (const properties of calls) {
        for (const required of [
          "$mcp_source",
          "$mcp_interface",
          "$mcp_tool_name",
          "$mcp_is_error",
          "$session_id",
          "$mcp_server_name",
          "$mcp_server_version",
        ]) {
          assert.notEqual(properties[required], undefined, required);
        }
        assert.equal(
          typeof properties.$mcp_is_error,
          "boolean",
          "$mcp_is_error is a JSON boolean",
        );
        assert.equal(properties.$mcp_source, "posthog_mcp_analytics");
        assert.equal(properties.$process_person_profile, false);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("invoke_read_tool and invoke_tool keep wrapper/effective names through validation errors", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      const run = async (name: string, args: Row) => {
        const waited: Promise<unknown>[] = [];
        const response = await handleMcpRequest(
          new Request("https://api.metagraph.sh/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "mcp-session-id": SESSION,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
          CONFIGURED_ENV as unknown as Env,
          makeDeps({
            executionCtx: {
              waitUntil: (promise: Promise<unknown>) => waited.push(promise),
            },
          }),
        );
        await Promise.all(waited);
        return (await response.json()) as Row;
      };

      const direct = await run("search_subnets", { query: "subnet" });
      const readBridge = await run("invoke_read_tool", {
        name: "search_subnets",
        arguments: { query: "subnet" },
      });
      const writeBridge = await run("invoke_tool", {
        name: "search_subnets",
        arguments: { query: "subnet" },
      });
      assert.deepEqual(
        (readBridge.result as Row).structuredContent,
        (direct.result as Row).structuredContent,
      );
      assert.deepEqual(
        (writeBridge.result as Row).structuredContent,
        (direct.result as Row).structuredContent,
      );

      const validation = await run("invoke_read_tool", {
        name: "search_subnets",
        arguments: { query: "subnet", unexpected: true },
      });
      assert.equal(
        (((validation.result as Row).structuredContent as Row).error as Row)
          .code,
        "invalid_params",
      );
      assert.equal((validation.result as Row).isError, true);

      const directValidation = await run("search_tools", {
        unexpected: true,
      });
      assert.equal((directValidation.result as Row).isError, true);

      const calls = posted
        .filter((event) => event.event === "$mcp_tool_call")
        .map((event) => event.properties as Row);
      assert.equal(
        calls.length,
        5,
        "direct + both bridges + both validation failures each emit one call",
      );
      const [directCall, readCall, writeCall, readError, searchError] = calls;
      assert.equal(directCall.$mcp_tool_name, "search_subnets");
      assert.equal(
        Object.hasOwn(directCall, "$mcp_exec_tool_call_name"),
        false,
      );
      for (const [raw, call] of [
        ["invoke_read_tool", readCall],
        ["invoke_tool", writeCall],
        ["invoke_read_tool", readError],
      ] as const) {
        assert.equal(call.$mcp_tool_name, raw);
        assert.equal(call.$mcp_exec_tool_call_name, "search_subnets");
        assert.equal(
          call.$mcp_exec_tool_call_name || call.$mcp_tool_name,
          "search_subnets",
        );
      }
      assert.equal(readError.$mcp_is_error, true);
      assert.equal(readError.$mcp_error_code, "invalid_params");
      assert.equal(searchError.$mcp_tool_name, "search_tools");
      for (const call of calls) {
        assert.equal(call.$mcp_parameters, undefined);
        assert.equal(call.$mcp_response, undefined);
        assert.equal(call.$mcp_input_responses, undefined);
      }
      assert.equal(searchError.$mcp_is_error, true);
      assert.equal(searchError.$mcp_error_code, "invalid_params");
      for (const call of calls) {
        assert.equal(
          typeof call.$mcp_duration_ms,
          "number",
          "every completed or failed tool call carries numeric latency",
        );
        assert.ok((call.$mcp_duration_ms as number) >= 0);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a zero-millisecond tool call still sends numeric $mcp_duration_ms", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    const originalDateNow = Date.now;
    vi.stubGlobal("performance", { now: () => 0 });
    let calls = 0;
    Date.now = () => {
      calls += 1;
      return 1_700_000_000_000;
    };
    try {
      const waited: Promise<unknown>[] = [];
      await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "mcp-session-id": SESSION,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "search_tools", arguments: { query: "subnet" } },
          }),
        }),
        CONFIGURED_ENV as unknown as Env,
        makeDeps({
          executionCtx: {
            waitUntil: (promise: Promise<unknown>) => waited.push(promise),
          },
        }),
      );
      await Promise.all(waited);
      const call = posted.find((event) => event.event === "$mcp_tool_call");
      assert.ok(call);
      assert.equal((call.properties as Row).$mcp_duration_ms, 0);
      assert.equal(typeof (call.properties as Row).$mcp_duration_ms, "number");
      assert.ok(calls > 0);
    } finally {
      Date.now = originalDateNow;
      vi.unstubAllGlobals();
      globalThis.fetch = originalFetch;
    }
  });

  test("protocol version is a string and undeclared capabilities stay unknown", async () => {
    const posted: Row[] = [];
    await recordMcpToolCallEvent(
      CONFIGURED_ENV,
      {
        toolName: "get_subnet",
        isError: false,
        durationMs: 0,
        protocolVersion: "2025-11-25",
        requestMeta: {},
      },
      { fetch: postingFetch(posted) },
    );
    const properties = posted[0].properties as Row;
    assert.equal(properties.$mcp_protocol_version, "2025-11-25");
    assert.equal(typeof properties.$mcp_protocol_version, "string");
    assert.equal(
      Object.hasOwn(properties, "$mcp_client_capabilities"),
      false,
      "missing client capabilities are unknown, not [] or false",
    );
    assert.equal(properties.$mcp_duration_ms, 0);
    assert.equal(typeof properties.$mcp_duration_ms, "number");
  });

  test("refusal and malformed paths keep their native analytics off non-MCP events", async () => {
    // The refusal event is custom (non-$) because it is not a tools/call; its
    // properties still carry the MCP contract fields needed by native views.
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      const waited: Promise<unknown>[] = [];
      await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", { method: "PUT" }),
        CONFIGURED_ENV as unknown as Env,
        makeDeps({
          executionCtx: {
            waitUntil: (p: Promise<unknown>) => waited.push(p),
          },
        }),
      );
      await Promise.all(waited);
      const refusal = posted.find(
        (event) => event.event === "mcp_request_refused",
      );
      assert.ok(refusal);
      assert.equal(
        Object.hasOwn(refusal.properties as Row, "$mcp_tool_name"),
        false,
      );
      assert.equal(
        Object.hasOwn(refusal.properties as Row, "$mcp_is_error"),
        true,
      );
      assert.equal(
        (refusal.properties as Row).$mcp_source,
        "posthog_mcp_analytics",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("monotonic timing and safe diagnostics", () => {
  test("mcpMonotonicNow is finite and never moves backwards", () => {
    const first = mcpMonotonicNow();
    const second = mcpMonotonicNow();
    assert.ok(Number.isFinite(first));
    assert.ok(Number.isFinite(second));
    assert.ok(second >= first);
  });

  test("mcpMonotonicNow falls back to wall time without a monotonic clock", () => {
    const originalDateNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    vi.stubGlobal("performance", {});
    try {
      assert.equal(mcpMonotonicNow(), 1_700_000_000_000);
    } finally {
      Date.now = originalDateNow;
      vi.unstubAllGlobals();
    }
  });

  test("mcpSafeErrorSummary keeps the error identity without its arguments", () => {
    const summary = mcpSafeErrorSummary({
      name: "ZodError",
      code: "internal_error",
      message: "secret-argument-value",
    });
    assert.equal(summary, "ZodError: internal_error");
    assert.ok(!summary.includes("secret-argument-value"));
    assert.equal(mcpSafeErrorSummary(new Error("boom")), "Error");
    assert.equal(mcpSafeErrorSummary(null), "Error");
    assert.equal(
      mcpSafeErrorSummary({ code: "invalid_params" }),
      "Error: invalid_params",
    );
    assert.equal(mcpSafeErrorSummary({ name: "Error", code: "" }), "Error");
  });

  test("batched tool calls each carry a finite duration, including failures", async () => {
    const posted: Row[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = postingFetch(posted);
    try {
      await rpc([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "search_tools", arguments: { query: "subnet" } },
        },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "not_a_registered_tool", arguments: {} },
        },
      ]);
      const calls = posted.filter((event) => event.event === "$mcp_tool_call");
      assert.equal(calls.length, 1);
      for (const call of calls) {
        assert.equal(typeof call.properties.$mcp_duration_ms, "number");
        assert.ok(
          Number.isFinite(call.properties.$mcp_duration_ms) &&
            call.properties.$mcp_duration_ms >= 0,
        );
      }
      const unknown = posted.find(
        (event) => event.event === "$mcp_unknown_tool",
      );
      assert.ok(unknown);
      assert.equal(unknown.properties.$mcp_error_code, "unknown_tool");
      assert.equal(typeof unknown.properties.$mcp_duration_ms, "number");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
