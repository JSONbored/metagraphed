import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  DataTable,
  FactStrip,
  LineWithWindow,
  RangeControl,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import { AddressDisplay } from "@/components/metagraphed/address-display";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { formatAbsoluteTime, formatNumber, formatPct, formatUsd } from "@/lib/metagraphed/format";
import { accountPerformanceQuery, type PerformancePeriod } from "@/lib/metagraphed/queries";
import type { ApiSchema } from "@/lib/metagraphed/types";
import { fmtCompactTao, fmtSignedTao, fmtTao } from "./account-detail-logic";

type Answer = ApiSchema<"AccountPerformanceArtifact">;
type Position = Answer["positions"][number];
type Transaction = Answer["transactions"][number];
type Reward = Answer["rewards"][number];
type Point = Answer["points"][number];
type Gain = NonNullable<Answer["gains"]>["subnets"][number];
type Reconciliation = NonNullable<Answer["reconciliation"]>;

const periods = [
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "90d", label: "90d" },
] as const;

const REASONS: Record<NonNullable<Answer["reason"]>, string> = {
  store_unavailable: "The records behind this view are unavailable.",
  read_failed: "The records could not be read. Try again shortly.",
  busy: "Too many accounts are being measured at once. Try again shortly.",
  history_incomplete: "The account's indexed history does not cover this window.",
  too_many_positions: "This account holds more positions than this view can reconcile.",
  too_many_events: "This account moved too often in this window. Choose a shorter one.",
  no_valued_marks: "Fewer than two days in this window can be valued.",
};

const GAIN_GAPS: Record<NonNullable<Gain["unavailable"]>, string> = {
  root_is_tao: "Root stake is TAO",
  history_unavailable: "Stake history unavailable",
  too_many_stake_events: "Too many stake events",
  keys_were_swapped: "A key swap lost the cost",
  received_stake_basis_unknown: "Received stake has no known cost",
  purchase_amount_unknown: "A purchase amount is missing",
  history_exceeds_holding: "Purchases do not match the holding",
};

/** Every component of the change, in reading order. */
const COMPONENTS: readonly (readonly [keyof Reconciliation, string])[] = [
  ["deposits_tao", "TAO received"],
  ["withdrawals_tao", "TAO sent"],
  ["stake_received_tao", "Stake received"],
  ["stake_sent_tao", "Stake sent"],
  ["stake_burned_tao", "Stake burned"],
  ["pool_growth_tao", "Staking rewards"],
  ["root_claims_tao", "Root claims"],
  ["own_hotkey_tao", "Own hotkey emission"],
  ["auto_staked_tao", "Auto-staked emission"],
  ["market_tao", "Price change"],
  ["swap_fees_tao", "Swap fees"],
  ["transaction_fees_tao", "Transaction fees"],
  ["other_credits_tao", "Other credits"],
  ["protocol_payments_tao", "Subnet payments"],
  ["removed_subnets_tao", "Removed subnets"],
  ["residual_tao", "Unexplained"],
];

const percent = (share: number | null) => formatPct(share, 2);

const number = <Row,>(
  key: string,
  label: string,
  value: (row: Row) => number | null,
  format: (value: number | null) => string = (tao) => fmtSignedTao(tao),
): DataTableColumn<Row> => ({
  key,
  label,
  kind: "number",
  value,
  format: (_, row) => format(value(row)),
});

const alpha = (value: number | null) => (value === null ? "—" : `${formatNumber(value)}α`);

const block = <Row extends { block: number }>(): DataTableColumn<Row> => ({
  key: "block",
  label: "Block",
  kind: "link",
  value: (row) => row.block,
  format: (_, row) => formatNumber(row.block),
  href: (row) => `/blocks/${row.block}`,
});

// The cell reads as local time; the CSV keeps the ISO instant.
const time = (iso: string) => formatAbsoluteTime(iso) ?? iso;

