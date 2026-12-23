// An account's stake, balance and prices at historical blocks
// (src/db/state-account-performance.ts) on a real engine holding the tables'
// own DDL.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import { selectedAccountPerformanceStore } from "../src/account-performance-store.ts";
import {
  createStateAccountPerformance,
  PERFORMANCE_POSITION_CAP,
  STAKE_FROM_TTL_MS,
} from "../src/db/state-account-performance.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const key = (n: number) => n.toString(16).padStart(64, "0");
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

const ME = 10;
const [V, W, MINE] = [1, 2, 3];
const at = (iso: string) => Date.parse(iso);
/** Two day closes and a newest block. */
const MARKS = [
  { block: 1000, ms: at("2026-12-03T23:59:48Z") },
  { block: 8200, ms: at("2026-12-04T23:59:48Z") },
  { block: 9000, ms: at("2026-12-05T02:39:48Z") },
];

let db: PGlite;
const calls: string[] = [];
const query = {
  async query<T>(text: string, values: unknown[] = []) {
    calls.push(text);
    return (await db.query(toPositionalPlaceholders(text), values)).rows as T[];
  },
};

beforeAll(async () => {
  db = new PGlite();
  const state = "0070_state_subnets_and_stake.sql";
  await db.exec(
    [
      "CREATE SCHEMA state; CREATE SCHEMA market;",
      table(state, "state.stake_shares"),
      table(state, "state.hotkey_alpha_epochs"),
      table(state, "state.balance_days"),
      table(state, "state.subnets"),
      table("0073_state_chain_census.sql", "state.hotkey_owners"),
      table("0074_market.sql", "market.pool_samples"),
      table("0074_market.sql", "market.tao_usd"),
      "SET search_path TO state, market;",
    ].join("\n"),
  );
  const hex = (n: number) => `decode('${key(n)}', 'hex')`;
  await db.exec(`
    INSERT INTO stake_shares (coldkey, hotkey, netuid, valid_from, valid_to, shares) VALUES
      (${hex(ME)}, ${hex(V)}, 5, 900, 5000, 100),
      (${hex(ME)}, ${hex(V)}, 5, 5000, NULL, 150),
      (${hex(ME)}, ${hex(W)}, 0, 900, 8000, 40),
      (${hex(ME)}, ${hex(MINE)}, 5, 8500, NULL, 7),
      (${hex(11)}, ${hex(V)}, 5, 900, NULL, 999),
      (${hex(12)}, ${hex(V)}, 7, 8500, NULL, 10);
    INSERT INTO hotkey_owners (hotkey, valid_from, valid_to, coldkey) VALUES
      (${hex(MINE)}, 1, NULL, ${hex(ME)}), (${hex(V)}, 1, 50, ${hex(ME)});
    INSERT INTO hotkey_alpha_epochs
      (netuid, block_number, block_time, epoch_block, hotkeys, total_alpha, total_shares) VALUES
      (5, 990, now(), 980, ARRAY[${hex(V)}], ARRAY[2000], ARRAY[1000]),
      (5, 8100, now(), 8090, ARRAY[${hex(V)}, ${hex(MINE)}], ARRAY[3000, 9], ARRAY[1000, 0]),
      (7, 8100, now(), 8090, ARRAY[${hex(V)}], ARRAY[900], ARRAY[1]),
      (0, 990, now(), 980, ARRAY[${hex(W)}], ARRAY[40], ARRAY[40]);
    INSERT INTO balance_days (account, day, free, reserved, frozen, block_number) VALUES
      (${hex(ME)}, '2026-12-01', 5, 1, 0, 10), (${hex(ME)}, '2026-12-04', 9, 0, 0, 7000);
    INSERT INTO pool_samples (netuid, block_number, observed_at, tao_in, alpha_in, price, fee_rate) VALUES
      (5, 995, '2026-12-03T23:50:00Z', 1000000000, 4000000000, 250000000, 33),
      (5, 8000, '2026-12-04T20:00:00Z', 1000000000, 4000000000, 260000000, 33),
      (5, 8990, '2026-12-05T02:30:00Z', 2000000000, 4000000000, 500000000, 33);
    INSERT INTO tao_usd (eth_block, observed_at, usd_per_tao, price_basis, eth_usd, pool_count, pools) VALUES
      (1, '2026-12-03T23:30:00Z', 200, 'wrapped_onchain_median', 1, 1, '[]'),
      (2, '2026-12-04T23:55:00Z', NULL, 'insufficient_pools', NULL, 0, '[]'),
      (3, '2026-12-05T02:35:00Z', 210, 'wrapped_onchain_median', 1, 1, '[]');
  `);
  await db.query(
    `INSERT INTO subnets (netuid, valid_from, valid_to, registered_at_block, owner_hotkey, owner_coldkey)
     VALUES (5, 900, 950, 100, ${hex(V)}, ${hex(1)}), (5, 950, NULL, 100, ${hex(V)}, ${hex(2)}),
       (6, 900, 990, 50, ${hex(V)}, ${hex(1)}), (7, 900, 8300, 900, ${hex(V)}, ${hex(1)}),
       (7, 8500, NULL, 8500, ${hex(V)}, ${hex(1)})`,
  );
});
afterAll(() => db.close());

