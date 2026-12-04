// The stake-flow projection's windows from the chain core, grouped straight
// from the account index, each group's newest reading its last block's time.
//
// Read through the lanes' derived account_events table
// (src/chain-core-projection.ts), every StakeAdded and StakeRemoved row of a
// window met chain.blocks for its time before the rows were grouped: one
// blocks_pkey probe per event, and the 90-day window ran 5-6 s on every lane
// tick (2026-12-04). Folding the events per (block, netuid, kind) before that
// join was worse (9.1 s, 05:11Z): a block holds about two stake events of
// one (netuid, kind), so the fold sorted 2.1M estimated rows into 967k groups
// and still joined every one of them. Here no event meets chain.blocks: the
// window is its first block, the rows are grouped by (netuid, kind) as they
// are read, and each group reads one block's time, its last block's.
//
// THE SAME ANSWER. Each column carries the name and SQL type the lane's
// statement returns (netuid integer, event_kind text, total_tao float8,
// event_count bigint, last_observed bigint), and the window is the same: the
// first block produced at or after its cutoff, the bound the lanes' reader
// already puts on their statements. Block times only rise, so every block from
// that one on is inside the window and a group's newest time is its last
// block's, as src/chain-core-transfers.ts reads its spans' newest. A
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

/** (network, network, first block): the lane's GROUP BY netuid, event_kind
 * over the window, read from the account index alone, and each group's last
 * block's time, one probe of blocks_pkey per group. The kind ids are checked
 * safe integers, inlined as constants so the columnstore's bloom(kind) skips
 * every batch with none. */
const stakeFlowSql = (kinds: readonly number[]) =>
  "SELECT g.netuid, g.event_kind, COALESCE(g.rao::float8 / 1e9, 0) AS total_tao, " +
  "g.n AS event_count, (SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) " +
  "FROM chain.blocks b WHERE b.network_id = ? AND b.block_number = g.last_block) AS last_observed " +
  "FROM (SELECT e.netuid, k.name AS event_kind, count(*) AS n, sum(e.amount_rao) AS rao, " +
  "max(e.block_number) AS last_block FROM chain.account_events e " +
  "JOIN chain.event_kinds k ON k.kind = e.kind " +
  "WHERE e.network_id = ? AND e.block_number >= ? " +
  `AND e.kind IN (${kinds.join(", ")}) GROUP BY e.netuid, k.name) g`;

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
      core,
      first,
    ]);
  } catch {
    return null;
  }
}
