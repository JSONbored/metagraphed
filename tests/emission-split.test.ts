// #10928: the recipient split, and the 18% that is not in the rows.
//
// The fixture is a default-split subnet as the chain weighs it: half of the UID
// set's emission is dividends and half is incentive, 295.2016 alpha a tempo.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildSubnetEmissionSplitHistory,
  currentPay,
  emissionSplitWindowLabel,
  EMISSION_SPLIT_HISTORY_ROW_CAP,
  parseEmissionSplitHistoryWindow,
  PER_SUBNET_SPLIT_FIRST_DAY,
  splitForDay,
  splitOfRow,
  SUBNET_EMISSION_SPLIT_FIELD_SOURCES,
} from "../src/emission-split.ts";
import { OWNER_CUT } from "../src/revenue-coverage.ts";
import type { SubnetEmissionHistory } from "../src/subnet-emission-store.ts";
import { SubnetEmissionSplitHistoryArtifactSchema } from "../schemas-src/routes/emission-split.ts";

type Row = Record<string, unknown>;

/** Three validators sharing the dividends, five earning miners and one on
 * zero. `alpha_out_emission: 1` is the usual value,
 * so a day totals 7200 alpha. */
function sn74Day(date: string, extra: Row = {}): Row[] {
  const base = {
    snapshot_date: date,
    alpha_out_emission: 1,
    alpha_price_tao: 0.0135,
    ...extra,
  };
  const rows: Row[] = [
    ...[0.35, 0.45, 0.2].map((dividends) => ({
      ...base,
      validator_permit: true,
      dividends,
      incentive: 0,
      emission_tao: 147.6008 * dividends,
    })),
  ];
  for (const incentive of [0.2, 0.2, 0.2, 0.2, 0.2, 0]) {
    rows.push({
      ...base,
      validator_permit: false,
      dividends: 0,
      incentive,
      emission_tao: 147.6008 * incentive,
    });
  }
  return rows;
}

describe("how the UID set was paid", () => {
  test("each side is its slot's part of what the set was paid", () => {
    const out = buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {
      window: "30d",
    });
    const p = out.points as Row[];
    assert.equal(out.point_count, 1);
    // 295.2016 alpha is the per-tempo sum every 360-tempo subnet with
    // alpha_out_emission 1 carries — measured live across 128 subnets.
    assert.ok(Math.abs((p[0].uid_alpha as number) - 295.2016) < 0.001);
    assert.equal(p[0].validator_share_of_uid, 0.5);
    assert.equal(p[0].miner_share_of_uid, 0.5);
    assert.ok(Math.abs((p[0].validator_alpha as number) - 147.6008) < 1e-6);
  });

  test("counts separate the population from who actually earned", () => {
    const p = (
      buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {})
        .points as Row[]
    )[0];
    assert.equal(p.validator_count, 3);
    assert.equal(p.miner_count, 6);
    assert.equal(p.earning_validator_count, 3);
    // Five of six. A zero-emission UID is still a registered miner, and
    // dropping it would shrink the denominator and overstate participation.
    assert.equal(p.earning_miner_count, 5);
    assert.equal(p.neuron_count, 9);
  });
});

describe("THE OWNER LEG IS NOT IN THE ROWS", () => {
  test("the three whole-day shares sum to 1", () => {
    const p = (
      buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {})
        .points as Row[]
    )[0];
    const sum =
      (p.owner_share as number) +
      (p.validator_share as number) +
      (p.miner_share as number);
    assert.ok(
      Math.abs(sum - 1) < 1e-6,
      `shares must account for the whole day, got ${sum}`,
    );
  });

  test("summing only the rows would lose exactly the owner cut", () => {
    // The bug this module exists to avoid: uid_alpha is 82% of the day, not
    // all of it, and a split built from the rows alone would publish shares of
    // 82% while calling them shares of the emission.
    const p = (
      buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {})
        .points as Row[]
    )[0];
    const total = p.total_alpha as number;
    const uid = p.uid_alpha as number;
    assert.equal(total, 7200);
    // 295.2016 per tempo is not the daily total; the RATIO is what carries.
    assert.ok(
      Math.abs((p.owner_alpha as number) / total - OWNER_CUT) < 1e-9,
      "the owner leg is exactly the protocol cut of the day",
    );
    assert.ok(
      Math.abs(
        (p.validator_share as number) / (p.validator_share_of_uid as number) -
          (1 - OWNER_CUT),
      ) < 1e-6,
      "a whole-day validator share is its per-UID share scaled by the non-owner remainder",
    );
    assert.ok(uid > 0);
  });

  test("owner_cut is 18%, not one sixth", () => {
    const p = (
      buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {})
        .points as Row[]
    )[0];
    // 11796/65535. The difference from 1/6 is ~6 TAO/day on SN64, and it is
    // imported from revenue-coverage.ts rather than restated so /owner-cut,
    // /revenue and this route cannot disagree.
    assert.ok(Math.abs((p.owner_cut as number) - 0.179995422) < 1e-9);
    assert.notEqual(p.owner_cut, 1 / 6);
  });

  test("a caller may override the cut, and a nonsense one falls back", () => {
    const withZero = (
      buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {
        ownerCut: 0,
      }).points as Row[]
    )[0];
    assert.equal(withZero.owner_alpha, 0);
    assert.equal(withZero.owner_share, 0);
    // A subnet with owner_cut_enabled false gives the whole day to the UID set.
    const sum =
      (withZero.owner_share as number) +
      (withZero.validator_share as number) +
      (withZero.miner_share as number);
    assert.ok(Math.abs(sum - 1) < 1e-6);

    for (const bad of [Number.NaN, -1, 2, Number.POSITIVE_INFINITY]) {
      const p = (
        buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {
          ownerCut: bad,
        }).points as Row[]
      )[0];
      assert.ok(
        Math.abs((p.owner_cut as number) - OWNER_CUT) < 1e-9,
        `an out-of-range cut must fall back, got ${p.owner_cut}`,
      );
    }
  });
});

