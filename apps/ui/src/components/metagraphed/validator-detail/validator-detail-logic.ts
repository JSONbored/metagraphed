/**
 * The derivations behind /validators/$hotkey (#11617).
 */
import { truncateSs58 } from "@/lib/metagraphed/resolve-address";
import type {
  ValidatorBasketLive,
  ValidatorBasketReturns,
  ValidatorBasketTargets,
  ValidatorDetailSubnet,
  ValidatorNominatorEntry,
} from "@/lib/metagraphed/types";
import {
  formatAmount,
  formatAtomicAmount,
  formatDecimal,
  formatNumber,
  formatPct,
} from "@/lib/metagraphed/format";
import { atomicToWhole } from "@/lib/metagraphed/units";

export const shortKey = (key: string): string => truncateSs58(key);

export const fmtStake = (value: number | null | undefined): string => formatAmount(value, "τ");

export const fmtAlpha = (value: number | null | undefined): string => formatAmount(value, "α");

export const fmtScore = (value: number | null | undefined): string => formatDecimal(value, 3);

/** Keep memberships identifiable without comparing weight across subnets. */
export function membershipsBySubnet(
  subnets: readonly ValidatorDetailSubnet[],
): ValidatorDetailSubnet[] {
  return [...subnets].sort((a, b) => a.netuid - b.netuid || a.uid - b.uid);
}

export interface NominatorRow {
  key: string;
  label: string;
  value: number;
  href: string;
  detail: { key: string; label: string; value: string }[];
}
/**
 * Nominators ranked by observed gross movement during the window.
 *
 * `net_staked_tao` is the window's NET movement, which is a different
 * question and goes negative for anyone unwinding. Ranking "who delegates
 * here" by it would put the largest departing delegator last.
 */
export function nominatorRail(
  nominators: readonly ValidatorNominatorEntry[],
  limit = 20,
): NominatorRow[] {
  return nominators
    .map((nominator) => ({
      key: nominator.coldkey,
      label: shortKey(nominator.coldkey),
      value: nominator.gross_staked_tao,
      href: `/accounts/${nominator.coldkey}`,
      detail: [
        { key: "staked", label: "Staked in", value: fmtStake(nominator.staked_tao) },
        { key: "unstaked", label: "Unstaked out", value: fmtStake(nominator.unstaked_tao) },
        { key: "net", label: "Net", value: fmtStake(nominator.net_staked_tao) },
        { key: "events", label: "Events", value: String(nominator.event_count ?? 0) },
      ],
    }))
    .filter((row) => row.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, limit);
}

interface BasketFact {
  label: string;
  value: string;
}

/** The runtime can return an all-zero summary even when the hotkey has no fund. */
export function basketHasLiveEvidence(live: ValidatorBasketLive | undefined): boolean {
  if (!live || live.block_number === null) return false;
  return (
    live.holdings.length > 0 ||
    live.stake_price !== null ||
    [live.shares, live.spot_nav_tao, live.nav_tao].some(
      (mark) => mark !== null && BigInt(mark) > 0n,
    )
  );
}

/** A completed capture establishes absence. Prior samples from the same capture
 * distinguish a retired fund from an absence with no observed fund history. */
export function basketAbsenceNote(
  capture: ValidatorBasketTargets | undefined,
  history: ValidatorBasketReturns | undefined,
  liveFundBlock: number | null = null,
): string | null {
  if (capture?.stale !== false || capture.fund_present !== false) return null;
  const captureBlock = capture.capture_block;
  if (captureBlock === null) return null;
  const block = BigInt(captureBlock);
  if (liveFundBlock !== null && BigInt(liveFundBlock) >= block) return null;
  const label = formatNumber(Number(block));
  if (
    history?.capture_block === captureBlock &&
    history.first_sample_block !== null &&
    BigInt(history.first_sample_block) < block
  ) {
    return `Retired basket. Previously observed and absent at finalized block ${label}.`;
  }
  return `No current basket was recorded at finalized block ${label}.`;
}

/** Live basket metrics from the finalized runtime read. */
export function validatorBasketFacts(
  live: ValidatorBasketLive | null | undefined,
): readonly [BasketFact, BasketFact, BasketFact, BasketFact, BasketFact] | null {
  if (!live || live.block_number === null) return null;
  const trading =
    live.trading_enabled === null
      ? "—"
      : live.trading_frozen
        ? "Frozen"
        : live.trading_enabled
          ? "Enabled"
          : "Disabled";
  return [
    { label: "Spot NAV", value: formatAtomicAmount(live.spot_nav_tao, "τ") },
    { label: "Realizable NAV", value: formatAtomicAmount(live.nav_tao, "τ") },
    { label: "Trading", value: trading },
    {
      label: "Tradable now",
      value: `${formatAtomicAmount(live.tao_available, "τ")} of ${formatAtomicAmount(live.budget_tao, "τ")}`,
    },
    {
      label: "Stake price",
      value:
        live.stake_price === null
          ? "—"
          : `${formatDecimal(Number(live.stake_price), 4)}${live.provisional ? " (provisional)" : ""}`,
    },
  ];
}

