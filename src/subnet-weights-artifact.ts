// One subnet's weights card served from the SAME scheduled projection the
// chain-wide /chain/weights route reads (#11419).
//
// The chain-weights lane already stores one row per subnet for every window --
// weight_sets, distinct_setters and the subnet's own newest set -- for the
// whole population (the lane refuses to store a page). The per-subnet card
// read none of it: its only tier was the lakehouse identity rollup, which
// declines when the engine times out, and the route then answered a confident
// 0 setters / 0 sets with no degraded marker. Measured live 2026-12-03:
//
//   GET /api/v1/chain/weights               SN1 9 setters, 4,225 sets (7d)
//   GET /api/v1/subnets/1/weights           0 setters, 0 sets, observed_at null
//
// This reader filters the stored rows to one netuid and hands the row to the
// SAME buildSubnetWeights formatter, so the card and the leaderboard it drills
// out of are two slices of one aggregate and cannot disagree.

import { buildSubnetWeights } from "./subnet-weights.ts";
import {
  ANALYTICS_WINDOW_DAYS,
  DEFAULT_ANALYTICS_WINDOW,
} from "./route-limits.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { readProjectionWindow } from "./projection-store.ts";
import { ProjectionRowsWithAggregateCellSchema } from "../schemas-src/projection-artifact.ts";
import { CHAIN_WEIGHTS_PROJECTION_KEY } from "./chain-weights-artifact.ts";

/**
 * One subnet's projected weights card, or null when the artifact store cannot
 * answer FAITHFULLY (unbound, missing object, unrecognized body, a window the
 * lane did not precompute) so the caller falls to its next tier. Decline,
 * never approximate.
 */
export async function loadSubnetWeightsFromArtifact(
  env: Env | null | undefined,
  netuid: number,
  query: { window?: string | null } = {},
  /** Which chain's projection to read (#9412). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ReturnType<typeof buildSubnetWeights> | null> {
  const read = await readProjectionWindow(env, {
    key: CHAIN_WEIGHTS_PROJECTION_KEY,
    network,
    window: query.window,
    defaultWindow: DEFAULT_ANALYTICS_WINDOW,
    windows: ANALYTICS_WINDOW_DAYS,
    cell: ProjectionRowsWithAggregateCellSchema,
  });
  if (!read) return null;
  // A subnet with no row is a genuine zero, not a decline: the lane stores
  // every subnet the window holds, so absence means nobody set weights there.
  // The lane stores a subnet's own newest set as `last_observed`, the name
  // every per-subnet rollup row carries it under; the builder reads it as the
  // card's `newest_observed`.
  const row = read.cell.rows.find((entry) => Number(entry.netuid) === netuid);
  return buildSubnetWeights(
    row ? { ...row, newest_observed: row.last_observed } : null,
    netuid,
    { window: read.label },
  );
}
