// The state-sync store seam (ADR 0029 phases 2 and 3): the write contract
// the state-sync route lands a producer's chunk through, and the refusals it
// answers for. The PostgreSQL writer is src/db/state-sync.ts; this seam keeps
// it out of the data tier's route graph. Same shape discipline as
// selectedStateSnapshotStore: a key ABSENT from the env means "no store",
// which the route answers as unprovisioned; a key present with the wrong
// shape is a configuration error worth throwing on.
import type { StateSync } from "../schemas-src/state-sync.ts";
import type { SubnetRegistrations } from "./db/subnet-registrations.ts";
import type {
  StateHistoryPost,
  StateHistorySegment,
} from "../schemas-src/state-history.ts";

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

/** What one history post did (src/db/state-history.ts). `applied` is false
 * where the store already held all of it; `complete` is true once its segment
 * is whole. */
export interface StateHistoryReceipt {
  family: string;
  segment?: StateHistorySegment;
  chunk?: number;
  applied: boolean;
  complete: boolean;
  /** Rows inserted, and held rows that grew or were taken into another. */
  written: number;
  joined: number;
}

/** What a family's history holds. */
export interface StateHistoryCoverage {
  family: string;
  /** False while the live lane has observed nothing of the family, so it has
   * no floor yet: ask again later. */
  ready: boolean;
  /** The first live block, which every history row ends at or before; null while
   * not ready, and for block roots, which have no live lane. */
  floor: number | null;
  /** The lowest block whole segments reach from the floor without a gap: how
   * far back public reads go. */
  complete_from: number | null;
  /** Each subnet's own floor, by netuid (or storage index). */
  subnet_floors: Record<string, number>;
  /** The blocks whole segments cover, joined where they touch under one
   * interval. */
  coverage: { from: number; to: number; interval: number }[];
  segments: (StateHistorySegment & {
    chunks: number;
    received: number;
    rows: number;
    whole: boolean;
  })[];
  /** The `after` of the next page of segments, or null on the last. */
  next: number | null;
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
  /** One post of a walk of older blocks (schemas-src/state-history.ts). */
  writeHistory?(body: StateHistoryPost): Promise<StateHistoryReceipt>;
  /** Which subnet each netuid was, by block. */
  registrations?(): Promise<SubnetRegistrations>;
  /** What the walk holds of a family, one page of segments at a time. */
  history?(
    family: string,
    scope: string,
    after: number,
  ): Promise<StateHistoryCoverage | null>;
  write(body: StateSync): Promise<StateSyncReceipt>;
}

/** A chunk for a block older than its family's pass or observation. */
export const STATE_SYNC_STALE = "STATE_SYNC_STALE";
/** A chunk that disagrees with its pass, or with the chain core, about the
 * block it was read at. */
export const STATE_SYNC_CONFLICT = "STATE_SYNC_CONFLICT";
/** A chunk that cannot be written yet: history that gave way to a live pass,
 * or a subnet's new registration block whose events the chain core does not
 * hold. The same chunk succeeds later. */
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
