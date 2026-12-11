import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "vitest";
import {
  buildSubnetYield,
  loadSubnetYield,
  parseSubnetYieldHistoryWindow,
  buildSubnetYieldHistory,
} from "../src/subnet-yield.ts";
import type { Row } from "./row-type.ts";

// Reads public/metagraph/openapi.json (the final published document), not
// schemas/api-components.schema.json: SubnetYieldArtifact became a
// types-epic B batch 2 (#8056) Zod-generated component, so the hand-edited
// bundle no longer declares it at all -- mirrors tests/
// validate-classification-enum-parity.test.ts's identical rationale for
// Classification.
const apiComponents = JSON.parse(
  readFileSync(
    new URL("../public/metagraph/openapi.json", import.meta.url),
    "utf8",
  ),
);

const CAPTURED = 1717000000000;

// One neurons-snapshot row.
function neuron(
  uid: number,
  {
    validator = false,
    stake,
    emission,
    captured = CAPTURED,
    block = 5000,
  }: {
    validator?: boolean;
    stake?: number | string | null;
    emission?: number | string | null;
    captured?: number | string | null;
    block?: number | string | null;
  } = {},
) {
  return {
    uid,
    hotkey: `5Hk${uid}`,
    validator_permit: validator ? 1 : 0,
    stake_tao: stake,
    emission_tao: emission,
    captured_at: captured,
    block_number: block,
  };
}

