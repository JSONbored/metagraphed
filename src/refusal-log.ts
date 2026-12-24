// Apart from src/pg-admission.ts, which the data tier's bundle holds: only the
// process that owns an admission bound writes these lines.

/** At most one refusal line a second, carrying the refusals it stands for. */
const REFUSAL_LOG_INTERVAL_MS = 1_000;
/** Callers named on a refusal line, the most-holding first. */
const REFUSAL_HOLDERS = 8;

/** Which bound refused: every slot, the refused caller's own share, or the
 * background budget. */
export type RefusalBound = "pool" | "caller" | "background";

/**
 * The line an admission refusal writes: how many operations were active of how
 * many allowed, which caller was refused and by which bound, and which callers
 * held the slots -- the refused caller is the victim of a full pool, its
 * holders the cause.
 */
export function refusalLog(event: string, capacity: number) {
  let lastAt = -Infinity;
  let unlogged = 0;
  return (
    route: string,
    active: number,
    held: ReadonlyMap<string, number>,
    bound: RefusalBound,
  ) => {
    unlogged += 1;
    const at = Date.now();
    if (at - lastAt < REFUSAL_LOG_INTERVAL_MS) return;
    // Most first; equal counts stay in name order, as the sort is stable.
    const holders = [...held.keys()]
      .sort()
      .map((name) => [name, held.get(name)!] as const)
      .sort((a, b) => b[1] - a[1]);
    console.warn(
      JSON.stringify({
        event,
        active,
        max: capacity,
        route,
        bound,
        refused: unlogged,
        holders: Object.fromEntries(holders.slice(0, REFUSAL_HOLDERS)),
      }),
    );
    lastAt = at;
    unlogged = 0;
  };
}