describe("how the set was paid survives an unknown day total", () => {
  test("a day with no alpha_out_emission keeps its ratio", () => {
    const rows = sn74Day("2026-08-12").map((r) => ({
      ...r,
      alpha_out_emission: null,
    }));
    const p = (
      buildSubnetEmissionSplitHistory(rows, 74, {}).points as Row[]
    )[0];
    // The whole reconstructed half declines...
    assert.equal(p.total_alpha, null);
    assert.equal(p.owner_alpha, null);
    assert.equal(p.owner_share, null);
    assert.equal(p.validator_share, null);
    assert.equal(p.miner_share, null);
    assert.equal(p.total_tao, null);
    // ...and the split of the UID set is untouched: it is a real answer.
    assert.equal(p.validator_share_of_uid, 0.5);
    assert.ok((p.uid_alpha as number) > 0);
    assert.equal(p.earning_miner_count, 5);
  });

  test("a day that emitted nothing has null ratios, never 0", () => {
    // 0 would read as "validators received none of it", which is a different
    // claim from "there was nothing to receive".
    const rows = sn74Day("2026-08-12").map((r) => ({
      ...r,
      emission_tao: 0,
    }));
    const p = (
      buildSubnetEmissionSplitHistory(rows, 74, {}).points as Row[]
    )[0];
    assert.equal(p.uid_alpha, 0);
    assert.equal(p.validator_share_of_uid, null);
    assert.equal(p.miner_share_of_uid, null);
    assert.equal(p.validator_share, null);
    assert.equal(p.earning_miner_count, 0);
    // The population is still real.
    assert.equal(p.miner_count, 6);
  });

  test("total_tao declines when either input is missing", () => {
    const noPrice = sn74Day("2026-08-12").map((r) => ({
      ...r,
      alpha_price_tao: null,
    }));
    const p = (
      buildSubnetEmissionSplitHistory(noPrice, 74, {}).points as Row[]
    )[0];
    assert.equal(p.alpha_price_tao, null);
    assert.equal(p.total_tao, null);
    assert.equal(p.total_alpha, 7200, "the alpha leg is unaffected");
  });
});

describe("the series", () => {
  test("groups by day, newest first, and reports the depth it found", () => {
    const rows = [
      ...sn74Day("2026-08-12"),
      ...sn74Day("2026-08-11"),
      ...sn74Day("2026-08-10"),
    ];
    const out = buildSubnetEmissionSplitHistory(rows, 74, { window: "30d" });
    assert.equal(out.point_count, 3);
    assert.deepEqual(
      (out.points as Row[]).map((p) => p.snapshot_date),
      ["2026-08-12", "2026-08-11", "2026-08-10"],
    );
    // A 30d window over 3 days of rollup reports 3, not 30.
    assert.equal(out.window, "30d");
    assert.equal(out.days_covered, 3);
    assert.equal(out.oldest_day, "2026-08-10");
    assert.equal(out.newest_day, "2026-08-12");
  });

  test("a capped read excludes the oldest day from both points and miner earnings", () => {
    const newest = sn74Day("2026-08-12");
    const rows = [
      ...newest,
      {
        snapshot_date: "2026-08-11",
        validator_permit: false,
        uid: 255,
        emission_tao: 10,
      },
    ];
    const out = buildSubnetEmissionSplitHistory(rows, 74, { capped: true });
    assert.equal(out.point_count, 1);
    assert.equal((out.points as Row[])[0].snapshot_date, "2026-08-12");
    assert.equal(out.days_covered, 1);
    assert.equal(out.oldest_day, "2026-08-12");
    assert.deepEqual(
      out.miner_earnings,
      buildSubnetEmissionSplitHistory(newest, 74).miner_earnings,
    );
  });

  test("a capped read of a single day has no complete point or earnings", () => {
    const out = buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {
      capped: true,
    });
    assert.equal(out.point_count, 0);
    assert.equal(out.days_covered, 0);
    assert.equal(out.oldest_day, null);
    assert.equal(out.miner_earnings, null);
  });

  test("rows with no usable snapshot_date are skipped, not thrown on", () => {
    const rows = [
      { snapshot_date: null, validator_permit: true, emission_tao: 1 },
      { snapshot_date: "", validator_permit: true, emission_tao: 1 },
      ...sn74Day("2026-08-12"),
    ];
    const out = buildSubnetEmissionSplitHistory(rows, 74, {});
    assert.equal(out.point_count, 1);
  });

  test("a cold store is an empty series, never a throw or a 404", () => {
    for (const empty of [null, undefined, []]) {
      const out = buildSubnetEmissionSplitHistory(empty, 74, {
        window: "7d",
      });
      assert.equal(out.point_count, 0);
      assert.deepEqual(out.points, []);
      assert.equal(out.netuid, 74);
      assert.equal(out.window, "7d");
    }
  });

  test("the row cap leaves head room over a full 90d read", () => {
    // 256 UIDs x 90 days ~= 23k.
    assert.ok(EMISSION_SPLIT_HISTORY_ROW_CAP > 256 * 90);
  });
});

