/** Gamma state and spend rows. */
import type { GammaSpend, SubnetGammaState } from "../types";
import { coerceString, booleanValue, isRecord, nonNegativeInteger, unsignedText } from "./shared";

/** One gamma state as served, or null when it is not an object. A field that
 * does not read stays null -- "not captured" -- and is never coalesced to
 * zero or false. */
export function normalizeGammaState(raw: unknown): SubnetGammaState | null {
  if (!isRecord(raw)) return null;
  return {
    enabled: booleanValue(raw.enabled) ?? null,
    price: unsignedText(raw.price, 128),
    emission: unsignedText(raw.emission),
    pending_emission: unsignedText(raw.pending_emission),
    unconverted_emission: unsignedText(raw.unconverted_emission),
    whitelisted: booleanValue(raw.whitelisted) ?? null,
    captured_at: coerceString(raw.captured_at) ?? null,
  };
}

/** A spend total as served, or null for one missing a key part or amount. */
export function gammaSpend(raw: unknown): GammaSpend | null {
  if (!isRecord(raw)) return null;
  const netuid = nonNegativeInteger(raw.netuid);
  const service = coerceString(raw.service);
  const hotkey = coerceString(raw.hotkey);
  const amount = unsignedText(raw.amount);
  const sinceBlock = nonNegativeInteger(raw.since_block);
  if (netuid === null || netuid > 65_535 || !service || !hotkey || amount === null) return null;
  if (sinceBlock === null) return null;
  return { netuid, service, hotkey, amount, since_block: sinceBlock };
}
