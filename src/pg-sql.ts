// The tagged-template SQL runner (infra#336) -- born as the Postgres twin of
// data-api.ts's `createD1Sql`, which #10051 deleted with the store it served.
//
// WHY A SHIM AND NOT A REWRITE. The route handlers in data-api.ts are written
// against a tagged template -- `` sql`SELECT ... WHERE account = ${ss58}` `` --
// a shape inherited from the postgres.js era and kept through the D1 era.
// Handing every store the SAME interface is what let a route move between
// stores by changing which `sql` it was handed, and nothing else; with one
// store left, that interface is simply the contract.
//
// THE PLACEHOLDER IS THE PART THAT BITES. D1 (SQLite) took `?` positionally
// and its runner could build statements with `strings.join("?")`. Postgres
// takes `$1, $2, ...`, and the numbering is 1-based and must match the value
// order exactly -- an off-by-one here does not throw, it binds the wrong
// column, which is the failure mode the column-order tests in this repo keep
// guarding against.

import { types } from "pg";

/** Postgres OID for `int8` / BIGINT. */
const INT8_OID = 20;

/**
 * BIGINT comes back as a JS number, not a string.
 *
 * WHY THIS IS NOT A PREFERENCE. node-postgres returns `int8` as a STRING by
 * default, because int8 spans a wider range than a JS number can hold exactly.
 * the store returns the same columns as numbers. So without this, moving a route
 * between the two stores changes the TYPE of every epoch-ms and counter field
 * in its response -- `created_at: 1785176950652` becomes
 * `created_at: "1785176950652"` -- with no error anywhere, and a consumer
 * doing arithmetic or a `>` comparison silently gets a different answer.
 *
 * Confirmed against production 2026-08-07, which is what makes this a fix and
 * not a precaution: `SELECT registered_at_block FROM neurons` over this driver
 * returns `"1404439"`, while the live `/subnets/1/metagraph` -- a route
 * already served from Neon -- returns `8692121`. The two agree only because
 * that handler happens to coerce. Every handler that does not is one field
 * away from the divergence.
 *
 * THE RANGE CHECK IS THE POINT. Silently rounding a value past 2^53 would be a
 * worse bug than the one this fixes, so anything outside the exactly-
 * representable range stays a string -- a caller that sees a string knows it
 * got something a number could not hold. Nothing in this schema is close:
 * every int8 column here is epoch-milliseconds (~1.79e12) or a row counter,
 * against a safe ceiling of ~9.01e15, so the guard is a backstop rather than a
 * live path.
 *
 * Set on the module rather than per-connection, so every client in the process
 * reads int8 the same way.
 */
types.setTypeParser(INT8_OID, (value: string) => {
  const asNumber = Number(value);
  return Number.isSafeInteger(asNumber) ? asNumber : value;
});

/**
 * Rows a statement returns.
 *
 * GENERIC OVER THE ROW, defaulting to the untyped shape every existing caller
 * already has (#10261). `generated/db/types.ts` now has one interface per Neon
 * table, so a caller that knows what it selected can say so --
 * `sql<Pick<Neurons, "netuid" | "hotkey">>\`SELECT netuid, hotkey ...\`` -- and
 * get a compile error when a column is renamed or retyped, instead of the
 * hand-written coercion that stands between Postgres and the first typed value
 * everywhere else.
 *
 * NO DEFAULT, as of #10311. It defaulted to `Record<string, unknown>` so the
 * ~150 existing call sites would not change meaning, and five of them ever
 * opted in -- a migration that asks each site to volunteer decays, because the
 * next read is written untyped and nothing says so. Without the default a read
 * cannot compile without naming its row, and one that genuinely cannot has to
 * write `sql<Record<string, unknown>>`: a DECLARED escape hatch, counted by
 * `validate:untyped-db-reads` and driven down, rather than a silent default
 * that cannot be counted at all.
 */
export type PgSqlRows<Row> = Row[];

export interface PgSql {
  <Row>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<PgSqlRows<Row>>;
  /** For the rare statement whose TEXT is built dynamically -- the escape
   * hatch every runner shape here has carried since the D1 era. */
  unsafe<Row>(text: string, values?: unknown[]): Promise<PgSqlRows<Row>>;
}

/** Somewhere to park the connection teardown. `ExecutionContext` in a Worker;
 * anything with waitUntil in a test. */
export interface WaitUntilLike {
  waitUntil(promise: Promise<unknown>): void;
  signal?: AbortSignal;
}

/**
 * `$1, $2, ...` interleaved between the literal chunks.
 *
 * Exported because the numbering IS the contract: SQLite's placeholders
 * carried no index (the store's runner could `strings.join("?")`), and a silent
 * off-by-one here would bind values to the wrong columns rather than failing.
 * Asserting the built text directly is cheaper than discovering that from a
 * wrong answer in production.
 */
export function pgStatementText(strings: readonly string[]): string {
  return strings.reduce(
    (text, chunk, i) => text + (i > 0 ? `$${i}` : "") + chunk,
    "",
  );
}

/**
 * SQLite's positional `?` rewritten to Postgres's `$1, $2, ...`.
 *
 * THE TRANSLATION IS THE WHOLE RISK. Those modules write SQLite's positional
 * `?`, and Postgres needs `$1, $2, ...` numbered in the same order. Getting it
 * wrong does not throw: it binds a value to the wrong column and returns a
 * confident wrong answer. So `toPositionalPlaceholders` is exported and
 * asserted directly rather than trusted through a query that happens to pass.
 */
export function toPositionalPlaceholders(sql: string): string {
  let n = 0;
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i]!;
    // A `?` inside a string literal is data, not a placeholder. SQLite escapes
    // a quote by doubling it, and since the doubled pair reads as close-then-
    // open the state ends up correct either way.
    if (quote) {
      if (ch === quote) quote = null;
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    out += ch === "?" ? `$${(n += 1)}` : ch;
  }
  return out;
}

/**
 * A text key PostgreSQL cannot carry in a `text` parameter: NUL or a lone
 * surrogate, both of which strict-UTF-8 `text` rejects.
 *
 * THE PROTOCOL, here because it is one contract and was four copies: bind such
 * a key as `bytea` (`Buffer.from(key)`) and compare the column through
 * `convert_to(column,'UTF8')`. `pgTextKeyMatch` builds that pair; the array
 * (`unnest($1::bytea[])`) and statement-rewrite forms are shaped differently
 * and call this predicate instead.
 */
export function isPgExceptionalTextKey(key: string): boolean {
  return /\0|[\uD800-\uDFFF]/u.test(key);
}

/** Predicate and bind value for one text key. `placeholder` is the caller's
 * own `$n`: numbering belongs to whoever accumulates the values array. */
export function pgTextKeyMatch(
  column: string,
  key: string,
  placeholder: string,
): { predicate: string; value: string | Buffer } {
  return isPgExceptionalTextKey(key)
    ? {
        predicate: `convert_to(${column},'UTF8')=${placeholder}::bytea`,
        value: Buffer.from(key),
      }
    : { predicate: `${column}=${placeholder}::text`, value: key };
}