describe("boolean and numeric cells from either dialect", () => {
  test("validator_permit is read as true from both Postgres and SQLite", () => {
    // Postgres answers `true`; the SQLite double answers `1`. A misread here
    // flips a UID between the two legs this module exists to separate.
    const rows = [
      {
        snapshot_date: "2026-08-12",
        validator_permit: 1,
        emission_tao: 10,
        alpha_out_emission: 1,
      },
      {
        snapshot_date: "2026-08-12",
        validator_permit: true,
        emission_tao: 10,
        alpha_out_emission: 1,
      },
      {
        snapshot_date: "2026-08-12",
        validator_permit: 0,
        emission_tao: 5,
        alpha_out_emission: 1,
      },
      {
        snapshot_date: "2026-08-12",
        validator_permit: false,
        emission_tao: 5,
        alpha_out_emission: 1,
      },
    ];
    const p = (
      buildSubnetEmissionSplitHistory(rows, 74, {}).points as Row[]
    )[0];
    assert.equal(p.validator_count, 2);
    assert.equal(p.miner_count, 2);
    // Rows recorded without either pay column are read by their permit.
    assert.equal(p.earning_validator_count, 2);
    assert.equal(p.earning_miner_count, 2);
    assert.equal(p.validator_alpha, 15);
    assert.equal(p.miner_alpha, 15);
  });

  test("a negative or non-finite cell is read as absent, not as a value", () => {
    // Number("") is 0 and Number("x") is NaN; a negative emission is not a
    // thing the chain produces. All three must read as "no figure" rather than
    // being summed into a leg.
    const rows = [
      {
        snapshot_date: "2026-08-12",
        validator_permit: false,
        emission_tao: -5,
        alpha_out_emission: -1,
      },
      {
        snapshot_date: "2026-08-12",
        validator_permit: false,
        emission_tao: "not a number",
        alpha_out_emission: -1,
      },
    ];
    const p = (
      buildSubnetEmissionSplitHistory(rows, 74, {}).points as Row[]
    )[0];
    assert.equal(p.miner_alpha, 0);
    assert.equal(p.earning_miner_count, 0);
    assert.equal(p.miner_count, 2, "the UIDs are still registered");
    // A negative alpha_out_emission is likewise not a day total.
    assert.equal(p.total_alpha, null);
  });

  test("a blank emission cell counts the UID but adds nothing", () => {
    // Number("") is 0, and a fabricated zero is a measurement this must not
    // invent — but the UID is still registered and still earned nothing.
    const rows = [
      {
        snapshot_date: "2026-08-12",
        validator_permit: false,
        emission_tao: "",
        alpha_out_emission: 1,
      },
      {
        snapshot_date: "2026-08-12",
        validator_permit: false,
        emission_tao: null,
        alpha_out_emission: 1,
      },
    ];
    const p = (
      buildSubnetEmissionSplitHistory(rows, 74, {}).points as Row[]
    )[0];
    assert.equal(p.miner_count, 2);
    assert.equal(p.earning_miner_count, 0);
    assert.equal(p.miner_alpha, 0);
  });
});

describe("the window vocabulary", () => {
  test("accepts the published set and defaults to 30d", () => {
    assert.deepEqual(parseEmissionSplitHistoryWindow("7d"), {
      label: "7d",
      days: 7,
    });
    assert.deepEqual(parseEmissionSplitHistoryWindow(undefined), {
      label: "30d",
      days: 30,
    });
    assert.deepEqual(parseEmissionSplitHistoryWindow(""), {
      label: "30d",
      days: 30,
    });
  });

  test("the label helper defaults an absent window and passes a set one through", () => {
    // Both arms driven directly. In production `parseArgumentsAtDispatch`
    // fills the GraphQL resolver's argument from the published schema, so the
    // fallback arm is unreachable there -- which is exactly why the guard was
    // pulled out here, where it can be proven rather than ignored.
    assert.equal(emissionSplitWindowLabel("7d"), "7d");
    assert.equal(emissionSplitWindowLabel("90d"), "90d");
    assert.equal(emissionSplitWindowLabel(undefined), "30d");
    assert.equal(emissionSplitWindowLabel(null), "30d");
  });

  test("an unsupported window is a stated error, not a silent default", () => {
    for (const bad of ["1y", "all", "31d"]) {
      const parsed = parseEmissionSplitHistoryWindow(bad);
      assert.ok("error" in parsed && parsed.error, `${String(bad)}`);
    }
    // A NON-STRING is treated as absent and defaults, matching
    // parseSubnetYieldHistoryWindow. It is unreachable in practice — the MCP
    // input schema types `window` as a string enum and the GraphQL arg is
    // String, so a number is rejected before it reaches here — but the
    // fallback is the documented behaviour rather than an error.
    assert.deepEqual(parseEmissionSplitHistoryWindow(7), {
      label: "30d",
      days: 30,
    });
    assert.deepEqual(parseEmissionSplitHistoryWindow(null), {
      label: "30d",
      days: 30,
    });
    const parsed = parseEmissionSplitHistoryWindow("1y");
    assert.equal(
      "error" in parsed && parsed.error?.parameter,
      "window",
      "the analyticsQueryError shape carries which parameter failed",
    );
  });
});

describe("the contract", () => {
  test("the builder's output validates against the served schema", () => {
    const out = buildSubnetEmissionSplitHistory(
      [...sn74Day("2026-08-12"), ...sn74Day("2026-08-11")],
      74,
      { window: "30d" },
    );
    const parsed = SubnetEmissionSplitHistoryArtifactSchema.safeParse(out);
    assert.equal(
      parsed.success,
      true,
      JSON.stringify(parsed.error?.issues?.slice(0, 3)),
    );
  });

  test("an empty series validates too", () => {
    assert.equal(
      SubnetEmissionSplitHistoryArtifactSchema.safeParse(
        buildSubnetEmissionSplitHistory([], 74, { window: "7d" }),
      ).success,
      true,
    );
  });

  test("field_sources rides with the payload, from the builder", () => {
    // Emitted once, by the builder, so REST/MCP/GraphQL publish byte-identical
    // provenance instead of three copies free to drift.
    const out = buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {});
    assert.deepEqual(out.field_sources, SUBNET_EMISSION_SPLIT_FIELD_SOURCES);
    // The measured/reconstructed line is the point of the map.
    assert.equal(
      SUBNET_EMISSION_SPLIT_FIELD_SOURCES["points.uid_alpha"].kind,
      "measured",
    );
    assert.equal(
      SUBNET_EMISSION_SPLIT_FIELD_SOURCES["points.validator_alpha"].kind,
      "reconstructed",
    );
    assert.equal(
      SUBNET_EMISSION_SPLIT_FIELD_SOURCES["points.owner_alpha"].kind,
      "reconstructed",
    );
    assert.equal(
      SUBNET_EMISSION_SPLIT_FIELD_SOURCES["points.owner_share"].kind,
      "reconstructed",
    );
  });
});

