/** Concentration measures. */
import type { ConcentrationMetrics } from "../types";
import { coerceFiniteNumber, isRecord } from "./shared";

export function normalizeConcentrationMetrics(raw: unknown): ConcentrationMetrics | undefined {
  if (!isRecord(raw)) return undefined;
  return {
    holders: coerceFiniteNumber(raw.holders),
    total: coerceFiniteNumber(raw.total),
    gini: coerceFiniteNumber(raw.gini),
    hhi: coerceFiniteNumber(raw.hhi),
    hhi_normalized: coerceFiniteNumber(raw.hhi_normalized),
    nakamoto_coefficient: coerceFiniteNumber(raw.nakamoto_coefficient),
    top_1pct_share: coerceFiniteNumber(raw.top_1pct_share),
    top_5pct_share: coerceFiniteNumber(raw.top_5pct_share),
    top_10pct_share: coerceFiniteNumber(raw.top_10pct_share),
    top_20pct_share: coerceFiniteNumber(raw.top_20pct_share),
    entropy: coerceFiniteNumber(raw.entropy),
    entropy_normalized: coerceFiniteNumber(raw.entropy_normalized),
  };
}

// Nullable concentration lens: backend emits null on cold/empty stores; malformed
// all-null objects must not become a non-null card (ConcentrationMetrics contract).
export function normalizeConcentrationMetricsOrNull(raw: unknown): ConcentrationMetrics | null {
  if (raw == null) return null;
  if (!isRecord(raw)) return null;
  const holders = coerceFiniteNumber(raw.holders);
  const gini = coerceFiniteNumber(raw.gini);
  const hhi = coerceFiniteNumber(raw.hhi);
  const hhi_normalized = coerceFiniteNumber(raw.hhi_normalized);
  const nakamoto_coefficient = coerceFiniteNumber(raw.nakamoto_coefficient);
  if (
    holders === 0 ||
    (holders == null &&
      gini == null &&
      hhi == null &&
      hhi_normalized == null &&
      nakamoto_coefficient == null)
  ) {
    return null;
  }
  return normalizeConcentrationMetrics(raw) ?? null;
}
