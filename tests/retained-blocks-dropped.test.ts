import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";

// Migration 0130 drops the retained block copy (0001-0003) with its rows and
// its schema, but only where the chain core's blocks coverage already holds
// every height the copy's view served. Anything it cannot vouch for aborts
// the whole file with nothing dropped.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const drop = sql("0130_retained_blocks_dropped.sql");

let db: PGlite;
const schemaExists = async () =>
  (
    await db.query<{ held: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'retained') AS held",
    )
  ).rows[0]!.held;
const sourceMeta = async () =>
  (
    await db.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'source_meta' ORDER BY 1",
    )
  ).rows.map((row) => row.name);
const blockRows = async () =>
  (
    await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM retained.history_blocks",
    )
  ).rows[0]!.count;
const cover = (network: string, from: number, through = 1_000_000) =>
  db.query(
    "INSERT INTO chain.coverage (network_id, family, complete_from, complete_through) VALUES ($1, 'blocks', $2, $3)",
    [network, from, through],
  );
const apply = () =>
  db.transaction(async (tx) => {
    await tx.exec(drop);
  });

beforeAll(() => {
  db = new PGlite();
});
beforeEach(async () => {
  await db.exec(
    `DROP VIEW IF EXISTS public.retained_probe;
     DROP SCHEMA IF EXISTS retained CASCADE;
     DROP SCHEMA IF EXISTS chain CASCADE;
     DROP SCHEMA IF EXISTS source_meta CASCADE;`,
  );
  await db.exec(sql("0000_source_metadata.sql"));
  await db.exec(sql("0001_retained_blocks.sql"));
  await db.exec(sql("0003_retained_feed_order.sql"));
  // The chain core's coverage record (0057), as the guard reads it.
  await db.exec(
    `CREATE SCHEMA chain;
     CREATE TABLE chain.coverage (
       network_id text NOT NULL,
       family text NOT NULL,
       complete_from bigint NOT NULL,
       complete_through bigint NOT NULL,
       PRIMARY KEY (network_id, family)
     );`,
  );
  // One active finney source serving heights 100 and 101, and an inactive
  // one the view never served.
  await db.exec(
    `INSERT INTO retained.history_block_sources
       (id, identity, network, source, expected_rows, received_rows, active)
       VALUES (1, 'served', 0, 's', 2, 2, 1), (2, 'stale', 0, 's', 1, 1, 0);
     INSERT INTO retained.history_blocks (network, source_id, ordinal, block_number)
       VALUES (0, 1, 0, 100), (0, 1, 1, 101), (0, 2, 0, 5);`,
  );
});
afterAll(async () => {
  await db.close();
});

test("held by the chain core's coverage, the copy and its schema are dropped with their rows", async () => {
  await cover("finney", 100);
  assert.equal(await blockRows(), 3);
  await apply();
  assert.equal(await schemaExists(), false);
  // The copy's import bookkeeping goes with it; the state ledger stays.
  assert.deepEqual(await sourceMeta(), [
    "state_d1_migrations",
    "state_sqlite_sequence",
  ]);
});

test("applying it again changes nothing", async () => {
  await cover("finney", 0);
  await apply();
  await apply();
  assert.equal(await schemaExists(), false);
});

test("a served height below the coverage floor aborts, and nothing is dropped", async () => {
  await cover("finney", 101);
  await assert.rejects(apply(), /network 0 reach block 100, below/);
  assert.equal(await schemaExists(), true);
  assert.equal(await blockRows(), 3);
  assert.equal((await sourceMeta()).length, 4);
});

test("a served height above the coverage ceiling aborts, and nothing is dropped", async () => {
  // The coverage record keeps one contiguous run: a low start with a top
  // below the copy's highest height must not pass.
  await cover("finney", 0, 100);
  await assert.rejects(apply(), /network 0 reach block 101, above/);
  assert.equal(await schemaExists(), true);
  assert.equal(await blockRows(), 3);
});

test("a network with no blocks coverage aborts", async () => {
  await assert.rejects(apply(), /network 0 span blocks 100 to 101, but/);
  await cover("finney", 0);
  await db.exec(
    `INSERT INTO retained.history_block_sources
       (id, identity, network, source, expected_rows, received_rows, active)
       VALUES (3, 'testnet', 1, 's', 1, 1, 1);
     INSERT INTO retained.history_blocks (network, source_id, ordinal, block_number)
       VALUES (1, 3, 0, 7);`,
  );
  await assert.rejects(apply(), /network 1 span blocks 7 to 7, but/);
  assert.equal(await blockRows(), 4);
});

test("a served row with no height aborts", async () => {
  await cover("finney", 0);
  await db.exec(
    `INSERT INTO retained.history_blocks (network, source_id, ordinal, block_number)
       VALUES (0, 1, 2, NULL);`,
  );
  await assert.rejects(apply(), /no block height/);
  assert.equal(await blockRows(), 4);
});

test("a dependent object outside the copy refuses the whole file", async () => {
  await cover("finney", 0);
  await db.exec(
    "CREATE VIEW public.retained_probe AS SELECT block_number FROM retained.history_blocks",
  );
  await assert.rejects(apply(), /depend/);
  assert.equal(await blockRows(), 3);
  await db.exec("DROP VIEW public.retained_probe");
  await db.exec("CREATE TABLE retained.unknown (id bigint)");
  await assert.rejects(apply(), /depend/);
  assert.equal(await schemaExists(), true);
  assert.equal(await blockRows(), 3);
});

test("no native source names the retained schema", () => {
  for (const name of ["retained", "retained_views"])
    assert.ok(
      !Object.hasOwn(NATIVE_SOURCE_RELATIONS, name),
      `${name} is dropped by 0130 but still declared`,
    );
});
