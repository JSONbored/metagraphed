/**
 * The derivations behind /chain (#11619).
 */
import { RESIDUAL_KEY, type FactCells } from "@jsonbored/ui-kit";
import type {
  Block,
  BlocksSummary,
  ChainCallEntry,
  ChainFeeDay,
  ChainEconomicsSample,
  ChainGamma,
  ChainGammaSubnet,
  ChainTokenomics,
  ChainTokenomicsHalving,
  ChainStakeFlowSubnet,
  ChainTransferDay,
  EmissionPipeline,
  Extrinsic,
  GammaDeposit,
  GammaDeposits,
  GammaSpends,
  RuntimeTransition,
} from "@/lib/metagraphed/types";
import {
  formatAmount,
  formatAmountFixed,
  formatCompact,
  formatCompactUsd,
  formatGammaUsd,
  formatNumber,
  formatPct,
  formatUsd,
} from "@/lib/metagraphed/format";
import { parseUnsignedDecimal, UNITS_PER_WHOLE } from "@/lib/metagraphed/units";

export type ChainWindowValue = "7d" | "30d";

/** The feed and the rolling summary refresh independently. Keep the height
 * and its observation time together, even when one read is unavailable. */
export function indexedHead(
  block?: Pick<Block, "block_number" | "observed_at">,
  summary?: Pick<BlocksSummary, "last_block" | "last_observed_at">,
) {
  const last = summary?.last_block;
  if (block?.block_number != null && (last == null || block.block_number >= last)) {
    return { height: block.block_number, observedAt: block.observed_at ?? null };
  }
  if (last == null) return null;
  return { height: last, observedAt: summary?.last_observed_at ?? null };
}

export const CHAIN_WINDOWS = [
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
] as const;

export const FEE_WINDOWS = [
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
] as const;

export const fmtCount = (value: number | null | undefined): string => formatCompact(value);

export const fmtTao = (value: number | null | undefined, places = 2): string =>
  formatAmountFixed(value, places);

export const fmtShare = (fraction: number | null | undefined, places = 1): string =>
  formatPct(fraction, places);

export interface CallSegment {
  key: string;
  label: string;
  value: number;
}

/**
 * Extrinsics by call module as a composition of the window.
 *
 * `/chain/calls` publishes per-module TOTALS for the window and no hourly
 * series, so this is what the chain did over the window rather than when it
 * did it. The window control changes the period the composition covers.
 */
export function callSegments(calls: readonly ChainCallEntry[], top = 8): CallSegment[] {
  const ranked = calls
    .filter((call) => (call.count ?? 0) > 0)
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0));
  const head = ranked.slice(0, top).map((call) => ({
    key: call.call_module ?? "unknown",
    label: call.call_module ?? "unknown",
    value: call.count ?? 0,
  }));
  const tail = ranked.slice(top);
  if (tail.length > 0) {
    head.push({
      key: RESIDUAL_KEY,
      label: `${tail.length} more modules`,
      value: tail.reduce((acc, call) => acc + (call.count ?? 0), 0),
    });
  }
  return head;
}

/** Daily fee totals → chronological line points. */
/**
 * The daily fee series as whole UTC days (#12027).
 *
 * The source's newest row is the day containing its observation time, still
 * accumulating: read in the morning it is a fraction of a full day, and the
 * chart's start-to-end change read it as a collapse (-78% on 5 September).
 * With `asOfDay` (the response's own UTC date) that day and anything later is
 * left out; `inProgressFeeDay` returns it so the page can disclose it.
 */
export function feePoints(
  days: readonly ChainFeeDay[],
  asOfDay?: string,
): { t: number; v: number }[] {
  return days
    .filter((day) => !asOfDay || day.day < asOfDay)
    .map((day) => {
      const t = Date.parse(`${day.day}T00:00:00Z`);
      const v = day.total_fee_tao;
      return typeof v === "number" && Number.isFinite(v) && Number.isFinite(t) ? { t, v } : null;
    })
    .filter((point): point is { t: number; v: number } => point !== null)
    .sort((a, b) => a.t - b.t);
}

/** The day still accumulating at `asOfDay`, if the source returned it. */
export function inProgressFeeDay(
  days: readonly ChainFeeDay[],
  asOfDay?: string,
): ChainFeeDay | null {
  if (!asOfDay) return null;
  return days.find((day) => day.day === asOfDay) ?? null;
}