describe("buildSubnetYield", () => {
  test("cold / empty input yields a zeroed, schema-stable card", () => {
    for (const rows of [[], null, undefined]) {
      const d = buildSubnetYield(rows, 7);
      assert.equal(d.schema_version, 1);
      assert.equal(d.netuid, 7);
      assert.equal(d.captured_at, null);
      assert.equal(d.block_number, null);
      assert.equal(d.neuron_count, 0);
      assert.equal(d.validator_count, 0);
      assert.equal(d.miner_count, 0);
      assert.equal(d.total_stake_alpha, 0);
      assert.equal(d.subnet_yield, null);
      assert.equal(d.mean_yield, null);
      assert.equal(d.median_yield, null);
      assert.equal(d.p25_yield, null);
      assert.deepEqual(d.neurons, []);
    }
  });

  const set = [
    neuron(0, { validator: true, stake: 10, emission: 1 }), // yield 0.1
    neuron(1, { validator: true, stake: 10, emission: 2 }), // yield 0.2
    neuron(2, { stake: 10, emission: 3 }), // miner, yield 0.3
    neuron(3, { stake: 10, emission: 4 }), // miner, yield 0.4
  ];

  test("computes per-UID yield, role split, totals, and subnet aggregate yield", () => {
    const d = buildSubnetYield(set, 7) as Row;
    assert.equal(d.neuron_count, 4);
    assert.equal(d.validator_count, 2);
    assert.equal(d.miner_count, 2);
    assert.equal(d.total_stake_alpha, 40);
    assert.equal(d.total_emission_alpha, 10);
    assert.equal(d.subnet_yield, 0.25); // 10/40
    assert.equal(d.captured_at, new Date(CAPTURED).toISOString());
    assert.equal(d.block_number, 5000);
    const u3 = d.neurons.find((n: Row) => n.uid === 3);
    assert.equal(u3.yield, 0.4);
    assert.equal(u3.role, "miner");
  });

  test("sums thousands of UIDs in exact rao space, not compounding float error (#2922)", () => {
    // Each UID's stake/emission carries a real sub-TAO fractional component (not a
    // round number) -- plain `+=` float accumulation across a large neuron set would
    // drift from the true sum. Summing in rao BigInt space (the per-subnet analog of
    // the network-wide chain-yield fix #2933) must not.
    const rows = [];
    let expectedStakeRao = 0n;
    let expectedEmissionRao = 0n;
    for (let i = 0; i < 5000; i += 1) {
      const stakeTao = 1234.987654321 + i * 0.000000001;
      const emissionTao = 12.345678901 + i * 0.000000001;
      rows.push(neuron(i, { stake: stakeTao, emission: emissionTao }));
      expectedStakeRao += BigInt(Math.round(stakeTao * 1e9));
      expectedEmissionRao += BigInt(Math.round(emissionTao * 1e9));
    }
    const raoToTao = (rao: bigint) =>
      Number(rao / 1_000_000_000n) + Number(rao % 1_000_000_000n) / 1e9;
    const d = buildSubnetYield(rows, 7);
    assert.equal(
      d.total_stake_alpha,
      Math.round(raoToTao(expectedStakeRao) * 1e9) / 1e9,
    );
    assert.equal(
      d.total_emission_alpha,
      Math.round(raoToTao(expectedEmissionRao) * 1e9) / 1e9,
    );
  });

  test("computes mean, conventional median, and nearest-rank percentiles", () => {
    const d = buildSubnetYield(set, 7);
    assert.equal(d.mean_yield, 0.25); // (0.1+0.2+0.3+0.4)/4
    assert.equal(d.median_yield, 0.25); // even count -> (0.2+0.3)/2
    assert.equal(d.p25_yield, 0.1); // p25/p75/p90 stay nearest-rank
    assert.equal(d.p75_yield, 0.3);
    assert.equal(d.p90_yield, 0.4);
  });

  test("labels each UID above/below/at the median and ranks by yield desc", () => {
    // Odd count so the median is a real UID's yield, exercising all three labels.
    const d = buildSubnetYield(
      [
        neuron(0, { stake: 10, emission: 1 }), // yield 0.1
        neuron(1, { stake: 10, emission: 2 }), // yield 0.2 (== median)
        neuron(2, { stake: 10, emission: 3 }), // yield 0.3
      ],
      7,
    ) as Row;
    assert.equal(d.median_yield, 0.2); // odd count -> middle value
    assert.deepEqual(
      d.neurons.map((n: Row) => n.uid),
      [2, 1, 0], // yield desc
    );
    assert.equal(d.neurons.find((n: Row) => n.uid === 0).vs_median, "below");
    assert.equal(d.neurons.find((n: Row) => n.uid === 1).vs_median, "at");
    assert.equal(d.neurons.find((n: Row) => n.uid === 2).vs_median, "above");
  });

  test("median averages the two middle values for an even count (not lower-middle)", () => {
    const d = buildSubnetYield(
      [
        neuron(0, { stake: 10, emission: 2 }), // yield 0.2
        neuron(1, { stake: 10, emission: 4 }), // yield 0.4
      ],
      7,
    ) as Row;
    assert.equal(d.median_yield, 0.3); // (0.2 + 0.4) / 2, not the lower-middle 0.2
    assert.equal(d.neurons.find((n: Row) => n.uid === 0).vs_median, "below"); // 0.2 < 0.3
    assert.equal(d.neurons.find((n: Row) => n.uid === 1).vs_median, "above"); // 0.4 > 0.3
  });

  test("zero-stake UIDs get a null yield, are excluded from the distribution, and sink last", () => {
    const d = buildSubnetYield(
      [
        neuron(0, { validator: true, stake: 10, emission: 2 }), // yield 0.2
        neuron(1, { stake: 0, emission: 5 }), // no stake -> null yield
      ],
      7,
    ) as Row;
    const u1 = d.neurons.find((n: Row) => n.uid === 1);
    assert.equal(u1.yield, null);
    assert.equal(u1.vs_median, null);
    assert.equal(d.neurons[d.neurons.length - 1].uid, 1); // sinks to the bottom
    assert.equal(d.median_yield, 0.2); // only the defined yield counts
  });

  test("a dust-stake UID keeps its own yield but enters no spread (#13736)", () => {
    const d = buildSubnetYield(
      [
        neuron(0, { stake: 10, emission: 1 }), // yield 0.1
        neuron(1, { stake: 10, emission: 2 }), // yield 0.2
        neuron(2, { stake: 10, emission: 3 }), // yield 0.3
        neuron(3, { stake: 0.001, emission: 1 }), // a thousandth of an alpha: 1000
      ],
      7,
    ) as Row;
    assert.equal(d.mean_yield, 0.2);
    assert.equal(d.median_yield, 0.2);
    assert.equal(d.p90_yield, 0.3);
    // Its own return is published, ranked first and read against the
    // floored median, and the aggregate still counts its stake.
    assert.equal(d.neurons[0].uid, 3);
    assert.equal(d.neurons[0].yield, 1000);
    assert.equal(d.neurons[0].vs_median, "above");
    assert.equal(d.subnet_yield, 0.233325556); // 7 / 30.001
  });

  test("skips a malformed uid and coerces non-numeric stamp to null", () => {
    const d = buildSubnetYield(
      [
        { uid: null, validator_permit: 1, stake_tao: 9, emission_tao: 9 },
        { uid: 1.5, stake_tao: 9, emission_tao: 9 },
        neuron(2, {
          stake: "n/a",
          emission: "n/a",
          captured: "bad",
          block: "bad",
        }),
      ],
      7,
    );
    assert.equal(d.neuron_count, 0);
    assert.equal(d.captured_at, null);
    assert.equal(d.block_number, null);
  });

  test("reject blank stake_tao/emission_tao cells that coerce to 0", () => {
    for (const blank of ["", "   "]) {
      const skippedStake = buildSubnetYield(
        [neuron(1, { stake: blank, emission: 2 })],
        7,
      );
      assert.equal(
        skippedStake.neuron_count,
        0,
        `stake ${JSON.stringify(blank)}`,
      );

      const blankEmission = buildSubnetYield(
        [neuron(2, { stake: 10, emission: blank })],
        7,
      ) as Row;
      assert.equal(blankEmission.neuron_count, 1);
      assert.equal(blankEmission.neurons[0].emission_tao, null);
      assert.equal(blankEmission.neurons[0].yield, null);
      assert.equal(blankEmission.total_emission_alpha, 0);
      assert.equal(blankEmission.subnet_yield, null);
    }

    const nullStake = buildSubnetYield(
      [neuron(3, { stake: null, emission: 2 })],
      7,
    );
    assert.equal(nullStake.neuron_count, 0);

    const nullEmission = buildSubnetYield(
      [neuron(4, { stake: 10, emission: null })],
      7,
    ) as Row;
    assert.equal(nullEmission.neuron_count, 1);
    assert.equal(nullEmission.neurons[0].emission_tao, null);
    assert.equal(nullEmission.neurons[0].yield, null);

    const emissionSchema =
      apiComponents.components.schemas.SubnetYieldArtifact.properties.neurons
        .items.properties.emission_tao;
    // Since zod 4.6, z.toJSONSchema() emits a nullable number as the type
    // union `type: ["number", "null"]` rather than the anyOf branch form it
    // used through 4.4 -- same semantics, different JSON Schema idiom.
    assert.deepEqual(emissionSchema.type, ["number", "null"]);

    const negativeStake = buildSubnetYield(
      [neuron(5, { stake: -1, emission: 2 })],
      7,
    );
    assert.equal(negativeStake.neuron_count, 0);
  });

  test("subnet_yield ignores blank-emission stake in the aggregate denominator", () => {
    const d = buildSubnetYield(
      [
        neuron(1, { stake: 100, emission: "   " }),
        neuron(2, { stake: 100, emission: 10 }),
      ],
      7,
    );
    assert.equal(d.total_stake_alpha, 200);
    assert.equal(d.total_emission_alpha, 10);
    assert.equal(d.subnet_yield, 0.1);
  });

  test("a null D1 block_number stays null, not a fabricated genesis 0", () => {
    // block_number is a nullable INTEGER; Number(null) === 0 must not surface
    // as the real chain height 0 (the contract models it as ["integer","null"]).
    const d = buildSubnetYield(
      [neuron(0, { validator: true, stake: 10, emission: 1, block: null })],
      7,
    );
    assert.equal(d.block_number, null);
  });

  test("blank uid and block_number cells stay null (not uid/block 0)", () => {
    // Mirrors the blank-cell guard in metagraph-neurons.ts (#3020).
    for (const blank of ["", "   "]) {
      const skipped = buildSubnetYield(
        [{ ...neuron(1, { stake: 1, emission: 1 }), uid: blank }],
        7,
      );
      assert.equal(
        skipped.neuron_count,
        0,
        `neuron_count for uid ${JSON.stringify(blank)}`,
      );
      const block = buildSubnetYield(
        [neuron(1, { stake: 1, emission: 1, block: blank })],
        7,
      );
      assert.equal(
        block.block_number,
        null,
        `block_number for ${JSON.stringify(blank)}`,
      );
    }
  });

  test("coerces string-typed captured_at cells to ISO timestamps", () => {
    const d = buildSubnetYield(
      [
        neuron(0, {
          validator: true,
          stake: 10,
          emission: 1,
          captured: "1717000000000",
        }),
      ],
      7,
    );
    assert.equal(d.captured_at, new Date(1717000000000).toISOString());
  });

  test("a null D1 captured_at stays null, not a fabricated epoch 1970", () => {
    const d = buildSubnetYield(
      [neuron(0, { validator: true, stake: 10, emission: 1, captured: null })],
      7,
    );
    assert.equal(d.captured_at, null);
  });

  test("drops blank or out-of-range captured_at strings to null", () => {
    for (const captured of ["", "   ", "not-a-date", "8640000000000001"]) {
      const d = buildSubnetYield(
        [neuron(0, { validator: true, stake: 10, emission: 1, captured })],
        7,
      );
      assert.equal(d.captured_at, null, `captured=${JSON.stringify(captured)}`);
    }
  });

  test("ties break by uid, extra zero-stake UIDs sink, and a missing hotkey is null", () => {
    const d = buildSubnetYield(
      [
        neuron(5, { stake: 10, emission: 2 }), // yield 0.2
        neuron(2, { stake: 5, emission: 1 }), // yield 0.2 (ties uid 5)
        { uid: 7, stake_tao: 0, emission_tao: 1 }, // null yield, no hotkey field
        neuron(9, { stake: 0, emission: 3 }), // null yield
      ],
      7,
    ) as Row;
    // equal yields rank by uid ascending
    const defined = d.neurons
      .filter((n: Row) => n.yield != null)
      .map((n: Row) => n.uid);
    assert.deepEqual(defined, [2, 5]);
    // both null-yield UIDs sink to the bottom
    const tail = d.neurons
      .slice(-2)
      .map((n: Row) => n.uid)
      .sort((a: number, b: number) => a - b);
    assert.deepEqual(tail, [7, 9]);
    // a row with no hotkey field -> null
    assert.equal(d.neurons.find((n: Row) => n.uid === 7).hotkey, null);
  });

  test("reads validator_permit as SQLite 0/1: a numeric-string '0' stays a miner", () => {
    const d = buildSubnetYield(
      [
        { uid: 0, validator_permit: "0", stake_tao: 10, emission_tao: 1 },
        { uid: 1, validator_permit: 1, stake_tao: 10, emission_tao: 1 },
      ],
      7,
    ) as Row;
    assert.equal(d.validator_count, 1);
    assert.equal(d.miner_count, 1);
    assert.equal(d.neurons.find((n: Row) => n.uid === 0).role, "miner");
    assert.equal(d.neurons.find((n: Row) => n.uid === 1).role, "validator");
  });

  test("rounds tao + yield to rao precision", () => {
    const d = buildSubnetYield(
      [neuron(0, { stake: 3, emission: 1 })], // yield 0.333333333
      7,
    ) as Row;
    assert.equal(d.neurons[0].yield, 0.333333333);
  });
});

