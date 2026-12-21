import { describe, expect, it } from "vitest";
import type { ChainTokenomics } from "@/lib/metagraphed/types";
import {
  blockEmissionOf,
  halvingRows,
  removalNote,
  supplyFacts,
  supplyNote,
  supplySegments,
} from "./chain-hub-logic";

const NOW = Date.parse("2026-12-07T00:00:00.000Z");

function tokenomics(overrides: Partial<ChainTokenomics> = {}): ChainTokenomics {
  return {
    block: 9_669_827,
    captured_at: "2026-12-07T00:00:00.000Z",
    max_supply_tao: 21_000_000,
    total_issuance_tao: 11_800_000,
    unissued_tao: 9_200_000,
    issued_fraction: 11_800_000 / 21_000_000,
    halvings: 1,
    block_emission_tao: 0.5,
    daily_emission_tao: 3_600,
    next_halving: {
      halving: 2,
      starts_at_issuance_tao: 15_750_000,
      remaining_tao: 3_950_000,
      blocks_at_current_rate: 7_900_000,
      earliest_at: "2029-12-09T00:00:00.000Z",
    },
    schedule: [0, 1, 2, 3].map((n) => ({
      halving: n,
      starts_at_issuance_tao: 21_000_000 * (1 - 2 ** -n),
      block_emission_tao: 2 ** -n,
      daily_emission_tao: 7_200 * 2 ** -n,
      reached: n <= 1,
    })),
    holdings: {
      subnet_reserves_tao: 1_500_000,
      root_reserve_tao: 5_618_000,
      outside_reserves_tao: 4_682_000,
      subnet_count: 128,
    },
    root_stake_tao: 6_619_000,
    usd_per_tao: 400,
    issued_value_usd: 4_720_000_000,
    tao_removal: null,
    ...overrides,
  };
}

describe("blockEmissionOf", () => {
  it("halves at each threshold, exactly at the rao", () => {
    expect(blockEmissionOf("0")).toBe(1);
    expect(blockEmissionOf("10499999999999999")).toBe(1);
    expect(blockEmissionOf("10500000000000000")).toBe(0.5);
    expect(blockEmissionOf("11804036499813387")).toBe(0.5);
    expect(blockEmissionOf("15750000000000000")).toBe(0.25);
  });

  it("reads nothing it cannot", () => {
    expect(blockEmissionOf(null)).toBeNull();
    expect(blockEmissionOf(undefined)).toBeNull();
    expect(blockEmissionOf("1.5")).toBeNull();
    expect(blockEmissionOf("-1")).toBeNull();
    expect(blockEmissionOf("21000000000000000")).toBeNull();
  });

  it("reaches zero rather than looping past the curve's end", () => {
    expect(blockEmissionOf("20999999999999999")).toBe(0);
  });
});

