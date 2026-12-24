/**
 * The process pool refused admission before any statement ran, so nothing of
 * the refused work reached the database. A caller that must not fail on a
 * momentary burst (a lease renewal) may wait and retry it as a fresh
 * operation; every other caller rejects or defers it as before.
 */
export class PgRuntimeAtCapacityError extends Error {
  constructor() {
    super("PostgreSQL runtime is at capacity");
  }
}

/**
 * Marks an internal response refused for capacity (#13571): the data
 * API answers a pool refusal with a 503 carrying this header, and the API tier
 * neither retries it nor serves a degraded body for it.
 */
export const CAPACITY_REFUSAL_HEADER = "x-metagraph-capacity-refusal";

/** The answer to an internal request refused for capacity: no work ran. */
export function capacityRefusal(): Response {
  return new Response(JSON.stringify({ error: "capacity" }), {
    status: 503,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": "1",
      [CAPACITY_REFUSAL_HEADER]: "1",
    },
  });
}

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
