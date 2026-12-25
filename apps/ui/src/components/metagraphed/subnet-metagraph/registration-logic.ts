import { formatDecimal, formatNumber, formatPct } from "@/lib/metagraphed/format";
import type {
  SubnetBurnHistory,
  SubnetDeregistrationEvent,
  SubnetSettings,
} from "@/lib/metagraphed/types";

/** Do not draw a line through a reused ID or an unknown registration. */
export function priceTrend(history: SubnetBurnHistory | undefined) {
  const points = history?.points ?? [];
  // Older responses contain real observations without identifying a source.
  // Show the newest price without connecting observations of unknown origin.
  if (!history?.series) return points.slice(0, 1);
  if (history.series === "timed") return points;
  const registration = points[0]?.registered_at_block;
  if (registration == null) return points.slice(0, 1);
  const end = points.findIndex((p) => p.registered_at_block !== registration);
  return end < 0 ? points : points.slice(0, end);
}

export {
  historyCursor as costCursor,
  throughUtcDay as costThrough,
} from "@/lib/metagraphed/history-cursor";

/** Subtensor's block time. A tenure in blocks reads as days at this rate. */
export const BLOCK_SECONDS = 12;

/** A tenure in blocks as days, one decimal under ten days. */
export function tenureDays(blocks: number | null | undefined): string {
  if (typeof blocks !== "number" || !Number.isFinite(blocks) || blocks <= 0) return "—";
  const days = (blocks * BLOCK_SECONDS) / 86_400;
  if (days < 1) return `${Math.max(1, Math.round(days * 24))} h`;
  return days < 10 ? `${formatDecimal(days, 1)} d` : `${Math.round(days)} d`;
}

/** The median measured tenure, in blocks; null with nothing measured. */
export function medianTenure(events: readonly SubnetDeregistrationEvent[]): number | null {
  const values = events
    .map((event) => event.tenure_blocks)
    .filter((v): v is number => typeof v === "number" && v > 0)
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

/** Evicted within a day of registering: a slot that did not survive immunity's end. */
export function shortTenureCount(events: readonly SubnetDeregistrationEvent[]): number {
  return events.filter(
    (event) =>
      typeof event.tenure_blocks === "number" && event.tenure_blocks * BLOCK_SECONDS < 86_400,
  ).length;
}

/**
 * The newest `observed_at` among a series' points, whatever order they arrive
 * in, or null when none parses. The burn route dates itself by its newest
 * point, so this is the time an envelope without `generated_at` was built at.
 */
export function newestObservedAt(
  points: readonly { observed_at: string }[] | undefined,
): string | null {
  let newest: { at: string; ms: number } | null = null;
  for (const point of points ?? []) {
    const ms = Date.parse(point.observed_at);
    if (Number.isFinite(ms) && (newest === null || ms > newest.ms))
      newest = { at: point.observed_at, ms };
  }
  return newest?.at ?? null;
}

/** One rule of the registrations page. */
export interface RuleRow {
  key: string;
  label: string;
  value: string;
  definition: string;
}

/** The registration and displacement rules held beside the hyperparameters. */
export function settingRules(settings: SubnetSettings | null): RuleRow[] {
  if (!settings) return [];
  const locked = settings.collateral_lock_share_ratio;
  return [
    {
      key: "owner_immune_uid_limit",
      label: "Protected owner UIDs",
      value: formatNumber(settings.owner_immune_uid_limit),
      definition: "At most this many of the owner's UIDs can never be displaced.",
    },
    {
      key: "min_non_immune_uids",
      label: "UIDs kept displaceable",
      value: formatNumber(settings.min_non_immune_uids),
      definition:
        "At least this many UIDs stay open to displacement, whatever immunity others hold.",
    },
    {
      key: "collateral_lock_share_ratio",
      label: "Cost locked as collateral",
      value: locked === null ? "—" : locked === 0 ? "none" : formatPct(locked),
      definition: "The share of the registration cost locked for the miner instead of burned.",
    },
  ];
}
