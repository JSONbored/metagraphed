// The slot-holder store contract -- the native seam the chain-deregistrations
// lane reads each slot's holder before the registration stream begins
// through (src/deregistration-derivation.ts says why the stream alone cannot
// name it). Same shape discipline as selectedBalanceHistoryStore: a key
// ABSENT from the env means "no store", and the lane derives from the stream
// alone; a key present with the wrong shape is a configuration error worth
// throwing on.
//
// Its PostgreSQL implementation is src/db/state-slot-holders.ts, over
// state.neuron_registrations (migration 0070): one row per holder of a
// (netuid, uid), with the chain's BlockAtRegistration, closed when the slot
// changes hands.

/** A slot and the block of its first registration in the pull. */
export interface SlotAtBlock {
  netuid: number;
  uid: number;
  block_number: number;
}

/** Who held a slot just before the asked block. */
export interface SlotHolder {
  netuid: number;
  uid: number;
  /** SS58, the same form the registration stream names hotkeys in. */
  hotkey: string;
  registered_at_block: number;
}

export interface SlotHolderStore {
  /** For each slot, the newest holder row opened before its block. A slot
   * the state holds no such row for is absent from the answer. */
  predecessors(slots: readonly SlotAtBlock[]): Promise<SlotHolder[]>;
}

export function selectedSlotHolderStore(env: unknown): SlotHolderStore | null {
  if (!env || typeof env !== "object" || !("SLOT_HOLDER_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).SLOT_HOLDER_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).predecessors !== "function"
  )
    throw new TypeError("Invalid native slot holder store");
  return store as SlotHolderStore;
}
