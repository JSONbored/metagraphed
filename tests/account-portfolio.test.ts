import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildAccountPortfolio as buildAccountPortfolioRaw,
  loadAccountPortfolio,
  unavailableAccountPortfolioCapital,
} from "../src/account-portfolio.ts";
import { handleRequest } from "../workers/api.ts";
import { successEnvelopeSchema } from "../schemas-src/envelope.ts";
import { AccountPortfolioArtifactSchema } from "../schemas-src/routes/account-portfolio.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { parseJsonBody, type Row } from "./row-type.ts";

// Unit prices isolate membership/count/stamp assertions from independent
// emission pricing, which a separate describe block exercises below.
const ACCUMULATION_PRICES: Map<number, number | null> = new Map(
  Array.from({ length: 300 }, (_, netuid) => [netuid, 1]),
);

function buildAccountPortfolio(
  rows: unknown,
  ss58: string,
  options?: Partial<Parameters<typeof buildAccountPortfolioRaw>[2]>,
) {
  return buildAccountPortfolioRaw(
    rows as Array<Record<string, unknown>>,
    ss58,
    { priceByNetuid: ACCUMULATION_PRICES, ...options },
  );
}

const SS58 = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

// Recorded validator/miner memberships, including a stored zero voting weight.
const ROWS = [
  {
    netuid: 7,
    uid: 3,
    stake_tao: 1000,
    emission_tao: 50,
    rank: 0.9,
    trust: 0.8,
    incentive: 0.5,
    dividends: 0.4,
    validator_permit: 1,
    active: 1,
    captured_at: 1_750_000_000_000,
  },
  {
    netuid: 12,
    uid: 8,
    stake_tao: 200,
    emission_tao: 30,
    rank: 0.3,
    trust: 0.2,
    incentive: 0.1,
    dividends: 0,
    validator_permit: 0,
    active: 1,
    captured_at: 1_750_000_000_000,
  },
  {
    netuid: 12,
    uid: 9,
    stake_tao: 0,
    emission_tao: 0,
    validator_permit: 0,
    active: 0,
    captured_at: 1_750_000_000_000,
  },
];

