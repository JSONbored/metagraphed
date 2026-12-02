import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";

// Migration 0072 drops two app tables no reader or writer names, and only
// while both are empty: the emptiness is checked by the database at apply, so
// a row in either refuses the whole file with nothing dropped.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0072_app_unused_tables_dropped.sql");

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
  await db.exec(sql("0018_raw_capture.sql"));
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
        !["sync_dead_letters", "raw_capture_publications"].includes(name),
    ),
  );
});

for (const [table, row] of [
  [
    "sync_dead_letters",
    `INSERT INTO app.sync_dead_letters VALUES ('m', repeat('a', 64), 'json', '{}', 1)`,
  ],
  [
    "raw_capture_publications",
    `INSERT INTO app.raw_capture_publications VALUES ('k', repeat('a', 64), repeat('b', 64), NULL)`,
  ],
] as const)
  test(`a row in app.${table} refuses the file, and nothing is dropped`, async () => {
    await db.exec(row);
    const before = await present();
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.exec(drop);
      }),
      new RegExp(`app\\.${table} holds rows`),
    );
    assert.deepEqual(await present(), before);
  });
