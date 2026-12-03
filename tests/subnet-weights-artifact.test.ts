// The per-subnet weights card read from the chain-weights projection.
//
// Measured live 2026-12-03: /chain/weights served SN1 at 9 setters and 4,225
// sets from this projection while /subnets/1/weights answered 0 / 0 with a
// null observed_at and no degraded marker, because the card's only tier was a
// lakehouse read that timed out. The failures pinned here are the ones that
// look like an answer: another subnet's row leaking into this one, a window
// the lane never stored answered with another window, and a decline of every
// tier published as an unmarked zero.

import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { loadSubnetWeightsFromArtifact } from "../src/subnet-weights-artifact.ts";
import { loadSubnetWeights } from "../src/subnet-weights-loader.ts";
import { CHAIN_WEIGHTS_PROJECTION_KEY } from "../src/chain-weights-artifact.ts";

const NEWEST = 1_785_700_500_000;

/** An R2 double returning `body` for the projection key and null otherwise. */
function envWith(body: unknown, opts: { throws?: boolean } = {}) {
  const keys: string[] = [];
  return {
    keys,
    env: {
      METAGRAPH_ARCHIVE: {
        get(key: string) {
          keys.push(key);
          if (opts.throws) return Promise.reject(new Error("r2 down"));
          if (key !== CHAIN_WEIGHTS_PROJECTION_KEY) {
            return Promise.resolve(null);
          }
          return Promise.resolve({ json: () => Promise.resolve(body) });
        },
      },
    } as unknown as Env,
  };
}

const BODY = {
  schema_version: 1,
  generated_at: "2026-12-03T10:20:00.000Z",
  windows: {
    "7d": {
      days: 7,
      network: { distinct_setters: 23, newest_observed: NEWEST + 9 },
      rows: [
        {
          netuid: 62,
          weight_sets: 4_392,
          distinct_setters: 14,
          last_observed: NEWEST + 9,
        },
        {
          netuid: 1,
          weight_sets: 4_225,
          distinct_setters: 9,
          last_observed: NEWEST,
        },
      ],
    },
    "30d": {
      days: 30,
      network: { distinct_setters: 30, newest_observed: NEWEST },
      rows: [
        {
          netuid: 1,
          weight_sets: 18_000,
          distinct_setters: 10,
          last_observed: NEWEST,
        },
      ],
    },
  },
};

describe("loadSubnetWeightsFromArtifact", () => {
  test("serves the subnet's own row from the chain lane's artifact", async () => {
    const { env, keys } = envWith(BODY);
    const card = await loadSubnetWeightsFromArtifact(env, 1, { window: "7d" });
    assert.deepEqual(card, {
      schema_version: 1,
      netuid: 1,
      window: "7d",
      observed_at: new Date(NEWEST).toISOString(),
      distinct_setters: 9,
      weight_sets: 4_225,
      sets_per_setter: 469.44,
    });
    assert.deepEqual(keys, [CHAIN_WEIGHTS_PROJECTION_KEY]);
  });

  test("never answers with another subnet's row or the network's newest set", async () => {
    const { env } = envWith(BODY);
    const card = await loadSubnetWeightsFromArtifact(env, 1, { window: "7d" });
    assert.notEqual(card?.distinct_setters, 14, "read SN62's row");
    assert.notEqual(
      card?.observed_at,
      new Date(NEWEST + 9).toISOString(),
      "stamped the network's newest set on one subnet",
    );
  });

  test("a subnet the lane stored no row for is a measured zero, not a decline", async () => {
    // The lane stores the whole population, so no row means no setters.
    const { env } = envWith(BODY);
    const card = await loadSubnetWeightsFromArtifact(env, 104, {
      window: "7d",
    });
    assert.equal(card?.distinct_setters, 0);
    assert.equal(card?.weight_sets, 0);
    assert.equal(card?.observed_at, null);
    assert.equal(card?.degraded, undefined);
  });

  test("reads the requested window and defaults to 7d", async () => {
    const { env } = envWith(BODY);
    const month = await loadSubnetWeightsFromArtifact(env, 1, {
      window: "30d",
    });
    assert.equal(month?.weight_sets, 18_000);
    assert.equal(month?.window, "30d");
    const fallback = await loadSubnetWeightsFromArtifact(env, 1);
    assert.equal(fallback?.window, "7d");
    assert.equal(fallback?.weight_sets, 4_225);
  });

  test("declines a window the lane did not store, a missing or malformed body, and a failed read", async () => {
    const without30d = { ...BODY, windows: { "7d": BODY.windows["7d"] } };
    for (const [label, env, window] of [
      ["window not stored", envWith(without30d).env, "30d"],
      ["window not offered", envWith(BODY).env, "90d"],
      ["missing object", envWith(null).env, "7d"],
      ["malformed body", envWith({ windows: { "7d": { rows: 3 } } }).env, "7d"],
      ["read failed", envWith(BODY, { throws: true }).env, "7d"],
      ["unbound", {} as Env, "7d"],
    ] as const) {
      assert.equal(
        await loadSubnetWeightsFromArtifact(env, 1, { window }),
        null,
        label,
      );
    }
  });
});

describe("loadSubnetWeights", () => {
  test("serves the projection without asking the lakehouse", async () => {
    const seen: string[] = [];
    const { env } = envWith(BODY);
    const card = await loadSubnetWeights(env, 1, {
      windowLabel: "7d",
      windowDays: 7,
      query: async (_env, sql) => {
        seen.push(sql);
        return null;
      },
    });
    assert.equal(card.distinct_setters, 9);
    assert.deepEqual(seen, []);
  });

  test("falls to the lakehouse when the projection declines", async () => {
    const { env } = envWith(null);
    const card = await loadSubnetWeights(env, 7, {
      windowLabel: "7d",
      windowDays: 7,
      query: async (_env, sql) => {
        if (sql.includes("ORDER BY"))
          return [{ netuid: 7, uid: 3, weight_sets: 40 }];
        if (sql.includes("FROM (")) return [{ distinct_setters: 14 }];
        return [{ weight_sets: 2_750, newest_observed: NEWEST }];
      },
    });
    assert.equal(card.distinct_setters, 14);
    assert.equal(card.weight_sets, 2_750);
    assert.equal(card.degraded, undefined);
  });

  test("a decline of every tier is a MARKED zero, never a confident one", async () => {
    const { env } = envWith(null);
    const card = await loadSubnetWeights(env, 1, {
      windowLabel: "30d",
      windowDays: 30,
      query: async () => null,
    });
    assert.equal(card.distinct_setters, 0);
    assert.equal(card.weight_sets, 0);
    assert.equal(card.window, "30d");
    assert.ok(card.degraded, "an unread card published as a measurement");
  });
});
