// The insider score -- a weighting of the measured insider signals
// (src/insider-signals.ts) into one number per subnet, shared by the REST
// handler, GraphQL and the MCP tool. Pure and exported for tests.
//
// WHERE THE METHOD IS. This file holds how a method is applied, never a
// method: which signals score, their weights and cut-offs, how much must be
// measured, where the bands split and how long a subnet counts as young come
// from the deployment (INSIDER_SCORE_METHOD_PARAMETERS). No answer states them
// either: a factor carries its measured value, and a withheld score says that
// too little was measured, not how much. Without the setting every score is
// withheld and says so.
//
// WHAT THE SCORE IS. Each scored signal becomes points in [0, 1] between its
// two cut-offs, and the score is the weight-averaged points times 100. It
// measures how much of a subnet's control, pay and exits the owner-linked set
// or one group holds, never anyone's intent.
//
// MISSING IS NOT ZERO. A signal whose input is unobserved is left out and
// the remaining weights rescale, and when too little of the weight is
// measured the score is withheld rather than guessed. The control signals of
// a subnet the method counts as young weigh less, since a new owner holding
// most of a new subnet's stake is how every subnet starts. Whatever
// the band, one group holding nearly all of the pay is stated in `notices`.
import { z } from "zod";
import {
  insiderSignals,
  loadSubnetInsiderSignals,
  subnetAgeDays,
  type InsiderSignal,
  type InsiderSignalsReads,
} from "./insider-signals.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";

type Row = Record<string, unknown>;

const FactorSchema = z
  .strictObject({
    weight: z.number().positive(),
    low: z.number(),
    high: z.number(),
  })
  .refine((factor) => factor.high > factor.low);

/** A scoring method as the deployment supplies it: its public name, the least
 * share of the weight that must be measured, the age in days a subnet is young
 * under and what its control weights are then multiplied by, the score each
 * band above the lowest starts at, and each scored signal by id. */
const InsiderScoreMethodSchema = z.strictObject({
  name: z.string().min(1),
  min_coverage: z.number().min(0).max(1),
  young_days: z.number().positive(),
  young_control_weight: z.number().positive().max(1),
  bands: z
    .strictObject({
      moderate: z.number().positive(),
      elevated: z.number(),
      high: z.number().max(100),
    })
    .refine(
      (from) => from.moderate < from.elevated && from.elevated < from.high,
    ),
  factors: z
    .record(z.string().regex(/^[A-Z][0-9]$/), FactorSchema)
    .refine((factors) => Object.keys(factors).length > 0),
});
export type InsiderScoreMethod = z.infer<typeof InsiderScoreMethodSchema>;
type Factor = z.infer<typeof FactorSchema>;

/** The last setting read and what it held, so a request does not parse it
 * again and a malformed one is reported once. */
let held: { text: string; method: InsiderScoreMethod | null } | null = null;
registerModuleStateReset("src/insider-score.ts", () => {
  held = null;
});

/** The deployment's method, or null when it supplies none that reads. The
 * report names the setting, never its content. */
export function insiderScoreMethod(env: {
  INSIDER_SCORE_METHOD_PARAMETERS?: string;
}): InsiderScoreMethod | null {
  const text = env.INSIDER_SCORE_METHOD_PARAMETERS;
  if (!text) return null;
  if (held?.text === text) return held.method;
  let method: InsiderScoreMethod | null = null;
  try {
    method = InsiderScoreMethodSchema.parse(JSON.parse(text));
  } catch {
    console.error(
      "INSIDER_SCORE_METHOD_PARAMETERS is malformed; insider scores are withheld.",
    );
  }
  held = { text, method };
  return method;
}

/** The band a score falls in: the highest one it reaches the start of. */
function insiderBand(
  score: number,
  from: InsiderScoreMethod["bands"],
): "low" | keyof InsiderScoreMethod["bands"] {
  if (score >= from.high) return "high";
  if (score >= from.elevated) return "elevated";
  return score >= from.moderate ? "moderate" : "low";
}

/** A value's points in [0, 1] between its cut-offs. */
export function insiderFactorPoints(value: number, factor: Factor): number {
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

const NO_METHOD = "This deployment holds no scoring method.";
const TOO_LITTLE = "Too few of the signals the score rests on are measured.";

/** The score over a set of signals under `method`, or a withheld one with its
 * reason. A stored day's signals carry no label or detail: its factors fall
 * back to the id and to null. */
export function scoreInsiderSignals(
  signals: readonly (Pick<InsiderSignal, "id" | "group" | "value"> & {
    label?: string;
    detail?: string | null;
  })[],
  ageDays: number | null,
  method: InsiderScoreMethod | null,
) {
  const young =
    method !== null && ageDays !== null && ageDays < method.young_days;
  const byId = new Map(signals.map((signal) => [signal.id, signal]));
  let total = 0;
  let measured = 0;
  let points = 0;
  const factors = Object.entries(method?.factors ?? {}).map(([id, factor]) => {
    const signal = byId.get(id);
    const value = signal?.value ?? null;
    const weight =
      young && signal?.group === "control"
        ? factor.weight * method!.young_control_weight
        : factor.weight;
    total += weight;
    if (value !== null) {
      measured += weight;
      points += weight * insiderFactorPoints(value, factor);
    }
    return {
      id,
      group: signal?.group ?? null,
      label: signal?.label ?? id,
      value,
      detail: signal?.detail ?? null,
    };
  });
  const withheld =
    method === null
      ? NO_METHOD
      : measured === 0 || measured / total < method.min_coverage
        ? TOO_LITTLE
        : null;
  const score =
    withheld === null ? Math.round((points / measured) * 1000) / 10 : null;
  return {
    score,
    band: score === null ? null : insiderBand(score, method!.bands),
    withheld_reason: withheld,
    young,
    notices: insiderNotices((id) => byId.get(id)?.value ?? null),
    factors,
  };
}

/** What the score does not say. Stated in every response. */
export const INSIDER_SCORE_CANNOT_SEE: readonly string[] = [
  "The score is a weighting of measured signals: how much each one counts is the method's judgement, not a measurement, and is not published. The measured values are listed so they can be read on their own.",
  "The score rests on the insider signals, whose owner-linked set is a floor: accounts linked off chain or two steps away count outside it.",
  "D4 and D6 measure one group of accounts with a shared first funder, whether or not anything links it to the owner. A shared funder is not proof of one party, and a published treasury or a single service miner shows the same concentration.",
  "A high score says how much of the subnet's control, pay and exits the owner-linked set or one group holds; it says nothing about intent.",
];

export function buildSubnetInsiderScore(
  reads: InsiderSignalsReads | null,
  netuid: unknown,
  method: InsiderScoreMethod | null,
): Row {
  const age = reads ? subnetAgeDays(reads.inputs) : null;
  const scored = reads
    ? scoreInsiderSignals(
        insiderSignals(reads.links, reads.inputs, reads.levers),
        age,
        method,
      )
    : null;
  return {
    schema_version: 1,
    netuid,
    method: method?.name ?? null,
    observed_block: reads?.inputs.block_number ?? null,
    captured_at:
      reads && reads.inputs.captured_ms > 0
        ? new Date(reads.inputs.captured_ms).toISOString()
        : null,
    subnet_age_days: age,
    young: scored?.young ?? null,
    score: scored?.score ?? null,
    band: scored?.band ?? null,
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
