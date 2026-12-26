import { useQuery } from "@tanstack/react-query";
import { DataTable, SectionHead, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { subnetWeightCommitsQuery } from "@/lib/metagraphed/queries";
import { shortHash } from "@/lib/metagraphed/blocks";
import { formatNumber } from "@/lib/metagraphed/format";
import type { SubnetWeightCommits } from "@/lib/metagraphed/types";
import { weightCommitsNote } from "./subnet-detail-logic";

type WeightCommit = SubnetWeightCommits["commits"][number];

const blockLabel = (value: unknown) => formatNumber(typeof value === "number" ? value : null);

/**
 * The weights validators have committed and the chain has not cleared, per
 * mechanism. Evidence beside the weights they will become. Nothing is fetched
 * until the block nears the viewport.
 */
export function WeightCommitsEvidence({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(nearViewport ? [`/api/v1/subnets/${netuid}/weight-commits`] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...subnetWeightCommitsQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const rows = loading ? [] : (data?.data.commits ?? []);

  const columns: DataTableColumn<WeightCommit>[] = [
    {
      key: "hotkey",
      label: "Validator",
      kind: "link",
      value: (row) => row.hotkey,
      format: (_, row) => shortHash(row.hotkey) ?? row.hotkey,
      href: (row) => `/validators/${row.hotkey}`,
    },
    {
      key: "kind",
      label: "Opened by",
      kind: "text",
      definition: "The validator reveals a hash itself; the chain opens a timelocked commit.",
      value: (row) => (row.kind === "hash" ? "Validator" : "Chain"),
    },
    { key: "mechanism", label: "Mechanism", kind: "number", value: (row) => row.mechanism },
    {
      key: "commit_block",
      label: "Committed at",
      kind: "number",
      sortable: true,
      value: (row) => row.commit_block,
      format: blockLabel,
    },
    {
      key: "commit_epoch",
      label: "Epoch",
      kind: "number",
      sortable: true,
      value: (row) => row.commit_epoch,
      format: blockLabel,
    },
    {
      key: "reveal_round",
      label: "Opens at round",
      kind: "number",
      definition: "The drand round a timelocked commit opens at.",
      value: (row) => row.reveal_round,
      format: blockLabel,
    },
  ];

  return (
    <section
      id="weight-commits"
      className="mg-section-evidence"
      aria-labelledby="weight-commits-heading"
      ref={ref}
    >
      <SectionHead
        id="weight-commits-heading"
        name="Weight commits"
        question="Which weights are committed but still hidden, and when they open."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="weight commits" />
        </div>
      ) : rows.length > 0 ? (
        <div className="mg-section-visual">
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(row) =>
              `${row.mechanism}:${row.hotkey}:${row.commit_epoch}:${row.commit_hash ?? row.commit_block ?? row.reveal_round}`
            }
            caption="Weight commits held, newest first"
            link={RouterLink}
            source="weight-commits"
            pageSize={10}
            mobile="scroll"
            dense
          />
        </div>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "weight commits · chain-direct"
          : loading
            ? "Loading weight commits · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : weightCommitsNote(data?.data)}
      </p>
    </section>
  );
}
