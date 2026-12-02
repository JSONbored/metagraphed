// The chain core's WeightsSet events by (subnet, uid), from their key table
// (migration 0079).
//
// /chain/weights and /chain/weights/setters count WeightsSet events in a
// window. The event names no account, so the chain core holds it only in
// chain.events, and the lanes read it through the lakehouse-shaped derived
// table: every event of the window joined to its block and its kind, with the
// subnet and uid parsed out of the arguments. Over seven days that is about
// fifty thousand blocks of compressed events, and three such statements a
// window ran past the 30 s statement timeout on every tick (2026-12-01).
//
// chain.weight_sets keeps each WeightsSet event's subnet, uid and block time as
// the writer inserts it, so a window is one range of a small table's index,
// whatever the events around it weigh.
import {
  chainCoreNetwork,
  chainViewsStore,
  type ChainViewsStore,
} from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";

/** One (subnet, uid) group of a window: its WeightsSet count, and the block
 * times of its first and last. A null netuid is an event whose first argument
 * names no subnet (the decoder's bound, below 1024). */
export interface ChainCoreWeightSetGroup {
  netuid: number | null;
  uid: number | null;
  count: number;
  firstMs: number;
  lastMs: number;
}

const count = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

const nullableCount = (value: unknown): number | null | undefined =>
  value === null || value === undefined ? null : (count(value) ?? undefined);

/**
 * Every (subnet, uid) group of WeightsSet events at or after `cutoffMs`, or
 * undefined when the key table cannot answer that window whole: no chain core
 * bound, a window reaching below the events the core holds whole, or the
 * fill of the events held before the table still short of the window.
 *
 * `netuid` narrows to one subnet. The groups come back unordered: the callers
 * own their order and their caps.
 */
export async function loadChainCoreWeightSetGroups(
  env: unknown,
  network: ChainNetworkId,
  cutoffMs: number,
  netuid?: number,
): Promise<ChainCoreWeightSetGroup[] | undefined> {
  const store = chainViewsStore(env);
  if (!store || !Number.isSafeInteger(cutoffMs) || cutoffMs < 0)
    return undefined;
  const core = chainCoreNetwork(network);
  if (netuid !== undefined && !(Number.isSafeInteger(netuid) && netuid >= 0))
    return undefined;
  try {
    return await groupsOf(store, core, cutoffMs, netuid);
  } catch {
    // A database without the key table (one before 0079), or a read that
    // failed: the caller keeps the statement it ran before.
    return undefined;
  }
}

async function groupsOf(
  store: ChainViewsStore,
  core: string,
  cutoffMs: number,
  netuid: number | undefined,
): Promise<ChainCoreWeightSetGroup[] | undefined> {
  // Whole when the events family is whole from before the cutoff (from
  // genesis, any window), and the fill, which keys the rows held before the
  // table newest first, is done or has passed below the window.
  const [window] = await store.query<{
    floor?: unknown;
    floor_ms?: unknown;
    filling?: unknown;
    pending_ms?: unknown;
  }>(
    "SELECT c.complete_from AS floor, " +
      "(SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) FROM chain.blocks b " +
      "WHERE b.network_id = c.network_id AND b.block_number = c.complete_from) AS floor_ms, " +
      "COALESCE((SELECT f.pending_through >= f.first_block FROM chain.weight_set_fill f " +
      "WHERE f.network_id = c.network_id), false) AS filling, " +
      "(SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) FROM chain.weight_set_fill f " +
      "JOIN chain.blocks b ON b.network_id = f.network_id AND b.block_number = f.pending_through " +
      "WHERE f.network_id = c.network_id) AS pending_ms " +
      "FROM chain.coverage c WHERE c.network_id = ? AND c.family = 'events'",
    [core],
  );
  const floor = count(window?.floor);
  if (floor === null) return undefined;
  if (floor > 0) {
    const floorMs = count(window?.floor_ms);
    if (floorMs === null || floorMs > cutoffMs) return undefined;
  }
  if (window?.filling === true) {
    // Every block above pending_through is keyed; the window is whole once
    // that block lies before it.
    const pendingMs = count(window.pending_ms);
    if (pendingMs === null || pendingMs >= cutoffMs) return undefined;
  } else if (window?.filling !== false) return undefined;
  const narrowed = netuid !== undefined;
  const rows = await store.query<{
    netuid?: unknown;
    uid?: unknown;
    n?: unknown;
    first_ms?: unknown;
    last_ms?: unknown;
  }>(
    "SELECT s.netuid, s.uid, count(*) AS n, min(s.observed_ms) AS first_ms, max(s.observed_ms) AS last_ms " +
      "FROM chain.weight_sets s WHERE s.network_id = ? AND s.observed_ms >= ?" +
      (narrowed ? " AND s.netuid = ?" : "") +
      " GROUP BY s.netuid, s.uid",
    narrowed ? [core, cutoffMs, netuid] : [core, cutoffMs],
  );
  const groups: ChainCoreWeightSetGroup[] = [];
  for (const row of rows) {
    const group = {
      netuid: nullableCount(row.netuid),
      uid: nullableCount(row.uid),
      count: count(row.n),
      firstMs: count(row.first_ms),
      lastMs: count(row.last_ms),
    };
    // A group the table cannot have produced is a read this reader does not
    // understand: the caller keeps its statement rather than a guess.
    if (
      group.netuid === undefined ||
      group.uid === undefined ||
      group.count === null ||
      group.count === 0 ||
      group.firstMs === null ||
      group.lastMs === null
    )
      return undefined;
    groups.push(group as ChainCoreWeightSetGroup);
  }
  return groups;
}