export interface FeeWindowSummary {
  totalFeeTao: number;
  totalTipTao: number;
  averageFeeTao: number | null;
  dayCount: number;
}

/**
 * Summarize a fee window without averaging daily averages.
 *
 * Daily averages have different denominators. The truthful window average is
 * the total fee divided by every signed extrinsic measured in the window.
 */
export function summarizeFeeWindow(days: readonly ChainFeeDay[]): FeeWindowSummary | null {
  if (days.length === 0) return null;
  const totals = days.reduce(
    (current, day) => ({
      fee: current.fee + (day.total_fee_tao ?? 0),
      tip: current.tip + (day.total_tip_tao ?? 0),
      signedExtrinsics: current.signedExtrinsics + (day.signed_extrinsic_count ?? 0),
    }),
    { fee: 0, tip: 0, signedExtrinsics: 0 },
  );
  return {
    totalFeeTao: totals.fee,
    totalTipTao: totals.tip,
    averageFeeTao: totals.signedExtrinsics > 0 ? totals.fee / totals.signedExtrinsics : null,
    dayCount: days.length,
  };
}

/**
 * One series of the daily transfers as chart points, oldest first. The route
 * publishes whole UTC days only (its last day is yesterday), so no day in
 * progress needs leaving out here.
 */
export function transferPoints(
  rows: readonly ChainTransferDay[],
  series: "transfer_count" | "volume_tao",
): { t: number; v: number }[] {
  return rows
    .map((row) => {
      const t = Date.parse(`${row.date}T00:00:00Z`);
      const v = row[series];
      return Number.isFinite(v) && Number.isFinite(t) ? { t, v } : null;
    })
    .filter((point): point is { t: number; v: number } => point !== null)
    .sort((a, b) => a.t - b.t);
}

export interface TransferWindowSummary {
  transfers: number;
  volumeTao: number;
  /** The most distinct senders on any one day: a day's count, never a sum. */
  peakSenders: number;
  dayCount: number;
}

/**
 * Sum a window of transfer days. Distinct senders are exact per day but do not
 * add across days (one account sending on two days is one sender), so the
 * window reports the busiest day's count rather than a sum.
 */
export function summarizeTransferWindow(
  rows: readonly ChainTransferDay[],
): TransferWindowSummary | null {
  if (rows.length === 0) return null;
  return {
    transfers: rows.reduce((sum, row) => sum + row.transfer_count, 0),
    volumeTao: rows.reduce((sum, row) => sum + row.volume_tao, 0),
    peakSenders: Math.max(...rows.map((row) => row.unique_senders)),
    dayCount: rows.length,
  };
}

export interface FlowRail {
  key: string;
  label: string;
  value: number;
  secondary: number;
  href: string;
  detail: { key: string; label: string; value: string }[];
}

/**
 * Stake movement per subnet over the window, busiest first.
 *
 * A RANKED RAIL, not stacked columns (#11693). `/chain/stake-flow` publishes a
 * per-subnet total for the window and no time series, so the columns were
 * SUBNETS on an axis built to thin DATE labels: fourteen bars, two rotated
 * "SN25"/"SN4" labels between them, and no legend -- a reader could not name a
 * single bar. Rails put the name on the row and give both directions their own
 * track.
 *
 * Both directions on every row: a subnet that only saw exits still shows the
 * track that says so, and a net-only view would render it as a small negative
 * indistinguishable from a quiet one.
 */