describe("loadSubnetYield", () => {
  test("reads the neurons snapshot for the subnet and shapes it", async () => {
    const calls: Row[] = [];
    const runner = async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return [
        neuron(0, { validator: true, stake: 10, emission: 2 }),
        neuron(1, { stake: 5, emission: 3 }),
      ];
    };
    const d = await loadSubnetYield(runner, 7);
    assert.match(calls[0].sql, /FROM neurons WHERE netuid = \?/);
    assert.match(calls[0].sql, /ORDER BY uid/);
    assert.equal(calls[0].params[0], 7);
    assert.equal(d.neuron_count, 2);
    assert.equal(d.netuid, 7);
  });

  test("a cold store yields an empty card", async () => {
    const d = await loadSubnetYield(async () => [], 7);
    assert.equal(d.neuron_count, 0);
    assert.deepEqual(d.neurons, []);
  });

  test("a non-array result degrades to an empty card", async () => {
    const d = await loadSubnetYield(
      (async () => null) as unknown as Parameters<typeof loadSubnetYield>[0],
      7,
    );
    assert.deepEqual(d.neurons, []);
  });
});

describe("parseSubnetYieldHistoryWindow", () => {
  test("accepts 7d / 30d / 90d", () => {
    assert.deepEqual(parseSubnetYieldHistoryWindow("7d"), {
      label: "7d",
      days: 7,
    });
    assert.deepEqual(parseSubnetYieldHistoryWindow("30d"), {
      label: "30d",
      days: 30,
    });
    assert.deepEqual(parseSubnetYieldHistoryWindow("90d"), {
      label: "90d",
      days: 90,
    });
  });

  test("defaults a missing/blank window to 30d", () => {
    assert.equal((parseSubnetYieldHistoryWindow(undefined) as Row).days, 30);
    assert.equal((parseSubnetYieldHistoryWindow("") as Row).days, 30);
    assert.equal((parseSubnetYieldHistoryWindow(null) as Row).days, 30);
  });

  test("rejects unsupported windows (incl. the longer history windows)", () => {
    for (const bad of ["1y", "all", "bogus", "0d"]) {
      const { error } = parseSubnetYieldHistoryWindow(bad) as Row;
      assert.equal(error.parameter, "window");
      assert.match(error.message, /7d, 30d, 90d/);
    }
  });
});

