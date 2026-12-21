import assert from "node:assert/strict";
import { test } from "vitest";
import { decodeEmissionGateRuntimeInfo } from "../src/emission-gate-runtime-api.ts";
import { EmissionGateSchema } from "../schemas-src/shared.ts";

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
      rawPrice: 3n * U,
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
    inspection: {
      raw_price_tao: "3",
      unmatured_rao: "1.5",
      initial_funding_rao: "0.25",
      effective_price_tao: "2.5",
      price_gate_multiplier: "0.5",
      flow_rank: 9,
      flow_gate_multiplier: "0.75",
      final_weight: "0.125",
    },
    effectivePrice: 2.5,
    flowGateMultiplier: 0.75,
  });
  assert.equal(rows[1]!.netuid, 9);
  assert.equal(rows[1]!.effectivePrice, 1);
  assert.equal(rows[1]!.inspection.flow_rank, 0);
});

test("keeps all 128 unsigned bits, including fractions of a rao", () => {
  const [row] = decodeEmissionGateRuntimeInfo(
    "0x04" +
      entry(64, {
        unmaturedU: U * U - 1n,
        initialFundingU: 1n,
        flowRank: 65_535,
      }),
  );
  const actual = EmissionGateSchema.parse(row!.inspection);
  assert.equal(
    actual.unmatured_rao,
    "18446744073709551615.9999999999999999999457898913757247782996273599565029144287109375",
  );
  assert.equal(
    actual.initial_funding_rao,
    "0.0000000000000000000542101086242752217003726400434970855712890625",
  );
  assert.equal(actual.flow_rank, 65_535);
  for (const invalid of [
    { flow_rank: -1 },
    { flow_rank: 65_536 },
    { final_weight: 1 },
    { unmatured_rao: "-1" },
    { initial_funding_rao: "1e-9" },
  ]) {
    assert.equal(
      EmissionGateSchema.safeParse({ ...actual, ...invalid }).success,
      false,
    );
  }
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
  assert.throws(
    () => decodeEmissionGateRuntimeInfo("0x" + "00".repeat(5 + 4096 * 116 + 1)),
    RangeError,
  );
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
