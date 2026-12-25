import { useQuery } from "@tanstack/react-query";
import { AnalyticsSection, DataTable, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { shortHash } from "@/lib/metagraphed/blocks";
import { formatAmount, formatDecimal } from "@/lib/metagraphed/format";
import { subnetCollateralQuery } from "@/lib/metagraphed/queries";
import type { SubnetCollateral } from "@/lib/metagraphed/types";
import { collateralNote } from "./subnet-detail-logic";

type Lock = SubnetCollateral["entries"][number];

const alpha = (value: unknown) => formatAmount(typeof value === "number" ? value : null, "α");

const COLUMNS: DataTableColumn<Lock>[] = [
  {
    key: "hotkey",
    label: "Miner",
    kind: "link",
    lead: true,
    value: (row) => row.hotkey,
    format: (_, row) => shortHash(row.hotkey) ?? row.hotkey,
    href: (row) => `/accounts/${row.hotkey}`,
  },
  {
    key: "coldkey",
    label: "Owner",
    kind: "link",
    value: (row) => row.coldkey,
    format: (_, row) => shortHash(row.coldkey) ?? row.coldkey,
    href: (row) => `/accounts/${row.coldkey}`,
  },
  {
    key: "locked",
    label: "Locked",
    kind: "number",
    sortable: true,
    definition: "Stake on the miner that cannot be withdrawn yet.",
    value: (row) => row.locked_alpha,
    format: alpha,
  },
  {
    key: "floor",
    label: "Floor",
    kind: "number",
    sortable: true,
    definition: "The amount the miner chose to keep locked.",
    value: (row) => row.min_locked_alpha,
    format: alpha,
  },
  {
    key: "earned",
    label: "Earned",
    kind: "number",
    sortable: true,
    definition: "Emission earned since the collateral was locked.",
    value: (row) => row.earned_alpha,
    format: alpha,
  },
  {
    key: "drain",
    label: "Released per α earned",
    kind: "number",
    sortable: true,
    value: (row) => row.drain_ratio,
    format: (value) => (typeof value === "number" ? formatDecimal(value, 2) : "—"),
  },
];

/** The registration collateral miners hold on the subnet, largest lock first. */
export function CollateralSection({ netuid }: { netuid: number }) {
  const query = useQuery({ ...subnetCollateralQuery(netuid), retry: 0 });
  const data = query.data?.data;
  return (
    <AnalyticsSection
      id="collateral"
      name="Collateral"
      question="What miners have locked to register, released as they earn."
      visual={
        <DataTable
          rows={data?.entries ?? []}
          columns={COLUMNS}
          rowKey={(row) => `${row.hotkey}:${row.coldkey}`}
          caption={`SN${netuid} miner collateral`}
          captionCount={data?.entry_count ?? null}
          link={RouterLink}
          loading={query.isPending}
          error={
            query.isError ? (
              <ErrorState
                error={query.error}
                onRetry={() => void query.refetch()}
                context="miner collateral"
              />
            ) : undefined
          }
          empty={
            data?.entry_count === 0
              ? "No miner holds collateral on this subnet."
              : "Miner collateral could not be read."
          }
          pageSize={25}
          mobile="cards"
          source={`sn-${netuid}-collateral`}
        />
      }
      footnote={collateralNote(data)}
    />
  );
}
