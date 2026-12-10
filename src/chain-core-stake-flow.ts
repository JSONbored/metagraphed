// Stake flow from the chain core at request time: each window's StakeAdded
// and StakeRemoved events grouped straight from the account index by
// (netuid, kind), each group's newest reading its last block's time. The
// chain route (/chain/stake-flow), its GraphQL field and MCP tool read every
// subnet's groups; the per-subnet route reads one subnet's, where the market
// build's candles do not hold the window whole.
//
// Read through the derived account_events table
// (src/chain-core-projection.ts), every StakeAdded and StakeRemoved row of a
// window met chain.blocks for its time before the rows were grouped: one
// blocks_pkey probe per event, and the 90-day window ran 5-6 s (2026-12-04).
// Folding the events per (block, netuid, kind) before that join was worse
// (9.1 s): a block holds about two stake events of one (netuid, kind), so the
// fold sorted 2.1M estimated rows into 967k groups and still joined every one
// of them. Here no event meets chain.blocks: the window is its first block,
// the rows are grouped by (netuid, kind) as they are read, and each group
// reads one block's time, its last block's.
//
// THE SAME ANSWER the scheduled card this replaced served. Each column
// carries the name and SQL type that card's statement returned (netuid
// integer, event_kind text, total_tao float8, event_count bigint,
// last_observed bigint), and the window is the same: the first block produced
// at or after its cutoff. Block times only rise, so every block from that one
// on is inside the window and a group's newest time is its last block's, as
// src/chain-core-transfers.ts reads its spans' newest. A volume is its rao
// summed exactly, then read as TAO once, where the derived rows sum each
// row's TAO as a float: the two agree to the float's last place or better.
// tests/chain-core-stake-flow.test.ts holds both against one fixture.
//
// It answers only where the chain core holds the window's account events
// (chain.coverage) through the newest known block. A missing portion declines
// (null), and the caller serves its schema-stable unmeasured card.
//
// The route cards read through a per-store memo keyed by (network, subnet,
// cutoff minute): the REST routes sit behind the edge cache, but the GraphQL
// fields and MCP tools do not, so without it every identical call would run
// the window's aggregate again. Concurrent reads share one flight.
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { wholeNumber } from "./chain-core-transfers.ts";
import {
  buildChainStakeFlow,
  CHAIN_STAKE_FLOW_WINDOWS,
  DEFAULT_CHAIN_STAKE_FLOW_WINDOW,
  STAKE_ADDED_KIND,
  STAKE_REMOVED_KIND,
} from "./chain-stake-flow.ts";
import {
  buildStakeFlow,
  DEFAULT_STAKE_FLOW_WINDOW,
  STAKE_FLOW_WINDOWS,
} from "./stake-flow.ts";

type Row = Record<string, unknown>;

const DAY_MS = 86_400_000;

/** How long one window's groups answer every identical read. The window
 * spans a day or more, so a minute's newer events are a minute's drift. */
export const STAKE_FLOW_MEMO_MS = 60_000;
/** Windows kept per store: every subnet's and some subnets' in each bucket. */
export const STAKE_FLOW_MEMO_CAP = 256;
/** The longest subnet window a caller with no response cache in front of it
 * (GraphQL, MCP) may aggregate cold; a longer one answers only from the memo. */
export const UNCACHED_STAKE_FLOW_COLD_DAYS = 30;

// The route cards' groups, per bound store and keyed by (network, subnet,
// cutoff minute), so repeated reads of one window share one aggregate, and
// concurrent ones its flight. A decline is never kept: the next read asks
// again.
let memos = new WeakMap<object, Map<string, Promise<Row[] | null>>>();
registerModuleStateReset("src/chain-core-stake-flow.ts", () => {
  memos = new WeakMap();
});

/** loadChainCoreStakeFlow, one flight per window and minute; with `cold`
 * false, only a window a flight already holds answers, and nothing starts. */