describe("buildAccountPortfolio", () => {
  test("preserves membership counts, emission and stamp without inferring capital", () => {
    const out = buildAccountPortfolio(ROWS, SS58);
    assert.equal(out.schema_version, 1);
    assert.equal(out.ss58, SS58);
    assert.equal(out.subnet_count, 2); // netuids 7 and 12
    assert.equal(out.position_count, 3);
    assert.equal(out.validator_count, 1);
    assert.equal(out.miner_count, 2);
    assert.equal(out.total_stake_tao, null);
    assert.equal(out.total_emission_tao, 80);
    assert.equal(out.overall_yield, null);
    assert.equal(out.stake_concentration, null);
    assert.equal(out.captured_at, new Date(1_750_000_000_000).toISOString());
  });

  test("preserves per-membership scores while declining quantity and yield", () => {
    const out = buildAccountPortfolio(ROWS, SS58);
    assert.equal(out.positions[0].netuid, 7);
    assert.equal(out.positions[0].role, "validator");
    assert.equal(out.positions[0].yield, null);
    assert.equal(out.positions[0].trust, 0.8);
    assert.equal(out.positions[1].yield, null);
    assert.equal(out.positions[2].yield, null);
    assert.ok(out.positions.every((position) => position.stake_alpha === null));
    assert.equal(out.positions[2].rank, null); // absent cell → null
    assert.equal(out.positions[2].active, false);
  });

  test("voting weight cannot change capital, concentration, yield or membership selection", () => {
    const baseline = buildAccountPortfolio(ROWS, SS58);
    for (const weight of [0, 1, 10_000_000, null, "junk", -1]) {
      const changed = ROWS.map((row) => ({ ...row, stake_tao: weight }));
      assert.deepEqual(buildAccountPortfolio(changed, SS58), baseline);
    }
  });

  test("orders every membership by subnet then uid rather than voting weight", () => {
    const out = buildAccountPortfolio(
      [
        { netuid: 12, uid: 9, stake_tao: 1_000_000 },
        { netuid: 7, uid: null, stake_tao: 99 },
        { netuid: 7, uid: 4, stake_tao: 1 },
        { netuid: 7, uid: 2, stake_tao: 0 },
      ],
      SS58,
    );
    assert.deepEqual(
      out.positions.map((position) => [position.netuid, position.uid]),
      [
        [7, 2],
        [7, 4],
        [7, null],
        [12, 9],
      ],
    );
  });

  test("drops positions with a non-numeric netuid; coerces numeric strings", () => {
    const out = buildAccountPortfolio(
      [
        {
          netuid: "7",
          uid: "3",
          stake_tao: "100",
          emission_tao: "5",
          rank: "junk", // non-numeric score → null (not 0)
        },
        { netuid: "", stake_tao: 1 }, // blank → dropped (not subnet 0)
        { netuid: null }, // dropped
        { netuid: "x" }, // dropped
        { netuid: -1 }, // dropped
      ],
      SS58,
    );
    assert.equal(out.position_count, 1);
    assert.equal(out.subnet_count, 1);
    assert.equal(out.positions[0].uid, 3); // "3" coerced
    assert.equal(out.positions[0].rank, null); // non-numeric score dropped
    assert.equal(out.total_stake_tao, null);
  });

  test("blank score cells stay null (not rank/trust 0)", () => {
    // Mirrors the blank-cell guard in metagraph-neurons.ts (#3033): Number("") is 0.
    for (const blank of ["", "   "]) {
      const out = buildAccountPortfolio(
        [
          {
            netuid: 1,
            uid: 1,
            stake_tao: 10,
            rank: blank,
            trust: blank,
            incentive: blank,
            dividends: blank,
          },
        ],
        SS58,
      );
      assert.equal(out.position_count, 1);
      assert.equal(
        out.positions[0].rank,
        null,
        `rank for ${JSON.stringify(blank)}`,
      );
      assert.equal(
        out.positions[0].trust,
        null,
        `trust for ${JSON.stringify(blank)}`,
      );
      assert.equal(
        out.positions[0].incentive,
        null,
        `incentive for ${JSON.stringify(blank)}`,
      );
      assert.equal(
        out.positions[0].dividends,
        null,
        `dividends for ${JSON.stringify(blank)}`,
      );
    }
    const missing = buildAccountPortfolio(
      [
        {
          netuid: 2,
          uid: 1,
          stake_tao: 10,
          rank: null,
          trust: null,
          incentive: null,
          dividends: null,
        },
      ],
      SS58,
    );
    assert.equal(missing.positions[0].rank, null);
    assert.equal(missing.positions[0].trust, null);
    const zero = buildAccountPortfolio(
      [{ netuid: 3, uid: 1, stake_tao: 10, rank: 0, trust: "0" }],
      SS58,
    );
    assert.equal(zero.positions[0].rank, 0);
    assert.equal(zero.positions[0].trust, 0);
  });

  test("accepts a string epoch-ms captured_at, ignoring absent ones", () => {
    const out = buildAccountPortfolio(
      [
        { netuid: 1, stake_tao: 1, captured_at: "1750000000000" },
        { netuid: 2, stake_tao: 1, captured_at: null },
      ],
      SS58,
    );
    assert.equal(out.captured_at, new Date(1_750_000_000_000).toISOString());
  });

  test("rejects a 0/negative/out-of-range captured_at instead of leaking a junk stamp", () => {
    const out = buildAccountPortfolio(
      [
        { netuid: 1, stake_tao: 1, captured_at: 0 },
        { netuid: 2, stake_tao: 1, captured_at: -1 },
        { netuid: 3, stake_tao: 1, captured_at: 8_640_000_000_000_001 }, // beyond Date range
      ],
      SS58,
    );
    assert.equal(out.captured_at, null);
    assert.equal(out.total_stake_tao, null);
  });

  test("cold/empty → schema-stable empty card", () => {
    const out = buildAccountPortfolio([], SS58);
    assert.equal(out.position_count, 0);
    assert.equal(out.subnet_count, 0);
    assert.equal(out.captured_at, null);
    assert.equal(out.total_stake_tao, null);
    assert.equal(out.stake_breakdown, null);
    assert.equal(out.overall_yield, null);
    assert.equal(out.stake_concentration, null);
    assert.deepEqual(out.positions, []);
  });

  test("null-safe on junk rows", () => {
    const out = buildAccountPortfolio(
      "nope" as unknown as Record<string, unknown>[],
      SS58,
    );
    assert.equal(out.position_count, 0);
    assert.equal(out.stake_concentration, null);
  });

  test("loadAccountPortfolio filters by hotkey and shapes the rows", async () => {
    let seen: { sql: string; params: unknown[] } | undefined;
    const runner = async (sql: string, params: unknown[]) => {
      // #9051: answer the loader's new subnet_snapshots price read separately
      // so the assertions below still pin the neurons query.
      if (sql.includes("subnet_snapshots")) return [];
      seen = { sql, params };
      return ROWS;
    };
    const out = await loadAccountPortfolio(runner, SS58);
    assert.match(seen!.sql, /FROM neurons WHERE hotkey = \? ORDER BY netuid/);
    assert.deepEqual(seen!.params, [SS58]);
    assert.equal(out.position_count, 3);
    assert.equal(out.subnet_count, 2);
  });
});