describe("the burn leg (#11094)", () => {
  test("the burn sink's emission is its own leg, not the miners'", () => {
    const rows: Row[] = sn74Day("2026-08-12").map((r) => ({
      ...r,
      hotkey: "5M",
    }));
    rows.push({
      snapshot_date: "2026-08-12",
      alpha_out_emission: 1,
      alpha_price_tao: 0.0135,
      hotkey: "5OwnerHot",
      validator_permit: false,
      emission_tao: 200,
    });
    const out = buildSubnetEmissionSplitHistory(rows, 13, {
      burnOwner: { hotkey: "5OwnerHot", coldkey: null },
    });
    const p = (out.points as Row[])[0];
    // The miner side is half of the set, and the sink holds 200 of its
    // 347.6008.
    const miners = 495.2016 / 2;
    assert.ok(
      Math.abs((p.burned_alpha as number) - (miners * 200) / 347.6008) < 1e-6,
    );
    assert.ok(
      Math.abs((p.miner_alpha as number) - (miners * 147.6008) / 347.6008) <
        1e-6,
    );
    // The sink is in neither population.
    assert.equal(p.miner_count, 6);
    // The three shares of the UID set sum to 1.
    const sum =
      (p.validator_share_of_uid as number) +
      (p.miner_share_of_uid as number) +
      (p.burned_share_of_uid as number);
    assert.ok(Math.abs(sum - 1) < 1e-6, String(sum));
  });

  test("every UID the owner's keys hold burns, but an owner validator keeps its dividends (#13609)", () => {
    const base: Row[] = sn74Day("2026-08-12").map((r) => ({
      ...r,
      hotkey: "5M",
      coldkey: "5Other",
    }));
    const before = (
      buildSubnetEmissionSplitHistory(base, 13, {
        burnOwner: { hotkey: "5OwnerHot", coldkey: "5OwnerCold" },
      }).points as Row[]
    )[0];
    const day = {
      snapshot_date: "2026-08-12",
      alpha_out_emission: 1,
      alpha_price_tao: 0.0135,
    };
    const rows = [
      ...base,
      {
        ...day,
        uid: 900,
        hotkey: "5OwnerHot",
        coldkey: "5X",
        validator_permit: false,
        emission_tao: 200,
      },
      {
        ...day,
        uid: 901,
        hotkey: "5OwnedMiner",
        coldkey: "5OwnerCold",
        validator_permit: false,
        emission_tao: 50,
      },
      {
        ...day,
        uid: 902,
        hotkey: "5OwnedVal",
        coldkey: "5OwnerCold",
        validator_permit: true,
        emission_tao: 30,
      },
    ];
    const out = buildSubnetEmissionSplitHistory(rows, 13, {
      burnOwner: { hotkey: "5OwnerHot", coldkey: "5OwnerCold" },
    });
    const p = (out.points as Row[])[0];
    assert.ok(
      Math.abs((p.burned_alpha as number) - ((575.2016 / 2) * 250) / 397.6008) <
        1e-6,
      "the owner hotkey and the owned miner",
    );
    assert.equal(p.miner_count, before.miner_count);
    assert.equal(p.validator_count, (before.validator_count as number) + 1);
  });

  test("no burn hotkey: burned_alpha is zero and nothing moves", () => {
    const p = (
      buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {})
        .points as Row[]
    )[0];
    assert.equal(p.burned_alpha, 0);
    assert.equal(p.burned_share_of_uid, 0);
  });
});

describe("the USD legs (#11095)", () => {
  test("derived from the day totals, the measured shares, and the day's rate", () => {
    const out = buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {
      usdPerTaoByDay: new Map([["2026-08-12", 400]]),
    });
    const p = (out.points as Row[])[0];
    assert.equal(p.tao_usd, 400);
    // total 7200 alpha x price 0.0135 x 400 usd.
    assert.ok(
      Math.abs((p.total_usd_day as number) - 7200 * 0.0135 * 400) < 1e-3,
    );
    // The three distributable legs plus the owner leg reassemble the total.
    const sum =
      (p.owner_usd_day as number) +
      (p.validator_usd_day as number) +
      (p.miner_usd_day as number) +
      (p.burned_usd_day as number);
    assert.ok(Math.abs(sum - (p.total_usd_day as number)) < 1e-3, String(sum));
  });

  test("a day without a priced observation nulls every USD leg, never zeroes", () => {
    const p = (
      buildSubnetEmissionSplitHistory(sn74Day("2026-08-12"), 74, {})
        .points as Row[]
    )[0];
    assert.equal(p.tao_usd, null);
    assert.equal(p.total_usd_day, null);
    assert.equal(p.miner_usd_day, null);
  });
});

