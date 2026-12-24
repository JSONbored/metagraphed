// A pool capacity refusal is answered once, fast and distinctly (#13571).
//
// The data API turned PgRuntimeAtCapacityError into the same opaque 502 as a
// real failure, and the API tier retried every 5xx: a saturated pool was asked
// again inside the same request, and a second refusal became the route's
// schema-stable empty body served as a 200.
import assert from "node:assert/strict";
import { test } from "vitest";
import {
  CAPACITY_REFUSAL_HEADER,
  PgRuntimeAtCapacityError,
} from "../src/pg-admission.ts";
import dataApi from "../workers/data-api.ts";
import {
  DataApiTierCapacityError,
  currentDataApiTierFallbackGeneration,
  tryDataApiTier,
} from "../workers/data-api-tier.ts";
import { handleRequest } from "../workers/api.ts";
import { captureDataApiErrorForTest } from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import { mockEnv } from "./row-type.ts";

const ctx = { waitUntil() {} } as unknown as ExecutionContext;

function refusing(error: Error) {
  return {
    ...dataApiEnv(),
    NEURON_VIEW_STORE: {
      rows: async () => {
        throw error;
      },
    },
  };
}

function capacityResponse() {
  return new Response(JSON.stringify({ error: "capacity" }), {
    status: 503,
    headers: { [CAPACITY_REFUSAL_HEADER]: "1" },
  });
}

test("the data API answers a capacity refusal with its own marked 503", async () => {
  const response = await dataApi.fetch(
    new Request("https://example.com/api/v1/subnets/7/concentration"),
    refusing(new PgRuntimeAtCapacityError()),
    ctx,
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get(CAPACITY_REFUSAL_HEADER), "1");
  assert.equal(response.headers.get("retry-after"), "1");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { error: "capacity" });
});

test("every other store failure stays the opaque 502", async () => {
  const response = await dataApi.fetch(
    new Request("https://example.com/api/v1/subnets/7/concentration"),
    refusing(new Error("connection reset")),
    ctx,
  );
  assert.equal(response.status, 502);
  assert.equal(response.headers.get(CAPACITY_REFUSAL_HEADER), null);
  assert.deepEqual(await response.json(), { error: "data query failed" });
});

test("a capacity refusal is not captured as an internal exception", async () => {
  const captured: unknown[] = [];
  const env = {
    ...dataApiEnv(),
    POSTHOG_PROJECT_TOKEN: "phc_test_token",
    POSTHOG_CAPTURE_FETCH: async () => {
      captured.push(true);
      return new Response("{}", { status: 200 });
    },
  };
  const result = await captureDataApiErrorForTest(
    new PgRuntimeAtCapacityError(),
    "/api/v1/subnets/:n/metagraph",
    env as never,
  );
  assert.equal(result, false);
  assert.deepEqual(captured, []);
});

test("the tier asks once for a capacity refusal and throws instead of degrading", async () => {
  const before = currentDataApiTierFallbackGeneration();
  let calls = 0;
  const env = mockEnv({
    METAGRAPH_NEURONS_SOURCE: "data-api",
    DATA_API: {
      fetch: async () => {
        calls += 1;
        return capacityResponse();
      },
    },
  });
  await assert.rejects(
    tryDataApiTier(
      env,
      new Request("https://api.metagraph.sh/api/v1/chain/concentration"),
      "METAGRAPH_NEURONS_SOURCE",
    ),
    (error: unknown) =>
      error instanceof DataApiTierCapacityError &&
      /\/api\/v1\/chain\/concentration/.test(error.message),
  );
  assert.equal(calls, 1, "a second ask lands on the same saturated pool");
  assert.equal(currentDataApiTierFallbackGeneration(), before);
});

test("a capacity refusal on the retry of another failure is not retried either", async () => {
  let calls = 0;
  const env = mockEnv({
    METAGRAPH_NEURONS_SOURCE: "data-api",
    DATA_API: {
      fetch: async () => {
        calls += 1;
        return calls === 1
          ? new Response(null, { status: 502 })
          : capacityResponse();
      },
    },
  });
  await assert.rejects(
    tryDataApiTier(
      env,
      new Request("https://api.metagraph.sh/api/v1/chain/performance"),
      "METAGRAPH_NEURONS_SOURCE",
    ),
    DataApiTierCapacityError,
  );
  assert.equal(calls, 2);
});

test("the API answers a capacity refusal as a fast 503, not an empty 200", async () => {
  let calls = 0;
  const response = await handleRequest(
    new Request("https://api.metagraph.sh/api/v1/chain/concentration", {
      headers: { "cf-connecting-ip": "203.0.113.7" },
    }),
    mockEnv({
      METAGRAPH_NEURONS_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          calls += 1;
          return capacityResponse();
        },
      },
    }),
    {},
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "1");
  assert.equal(
    response.headers.get("x-metagraph-error-code"),
    "data_tier_at_capacity",
  );
  const body = (await response.json()) as { error: { code: string } };
  assert.equal(body.error.code, "data_tier_at_capacity");
  assert.equal(calls, 1);
});

test.each([
  ["POST", "/api/v1/internal/chain-detail-sync"],
  ["GET", "/api/v1/internal/chain-detail-sync/head"],
  ["POST", "/api/v1/internal/neurons-sync"],
  ["POST", "/api/v1/watch/challenges"],
])(
  "%s %s passes a capacity refusal on as one to retry, not as a missing tier",
  async (method, path) => {
    let calls = 0;
    const response = await handleRequest(
      new Request(`https://api.metagraph.sh${path}`, {
        method,
        ...(method === "POST" ? { body: "{}" } : {}),
      }),
      mockEnv({
        DATA_API: {
          fetch: async () => {
            calls += 1;
            return capacityResponse();
          },
        },
      }),
      {},
    );
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "1");
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, "data_tier_at_capacity");
    assert.equal(calls, 1);
  },
);
