import type { CSSProperties } from "react";
import { useHydrated } from "@/hooks/use-hydrated";

/**
 * An exact value with a bar beside it (#12013): the BlockMachine table
 * grammar of a number a reader can quote plus a mark they can compare down
 * a column. The bar is relative to the column's largest value, carries no
 * information the number does not, and is hidden from assistive technology.
 */
export function shareBarWidth(value: number | null | undefined, largest: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(largest) || largest <= 0) return 0;
  return Math.min(1, value / largest);
}

export function ShareBar({
  value,
  largest,
  label,
}: {
  value: number | null | undefined;
  largest: number;
  /** The exact value as text; always shown. */
  label: string;
}) {
  // The server sends the number alone: the bar repeats it, so a long table's
  // HTML does not grow by a mark per row. After hydration the bar is the
  // span's own background (`.mg-share` in styles.css), one element per cell.
  const hydrated = useHydrated();
  if (!hydrated) return label;
  const width = Math.round(shareBarWidth(value, largest) * 1000) / 10;
  return (
    <span className="mg-share" style={{ "--mg-share": `${width}%` } as CSSProperties}>
      {label}
    </span>
  );
}
