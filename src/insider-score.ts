// The insider score -- a subjective, published weighting of the measured
// insider signals (src/insider-signals.ts) into one number per subnet, shared
// by the REST handler and the MCP tool. Pure and exported for tests.
//
// WHAT THE SCORE IS. Method `insider-v2`: each scored signal becomes points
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
// (D5, E3, E5) never score. On a subnet younger than INSIDER_YOUNG_DAYS the
// control signals weigh half, since a new owner holding most of a new
// subnet's stake is how every subnet starts.
//
// WHAT V2 CHANGED. v1 read only accounts linked to the owner on chain, so a
// subnet whose whole miner pay went to one group with no such link rated as
// low as one paying many miners. v2 weighs that concentration (D4) more, adds
// a group that registered right after the owner eased entry (D6), and counts
// the owner's calls through a proxy (G4 for G1). And whatever the band, one
// group holding nearly all of the pay is stated in `notices`.
import {
  insiderSignals,
  loadSubnetInsiderSignals,
  subnetAgeDays,
  type InsiderSignal,
  type InsiderSignalsReads,
} from "./insider-signals.ts";

import { INSIDER_SCORE_METHOD } from "../schemas-src/routes/subnet-insider-score.ts";

type Row = Record<string, unknown>;

export { INSIDER_SCORE_METHOD };

/** One scored signal: its weight out of 100 and its two anchors. */
interface Factor {
  weight: number;
  low: number;
  high: number;
}

/** The method's weights (summing to 100) and anchors, by signal id. */
export const INSIDER_SCORE_FACTORS: Readonly<Record<string, Factor>> = {
  // Control, 27.
  C1: { weight: 11, low: 0.2, high: 0.8 },
  C2: { weight: 9, low: 0.2, high: 0.8 },
  C3: { weight: 7, low: 0.2, high: 0.8 },
  // Self-dealing, 40.
  D1: { weight: 11, low: 0.1, high: 0.6 },
  D2: { weight: 6, low: 0.1, high: 0.5 },
  D3: { weight: 5, low: 1.5, high: 5 },
  D4: { weight: 8, low: 0.25, high: 0.75 },
  D6: { weight: 10, low: 0.25, high: 0.75 },
  // Exit, 21.
  E1: { weight: 15, low: 0.1, high: 0.5 },
  E2: { weight: 6, low: 0, high: 2 },
  // Levers, 8.
  G2: { weight: 2, low: 0.18, high: 0.45 },
  G3: { weight: 2, low: 0.05, high: 0.4 },
  G4: { weight: 4, low: 0, high: 3 },
  // Ownership, 4.
  O1: { weight: 4, low: 0, high: 2 },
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

/** The share of miner pay in one group that is stated beside the band: nearly
 * all of it. Half is common, and the factors already show it. */
export const INSIDER_NOTICE_SHARE = 0.9;

/** What a reader must see beside the band: the pay of one group of miners,
 * which a score over many factors can average away. Measured shares only. */
function insiderNotices(value: (id: string) => number | null): string[] {
  const percent = (share: number) => `${Math.round(share * 1000) / 10}%`;
  const group = value("D4");
  const entry = value("D6");
  return [
    ...(group !== null && group >= INSIDER_NOTICE_SHARE
      ? [
          `One miner account, or accounts sharing one first funder, hold ${percent(group)} of the miner incentive (D4).`,
        ]
      : []),
    ...(entry !== null && entry >= INSIDER_NOTICE_SHARE
      ? [
          `Accounts with one first funder that registered within a day after the owner eased entry hold ${percent(entry)} of the miner incentive read since (D6).`,
        ]
      : []),
  ];
}

/** The score over a set of signals, or a withheld one with its reason. A
 * stored day's signals carry no label or detail: its factors fall back to the
 * id and to null. */
export function scoreInsiderSignals(
  signals: readonly (Pick<InsiderSignal, "id" | "group" | "value"> & {
    label?: string;
    detail?: string | null;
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
      detail: signal?.detail ?? null,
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
    notices: insiderNotices((id) => byId.get(id)?.value ?? null),
    factors,
  };
}

/** What the score does not say. Stated in every response. */
export const INSIDER_SCORE_CANNOT_SEE: readonly string[] = [
  "The weights and anchors are the method's judgement, not a measurement; every factor's value, weight and anchors are listed so the score can be recomputed or reweighted.",
  "The score rests on the insider signals, whose owner-linked set is a floor: accounts linked off chain or two steps away count outside it.",
  "D4 and D6 measure one group of accounts with a shared first funder, whether or not anything links it to the owner. A shared funder is not proof of one party, and a published treasury or a single service miner shows the same concentration.",
  "A high score says how much of the subnet's control, pay and exits the owner-linked set or one group holds; it says nothing about intent.",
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
    notices: scored?.notices ?? [],
    factors: scored?.factors ?? [],
    cannot_see: [...INSIDER_SCORE_CANNOT_SEE],
  };
}

/** The insider signals' reads, which the score is computed from. */
export const loadSubnetInsiderScore = loadSubnetInsiderSignals;
