/**
 * The derivations behind /accounts/$ss58 (#11614).
 *
 * Pure and API-shaped, so the five sections stay declarative and the
 * arithmetic that decides what a reader is told about someone's money is
 * testable without a DOM.
 */
import { truncateSs58 } from "@/lib/metagraphed/resolve-address";
import type { LinePoint } from "@jsonbored/ui-kit";
import { dayToMs } from "@/components/metagraphed/metric-history";
import type {
  AccountBalance,
  AccountBalanceDay,
  AccountBalanceHistory,
  AccountBasketClaims,
  AccountBasketPosition,
  AccountBaskets,
  AccountCounterparty,
  AccountGamma,
  AccountDelegationEdge,
  AccountEvent,
  AccountPosition,
  AccountStakeFlowSubnet,
} from "@/lib/metagraphed/types";
import {
  formatAmount,
  formatAmountFixed,
  formatAtomicAmount,
  formatGammaUsd,
  formatNumber,
  formatSignedAmount,
  formatUsd,
} from "@/lib/metagraphed/format";
import { parseUnsignedDecimal, UNITS_PER_WHOLE } from "@/lib/metagraphed/units";

export type FlowWindow = "7d" | "30d" | "90d";

export const FLOW_WINDOWS = [
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "90d", label: "90d" },
] as const;

/**
 * The scan ceiling `/accounts/{ss58}` applies before it declines to summarise.
 *
 * Above this the summary returns `event_scan_capped: true` and its counts
 * describe the scanned prefix, not the account. Rendering them as totals
 * would understate a whale by an unknown amount, so the page says so instead.
 */
export const EVENT_SCAN_CAP = 5000;

export const fmtTao = (value: number | null | undefined, places = 2): string =>
  formatAmountFixed(value, places);

/** What holds and what freezes a balance, one raw row each, by the pallet that
 * placed it. No row when nothing does or it could not be read. */
export function balanceReasonRows(
  balance: Pick<AccountBalance, "holds" | "freezes"> | undefined,
): { label: string; value: string }[] {
  return [
    { label: "Held by", reasons: balance?.holds },
    { label: "Frozen by", reasons: balance?.freezes },
  ].flatMap(({ label, reasons }) =>
    reasons?.length
      ? [
          {
            label,
            value: reasons
              .map((row) => `${row.pallet} ${fmtTao(row.amount_tao, 4)}`)
              .join(" / "),
          },
        ]
      : [],
  );
}

export const fmtCompactTao = (value: number | null | undefined): string => formatAmount(value, "τ");

/** A signed TAO figure, for a net-flow reading where the sign is the point. */
export const fmtSignedTao = (value: number | null | undefined): string =>
  formatSignedAmount(value, "τ");

export interface PositionRow {
  key: string;
  netuid: number;
  label: string;
  hotkeys: number;
}

/**
 * Recorded relationships collapsed to one row per subnet.
 *
 * `/positions` is per (hotkey, netuid) and an account commonly holds the same
 * subnet through several hotkeys -- 61 positions across 5 subnets on the
 * account this page is measured against. These rows establish relationships,
 * not quantities: even same-subnet legacy values may be voting weight. Ignore
 * them here too, since old dehydrated data can bypass the query normalizer.
 */
