// One subnet's weight-setter leaderboard read from the SAME scheduled
// projection the chain-wide /chain/weights/setters route reads (#11418).
//
// The chain-weight-setters lane stores every (subnet, uid) pair that set
// weights in the window, with the window's totals beside them, and refuses a
// window whose rows fall short of its own distinct count. That is what makes
// one subnet's slice exact: its setters are all in the rows, so its totals are
// sums over them rather than a share of a page. The per-subnet route read none
// of it and answered an empty leaderboard whenever its lakehouse read declined
// (2026-12-03: SN1 empty beside /chain/weights' 9 setters).

import {
  ANALYTICS_WINDOW_DAYS,
  DEFAULT_ANALYTICS_WINDOW,
} from "./route-limits.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { readProjectionWindow } from "./projection-store.ts";
import { ProjectionRowsWithTotalsCellSchema } from "../schemas-src/projection-artifact.ts";
import { CHAIN_WEIGHT_SETTERS_PROJECTION_KEY } from "./chain-weight-setters-artifact.ts";

type Row = Record<string, unknown>;

export interface SubnetWeightSettersSlice {
  /** The window label the artifact answered. */
  window: string;
  /** This subnet's setters, most active first, capped at `limit`. */
  rows: Row[];
  /** This subnet's totals over ALL its setters, not over the page. */
  totals: Row;
}

/**
 * One subnet's slice of the projected leaderboard, or null when the artifact
 * cannot answer FAITHFULLY: unbound, missing, unrecognized, a window the lane
 * did not store, or a window whose rows are not the whole population (an
 * artifact written before the lane stored it whole holds the top 1,000 pairs
 * only, and a subnet's slice of that would undercount it silently).
 */
export async function loadSubnetWeightSettersFromArtifact(
  env: Env | null | undefined,
  netuid: number,
  query: { window?: string | null; limit: number },
  /** Which chain's projection to read (#9412). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<SubnetWeightSettersSlice | null> {
  const read = await readProjectionWindow(env, {
    key: CHAIN_WEIGHT_SETTERS_PROJECTION_KEY,
    network,
    window: query.window,
    defaultWindow: DEFAULT_ANALYTICS_WINDOW,
    windows: ANALYTICS_WINDOW_DAYS,
    cell: ProjectionRowsWithTotalsCellSchema,
  });
  if (!read) return null;
  const { rows, totals } = read.cell;
  // A measured quiet window stores `{ totals: {}, rows: [] }`: whole, and zero.
  const population =
    rows.length === 0 && totals.distinct_setters === undefined
      ? 0
      : Number(totals.distinct_setters);
  if (rows.length !== population) return null;

  const mine = rows.filter((row) => Number(row.netuid) === netuid);
  let weightSets = 0;
  let newest: number | null = null;
  for (const row of mine) {
    const sets = Number(row.weight_sets);
    if (Number.isFinite(sets) && sets > 0) weightSets += sets;
    const last = Number(row.last_set);
    if (Number.isFinite(last) && last > 0 && (newest === null || last > newest))
      newest = last;
  }
  return {
    window: read.label,
    // The lane stores the rows ranked, so the slice keeps that order.
    rows: mine.slice(0, Math.max(0, query.limit)),
    totals: {
      weight_sets: weightSets,
      distinct_setters: mine.length,
      newest_observed: newest,
    },
  };
}
