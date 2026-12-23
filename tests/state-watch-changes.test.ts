// The watchlist's reads (src/db/state-watch-changes.ts) on a real engine
// holding the tables' own columns.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import { createStateWatchChanges } from "../src/db/state-watch-changes.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { selectedWatchChangeStore } from "../src/watch-change-store.ts";

const key = (n: number) => n.toString(16).padStart(64, "0");
const hex = (n: number) => `decode('${key(n)}', 'hex')`;
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key(n), "hex")))!;

/** One table's own DDL, out of the migration that made it. */
function table(file: string, name: string) {
  const sql = readFileSync(
    new URL(`../migrations/postgres/${file}`, import.meta.url),
    "utf8",
  );
  const start = sql.indexOf(`CREATE TABLE ${name} (`);
  return sql.slice(start, sql.indexOf("\n);", start) + 3);
}

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 22, 12);
const iso = (ms: number) => new Date(ms).toISOString();
const range = {
  netuids: [5, 6],
  sinceMs: NOW - DAY,
  untilMs: NOW,
  minMoveTao: 100,
};

let db: PGlite;
/** Each schema resolves its own names, as its source's search path does. */
const reader = (schema: string) => ({
  query: <T>(text: string, values: unknown[] = []) =>
    // One transaction each: concurrent reads would swap each other's path.
    db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL search_path TO ${schema}`);
      const read = await tx.query<T>(toPositionalPlaceholders(text), values);
      return read.rows;
    }),
});
const store = () =>
  createStateWatchChanges(reader("state"), reader("market"), reader("chain"));

beforeAll(async () => {
  db = new PGlite();
  const state = "0070_state_subnets_and_stake.sql";
  await db.exec(
    [
      "CREATE SCHEMA state; CREATE SCHEMA market; CREATE SCHEMA chain;",
      table(state, "state.delegate_takes"),
      table(state, "state.neuron_registrations"),
      table("0145_state_history.sql", "state.history_floors"),
      "CREATE TABLE state.metagraph_current (netuid integer, validator_permit boolean[]);",
      "CREATE TABLE state.observations (family text, observed_at timestamptz);",
      table("0074_market.sql", "market.candles"),
      table("0074_market.sql", "market.coverage"),
      table("0080_market_pool_days.sql", "market.pool_days"),
      // The chain core's tables, the columns these reads name.
      `CREATE TABLE chain.coverage (network_id text, family text,
         complete_from bigint, complete_through bigint);
       CREATE TABLE chain.blocks (network_id text, block_number bigint,
         produced_at timestamptz);
       CREATE TABLE chain.event_kinds (kind smallint, pallet text, name text);
       CREATE TABLE chain.accounts (account bigint, public_key bytea);
       CREATE TABLE chain.account_events (network_id text, block_number bigint,
         event_index integer, extrinsic_index integer, kind smallint,
         netuid integer, coldkey bigint, amount_rao bigint, alpha_rao bigint);`,
    ].join("\n"),
  );
  await db.exec(`
    INSERT INTO chain.event_kinds VALUES (1, 'SubtensorModule', 'StakeAdded'),
      (2, 'SubtensorModule', 'StakeRemoved'), (3, 'SubtensorModule', 'StakeMoved');
    INSERT INTO chain.accounts VALUES (1, ${hex(10)});
    INSERT INTO chain.coverage VALUES ('finney', 'account_events', 100, 300);
    INSERT INTO chain.blocks VALUES ('finney', 100, '${iso(NOW - 2 * DAY)}'),
      ('finney', 200, '${iso(NOW - DAY)}'), ('finney', 250, '${iso(NOW - DAY / 2)}'),
      ('finney', 300, '${iso(NOW - 12_000)}'), ('testnet', 250, '${iso(NOW)}');
    INSERT INTO chain.account_events VALUES
      ('finney', 100, 1, 1, 1, 5, 1, 900000000000, 1),
      ('finney', 250, 1, 1, 1, 5, 1, 200000000000, 1000000000),
      ('finney', 250, 2, 1, 2, 5, NULL, 100000000000, NULL),
      ('finney', 250, 3, 1, 1, 5, 1, 99999999999, 1),
      ('finney', 250, 4, 1, 3, 5, 1, 900000000000, 1),
      ('finney', 250, 5, 1, 1, 7, 1, 900000000000, 1),
      ('testnet', 250, 6, 1, 1, 5, 1, 900000000000, 1);
    INSERT INTO state.observations VALUES ('takes', '${iso(NOW - 60_000)}');
    INSERT INTO state.delegate_takes VALUES
      (${hex(1)}, 1, 250, 11796), (${hex(1)}, 250, NULL, 5898),
      (${hex(2)}, 1, 260, 11796), (${hex(2)}, 260, NULL, 0),
      (${hex(3)}, 1, 255, 100), (${hex(3)}, 255, NULL, 200);
    INSERT INTO state.neuron_registrations
      (netuid, uid, valid_from, valid_to, hotkey, coldkey, registered_at_block) VALUES
      (5, 0, 1, NULL, ${hex(1)}, ${hex(9)}, 1), (6, 1, 1, NULL, ${hex(2)}, ${hex(9)}, 1),
      (5, 1, 1, NULL, ${hex(3)}, ${hex(9)}, 1);
    INSERT INTO state.metagraph_current VALUES (5, ARRAY[true, false]), (6, ARRAY[false, true]);
    INSERT INTO market.candles VALUES
      (5, '${iso(NOW - 3 * 3_600_000)}', 210, 220, 1, 1, 1, 1, 9000000000, 1, 4000000000, 1, 1, 1),
      (5, '${iso(NOW - 2 * 3_600_000)}', 221, 230, 1, 1, 1, 1, 0, 0, 7000000000, 1, 0, 1),
      (5, '${iso(NOW)}', 299, 300, 1, 1, 1, 1, 9000000000, 1, 0, 0, 1, 0);
    INSERT INTO market.coverage (family, complete_from, complete_through, from_time, until_time)
      VALUES ('candles', 1, 300, '${iso(NOW - 5 * DAY)}', '${iso(NOW)}');
    INSERT INTO market.pool_days (netuid, day, block_number, sampled, observed_at,
      tao_in, tao_in_emission, excess_tao) VALUES
      (5, '2026-12-20', 150, true, '${iso(NOW - 1.6 * DAY)}', 1000000000, 1, 1),
      (5, '2026-12-21', 199, true, '${iso(NOW - DAY - 60_000)}', 2000000000, 250000000, 250000000),
      (5, '2026-12-22', 300, true, '${iso(NOW - 60_000)}', 3000000000, NULL, 1),
      (6, '2026-12-22', 300, true, '${iso(NOW - 60_000)}', 4000000000, 0, 0);
  `);
});
afterAll(() => db.close());

test("movements are the range's large stakes on the named subnets", async () => {
  const read = await store().moves(range, 10);
  assert.deepEqual(
    read!.rows.map((row) => [row.event, row.kind, row.tao, row.coldkey]),
    [
      [2, "StakeRemoved", 100, null],
      [1, "StakeAdded", 200, ss58(10)],
    ],
  );
  assert.equal(read!.rows[1]!.ms, NOW - DAY / 2);
  assert.equal(read!.through, NOW - 12_000);
  assert.equal(read!.from, NOW - 2 * DAY);
  assert.equal((await store().moves(range, 1))!.rows.length, 1);
  // Nothing indexed since the start is an empty range, never the whole index.
  const ahead = await store().moves({ ...range, sinceMs: NOW - 1 }, 10);
  assert.deepEqual(ahead!.rows, []);
});

test("a take change is listed where its validator holds a permit", async () => {
  assert.equal((await store().takes(range, 1))!.rows.length, 1);
  const read = await store().takes(range, 10);
  assert.deepEqual(read, {
    through: NOW - 60_000,
    rows: [
      {
        netuid: 6,
        hotkey: ss58(2),
        block: 260,
        before: 11796 / 65535,
        after: 0,
        ms: null,
      },
      {
        netuid: 5,
        hotkey: ss58(1),
        block: 250,
        before: 11796 / 65535,
        after: 5898 / 65535,
        ms: NOW - DAY / 2,
      },
    ],
  });
});

test("a take change below where the takes are whole is not listed", async () => {
  await db.exec(
    "INSERT INTO state.history_floors (family, floor, complete_from) VALUES ('takes', 270, 255)",
  );
  try {
    assert.deepEqual(
      (await store().takes(range, 10))!.rows.map((row) => row.block),
      [260],
    );
  } finally {
    await db.exec("DELETE FROM state.history_floors");
  }
});

test("flow is bought less sold over whole hours", async () => {
  assert.deepEqual(await store().flows(range), {
    rows: [{ netuid: 5, net_tao: -2, from_block: 210, to_block: 230 }],
    from: NOW - 5 * DAY,
    through: NOW,
  });
});

test("pools are the stored day at each end, never one too old", async () => {
  assert.deepEqual(await store().pools(range), [
    {
      netuid: 5,
      side: "from",
      block: 199,
      ms: NOW - DAY - 60_000,
      liquidity_tao: 2,
      emission_tao: 0.5,
    },
    {
      netuid: 5,
      side: "to",
      block: 300,
      ms: NOW - 60_000,
      liquidity_tao: 3,
      emission_tao: null,
    },
    {
      netuid: 6,
      side: "to",
      block: 300,
      ms: NOW - 60_000,
      liquidity_tao: 4,
      emission_tao: 0,
    },
  ]);
  const older = await store().pools({ ...range, untilMs: NOW + 3 * DAY });
  assert.ok(older.every((row) => row.side === "from"));
});

test("without coverage or an observation each read declines", async () => {
  await db.exec("DELETE FROM market.coverage; DELETE FROM state.observations");
  assert.equal(await store().flows(range), null);
  assert.equal(await store().takes(range, 10), null);
  await db.exec("DELETE FROM chain.coverage");
  assert.equal(await store().moves(range, 10), null);
});

test("the seam answers null until a store is bound", () => {
  const bound = store();
  assert.equal(selectedWatchChangeStore({ WATCH_CHANGE_STORE: bound }), bound);
  for (const env of [null, 1, {}, { WATCH_CHANGE_STORE: {} }])
    assert.equal(selectedWatchChangeStore(env), null);
});
