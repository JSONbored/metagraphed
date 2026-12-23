// The bulk export accepts optional payment alongside a weighted anonymous read.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { createX402Fixture } from "./x402-fixtures.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { handleRequest } from "../workers/api.ts";
import { x402PriceFor, x402RequiresPayment } from "../src/x402.ts";
import {
  ANONYMOUS_EXPORT_MINUTE_COST,
  routeCost,
} from "../src/route-cost-weights.ts";
import {
  EXPORT_CHAIN_EVENTS_LIMIT_DEFAULT,
  EXPORT_CHAIN_EVENTS_LIMIT_MAX,
  CHAIN_EVENTS_LIMIT_MAX,
} from "../src/route-limits.ts";
import { jsonBody, mockEnv } from "./row-type.ts";

const PAY_TO = "0x224809C91CF942d00ef04b23f7BaB87d5DA5013f";
const EXPORT = "/api/v1/export/chain-events";
const FREE = "/api/v1/chain-events";

const fixtures: ReturnType<typeof createX402Fixture>[] = [];
const paidEnv = () => {
  const fixture = createX402Fixture();
  fixtures.push(fixture);
  return mockEnv({
    X402_PAY_TO: PAY_TO,
    X402_ATTEMPT_STORE: fixture.store,
  });
};
beforeEach(() => {
  resetModuleState();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
      }),
    ),
  );
});
afterEach(() => {
  fixtures.splice(0).forEach((fixture) => fixture.close());
  vi.unstubAllGlobals();
});
const CLIENT_IP = "203.0.113.9";
const get = (path: string, env: Env) =>
  handleRequest(
    new Request(`https://api.metagraph.sh${path}?limit=1`, {
      headers: { "cf-connecting-ip": CLIENT_IP },
    }),
    env,
  );

describe("anonymous export", () => {
  test.each([EXPORT, "/api/v1/finney/export/chain-events"])(
    "%s reaches the reader without making a payment attempt",
    async (path) => {
      const inputs: { key: string; cost?: number }[] = [];
      const env = paidEnv();
      env.DATA_RATE_LIMITER = {
        async limit(input) {
          inputs.push(input);
          return { success: true };
        },
      };
      const res = await get(path, env);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("payment-required"), null);
      assert.equal(res.headers.get("payment-response"), null);
      assert.ok(Array.isArray((await jsonBody(res)).data.events));
      assert.deepEqual(inputs, [
        { key: `data:${CLIENT_IP}`, cost: ANONYMOUS_EXPORT_MINUTE_COST },
      ]);
      expectNoFacilitator();
    },
  );

  test("a rejecting anonymous limiter returns the normal data 429", async () => {
    const calls: { key: string; cost?: number }[] = [];
    const res = await get(
      EXPORT,
      mockEnv({
        DATA_RATE_LIMITER: {
          async limit(input: { key: string; cost?: number }) {
            calls.push(input);
            return { success: false };
          },
        },
      }),
    );
    assert.equal(res.status, 429);
    assert.equal((await jsonBody(res)).error.code, "data_rate_limited");
    assert.deepEqual(calls, [
      { key: `data:${CLIENT_IP}`, cost: ANONYMOUS_EXPORT_MINUTE_COST },
    ]);
    expectNoFacilitator();
  });

  test("HEAD serves without a payment configuration", async () => {
    const res = await handleRequest(
      new Request(`https://api.metagraph.sh${EXPORT}?limit=1`, {
        method: "HEAD",
      }),
      mockEnv(),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("payment-required"), null);
    assert.equal(await res.text(), "");
  });

  test("GET serves without a payment configuration", async () => {
    const res = await get(EXPORT, mockEnv());
    assert.equal(res.status, 200);
    assert.ok(Array.isArray((await jsonBody(res)).data.events));
    assert.equal(res.headers.get("payment-required"), null);
  });

  test("a malformed payment is still 400, not 402", async () => {
    // The caller DID present something. Telling them to pay again for an
    // encoding problem is a loop they cannot exit.
    const res = await handleRequest(
      new Request(`https://api.metagraph.sh${EXPORT}?limit=1`, {
        headers: { "payment-signature": "!!!" },
      }),
      paidEnv(),
    );
    assert.equal(res.status, 400);
  });
});

function expectNoFacilitator() {
  assert.ok(
    !vi
      .mocked(fetch)
      .mock.calls.some(([target]) =>
        /\/(supported|verify|settle)$/.test(String(target)),
      ),
  );
}

describe("the export tier is priced from the cost model", () => {
  test("costs more than the paginated read it replaces", () => {
    const exportPrice = Number(x402PriceFor(EXPORT)!.atomicAmount);
    const pagePrice = Number(x402PriceFor(FREE)!.atomicAmount);
    assert.ok(
      exportPrice > pagePrice,
      `export ${exportPrice} must exceed a page ${pagePrice}`,
    );
  });

  test("its ceiling is far above the free page, which IS the product", () => {
    assert.ok(EXPORT_CHAIN_EVENTS_LIMIT_MAX > CHAIN_EVENTS_LIMIT_MAX * 100);
    assert.ok(
      EXPORT_CHAIN_EVENTS_LIMIT_DEFAULT < EXPORT_CHAIN_EVENTS_LIMIT_MAX,
      "a default at the ceiling makes ?limit meaningless",
    );
  });

  test("`export` sorts before `deep-history`, or it would price as one", () => {
    // /api/v1/export/chain-events matches the deep-history pattern too. If
    // that entry won, an export would be billed at a twelfth of its cost.
    assert.equal(routeCost(EXPORT).family, "export");
    assert.equal(routeCost(FREE).family, "deep-history");
    assert.equal(x402RequiresPayment(EXPORT), false);
  });
});
