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
