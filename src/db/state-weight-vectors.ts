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

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

type WeightRow = {
  uid: number;
  hotkey: string | null;
  targets: number[];
  weights: number[];
};

export function createStateWeightVectorsStore(
  state: Query,
): SubnetWeightVectorsStore {
  return Object.freeze({
    async vectors(netuid: number) {
      // A netuid is a u16; a store must not widen it into a scan nothing can
      // have asked for.
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid native subnet weight vectors identity");
      const [observed] = await state.query<{ ms: string }>(
        "SELECT (extract(epoch FROM observed_at) * 1000)::bigint::text AS ms " +
          "FROM observations WHERE family = ?",
        ["weights"],
      );
      if (!observed) return null;
      const rows = await state.query<WeightRow>(
        "SELECT w.uid, encode(r.hotkey, 'hex') AS hotkey, w.targets, w.weights " +
          "FROM weights w LEFT JOIN neuron_registrations r " +
          "ON r.netuid = w.netuid_index AND r.uid = w.uid AND r.valid_to IS NULL " +
          "WHERE w.netuid_index = ? AND w.valid_to IS NULL " +
          `ORDER BY w.uid LIMIT ${WEIGHT_VECTOR_ROW_CAP + 1}`,
        [netuid],
      );
      return {
        observed_ms: Number(observed.ms),
        rows: rows.map((row) => ({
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
