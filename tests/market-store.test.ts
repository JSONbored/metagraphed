// Migration 0074's stores against a real PostgreSQL (PGlite): the market
// build's candles and oracle feeds made from chain-core rows, the pool sample
// and TAO/USD writes, the reads the routes serve, and gamma's validity ranges.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";

import {
  BASKET_HISTORY_SPAN_BLOCKS,
  acceptedAfter,
  createPgMarketStore,
} from "../src/pg-market.ts";
import { createPgGammaStateStore } from "../src/pg-gamma-state.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { formatBasketCapture } from "../src/validator-baskets.ts";

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

/** A NativeSource over PGlite, its search_path pinned to one schema. */
function source(db: PGlite, schema: string) {
  const scoped = async <T>(
    run: (q: (text: string, values?: unknown[]) => Promise<T[]>) => Promise<T>,
  ) =>
    db.transaction(async (tx) => {
      await tx.query(`SET LOCAL search_path TO pg_catalog, ${schema}, pg_temp`);
      return run(
        async (text, values = []) =>
          (await tx.query<T>(toPositionalPlaceholders(text), values)).rows,
      );
    });
  return {
    transaction: <R>(
      callback: (tx: {
        query<T = Record<string, unknown>>(
          text: string,
          values?: unknown[],
        ): Promise<T[]>;
      }) => Promise<R>,
    ) =>
      db.transaction(async (tx) => {
        await tx.query(
          `SET LOCAL search_path TO pg_catalog, ${schema}, pg_temp`,
        );
        return callback({
          query: async <T>(text: string, values: unknown[] = []) =>
            (await tx.query<T>(toPositionalPlaceholders(text), values)).rows,
        });
      }),
    read: {
      query: <T = Record<string, unknown>>(text: string, values?: unknown[]) =>
        scoped<T[]>(async (q) => (await q(text, values)) as unknown as T[]),
    },
  };
}

const HOUR = 3_600_000;
/** 2026-11-30 00:00Z, an hour boundary. */
const T0 = Date.UTC(2026, 10, 30);
const FIRST = 9_600_000;

/** Migration 0078's pool columns, unread: every one NULL. */
const ECONOMICS_COLUMNS = [
  "volume",
  "tao_in_emission",
  "alpha_in_emission",
  "alpha_out_emission",
  "excess_tao",
  "root_sell_tao",
  "protocol_alpha",
  "tao_flow",
  "protocol_flow",
  "ema_tao_flow",
  "ema_tao_flow_block",
  "ema_protocol_flow",
  "ema_protocol_flow_block",
  "pending_server_emission",
  "pending_validator_emission",
  "pending_root_alpha_divs",
  "pending_owner_cut",
  "owner_cut_accrued",
  "miner_burned",
  "root_prop",
  "fast_moving_price",
  "locked",
  "recycled_for_registration",
  "balancer_quote",
  "scrap_alpha",
  // Migration 0143's.
  "burn",
  "slots",
  "network_added",
  "mechanism_count",
  "mechanism_split",
  "absent_items",
] as const;
const ECONOMICS = Object.fromEntries(
  ECONOMICS_COLUMNS.map((column) => [column, null]),
) as Record<(typeof ECONOMICS_COLUMNS)[number], null>;

let db: PGlite;

async function chainCore(blocks: number) {
  await db.exec(migration("0057_chain_core.sql"));
  await db.query("SELECT chain.ensure_partitions('finney', $1, $2)", [
    FIRST,
    FIRST + blocks,
  ]);
  await db.query(
    `INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, produced_at,
       extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
     SELECT 'finney', b, sha256(b::text::bytea), 497,
       to_timestamp(($1::bigint + (b - $2) * 12000) / 1000.0), 0, 0, 0, 0, now()
     FROM generate_series($2::bigint, $2::bigint + $3 - 1) b`,
    [T0, FIRST, blocks],
  );
  await db.exec(`
    INSERT INTO chain.event_kinds (pallet, name) VALUES
      ('SubtensorModule', 'StakeAdded'), ('SubtensorModule', 'StakeRemoved'),
      ('SubtensorModule', 'TaoUsdPriceFed'), ('Balances', 'Transfer');
    INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      VALUES (decode(repeat('11', 32), 'hex'),
        '5CMEDd4bQAUXKuBXmWMuMLXEq7Z7NTyEoFGYdPAPEwm8MgRg', 'finney', 0);`);
}

async function coverChain(family: string, from: number, through: number) {
  await db.query(
    `INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
     VALUES ('finney', $1, $2, $3) ON CONFLICT (network_id, family) DO UPDATE
     SET complete_from = EXCLUDED.complete_from, complete_through = EXCLUDED.complete_through`,
    [family, from, through],
  );
}

/** One trade: a StakeAdded (buy) or StakeRemoved (sale) in `block`. */
async function trade(
  block: number,
  index: number,
  kind: "StakeAdded" | "StakeRemoved",
  netuid: number,
  tao: number,
  alpha: number,
) {
  await db.query(
    `INSERT INTO chain.account_events (network_id, block_number, event_index, kind, coldkey,
       netuid, amount_rao, alpha_rao)
     SELECT 'finney', $1, $2, kind, 1, $3, $4, $5 FROM chain.event_kinds
     WHERE pallet = 'SubtensorModule' AND name = $6`,
    [block, index, netuid, tao, alpha, kind],
  );
}

async function feed(block: number, price: string) {
  await db.query(
    `INSERT INTO chain.events (network_id, block_number, event_index, kind, phase,
       extrinsic_index, args)
     SELECT 'finney', $1, 0, kind, 1, 0, jsonb_build_object('price', $2::numeric)
     FROM chain.event_kinds WHERE name = 'TaoUsdPriceFed'`,
    [block, price],
  );
}

/** The app table migration 0080 copies its pool half from. */
async function appSnapshots(target: PGlite) {
  await target.exec("CREATE SCHEMA IF NOT EXISTS app");
  const table = migration("0022_closed_day_revisions.sql").match(
    /CREATE TABLE app\.subnet_snapshots \([\s\S]*?\n\);/,
  );
  assert.ok(table);
  await target.exec(table[0]);
}

/** Migration 0154's statement for pool samples; its others need the state schema. */
async function poolSampleBurn(target: PGlite) {
  const change = migration("0154_metagraph_burn_u64.sql").match(
    /ALTER TABLE market\.pool_samples[\s\S]*?;/,
  );
  assert.ok(change);
  await target.exec(change[0]);
}

beforeEach(async () => {
  db = new PGlite();
  await appSnapshots(db);
  for (const file of [
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0074_market.sql",
    "0078_market_economics.sql",
    "0133_basket_targets_count.sql",
    "0080_market_pool_days.sql",
    "0081_market_registration_cost.sql",
    "0088_market_chain_params.sql",
    "0143_market_registration_samples.sql",
    "0103_basket_holdings_subnet_index.sql",
    "0104_basket_capture_receipts.sql",
    "0125_market_candles_5m.sql",
    "0144_market_candle_rule.sql",
  ])
    await db.exec(migration(file));
  await poolSampleBurn(db);
});

describe("market.candles, built from the chain core's trades", () => {
  test("whole hours only, newest first, then back to the core's first whole hour", async () => {
    // Five and a half hours of blocks, 9,600,000 at 00:00Z: the core holds
    // the account index from 9,600,150 (00:30Z) to 9,601,349 (04:29:48Z), so
    // only 01:00, 02:00 and 03:00 are whole.
    await chainCore(1650);
    await coverChain("blocks", FIRST, FIRST + 1649);
    await coverChain("account_events", FIRST + 150, FIRST + 1349);
    // 01:00: a buy at 0.5, a sale at 0.4, a buy at 0.6 on subnet 7.
    await trade(FIRST + 310, 1, "StakeAdded", 7, 50e9, 100e9);
    await trade(FIRST + 400, 3, "StakeRemoved", 7, 20e9, 50e9);
    await trade(FIRST + 590, 2, "StakeAdded", 7, 30e9, 50e9);
    // 03:00: one buy at 0.8.
    await trade(FIRST + 1000, 0, "StakeAdded", 7, 8e9, 10e9);
    // In the uncovered 00:00 hour, and an alpha-less row, both ignored.
    await trade(FIRST + 200, 0, "StakeAdded", 7, 1e9, 1e9);
    await trade(FIRST + 320, 9, "StakeAdded", 7, 1e9, 0);

    const market = createPgMarketStore(source(db, "market"));
    const outcome = await market.buildCandles({ sliceHours: 2 });
    // Slice 1: 02:00-04:00; slice 2: 01:00-02:00; then nothing is left.
    assert.equal(outcome.built, 3);
    assert.equal(outcome.reason, undefined);
    assert.deepEqual(outcome.coverage, {
      from: FIRST + 300,
      through: FIRST + 1199,
    });
    const coverage = await market.coverage("candles");
    assert.equal(coverage?.from_ms, T0 + HOUR);
    assert.equal(coverage?.until_ms, T0 + 4 * HOUR);

    const rows = (
      await db.query<Record<string, string>>(
        `SELECT netuid, extract(epoch FROM bucket)::bigint * 1000 AS bucket, open::text, high::text,
           low::text, close::text, buy_tao::text, buy_alpha::text, sell_tao::text, sell_alpha::text,
           buys, sells, first_block, last_block FROM market.candles ORDER BY bucket`,
      )
    ).rows;
    assert.equal(rows.length, 2);
    assert.deepEqual(
      [rows[0].open, rows[0].high, rows[0].low, rows[0].close].map(Number),
      [0.5, 0.6, 0.4, 0.6],
    );
    assert.equal(Number(rows[0].bucket), T0 + HOUR);
    assert.deepEqual(
      [
        rows[0].buy_tao,
        rows[0].buy_alpha,
        rows[0].sell_tao,
        rows[0].sell_alpha,
      ],
      ["80000000000", "150000000000", "20000000000", "50000000000"],
    );
    assert.deepEqual([rows[0].buys, rows[0].sells], [2, 1]);
    assert.deepEqual(
      [Number(rows[0].first_block), Number(rows[0].last_block)],
      [FIRST + 310, FIRST + 590],
    );
    assert.equal(Number(rows[1].open), 0.8);

    // A re-run changes nothing; a new whole hour extends the run forward.
    assert.equal((await market.buildCandles()).built, 0);
    await coverChain("account_events", FIRST + 150, FIRST + 1550);
    await trade(FIRST + 1250, 0, "StakeRemoved", 7, 9e9, 10e9);
    const forward = await market.buildCandles();
    assert.equal(forward.built, 1);
    assert.equal((await market.coverage("candles"))?.until_ms, T0 + 5 * HOUR);

    // The reads: hourly, and rolled up to 4 h buckets.
    const hourly = await market.candles(7, {
      bucketMs: HOUR,
      sinceMs: T0,
    });
    assert.deepEqual(
      hourly.map((c) => c.bucket_start),
      [T0 + 4 * HOUR, T0 + 3 * HOUR, T0 + HOUR],
    );
    const fourHourly = await market.candles(7, {
      bucketMs: 4 * HOUR,
      sinceMs: T0,
    });
    assert.deepEqual(
      fourHourly.map((c) => [
        c.bucket_start,
        Number(c.open),
        Number(c.high),
        Number(c.low),
        Number(c.close),
        c.volume_tao,
        c.event_count,
      ]),
      [
        [T0 + 4 * HOUR, 0.9, 0.9, 0.9, 0.9, "9000000000", 1],
        [T0, 0.5, 0.8, 0.4, 0.8, "108000000000", 4],
      ],
    );
    // The flow is the candles' buy and sell legs over whole hours.
    assert.deepEqual(
      await market.flow(7, { sinceMs: T0, untilMs: T0 + 5 * HOUR }),
      {
        staked: "88000000000",
        unstaked: "29000000000",
        stake_events: 3,
        unstake_events: 2,
      },
    );
    assert.deepEqual(
      await market.flow(8, { sinceMs: T0, untilMs: T0 + 5 * HOUR }),
      { staked: "0", unstaked: "0", stake_events: 0, unstake_events: 0 },
    );
    // A width must be whole candles of the table it reads: seven minutes is
    // not whole five-minute ones, ninety not whole hours.
    for (const bucketMs of [420_000, 5_400_000])
      await assert.rejects(
        market.candles(7, { bucketMs, sinceMs: T0 }),
        /interval/,
      );
    // An origin off the hour, or not inside one bucket, is refused before SQL.
    for (const originMs of [-HOUR, 1_800_000, 4 * HOUR])
      await assert.rejects(
        market.candles(7, { bucketMs: 4 * HOUR, originMs, sinceMs: T0 }),
        /origin/,
      );
    // An origin shifts every bucket by it: counted from 01:00, the hourly
    // candles at T0 + 1, 3 and 4 h all fall in the one 4 h bucket from
    // T0 + 1 h, where from the epoch they split across T0 and T0 + 4 h.
    const shifted = await market.candles(7, {
      bucketMs: 4 * HOUR,
      originMs: HOUR,
      sinceMs: T0,
    });
    assert.deepEqual(
      shifted.map((c) => [c.bucket_start, c.event_count]),
      [[T0 + HOUR, 5]],
    );
  });

  test("stake that moved within one subnet is no trade, and candles from before that rule are built again", async () => {
    const shared = db;
    db = new PGlite();
    try {
      await appSnapshots(db);
      for (const file of [
        "0060_subnet_emission_state.sql",
        "0061_subnet_commitments.sql",
        "0074_market.sql",
        "0125_market_candles_5m.sql",
        "0144_market_candle_rule.sql",
      ])
        await db.exec(migration(file));
      await chainCore(1650);
      await coverChain("blocks", FIRST, FIRST + 1649);
      await coverChain("account_events", FIRST + 150, FIRST + 1349);
      // 01:00 on subnet 7: a move between two keys, which is no trade.
      await trade(FIRST + 310, 1, "StakeRemoved", 7, 40e9, 80e9);
      await trade(FIRST + 310, 2, "StakeAdded", 7, 40e9, 80e9);
      // A buy; a move from subnet 7 to 8, a sale there and a buy here; and a
      // sale and a buy of one size that are not neighbours.
      await trade(FIRST + 400, 3, "StakeAdded", 7, 50e9, 100e9);
      await trade(FIRST + 410, 1, "StakeRemoved", 7, 10e9, 20e9);
      await trade(FIRST + 410, 2, "StakeAdded", 8, 10e9, 20e9);
      await trade(FIRST + 420, 1, "StakeRemoved", 7, 5e9, 10e9);
      await trade(FIRST + 420, 3, "StakeAdded", 7, 5e9, 10e9);
      // 03:00: one buy.
      await trade(FIRST + 1000, 0, "StakeAdded", 7, 8e9, 10e9);

      const market = createPgMarketStore(source(db, "market"));
      const read = async () =>
        (
          await db.query<Record<string, unknown>>(
            "SELECT netuid, buys, sells, buy_tao::text AS bought, sell_tao::text AS sold " +
              "FROM market.candles ORDER BY bucket, netuid",
          )
        ).rows;
      const ruled = async () =>
        (
          await db.query<{ at: string | null }>(
            "SELECT (extract(epoch FROM rule_from) * 1000)::bigint::text AS at " +
              "FROM market.coverage WHERE family = 'candles'",
          )
        ).rows[0]!.at;
      const right = [
        {
          netuid: 7,
          buys: 2,
          sells: 2,
          bought: "55000000000",
          sold: "15000000000",
        },
        { netuid: 8, buys: 1, sells: 0, bought: "10000000000", sold: "0" },
        { netuid: 7, buys: 1, sells: 0, bought: "8000000000", sold: "0" },
      ];
      await market.buildCandles({ sliceHours: 2 });
      assert.deepEqual(await read(), right);
      assert.equal(Number(await ruled()), T0 + HOUR);
      assert.equal((await market.buildCandles()).built, 0);

      // As the table was before the rule: other numbers, and no rule_from.
      const before =
        "UPDATE market.candles SET buys = 99; UPDATE market.coverage SET rule_from = NULL;";
      await db.exec(before);
      const coverage = await market.coverage("candles");
      const one = await market.buildCandles({ sliceHours: 1, budgetMs: 0 });
      assert.equal(one.built, 1);
      assert.equal(Number(await ruled()), T0 + 3 * HOUR);
      assert.deepEqual(
        (await read()).map((row) => row.buys),
        [99, 99, 1],
      );
      // What the table covers does not change while it is built again.
      assert.deepEqual(await market.coverage("candles"), coverage);
      await market.buildCandles();
      assert.deepEqual(await read(), right);
      assert.equal(Number(await ruled()), T0 + HOUR);
      assert.equal((await market.buildCandles()).built, 0);

      // An hour the chain core no longer holds is left as it is, never lost.
      await db.exec(before);
      await coverChain("account_events", FIRST + 650, FIRST + 1349);
      await market.buildCandles();
      assert.deepEqual(
        (await read()).map((row) => row.buys),
        [99, 99, 1],
      );
      assert.equal(Number(await ruled()), T0 + 3 * HOUR);
      assert.equal((await market.buildCandles()).built, 0);
    } finally {
      await db.close();
      db = shared;
    }
  });

  test("no chain coverage is a reason, never a guess", async () => {
    await chainCore(10);
    const market = createPgMarketStore(source(db, "market"));
    const outcome = await market.buildCandles();
    assert.equal(outcome.reason, "no_chain_coverage");
    assert.equal(outcome.coverage, null);
    assert.equal(await market.coverage("candles"), null);
  });
});

