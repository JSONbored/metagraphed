// The hour window of alpha_price_change_1h, read from market.pool_samples on a
// real PostgreSQL (PGlite): the statement as the live refresh sends it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, test } from "vitest";
import {
  ALPHA_PRICE_HOUR_SQL,
  computeAlphaPriceChanges,
  indexAlphaPriceHourByNetuid,
  withAlphaPriceChanges,
} from "../src/alpha-price-change.ts";

const migration = (file: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${file}`, import.meta.url),
    "utf8",
  );

// Block 9,600,000 is 00:00Z; one block every 12 s, a sample every 75 blocks
// (fifteen minutes).
const HEAD = 9_600_000;
const HEAD_MS = Date.UTC(2026, 11, 5);
const at = (block: number) =>
  new Date(HEAD_MS - (HEAD - block) * 12_000).toISOString();

let db: PGlite;

async function sample(netuid: number, block: number, price: number | null) {
  await db.query(
    "INSERT INTO market.pool_samples (netuid, block_number, observed_at, moving_price) VALUES ($1, $2, $3, $4)",
    [netuid, block, at(block), price],
  );
}

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0074_market.sql",
  ])
    await db.exec(migration(file));
  // Subnet 1: every fifteen minutes for three hours, rising 0.001 a sample.
  for (let k = 0; k <= 12; k += 1)
    await sample(1, HEAD - 900 + k * 75, 0.1 + k * 0.001);
  // Subnet 2: sampled now and two and a half hours ago only; the hour
  // window has no sample, so it answers nothing rather than a longer window.
  await sample(2, HEAD, 0.5);
  await sample(2, HEAD - 750, 0.4);
  // Subnet 3: its newest sample's moving price did not read whole.
  await sample(3, HEAD, null);
  await sample(3, HEAD - 300, 0.2);
  // Subnet 4: samples that stopped four hours ago are no hour at all.
  await sample(4, HEAD - 1200, 0.3);
  await sample(4, HEAD - 1500, 0.3);
}, 60_000);

afterAll(async () => {
  await db.close();
});

describe("ALPHA_PRICE_HOUR_SQL", () => {
  test("each subnet's newest moving price against its newest one at least an hour before", async () => {
    const rows = (await db.query(ALPHA_PRICE_HOUR_SQL)).rows as Record<
      string,
      unknown
    >[];
    const byNetuid = indexAlphaPriceHourByNetuid(rows);
    // Subnet 1: newest is sample 12 (0.112); an hour (300 blocks) back is
    // sample 8 (0.108).
    const one = byNetuid.get(1);
    assert.ok(one);
    assert.ok(Math.abs(one.latest - 0.112) < 1e-12);
    assert.ok(Math.abs(one.prior - 0.108) < 1e-12);
    assert.equal(computeAlphaPriceChanges([], one).alpha_price_change_1h, 3.7);
    // Subnet 3's newest whole price is an hour ago, and nothing is an hour
    // before that.
    assert.equal(byNetuid.has(2), false);
    assert.equal(byNetuid.has(3), false);
    assert.equal(byNetuid.has(4), false);
    assert.deepEqual(
      rows.map((row) => Number(row.netuid)),
      [1, 2, 3],
    );
  });

  test("an hour exactly 300 blocks back counts; one block short does not", async () => {
    await sample(5, HEAD, 1);
    await sample(5, HEAD - 299, 2);
    let rows = (await db.query(ALPHA_PRICE_HOUR_SQL)).rows as Record<
      string,
      unknown
    >[];
    assert.equal(indexAlphaPriceHourByNetuid(rows).has(5), false);
    await sample(5, HEAD - 300, 0.8);
    rows = (await db.query(ALPHA_PRICE_HOUR_SQL)).rows as Record<
      string,
      unknown
    >[];
    assert.deepEqual(indexAlphaPriceHourByNetuid(rows).get(5), {
      latest: 1,
      prior: 0.8,
    });
  });
});

describe("the hour field", () => {
  test("is the pct change of the hour window, null without one or from a zero price", () => {
    assert.equal(
      computeAlphaPriceChanges([], { latest: 0.0909, prior: 0.09 })
        .alpha_price_change_1h,
      1,
    );
    assert.equal(
      computeAlphaPriceChanges([], { latest: 1, prior: 0 })
        .alpha_price_change_1h,
      null,
    );
    assert.equal(computeAlphaPriceChanges([]).alpha_price_change_1h, null);
    assert.equal(
      withAlphaPriceChanges({ netuid: 7 }, [], { latest: 0.5, prior: 1 })
        .alpha_price_change_1h,
      -50,
    );
  });

  test("the index drops a row missing either price or a valid netuid", () => {
    const map = indexAlphaPriceHourByNetuid([
      { netuid: 1, latest_price: 0.2, prior_price: 0.1 },
      { netuid: 2, latest_price: 0.2, prior_price: null },
      { netuid: 3, latest_price: "", prior_price: 0.1 },
      { netuid: -1, latest_price: 0.2, prior_price: 0.1 },
      { netuid: "x", latest_price: 0.2, prior_price: 0.1 },
    ]);
    assert.deepEqual([...map.keys()], [1]);
    assert.equal(indexAlphaPriceHourByNetuid(null).size, 0);
  });
});
