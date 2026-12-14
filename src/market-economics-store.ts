// The market economics store contract: the native seam a subnet's pool
// samples, the chain's economics samples and a subnet's weight delegates are
// read through. A key ABSENT from the env means "no store", which the builders
// render as the schema-stable decline; a key present with the wrong shape is a
// configuration error worth throwing on, not degrading over.

type Row = Record<string, unknown>;

export interface WeightDelegatesRead {
  /** When MechWeightDelegate was last read whole; null before that. */
  observation: { block: number; observed_at_ms: number } | null;
  rows: Row[];
}

export interface MarketEconomicsStore {
  /** One subnet's samples, the newest of each requested interval, newest first. */
  pool(netuid: number, window?: string): Promise<Row[]>;
  /** The chain's samples, the newest of each requested interval, newest first. */
  chain(window?: string): Promise<Row[]>;
  /** One subnet's current weight delegations. */
  weightDelegates(netuid: number): Promise<WeightDelegatesRead>;
}

export function selectedMarketEconomicsStore(
  env: unknown,
): MarketEconomicsStore | null {
  if (!env || typeof env !== "object" || !("MARKET_ECONOMICS_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).MARKET_ECONOMICS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    ["pool", "chain", "weightDelegates"].some(
      (method) =>
        typeof (store as Record<string, unknown>)[method] !== "function",
    )
  )
    throw new TypeError("Invalid native market economics store");
  return store as MarketEconomicsStore;
}