// MET-7467: the card's capital is the address's own holdings; each
// membership's yield is its own pool's.
describe("buildAccountPortfolio with the stake capital read", () => {
  const capitalRow = (
    hotkey: string,
    netuid: number,
    alpha: number,
    tao: number | null,
    yieldValue: number | null,
    pricedAt: number | null = null,
  ) => ({
    hotkey,
    netuid,
    alpha,
    tao,
    priced_at: pricedAt,
    growth: yieldValue === null ? null : yieldValue / 50,
    yield: yieldValue,
  });

  test("groups wallet holdings independently of memberships and keeps unknown valuations", () => {
    const capturedAt = Date.parse("2026-12-10T12:00:00Z");
    const priceAt = Date.parse("2026-12-10T00:00:00Z");
    const unpriced = capitalRow("5Other", 28, 1, null, null);
    const holdings = {
      capturedAt,
      rows: [
        unpriced,
        capitalRow("5First", 19, 4, 2, null, priceAt),
        capitalRow("5First", 0, 3, 3, null),
        capitalRow("5Second", 19, 2, 1, null, priceAt),
        capitalRow("5Second", 0, 2, 2, null),
        capitalRow("5Other", 22, 1, 0, null, priceAt),
      ],
    };
    const pools = { rows: [], capturedAt };
    const card = AccountPortfolioArtifactSchema.parse(
      buildAccountPortfolio(ROWS, SS58, { capital: { holdings, pools } }),
    );

    assert.deepEqual(
      card.positions.map(({ netuid }) => netuid),
      [7, 12, 12],
    );
    assert.equal(card.stake_captured_at, new Date(capturedAt).toISOString());
    assert.equal(card.total_stake_tao, null);
    assert.deepEqual(card.stake_breakdown, {
      root_stake_tao: 5,
      alpha_stake_tao: null,
      subnets: [
        {
          netuid: 19,
          hotkey_count: 2,
          stake_alpha: 6,
          stake_tao: 3,
          priced_at: new Date(priceAt).toISOString(),
        },
        {
          netuid: 22,
          hotkey_count: 1,
          stake_alpha: 1,
          stake_tao: 0,
          priced_at: new Date(priceAt).toISOString(),
        },
        {
          netuid: 28,
          hotkey_count: 1,
          stake_alpha: 1,
          stake_tao: null,
          priced_at: null,
        },
      ],
    });

    const priced = buildAccountPortfolio([], SS58, {
      capital: {
        holdings: { capturedAt, rows: holdings.rows.slice(1) },
        pools,
      },
    });
    assert.equal(priced.stake_breakdown?.alpha_stake_tao, 3);
    assert.equal(priced.total_stake_tao, 8);
    assert.deepEqual(priced.positions, []);
  });

  test("an observed empty wallet has zero Root and subnet stake", () => {
    const empty = { rows: [], capturedAt: Date.parse("2026-12-10T12:00:00Z") };
    const card = buildAccountPortfolio([], SS58, {
      capital: { holdings: empty, pools: empty },
    });
    assert.equal(card.total_stake_tao, 0);
    assert.deepEqual(card.stake_breakdown, {
      root_stake_tao: 0,
      alpha_stake_tao: 0,
      subnets: [],
    });
  });

  test("computes totals from the published valuations at rao precision", () => {
    const card = buildAccountPortfolio([], SS58, {
      capital: {
        holdings: {
          rows: [
            capitalRow("5First", 0, 0.000000001, 0.000000001, null),
            capitalRow("5First", 7, 1, 0.0000000006, null),
            capitalRow("5Second", 19, 1, 0.0000000006, null),
          ],
          capturedAt: 0,
        },
        pools: { rows: [], capturedAt: 0 },
      },
    });
    assert.equal(card.stake_breakdown?.alpha_stake_tao, 0.000000002);
    assert.equal(card.total_stake_tao, 0.000000003);
  });

  test("own alpha and pool yield per membership; an unstamped read stays unstamped", () => {
    const card = buildAccountPortfolio(ROWS, SS58, {
      capital: {
        holdings: {
          rows: [
            capitalRow(SS58, 7, 4, 2, 0.1),
            capitalRow(SS58, 7, 1, 0.5, 0.1),
            capitalRow("5Other", 12, 9, 4.5, null),
          ],
          capturedAt: 0,
        },
        pools: {
          rows: [capitalRow(SS58, 7, 500, 250, 0.12)],
          capturedAt: 0,
        },
      },
    });
    assert.equal(card.total_stake_tao, 7);
    assert.equal(card.capital_source, "stake_pools");
    assert.equal(card.stake_captured_at, null);
    assert.equal(card.stake_priced_at, null);
    const seven = card.positions.find((p) => p.netuid === 7)!;
    assert.equal(seven.stake_alpha, 5);
    assert.equal(seven.yield, 0.12);
    assert.equal(seven.pool_growth_7d, 0.12 / 50);
    assert.equal(seven.yield_unavailable_reason, null);
    // The membership on 12 is this address's own pool there, which it does
    // not hold and which reports no yield.
    for (const twelve of card.positions.filter((p) => p.netuid === 12)) {
      assert.equal(twelve.stake_alpha, 0);
      assert.equal(twelve.yield, null);
      assert.equal(twelve.pool_growth_7d, null);
      assert.equal(twelve.yield_unavailable_reason, "growth_not_measured");
    }
    assert.equal(card.yield_coverage, 1);
    // A holding on an unpriced subnet leaves the total unknown.
    const unpriced = buildAccountPortfolio(ROWS, SS58, {
      capital: {
        holdings: {
          rows: [
            capitalRow(SS58, 7, 4, 2, 0.1),
            capitalRow(SS58, 12, 1, null, null),
          ],
          capturedAt: 1_750_000_000_000,
        },
        pools: { rows: [], capturedAt: 0 },
      },
    });
    assert.equal(unpriced.total_stake_tao, null);
    assert.equal(
      unpriced.stake_captured_at,
      new Date(1_750_000_000_000).toISOString(),
    );
  });
});

