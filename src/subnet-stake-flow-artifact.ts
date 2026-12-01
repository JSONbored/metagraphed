// One subnet's stake flow served from the SAME scheduled projection artifact
// the chain-wide route reads (#9146).
//
// NO NEW LANE, AND THAT IS THE POINT. The chain-stake-flow lane already
// groups by (netuid, event_kind) — the per-subnet numbers were being computed,
// written to R2, and then thrown away, while
// GET /api/v1/subnets/{netuid}/stake-flow served zeros. This reader filters
// the rows the lane already wrote to one netuid and hands them to the SAME
// buildStakeFlow formatter the Postgres tier fed, so the two routes cannot
// disagree about a subnet's flow: they are two slices of one aggregate.
//
// `direction` is applied here rather than in the lane. data-api narrowed it in
// SQL (`AND event_kind = ...`), but the projection stores both kinds per
// netuid, so the identical narrowing is a row filter — exact, not an
// approximation, because buildStakeFlow attributes each kind independently.
//
// The subnet route accepts a 90d window the chain route does not, which is why
// the lane computes the UNION of both window sets
// (STAKE_FLOW_PROJECTION_WINDOWS in projection-lanes.ts). A window this
// artifact does not carry is declined, never answered with another window's
// numbers.

import {
  buildStakeFlow,
  DEFAULT_STAKE_FLOW_WINDOW,
  STAKE_ADDED_KIND,
  STAKE_FLOW_WINDOWS,
  STAKE_REMOVED_KIND,
} from "./stake-flow.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { readProjectionWindow } from "./projection-store.ts";
import { ProjectionRowsCellSchema } from "../schemas-src/projection-artifact.ts";
import { CHAIN_STAKE_FLOW_PROJECTION_KEY } from "./chain-stake-flow-artifact.ts";
import type { MarketStore } from "./pg-market.ts";

export interface SubnetStakeFlowFromArtifact {
  data: ReturnType<typeof buildStakeFlow>;
  /** Newest event behind the window, for the envelope's generated_at. */
  generatedAt: string | null;
}

/** The event_kind a `direction` narrows to, or null for "both". */
function kindForDirection(direction: string | null | undefined): string | null {
  if (direction === "in") return STAKE_ADDED_KIND;
  if (direction === "out") return STAKE_REMOVED_KIND;
  return null;
}

/**
 * One subnet's projected stake flow, or null when the artifact store cannot
 * answer FAITHFULLY (unbound, missing object, unrecognized body, a window the
 * lane did not precompute) so the caller keeps its schema-stable empty.
 * Decline, never approximate.
 */
export async function loadSubnetStakeFlowFromArtifact(
  env: Env | null | undefined,
  netuid: number,
  query: { window?: string | null; direction?: string | null } = {},
  /** Which chain's projection to read (#9412). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<SubnetStakeFlowFromArtifact | null> {
  const read = await readProjectionWindow(env, {
    key: CHAIN_STAKE_FLOW_PROJECTION_KEY,
    network,
    window: query.window,
    defaultWindow: DEFAULT_STAKE_FLOW_WINDOW,
    windows: STAKE_FLOW_WINDOWS,
    cell: ProjectionRowsCellSchema,
  });
  if (!read) return null;
  const wanted = kindForDirection(query.direction);
  const rows = read.cell.rows.filter(
    (row) =>
      Number(row.netuid) === netuid &&
      (wanted === null || row.event_kind === wanted),
  );
  // A subnet with no stake events in the window is a genuine zero, not a
  // decline: the lane DID cover it, the answer is simply nothing moved.
  return {
    data: buildStakeFlow(rows, netuid, { window: read.label }),
    generatedAt: latestObserved(rows),
  };
}

/** Newest `last_observed` across the rows, as ISO, or null when absent. */
function latestObserved(rows: Record<string, unknown>[]): string | null {
  let newest: number | null = null;
  for (const row of rows) {
    const value = Number(row?.last_observed);
    if (Number.isFinite(value) && (newest === null || value > newest)) {
      newest = value;
    }
  }
  return newest === null ? null : new Date(newest).toISOString();
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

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
): Promise<SubnetStakeFlowFromArtifact | null> {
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
