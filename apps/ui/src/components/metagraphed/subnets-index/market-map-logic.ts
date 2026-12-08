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

/** The four windows the economics source states a price change for, and each one's full-colour move. */
export const PRICE_MOVE_COLUMNS = [
  { key: "1h", label: "1h", saturateAt: 3 },
  { key: "1d", label: "1d", saturateAt: 10 },
  { key: "7d", label: "7d", saturateAt: 25 },
  { key: "1m", label: "1m", saturateAt: 50 },
] as const;

/** Rows the price-moves matrix shows before "Show all". */
export const PRICE_MOVES_FEATURED = 20;

export interface PriceMoveRow {
  netuid: number;
  name: string;
  /** Percent changes in PRICE_MOVE_COLUMNS order; null where the source has none. */
  cells: (number | null)[];
}

const finite = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/**
 * Every subnet with a market cap, largest first (the market map's order, so
 * the two sections read the same subnets in the same order), with its 1h,
 * 1d, 7d and 1m alpha price changes in the source's percent.
 */
export function priceMoveRows(
  rows: readonly SubnetEconomics[],
  nameOf: (netuid: number) => string,
): PriceMoveRow[] {
  const byNetuid = new Map(rows.map((row) => [row.netuid, row]));
  return marketMapTiles(rows, "1d", nameOf).map((tile) => {
    const row = byNetuid.get(tile.netuid)!;
    return {
      netuid: tile.netuid,
      name: tile.name,
      cells: [
        finite(row.alpha_price_change_1h),
        finite(row.alpha_price_change_1d),
        finite(row.alpha_price_change_7d),
        finite(row.alpha_price_change_1m),
      ],
    };
  });
}