const words = (kind: string) => {
  const text = kind.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

function Measured({
  data,
  nameOf,
}: {
  data: Answer & { reconciliation: Reconciliation };
  nameOf: (netuid: number) => string;
}) {
  const { reconciliation: parts, coverage, benchmark, gains } = data;
  const exit = data.exit_estimate;
  const delegated = data.delegated_by_others;
  const line = data.points.flatMap((point) =>
    point.value_tao === null ? [] : [{ t: Date.parse(point.at), v: point.value_tao }],
  );
  const rewards =
    parts.pool_growth_tao + parts.root_claims_tao + parts.own_hotkey_tao + parts.auto_staked_tao;
  const subnet = <Row extends { netuid: number | null }>(): DataTableColumn<Row> => ({
    key: "netuid",
    label: "Subnet",
    kind: "link",
    value: (row) => row.netuid,
    format: (_, row) => (row.netuid === null ? "—" : nameOf(row.netuid)),
    href: (row) => (row.netuid === null ? undefined : `/subnets/${row.netuid}`),
  });
  const hotkey = <Row extends { hotkey: string | null }>(): DataTableColumn<Row> => ({
    key: "hotkey",
    label: "Validator",
    kind: "identifier",
    value: (row) => row.hotkey ?? "—",
    render: (row) => <AddressDisplay ss58={row.hotkey} compact fallback="—" />,
  });
  const positions: DataTableColumn<Position>[] = [
    subnet(),
    hotkey(),
    number("begin", "Beginning", (row) => row.begin_tao, fmtTao),
    number("end", "Ending", (row) => row.end_tao, fmtTao),
    number("rewards", "Rewards", (row) => row.rewards_tao),
    number("flow", "Net staked", (row) => row.net_flow_tao),
    number("market", "Price change", (row) => row.market_tao),
    number("unattributed", "Unattributed", (row) => row.unattributed_tao),
  ];
  const exposure: DataTableColumn<Point>[] = [
    block(),
    { key: "at", label: "Time", value: (row) => row.at, format: (_, row) => time(row.at) },
    number("value", "Value", (row) => row.value_tao, fmtTao),
    number("usd", "USD", (row) => row.value_usd, formatUsd),
    number("balance", "TAO balance", (row) => row.balance_tao, fmtTao),
    number("root", "Root", (row) => row.root_tao, fmtTao),
    number("alpha", "Subnets", (row) => row.alpha_tao, fmtTao),
    number("largest", "Largest subnet", (row) => row.largest_share, percent),
    {
      key: "gap",
      label: "Note",
      value: (row) => (row.unavailable ? words(row.unavailable) : ""),
    },
  ];
  const transactions: DataTableColumn<Transaction>[] = [
    block(),
    { key: "kind", label: "Movement", value: (row) => words(row.kind) },
    subnet(),
    number("tao", "TAO", (row) => row.tao),
    number("alpha", "Alpha", (row) => row.alpha, alpha),
    {
      key: "counterparty",
      label: "Other account",
      kind: "identifier",
      value: (row) => row.counterparty ?? "—",
      render: (row) => <AddressDisplay ss58={row.counterparty} compact fallback="—" />,
    },
    { key: "at", label: "Time", value: (row) => row.at, format: (_, row) => time(row.at) },
  ];
  const rewardColumns: DataTableColumn<Reward>[] = [
    { key: "to", label: "Through", value: (row) => row.to, format: (_, row) => time(row.to) },
    { key: "kind", label: "Reward", value: (row) => words(row.kind) },
    subnet(),
    hotkey(),
    number("alpha", "Alpha", (row) => row.alpha, alpha),
    number("tao", "TAO", (row) => row.tao),
  ];
  const gainColumns: DataTableColumn<Gain>[] = [
    subnet(),
    number("realized", "Realized", (row) => row.realized_tao),
    number("unrealized", "Unrealized", (row) => row.unrealized_tao),
    number("cost", "Cost", (row) => row.cost_tao, fmtTao),
    number("unpurchased", "Alpha without a cost", (row) => row.unpurchased_alpha, alpha),
    {
      key: "gap",
      label: "Note",
      value: (row) => (row.unavailable ? GAIN_GAPS[row.unavailable] : ""),
    },
  ];
  const listed = (shown: number, total: number | null) =>
    total !== null && total > shown
      ? `Newest ${formatNumber(shown)} of ${formatNumber(total)}`
      : null;

  return (
    <div className="space-y-3">
      {coverage ? (
        <p className="text-ink-muted" role="status">
          {formatAbsoluteTime(coverage.from)} to {formatAbsoluteTime(coverage.to)} · blocks{" "}
          {formatNumber(coverage.from_block)} to {formatNumber(coverage.to_block)}
          {coverage.truncated ? " · starts later than asked, where the records begin" : ""}
        </p>
      ) : null}
      <LineWithWindow
        points={line}
        window={{ from: line[0]?.t ?? 0, to: line.at(-1)?.t ?? 0 }}
        unit="TAO"
        formatValue={fmtCompactTao}
        ariaLabel="Account value in TAO"
        source="account-performance"
      />
      <FactStrip
        variant="grid"
        cells={[
          { label: "Beginning", value: fmtTao(parts.begin_tao, 4) },
          { label: "Ending", value: fmtTao(parts.end_tao, 4) },
          { label: "Rewards", value: fmtSignedTao(rewards) },
          { label: "Price change", value: fmtSignedTao(parts.market_tao) },
          { label: "Against holding TAO", value: fmtSignedTao(benchmark?.difference_tao) },
          { label: "Unexplained", value: fmtSignedTao(parts.residual_tao) },
        ]}
      />
      <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-2" aria-label="What changed the value">
        {COMPONENTS.map(([key, label]) => (
          <div className="flex flex-wrap justify-between gap-x-2" key={key}>
            <dt className="text-ink-muted">{label}</dt>
            <dd className="tabular-nums">{fmtSignedTao(parts[key])}</dd>
          </div>
        ))}
      </dl>
      <p>
        Unexplained is {percent(parts.residual_share)} of the value: what the public records do not
        account for.
      </p>
      {exit ? (
        <p>
          Estimated value if sold now · {exit.value_tao === null ? "—" : fmtTao(exit.value_tao, 4)}.
          This sells all of each subnet's stake at once, after pool fees and the price drop the sale
          causes, so it differs from the ending value above.
        </p>
      ) : null}
      {delegated ? (
        <p>
          Delegated by others · {fmtTao(delegated.delegated_tao, 4)}. It belongs to them and is in
          no figure here.
        </p>
      ) : null}
      <details>
        <summary className="mg-focus-ring min-h-11 cursor-pointer py-2">
          Positions by validator and subnet
        </summary>
        <DataTable
          rows={data.positions}
          columns={positions}
          rowKey={(row) => `${row.netuid}:${row.hotkey}`}
          caption="Positions by validator and subnet"
          captionHidden
          link={RouterLink}
          mobile="cards"
          pageSize={10}
          empty="No stake held in this window."
        />
      </details>
      <details>
        <summary className="mg-focus-ring min-h-11 cursor-pointer py-2">
          Value and exposure over time
        </summary>
        <DataTable
          rows={[...data.points].reverse()}
          columns={exposure}
          rowKey={(row) => String(row.block)}
          caption="Value and exposure over time"
          captionHidden
          link={RouterLink}
          mobile="cards"
          pageSize={10}
        />
      </details>
      {gains ? (
        <details>
          <summary className="mg-focus-ring min-h-11 cursor-pointer py-2">Gains by subnet</summary>
          <p>
            Purchased alpha, first in, first out. Alpha without a recorded cost is left out of both
            gains.
          </p>
          <DataTable
            rows={gains.subnets}
            columns={gainColumns}
            rowKey={(row) => String(row.netuid)}
            caption="Gains by subnet"
            captionHidden
            link={RouterLink}
            mobile="cards"
            pageSize={10}
            empty="No stake held in this window."
          />
        </details>
      ) : null}
      <details>
        <summary className="mg-focus-ring min-h-11 cursor-pointer py-2">Movements</summary>
        {listed(data.transactions.length, data.transaction_count)}
        <DataTable
          rows={data.transactions}
          columns={transactions}
          rowKey={(row) => `${row.block}:${row.event_index}`}
          caption="Account movements"
          captionHidden
          link={RouterLink}
          mobile="cards"
          pageSize={10}
          empty="Nothing moved in this window."
        />
      </details>
      <details>
        <summary className="mg-focus-ring min-h-11 cursor-pointer py-2">Rewards</summary>
        {listed(data.rewards.length, data.reward_count)}
        <DataTable
          rows={data.rewards}
          columns={rewardColumns}
          rowKey={(row) => `${row.to_block}:${row.kind}:${row.netuid}:${row.hotkey}`}
          caption="Account rewards"
          captionHidden
          link={RouterLink}
          mobile="cards"
          pageSize={10}
          empty="No rewards measured in this window."
        />
      </details>
    </div>
  );
}

/** Why an account's value changed, from its public records alone. */
export function AccountPerformance({
  ss58,
  nameOf,
}: {
  ss58: string;
  nameOf: (netuid: number) => string;
}) {
  const [period, setPeriod] = useState<PerformancePeriod>("30d");
  const query = useQuery({ ...accountPerformanceQuery(ss58, period), retry: 0 });
  const data = query.data?.data;
  return (
    <section aria-label="Performance" className="min-w-0 space-y-3 border-t border-rule pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Performance</h3>
        <RangeControl
          label="Performance window"
          options={periods}
          value={period}
          onChange={(value) => setPeriod(value)}
        />
      </div>
      {query.isPending ? (
        <LineWithWindow
          loading
          points={[]}
          window={{ from: 0, to: 0 }}
          unit="TAO"
          ariaLabel="Loading account value"
          source="account-performance"
        />
      ) : query.isError ? (
        <ErrorState
          error={query.error}
          onRetry={() => void query.refetch()}
          context="performance"
        />
      ) : data?.reconciliation ? (
        <Measured data={{ ...data, reconciliation: data.reconciliation }} nameOf={nameOf} />
      ) : (
        <p role="status">{data?.reason ? REASONS[data.reason] : "Performance unavailable"}</p>
      )}
    </section>
  );
}
