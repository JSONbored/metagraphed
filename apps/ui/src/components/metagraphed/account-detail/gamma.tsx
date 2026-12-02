import { useQuery } from "@tanstack/react-query";
import { AnalyticsSection, DataTable, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { accountGammaQuery } from "@/lib/metagraphed/queries";
import { shortHash } from "@/lib/metagraphed/blocks";
import { atomicToWhole } from "@/lib/metagraphed/units";
import {
  accountGammaNote,
  accountGammaRows,
  gammaRowAmount,
  type GammaRow,
} from "./account-detail-logic";

/**
 * Section 6 -- the account's gamma: the deposits it owns or is the hotkey of
 * (`SubtensorModule.GammaDeposits`) and the spend totals it made or received
 * as a service (`GammaSpent`), read as US dollars. The other party links to
 * its own page.
 */
export function GammaSection({
  ss58,
  nameOf,
}: {
  ss58: string;
  nameOf: (netuid: number) => string;
}) {
  const { ref, nearViewport } = useNearViewport("320px 0px");
  const gamma = useQuery({ ...accountGammaQuery(ss58), enabled: nearViewport, retry: 0 });
  const loading = nearViewport && gamma.isPending;
  const rows = loading || gamma.isError ? [] : accountGammaRows(gamma.data?.data);

  const columns: DataTableColumn<GammaRow>[] = [
    { key: "role", label: "Part", kind: "text", value: (row) => row.role },
    {
      key: "counterpart",
      label: "With",
      kind: "link",
      value: (row) => row.counterpart,
      format: (_, row) => shortHash(row.counterpart) ?? row.counterpart,
      href: (row) => `/accounts/${row.counterpart}`,
    },
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => nameOf(row.netuid),
      href: (row) => `/subnets/${row.netuid}`,
    },
    {
      key: "amount",
      label: "Gamma",
      kind: "number",
      sortable: true,
      value: (row) => atomicToWhole(row.amount),
      format: (_, row) => gammaRowAmount(row),
    },
  ];

  return (
    <AnalyticsSection
      id="gamma"
      name="Gamma"
      question="The gamma this account holds on deposit, has spent, and was paid as a service."
      visualRef={ref}
      visual={
        nearViewport && gamma.isError ? (
          <ErrorState
            error={gamma.error}
            onRetry={() => void gamma.refetch()}
            context="gamma deposits and spends"
          />
        ) : rows.length > 0 ? (
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(row) => row.key}
            caption="Gamma deposits, then spend totals"
            link={RouterLink}
            source="account-gamma"
            pageSize={10}
            mobile="scroll"
            dense
          />
        ) : null
      }
      empty={
        !nearViewport || loading || gamma.isError || rows.length > 0
          ? false
          : "No gamma deposit or spend recorded for this account."
      }
      footnote={
        !nearViewport
          ? "gamma deposits and spends · chain-direct"
          : loading
            ? "Loading gamma"
            : gamma.isError
              ? "Gamma unavailable"
              : accountGammaNote(gamma.data?.data)
      }
    />
  );
}
