import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { test } from "vitest";
import {
  poolPerformance,
  type PoolSample,
} from "../src/alpha-pool-performance.ts";
import { buildAlphaPoolHistory } from "../src/alpha-pools.ts";
import { createStateAlphaPoolsStore } from "../src/db/state-alpha-pools.ts";
import { readPoolPerformance } from "../src/db/alpha-pool-performance.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { PoolPerformanceSchema } from "../schemas-src/routes/subnet-alpha-pools.ts";

const DAY = 86_400_000;

function poolSample(days_ago: number): PoolSample {
  const block_number = 1_000_000 - days_ago * 7200;
  const captured_at = new Date(
    Date.UTC(2026, 11, 1) - days_ago * DAY,
  ).toISOString();
  return {
    days_ago,
    block_number,
    epoch_block: block_number - 5,
    captured_at,
    alpha: "1000",
    shares: "50.5",
    generation: "0",
    spot_block: block_number,
    spot_at: captured_at,
    rao_per_alpha: "10000",
    eth_block: block_number,
    usd_at: captured_at,
    usd_per_tao: "100",
  };
}

function measure(
  samples: PoolSample[],
  registered_at_block: number | null = 1,
) {
  const result = poolPerformance({ samples, registered_at_block });
  return PoolPerformanceSchema.parse(result).windows;
}

test("the return on a constant share excludes stake flows and compounds spot losses", () => {
  const deposit = { ...poolSample(0), shares: "101", alpha: "2000" };
  const [flat] = measure([deposit, poolSample(1)]);
  assert.equal(flat.alpha_return, 0);
  assert.equal(flat.tao_return, 0);
  assert.equal(flat.usd_return, 0);
  const [reward] = measure([
    { ...deposit, alpha: "2200", rao_per_alpha: "5000", usd_per_tao: "120" },
    poolSample(1),
  ]);
  assert.equal(reward.alpha_return, 0.1);
  assert.equal(reward.alpha_price_return, -0.5);
  assert.equal(reward.tao_return, -0.45);
  assert.equal(reward.tao_usd_return, 0.2);
  assert.ok(Math.abs(reward.usd_return! + 0.34) < 1e-12);
  assert.ok(Math.abs(reward.excess_usd_return! + 0.54) < 1e-12);
  assert.equal(reward.daily_tao_risk, null);
  const [tiny] = measure([
    { ...poolSample(0), alpha: "9007199254740993" },
    { ...poolSample(1), alpha: "9007199254740992" },
  ]);
  assert.equal(tiny.alpha_return, 2 ** -53);
});

test("daily risk requires every mark, endpoint returns do not bridge a reset", () => {
  const rows = Array.from({ length: 91 }, (_, i) => poolSample(i));
  rows[0]!.rao_per_alpha = "5000";
  rows[0]!.usd_per_tao = null;
  const [, week, month, quarter] = measure(rows);
  assert.equal(week.tao_return, -0.5);
  assert.equal(week.usd_return, null);
  assert.equal(week.daily_tao_risk!.max_drawdown, -0.5);
  assert.ok(
    Math.abs(week.daily_tao_risk!.volatility - Math.sqrt(6) / 14) < 1e-12,
  );
  assert.equal(month.samples_observed, 31);
  assert.equal(quarter.start_block, rows[90]!.block_number);
  assert.equal(
    quarter.daily_tao_risk!.downside_deviation,
    Math.sqrt(0.25 / 90),
  );
  rows[3]!.rao_per_alpha = null;
  assert.equal(measure(rows)[1]!.daily_tao_risk, null);
  rows.splice(3, 1);
  assert.equal(measure(rows)[1]!.tao_return, -0.5);
  assert.equal(measure(rows)[1]!.daily_tao_risk, null);
  rows[3]!.generation = "1";
  assert.equal(measure(rows)[1]!.alpha_return, null);
  for (const block of [null, 999_995]) {
    const [window] = measure(rows, block);
    assert.ok(window.reasons.includes("registration_unconfirmed"));
    assert.equal(window.tao_return, null);
  }
  // An earlier registration's epochs are nobody's samples here.
  const reused = poolPerformance({
    samples: rows,
    registered_at_block: 999_995,
  });
  assert.deepEqual(reused.samples, rows.slice(0, 1));
  assert.equal(reused.windows[3]!.samples_observed, 1);
  for (const missing of [
    { generation: null },
    { alpha: null },
    { shares: "0" },
  ]) {
    for (const i of [0, 1]) {
      const pair = [poolSample(0), poolSample(1)];
      Object.assign(pair[i]!, missing);
      assert.equal(measure(pair)[0]!.alpha_return, null);
    }
  }
  assert.equal(measure([poolSample(0)])[0]!.start_block, null);
});

