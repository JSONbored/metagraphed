import { describe, expect, it } from "vitest";
import type { SubnetDeregistrationEvent, SubnetSettings } from "@/lib/metagraphed/types";
import {
  costCursor,
  costThrough,
  medianTenure,
  newestObservedAt,
  priceTrend,
  settingRules,
  shortTenureCount,
  tenureDays,
} from "./registration-logic";

describe("registration price history links", () => {
  it("breaks the trend at the most recent registration without discarding history", () => {
    const points = [200, 200, null, 50].map((registered_at_block, i) => ({
      observed_at: new Date(1700000000000 - 12000 * i).toISOString(),
      registered_at_block,
      block_number: 300 - i,
      epoch_block: 275,
      burn_tao: i,
    }));
    const history = {
      series: "metagraph" as const,
      netuid: 7,
      window: "30d",
      schema_version: 1,
      point_count: points.length,
      next_before: null,
      current_burn_tao: 0,
      change_tao: null,
      change_pct: null,
      points,
    };
    expect(priceTrend(history)).toEqual(points.slice(0, 2));
    expect(priceTrend({ ...history, points: points.slice(2) })).toEqual([points[2]]);
    expect(priceTrend({ ...history, points: points.slice(3) })).toEqual([points[3]]);
    expect(priceTrend({ ...history, series: "timed" })).toEqual(points);
    expect(priceTrend({ ...history, series: null })).toEqual([points[0]]);
    expect(priceTrend({ ...history, series: null, points: [] })).toEqual([]);
    expect(priceTrend(undefined)).toEqual([]);
    expect(history.points).toHaveLength(4);
  });

  it("preserves the exact UTC cursor and rejects ambiguous or invalid dates", () => {
    const exact = "2026-09-10T00:00:00.001Z";
    expect(costCursor.parse(exact)).toBe(exact);
    for (const bad of [null, 1, [], "today", "2026-02-29T00:00:00.000Z", exact.slice(0, -1)]) {
      expect(costCursor.parse(bad)).toBe("");
    }
  });

  it("includes the chosen UTC day through its last millisecond", () => {
    expect(costThrough("2024-02-29")).toBe("2024-03-01T00:00:00.000Z");
    expect(costThrough("2026-12-31")).toBe("2027-01-01T00:00:00.000Z");
    expect(costThrough("2026-02-29")).toBe("");
    expect(costThrough("")).toBe("");
  });
});

const event = (tenure_blocks: number | null): SubnetDeregistrationEvent => ({
  uid: 1,
  hotkey: "5Old",
  replaced_by_hotkey: "5New",
  block_number: 100,
  observed_at: null,
  tenure_blocks,
});

describe("tenureDays", () => {
  it("reads blocks at twelve seconds each", () => {
    expect(tenureDays(7_200)).toBe("1.0 d");
    expect(tenureDays(257_298)).toBe("36 d");
    expect(tenureDays(300)).toBe("1 h");
  });

  it("says nothing for a tenure it cannot measure", () => {
    expect(tenureDays(null)).toBe("—");
    expect(tenureDays(0)).toBe("—");
  });
});

describe("medianTenure and shortTenureCount", () => {
  it("take only measured tenures", () => {
    const events = [event(100), event(null), event(7_300), event(20_000)];
    expect(medianTenure(events)).toBe(7_300);
    expect(medianTenure([event(10), event(30)])).toBe(20);
    expect(medianTenure([event(null)])).toBeNull();
    expect(shortTenureCount(events)).toBe(1);
  });
});

describe("newestObservedAt", () => {
  it("reads the newest point whichever order the series arrives in", () => {
    const points = [
      { observed_at: "2026-12-02T03:52:48.000Z" },
      { observed_at: "2026-12-07T21:10:00.000Z" },
      { observed_at: "2026-12-05T08:00:00.000Z" },
    ];
    expect(newestObservedAt(points)).toBe("2026-12-07T21:10:00.000Z");
    expect(newestObservedAt([...points].reverse())).toBe("2026-12-07T21:10:00.000Z");
  });

  it("is null for no points and skips a time that does not parse", () => {
    expect(newestObservedAt(undefined)).toBeNull();
    expect(newestObservedAt([])).toBeNull();
    expect(newestObservedAt([{ observed_at: "not a time" }])).toBeNull();
    expect(
      newestObservedAt([{ observed_at: "zzz" }, { observed_at: "2026-12-01T00:00:00.000Z" }]),
    ).toBe("2026-12-01T00:00:00.000Z");
  });
});

describe("Rules from the stored settings", () => {
  const settings = {
    owner_immune_uid_limit: 1,
    min_non_immune_uids: 10,
    collateral_lock_share_ratio: 0,
  } as SubnetSettings;
  const shown = (value: SubnetSettings | null) =>
    settingRules(value).map((row) => [row.key, row.value]);

  it("shows each rule, and no collateral as none rather than zero", () => {
    expect(shown(settings)).toEqual([
      ["owner_immune_uid_limit", "1"],
      ["min_non_immune_uids", "10"],
      ["collateral_lock_share_ratio", "none"],
    ]);
    expect(shown({ ...settings, collateral_lock_share_ratio: 0.5 })[2]![1]).toBe("50.0%");
    expect(shown({ ...settings, collateral_lock_share_ratio: null })[2]![1]).toBe("—");
  });

  it("adds no row when the settings could not be read", () => {
    expect(shown(null)).toEqual([]);
  });
});