export function flowRails(
  subnets: readonly ChainStakeFlowSubnet[],
  nameOf: (netuid: number) => string,
  fmt: (value: number) => string,
  top = 12,
): FlowRail[] {
  return (
    subnets
      .map((subnet) => {
        const staked = typeof subnet.total_staked_tao === "number" ? subnet.total_staked_tao : 0;
        const unstaked =
          typeof subnet.total_unstaked_tao === "number" ? subnet.total_unstaked_tao : 0;
        return {
          key: `sn-${subnet.netuid}`,
          label: nameOf(subnet.netuid),
          value: staked,
          secondary: unstaked,
          href: `/subnets/${subnet.netuid}`,
          total: staked + unstaked,
          detail: [
            { key: "in", label: "Staked in", value: fmt(staked) },
            { key: "out", label: "Unstaked out", value: fmt(unstaked) },
            { key: "net", label: "Net", value: fmt(staked - unstaked) },
          ],
        };
      })
      .filter((rail) => rail.total > 0)
      // GROSS decides which subnets make the cut -- a subnet that only saw exits
      // belongs in a section called "where stake moved" -- and the LEADING VALUE
      // decides the order among them. A ranked rail whose first column is not
      // monotonic reads as broken: ranked by gross, the inflow column ran
      // 18,988 / 18,651 / 17,186 / 17,836 and a reader cannot tell a deliberate
      // ordering from a bug (#11693).
      .sort((a, b) => b.total - a.total)
      .slice(0, top)
      .sort((a, b) => b.value - a.value || b.secondary - a.secondary)
      .map(({ total: _total, ...rail }) => rail)
  );
}

export interface GovernanceRow {
  key: string;
  kind: string;
  block: number | null;
  at: string | null;
  summary: string;
  signer: string | null;
}

/**
 * Runtime upgrades, sudo calls and config changes as one stream.
 *
 * They were three routes and three tables answering one question -- what
 * changed about how the chain runs -- and a reader had to know which of the
 * three a change would have landed in. `kind` is the filter that used to be
 * the navigation.
 */
export function governanceRows(
  runtime: readonly RuntimeTransition[],
  sudo: readonly Extrinsic[],
  config: readonly Extrinsic[],
): GovernanceRow[] {
  const rows: GovernanceRow[] = [];
  for (const transition of runtime) {
    rows.push({
      key: `runtime-${transition.spec_version}`,
      kind: "runtime upgrade",
      block: transition.block_number ?? null,
      at: transition.observed_at ?? null,
      summary: `spec ${transition.spec_version}`,
      signer: null,
    });
  }
  for (const [list, kind] of [
    [sudo, "sudo"],
    [config, "config change"],
  ] as const) {
    for (const extrinsic of list) {
      rows.push({
        key: `${kind}-${extrinsic.block_number}-${extrinsic.extrinsic_index}`,
        kind,
        block: extrinsic.block_number ?? null,
        at: extrinsic.observed_at ?? null,
        summary: [extrinsic.call_module, extrinsic.call_function].filter(Boolean).join(".") || kind,
        signer: extrinsic.signer ?? null,
      });
    }
  }
  return rows.sort((a, b) => (b.block ?? 0) - (a.block ?? 0));
}

export interface PipelineRail {
  key: string;
  label: string;
  value: number;
  href: string;
  detail: { key: string; label: string; value: string }[];
}

// A cached response from before the 506 fix can balance in aggregate
// while giving individual subnets the wrong share.
export function verifiedPipeline(sample: EmissionPipeline | undefined) {
  if (!sample?.verification.verified || sample.chain_state.block == null) return null;
  const checks = sample.verification.checks;
  if (checks.some((check) => !check.ok)) return null;
  if (sample.chain_state.block < 9_729_426) return sample;
  return checks.some((check) => check.name === "individual_shares_match_tao_channels")
    ? sample
    : null;
}

function priceGateRule(state: EmissionPipeline["chain_state"], measured = false): string {
  const rank = state.emission_bar_rank;
  if (rank != null && rank > 0) {
    return `${measured ? "Price gate" : "Gate"} rank ${formatNumber(rank)}`;
  }
  if (rank === 0 && state.emission_bar_quantile != null) {
    return `${measured ? "Price gate · " : ""}Cumulative share ${fmtShare(state.emission_bar_quantile)}`;
  }
  return measured ? "Price gate on" : "Gate rule unavailable";
}

export function gateLabel({ chain_state: state }: EmissionPipeline): string {
  // Finney 509 added independent switches. A stored bar rank alone no longer
  // tells us whether the price gate was active.
  const legacy =
    state.spec_version == null
      ? state.block != null && state.block < 9_750_433
      : state.spec_version < 509;
  if (legacy) return priceGateRule(state);
  const price = state.emission_price_gate_enabled;
  const flow = state.emission_flow_gate_enabled;
  const maturity = state.emission_price_maturity_lambda;
  const labels = [
    price == null
      ? "Price gate unavailable"
      : price
        ? priceGateRule(state, true)
        : "Price gate off",
    flow == null ? "Flow gate unavailable" : flow ? "Flow gate on" : "Flow gate off",
  ];
  if (maturity != null) labels.push(`Maturity λ ${formatNumber(maturity)}`);
  return labels.join(" · ");
}

