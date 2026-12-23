// Stake capital from the state tables (src/db/state-stake-capital.ts) on a
// real engine holding the state migrations and market.pool_days, and the
// builders that serve it (MET-7467): an account's own share of a pool, never
// the pool; a validator's total as the sum of its pools; and a pool's yield as
// its own value-per-share growth over the window.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { buildAccountPortfolio } from "../src/account-portfolio.ts";
import {
  ACCOUNTS_TOTALS_SQL,
  createStateStakeCapital,
  NETWORK_CACHE_MS,
  STAKE_CAPITAL_ACCOUNT_CAP,
  STAKE_CAPITAL_ACCOUNTS_POSITION_CAP,
  STAKE_CAPITAL_HOTKEY_CAP,
  STAKE_CAPITAL_POSITION_CAP,
  SUBNET_POOL_TOTALS_SQL,
  SUBNET_PRICES_SQL,
} from "../src/db/state-stake-capital.ts";
import * as finneySs58 from "../src/finney-ss58.ts";
import { validatorCapital } from "../src/metagraph-neurons.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import {
  poolYield,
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
  const store = (reads?: string[]) => {
    const query = {
      query: async <T>(text: string, values: unknown[] = []) => {
        reads?.push(text);
        return (await db.query(toPositionalPlaceholders(text), values))
          .rows as T[];
      },
    };
    return createStateStakeCapital(query, query);
  };
  /** One address's own positions, read through the portfolio. */
  const holdings = async (address: string) =>
    (await store().accountPortfolio(address))?.holdings ?? null;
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
    const read = await holdings(ss58(C));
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
    assert.deepEqual((await holdings(ss58(D)))?.rows, []);
    const portfolio = (await store().accountPortfolio(ss58(C)))!;
    assert.deepEqual(portfolio.holdings, read);
    assert.deepEqual(portfolio.pools, { rows: [], capturedAt: 0 });
    const card = buildAccountPortfolio(
      [{ netuid: 5, uid: 3, validator_permit: 1, emission_tao: 0 }],
      ss58(C),
      { priceByNetuid: new Map(), capital: portfolio },
    );
    assert.equal(card.total_stake_tao, 151);
    assert.equal(card.capital_source, "stake_pools");
    assert.equal(card.stake_priced_at, new Date(PRICED).toISOString());
    // C is not a hotkey with a pool of its own: its membership holds 0 of it.
    assert.equal(card.positions[0]!.stake_alpha, 0);
  });

  test("many coldkeys' holdings in one read match each one's own", async () => {
    const one = (await holdings(ss58(C)))!;
    const addresses = [ss58(C), ss58(D), ss58(C)];
    const reads: string[] = [];
    const shared = store(reads);
    const many = (await shared.accountsHoldings(addresses))!;
    assert.deepEqual([...many.byColdkey.keys()], [ss58(C)]);
    const byNetuid = (rows: readonly { netuid: number }[]) =>
      [...rows].sort((a, b) => a.netuid - b.netuid);
    assert.deepEqual(
      byNetuid(many.byColdkey.get(ss58(C))!),
      byNetuid(one.rows),
    );
    const pools = (await store().hotkeyPools([ss58(V)]))!;
    assert.equal(many.networkTao, pools.networkTao);
    reads.length = 0;
    const current = (await shared.accountsHoldings(addresses, {
      includeYield: false,
    }))!;
    const currentHoldings = many.byColdkey
      .get(ss58(C))!
      .map((row) => ({ ...row, growth: null, yield: null }));
    assert.deepEqual(current, {
      ...many,
      byColdkey: new Map([[ss58(C), currentHoldings]]),
    });
    const lookup = reads.find((sql) => sql.includes("FROM stake_shares s"));
    assert.ok(lookup);
    assert.doesNotMatch(lookup, /make_interval|LEFT JOIN before/);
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
    const read = (await holdings(ss58(C)))!;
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
    const sub5 = (await holdings(ss58(C)))!.rows.find(
      (row) => row.netuid === 5,
    )!;
    assert.equal(sub5.yield, null);
    assert.equal(sub5.growth, null);
    assert.deepEqual(poolYield(1.01, YIELD_WINDOW_DAYS * 86_400 - 1), {
      growth: null,
      yield: null,
    });
  });

  test("nothing before the producer has observed both families", async () => {
    await db.exec("DELETE FROM observations WHERE family = 'hotkey_alpha'");
    assert.equal(await store().accountPortfolio(ss58(C)), null);
    assert.equal(await store().hotkeyPools([ss58(V)]), null);
    assert.equal(await store().accountsHoldings([ss58(C)]), null);
    assert.equal(await store().accountsTotals([ss58(C)]), null);
  });

  test("each coldkey's own total ranks it without its positions, unknown where unpriced", async () => {
    const read = (await store().accountsTotals([ss58(C), ss58(D), ss58(V)]))!;
    // C: 202 alpha at 0.5 on subnet 5, and 50 TAO on root. D's share is
    // closed and V holds nothing as a coldkey: neither has a row.
    assert.deepEqual([...read.totals.keys()], [ss58(C)]);
    assert.ok(Math.abs(read.totals.get(ss58(C))! - 151) < 1e-9);
    assert.equal(read.networkTao, 1403.5);
    // The totals are what the positions sum to.
    assert.ok(
      Math.abs(
        totalTao((await holdings(ss58(C)))!.rows)! - read.totals.get(ss58(C))!,
      ) < 1e-9,
    );
    const none = (await store().accountsTotals([]))!;
    assert.equal(none.totals.size, 0);
    await db.exec("DELETE FROM pool_days");
    const unpriced = (await store().accountsTotals([ss58(C)]))!;
    assert.equal(unpriced.totals.get(ss58(C)), null);
    assert.match(ACCOUNTS_TOTALS_SQL, /GROUP BY s\.coldkey/);
  });

  test("the totals join the named coldkeys, never compare each position against an array of them", async () => {
    // The population is ~25k keys: matched as `coldkey = ANY(ARRAY(SELECT
    // ...))`, a run-time array Postgres cannot hash, every scanned position
    // was compared with every key, and the read hit the statement timeout.
    const plan = async (sql: string, values: unknown[]) =>
      (
        await db.query<{ "QUERY PLAN": string }>(
          `EXPLAIN ${toPositionalPlaceholders(sql)}`,
          values,
        )
      ).rows
        .map((row) => row["QUERY PLAN"])
        .join("\n");
    const keys = [C, D, V, ...Array.from({ length: 200 }, (_, i) => 1000 + i)];
    const totals = await plan(ACCOUNTS_TOTALS_SQL, [[5], [0.5], keys.map(key)]);
    assert.doesNotMatch(totals, /coldkey = ANY/);
    assert.match(totals, /stake_shares/);
    // The check can fail: the shape it replaced is exactly what it names.
    const replaced = await plan(
      "SELECT s.netuid FROM stake_shares s WHERE s.coldkey = " +
        "ANY(ARRAY(SELECT decode(h, 'hex') FROM unnest(?::text[]) h)) AND s.valid_to IS NULL",
      [keys.map(key)],
    );
    assert.match(replaced, /coldkey = ANY/);
  });

  test("each subnet's price is its newest positive day, read through the key", async () => {
    await db.query(
      "INSERT INTO pool_days (netuid, day, sampled, observed_at, alpha_price) VALUES " +
        "(5, '2026-11-20', false, '2026-11-20T23:00:00Z', 0), " +
        "(7, '2026-11-01', false, '2026-11-01T23:00:00Z', 2), " +
        "(0, '2026-11-20', false, '2026-11-20T23:00:00Z', 1)",
    );
    const rows = (await db.query(toPositionalPlaceholders(SUBNET_PRICES_SQL)))
      .rows as { netuid: number; price: number; ms: string }[];
    // A zero price is no price, so subnet 5 keeps the 19th; root is TAO.
    assert.deepEqual(
      rows.map((row) => [row.netuid, row.price, Number(row.ms)]),
      [
        [5, 0.5, Date.parse(PRICED)],
        [7, 2, Date.parse("2026-11-01T23:00:00Z")],
      ],
    );
    // One probe per subnet down pool_days' primary key, never DISTINCT ON
    // over the whole history.
    assert.doesNotMatch(SUBNET_PRICES_SQL, /DISTINCT/);
    assert.match(SUBNET_PRICES_SQL, /ORDER BY x\.day DESC LIMIT 1/);
  });

  test("one price table and one network total serve every read for a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.parse(NEWEST));
      const reads: string[] = [];
      const query = {
        query: async <T>(text: string, values: unknown[] = []) => {
          reads.push(text);
          return (await db.query(toPositionalPlaceholders(text), values))
            .rows as T[];
        },
      };
      const shared = createStateStakeCapital(query, query);
      const count = (sql: string) =>
        reads.filter((text) => text === sql).length;
      await shared.accountPortfolio(ss58(C));
      await shared.hotkeyPools([ss58(V)]);
      await shared.accountsHoldings([ss58(C)]);
      await shared.accountsTotals([ss58(C)]);
      assert.equal(count(SUBNET_PRICES_SQL), 1);
      assert.equal(count(SUBNET_POOL_TOTALS_SQL), 1);
      // The portfolio has no dominance, so it never asks for the total.
      reads.length = 0;
      vi.setSystemTime(Date.parse(NEWEST) + NETWORK_CACHE_MS);
      await shared.accountPortfolio(ss58(C));
      assert.equal(count(SUBNET_PRICES_SQL), 1);
      assert.equal(count(SUBNET_POOL_TOTALS_SQL), 0);
      // A new observation re-keys the total within the minute.
      await db.exec(
        "UPDATE observations SET block_number = 101 WHERE family = 'hotkey_alpha'",
      );
      await shared.hotkeyPools([ss58(V)]);
      assert.equal(count(SUBNET_PRICES_SQL), 1);
      assert.equal(count(SUBNET_POOL_TOTALS_SQL), 1);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A store whose totals reads can be held back or made to fail, counted as
   * they are sent and as they return; whether a read fails, and whether it is
   * held, is fixed when it is sent. */
  const controlled = () => {
    const state = {
      sent: 0,
      done: 0,
      fail: false,
      hold: null as Promise<void> | null,
    };
    const run = async <T>(text: string, values: unknown[]) =>
      (await db.query(toPositionalPlaceholders(text), values)).rows as T[];
    const query = {
      query: async <T>(text: string, values: unknown[] = []) => {
        if (text !== ACCOUNTS_TOTALS_SQL) return run<T>(text, values);
        state.sent += 1;
        const { fail, hold } = state;
        try {
          if (hold) await hold;
          if (fail) throw new Error("totals read failed");
          return await run<T>(text, values);
        } finally {
          state.done += 1;
        }
      },
    };
    return { state, store: createStateStakeCapital(query, query) };
  };
  const until = async (ready: () => boolean) => {
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 200 && !ready(); i += 1) await tick();
    assert.ok(ready(), "the reads never settled");
    for (let i = 0; i < 5; i += 1) await tick();
  };

  test("one read of the population's totals serves every request on it, refreshed behind them after a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const validate = vi.spyOn(finneySs58, "isFinneySs58Address");
    try {
      vi.setSystemTime(Date.parse(NEWEST));
      const { state, store: shared } = controlled();
      const population = [ss58(C), ss58(D), ss58(V)];
      const first = (await shared.accountsTotals(population))!;
      assert.equal(validate.mock.calls.length, population.length);
      // Every later request in the minute, in any order, is the same read:
      // the aggregate's cost is paid once, never once per page.
      const reordered = [ss58(V), ss58(D), ss58(C), ss58(C)];
      for (let i = 0; i < 4; i += 1)
        assert.equal(
          (await shared.accountsTotals([...reordered]))!.totals,
          first.totals,
        );
      assert.equal(state.sent, 1);
      assert.equal(validate.mock.calls.length, population.length);
      // C's holding doubles; past the minute, requests are answered from the
      // held totals while ONE refresh reads the next, even while that read
      // has not returned: no request waits on the aggregate.
      await db.query(
        "UPDATE stake_shares SET shares = shares * 2 " +
          "WHERE coldkey = decode($1, 'hex') AND valid_to IS NULL",
        [key(C)],
      );
      let release!: () => void;
      state.hold = new Promise<void>((resolve) => (release = resolve));
      vi.setSystemTime(Date.parse(NEWEST) + NETWORK_CACHE_MS);
      for (let i = 0; i < 3; i += 1) {
        const stale = (await shared.accountsTotals(population))!;
        assert.ok(Math.abs(stale.totals.get(ss58(C))! - 151) < 1e-9);
      }
      await until(() => state.sent === 2);
      await shared.accountsTotals(population);
      let waiting = true;
      const refreshed = shared
        .accountsTotals(population, { waitForRefresh: true })
        .then((read) => {
          waiting = false;
          return read;
        });
      await until(() => state.sent === 2);
      assert.equal(waiting, true);
      state.hold = null;
      release();
      const fresh = (await refreshed)!;
      assert.ok(Math.abs(fresh.totals.get(ss58(C))! - 302) < 1e-9);
      assert.equal(
        (await shared.accountsTotals(population))!.totals,
        fresh.totals,
      );
      assert.equal(state.sent, 2);
      assert.equal(validate.mock.calls.length, population.length);
      // Changing one address revalidates the whole set, even at the same size.
      const changed = await shared.accountsTotals([
        ss58(C),
        ss58(D),
        "not-an-address",
      ]);
      assert.equal(validate.mock.calls.length, 2 * population.length);
      assert.ok(changed?.totals.has(ss58(C)));
      assert.equal(changed?.totals.has("not-an-address"), false);
      assert.equal(state.sent, 3);
    } finally {
      validate.mockRestore();
      vi.useRealTimers();
    }
  });

  test("a failed read holds nothing, a failed refresh keeps the totals it would replace, and a late read never displaces a newer set", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let now = Date.parse(NEWEST);
      vi.setSystemTime(now);
      const { state, store: shared } = controlled();
      const all = [ss58(C), ss58(D), ss58(V)];
      const one = [ss58(C)];
      // A first read that fails is not held: the next request reads again.
      state.fail = true;
      await assert.rejects(shared.accountsTotals(all), /totals read failed/);
      state.fail = false;
      await shared.accountsTotals(all);
      assert.equal(state.sent, 2);
      // A refresh that fails keeps the held totals, and the next request
      // refreshes again.
      vi.setSystemTime((now += NETWORK_CACHE_MS));
      state.fail = true;
      assert.ok((await shared.accountsTotals(all))!.totals.has(ss58(C)));
      await until(() => state.done === 3);
      state.fail = false;
      assert.ok((await shared.accountsTotals(all))!.totals.has(ss58(C)));
      await until(() => state.done === 4);
      assert.equal(state.sent, 4);
      // A refresh that returns after another set took its place leaves that
      // set held.
      vi.setSystemTime((now += NETWORK_CACHE_MS));
      let release!: () => void;
      state.hold = new Promise<void>((resolve) => (release = resolve));
      await shared.accountsTotals(all);
      await until(() => state.sent === 5);
      state.hold = null;
      const mine = (await shared.accountsTotals(one))!;
      release();
      await until(() => state.done === 6);
      assert.equal((await shared.accountsTotals(one))!.totals, mine.totals);
      assert.equal(state.sent, 6);
      // So does a first read that fails after another set took its place.
      state.hold = new Promise<void>((resolve) => (release = resolve));
      state.fail = true;
      const failed = assert.rejects(
        shared.accountsTotals(all),
        /totals read failed/,
      );
      await until(() => state.sent === 7);
      state.hold = null;
      state.fail = false;
      const latest = (await shared.accountsTotals(one))!;
      release();
      await failed;
      await until(() => state.done === 8);
      assert.equal((await shared.accountsTotals(one))!.totals, latest.totals);
      assert.equal(state.sent, 8);
    } finally {
      vi.useRealTimers();
    }
  });

  test("an address that is not a finney key holds nothing, and no read is sent for it", async () => {
    assert.deepEqual(await store().accountPortfolio("not-an-address"), {
      holdings: { rows: [], capturedAt: 0 },
      pools: { rows: [], capturedAt: 0 },
    });
    const none = (await store().hotkeyPools(["not-an-address"]))!;
    assert.deepEqual(none.rows, []);
    assert.equal(none.networkTao, 1403.5);
  });
});