describe("market.tao_usd_feeds, from the oracle's events", () => {
  test("the accepted price folds forward from the chain's own anchor", () => {
    // The feed fell: the accepted price falls with it.
    assert.equal(
      acceptedAfter({ fedAt: 100, feed: 200n, accepted: 190n }, 110, 150n),
      150n,
    );
    // The feed rose: the accepted price climbs 66 ppm of itself a block
    // (rounded up), never past the previous feed.
    const accepted = 187_000_000_000n;
    const step = (accepted * 66_000n + 999_999_999n) / 1_000_000_000n;
    assert.equal(
      acceptedAfter(
        { fedAt: 100, feed: 200_000_000_000n, accepted },
        103,
        210_000_000_000n,
      ),
      accepted + 3n * step,
    );
    assert.equal(
      acceptedAfter(
        { fedAt: 100, feed: 187_500_000_000n, accepted },
        1_000,
        210_000_000_000n,
      ),
      187_500_000_000n,
    );
  });

  test("feeds from the events, accepted from the newest anchor below", async () => {
    await chainCore(400);
    await coverChain("events", FIRST, FIRST + 399);
    await feed(FIRST + 10, "186000000000");
    await feed(FIRST + 40, "187000000000");
    await feed(FIRST + 70, "185000000000");
    const market = createPgMarketStore(source(db, "market"));
    // The capture's storage read anchors the second feed.
    assert.deepEqual(
      await market.anchorTaoUsdFeed({
        fedAt: FIRST + 40,
        feed: "187000000000",
        accepted: "186500000000",
      }),
      { disagreed: false },
    );
    const outcome = await market.buildTaoUsdFeeds({ sliceBlocks: 200 });
    assert.equal(outcome.reason, undefined);
    assert.deepEqual(outcome.coverage, { from: FIRST, through: FIRST + 399 });
    const rows = (
      await db.query<{ fed_at: number; feed: string; accepted: string | null }>(
        "SELECT fed_at, feed::text, accepted::text FROM market.tao_usd_feeds ORDER BY fed_at",
      )
    ).rows;
    assert.deepEqual(
      rows.map((r) => [Number(r.fed_at), r.feed, r.accepted]),
      [
        // Before the anchor, nothing names the accepted price.
        [FIRST + 10, "186000000000", null],
        [FIRST + 40, "187000000000", "186500000000"],
        // The feed fell below what the anchor had risen to.
        [FIRST + 70, "185000000000", "185000000000"],
      ],
    );
    // An anchor the fold disagrees with is surfaced, and storage wins.
    assert.deepEqual(
      await market.anchorTaoUsdFeed({
        fedAt: FIRST + 70,
        feed: "185000000000",
        accepted: "184000000000",
      }),
      { disagreed: true },
    );
  });
});

describe("an archive anchors the first feed the core holds", () => {
  test("no price before it makes it the first; a state before it folds; a failed read waits", async () => {
    await chainCore(400);
    await coverChain("events", FIRST, FIRST + 399);
    await feed(FIRST + 10, "186000000000");
    await feed(FIRST + 40, "187000000000");
    const market = createPgMarketStore(source(db, "market"));
    const asked: number[] = [];
    // A read that fails leaves every feed unanchored, for the next run.
    await market.buildTaoUsdFeeds({
      anchorBefore: async (block) => {
        asked.push(block);
        return null;
      },
    });
    const accepted = async () =>
      (
        await db.query<{ accepted: string | null }>(
          "SELECT accepted::text FROM market.tao_usd_feeds ORDER BY fed_at",
        )
      ).rows.map((r) => r.accepted);
    assert.deepEqual(await accepted(), [null, null]);
    // Asked once a run, for the earliest unanchored feed.
    assert.deepEqual(asked, [FIRST + 10]);
    // No price fed before it: it is the first, accepted as it is.
    await market.buildTaoUsdFeeds({ anchorBefore: async () => "none" });
    assert.deepEqual(await accepted(), ["186000000000", "186000000000"]);
  });

  test("a state read before the feed anchors the fold", async () => {
    await chainCore(400);
    await coverChain("events", FIRST, FIRST + 399);
    await feed(FIRST + 10, "200000000000");
    const market = createPgMarketStore(source(db, "market"));
    await market.buildTaoUsdFeeds({
      anchorBefore: async () => ({
        fedAt: FIRST,
        feed: "190000000000",
        accepted: "180000000000",
      }),
    });
    const [row] = (
      await db.query<{ accepted: string }>(
        "SELECT accepted::text FROM market.tao_usd_feeds",
      )
    ).rows;
    assert.equal(
      row.accepted,
      acceptedAfter(
        { fedAt: FIRST, feed: 190_000_000_000n, accepted: 180_000_000_000n },
        FIRST + 10,
        200_000_000_000n,
      ).toString(),
    );
  });
});

describe("the capture's writes", () => {
  test("pool samples and the TAO/USD index are idempotent", async () => {
    const market = createPgMarketStore(source(db, "market"));
    const sample = {
      netuid: 19,
      tao_in: "5000500000000",
      alpha_in: "655000000000000",
      alpha_out: "1000",
      price: "7631921",
      moving_price: "0.50000000023283064365386962890625",
      balancer_tao: "0",
      balancer_alpha: "0",
      fee_rate: 33,
      alpha_issuance: "1",
      alpha_burned: "0",
      alpha_recycled: "0",
      gamma_enabled: true,
      gamma_price: "340282366920938463463374607431768211455",
      gamma_pending: "0",
      gamma_unconverted: null,
      gamma_whitelisted: false,
      ...ECONOMICS,
    };
    const T = 1_796_000_000_000;
    assert.equal(await market.writePoolSamples(9_626_000, T, [sample]), 1);
    assert.equal(await market.writePoolSamples(9_626_000, T, [sample]), 0);
    assert.deepEqual(await market.sampledRange(), {
      oldest_block: 9_626_000,
      newest_block: 9_626_000,
    });
    const [held] = (
      await db.query<Record<string, string>>(
        "SELECT moving_price::text, gamma_price::text FROM market.pool_samples",
      )
    ).rows;
    assert.equal(held.moving_price, sample.moving_price);
    assert.equal(held.gamma_price, sample.gamma_price);

    // Migration 0143's items keep a stored value, a stored zero and an absent
    // item apart, and a split's parts as the chain holds them.
    const registration = {
      burn: "18446744073709551615",
      slots: 256,
      network_added: true,
      mechanism_count: 2,
      mechanism_split: [46_812, 18_723],
      absent_items: ["alpha_out_emission"],
    };
    assert.equal(
      await market.writePoolSamples(9_626_001, T, [
        { ...sample, ...registration },
      ]),
      1,
    );
    assert.deepEqual(
      (
        await db.query(
          "SELECT burn::text AS burn, slots, network_added, mechanism_count, " +
            "mechanism_split, absent_items FROM market.pool_samples " +
            "ORDER BY block_number",
        )
      ).rows,
      [
        {
          burn: null,
          slots: null,
          network_added: null,
          mechanism_count: null,
          mechanism_split: null,
          absent_items: null,
        },
        registration,
      ],
    );
    for (const refused of [
      { mechanism_split: [65_536] },
      { absent_items: ["price"] },
    ])
      await assert.rejects(
        market.writePoolSamples(9_626_002, T, [{ ...sample, ...refused }]),
      );
    await db.query(
      "DELETE FROM market.pool_samples WHERE block_number = 9626001",
    );

    const row = {
      block_number: 23_000_000,
      observed_at: 1_796_000_000_000,
      usd_per_tao: 186.766,
      price_basis: "wrapped_onchain_median" as const,
      eth_usd: 3_100.5,
      pool_count: 3,
      pools: [],
    };
    assert.equal(await market.writeTaoUsd(row), true);
    assert.equal(await market.writeTaoUsd(row), false);
    await assert.rejects(
      market.writeTaoUsd({
        ...row,
        block_number: 23_000_001,
        usd_per_tao: null,
      }),
    );
  });
});

describe("gamma state as validity ranges", () => {
  const key = (byte: string) =>
    encodeAccountId32(new Uint8Array(32).fill(parseInt(byte, 16)))!;
  const HOT = key("22");
  const COLD = key("44");
  const SERVICE = key("55");

  test("a change closes and opens; a vanished key closes; a stale block changes nothing", async () => {
    const gamma = createPgGammaStateStore(source(db, "state"));
    const first = {
      block: 100,
      observedAtMs: 1_796_000_000_000,
      network: { enabled: true, oracle: SERVICE },
      deposits: [
        {
          netuid: 3,
          hotkey: HOT,
          coldkey: COLD,
          balance: "10",
          dailyCap: null,
        },
      ],
      spent: [
        {
          netuid: 3,
          service: SERVICE,
          hotkey: HOT,
          amount: "18446744073709551615",
        },
      ],
      services: [
        {
          netuid: 3,
          hotkey: SERVICE,
          url: "https://example.org/services.json",
        },
      ],
    };
    assert.deepEqual(await gamma.write(first), {
      written: 4,
      opened: 4,
      closed: 0,
    });
    // The same state again at a later block: no row changes.
    assert.deepEqual(await gamma.write({ ...first, block: 101 }), {
      written: 4,
      opened: 0,
      closed: 0,
    });
    // A balance moved, the service went, and the spends did not read whole.
    assert.deepEqual(
      await gamma.write({
        ...first,
        block: 102,
        deposits: [{ ...first.deposits[0], balance: "7", dailyCap: "5" }],
        spent: null,
        services: [],
      }),
      { written: 3, opened: 1, closed: 2 },
    );
    // A block a family has already passed is skipped.
    assert.equal((await gamma.write({ ...first, block: 101 })).written, 0);

    const current = async (sql: string) => (await db.query(sql)).rows;
    assert.deepEqual(
      await current(
        "SELECT netuid, encode(hotkey, 'hex') AS hotkey, encode(coldkey, 'hex') AS coldkey, " +
          "balance::text AS balance, daily_cap::text AS daily_cap FROM state.gamma_deposits " +
          "WHERE valid_to IS NULL",
      ),
      [
        {
          netuid: 3,
          hotkey: "22".repeat(32),
          coldkey: "44".repeat(32),
          balance: "7",
          daily_cap: "5",
        },
      ],
    );
    assert.deepEqual(
      await current(
        "SELECT count(*)::int AS n FROM state.subnet_services WHERE valid_to IS NULL",
      ),
      [{ n: 0 }],
    );
    assert.deepEqual(
      await current(
        "SELECT amount::text AS amount FROM state.gamma_spent WHERE valid_to IS NULL",
      ),
      [{ amount: "18446744073709551615" }],
    );
    assert.deepEqual(
      await current(
        "SELECT enabled, encode(oracle, 'hex') AS oracle, valid_from::int AS valid_from " +
          "FROM state.gamma_network WHERE valid_to IS NULL",
      ),
      [{ enabled: true, oracle: "55".repeat(32), valid_from: 100 }],
    );
    assert.deepEqual(
      await current(
        "SELECT family, block_number::int AS block FROM state.observations ORDER BY family",
      ),
      [
        { family: "gamma_deposits", block: 102 },
        { family: "gamma_network", block: 102 },
        { family: "gamma_spent", block: 101 },
        { family: "subnet_services", block: 102 },
      ],
    );
    const history = (
      await db.query<{
        balance: string;
        valid_from: number;
        valid_to: number | null;
      }>(
        "SELECT balance::text, valid_from, valid_to FROM state.gamma_deposits ORDER BY valid_from",
      )
    ).rows;
    assert.deepEqual(
      history.map((r) => [
        r.balance,
        Number(r.valid_from),
        r.valid_to && Number(r.valid_to),
      ]),
      [
        ["10", 100, 102],
        ["7", 102, null],
      ],
    );
    // An account that is no SS58 address refuses the whole capture.
    await assert.rejects(
      gamma.write({
        ...first,
        block: 103,
        deposits: [{ ...first.deposits[0], coldkey: "not an address" }],
      }),
      /SS58/,
    );
    // An oracle unset writes the network's switch without an account.
    await gamma.write({
      ...first,
      block: 104,
      network: { enabled: false, oracle: null },
      services: null,
    });
    assert.deepEqual(
      await current(
        "SELECT enabled, oracle FROM state.gamma_network WHERE valid_to IS NULL",
      ),
      [{ enabled: false, oracle: null }],
    );
  });
});