describe("the miner income distribution (#11096)", () => {
  test("percentiles over per-UID shares, priced through the newest point", () => {
    // Four earning miners at 1:1:2:4 of the window's miner mass, one on zero,
    // plus the burn sink and a validator that must not enter.
    const base = {
      snapshot_date: "2026-08-12",
      alpha_out_emission: 1,
      alpha_price_tao: 0.01,
      validator_permit: false,
    };
    const rows: Row[] = [
      { ...base, uid: 0, hotkey: "5A", emission_tao: 1 },
      { ...base, uid: 1, hotkey: "5B", emission_tao: 1 },
      { ...base, uid: 2, hotkey: "5C", emission_tao: 2 },
      { ...base, uid: 3, hotkey: "5D", emission_tao: 4 },
      { ...base, uid: 4, hotkey: "5E", emission_tao: 0 },
      { ...base, uid: 162, hotkey: "5OwnerHot", emission_tao: 100 },
      {
        ...base,
        uid: 200,
        hotkey: "5V",
        validator_permit: true,
        emission_tao: 50,
      },
    ];
    const out = buildSubnetEmissionSplitHistory(rows, 13, {
      burnOwner: { hotkey: "5OwnerHot", coldkey: null },
      usdPerTaoByDay: new Map([["2026-08-12", 100]]),
    });
    const e = out.miner_earnings as Row;
    assert.equal(e.earning_miner_count, 4);
    assert.equal(e.zero_miner_count, 1);
    const p = (out.points as Row[])[0];
    const minerAlphaDay = (p.total_alpha as number) * (p.miner_share as number);
    // Top earner holds 4/8 of miner mass.
    assert.ok(
      Math.abs((e.top_alpha_day as number) - minerAlphaDay * 0.5) < 1e-6,
    );
    // Median of [1,1,2,4] by nearest-rank is 1 -> 1/8 of the mass.
    assert.ok(Math.abs((e.p50_alpha_day as number) - minerAlphaDay / 8) < 1e-6);
    assert.ok((e.p50_usd_day as number) > 0);
    assert.equal(e.basis_date, "2026-08-12");
  });

  test("an empty window is null, and an unpriced one nulls only the money", () => {
    assert.equal(
      buildSubnetEmissionSplitHistory([], 13, {}).miner_earnings,
      null,
    );
    // sn74Day carries no uid column, so give each row one -- a row without a
    // uid cannot enter a per-UID distribution.
    const withUids: Row[] = sn74Day("2026-08-12").map((r, i) => ({
      ...r,
      uid: i,
    }));
    const out = buildSubnetEmissionSplitHistory(withUids, 74, {});
    const e = out.miner_earnings as Row;
    assert.ok((e.p50_alpha_day as number) > 0, "alpha needs no USD chain");
    assert.equal(e.p50_usd_day, null);
  });
});

describe("the distribution's degrade arms (#11096)", () => {
  test("all miners on zero: counts present, every percentile null", () => {
    const rows: Row[] = [0, 1, 2].map((uid) => ({
      snapshot_date: "2026-08-12",
      uid,
      hotkey: `5Z${uid}`,
      validator_permit: false,
      emission_tao: 0,
      alpha_out_emission: 1,
    }));
    const e = buildSubnetEmissionSplitHistory(rows, 7, {})
      .miner_earnings as Row;
    assert.equal(e.earning_miner_count, 0);
    assert.equal(e.zero_miner_count, 3);
    assert.equal(e.p50_alpha_day, null);
    assert.equal(e.top_usd_day, null);
  });

  test("a window with UIDs but no dated points still answers, moneyless", () => {
    // A row whose snapshot_date is unusable never becomes a point, so there is
    // no basis to price against -- the shares exist, the money does not.
    const rows: Row[] = [
      { uid: 0, hotkey: "5A", validator_permit: false, emission_tao: 2 },
      { uid: 1, hotkey: "5B", validator_permit: false, emission_tao: 1 },
    ];
    const uncapped = buildSubnetEmissionSplitHistory(rows, 7);
    const e = uncapped.miner_earnings as Row;
    assert.equal(uncapped.days_covered, 0);
    assert.equal(e.earning_miner_count, 2);
    assert.equal(e.basis_date, null);
    assert.equal(e.p50_alpha_day, null, "no point, no day total");
    assert.equal(e.p50_usd_day, null);
    const capped = buildSubnetEmissionSplitHistory(rows, 7, { capped: true });
    assert.equal(capped.days_covered, 0);
    assert.equal(capped.miner_earnings, null);
  });
});