describe("stake capital bounds", { timeout: 30_000 }, () => {
  /** A store whose state read answers the observations and then `rows`. */
  const bounded = (rows: number) => {
    const state = {
      query: async <T>(text: string) =>
        (text.startsWith("SELECT family")
          ? [{ block: "1" }, { block: "1" }]
          : text === SUBNET_POOL_TOTALS_SQL
            ? []
            : Array.from({ length: rows }, () => ({
                hotkey: key(V),
                coldkey: key(C),
                netuid: 0,
                alpha: 1,
                ratio: null,
                seconds: null,
                pool_ms: "0",
              }))) as T[],
    };
    const market = { query: async <T>() => [] as T[] };
    return createStateStakeCapital(state, market);
  };
  const many = (n: number) => Array.from({ length: n }, (_, i) => ss58(i + 1));

  test("a read past its position cap refuses rather than truncating", async () => {
    await assert.rejects(
      bounded(STAKE_CAPITAL_POSITION_CAP + 1).accountPortfolio(ss58(C)),
      /positions exceed the cap/,
    );
    await assert.rejects(
      bounded(STAKE_CAPITAL_ACCOUNTS_POSITION_CAP + 1).accountsHoldings([
        ss58(C),
      ]),
      /positions exceed the cap/,
    );
    assert.equal(
      (await bounded(STAKE_CAPITAL_POSITION_CAP).accountPortfolio(ss58(C)))!
        .holdings.rows.length,
      STAKE_CAPITAL_POSITION_CAP,
    );
  });

  test("a set past its key cap refuses before any read", async () => {
    const tooMany = many(STAKE_CAPITAL_ACCOUNT_CAP + 1);
    await assert.rejects(
      bounded(0).hotkeyPools(tooMany.slice(0, STAKE_CAPITAL_HOTKEY_CAP + 1)),
      /Too many native stake capital hotkeys/,
    );
    await assert.rejects(
      bounded(0).accountsHoldings(tooMany),
      /Too many native stake capital coldkeys/,
    );
    await assert.rejects(
      bounded(0).accountsTotals(tooMany),
      /Too many native stake capital coldkeys/,
    );
  });
});
