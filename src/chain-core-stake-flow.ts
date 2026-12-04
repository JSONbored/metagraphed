// The stake-flow projection's windows from the chain core, its events folded
// per block before each block's time is joined.
//
// Read through the lanes' derived account_events table
// (src/chain-core-projection.ts), every StakeAdded and StakeRemoved row of a
// window met chain.blocks for its time before the rows were grouped. The
// planner reads the columnstore's kind filter as keeping a few rows in a
// hundred, so it probed blocks_pkey once per event, and the 90-day window ran
// 5-6 s on every lane tick (2026-12-04). Here the events are first folded per
// (block, netuid, kind), so the join meets each block's few groups and never
// its events.
//
// THE SAME ANSWER. Each column carries the name and SQL type the lane's
// statement returns (netuid integer, event_kind text, total_tao float8,
// event_count bigint, last_observed bigint), and the window is the same: the
// first block produced at or after its cutoff, the bound the lanes' reader
// already puts on their statements, and the block times at or after it. A
// volume is its rao summed exactly, then read as TAO once, where the rows sum
// each row's TAO as a float: the two agree to the float's last place or
// better. tests/chain-core-stake-flow.test.ts holds both against one fixture.
//
// It answers only where the chain core holds the window's account events
// (chain.coverage). Otherwise it returns null and the lane reads the rows as
// before.
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";
import { wholeNumber } from "./chain-core-transfers.ts";
import { STAKE_ADDED_KIND, STAKE_REMOVED_KIND } from "./chain-stake-flow.ts";

type Row = Record<string, unknown>;

/** (network, network, cutoff ms, network): the account index's floor and
 * the window's first block, or one past the newest block when none is
 * produced inside it, so an empty window opens no chunk. */
const WINDOW_SQL =
  "SELECT (SELECT complete_from FROM chain.coverage WHERE network_id = ? AND family = 'account_events') AS floor, " +
  "COALESCE((SELECT block_number FROM chain.blocks WHERE network_id = ? " +
  "AND produced_at >= to_timestamp(?::float8 / 1000) ORDER BY produced_at LIMIT 1), " +
  "(SELECT COALESCE(max(block_number) + 1, 0) FROM chain.blocks WHERE network_id = ?)) AS window_first";

/** (names x2): the ids chain.event_kinds holds under the stake kinds. */
const KINDS_SQL = "SELECT kind FROM chain.event_kinds WHERE name IN (?, ?)";

/** (network, first block, network, first block, cutoff ms): the lane's
 * GROUP BY netuid, event_kind over the window, from per-block groups. The
 * kind ids are checked safe integers, inlined as constants so the
 * columnstore's bloom(kind) skips every batch with none. */
const stakeFlowSql = (kinds: readonly number[]) =>
  "SELECT p.netuid, k.name AS event_kind, " +
  "COALESCE(sum(p.rao)::float8 / 1e9, 0) AS total_tao, " +
  "sum(p.n)::bigint AS event_count, " +
  "max(chain.epoch_ms(COALESCE(b.produced_at, b.observed_at))) AS last_observed " +
  "FROM (SELECT e.block_number, e.netuid, e.kind, count(*) AS n, sum(e.amount_rao) AS rao " +
  "FROM chain.account_events e WHERE e.network_id = ? AND e.block_number >= ? " +
  `AND e.kind IN (${kinds.join(", ")}) GROUP BY e.block_number, e.netuid, e.kind) p ` +
  "JOIN chain.blocks b ON b.network_id = ? AND b.block_number = p.block_number " +
  "AND b.block_number >= ? " +
  "JOIN chain.event_kinds k ON k.kind = p.kind " +
  "WHERE chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) >= ? " +
  "GROUP BY p.netuid, k.name";

/** One stake-flow window's rows, as the lane's statement returns them, or
 * null where the chain core cannot answer it whole. */
export async function loadChainCoreStakeFlow(
  env: unknown,
  network: ChainNetworkId,
  cutoff: number,
): Promise<Row[] | null> {
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) return null;
  const store = chainViewsStore(env);
  if (!store) return null;
  const core = chainCoreNetwork(network);
  try {
    const [window] = await store.query<{
      floor?: unknown;
      window_first?: unknown;
    }>(WINDOW_SQL, [core, core, cutoff, core]);
    const floor = wholeNumber(window?.floor);
    const first = wholeNumber(window?.window_first);
    if (floor === null || first === null || first < floor) return null;
    const kinds = (
      await store.query<{ kind: unknown }>(KINDS_SQL, [
        STAKE_ADDED_KIND,
        STAKE_REMOVED_KIND,
      ])
    ).map((row) => wholeNumber(row.kind));
    if (kinds.some((kind) => kind === null)) return null;
    // No stake kind held yet: no row of the window is one, as the rows say.
    if (!kinds.length) return [];
    return await store.query<Row>(stakeFlowSql(kinds as number[]), [
      core,
      first,
      core,
      first,
      cutoff,
    ]);
  } catch {
    return null;
  }
}