// MET-7385: runtime 497 (2026-11-25 23:20Z) made the split per subnet. SN3's
// real one at block 9,603,431 -- owner 18%, validators and miners 36% each,
// 10% to SN51's gamma -- against the default the fixture above was paid under.
describe("each day's own split since runtime 497 (MET-7385)", () => {
  const SN3_SPLIT = {
    netuid: 3,
    burn_parts: "0",
    recycle_parts: "0",
    owner_parts: "3320413933267719290",
    validator_parts: "6640827866535438581",
    miner_parts: "6640827866535438583",
    gamma_shares: [{ target: 51, parts: "1844674407370955161" }],
    valid_from: "9603431",
    valid_to: null,
  };
  const DEFAULT_SPLIT = {
    ...SN3_SPLIT,
    owner_parts: "3320329489486196244",
    validator_parts: "7563207292111677685",
    miner_parts: "7563207292111677686",
    gamma_shares: [],
  };
  // The capture at block 9,604,739, 10:16:14Z: block 9,603,431 is 4 h 21 m
  // before it at 12 s, early on 2026-11-28.
  const observation = {
    block_number: "9604739",
    observed_at_ms: String(Date.parse("2026-11-28T10:16:14Z")),
  };
  const store = (splits: Row[]) =>
    ({
      observation,
      splits,
      lifecycle: [],
    }) as unknown as SubnetEmissionHistory;
  // SN3's UID set is paid 72% where SN74's is paid 82%: 259.2 per 360.
  const sn3Day = (date: string) =>
    sn74Day(date).map((row) => ({
      ...row,
      emission_tao: ((row.emission_tao as number) * 259.2) / 295.2016,
    }));
  const pointOn = (out: Row, date: string) =>
    (out.points as Row[]).find((p) => p.snapshot_date === date) as Row;
  const near = (actual: unknown, expected: number, label: string) =>
    assert.ok(
      Math.abs((actual as number) - expected) < 1e-6,
      `${label}: ${String(actual)} != ${expected}`,
    );

  test("a day the capture observed is reconstructed over the declared split", () => {
    const out = buildSubnetEmissionSplitHistory(sn3Day("2026-11-28"), 3, {
      splits: store([SN3_SPLIT]),
    });
    SubnetEmissionSplitHistoryArtifactSchema.parse(out);
    const p = pointOn(out, "2026-11-28");
    assert.equal(p.split_source, "declared");
    near(p.owner_share, 0.18, "owner");
    near(p.gamma_share, 0.1, "gamma");
    near(p.removed_share, 0, "removed");
    near(p.gamma_alpha, 720, "gamma alpha");
    near(
      p.validator_share,
      0.72 * (p.validator_share_of_uid as number),
      "validators get their share of 72%, not of 82%",
    );
    const sum = [
      "owner_share",
      "removed_share",
      "gamma_share",
      "validator_share",
      "miner_share",
    ]
      .map((key) => p[key] as number)
      .reduce((a, b) => a + b, 0);
    near(sum, 1, "the day's shares");
  });

  test("a day before the upgrade was paid under the runtime default, store or not", () => {
    for (const splits of [store([SN3_SPLIT]), null]) {
      const p = pointOn(
        buildSubnetEmissionSplitHistory(sn74Day("2026-11-25"), 3, { splits }),
        "2026-11-25",
      );
      assert.equal(p.split_source, "runtime_default");
      near(p.owner_cut, OWNER_CUT, "owner cut");
      assert.equal(p.gamma_share, 0);
    }
    assert.equal(PER_SUBNET_SPLIT_FIRST_DAY, "2026-11-26");
  });

  test("a day before the first observation carries it back only where it cannot have differed", () => {
    // SN3's UID emission per unit of alpha out on 2026-11-27 is the observed
    // day's own: the split was already in force.
    const kept = buildSubnetEmissionSplitHistory(
      [...sn3Day("2026-11-28"), ...sn3Day("2026-11-27")],
      3,
      { splits: store([SN3_SPLIT]) },
    );
    const carried = pointOn(kept, "2026-11-27");
    assert.equal(carried.split_source, "first_observed");
    near(carried.gamma_share, 0.1, "carried gamma");
    // The same subnet paid 82% to its UIDs that day: some other split held.
    const moved = buildSubnetEmissionSplitHistory(
      [...sn3Day("2026-11-28"), ...sn74Day("2026-11-27")],
      3,
      { splits: store([SN3_SPLIT]) },
    );
    const unknown = pointOn(moved, "2026-11-27");
    assert.equal(unknown.split_source, "unobserved");
    for (const key of [
      "owner_cut",
      "owner_share",
      "gamma_share",
      "validator_share",
      "owner_alpha",
    ])
      assert.equal(unknown[key], null, key);
    // How the sides were weighed is the split's to say; the counts, the
    // set's own emission and the day's total stand on their own.
    assert.equal(unknown.validator_share_of_uid, null);
    assert.equal(unknown.miner_alpha, null);
    assert.equal(unknown.earning_miner_count, 5);
    assert.ok((unknown.uid_alpha as number) > 0);
    assert.equal(unknown.total_alpha, 7200);
    // A default first split needs no reference: no subnet that never set one
    // can have held another.
    const def = buildSubnetEmissionSplitHistory(sn74Day("2026-11-27"), 64, {
      splits: store([DEFAULT_SPLIT]),
    });
    assert.equal(pointOn(def, "2026-11-27").split_source, "first_observed");
    // And a custom first split with no observed day in the window to compare
    // against is not carried back.
    const alone = buildSubnetEmissionSplitHistory(sn3Day("2026-11-27"), 3, {
      splits: store([SN3_SPLIT]),
    });
    assert.equal(pointOn(alone, "2026-11-27").split_source, "unobserved");
  });

  test("a gap day whose UID emission cannot be measured is not carried back", () => {
    const reference = sn3Day("2026-11-28");
    const cases: [string, Row[]][] = [
      // No alpha out recorded that day.
      [
        "no alpha out",
        sn3Day("2026-11-27").map((r) => ({ ...r, alpha_out_emission: null })),
      ],
      // Alpha out recorded as zero.
      [
        "zero alpha out",
        sn3Day("2026-11-27").map((r) => ({ ...r, alpha_out_emission: 0 })),
      ],
      // No UID earned anything, and one row carries no emission cell at all.
      [
        "nothing earned",
        sn3Day("2026-11-27").map((r, i) =>
          i === 0 ? { ...r, emission_tao: null } : { ...r, emission_tao: 0 },
        ),
      ],
    ];
    for (const [label, gapDay] of cases) {
      const out = buildSubnetEmissionSplitHistory(
        [...reference, ...gapDay],
        3,
        {
          splits: store([SN3_SPLIT]),
        },
      );
      assert.equal(
        pointOn(out, "2026-11-27").split_source,
        "unobserved",
        label,
      );
    }
    // A store with no observation dates nothing since the upgrade.
    assert.deepEqual(
      splitForDay(
        "2026-11-28",
        {
          observation: null,
          splits: [SN3_SPLIT],
          lifecycle: [],
        } as unknown as SubnetEmissionHistory,
        OWNER_CUT,
      ),
      { kind: "none" },
    );
  });

  test("with no store, every day since the upgrade is unobserved", () => {
    const out = buildSubnetEmissionSplitHistory(
      [...sn74Day("2026-11-28"), ...sn74Day("2026-08-12")],
      74,
    );
    assert.equal(pointOn(out, "2026-11-28").split_source, "unobserved");
    assert.equal(pointOn(out, "2026-08-12").split_source, "runtime_default");
  });

  test("the resolver reads only whole rows, and names a day no range covers", () => {
    for (const bad of [
      { ...SN3_SPLIT, owner_parts: "x" },
      { ...SN3_SPLIT, gamma_shares: null },
      { ...SN3_SPLIT, gamma_shares: [{ target: 51, parts: -1 }] },
    ])
      assert.equal(splitOfRow(bad), null);
    assert.deepEqual(
      splitForDay(
        "2026-11-28",
        store([{ ...SN3_SPLIT, owner_parts: "x" }]),
        OWNER_CUT,
      ),
      {
        kind: "none",
      },
    );
    // A range that closed before the day ends covers none of it.
    const closed = { ...SN3_SPLIT, valid_from: "9603431", valid_to: "9603500" };
    assert.deepEqual(splitForDay("2026-11-28", store([closed]), OWNER_CUT), {
      kind: "none",
    });
    assert.deepEqual(
      splitForDay(
        "2026-11-28",
        {
          observation: { block_number: "x", observed_at_ms: null },
          splits: [],
          lifecycle: [],
        },
        OWNER_CUT,
      ),
      { kind: "none" },
    );
    const declared = splitForDay("2026-11-28", store([SN3_SPLIT]), OWNER_CUT);
    assert.equal(declared.kind, "split");
    assert.equal(declared.kind === "split" && declared.first, true);
    // A later range is declared but not the first observed.
    const later = { ...SN3_SPLIT, valid_from: "9604700" };
    const earlier = {
      ...SN3_SPLIT,
      valid_from: "9603431",
      valid_to: "9604700",
    };
    const newer = splitForDay("2026-11-28", store([later, earlier]), OWNER_CUT);
    assert.equal(newer.kind === "split" && newer.first, false);
  });
});

