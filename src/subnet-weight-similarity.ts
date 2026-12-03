// Validator weight-vector similarity for one subnet (#9391) -- the builder the
// REST handler, the GraphQL resolver and the MCP tool share, so the three
// surfaces cannot drift. Pure + exported for tests; callers resolve the store
// (src/subnet-weight-similarity-store.ts) and hand the read in.
//
// WHAT IT MEASURES: the cosine similarity of every pair of validators' current
// mechanism-0 weight vectors (SubtensorModule.Weights). Two validators whose
// vectors point the same way rank the miners the same way; a cluster of
// near-identical vectors is what weight copying looks like, and what a subnet
// with one obvious scoring function looks like too, so this publishes the
// measurement and leaves the judgement to the reader.
//
// A validator's weight on its own UID is dropped before comparing: it says
// nothing about how the validator ranks miners, and two validators that each
// weight themselves would otherwise look less alike than they are. A vector
// with no weight left is excluded and counted, never compared as all zeros
// (a zero vector has no direction, so its cosine is undefined, not 0).
//
// BOUNDED: at most WEIGHT_VECTOR_ROW_CAP vectors (32,640 pairs), each pair a
// merge of two target-sorted vectors -- under 17 million steps at the cap on
// a 256-UID subnet, and one indexed read of at most 257 rows. Computed per
// request because it is that cheap; a schedule would add a writer and a table
// for a reading the store already answers.
//
// THE DECLINE IS NULL, NEVER ZERO: no store, a failed read, or a weights
// family the producer has not observed yet is `validator_count: null`.
import {
  selectedSubnetWeightVectorsStore,
  WEIGHT_VECTOR_ROW_CAP,
  type WeightVectorRow,
  type WeightVectorsRead,
} from "./subnet-weight-similarity-store.ts";

type Row = Record<string, unknown>;

/** Cosine at or above which two vectors count as near-identical. */
export const NEAR_IDENTICAL_COSINE = 0.99;
/** How many of the most similar pairs a reading lists. */
export const WEIGHT_SIMILARITY_TOP_PAIRS = 100;

interface Vector {
  uid: number;
  hotkey: string | null;
  targets: Int32Array;
  weights: Float64Array;
  norm: number;
}

const round6 = (value: number) => Math.round(value * 1e6) / 1e6;

/** The vector without its self-weight or non-positive entries, sorted by
 * target, or null when nothing is left. Duplicate targets are summed. */
function weightVector(row: WeightVectorRow): Vector | null {
  const byTarget = new Map<number, number>();
  const count = Math.min(row.targets.length, row.weights.length);
  for (let i = 0; i < count; i += 1) {
    const target = Number(row.targets[i]);
    const weight = Number(row.weights[i]);
    if (!Number.isInteger(target) || target === row.uid) continue;
    if (!Number.isFinite(weight) || weight <= 0) continue;
    byTarget.set(target, (byTarget.get(target) ?? 0) + weight);
  }
  if (byTarget.size === 0) return null;
  const entries = [...byTarget].sort((a, b) => a[0] - b[0]);
  const targets = Int32Array.from(entries, ([target]) => target);
  const weights = Float64Array.from(entries, ([, weight]) => weight);
  let squares = 0;
  for (const weight of weights) squares += weight * weight;
  return {
    uid: row.uid,
    hotkey: row.hotkey,
    targets,
    weights,
    norm: Math.sqrt(squares),
  };
}

/** Cosine of two target-sorted vectors, clamped to [0, 1] (weights are
 * non-negative, so anything outside is rounding). */
function cosine(a: Vector, b: Vector): number {
  let i = 0;
  let j = 0;
  let dot = 0;
  while (i < a.targets.length && j < b.targets.length) {
    const left = a.targets[i]!;
    const right = b.targets[j]!;
    if (left === right) {
      dot += a.weights[i]! * b.weights[j]!;
      i += 1;
      j += 1;
    } else if (left < right) i += 1;
    else j += 1;
  }
  return Math.min(1, Math.max(0, dot / (a.norm * b.norm)));
}

