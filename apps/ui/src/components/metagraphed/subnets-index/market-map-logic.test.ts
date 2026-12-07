import { describe, expect, it } from "vitest";
import type { SubnetEconomics } from "@/lib/metagraphed/types";
import { marketMapTiles, priceMoveRows } from "./market-map-logic";

const row = (fields: Partial<SubnetEconomics> & { netuid: number }) => fields as SubnetEconomics;

describe("marketMapTiles", () => {
  const rows = [
    row({ netuid: 0, name: "root", alpha_market_cap_tao: 9e9, alpha_price_change_1d: 1 }),
    row({
      netuid: 4,
      name: "Targon",
      alpha_market_cap_tao: 200,
      alpha_price_change_1d: -2.5,
      alpha_price_change_7d: 12,
    }),
    row({ netuid: 64, name: "Chutes", alpha_market_cap_tao: 900, alpha_price_change_1d: 3 }),
    row({ netuid: 9, alpha_market_cap_tao: 50 }),
    row({ netuid: 12, name: "Zero", alpha_market_cap_tao: 0, alpha_price_change_1d: 4 }),
    row({ netuid: 13, name: "NoCap" }),
  ];
  const nameOf = (netuid: number) => `SN${netuid}`;

  it("draws every subnet with a positive cap, largest first, and never root", () => {
    expect(marketMapTiles(rows, "1d", nameOf).map((t) => t.netuid)).toEqual([64, 4, 9]);
  });

  it("colours by the chosen window's change, in the source's percent", () => {
    const day = marketMapTiles(rows, "1d", nameOf);
    expect(day.find((t) => t.netuid === 4)?.change).toBe(-2.5);
    const week = marketMapTiles(rows, "7d", nameOf);
    expect(week.find((t) => t.netuid === 4)?.change).toBe(12);
    expect(week.find((t) => t.netuid === 64)?.change).toBeNull();
  });

  it("keeps an unknown change unknown and falls back to the registry's name", () => {
    const tile = marketMapTiles(rows, "1d", nameOf).find((t) => t.netuid === 9)!;
    expect(tile.change).toBeNull();
    expect(tile.name).toBe("SN9");
  });
});

describe("priceMoveRows", () => {
  it("keeps the market map's subnets and order, with the four windows' changes", () => {
    const rows = [
      row({ netuid: 0, alpha_market_cap_tao: 1e9, alpha_price_change_1h: 1 }),
      row({
        netuid: 4,
        name: "Targon",
        alpha_market_cap_tao: 200,
        alpha_price_change_1h: 0.4,
        alpha_price_change_1d: -2.5,
        alpha_price_change_7d: 12,
        alpha_price_change_1m: -30,
      }),
      row({ netuid: 64, name: "Chutes", alpha_market_cap_tao: 900, alpha_price_change_1d: 3 }),
    ];
    const moves = priceMoveRows(rows, (n) => `SN${n}`);
    expect(moves.map((m) => m.netuid)).toEqual([64, 4]);
    expect(moves[1]!.cells).toEqual([0.4, -2.5, 12, -30]);
    expect(moves[0]!.cells).toEqual([null, 3, null, null]);
  });
});
