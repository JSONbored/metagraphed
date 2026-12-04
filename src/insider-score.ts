// The insider score -- a subjective, published weighting of the measured
// insider signals (src/insider-signals.ts) into one number per subnet, shared
// by the REST handler and the MCP tool. Pure and exported for tests.
//
// WHAT THE SCORE IS. Method `insider-v1`: each scored signal becomes points
// in [0, 1] by linear interpolation between its two anchors (0 at or below
// the low anchor, 1 at or above the high one), and the score is the
// weight-averaged points times 100. The weights and anchors are a judgement,
// stated here and in every response so a reader can recompute or reweight
// it; the score measures how much of a subnet's control, pay and exits the
// owner-linked set holds, never anyone's intent.
//
// MISSING IS NOT ZERO. A signal whose input is unobserved is left out and
// the remaining weights rescale, and below INSIDER_SCORE_MIN_COVERAGE of the
// weight the score is withheld rather than guessed. Display-only signals
// (E3, E4) never score. On a subnet younger than INSIDER_YOUNG_DAYS the
// control signals weigh half, since a new owner holding most of a new
// subnet's stake is how every subnet starts.
import {
  insiderSignals,
  loadSubnetInsiderSignals,
  subnetAgeDays,
  type InsiderSignal,
  type InsiderSignalsReads,
} from "./insider-signals.ts";

type Row = Record<string, unknown>;

export const INSIDER_SCORE_METHOD = "insider-v1";

/** One scored signal: its weight out of 100 and its two anchors. */
interface Factor {
  weight: number;
  low: number;
  high: number;
}

/** The method's weights (summing to 100) and anchors, by signal id. */
export const INSIDER_SCORE_FACTORS: Readonly<Record<string, Factor>> = {
  // Control, 30.
  C1: { weight: 12, low: 0.2, high: 0.8 },
  C2: { weight: 10, low: 0.2, high: 0.8 },
  C3: { weight: 8, low: 0.2, high: 0.8 },
  // Self-dealing, 30.
  D1: { weight: 12, low: 0.1, high: 0.6 },
  D2: { weight: 8, low: 0.1, high: 0.5 },
  D3: { weight: 7, low: 1.5, high: 5 },
  D4: { weight: 3, low: 0.25, high: 0.75 },
  // Exit, 25.
  E1: { weight: 18, low: 0.1, high: 0.5 },
  E2: { weight: 7, low: 0, high: 2 },
  // Levers, 10.
  G1: { weight: 5, low: 0, high: 3 },
  G2: { weight: 3, low: 0.18, high: 0.45 },
  G3: { weight: 2, low: 0.05, high: 0.4 },
  // Ownership, 5.
  O1: { weight: 5, low: 0, high: 2 },
};

/** The least share of the weight that must be measured for a score. */
export const INSIDER_SCORE_MIN_COVERAGE = 0.7;
/** A subnet younger than this many days weighs its control signals half. */
export const INSIDER_YOUNG_DAYS = 60;

const BANDS = [
  { band: "low", below: 25 },
  { band: "moderate", below: 50 },
  { band: "elevated", below: 75 },
  { band: "high", below: Infinity },
] as const;

/** A value's points in [0, 1] between its anchors. */
export function insiderFactorPoints(value: number, factor: Factor): number {
  if (factor.high <= factor.low) return value >= factor.high ? 1 : 0;
  return Math.min(
    1,
    Math.max(0, (value - factor.low) / (factor.high - factor.low)),
  );
}

/** The score over a set of signals, or a withheld one with its reason. A
 * stored day's signals carry no label, and its factors fall back to the id. */
export function scoreInsiderSignals(
  signals: readonly (Pick<InsiderSignal, "id" | "group" | "value"> & {
    label?: string;
  })[],
  ageDays: number | null,
) {
  const young = ageDays !== null && ageDays < INSIDER_YOUNG_DAYS;
  const byId = new Map(signals.map((signal) => [signal.id, signal]));
  const factors = Object.entries(INSIDER_SCORE_FACTORS).map(([id, factor]) => {
    const signal = byId.get(id);
    const weight =
      young && signal?.group === "control" ? factor.weight / 2 : factor.weight;
    const value = signal?.value ?? null;
    return {
      id,
      group: signal?.group ?? null,
      label: signal?.label ?? id,
      value,
      weight,
      low: factor.low,
      high: factor.high,
      points: value === null ? null : insiderFactorPoints(value, factor),
    };
  });
  const total = factors.reduce((sum, f) => sum + f.weight, 0);
  const measured = factors.filter((f) => f.points !== null);
  const weighed = measured.reduce((sum, f) => sum + f.weight, 0);
  const coverage = total > 0 ? weighed / total : 0;
  const withheld =
    coverage < INSIDER_SCORE_MIN_COVERAGE
      ? `Only ${Math.round(coverage * 100)}% of the method's weight is measured; a score needs ${Math.round(INSIDER_SCORE_MIN_COVERAGE * 100)}%.`
      : null;
  const score =
    withheld === null
      ? Math.round(
          (measured.reduce((sum, f) => sum + f.weight * f.points!, 0) /
            weighed) *
            1000,
        ) / 10
      : null;
  return {
    score,
    band:
      score === null ? null : BANDS.find((entry) => score < entry.below)!.band,
    coverage,
    withheld_reason: withheld,
    young,
    factors,
  };
}

/** What the score does not say. Stated in every response. */
export const INSIDER_SCORE_CANNOT_SEE: readonly string[] = [
  "The weights and anchors are the method's judgement, not a measurement; every factor's value, weight and anchors are listed so the score can be recomputed or reweighted.",
  "The score rests on the insider signals, whose owner-linked set is a floor: accounts linked off chain or two steps away count outside it.",
  "A high score says how much of the subnet's control, pay and exits the owner-linked set holds; it says nothing about intent.",
];

export function buildSubnetInsiderScore(
  reads: InsiderSignalsReads | null,
  netuid: unknown,
): Row {
  const age = reads ? subnetAgeDays(reads.inputs) : null;
  const scored = reads
    ? scoreInsiderSignals(
        insiderSignals(reads.links, reads.inputs, reads.levers),
        age,
      )
    : null;
  return {
    schema_version: 1,
    netuid,
    method: INSIDER_SCORE_METHOD,
    observed_block: reads?.inputs.block_number ?? null,
    captured_at:
      reads && reads.inputs.captured_ms > 0
        ? new Date(reads.inputs.captured_ms).toISOString()
        : null,
    subnet_age_days: age,
    young: scored?.young ?? null,
    score: scored?.score ?? null,
    band: scored?.band ?? null,
    coverage: scored?.coverage ?? null,
    withheld_reason: reads
      ? (scored?.withheld_reason ?? null)
      : "The insider signals are not observed yet.",
    factors: scored?.factors ?? [],
    cannot_see: [...INSIDER_SCORE_CANNOT_SEE],
  };
}

/** The insider signals' reads, which the score is computed from. */
export const loadSubnetInsiderScore = loadSubnetInsiderSignals;
