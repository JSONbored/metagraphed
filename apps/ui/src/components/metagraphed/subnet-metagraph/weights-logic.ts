import { formatDecimal } from "@/lib/metagraphed/format";
import type { SubnetWeightSetter } from "@/lib/metagraphed/types";
import type { WeightWindow } from "./weight-windows";

const WINDOW_DAYS: Record<WeightWindow, number> = { "7d": 7, "30d": 30 };

/**
 * A gap the route measured, in seconds, as the largest whole unit that keeps
 * it readable. It is the gap at the window's observed_at, never one computed
 * against the reader's clock, so the server and the browser render the same.
 */
export function formatGap(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 90) return `${Math.round(seconds)}s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m`;
  if (seconds < 36 * 3600) return `${formatDecimal(seconds / 3600, 1)}h`;
  return `${formatDecimal(seconds / 86_400, 1)}d`;
}

export interface SetterSummary {
  setters: number;
  sets: number;
  /** WeightsSet calls per setter per day over the window. */
  setsPerSetterDay: number | null;
  overdue: number;
  /** The median setter's gap since its last set, in tempos. */
  medianTemposSince: number | null;
  /** The busiest setter's share of every set in the window. */
  topShare: number | null;
}

export function summarizeSetters(
  setters: readonly SubnetWeightSetter[],
  window: WeightWindow,
): SetterSummary {
  const sets = setters.reduce((sum, setter) => sum + setter.weight_sets, 0);
  const gaps = setters
    .map((setter) => setter.tempos_since_last_set)
    .filter((gap): gap is number => typeof gap === "number")
    .sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  const median =
    gaps.length === 0 ? null : gaps.length % 2 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2;
  const shares = setters
    .map((setter) => setter.share)
    .filter((share): share is number => typeof share === "number");
  return {
    setters: setters.length,
    sets,
    setsPerSetterDay: setters.length > 0 ? sets / setters.length / WINDOW_DAYS[window] : null,
    overdue: setters.filter((setter) => setter.overdue === true).length,
    medianTemposSince: median,
    topShare: shares.length > 0 ? Math.max(...shares) : null,
  };
}

/** Setters whose gap is known, the longest first: who is falling behind. */
export function settersByGap(setters: readonly SubnetWeightSetter[]): SubnetWeightSetter[] {
  return setters
    .filter((setter) => typeof setter.tempos_since_last_set === "number")
    .sort((a, b) => (b.tempos_since_last_set ?? 0) - (a.tempos_since_last_set ?? 0));
}
