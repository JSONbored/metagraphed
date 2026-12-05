import { formatDecimal } from "@/lib/metagraphed/format";
import type { SubnetDeregistrationEvent } from "@/lib/metagraphed/types";

/** Subtensor's block time. A tenure in blocks reads as days at this rate. */
export const BLOCK_SECONDS = 12;

/** A tenure in blocks as days, one decimal under ten days. */
export function tenureDays(blocks: number | null | undefined): string {
  if (typeof blocks !== "number" || !Number.isFinite(blocks) || blocks <= 0) return "—";
  const days = (blocks * BLOCK_SECONDS) / 86_400;
  if (days < 1) return `${Math.max(1, Math.round(days * 24))} h`;
  return days < 10 ? `${formatDecimal(days, 1)} d` : `${Math.round(days)} d`;
}

/** The median measured tenure, in blocks; null with nothing measured. */
export function medianTenure(events: readonly SubnetDeregistrationEvent[]): number | null {
  const values = events
    .map((event) => event.tenure_blocks)
    .filter((v): v is number => typeof v === "number" && v > 0)
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2;
}

/** Evicted within a day of registering: a slot that did not survive immunity's end. */
export function shortTenureCount(events: readonly SubnetDeregistrationEvent[]): number {
  return events.filter(
    (event) =>
      typeof event.tenure_blocks === "number" && event.tenure_blocks * BLOCK_SECONDS < 86_400,
  ).length;
}
