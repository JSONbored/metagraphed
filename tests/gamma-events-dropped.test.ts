import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";

// Migration 0094 drops app.gamma_events, which no producer ever wrote, and
// only while it is empty: the emptiness is checked by the database at apply,
// so a row refuses the whole file with nothing dropped.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0094_gamma_events_dropped.sql");
const DROPPED = ["gamma_events"];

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
  // 0047 whole: gamma_events and the four Gamma tables the file must leave.
  await db.exec(sql("0047_gamma.sql"));
});
afterAll(async () => {
  await db.close();
});

test("the table empty: it is dropped, and nothing else is", async () => {
  const before = await present();
  assert.ok(DROPPED.every((name) => before.includes(name)));
  await db.transaction(async (tx) => {
    await tx.exec(drop);
  });
  assert.deepEqual(await present(), [
    "chain_gamma",
    "gamma_deposits",
    "subnet_gamma",
    "subnet_services",
  ]);
});

test("a row in app.gamma_events refuses the file, and nothing is dropped", async () => {
  await db.exec(
    "INSERT INTO app.gamma_events (block_number, event_index, kind, occurred_at) VALUES (1, 0, 'GammaMinted', 1764547200000)",
  );
  const before = await present();
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.exec(drop);
    }),
    /app\.gamma_events holds rows/,
  );
  assert.deepEqual(await present(), before);
});

test("no native source declares a dropped table", () => {
  for (const name of DROPPED)
    assert.ok(
      !NATIVE_SOURCE_RELATIONS.app.includes(name),
      `app.${name} is dropped by 0094 but still declared`,
    );
});
