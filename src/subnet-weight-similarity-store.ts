// The subnet weight-vector store contract (#9391) -- the native seam
// /subnets/{netuid}/weights/similarity reads through. Same shape discipline
// as selectedSubnetAlphaDividendsStore: a key ABSENT from the env means "no
// store", which the builder renders as the schema-stable decline; a key
// present with the wrong shape is a configuration error worth throwing on.

/** One validator's current weight vector on a subnet's mechanism 0. */
export interface WeightVectorRow {
  uid: number;
  /** The UID's current hotkey as SS58, or null when the registration is not
   * held. */
  hotkey: string | null;
  /** Target UIDs, parallel to `weights`. */
  targets: number[];
  /** u16 weights, parallel to `targets`. */
  weights: number[];
}

export interface WeightVectorsRead {
  /** When the producer last observed the weights family whole, epoch ms. */
  observed_ms: number;
  /** Up to WEIGHT_VECTOR_ROW_CAP + 1 rows in UID order, so a reader can tell
   * a capped read from a complete one. */
  rows: WeightVectorRow[];
}

/** The most vectors one similarity reading compares. A subnet's UIDs are
 * bounded by MaxAllowedUids (256 on every subnet today), so this caps the
 * pairwise work at 256 * 255 / 2 = 32,640 pairs without truncating any
 * subnet that exists. */
export const WEIGHT_VECTOR_ROW_CAP = 256;

export interface SubnetWeightVectorsStore {
  /** One subnet's current mechanism-0 weight vectors, or null before the
   * producer has observed the weights family. */
  vectors(netuid: number): Promise<WeightVectorsRead | null>;
}

export function selectedSubnetWeightVectorsStore(
  env: unknown,
): SubnetWeightVectorsStore | null {
  if (
    !env ||
    typeof env !== "object" ||
    !("SUBNET_WEIGHT_VECTORS_STORE" in env)
  )
    return null;
  const store = (env as Record<string, unknown>).SUBNET_WEIGHT_VECTORS_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    typeof (store as Record<string, unknown>).vectors !== "function"
  )
    throw new TypeError("Invalid native subnet weight vectors store");
  return store as SubnetWeightVectorsStore;
}