/**
 * Subnets by the share of emission they ACTUALLY receive, with each stage of
 * the pipeline that produced it in the tooltip.
 *
 * `final_share`, not `emission_share`: the first is what the subnet is paid
 * and the second is what it would be paid before the gate. Ranking by the
 * pre-gate figure would put a disabled subnet above a paid one -- which is
 * the whole thing the emission gate does, stated backwards.
 */
export function pipelineRails(
  subnets: readonly {
    netuid: number;
    emission_share: number | null;
    weighted_share: number | null;
    gated_share: number | null;
    final_share: number | null;
    gate_delta: number | null;
    emission_enabled: boolean;
    ineligible_reason: string | null;
  }[],
  nameOf: (netuid: number) => string,
  limit = 15,
): PipelineRail[] {
  return subnets
    .filter((subnet) => typeof subnet.final_share === "number" && subnet.final_share > 0)
    .sort((a, b) => (b.final_share ?? 0) - (a.final_share ?? 0))
    .slice(0, limit)
    .map((subnet) => ({
      key: `sn-${subnet.netuid}`,
      label: nameOf(subnet.netuid),
      value: subnet.final_share ?? 0,
      href: `/subnets/${subnet.netuid}`,
      detail: [
        { key: "raw", label: "Price share", value: fmtShare(subnet.emission_share, 3) },
        { key: "weighted", label: "Price gate input", value: fmtShare(subnet.weighted_share, 3) },
        { key: "gated", label: "After price gate", value: fmtShare(subnet.gated_share, 3) },
        {
          key: "delta",
          label: "Price gate change",
          value:
            typeof subnet.gate_delta === "number"
              ? `${subnet.gate_delta >= 0 ? "+" : ""}${formatPct(subnet.gate_delta, 3)}`
              : "—",
        },
      ],
    }));
}

export interface PipelineTally {
  total: number;
  paid: number;
  unpaid: number;
  ineligible: number;
  disabled: number;
  zeroWeighted: number;
}

/**
 * How many subnets are actually paid, and the three separate ways the rest
 * end up at nothing.
 *
 * Counted off the rows rather than read off the response's `aggregate`, whose
 * `eligible_count` (126) and `disabled_count` (37) are two nested figures --
 * disabled is a SUBSET of eligible, not its complement -- so a strip that put
 * them side by side would read as 126 of 163, and 163 is not the count of
 * anything. The rows carry the same numbers unambiguously.
 *
 * Count enabled zero shares separately. Their cause depends on the runtime.
 */
export function pipelineTally(
  subnets: readonly {
    ineligible_reason: string | null;
    emission_enabled: boolean;
    final_share: number | null;
  }[],
): PipelineTally {
  const paid = subnets.filter((s) => (s.final_share ?? 0) > 0).length;
  const ineligible = subnets.filter((s) => s.ineligible_reason !== null).length;
  const eligible = subnets.filter((s) => s.ineligible_reason === null);
  const disabled = eligible.filter((s) => !s.emission_enabled).length;
  return {
    total: subnets.length,
    paid,
    unpaid: subnets.length - paid,
    ineligible,
    disabled,
    zeroWeighted: subnets.length - paid - ineligible - disabled,
  };
}

/**
 * The most recent COMPLETE day.
 *
 * `/chain/activity`'s newest row is the day in progress, so quoting it in a
 * headline strip reads as a collapse in throughput rather than a clock.
 */
export function lastCompleteDay<T extends { day: string }>(days: readonly T[]): T | null {
  const sorted = [...days].sort((a, b) => b.day.localeCompare(a.day));
  return sorted[1] ?? sorted[0] ?? null;
}

/** The distinct kinds present, for the governance filter. */
export function governanceKinds(rows: readonly GovernanceRow[]): string[] {
  return [...new Set(rows.map((row) => row.kind))].sort();
}

