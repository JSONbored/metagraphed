import { describe, expect, it } from "vitest";
import { markAriaLabel, momentumAriaLabel, railAriaLabel } from "./chart-aria";

describe("markAriaLabel", () => {
  it("is the domain label, with the total when the mark carries one", () => {
    expect(markAriaLabel("AUG 22", "7.4T")).toBe("AUG 22 · 7.4T total");
    expect(markAriaLabel("AUG 22", 12)).toBe("AUG 22 · 12 total");
    expect(markAriaLabel("AUG 22")).toBe("AUG 22");
    expect(markAriaLabel("AUG 22", null)).toBe("AUG 22");
    expect(markAriaLabel("AUG 22", "")).toBe("AUG 22");
  });
});

describe("railAriaLabel", () => {
  it("names each of a two-track row's values, and neither as the total", () => {
    // An account that only unstaked: its stake in is zero, its stake out not.
    const label = railAriaLabel("root", "0.0000τ", {
      value: "35.08τ",
      valueName: "Staked in",
      name: "Unstaked out",
    });
    expect(label).toBe("root · 0.0000τ staked in · 35.08τ unstaked out");
    expect(label).not.toMatch(/total/);
    expect(railAriaLabel("root", "1τ", { value: "2τ" })).toBe("root · 1τ · 2τ");
  });
  it("keeps the mark's own label on a one-track row", () => {
    expect(railAriaLabel("root", "35.08τ")).toBe(
      markAriaLabel("root", "35.08τ"),
    );
  });
});

describe("momentumAriaLabel", () => {
  it("reads the unit, the end value, the delta and the range", () => {
    expect(momentumAriaLabel("tokens", "254T", "+89%", "JUN 28 → AUG 22")).toBe(
      "Tokens: 254T, +89% over JUN 28 → AUG 22",
    );
    expect(momentumAriaLabel("tokens", null, "—", "")).toBe(
      "Tokens: no data in the window",
    );
  });
});
