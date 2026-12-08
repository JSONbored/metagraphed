import { describe, expect, it } from "vitest";
import {
  basketPeriod,
  basketReach,
  basketReachFacts,
  basketStandingRows,
  basketStandingTable,
} from "./basket-period-queries";

const fund = (hotkey: string, rank: number | null, status = "served", staker = "0.0125") => ({
  rank,
  hotkey,
  account_id: "00",
  status,
  provisional: false,
  staker_return: status === "served" ? "0" : null,
  root_staker_return: status === "served" ? staker : null,
  root_staker_apy: status === "served" ? "0.9" : null,
  display_price_return: status === "served" ? "-0.0040" : null,
});

const body = (funds: unknown[]) => ({
  capture: null,
  benchmark: {
    window: "7d",
    window_blocks: 50_400,
    start_block: "9575600",
    end_block: "9626000",
    status: "served",
  },
  fund_count: funds.length,
  ranked_count: funds.filter((f) => (f as { rank?: number | null } | null)?.rank != null).length,
  funds,
});

describe("basketPeriod", () => {
  it("reads the shared period and its funds, dropping malformed rows", () => {
    const period = basketPeriod(body([fund("A", 1), { hotkey: 5 }, null]));
    expect(period?.window).toBe("7d");
    expect(period?.start_block).toBe("9575600");
    expect(period?.funds).toHaveLength(1);
    expect(period?.funds[0]?.root_staker_return).toBe("0.0125");
    expect(period?.funds[0]?.root_staker_apy).toBe("0.9");
  });

  it("is null when the route declined the period", () => {
    expect(basketPeriod({ capture: null, benchmark: null, funds: [] })).toBeNull();
    expect(basketPeriod(undefined)).toBeNull();
  });
});

describe("basketStandingRows", () => {
  const period = basketPeriod(
    body([
      fund("A", 1),
      fund("B", 2),
      fund("C", 3),
      fund("D", 4),
      fund("E", 5),
      fund("F", 6),
      fund("G", null, "fund_life_changed"),
    ]),
  );

  it("is the leaders alone when this fund is among them", () => {
    const rows = basketStandingRows(period, "B");
    expect(rows.map((r) => r.hotkey)).toEqual(["A", "B", "C", "D", "E"]);
    expect(rows.filter((r) => r.self).map((r) => r.hotkey)).toEqual(["B"]);
  });

  it("appends this fund below the leaders, ranked or not", () => {
    expect(basketStandingRows(period, "F").map((r) => r.hotkey)).toEqual([
      "A",
      "B",
      "C",
      "D",
      "E",
      "F",
    ]);
    const table = basketStandingTable(period, "G");
    expect(table.at(-1)).toMatchObject({
      hotkey: "G",
      rank: "—",
      staker: "Fund restarted",
      self: true,
    });
    expect(table[0]).toMatchObject({
      staker: "1.25%",
      apy: "90.00%",
      holder: "-0.40%",
      staker_value: 0.0125,
      apy_value: 0.9,
    });
  });

  it("shows nothing when the period is not served", () => {
    const unserved = basketPeriod({
      ...body([]),
      benchmark: { window: "30d", status: "insufficient_history" },
    });
    expect(basketStandingRows(unserved, "A")).toEqual([]);
  });
});

describe("basketReachFacts", () => {
  const coverage = {
    capture: null,
    store: {
      first_sample_block: "9500000",
      newest_sample_block: "9626000",
      sample_block_count: 420,
      gap_count: 1,
      largest_gap_blocks: "1200",
    },
    funds: [{ hotkey: "A", first_sample_block: "9600000" }],
  };

  it("names the store's reach, this fund's first sample and the holes", () => {
    expect(basketReachFacts(basketReach(coverage), "A")).toEqual([
      { label: "History from", value: "block 9,500,000" },
      { label: "This fund from", value: "block 9,600,000" },
      { label: "Holes", value: "1 (largest 1,200 blocks)" },
    ]);
    expect(basketReachFacts(basketReach(coverage), "Z")?.[1].value).toBe("Not sampled");
  });

  it("is null without a store reach", () => {
    expect(basketReachFacts(basketReach({ store: null, funds: [] }), "A")).toBeNull();
  });
});