describe("GET /api/v1/accounts/{ss58}/portfolio", () => {
  function neuronsEnv(rows: Row[]) {
    return {
      ...createLocalArtifactEnv(),
      METAGRAPH_HEALTH_DB: {
        prepare(sql: string) {
          return {
            bind: () => ({
              all: () =>
                Promise.resolve({
                  results: /FROM neurons WHERE hotkey/.test(sql) ? rows : [],
                }),
            }),
          };
        },
      },
    };
  }

  test("cold store → 200 with an empty portfolio", async () => {
    const res = await handleRequest(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${SS58}/portfolio`),
      neuronsEnv([]) as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(AccountPortfolioArtifactSchema),
    );
    assert.equal(body.data.position_count, 0);
    assert.equal(body.data.total_stake_tao, null);
    assert.equal(body.data.stake_breakdown, null);
    assert.deepEqual(body.data.positions, []);
  });

  test("forwards stake-pool holdings for an address with no memberships", async () => {
    const capturedAt = Date.parse("2026-12-10T12:00:00Z");
    const card = buildAccountPortfolio([], SS58, {
      capital: {
        holdings: {
          rows: [
            {
              hotkey: "5Holder",
              netuid: 0,
              alpha: 4,
              tao: 4,
              priced_at: null,
              growth: null,
              yield: null,
            },
          ],
          capturedAt,
        },
        pools: { rows: [], capturedAt },
      },
    });
    const res = await handleRequest(
      new Request(`https://api.metagraph.sh/api/v1/accounts/${SS58}/portfolio`),
      {
        ...createLocalArtifactEnv(),
        METAGRAPH_NEURONS_SOURCE: "data-api",
        DATA_API: { fetch: async () => Response.json(card) },
      } as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const { data } = await parseJsonBody(
      res,
      successEnvelopeSchema(AccountPortfolioArtifactSchema),
    );
    assert.deepEqual(data, card);
  });
});

describe("independent portfolio emission pricing", () => {
  test("prices only emission and preserves unpriced memberships without a principal estimate", () => {
    const out = buildAccountPortfolioRaw(
      [
        {
          netuid: 0,
          uid: 0,
          stake_tao: 50,
          emission_tao: 5,
          validator_permit: 1,
        },
        {
          netuid: 1,
          uid: 1,
          stake_tao: 800,
          emission_tao: 40,
          validator_permit: 0,
        },
        {
          netuid: 4,
          uid: 2,
          stake_tao: 12,
          emission_tao: 3,
          validator_permit: 0,
        },
      ],
      SS58,
      {
        priceByNetuid: new Map<number, number | null>([
          [1, 0.5],
          [4, null],
        ]),
      },
    );
    assert.equal(out.total_stake_tao, null);
    assert.equal(out.total_emission_tao, 25); // 5 + 40*0.5
    assert.equal(out.overall_yield, null);
    assert.equal(out.stake_concentration, null);
    const sn1 = out.positions.find((p) => p.netuid === 1)!;
    assert.equal(sn1.stake_alpha, null);
    assert.equal(sn1.emission_alpha, 40);
    assert.equal(out.position_count, 3);
    assert.deepEqual(
      out.positions.map((position) => position.netuid),
      [0, 1, 4],
    );
  });
});

describe("unavailableAccountPortfolioCapital", () => {
  test("clears old positive and zero financial values while preserving the complete evidence", () => {
    for (const legacyValue of [1200, 0]) {
      const original = {
        ss58: SS58,
        captured_at: "2026-07-05T00:00:00Z",
        position_count: 3,
        total_stake_tao: legacyValue,
        total_emission_tao: 80,
        overall_yield: legacyValue,
        stake_concentration: { total: legacyValue, holders: 3 },
        positions: [
          {
            netuid: 12,
            uid: 8,
            stake_alpha: legacyValue,
            emission_alpha: 30,
            yield: legacyValue,
          },
          {
            netuid: 7,
            uid: 4,
            stake_alpha: legacyValue,
            trust: 0.8,
            yield: legacyValue,
          },
          {
            netuid: 7,
            uid: 2,
            stake_alpha: legacyValue,
            active: false,
            yield: legacyValue,
          },
        ],
      };
      const before = structuredClone(original);
      const guarded = unavailableAccountPortfolioCapital(original);
      assert.equal(guarded.total_stake_tao, null);
      assert.equal(guarded.overall_yield, null);
      assert.equal(guarded.stake_concentration, null);
      assert.equal(guarded.total_emission_tao, 80);
      assert.equal(guarded.position_count, 3);
      assert.equal(guarded.captured_at, original.captured_at);
      assert.deepEqual(guarded.positions, [
        { netuid: 7, uid: 2, stake_alpha: null, active: false, yield: null },
        { netuid: 7, uid: 4, stake_alpha: null, trust: 0.8, yield: null },
        {
          netuid: 12,
          uid: 8,
          stake_alpha: null,
          emission_alpha: 30,
          yield: null,
        },
      ]);
      assert.deepEqual(
        original,
        before,
        "a guard must not mutate a shared cached response",
      );
      assert.deepEqual(unavailableAccountPortfolioCapital(guarded), guarded);
    }
  });

  test("preserves all complete memberships beyond a display-sized list", () => {
    const original = {
      position_count: 300,
      positions: Array.from({ length: 300 }, (_, index) => ({
        netuid: 299 - index,
        uid: index,
        stake_alpha: index,
        yield: index,
      })),
    };
    const guarded = unavailableAccountPortfolioCapital(original);
    const positions = guarded.positions as Row[];
    assert.equal(guarded.position_count, 300);
    assert.equal(positions.length, 300);
    assert.deepEqual(
      positions.map((position) => position.netuid),
      Array.from({ length: 300 }, (_, index) => index),
    );
    assert.ok(
      positions.every(
        (position) => position.stake_alpha === null && position.yield === null,
      ),
    );
    assert.equal(original.positions[0].netuid, 299);
  });

  test("does not invent a measured empty list when a legacy list is absent or malformed", () => {
    assert.equal(
      Object.hasOwn(unavailableAccountPortfolioCapital({}), "positions"),
      false,
    );
    for (const positions of [null, "unknown", { count: 1 }]) {
      const guarded = unavailableAccountPortfolioCapital({ positions });
      assert.equal(guarded.positions, positions);
      assert.equal(guarded.total_stake_tao, null);
    }
    const guarded = unavailableAccountPortfolioCapital({
      positions: [
        { netuid: 2, uid: null },
        "unknown",
        { netuid: 1, uid: null },
        null,
        { netuid: 1, uid: 3 },
        [],
        {},
      ],
    });
    const positions = guarded.positions as unknown[];
    assert.equal(positions.length, 7);
    assert.deepEqual(positions.slice(0, 3), [
      { netuid: 1, uid: 3, stake_alpha: null, yield: null },
      { netuid: 1, uid: null, stake_alpha: null, yield: null },
      { netuid: 2, uid: null, stake_alpha: null, yield: null },
    ]);
    assert.deepEqual(positions.slice(3), [
      "unknown",
      null,
      [],
      { stake_alpha: null, yield: null },
    ]);
  });
});