describe("the store contracts answered from the typed tables", () => {
  test("each read is empty until the typed family holds it", async () => {
    await chainCore(10);
    const { createTypedEconomicsStores } =
      await import("../src/typed-economics-stores.ts");
    const stores = createTypedEconomicsStores(source(db, "market"));
    // Nothing typed yet: every read is the routes' empty decline.
    assert.deepEqual(await stores.gamma.latest(19), []);
    assert.deepEqual(await stores.gamma.history(19), []);
    assert.deepEqual(await stores.deposits.rows(), []);
    assert.deepEqual(await stores.services.rows(3), []);
    assert.equal(await stores.services.observedAt?.(), null);
    assert.deepEqual(await stores.swap.latest(19), []);
    assert.deepEqual(await stores.alphaAssets.latest(19), []);
    assert.deepEqual(await stores.gamma.chain(), []);
    assert.deepEqual(await stores.gamma.enabled(), []);
    assert.deepEqual(await stores.oracle.rows(), []);

    // One capture's worth of typed rows.
    const T = 1_796_000_000_000;
    const market = createPgMarketStore(source(db, "market"));
    const gamma = createPgGammaStateStore(source(db, "state"));
    const sample = (netuid: number) => ({
      netuid,
      tao_in: "1",
      alpha_in: "2",
      alpha_out: "3",
      price: "7631921",
      moving_price: "0.0076",
      balancer_tao: "0",
      balancer_alpha: "0",
      fee_rate: 33,
      alpha_issuance: "100",
      alpha_burned: "10",
      alpha_recycled: "1",
      gamma_enabled: true,
      gamma_price: "140776440917511988",
      gamma_pending: "0",
      gamma_unconverted: "5",
      gamma_whitelisted: true,
      ...ECONOMICS,
    });
    await market.writePoolSamples(FIRST + 5, T, [sample(3), sample(19)]);
    const hot = encodeAccountId32(new Uint8Array(32).fill(0x22))!;
    const cold = encodeAccountId32(new Uint8Array(32).fill(0x44))!;
    await gamma.write({
      block: FIRST + 5,
      observedAtMs: T,
      network: { enabled: true, oracle: hot },
      deposits: [
        { netuid: 3, hotkey: hot, coldkey: cold, balance: "9", dailyCap: null },
      ],
      spent: [],
      services: [{ netuid: 3, hotkey: hot, url: "https://example.org/s.json" }],
    });
    // A deposit closed by a later capture stays listed, closed at its block.
    await gamma.write({
      block: FIRST + 6,
      observedAtMs: T + 1,
      network: { enabled: true, oracle: hot },
      deposits: [],
      spent: [],
      services: [{ netuid: 3, hotkey: hot, url: "https://example.org/s.json" }],
    });

    assert.deepEqual(await stores.gamma.latest(19), [
      {
        enabled: true,
        price: "140776440917511988",
        emission: null,
        pending_emission: "0",
        unconverted_emission: "5",
        whitelisted: true,
        captured_at: String(T),
      },
    ]);
    assert.deepEqual(
      (await stores.gamma.chain()).map((row) => row.netuid),
      [3, 19],
    );
    assert.deepEqual(await stores.gamma.enabled(), [
      { enabled: true, captured_at: String(T + 1) },
    ]);
    // The series is every typed point, newest first.
    assert.equal((await stores.gamma.history(19)).length, 1);
    await market.writePoolSamples(FIRST + 7, T + 2, [sample(19)]);
    assert.deepEqual(
      (await stores.gamma.history(19)).map((row) => row.captured_at),
      [String(T + 2), String(T)],
    );
    assert.deepEqual(await stores.deposits.rows(), [
      {
        coldkey: cold,
        hotkey: hot,
        netuid: 3,
        balance: "9",
        spender: null,
        daily_cap: null,
        closed_at: String(FIRST + 6),
        captured_at: String(T + 1),
      },
    ]);
    assert.deepEqual(await stores.services.rows(3), [
      {
        hotkey: hot,
        service_url: "https://example.org/s.json",
        set_at: null,
        captured_at: String(T + 1),
      },
    ]);
    assert.deepEqual(await stores.swap.latest(19), [
      {
        tao_reservoir: "0",
        alpha_reservoir: "0",
        fee_rate: 33,
        balancer_quote: null,
        captured_at: String(T + 2),
      },
    ]);
    assert.deepEqual(await stores.alphaAssets.latest(3), [
      {
        total_issuance: "100",
        burned: "10",
        recycled: "1",
        captured_at: String(T),
      },
    ]);

    // The oracle: every accepted feed, newest first.
    await market.anchorTaoUsdFeed({
      fedAt: FIRST + 2,
      feed: "187000000000",
      accepted: "186500000000",
    });
    assert.equal((await stores.oracle.rows()).length, 1);
    await market.anchorTaoUsdFeed({
      fedAt: FIRST + 4,
      feed: "187500000000",
      accepted: "187500000000",
    });
    const [newest] = await stores.oracle.rows();
    assert.equal(newest.block_number, String(FIRST + 4));
    assert.equal(newest.usd_per_tao, 187.5);
    assert.equal(newest.price_raw, "187500000000");
    assert.equal(newest.oracle, hot);
    assert.equal(newest.observed_at, String(T0 + 4 * 12_000));
  });
});

describe("market.candles_5m, the five-minute candles (migration 0125)", () => {
  test("retains five-minute trades and their 15-minute rollups as time advances", async () => {
    await chainCore(1650);
    await coverChain("blocks", FIRST, FIRST + 1649);
    await coverChain("account_events", FIRST, FIRST + 1349);
    // 01:02 a buy at 0.5, 01:06 a sale at 0.4, 01:20 a buy at 0.6.
    await trade(FIRST + 310, 1, "StakeAdded", 7, 50e9, 100e9);
    await trade(FIRST + 330, 0, "StakeRemoved", 7, 20e9, 50e9);
    await trade(FIRST + 400, 2, "StakeAdded", 7, 30e9, 50e9);
    const market = createPgMarketStore(source(db, "market"));

    const outcome = await market.buildCandles5m({
      now: () => T0 + 5 * HOUR,
    });
    assert.equal(outcome.reason, undefined);
    // Its own bins: from the first whole five minutes (00:05) to the newest
    // (04:25, the last block at 04:29:48), not the newest whole hour.
    assert.equal(outcome.built, 52);
    const coverage = await market.coverage("candles_5m");
    assert.equal(coverage?.from_ms, T0 + 5 * 60_000);
    assert.equal(coverage?.until_ms, T0 + 4 * HOUR + 25 * 60_000);
    // Its own family: the hourly table's coverage is untouched.
    assert.equal(await market.coverage("candles"), null);

    const five = await market.candles(7, { bucketMs: 5 * 60_000, sinceMs: T0 });
    assert.deepEqual(
      five.map((row) => [
        row.bucket_start,
        Number(row.open),
        Number(row.close),
      ]),
      [
        [T0 + HOUR + 20 * 60_000, 0.6, 0.6],
        [T0 + HOUR + 5 * 60_000, 0.4, 0.4],
        [T0 + HOUR, 0.5, 0.5],
      ],
    );
    const fifteen = await market.candles(7, {
      bucketMs: 15 * 60_000,
      sinceMs: T0,
    });
    assert.deepEqual(
      fifteen.map((row) => [
        row.bucket_start,
        Number(row.open),
        Number(row.high),
        Number(row.low),
        Number(row.close),
        row.event_count,
      ]),
      [
        [T0 + HOUR + 15 * 60_000, 0.6, 0.6, 0.6, 0.6, 1],
        [T0 + HOUR, 0.5, 0.5, 0.4, 0.4, 2],
      ],
    );
    const older = await market.candles(7, {
      bucketMs: 15 * 60_000,
      sinceMs: T0,
      untilMs: T0 + HOUR + 15 * 60_000,
    });
    assert.deepEqual(older, fifteen.slice(1));
    // A width that is not whole five-minute candles, or an origin off them,
    // is refused before any SQL.
    await assert.rejects(
      market.candles(7, { bucketMs: 7 * 60_000, sinceMs: T0 }),
      /Invalid market candle interval/,
    );
    await assert.rejects(
      market.candles(7, {
        bucketMs: 15 * 60_000,
        originMs: 60_000,
        sinceMs: T0,
      }),
      /Invalid market candle origin/,
    );

    const later = await market.buildCandles5m({
      now: () => T0 + 365 * 24 * HOUR,
    });
    assert.equal(later.built, 0);
    assert.deepEqual(await market.coverage("candles_5m"), coverage);
    assert.deepEqual(
      await market.candles(7, { bucketMs: 5 * 60_000, sinceMs: T0 }),
      five,
    );
    assert.deepEqual(
      await market.candles(7, { bucketMs: 15 * 60_000, sinceMs: T0 }),
      fifteen,
    );
  });

  test("resumes a short history after catching the latest whole bins", async () => {
    await chainCore(1650);
    await coverChain("blocks", FIRST, FIRST + 1649);
    await coverChain("account_events", FIRST, FIRST + 1349);
    await trade(FIRST + 310, 1, "StakeAdded", 7, 50e9, 100e9);
    await trade(FIRST + 1200, 0, "StakeRemoved", 7, 20e9, 50e9);
    const market = createPgMarketStore(source(db, "market"));
    const now = () => T0 + 365 * 24 * HOUR;
    const oneSlice = { sliceHours: 1, budgetMs: 0, now };

    // The first committed slice covers only 03:25 to 04:25.
    const first = await market.buildCandles5m(oneSlice);
    assert.equal(first.built, 12);
    assert.equal(first.rows, 1);
    const held = await market.coverage("candles_5m");
    assert.equal(held?.from_ms, T0 + 3 * HOUR + 25 * 60_000);

    // Advance the head, then resume with a new writer. The latest whole
    // bins take priority even with older trades still to recover.
    await coverChain("account_events", FIRST, FIRST + 1649);
    await trade(FIRST + 1500, 0, "StakeAdded", 7, 30e9, 50e9);
    const resumed = createPgMarketStore(source(db, "market"));
    const live = await resumed.buildCandles5m(oneSlice);
    assert.equal(live.built, 12);
    assert.equal(live.rows, 1);
    const extended = await resumed.coverage("candles_5m");
    assert.equal(extended?.from_ms, held?.from_ms);
    assert.equal(extended?.until_ms, T0 + 5 * HOUR + 25 * 60_000);

    const earlier = await resumed.buildCandles5m({ sliceHours: 1, now });
    assert.equal(earlier.built, 40);
    assert.equal(earlier.rows, 1);
    const whole = await resumed.coverage("candles_5m");
    assert.equal(whole?.from_ms, T0 + 5 * 60_000);
    assert.equal(whole?.until_ms, extended?.until_ms);
    assert.equal((await resumed.buildCandles5m(oneSlice)).built, 0);
    const rows = await resumed.candles(7, {
      bucketMs: 5 * 60_000,
      sinceMs: T0,
    });
    assert.deepEqual(
      rows.map((row) => [row.bucket_start, row.event_count]),
      [
        [T0 + 5 * HOUR, 1],
        [T0 + 4 * HOUR, 1],
        [T0 + HOUR, 1],
      ],
    );
    assert.equal(await resumed.coverage("candles"), null);
  });

  test("the newest whole five minutes is served, and each run adds only the bins the core finished", async () => {
    await chainCore(1650);
    await coverChain("blocks", FIRST, FIRST + 1649);
    await coverChain("account_events", FIRST, FIRST + 1349);
    // 04:22, inside the newest whole five minutes (04:20 to 04:25), which the
    // hourly table, whole to 04:00, does not reach.
    await trade(FIRST + 1310, 1, "StakeAdded", 7, 50e9, 100e9);
    const market = createPgMarketStore(source(db, "market"));
    await market.buildCandles5m({ now: () => T0 + 5 * HOUR });
    await market.buildCandles({ now: () => T0 + 5 * HOUR });
    assert.equal((await market.coverage("candles"))?.until_ms, T0 + 4 * HOUR);
    const [newest] = await market.candles(7, {
      bucketMs: 5 * 60_000,
      sinceMs: T0,
    });
    assert.equal(newest.bucket_start, T0 + 4 * HOUR + 20 * 60_000);
    assert.equal(Number(newest.close), 0.5);

    // The core moves to 04:34:48: one more bin (04:25 to 04:30) is whole, and
    // the run builds that bin alone.
    await coverChain("account_events", FIRST, FIRST + 1374);
    const next = await market.buildCandles5m({ now: () => T0 + 5 * HOUR });
    assert.equal(next.built, 1);
    const moved = await market.coverage("candles_5m");
    assert.equal(moved?.from_ms, T0 + 5 * 60_000);
    assert.equal(moved?.until_ms, T0 + 4 * HOUR + 30 * 60_000);
  });
});

