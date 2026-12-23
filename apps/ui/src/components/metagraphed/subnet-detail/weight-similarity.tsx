import { useQuery } from "@tanstack/react-query";
import { DataTable, SectionHead, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { subnetWeightSimilarityQuery } from "@/lib/metagraphed/queries";
import { shortHash } from "@/lib/metagraphed/blocks";
import { formatDecimal } from "@/lib/metagraphed/format";
import type { WeightSimilarityPair } from "@/lib/metagraphed/types";
import { weightSimilarityNote } from "./subnet-detail-logic";

const validatorLabel = (uid: number, hotkey: string | null) =>
  hotkey ? `${uid} · ${shortHash(hotkey) ?? hotkey}` : String(uid);

/**
 * How alike this subnet's validators weight the miners (#9391): the most
 * similar pairs of current mechanism-0 weight vectors. Evidence under Value
 * flow, beside the weight delegates. Nothing is fetched until the block nears
 * the viewport.
 */
export function WeightSimilarityEvidence({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(nearViewport ? [`/api/v1/subnets/${netuid}/weights/similarity`] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...subnetWeightSimilarityQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const rows = loading ? [] : (data?.data.pairs ?? []);

  const columns: DataTableColumn<WeightSimilarityPair>[] = [
    {
      key: "a",
      label: "Validator",
      kind: "link",
      value: (row) => row.uid_a,
      format: (_, row) => validatorLabel(row.uid_a, row.hotkey_a),
      href: (row) => (row.hotkey_a ? `/validators/${row.hotkey_a}` : `/subnets/${netuid}`),
    },
    {
      key: "b",
      label: "Most like",
      kind: "link",
      value: (row) => row.uid_b,
      format: (_, row) => validatorLabel(row.uid_b, row.hotkey_b),
      href: (row) => (row.hotkey_b ? `/validators/${row.hotkey_b}` : `/subnets/${netuid}`),
    },
    {
      key: "cosine",
      label: "Cosine",
      kind: "number",
      value: (row) => row.cosine,
      format: (_, row) => formatDecimal(row.cosine, 4),
    },
  ];

  return (
    <section
      id="weight-similarity"
      className="mg-section-evidence"
      aria-labelledby="weight-similarity-heading"
      ref={ref}
    >
      <SectionHead
        id="weight-similarity-heading"
        name="Weight similarity"
        question="Which validators weight the miners most alike."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="weight similarity" />
        </div>
      ) : rows.length > 0 ? (
        <div className="mg-section-visual">
          <DataTable
            rows={rows}
            columns={columns}
            rowKey={(row) => `${row.uid_a}:${row.uid_b}`}
            caption="Most similar validator weight vectors"
            link={RouterLink}
            source="weight-similarity"
            pageSize={10}
            mobile="scroll"
            dense
          />
        </div>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "weight similarity · state.weights"
          : loading
            ? "Loading weight similarity · state.weights"
            : isError
              ? "state.weights · retry the affected record above"
              : weightSimilarityNote(data?.data)}
      </p>
    </section>
  );
}
