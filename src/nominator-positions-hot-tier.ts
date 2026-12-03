// GET /api/v1/accounts/{ss58}/positions: one coldkey's nominator-side
// positions from the chain-derived state tables (ADR 0029 phase 3,
// src/db/state-stake-reads.ts).
//
// The state read carries each position's own alpha (its shares priced against
// its pool's newest TotalHotkeyAlpha / TotalHotkeySharesV2 epoch row), so no
// neuron is asked to price it. The app ledger (`nominator_positions`) this
// read before and the lakehouse cold tier behind it retired with the stake
// sync lanes (MET-7467): a store whose producer has not yet observed stake,
// or whose read fails, declines, and the caller serves the labelled
// unavailable card rather than a confident zero.
//
// An unobserved state and a coldkey with no rows are DIFFERENT ANSWERS and are
// deliberately not collapsed: the first is "the producer has not run", the
// second is "this account holds nothing". The state read reports its own
// observation stamp alongside the coldkey's rows for exactly that reason.
import {
  annotatePositionsSnapshot,
  buildAccountPositions,
} from "./account-nominator-positions.ts";
import { selectedStakeStateStore } from "./stake-state-store.ts";

/**
 * The most positions one coldkey may hold and still be served.
 *
 * Measured live 2026-08-03: the heaviest coldkey in the ledger held 794
 * positions across 460 distinct hotkeys, so 2,000 is ~2.5x the real ceiling.
 * A coldkey past it declines rather than publishing a partial total:
 * `total_stake_alpha` is a sum over the whole set, so a truncated read
 * publishes a confident number that is quietly too small.
 */
export const POSITION_SCAN_CAP = 2_000;

/**
 * One coldkey's current positions, or null to let the caller serve the
 * labelled unavailable card.
 *
 * Declines on: no stake state store, a failed read, a state the producer has
 * not yet observed, and a coldkey past POSITION_SCAN_CAP.
 */
export async function loadAccountPositionsFromStore(
  env: Env | null | undefined,
  ss58: string,
): Promise<ReturnType<typeof buildAccountPositions> | null> {
  const state = selectedStakeStateStore(env);
  if (!state) return null;
  let held: Awaited<ReturnType<typeof state.accountPositions>>;
  try {
    // One row over the cap is enough to know the cap was exceeded, and
    // cheaper than a second counting query over the same predicate.
    held = await state.accountPositions(ss58, POSITION_SCAN_CAP + 1);
  } catch {
    return null;
  }
  if (!held || held.capturedAt === null) return null;
  if (held.rows.length > POSITION_SCAN_CAP) return null;

  // Every state row carries its own alpha, so the formatter needs no neuron
  // stake map. A zero here is a LIVE zero, so it needs no stake-event
  // cross-check -- but it still gets the observation's stamp, so a caller can
  // see the answer is current rather than inheriting the null a rowless
  // account used to get.
  return annotatePositionsSnapshot(
    buildAccountPositions(held.rows, new Map(), ss58),
    { snapshotCapturedAtMs: held.capturedAt, latestStakeEventMs: null },
  );
}
