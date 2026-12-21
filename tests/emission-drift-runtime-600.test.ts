import assert from "node:assert/strict";
import { test } from "vitest";
import fixture from "./fixtures/emission-pipeline.json" with { type: "json" };
import { checkEmissionDrift } from "../src/emission-drift-check.ts";
import { EMISSION_GATE_RUNTIME_API } from "../src/emission-gate-runtime-api.ts";
import { decodeLeU128, u96f32U128ToFloat } from "../src/network-parameters.ts";
import {
  fixtureFetch,
  FIXTURE_PARENT_HASH,
} from "./helpers/emission-fixture-rpc.ts";

const maps = fixture.maps as unknown as Record<string, Record<string, string>>;
const PRICE_GATE_KEY = "b4353bd5456314c5ed1d7748b084f53b";
const FLOW_GATE_KEY = "149f01a569cc4873a0761e0c879a6681";
const U = 1n << 64n;
const BLOCK = 9_760_000;

function le(value: bigint, width: number): string {
  let out = "";
  let rest = value;
  for (let i = 0; i < width; i += 1) {
    out += Number(rest & 0xffn)
      .toString(16)
      .padStart(2, "0");
    rest >>= 8n;
  }
  return out;
}

function fixed(value: number): bigint {
  if (!(value > 0)) return 0n;
  const scaled = BigInt(Math.round(value * 1_000_000_000_000));
  return (scaled * U) / 1_000_000_000_000n;
}

function gateInfoHex(): string {
  const entries = Object.keys(maps.moving_price ?? {}).map((key) => {
    const netuid = Number(key);
    const rawPrice = decodeLeU128(maps.moving_price[String(netuid)]);
    const burn = decodeLeU128(maps.miner_burned?.[String(netuid)]);
    const price = rawPrice === null ? 0 : u96f32U128ToFloat(rawPrice);
    const burned = burn === null ? 0 : u96f32U128ToFloat(burn);
    const effective = price * (1 - Math.min(1, burned));
    return (
      le(BigInt(netuid), 2) +
      le(U, 16) +
      le(0n, 16) +
      le(0n, 16) +
      le(fixed(effective), 16) +
      le(U, 16) +
      le(0n, 2) +
      le(U, 16) +
      le(fixed(effective), 16)
    );
  });
  const n = entries.length;
  const prefix = le(BigInt((n << 2) | 1), 2);
  return "0x" + prefix + entries.join("");
}

test.each([
  { height: 9_750_433, parentSpec: 508, childSpec: 509, inspect: false },
  { height: 9_750_434, parentSpec: 509, childSpec: 509, inspect: true },
  { height: 9_751_811, parentSpec: 509, childSpec: 600, inspect: true },
])(
  "drift at $height uses the parent's runtime $parentSpec for emission gates",
  async ({ height, parentSpec, childSpec, inspect }) => {
    const { impl, calls } = fixtureFetch((method, params) => {
      if (method === "chain_getHeader")
        return {
          number: "0x" + height.toString(16),
          parentHash: FIXTURE_PARENT_HASH,
        };
      if (method === "state_getRuntimeVersion")
        return {
          specVersion:
            params[0] === FIXTURE_PARENT_HASH ? parentSpec : childSpec,
        };
      if (method === "state_call") return gateInfoHex();
      return undefined;
    });
    await checkEmissionDrift({ rpcUrl: "https://rpc.test", fetchImpl: impl });
    const paramsFor = (method: string) =>
      calls.filter((call) => call.method === method).map((call) => call.params);
    assert.deepEqual(paramsFor("state_getRuntimeVersion"), [
      [FIXTURE_PARENT_HASH],
    ]);
    assert.deepEqual(
      paramsFor("state_call"),
      inspect ? [[EMISSION_GATE_RUNTIME_API, "0x", FIXTURE_PARENT_HASH]] : [],
    );
  },
);

test("runtime 600 numerator uses maturity-discounted effective prices", async () => {
  const gateHex = gateInfoHex();
  const base = fixtureFetch((method) => {
    if (method === "chain_getHeader")
      return {
        number: "0x" + BLOCK.toString(16),
        parentHash: FIXTURE_PARENT_HASH,
      };
    if (method === "state_getRuntimeVersion") return { specVersion: 600 };
    return undefined;
  });
  const calls: string[] = [];
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      method: string;
      params: unknown[];
    };
    calls.push(body.method);
    if (body.method === "state_call") {
      assert.equal(body.params[0], EMISSION_GATE_RUNTIME_API);
      assert.equal(body.params[2], FIXTURE_PARENT_HASH);
      return Response.json({ result: gateHex });
    }
    if (body.method === "state_queryStorageAt") {
      const keys = body.params[0] as string[];
      if (
        keys.some(
          (key) => key.endsWith(PRICE_GATE_KEY) || key.endsWith(FLOW_GATE_KEY),
        )
      ) {
        assert.equal(body.params[1], FIXTURE_PARENT_HASH);
        return Response.json({
          result: [
            {
              changes: keys.map((key) => [
                key,
                key.endsWith(PRICE_GATE_KEY) ? "0x01" : "0x00",
              ]),
            },
          ],
        });
      }
    }
    return base.impl(url, init);
  }) as typeof fetch;

  const { reasons, summary } = await checkEmissionDrift({
    rpcUrl: "https://rpc.test",
    fetchImpl: impl,
  });
  assert.deepEqual(reasons, []);
  assert.equal(summary.identities_failed, 0);
  assert.ok(calls.includes("state_call"));
  assert.ok(calls.includes("state_getRuntimeVersion"));
});

test("rejects a malformed runtime gate flag", async () => {
  const gateHex = gateInfoHex();
  const base = fixtureFetch((method) => {
    if (method === "chain_getHeader")
      return {
        number: "0x" + BLOCK.toString(16),
        parentHash: FIXTURE_PARENT_HASH,
      };
    if (method === "state_getRuntimeVersion") return { specVersion: 600 };
    return undefined;
  });
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      method: string;
      params: unknown[];
    };
    if (body.method === "state_call") return Response.json({ result: gateHex });
    if (body.method === "state_queryStorageAt") {
      const keys = body.params[0] as string[];
      if (
        keys.some(
          (key) => key.endsWith(PRICE_GATE_KEY) || key.endsWith(FLOW_GATE_KEY),
        )
      ) {
        return Response.json({
          result: [
            {
              changes: keys.map((key) => [
                key,
                key.endsWith(PRICE_GATE_KEY) ? "0x02" : "0x00",
              ]),
            },
          ],
        });
      }
    }
    return base.impl(url, init);
  }) as typeof fetch;
  await assert.rejects(
    checkEmissionDrift({ rpcUrl: "https://rpc.test", fetchImpl: impl }),
    /Invalid emission gate flag/,
  );
});

test("defaults absent runtime gate flags (price gate on, flow gate off)", async () => {
  const gateHex = gateInfoHex();
  const base = fixtureFetch((method) => {
    if (method === "chain_getHeader")
      return {
        number: "0x" + BLOCK.toString(16),
        parentHash: FIXTURE_PARENT_HASH,
      };
    if (method === "state_getRuntimeVersion") return { specVersion: 600 };
    return undefined;
  });
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as {
      method: string;
      params: unknown[];
    };
    if (body.method === "state_call") return Response.json({ result: gateHex });
    return base.impl(url, init);
  }) as typeof fetch;
  const { reasons } = await checkEmissionDrift({
    rpcUrl: "https://rpc.test",
    fetchImpl: impl,
  });
  assert.deepEqual(reasons, []);
});
