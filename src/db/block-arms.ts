// Reads of a list of blocks, or of short windows, in the chain's hypertables.
//
// Each block is an arm of its own, so it reaches the planner as a constant and
// the plan holds that block's chunk alone. A block known only through a join
// (to a list, to `blocks`, or beside a lateral) is no bound at all when the
// statement is planned: the plan then holds every chunk of the table, and such
// a read of one subnet's registrations ran into the 30 s statement timeout
// (2026-12-23).

/** Arms one statement holds. */
export const ARMS_PER_READ = 16;

/** The distinct values, as many to a read as a statement holds arms. */
export function armReads(values: Iterable<number>): number[][] {
  const distinct = [...new Set(values)];
  const reads: number[][] = [];
  for (let at = 0; at < distinct.length; at += ARMS_PER_READ)
    reads.push(distinct.slice(at, at + ARMS_PER_READ));
  return reads;
}

/** One arm a value of a read. */
export const armsOf = (read: readonly number[], arm: string) =>
  read.map(() => arm).join(" UNION ALL ");
