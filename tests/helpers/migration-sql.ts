// How a test applies one migration file the way the fleet's runner does.
//
// A file is one transaction, unless its first line is the header below: then
// it holds statements PostgreSQL refuses inside a transaction (CREATE INDEX
// CONCURRENTLY, 0111), and each statement is sent alone, committing on its
// own. A test that sends such a file whole, or inside BEGIN, fails exactly as
// the fleet would have.

export const NON_TRANSACTIONAL_HEADER = "-- migrate:up transaction:false";

/** Whether `sql` must be applied outside a transaction. */
export function nonTransactional(sql: string): boolean {
  const [first] = sql.split("\n", 1);
  return first!.trimEnd() === NON_TRANSACTIONAL_HEADER;
}

/** The top-level statements of `sql`, each without its terminating `;`.
 * Quoted text, quoted names, dollar-quoted bodies and comments are kept whole,
 * so a `;` inside any of them ends nothing; a part holding only comments is
 * not a statement. */
export function migrationStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let code = false;
  let i = 0;
  const close = (end: number) => {
    if (code) statements.push(sql.slice(start, end).trim());
    start = end + 1;
    code = false;
  };
  while (i < sql.length) {
    const c = sql[i]!;
    if (c === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end + 1;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw new Error("unterminated block comment");
      i = end + 2;
    } else if (c === "'" || c === '"') {
      code = true;
      let j = i + 1;
      for (;;) {
        const end = sql.indexOf(c, j);
        if (end === -1) throw new Error(`unterminated ${c} quote`);
        if (sql[end + 1] === c) j = end + 2;
        else {
          i = end + 1;
          break;
        }
      }
    } else if (c === "$") {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i))?.[0];
      code = true;
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) throw new Error(`unterminated ${tag} body`);
        i = end + tag.length;
      } else i += 1;
    } else if (c === ";") {
      close(i);
      i += 1;
    } else {
      if (!/\s/.test(c)) code = true;
      i += 1;
    }
  }
  close(sql.length);
  return statements;
}

/** What to send for one file: the file itself, which the caller runs as one
 * transaction, or, for a non-transactional file, each statement alone. */
export function migrationBatches(sql: string): string[] {
  return nonTransactional(sql) ? migrationStatements(sql) : [sql];
}
