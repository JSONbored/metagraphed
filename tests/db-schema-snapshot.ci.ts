import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { Client } from "pg";
import type { ColumnSnapshot } from "../scripts/generate-db-types.ts";
import {
  migrationStatements,
  nonTransactional,
} from "./helpers/migration-sql.ts";
import { tsdbFixtureUrl } from "./helpers/pg18-fixture.ts";

interface ServingColumn extends ColumnSnapshot {
  schema: string;
}

// Physical schemas behind the native sources. Import metadata and extension
// schemas are outside the serving snapshot.
const servingSchemas = [
  "app",
  "auth",
  "chain",
  "jobs",
  "market",
  "ops",
  "realtime",
  "registry",
  "search",
  "state",
];
const root = new URL("../migrations/postgres/", import.meta.url);
const files = readdirSync(root)
  .filter((name) => name.endsWith(".sql"))
  .sort();
assert.ok(files.length > 0, "No PostgreSQL migrations found");

const database = new Client({
  connectionString: tsdbFixtureUrl().toString(),
  connectionTimeoutMillis: 2_000,
  statement_timeout: 45_000,
});
await database.connect();
let columns: ServingColumn[];
try {
  const { rows: versions } = await database.query("SHOW server_version_num");
  assert.equal(versions[0]?.server_version_num, "180007");
  await database.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
  await database.query("CREATE EXTENSION IF NOT EXISTS vector");
  const { rows: extensions } = await database.query<{
    extname: string;
    extversion: string;
  }>(`
    SELECT extname, extversion FROM pg_extension
    WHERE extname IN ('timescaledb', 'vector') ORDER BY extname COLLATE "C"
  `);
  assert.deepEqual(
    extensions.map(({ extname }) => extname),
    ["timescaledb", "vector"],
  );
  assert.equal(extensions[0]?.extversion, "2.32.1");
  console.log(JSON.stringify({ postgres: versions[0], extensions }));

  for (const file of files) {
    const sql = readFileSync(new URL(file, root), "utf8");
    try {
      if (nonTransactional(sql)) {
        for (const statement of migrationStatements(sql))
          await database.query(statement);
      } else {
        await database.query("BEGIN");
        try {
          // The empty fixture still needs the singleton that activation checks.
          if (file === "0019_raw_capture_activate.sql")
            await database.query(
              "INSERT INTO app.raw_capture_budget(id) VALUES(1)",
            );
          await database.query(sql);
          await database.query("COMMIT");
        } catch (error) {
          await database.query("ROLLBACK");
          throw error;
        }
      }
    } catch (cause) {
      throw new Error(`Migration failed: ${file}`, { cause });
    }
  }
  const result = await database.query<ServingColumn>(
    `SELECT c.table_schema AS schema, c.table_name AS table,
            c.column_name AS column, c.udt_name AS udt,
            c.is_nullable = 'YES' AS nullable
       FROM information_schema.columns c
       JOIN pg_namespace n ON n.nspname = c.table_schema
       JOIN pg_class r ON r.relnamespace = n.oid AND r.relname = c.table_name
      WHERE c.table_schema::text = ANY($1::text[])
        AND NOT r.relispartition
      ORDER BY c.table_schema::text COLLATE "C",
               c.table_name::text COLLATE "C",
               c.column_name::text COLLATE "C"`,
    [servingSchemas],
  );
  columns = result.rows;
} finally {
  await database.end();
}

assert.deepEqual(
  [...new Set(columns.map(({ schema }) => schema))],
  servingSchemas,
);
const columnKeys = columns.map(({ schema, table, column }) =>
  JSON.stringify([schema, table, column]),
);
assert.equal(new Set(columnKeys).size, columns.length, "Duplicate columns");
const snapshot = `[\n${columns.map((row) => `  ${JSON.stringify(row)}`).join(",\n")}\n]\n`;
writeFileSync(
  new URL("../generated/db/schema.json", import.meta.url),
  snapshot,
);
console.log(
  JSON.stringify({
    migrations: files.length,
    lastMigration: files.at(-1),
    nativeColumns: columns.length,
    snapshotSha256: createHash("sha256").update(snapshot).digest("hex"),
  }),
);
