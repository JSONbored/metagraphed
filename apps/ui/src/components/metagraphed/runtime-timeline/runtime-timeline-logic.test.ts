import { describe, expect, it } from "vitest";
import type { RuntimeUpgrade } from "@/lib/metagraphed/queries/runtime";
import {
  activeFor,
  audienceLabel,
  COLUMNS_PER_YEAR,
  comparisonGap,
  countsLabel,
  markLabel,
  matchesUpgrade,
  neighbour,
  nextUpgradeLabel,
  notesGap,
  timelineYears,
  upgradeDate,
} from "./runtime-timeline-logic";

const upgrade = (spec: number, at: string | null, extra: Partial<RuntimeUpgrade> = {}) =>
  ({
    spec,
    block: spec,
    at,
    endedBlock: null,
    endedAt: null,
    headline: null,
    releaseTag: null,
    notesStatus: "pending",
    comparisonStatus: "pending",
    counts: null,
    pallets: null,
    ...extra,
  }) satisfies RuntimeUpgrade;

describe("timelineYears", () => {
  it("stacks a cluster in its column, oldest first, and keeps an empty year", () => {
    const years = timelineYears([
      upgrade(101, null, { endedAt: "2023-03-20T20:41:24Z" }),
      upgrade(102, "2023-03-20T20:41:24Z"),
      upgrade(103, "2023-03-20T22:24:12Z"),
      upgrade(140, "2023-12-31T23:59:59Z"),
      upgrade(600, "2025-01-01T00:00:00Z"),
      upgrade(999, "not a date"),
    ]);
    expect(years.map((row) => row.year)).toEqual([2023, 2024, 2025]);
    expect(years.every((row) => row.columns.length === COLUMNS_PER_YEAR)).toBe(true);
    // 20 March is the second third of the third month.
    expect(years[0]!.columns[7]!.map((row) => row.spec)).toEqual([101, 102, 103]);
    expect(years[0]!.columns[35]!.map((row) => row.spec)).toEqual([140]);
    expect(years[1]!.columns.flat()).toEqual([]);
    expect(years[2]!.columns[0]!.map((row) => row.spec)).toEqual([600]);
  });

  it("is empty when nothing can be placed", () => {
    expect(timelineYears([])).toEqual([]);
    expect(timelineYears([upgrade(1, null)])).toEqual([]);
  });
});

describe("matchesUpgrade", () => {
  const row = upgrade(602, null, {
    releaseTag: "v602",
    headline: "Beta can be redeemed.",
    pallets: ["SubtensorModule", "MevShield"],
  });
  it.each([
    ["", true],
    ["60", true],
    ["spec 602", true],
    ["02", false],
    ["mevsh", true],
    ["REDEEMED", true],
    ["v602", true],
    ["drand", false],
  ])("%j -> %s", (query, expected) => {
    expect(matchesUpgrade(row, query)).toBe(expected);
  });
  it("matches a version with nothing known only by its number", () => {
    expect(matchesUpgrade(upgrade(7, null), "x")).toBe(false);
    expect(matchesUpgrade(upgrade(7, null), "7")).toBe(true);
  });
});

describe("neighbour", () => {
  const specs = [101, 102, 602];
  it("walks the versions and stops at both ends", () => {
    expect(neighbour(specs, 101, "ArrowRight")).toBe(102);
    expect(neighbour(specs, 602, "ArrowRight")).toBeNull();
    expect(neighbour(specs, 102, "ArrowLeft")).toBe(101);
    expect(neighbour(specs, 101, "ArrowLeft")).toBeNull();
    expect(neighbour(specs, 102, "Home")).toBe(101);
    expect(neighbour(specs, 102, "End")).toBe(602);
  });
  it("starts from the newest when the place was filtered away", () => {
    expect(neighbour(specs, 400, "ArrowLeft")).toBe(602);
    expect(neighbour(specs, null, "ArrowRight")).toBe(602);
  });
  it("leaves every other key alone", () => {
    expect(neighbour(specs, 101, "Enter")).toBeNull();
    expect(neighbour([], 101, "Home")).toBeNull();
  });
});

