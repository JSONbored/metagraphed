/**
 * Accessible name for one mark in an interactive chart (#11606): the domain
 * label and, when the mark carries one, its total -- `"AUG 22 · 7.4T total"`.
 * Every `useEntityMark` call should pass a label; this is the default one.
 */
export function markAriaLabel(
  domain: string,
  total?: string | number | null,
): string {
  if (total === undefined || total === null || total === "") return domain;
  return `${domain} · ${total} total`;
}

/**
 * A two-track rail row's label: each value named by its column, since
 * neither is the row's total (an account's stake in is not its stake
 * moved). A one-track row keeps the mark's own label.
 */
export function railAriaLabel(
  domain: string,
  value: string,
  second?: { value: string; valueName?: string; name?: string },
): string {
  if (!second) return markAriaLabel(domain, value);
  const named = (figure: string, name?: string) =>
    name ? `${figure} ${name.toLowerCase()}` : figure;
  return `${domain} · ${named(value, second.valueName)} · ${named(second.value, second.name)}`;
}

/**
 * The one-sentence reading of a `LineWithWindow` (#11608) -- its group name
 * and what a screen reader hears before the table:
 * `"Tokens: 254T, +89% over JUN 28, 2026 → AUG 22, 2026"`.
 */
export function momentumAriaLabel(
  unit: string,
  endValue: string | null,
  deltaLabel: string,
  rangeLabel: string,
): string {
  const noun = unit.charAt(0).toUpperCase() + unit.slice(1);
  if (endValue === null) return `${noun}: no data in the window`;
  const range = rangeLabel ? ` over ${rangeLabel}` : "";
  return `${noun}: ${endValue}, ${deltaLabel}${range}`;
}
