import { describe, expect, it } from "vitest";
import { shareBarWidth } from "./share-bar";

describe("shareBarWidth", () => {
  it("scales a value against the column's largest", () => {
    expect(shareBarWidth(2, 8)).toBe(0.25);
    expect(shareBarWidth(8, 8)).toBe(1);
  });

  it("draws nothing for an unknown, zero or negative value, and never past full", () => {
    expect(shareBarWidth(null, 8)).toBe(0);
    expect(shareBarWidth(undefined, 8)).toBe(0);
    expect(shareBarWidth(0, 8)).toBe(0);
    expect(shareBarWidth(-1, 8)).toBe(0);
    expect(shareBarWidth(Number.NaN, 8)).toBe(0);
    expect(shareBarWidth(3, 0)).toBe(0);
    expect(shareBarWidth(9, 8)).toBe(1);
  });
});
