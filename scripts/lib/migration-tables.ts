// The tables a directory of SQL migrations declares, comments stripped first:
// several migrations discuss tables they do not create, and a scanner that read
// prose would demand tables nobody declared.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

/** `CREATE TABLE/VIEW [IF NOT EXISTS] <schema>.<name>` across a directory of
 * SQL migrations: migrations/postgres names every table it creates. */
export function tablesInMigrations(
  dir: string,
  schema: string,
): Map<string, string> {
  const name = new RegExp(
    `CREATE\\s+(?:TABLE|VIEW)\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${schema}\\.["\`]?([a-z_][a-z0-9_]*)["\`]?`,
    "gi",
  );
  const byTable = new Map<string, string>();
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const sql = readFileSync(path.join(dir, file), "utf8");
    // Comments first: several migrations discuss tables they do not create,
    // and a scanner that read prose would demand tables nobody declared.
    const code = sql
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/^\s*--.*$/gm, " ");
    for (const m of code.matchAll(name)) {
      const table = m[1]!.toLowerCase();
      if (!byTable.has(table)) byTable.set(table, file);
    }
  }
  return byTable;
}
