import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";

// Migration 0075 drops the lakehouse's two Iceberg catalog tables, and only
// while both are empty: the emptiness is checked by the database at apply, so
// a row in either refuses the whole file with nothing dropped.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0075_iceberg_catalog_dropped.sql");

let db: PGlite;
const present = async () =>
  (
    await db.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'app' ORDER BY 1",
    )
  ).rows.map((row) => row.name);

beforeAll(() => {
  db = new PGlite();
});
beforeEach(async () => {
  await db.exec("DROP SCHEMA IF EXISTS app CASCADE; CREATE SCHEMA app;");
  await db.exec(sql("0016_chain_control.sql"));
  await db.exec(sql("0017_chain_control_activate.sql"));
});
afterAll(async () => {
  await db.close();
});

test("both tables empty: both are dropped, and nothing else is", async () => {
  const before = await present();
  await db.transaction(async (tx) => {
    await tx.exec(drop);
  });
  assert.deepEqual(
    await present(),
    before.filter(
      (name) =>
        !["iceberg_catalog_tables", "iceberg_catalog_namespaces"].includes(
          name,
        ),
    ),
  );
});

const namespace = `INSERT INTO app.iceberg_catalog_namespaces VALUES ('chain', '{}')`;
for (const [table, rows] of [
  ["iceberg_catalog_namespaces", [namespace]],
  [
    "iceberg_catalog_tables",
    [
      namespace,
      `INSERT INTO app.iceberg_catalog_tables VALUES ('chain', 'blocks', 's3://m', NULL, '{}')`,
    ],
  ],
] as const)
  test(`a row in app.${table} refuses the file, and nothing is dropped`, async () => {
    for (const row of rows) await db.exec(row);
    const before = await present();
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.exec(drop);
      }),
      new RegExp(`app\\.${table} holds rows`),
    );
    assert.deepEqual(await present(), before);
  });