describe("the market build's edges", () => {
  test("no whole hour: a core range inside one hour, or a first block with no time", async () => {
    await chainCore(400);
    await coverChain("blocks", FIRST, FIRST + 399);
    // 00:00:00 to 00:59:48 is one partial hour.
    await coverChain("account_events", FIRST, FIRST + 299);
    const market = createPgMarketStore(source(db, "market"));
    assert.equal((await market.buildCandles()).reason, "no_whole_hour");
    // A first block the core holds no time for.
    await coverChain("account_events", FIRST - 5, FIRST + 399);
    assert.equal((await market.buildCandles()).reason, "no_whole_hour");
  });

  test("a first block the protocol gives no time, as genesis, is timed from the first block after it", async () => {
    // The core holds a block before 00:00Z with no time, the way it holds
    // block 0, then 1,650 timed blocks from 00:00Z.
    await chainCore(1650);
    await db.query(
      `INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, produced_at,
         extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
       VALUES ('finney', $1, sha256('genesis'::bytea), 497, NULL, 0, 0, 0, 0, now())`,
      [FIRST - 1],
    );
    await coverChain("blocks", FIRST - 1, FIRST + 1649);
    await coverChain("account_events", FIRST - 1, FIRST + 1349);
    await trade(FIRST + 310, 1, "StakeAdded", 7, 50e9, 100e9);
    const market = createPgMarketStore(source(db, "market"));
    const outcome = await market.buildCandles();
    // 00:00Z's block begins the first timed hour, so 01:00 to 04:00 are whole.
    assert.equal(outcome.reason, undefined);
    assert.equal(outcome.built, 3);
    const coverage = await market.coverage("candles");
    assert.equal(coverage?.from_ms, T0 + HOUR);
    assert.equal(coverage?.until_ms, T0 + 4 * HOUR);
    const rows = await market.candles(7, { bucketMs: HOUR, sinceMs: T0 });
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].bucket_start), T0 + HOUR);
  });

  test("hours a stalled chain made no block in are covered, and the build moves on", async () => {
    await chainCore(1);
    // One block at 00:00 and the next at 04:30: three whole empty hours.
    await db.query(
      `INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, produced_at,
         extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
       VALUES ('finney', $1, sha256('stall'::bytea), 497, to_timestamp($2 / 1000.0), 0, 0, 0, 0, now())`,
      [FIRST + 1, T0 + 4.5 * HOUR],
    );
    await coverChain("blocks", FIRST, FIRST + 1);
    await coverChain("account_events", FIRST, FIRST + 1);
    const market = createPgMarketStore(source(db, "market"));
    const outcome = await market.buildCandles({ sliceHours: 1 });
    assert.equal(outcome.built, 3);
    assert.equal(outcome.rows, 0);
    const coverage = await market.coverage("candles");
    assert.equal(coverage?.from_ms, T0 + HOUR);
    assert.equal(coverage?.until_ms, T0 + 4 * HOUR);
  });

  test("feeds: no event coverage is a reason; a grown range is built forward", async () => {
    await chainCore(400);
    const market = createPgMarketStore(source(db, "market"));
    assert.equal((await market.buildTaoUsdFeeds()).reason, "no_chain_coverage");
    await coverChain("events", FIRST, FIRST + 99);
    await feed(FIRST + 150, "186000000000");
    await market.buildTaoUsdFeeds();
    assert.deepEqual(
      (await market.coverage("tao_usd_feeds"))?.complete_through,
      String(FIRST + 99),
    );
    await coverChain("events", FIRST, FIRST + 399);
    const forward = await market.buildTaoUsdFeeds({ sliceBlocks: 100 });
    assert.equal(forward.built, 300);
    assert.equal(forward.rows, 1);
  });

  test("an accepted price never passes u64, an empty capture writes nothing, and bad inputs are refused", async () => {
    const max = (1n << 64n) - 1n;
    assert.equal(
      acceptedAfter(
        { fedAt: 0, feed: max, accepted: max - 1n },
        1_000_000,
        max,
      ),
      max,
    );
    const market = createPgMarketStore(source(db, "market"));
    assert.equal(await market.writePoolSamples(1, 1, []), 0);
    assert.equal(
      await market.writeTaoUsd({
        block_number: 1,
        observed_at: 1_796_000_000_000,
        usd_per_tao: 186.5,
        price_basis: "wrapped_onchain_median",
        eth_usd: null,
        pool_count: 1,
        pools: [],
      }),
      true,
    );
    await assert.rejects(
      market.candles(-1, { bucketMs: HOUR, sinceMs: T0 }),
      /subnet identity/,
    );
    await assert.rejects(
      market.flow(70_000, { sinceMs: T0, untilMs: T0 + HOUR }),
      /subnet identity/,
    );
  });
});

describe("the validity-range writer's own rules", () => {
  test("a bigint value, and a column that is not a name refused before any SQL", async () => {
    const { writeValidityRanges } = await import("../src/validity-ranges.ts");
    await db.exec(
      "CREATE TABLE state.example (netuid integer, valid_from bigint, valid_to bigint, " +
        "amount bigint, PRIMARY KEY (netuid, valid_from))",
    );
    const family = {
      family: "example",
      table: "example",
      keys: [{ name: "netuid", type: "integer" as const }],
      values: [{ name: "amount", type: "bigint" as const }],
    };
    const src = source(db, "state");
    assert.deepEqual(
      await src.transaction((tx) =>
        writeValidityRanges(tx, family, 5, [
          { netuid: 1, amount: "9007199254740993" },
        ]),
      ),
      { closed: 0, opened: 1 },
    );
    const [row] = (
      await db.query<{ amount: string }>(
        "SELECT amount::text FROM state.example",
      )
    ).rows;
    assert.equal(row.amount, "9007199254740993");
    await assert.rejects(
      src.transaction((tx) =>
        writeValidityRanges(
          tx,
          { ...family, table: "example; DROP TABLE x" },
          6,
          [],
        ),
      ),
      /is not a name/,
    );
  });
});

describe("the typed stores' own edges", () => {
  test("a subnet identity out of range is refused, services sort by hotkey, and no observation anywhere is null", async () => {
    await chainCore(10);
    const { createTypedEconomicsStores } =
      await import("../src/typed-economics-stores.ts");
    const stores = createTypedEconomicsStores(source(db, "market"));
    await assert.rejects(stores.gamma.latest(65_536), /subnet identity/);
    assert.equal(await stores.services.observedAt?.(), null);
    const gamma = createPgGammaStateStore(source(db, "state"));
    const key = (byte: number) =>
      encodeAccountId32(new Uint8Array(32).fill(byte))!;
    await gamma.write({
      block: 9,
      observedAtMs: 1_796_000_000_000,
      network: null,
      deposits: null,
      spent: null,
      services: [0x99, 0x11, 0x55, 0x11].slice(0, 3).map((byte) => ({
        netuid: 4,
        hotkey: key(byte),
        url: `https://example.org/${byte}`,
      })),
    });
    const hotkeys = (await stores.services.rows(4)).map((row) => row.hotkey);
    assert.deepEqual(hotkeys, [...hotkeys].sort());
    assert.equal(hotkeys.length, 3);
  });
});

describe("migration 0078 after 0077", () => {
  test("each adds its families to the watermark's check, and drops none of the other's", async () => {
    const fresh = new PGlite();
    for (const file of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0074_market.sql",
      "0077_state_storage_values.sql",
      "0078_market_economics.sql",
      "0133_basket_targets_count.sql",
    ])
      await fresh.exec(migration(file));
    for (const family of [
      "gamma_spent",
      "storage_values",
      "account_info",
      "basket_holdings",
      "mech_weight_delegates",
    ])
      await fresh.query(
        "INSERT INTO state.observations (family, block_number, observed_at) VALUES ($1, 1, now())",
        [family],
      );
    await assert.rejects(
      fresh.query(
        "INSERT INTO state.observations (family, block_number, observed_at) VALUES ('nothing', 1, now())",
      ),
    );
    // Written back as literals, which a later migration reading either form
    // still finds whole.
    const [{ definition }] = (
      await fresh.query<{ definition: string }>(
        "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint " +
          "WHERE conname = 'observations_family_check'",
      )
    ).rows;
    assert.match(definition, /'storage_values'::text/);
    assert.match(definition, /'mech_weight_delegates'::text/);
  });
});

