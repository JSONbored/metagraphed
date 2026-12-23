import { formatDecimal } from "./format";

/**
 * What to say of a period that starts well before the one asked for, as it does
 * on a subnet whose epochs are a day apart. Empty for the few hours that every
 * start can be early, and for an answer that does not say.
 */
export function earlyStart(hours: number | null | undefined, days: number): string {
  if (hours == null || hours < 8) return "";
  const asked = days === 1 ? "day" : `${days} days`;
  return ` It starts ${formatDecimal(hours, 1)} hours before the ${asked} asked for, at the nearest epoch.`;
}
