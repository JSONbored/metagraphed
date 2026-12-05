import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SubnetWeightMatrix } from "@/lib/metagraphed/types";
import { WeightMatrixHeatmap } from "./weight-matrix-heatmap";
import {
  WEIGHT_MATRIX_MAX_SETTERS,
  WEIGHT_MATRIX_MAX_UIDS,
  weightMatrixHeatmap,
  weightMatrixNote,
} from "./weight-matrix-logic";

const setter = (uid: number, targetCount: number, top: Array<[number, number]>) => ({
  uid,
  hotkey: null,
  target_count: targetCount,
  self_share: null,
  max_share: top[0]?.[1] ?? null,
  entropy: null,
  top_targets: top.map(([target, share]) => ({ uid: target, share })),
});

const received = (uid: number, shareSum: number) => ({
  uid,
  setter_count: 1,
  share_sum: shareSum,
  mean_share: shareSum / 3,
  max_share: shareSum,
});

function matrix(overrides: Partial<SubnetWeightMatrix> = {}): SubnetWeightMatrix {
  return {
    netuid: 7,
    observed_at: "2026-12-04T06:00:00.000Z",
    setter_count: 3,
    target_count: 4,
    truncated: false,
    degraded: false,
    setters: [
      // Its top targets hold every UID it weights: a complete row.
      setter(1, 2, [
        [3, 0.5],
        [2, 0.3],
      ]),
      // Three targets, one listed: the other two are unknown, not zero.
      setter(2, 3, [[3, 0.25]]),
      setter(4, 0, []),
    ],
    received: [received(3, 0.75), received(5, 0.5), received(2, 0.3), received(4, 0.25)],
    vector: null,
    ...overrides,
  };
}

describe("weightMatrixHeatmap", () => {
  it("draws setters in the route's order and UIDs by weight received", () => {
    const heatmap = weightMatrixHeatmap(matrix())!;
    expect(heatmap.rows.map((row) => row.uid)).toEqual([1, 2, 4]);
    expect(heatmap.uids).toEqual([3, 5, 2, 4]);
    expect(heatmap.maxShare).toBe(0.5);
    expect(heatmap.hiddenSetters).toBe(0);
    expect(heatmap.hiddenUids).toBe(0);
  });

  it("shades each cell by its share over the darkest one, and tells unknown from zero", () => {
    const [first, second, third] = weightMatrixHeatmap(matrix())!.rows;
    expect(first!.complete).toBe(true);
    expect(first!.cells.map((cell) => [cell.uid, cell.share, cell.level])).toEqual([
      [3, 0.5, 1],
      [5, 0, 0],
      [2, 0.3, 0.6],
      [4, 0, 0],
    ]);
    expect(second!.complete).toBe(false);
    expect(second!.cells.map((cell) => [cell.uid, cell.share, cell.level])).toEqual([
      [3, 0.25, 0.5],
      [5, null, null],
      // Its own UID is left out of the matrix.
      [2, null, null],
      [4, null, null],
    ]);
    // A zero-sum setter weights nothing it could list.
    expect(third!.cells.map((cell) => cell.share)).toEqual([0, 0, 0, null]);
  });

  it("labels every cell with its setter, UID and weight", () => {
    const [first, second] = weightMatrixHeatmap(matrix())!.rows;
    expect(first!.cells[0]!.label).toBe("Validator 1, UID 3: 50.00% of its weight");
    expect(first!.cells[1]!.label).toBe("Validator 1, UID 5: no weight");
    expect(second!.cells[1]!.label).toBe("Validator 2, UID 5: not among its 10 largest weights");
    expect(second!.cells[2]!.label).toBe("Validator 2, UID 2: its own UID, left out of the matrix");
  });

  it("reads a setter's whole vector as a complete row", () => {
    const heatmap = weightMatrixHeatmap(
      matrix({
        vector: {
          setter_uid: 2,
          hotkey: null,
          targets: [
            { uid: 2, weight: 1, share: 0.1, self: true },
            { uid: 3, weight: 2, share: 0.2, self: false },
            { uid: 4, weight: 2, share: 0.2, self: false },
            { uid: 5, weight: 5, share: 0.5, self: false },
          ],
        },
      }),
    )!;
    const row = heatmap.rows[1]!;
    expect(row.complete).toBe(true);
    expect(row.cells.map((cell) => cell.share)).toEqual([0.2, 0.5, null, 0.2]);
  });

  it("caps rows and columns and counts what it cut", () => {
    expect(WEIGHT_MATRIX_MAX_SETTERS).toBe(32);
    expect(WEIGHT_MATRIX_MAX_UIDS).toBe(64);
    const heatmap = weightMatrixHeatmap(matrix({ truncated: true }), { setters: 2, uids: 3 })!;
    expect(heatmap.rows.map((row) => row.uid)).toEqual([1, 2]);
    expect(heatmap.uids).toEqual([3, 5, 2]);
    expect(heatmap.hiddenSetters).toBe(1);
    expect(heatmap.hiddenUids).toBe(1);
    expect(weightMatrixNote(heatmap)).toBe(
      "Darkest cell 50.00% of one validator's weight · blank cells are below a validator's " +
        "10 largest weights · 1 more validators not drawn · 1 more UIDs not drawn · " +
        "the route read the first 256 weight rows",
    );
  });

  it("draws nothing on the decline or with nothing to draw", () => {
    expect(weightMatrixHeatmap(null)).toBeNull();
    expect(weightMatrixHeatmap(matrix({ degraded: true }))).toBeNull();
    expect(weightMatrixHeatmap(matrix({ received: [] }))).toBeNull();
    expect(weightMatrixHeatmap(matrix({ setters: [] }))).toBeNull();
  });
});

describe("WeightMatrixHeatmap", () => {
  it("renders a labelled grid with an accessible label on every cell", () => {
    const html = renderToStaticMarkup(createElement(WeightMatrixHeatmap, { matrix: matrix() }));
    expect(html).toContain('role="table"');
    expect(html).toContain(
      'aria-label="Weight matrix: 3 validators by 4 UIDs, each cell shaded by its share of the validator&#x27;s weight"',
    );
    expect(html.match(/role="cell"/g)).toHaveLength(12);
    expect(html).toContain('aria-label="Validator 1, UID 3: 50.00% of its weight"');
    expect(html).toContain('data-weight-state="unknown"');
  });

  it("renders nothing on the decline", () => {
    expect(
      renderToStaticMarkup(
        createElement(WeightMatrixHeatmap, { matrix: matrix({ degraded: true }) }),
      ),
    ).toBe("");
  });
});