function memoizedStakeFlow(
  env: unknown,
  network: ChainNetworkId,
  cutoff: number,
  netuid?: number,
  cold = true,
): Promise<Row[] | null> {
  const store = chainViewsStore(env);
  if (!store) return Promise.resolve(null);
  let kept = memos.get(store);
  if (!kept) {
    kept = new Map();
    memos.set(store, kept);
  }
  const bucket = Math.floor(cutoff / STAKE_FLOW_MEMO_MS);
  const key = `${network}|${netuid ?? "*"}|${bucket}`;
  const held = kept.get(key);
  if (held) return held;
  // A caller no cache stands in front of may not start a long window cold.
  if (!cold) return Promise.resolve(null);
  const map = kept;
  // A named closure, not an immediately invoked one: the compiler reads an
  // IIFE's body as running before `flight` is assigned.
  const settle = async (): Promise<Row[] | null> => {
    const rows = await loadChainCoreStakeFlow(env, network, cutoff, netuid);
    if (rows === null && map.get(key) === flight) map.delete(key);
    return rows;
  };
  const flight = settle();
  if (map.size >= STAKE_FLOW_MEMO_CAP)
    map.delete(map.keys().next().value as string);
  map.set(key, flight);
  return flight;
}

/** (network, cutoff ms): prove the coverage contains the cutoff through the
 * newest held block. A cutoff before genesis can still cover all history.
 * The first block is one past the coverage head for a known empty window. */
const WINDOW_SQL =
  "WITH requested AS (SELECT ?::text AS network, ?::bigint AS cutoff) " +
  "SELECT c.complete_from AS floor, c.complete_through AS through, " +
  "COALESCE((SELECT block_number FROM chain.blocks WHERE network_id = r.network " +
  "AND produced_at >= to_timestamp(r.cutoff::float8 / 1000) ORDER BY produced_at LIMIT 1), " +
  "c.complete_through + 1) AS window_first " +
  "FROM requested r JOIN chain.coverage c ON c.network_id = r.network AND c.family = 'account_events' " +
  "JOIN chain.blocks low ON low.network_id = c.network_id AND low.block_number = c.complete_from " +
  "JOIN chain.blocks high ON high.network_id = c.network_id AND high.block_number = c.complete_through " +
  "WHERE (c.complete_from = 0 OR chain.epoch_ms(COALESCE(low.produced_at, low.observed_at)) <= r.cutoff) " +
  "AND NOT EXISTS (SELECT 1 FROM chain.blocks b WHERE b.network_id = c.network_id " +
  "AND b.block_number > c.complete_through)";

/** (names x2): the ids chain.event_kinds holds under the stake kinds. */
const KINDS_SQL = "SELECT kind FROM chain.event_kinds WHERE name IN (?, ?)";

/** (network, network, first block, complete through[, netuid]): group the
 * covered window from the account index, with one timestamp probe per group.
 * Pin the upper bound because a writer can add rows after the coverage read.
 * The checked kind ids are inline constants for the columnstore's bloom
 * filter. One subnet's read names its netuid, so an event with no subnet is
 * never counted as subnet 0's. */
const stakeFlowSql = (kinds: readonly number[], oneSubnet: boolean) =>
  "SELECT g.netuid, g.event_kind, COALESCE(g.rao::float8 / 1e9, 0) AS total_tao, " +
  "g.n AS event_count, (SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) " +
  "FROM chain.blocks b WHERE b.network_id = ? AND b.block_number = g.last_block) AS last_observed " +
  "FROM (SELECT e.netuid, k.name AS event_kind, count(*) AS n, sum(e.amount_rao) AS rao, " +
  "max(e.block_number) AS last_block FROM chain.account_events e " +
  "JOIN chain.event_kinds k ON k.kind = e.kind " +
  "WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ? " +
  `AND e.kind IN (${kinds.join(", ")}) ` +
  (oneSubnet ? "AND e.netuid = ? " : "") +
  "GROUP BY e.netuid, k.name) g";

/** One stake-flow window's (netuid, event_kind) rows, every subnet's or the
 * one named, or null where the chain core cannot answer it whole. */
