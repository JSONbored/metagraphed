import { describe, expect, it } from "vitest";
import type { MetagraphNeuron } from "@/lib/metagraphed/types";
import {
  binNeurons,
  coldkeyTotals,
  gini,
  median,
  metricValue,
  topShare,
} from "./distribution-logic";

const neuron = (over: Partial<MetagraphNeuron>): MetagraphNeuron =>
  ({ uid: 0, hotkey: "h", coldkey: "c", validator_permit: false, ...over }) as MetagraphNeuron;

describe("metricValue", () => {
  it("reads stake and emission from their tao fields and refuses a negative or missing value", () => {
    expect(metricValue(neuron({ stake_tao: 12 }), "stake")).toBe(12);
    expect(metricValue(neuron({ emission_tao: 0.5 }), "emission")).toBe(0.5);
    expect(metricValue(neuron({ incentive: -1 }), "incentive")).toBeNull();
    expect(metricValue(neuron({}), "trust")).toBeNull();
  });
});

describe("binNeurons", () => {
  it("counts zeros apart and bins ratios in tenths, validators and miners apart", () => {
    const out = binNeurons(
      [
        neuron({ incentive: 0 }),
        neuron({ incentive: 0, validator_permit: true }),
        neuron({ incentive: 0.05 }),
        neuron({ incentive: 1 }),
        neuron({ incentive: 0.55, validator_permit: true }),
        neuron({}),
      ],
      "incentive",
    );
    expect(out.zero).toEqual({ validators: 1, miners: 1 });
    expect(out.unread).toBe(1);
    expect(out.bins).toHaveLength(10);
    expect(out.bins[0]).toMatchObject({ label: "0.0–0.1", miners: 1, validators: 0 });
    expect(out.bins[5]).toMatchObject({ validators: 1 });
    // 1.0 lands in the last bin, which includes its upper edge.
    expect(out.bins[9]).toMatchObject({ miners: 1 });
  });

  it("bins amounts by decades from the smallest non-zero value", () => {
    const out = binNeurons(
      [neuron({ stake_tao: 3 }), neuron({ stake_tao: 40 }), neuron({ stake_tao: 25_000 })],
      "stake",
    );
    expect(out.bins.map((b) => b.label)).toEqual([
      "1–10",
      "10–100",
      "100–1k",
      "1k–10k",
      "10k–100k",
    ]);
    expect(out.bins.map((b) => b.miners)).toEqual([1, 1, 0, 0, 1]);
  });

  it("draws no amount bins when nothing is above zero", () => {
    expect(binNeurons([neuron({ stake_tao: 0 })], "stake").bins).toEqual([]);
  });
});

describe("concentration", () => {
  it("measures the Gini of an equal and of a one-holder set", () => {
    expect(gini([1, 1, 1, 1])).toBeCloseTo(0);
    expect(gini([0, 0, 0, 10])).toBeCloseTo(0.75);
    expect(gini([5])).toBeNull();
  });

  it("gives the top holders' share and the median", () => {
    expect(topShare([5, 3, 2, 0], 1)).toBeCloseTo(0.5);
    expect(topShare([0, 0], 1)).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it("sums each coldkey's UIDs into its share of the metric", () => {
    const rows = coldkeyTotals(
      [
        neuron({ coldkey: "a", emission_tao: 3 }),
        neuron({ coldkey: "a", emission_tao: 1 }),
        neuron({ coldkey: "b", emission_tao: 4 }),
        neuron({ coldkey: "c", emission_tao: 0 }),
      ],
      "emission",
    );
    expect(rows.map((r) => [r.coldkey, r.uids, r.share])).toEqual([
      ["a", 2, 0.5],
      ["b", 1, 0.5],
    ]);
  });
});
