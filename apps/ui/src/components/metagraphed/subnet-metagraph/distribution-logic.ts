import { formatDecimal } from "@/lib/metagraphed/format";
import type { MetagraphNeuron } from "@/lib/metagraphed/types";
import type { DistributionMetric } from "./distribution-metrics";

export interface MetricMeta {
  label: string;
  /** Ratios share a 0..1 axis; amounts are binned on a log scale. */
  scale: "ratio" | "amount";
  /** Who earns the metric: incentive goes to miners, dividends to validators. */
  definition: string;
}

export const METRIC_META: Record<DistributionMetric, MetricMeta> = {
  stake: {
    label: "Stake weight",
    scale: "amount",
    definition:
      "The stake weight the chain uses for each UID, in the subnet's alpha: not the alpha its holders put in.",
  },
  emission: {
    label: "Emission",
    scale: "amount",
    definition: "What each UID earns per tempo, in the subnet's alpha.",
  },
  incentive: {
    label: "Incentive",
    scale: "ratio",
    definition: "Each UID's share of miner rewards from the last epoch, 0 to 1.",
  },
  dividends: {
    label: "Dividends",
    scale: "ratio",
    definition: "Each UID's share of validator rewards from the last epoch, 0 to 1.",
  },
  trust: {
    label: "Trust",
    scale: "ratio",
    definition: "How far validators' weights on the UID survive consensus clipping, 0 to 1.",
  },
  consensus: {
    label: "Consensus",
    scale: "ratio",
    definition: "The stake-weighted median weight validators give the UID, 0 to 1.",
  },
};

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** The neuron's value for the metric; null when the source did not say. */
export function metricValue(neuron: MetagraphNeuron, metric: DistributionMetric): number | null {
  const raw =
    metric === "stake"
      ? neuron.stake_tao
      : metric === "emission"
        ? neuron.emission_tao
        : neuron[metric];
  return finite(raw) && raw >= 0 ? raw : null;
}

export interface Bin {
  key: string;
  label: string;
  /** Inclusive lower edge; the last bin includes its upper edge too. */
  from: number;
  to: number;
  validators: number;
  miners: number;
}

const RATIO_EDGES = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];

function amountLabel(value: number): string {
  if (value >= 1e6) return `${value / 1e6}M`;
  if (value >= 1e3) return `${value / 1e3}k`;
  return String(value);
}

/**
 * Neurons counted into bins, validators and miners apart. A zero is its own
 * bin, because on most subnets most UIDs earn nothing and a first bin that
 * mixed them with small earners would hide that. Amounts are binned by powers
 * of ten from the smallest non-zero value's decade; ratios in tenths.
 */
export function binNeurons(
  neurons: readonly MetagraphNeuron[],
  metric: DistributionMetric,
): { zero: { validators: number; miners: number }; bins: Bin[]; unread: number } {
  const zero = { validators: 0, miners: 0 };
  const values: Array<{ v: number; validator: boolean }> = [];
  let unread = 0;
  for (const neuron of neurons) {
    const v = metricValue(neuron, metric);
    const validator = neuron.validator_permit === true;
    if (v == null) unread += 1;
    else if (v === 0) zero[validator ? "validators" : "miners"] += 1;
    else values.push({ v, validator });
  }
  let edges: number[];
  if (METRIC_META[metric].scale === "ratio") {
    edges = RATIO_EDGES;
  } else if (values.length === 0) {
    edges = [];
  } else {
    const lo = Math.floor(Math.log10(Math.min(...values.map((x) => x.v))));
    const hi = Math.ceil(Math.log10(Math.max(...values.map((x) => x.v))));
    edges = [];
    for (let p = lo; p <= Math.max(hi, lo + 1); p += 1) edges.push(10 ** p);
  }
  const bins: Bin[] = [];
  for (let i = 0; i + 1 < edges.length; i += 1) {
    const from = edges[i]!;
    const to = edges[i + 1]!;
    const label =
      METRIC_META[metric].scale === "ratio"
        ? `${formatDecimal(from, 1)}–${formatDecimal(to, 1)}`
        : `${amountLabel(from)}–${amountLabel(to)}`;
    bins.push({ key: `${from}`, label, from, to, validators: 0, miners: 0 });
  }
  for (const { v, validator } of values) {
    const index = bins.findIndex(
      (bin, i) => v >= bin.from && (v < bin.to || (i === bins.length - 1 && v <= bin.to)),
    );
    const bin = bins[index === -1 ? bins.length - 1 : index];
    if (bin) bin[validator ? "validators" : "miners"] += 1;
  }
  return { zero, bins, unread };
}

/** The Gini coefficient of non-negative values, 0 (equal) to 1 (one holds all); null under two. */
export function gini(values: readonly number[]): number | null {
  const sorted = values.filter((v) => finite(v) && v >= 0).sort((a, b) => a - b);
  const n = sorted.length;
  const total = sorted.reduce((sum, v) => sum + v, 0);
  if (n < 2 || total <= 0) return null;
  let weighted = 0;
  sorted.forEach((v, i) => {
    weighted += (i + 1) * v;
  });
  return (2 * weighted) / (n * total) - (n + 1) / n;
}

/** The share of the total the largest `k` values hold, 0..1; null with no total. */
export function topShare(values: readonly number[], k: number): number | null {
  const sorted = values.filter((v) => finite(v) && v > 0).sort((a, b) => b - a);
  const total = sorted.reduce((sum, v) => sum + v, 0);
  if (total <= 0) return null;
  return sorted.slice(0, k).reduce((sum, v) => sum + v, 0) / total;
}

/** The median of the values; null with none. */
export function median(values: readonly number[]): number | null {
  const sorted = values.filter(finite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Each coldkey's summed value and share of the metric, largest first. */
export function coldkeyTotals(
  neurons: readonly MetagraphNeuron[],
  metric: DistributionMetric,
  limit = 15,
): Array<{ coldkey: string; total: number; share: number; uids: number }> {
  const byColdkey = new Map<string, { total: number; uids: number }>();
  let grand = 0;
  for (const neuron of neurons) {
    const v = metricValue(neuron, metric);
    if (v == null || v === 0 || typeof neuron.coldkey !== "string" || neuron.coldkey === "")
      continue;
    const entry = byColdkey.get(neuron.coldkey) ?? { total: 0, uids: 0 };
    entry.total += v;
    entry.uids += 1;
    byColdkey.set(neuron.coldkey, entry);
    grand += v;
  }
  if (grand <= 0) return [];
  return [...byColdkey.entries()]
    .map(([coldkey, { total, uids }]) => ({ coldkey, total, share: total / grand, uids }))
    .sort((a, b) => b.total - a.total || a.coldkey.localeCompare(b.coldkey))
    .slice(0, limit);
}
