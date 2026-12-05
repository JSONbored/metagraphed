import type { MetagraphNeuron } from "@/lib/metagraphed/types";

/**
 * The views a reader picks from. A validator is a UID holding a validator
 * permit; a miner is every other UID. Immune and inactive cut across both.
 */
export const NEURON_ROLES = ["all", "validators", "miners", "immune", "inactive"] as const;
export type NeuronRole = (typeof NEURON_ROLES)[number];

export const ROLE_LABELS: Record<NeuronRole, string> = {
  all: "All UIDs",
  validators: "Validators (permit)",
  miners: "Miners (no permit)",
  immune: "In immunity",
  inactive: "Inactive",
};

const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function matchesRole(neuron: MetagraphNeuron, role: NeuronRole): boolean {
  switch (role) {
    case "validators":
      return neuron.validator_permit === true;
    case "miners":
      return neuron.validator_permit !== true;
    case "immune":
      return neuron.is_immunity_period === true;
    case "inactive":
      return neuron.active === false;
    default:
      return true;
  }
}

/**
 * A query matches a UID exactly (a bare number), or any part of the hotkey,
 * coldkey or axon. Case-insensitive, since an SS58 pasted from another tool
 * keeps its case but an axon host may not.
 */
export function matchesQuery(neuron: MetagraphNeuron, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (/^\d+$/.test(q)) return neuron.uid === Number(q);
  return [neuron.hotkey, neuron.coldkey, neuron.axon].some(
    (value) => typeof value === "string" && value.toLowerCase().includes(q),
  );
}

export function filterNeurons(
  neurons: readonly MetagraphNeuron[],
  { q, role }: { q: string; role: NeuronRole },
): MetagraphNeuron[] {
  return neurons.filter((neuron) => matchesRole(neuron, role) && matchesQuery(neuron, q));
}

export interface MetagraphSummary {
  uids: number;
  validators: number;
  miners: number;
  active: number;
  immune: number;
  /** Miners whose incentive is above zero: the UIDs the subnet pays to mine. */
  earningMiners: number;
  /** Distinct coldkeys holding a UID: how many owners the slots belong to. */
  coldkeys: number;
  /** Summed emission per tempo, in the subnet's alpha (TAO on root). */
  emissionPerTempo: number | null;
  /** The share of all miner incentive the top ten miners take, 0..1. */
  topTenIncentiveShare: number | null;
}

export function summarizeMetagraph(neurons: readonly MetagraphNeuron[]): MetagraphSummary {
  const miners = neurons.filter((n) => n.validator_permit !== true);
  const incentives = miners.map((n) => (finite(n.incentive) ? n.incentive : 0));
  const incentiveTotal = incentives.reduce((sum, v) => sum + v, 0);
  const topTen = [...incentives]
    .sort((a, b) => b - a)
    .slice(0, 10)
    .reduce((sum, v) => sum + v, 0);
  const emissions = neurons.map((n) => n.emission_tao).filter(finite);
  return {
    uids: neurons.length,
    validators: neurons.length - miners.length,
    miners: miners.length,
    active: neurons.filter((n) => n.active === true).length,
    immune: neurons.filter((n) => n.is_immunity_period === true).length,
    earningMiners: incentives.filter((v) => v > 0).length,
    coldkeys: new Set(
      neurons.map((n) => n.coldkey).filter((c): c is string => typeof c === "string" && c !== ""),
    ).size,
    emissionPerTempo: emissions.length > 0 ? emissions.reduce((sum, v) => sum + v, 0) : null,
    topTenIncentiveShare: incentiveTotal > 0 ? topTen / incentiveTotal : null,
  };
}

/** Coldkeys holding more than one UID, most UIDs first: who owns the slots. */
export function coldkeyConcentration(
  neurons: readonly MetagraphNeuron[],
  limit = 15,
): Array<{ coldkey: string; uids: number[] }> {
  const byColdkey = new Map<string, number[]>();
  for (const n of neurons) {
    if (typeof n.coldkey !== "string" || n.coldkey === "") continue;
    const list = byColdkey.get(n.coldkey) ?? [];
    list.push(n.uid);
    byColdkey.set(n.coldkey, list);
  }
  return [...byColdkey.entries()]
    .filter(([, uids]) => uids.length > 1)
    .map(([coldkey, uids]) => ({ coldkey, uids: uids.sort((a, b) => a - b) }))
    .sort((a, b) => b.uids.length - a.uids.length || a.coldkey.localeCompare(b.coldkey))
    .slice(0, limit);
}
