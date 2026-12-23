// How far down a public read may use a family's history (migration 0145).
//
// A walk of old blocks lands in any order, so a family's tables can hold
// ranges with nothing between them and the live rows, or half of a segment.
// Read as they stand, such a gap says a value was unset. complete_from is the
// lowest block whole segments reach from the first live block without a gap,
// so a read that lists changes, counts rows or names a first capture starts
// there. With no floor recorded a family holds no history, and every row it
// has is live.
//
// Each is SQL over the state schema, for a source whose search_path is it. A
// scalar subquery that names no outer row runs once a statement.

import type {
  StateHistoryEpochFamily,
  StateHistoryRangeFamily,
} from "../../schemas-src/state-history.ts";

type Family = StateHistoryEpochFamily | StateHistoryRangeFamily;

const ofFamily = (column: string, family: Family) =>
  `(SELECT ${column} FROM history_floors WHERE family = '${family}' AND scope = '')`;

/** The first block a read of the family may use. */
export const completeFrom = (family: Family) =>
  `COALESCE(${ofFamily("complete_from", family)}, 0)`;

/** That block's time, for a table read by time. */
export const completeFromTime = (family: Family) =>
  `COALESCE(${ofFamily("complete_from_time", family)}, '-infinity'::timestamptz)`;

/** The family's first live block: nothing older is a current state. */
export const liveFrom = (family: Family) =>
  `COALESCE(${ofFamily("floor", family)}, 0)`;

/** The block a current row's value has held since. Ranges that touch under
 * one value are one stretch of it: a walk's last range and the first live row
 * stay two rows wherever the live lane began, and a change is not made there. */
export const heldSince = (
  table: string,
  alias: string,
  keys: readonly string[],
  value: string,
) =>
  `(WITH RECURSIVE held(since) AS (SELECT ${alias}.valid_from UNION ALL ` +
  `SELECT p.valid_from FROM held JOIN ${table} p ON ` +
  keys.map((name) => `p.${name} = ${alias}.${name}`).join(" AND ") +
  ` AND p.valid_to = held.since AND p.${value} = ${alias}.${value}) ` +
  "SELECT min(since) FROM held)";