/** Which subnets the gamma table lists: the ones gamma touches, or all. */
export type GammaScope = "gamma" | "all";

const holdsUnits = (units: string | null): boolean => (parseUnsignedDecimal(units) ?? 0n) > 0n;

/**
 * Whether gamma touches a subnet: switched on, whitelisted for gamma
 * emission, or holding alpha on its way to becoming gamma. A subnet can hold
 * pending gamma with its switch off, so the switch alone would hide it.
 */
export function gammaTouches(row: ChainGammaSubnet): boolean {
  return (
    row.enabled === true ||
    row.whitelisted === true ||
    holdsUnits(row.pending_emission) ||
    holdsUnits(row.unconverted_emission)
  );
}

export function chainGammaRows(
  subnets: readonly ChainGammaSubnet[],
  scope: GammaScope,
): ChainGammaSubnet[] {
  return scope === "all" ? [...subnets] : subnets.filter(gammaTouches);
}

/** A gamma flag as a status word. Null is "unknown" -- not captured -- never "off". */
export function gammaFlag(value: boolean | null, on: string, off: string): string {
  return value === null ? "unknown" : value ? on : off;
}

/** What the chain-wide gamma capture says, in a line. */
export function chainGammaNote(data: ChainGamma | null | undefined): string {
  if (!data || (data.subnet_count === null && data.enabled === null))
    return "No gamma capture observed yet · chain-direct";
  const rows = data.subnets;
  const count = (test: (row: ChainGammaSubnet) => boolean) => rows.filter(test).length;
  const globalSwitch =
    data.enabled === null
      ? "Global gamma switch not captured"
      : data.enabled
        ? "Gamma on chain-wide"
        : "Gamma off chain-wide";
  return [
    globalSwitch,
    `${formatNumber(count((row) => row.enabled === true))} of ${formatNumber(rows.length)} subnets enabled`,
    `${formatNumber(count((row) => row.whitelisted === true))} whitelisted for gamma emission`,
    `${formatNumber(count((row) => holdsUnits(row.pending_emission)))} holding pending gamma`,
    "chain-direct",
  ].join(" · ");
}

/** Every deposit's balance, summed exactly and read as US dollars. */
export function gammaDepositsTotalUsd(deposits: readonly GammaDeposit[]): number | null {
  if (deposits.length === 0) return null;
  let total = 0n;
  for (const deposit of deposits) total += parseUnsignedDecimal(deposit.balance) ?? 0n;
  // The sum of u64s can pass u64::MAX, which atomicToWhole refuses, so the
  // total is split into dollars and their fraction here.
  return Number(total / UNITS_PER_WHOLE) + Number(total % UNITS_PER_WHOLE) / 1e9;
}

/** An exact gamma sum, which may pass u64, read as US dollars; null when it
 * does not parse. */
export function gammaSumUsd(units: string | null): number | null {
  const total = parseUnsignedDecimal(units, 128);
  if (total === null) return null;
  return Number(total / UNITS_PER_WHOLE) + Number(total % UNITS_PER_WHOLE) / 1e9;
}

/** What the spend capture says, in a line. */
export function gammaSpendsNote(data: GammaSpends | null | undefined): string {
  if (!data || data.observed_block === null)
    return "No gamma spend capture observed yet · chain-direct";
  const count = data.spend_count ?? 0;
  return [
    `${formatNumber(count)} spend ${count === 1 ? "total" : "totals"}`,
    `${formatUsd(gammaSumUsd(data.total_amount))} of gamma spent`,
    `block ${formatNumber(data.observed_block)}`,
    "chain-direct",
  ].join(" · ");
}

/** A deposit's daily spend ceiling: no cap, or a cap in dollars ("$0" is a measured zero). */
export function depositCapLabel(cap: string | null): string {
  return cap === null ? "No cap" : formatGammaUsd(cap);
}

/** A deposit is open until the block that closed it. */
export function depositClosedLabel(closedAt: number | null): string {
  return closedAt === null ? "Open" : `Closed at #${formatNumber(closedAt)}`;
}

