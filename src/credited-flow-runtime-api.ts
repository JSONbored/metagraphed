// Subtensor v509 and v600, pallets/subtensor/src/rpc_info/flow_info.rs.
// Both methods inspect the same pinned state as the emission gate.
import type { CreditedFlow, FlowParams } from "../schemas-src/shared.ts";
import { decode } from "./chain-storage-read.ts";
import { fixedPointText } from "./market-capture.ts";
import type { SubtensorPinnedStorage } from "./subtensor-pinned-storage.ts";

export const CREDITED_FLOW_RUNTIME_API =
  "SubnetInfoRuntimeApi_get_all_credited_flow";
export const FLOW_PARAMS_RUNTIME_API = "SubnetInfoRuntimeApi_get_flow_params";

// The runtime has 4096 slots including root, which never has a flow row.
const MAX_ROWS = 4095;
const ROW_BYTES = 2 + 16 * 3 + 2;
// The extra byte keeps the high bit of an unsigned U64F64 positive.
const unsigned = (bits: bigint) => fixedPointText(bits, 17, 64);

/** N is an integer. U and R have different precision and signedness. */
export function decodeCreditedFlow(hex: string): Map<number, CreditedFlow> {
  if (hex.length > 2 + 2 * (2 + MAX_ROWS * ROW_BYTES))
    throw new RangeError("Credited flow result is too large");
  return decode(hex, (s) => {
    const count = s.length(MAX_ROWS);
    const prefix = count < 64 ? 1 : 2;
    if (hex.length !== 2 + 2 * (prefix + count * ROW_BYTES))
      throw new RangeError("Credited flow result has the wrong length");
    const rows = new Map<number, CreditedFlow>();
    for (let i = 0; i < count; i++) {
      const netuid = Number(s.uint(2));
      if (!netuid || netuid > MAX_ROWS || rows.has(netuid))
        throw new RangeError("Invalid or duplicate credited flow subnet");
      rows.set(netuid, {
        net_rao: BigInt.asIntN(128, s.uint(16)).toString(),
        unmatured_rao: unsigned(s.uint(16)),
        credited_rao: fixedPointText(s.uint(16), 16, 32),
        flow_rank: Number(s.uint(2)),
      });
    }
    return rows;
  });
}

/** FlowParams occupies 125 bytes plus the optional u64 start height. */
export function decodeFlowParams(hex: string): FlowParams {
  if (hex.length > 2 + 2 * 133)
    throw new RangeError("Flow parameters result is too large");
  return decode(hex, (s) => ({
    start_block: s.option(() => s.uint(8).toString()),
    price_gate_enabled: s.bool(),
    flow_gate_enabled: s.bool(),
    price_maturity_lambda: unsigned(s.uint(16)),
    decay_rate: s.uint(8).toString(),
    maturity_rate: s.uint(8).toString(),
    bar_rank: Number(s.uint(2)),
    bar_quantile: unsigned(s.uint(16)),
    gate_exponent: unsigned(s.uint(16)),
    temperature: unsigned(s.uint(16)),
    burn_bonus_bps: s.uint(8).toString(),
    flow_lock_bonus_bps: s.uint(8).toString(),
    short_min_hold: s.uint(8).toString(),
    cover_cap_bps: s.uint(8).toString(),
    pending_cover_bps: s.uint(8).toString(),
  }));
}

/** An unavailable inspection must not suppress the other or the gate. */
export async function readCreditedFlow(
  storage: Pick<SubtensorPinnedStorage, "callRuntime">,
  blockHash: string,
) {
  const [rows, params] = await Promise.all([
    storage
      .callRuntime(CREDITED_FLOW_RUNTIME_API, "0x", blockHash)
      .then(decodeCreditedFlow)
      .catch(() => null),
    storage
      .callRuntime(FLOW_PARAMS_RUNTIME_API, "0x", blockHash)
      .then(decodeFlowParams)
      .catch(() => null),
  ]);
  return { rows, params };
}
