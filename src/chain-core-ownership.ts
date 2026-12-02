// The chain-ownership lane's SubnetOwnerChanged stream, read from the chain
// core by its event kind (ADR 0029 phase 1).
//
// Through the lanes' derived chain_events table (src/chain-core-projection.ts)
// the stream is every event the core holds whole, each joined to its block for
// its time and to its kind for its name, and only then filtered to the one
// kind: the read grows with the backfill, and from about block 8.77M it ran
// into the 30 s statement timeout on every tick (2026-12-02), so the lane
// declined and the staleness watchdog reported chain-ownership absent.
//
// Read by the kind's id instead, the columnstore's bloom(kind) sparse index
// skips every compressed batch that holds no such event and events_kind serves
// the uncompressed chunks, so the read is the handful of rows the stream holds
// plus one bloom check per batch. The id is a smallint read from
// chain.event_kinds, written into the statement as a literal so the planner
// sees a constant for the sparse index, and checked as one before it is.
//
// THE SAME ROWS, NOT NEAR ONES. The columns, names and SQL types are the
// derived table's (`pallet`, `method`, `args` as text, `observed_at` as the
// block's epoch ms), from the first block the events family holds whole:
// tests/chain-core-ownership.test.ts holds both reads against one fixture.
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";
import { OWNERSHIP_CHANGE_EVENT_METHOD } from "./subnet-ownership-history.ts";

/** (method, network): the events family's floor block and its time, and the
 * SubnetOwnerChanged kind, null when the core has never stored one. */
const FLOOR_SQL =
  "SELECT c.complete_from AS floor_block, " +
  "chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS floor_ms, " +
  "(SELECT k.kind FROM chain.event_kinds k WHERE k.pallet = 'SubtensorModule' " +
  "AND k.name = ?) AS kind " +
  "FROM chain.coverage c JOIN chain.blocks b " +
  "ON b.network_id = c.network_id AND b.block_number = c.complete_from " +
  "WHERE c.network_id = ? AND c.family = 'events'";

/** (network, floor block), with the checked kind inlined: the stream, oldest
 * first, in the derived table's columns. */
const rowsSql = (kind: number) =>
  "SELECT e.block_number, k.pallet, k.name AS method, e.args::text AS args, " +
  "chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at " +
  "FROM chain.events e JOIN chain.blocks b " +
  "ON b.network_id = e.network_id AND b.block_number = e.block_number " +
  "JOIN chain.event_kinds k ON k.kind = e.kind " +
  `WHERE e.network_id = ? AND e.block_number >= ? AND e.kind = ${kind} ` +
  "ORDER BY e.block_number ASC, e.event_index ASC";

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
 * cannot answer it whole (no events coverage, an unreadable floor or kind, a
 * failed read), so the lane declines and its previous artifact stays.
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
      kind?: unknown;
    }>(FLOOR_SQL, [OWNERSHIP_CHANGE_EVENT_METHOD, core]);
    if (!floor) return null;
    const block = wholeNumber(floor.floor_block);
    const ms = wholeNumber(floor.floor_ms);
    if (block === null || ms === null) return null;
    const fromMs = block === 0 ? null : ms;
    // A kind the core has never stored is a stream with no rows: the producer
    // registers each kind with its first event.
    if (floor.kind === null || floor.kind === undefined)
      return { rows: [], fromMs };
    const kind = wholeNumber(floor.kind);
    if (kind === null || kind > 32_767) return null;
    const rows = await store.query<ChainCoreOwnershipRow>(rowsSql(kind), [
      core,
      block,
    ]);
    return { rows, fromMs };
  } catch {
    return null;
  }
}
