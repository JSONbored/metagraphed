/** The decoded event row that account and registration feeds share. */
import type { AccountEvent } from "../types";
import { coerceFiniteNumber, isRecord } from "./shared";

export const MAX_ACCOUNT_EVENTS = 100;

function accountEventString(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() ? value : undefined;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

export function normalizeAccountEvent(raw: unknown): AccountEvent | null {
  if (!isRecord(raw)) return null;

  const blockNumber = coerceFiniteNumber(raw.block_number);
  const eventIndex = coerceFiniteNumber(raw.event_index);
  const eventKind = accountEventString(raw.event_kind);

  if (blockNumber == null || eventIndex == null || !eventKind) return null;

  return {
    ...raw,
    block_number: blockNumber,
    event_index: eventIndex,
    event_kind: eventKind,
    hotkey: accountEventString(raw.hotkey) ?? null,
    coldkey: accountEventString(raw.coldkey) ?? null,
    netuid: coerceFiniteNumber(raw.netuid) ?? null,
    uid: coerceFiniteNumber(raw.uid) ?? null,
    amount_tao: coerceFiniteNumber(raw.amount_tao) ?? null,
    alpha_amount: coerceFiniteNumber(raw.alpha_amount) ?? null,
    extrinsic_index: coerceFiniteNumber(raw.extrinsic_index) ?? null,
    observed_at: accountEventString(raw.observed_at),
    // #8369: coerced explicitly rather than riding the `...raw` spread, so a
    // numeric string from the wire can't reach the formatter as a string.
    price_at_tx: coerceFiniteNumber(raw.price_at_tx) ?? null,
    price_basis:
      raw.price_basis === "trade_exact" || raw.price_basis === "root_no_pool"
        ? raw.price_basis
        : null,
  };
}

export function normalizeAccountEvents(raw: unknown, limit = MAX_ACCOUNT_EVENTS): AccountEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .flatMap((event) => {
      const normalized = normalizeAccountEvent(event);
      return normalized ? [normalized] : [];
    })
    .slice(0, limit);
}
