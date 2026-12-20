import { describe, expect, it } from "vitest";
import type { GlobalValidator } from "@/lib/metagraphed/types";
import {
  filterOperators,
  fmtStake,
  operatorRows,
  shortKey,
  takeLabel,
} from "./validators-index-logic";
import {
  deserializeOperatorRows,
  serializeOperatorRows,
  type SerializedOperatorRow,
} from "@/lib/metagraphed/validator-operators";

const validator = (over: Partial<GlobalValidator> & { hotkey: string }): GlobalValidator =>
  ({
    featured: false,
    coldkey: null,
    coldkey_identity: null,
    coldkey_count: 1,
    subnet_count: 1,
    uid_count: 1,
    take: null,
    total_stake_tao: 0,
    root_stake_tao: 0,
    alpha_stake_tao: 0,
    total_emission_tao: 0,
    nominator_count: null,
    apy_estimate: null,
    apy_estimate_eligible_subnet_count: 0,
    avg_validator_trust: null,
    max_validator_trust: null,
    stake_dominance: null,
    latest_captured_at: null,
    latest_block_number: null,
    subnets: [],
    ...over,
  }) as GlobalValidator;

const named = (name: string) =>
  ({
    has_identity: true,
    name,
    url: null,
    github: null,
    image: null,
    discord: null,
    description: null,
    additional: null,
    captured_at: null,
  }) as GlobalValidator["coldkey_identity"];