test("a page anchors indexed, previous-only marks and same-block pool generations", async () => {
  const db = new PGlite();
  try {
    for (const migration of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0074_market.sql",
      "0089_state_param_scopes.sql",
    ])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${migration}`, import.meta.url),
          "utf8",
        ),
      );
    await db.exec(`SET search_path TO state, market;
      INSERT INTO observations VALUES ('hotkey_alpha', 301, now()),
        ('account_subnets', 301, now()), ('subnets', 301, now());
      INSERT INTO subnets (netuid, valid_from, registered_at_block, owner_hotkey, owner_coldkey)
        VALUES (7, 10, 10, decode(repeat('01', 32), 'hex'), decode(repeat('02', 32), 'hex'));
      INSERT INTO hyperparams VALUES (1, 'alpha_share_pool_epoch', 'u64', 'storage');
      INSERT INTO hotkey_alpha_epochs
        SELECT 7, b, timestamptz '2026-10-01 00:00Z' + d * interval '1 day',
          b - 2, ARRAY[decode(repeat('01', 32), 'hex')], ARRAY[1000], ARRAY[15.33]
        FROM (VALUES (100,0),(200,1),(300,2),(301,3)) v(b,d);
      INSERT INTO subnet_account_epochs
        SELECT 7, 1, block_number, block_time, epoch_block, ARRAY[decode(repeat('02',32),'hex')], ARRAY[8]
        FROM hotkey_alpha_epochs WHERE block_number <> 301;
      INSERT INTO pool_samples (netuid, block_number, observed_at, price)
        VALUES (7, 99, '2026-09-30 21:59Z', 2000),
               (7, 198, '2026-10-01 23:00Z', 1000),
               (7, 299, '2026-10-02 23:00Z', 1100),
               (7, 301, '2026-10-03 00:01Z', 5000);
      INSERT INTO tao_usd (eth_block, observed_at, usd_per_tao, price_basis, pool_count, pools)
        VALUES (1, '2026-09-30 20:00Z', 300, 'wrapped_onchain_median', 3, '[]'),
               (2, '2026-10-01 23:30Z', 210, 'wrapped_onchain_median', 3, '[]'),
               (3, '2026-10-02 23:10Z', 201, 'wrapped_onchain_median', 3, '[]'),
               (4, '2026-10-02 23:59Z', NULL, 'insufficient_pools', 0, '[]'),
               (5, '2026-10-03 00:01Z', 199, 'wrapped_onchain_median', 3, '[]');`);
    const reader = {
      query: async <T>(text: string, values: unknown[] = []) =>
        (await db.query(toPositionalPlaceholders(text), values)).rows as T[],
    };
    const store = createStateAlphaPoolsStore(reader, reader);
    assert.equal(
      await readPoolPerformance(reader, reader, 7, "01".repeat(32), 90),
      null,
    );
    const key = encodeAccountId32(new Uint8Array(32).fill(1))!;
    const query = { include_performance: true, limit: 1 };
    const read = await store.history(7, key, { ...query, before: 301 });
    const { performance } = buildAlphaPoolHistory(read, 7, key);
    const perf = PoolPerformanceSchema.parse(performance);
    assert.equal(perf.registered_at_block, 10);
    assert.equal(perf.samples[0]!.block_number, 300);
    assert.equal(perf.samples[0]!.generation, "0");
    assert.equal(perf.samples[0]!.eth_block, 4);
    assert.equal(perf.samples[1]!.usd_per_tao, "210");
    assert.equal(perf.samples[2]!.usd_per_tao, null);
    assert.equal(perf.samples[2]!.spot_block, null);
    assert.equal(perf.windows[0]!.tao_return, 0.1);
    assert.equal(perf.windows[0]!.usd_return, null);
    const latest = (await store.history(7, key, query))!;
    assert.equal(latest.performance!.samples[0]!.generation, null);
    assert.equal((await store.history(8, key, query))!.performance, null);
    const unbound = createStateAlphaPoolsStore(reader);
    assert.equal((await unbound.history(7, key, query))!.performance, null);
    await db.exec("DROP TABLE market.pool_samples");
    const fallback = (await store.history(7, key, query))!;
    assert.equal(fallback.performance, null);
    assert.deepEqual(fallback.points, latest.points);
  } finally {
    await db.close();
  }
});
