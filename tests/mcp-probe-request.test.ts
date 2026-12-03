import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  mcpProbeRequest,
  prepareMcpProbe,
} from "../scripts/mcp-probe-request.ts";
import { mcpProbeName } from "../src/mcp-server.ts";
import { mockEnv } from "./row-type.ts";

const endpoint = "https://api.metagraph.sh/mcp";
const token = "qualification-test-token";
const bearer = "mgcc.payload.mac";
const clientEnv = {
  MCP_PROBE_TOKEN: token,
  MCP_PROBE_CLIENT_ID: "metagraphed-mcp-probe",
  MCP_PROBE_CLIENT_SECRET: "s3cret+with/form=chars",
};

/** A token endpoint that records what it was sent and answers `reply`. */
function tokenEndpoint(reply: Response | (() => Response)) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return typeof reply === "function" ? reply() : reply.clone();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("manual MCP qualification attribution", () => {
  for (const probe of [
    "mcp-conformance",
    "operation-latency",
    "cross-surface-values",
    "adversarial-surface",
  ] as const) {
    test(`${probe} is recognized by the production verifier and carries the bearer`, () => {
      const options = mcpProbeRequest(endpoint, probe, token, bearer);
      const request = new Request(endpoint, options);
      assert.equal(
        mcpProbeName(request, mockEnv({ MCP_PROBE_TOKEN: token })),
        probe,
      );
      assert.match(request.headers.get("user-agent")!, /^metagraphed-/);
      assert.equal(request.headers.get("mcp-protocol-version"), "2025-11-25");
      assert.equal(request.headers.get("authorization"), `Bearer ${bearer}`);
      assert.equal(options.redirect, "error");
      assert.equal(
        mcpProbeName(request, mockEnv({ MCP_PROBE_TOKEN: "different" })),
        undefined,
      );
    });
  }

  test("missing production proof fails before a request can be made", () => {
    for (const proof of ["", "   "]) {
      assert.throws(
        () => mcpProbeRequest(endpoint, "operation-latency", proof, bearer),
        /MCP_PROBE_TOKEN is required/,
      );
    }
    assert.throws(
      () =>
        mcpProbeRequest(
          "https://user:password@api.metagraph.sh/mcp",
          "mcp-conformance",
          token,
          bearer,
        ),
      /must not contain credentials/,
    );
  });

  test("a production request with no exchanged bearer fails by name, not as a 401", () => {
    assert.throws(
      () => mcpProbeRequest(endpoint, "mcp-conformance", token, undefined),
      /MCP probe credential not configured/,
    );
  });

  test("endpoint overrides never receive production credentials", () => {
    for (const target of [
      "http://localhost:8787/mcp",
      "https://example.com/mcp",
      "https://api.metagraph.sh.example.com/mcp",
      "http://api.metagraph.sh/mcp",
      "https://api.metagraph.sh:444/mcp",
    ]) {
      const options = mcpProbeRequest(
        target,
        "operation-latency",
        token,
        bearer,
      );
      const headers = new Headers(options.headers);
      assert.equal(headers.has("x-metagraph-probe-token"), false);
      assert.equal(headers.has("x-metagraph-probe"), false);
      assert.equal(headers.has("authorization"), false);
      assert.equal(options.redirect, "error");
    }
  });
});

describe("prepareMcpProbe: the client-credentials exchange", () => {
  test("one exchange at the production token endpoint, Basic-authenticated, redirect refused", async () => {
    const { calls, fetchImpl } = tokenEndpoint(
      Response.json({ access_token: bearer, token_type: "Bearer" }),
    );
    await prepareMcpProbe(endpoint, clientEnv, fetchImpl);
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls;
    assert.equal(url, "https://api.metagraph.sh/oauth/token");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    const basic = atob(headers.get("authorization")!.replace(/^Basic /, ""));
    // Each half form-encoded first (RFC 6749 2.3.1), as the endpoint decodes it.
    assert.equal(basic, "metagraphed-mcp-probe:s3cret%2Bwith%2Fform%3Dchars");
    assert.equal(
      new URLSearchParams(String(init.body)).get("grant_type"),
      "client_credentials",
    );
    // The exchanged bearer is what every later request carries.
    const options = mcpProbeRequest(endpoint, "mcp-conformance", token);
    assert.equal(
      new Headers(options.headers).get("authorization"),
      `Bearer ${bearer}`,
    );
  });

  test("a missing client id or secret fails by name before any request", async () => {
    for (const missing of ["MCP_PROBE_CLIENT_ID", "MCP_PROBE_CLIENT_SECRET"]) {
      const { calls, fetchImpl } = tokenEndpoint(Response.json({}));
      await assert.rejects(
        prepareMcpProbe(endpoint, { ...clientEnv, [missing]: "  " }, fetchImpl),
        /MCP probe credential not configured: MCP_PROBE_CLIENT_ID and MCP_PROBE_CLIENT_SECRET/,
      );
      assert.equal(calls.length, 0);
    }
    const { fetchImpl } = tokenEndpoint(Response.json({}));
    await assert.rejects(
      prepareMcpProbe(
        endpoint,
        { ...clientEnv, MCP_PROBE_TOKEN: "" },
        fetchImpl,
      ),
      /MCP_PROBE_TOKEN is required/,
    );
  });

  test("a refused exchange names the OAuth error, and leaves no bearer behind", async () => {
    // Until the deployment declares the client, the endpoint answers this.
    const { fetchImpl } = tokenEndpoint(
      Response.json({ error: "invalid_client" }, { status: 401 }),
    );
    await assert.rejects(
      prepareMcpProbe(endpoint, clientEnv, fetchImpl),
      /MCP probe token exchange refused: 401 invalid_client for client "metagraphed-mcp-probe"/,
    );
    assert.throws(
      () => mcpProbeRequest(endpoint, "mcp-conformance", token),
      /MCP probe credential not configured/,
    );
  });

  test("a 200 with no token, or a body that is not JSON, is refused too", async () => {
    for (const reply of [
      () => Response.json({ token_type: "Bearer" }),
      () => new Response("not json", { status: 502 }),
    ]) {
      const { fetchImpl } = tokenEndpoint(reply);
      await assert.rejects(
        prepareMcpProbe(endpoint, clientEnv, fetchImpl),
        /MCP probe token exchange refused: (200|502) no token/,
      );
    }
  });

  test("an endpoint override exchanges nothing and sends no secret", async () => {
    const { calls, fetchImpl } = tokenEndpoint(Response.json({}));
    await prepareMcpProbe("http://localhost:8787/mcp", clientEnv, fetchImpl);
    assert.equal(calls.length, 0);
    await assert.rejects(
      prepareMcpProbe(
        "https://user:pw@api.metagraph.sh/mcp",
        clientEnv,
        fetchImpl,
      ),
      /must not contain credentials/,
    );
    assert.equal(calls.length, 0);
  });
});
