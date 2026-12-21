// A whole MARKET_STORE double: every method the binding's selector checks,
// each answering as an empty store does, with a test's own overrides.
import type { MarketStore } from "../../src/pg-market.ts";

export function marketStoreDouble(
  overrides: Partial<Record<keyof MarketStore, unknown>> = {},
): MarketStore {
  const store: MarketStore = {
    writePoolSamples: async () => 0,
    anchorTaoUsdFeed: async () => ({ disagreed: false }),
    writeTaoUsd: async () => true,
    writeChainSample: async () => true,
    missingChainMarks: async () => [],
    fillChainMarks: async () => "filled",
    writeBasketSamples: async () => 0,
    replaceBasketHoldings: async () => 0,
    sampledRange: async () => ({ oldest_block: null, newest_block: null }),
    baskets: async () => null,
    basket: async () => null,
    subnetBaskets: async () => null,
    basketHistory: async () => null,
    basketBenchmark: async () => null,
    basketCoverage: async () => null,
    buildCandles: async () => ({ built: 0, rows: 0, coverage: null }),
    buildCandles5m: async () => ({ built: 0, rows: 0, coverage: null }),
    buildTaoUsdFeeds: async () => ({ built: 0, rows: 0, coverage: null }),
    coverage: async () => null,
    candles: async () => [],
    flow: async () => ({
      staked: "0",
      unstaked: "0",
      stake_events: 0,
      unstake_events: 0,
    }),
  };
  return Object.assign(store, overrides);
}
