import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";
import { D1_EXPORT_TABLES } from "../src/d1-export-tables.ts";
import { D1_EXPORT_COLUMNS } from "../src/d1-export-columns.ts";

// Migration 0132 drops the retired account balance copy (0014) with its rows,
// but only where the typed state holds every account with a balance in the
// copy's newest pass. Anything it cannot vouch for aborts the whole file with
// nothing dropped.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0132_account_balances_dropped.sql");
const DROPPED = ["account_balances", "account_balances_passes"];
// Two well-known development accounts with their 32-byte public keys.
const ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const ALICE_KEY =
  "d43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d";
const BOB = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const BOB_KEY =
  "8eaf04151687736326c9fea17e25fc5287613693c912909cb226aa4794f26a48";
const PASS = 1764547200000;

let db: PGlite;
const present = async () =>
  (
    await db.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'app' ORDER BY 1",
    )
  ).rows.map((row) => row.name);
const families = async () =>
  (
    await db.query<{ family: string }>(
      "SELECT family FROM app.native_export_revisions ORDER BY 1",
    )
  ).rows.map((row) => row.family);
const held = (ss58: string, free = 1, captured = PASS) =>
  db.query("INSERT INTO app.account_balances VALUES ($1, $2, 0, $3)", [
    ss58,
    free,
    captured,
  ]);
const balance = (key: string) =>
  db.query(
    "INSERT INTO state.balances VALUES (decode($1, 'hex'), 1, 0, 0, 7)",
    [key],
  );
const closedDay = (key: string) =>
  db.query(
    "INSERT INTO state.balance_days VALUES (decode($1, 'hex'), '2026-12-01', 0, 0, 0, 7)",
    [key],
  );
const kept = (tables: string[]) =>
  tables.filter((name) => !DROPPED.includes(name));
const apply = () =>
  db.transaction(async (tx) => {
    await tx.exec(drop);
  });
const refused = async (pattern: RegExp) => {
  const before = await present();
  const revisions = await families();
  await assert.rejects(apply(), pattern);
  assert.deepEqual(await present(), before);
  assert.deepEqual(await families(), revisions);
  assert.ok(DROPPED.every((name) => before.includes(name)));
};

beforeAll(() => {
  db = new PGlite();
});
beforeEach(async () => {
  await db.exec(
    `DROP SCHEMA IF EXISTS app CASCADE; CREATE SCHEMA app;
     DROP SCHEMA IF EXISTS state CASCADE;`,
  );
  await db.exec(sql("0014_account_observations.sql"));
  await db.exec(sql("0040_native_export_revisions.sql"));
  // 0041's revision owners, for the dropped family and one kept.
  for (const family of ["account_balances", "account_identity"])
    await db.exec(
      `INSERT INTO app.native_export_revisions(family) VALUES ('${family}');
       CREATE TRIGGER native_export_revision
         BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON app.${family}
         FOR EACH STATEMENT EXECUTE FUNCTION app.native_export_bump('${family}');`,
    );
  // The typed balance state (0070), as the guard reads it.
  await db.exec(
    `CREATE SCHEMA state;
     CREATE TABLE state.balances (
       account bytea PRIMARY KEY, free bigint NOT NULL,
       reserved bigint NOT NULL, frozen bigint NOT NULL,
       block_number bigint NOT NULL
     );
     CREATE TABLE state.balance_days (
       account bytea NOT NULL, day date NOT NULL, free bigint NOT NULL,
       reserved bigint NOT NULL, frozen bigint NOT NULL,
       block_number bigint NOT NULL, PRIMARY KEY (account, day)
     );`,
  );
  await db.query(
    "INSERT INTO app.account_balances_passes (captured_at, expected_rows, received_rows, completed_at) VALUES ($1, 2, 2, $1)",
    [PASS],
  );
  await held(ALICE);
  await held(BOB);
});
afterAll(async () => {
  await db.close();
});

test("a pass the typed state holds is dropped with its rows, and nothing else is", async () => {
  // Alice holds a balance; Bob has been reaped, so only his closed day holds.
  await balance(ALICE_KEY);
  await closedDay(BOB_KEY);
  const before = await present();
  assert.ok(DROPPED.every((name) => before.includes(name)));
  await apply();
  assert.deepEqual(await present(), kept(before));
  assert.deepEqual(await families(), ["account_identity"]);
});

