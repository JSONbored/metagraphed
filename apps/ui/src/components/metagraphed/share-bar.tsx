import type { CSSProperties } from "react";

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
  const width = shareBarWidth(value, largest);
  return (
    <span className="inline-grid w-full min-w-20 justify-items-end gap-1 tabular-nums">
      <span>{label}</span>
      <span aria-hidden="true" className="block h-1 w-full overflow-hidden rounded bg-border">
        <span
          className="block h-full w-[var(--mg-share-fill)] rounded bg-accent"
          style={{ "--mg-share-fill": `${width * 100}%` } as CSSProperties}
        />
      </span>
    </span>
  );
}