export async function loadChainCoreStakeFlow(
  env: unknown,
  network: ChainNetworkId,
  cutoff: number,
  netuid?: number,
): Promise<Row[] | null> {
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) return null;
  if (
    netuid !== undefined &&
    (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
  )
    return null;
  const store = chainViewsStore(env);
  if (!store) return null;
  const core = chainCoreNetwork(network);
  try {
    const [window] = await store.query<{
      floor?: unknown;
      through?: unknown;
      window_first?: unknown;
    }>(WINDOW_SQL, [core, cutoff]);
    const floor = wholeNumber(window?.floor);
    const through = wholeNumber(window?.through);
    const first = wholeNumber(window?.window_first);
    if (floor === null || through === null || first === null || first < floor)
      return null;
    if (first > through) return [];
    const kinds = (
      await store.query<{ kind: unknown }>(KINDS_SQL, [
        STAKE_ADDED_KIND,
        STAKE_REMOVED_KIND,
      ])
    ).map((row) => wholeNumber(row.kind));
    if (kinds.some((kind) => kind === null)) return null;
    // No stake kind held yet: no row of the window is one, as the rows say.
    if (!kinds.length) return [];
    return await store.query<Row>(
      stakeFlowSql(kinds as number[], netuid !== undefined),
      netuid === undefined
        ? [core, core, first, through]
        : [core, core, first, through, netuid],
    );
  } catch {
    return null;
  }
}

/** A window label's days, or null for one the route does not accept. */
function windowDays(
  windows: Record<string, number>,
  label: string,
): number | null {
  return Object.hasOwn(windows, label) ? windows[label]! : null;
}

/**
 * The chain-wide stake-flow card for one window, every subnet's groups ranked
 * by the shared builder, or null where the window is not one the route takes
 * or the chain core cannot answer it whole, so the caller keeps its
 * schema-stable unmeasured card. Decline, never approximate.
 */
export async function loadChainStakeFlow(
  env: unknown,
  query: { window?: string | null; limit?: number },
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
  now: () => number = Date.now,
): Promise<ReturnType<typeof buildChainStakeFlow> | null> {
  const label = query.window ?? DEFAULT_CHAIN_STAKE_FLOW_WINDOW;
  const days = windowDays(CHAIN_STAKE_FLOW_WINDOWS, label);
  if (days === null) return null;
  const rows = await memoizedStakeFlow(env, network, now() - days * DAY_MS);
  if (rows === null) return null;
  return buildChainStakeFlow(rows, { window: label, limit: query.limit });
}

export interface SubnetStakeFlowRead {
  data: ReturnType<typeof buildStakeFlow>;
  /** Newest event behind the window, for the envelope's generated_at. */
  generatedAt: string | null;
}

/** The event_kind a `direction` narrows to, or null for "both". */
export function kindForDirection(
  direction: string | null | undefined,
): string | null {
  if (direction === "in") return STAKE_ADDED_KIND;
  if (direction === "out") return STAKE_REMOVED_KIND;
  return null;
}

/** Newest `last_observed` across the rows, as ISO, or null when absent. */
function latestObserved(rows: Row[]): string | null {
  let newest: number | null = null;
  for (const row of rows) {
    const value = Number(row?.last_observed);
    if (Number.isFinite(value) && (newest === null || value > newest)) {
      newest = value;
    }
  }
  return newest === null ? null : new Date(newest).toISOString();
}

/**
 * One subnet's stake flow for one window from the chain core, or null where
 * the window is not one the route takes or the chain core cannot answer it
 * whole. `direction` narrows to one kind's row, exact because the builder
 * attributes each kind on its own. A subnet with no stake event in a covered
 * window is a measured zero, not a decline. A window longer than
 * `coldDaysMax` days answers only from an aggregate the memo already holds,
 * for a caller no response cache stands in front of: it declines rather than
 * start one.
 */
export async function loadSubnetStakeFlowFromChainCore(
  env: unknown,
  netuid: number,
  query: {
    window?: string | null;
    direction?: string | null;
    coldDaysMax?: number;
  } = {},
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
  now: () => number = Date.now,
): Promise<SubnetStakeFlowRead | null> {
  const label = query.window ?? DEFAULT_STAKE_FLOW_WINDOW;
  const days = windowDays(STAKE_FLOW_WINDOWS, label);
  if (days === null) return null;
  const rows = await memoizedStakeFlow(
    env,
    network,
    now() - days * DAY_MS,
    netuid,
    days <= (query.coldDaysMax ?? Infinity),
  );
  if (rows === null) return null;
  const wanted = kindForDirection(query.direction);
  const kept = rows.filter(
    (row) => wanted === null || row.event_kind === wanted,
  );
  return {
    data: buildStakeFlow(kept, netuid, { window: label }),
    generatedAt: latestObserved(kept),
  };
}
