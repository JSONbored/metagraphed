// One subnet's weight-setter leaderboard read from the chain-weight-setters
// projection.
//
// Measured live 2026-12-03: 1,052 setter pairs over 7d while the lane stored
// the top 1,000, and /subnets/{n}/weights/setters answered an empty
// leaderboard for every subnet. The failures pinned here look like answers: a
// slice of a page published as a subnet's whole, another subnet's setters in
// this one's totals, and a decline of every tier published as "nobody set
// weights".

import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { loadSubnetWeightSettersFromArtifact } from "../src/subnet-weight-setters-artifact.ts";
import { loadSubnetWeightSetters } from "../src/subnet-weight-setters-loader.ts";
import { CHAIN_WEIGHT_SETTERS_PROJECTION_KEY } from "../src/chain-weight-setters-artifact.ts";

type Row = Record<string, unknown>;

const PAIRS = 1_052;
const SUBNETS = 132;

/** The lane's stored rows: every pair, ranked by count, as the lane writes them. */
function population(pairs = PAIRS): Row[] {
  return Array.from({ length: pairs }, (_, i) => ({
    netuid: i % SUBNETS,
    uid: Math.floor(i / SUBNETS),
    weight_sets: pairs - i,
    first_set: 1_785_000_000_000,
    last_set: 1_785_000_000_000 + i,
  }));
}

function body(rows: Row[], distinct: number, window = "7d") {
  return {
    schema_version: 1,
    windows: {
      [window]: {
        days: 7,
        totals: {
          weight_sets: rows.reduce((sum, r) => sum + Number(r.weight_sets), 0),
          distinct_setters: distinct,
          newest_observed: 1_785_000_001_000,
        },
        rows,
      },
    },
  };
}

function envWith(value: unknown) {
  return {
    METAGRAPH_ARCHIVE: {
      get(key: string) {
        if (key !== CHAIN_WEIGHT_SETTERS_PROJECTION_KEY)
          return Promise.resolve(null);
        return Promise.resolve({ json: () => Promise.resolve(value) });
      },
    },
  } as unknown as Env;
}

/** What one subnet's slice must equal, computed independently of the reader. */
function expected(rows: Row[], netuid: number) {
  const mine = rows.filter((r) => r.netuid === netuid);
  return {
    count: mine.length,
    sets: mine.reduce((sum, r) => sum + Number(r.weight_sets), 0),
    newest: Math.max(...mine.map((r) => Number(r.last_set))),
  };
}