describe("labels", () => {
  it("dates in UTC, and genesis has none", () => {
    expect(upgradeDate("2026-12-22T23:59:00Z")).toBe("22 Dec 2026");
    expect(upgradeDate("2023-04-02T00:00:00Z")).toBe("2 Apr 2023");
    expect(upgradeDate(null)).toBe("Genesis");
  });

  it("says how long a version ran, in one unit", () => {
    const from = "2023-03-20T20:00:00Z";
    expect(activeFor(from, "2023-03-20T20:00:10Z")).toBe("1 minute");
    expect(activeFor(from, "2023-03-20T20:25:00Z")).toBe("25 minutes");
    expect(activeFor(from, "2023-03-20T21:59:00Z")).toBe("1 hour");
    expect(activeFor(from, "2023-03-25T20:00:00Z")).toBe("5 days");
    expect(activeFor(null, from)).toBeNull();
    expect(activeFor(from, null)).toBeNull();
    expect(activeFor("2024-01-01T00:00:00Z", from)).toBeNull();
  });

  it("keeps no differences apart from not yet compared", () => {
    expect(countsLabel({ added: 3, removed: 1, changed: 0 })).toBe("3 added, 1 removed");
    expect(countsLabel({ added: 0, removed: 0, changed: 0 })).toBe("No differences");
    expect(countsLabel(null)).toBeNull();
    expect(markLabel(upgrade(602, "2026-12-22T00:00:00Z"))).toBe(
      "Spec 602, 22 Dec 2026, not yet compared",
    );
    expect(markLabel(upgrade(101, null, { comparisonStatus: "first" }))).toBe(
      "Spec 101, Genesis, the first runtime",
    );
  });

  it("names each kind of missing note", () => {
    const commit = { title: "x", url: "https://x", onMain: false };
    expect(notesGap({ notesStatus: "reviewed", commit: null })).toBeNull();
    expect(notesGap({ notesStatus: "not_described", commit: null })).toMatch(/does not say/);
    expect(notesGap({ notesStatus: "pending", commit: null })).toMatch(/not been written/);
    expect(notesGap({ notesStatus: "not_found", commit: null })).toBe(
      "No public release notes found.",
    );
    expect(notesGap({ notesStatus: "not_found", commit })).toMatch(/does not prove what ran/);
    expect(notesGap({ notesStatus: "not_found", commit: { ...commit, onMain: true } })).toBe(
      "No public release notes found.",
    );
  });

  it("names each reason there are no differences to list", () => {
    const base: Parameters<typeof comparisonGap>[0] = {
      comparisonStatus: "compared",
      changes: [],
      previous: 601,
    };
    expect(comparisonGap(base)).toMatch(/No call, event/);
    expect(comparisonGap({ ...base, changes: null })).toMatch(/could not be read/);
    expect(comparisonGap({ ...base, comparisonStatus: "pending" })).toMatch(
      /^Not yet compared with spec 601\./,
    );
    expect(comparisonGap({ ...base, comparisonStatus: "pending", previous: null })).toMatch(
      /spec before it/,
    );
    expect(comparisonGap({ ...base, comparisonStatus: "first", previous: null })).toMatch(
      /first runtime/,
    );
    const change = { kind: "call", change: "added", pallet: "A", name: "b" };
    expect(
      comparisonGap({ ...base, changes: [{ ...change, before: null, after: "()" }] }),
    ).toBeNull();
  });

  it("claims no more about the next upgrade than was read", () => {
    const next = { mainnet: 602, testnet: 603, release: { tag: "v604", spec: 604, url: null } };
    expect(nextUpgradeLabel({ ...next, state: "testnet_soaking" })).toBe("Spec 603 on testnet");
    expect(nextUpgradeLabel({ ...next, state: "released_undeployed" })).toBe("Spec 604 released");
    expect(nextUpgradeLabel({ ...next, state: "none" })).toBe("None pending");
    expect(nextUpgradeLabel({ ...next, state: "unknown" })).toBe("Unknown");
  });

  it("names the readers of a note", () => {
    expect(audienceLabel(["miners"])).toBe("For miners");
    expect(audienceLabel(["miners", "subnet_owners"])).toBe("For miners and subnet owners");
    expect(audienceLabel(["users", "miners", "validators"])).toBe(
      "For users, miners and validators",
    );
    expect(audienceLabel(["users", "miners", "validators", "subnet_owners", "integrators"])).toBe(
      "For everyone",
    );
    expect(audienceLabel(["somebody"])).toBeNull();
  });
});
