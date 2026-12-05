import { describe, expect, it } from "vitest";
import type { SubnetWeightSetter } from "@/lib/metagraphed/types";
import { formatGap, settersByGap, summarizeSetters } from "./weights-logic";

const setter = (over: Partial<SubnetWeightSetter>): SubnetWeightSetter => ({
  hotkey: null,
  uid: 0,
  weight_sets: 0,
  share: null,
  first_set_at: null,
  last_set_at: null,
  ...over,
});

describe("formatGap", () => {
  it("picks the largest readable unit", () => {
    expect(formatGap(0)).toBe("0s");
    expect(formatGap(72)).toBe("72s");
    expect(formatGap(600)).toBe("10m");
    expect(formatGap(7200)).toBe("2.0h");
    expect(formatGap(3 * 86_400)).toBe("3.0d");
  });

  it("renders an unknown or impossible gap as a dash", () => {
    expect(formatGap(null)).toBe("—");
    expect(formatGap(undefined)).toBe("—");
    expect(formatGap(-1)).toBe("—");
    expect(formatGap(Number.NaN)).toBe("—");
  });
});

describe("summarizeSetters", () => {
  it("counts sets, the per-day cadence, overdue setters and the median gap", () => {
    const summary = summarizeSetters(
      [
        setter({ uid: 1, weight_sets: 140, share: 0.7, tempos_since_last_set: 0.1 }),
        setter({ uid: 2, weight_sets: 50, share: 0.25, tempos_since_last_set: 0.5 }),
        setter({ uid: 3, weight_sets: 10, share: 0.05, tempos_since_last_set: 4, overdue: true }),
      ],
      "7d",
    );
    expect(summary.setters).toBe(3);
    expect(summary.sets).toBe(200);
    expect(summary.setsPerSetterDay).toBeCloseTo(200 / 3 / 7, 10);
    expect(summary.overdue).toBe(1);
    expect(summary.medianTemposSince).toBe(0.5);
    expect(summary.topShare).toBe(0.7);
  });

  it("takes the mean of the middle two for an even count, and skips unknown gaps", () => {
    const summary = summarizeSetters(
      [
        setter({ tempos_since_last_set: 1 }),
        setter({ tempos_since_last_set: 3 }),
        setter({ tempos_since_last_set: null }),
      ],
      "30d",
    );
    expect(summary.medianTemposSince).toBe(2);
  });

  it("answers nothing rather than zero for an empty window", () => {
    const summary = summarizeSetters([], "30d");
    expect(summary.setsPerSetterDay).toBeNull();
    expect(summary.medianTemposSince).toBeNull();
    expect(summary.topShare).toBeNull();
  });
});

describe("settersByGap", () => {
  it("orders known gaps longest first and drops unknown ones", () => {
    const rows = settersByGap([
      setter({ uid: 1, tempos_since_last_set: 0.2 }),
      setter({ uid: 2 }),
      setter({ uid: 3, tempos_since_last_set: 5 }),
    ]);
    expect(rows.map((row) => row.uid)).toEqual([3, 1]);
  });
});
