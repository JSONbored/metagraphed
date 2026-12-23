// The state-sync store seam (ADR 0029 phases 2 and 3): the write contract
// the state-sync route lands a producer's chunk through, and the refusals it
// answers for. The PostgreSQL writer is src/db/state-sync.ts; this seam keeps
// it out of the data tier's route graph. Same shape discipline as
// selectedStateSnapshotStore: a key ABSENT from the env means "no store",
// which the route answers as unprovisioned; a key present with the wrong
// shape is a configuration error worth throwing on.
import type { StateSync } from "../schemas-src/state-sync.ts";

export interface StateSyncQuery {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

export interface StateSyncDatabase {
  transaction<T>(callback: (tx: StateSyncQuery) => Promise<T>): Promise<T>;
  read: StateSyncQuery;
}

/** What one chunk did. `applied` is false for a chunk its pass already
 * holds; `complete` is true once every chunk of the pass has landed. */
export interface StateSyncReceipt {
  family: StateSync["family"];
  block_number: number;
  chunk: number;
  applied: boolean;
  complete: boolean;
  opened: number;
  closed: number;
  /** Per-epoch rows inserted (metagraph, hotkey-alpha) or balance days
   * written (balances). */
  written: number;
}

export interface SubnetBoundaries {
  subnets: number;
  identities: number;
  through: number;
  blocks: number[];
}

export interface StateSyncStore {
  /** Finalized change blocks after each completed forward observation. */
  subnetBoundaries?(): Promise<SubnetBoundaries | null>;
  /** The size of the database the store writes, which bounds history
   * (src/state-history.ts). */
  databaseBytes?(): Promise<number>;
  write(body: StateSync): Promise<StateSyncReceipt>;
}

/** A chunk for a block older than its family's pass or observation. */
export const STATE_SYNC_STALE = "STATE_SYNC_STALE";
/** A chunk that disagrees with its pass, or with the chain core, about the
 * block it was read at. */
export const STATE_SYNC_CONFLICT = "STATE_SYNC_CONFLICT";
/** A history chunk that gave way to a live pass. The same chunk succeeds
 * later. */
export const STATE_SYNC_BUSY = "STATE_SYNC_BUSY";
/** A chunk whose rows contradict its own declaration. */
export const STATE_SYNC_INVALID = "STATE_SYNC_INVALID";

export function selectedStateSyncStore(env: unknown): StateSyncStore | null {
  if (!env || typeof env !== "object" || !("STATE_SYNC_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).STATE_SYNC_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).write !== "function"
  )
    throw new TypeError("Invalid native state sync store");
  return store as StateSyncStore;
}
