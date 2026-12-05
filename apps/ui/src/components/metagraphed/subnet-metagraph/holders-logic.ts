import type { ConcentrationMetrics, SubnetConcentration } from "@/lib/metagraphed/types";

/** One row of the concentration table: a lens and its metrics. */
export interface ConcentrationLensRow {
  key: string;
  lens: string;
  measure: "stake" | "emission";
  metrics: ConcentrationMetrics;
}

const LENSES: ReadonlyArray<{
  key: keyof Pick<
    SubnetConcentration,
    "stake" | "entity_stake" | "validator_stake" | "emission" | "entity_emission"
  >;
  lens: string;
  measure: "stake" | "emission";
}> = [
  { key: "stake", lens: "Stake by UID", measure: "stake" },
  { key: "entity_stake", lens: "Stake by owner (coldkeys merged)", measure: "stake" },
  { key: "validator_stake", lens: "Stake among validators", measure: "stake" },
  { key: "emission", lens: "Emission by UID", measure: "emission" },
  { key: "entity_emission", lens: "Emission by owner (coldkeys merged)", measure: "emission" },
];

/** The lenses the answer carries, in a fixed reading order; absent lenses are left out. */
export function concentrationLenses(
  concentration: SubnetConcentration | null | undefined,
): ConcentrationLensRow[] {
  if (!concentration) return [];
  return LENSES.flatMap(({ key, lens, measure }) => {
    const metrics = concentration[key];
    return metrics && typeof metrics === "object" ? [{ key, lens, measure, metrics }] : [];
  });
}

/** Holders after the ranked page: the share the listed holders leave unnamed. */
export function unlistedShare(shares: ReadonlyArray<number | null>): number | null {
  const known = shares.filter((s): s is number => typeof s === "number" && Number.isFinite(s));
  if (known.length === 0) return null;
  return Math.max(0, 1 - known.reduce((sum, s) => sum + s, 0));
}
