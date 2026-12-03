// Stake capital from the state tables (src/db/state-stake-capital.ts) on a
// real engine holding the state migrations and market.pool_days, and the
// builders that serve it (MET-7467): an account's own share of a pool, never
// the pool; a validator's total as the sum of its pools; and a pool's yield as
// its own value-per-share growth over the window.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, test } from "vitest";
import { buildAccountPortfolio } from "../src/account-portfolio.ts";
import { createStateStakeCapital } from "../src/db/state-stake-capital.ts";
import { validatorCapital } from "../src/metagraph-neurons.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import {
  annualizedYield,
  totalTao,
  YIELD_WINDOW_DAYS,
} from "../src/stake-capital-store.ts";

const key = (n: number) => n.toString(16).padStart(64, "0");
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key(n), "hex")))!;
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const V = 1; // the validator's hotkey
const W = 2; // another validator's hotkey
const C = 10; // a nominator coldkey
const D = 11; // a nominator who left
const NEWEST = "2026-11-20T00:00:00Z";
const WEEK_EARLIER = "2026-11-13T00:00:00Z";
const PRICED = "2026-11-19T23:00:00Z";
const RAO = 1_000_000_000;
/** 1% value-per-share growth over exactly the window, compounded to a year. */
const ONE_PERCENT_A_WEEK = Math.pow(1.01, 365 / 7) - 1;

