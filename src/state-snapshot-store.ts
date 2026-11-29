// The state-snapshot store contract: the write seam a producer's complete read
// of one storage family lands through (schemas-src/state-snapshot.ts). Same
// shape discipline as selectedRootBasketStore: a key ABSENT from the env means
// "no store", which the sync route answers as unprovisioned; a key present
// with the wrong shape is a configuration error worth throwing on.
import type { StateSnapshot } from "../schemas-src/state-snapshot.ts";

/** Thrown by a store when a snapshot is older than the one its family holds. */
export const STATE_SNAPSHOT_STALE = "STATE_SNAPSHOT_STALE";

export interface StateSnapshotReceipt {
  family: StateSnapshot["family"];
  block_number: number;
  /** Rows the family's tables hold after the replace, per table. */
  rows: Record<string, number>;
}

export interface StateSnapshotStore {
  /** Replace the family's tables with this snapshot, atomically. */
  replace(snapshot: StateSnapshot): Promise<StateSnapshotReceipt>;
}

export function selectedStateSnapshotStore(
  env: unknown,
): StateSnapshotStore | null {
  if (!env || typeof env !== "object" || !("STATE_SNAPSHOT_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).STATE_SNAPSHOT_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).replace !== "function"
  )
    throw new TypeError("Invalid native state snapshot store");
  return store as StateSnapshotStore;
}
