// Runtime-computed emission gate inputs (Finney runtime 600+).
//
// Runtime 600 moved stage 1 from raw SubnetMovingPrice to a maturity-discounted
// effective price (FlowPriceMaturityLambda) and made the price/flow gates
// toggleable. Reimplementing the credited-flow decay arithmetic here would be
// a second copy of storage that only moves every block at 432,000-block time
// constants; the runtime already exposes the exact stage-1/2/3 inspection via
// SubnetInfoRuntimeApi.get_all_emission_gate_info. Decode that bounded SCALE
// result and use its measured effective price as stage 1's input.

import { u64f64U128ToFloat } from "./network-parameters.ts";

export const EMISSION_GATE_RUNTIME_API =
  "SubnetInfoRuntimeApi_get_all_emission_gate_info";

/** Runtime-computed inspection for one emission-eligible subnet. */
export interface EmissionGateRuntimeInfo {
  netuid: number;
  rawPrice: number;
  unmaturedU: number;
  initialFundingU: number;
  effectivePrice: number;
  priceGateMultiplier: number;
  flowRank: number;
  flowGateMultiplier: number;
  finalShare: number;
}

const MAX_ENTRIES = 4096;
const ENTRY_BYTES = 2 + 16 * 7 + 2;

function toBytes(hex: string): Uint8Array {
  if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) {
    throw new TypeError("Emission gate runtime result is not hex");
  }
  const bytes = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  }
  return bytes;
}

function compactLength(bytes: Uint8Array, at: number): [number, number] {
  if (at >= bytes.length) throw new TypeError("Truncated emission gate count");
  const first = bytes[at]!;
  const mode = first & 0b11;
  if (mode === 0) return [first >> 2, at + 1];
  if (mode === 1) {
    if (at + 1 >= bytes.length)
      throw new TypeError("Truncated emission gate count");
    return [(bytes[at]! | (bytes[at + 1]! << 8)) >>> 2, at + 2];
  }
  if (mode === 2) {
    if (at + 3 >= bytes.length)
      throw new TypeError("Truncated emission gate count");
    const value =
      (bytes[at]! |
        (bytes[at + 1]! << 8) |
        (bytes[at + 2]! << 16) |
        (bytes[at + 3]! << 24)) >>>
      2;
    return [value, at + 4];
  }
  const width = (first >> 2) + 4;
  if (width > 4 || at + width >= bytes.length) {
    throw new TypeError("Unsupported emission gate count");
  }
  let value = 0;
  for (let i = width; i >= 1; i -= 1) {
    value = value * 256 + bytes[at + i]!;
  }
  return [value, at + 1 + width];
}

function readU128(bytes: Uint8Array, at: number): bigint {
  let value = 0n;
  for (let i = 15; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[at + i]!);
  }
  return value;
}

/** Decode the complete SCALE `Vec<EmissionGateInfo>` answer; no trailing bytes. */
export function decodeEmissionGateRuntimeInfo(
  hex: string,
): EmissionGateRuntimeInfo[] {
  const bytes = toBytes(hex);
  const [count, start] = compactLength(bytes, 0);
  if (count > MAX_ENTRIES) {
    throw new RangeError("Emission gate runtime result is too large");
  }
  const expected = start + count * ENTRY_BYTES;
  if (bytes.length !== expected) {
    throw new TypeError("Emission gate runtime result has the wrong length");
  }
  const result: EmissionGateRuntimeInfo[] = [];
  const seen = new Set<number>();
  let offset = start;
  for (let i = 0; i < count; i += 1) {
    const netuid = bytes[offset]! | (bytes[offset + 1]! << 8);
    offset += 2;
    if (seen.has(netuid)) {
      throw new TypeError("Duplicate netuid in emission gate runtime result");
    }
    seen.add(netuid);
    const rawPrice = readU128(bytes, offset);
    offset += 16;
    const unmaturedU = readU128(bytes, offset);
    offset += 16;
    const initialFundingU = readU128(bytes, offset);
    offset += 16;
    const effectivePrice = readU128(bytes, offset);
    offset += 16;
    const priceGateMultiplier = readU128(bytes, offset);
    offset += 16;
    const flowRank = bytes[offset]! | (bytes[offset + 1]! << 8);
    offset += 2;
    const flowGateMultiplier = readU128(bytes, offset);
    offset += 16;
    const finalShare = readU128(bytes, offset);
    offset += 16;
    result.push({
      netuid,
      rawPrice: u64f64U128ToFloat(rawPrice),
      unmaturedU: u64f64U128ToFloat(unmaturedU),
      initialFundingU: u64f64U128ToFloat(initialFundingU),
      effectivePrice: u64f64U128ToFloat(effectivePrice),
      priceGateMultiplier: u64f64U128ToFloat(priceGateMultiplier),
      flowRank,
      flowGateMultiplier: u64f64U128ToFloat(flowGateMultiplier),
      finalShare: u64f64U128ToFloat(finalShare),
    });
  }
  return result;
}
