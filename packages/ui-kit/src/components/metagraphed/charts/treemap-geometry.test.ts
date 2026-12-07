import { describe, expect, it } from "vitest";
import { changeWeight, squarify } from "./treemap-geometry";

const area = (t: { w: number; h: number }) => t.w * t.h;

describe("squarify", () => {
  const items = [6, 6, 4, 3, 2, 2, 1].map((value, i) => ({
    key: `k${i}`,
    value,
  }));
  const tiles = squarify(items, 6, 4);

  it("gives every positive item one tile whose area is exactly its share", () => {
    expect(tiles).toHaveLength(items.length);
    const total = items.reduce((s, i) => s + i.value, 0);
    for (const item of items) {
      const tile = tiles.find((t) => t.key === item.key)!;
      expect(area(tile)).toBeCloseTo(item.value / total, 10);
    }
    expect(tiles.reduce((s, t) => s + area(t), 0)).toBeCloseTo(1, 10);
  });

  it("keeps every tile inside the box, with no two overlapping", () => {
    for (const t of tiles) {
      expect(t.x).toBeGreaterThanOrEqual(-1e-12);
      expect(t.y).toBeGreaterThanOrEqual(-1e-12);
      expect(t.x + t.w).toBeLessThanOrEqual(1 + 1e-12);
      expect(t.y + t.h).toBeLessThanOrEqual(1 + 1e-12);
    }
    for (let i = 0; i < tiles.length; i++)
      for (let j = i + 1; j < tiles.length; j++) {
        const a = tiles[i]!;
        const b = tiles[j]!;
        const dx = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const dy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        expect(dx <= 1e-12 || dy <= 1e-12).toBe(true);
      }
  });

  it("lays the paper's example the way the paper does", () => {
    // Bruls et al.'s worked example: 6,6,4,3,2,2,1 in a 6x4 box. The two 6s
    // stack in the first column, 3 wide.
    const first = tiles.slice(0, 2);
    expect(first.map((t) => t.key)).toEqual(["k0", "k1"]);
    for (const t of first) expect(t.w * 6).toBeCloseTo(3, 10);
  });

  it("squares equal values in a square box", () => {
    const four = squarify(
      ["a", "b", "c", "d"].map((key) => ({ key, value: 1 })),
      1,
      1,
    );
    for (const t of four) expect(t.w / t.h).toBeCloseTo(1, 10);
  });

  it("drops zero, negative and non-finite values, and answers nothing for an empty box", () => {
    const kept = squarify(
      [
        { key: "a", value: 2 },
        { key: "zero", value: 0 },
        { key: "neg", value: -3 },
        { key: "nan", value: Number.NaN },
      ],
      2,
      1,
    );
    expect(kept.map((t) => t.key)).toEqual(["a"]);
    expect(area(kept[0]!)).toBeCloseTo(1, 10);
    expect(squarify([{ key: "a", value: 1 }], 0, 1)).toEqual([]);
    expect(squarify([], 1, 1)).toEqual([]);
  });
});

describe("changeWeight", () => {
  it("scales the magnitude to the saturation point and caps it", () => {
    expect(changeWeight(0, 10)).toBe(0);
    expect(changeWeight(-5, 10)).toBe(0.5);
    expect(changeWeight(25, 10)).toBe(1);
  });

  it("keeps an unknown change apart from no change", () => {
    expect(changeWeight(null, 10)).toBeNull();
    expect(changeWeight(undefined, 10)).toBeNull();
    expect(changeWeight(Number.NaN, 10)).toBeNull();
  });
});