/** What the deposit capture says, in a line. */
export function gammaDepositsNote(data: GammaDeposits | null | undefined): string {
  if (!data || data.deposit_count === null)
    return "No gamma deposit capture observed yet · chain-direct";
  const open = data.deposits.filter((deposit) => deposit.closed_at === null).length;
  return [
    `${formatNumber(data.deposits.length)} ${data.deposits.length === 1 ? "deposit" : "deposits"}`,
    `${formatUsd(gammaDepositsTotalUsd(data.deposits))} of gamma on deposit`,
    `${formatNumber(open)} open`,
    "10^9 gamma units are one US dollar",
    "chain-direct",
  ].join(" · ");
}

/** A u64 or exact decimal in atomic units (10^9 to one whole), as whole units. */
function wholeOf(text: string | null | undefined): number | null {
  if (text == null || !/^[0-9]+(\.[0-9]+)?$/.test(text)) return null;
  return Number(text) / 1e9;
}

/** The supply the halving curve approaches, in rao: the runtime constant. */
const HALVING_SUPPLY_RAO = 21_000_000_000_000_000n;

/**
 * TAO emitted per block at an issuance given in rao, by the runtime's halving
 * rule: halving n begins when issuance reaches 21M x (1 - 2^-n), and each
 * halves the 1 TAO block emission. Exact in bigint, since the rule is a step
 * and a double cannot resolve its edge. Null for an unreadable or out-of-range
 * issuance.
 *
 * The sample's own `block_emission` is the `BlockEmission` storage item, which
 * the runtime stopped writing at the first halving and still reads 1 TAO, so
 * it is never what a block emits.
 */
export function blockEmissionOf(issuance: string | null | undefined): number | null {
  if (issuance == null || !/^[0-9]+$/.test(issuance)) return null;
  const rao = BigInt(issuance);
  if (rao >= HALVING_SUPPLY_RAO) return null;
  let halvings = 0n;
  while (halvings < 64n) {
    const pow = 1n << (halvings + 1n);
    if (rao * pow < HALVING_SUPPLY_RAO * (pow - 1n)) break;
    halvings += 1n;
  }
  return Number(1_000_000_000n >> halvings) / 1e9;
}

/** The chain's economics at its newest sample, as two strips of facts. Empty
 * before one. */
export function chainEconomicsFacts(sample: ChainEconomicsSample | null | undefined): FactCells[] {
  if (!sample) return [];
  const v = sample.values;
  const share = (text: string | null | undefined, scale: number) =>
    text == null || !/^[0-9]+(\.[0-9]+)?$/.test(text) ? "—" : formatPct(Number(text) / scale, 2);
  return [
    [
      { label: "Issued", value: formatAmount(wholeOf(v.total_issuance), "τ") },
      { label: "Staked", value: formatAmount(wholeOf(v.total_stake), "τ") },
      { label: "Block emission", value: formatAmount(blockEmissionOf(v.total_issuance), "τ") },
      { label: "TAO weight", value: share(v.tao_weight, 2 ** 64) },
    ],
    [
      { label: "Moving alpha", value: share(v.moving_alpha, 1) },
      { label: "Root basket NAV", value: formatAmount(wholeOf(v.root_basket_nav), "τ") },
      {
        label: "Registration cost",
        value: formatAmount(wholeOf(v.network_registration_cost), "τ"),
      },
      {
        label: "Basket trading",
        value:
          sample.basket_trading_enabled === null
            ? "—"
            : sample.basket_trading_enabled
              ? "Enabled"
              : "Disabled",
      },
    ],
  ];
}

/** What the economics sample says, in a line. */
export function chainEconomicsNote(sample: ChainEconomicsSample | null | undefined): string {
  if (!sample) return "No economics sample held yet · chain-direct";
  return `Sampled at block ${formatNumber(sample.block_number)} · chain-direct`;
}

/** The supply at a glance: what is issued, what a block emits, and the next
 * halving. Empty before a reading. */
