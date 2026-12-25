// The subnet-collateral store contract -- the native seam
// /subnets/{netuid}/collateral reads through. Same shape discipline as
// selectedAutostakeStore: a key ABSENT from the env means "no store", which
// the builder renders as the schema-stable decline; a key present with the
// wrong shape is a configuration error worth throwing on.

/** One stored entry, amounts in rao as decimal text. */
export interface CollateralEntry {
  hotkey: string;
  coldkey: string;
  locked: string;
  min_locked: string;
  earned: string;
  /** A U64F64's bits. */
  drain_ratio: string;
}

export interface CollateralRead {
  block_number: number;
  /** Every entry's count and total, which the rows may not reach. */
  entry_count: number;
  total_locked: string;
  /** Largest lock first, at most SUBNET_COLLATERAL_ROW_CAP. */
  entries: CollateralEntry[];
}

export interface SubnetCollateralStore {
  /** Null when no completed pass has read the item. */
  read(netuid: number): Promise<CollateralRead | null>;
}

export function selectedSubnetCollateralStore(
  env: unknown,
): SubnetCollateralStore | null {
  if (!env || typeof env !== "object" || !("SUBNET_COLLATERAL_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).SUBNET_COLLATERAL_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).read !== "function"
  )
    throw new TypeError("Invalid native subnet collateral store");
  return store as SubnetCollateralStore;
}