const BASKET_TARGET_WEIGHT_TOTAL = 65_535;

/** Each holding of the live basket beside the hourly capture's target weight
 * for its subnet (out of 65,535), ordered by value. */
export function validatorBasketRows(
  live: ValidatorBasketLive | null | undefined,
  targets: ValidatorBasketTargets | null | undefined,
): {
  netuid: number;
  alpha: string;
  spot_tao: string;
  realizable_tao: string;
  target: number | null;
}[] {
  const weight = new Map((targets?.targets ?? []).map((t) => [t.netuid, t.weight]));
  return (live?.holdings ?? [])
    .map((holding) => ({
      ...holding,
      target: weight.has(holding.netuid)
        ? weight.get(holding.netuid)! / BASKET_TARGET_WEIGHT_TOTAL
        : null,
    }))
    .sort((a, b) => (atomicToWhole(b.spot_tao) ?? 0) - (atomicToWhole(a.spot_tao) ?? 0));
}

/** Captured targets that do not already appear beside a live holding. */
export function validatorBasketAdditionalTargets(
  holdings: readonly { netuid: number }[],
  capture: ValidatorBasketTargets | undefined,
): { netuid: number; target: number }[] {
  const heldNetuids = new Set(holdings.map((row) => row.netuid));
  return (capture?.targets ?? [])
    .filter(({ netuid }) => !heldNetuids.has(netuid))
    .map(({ netuid, weight }) => ({ netuid, target: weight / BASKET_TARGET_WEIGHT_TOTAL }));
}

/** Whether any holding has a target weight to show (#12022). The runtime has
 * exposed no basket targets since it began serving baskets, so a column of
 * dashes would read as "every target is unknown" rather than "there are no
 * targets"; the column appears only once a capture carries one. */
export function basketHasTargets(rows: readonly { target: number | null }[]): boolean {
  return rows.some((row) => row.target !== null);
}

/** Describe the target capture independently of the live holdings. */
export function basketHoldingsCaption(targets: ValidatorBasketTargets | undefined): string {
  const holdings = "Basket holdings, live from the runtime.";
  if (targets?.targets.length) {
    return `${holdings} Reported target weights direct future rewards only.`;
  }
  if (targets?.accepted_at && targets.stale === false && targets.targets_count === 0) {
    return `${holdings} The latest capture reported zero target weights.`;
  }
  return `${holdings} Target allocation details are unavailable.`;
}

/** Why a return window is not served, in the reader's words. */
const BASKET_RETURN_UNSERVED: Record<string, string> = {
  insufficient_history: "Not enough history",
  fund_life_changed: "Fund restarted",
  unstamped_fund_life: "Baseline not stamped",
  no_samples: "No samples",
};

/** The basket's 1d/7d/30d windows as rows: each return as a percentage where
 * the window is served, otherwise the reason it is not -- never a zero. The
 * staker's return is root_staker_return (the shares one staked TAO earned,
 * at realizable NAV), not the runtime's TWR, which deferred conversions
 * never compound. */
export function validatorBasketReturnRows(returns: ValidatorBasketReturns | null | undefined): {
  window: string;
  staker: string;
  apy: string;
  holder: string;
  staker_value: number | null;
  apy_value: number | null;
  holder_value: number | null;
  baseline: string;
}[] {
  return (returns?.windows ?? []).map((row) => {
    const served = row.status === "served";
    const reason = BASKET_RETURN_UNSERVED[row.status] ?? "Unavailable";
    const value = (text: string | null) => (served && text !== null ? Number(text) : null);
    const cell = (text: string | null) =>
      served ? `${formatPct(value(text), 2)}${row.provisional ? " (provisional)" : ""}` : reason;
    return {
      window: row.window,
      staker: cell(row.root_staker_return),
      apy: cell(row.root_staker_apy),
      holder: cell(row.display_price_return),
      staker_value: value(row.root_staker_return),
      apy_value: value(row.root_staker_apy),
      holder_value: value(row.display_price_return),
      baseline: row.start_block === null ? "—" : `block ${row.start_block}`,
    };
  });
}
