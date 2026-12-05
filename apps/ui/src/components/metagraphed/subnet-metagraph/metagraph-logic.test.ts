import { describe, expect, it } from "vitest";
import type { MetagraphNeuron } from "@/lib/metagraphed/types";
import {
  coldkeyConcentration,
  filterNeurons,
  matchesQuery,
  summarizeMetagraph,
} from "./metagraph-logic";

const neuron = (over: Partial<MetagraphNeuron> & { uid: number }): MetagraphNeuron => ({
  hotkey: `5Hot${over.uid}`,
  coldkey: `5Cold${over.uid}`,
  active: true,
  validator_permit: false,
  incentive: 0,
  emission_tao: 0,
  is_immunity_period: false,
  axon: null,
  ...over,
});

const NEURONS: MetagraphNeuron[] = [
  neuron({ uid: 0, validator_permit: true, emission_tao: 2, coldkey: "5Owner" }),
  neuron({ uid: 1, incentive: 0.6, emission_tao: 1, coldkey: "5Owner", axon: "10.0.0.1:8091" }),
  neuron({ uid: 2, incentive: 0.4, emission_tao: 0.5, coldkey: "5Owner" }),
  neuron({ uid: 12, active: false, is_immunity_period: true }),
];

describe("filterNeurons", () => {
  it("splits validators from miners by permit, and immune and inactive across both", () => {
    const uids = (role: Parameters<typeof filterNeurons>[1]["role"]) =>
      filterNeurons(NEURONS, { q: "", role }).map((n) => n.uid);
    expect(uids("all")).toEqual([0, 1, 2, 12]);
    expect(uids("validators")).toEqual([0]);
    expect(uids("miners")).toEqual([1, 2, 12]);
    expect(uids("immune")).toEqual([12]);
    expect(uids("inactive")).toEqual([12]);
  });

  it("matches a bare number as a UID exactly, never as a substring", () => {
    expect(filterNeurons(NEURONS, { q: "1", role: "all" }).map((n) => n.uid)).toEqual([1]);
    expect(filterNeurons(NEURONS, { q: " 12 ", role: "all" }).map((n) => n.uid)).toEqual([12]);
  });

  it("matches any part of a key or axon, ignoring case", () => {
    expect(matchesQuery(NEURONS[1]!, "5owner")).toBe(true);
    expect(matchesQuery(NEURONS[1]!, "10.0.0")).toBe(true);
    expect(matchesQuery(NEURONS[3]!, "5owner")).toBe(false);
  });
});

describe("summarizeMetagraph", () => {
  it("counts roles, earners and owners, and the top ten's incentive share", () => {
    expect(summarizeMetagraph(NEURONS)).toEqual({
      uids: 4,
      validators: 1,
      miners: 3,
      active: 3,
      immune: 1,
      earningMiners: 2,
      coldkeys: 2,
      emissionPerTempo: 3.5,
      topTenIncentiveShare: 1,
    });
  });

  it("states no share and no emission it cannot compute", () => {
    const summary = summarizeMetagraph([neuron({ uid: 0, emission_tao: undefined })]);
    expect(summary.topTenIncentiveShare).toBeNull();
    expect(summary.emissionPerTempo).toBeNull();
    expect(summarizeMetagraph([]).uids).toBe(0);
  });
});

describe("coldkeyConcentration", () => {
  it("lists only coldkeys holding several UIDs, most first", () => {
    expect(coldkeyConcentration(NEURONS)).toEqual([{ coldkey: "5Owner", uids: [0, 1, 2] }]);
  });
});
