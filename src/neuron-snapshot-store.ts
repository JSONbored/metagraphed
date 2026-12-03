import type { BurnOwner } from "./burn-uids.ts";

export interface NeuronSnapshotStore {
  subnetRows(
    netuid: number,
    validatorsOnly: boolean,
  ): Promise<Record<string, unknown>[]>;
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
