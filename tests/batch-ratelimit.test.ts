import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleRequest } from "../workers/api.ts";
import {
  ErrorEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";
import { SubnetsArtifactSchema } from "../schemas-src/routes/subnets.ts";
import { parseJsonBody } from "./row-type.ts";
import { NETUID_LIST_MAX_IDS } from "../src/route-limits.ts";

const env = createLocalArtifactEnv();
const get = (path: string) =>
  handleRequest(
    new Request(`https://metagraph.sh${path}`),
    env as unknown as Env,
    {},
  );

describe("batch subnet lookups (?netuids=)", () => {
  test("returns only the requested netuids", async () => {
    const res = await get("/api/v1/subnets?netuids=0,7&sort=netuid");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetsArtifactSchema),
    );
    const netuids = body.data.subnets
      .map((subnet) => subnet.netuid)
      .sort((a: number, b: number) => a - b);
    assert.deepEqual(netuids, [0, 7]);
  });

  test("a single netuid works", async () => {
    const res = await get("/api/v1/subnets?netuids=7");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetsArtifactSchema),
    );
    const netuids = body.data.subnets.map((subnet) => subnet.netuid);
    assert.deepEqual(netuids, [7]);
  });

  test("rejects a malformed netuids value with 400 invalid_query", async () => {
    const res = await get("/api/v1/subnets?netuids=abc");
    assert.equal(res.status, 400);
    const resBody = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(resBody.error.code, "invalid_query");
  });

  test("rejects an oversized netuids list with 400 invalid_query", async () => {
    // One past the bound, not one past 128: subnets beyond SN128 are real
    // netuids and a list naming all of them is a valid request.
    const netuids = Array.from(
      { length: NETUID_LIST_MAX_IDS + 1 },
      (_, i) => i,
    ).join(",");
    const res = await get(`/api/v1/subnets?netuids=${netuids}`);
    assert.equal(res.status, 400);
    const resBody = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(resBody.error.code, "invalid_query");
  });

  test("rejects oversized netuid members with 400 invalid_query", async () => {
    const res = await get("/api/v1/subnets?netuids=100000");
    assert.equal(res.status, 400);
    const resBody = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(resBody.error.code, "invalid_query");
  });

  test("the single netuid filter still works alongside", async () => {
    const res = await get("/api/v1/subnets?netuid=7");
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(SubnetsArtifactSchema),
    );
    assert.equal(body.data.subnets[0].netuid, 7);
  });
});

describe("RPC proxy rate-limit headers", () => {
  const pool = {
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
  const rpcEnv = {
    METAGRAPH_ENABLE_RPC_PROXY: "true",
    ASSETS: {
      async fetch(request: Request) {
        const url = new URL(request.url);
        if (url.pathname === "/metagraph/rpc/pools.json") {
          return Response.json(pool);
        }
        return new Response("{}", { status: 404 });
      },
    },
    METAGRAPH_ARCHIVE: {
      async get() {
        return {
          async json() {
            return pool;
          },
        };
      },
    },
  };

  test("a successful proxied response carries the advisory rate-limit headers", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { peers: 1 } }),
        { status: 200 },
      );
    try {
      const res = await handleRequest(
        new Request("https://metagraph.sh/rpc/v1/finney", {
          method: "POST",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "system_health",
            params: [],
          }),
        }),
        rpcEnv as unknown as Env,
        {},
      );
      assert.notEqual(res.status, 501);
      assert.equal(res.headers.get("x-ratelimit-limit"), "100");
      assert.equal(res.headers.get("x-ratelimit-policy"), "100;w=60");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a rate-limited request returns 429 with Retry-After + policy", async () => {
    const limitedEnv = {
      ...rpcEnv,
      RPC_RATE_LIMITER: {
        async limit() {
          return { success: false };
        },
      },
    };
    const res = await handleRequest(
      new Request("https://metagraph.sh/rpc/v1/finney", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "system_health",
          params: [],
        }),
      }),
      limitedEnv as unknown as Env,
      {},
    );
    assert.equal(res.status, 429);
    const resBody = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(resBody.error.code, "rpc_rate_limited");
    assert.equal(res.headers.get("retry-after"), "60");
    assert.equal(res.headers.get("x-ratelimit-remaining"), "0");
  });
});