describe("stake capital from the state tables", () => {
  let db: PGlite;
  const store = () => {
    const query = {
      query: async <T>(text: string, values: unknown[] = []) =>
        (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
    };
    return createStateStakeCapital(query, query);
  };
  const epoch = (
    netuid: number,
    block: number,
    at: string,
    pools: [number, number, number][],
  ) =>
    db.query(
      "INSERT INTO hotkey_alpha_epochs (netuid, block_number, block_time, epoch_block, " +
        "hotkeys, total_alpha, total_shares) VALUES ($1, $2, $3, $2, " +
        "ARRAY(SELECT decode(h, 'hex') FROM unnest($4::text[]) WITH ORDINALITY u(h, i) ORDER BY i), $5::bigint[], $6::numeric[])",
      [
        netuid,
        block,
        at,
        pools.map(([hotkey]) => key(hotkey)),
        pools.map(([, alpha]) => String(alpha)),
        pools.map(([, , shares]) => String(shares)),
      ],
    );
  const share = (
    coldkey: number,
    hotkey: number,
    netuid: number,
    shares: number,
    validTo: number | null = null,
  ) =>
    db.query(
      "INSERT INTO stake_shares (coldkey, hotkey, netuid, valid_from, valid_to, shares) " +
        "VALUES (decode($1, 'hex'), decode($2, 'hex'), $3, 1, $4, $5)",
      [key(coldkey), key(hotkey), netuid, validTo, shares],
    );

  beforeEach(async () => {
    db = new PGlite();
    // 0060 creates the state schema; market.pool_days is 0080's own DDL,
    // whose copy from the app tables this test does not need.
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0070_state_subnets_and_stake.sql",
    ])
      await db.exec(migration(name));
    const poolDays = migration("0080_market_pool_days.sql").match(
      /CREATE TABLE market\.pool_days \([\s\S]*?\n\);/,
    )![0];
    await db.exec(`CREATE SCHEMA market; ${poolDays}
      SET search_path TO state, market;
      INSERT INTO observations (family, block_number, observed_at) VALUES
        ('stake_shares', 100, now()), ('hotkey_alpha', 100, now());`);
    // Subnet 5: V's pool is 350 shares; its alpha went 700 -> 707 over the
    // week, 1% per share. W holds 100 alpha. Root: V holds 1,000 TAO.
    await epoch(5, 50, WEEK_EARLIER, [
      [V, 700 * RAO, 350],
      [W, 100 * RAO, 100],
    ]);
    await epoch(5, 100, NEWEST, [
      [V, 707 * RAO, 350],
      [W, 100 * RAO, 100],
    ]);
    await epoch(0, 100, NEWEST, [[V, 1000 * RAO, 1000]]);
    await db.query(
      "INSERT INTO pool_days (netuid, day, sampled, observed_at, alpha_price) VALUES " +
        "(5, '2026-11-18', false, '2026-11-18T23:00:00Z', 0.9), (5, '2026-11-19', false, $1, 0.5)",
      [PRICED],
    );
    await share(C, V, 5, 100);
    await share(C, V, 0, 50);
    await share(D, V, 5, 40, 90);
  });
  afterEach(() => db.close());

  test("a coldkey holding 100 of a pool's 350 shares gets its share, not the pool's total", async () => {
    const read = await store().accountHoldings(ss58(C));
    assert.ok(read);
    const sub5 = read.rows.find((row) => row.netuid === 5)!;
    // 100 / 350 of 707 alpha, at the newest price (0.5, not the older 0.9).
    assert.equal(sub5.hotkey, ss58(V));
    assert.ok(Math.abs(sub5.alpha - 202) < 1e-9);
    assert.ok(Math.abs(sub5.tao! - 101) < 1e-9);
    assert.equal(sub5.priced_at, Date.parse(PRICED));
    const root = read.rows.find((row) => row.netuid === 0)!;
    assert.equal(root.alpha, 50);
    assert.equal(root.tao, 50);
    assert.equal(root.priced_at, null);
    // A closed share row is not a holding.
    assert.deepEqual((await store().accountHoldings(ss58(D)))?.rows, []);
    const card = buildAccountPortfolio(
      [{ netuid: 5, uid: 3, validator_permit: 1, emission_tao: 0 }],
      ss58(C),
      {
        priceByNetuid: new Map(),
        capital: {
          holdings: read,
          pools: (await store().hotkeyPools([ss58(C)]))!,
        },
      },
    );
    assert.equal(card.total_stake_tao, 151);
    assert.equal(card.capital_source, "stake_pools");
    assert.equal(card.stake_priced_at, new Date(PRICED).toISOString());
    // C is not a hotkey with a pool of its own: its membership holds 0 of it.
    assert.equal(card.positions[0]!.stake_alpha, 0);
  });

  test("many coldkeys' holdings in one read match each one's own", async () => {
    const one = (await store().accountHoldings(ss58(C)))!;
    const many = (await store().accountsHoldings([ss58(C), ss58(D), ss58(C)]))!;
    assert.deepEqual([...many.byColdkey.keys()], [ss58(C)]);
    const byNetuid = (rows: readonly { netuid: number }[]) =>
      [...rows].sort((a, b) => a.netuid - b.netuid);
    assert.deepEqual(
      byNetuid(many.byColdkey.get(ss58(C))!),
      byNetuid(one.rows),
    );
    const pools = (await store().hotkeyPools([ss58(V)]))!;
    assert.equal(many.networkTao, pools.networkTao);
    const none = (await store().accountsHoldings([]))!;
    assert.equal(none.byColdkey.size, 0);
    assert.equal(none.networkTao, pools.networkTao);
  });

  test("a validator's total is the sum of its pools, and its dominance is over every pool", async () => {
    const pools = await store().hotkeyPools([ss58(V)]);
    assert.ok(pools);
    assert.deepEqual(
      pools.rows.map((row) => [row.netuid, row.alpha]),
      [
        [0, 1000],
        [5, 707],
      ],
    );
    const capital = validatorCapital(pools.rows, pools.networkTao);
    assert.equal(capital.total_stake_tao, totalTao(pools.rows));
    assert.equal(capital.total_stake_tao, 1000 + 707 * 0.5);
    assert.equal(capital.root_stake_tao, 1000);
    assert.equal(capital.alpha_stake_tao, 353.5);
    // Every pool on the same basis: V's 1,353.5 and W's 50.
    assert.equal(pools.networkTao, 1403.5);
    assert.ok(
      Math.abs((capital.stake_dominance as number) - 1353.5 / 1403.5) < 1e-9,
    );
    // An unpriced subnet leaves the total unknown rather than partial.
    await db.exec("DELETE FROM pool_days");
    const unpriced = (await store().hotkeyPools([ss58(V)]))!;
    assert.equal(
      validatorCapital(unpriced.rows, unpriced.networkTao).total_stake_tao,
      null,
    );
  });

  test("a pool whose value per share grew 1% in 7 days yields 1.01 compounded to a year", async () => {
    const read = (await store().accountHoldings(ss58(C)))!;
    const sub5 = read.rows.find((row) => row.netuid === 5)!;
    assert.ok(Math.abs(sub5.yield! - ONE_PERCENT_A_WEEK) < 1e-9);
    // Root has no epoch a window earlier: no yield, never a guess.
    assert.equal(read.rows.find((row) => row.netuid === 0)!.yield, null);
    const capital = validatorCapital(
      (await store().hotkeyPools([ss58(V)]))!.rows,
      1,
    );
    assert.ok(
      Math.abs((capital.apy_estimate as number) - ONE_PERCENT_A_WEEK) < 1e-9,
    );
    assert.equal(capital.apy_estimate_eligible_subnet_count, 1);
  });

  test("history shorter than the window has no yield", async () => {
    await db.exec("DELETE FROM hotkey_alpha_epochs WHERE block_number = 50");
    await epoch(5, 60, "2026-11-14T00:00:01Z", [[V, 700 * RAO, 350]]);
    const sub5 = (await store().accountHoldings(ss58(C)))!.rows.find(
      (row) => row.netuid === 5,
    )!;
    assert.equal(sub5.yield, null);
    assert.equal(annualizedYield(1.01, YIELD_WINDOW_DAYS * 86_400 - 1), null);
  });

  test("nothing before the producer has observed both families", async () => {
    await db.exec("DELETE FROM observations WHERE family = 'hotkey_alpha'");
    assert.equal(await store().accountHoldings(ss58(C)), null);
    assert.equal(await store().hotkeyPools([ss58(V)]), null);
    assert.equal(await store().accountsHoldings([ss58(C)]), null);
  });
});
