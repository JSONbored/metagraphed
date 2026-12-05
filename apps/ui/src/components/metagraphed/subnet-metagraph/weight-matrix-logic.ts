import { formatNumber, formatPct } from "@/lib/metagraphed/format";
import type { SubnetWeightMatrix, WeightMatrixSetter } from "@/lib/metagraphed/types";

/** The most setters (rows) the heatmap draws. */
export const WEIGHT_MATRIX_MAX_SETTERS = 32;
/** The most receiving UIDs (columns) the heatmap draws. */
export const WEIGHT_MATRIX_MAX_UIDS = 64;

/**
 * One cell: a setter's share of its weight on one UID.
 *
 * `share` is null when the cell is UNKNOWN, not zero: the route lists each
 * setter's 10 largest shares on other UIDs, so a UID a setter weights below
 * those is absent from the answer. A cell is a known zero only when the row is
 * complete -- the setter's whole vector was asked for, or its top targets
 * already hold every UID it weights -- or the column is the setter's own UID,
 * which the per-UID fold leaves out.
 */
export interface WeightMatrixCell {
  key: string;
  setter: number;
  uid: number;
  share: number | null;
  /** The share over the largest drawn share, in [0, 1]; null when unknown. */
  level: number | null;
  label: string;
}

export interface WeightMatrixRow {
  uid: number;
  hotkey: string | null;
  /** True when every cell of the row is known (a share or a known zero). */
  complete: boolean;
  cells: WeightMatrixCell[];
}

export interface WeightMatrixHeatmap {
  rows: WeightMatrixRow[];
  /** Receiving UIDs, most total weight received first. */
  uids: number[];
  /** The largest drawn share; every level is relative to it. */
  maxShare: number;
  /** Setters and UIDs the caps cut, so the reader is told the grid is partial. */
  hiddenSetters: number;
  hiddenUids: number;
  /** True when the route itself read only the first 256 weight rows. */
  truncated: boolean;
  ariaLabel: string;
}

function rowShares(
  setter: WeightMatrixSetter,
  vector: SubnetWeightMatrix["vector"],
): { shares: Map<number, number>; complete: boolean } {
  if (vector && vector.setter_uid === setter.uid) {
    return {
      shares: new Map(vector.targets.filter((target) => !target.self).map((t) => [t.uid, t.share])),
      complete: true,
    };
  }
  return {
    shares: new Map(setter.top_targets.map((target) => [target.uid, target.share])),
    complete: setter.top_targets.length >= setter.target_count,
  };
}

function cellLabel(setter: number, uid: number, share: number | null, self: boolean): string {
  const head = `Validator ${formatNumber(setter)}, UID ${formatNumber(uid)}`;
  if (self) return `${head}: its own UID, left out of the matrix`;
  if (share === null) return `${head}: not among its 10 largest weights`;
  if (share === 0) return `${head}: no weight`;
  return `${head}: ${formatPct(share, 2)} of its weight`;
}

/**
 * The drawable grid: setters (rows) in the route's order, which is by UID --
 * the route carries no stake to order validators by -- and receiving UIDs
 * (columns) by total share received, both capped. Null on the decline or with
 * nothing to draw, so a caller never renders an empty grid as a measurement.
 */
export function weightMatrixHeatmap(
  matrix: SubnetWeightMatrix | null | undefined,
  limits: { setters?: number; uids?: number } = {},
): WeightMatrixHeatmap | null {
  if (!matrix || matrix.degraded) return null;
  const maxSetters = limits.setters ?? WEIGHT_MATRIX_MAX_SETTERS;
  const maxUids = limits.uids ?? WEIGHT_MATRIX_MAX_UIDS;
  const setters = matrix.setters.slice(0, maxSetters);
  const uids = matrix.received.slice(0, maxUids).map((entry) => entry.uid);
  if (setters.length === 0 || uids.length === 0) return null;

  const read = setters.map((setter) => ({ setter, ...rowShares(setter, matrix.vector) }));
  let maxShare = 0;
  for (const { shares } of read)
    for (const uid of uids) maxShare = Math.max(maxShare, shares.get(uid) ?? 0);

  const rows = read.map(({ setter, shares, complete }): WeightMatrixRow => ({
    uid: setter.uid,
    hotkey: setter.hotkey,
    complete,
    cells: uids.map((uid): WeightMatrixCell => {
      const self = uid === setter.uid;
      const listed = shares.get(uid);
      const share = self ? null : (listed ?? (complete ? 0 : null));
      return {
        key: `${setter.uid}:${uid}`,
        setter: setter.uid,
        uid,
        share,
        level: share === null ? null : maxShare > 0 ? share / maxShare : 0,
        label: cellLabel(setter.uid, uid, share, self),
      };
    }),
  }));

  const hiddenSetters = matrix.setters.length - setters.length;
  const hiddenUids = matrix.received.length - uids.length;
  return {
    rows,
    uids,
    maxShare,
    hiddenSetters,
    hiddenUids,
    truncated: matrix.truncated,
    ariaLabel:
      `Weight matrix: ${formatNumber(rows.length)} validators by ${formatNumber(uids.length)} ` +
      "UIDs, each cell shaded by its share of the validator's weight",
  };
}

/** The note under the grid: what it shows and what the caps left out. */
export function weightMatrixNote(heatmap: WeightMatrixHeatmap): string {
  const parts = [
    `Darkest cell ${formatPct(heatmap.maxShare, 2)} of one validator's weight`,
    "blank cells are below a validator's 10 largest weights",
  ];
  if (heatmap.hiddenSetters > 0)
    parts.push(`${formatNumber(heatmap.hiddenSetters)} more validators not drawn`);
  if (heatmap.hiddenUids > 0) parts.push(`${formatNumber(heatmap.hiddenUids)} more UIDs not drawn`);
  if (heatmap.truncated) parts.push("the route read the first 256 weight rows");
  return parts.join(" · ");
}
