import type { BurnOwner } from "./burn-uids.ts";

export interface NeuronSnapshotStore {
  subnetRows(
    netuid: number,
    validatorsOnly: boolean,
  ): Promise<Record<string, unknown>[]>;
  /**
   * One mechanism's neurons (#13162): the subnet's rows with the mechanism's
   * own incentive and rank, plus each UID's `weight_targets`/`weights` and
   * `bond_targets`/`bonds` as the chain stores them at the mechanism's
   * storage index. Null when the store cannot answer a mechanism (no
   * metagraph observed yet) -- never mechanism 0's rows under another id.
   * A `uid` reads that one neuron and its own vectors alone, its rank still
   * the subnet's. Optional: a store without it serves no mechanism scope.
   */
  mechanismRows?(
    netuid: number,
    mechid: number,
    validatorsOnly: boolean,
    uid?: number,
  ): Promise<Record<string, unknown>[] | null>;
  /** The subnet owner's keys, which decide its burn UIDs (src/burn-uids.ts). */
  burnOwner(netuid: number): Promise<BurnOwner | null>;
}

export function selectedNeuronSnapshotStore(
  env: unknown,
): NeuronSnapshotStore | null {
  if (!env || typeof env !== "object" || !("NEURON_SNAPSHOT_STORE" in env))
    return null;
  const store = env.NEURON_SNAPSHOT_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    !("subnetRows" in store) ||
    typeof store.subnetRows !== "function" ||
    !("burnOwner" in store) ||
    typeof store.burnOwner !== "function"
  )
    throw new TypeError("Invalid native neuron snapshot store");
  return store as NeuronSnapshotStore;
}
