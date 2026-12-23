// The alerts' reads of the account events (src/db/state-alert-events.ts) on a
// real engine holding the tables' own columns.
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import type { AlertEventFilter } from "../src/alert-event-store.ts";
import {
  alertEventCondition,
  alertEventSql,
  createStateAlertEvents,
} from "../src/db/state-alert-events.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

const NOW = Date.UTC(2026, 11, 23, 12);
const iso = (ms: number) => new Date(ms).toISOString();
const filter = (changes: Partial<AlertEventFilter>): AlertEventFilter => ({
  kind: null,
  netuid: null,
  account: null,
  minAmountTao: null,
  ...changes,
});

let db: PGlite;
const store = createStateAlertEvents({
  query: <T>(text: string, values: unknown[] = []) =>
    db.transaction(async (tx) => {
      await tx.exec("SET LOCAL search_path TO chain");
      return (await tx.query<T>(toPositionalPlaceholders(text), values)).rows;
    }),
});

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`CREATE SCHEMA chain;
    CREATE TABLE chain.blocks (network_id text, block_number bigint,
      event_count integer, produced_at timestamptz);
    CREATE TABLE chain.events (network_id text, block_number bigint, event_index integer);
    CREATE TABLE chain.event_kinds (kind smallint, pallet text, name text);
    CREATE TABLE chain.accounts (account bigint, ss58 text);
    CREATE TABLE chain.account_events (network_id text, block_number bigint,
      event_index integer, extrinsic_index integer, kind smallint,
      coldkey bigint, hotkey bigint, netuid integer, uid integer,
      amount_rao bigint, alpha_rao bigint);
    INSERT INTO chain.event_kinds VALUES (1, 'SubtensorModule', 'StakeAdded'),
      (2, 'Balances', 'Transfer'), (3, 'Assets', 'Transfer');
    INSERT INTO chain.accounts VALUES (1, 'COLD'), (2, 'HOT'), (3, 'OTHER');
    INSERT INTO chain.blocks VALUES
      ('finney', 100, 1, '${iso(NOW - 600_001)}'), ('finney', 101, 3, '${iso(NOW - 24_000)}'),
      ('finney', 102, 0, '${iso(NOW - 12_000)}'), ('finney', 103, 2, '${iso(NOW)}'),
      ('finney', 105, 1, '${iso(NOW)}'), ('testnet', 104, 1, '${iso(NOW)}');
    INSERT INTO chain.events VALUES ('finney', 100, 0),
      ('finney', 101, 0), ('finney', 101, 1), ('finney', 101, 2),
      ('finney', 103, 0), ('testnet', 103, 1), ('testnet', 104, 0), ('finney', 105, 0);
    INSERT INTO chain.account_events VALUES
      ('finney', 101, 1, 4, 1, 1, 2, 7, NULL, 5000000000, 9000000000),
      ('finney', 101, 2, NULL, 2, 1, NULL, NULL, NULL, 500000000, NULL),
      ('finney', 101, 3, 5, 3, 3, 1, NULL, NULL, NULL, NULL),
      ('finney', 102, 1, 6, 1, 3, 2, 8, NULL, 1, 1),
      ('finney', 103, 1, 7, 1, 1, 2, 7, NULL, 1, 1),
      ('testnet', 101, 1, 4, 1, 1, 2, 7, NULL, 5000000000, 1);`);
});
afterAll(() => db.close());

const read = async (
  filters: AlertEventFilter[],
  range: { from: number; to: number; after?: number } = { from: 101, to: 102 },
  limit = 100,
) =>
  (await store.events(range, filters, limit)).map(
    (row) => `${row.block}-${row.event}`,
  );

test("reach: the newest block, and the oldest one young enough", async () => {
  assert.deepEqual(await store.reach(NOW - 600_000), { head: 105, fresh: 101 });
  assert.equal((await store.reach(NOW + 1))!.fresh, null);
});

test("wholeRun: the first blocks in a row that hold every event they declare", async () => {
  // 103 declares two events and one is stored; 104 is another network's.
  const run = (from: number, to: number, ms: number) => ({ from, to, ms });
  assert.deepEqual(
    await store.wholeRun(100, 105),
    run(100, 102, NOW - 600_001),
  );
  assert.deepEqual(await store.wholeRun(101, 101), run(101, 101, NOW - 24_000));
  assert.deepEqual(await store.wholeRun(103, 105), run(105, 105, NOW));
  assert.equal(await store.wholeRun(103, 104), null);
});

test("reach: null before anything is indexed", async () => {
  const empty = createStateAlertEvents({ query: async () => [] });
  assert.equal(await empty.reach(NOW), null);
});

