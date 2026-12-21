// The market and gamma state store contracts (ADR 0029 phase 4): the native
// seams the market routes read through and the captures and builds write
// through. A key ABSENT from the env means "no store", which a route renders
// as its schema-stable decline; a key present with the wrong shape is a
// configuration error worth throwing on, as selectedSubnetEmissionStore does.

import type { MarketStore } from "./pg-market.ts";
import type { GammaStateStore } from "./pg-gamma-state.ts";

function selected<T>(
  env: unknown,
  key: string,
  methods: readonly string[],
): T | null {
  if (!env || typeof env !== "object" || !(key in env)) return null;
  const store = (env as Record<string, unknown>)[key];
  if (
    !store ||
    typeof store !== "object" ||
    methods.some(
      (method) =>
        typeof (store as Record<string, unknown>)[method] !== "function",
    )
  )
    throw new TypeError(`Invalid native ${key.toLowerCase()} binding`);
  return store as T;
}

export function selectedMarketStore(env: unknown): MarketStore | null {
  return selected<MarketStore>(env, "MARKET_STORE", [
    "writePoolSamples",
    "anchorTaoUsdFeed",
    "writeTaoUsd",
    "writeChainSample",
    "missingChainMarks",
    "fillChainMarks",
    "writeBasketSamples",
    "replaceBasketHoldings",
    "sampledRange",
    "baskets",
    "basket",
    "subnetBaskets",
    "basketHistory",
    "basketBenchmark",
    "basketCoverage",
    "buildCandles",
    "buildCandles5m",
    "buildTaoUsdFeeds",
    "coverage",
    "candles",
    "flow",
  ]);
}

export function selectedGammaStateStore(env: unknown): GammaStateStore | null {
  return selected<GammaStateStore>(env, "GAMMA_STATE_STORE", ["write"]);
}
