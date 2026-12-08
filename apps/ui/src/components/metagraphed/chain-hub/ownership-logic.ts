/**
 * The derivations behind /chain's alpha-ownership and emission-yield evidence.
 */
import type { FactCells } from "@jsonbored/ui-kit";
import type { ChainHolders, ChainHolderSubnet, ChainYield } from "@/lib/metagraphed/types";
import { formatNumber, formatPct } from "@/lib/metagraphed/format";

/** An ISO stamp as minutes in UTC; a stamp that does not parse is dropped. */
export function utcMinute(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  return `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const countOf = (part: number | null, whole: number) =>
  part === null ? "—" : `${formatNumber(part)} of ${formatNumber(whole)}`;

/**
 * The network's ownership facts: how many subnets were measured, in how many
 * one account owns a majority or all of the alpha, and the median largest
 * holder's share. None when nothing was measured (a declined or cold answer),
 * so no zero is drawn for a reading that does not exist.
 */
export function holdersFacts(h: ChainHolders | null | undefined): FactCells | null {
  const measured = h?.subnets_measured ?? null;
  if (!h || measured === null || measured === 0) return null;
  return [
    { label: "Subnets measured", value: formatNumber(measured) },
    { label: "One holder owns a majority", value: countOf(h.subnets_with_majority_holder, measured) },
    { label: "One holder owns all", value: countOf(h.subnets_with_single_holder, measured) },
    { label: "Median largest holder", value: formatPct(h.median_top1_share, 1) },
  ];
}

/** The ranked subnets, the largest holder's share first and unmeasured last. */
export function holdersRows(h: ChainHolders | null | undefined): ChainHolderSubnet[] {
  return [...(h?.subnets ?? [])].sort(
    (a, b) => (b.top1_share ?? -1) - (a.top1_share ?? -1) || a.netuid - b.netuid,
  );
}

export function holdersNote(h: ChainHolders | null | undefined): string {
  const measured = h?.subnets_measured ?? null;
  if (!h || measured === null) return "No alpha-ownership reading yet · chain-direct";
  if (measured === 0) return "No subnet's holders are measured yet · chain-direct";
  const read = utcMinute(h.positions_captured_at);
  return [
    `The ${formatNumber(h.subnets.length)} of ${formatNumber(measured)} subnets whose largest holder owns the most`,
    "each share is of that subnet's own alpha, which is never summed across subnets",
    ...(read ? [`positions read ${read}`] : []),
    "chain-direct",
  ].join(" · ");
}

const SIGNIFICANT = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });

/**
 * A yield as a percent to three significant digits, so a ratio of 0.000116
 * reads 0.0116% rather than rounding to 0.0%.
 */
export function yieldPct(ratio: number | null | undefined): string {
  if (ratio == null || !Number.isFinite(ratio)) return "—";
  return `${SIGNIFICANT.format(ratio * 100)}%`;
}

/**
 * The per-neuron yield distribution: who was measured, then its quantiles.
 *
 * Deliberately not the response's network, validator or miner yield: each
 * sums alpha across subnets, and every subnet's alpha is a different token,
 * so the sum has no unit (the rule /chain/holders states for total_alpha). A
 * neuron's own yield divides its emission by its stake in the same subnet's
 * alpha, so each ratio is unit-free and its quantiles compare. Not the mean
 * either: a neuron with dust stake has an unbounded ratio, which a mean
 * carries and a quantile does not (metagraphed#13736).
 */
export function yieldFacts(y: ChainYield | null | undefined): FactCells[] {
  const d = y?.distribution;
  if (!y || !d || d.count === 0) return [];
  return [
    [
      { label: "Neurons with a yield", value: formatNumber(d.count) },
      { label: "Subnets", value: formatNumber(y.subnet_count) },
      { label: "Validators", value: formatNumber(y.validator_count) },
      { label: "Miners", value: formatNumber(y.miner_count) },
    ],
    [
      { label: "10th percentile", value: yieldPct(d.p10) },
      { label: "25th percentile", value: yieldPct(d.p25) },
      { label: "Median", value: yieldPct(d.median) },
      { label: "75th percentile", value: yieldPct(d.p75) },
      { label: "90th percentile", value: yieldPct(d.p90) },
    ],
  ];
}

export function yieldNote(y: ChainYield | null | undefined): string {
  if (!y?.distribution || y.distribution.count === 0)
    return "No neuron with both stake and emission in the snapshot · chain-direct";
  const read = utcMinute(y.captured_at);
  return [
    "Each neuron's emission over its own stake, both in its subnet's alpha",
    "quantiles, since a neuron with dust stake has an unbounded ratio",
    ...(read ? [`snapshot ${read}`] : []),
    "chain-direct",
  ].join(" · ");
}
