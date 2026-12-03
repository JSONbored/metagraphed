// The producer lanes' store contract, with OUR semantics (#10309). The
// native process implements it (src/pg-pool.ts's pooled runtime); this file
// holds the contract alone, since the per-request Hyperdrive client that once
// implemented it here retired with the Worker runtime.
//
// ## Why the shape is statements as data
//
// Its predecessor (`pg-statement-client.ts`) presented D1's
// `prepare/bind/all/run/batch` object API over Postgres. #10304 is what that
// cost: `bind()` mutated a shared statement where D1's returned a fresh one,
// and `subnet_burn_history` wrote 1 row per tick instead of 129 for 34 hours
// while reporting success. Here a statement is plain `{ text, values }` data,
// built fresh by the caller at the call site --
//
//     await store.transaction(
//       rows.map((r) => ({ text: INSERT_SQL, values: [r.a, r.b] })),
//     );
//
// -- so there is nothing to mutate and nothing to rebind.
//
// ## The invariants an implementation keeps
//
// - `?` placeholders are rewritten to `$n` on the way through
//   (toPositionalPlaceholders, src/pg-sql.ts). The lanes were written with `?`
//   and keep it.
// - `transaction()` is ALL-OR-NOTHING: each statement in order inside one
//   transaction; any rejection rolls the whole set back and rethrows the
//   ORIGINAL error.
// - Writes report `changes` (pg's rowCount). A write path that cannot count
//   its own effect cannot be watched -- the number #10304 proved a batching
//   lane must see, kept per statement in `transaction()`'s result.

/** One statement, as plain data. Built at the call site; nothing executes
 * until the store runs it, which is what lets `transaction()` share one
 * BEGIN/COMMIT across the set. */
export interface ProducerStatement {
  text: string;
  values?: unknown[];
}

export interface ProducerStore {
  /** Rows a SELECT returns. */
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<Row[]>;
  /** The first row, or null -- for the single-row lookups. */
  first<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<Row | null>;
  /** A single write; `changes` is how many rows it actually touched. */
  run(text: string, values?: unknown[]): Promise<{ changes: number }>;
  /** All-or-nothing, one result per statement in order. */
  transaction(
    statements: readonly ProducerStatement[],
  ): Promise<{ changes: number }[]>;
  close(): Promise<void>;
}

/**
 * A boolean bound for the store that will receive it.
 *
 * Postgres columns declared `boolean` reject 1/0 with `operator does not
 * exist: boolean = integer`; SQLite has no boolean type and stores 1/0. So the
 * SAME row needs a different binding depending on which store it lands in, and
 * the choice cannot be made once at the schema level.
 *
 * NULL SURVIVES BOTH. `previous_enabled` uses it to mean "no prior
 * observation", which is not the same as false -- collapsing it would turn
 * every first sighting into a recorded transition from disabled.
 *
 * Exported and pure so the mapping can be tested directly: the alternative is
 * asserting it through a handler that cannot reach a real Postgres, where a
 * wrong binding fails at a connection it never opened.
 */
export function storeBoolean(
  neonOwns: boolean,
  value: boolean | null | undefined,
): boolean | number | null {
  if (value === null || value === undefined) return null;
  return neonOwns ? value : value ? 1 : 0;
}
