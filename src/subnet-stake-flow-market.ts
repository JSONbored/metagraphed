// One subnet's stake flow from the market build's hourly candles (migration
// 0074). Where their coverage does not hold the window whole, the route reads
// the chain core's account index instead
// (src/chain-core-stake-flow.ts's loadSubnetStakeFlowFromChainCore).

import {
  buildStakeFlow,
  DEFAULT_STAKE_FLOW_WINDOW,
  STAKE_ADDED_KIND,
  STAKE_FLOW_WINDOWS,
  STAKE_REMOVED_KIND,
} from "./stake-flow.ts";
import {
  kindForDirection,
  loadSubnetStakeFlowFromChainCore,
  type SubnetStakeFlowRead,
  UNCACHED_STAKE_FLOW_COLD_DAYS,
} from "./chain-core-stake-flow.ts";
import { selectedMarketStore } from "./market-store.ts";
import type { MarketStore } from "./pg-market.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Use the same covered market window and bounded fallback on every surface. */
export async function loadSubnetStakeFlow(
  env: unknown,
  netuid: number,
  query: { window?: string | null; direction?: string | null },
): Promise<SubnetStakeFlowRead | null> {
  let market: MarketStore | null;
  try {
    market = selectedMarketStore(env);
  } catch {
    market = null;
  }
  return (
    (await loadSubnetStakeFlowFromMarket(market, netuid, query)) ??
    (await loadSubnetStakeFlowFromChainCore(env, netuid, {
      ...query,
      coldDaysMax: UNCACHED_STAKE_FLOW_COLD_DAYS,
    }))
  );
}

/**
 * One subnet's stake flow from market.candles (migration 0074): the buy and
 * sell legs of the hourly candles the market build makes from the chain
 * core's StakeAdded and StakeRemoved rows, summed over the window's whole
 * hours, through the same buildStakeFlow formatter. Null -- the caller keeps
 * its other answer -- unless the build's coverage reaches back to the
 * window's first hour, so a window is never summed short.
 */
export async function loadSubnetStakeFlowFromMarket(
  market: Pick<MarketStore, "coverage" | "flow"> | null,
  netuid: number,
  query: { window?: string | null; direction?: string | null } = {},
  now: () => number = Date.now,
): Promise<SubnetStakeFlowRead | null> {
  if (!market) return null;
  const label = query.window ?? DEFAULT_STAKE_FLOW_WINDOW;
  const days = STAKE_FLOW_WINDOWS[label];
  if (!days) return null;
  try {
    const coverage = await market.coverage("candles");
    if (!coverage || coverage.from_ms === null || coverage.until_ms === null)
      return null;
    const sinceMs = Math.floor((now() - days * DAY_MS) / HOUR_MS) * HOUR_MS;
    if (coverage.from_ms > sinceMs) return null;
    const flow = await market.flow(netuid, {
      sinceMs,
      untilMs: coverage.until_ms,
    });
    const wanted = kindForDirection(query.direction);
    const rows = [
      {
        event_kind: STAKE_ADDED_KIND,
        total_tao: Number(flow.staked) / 1e9,
        event_count: flow.stake_events,
      },
      {
        event_kind: STAKE_REMOVED_KIND,
        total_tao: Number(flow.unstaked) / 1e9,
        event_count: flow.unstake_events,
      },
    ].filter((row) => wanted === null || row.event_kind === wanted);
    return {
      data: buildStakeFlow(rows, netuid, { window: label }),
      generatedAt: new Date(coverage.until_ms).toISOString(),
    };
  } catch {
    return null;
  }
}
