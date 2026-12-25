// The emission-changes state seam (ADR 0029 phase 2): the store the
// emission-changes loader asks first (src/emission-gate-changes.ts). Its
// PostgreSQL implementation is src/db/state-census-reads.ts, kept out of the
// routes' graph by this seam.

/** The emission-changes rows the state schema holds, in the shape
 * loadEmissionChanges reads (src/emission-gate-changes.ts), or null before
 * the producer observed both families. Include each parameter's latest
 * observation even outside the page, so the loader can select one source
 * per key before applying the final limit. */
export interface EmissionChangesStateStore {
  rows(
    limit: number,
    kind: string | undefined,
    param?: string,
  ): Promise<Record<string, unknown>[] | null>;
  /** How far each family has been observed, or null before the producer
   * observed both. A store that names no marks claims none. */
  observed?(): Promise<EmissionChangesObserved | null>;
}

/** The block of a family's last whole pass, and that block's time. */
export interface EmissionObservation {
  block: number;
  ms: number;
}

/** The two families the feed's state rows are read from: the chain's
 * parameters and each subnet's values. */
export interface EmissionChangesObserved {
  params: EmissionObservation;
  subnets: EmissionObservation;
}

export function selectedEmissionChangesStateStore(
  env: unknown,
): EmissionChangesStateStore | null {
  const store =
    env && typeof env === "object"
      ? (env as Record<string, unknown>).EMISSION_CHANGES_STATE_STORE
      : undefined;
  return store &&
    typeof (store as EmissionChangesStateStore).rows === "function"
    ? (store as EmissionChangesStateStore)
    : null;
}
