import { useQuery } from "@tanstack/react-query";
import { DataTable, SectionHead, type DataTableColumn } from "@jsonbored/ui-kit";
import { subnetBasketsQuery } from "@/lib/metagraphed/queries";
import { formatAtomicAmount } from "@/lib/metagraphed/format";
import { atomicToWhole } from "@/lib/metagraphed/units";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import type { SubnetHeldBasket } from "@/lib/metagraphed/types";
import { basketsNote } from "./subnet-detail-logic";

const COLUMNS: DataTableColumn<SubnetHeldBasket>[] = [
  {
    key: "hotkey",
    label: "Validator",
    kind: "link",
    value: (row) => row.hotkey,
    href: (row) => `/validators/${row.hotkey}`,
  },
  {
    key: "spot",
    label: "Holding at spot",
    kind: "number",
    sortable: true,
    value: (row) => atomicToWhole(row.spot_value_rao),
    format: (_, row) => formatAtomicAmount(row.spot_value_rao, "τ"),
  },
  {
    key: "realizable",
    label: "Realizable",
    kind: "number",
    value: (row) => atomicToWhole(row.realizable_value_rao),
    format: (_, row) => formatAtomicAmount(row.realizable_value_rao, "τ"),
  },
  {
    key: "fund",
    label: "Fund NAV",
    kind: "number",
    value: (row) => atomicToWhole(row.fund_spot_nav_rao),
    format: (_, row) => formatAtomicAmount(row.fund_spot_nav_rao, "τ"),
    demote: true,
  },
];

/**
 * The Root basket funds holding this subnet (#12021), read from the newest
 * holdings capture. Funds targeting it are a separate list the note counts:
 * a target is never inferred from a holding. Nothing is fetched until the
 * block nears the viewport.
 */
export function BasketsEvidence({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(nearViewport ? [`/api/v1/subnets/${netuid}/baskets`] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...subnetBasketsQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const rows = loading ? [] : (data?.data.held ?? []);

  return (
    <section
      id="baskets"
      className="mg-section-evidence"
      aria-labelledby="baskets-heading"
      ref={ref}
    >
      <SectionHead
        id="baskets-heading"
        name="Root baskets"
        question="The validator baskets that hold this subnet, and how much."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="root baskets" />
        </div>
      ) : rows.length > 0 ? (
        <div className="mg-section-visual">
          <DataTable
            rows={rows}
            columns={COLUMNS}
            rowKey={(row) => row.hotkey}
            caption={`Root baskets holding subnet ${netuid}`}
            source={`sn-${netuid}-baskets`}
            link={RouterLink}
            pageSize={10}
            mobile="scroll"
            dense
          />
        </div>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "root baskets · chain-direct"
          : loading
            ? "Loading root baskets · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : basketsNote(data?.data)}
      </p>
    </section>
  );
}
