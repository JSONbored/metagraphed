// The HOLDINGS leg of GET /api/v1/accounts/top-holders: free_tao,
// delegated_tao and total_tao, composed live beside the flow columns (#9502).
//
// TWO CALLERS SINCE #9632, on two cadences: the daily flow lane, which rebuilds
// the whole artifact, and src/top-holders-holdings-refresh.ts, which runs this
// alone every three hours and merges the result onto the flow ranking already
// published. Nothing here changes between them -- this leg selects its own
// top-N over the FULL tables either way, which is exactly why the refresh is
// not a subset of a stale row set.
//
// WHAT THIS REPLACES. All three came from src/top-holders-artifact.ts's
// one-shot 2026-08-02 materialization, whose `captured_at` is a fixed date
// rather than a refresh clock: an account that moved TAO since was misreported
// and one first funded since was absent entirely.
//
// THE SOURCE. One read of the chain-derived state tables (ADR 0029 phase 3,
// src/db/state-stake-reads.ts): free balances from state.balances, and each
// coldkey's delegated alpha from state.stake_shares priced against its pool's
// newest epoch row in state.hotkey_alpha_epochs and its subnet's newest daily
// price (market.pool_days). The app ledgers it read before (account_balances,
// nominator_positions, hotkey_alpha and their pass tables) and their per-pass
// completeness gates retired with the stake sync lanes (MET-7467); the state
// read answers only once the producer has observed every family it rests on,
// which is the same "a partial input ranks plausibly and wrongly" rule those
// gates enforced.
//
// A NETUID WITH NO USABLE PRICE IS EXCLUDED FROM THE SUM, NEVER COUNTED AS
// ZERO: "we could not value this" and "this is worth nothing" are different
// facts and only one of them is true.
//
// WHY total_tao IS NOT free_tao + delegated_tao OVER THE OTHER TWO LEGS' ROWS.
// Each leg keeps its own top-N, and the top-N by a SUM is not contained in the
// union of the top-Ns of its addends: an account outside both can still have a
// total up to twice the cutoff. So the state read ranks the sum across every
// account and unions the three top-N selections from that one aggregate.

import { selectedStakeStateStore } from "./stake-state-store.ts";

/** The holdings sorts, in the order the artifact declares them. */
export const TOP_HOLDERS_FREE_SORT = "free_tao";
export const TOP_HOLDERS_DELEGATED_SORT = "delegated_tao";
export const TOP_HOLDERS_TOTAL_SORT = "total_tao";

const HOLDINGS_SORTS = [
  TOP_HOLDERS_FREE_SORT,
  TOP_HOLDERS_DELEGATED_SORT,
  TOP_HOLDERS_TOTAL_SORT,
] as const;

/**
 * How many rows each holdings sort contributes.
 *
 * Matches TOP_HOLDERS_FLOW_ROW_CAP and the frozen artifact's own
 * union-of-top-1,000-per-key shape, so every `?limit=` up to the route's max of
 * 100 is a slice of the same total order regardless of which tier answered.
 */
export const TOP_HOLDERS_HOLDINGS_ROW_CAP = 1_000;

/** One account's proven holdings cells. A key is ABSENT when its leg did not
 * run -- never 0, which is reserved for a measured zero (#9066/#9273/#9305). */
export interface HoldingsCells {
  free_tao?: number;
  delegated_tao?: number;
  total_tao?: number;
}

export interface HoldingsLeg {
  cells: Map<string, HoldingsCells>;
  /** The holdings sorts this leg proved it can rank. */
  sorts: string[];
  /**
   * How old these numbers are: the OLDEST input pass they rest on.
   *
   * Not the clock at compute time, which is what a lane stamp would be and
   * would overstate freshness by however long the producer has been quiet --
   * measured 2026-08-15, `account_balances`' newest complete pass was 5 h old
   * when read, so a lane-clock stamp would have announced 0 minutes. The
   * refresh lane exists precisely to make this number small, so it has to be
   * the number that can fail to get smaller.
   *
   * OLDEST rather than newest because the columns are consumed together and
   * `total_tao` -- the default sort -- is a sum of both legs: a total is
   * exactly as current as its stalest addend. When only one leg is proven
   * there is only one stamp to take.
   */
  capturedAt: number;
}

/** A finite, non-negative holdings figure, or null. Unlike a net flow, a
 * holding cannot be negative: a negative here is a broken read, not a
 * measurement. */
function holding(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * The proven holdings columns, or null to leave all three out of the artifact.
 *
 * Null when there is no stake state store, when its read fails, or before the
 * producer has observed stake and balances whole: a null leg drops free_tao /
 * delegated_tao / total_tao from the published artifact, which reads as "these
 * sorts are unavailable" rather than as a broken read.
 */
export async function topHoldersHoldings(
  env: Env | null | undefined,
  cap: number = TOP_HOLDERS_HOLDINGS_ROW_CAP,
): Promise<HoldingsLeg | null> {
  const state = selectedStakeStateStore(env);
  if (!state) return null;
  let held: Awaited<ReturnType<typeof state.topHoldings>>;
  try {
    held = await state.topHoldings(cap);
  } catch {
    return null;
  }
  return held ? holdingsLeg(held.rows, held.capturedAt as number) : null;
}

/** The proven cells of a holdings read's rows, and the sorts they carry. */
function holdingsLeg(
  results: unknown[],
  capturedAt: number,
): HoldingsLeg | null {
  if (results.length === 0) return null;

  const cells = new Map<string, HoldingsCells>();
  for (const raw of results as Record<string, unknown>[]) {
    const ss58 = typeof raw?.ss58 === "string" ? raw.ss58 : null;
    if (!ss58) continue;
    const entry: HoldingsCells = {};
    for (const key of HOLDINGS_SORTS) {
      const v = holding(raw[key]);
      if (v !== null) entry[key] = v;
    }
    if (Object.keys(entry).length) cells.set(ss58, entry);
  }
  if (cells.size === 0) return null;

  // A sort is declared only if some row actually carries it. A column every row
  // dropped as unreadable would otherwise be announced as rankable and then
  // rank on nothing -- the ss58-order defect this tier exists to remove.
  const sorts = HOLDINGS_SORTS.filter((key) =>
    [...cells.values()].some((entry) => typeof entry[key] === "number"),
  );
  // No `sorts.length` guard here, and that is not an omission: an entry reaches
  // `cells` only when at least one of its three keys is a number, so a non-empty
  // map always declares at least one sort and the `cells.size === 0` return
  // above IS that check. A second one would be a branch nothing can reach.
  return { cells, sorts, capturedAt };
}
