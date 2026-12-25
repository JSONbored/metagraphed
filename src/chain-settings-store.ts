// The chain-settings store contract -- the native seam two answers read
// SubtensorModule's settings through: /subnets/{netuid}/hyperparameters'
// `settings` and /network/parameters' `limits`. Same shape discipline as
// selectedAutostakeStore: a key ABSENT from the env means "no store", which
// the loaders render as null; a key present with the wrong shape is a
// configuration error worth throwing on.

/** One reading: each setting the chain holds a value for, by its snake_case
 * storage name, as the producer decoded it. A name that is missing is a
 * setting the chain holds no value for, which its runtime default answers. */
export interface ChainSettingsRead {
  block_number: number;
  values: Record<string, unknown>;
}

export interface ChainSettingsStore {
  /** The settings one subnet holds, or null when no pass has read it. */
  subnet(netuid: number): Promise<ChainSettingsRead | null>;
  /** The network-wide settings, or null before their first whole pass. */
  network(names: readonly string[]): Promise<ChainSettingsRead | null>;
}

export function selectedChainSettingsStore(
  env: unknown,
): ChainSettingsStore | null {
  if (!env || typeof env !== "object" || !("CHAIN_SETTINGS_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).CHAIN_SETTINGS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).subnet !== "function" ||
    typeof (store as Record<string, unknown>).network !== "function"
  )
    throw new TypeError("Invalid native chain settings store");
  return store as ChainSettingsStore;
}
