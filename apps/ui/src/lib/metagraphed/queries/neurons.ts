/** Metagraph neuron rows. */
import type { MetagraphNeuron } from "../types";
import { coerceFiniteNumber, coerceString, booleanValue, isRecord } from "./shared";

// A subnet has up to 256 neurons; cap a touch above to stay schema-stable if a
// future chain raises the max-UID ceiling.
const MAX_NEURON_ROWS = 512;

// ---- Subnet economic depth (metagraph / validators / concentration) --------
// Live metagraph-snapshot tier. Inactive UIDs carry null rank/axon/emission, so
// every per-neuron field is guarded null-safe and falls through to undefined.

/** Normalize one neuron row; null/missing optional fields collapse to undefined. */
function normalizeMetagraphNeuron(raw: unknown): MetagraphNeuron | undefined {
  if (!isRecord(raw)) return undefined;
  const uid = coerceFiniteNumber(raw.uid);
  if (uid == null) return undefined;
  return {
    ...(raw as object),
    uid,
    hotkey: coerceString(raw.hotkey),
    coldkey: coerceString(raw.coldkey),
    active: booleanValue(raw.active),
    validator_permit: booleanValue(raw.validator_permit),
    rank: coerceFiniteNumber(raw.rank) ?? null,
    trust: coerceFiniteNumber(raw.trust),
    validator_trust: coerceFiniteNumber(raw.validator_trust),
    consensus: coerceFiniteNumber(raw.consensus),
    incentive: coerceFiniteNumber(raw.incentive),
    dividends: coerceFiniteNumber(raw.dividends),
    emission_tao: coerceFiniteNumber(raw.emission_tao),
    stake_tao: coerceFiniteNumber(raw.stake_tao),
    registered_at_block: coerceFiniteNumber(raw.registered_at_block),
    is_immunity_period: booleanValue(raw.is_immunity_period),
    axon: coerceString(raw.axon) ?? null,
    take: coerceFiniteNumber(raw.take) ?? null,
    // Only /validators rows carry this (#5166); booleanValue already maps an
    // absent/non-boolean cell to undefined, so metagraph/neuron-detail rows
    // (which never send it) keep the field genuinely absent, not a false.
    featured: booleanValue(raw.featured),
  };
}

export function normalizeNeuronRows(raw: unknown): MetagraphNeuron[] {
  return Array.isArray(raw)
    ? raw.slice(0, MAX_NEURON_ROWS).flatMap((n) => {
        const normalized = normalizeMetagraphNeuron(n);
        return normalized ? [normalized] : [];
      })
    : [];
}