test("an account the typed state does not hold refuses the whole file", async () => {
  await balance(ALICE_KEY);
  await refused(
    new RegExp(`1 accounts of the newest .*captured_at ${PASS}.*first ${BOB}`),
  );
});

test("only a newest day closed at zero after the pass vouches for a reap", async () => {
  const day = (date: string, free: number) =>
    db.query(
      "INSERT INTO state.balance_days VALUES (decode($1, 'hex'), $2, $3, 0, 0, 7)",
      [BOB_KEY, date, free],
    );
  await balance(ALICE_KEY);
  // A positive day is history, not a reap: no state.balances row backs it.
  await day("2026-12-01", 5);
  await refused(new RegExp(`1 accounts of the newest .*first ${BOB}`));
  // Closed at zero, then funded again: the newest day is positive.
  await day("2026-11-30", 0);
  await refused(new RegExp(`1 accounts of the newest .*first ${BOB}`));
  // Closed at zero, but before the pass that saw it funded.
  await db.query("DELETE FROM state.balance_days");
  await day("2025-11-30", 0);
  await refused(new RegExp(`1 accounts of the newest .*first ${BOB}`));
  // Closed at zero on the pass's own day: the reap is vouched for.
  await day("2025-12-01", 0);
  await apply();
  assert.ok(!(await present()).includes("account_balances"));
});

test("the address decodes to its public key, not to any row", async () => {
  // Both keys are held, but swapped onto unrelated bytes: nothing matches.
  await balance(ALICE_KEY.replace(/^d4/, "d5"));
  await closedDay(BOB_KEY.replace(/^8e/, "8f"));
  await refused(/2 accounts of the newest .*first 5FHne/);
});

test("an address that does not decode counts as uncovered", async () => {
  await balance(ALICE_KEY);
  await closedDay(BOB_KEY);
  // Outside the alphabet ("0"), the wrong length, and a valid base58 string
  // whose leading byte is not the generic prefix 42.
  await held(`0${ALICE.slice(1)}`);
  await held("not-an-address");
  await held("1".repeat(48));
  await refused(/3 accounts of the newest/);
});

test("only the newest completed pass's positive balances need holding", async () => {
  await balance(ALICE_KEY);
  await closedDay(BOB_KEY);
  // An older capture and a zero balance in the pass are not vouched for.
  await held("stale-account", 5, PASS - 1);
  await held("empty-account", 0);
  await apply();
  assert.ok(!(await present()).includes("account_balances"));
});

test("a balance pass with no typed state refuses; an empty copy drops", async () => {
  await db.exec("DROP SCHEMA state CASCADE");
  await refused(/typed balance state is absent/);
  await db.exec("TRUNCATE app.account_balances, app.account_balances_passes");
  const before = await present();
  await apply();
  assert.deepEqual(await present(), kept(before));
});

test("applying it again changes nothing", async () => {
  await balance(ALICE_KEY);
  await balance(BOB_KEY);
  await apply();
  const after = await present();
  await apply();
  assert.deepEqual(await present(), after);
  assert.deepEqual(await families(), ["account_identity"]);
});

test("a dependent view refuses the whole file, and nothing is dropped", async () => {
  await balance(ALICE_KEY);
  await balance(BOB_KEY);
  await db.exec(
    "CREATE VIEW app.balances_probe AS SELECT ss58 FROM app.account_balances",
  );
  try {
    await refused(/depend/);
  } finally {
    await db.exec("DROP VIEW app.balances_probe");
  }
});

test("no native source or export family names a dropped table", () => {
  for (const name of DROPPED) {
    assert.ok(
      !NATIVE_SOURCE_RELATIONS.app.includes(name),
      `app.${name} is dropped by 0132 but still declared`,
    );
    assert.ok(
      !Object.hasOwn(D1_EXPORT_TABLES, name),
      `${name} is dropped by 0132 but still exported`,
    );
    assert.ok(
      !Object.hasOwn(D1_EXPORT_COLUMNS, name),
      `${name} is dropped by 0132 but still projected`,
    );
  }
});