describe("operatorRows", () => {
  const rows = [
    validator({
      hotkey: "5A",
      coldkey: "owner-a",
      coldkey_identity: named("Yuma"),
      total_stake_tao: 100,
      take: 0.18,
    }),
    validator({
      hotkey: "5B",
      coldkey: "owner-a",
      coldkey_identity: named("Yuma"),
      total_stake_tao: 900,
      take: 0.09,
    }),
    validator({ hotkey: "5C", total_stake_tao: 500 }),
    validator({ hotkey: "5D", total_stake_tao: 50 }),
  ];

  it("groups observed keys and sums their already-gated pool stake", () => {
    const operators = operatorRows(rows);
    expect(operators.map((o) => o.key)).toEqual(["coldkey:owner-a", "hotkey:5C", "hotkey:5D"]);
    expect(operators[0]).toMatchObject({ keyCount: 2, totalStakeTao: 1000, named: true });
    expect(operators.every((row) => row.dominance === null && row.apyEstimate === null)).toBe(true);
  });

  it("chooses a stable primary hotkey without a capital ranking", () => {
    expect(operatorRows(rows)[0]?.primaryHotkey).toBe("5A");
  });

  it("retains only the child-key fields the expanded directory renders", () => {
    expect(operatorRows(rows)[0]?.keys[0]).toEqual({
      hotkey: "5A",
      totalStakeTao: 100,
      take: 0.18,
    });
  });

  it("round-trips the field-name-free SSR tuple without losing directory data", () => {
    const operators = operatorRows(rows);
    const serialized = serializeOperatorRows(operators);
    expect(Array.isArray(serialized[0])).toBe(true);
    expect(deserializeOperatorRows(serialized)).toEqual(operators);
  });

  it("keeps equal-name owners separate through grouping and SSR serialization", () => {
    const operators = operatorRows([
      validator({ hotkey: "first", coldkey: "owner-a", coldkey_identity: named("Shared Name") }),
      validator({ hotkey: "second", coldkey: "owner-b", coldkey_identity: named("Shared Name") }),
      validator({ hotkey: "third", coldkey_identity: named("Shared Name") }),
      validator({ hotkey: "fourth", coldkey_identity: named("Shared Name") }),
    ]);
    const restored = deserializeOperatorRows(serializeOperatorRows(operators));
    expect(restored).toEqual(operators);
    expect(restored).toHaveLength(4);
    expect(new Set(restored.map((row) => row.key)).size).toBe(4);
    expect(restored.every((row) => row.name === "Shared Name")).toBe(true);
  });

  it("keeps owner identity stable through names and primary-key changes", () => {
    const before = operatorRows([
      validator({
        hotkey: "first",
        coldkey: "owner",
        coldkey_identity: named("Old Name"),
        total_stake_tao: 2,
      }),
      validator({ hotkey: "second", coldkey: "owner", total_stake_tao: 1 }),
    ])[0]!;
    const after = operatorRows([
      validator({ hotkey: "first", coldkey: "owner", total_stake_tao: 1 }),
      validator({
        hotkey: "second",
        coldkey: "owner",
        coldkey_identity: named("New Name"),
        total_stake_tao: 2,
      }),
    ])[0]!;
    expect(after.key).toBe(before.key);
    expect(after.name).toBe("New Name");
    expect(after.primaryHotkey).toBe("first");
    expect(deserializeOperatorRows(serializeOperatorRows([after]))[0]).toEqual(after);
  });

  it("keeps ambiguous and missing ownership separate and orders ties deterministically", () => {
    const rows = [
      validator({ hotkey: "second", coldkey: "owner" }),
      validator({ hotkey: "first", coldkey: "owner" }),
      validator({ hotkey: "ambiguous", coldkey: "owner", coldkey_count: 2 }),
      validator({ hotkey: "unknown", coldkey: "owner", coldkey_count: undefined }),
    ];
    const forward = operatorRows(rows);
    expect(operatorRows([...rows].reverse())).toEqual(forward);
    expect(forward.map((row) => row.key)).toEqual([
      "hotkey:ambiguous",
      "coldkey:owner",
      "hotkey:unknown",
    ]);
    expect(forward[1]!.keys.map((row) => row.hotkey)).toEqual(["first", "second"]);
  });

  it("reads older SSR tuples without treating their labels as row identity", () => {
    const tuples: SerializedOperatorRow[] = [
      ["Shared Name", [], "first", "owner-a", null, 0, 0, 1, 1, null, null],
      ["Shared Name", [], "second", "owner-b", null, 0, 4, 1, 1, null, null],
    ];
    const rows = deserializeOperatorRows(tuples);
    expect(rows.map((row) => row.key)).toEqual(["hotkey:first", "hotkey:second"]);
    expect(rows.map((row) => row.name)).toEqual(["Shared Name", "Shared Name"]);
    expect(rows.map((row) => row.nominators)).toEqual([0, 4]);
    expect(rows.every((row) => row.totalStakeTao === null && row.dominance === null)).toBe(true);
  });

  it.each([
    [3, 3],
    [3, null],
    [null, 3],
    [0, 0],
  ])("does not sum member nominator counts %s and %s", (first, second) => {
    const rows = operatorRows([
      validator({ hotkey: "first", coldkey: "owner", nominator_count: first }),
      validator({ hotkey: "second", coldkey: "owner", nominator_count: second }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.nominators).toBeNull();
    const legacy = serializeOperatorRows(rows)[0]!;
    legacy[6] = 6;
    expect(deserializeOperatorRows([legacy])[0]!.nominators).toBeNull();
  });

  it("keeps opaque future IDs while compacting IDs derived from existing addresses", () => {
    const rows = operatorRows([
      validator({ hotkey: "known", coldkey: "owner" }),
      validator({ hotkey: "unknown" }),
    ]);
    const compact = serializeOperatorRows(rows);
    expect(compact[0]?.[11]).toBe(1);
    expect(compact[1]).toHaveLength(11);
    rows[0]!.key = "operator:future-id";
    expect(deserializeOperatorRows(serializeOperatorRows(rows))).toEqual(rows);
  });

  it("compacts display precision and reconstructs take ranges from child keys", () => {
    const operators = operatorRows([
      validator({
        hotkey: "5A",
        coldkey: "owner-a",
        coldkey_identity: named("Yuma"),
        total_stake_tao: 100.123456789,
        total_emission_tao: 1.23456789,
        take: 0.123456789,
        apy_estimate: 0.987654321,
      }),
      validator({
        hotkey: "5B",
        coldkey: "owner-a",
        coldkey_identity: named("Yuma"),
        total_stake_tao: 10.987654321,
        total_emission_tao: 0.123456789,
        take: 0.012345678,
        apy_estimate: 0.123456789,
      }),
      validator({
        hotkey: "5C",
        total_stake_tao: 5.555555555,
        take: 0.177777777,
      }),
    ]);
    const serialized = serializeOperatorRows(operators);

    expect(serialized.map((row) => row.length)).toEqual([12, 11]);
    expect(serialized[0]?.[11]).toBe(1);
    expect(serialized[0]?.[1]).toEqual([
      ["5A", 100.12, 0.123457],
      ["5B", 10.99, 0.012346],
    ]);
    expect(serialized[0]?.[4]).toBe(111.11);
    // A multi-key operator's APY is not the sum or mean of its keys' yields.
    expect(serialized[0]?.[10]).toBeNull();
    expect(serialized[0]?.[9]).toBeNull();
    expect(serialized[1]?.[1]).toEqual([]);
    expect(serialized[1]?.[9]).toBe(0.177778);

    const restored = deserializeOperatorRows(serialized);
    expect(restored[0]).toMatchObject({
      totalStakeTao: 111.11,
      totalEmissionTao: 1.35802,
      takeMin: 0.012346,
      takeMax: 0.123457,
    });
    expect(restored[1]).toMatchObject({
      keys: [{ hotkey: "5C", totalStakeTao: 5.56, take: 0.177778 }],
      takeMin: 0.177778,
      takeMax: 0.177778,
    });
  });

  it("keeps an anonymous key as its own operator of one", () => {
    // Two keys sharing nothing but their anonymity are not the same team, and
    // merging them would invent an operator that does not exist.
    const operators = operatorRows(rows);
    expect(operators.filter((o) => !o.named).map((o) => o.keyCount)).toEqual([1, 1]);
    expect(operators.find((o) => o.key === "hotkey:5C")?.name).toBe("5C");
  });

  it("has no APY for a multi-key operator, whose keys' yields do not add", () => {
    const weighted = operatorRows([
      validator({
        hotkey: "5A",
        coldkey: "owner-a",
        coldkey_identity: named("Yuma"),
        total_stake_tao: 999,
        apy_estimate: 0.1,
      }),
      validator({
        hotkey: "5B",
        coldkey: "owner-a",
        coldkey_identity: named("Yuma"),
        total_stake_tao: 1,
        apy_estimate: 10,
      }),
    ]);
    expect(weighted[0]?.apyEstimate).toBeNull();
    expect(weighted[0]?.totalStakeTao).toBe(1000);
  });

  it("carries a single key's APY and leaves an operator's stake unknown when any key's is", () => {
    const [single] = operatorRows([validator({ hotkey: "5A", apy_estimate: 0.12 })]);
    expect(single?.apyEstimate).toBe(0.12);
    expect(deserializeOperatorRows(serializeOperatorRows([single!]))[0]?.apyEstimate).toBe(0.12);
    const [partial] = operatorRows([
      validator({ hotkey: "5A", coldkey: "owner", total_stake_tao: 10 }),
      validator({ hotkey: "5B", coldkey: "owner", total_stake_tao: null }),
    ]);
    expect(partial?.totalStakeTao).toBeNull();
  });

  it("has no APY at all when no key estimated one", () => {
    expect(operatorRows([validator({ hotkey: "5A" })])[0]?.apyEstimate).toBeNull();
  });

  // This used to assert that the count DEDUPED netuids across an operator's
  // keys -- and it passed, on rows built with a populated `subnets` array. The
  // page asks for `subnets: false` (#11315), so every row it actually receives
  // has `subnets: []`, and the column read 0 for all 604 operators from the day
  // that landed. The test proved the function worked on data the app never
  // gives it (#11695).
  it("counts memberships off the scalar that survives the projection", () => {
    const rows = operatorRows([
      validator({
        hotkey: "5A",
        coldkey: "owner-a",
        coldkey_identity: named("Yuma"),
        subnet_count: 2,
        subnets: [],
      }),
      validator({
        hotkey: "5B",
        coldkey: "owner-a",
        coldkey_identity: named("Yuma"),
        subnet_count: 3,
        subnets: [],
      }),
    ]);
    expect(rows[0]?.memberships).toBe(5);
  });

  it("still counts when the per-subnet array has been projected away", () => {
    // The exact shape `/validators` receives: no `subnets`, a real
    // `subnet_count`. A zero here is the defect returning.
    expect(
      operatorRows([validator({ hotkey: "5A", subnet_count: 7, subnets: [] })])[0]?.memberships,
    ).toBe(7);
  });

  it("preserves available singleton nominator counts", () => {
    expect(operatorRows([validator({ hotkey: "5A" })])[0]?.nominators).toBeNull();
    expect(operatorRows([validator({ hotkey: "5A", nominator_count: 4 })])[0]?.nominators).toBe(4);
  });
});

describe("takeLabel", () => {
  it("states one value when the keys agree and a range when they do not", () => {
    expect(takeLabel(0.18, 0.18)).toBe("18.0%");
    expect(takeLabel(0.09, 0.18)).toBe("9.0%–18.0%");
    expect(takeLabel(null, null)).toBe("—");
  });
});

describe("filterOperators", () => {
  const operators = operatorRows([
    validator({
      hotkey: "5AAAAAAAAAAAAAAA",
      coldkey: "owner-a",
      coldkey_identity: named("Yuma"),
      total_stake_tao: 5000,
    }),
    validator({ hotkey: "5BBBBBBBBBBBBBBB", total_stake_tao: 100 }),
  ]);

  it("ANDs the filters", () => {
    expect(filterOperators(operators, { q: "yuma", namedOnly: true })).toHaveLength(1);
    expect(filterOperators(operators, { q: "5bbb", namedOnly: true })).toHaveLength(0);
  });

  it("searches the operator name, its primary hotkey and every child key", () => {
    expect(filterOperators(operators, { q: "yuma" }).map((o) => o.key)).toEqual([
      "coldkey:owner-a",
    ]);
    expect(filterOperators(operators, { q: "5bbb" }).map((o) => o.key)).toEqual([
      "hotkey:5BBBBBBBBBBBBBBB",
    ]);
  });

  it("passes everything through when nothing is filtered", () => {
    expect(filterOperators(operators, {})).toHaveLength(2);
  });
});

describe("presentation helpers", () => {
  it("compacts stake and truncates only long keys", () => {
    expect(fmtStake(1_914_956)).toBe("1.91Mτ");
    expect(fmtStake(null)).toBe("—");
    expect(shortKey("5GsbTgfvgCH4xdqSkiPb7EaBBFLHjWH5vfEALhJaewSFpZX9")).toBe("5GsbTg…SFpZX9");
    expect(shortKey("5Gsb")).toBe("5Gsb");
  });
});
