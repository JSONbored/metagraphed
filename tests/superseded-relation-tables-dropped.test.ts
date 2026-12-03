import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";

// Migration 0107 drops the relation tables the state schema superseded:
// app.limit_orders and app.limit_order_events (0050), app.evm_associations
// (0051) and app.multisigs (0055). app.proxies, which 0055 also creates, is
// still written by the state-snapshots lane and stays. They are dropped only
// while empty: the emptiness is checked by the database at apply, so a row
// refuses the whole file with nothing dropped.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0107_superseded_relation_tables_dropped.sql");
const DROPPED = [
  "evm_associations",
  "limit_order_events",
  "limit_orders",
  "multisigs",
];
const OWNER = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

let db: PGlite;
const present = async () =>
  (
    await db.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'app' ORDER BY 1",
    )
  ).rows.map((row) => row.name);
const proxies = async () =>
  (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.proxies"))
    .rows[0]!.n;
const apply = () =>
  db.transaction(async (tx) => {
    await tx.exec(drop);
  });

beforeAll(() => {
  db = new PGlite();
});
beforeEach(async () => {
  await db.exec("DROP SCHEMA IF EXISTS app CASCADE; CREATE SCHEMA app;");
  for (const file of [
    "0050_limit_orders.sql",
    "0051_evm_associations.sql",
    "0055_proxies_multisigs.sql",
  ])
    await db.exec(sql(file));
  // The kept table holds a row; the dropped ones are empty, as in production.
  await db.exec(
    `INSERT INTO app.proxies (delegator, delegate, proxy_type, delay, captured_at)
       VALUES ('${OWNER}', '${OWNER}', 'Any', 0, 1763000000000);`,
  );
});
afterAll(async () => {
  await db.close();
});

test("the superseded tables empty: they are dropped, and nothing else is", async () => {
  const before = await present();
  assert.ok(DROPPED.every((name) => before.includes(name)));
  await apply();
  assert.deepEqual(
    await present(),
    before.filter((name) => !DROPPED.includes(name)),
  );
  assert.deepEqual(await present(), ["proxies"]);
  assert.equal(await proxies(), 1);
});

const ROWS: Record<string, string> = {
  evm_associations: `INSERT INTO app.evm_associations (h160, ss58, netuid, uid, associated_at, captured_at)
    VALUES ('0x${"cd".repeat(20)}', '${OWNER}', 64, 7, 1, 1763000000000)`,
  limit_order_events: `INSERT INTO app.limit_order_events (block_number, event_index, kind, occurred_at)
    VALUES (8605498, 2, 'LimitOrdersPalletStatusChanged', 1763000000000)`,
  limit_orders: `INSERT INTO app.limit_orders (order_id, owner, netuid, kind, captured_at)
    VALUES ('0x${"ab".repeat(32)}', '${OWNER}', 64, 'Buy', 1763000000000)`,
  multisigs: `INSERT INTO app.multisigs (multisig, threshold, signatories, captured_at)
    VALUES ('${OWNER}', 1, '["${OWNER}"]'::jsonb, 1763000000000)`,
};

for (const name of DROPPED)
  test(`a row in app.${name} refuses the file, and nothing is dropped`, async () => {
    await db.exec(ROWS[name]!);
    const before = await present();
    await assert.rejects(
      apply(),
      new RegExp(`app\\.${name} holds rows: only empty tables are dropped`),
    );
    assert.deepEqual(await present(), before);
  });

test("applying it again changes nothing", async () => {
  await apply();
  const after = await present();
  await apply();
  assert.deepEqual(await present(), after);
  assert.equal(await proxies(), 1);
});

test("a dependent view refuses the whole file, and nothing is dropped", async () => {
  await db.exec(
    "CREATE VIEW app.multisigs_probe AS SELECT multisig FROM app.multisigs",
  );
  const before = await present();
  await assert.rejects(apply(), /depend/);
  assert.deepEqual(await present(), before);
});

test("no native source declares a dropped table", () => {
  for (const name of DROPPED)
    assert.ok(
      !NATIVE_SOURCE_RELATIONS.app.includes(name),
      `app.${name} is dropped by 0107 but still declared`,
    );
});

test("no tracked source outside the migrations names a dropped table", () => {
  // The reach, as a floor: the schema-qualified name in any tracked file under
  // src, workers, scripts or schemas-src, comments included. An unqualified
  // read (a search_path of app) is not seen; the native source check above
  // is what refuses a store that would verify one at start.
  const pattern = `app\\.(${DROPPED.join("|")})\\b`;
  let found = "";
  try {
    found = execFileSync(
      "git",
      [
        "grep",
        "-nE",
        pattern,
        "--",
        "src",
        "workers",
        "scripts",
        "schemas-src",
      ],
      { encoding: "utf8" },
    );
  } catch (error) {
    // git grep exits 1 when nothing matches, which is the passing case.
    if ((error as { status?: number }).status !== 1) throw error;
  }
  assert.equal(found, "", `still named:\n${found}`);
});
