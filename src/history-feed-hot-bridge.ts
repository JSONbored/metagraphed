import type { FeedRange } from "./history-feed-tree.ts";

/** A feed range's block and time bounds as bound clauses, every bound
 * present (an open end reads as the widest value), so every reader of a
 * feed's rows states the same window. */
export function feedRangeClauses(range: FeedRange): {
  clauses: string[];
  values: unknown[];
} {
  return {
    clauses: [
      "block_number >= ?",
      "block_number <= ?",
      "observed_at >= ?",
      "observed_at <= ?",
    ],
    values: [
      range.blockStart ?? 0,
      range.blockEnd ?? 0xffffffff,
      range.observedStart ?? 0,
      range.observedEnd ?? Number.MAX_SAFE_INTEGER,
    ],
  };
}

/** Parse catalog numbers. */
export function hotHistoryNumbers(
  row: Record<string, unknown>,
  columns: readonly string[],
) {
  const output = { ...row };
  for (const column of columns) {
    const value = row[column];
    if (value !== null) {
      if (
        typeof value !== "number" &&
        (typeof value !== "string" || !value.trim())
      )
        throw new Error("Invalid hot history numeric cell");
      output[column] = Number(value);
    }
  }
  return output;
}
