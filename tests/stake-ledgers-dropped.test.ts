import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";
import { D1_EXPORT_TABLES } from "../src/d1-export-tables.ts";

// Migration 0101 drops the retired stake ledgers with their rows, and the
// four D1 copy staging tables, and removes the three export families'
// revision rows. Everything else 0014 created stays.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0101_stake_ledgers_dropped.sql");
const DROPPED = [
  "_migration_capture_governance",
  "_migration_capture_governance_phase",
  "_migration_user_state",
  "_migration_user_state_phase",
  "hotkey_alpha",
  "hotkey_alpha_passes",
  "nominator_positions",
  "nominator_positions_passes",
  "nominator_scan_receipts",
  "validator_nominator_counts",
  "validator_nominator_counts_passes",
];
const FAMILIES = [
  "hotkey_alpha",
  "nominator_positions",
  "validator_nominator_counts",
];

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
const apply = () =>
  db.transaction(async (tx) => {
    await tx.exec(drop);
  });

beforeAll(() => {
  db = new PGlite();
});
beforeEach(async () => {
  await db.exec("DROP SCHEMA IF EXISTS app CASCADE; CREATE SCHEMA app;");
  await db.exec(sql("0014_account_observations.sql"));
  await db.exec(sql("0040_native_export_revisions.sql"));
  // 0041's revision owners, for the three dropped families and one kept.
  for (const family of [...FAMILIES, "account_balances"])
    await db.exec(
      `INSERT INTO app.native_export_revisions(family) VALUES ('${family}');
       CREATE TRIGGER native_export_revision
         BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON app.${family}
         FOR EACH STATEMENT EXECUTE FUNCTION app.native_export_bump('${family}');`,
    );
  // The ledgers hold rows: the owner approved dropping them with their data.
  await db.exec(
    `INSERT INTO app.nominator_positions (coldkey, hotkey, netuid, share_fraction, captured_at)
       VALUES ('c', 'h', 1, 0.5, 1764547200000);
     INSERT INTO app.hotkey_alpha (hotkey, netuid, total_alpha, captured_at)
       VALUES ('h', 1, 10, 1764547200000);`,
  );
});
afterAll(async () => {
  await db.close();
});

test("the ledgers and staging tables are dropped with their rows, and nothing else is", async () => {
  const before = await present();
  assert.ok(DROPPED.every((name) => before.includes(name)));
  await apply();
  assert.deepEqual(
    await present(),
    before.filter((name) => !DROPPED.includes(name)),
  );
  assert.deepEqual(await present(), [
    "account_balances",
    "account_balances_passes",
    "account_identity",
    "account_identity_history",
    "native_export_revisions",
  ]);
});

test("the dropped families leave the revision ledger; a kept family's stays", async () => {
  await apply();
  assert.deepEqual(await families(), ["account_balances"]);
});

test("applying it again changes nothing", async () => {
  await apply();
  const after = await present();
  await apply();
  assert.deepEqual(await present(), after);
  assert.deepEqual(await families(), ["account_balances"]);
});

test("a dependent view refuses the whole file, and nothing is dropped", async () => {
  await db.exec(
    "CREATE VIEW app.positions_probe AS SELECT coldkey FROM app.nominator_positions",
  );
  const before = await present();
  const revisions = await families();
  await assert.rejects(apply(), /depend/);
  assert.deepEqual(await present(), before);
  assert.deepEqual(await families(), revisions);
});

test("no native source or export family names a dropped table", () => {
  for (const name of DROPPED)
    assert.ok(
      !NATIVE_SOURCE_RELATIONS.app.includes(name),
      `app.${name} is dropped by 0101 but still declared`,
    );
  for (const family of FAMILIES)
    assert.ok(
      !Object.hasOwn(D1_EXPORT_TABLES, family),
      `${family} is dropped by 0101 but still exported`,
    );
});