describe("migration 0078: chain samples, baskets and the new ranges", () => {
  const T = 1_796_000_000_000;
  const HASH = "0x" + "ab".repeat(32);
  const chainSample = {
    block_hash: HASH,
    spec_version: 497,
    total_issuance: "11782942036167102",
    total_stake: "7493988348477924",
    block_emission: "1000000000",
    tao_weight: "3320413933267719290",
    moving_alpha: "0.0002999999560415744781494140625",
    root_basket_nav: "43446733987608",
    bag_index:
      "0.8458245999952970054533256394346807383044506423175334930419921875",
    stake_index: "1",
    basket_trading_enabled: true,
    network_registration_cost: "157023008329",
    network_min_lock_cost: "1000000000",
    network_last_lock_cost: "131361833096",
    network_lock_reduction_interval: "28800",
    tao_flow_cutoff: "-0.5",
    flow_norm_exponent: "1",
    flow_ema_smoothing_factor: "29597889189277",
    emission_bar_rank: "48",
    subnet_emission_weights_rate_limit: "360",
    tao_in_refund_deployment_block: "8334450",
    basket_trade_max_slippage_bps: "500",
    basket_trade_refill_blocks: "7200",
    basket_trade_price_reference_mode: "StrictestEmaAndSpot",
    next_subnet_lease_id: null,
    total_networks: "143",
  };
  const key = (byte: number) =>
    encodeAccountId32(new Uint8Array(32).fill(byte))!;
  const fund = (byte: number, nav: string) => ({
    hotkey: key(byte),
    nav_tao: nav,
    spot_nav_tao: nav,
    shares: "18446744073709551615",
    deposited_tao: "5",
    redeemed_tao: "1",
    holdings_count: 2,
    spot_price: "0.5",
    display_price:
      "0.95833333333333335104196881726323908878839574754238128662109375",
    stake_price: "1",
    staker_yield: "0",
    staker_twr: "1",
    display_shares: "384",
    first_block: "8767561",
    provisional: false,
    trading_frozen: byte === 0x22,
    // A spec-448 summary's weight vector length; the other fund's runtime
    // has none.
    targets_count: byte === 0x22 ? 3 : null,
  });

  test("mark fills require an existing exact observation and preserve every stored reading", async () => {
    const market = createPgMarketStore(source(db, "market"));
    const read = {
      family: "chain-samples" as const,
      fill_missing: true as const,
      block_number: 9_626_000,
      block_hash: HASH,
      observed_at: T,
      sample: {
        spec_version: 600,
        root_basket_nav: "0",
        bag_index: chainSample.bag_index,
        stake_index: "0.25",
        basket_trading_enabled: false,
      },
    };
    assert.equal(await market.fillChainMarks(read), "conflict");
    const prior = {
      ...chainSample,
      spec_version: null,
      root_basket_nav: "0",
      bag_index: null,
      stake_index: null,
      basket_trading_enabled: false,
    };
    await market.writeChainSample(read.block_number, T, prior);
    for (const changed of [
      { sample: { ...read.sample, root_basket_nav: "88" } },
      { sample: { ...read.sample, basket_trading_enabled: true } },
      { observed_at: T + 1 },
      { block_hash: "0x" + "cd".repeat(32) },
      { block_number: 9_626_001 },
    ]) {
      assert.equal(
        await market.fillChainMarks({ ...read, ...changed }),
        "conflict",
      );
    }
    assert.deepEqual(await market.missingChainMarks(), [
      { block_number: read.block_number, block_hash: HASH },
    ]);
    assert.equal(await market.fillChainMarks(read), "filled");
    assert.equal(await market.fillChainMarks(read), "already_applied");
    assert.equal(
      await market.fillChainMarks({
        ...read,
        sample: { ...read.sample, spec_version: 509 },
      }),
      "conflict",
    );
    assert.equal(
      await market.fillChainMarks({
        ...read,
        sample: { ...read.sample, stake_index: "0.5" },
      }),
      "conflict",
    );
    assert.deepEqual(await market.missingChainMarks(), []);
    const rows = await db.query(
      "SELECT spec_version, root_basket_nav::text, bag_index::text, stake_index::text, basket_trading_enabled, total_stake::text FROM market.chain_samples",
    );
    assert.deepEqual(rows.rows, [
      {
        spec_version: 600,
        root_basket_nav: "0",
        bag_index: chainSample.bag_index,
        stake_index: "0.25",
        basket_trading_enabled: false,
        total_stake: chainSample.total_stake,
      },
    ]);
  });

  test("the mark backlog returns 24 identities at most and prioritizes daily closes", async () => {
    const market = createPgMarketStore(source(db, "market"));
    await db.query(
      "INSERT INTO market.chain_samples (block_number,block_hash,observed_at) SELECT i, decode(repeat('ab',32),'hex'), '2026-01-01 00:00:00Z'::timestamptz+i*interval '1 hour' FROM generate_series(1,48) i",
    );
    const rows = await market.missingChainMarks();
    assert.equal(rows.length, 24);
    assert.deepEqual(
      rows.slice(0, 3).map((row) => row.block_number),
      [48, 47, 23],
    );
    await db.query(
      "UPDATE market.chain_samples SET spec_version = 600 WHERE block_number = 47",
    );
    assert.deepEqual(
      (await market.missingChainMarks())
        .slice(0, 3)
        .map((row) => row.block_number),
      [48, 23, 46],
    );
  });

  test("a chain sample once a block, a basket sample once an hour, the newest holdings whole", async () => {
    const market = createPgMarketStore(source(db, "market"));
    // No capture yet: the basket routes decline.
    assert.equal(await market.baskets(), null);
    assert.equal(await market.basket("0x" + "22".repeat(32)), null);
    assert.equal(
      await market.writeChainSample(9_626_000, T, chainSample),
      true,
    );
    assert.equal(
      await market.writeChainSample(9_626_000, T, chainSample),
      false,
    );
    assert.equal(
      await market.writeBasketSamples(9_626_000, T, [
        fund(0x22, "368"),
        fund(0x33, "4749"),
      ]),
      2,
    );
    // Fifteen minutes later: inside the hour, nothing is written.
    assert.equal(
      await market.writeBasketSamples(9_626_075, T + 900_000, [
        fund(0x22, "1"),
      ]),
      0,
    );
    assert.equal(await market.writeBasketSamples(9_626_000, T, []), 0);
    // The producer's basket walk continues from the basket samples' own
    // range, which the pool samples' does not stand for.
    assert.deepEqual(await market.sampledRange("basket_samples"), {
      oldest_block: 9_626_000,
      newest_block: 9_626_000,
    });
    assert.equal(
      await market.replaceBasketHoldings(9_626_000, [
        {
          hotkey: key(0x22),
          netuid: 0,
          alpha: "100",
          spot_tao: "100",
          realizable_tao: "100",
        },
        {
          hotkey: key(0x22),
          netuid: 104,
          alpha: "80867",
          spot_tao: "368",
          realizable_tao: "360",
        },
      ]),
      2,
    );
    // An older capture changes nothing.
    assert.equal(await market.replaceBasketHoldings(9_625_000, []), 0);

    const listed = await market.baskets();
    assert.deepEqual(listed?.capture, {
      finalized_block: "9626000",
      finalized_block_hash: HASH,
      runtime_spec_version: 497,
      decoder_version: "metagraphed/chain-gamma-capture",
      accepted_at_ms: String(T),
      newest_chain_block: "9626000",
      // Written without a receipt: none is recorded, none is invented.
      funds_expected: null,
      funds_received: null,
      funds_priced: null,
      holdings_expected: null,
      holdings_received: null,
      pricing_pages: null,
    });
    assert.deepEqual(
      listed?.funds.map((f) => [f.hotkey, f.realizable_nav_rao]),
      [
        ["0x" + "33".repeat(32), "4749"],
        ["0x" + "22".repeat(32), "368"],
      ],
    );
    const [first] = listed!.funds;
    // U64F64 marks back to their raw bits, exactly.
    assert.equal(first.stake_price_q64_bits, "18446744073709551616");
    // 0.958333... is the U64F64 whose bits are 17,678,129,737,304,987,292.
    assert.equal(first.display_price_q64_bits, "17678129737304987292");
    assert.equal(first.provisional, 0);
    assert.equal(first.targets_count, null);
    assert.equal(listed!.funds[1].targets_count, 3);
    const one = await market.basket("0x" + "22".repeat(32));
    assert.deepEqual(
      one?.holdings.map((h) => [
        h.netuid,
        h.quantity_unit,
        h.realizable_value_rao,
      ]),
      [
        [0, "rao", "100"],
        [104, "alpha_atomic", "360"],
      ],
    );
    assert.deepEqual(one?.targets, []);
    assert.deepEqual(await market.basket("0x" + "44".repeat(32)), {
      capture: listed!.capture,
      fund: null,
      holdings: [],
      targets: [],
    });
    await assert.rejects(market.basket("5Fnot"), /basket identity/);
    await assert.rejects(
      market.writeBasketSamples(9_700_000, T, [
        { ...fund(0x22, "1"), hotkey: "5Fnot" },
      ]),
      /not SS58/,
    );
    assert.deepEqual(await market.sampledRange(), {
      oldest_block: null,
      newest_block: null,
    });
  });

  test("a capture's receipt is recorded with it, and a restart mid-capture leaves it whole or unwritten, the last whole one marked stale (#12019)", async () => {
    const market = createPgMarketStore(source(db, "market"));
    const holding = (byte: number, netuid: number, alpha: string) => ({
      hotkey: key(byte),
      netuid,
      alpha,
      spot_tao: "1",
      realizable_tao: "1",
    });
    const receipt = {
      funds_expected: 2,
      funds_priced: 1,
      holdings_expected: 2,
      pricing_pages: 1,
    };
    const capture = async () =>
      formatBasketCapture((await market.baskets())!.capture as never)!;
    await market.writeChainSample(9_626_000, T, chainSample);
    assert.equal(
      await market.writeBasketSamples(
        9_626_000,
        T,
        [fund(0x22, "368"), fund(0x33, "4749")],
        [holding(0x22, 104, "5"), holding(0x33, 7, "9")],
        receipt,
      ),
      4,
    );
    assert.deepEqual((await capture()).receipt, {
      funds_expected: 2,
      funds_received: 2,
      funds_priced: 1,
      holdings_expected: 2,
      holdings_received: 2,
      pricing_pages: 1,
      complete: true,
    });
    assert.equal((await capture()).stale, false);

    // The next pass, 700 blocks on: its chain sample lands, then the
    // process dies mid-capture (a holding the table refuses stands in for
    // the crash inside the transaction). Nothing of that capture is held.
    const next = 9_626_700;
    await market.writeChainSample(next, T + 8_400_000, chainSample);
    await assert.rejects(
      market.writeBasketSamples(
        next,
        T + 8_400_000,
        [fund(0x22, "400"), fund(0x33, "4800")],
        [holding(0x22, 104, "6"), holding(0x33, 7, "-1")],
        receipt,
      ),
    );
    const after = await capture();
    // The last whole capture still serves, with its own receipt, and says
    // it is stale against the chain sample that moved past it.
    assert.equal(after.finalized_block, "9626000");
    assert.equal(after.newest_chain_block, String(next));
    assert.equal(after.stale, true);
    assert.equal((after.receipt as { complete: boolean }).complete, true);
    const unreceipted = (
      await db.query<{ n: number }>(
        "SELECT count(*)::integer AS n FROM market.chain_samples " +
          "WHERE block_number = $1 AND basket_funds_received IS NULL",
        [next],
      )
    ).rows[0].n;
    assert.equal(unreceipted, 1);
    assert.equal(
      (
        await db.query<{ n: number }>(
          "SELECT count(*)::integer AS n FROM market.basket_samples WHERE block_number = $1",
          [next],
        )
      ).rows[0].n,
      0,
    );

    // The restarted process captures the same block whole.
    assert.equal(
      await market.writeBasketSamples(
        next,
        T + 8_400_000,
        [fund(0x22, "400"), fund(0x33, "4800")],
        [holding(0x22, 104, "6"), holding(0x33, 7, "9")],
        receipt,
      ),
      4,
    );
    const restarted = await capture();
    assert.equal(restarted.finalized_block, String(next));
    assert.equal(restarted.stale, false);
    assert.equal(
      (restarted.receipt as { funds_received: number }).funds_received,
      2,
    );
    // A replay of the same capture writes nothing and leaves the receipt.
    assert.equal(
      await market.writeBasketSamples(
        next,
        T + 8_400_000,
        [fund(0x22, "1")],
        [holding(0x22, 104, "1")],
        { ...receipt, funds_expected: 1 },
      ),
      0,
    );
    assert.deepEqual((await capture()).receipt, restarted.receipt);
  });

  test("a basket capture's funds and holdings commit as one generation (#12019)", async () => {
    const market = createPgMarketStore(source(db, "market"));
    const holding = (byte: number, netuid: number, alpha: string) => ({
      hotkey: key(byte),
      netuid,
      alpha,
      spot_tao: "1",
      realizable_tao: "1",
    });
    // Both tables written in one call: two samples and two holdings.
    assert.equal(
      await market.writeBasketSamples(
        9_626_000,
        T,
        [fund(0x22, "368"), fund(0x33, "4749")],
        [holding(0x22, 104, "5"), holding(0x33, 7, "9")],
      ),
      4,
    );
    const held = async () =>
      (
        await db.query<{ n: number; block: string | null }>(
          "SELECT count(*)::integer AS n, max(block_number)::text AS block " +
            "FROM market.basket_holdings_latest",
        )
      ).rows[0];
    assert.deepEqual(await held(), { n: 2, block: "9626000" });
    // Inside the hour nothing samples, so the holdings are not touched.
    assert.equal(
      await market.writeBasketSamples(
        9_626_075,
        T + 900_000,
        [fund(0x22, "1")],
        [holding(0x22, 104, "6")],
      ),
      0,
    );
    assert.deepEqual(await held(), { n: 2, block: "9626000" });
    // A holding the table refuses rolls the fund samples back with it: no
    // capture's funds are held without its holdings.
    await assert.rejects(
      market.writeBasketSamples(
        9_627_000,
        T + 3_600_000,
        [fund(0x22, "400")],
        [holding(0x22, 104, "-1")],
      ),
    );
    assert.deepEqual(await market.sampledRange("basket_samples"), {
      oldest_block: 9_626_000,
      newest_block: 9_626_000,
    });
    assert.deepEqual(await held(), { n: 2, block: "9626000" });
  });

  test("basket holdings and weight delegates as validity ranges", async () => {
    const gamma = createPgGammaStateStore(source(db, "state"));
    const base = {
      observedAtMs: T,
      network: null,
      deposits: null,
      spent: null,
      services: null,
    };
    assert.deepEqual(
      await gamma.write({
        ...base,
        block: 10,
        basketHoldings: [{ hotkey: key(0x22), netuid: 104, alpha: "80867" }],
        weightDelegates: [
          { mechanismIndex: 4096 + 12, hotkey: key(0x22), delegate: key(0x55) },
        ],
      }),
      { written: 2, opened: 2, closed: 0 },
    );
    assert.deepEqual(
      await gamma.write({
        ...base,
        block: 11,
        basketHoldings: [{ hotkey: key(0x22), netuid: 104, alpha: "90000" }],
        weightDelegates: [],
      }),
      { written: 2, opened: 1, closed: 2 },
    );
    const rows = (
      await db.query<{ alpha: string; valid_to: string | null }>(
        "SELECT alpha::text, valid_to::text FROM state.basket_holdings ORDER BY valid_from",
      )
    ).rows;
    assert.deepEqual(rows, [
      { alpha: "80867", valid_to: "11" },
      { alpha: "90000", valid_to: null },
    ]);
  });

  test("one fund's history: its own span, oldest first, marks exact (#12020)", async () => {
    const market = createPgMarketStore(source(db, "market"));
    const hex = (byte: number) => "0x" + byte.toString(16).repeat(32);
    assert.equal(await market.basketHistory(hex(0x22)), null);
    const end = 9_626_000;
    assert.equal(await market.writeChainSample(end, T, chainSample), true);
    // Hourly samples reaching an hour past the span; 0x33 stops a day early.
    await db.query(
      `INSERT INTO market.basket_samples (hotkey, block_number, observed_at,
         nav_tao, spot_nav_tao, shares, deposited_tao, redeemed_tao,
         holdings_count, display_price, staker_twr, first_block, provisional,
         trading_frozen)
       SELECT decode(h, 'hex'), b, to_timestamp(b), 1, 1, 1, 0, 0, 1,
         0.95833333333333335104196881726323908878839574754238128662109375,
         1 + b::numeric / 1048576, 8767561, false, false
       FROM (VALUES ('${"22".repeat(32)}', ${end}::bigint),
                    ('${"33".repeat(32)}', ${end - 7_200}::bigint)) AS f(h, newest),
         LATERAL generate_series(
           newest - ${BASKET_HISTORY_SPAN_BLOCKS + 300}, newest, 300) AS b`,
    );
    const history = await market.basketHistory(hex(0x22));
    assert.equal(history?.capture.finalized_block, String(end));
    const blocks = history!.points.map((p) => Number(p.block_number));
    assert.equal(blocks.length, BASKET_HISTORY_SPAN_BLOCKS / 300 + 1);
    assert.equal(blocks[0], end - BASKET_HISTORY_SPAN_BLOCKS);
    assert.equal(blocks.at(-1), end);
    assert.ok(blocks.every((b, i) => i === 0 || b > blocks[i - 1]!));
    const newest = history!.points.at(-1)!;
    assert.equal(newest.display_price_q64_bits, "17678129737304987292");
    // 1 + 9,626,000 / 2^20 as U64F64 bits: 2^64 + 9,626,000 * 2^44.
    assert.equal(
      newest.staker_twr_q64_bits,
      String((1n << 64n) + 9_626_000n * (1n << 44n)),
    );
    assert.equal(newest.first_block, "8767561");
    assert.equal(newest.provisional, 0);
    assert.equal(newest.trading_frozen, 0);
    assert.equal(newest.observed_at_ms, String(end * 1000));
    // Another fund's span ends at its own newest sample, not the capture's.
    const other = await market.basketHistory(hex(0x33));
    assert.equal(other?.points.at(-1)?.block_number, String(end - 7_200));
    assert.equal(
      other?.points[0]?.block_number,
      String(end - 7_200 - BASKET_HISTORY_SPAN_BLOCKS),
    );
    // A hotkey with no sample is a capture with no points.
    assert.deepEqual((await market.basketHistory(hex(0x44)))?.points, []);
    await assert.rejects(market.basketHistory("5Fnot"), /basket identity/);
  });
});

describe("migration 0079: the TAO/USD index read from market.tao_usd", () => {
  async function withApp() {
    const fresh = new PGlite();
    await fresh.exec("CREATE SCHEMA app");
    const table = migration("0012_economic_history.sql").match(
      /CREATE TABLE app\.tao_usd_index \([\s\S]*?\n\);/,
    );
    assert.ok(table);
    await fresh.exec(table[0]);
    for (const file of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0074_market.sql",
    ])
      await fresh.exec(migration(file));
    return fresh;
  }

  test("copies every reading the typed constraints admit, and the view answers in the readers' shape", async () => {
    const fresh = await withApp();
    await fresh.exec(`
      INSERT INTO app.tao_usd_index (block_number, observed_at, usd_per_tao, price_basis,
        eth_usd, pool_count, pools) VALUES
        (100, 1796000000123, 412.25, 'wrapped_onchain_median', 3100.5, 2, '[{"address":"0xa"}]'),
        (101, 1796000012000, NULL, 'insufficient_pools', 0, 0, 'not json'),
        (102, 1796000024000, 0, 'wrapped_onchain_median', NULL, 1, '{}'),
        (103, 1796000036000, 413, 'wrapped_onchain_median', NULL, 1, '{"a":1}');
      INSERT INTO market.tao_usd (eth_block, observed_at, usd_per_tao, price_basis, eth_usd,
        pool_count, pools) VALUES
        (100, to_timestamp(1796000000.123), 999, 'wrapped_onchain_median', NULL, 1, '[]');`);
    await fresh.exec(migration("0079_tao_usd_typed_reads.sql"));
    const rows = (
      await fresh.query<Record<string, unknown>>(
        "SELECT block_number, observed_at, usd_per_tao, price_basis, eth_usd, pool_count, pools " +
          "FROM market.tao_usd_index ORDER BY observed_at DESC",
      )
    ).rows;
    // The zero price (102) is no reading; the row already typed (100) keeps
    // the tick's own write; unusable pools become an empty array.
    assert.deepEqual(
      rows.map((r) => [
        Number(r.block_number),
        Number(r.observed_at),
        r.usd_per_tao,
        r.price_basis,
        r.eth_usd,
        Number(r.pool_count),
        r.pools,
      ]),
      [
        [103, 1796000036000, 413, "wrapped_onchain_median", null, 1, "[]"],
        [101, 1796000012000, null, "insufficient_pools", null, 0, "[]"],
        [100, 1796000000123, 999, "wrapped_onchain_median", null, 1, "[]"],
      ],
    );
  });

  test("the readers' window and newest-first reads use the expression index", async () => {
    const fresh = await withApp();
    await fresh.exec(migration("0079_tao_usd_typed_reads.sql"));
    await fresh.exec(`
      INSERT INTO market.tao_usd (eth_block, observed_at, usd_per_tao, price_basis, pool_count, pools)
      SELECT b, to_timestamp(1796000000 + b * 12), 400, 'wrapped_onchain_median', 1, '[]'
      FROM generate_series(1, 5000) b;
      ANALYZE market.tao_usd;`);
    const plan = (
      await fresh.query<{ "QUERY PLAN": string }>(
        "EXPLAIN SELECT block_number, observed_at, usd_per_tao FROM market.tao_usd_index " +
          "WHERE observed_at >= $1 ORDER BY observed_at DESC LIMIT 2000",
        [1796000000000 + 4900 * 12000],
      )
    ).rows
      .map((r) => r["QUERY PLAN"])
      .join("\n");
    assert.match(plan, /tao_usd_observed_ms/);
  });
});