describe("supply", () => {
  it("states the supply, emission and next halving", () => {
    expect(supplyFacts(null)).toEqual([]);
    const facts = Object.fromEntries(
      supplyFacts(tokenomics(), NOW)
        .flat()
        .map((f) => [f.label, f.value]),
    );
    expect(facts["Issued"]).toBe("11.80Mτ (56.19%)");
    expect(facts["Max supply"]).toBe("21.00Mτ");
    expect(facts["Block emission"]).toBe("0.5000τ");
    expect(facts["Per day"]).toBe("3.6kτ");
    expect(facts["Halvings"]).toBe("1");
    expect(facts["Halving 2 at"]).toBe("15.75Mτ");
    expect(facts["Still to issue"]).toBe("3.95Mτ");
    expect(facts["Earliest"]).toBe("2029-12-09 (1,098\u00a0days)");
  });

  it("gives the earliest date alone once it is due, and a dash without one", () => {
    const earliest = (iso: string | null) =>
      supplyFacts(
        tokenomics({ next_halving: { ...tokenomics().next_halving, earliest_at: iso } }),
        NOW,
      )
        .flat()
        .find((f) => f.label === "Earliest")?.value;
    expect(earliest("2026-12-01T00:00:00.000Z")).toBe("2026-12-01");
    expect(earliest("2026-12-08T00:00:00.000Z")).toBe("2026-12-08 (1\u00a0day)");
    expect(earliest(null)).toBe("—");
    expect(earliest("not a date")).toBe("—");
  });

  it("splits the 21M into its four parts", () => {
    expect(supplySegments(null)).toEqual([]);
    expect(supplySegments(tokenomics({ holdings: null }))).toEqual([]);
    const segments = supplySegments(tokenomics());
    expect(segments.map((s) => s.key)).toEqual([
      "subnet-reserves",
      "root-reserve",
      "outside-reserves",
      "unissued",
    ]);
    expect(segments.reduce((sum, s) => sum + s.value, 0)).toBe(21_000_000);
    expect(segments.find((s) => s.key === "outside-reserves")?.label).toBe(
      "Issuance less reserves",
    );
  });

  it("marks each halving reached, next or ahead", () => {
    expect(halvingRows(undefined)).toEqual([]);
    expect(halvingRows(tokenomics()).map((r) => r.status)).toEqual([
      "reached",
      "reached",
      "next",
      "ahead",
    ]);
  });

  it("says what the reading rests on", () => {
    expect(supplyNote(null)).toBe("No supply reading yet · chain-direct");
    expect(supplyNote(tokenomics())).toBe(
      "TotalIssuance at block 9,669,827 · 128 subnet reserves · issuance at current price $4.7B · the halving date assumes the current emission rate and no further recycling · chain-direct",
    );
    expect(supplyNote(tokenomics({ holdings: null, issued_value_usd: null }))).toBe(
      "TotalIssuance at block 9,669,827 · reserve split unavailable · the halving date assumes the current emission rate and no further recycling · chain-direct",
    );
  });

  it("shows cumulative removals independently of the current removal mode", () => {
    const note = (tao_removal: ChainTokenomics["tao_removal"]) =>
      supplyNote(tokenomics({ tao_removal }));
    for (const mode of ["burn", "recycle", null] as const) {
      const text = note({ mode, burned_tao: 3_677, recycled_tao: 5 });
      expect(text).toContain("issuance includes 3.7kτ burned since runtime 508");
      expect(text).toContain("issuance excludes 5.00τ recycled since runtime 508");
    }
    const partial = note({ mode: "burn", burned_tao: null, recycled_tao: 0 });
    expect(partial).not.toContain("burned");
    expect(partial).toContain("issuance excludes 0.0000τ recycled");
    const zero = note({ mode: "recycle", burned_tao: 0, recycled_tao: null });
    expect(zero).toContain("issuance includes 0.0000τ burned");
    expect(zero).not.toContain("recycled");
    expect(note({ mode: null, burned_tao: -1, recycled_tao: -1 })).toEqual(note(null));
  });

  it("dates removals one block before the mode and preserves the frozen signed gap", () => {
    const tao_removal = {
      mode: "recycle" as const,
      burned_tao: null,
      recycled_tao: 0,
      burned_last_block_rao: "0",
      recycled_last_block_rao: "9007199254740993",
      issuance_accounting_gap_rao: "-42",
    };
    const sample = tokenomics({ tao_removal });
    const note = removalNote(sample);
    expect(note).toContain("Mode at block 9,669,827 · recycle");
    expect(note).toContain("Block 9,669,826 · burned 0 rao · recycled 9007199254740993 rao");
    expect(note).toContain("frozen at runtime 508 (Subtensor minus Balances) · -42 rao");
    expect(removalNote({ ...sample, block: 0 })).toBeNull();
    expect(removalNote(tokenomics())).toBeNull();
    expect(
      removalNote(tokenomics({ tao_removal: { ...tao_removal, burned_last_block_rao: null } })),
    ).toContain("burned unavailable");
  });
});
