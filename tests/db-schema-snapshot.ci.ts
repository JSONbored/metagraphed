import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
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
const legacy = JSON.parse(
  readFileSync(new URL("../generated/db/schema.json", import.meta.url), "utf8"),
) as ColumnSnapshot[];
const key = ({ table, column }: ColumnSnapshot) =>
  JSON.stringify([table, column]);
const legacyByColumn = new Map(legacy.map((row) => [key(row), row]));
assert.equal(legacyByColumn.size, legacy.length, "Duplicate legacy columns");
const nativeKeys = new Set(columns.map(key));
const legacyTables = new Set(legacy.map(({ table }) => table));
const schemasByTable = new Map<string, Set<string>>();

console.log("::group::Schema-qualified PostgreSQL columns (JSON Lines)");
for (const row of columns) {
  let schemas = schemasByTable.get(row.table);
  if (!schemas) {
    schemas = new Set();
    schemasByTable.set(row.table, schemas);
  }
  schemas.add(row.schema);
  console.log(JSON.stringify(row));
}
console.log("::endgroup::");
console.log("::group::Differences from the legacy snapshot (JSON Lines)");
for (const [table, schemas] of schemasByTable) {
  if (legacyTables.has(table) && schemas.size > 1)
    console.log(
      JSON.stringify({
        difference: "ambiguous_table",
        table,
        schemas: [...schemas],
      }),
    );
}
let nativeOnly = 0;
let changed = 0;
for (const row of columns) {
  const previous = legacyByColumn.get(key(row));
  if (!previous) {
    nativeOnly++;
    console.log(JSON.stringify({ difference: "native_only", native: row }));
  } else if (previous.udt !== row.udt || previous.nullable !== row.nullable) {
    changed++;
    console.log(
      JSON.stringify({
        difference: "column_changed",
        native: row,
        legacy: previous,
      }),
    );
  }
}
const legacyOnly = legacy.filter((row) => !nativeKeys.has(key(row)));
for (const row of legacyOnly)
  console.log(JSON.stringify({ difference: "legacy_only", legacy: row }));
console.log("::endgroup::");
console.log(
  JSON.stringify({
    migrations: files.length,
    lastMigration: files.at(-1),
    nativeColumns: columns.length,
    legacyColumns: legacy.length,
    nativeOnly,
    changed,
    legacyOnly: legacyOnly.length,
    snapshotSha256: createHash("sha256")
      .update(JSON.stringify(columns))
      .digest("hex"),
  }),
);