describe("migration 0090: app.tao_usd_index becomes the view of market.tao_usd", () => {
  async function swapped(before: string) {
    const fresh = new PGlite();
    await fresh.exec(migration("0040_native_export_revisions.sql"));
    const table = migration("0012_economic_history.sql").match(
      /CREATE TABLE app\.tao_usd_index \([\s\S]*?\n\);/,
    );
    assert.ok(table);
    await fresh.exec(table[0]);
    for (const file of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0074_market.sql",
      "0079_tao_usd_typed_reads.sql",
    ])
      await fresh.exec(migration(file));
    await fresh.exec(`
      INSERT INTO app.native_export_revisions (family, revision) VALUES ('tao_usd_index', 5);
      CREATE TRIGGER native_export_revision
        BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON app.tao_usd_index
        FOR EACH STATEMENT EXECUTE FUNCTION app.native_export_bump('tao_usd_index');`);
    await fresh.exec(before);
    const columns = async () =>
      (
        await fresh.query<{ name: string; type: string }>(
          "SELECT attname AS name, format_type(atttypid, atttypmod) AS type FROM pg_attribute " +
            "WHERE attrelid = 'app.tao_usd_index'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
        )
      ).rows;
    const shape = await columns();
    await fresh.exec(migration("0090_tao_usd_index_view.sql"));
    return { fresh, shape, after: await columns() };
  }
  const revision = async (db: PGlite) =>
    Number(
      (
        await db.query<{ revision: string }>(
          "SELECT revision::text FROM app.native_export_revisions WHERE family = 'tao_usd_index'",
        )
      ).rows[0]!.revision,
    );

  test("copies what only the old table holds, keeps every column's type, and is a security_invoker view", async () => {
    const { fresh, shape, after } = await swapped(`
      INSERT INTO app.tao_usd_index (block_number, observed_at, usd_per_tao, price_basis,
        eth_usd, pool_count, pools) VALUES
        (200, 1796000000500, 410.5, 'wrapped_onchain_median', 3000.25, 2, '[{"address":"0xb"}]'),
        (201, 1796000012000, -1, 'wrapped_onchain_median', NULL, 1, '[]');
      INSERT INTO market.tao_usd (eth_block, observed_at, usd_per_tao, price_basis, eth_usd,
        pool_count, pools) VALUES
        (199, to_timestamp(1795999988.000), 409, 'wrapped_onchain_median', NULL, 1, '[]');`);
    assert.deepEqual(after, shape);
    const kind = (
      await fresh.query<{ relkind: string; options: string[] | null }>(
        "SELECT relkind::text, reloptions AS options FROM pg_class WHERE oid = 'app.tao_usd_index'::regclass",
      )
    ).rows[0]!;
    assert.equal(kind.relkind, "v");
    assert.deepEqual(kind.options, ["security_invoker=true"]);
    const rows = (
      await fresh.query<Record<string, unknown>>(
        "SELECT block_number, observed_at, usd_per_tao, eth_usd, pools FROM app.tao_usd_index ORDER BY observed_at",
      )
    ).rows.map((r) => [
      Number(r.block_number),
      Number(r.observed_at),
      r.usd_per_tao,
      r.eth_usd,
      r.pools,
    ]);
    // The refused price (201) is no reading; the old table's own reading
    // (200) is copied, its stamp to the millisecond.
    assert.deepEqual(rows, [
      [199, 1795999988000, 409, null, "[]"],
      [200, 1796000000500, 410.5, 3000.25, '[{"address": "0xb"}]'],
    ]);
  });

  test("moves the export's revision owner to market.tao_usd and the family to a new revision", async () => {
    const { fresh } = await swapped("");
    assert.equal(await revision(fresh), 6);
    const trigger = (
      await fresh.query<{ tgtype: number; args: string }>(
        "SELECT t.tgtype, encode(t.tgargs, 'escape') AS args FROM pg_trigger t " +
          "WHERE t.tgrelid = 'market.tao_usd'::regclass AND t.tgname = 'native_export_revision'",
      )
    ).rows[0]!;
    assert.equal(trigger.tgtype, 62);
    assert.equal(trigger.args, "tao_usd_index\\000");
    await fresh.exec(`
      INSERT INTO market.tao_usd (eth_block, observed_at, usd_per_tao, price_basis, pool_count, pools)
      VALUES (300, now(), 400, 'wrapped_onchain_median', 1, '[]')`);
    assert.equal(await revision(fresh), 7);
    // The view takes no insert: the old write would fail, which is why the
    // tick writes the typed series alone.
    await assert.rejects(
      fresh.exec(`
        INSERT INTO app.tao_usd_index (block_number, observed_at, usd_per_tao, price_basis,
          eth_usd, pool_count, pools) VALUES (301, 1, 1, 'wrapped_onchain_median', NULL, 1, '[]')`),
    );
  });
});

describe("migration 0080: the pool half of the daily snapshots", () => {
  const DAY = Date.UTC(2026, 10, 30);
  const sample = (netuid: number, moving: string, tao: string) => ({
    netuid,
    tao_in: tao,
    alpha_in: "2",
    alpha_out: "3",
    price: "7631921",
    moving_price: moving,
    balancer_tao: "0",
    balancer_alpha: "0",
    fee_rate: 33,
    alpha_issuance: "100",
    alpha_burned: "10",
    alpha_recycled: "1",
    gamma_enabled: null,
    gamma_price: null,
    gamma_pending: null,
    gamma_unconverted: null,
    gamma_whitelisted: null,
    ...ECONOMICS,
  });

  test("copies the app table's pool columns in atomic units, then a sample of the day replaces them", async () => {
    const fresh = new PGlite();
    await appSnapshots(fresh);
    await fresh.exec(`
      INSERT INTO app.subnet_snapshots (netuid, snapshot_date, captured_at, alpha_price_tao,
        emission_share, tao_in_pool_tao, alpha_in_pool, subnet_volume_tao, excess_tao,
        validator_count, pipeline_block) VALUES
        (7, '2026-11-29', ${DAY - 3_600_000}, 0.025, 0.4, 1234.5, 2.000000001, 9.9e12, -1, 64, 900),
        (8, '2026-11-29', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 64, NULL),
        (9, 'not a day', NULL, 1, NULL, NULL, NULL, NULL, NULL, NULL, NULL);`);
    for (const file of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0074_market.sql",
      "0078_market_economics.sql",
      "0133_basket_targets_count.sql",
      "0143_market_registration_samples.sql",
      "0080_market_pool_days.sql",
    ])
      await fresh.exec(migration(file));
    const copied = (
      await fresh.query<Record<string, unknown>>(
        "SELECT netuid, day::text AS day, block_number, sampled, alpha_price, emission_share, " +
          "tao_in::text, alpha_in::text, volume::text, excess_tao FROM market.pool_days",
      )
    ).rows;
    // Only subnet 7 carried a pool value; a volume past i64 rao and a
    // negative excess are no atomic value.
    assert.deepEqual(copied, [
      {
        netuid: 7,
        day: "2026-11-29",
        block_number: 900,
        sampled: false,
        alpha_price: 0.025,
        emission_share: 0.4,
        tao_in: "1234500000000",
        alpha_in: "2000000001",
        volume: null,
        excess_tao: null,
      },
    ]);
    const store = createPgMarketStore(source(fresh, "market"));
    await store.writePoolSamples(800, DAY - 1_800_000, [
      sample(7, "0.5", "100"),
      sample(0, "1.5", "300"),
    ]);
    const rows = async () =>
      (
        await fresh.query<Record<string, unknown>>(
          "SELECT netuid, day::text AS day, block_number, sampled, alpha_price, " +
            "emission_share, tao_in::text FROM market.pool_days ORDER BY netuid, day",
        )
      ).rows;
    // An older block than the copied row's pinned read still replaces it.
    assert.deepEqual(await rows(), [
      {
        netuid: 0,
        day: "2026-11-29",
        block_number: 800,
        sampled: true,
        alpha_price: 1.5,
        emission_share: 0.75,
        tao_in: "300",
      },
      {
        netuid: 7,
        day: "2026-11-29",
        block_number: 800,
        sampled: true,
        alpha_price: 0.5,
        emission_share: 0.25,
        tao_in: "100",
      },
    ]);
    // An older sampled block of the same day leaves the newer; a newer one
    // replaces it; the next day is its own row.
    await store.writePoolSamples(700, DAY - 3_000_000, [sample(7, "9", "1")]);
    await store.writePoolSamples(810, DAY - 60_000, [sample(7, "2", "200")]);
    await store.writePoolSamples(820, DAY + 60_000, [sample(7, "3", "300")]);
    assert.deepEqual(await rows(), [
      {
        netuid: 0,
        day: "2026-11-29",
        block_number: 800,
        sampled: true,
        alpha_price: 1.5,
        emission_share: 0.75,
        tao_in: "300",
      },
      {
        netuid: 7,
        day: "2026-11-29",
        block_number: 810,
        sampled: true,
        alpha_price: 2,
        emission_share: 1,
        tao_in: "200",
      },
      {
        netuid: 7,
        day: "2026-11-30",
        block_number: 820,
        sampled: true,
        alpha_price: 3,
        emission_share: 1,
        tao_in: "300",
      },
    ]);
  });
});

describe("migration 0085: the rest of the daily snapshots, typed", () => {
  async function withSnapshots() {
    const fresh = new PGlite();
    await appSnapshots(fresh);
    await fresh.exec(`
      INSERT INTO app.subnet_snapshots (netuid, snapshot_date, captured_at,
        completeness_score, surface_count, validator_count, miner_count,
        total_stake_tao, miner_burned_fraction, emission_enabled,
        first_emission_block, pipeline_block, pipeline_block_hash, alpha_price_tao)
      VALUES
        (7, '2026-11-29', 1796000000000, 80, 3, 64, 192, 1234.5, 0.25, true, 100,
          900, '0x${"ab".repeat(32)}', 0.02),
        (7, '2026-11-30', NULL, NULL, -1, NULL, NULL, -5, 2, NULL, NULL,
          901, 'not a hash', NULL),
        (8, '2026-02-30', 1796000000000, 1, 1, 1, 1, 1, 0, false, 1, NULL, NULL, NULL);`);
    for (const file of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0074_market.sql",
      "0078_market_economics.sql",
      "0133_basket_targets_count.sql",
      "0143_market_registration_samples.sql",
      "0080_market_pool_days.sql",
      "0085_subnet_days.sql",
    ])
      await fresh.exec(migration(file));
    return fresh;
  }

  test("copies each half of every well-formed day, refusing what no typed column admits", async () => {
    const fresh = await withSnapshots();
    const state = (
      await fresh.query<Record<string, unknown>>(
        "SELECT netuid, day::text AS day, validator_count, miner_count, total_stake::text, " +
          "miner_burned_fraction, emission_enabled, first_emission_block::text, " +
          "pipeline_block::text, pipeline_block_hash FROM state.subnet_days ORDER BY day",
      )
    ).rows;
    // 2026-02-30 is no day; a hash that is not one drops its block with it.
    assert.deepEqual(state, [
      {
        netuid: 7,
        day: "2026-11-29",
        validator_count: 64,
        miner_count: 192,
        total_stake: "1234500000000",
        miner_burned_fraction: 0.25,
        emission_enabled: true,
        first_emission_block: "100",
        pipeline_block: "900",
        pipeline_block_hash: "0x" + "ab".repeat(32),
      },
      {
        netuid: 7,
        day: "2026-11-30",
        validator_count: null,
        miner_count: null,
        total_stake: null,
        miner_burned_fraction: null,
        emission_enabled: null,
        first_emission_block: null,
        pipeline_block: null,
        pipeline_block_hash: null,
      },
    ]);
    const registry = (
      await fresh.query<Record<string, unknown>>(
        "SELECT day::text AS day, completeness_score::text, surface_count::text " +
          "FROM app.subnet_registry_days ORDER BY day",
      )
    ).rows;
    assert.deepEqual(registry, [
      { day: "2026-11-29", completeness_score: "80", surface_count: "3" },
      { day: "2026-11-30", completeness_score: null, surface_count: null },
    ]);
  });

  test("the snapshot sync writes the typed halves, and its pool half never replaces a sample", async () => {
    const fresh = await withSnapshots();
    const { createPgObservations } = await import("../src/observations-pg.ts");
    const { upsertSubnetSnapshotsToNeon } =
      await import("../src/observations-neon.ts");
    const native = createPgObservations({
      transaction: (callback: (scope: never) => Promise<unknown>) =>
        fresh.transaction(async (tx) =>
          callback({
            run: async (text: string, values?: unknown[]) => {
              await tx.query(text, values);
              return { changes: 0 };
            },
            first: async () => null,
            query: async <Row>(text: string, values?: unknown[]) =>
              (await tx.query<Row>(text, values)).rows,
          } as never),
        ),
    } as never);
    const market = createPgMarketStore(source(fresh, "market"));
    await market.writePoolSamples(950, Date.UTC(2026, 10, 30, 1), [
      {
        netuid: 8,
        tao_in: "5",
        alpha_in: "6",
        alpha_out: "7",
        price: "1",
        moving_price: "0.5",
        balancer_tao: "0",
        balancer_alpha: "0",
        fee_rate: 33,
        alpha_issuance: "1",
        alpha_burned: "0",
        alpha_recycled: "0",
        gamma_enabled: null,
        gamma_price: null,
        gamma_pending: null,
        gamma_unconverted: null,
        gamma_whitelisted: null,
        ...ECONOMICS,
      },
    ]);
    const row = (netuid: number) => ({
      netuid,
      snapshot_date: "2026-11-30",
      captured_at: 1796090000000,
      completeness_score: 90,
      surface_count: 4,
      validator_count: 10,
      miner_count: 20,
      total_stake_tao: 2.5,
      alpha_price_tao: 0.03,
      tao_in_pool_tao: 1.5,
      emission_enabled: 1,
      pipeline_block: 960,
      pipeline_block_hash: "0x" + "cd".repeat(32),
    });
    assert.deepEqual(
      await upsertSubnetSnapshotsToNeon(native, [row(7), row(8)]),
      { ok: true },
    );
    const days = (
      await fresh.query<Record<string, unknown>>(
        "SELECT s.netuid, s.validator_count, s.total_stake::text, s.emission_enabled, " +
          "r.completeness_score::text, p.sampled, p.alpha_price, p.tao_in::text " +
          "FROM state.subnet_days s JOIN app.subnet_registry_days r USING (netuid, day) " +
          "JOIN market.pool_days p USING (netuid, day) WHERE day = '2026-11-30' ORDER BY netuid",
      )
    ).rows;
    assert.deepEqual(days, [
      {
        netuid: 7,
        validator_count: 10,
        total_stake: "2500000000",
        emission_enabled: true,
        completeness_score: "90",
        sampled: false,
        alpha_price: 0.03,
        tao_in: "1500000000",
      },
      // Subnet 8's day holds a sample, which the sync's reading never replaces.
      {
        netuid: 8,
        validator_count: 10,
        total_stake: "2500000000",
        emission_enabled: true,
        completeness_score: "90",
        sampled: true,
        alpha_price: 0.5,
        tao_in: "5",
      },
    ]);
  });
});

