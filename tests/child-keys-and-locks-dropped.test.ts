import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";

// Migration 0089 drops the child-key detail's four app tables and the
// conviction locks' app table, and only while all five are empty: the
// emptiness is checked by the database at apply, so a row in any refuses the
// whole file with nothing dropped.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0089_child_keys_and_locks_dropped.sql");
const DROPPED = [
  "child_keys_history",
  "childkey_takes",
  "childkey_thresholds",
  "pending_child_keys",
  "stake_locks",
];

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
  // 0045's stake_locks statements alone: the rest of it alters tables
  // older migrations made.
  const locks = sql("0045_stake_v2.sql");
  await db.exec(
    locks.slice(
      locks.indexOf("CREATE TABLE app.stake_locks"),
      locks.indexOf(";", locks.indexOf("CREATE INDEX idx_stake_locks_hotkey")) +
        1,
    ),
  );
  await db.exec(sql("0054_child_keys.sql"));
  // A table the file does not name, which it must leave.
  await db.exec("CREATE TABLE app.bystander (id int)");
});
afterAll(async () => {
  await db.close();
});

test("every table empty: the five are dropped, and nothing else is", async () => {
  const before = await present();
  assert.ok(DROPPED.every((name) => before.includes(name)));
  await db.transaction(async (tx) => {
    await tx.exec(drop);
  });
  const after = await present();
  assert.deepEqual(after, ["bystander"]);
});

const KEY = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const AT = 1_764_547_200_000;
for (const [table, row] of [
  [
    "childkey_takes",
    `INSERT INTO app.childkey_takes VALUES ('${KEY}', 1, 1, ${AT})`,
  ],
  [
    "pending_child_keys",
    `INSERT INTO app.pending_child_keys VALUES ('${KEY}', 1, '${KEY}', '1', NULL, ${AT})`,
  ],
  [
    "childkey_thresholds",
    `INSERT INTO app.childkey_thresholds (parent, pending_check, suspended, captured_at) VALUES ('${KEY}', true, false, ${AT})`,
  ],
  [
    "child_keys_history",
    `INSERT INTO app.child_keys_history (parent, netuid, child, proportion, captured_at) VALUES ('${KEY}', 1, '${KEY}', '1', ${AT})`,
  ],
  [
    "stake_locks",
    `INSERT INTO app.stake_locks (coldkey, hotkey, netuid, kind, amount, captured_at) VALUES ('${KEY}', '${KEY}', 1, 'Lock', '1', ${AT})`,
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
