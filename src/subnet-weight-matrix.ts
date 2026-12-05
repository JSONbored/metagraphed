// A subnet's weight matrix -- the builder the REST handler, the GraphQL
// resolver and the MCP tool share, so the three surfaces cannot drift. Pure +
// exported for tests; callers resolve the store through
// loadSubnetWeightVectors (src/subnet-weight-similarity.ts) and hand the read
// in, the same bounded read the similarity card compares.
//
// WHAT IT PUBLISHES: every validator's current mechanism-0 weights
// (SubtensorModule.Weights) as shares of what that validator assigns, and the
// matrix folded the other way -- what each miner receives across all of them.
// A share is weight / the setter's whole weight, its self-weight included, so
// a setter's self_share and its non-self shares sum to 1. The per-miner fold
// leaves self-weights out: a validator weighting its own UID says nothing
// about how it ranks miners.
//
// A setter whose weights sum to zero stays listed with no shares (a zero sum
// has no proportions to report, which is not the same as reporting zeros). A
// malformed row -- targets and weights of different lengths, a non-integer UID
// or target, a weight that is not a non-negative integer -- is skipped, never
// thrown on, so one bad row cannot take the subnet's reading down.
//
// BOUNDED: at most WEIGHT_VECTOR_ROW_CAP rows of at most one entry per UID.
//
// THE DECLINE IS NULL, NEVER ZERO: no store, a failed read, or a weights
// family the producer has not observed yet is `setter_count: null`.
import { roundDp } from "./lib/stats.ts";
import {
  WEIGHT_VECTOR_ROW_CAP,
  type WeightVectorRow,
  type WeightVectorsRead,
} from "./subnet-weight-similarity-store.ts";

/** How many of a setter's largest non-self shares a reading lists. */
export const WEIGHT_MATRIX_TOP_TARGETS = 10;

interface WeightMatrixOptions {
  /** A setter UID whose whole vector the reading carries, or null. */
  setter?: number | null;
}

interface MatrixSetter {
  uid: number;
  hotkey: string | null;
  target_count: number;
  self_share: number | null;
  max_share: number | null;
  entropy: number | null;
  top_targets: { uid: number; share: number }[];
}

interface MatrixReceived {
  uid: number;
  setter_count: number;
  share_sum: number;
  mean_share: number;
  max_share: number;
}

interface MatrixVector {
  setter_uid: number;
  hotkey: string | null;
  targets: { uid: number; weight: number; share: number; self: boolean }[];
}

interface SubnetWeightMatrix {
  schema_version: number;
  netuid: unknown;
  mechanism: number;
  observed_at: string | null;
  setter_count: number | null;
  target_count: number | null;
  truncated: boolean;
  setters: MatrixSetter[];
  received: MatrixReceived[];
  vector: MatrixVector | null;
}

interface Setter {
  uid: number;
  hotkey: string | null;
  /** Every positive entry, its self-weight included, keyed by target UID. */
  entries: Map<number, number>;
  /** The sum of every entry, self-weight included. */
  total: number;
}

const round6 = (value: number) => roundDp(value, 6);

const isUid = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0;

/** The row as a setter, or null when it is malformed. Duplicate targets are
 * summed; zero entries carry no share and are dropped. */
function setterOf(row: WeightVectorRow): Setter | null {
  if (!isUid(row.uid)) return null;
  if (!Array.isArray(row.targets) || !Array.isArray(row.weights)) return null;
  if (row.targets.length !== row.weights.length) return null;
  const entries = new Map<number, number>();
  let total = 0;
  for (let i = 0; i < row.targets.length; i += 1) {
    const target = row.targets[i];
    const weight = row.weights[i];
    if (!isUid(target) || !isUid(weight)) return null;
    if (weight === 0) continue;
    entries.set(target, (entries.get(target) ?? 0) + weight);
    total += weight;
  }
  return {
    uid: row.uid,
    hotkey: typeof row.hotkey === "string" ? row.hotkey : null,
    entries,
    total,
  };
}