describe("migration 0087: app.subnet_snapshots, a view of its typed tables", () => {
  const EXPORT_FAMILY = "subnet_snapshots";
  // Every legacy column, filled with values a rao holds exactly.
  const LEGACY = `
    INSERT INTO app.subnet_snapshots VALUES
      (7, '2026-11-28', 80, 3, 2, 1, 4, 1795900000123, 64, 192, 1234.5, 0.02,
       0.125, 1.5, 2.25, 3, 4.5, 0.75, 0.5, 0.25, 0.125, 0.25, true, false,
       100, 900, '0x${"ab".repeat(32)}'),
      (7, '2026-11-29', NULL, NULL, NULL, NULL, NULL, 1795990000000, NULL,
       NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
       NULL, NULL, NULL, NULL, NULL, NULL),
      (8, '2026-11-29', 1, 0, 0, 0, 0, 1795990000000, 1, 2, 0, 1, 1, 0, 0, 0,
       0, 0, 0, 0, 0, 0, false, true, 0, 0, '0x${"cd".repeat(32)}');`;
  const columns = async (db: PGlite) =>
    (
      await db.query<{ name: string; type: string }>(
        "SELECT attname AS name, format_type(atttypid, atttypmod) AS type FROM pg_attribute " +
          "WHERE attrelid = 'app.subnet_snapshots'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
      )
    ).rows;
  const rows = async (db: PGlite) =>
    (
      await db.query(
        "SELECT * FROM app.subnet_snapshots ORDER BY snapshot_date, netuid",
      )
    ).rows;
  const revisions = async (db: PGlite) =>
    Object.fromEntries(
      (
        await db.query<{ family: string; revision: string }>(
          "SELECT family, revision::text FROM app.native_export_revisions ORDER BY family",
        )
      ).rows.map((row) => [row.family, Number(row.revision)]),
    );

  async function typed(legacy = LEGACY, beforeView = "") {
    const fresh = new PGlite();
    await appSnapshots(fresh);
    await fresh.exec(legacy);
    // The export's revision owner as migrations 0040 and 0041 leave it.
    await fresh.exec(migration("0040_native_export_revisions.sql"));
    await fresh.exec(`
      INSERT INTO app.native_export_revisions (family, revision)
      VALUES ('${EXPORT_FAMILY}', 5), ('${EXPORT_FAMILY}/2026-11-28', 0);`);
    for (const file of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0074_market.sql",
      "0078_market_economics.sql",
      "0133_basket_targets_count.sql",
      "0143_market_registration_samples.sql",
      "0080_market_pool_days.sql",
      "0085_subnet_days.sql",
    ])
      await fresh.exec(migration(file));
    if (beforeView) await fresh.exec(beforeView);
    return fresh;
  }

  test("answers every column, type and row the app table held", async () => {
    const fresh = await typed();
    const before = { columns: await columns(fresh), rows: await rows(fresh) };
    await fresh.exec(migration("0087_subnet_snapshots_view.sql"));
    assert.equal(
      (
        await fresh.query<{ kind: string }>(
          "SELECT relkind::text AS kind FROM pg_class WHERE oid = 'app.subnet_snapshots'::regclass",
        )
      ).rows[0]!.kind,
      "v",
    );
    assert.deepEqual(await columns(fresh), before.columns);
    assert.deepEqual(await rows(fresh), before.rows);
  });

  test("catches up a day only the app table was written for, and never replaces a pool sample", async () => {
    // After 0080 and 0085 copied the table, an older image kept writing it
    // alone: a newer reading of subnet 7's day, and a day of its own.
    const fresh = await typed(
      LEGACY,
      `UPDATE app.subnet_snapshots SET captured_at = 1795999999000,
         validator_count = 65, completeness_score = 81, tao_in_pool_tao = 9
       WHERE netuid = 7 AND snapshot_date = '2026-11-28';
       INSERT INTO app.subnet_snapshots (netuid, snapshot_date, captured_at,
         miner_count, alpha_price_tao)
       VALUES (9, '2026-11-30', 1796000000000, 5, 0.5);
       UPDATE market.pool_days SET sampled = true, block_number = 1000,
         observed_at = '2026-11-29 01:00Z', alpha_price = 0.75
       WHERE netuid = 8;
       UPDATE app.subnet_snapshots SET captured_at = 1796000000000,
         alpha_price_tao = 0.9
       WHERE netuid = 8;`,
    );
    const legacy = await rows(fresh);
    await fresh.exec(migration("0087_subnet_snapshots_view.sql"));
    const view = await rows(fresh);
    // Subnet 7 and subnet 9 answer the table's newest reading.
    assert.deepEqual(
      view.filter((row) => (row as { netuid: number }).netuid !== 8),
      legacy.filter((row) => (row as { netuid: number }).netuid !== 8),
    );
    // Subnet 8's day holds a pool sample, which the table's reading never
    // replaces; the table's other halves are taken.
    const eight = view.find(
      (row) => (row as { netuid: number }).netuid === 8,
    ) as Record<string, unknown>;
    assert.equal(eight.alpha_price_tao, 0.75);
    assert.equal(eight.captured_at, 1796000000000);
  });

  test("moves the export's revision owner to the typed tables and republishes every closed day", async () => {
    const fresh = await typed();
    await fresh.exec(migration("0087_subnet_snapshots_view.sql"));
    // The family moves on, and every closed day it publishes moves with it.
    assert.deepEqual(await revisions(fresh), {
      [EXPORT_FAMILY]: 6,
      [`${EXPORT_FAMILY}/2026-11-28`]: 6,
      [`${EXPORT_FAMILY}/2026-11-29`]: 6,
    });
    const triggers = (
      await fresh.query<{ relation: string; name: string; args: string }>(
        "SELECT n.nspname || '.' || c.relname AS relation, t.tgname AS name, " +
          "encode(t.tgargs, 'escape') AS args FROM pg_trigger t " +
          "JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace " +
          "WHERE NOT t.tgisinternal AND t.tgname LIKE 'native_export%' ORDER BY 1, 2",
      )
    ).rows;
    assert.deepEqual(
      triggers,
      [
        "app.subnet_registry_days",
        "market.pool_days",
        "state.subnet_days",
      ].flatMap((relation) => [
        {
          relation,
          name: "native_export_closed_day",
          args: `${EXPORT_FAMILY}\\000day\\000`,
        },
        {
          relation,
          name: "native_export_revision",
          args: `${EXPORT_FAMILY}\\000`,
        },
      ]),
    );
    // A write to any one of them moves the family and the closed day.
    await fresh.exec(
      "UPDATE market.pool_days SET alpha_price = 0.5 WHERE netuid = 7 AND day = '2026-11-28'",
    );
    const moved = await revisions(fresh);
    assert.equal(moved[EXPORT_FAMILY], 7);
    assert.equal(moved[`${EXPORT_FAMILY}/2026-11-28`], 7);
    assert.equal(moved[`${EXPORT_FAMILY}/2026-11-29`], 6);
  });

  test("the snapshot sync's typed write is what the view answers", async () => {
    const fresh = await typed();
    await fresh.exec(migration("0087_subnet_snapshots_view.sql"));
    const { createPgObservations } = await import("../src/observations-pg.ts");
    const { upsertSubnetSnapshotsToNeon } =
      await import("../src/observations-neon.ts");
    const native = createPgObservations({
      transaction: (callback: (scope: never) => Promise<unknown>) =>
        fresh.transaction(async (tx) =>
          callback({
            run: async (text: string, values?: unknown[]) => {
              await tx.query(text, values);
              return { changes: 0 };
            },
            first: async () => null,
            query: async <Row>(text: string, values?: unknown[]) =>
              (await tx.query<Row>(text, values)).rows,
          } as never),
        ),
    } as never);
    const reading = {
      netuid: 9,
      snapshot_date: "2026-11-30",
      completeness_score: 70,
      surface_count: 2,
      endpoint_count: 1,
      monitored_count: 1,
      candidate_count: 0,
      captured_at: 1796000000000,
      validator_count: 3,
      miner_count: 4,
      total_stake_tao: 2.5,
      alpha_price_tao: 0.03,
      emission_share: 0.5,
      tao_in_pool_tao: 1.5,
      alpha_in_pool: 50,
      alpha_out_pool: 60,
      subnet_volume_tao: 7,
      tao_in_emission_tao: 0.25,
      excess_tao: 0,
      alpha_in_emission: 0.5,
      alpha_out_emission: 0.75,
      miner_burned_fraction: 0.5,
      emission_enabled: 1,
      subtoken_enabled: 0,
      first_emission_block: 10,
      pipeline_block: 960,
      pipeline_block_hash: "0x" + "ef".repeat(32),
    };
    assert.deepEqual(await upsertSubnetSnapshotsToNeon(native, [reading]), {
      ok: true,
    });
    assert.deepEqual(
      (await fresh.query("SELECT * FROM app.subnet_snapshots WHERE netuid = 9"))
        .rows,
      [{ ...reading, emission_enabled: true, subtoken_enabled: false }],
    );
  });
});

