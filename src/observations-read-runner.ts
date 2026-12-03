// Which store answers an observation READ (#10086).
//
// ## Why an adapter rather than a second set of loaders
//
// Every observation read already funnels through ONE call shape --
// `storeAll(db, sql, params)` over the structural `ObservationsReadDb`
// (the owned `query()` verb, #10909). So the whole read path moves by handing
// those loaders a different `db`, and not one query has to be written twice.
//
// That is only safe because the SQL is genuinely portable now. It was not
// until #10086: `surface_checks.ok` is INTEGER in the store and BOOLEAN in Neon, and
// six spellings compared it to a number. An adapter alone would have moved the
// reads onto a store that rejects them.
//
// The native runner rewrites `?` -> `$n`, so the statement text carries over
// verbatim -- which is the point: a difference between stores cannot come
// from asking them different questions.
//
// ## Why the whole family or none
//
// The native observation store owns all five tables together, and this
// follows it rather than deciding per table. Two of the writes are
// `INSERT ... SELECT FROM surface_checks` -- they aggregate INSIDE the store --
// so a split family would have a rollup reading one store and its source rows
// living in the other, and the rollup would quietly aggregate nothing.
//
// ## Reading is not writing
//
// A read against the wrong store returns stale or empty rows; `storeAll` already
// degrades any read failure to zero rows and bumps the fallback generation so
// the payload is not edge-cached as fresh. So this selector is allowed to fall
// back to the store silently, which is NOT true of the write path in
// src/observations-neon.ts -- a probe not stored is gone.
import type { ObservationsReadDb } from "./analytics-live.ts";
import {
  selectedObservationsStore,
  type ObservationsSql,
} from "./observations-neon.ts";
import type { WaitUntilLike } from "./pg-sql.ts";

/** The minimal Postgres runner this needs, so a test can hand it a fake. */
export interface ReadRunnerSql {
  unsafe(text: string, values?: unknown[]): Promise<unknown>;
}

/**
 * Present a Postgres runner as the read surface the loaders expect.
 *
 * The predecessor of this function is a cautionary tale this comment used to
 * narrate at length: two adapters presented Postgres as a D1-shaped reader
 * and DISAGREED about what a prepared statement offers -- one answered bare
 * arrays where the other answered { results }, both failing silently behind
 * structural casts. The owned verb dissolves the whole class (#10909): there
 * is one shape, `query() -> rows`, and nothing left for two adapters to
 * disagree about.
 */
export function pgObservationsReadDb(sql: ReadRunnerSql): ObservationsReadDb {
  return {
    async query<Row = Record<string, unknown>>(
      text: string,
      values: unknown[] = [],
    ) {
      return ((await sql.unsafe(text, values)) ?? []) as Row[];
    },
  };
}

export interface ObservationsReadDeps {
  /** Injected runner, for tests. */
  sql?: ReadRunnerSql | null;
}

/**
 * The store that should answer observation reads: the native observation
 * store, or an injected runner. `undefined` otherwise, which the read helpers
 * already treat as zero rows.
 */
export function observationsReadDb(
  env: { OBSERVATIONS_STORE?: ObservationsSql } | null | undefined,
  // Kept for the serving handlers' shape: the Hyperdrive runner that parked
  // its teardown on a ctx retired with phase 8.
  _ctx?: Partial<WaitUntilLike> | null,
  deps: ObservationsReadDeps = {},
): ObservationsReadDb | undefined {
  const native = selectedObservationsStore(env);
  if (native) return pgObservationsReadDb(native);
  return deps.sql ? pgObservationsReadDb(deps.sql) : undefined;
}
