import type {
  PerformanceHistoryPoint,
  SubnetEmissionPipelinePoint,
  SubnetHistoryPoint,
  SubnetValidatorEconomicsPoint,
  YieldHistoryPoint,
} from "@/lib/metagraphed/types";
import type { StatMetric } from "./stat-metrics";

/** One UTC day of a subnet, every series the API keeps for it. */
export type DailyStat = { day: string } & Record<StatMetric, number | null>;

/** How a metric reads: "amount" in the subnet's unit, a count, a share, a score or TAO. */
export type MetricFormat = "alpha" | "tao" | "count" | "share" | "score" | "price";

export interface MetricMeta {
  label: string;
  format: MetricFormat;
  definition: string;
}

export const METRIC_META: Record<StatMetric, MetricMeta> = {
  stake: {
    label: "Total stake",
    format: "alpha",
    definition: "Alpha staked across every UID at the day's snapshot.",
  },
  emission: {
    label: "Emission per tempo",
    format: "alpha",
    definition: "Alpha emitted to the subnet's UIDs per tempo at the day's snapshot.",
  },
  validators: {
    label: "Validators",
    format: "count",
    definition: "UIDs holding a validator permit.",
  },
  active: { label: "Active UIDs", format: "count", definition: "UIDs the chain counts active." },
  alpha_price: {
    label: "Alpha price",
    format: "price",
    definition: "TAO per alpha in the subnet's pool at the day's pipeline block.",
  },
  tao_in_pool: {
    label: "TAO in pool",
    format: "tao",
    definition: "TAO reserve of the subnet's pool at the day's pipeline block.",
  },
  emission_share: {
    label: "Emission share",
    format: "share",
    definition: "The subnet's share of the network's TAO emission.",
  },
  incentive_gini: {
    label: "Incentive Gini",
    format: "score",
    definition: "Inequality of miner incentive across UIDs: 0 even, 1 one UID takes all.",
  },
  dividends_gini: {
    label: "Dividends Gini",
    format: "score",
    definition: "Inequality of validator dividends across UIDs.",
  },
  top_incentive: {
    label: "Top 10% incentive",
    format: "share",
    definition: "Share of incentive held by the top tenth of UIDs.",
  },
  median_yield: {
    label: "Median yield",
    format: "score",
    definition: "Median emission per unit of stake across UIDs with stake, per tempo.",
  },
  permit_floor: {
    label: "Permit floor",
    format: "alpha",
    definition: "The smallest stake that held a validator permit that day.",
  },
};

const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const blank = (day: string): DailyStat => ({
  day,
  stake: null,
  emission: null,
  validators: null,
  active: null,
  alpha_price: null,
  tao_in_pool: null,
  emission_share: null,
  incentive_gini: null,
  dividends_gini: null,
  top_incentive: null,
  median_yield: null,
  permit_floor: null,
});

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface DailySources {
  history?: readonly SubnetHistoryPoint[];
  performance?: readonly PerformanceHistoryPoint[];
  yields?: readonly YieldHistoryPoint[];
  pipeline?: readonly SubnetEmissionPipelinePoint[];
  economics?: readonly SubnetValidatorEconomicsPoint[];
}

/**
 * Every source's points joined on their UTC day, oldest first. A day any one
 * source has is a row; a series that source lacks stays null rather than 0,
 * so a chart skips it instead of drawing a fall to nothing.
 */
export function mergeDailyStats(sources: DailySources): DailyStat[] {
  const days = new Map<string, DailyStat>();
  const row = (day: unknown) => {
    if (typeof day !== "string" || !DAY.test(day)) return null;
    let entry = days.get(day);
    if (!entry) {
      entry = blank(day);
      days.set(day, entry);
    }
    return entry;
  };
  for (const point of sources.history ?? []) {
    const entry = row(point.snapshot_date);
    if (!entry) continue;
    entry.stake = num(point.total_stake_alpha);
    entry.emission = num(point.total_emission_alpha);
    entry.validators = num(point.validator_count);
  }
  for (const point of sources.performance ?? []) {
    const entry = row(point.snapshot_date);
    if (!entry) continue;
    entry.active = num(point.active_count);
    entry.incentive_gini = num(point.incentive_gini);
    entry.dividends_gini = num(point.dividends_gini);
    entry.top_incentive = num(point.incentive_top_10pct_share);
    entry.validators ??= num(point.validator_count);
  }
  for (const point of sources.yields ?? []) {
    const entry = row(point.snapshot_date);
    if (entry) entry.median_yield = num(point.median_yield);
  }
  for (const point of sources.pipeline ?? []) {
    const entry = row(point.day);
    if (!entry) continue;
    entry.alpha_price = num(point.alpha_price_tao);
    entry.tao_in_pool = num(point.tao_in_pool_tao);
    entry.emission_share = num(point.emission_share);
  }
  for (const point of sources.economics ?? []) {
    const entry = row(point.snapshot_date);
    if (entry) entry.permit_floor = num(point.permit_floor_alpha);
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** One metric as chart points, its days with no reading left out. */
export function seriesFor(rows: readonly DailyStat[], metric: StatMetric) {
  return rows.flatMap((row) => {
    const v = row[metric];
    return v == null ? [] : [{ t: Date.parse(`${row.day}T00:00:00Z`), v }];
  });
}

/**
 * A metric's newest reading and its day. Each source writes its daily row on
 * its own schedule, so the newest merged day can hold one source's reading and
 * not yet another's: a figure read from that day alone would show a dash for a
 * series that has a reading the day before.
 */
export function latestReading(
  rows: readonly DailyStat[],
  metric: StatMetric,
): { day: string; value: number } | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const value = rows[index]![metric];
    if (value != null) return { day: rows[index]!.day, value };
  }
  return null;
}

/** The first and last reading of a metric over the rows, and the change between. */
export function metricChange(rows: readonly DailyStat[], metric: StatMetric) {
  const points = seriesFor(rows, metric);
  if (points.length === 0) return null;
  const first = points[0]!.v;
  const last = points[points.length - 1]!.v;
  return { first, last, change: first !== 0 ? (last - first) / Math.abs(first) : null };
}

export interface HyperparameterChange {
  block_number: number | null;
  observed_at: string | null;
  field: string;
  from: unknown;
  to: unknown;
}

/** What the change finder reads of one timeline entry: any object of fields,
 * so a typed hyperparameter set and a test's partial one both pass. */
export interface HyperparameterSnapshot {
  block_number: number | null;
  observed_at: string | null;
  hyperparameters: object | null;
}

/**
 * Field-by-field changes between consecutive snapshots of the newest-first
 * timeline, newest first. The oldest snapshot has nothing before it to differ
 * from, so a timeline of one entry holds no change.
 */
export function hyperparameterChanges(
  entries: readonly HyperparameterSnapshot[],
): HyperparameterChange[] {
  const changes: HyperparameterChange[] = [];
  for (let i = 0; i + 1 < entries.length; i += 1) {
    const nextSet = entries[i]!.hyperparameters;
    const prevSet = entries[i + 1]!.hyperparameters;
    if (!nextSet || !prevSet) continue;
    const next = new Map<string, unknown>(Object.entries(nextSet));
    const prev = new Map<string, unknown>(Object.entries(prevSet));
    for (const field of [...next.keys()].sort()) {
      if (!prev.has(field)) continue;
      if (JSON.stringify(next.get(field)) === JSON.stringify(prev.get(field))) continue;
      changes.push({
        block_number: entries[i]!.block_number,
        observed_at: entries[i]!.observed_at,
        field,
        from: prev.get(field),
        to: next.get(field),
      });
    }
  }
  return changes;
}
