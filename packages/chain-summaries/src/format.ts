// Minimal formatting helpers the chain-summaries templates need, duplicated
// (not imported) from apps/ui/src/lib/metagraphed/format.ts and blocks.ts
// (#8525). apps/ui's format.ts re-exports `classNames` from `@jsonbored/
// ui-kit`, whose barrel also exports dozens of React components -- importing
// it here would give a Cloudflare Worker consumer a transitive dependency on
// React. Duplicating just the two pure helpers this package actually needs
// follows the exact precedent packages/ui-kit/src/lib/format.ts already set,
// duplicating apps/ui's freshness helpers "for their 100+ other callers"
// rather than importing apps/ui.

/** "1.23M τ" / "4.5k τ" / "1.23 τ" / "0.1234 τ" -- same thresholds as
 * apps/ui's formatTao. */
export function formatTao(v?: number | null): string {
  return formatBalance(v, "τ");
}

/** JSON preserves large SCALE integers as decimal strings. Reject any number
 * whose low bits have already been lost, even when it looks integral. */
export function unsigned(raw: unknown, bits: 32 | 64 | 128 = 64): bigint | null {
  const value = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
  if (typeof value !== "string" && !(typeof value === "number" && Number.isSafeInteger(value)))
    return null;
  const digits = String(value);
  if (!/^(0|[1-9][0-9]{0,38})$/.test(digits)) return null;
  const n = BigInt(digits);
  const limit = 1n << BigInt(bits);
  return n < limit ? n : null;
}

function decimal(value: bigint, places: number): string {
  const padded = value.toString().padStart(places + 1, "0");
  const fraction = padded.slice(-places).replace(/0+$/, "");
  return padded.slice(0, -places) + (fraction ? "." + fraction : "");
}

export function exactBalance(raw: unknown): string | null {
  const amount = unsigned(raw);
  return amount === null ? null : decimal(amount, 9);
}

/** U64F64 stores x * 2^64. Multiplying by 5^64 gives an exact base-ten scale. */
export function fixed64(value: unknown): string | null {
  const bits = unsigned((value as { bits?: unknown } | null)?.bits, 128);
  return bits === null ? null : decimal(bits * 5n ** 64n, 64);
}

/** FixedU128 stores x * 10^18. */
export function fixed18(raw: unknown): string | null {
  const amount = unsigned(raw, 128);
  return amount === null ? null : decimal(amount, 18);
}

/** A swap fee is a u16 share of the amount swapped: 33 is about 0.05%. */
export function swapFeeShare(raw: unknown): string | null {
  const rate = unsigned(raw, 32);
  if (rate === null || rate > 65_535n) return null;
  return `${Number((Number(rate) / 655.35).toPrecision(3))}% (${rate} of 65,535)`;
}

export function formatBalance(v: number | null | undefined, unit: "τ" | "α"): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const magnitude = Math.abs(v);
  if (magnitude >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M ${unit}`;
  if (magnitude >= 1_000) return `${(v / 1_000).toFixed(1)}k ${unit}`;
  if (magnitude >= 1) return `${v.toFixed(2)} ${unit}`;
  if (magnitude > 0 && magnitude < 0.00005) return `${v < 0 ? "-" : ""}<0.0001 ${unit}`;
  return `${v.toFixed(4)} ${unit}`;
}

/**
 * Truncate a long hex hash / account id for display ("0x1234…cdef"). Returns
 * `undefined` for empty/nullish input so callers can render their own dash.
 * Short values (≤ keep*2 + ellipsis) are returned unchanged. Same behavior
 * as apps/ui's blocks.ts#shortHash.
 */
export function shortHash(value?: string | null, keep = 6): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (!v) return undefined;
  if (v.length <= keep * 2 + 1) return v;
  return `${v.slice(0, keep)}…${v.slice(-keep)}`;
}