export function supplyFacts(t: ChainTokenomics | null | undefined, now = Date.now()): FactCells[] {
  if (!t) return [];
  const next = t.next_halving;
  return [
    [
      {
        label: "Issued",
        value: `${formatAmount(t.total_issuance_tao, "τ")} (${formatPct(t.issued_fraction, 2)})`,
      },
      { label: "Max supply", value: formatAmount(t.max_supply_tao, "τ") },
      { label: "Block emission", value: formatAmount(t.block_emission_tao, "τ") },
      { label: "Per day", value: formatAmount(t.daily_emission_tao, "τ") },
    ],
    [
      { label: "Halvings", value: formatNumber(t.halvings) },
      {
        label: `Halving ${formatNumber(next.halving)} at`,
        value: formatAmount(next.starts_at_issuance_tao, "τ"),
      },
      { label: "Still to issue", value: formatAmount(next.remaining_tao, "τ") },
      { label: "Earliest", value: earliestHalving(next.earliest_at, now) },
    ],
  ];
}

export function removalNote(t: ChainTokenomics): string | null {
  const reading = t.tao_removal;
  if (!reading || !Number.isSafeInteger(t.block) || t.block < 1) return null;
  const exact = (value?: string | null) => (value == null ? "unavailable" : `${value} rao`);
  const gap = reading.issuance_accounting_gap_rao;
  const burned = reading.burned_last_block_rao;
  const recycled = reading.recycled_last_block_rao;
  const parts: string[] = [];
  if (reading.mode) parts.push(`Mode at block ${formatNumber(t.block)} · ${reading.mode}`);
  if (burned != null || recycled != null) {
    parts.push(
      `Block ${formatNumber(t.block - 1)} · burned ${exact(burned)} · recycled ${exact(recycled)}`,
    );
  }
  if (gap != null)
    parts.push(`Issuance gap frozen at runtime 508 (Subtensor minus Balances) · ${exact(gap)}`);
  return parts.join("  /  ") || null;
}

/** The next halving's earliest date, with how far off it is. */
function earliestHalving(iso: string | null, now: number): string {
  if (iso === null) return "—";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "—";
  const day = new Date(at).toISOString().slice(0, 10);
  const days = Math.round((at - now) / 86_400_000);
  return days > 0 ? `${day} (${formatNumber(days)}\u00a0${days === 1 ? "day" : "days"})` : day;
}

/** Split the issuance ceiling into pool reserves, remaining issuance and
 * unissued TAO. Leave the chart empty when the reserve split is unavailable. */
export function supplySegments(t: ChainTokenomics | null | undefined): CallSegment[] {
  if (!t?.holdings) return [];
  const h = t.holdings;
  return [
    { key: "subnet-reserves", label: "Subnet reserves", value: h.subnet_reserves_tao },
    { key: "root-reserve", label: "Root reserve", value: h.root_reserve_tao },
    { key: "outside-reserves", label: "Issuance less reserves", value: h.outside_reserves_tao },
    { key: "unissued", label: "Not yet issued", value: t.unissued_tao },
  ];
}

export interface HalvingRow extends ChainTokenomicsHalving {
  status: "reached" | "next" | "ahead";
}

/** The schedule, each step marked reached, next or ahead. */
export function halvingRows(t: ChainTokenomics | null | undefined): HalvingRow[] {
  if (!t) return [];
  return t.schedule.map((row) => ({
    ...row,
    status: row.reached ? "reached" : row.halving === t.next_halving.halving ? "next" : "ahead",
  }));
}

/** What the supply reading says, in a line. */
export function supplyNote(t: ChainTokenomics | null | undefined): string {
  if (!t) return "No supply reading yet · chain-direct";
  const value =
    t.issued_value_usd === null
      ? ""
      : ` · issuance at current price ${formatCompactUsd(t.issued_value_usd)}`;
  const reserves = t.holdings
    ? ` · ${formatNumber(t.holdings.subnet_count)} subnet reserves`
    : " · reserve split unavailable";
  // The current mode applies to new removals. Both counters persist across switches.
  const burnedTao = t.tao_removal?.burned_tao;
  const recycledTao = t.tao_removal?.recycled_tao;
  const burned =
    burnedTao != null && burnedTao >= 0
      ? ` · issuance includes ${formatAmount(burnedTao, "τ")} burned since runtime 508`
      : "";
  const recycled =
    recycledTao != null && recycledTao >= 0
      ? ` · issuance excludes ${formatAmount(recycledTao, "τ")} recycled since runtime 508`
      : "";
  return `TotalIssuance at block ${formatNumber(t.block)}${reserves}${value}${burned}${recycled} · the halving date assumes the current emission rate and no further recycling · chain-direct`;
}
