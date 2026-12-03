// The chain-ownership lane's SubnetOwnerChanged stream, read from the chain
// core (ADR 0029 phase 1).
//
// Through the lanes' derived chain_events table (src/chain-core-projection.ts)
// the stream was every event the core holds whole, each joined to its block
// for its time and to its kind for its name, and only then filtered to the one
// kind: from about block 8.77M it ran into the 30 s statement timeout on every
// tick. Read from chain.events by the kind's id instead, it was still one scan
// of every compressed batch from the floor to the head, which the fleet ran in
// parallel into the same timeout on every tick from 2026-12-02 (the floor near
// block 8.38M), and the read grows with the backfill toward genesis.
//
// So the stream is read from chain.subnet_owner_changes (migration 0100),
// which the chain core's insert trigger keeps beside the columnstore: the
// stream's own rows by their primary key, at any depth of history. Until the
// writer's fill of the rows held before 0100 has passed its first block the
// table is not the whole stream, and the read declines, leaving the lane's
// previous artifact.
//
// THE SAME ROWS, NOT NEAR ONES. The columns, names and SQL types are the
// derived table's (`pallet`, `method`, `args` as text, `observed_at` as the
// block's epoch ms), from the first block the events family holds whole:
// tests/chain-core-ownership.test.ts holds both reads against one fixture.
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";

/** (network): the events family's floor block and its time, and whether the
 * fill of the rows held before 0100 is done. */
const FLOOR_SQL =
  "SELECT c.complete_from AS floor_block, " +
  "chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS floor_ms, " +
  "NOT EXISTS (SELECT FROM chain.subnet_owner_change_fill f " +
  "WHERE f.network_id = c.network_id AND f.pending_through >= f.first_block) AS filled " +
  "FROM chain.coverage c JOIN chain.blocks b " +
  "ON b.network_id = c.network_id AND b.block_number = c.complete_from " +
  "WHERE c.network_id = ? AND c.family = 'events'";

/** (network, floor block): the stream, oldest first, in the derived table's
 * columns. */
const ROWS_SQL =
  "SELECT o.block_number, k.pallet, k.name AS method, o.args::text AS args, " +
  "chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at " +
  "FROM chain.subnet_owner_changes o JOIN chain.blocks b " +
  "ON b.network_id = o.network_id AND b.block_number = o.block_number " +
  "JOIN chain.event_kinds k ON k.kind = o.kind " +
  "WHERE o.network_id = ? AND o.block_number >= ? " +
  "ORDER BY o.block_number ASC, o.event_index ASC";

/** A non-negative safe integer the driver returned (a number, a bigint, or a
 * bigint's digits), or null: an absent value is never read as zero. */
function wholeNumber(value: unknown): number | null {
  if (
    typeof value !== "number" &&
    typeof value !== "bigint" &&
    typeof value !== "string"
  )
    return null;
  if (typeof value === "string" && !/^\d+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** One SubnetOwnerChanged row, in the derived chain_events table's columns:
 * `args` is the event's JSON text and `observed_at` its block's epoch ms. */
export type ChainCoreOwnershipRow = {
  block_number: unknown;
  pallet: unknown;
  method: unknown;
  args: unknown;
  observed_at: unknown;
};

/** What the chain core holds of the stream. `fromMs` is the first whole
 * block's time, or null when the events family reaches genesis. */
export interface ChainCoreOwnershipStream {
  rows: ChainCoreOwnershipRow[];
  fromMs: number | null;
}

/**
 * The SubnetOwnerChanged stream the chain core holds whole: undefined where no
 * chain core is bound (the caller keeps its own source), null where the core
 * cannot answer it whole (no events coverage, an unreadable floor, the fill of
 * the rows held before 0100 not done, a failed read), so the lane declines and
 * its previous artifact stays.
 */
export async function loadChainCoreOwnershipRows(
  env: unknown,
  network: ChainNetworkId,
): Promise<ChainCoreOwnershipStream | null | undefined> {
  const store = chainViewsStore(env);
  if (!store) return undefined;
  const core = chainCoreNetwork(network);
  try {
    const [floor] = await store.query<{
      floor_block?: unknown;
      floor_ms?: unknown;
      filled?: unknown;
    }>(FLOOR_SQL, [core]);
    if (!floor) return null;
    const block = wholeNumber(floor.floor_block);
    const ms = wholeNumber(floor.floor_ms);
    if (block === null || ms === null) return null;
    // Before the fill has passed its first block, rows held before 0100 may
    // be missing: not the whole stream.
    if (floor.filled !== true) return null;
    const fromMs = block === 0 ? null : ms;
    const rows = await store.query<ChainCoreOwnershipRow>(ROWS_SQL, [
      core,
      block,
    ]);
    return { rows, fromMs };
  } catch {
    return null;
  }
}
