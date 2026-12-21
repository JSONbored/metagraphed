import { describe, expect, it } from "vitest";
import { concentrationLenses, unlistedShare } from "./holders-logic";

describe("concentrationLenses", () => {
  it("reads the lenses present, in a fixed order", () => {
    const rows = concentrationLenses({
      netuid: 1,
      emission: { gini: 0.6 },
      stake: { gini: 0.9, nakamoto_coefficient: 1 },
      validator_stake: { gini: 0.5 },
    });
    expect(rows.map((row) => row.key)).toEqual(["stake", "validator_stake", "emission"]);
    expect(rows.map((row) => row.lens)).toEqual([
      "Voting weight by UID",
      "Validator voting weight",
      "Emission by UID",
    ]);
    expect(rows[0]!.metrics.nakamoto_coefficient).toBe(1);
  });

  it("is empty without an answer", () => {
    expect(concentrationLenses(null)).toEqual([]);
  });
});

describe("unlistedShare", () => {
  it("is what the ranked holders leave, never below zero", () => {
    expect(unlistedShare([0.5, 0.25, null])).toBe(0.25);
    expect(unlistedShare([0.7, 0.4])).toBe(0);
    expect(unlistedShare([null])).toBeNull();
  });
});