describe("buildSubnetYieldHistory", () => {
  test("computes a per-day yield-distribution trend, newest first", () => {
    // Rows arrive snapshot_date DESC. The newest day has a wider yield spread
    // (0.1 vs 0.05) than the even older day (both 0.1).
    const rows = [
      {
        snapshot_date: "2026-06-27",
        stake_tao: 100,
        emission_tao: 10,
        validator_permit: 1,
      },
      {
        snapshot_date: "2026-06-27",
        stake_tao: 100,
        emission_tao: 5,
        validator_permit: 0,
      },
      {
        snapshot_date: "2026-06-25",
        stake_tao: 100,
        emission_tao: 10,
        validator_permit: 1,
      },
      {
        snapshot_date: "2026-06-25",
        stake_tao: 100,
        emission_tao: 10,
        validator_permit: 0,
      },
    ];
    const data = buildSubnetYieldHistory(rows, 7, { window: "30d" }) as Row;
    assert.equal(data.schema_version, 1);
    assert.equal(data.netuid, 7);
    assert.equal(data.window, "30d");
    assert.equal(data.point_count, 2);
    assert.equal(data.oldest_day, "2026-06-25");
    assert.equal(data.newest_day, "2026-06-27");
    assert.equal(data.days_covered, 2);
    assert.equal(data.points[0].snapshot_date, "2026-06-27"); // newest first
    assert.equal(data.points[0].neuron_count, 2);
    assert.equal(data.points[0].validator_count, 1);
    assert.equal(data.points[0].yield_count, 2);
    // newest day yields 0.1 and 0.05 → median 0.075; older day both 0.1 → 0.1.
    assert.equal(data.points[0].median_yield, 0.075);
    assert.equal(data.points[1].median_yield, 0.1);
    // subnet_yield = total emission / total stake = 15/200 on the newest day.
    assert.equal(data.points[0].subnet_yield, 0.075);
    assert.equal(typeof data.points[0].p25_yield, "number");
    assert.equal(typeof data.points[0].p90_yield, "number");
  });

  test("excludes zero-stake UIDs from the distribution but counts the neuron", () => {
    const data = buildSubnetYieldHistory(
      [
        { snapshot_date: "2026-06-27", stake_tao: 100, emission_tao: 10 },
        { snapshot_date: "2026-06-27", stake_tao: 0, emission_tao: 5 }, // no stake → no yield
      ],
      1,
      { window: "7d" },
    ) as Row;
    assert.equal(data.points[0].neuron_count, 2);
    assert.equal(data.points[0].yield_count, 1); // only the staked UID
    assert.equal(data.points[0].median_yield, 0.1);
  });

  test("a dust-stake UID enters no day's spread but counts as a neuron (#13736)", () => {
    const data = buildSubnetYieldHistory(
      [
        { snapshot_date: "2026-06-27", stake_tao: 100, emission_tao: 10 },
        {
          snapshot_date: "2026-06-27",
          stake_tao: 0.000000001,
          emission_tao: 5,
        },
      ],
      1,
      { window: "7d" },
    ) as Row;
    assert.equal(data.points[0].neuron_count, 2);
    assert.equal(data.points[0].yield_count, 1);
    assert.equal(data.points[0].mean_yield, 0.1);
    assert.equal(data.points[0].p90_yield, 0.1);
  });

  test("drops the oldest (possibly partial) day when the read was capped", () => {
    const rows = [
      { snapshot_date: "2026-06-27", stake_tao: 100, emission_tao: 10 },
      { snapshot_date: "2026-06-26", stake_tao: 100, emission_tao: 10 },
    ];
    const data = buildSubnetYieldHistory(rows, 1, {
      window: "7d",
      capped: true,
    }) as Row;
    assert.equal(data.point_count, 1);
    assert.equal(data.points[0].snapshot_date, "2026-06-27");
    assert.equal(data.oldest_day, "2026-06-27");
    assert.equal(data.days_covered, 1);

    const partialOnly = buildSubnetYieldHistory(rows.slice(0, 1), 1, {
      capped: true,
    });
    assert.equal(partialOnly.point_count, 0);
    assert.equal(partialOnly.oldest_day, null);
    assert.equal(partialOnly.newest_day, null);
    assert.equal(partialOnly.days_covered, 0);
  });

  test("skips rows with no snapshot_date and is cold-store safe", () => {
    const data = buildSubnetYieldHistory(
      [
        { snapshot_date: null, stake_tao: 5, emission_tao: 1 },
        { snapshot_date: "2026-06-27", stake_tao: 100, emission_tao: 10 },
      ],
      3,
      { window: "30d" },
    );
    assert.equal(data.point_count, 1);
    for (const rows of [[], "nope", null]) {
      const empty = buildSubnetYieldHistory(
        rows as unknown as Parameters<typeof buildSubnetYieldHistory>[0],
        3,
        { window: "30d" },
      );
      assert.equal(empty.point_count, 0);
      assert.deepEqual(empty.points, []);
      assert.equal(empty.window, "30d");
      assert.equal(empty.oldest_day, null);
      assert.equal(empty.newest_day, null);
      assert.equal(empty.days_covered, 0);
    }
  });

  test("reject blank stake_tao/emission_tao cells in daily history points", () => {
    const data = buildSubnetYieldHistory(
      [
        { snapshot_date: "2026-06-27", stake_tao: null, emission_tao: 10 },
        { snapshot_date: "2026-06-27", stake_tao: "", emission_tao: 10 },
        { snapshot_date: "2026-06-27", stake_tao: 100, emission_tao: "   " },
        {
          snapshot_date: "2026-06-27",
          stake_tao: 100,
          emission_tao: 10,
          validator_permit: 1,
        },
      ],
      7,
      { window: "7d" },
    ) as Row;
    assert.equal(data.point_count, 1);
    assert.equal(data.points[0].neuron_count, 2);
    assert.equal(data.points[0].yield_count, 1);
    assert.equal(data.points[0].median_yield, 0.1);
    assert.equal(data.points[0].subnet_yield, 0.1);
  });

  test("a day with no staked UIDs yields null distribution metrics", () => {
    const data = buildSubnetYieldHistory(
      [{ snapshot_date: "2026-06-27", stake_tao: 0, emission_tao: 5 }],
      1,
      { window: "7d" },
    ) as Row;
    assert.equal(data.points[0].yield_count, 0);
    assert.equal(data.points[0].median_yield, null);
    assert.equal(data.points[0].mean_yield, null);
    assert.equal(data.points[0].subnet_yield, null); // no stake
  });

  test("an omitted window is emitted as null", () => {
    assert.equal(buildSubnetYieldHistory([], 5).window, null);
  });
});