export function positionsBySubnet(
  positions: readonly AccountPosition[],
  nameOf: (netuid: number) => string,
): PositionRow[] {
  const bySubnet = new Map<number, Set<string>>();
  for (const position of positions) {
    if (!Number.isSafeInteger(position.netuid) || position.netuid < 0) continue;
    const entry = bySubnet.get(position.netuid) ?? new Set<string>();
    if (position.hotkey) entry.add(position.hotkey);
    bySubnet.set(position.netuid, entry);
  }
  return [...bySubnet.entries()]
    .map(([netuid, entry]) => ({
      key: `sn-${netuid}`,
      netuid,
      label: nameOf(netuid),
      hotkeys: entry.size,
    }))
    .sort((a, b) => a.netuid - b.netuid);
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
 * Stake movement per subnet, as a ranked rail.
 *
 * Rails rather than stacked columns (#11693). `/stake-flow` publishes a
 * per-subnet total for the window and no time series, so the columns were
 * SUBNETS on an axis that thins DATE labels -- an account touching two subnets
 * drew one full-height bar, one four-pixel sliver at the bottom of an empty
 * column, and a single rotated "SN0" over the first of them. The window
 * control changes what is totalled, which is the real dimension available.
 *
 * Both directions on every row: a subnet the account only exited still shows
 * the track that says so.
 */
export function flowRails(
  subnets: readonly AccountStakeFlowSubnet[],
  nameOf: (netuid: number) => string,
  fmt: (value: number | null | undefined) => string,
): FlowRail[] {
  return (
    subnets
      .map((subnet) => {
        const staked = typeof subnet.staked_tao === "number" ? subnet.staked_tao : 0;
        const unstaked = typeof subnet.unstaked_tao === "number" ? subnet.unstaked_tao : 0;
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
      // By the LEADING value, then by the other direction. A ranked rail whose
      // first column is not monotonic reads as broken (#11693). Nothing is
      // dropped here, so there is no gross-movement cut to make first.
      .sort((a, b) => b.value - a.value || b.secondary - a.secondary)
      .map(({ total: _total, ...rail }) => rail)
  );
}

export interface CounterpartyRow {
  key: string;
  label: string;
  value: number;
  href: string;
  detail: { key: string; label: string; value: string }[];
}

/**
 * Transfer partners ranked by how much moved, in either direction.
 *
 * By GROSS, not net: an address that sent 1,000τ and received 1,000τ back
 * has a net of zero and is the account's most significant counterparty, and
 * ranking by net would put it last.
 */
export function counterpartyRail(
  counterparties: readonly AccountCounterparty[],
  limit = 10,
): CounterpartyRow[] {
  return counterparties
    .map((row) => {
      const sent = typeof row.sent_tao === "number" ? row.sent_tao : 0;
      const received = typeof row.received_tao === "number" ? row.received_tao : 0;
      return {
        key: row.address,
        label: truncateSs58(row.address),
        value: sent + received,
        href: `/accounts/${row.address}`,
        detail: [
          { key: "sent", label: "Sent", value: fmtCompactTao(sent) },
          { key: "received", label: "Received", value: fmtCompactTao(received) },
          { key: "net", label: "Net", value: fmtSignedTao(received - sent) },
          { key: "transfers", label: "Transfers", value: String(row.transfer_count ?? 0) },
        ],
      };
    })
    .filter((row) => row.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, limit);
}

/** Native transfers use the two legacy index slots for sender and recipient.
 * A stake move or a Gamma transfer has its own field meanings. */
export function accountEventPeer(
  row: Pick<AccountEvent, "event_kind" | "hotkey" | "coldkey">,
  ss58: string,
) {
  const kind = row.event_kind ?? "—";
  if (kind !== "Transfer") return { kind, address: row.hotkey };
  const sender = row.hotkey;
  const recipient = row.coldkey;
  if (sender === ss58 && recipient === ss58) return { kind: "Self-transfer", address: ss58 };
  if (sender === ss58) return { kind: "Sent TAO", address: recipient };
  if (recipient === ss58) return { kind: "Received TAO", address: sender };
  return { kind, address: null };
}

/** The distinct event kinds present, busiest first, for the activity filter. */
export function eventKindOptions(
  kinds: readonly { kind: string; count: number }[],
): { value: string; label: string }[] {
  return [...kinds]
    .filter((entry) => entry.count > 0)
    .sort((a, b) => b.count - a.count)
    .map((entry) => ({ value: entry.kind, label: `${entry.kind} (${entry.count})` }));
}

/** The subnets an event stream touches, for the activity filter. */
export function eventSubnetOptions(
  events: readonly AccountEvent[],
  nameOf: (netuid: number) => string,
): { value: string; label: string }[] {
  const seen = new Set<number>();
  for (const event of events) {
    if (typeof event.netuid === "number") seen.add(event.netuid);
  }
  return [...seen]
    .sort((a, b) => a - b)
    .map((netuid) => ({ value: String(netuid), label: nameOf(netuid) }));
}

export interface KeyRow {
  key: string;
  label: string;
  role: string;
  href: string;
  value?: string;
}

/**
 * Every key the chain ties to this account, with the tie named.
 *
 * The role is the whole point: a hotkey recorded for this coldkey, a child
 * it delegates to and a parent that delegates to it are three different
 * relationships, and a bare list of addresses says none of them.
 */
export function relatedKeys(
  positions: readonly AccountPosition[],
  children: readonly AccountDelegationEdge[],
  parents: readonly AccountDelegationEdge[],
): KeyRow[] {
  const rows: KeyRow[] = [];
  const hotkeys = new Map<string, Set<number>>();
  for (const position of positions) {
    if (!position.hotkey) continue;
    const subnets = hotkeys.get(position.hotkey) ?? new Set<number>();
    subnets.add(position.netuid);
    hotkeys.set(position.hotkey, subnets);
  }
  for (const [hotkey, subnets] of [...hotkeys.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    rows.push({
      key: hotkey,
      label: truncateSs58(hotkey),
      role: "recorded through",
      href: `/validators/${hotkey}`,
      value: `${formatNumber(subnets.size)} ${subnets.size === 1 ? "subnet" : "subnets"}`,
    });
  }
  for (const [list, role] of [
    [children, "delegates to"],
    [parents, "delegated by"],
  ] as const) {
    for (const entry of list) {
      const hotkey = entry.counterpart;
      if (!hotkey || rows.some((row) => row.key === hotkey)) continue;
      rows.push({
        key: hotkey,
        label: truncateSs58(hotkey),
        role,
        href: `/validators/${hotkey}`,
        // Edges were flattened from per-netuid RPC rows by the caller. Their
        // proportions cannot describe this cross-subnet relationship.
      });
    }
  }
  return rows;
}

/** One line of an account's gamma: a deposit or a spend total, named by the
 * account's part in it and the other party. */
export interface GammaRow {
  key: string;
  role: string;
  /** The other party, or the account itself where it holds both parts. */
  counterpart: string;
  netuid: number;
  /** Gamma units, 10^9 to the US dollar. */
  amount: string;
}

/** Deposits first, then spend totals, each in the order served. */
export function accountGammaRows(data: AccountGamma | null | undefined): GammaRow[] {
  if (!data) return [];
  const deposits = data.deposits.map((deposit) => ({
    key: `deposit:${deposit.netuid}:${deposit.hotkey}`,
    role: deposit.is_owner ? "Deposit it owns" : "Deposit on its hotkey",
    counterpart: deposit.is_owner ? deposit.hotkey : deposit.coldkey,
    netuid: deposit.netuid,
    amount: deposit.balance,
  }));
  const spends = data.spends.map((spend) => ({
    key: `spend:${spend.netuid}:${spend.service}:${spend.hotkey}`,
    role: spend.is_spender ? "Spent at a service" : "Spent at it as a service",
    counterpart: spend.is_spender ? spend.service : spend.hotkey,
    netuid: spend.netuid,
    amount: spend.amount,
  }));
  return [...deposits, ...spends];
}

/** An exact gamma sum, which may pass u64, as US dollars. */
function sumUsd(units: string | null): string {
  const total = parseUnsignedDecimal(units, 128);
  if (total === null) return "—";
  return formatUsd(Number(total / UNITS_PER_WHOLE) + Number(total % UNITS_PER_WHOLE) / 1e9);
}

/** The account's gamma in a line: what it holds, spent and was paid, or why
 * nothing can be said yet. */
export function accountGammaNote(data: AccountGamma | null | undefined): string {
  if (!data || (data.deposits_observed_block === null && data.spends_observed_block === null))
    return "No gamma capture observed yet · chain-direct";
  const parts: string[] = [];
  if (data.deposited !== null) parts.push(`${sumUsd(data.deposited)} on deposit`);
  if (data.spent !== null) parts.push(`${sumUsd(data.spent)} spent`);
  if (data.received !== null) parts.push(`${sumUsd(data.received)} received as a service`);
  parts.push("10^9 gamma units are one US dollar", "chain-direct");
  return parts.join(" · ");
}

/** A row's amount as dollars. */
export const gammaRowAmount = (row: GammaRow): string => formatGammaUsd(row.amount);

/** What one account's baskets come to, in a line: the block the runtime
 * answered at, what the baskets owe it, and whether the list is whole. */
export function accountBasketsNote(data: AccountBaskets | null | undefined): string {
  if (!data || data.block_number === null) return "No answer from the runtime yet · chain-direct";
  const parts = [`Read from the runtime at block ${formatNumber(data.block_number)}`];
  if (data.owed_tao !== null && data.owed_tao !== "0")
    parts.push(`${formatAtomicAmount(data.owed_tao, "τ")} owed by the baskets`);
  // The runtime visits at most 256 staking relationships with no
  // continuation, so past that the list is a prefix, never the portfolio.
  if (data.positions_complete === false)
    parts.push("more than 256 staking relationships, so positions may be missing");
  parts.push("chain-direct");
  return parts.join(" · ");
}

/**
 * What claiming every basket now would come to (#12024), summed exactly in
 * rao: what it would redeem and what it would forfeit. Each total requires a
 * value from every basket. The runtime can report a position while omitting
 * its preview if the fund cannot be valued.
 */
export function rootClaimTotals(positions: readonly AccountBasketPosition[]): {
  redeemable: string | null;
  forfeited: string | null;
} {
  const sum = (values: (string | null)[]): string | null => {
    if (values.length === 0) return null;
    let total = 0n;
    for (const value of values) {
      const units = parseUnsignedDecimal(value);
      if (units === null) return null;
      total += units;
    }
    return total.toString();
  };
  return {
    redeemable: sum(positions.map((row) => row.redeemable_tao)),
    forfeited: sum(positions.map((row) => row.forfeited_tao_est)),
  };
}

/** The claims card's line: the event store's floor, so an empty list reads
 * as "none since", never "none ever". */
export function basketClaimsNote(data: AccountBasketClaims | null | undefined): string {
  if (!data) return "Claim events unavailable · indexed";
  const since = data.covered_since
    ? `since ${data.covered_since.slice(0, 10)}`
    : "since an unknown coverage floor";
  const count = data.claims.length;
  if (count === 0) return `No claim events ${since} · indexed`;
  return `Newest ${formatNumber(count)} claim event${count === 1 ? "" : "s"} ${since} · indexed`;
}

/** Keep only source rows. The chart draws the held level between them. */
export function balanceStepPoints(points: readonly AccountBalanceDay[]): LinePoint[] {
  return points
    .map((point) => ({ t: dayToMs(point.day), v: point.total_tao }))
    .filter((point) => Number.isFinite(point.t) && Number.isFinite(point.v))
    .sort((a, b) => a.t - b.t);
}

/** A full census can record an unchanged balance. Its first stored day for
 * any account cannot establish the opening balance of this account. */
export function balanceHistoryNote(data: AccountBalanceHistory | undefined): string {
  if (!data || data.degraded) return "Balance history unavailable";
  const window = data.window ?? "window";
  const first = data.points[0];
  if (!first) return `${window} · no balance recorded · balance unknown`;
  const records = data.points.filter((point) => !point.carried).length;
  const opening =
    data.since && first.day > data.since ? ` · balance unknown before ${first.day}` : "";
  return `${window} · ${formatNumber(records)} daily ${records === 1 ? "record" : "records"}${opening}`;
}