function median(sorted: Float64Array): number {
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function buildSubnetWeightSimilarity(
  read: WeightVectorsRead | null,
  netuid: unknown,
): Row {
  const base = {
    schema_version: 1,
    netuid,
    mechanism: 0,
    near_identical_threshold: NEAR_IDENTICAL_COSINE,
  };
  if (read === null)
    return {
      ...base,
      captured_at: null,
      validator_count: null,
      excluded_count: null,
      pair_count: null,
      truncated: false,
      summary: null,
      validators: [],
      pairs: [],
    };
  const truncated = read.rows.length > WEIGHT_VECTOR_ROW_CAP;
  const vectors: Vector[] = [];
  let excluded = 0;
  for (const row of read.rows.slice(0, WEIGHT_VECTOR_ROW_CAP)) {
    const vector = weightVector(row);
    if (vector) vectors.push(vector);
    else excluded += 1;
  }
  const n = vectors.length;
  // n < 2 is no pair, and 0 * -1 / 2 would be -0.
  const pairCount = n < 2 ? 0 : (n * (n - 1)) / 2;
  const values = new Float64Array(pairCount);
  const pairA = new Int32Array(pairCount);
  const pairB = new Int32Array(pairCount);
  const nearest = vectors.map(() => ({ index: -1, cosine: -1 }));
  let k = 0;
  for (let a = 0; a < n; a += 1)
    for (let b = a + 1; b < n; b += 1) {
      const value = cosine(vectors[a]!, vectors[b]!);
      values[k] = value;
      pairA[k] = a;
      pairB[k] = b;
      k += 1;
      // Ties keep the lower UID, the order the vectors are in.
      if (value > nearest[a]!.cosine) nearest[a] = { index: b, cosine: value };
      if (value > nearest[b]!.cosine) nearest[b] = { index: a, cosine: value };
    }
  let summary: Row | null = null;
  if (pairCount > 0) {
    let sum = 0;
    let near = 0;
    for (const value of values) {
      sum += value;
      if (value >= NEAR_IDENTICAL_COSINE) near += 1;
    }
    summary = {
      mean_cosine: round6(sum / pairCount),
      median_cosine: round6(median(Float64Array.from(values).sort())),
      near_identical_pairs: near,
      near_identical_share: round6(near / pairCount),
    };
  }
  // Pairs in index order already sort by (uid_a, uid_b), so a stable sort on
  // the cosine alone breaks ties by UID.
  const order = Array.from({ length: pairCount }, (_, i) => i)
    .sort((x, y) => values[y]! - values[x]!)
    .slice(0, WEIGHT_SIMILARITY_TOP_PAIRS);
  // With two or more vectors every one has a nearest neighbour; a lone vector
  // keeps cosine -1 and index -1, and sorting one row compares nothing.
  const validators = vectors
    .map((vector, index) => ({ vector, best: nearest[index]! }))
    .sort(
      (x, y) => y.best.cosine - x.best.cosine || x.vector.uid - y.vector.uid,
    )
    .map(({ vector, best }) => {
      const other = best.index >= 0 ? vectors[best.index]! : null;
      return {
        uid: vector.uid,
        hotkey: vector.hotkey,
        target_count: vector.targets.length,
        nearest_uid: other?.uid ?? null,
        nearest_hotkey: other?.hotkey ?? null,
        nearest_cosine: other ? round6(best.cosine) : null,
      };
    });
  return {
    ...base,
    captured_at: new Date(read.observed_ms).toISOString(),
    validator_count: n,
    excluded_count: excluded,
    pair_count: pairCount,
    truncated,
    summary,
    validators,
    pairs: order.map((i) => {
      const a = vectors[pairA[i]!]!;
      const b = vectors[pairB[i]!]!;
      return {
        uid_a: a.uid,
        hotkey_a: a.hotkey,
        uid_b: b.uid,
        hotkey_b: b.hotkey,
        cosine: round6(values[i]!),
      };
    }),
  };
}

/**
 * One subnet's weight vectors through the native seam, or null.
 *
 * Null for "no store bound" AND for a store read that failed -- both render
 * as the same schema-stable decline, because a caller cannot act differently
 * on the two and an error body would turn a degraded tier into a hard
 * failure the sibling subnet routes never have.
 */
export async function loadSubnetWeightVectors(
  env: unknown,
  netuid: number,
): Promise<WeightVectorsRead | null> {
  const store = selectedSubnetWeightVectorsStore(env);
  if (!store) return null;
  try {
    return await store.vectors(netuid);
  } catch (error) {
    console.error("subnet weight vectors store read failed:", error);
    return null;
  }
}
