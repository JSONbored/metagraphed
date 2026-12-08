import { describe, expect, it } from "vitest";
import { formatSignificantPct } from "@/lib/metagraphed/format";
import type { ChainHolders, ChainYield } from "@/lib/metagraphed/types";
import {
  holdersFacts,
  holdersNote,
  holdersRows,
  utcMinute,
  yieldFacts,
  yieldNote,
} from "./ownership-logic";

function holders(overrides: Partial<ChainHolders> = {}): ChainHolders {
  return {
    subnet_count: 133,
    subnets_measured: 133,
    subnets_with_single_holder: 0,
    subnets_with_majority_holder: 17,
    median_top1_share: 0.276929361,
    captured_at: "2026-12-07T21:59:48.000Z",
    positions_captured_at: "2026-12-08T03:59:48.000Z",
    subnets: [
      {
        netuid: 7,
        holder_count: 10,
        total_alpha: 100,
        top_holder: "5Fa",
        top1_share: 0.6,
        top5_share: 0.9,
        top10_share: 1,
      },
      {
        netuid: 135,
        holder_count: 45,
        total_alpha: 21_568,
        top_holder: "5ENuu5gjmRQ1mXrycSKzN8pu5cjcKhtd4hVPo1iSPp1uucPF",
        top1_share: 0.955687947,
        top5_share: 0.999794482,
        top10_share: 0.99994323,
      },
      {
        netuid: 3,
        holder_count: null,
        total_alpha: null,
        top_holder: null,
        top1_share: null,
        top5_share: null,
        top10_share: null,
      },
    ],
    ...overrides,
  };
}

function yields(overrides: Partial<ChainYield> = {}): ChainYield {
  return {
    schema_version: 1,
    subnet_count: 129,
    neuron_count: 30_000,
    validator_count: 4_000,
    miner_count: 26_000,
    captured_at: "2026-12-08T03:00:00.000Z",
    total_stake_alpha: 1,
    total_emission_alpha: 1,
    network_yield: 0.000116,
    validator_yield: 0.0000958,
    miner_yield: 0.000763,
    distribution: {
      count: 21_000,
      mean: 2_600_000,
      median: 0.0004,
      min: 0,
      max: 9_000_000,
      p10: 0.00001,
      p25: 0.00008,
      p75: 0.002,
      p90: 0.05,
    },
    ...overrides,
  };
}

describe("utcMinute", () => {
  it("reads an ISO stamp as minutes in UTC", () => {
    expect(utcMinute("2026-12-08T03:59:48.000Z")).toBe("2026-12-08 03:59 UTC");
  });
  it("drops a missing or unparseable stamp", () => {
    expect(utcMinute(null)).toBeNull();
    expect(utcMinute("not a date")).toBeNull();
  });
});

describe("holdersFacts", () => {
  it("states each count against the subnets measured", () => {
    const cells = holdersFacts(holders());
    expect(cells?.map((cell) => [cell.label, cell.value])).toEqual([
      ["Subnets measured", "133"],
      ["One holder owns a majority", "17 of 133"],
      ["One holder owns all", "0 of 133"],
      ["Median largest holder", "27.7%"],
    ]);
  });
  it("draws nothing for a reading that measured no subnet", () => {
    expect(holdersFacts(null)).toBeNull();
    expect(holdersFacts(holders({ subnets_measured: null }))).toBeNull();
    expect(holdersFacts(holders({ subnets_measured: 0, subnets: [] }))).toBeNull();
  });
  it("keeps an unpublished count unknown rather than zero", () => {
    const cells = holdersFacts(holders({ subnets_with_majority_holder: null }));
    expect(cells?.[1].value).toBe("—");
  });
});

describe("holdersRows", () => {
  it("ranks the largest holder's share first and the unmeasured last", () => {
    expect(holdersRows(holders()).map((row) => row.netuid)).toEqual([135, 7, 3]);
  });
  it("does not reorder the response in place", () => {
    const h = holders();
    holdersRows(h);
    expect(h.subnets.map((row) => row.netuid)).toEqual([7, 135, 3]);
  });
});

describe("holdersNote", () => {
  it("says how many of the measured subnets are listed and when positions were read", () => {
    expect(holdersNote(holders())).toBe(
      "The 3 of 133 subnets whose largest holder owns the most · each share is of that subnet's own alpha, which is never summed across subnets · positions read 2026-12-08 03:59 UTC · chain-direct",
    );
  });
  it("names a missing or empty reading", () => {
    expect(holdersNote(null)).toBe("No alpha-ownership reading yet · chain-direct");
    expect(holdersNote(holders({ subnets_measured: 0, subnets: [] }))).toBe(
      "No subnet's holders are measured yet · chain-direct",
    );
  });
});

describe("formatSignificantPct", () => {
  it("keeps three significant digits, so a small yield does not round to zero", () => {
    expect(formatSignificantPct(0.000116)).toBe("0.0116%");
    expect(formatSignificantPct(0.0000958)).toBe("0.00958%");
    expect(formatSignificantPct(0.05)).toBe("5%");
    expect(formatSignificantPct(0)).toBe("0%");
  });
  it("reads a missing value as unknown", () => {
    expect(formatSignificantPct(null)).toBe("—");
    expect(formatSignificantPct(Number.NaN)).toBe("—");
  });
});

describe("yieldFacts", () => {
  it("shows the neurons measured and the quantiles, never the mean or a cross-subnet sum", () => {
    const rows = yieldFacts(yields());
    expect(rows.map((cells) => cells.map((cell) => cell.label))).toEqual([
      ["Neurons with a yield", "Subnets", "Validators", "Miners"],
      ["10th percentile", "25th percentile", "Median", "75th percentile", "90th percentile"],
    ]);
    expect(rows[1].map((cell) => cell.value)).toEqual(["0.001%", "0.008%", "0.04%", "0.2%", "5%"]);
    const values = rows.flat().map((cell) => cell.value);
    expect(values).not.toContain(formatSignificantPct(2_600_000));
    expect(values).not.toContain(formatSignificantPct(0.000116));
  });
  it("draws nothing without a distribution", () => {
    expect(yieldFacts(null)).toEqual([]);
    expect(yieldFacts(yields({ distribution: null }))).toEqual([]);
  });
});

describe("yieldNote", () => {
  it("says what each ratio is and why quantiles", () => {
    expect(yieldNote(yields())).toBe(
      "Each neuron's emission over its own stake, both in its subnet's alpha · quantiles, since a neuron with dust stake has an unbounded ratio · snapshot 2026-12-08 03:00 UTC · chain-direct",
    );
  });
  it("names a snapshot with no neuron to measure", () => {
    expect(yieldNote(yields({ distribution: null }))).toBe(
      "No neuron with both stake and emission in the snapshot · chain-direct",
    );
  });
});