test("events: a row as an alert reads it", async () => {
  const [row] = await store.events(
    { from: 101, to: 101 },
    [filter({ netuid: 7 })],
    10,
  );
  assert.deepEqual(row, {
    block: 101,
    event: 1,
    extrinsic: 4,
    ms: NOW - 24_000,
    pallet: "SubtensorModule",
    kind: "StakeAdded",
    hotkey: "HOT",
    coldkey: "COLD",
    netuid: 7,
    tao: 5,
    alpha: 9,
  });
});

test("events: each filter alone, and several together", async () => {
  assert.deepEqual(await read([filter({ account: "COLD" })]), [
    "101-1",
    "101-2",
    "101-3",
  ]);
  // One name in two pallets is both.
  assert.deepEqual(await read([filter({ kind: "Transfer" })]), [
    "101-2",
    "101-3",
  ]);
  assert.deepEqual(await read([filter({ netuid: 8 })]), ["102-1"]);
  assert.deepEqual(await read([filter({ minAmountTao: 0.5 })]), [
    "101-1",
    "101-2",
  ]);
  assert.deepEqual(
    await read([filter({ kind: "Transfer", account: "OTHER" })]),
    ["101-3"],
  );
  assert.deepEqual(
    await read([filter({ netuid: 8 }), filter({ kind: "Transfer" })]),
    ["101-2", "101-3", "102-1"],
  );
});

test("events: what nothing on chain can match reads nothing", async () => {
  assert.deepEqual(await read([]), []);
  assert.deepEqual(await read([filter({ account: "5Unknown" })]), []);
  assert.deepEqual(await read([filter({ kind: "x' OR true --" })]), []);
  assert.deepEqual(await read([filter({})]), []);
});

test("events: oldest first, bounded, and continued inside a block", async () => {
  const all = [filter({ minAmountTao: 0 }), filter({ account: "COLD" })];
  assert.deepEqual(await read(all, undefined, 2), ["101-1", "101-2"]);
  assert.deepEqual(await read(all, { from: 101, to: 101, after: 1 }), [
    "101-2",
    "101-3",
  ]);
});

const kinds = new Map([["StakeAdded", ["1"]]]);
const accounts = new Map([
  ["COLD", "1"],
  ["HOT", "2"],
]);

test("condition: alerts on one kind and subnet share a term as wide as the widest", () => {
  const on = (changes: Partial<AlertEventFilter>) =>
    filter({ kind: "StakeAdded", netuid: 7, ...changes });
  const of = (...filters: AlertEventFilter[]) =>
    alertEventCondition(filters, kinds, accounts);
  assert.equal(
    of(on({ account: "COLD" }), on({ account: "HOT" })),
    "(kind IN (1) AND netuid = 7 AND (hotkey IN (1, 2) OR coldkey IN (1, 2)))",
  );
  for (const order of [
    [on({ account: "COLD" }), on({})],
    [on({}), on({ account: "COLD" })],
  ])
    assert.equal(of(...order), "(kind IN (1) AND netuid = 7)");
  assert.equal(
    of(on({ minAmountTao: 2 }), on({ minAmountTao: 1.5 })),
    "(kind IN (1) AND netuid = 7 AND amount_rao >= 1500000000)",
  );
  assert.equal(
    of(on({ minAmountTao: 2 }), on({})),
    "(kind IN (1) AND netuid = 7)",
  );
  // With no kind or subnet to bound them, each way of bounding is a term.
  assert.equal(
    of(
      filter({ account: "COLD" }),
      filter({ minAmountTao: 2 }),
      filter({ account: "HOT" }),
      filter({ minAmountTao: 1 }),
      filter({ account: "HOT", minAmountTao: 3 }),
    ),
    "((hotkey IN (1, 2) OR coldkey IN (1, 2))) OR (amount_rao >= 1000000000) OR " +
      "((hotkey IN (2) OR coldkey IN (2)) AND amount_rao >= 3000000000)",
  );
  assert.equal(
    of(filter({ minAmountTao: 1e300 })),
    "(amount_rao >= 9000000000000000000)",
  );
  assert.equal(of(filter({ kind: "Gone" })), null);
});

test("the statement holds constants only, and refuses anything else", () => {
  const sql = alertEventSql({ from: 5, to: 6 }, "(netuid = 7)", 10);
  assert.equal(sql.includes("?"), false);
  assert.equal(sql.split("block_number BETWEEN 5 AND 6").length, 3);
  for (const bad of [-1, 1.5, Number.NaN])
    assert.throws(
      () => alertEventSql({ from: bad, to: 6 }, "true", 1),
      /not an integer/,
    );
  assert.throws(
    () =>
      alertEventCondition(
        [filter({ account: "COLD" })],
        kinds,
        new Map([["COLD", "1); DROP"]]),
      ),
    /not an integer/,
  );
});
