// The current weight vectors from the state schema (ADR 0029 phase 3,
// migration 0073's state.weights) behind the store
// /subnets/{netuid}/weights/similarity reads through
// (src/subnet-weight-similarity-store.ts).
//
// One read through the weights_current partial index: a subnet's mechanism-0
// rows (storage index = netuid), at most WEIGHT_VECTOR_ROW_CAP + 1 of them in
// UID order, each with its UID's current hotkey from neuron_registrations.
// Null before the producer has observed the weights family, so an unfilled
// table is the decline and never "no validator sets weights".

import { encodeAccountId32 } from "../ss58.ts";
import {
  WEIGHT_VECTOR_ROW_CAP,
  type SubnetWeightVectorsStore,
} from "../subnet-weight-similarity-store.ts";
import {
  COMPLETED_WEIGHTS,
  MECHANISM_STRIDE,
  type StateQuery,
} from "./state-neurons.ts";

type WeightRow = {
  ms: string;
  uid: number | null;
  hotkey: string | null;
  targets: number[] | null;
  weights: number[] | null;
};

export function createStateWeightVectorsStore(
  state: StateQuery,
): SubnetWeightVectorsStore {
  return Object.freeze({
    async vectors(netuid: number) {
      // A higher storage index belongs to another subnet's mechanism.
      if (!Number.isInteger(netuid) || netuid < 0 || netuid >= MECHANISM_STRIDE)
        throw new TypeError("Invalid native subnet weight vectors identity");
      // The left join preserves the stamp of a measured empty subnet. A
      // registration is current at the metagraph's own completed pass.
      const rows = await state.query<WeightRow>(
        "SELECT (extract(epoch FROM o.observed_at) * 1000)::bigint::text AS ms, " +
          "w.uid, encode(r.hotkey, 'hex') AS hotkey, w.targets, w.weights " +
          "FROM observations o LEFT JOIN weights w ON w.netuid_index = ? AND w.valid_to IS NULL " +
          "LEFT JOIN observations m ON m.family = 'metagraph' " +
          "LEFT JOIN neuron_registrations r ON r.netuid = w.netuid_index AND r.uid = w.uid " +
          "AND r.valid_from <= m.block_number AND (r.valid_to IS NULL OR r.valid_to > m.block_number) " +
          `WHERE ${COMPLETED_WEIGHTS} ` +
          `ORDER BY w.uid LIMIT ${WEIGHT_VECTOR_ROW_CAP + 1}`,
        [netuid],
      );
      if (!rows.length) return null;
      return {
        observed_ms: Number(rows[0]!.ms),
        rows: rows
          .filter((row) => row.uid !== null)
          .map((row) => ({
            uid: Number(row.uid),
            hotkey: row.hotkey
              ? (encodeAccountId32(
                  Uint8Array.from(Buffer.from(row.hotkey, "hex")),
                ) as string)
              : null,
            targets: (row.targets ?? []).map(Number),
            weights: (row.weights ?? []).map(Number),
          })),
      };
    },
  });
}
