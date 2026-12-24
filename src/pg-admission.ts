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