test("each mark reads the shares, the rate, the balance and the prices of its own block", async () => {
  const read = await createStateAccountPerformance(query, query).read(
    ss58(ME),
    MARKS,
    [6],
  );
  assert.equal(read.stake_from, 900);
  assert.equal(read.overflow, false);
  assert.deepEqual(read.positions, [
    { hotkey: ss58(V), netuid: 5, owned: false },
    { hotkey: ss58(W), netuid: 0, owned: false },
    { hotkey: ss58(MINE), netuid: 5, owned: true },
  ]);
  assert.deepEqual(read.owned_hotkeys, [ss58(MINE)]);
  const by = <T extends { position?: number; mark: number }>(rows: T[]) =>
    [...rows].sort(
      (a, b) => (a.position ?? 0) - (b.position ?? 0) || a.mark - b.mark,
    );
  assert.deepEqual(by(read.holdings), [
    { position: 0, mark: 0, shares: 100, seen: 900 },
    { position: 0, mark: 1, shares: 150, seen: 5000 },
    { position: 0, mark: 2, shares: 150, seen: 5000 },
    { position: 1, mark: 0, shares: 40, seen: 900 },
    // Closed: nothing held, as observed where the row ended.
    { position: 1, mark: 1, shares: 0, seen: 8000 },
    { position: 1, mark: 2, shares: 0, seen: 8000 },
    { position: 2, mark: 2, shares: 7, seen: 8500 },
  ]);
  // A pool more than a day behind the mark is not its rate; an empty one has
  // none.
  assert.deepEqual(by(read.rates), [
    { position: 0, mark: 0, block: 990, rate: 2 },
    { position: 0, mark: 1, block: 8100, rate: 3 },
    { position: 0, mark: 2, block: 8100, rate: 3 },
    { position: 1, mark: 0, block: 990, rate: 1 },
  ]);
  assert.deepEqual(by(read.balances), [
    { mark: 0, rao: 6, seen: 10 },
    { mark: 1, rao: 9, seen: 7000 },
    { mark: 2, rao: 9, seen: 7000 },
  ]);
  // The second mark's price is four hours old, and its USD index had no
  // quorum: neither is stretched to fit.
  assert.deepEqual(by(read.prices), [
    { netuid: 5, mark: 0, price: 0.25 },
    { netuid: 5, mark: 2, price: 0.5 },
  ]);
  assert.deepEqual(by(read.usd), [
    { mark: 0, usd: 200 },
    { mark: 2, usd: 210 },
  ]);
  assert.deepEqual(read.tenures, [
    { netuid: 5, from: 100, to: null },
    { netuid: 6, from: 50, to: 990 },
  ]);
  assert.deepEqual(read.pools, [
    {
      netuid: 5,
      tao_in: 2,
      alpha_in: 4,
      fee: 33 / 65535,
      observed_ms: at("2026-12-05T02:30:00Z"),
    },
  ]);
});

test("a subnet registered again has no rate until its own first epoch", async () => {
  const read = () =>
    createStateAccountPerformance(query, query).read(ss58(12), MARKS, []);
  assert.deepEqual((await read()).rates, [
    { position: 0, mark: 1, block: 8100, rate: 900 },
  ]);
  await db.exec(`INSERT INTO hotkey_alpha_epochs
    (netuid, block_number, block_time, epoch_block, hotkeys, total_alpha, total_shares)
    VALUES (7, 8900, now(), 8890, ARRAY[decode('${key(V)}', 'hex')], ARRAY[20], ARRAY[10])`);
  assert.deepEqual(
    (await read()).rates.find((row) => row.mark === 2),
    { position: 0, mark: 2, block: 8900, rate: 2 },
  );
});

test("the first held block is read once an hour, and again after a failure", async () => {
  let now = 0;
  let fail = true;
  const seen = () =>
    calls.filter((text) => text.includes("min(valid_from)")).length;
  const store = createStateAccountPerformance(
    {
      async query<T>(text: string, values?: unknown[]) {
        if (fail && text.includes("min(valid_from)")) throw new Error("busy");
        return query.query<T>(text, values);
      },
    },
    query,
    { now: () => now },
  );
  await assert.rejects(store.read(ss58(ME), MARKS, []), /busy/);
  fail = false;
  const before = seen();
  await store.read(ss58(ME), MARKS, []);
  await store.read(ss58(ME), MARKS, []);
  assert.equal(seen(), before + 1);
  now = STAKE_FROM_TTL_MS;
  await store.read(ss58(ME), MARKS, []);
  assert.equal(seen(), before + 2);
});

test("too many positions stop the read before the marks", async () => {
  const texts: string[] = [];
  const store = createStateAccountPerformance(
    {
      async query<T>(text: string) {
        texts.push(text);
        return (
          text.includes("WITH RECURSIVE")
            ? Array.from({ length: PERFORMANCE_POSITION_CAP + 1 }, () => ({
                hotkey: key(1),
                netuid: 1,
                owned: false,
              }))
            : text.includes("min(valid_from)")
              ? [{ block: 1 }]
              : []
        ) as T[];
      },
    },
    query,
  );
  assert.equal((await store.read(ss58(ME), MARKS, [])).overflow, true);
  assert.equal(texts.length, 3);
  await assert.rejects(store.read("nope", MARKS, []), TypeError);
});

test("the seam answers null until a store is bound", () => {
  const store = createStateAccountPerformance(query, query);
  assert.equal(
    selectedAccountPerformanceStore({ ACCOUNT_PERFORMANCE_STORE: store }),
    store,
  );
  for (const env of [null, 1, {}, { ACCOUNT_PERFORMANCE_STORE: {} }])
    assert.equal(selectedAccountPerformanceStore(env), null);
});
