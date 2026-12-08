import type { SubnetEconomics } from "@/lib/metagraphed/types";

export type MarketMapWindow = "1d" | "7d";

export const MARKET_MAP_WINDOWS = [
  { value: "1d", label: "1d" },
  { value: "7d", label: "7d" },
] as const satisfies readonly { value: MarketMapWindow; label: string }[];

/** The move, in percent, at which a tile reaches its full colour. */
export const MARKET_MAP_SATURATION: Record<MarketMapWindow, number> = {
  "1d": 10,
  "7d": 25,
};

export interface MarketMapTile {
  netuid: number;
  name: string;
  /** Alpha market cap, TAO. */
  value: number;
  /** Price change over the window, in percent; null when the source has none. */
  change: number | null;
}

/**
 * One tile per subnet with a positive alpha market cap, largest first. Root
 * (netuid 0) has no alpha pool and so no market cap or price of its own, and
 * a subnet without a cap has no area to draw; both are left off rather than
 * drawn as slivers. The economics source states its price changes in percent
 * (`-2.3` is −2.3%), and the tile keeps that unit.
 */
export function marketMapTiles(
  rows: readonly SubnetEconomics[],
  window: MarketMapWindow,
  nameOf: (netuid: number) => string,
): MarketMapTile[] {
  return rows
    .filter(
      (row) =>
        row.netuid !== 0 &&
        typeof row.alpha_market_cap_tao === "number" &&
        Number.isFinite(row.alpha_market_cap_tao) &&
        row.alpha_market_cap_tao > 0,
    )
    .map((row) => {
      const change = window === "1d" ? row.alpha_price_change_1d : row.alpha_price_change_7d;
      return {
        netuid: row.netuid,
        name: row.name?.trim() || nameOf(row.netuid),
        value: row.alpha_market_cap_tao!,
        change: typeof change === "number" && Number.isFinite(change) ? change : null,
      };
    })
    .sort((a, b) => b.value - a.value || a.netuid - b.netuid);
}
