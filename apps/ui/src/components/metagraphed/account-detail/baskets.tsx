import { useQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  DataTable,
  FactStrip,
  type DataTableColumn,
  type FactCells,
} from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import {
  accountBalanceQuery,
  accountBasketClaimsQuery,
  accountBasketsQuery,
} from "@/lib/metagraphed/queries";
import { shortHash } from "@/lib/metagraphed/blocks";
import { eventKindLabel } from "@/lib/metagraphed/event-kinds";
import { formatAtomicAmount } from "@/lib/metagraphed/format";
import { atomicToWhole } from "@/lib/metagraphed/units";
import type { AccountBasketPosition, AccountEvent } from "@/lib/metagraphed/types";
import {
  accountBasketsNote,
  basketClaimsNote,
  fmtTao,
  rootClaimTotals,
} from "./account-detail-logic";

const tao = (units: string | null) => formatAtomicAmount(units, "τ");

const POSITION_COLUMNS: DataTableColumn<AccountBasketPosition>[] = [
  {
    key: "hotkey",
    label: "Validator",
    kind: "link",
    value: (row) => row.hotkey,
    format: (_, row) => shortHash(row.hotkey) ?? row.hotkey,
    href: (row) => `/validators/${row.hotkey}`,
  },
  {
    key: "value",
    label: "Value at NAV",
    kind: "number",
    sortable: true,
    value: (row) => atomicToWhole(row.value_tao),
    format: (_, row) => tao(row.value_tao),
  },
  {
    key: "spot",
    label: "At spot",
    kind: "number",
    value: (row) => atomicToWhole(row.spot_value_tao),
    format: (_, row) => tao(row.spot_value_tao),
  },
  {
    key: "accrued",
    label: "Accrued",
    kind: "number",
    value: (row) => atomicToWhole(row.accrued_tao),
    format: (_, row) => tao(row.accrued_tao),
  },
  {
    key: "redeemable",
    label: "Claimable now",
    kind: "number",
    sortable: true,
    value: (row) => atomicToWhole(row.redeemable_tao),
    format: (_, row) => tao(row.redeemable_tao),
  },
  {
    key: "forfeited",
    label: "Forfeited if claimed now",
    kind: "number",
    value: (row) => atomicToWhole(row.forfeited_tao_est),
    format: (_, row) => tao(row.forfeited_tao_est),
    demote: true,
  },
];

const CLAIM_COLUMNS: DataTableColumn<AccountEvent>[] = [
  { key: "observed_at", label: "When", kind: "time", value: (row) => row.observed_at ?? null },
  {
    key: "event_kind",
    label: "Claim",
    kind: "status",
    value: (row) => eventKindLabel(row.event_kind),
  },
  {
    key: "hotkey",
    label: "Validator",
    kind: "link",
    value: (row) => row.hotkey ?? "—",
    format: (_, row) => (row.hotkey ? (shortHash(row.hotkey) ?? row.hotkey) : "—"),
    href: (row) => (row.hotkey ? `/validators/${row.hotkey}` : undefined),
  },
  {
    key: "amount_tao",
    label: "Amount",
    kind: "number",
    value: (row) => row.amount_tao ?? null,
    format: (value) => (typeof value === "number" ? fmtTao(value, 4) : "—"),
  },
  {
    key: "block_number",
    label: "Event",
    kind: "link",
    value: (row) =>
      row.block_number == null
        ? "—"
        : row.event_index == null
          ? String(row.block_number)
          : `${row.block_number} · ${row.event_index}`,
    href: (row) =>
      row.block_number == null
        ? undefined
        : row.event_index == null
          ? `/blocks/${row.block_number}`
          : `/events/${row.block_number}/${row.event_index}`,
  },
];

/**
 * The account's Root claim (#12024): each validator basket it holds shares
 * of, read live from the runtime (`BetaBasketRuntimeApi`), with what claiming
 * now would redeem and forfeit, and its newest claim events from the indexed
 * Basket* stream. Claimable TAO is owed to the account, not held by it, so it
 * stands beside the balance instead of inside it, and the legacy per-subnet
 * Root claim read is not consulted.
 */
export function BasketsSection({ ss58 }: { ss58: string }) {
  const { ref, nearViewport } = useNearViewport("320px 0px");
  const baskets = useQuery({ ...accountBasketsQuery(ss58), enabled: nearViewport, retry: 0 });
  const claims = useQuery({ ...accountBasketClaimsQuery(ss58), enabled: nearViewport, retry: 0 });
  const balance = useQuery({ ...accountBalanceQuery(ss58), retry: 0 });
  const loading = nearViewport && baskets.isPending;
  const rows = loading || baskets.isError ? [] : (baskets.data?.data.positions ?? []);
  const totals = rootClaimTotals(rows);
  const missingClaimTotals =
    rows.length > 0 && (totals.redeemable === null || totals.forfeited === null);
  const claimRows = claims.data?.data?.claims ?? [];

  const cells: FactCells = [
    { label: "Claimable now", value: tao(totals.redeemable), loading },
    { label: "Forfeited if claimed now", value: tao(totals.forfeited), loading },
    {
      label: "Balance (free + reserved)",
      value: fmtTao(balance.data?.data.balance_tao ?? null, 4),
      loading: balance.isPending,
    },
  ];

  return (
    <AnalyticsSection
      id="baskets"
      name="Root claim"
      question="What the Root baskets owe this account and what claiming now would redeem. Claimable TAO is owed, not held: it is in neither the balance nor the root stake until a claim is made."
      visualRef={ref}
      visual={
        nearViewport && baskets.isError ? (
          <ErrorState
            error={baskets.error}
            onRetry={() => void baskets.refetch()}
            context="basket positions"
          />
        ) : rows.length > 0 ? (
          <DataTable
            rows={rows}
            columns={POSITION_COLUMNS}
            rowKey={(row) => row.hotkey}
            caption="Root basket positions and claim previews, live from the runtime"
            link={RouterLink}
            source="account-baskets"
            pageSize={10}
            mobile="scroll"
            dense
          />
        ) : null
      }
      after={
        claimRows.length > 0 ? (
          <DataTable
            rows={claimRows}
            columns={CLAIM_COLUMNS}
            rowKey={(row) => `${row.block_number}-${row.event_index}`}
            caption="Newest Root basket claims, from indexed events"
            link={RouterLink}
            source="account-basket-claims"
            pageSize={10}
            mobile="scroll"
            dense
          />
        ) : null
      }
      legend={rows.length > 0 || loading ? <FactStrip cells={cells} /> : null}
      empty={
        !nearViewport || loading || baskets.isError || rows.length > 0
          ? false
          : baskets.data?.data.block_number === null
            ? "The runtime did not answer; retry shortly."
            : "This account holds no Root basket position."
      }
      footnote={
        !nearViewport
          ? "basket positions · chain-direct"
          : loading
            ? "Loading basket positions"
            : baskets.isError
              ? "Basket positions unavailable"
              : [
                  accountBasketsNote(baskets.data?.data),
                  missingClaimTotals ? "Claim preview incomplete for this account" : null,
                  claims.isPending ? null : basketClaimsNote(claims.data?.data),
                ]
                  .filter(Boolean)
                  .join(" · ")
      }
    />
  );
}
