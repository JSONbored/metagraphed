// Which store holds lane_health (#10126).
//
// Watchdogs share this seam so their writer and reader always select the same
// destination: the native ops store (src/lane-health-pg.ts), bound as
// LANE_HEALTH_STORE. The Hyperdrive fallback that opened a connection per
// operation retired with phase 8 of the D1/Neon retirement; a runtime without
// the native store has no lane_health, which recordLaneVerdict already treats
// as "no store" rather than as an error.
import type { LaneHealthDb } from "./lane-health.ts";

export interface LaneHealthStoreEnv {
  LANE_HEALTH_STORE?: LaneHealthDb;
}

/**
 * The store lane_health verdicts should be written to and read from.
 *
 * `injected` wins outright so tests keep handing in their own fake; otherwise
 * the native capability, or `undefined`.
 */
export function laneHealthStore(
  // `unknown`, not `Record<string, unknown>`: the intent above was always to be
  // loose enough for an `Env`, a bag or nothing, and a Record is not -- an
  // interface has no implicit index signature, so seven call sites holding a
  // real `Env` wrote `env` (#11339).
  env: unknown,
  injected?: LaneHealthDb | null,
): LaneHealthDb | undefined {
  if (injected) return injected;
  return env && typeof env === "object"
    ? (env as LaneHealthStoreEnv).LANE_HEALTH_STORE || undefined
    : undefined;
}