// Shapes read from the chain at blocks 9,783,798 to 9,784,099 (2026-12-23).
describe("a UID is paid for what it did, whatever permit it holds", () => {
  const observation = {
    block_number: "9784033",
    observed_at_ms: String(Date.parse("2026-12-23T08:01:24Z")),
  };
  const U64 = 2n ** 64n - 1n;
  const parts = (share: number) =>
    ((U64 * BigInt(Math.round(share * 1e6))) / 1_000_000n).toString();
  const history = (
    slots: { owner: number; burn: number; validator: number; miner: number },
    consensus = "yuma",
  ) =>
    ({
      observation,
      splits: [
        {
          netuid: 7,
          burn_parts: parts(slots.burn),
          recycle_parts: "0",
          owner_parts: parts(slots.owner),
          validator_parts: parts(slots.validator),
          miner_parts: parts(slots.miner),
          gamma_shares: [],
          valid_from: "9604739",
          valid_to: null,
        },
      ],
      lifecycle: [
        {
          netuid: 7,
          stage: "started",
          epoch_consensus: consensus,
          created_via_lease: false,
          valid_from: "9604739",
          valid_to: null,
        },
      ],
    }) as SubnetEmissionHistory;
  const uid = (id: number, over: Row): Row => ({
    snapshot_date: "2026-12-22",
    alpha_out_emission: 1,
    uid: id,
    hotkey: `5Hot${id}`,
    coldkey: `5Cold${id}`,
    validator_permit: false,
    incentive: 0,
    dividends: 0,
    ...over,
  });
  const read = (
    rows: Row[],
    splits: SubnetEmissionHistory,
    burnOwner: { hotkey: string | null; coldkey: string | null } | null = null,
  ) => {
    const out = buildSubnetEmissionSplitHistory(rows, 7, { splits, burnOwner });
    SubnetEmissionSplitHistoryArtifactSchema.parse(out);
    return { point: (out.points as Row[])[0], earnings: out.miner_earnings };
  };
  const near = (actual: unknown, expected: number) =>
    assert.ok(
      Math.abs((actual as number) - expected) < 1e-6,
      `${String(actual)} != ${expected}`,
    );

  test("SN25: permit holders paid 90% of incentive are miners, and the owner's dividends are not burned", () => {
    const { point, earnings } = read(
      [
        uid(170, {
          validator_permit: true,
          incentive: 0.45,
          emission_tao: 66.42,
        }),
        uid(250, {
          validator_permit: true,
          incentive: 0.45,
          emission_tao: 66.42,
        }),
        uid(61, { incentive: 0.1, emission_tao: 14.76 }),
        uid(1, {
          hotkey: "5OwnerHot",
          coldkey: "5OwnerCold",
          validator_permit: true,
          dividends: 0.51,
          emission_tao: 75.276,
        }),
        uid(204, {
          validator_permit: true,
          dividends: 0.49,
          emission_tao: 72.324,
        }),
        uid(9, { emission_tao: 0 }),
        uid(10, { validator_permit: true, emission_tao: 0 }),
      ],
      history({ owner: 0.18, burn: 0, validator: 0.41, miner: 0.41 }),
      { hotkey: "5OwnerHot", coldkey: "5OwnerCold" },
    );
    near(point.validator_share, 0.41);
    near(point.miner_share, 0.41);
    assert.equal(point.burned_share, 0);
    assert.equal(point.miner_count, 4);
    assert.equal(point.earning_miner_count, 3);
    assert.equal(point.validator_count, 3);
    assert.equal(point.earning_validator_count, 2);
    assert.equal((earnings as Row).earning_miner_count, 3);
    assert.equal((earnings as Row).zero_miner_count, 1);
    near((earnings as Row).top_alpha_day, 7200 * 0.41 * 0.45);
  });

  test("SN66: a miner slot of zero pays no miner, though its UIDs carry incentive and emission", () => {
    const { point, earnings } = read(
      [
        uid(121, { incentive: 0.9, emission_tao: 9.108 }),
        uid(79, { incentive: 0.1, emission_tao: 1.012 }),
        uid(227, {
          validator_permit: true,
          dividends: 1,
          emission_tao: 10.12,
        }),
      ],
      history({ owner: 0, burn: 0.944, validator: 0.056, miner: 0 }),
    );
    near(point.removed_share, 0.944);
    near(point.validator_share, 0.056);
    assert.equal(point.miner_share, 0);
    assert.equal(point.miner_alpha, 0);
    near(point.validator_alpha, 20.24);
    assert.equal(point.miner_count, 2);
    assert.equal(point.earning_miner_count, 0);
    assert.equal((earnings as Row).earning_miner_count, 0);
    assert.equal((earnings as Row).zero_miner_count, 2);
  });

  test("SN3: null consensus weighs emission by the slots, and the owner validator's incentive is withheld", () => {
    // Validators 5.4% and miners 25%: 19.4 and 90 of 109.4 a tempo.
    const { point } = read(
      [
        uid(0, {
          coldkey: "5OwnerCold",
          validator_permit: true,
          dividends: 1,
          incentive: 0.2,
          emission_tao: 37.44,
        }),
        uid(5, { incentive: 0.8, emission_tao: 72 }),
      ],
      history({ owner: 0, burn: 0.696, validator: 0.054, miner: 0.25 }, "null"),
      { hotkey: null, coldkey: "5OwnerCold" },
    );
    near(point.validator_share, 0.054);
    near(point.miner_share, 0.2);
    near(point.burned_share, 0.05);
    assert.equal(point.validator_count, 1);
    assert.equal(point.miner_count, 1);
  });

  test("a UID paid for both, the only earner, is a miner and a validator and one neuron", () => {
    const { point, earnings } = read(
      [
        uid(1, {
          validator_permit: true,
          dividends: 1,
          incentive: 1,
          emission_tao: 295.2,
        }),
      ],
      history({ owner: 0.18, burn: 0, validator: 0.41, miner: 0.41 }),
    );
    near(point.validator_share, 0.41);
    near(point.miner_share, 0.41);
    assert.equal(point.miner_count, 1);
    assert.equal(point.earning_miner_count, 1);
    assert.equal(point.validator_count, 1);
    assert.equal(point.earning_validator_count, 1);
    assert.equal(point.neuron_count, 1);
    assert.equal((earnings as Row).earning_miner_count, 1);
    assert.equal((earnings as Row).zero_miner_count, 0);
  });

  test("a slot nobody was paid from is in no leg, and a split that pays no UID has none", () => {
    const { point } = read(
      [
        uid(1, {
          validator_permit: true,
          dividends: 1,
          emission_tao: 295.2,
        }),
      ],
      history({ owner: 0.18, burn: 0, validator: 0.41, miner: 0.41 }),
    );
    near(point.validator_share, 0.41);
    assert.equal(point.miner_share, 0);
    assert.equal(point.burned_share, 0);
    const minersOnly = read(
      [uid(1, { incentive: 1, emission_tao: 295.2 })],
      history({ owner: 0.18, burn: 0, validator: 0.41, miner: 0.41 }),
    ).point;
    assert.equal(minersOnly.validator_share, 0);
    near(minersOnly.miner_share, 0.41);
    const all = read(
      [uid(1, { incentive: 1, emission_tao: 0 })],
      history({ owner: 0, burn: 1, validator: 0, miner: 0 }, "null"),
    ).point;
    assert.equal(all.removed_share, 1);
    assert.equal(all.miner_share, null);
    assert.equal(all.miner_alpha, 0);
    // SN120: null consensus, and a split that pays validators alone.
    const validatorsOnly = read(
      [
        uid(1, { validator_permit: true, dividends: 1, emission_tao: 25.2 }),
        uid(2, { incentive: 1, emission_tao: 0 }),
      ],
      history({ owner: 0, burn: 0.93, validator: 0.07, miner: 0 }, "null"),
    );
    near(validatorsOnly.point.validator_share, 0.07);
    assert.equal((validatorsOnly.earnings as Row).earning_miner_count, 0);
  });

  test("a day before the first observed consensus takes the first observed one", () => {
    const store = history(
      { owner: 0.18, burn: 0, validator: 0.2, miner: 0.62 },
      "null",
    );
    const resolution = splitForDay("2026-11-27", store, OWNER_CUT);
    assert.equal(resolution.kind, "gap");
    near(
      resolution.kind === "gap" ? resolution.candidate.validatorPart : null,
      0.2 / 0.82,
    );
  });

  test("every subnet's current split says how its UID set is paid", () => {
    const yuma = history({ owner: 0.18, burn: 0, validator: 0.2, miner: 0.62 });
    const none = history(
      { owner: 0, burn: 0.93, validator: 0.07, miner: 0 },
      "null",
    );
    const pay = currentPay({
      splits: [
        yuma.splits[0]!,
        { ...none.splits[0]!, netuid: 120 },
        { ...none.splits[0]!, netuid: 9, owner_parts: "x" },
      ],
      lifecycle: [yuma.lifecycle[0]!, { ...none.lifecycle[0]!, netuid: 120 }],
    });
    assert.deepEqual(pay.get(7), { validatorPart: 0.5, minersPaid: true });
    assert.deepEqual(pay.get(120), { validatorPart: 1, minersPaid: false });
    assert.equal(pay.has(9), false);
    assert.equal(currentPay(null).size, 0);
  });
});
