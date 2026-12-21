import assert from "node:assert/strict";
import { test } from "vitest";
import {
  decodeCreditedFlow,
  decodeFlowParams,
} from "../src/credited-flow-runtime-api.ts";
import {
  CreditedFlowSchema,
  FlowParamsSchema,
} from "../schemas-src/shared.ts";

function le(value: bigint, width: number) {
  return Array.from({ length: width }, (_, index) =>
    ((value >> BigInt(index * 8)) & 255n).toString(16).padStart(2, "0"),
  ).join("");
}

const Q = 1n << 64n;
const row = (netuid: number, n = 0n, u = 0n, r = 0n, rank = 0) =>
  le(BigInt(netuid), 2) +
  le(n, 16) +
  le(u, 16) +
  le(r, 16) +
  le(BigInt(rank), 2);

test("decodes signed net and credited flow separately from unsigned unmatured rao", () => {
  const rows = decodeCreditedFlow(
    "0x08" +
      row(9, -(1n << 127n), Q * Q - 1n, -1n, 1) +
      row(2, Q + 1n, 1n, -(1n << 127n)),
  );
  assert.deepEqual(CreditedFlowSchema.parse(rows.get(9)), {
    net_rao: "-170141183460469231731687303715884105728",
    unmatured_rao:
      "18446744073709551615.9999999999999999999457898913757247782996273599565029144287109375",
    credited_rao: "-0.00000000023283064365386962890625",
    flow_rank: 1,
  });
  assert.deepEqual(CreditedFlowSchema.parse(rows.get(2)), {
    net_rao: "18446744073709551617",
    unmatured_rao:
      "0.0000000000000000000542101086242752217003726400434970855712890625",
    credited_rao: "-39614081257132168796771975168",
    flow_rank: 0,
  });
  assert.equal(decodeCreditedFlow("0x00").size, 0);
  const many = Array.from({ length: 64 }, (_, i) => row(i + 1)).join("");
  assert.equal(decodeCreditedFlow("0x0101" + many).size, 64);
});

test("rejects malformed, oversized, duplicate and root flow entries", () => {
  for (const hex of [
    "0x04" + row(0),
    "0x04" + row(4096),
    "0x08" + row(1) + row(1),
    "0x04" + row(1).slice(2),
    "0x04" + row(1) + "00",
    "0x0140",
    "0x" + "00".repeat(4096 * 52),
  ])
    assert.throws(() => decodeCreditedFlow(hex), RangeError);
});

test("decodes all flow parameters and distinguishes unset from block zero", () => {
  const values =
    "0100" +
    le(Q / 2n, 16) +
    le(Q - 1n, 8) +
    le(216000n, 8) +
    le(32n, 2) +
    le((3n * Q) / 4n, 16) +
    le(3n * Q, 16) +
    le(50n * Q, 16) +
    [9n, 10n, 50400n, 12000n, 3000n].map((n) => le(n, 8)).join("");
  const params = decodeFlowParams("0x00" + values);
  assert.deepEqual(FlowParamsSchema.parse(params), {
    start_block: null,
    price_gate_enabled: true,
    flow_gate_enabled: false,
    price_maturity_lambda: "0.5",
    decay_rate: "18446744073709551615",
    maturity_rate: "216000",
    bar_rank: 32,
    bar_quantile: "0.75",
    gate_exponent: "3",
    temperature: "50",
    burn_bonus_bps: "9",
    flow_lock_bonus_bps: "10",
    short_min_hold: "50400",
    cover_cap_bps: "12000",
    pending_cover_bps: "3000",
  });
  assert.equal(decodeFlowParams("0x01" + le(0n, 8) + values).start_block, "0");
  for (const invalid of [
    "0x02" + values,
    "0x0002" + values.slice(2),
    "0x00" + values.slice(2),
    "0x00" + values + "00",
    "0x01" + le(0n, 8) + values + "00",
  ])
    assert.throws(() => decodeFlowParams(invalid), RangeError);
});
