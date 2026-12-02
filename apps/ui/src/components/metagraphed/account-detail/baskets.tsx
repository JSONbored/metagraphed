import { useQuery } from "@tanstack/react-query";
import { AnalyticsSection, DataTable, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { accountBasketsQuery } from "@/lib/metagraphed/queries";
import { shortHash } from "@/lib/metagraphed/blocks";
import { formatAtomicAmount } from "@/lib/metagraphed/format";
import { atomicToWhole } from "@/lib/metagraphed/units";
import type { AccountBasketPosition } from "@/lib/metagraphed/types";
import { accountBasketsNote } from "./account-detail-logic";

/**
 * The account's Root basket positions, read live from the runtime
 * (`BetaBasketRuntimeApi`): each validator's basket it holds shares of, their
 * value at NAV and at spot, and what claiming it would redeem now. The
 * validator links to its own page.
 */
export function BasketsSection({ ss58 }: { ss58: string }) {
  const { ref, nearViewport } = useNearViewport("320px 0px");
  const baskets = useQuery({ ...accountBasketsQuery(ss58), enabled: nearViewport, retry: 0 });
  const loading = nearViewport && baskets.isPending;
  const rows = loading || baskets.isError ? [] : (baskets.data?.data.positions ?? []);

  const columns: DataTableColumn<AccountBasketPosition>[] = [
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
      label: "Value",
      kind: "number",
      sortable: true,
      value: (row) => atomicToWhole(row.value_tao),
      format: (_, row) => formatAtomicAmount(row.value_tao, "τ"),
    },
    {
      key: "spot",
      label: "At spot",
      kind: "number",
      value: (row) => atomicToWhole(row.spot_value_tao),
      format: (_, row) => formatAtomicAmount(row.spot_value_tao, "τ"),
    },
    {
      key: "redeemable",
      label: "Claimable now",
      kind: "number",
      value: (row) => atomicToWhole(row.redeemable_tao),
      format: (_, row) => formatAtomicAmount(row.redeemable_tao, "τ"),
    },
  ];

  return (
    <AnalyticsSection
      id="baskets"
      name="Baskets"
      question="The Root baskets this account holds shares of, and what claiming them would redeem now."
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
            columns={columns}
            rowKey={(row) => row.hotkey}
            caption="Root basket positions, live from the runtime"
            link={RouterLink}
            source="account-baskets"
            pageSize={10}
            mobile="scroll"
            dense
          />
        ) : null
      }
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
              : accountBasketsNote(baskets.data?.data)
      }
    />
  );
}