/** Normalized Shannon entropy of a setter's non-self weights, in [0, 1], or
 * null with fewer than two non-self targets (one target has no spread). */
function entropyOf(weights: readonly number[]): number | null {
  if (weights.length < 2) return null;
  let sum = 0;
  for (const weight of weights) sum += weight;
  let entropy = 0;
  for (const weight of weights) {
    const p = weight / sum;
    entropy -= p * Math.log(p);
  }
  return round6(Math.min(1, Math.max(0, entropy / Math.log(weights.length))));
}

export function buildSubnetWeightMatrix(
  read: WeightVectorsRead | null,
  netuid: unknown,
  options: WeightMatrixOptions = {},
): SubnetWeightMatrix {
  const base = { schema_version: 1, netuid, mechanism: 0 };
  if (read === null)
    return {
      ...base,
      observed_at: null,
      setter_count: null,
      target_count: null,
      truncated: false,
      setters: [],
      received: [],
      vector: null,
    };
  const truncated = read.rows.length > WEIGHT_VECTOR_ROW_CAP;
  const byUid = new Map<number, Setter>();
  for (const row of read.rows.slice(0, WEIGHT_VECTOR_ROW_CAP)) {
    const setter = setterOf(row);
    // A repeated UID is malformed too: the first row is the one kept.
    if (setter && !byUid.has(setter.uid)) byUid.set(setter.uid, setter);
  }
  const setters = [...byUid.values()].sort((a, b) => a.uid - b.uid);

  const received = new Map<
    number,
    { uid: number; setter_count: number; sum: number; max: number }
  >();
  const setterRows = setters.map((setter): MatrixSetter => {
    const others = [...setter.entries]
      .filter(([target]) => target !== setter.uid)
      // Largest first; equal weights are equal shares, broken by UID.
      .sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    const selfWeight = setter.entries.get(setter.uid);
    for (const [target, weight] of others) {
      const share = weight / setter.total;
      const entry = received.get(target) ?? {
        uid: target,
        setter_count: 0,
        sum: 0,
        max: 0,
      };
      entry.setter_count += 1;
      entry.sum += share;
      entry.max = Math.max(entry.max, share);
      received.set(target, entry);
    }
    return {
      uid: setter.uid,
      hotkey: setter.hotkey,
      target_count: others.length,
      self_share:
        selfWeight === undefined ? null : round6(selfWeight / setter.total),
      max_share: others.length ? round6(others[0]![1] / setter.total) : null,
      entropy: entropyOf(others.map(([, weight]) => weight)),
      top_targets: others
        .slice(0, WEIGHT_MATRIX_TOP_TARGETS)
        .map(([uid, weight]) => ({
          uid,
          share: round6(weight / setter.total),
        })),
    };
  });

  const receivedRows = [...received.values()]
    .map((entry): MatrixReceived => ({
      uid: entry.uid,
      setter_count: entry.setter_count,
      share_sum: round6(entry.sum),
      // Over every setter in the matrix, not only the ones weighting this
      // miner, so mean shares compare across miners.
      mean_share: round6(entry.sum / setters.length),
      max_share: round6(entry.max),
    }))
    .sort((a, b) => b.share_sum - a.share_sum || a.uid - b.uid);

  const wanted = options.setter == null ? undefined : byUid.get(options.setter);
  const vector: MatrixVector | null = wanted
    ? {
        setter_uid: wanted.uid,
        hotkey: wanted.hotkey,
        targets: [...wanted.entries]
          .sort((a, b) => a[0] - b[0])
          .map(([uid, weight]) => ({
            uid,
            weight,
            share: round6(weight / wanted.total),
            self: uid === wanted.uid,
          })),
      }
    : null;

  return {
    ...base,
    observed_at: new Date(read.observed_ms).toISOString(),
    setter_count: setters.length,
    target_count: receivedRows.length,
    truncated,
    setters: setterRows,
    received: receivedRows,
    vector,
  };
}
