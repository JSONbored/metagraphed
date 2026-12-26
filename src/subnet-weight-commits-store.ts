// The weight-commits store contract -- the native seam
// /subnets/{netuid}/weight-commits reads through. Same shape discipline as
// selectedSubnetCollateralStore: a key ABSENT from the env means "no store",
// which the builder renders as the schema-stable decline; a key present with
// the wrong shape is a configuration error worth throwing on.

/** One stored commit. A hash commit has a hash and no round; a timelocked one
 * has no hash, and a null round where it names one that will never come. */
export interface StoredWeightCommit {
  mechanism: number;
  hotkey: string;
  commit_hash: string | null;
  commit_block: number | null;
  commit_epoch: number;
  reveal_round: number | null;
}

export interface WeightCommitsRead {
  block_number: number;
  /** Every commit's count, which the rows may not reach. */
  commit_count: number;
  /** Newest first, at most SUBNET_WEIGHT_COMMITS_ROW_CAP. */
  commits: StoredWeightCommit[];
}

export interface SubnetWeightCommitsStore {
  /** Null when no completed pass has read the commits. */
  read(netuid: number): Promise<WeightCommitsRead | null>;
}

export function selectedSubnetWeightCommitsStore(
  env: unknown,
): SubnetWeightCommitsStore | null {
  if (
    !env ||
    typeof env !== "object" ||
    !("SUBNET_WEIGHT_COMMITS_STORE" in env)
  )
    return null;
  const store = (env as Record<string, unknown>).SUBNET_WEIGHT_COMMITS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).read !== "function"
  )
    throw new TypeError("Invalid native subnet weight commits store");
  return store as SubnetWeightCommitsStore;
}