describe("loadSubnetWeightSettersFromArtifact", () => {
  test("a population above 1,000 pairs serves every subnet whole, including the least active setters", async () => {
    const rows = population();
    // Netuid 127 holds pairs 127, 259, ... 1,051: its last setters sit past
    // pair 1,000, which the old capped lane never stored.
    const slice = await loadSubnetWeightSettersFromArtifact(
      envWith(body(rows, PAIRS)),
      127,
      { window: "7d", limit: 50 },
    );
    const want = expected(rows, 127);
    assert.ok(slice);
    assert.equal(slice.totals.distinct_setters, want.count);
    assert.equal(slice.totals.weight_sets, want.sets);
    assert.equal(slice.totals.newest_observed, want.newest);
    assert.ok(
      slice.rows.some((r) => Number(r.uid) * SUBNETS + 127 >= 1_000),
      "a setter beyond the old cap is missing",
    );
    assert.ok(slice.rows.every((r) => r.netuid === 127));
  });

  test("the page is capped by limit, the totals are not", async () => {
    const rows = population();
    const slice = await loadSubnetWeightSettersFromArtifact(
      envWith(body(rows, PAIRS)),
      1,
      { window: "7d", limit: 3 },
    );
    assert.equal(slice?.rows.length, 3);
    assert.equal(slice?.totals.distinct_setters, expected(rows, 1).count);
    // Ranked as the lane stored them.
    const counts = slice!.rows.map((r) => Number(r.weight_sets));
    assert.deepEqual(
      counts,
      [...counts].sort((a, b) => b - a),
    );
  });

  test("declines a capped page: the old lane's 1,000 of 1,052 pairs", async () => {
    const rows = population().slice(0, 1_000);
    assert.equal(
      await loadSubnetWeightSettersFromArtifact(
        envWith(body(rows, PAIRS)),
        127,
        { window: "7d", limit: 50 },
      ),
      null,
    );
  });

  test("a measured quiet window is a whole zero, not a decline", async () => {
    const slice = await loadSubnetWeightSettersFromArtifact(
      envWith({
        schema_version: 1,
        windows: { "7d": { days: 7, totals: {}, rows: [] } },
      }),
      1,
      { window: "7d", limit: 50 },
    );
    assert.deepEqual(slice?.totals, {
      weight_sets: 0,
      distinct_setters: 0,
      newest_observed: null,
    });
  });

  test("an unreadable count or time is skipped, and the newest set is the maximum, not the last row", async () => {
    const rows = [
      { netuid: 5, uid: 1, weight_sets: 4, last_set: 9 },
      { netuid: 5, uid: 2, weight_sets: "x", last_set: null },
      { netuid: 5, uid: 3, weight_sets: 2, last_set: 3 },
    ];
    const slice = await loadSubnetWeightSettersFromArtifact(
      envWith(body(rows as Row[], 3)),
      5,
      { window: "7d", limit: 50 },
    );
    assert.deepEqual(slice?.totals, {
      weight_sets: 6,
      distinct_setters: 3,
      newest_observed: 9,
    });
  });

  test("declines a missing object, a window not stored, and an unbound store", async () => {
    for (const [label, env, window] of [
      ["missing", envWith(null), "7d"],
      ["window not stored", envWith(body(population(), PAIRS)), "30d"],
      ["unbound", {} as Env, "7d"],
    ] as const) {
      assert.equal(
        await loadSubnetWeightSettersFromArtifact(env, 1, {
          window,
          limit: 50,
        }),
        null,
        label,
      );
    }
  });
});

describe("loadSubnetWeightSetters", () => {
  test("serves the projection without asking the lakehouse", async () => {
    const seen: string[] = [];
    const rows = population();
    const card = await loadSubnetWeightSetters(envWith(body(rows, PAIRS)), 1, {
      windowLabel: "7d",
      windowDays: 7,
      limit: 50,
      query: async (_env, sql) => {
        seen.push(sql);
        return null;
      },
    });
    assert.equal(card.distinct_setters, expected(rows, 1).count);
    assert.equal(card.weight_sets, expected(rows, 1).sets);
    assert.equal(card.degraded, undefined);
    assert.ok(
      seen.every((sql) => !sql.includes("WeightsSet")),
      "the lakehouse was read",
    );
  });

  test("falls to the lakehouse when the projection declines", async () => {
    const card = await loadSubnetWeightSetters(envWith(null), 7, {
      windowLabel: "7d",
      windowDays: 7,
      limit: 50,
      query: async (_env, sql) => {
        if (sql.includes("ORDER BY"))
          return [{ netuid: 7, uid: 3, weight_sets: 40, last_set: 9 }];
        if (sql.includes("FROM (")) return [{ distinct_setters: 14 }];
        return [{ weight_sets: 2_750, newest_observed: 9 }];
      },
    });
    assert.equal(card.distinct_setters, 14);
    assert.equal(card.weight_sets, 2_750);
    assert.equal(card.degraded, undefined);
  });

  test("a decline of every tier is a MARKED empty leaderboard", async () => {
    const card = await loadSubnetWeightSetters(envWith(null), 1, {
      windowLabel: "7d",
      windowDays: 7,
      limit: 50,
      query: async () => null,
    });
    assert.equal(card.distinct_setters, 0);
    assert.deepEqual(card.setters, []);
    assert.ok(
      card.degraded,
      "an unread leaderboard published as a measurement",
    );
  });
});
