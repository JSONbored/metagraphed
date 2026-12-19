import assert from "node:assert/strict";
import { test } from "vitest";
import { decodeEmissionGateRuntimeInfo } from "../src/emission-gate-runtime-api.ts";

const U = 1n << 64n;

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

function u128(value: bigint): string {
  return le(value, 16);
}

function entry(
  netuid: number,
  values: {
    rawPrice?: bigint;
    unmaturedU?: bigint;
    initialFundingU?: bigint;
    effectivePrice?: bigint;
    priceGateMultiplier?: bigint;
    flowRank?: number;
    flowGateMultiplier?: bigint;
    finalShare?: bigint;
  } = {},
): string {
  return (
    le(BigInt(netuid), 2) +
    u128(values.rawPrice ?? U) +
    u128(values.unmaturedU ?? 0n) +
    u128(values.initialFundingU ?? 0n) +
    u128(values.effectivePrice ?? U) +
    u128(values.priceGateMultiplier ?? U) +
    le(BigInt(values.flowRank ?? 0), 2) +
    u128(values.flowGateMultiplier ?? U) +
    u128(values.finalShare ?? U)
  );
}

function compact(count: number): string {
  if (count < 64) return le(BigInt(count << 2), 1);
  if (count < 16_384) return le(BigInt((count << 2) | 1), 2);
  return le(BigInt((count << 2) | 2), 4);
}

test("decodes the runtime gate inspection fields in SCALE order", () => {
  const hex =
    "0x" +
    compact(2) +
    entry(7, {
      rawPrice: 2n * U,
      unmaturedU: (U * 3n) / 2n,
      initialFundingU: U / 4n,
      effectivePrice: (U * 5n) / 2n,
      priceGateMultiplier: U / 2n,
      flowRank: 9,
      flowGateMultiplier: (U * 3n) / 4n,
      finalShare: U / 8n,
    }) +
    entry(9);
  const rows = decodeEmissionGateRuntimeInfo(hex);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    netuid: 7,
    rawPrice: 2,
    unmaturedU: 1.5,
    initialFundingU: 0.25,
    effectivePrice: 2.5,
    priceGateMultiplier: 0.5,
    flowRank: 9,
    flowGateMultiplier: 0.75,
    finalShare: 0.125,
  });
  assert.equal(rows[1]!.netuid, 9);
  assert.equal(rows[1]!.effectivePrice, 1);
});

test("supports empty, mode-1, mode-2 and mode-3 vector counts", () => {
  assert.deepEqual(decodeEmissionGateRuntimeInfo("0x00"), []);
  const sixtyFour = decodeEmissionGateRuntimeInfo(
    "0x" +
      compact(64) +
      Array.from({ length: 64 }, (_, i) => entry(i + 1)).join(""),
  );
  assert.equal(sixtyFour.length, 64);
  const mode2 = decodeEmissionGateRuntimeInfo(
    "0x0a000000" + entry(1) + entry(2),
  );
  assert.deepEqual(
    mode2.map((row) => row.netuid),
    [1, 2],
  );
  const mode3 = decodeEmissionGateRuntimeInfo(
    "0x0302000000" + entry(1) + entry(2),
  );
  assert.deepEqual(
    mode3.map((row) => row.netuid),
    [1, 2],
  );
});

test("rejects malformed, truncated, oversized and duplicate results", () => {
  for (const hex of ["", "0x0", "0xzz", "0x"]) {
    assert.throws(() => decodeEmissionGateRuntimeInfo(hex), TypeError);
  }
  for (const hex of ["0x", "0x01", "0x02", "0x03", "0x17"]) {
    assert.throws(() => decodeEmissionGateRuntimeInfo(hex), TypeError);
  }
  assert.throws(
    () => decodeEmissionGateRuntimeInfo("0x" + "06400000"),
    RangeError,
  );
  assert.throws(
    () => decodeEmissionGateRuntimeInfo("0x04" + entry(1).slice(0, -2)),
    TypeError,
  );
  assert.throws(
    () => decodeEmissionGateRuntimeInfo("0x08" + entry(1) + "00"),
    TypeError,
  );
  assert.throws(
    () =>
      decodeEmissionGateRuntimeInfo("0x" + compact(2) + entry(3) + entry(3)),
    /Duplicate netuid/,
  );
});
