import { useQuery } from "@tanstack/react-query";
import { DataTable, SectionHead, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { subnetWeightDelegatesQuery } from "@/lib/metagraphed/queries";
import { shortHash } from "@/lib/metagraphed/blocks";
import { formatNumber } from "@/lib/metagraphed/format";
import type { WeightDelegate } from "@/lib/metagraphed/types";
import { weightDelegatesNote } from "./subnet-detail-logic";

/**
 * Which validators on this subnet let another hotkey set their weights, per
 * mechanism (`SubtensorModule.MechWeightDelegate`, runtime spec 497). Evidence
 * under Value flow, beside the mechanisms whose weights it moves. Nothing is
 * fetched until the block nears the viewport.
 */
export function WeightDelegatesEvidence({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(nearViewport ? [`/api/v1/subnets/${netuid}/weight-delegates`] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...subnetWeightDelegatesQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const rows = loading ? [] : (data?.data.delegates ?? []);

  const columns: DataTableColumn<WeightDelegate>[] = [
    {
      key: "hotkey",
      label: "Validator",
      kind: "link",
      value: (row) => row.hotkey,
      format: (_, row) => shortHash(row.hotkey) ?? row.hotkey,
      href: (row) => `/validators/${row.hotkey}`,
    },
    {
      key: "delegate",
      label: "Sets weights",
      kind: "link",
      value: (row) => row.delegate,
      format: (_, row) => shortHash(row.delegate) ?? row.delegate,
      href: (row) => `/accounts/${row.delegate}`,
    },
    { key: "mechanism", label: "Mechanism", kind: "number", value: (row) => row.mechanism },
    {
      key: "since_block",
      label: "Since block",
      kind: "number",
      value: (row) => row.since_block,
      format: (_, row) => formatNumber(row.since_block),
    },
  ];

  return (
    <section
      id="weight-delegates"
      className="mg-section-evidence"
      aria-labelledby="weight-delegates-heading"
      ref={ref}
    >
      <SectionHead
        id="weight-delegates-heading"
        name="Weight delegates"
        question="Which validators let another hotkey set their weights, and on which mechanism."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="weight delegates" />
        </div>
      ) : rows.length > 0 ? (
        <div className="mg-section-visual">
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(row) => `${row.mechanism}:${row.hotkey}`}
            caption="Weight delegations by mechanism"
            link={RouterLink}
            source="weight-delegates"
            pageSize={10}
            mobile="scroll"
            dense
          />
        </div>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "weight delegates · chain-direct"
          : loading
            ? "Loading weight delegates · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : weightDelegatesNote(data?.data)}
      </p>
    </section>
  );
}