describe("the funds holding one subnet (#12021)", () => {
  const T = 1_796_000_000_000;
  const hex = (byte: number) => byte.toString(16).repeat(32);

  test("held apart from targeted, ordered by value then account, NAV from the basket capture", async () => {
    const market = createPgMarketStore(source(db, "market"));
    assert.equal(await market.subnetBaskets(104), null);
    const end = 9_626_000;
    await db.query(
      `INSERT INTO market.chain_samples (block_number, block_hash, spec_version, observed_at)
       VALUES (${end}, decode('${"ab".repeat(32)}', 'hex'), 497, to_timestamp(${T / 1000}))`,
    );
    await db.query(
      `INSERT INTO market.basket_samples (hotkey, block_number, observed_at, nav_tao,
         spot_nav_tao, shares, deposited_tao, redeemed_tao, holdings_count, trading_frozen)
       VALUES (decode('${hex(0x22)}', 'hex'), ${end}, to_timestamp(${T / 1000}), 9, 900, 1, 0, 0, 2, false),
              (decode('${hex(0x33)}', 'hex'), ${end}, to_timestamp(${T / 1000}), 9, 700, 1, 0, 0, 1, false)`,
    );
    // A capture with no holdings capture names no fund as holding anything.
    assert.deepEqual(await market.subnetBaskets(104), {
      capture: (await market.baskets())!.capture,
      holdings_block: null,
      held: [],
      targeted: [],
    });
    await db.query(
      `INSERT INTO market.basket_holdings_latest (hotkey, netuid, block_number, alpha, spot_tao, realizable_tao)
       VALUES (decode('${hex(0x22)}', 'hex'), 104, ${end - 300}, 80867, 368, 360),
              (decode('${hex(0x33)}', 'hex'), 104, ${end - 300}, 1000, 368, 300),
              (decode('${hex(0x44)}', 'hex'), 104, ${end - 300}, 50, 500, 490),
              (decode('${hex(0x22)}', 'hex'), 0, ${end - 300}, 100, 100, 100)`,
    );
    const answer = await market.subnetBaskets(104);
    assert.equal(answer?.holdings_block, String(end - 300));
    assert.deepEqual(answer?.targeted, []);
    assert.deepEqual(
      answer?.held.map((row) => [
        row.hotkey,
        row.quantity_unit,
        row.spot_value_rao,
        row.fund_spot_nav_rao,
      ]),
      [
        // 0x44 holds most, and the capture holds no sample of its fund.
        ["0x" + hex(0x44), "alpha_atomic", "500", null],
        // Equal values fall back to the account id.
        ["0x" + hex(0x22), "alpha_atomic", "368", "900"],
        ["0x" + hex(0x33), "alpha_atomic", "368", "700"],
      ],
    );
    const tao = await market.subnetBaskets(0);
    assert.deepEqual(
      tao?.held.map((row) => [
        row.hotkey,
        row.quantity_unit,
        row.quantity_atomic,
      ]),
      [["0x" + hex(0x22), "rao", "100"]],
    );
    // A subnet no fund holds is a measured empty list.
    assert.deepEqual((await market.subnetBaskets(7))?.held, []);
    await assert.rejects(market.subnetBaskets(65536), /basket subnet/);
    await assert.rejects(market.subnetBaskets(-1), /basket subnet/);
  });

  test("one subnet's read and the capture's max use migration 0103's indexes", async () => {
    // Re-applying is a no-op: the migration is idempotent.
    await db.exec(migration("0103_basket_holdings_subnet_index.sql"));
    await db.exec(`
      INSERT INTO market.basket_holdings_latest (hotkey, netuid, block_number, alpha, spot_tao, realizable_tao)
      SELECT decode(lpad(to_hex(f), 64, '0'), 'hex'), n, 9625700, 1000, f * 7 + n, f
      FROM generate_series(1, 64) f, generate_series(0, 127) n;
      ANALYZE market.basket_holdings_latest;`);
    const explain = async (sql: string) =>
      (await db.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`)).rows
        .map((r) => r["QUERY PLAN"])
        .join("\n");
    const subnet = await explain(
      "SELECT hotkey, spot_tao FROM market.basket_holdings_latest " +
        "WHERE netuid = 104 ORDER BY spot_tao DESC, hotkey LIMIT 256",
    );
    assert.match(subnet, /basket_holdings_latest_netuid/);
    assert.doesNotMatch(subnet, /Seq Scan/);
    const newest = await explain(
      "SELECT max(block_number) FROM market.basket_holdings_latest",
    );
    assert.match(newest, /basket_holdings_latest_block/);
  });
});

describe("custom windows, shared periods and the backfill report (#12020)", () => {
  const end = 9_626_000;
  const hex = (byte: number) => "0x" + byte.toString(16).repeat(32);
  /** 0x22 sampled hourly from end - 9,000 with a hole (end - 6,000 to
   * end - 5,400 missing) and revived at end - 2,700; 0x33 from end - 3,000. */
  async function seed() {
    await db.query(
      `INSERT INTO market.chain_samples (block_number, block_hash, spec_version, observed_at)
       VALUES (${end}, decode('${"ab".repeat(32)}', 'hex'), 497, to_timestamp(${end}))`,
    );
    await db.query(
      `INSERT INTO market.basket_samples (hotkey, block_number, observed_at,
         nav_tao, spot_nav_tao, shares, deposited_tao, redeemed_tao,
         holdings_count, display_price, staker_twr, first_block, provisional,
         trading_frozen)
       SELECT decode(h, 'hex'), b, to_timestamp(b), 1, 1, 1, 0, 0, 1,
         0.5, 1 + (b - ${end - 9_000})::numeric / 1048576,
         CASE WHEN h = '${"22".repeat(32)}' AND b >= ${end - 2_700}
           THEN ${end - 2_750} ELSE 8767561 END, false, false
       FROM (VALUES ('${"22".repeat(32)}', ${end - 9_000}::bigint),
                    ('${"33".repeat(32)}', ${end - 3_000}::bigint)) AS f(h, oldest),
         LATERAL generate_series(oldest, ${end}, 300) AS b
       WHERE NOT (h = '${"22".repeat(32)}' AND b BETWEEN ${end - 6_000} AND ${end - 5_400})`,
    );
  }

  test("one fund's coverage and a custom window's two samples", async () => {
    const market = createPgMarketStore(source(db, "market"));
    assert.equal(
      await market.basketHistory(hex(0x22), { start: 1, end: null }),
      null,
    );
    await seed();
    // A fund the store never sampled: no span, no first sample, nothing
    // walked.
    const never = await market.basketHistory(hex(0x44));
    assert.deepEqual(never?.points, []);
    assert.deepEqual(never?.coverage, {
      from_block: null,
      first: null,
      lives: [],
      gaps: [],
    });
    const plain = await market.basketHistory(hex(0x22));
    assert.equal(plain?.range, undefined);
    assert.deepEqual(plain?.coverage, {
      from_block: String(end - 216_600),
      first: {
        block_number: String(end - 9_000),
        observed_at_ms: String((end - 9_000) * 1000),
      },
      lives: [
        {
          first_block: "8767561",
          first_sample_block: String(end - 9_000),
          last_sample_block: String(end - 3_000),
          sample_count: 18,
          first_observed_at_ms: String((end - 9_000) * 1000),
          life_count: 2,
        },
        {
          first_block: String(end - 2_750),
          first_sample_block: String(end - 2_700),
          last_sample_block: String(end),
          sample_count: 10,
          first_observed_at_ms: String((end - 2_700) * 1000),
          life_count: 2,
        },
      ],
      gaps: [
        {
          after_block: String(end - 6_300),
          before_block: String(end - 5_100),
          gap_count: 1,
          largest_gap_blocks: "1200",
        },
      ],
    });
    const ranged = await market.basketHistory(hex(0x22), {
      start: end - 2_000,
      end: end - 100,
    });
    assert.equal(ranged?.range?.start?.block_number, String(end - 2_100));
    assert.equal(ranged?.range?.end?.block_number, String(end - 300));
    assert.equal(ranged?.range?.end?.first_block, String(end - 2_750));
    // A null end is the fund's newest sample; a start before its first is none.
    const open = await market.basketHistory(hex(0x33), {
      start: end - 9_000,
      end: null,
    });
    assert.equal(open?.range?.start, null);
    assert.equal(open?.range?.end?.block_number, String(end));
    assert.deepEqual(open?.coverage?.gaps, []);
    // A hotkey with no sample: no span to bound, no first sample, no lives,
    // no holes.
    const none = await market.basketHistory(hex(0x44), { start: 0, end: null });
    assert.deepEqual(none?.coverage, {
      from_block: null,
      first: null,
      lives: [],
      gaps: [],
    });
    assert.deepEqual(none?.range, { start: null, end: null });
    for (const range of [
      { start: -1, end: null },
      { start: 5, end: 5 },
      { start: 5, end: 4 },
      { start: 1.5, end: null },
    ])
      await assert.rejects(
        market.basketHistory(hex(0x22), range),
        /basket range/,
      );
  });

  test("a shared period: one start block and one end block for every fund", async () => {
    const market = createPgMarketStore(source(db, "market"));
    assert.equal(
      await market.basketBenchmark({
        blockEnd: null,
        blockStart: null,
        windowBlocks: 7_200,
      }),
      null,
    );
    await seed();
    const window = await market.basketBenchmark({
      blockEnd: null,
      blockStart: null,
      windowBlocks: 2_000,
    });
    assert.equal(window?.capture.finalized_block, String(end));
    assert.equal(window?.end_block, String(end));
    assert.equal(window?.start_target, String(end - 2_000));
    assert.equal(window?.start_block, String(end - 2_100));
    assert.deepEqual(
      window?.rows.map((row) => [row.hotkey, row.block_number]),
      [
        [hex(0x22), String(end - 2_100)],
        [hex(0x22), String(end)],
        [hex(0x33), String(end - 2_100)],
        [hex(0x33), String(end)],
      ],
    );
    // A named start inside 0x22's hole resolves to the store's sampled
    // block before it, where only 0x22 has a sample.
    const custom = await market.basketBenchmark({
      blockEnd: end - 100,
      blockStart: end - 5_500,
      windowBlocks: null,
    });
    assert.equal(custom?.end_block, String(end - 300));
    assert.equal(custom?.start_block, String(end - 6_300));
    assert.deepEqual(
      custom?.rows.map((row) => [row.hotkey, row.block_number]),
      [
        [hex(0x22), String(end - 6_300)],
        [hex(0x22), String(end - 300)],
        [hex(0x33), String(end - 300)],
      ],
    );
    // A start before block zero, or an end before any sample, reads no rows.
    const early = await market.basketBenchmark({
      blockEnd: null,
      blockStart: null,
      windowBlocks: end + 1,
    });
    assert.deepEqual(
      [early?.start_target, early?.start_block, early?.rows],
      ["-1", null, []],
    );
    const before = await market.basketBenchmark({
      blockEnd: 5,
      blockStart: 1,
      windowBlocks: null,
    });
    assert.deepEqual([before?.end_block, before?.rows], [null, []]);
    // A start target older than every sample: the end is found, the start is
    // none, and no fund's rows are read.
    const unsampled = await market.basketBenchmark({
      blockEnd: null,
      blockStart: end - 20_000,
      windowBlocks: null,
    });
    assert.deepEqual(
      [
        unsampled?.end_block,
        unsampled?.start_target,
        unsampled?.start_block,
        unsampled?.rows,
      ],
      [String(end), String(end - 20_000), null, []],
    );
    for (const request of [
      { blockEnd: null, blockStart: null, windowBlocks: null },
      { blockEnd: null, blockStart: 5, windowBlocks: 300 },
      { blockEnd: 5, blockStart: 5, windowBlocks: null },
      { blockEnd: null, blockStart: -1, windowBlocks: null },
      { blockEnd: null, blockStart: null, windowBlocks: 0 },
      { blockEnd: -1, blockStart: null, windowBlocks: 300 },
    ])
      await assert.rejects(market.basketBenchmark(request), /basket benchmark/);
  });

  test("the store's reach, its holes and each fund's first sample", async () => {
    const market = createPgMarketStore(source(db, "market"));
    assert.equal(await market.basketCoverage(), null);
    await seed();
    const report = await market.basketCoverage();
    assert.equal(report?.capture.finalized_block, String(end));
    assert.deepEqual(report?.store, {
      first_sample_block: String(end - 9_000),
      span_from_block: String(end - 216_600),
      newest_sample_block: String(end),
      sample_block_count: 28,
      gap_count: 1,
      largest_gap_blocks: "1200",
      first_sample_observed_at_ms: String((end - 9_000) * 1000),
    });
    assert.deepEqual(report?.gaps, [
      { after_block: String(end - 6_300), before_block: String(end - 5_100) },
    ]);
    assert.deepEqual(report?.funds, [
      {
        hotkey: hex(0x22),
        fund_first_block: String(end - 2_750),
        first_sample_block: String(end - 9_000),
        first_observed_at_ms: String((end - 9_000) * 1000),
      },
      {
        hotkey: hex(0x33),
        fund_first_block: "8767561",
        first_sample_block: String(end - 3_000),
        first_observed_at_ms: String((end - 3_000) * 1000),
      },
    ]);
  });

  test("a sample older than the span is reached by one probe, not walked", async () => {
    const market = createPgMarketStore(source(db, "market"));
    await seed();
    // One sample of 0x22 far behind the history span: its first sample
    // ever moves, while the lives, holes and sampled-block count stay the
    // span's, so the read is the same size however old the fund is.
    await db.query(
      `INSERT INTO market.basket_samples (hotkey, block_number, observed_at,
         nav_tao, spot_nav_tao, shares, deposited_tao, redeemed_tao,
         holdings_count, display_price, staker_twr, first_block, provisional,
         trading_frozen)
       SELECT hotkey, ${end - 300_000}, to_timestamp(${end - 300_000}),
         nav_tao, spot_nav_tao, shares, deposited_tao, redeemed_tao,
         holdings_count, display_price, staker_twr, first_block, provisional,
         trading_frozen
       FROM market.basket_samples
       WHERE hotkey = decode('${"22".repeat(32)}', 'hex') AND block_number = ${end - 9_000}`,
    );
    const history = await market.basketHistory(hex(0x22));
    assert.equal(history?.coverage?.first?.block_number, String(end - 300_000));
    assert.equal(
      history?.coverage?.lives[0]?.first_sample_block,
      String(end - 9_000),
    );
    assert.equal(history?.coverage?.lives[0]?.life_count, 2);
    assert.equal(history?.coverage?.gaps.length, 1);
    const report = await market.basketCoverage();
    assert.equal(report?.store?.first_sample_block, String(end - 300_000));
    assert.equal(report?.store?.sample_block_count, 28);
    assert.equal(report?.store?.gap_count, 1);
  });

  test("a store younger than the span reads from block 0, never a negative block", async () => {
    // A chain whose newest sample is below the span itself (a fresh testnet,
    // or the first month after a reset): both span reads start at block 0,
    // so every sample the store holds is walked and none is lost to a
    // negative bound.
    const market = createPgMarketStore(source(db, "market"));
    const young = 3_000;
    await db.query(
      `INSERT INTO market.chain_samples (block_number, block_hash, spec_version, observed_at)
       VALUES (${young}, decode('${"cd".repeat(32)}', 'hex'), 497, to_timestamp(${young}))`,
    );
    await db.query(
      `INSERT INTO market.basket_samples (hotkey, block_number, observed_at,
         nav_tao, spot_nav_tao, shares, deposited_tao, redeemed_tao,
         holdings_count, display_price, staker_twr, first_block, provisional,
         trading_frozen)
       SELECT decode('${"55".repeat(32)}', 'hex'), b, to_timestamp(b), 1, 1, 1,
         0, 0, 1, 0.5, 1, 150, false, false
       FROM generate_series(300, ${young}, 300) AS b`,
    );
    const history = await market.basketHistory(hex(0x55), {
      start: 2_000,
      end: null,
    });
    // Blocks of three and four digits, in block order: every read orders by
    // the column, never by its text ("1200" sorts before "300").
    assert.deepEqual(
      history?.points.map((point) => point.block_number),
      Array.from({ length: 10 }, (_, i) => String(300 * (i + 1))),
    );
    assert.equal(history?.range?.start?.block_number, "1800");
    assert.equal(history?.range?.end?.block_number, String(young));
    assert.equal(history?.coverage?.from_block, "0");
    assert.equal(history?.coverage?.first?.block_number, "300");
    assert.deepEqual(
      history?.coverage?.lives.map((life) => [
        life.first_block,
        life.first_sample_block,
        life.last_sample_block,
        life.sample_count,
      ]),
      [["150", "300", String(young), 10]],
    );
    assert.deepEqual(history?.coverage?.gaps, []);
    const report = await market.basketCoverage();
    assert.equal(report?.capture.finalized_block, String(young));
    assert.equal(report?.store?.span_from_block, "0");
    assert.equal(report?.store?.first_sample_block, "300");
    assert.equal(report?.store?.sample_block_count, 10);
    assert.equal(report?.store?.gap_count, 0);
    // A shared period across the same digit boundary: start before end.
    const period = await market.basketBenchmark({
      blockEnd: null,
      blockStart: null,
      windowBlocks: 2_100,
    });
    assert.deepEqual(
      period?.rows.map((row) => row.block_number),
      ["900", String(young)],
    );
  });
});
