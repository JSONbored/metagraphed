import { useQuery } from "@tanstack/react-query";
import {
  CompositionBreakdown,
  DataTable,
  FactStrip,
  SectionHead,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import { ErrorState } from "@/components/metagraphed/states";
import { RouterLink } from "@/components/metagraphed/router-link";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { formatAmount } from "@/lib/metagraphed/format";
import { chainTokenomicsQuery } from "@/lib/metagraphed/queries";
import {
  halvingRows,
  removalNote,
  supplyFacts,
  supplyNote,
  supplySegments,
  type HalvingRow,
} from "./chain-hub-logic";

const tao = (value: unknown) => formatAmount(typeof value === "number" ? value : null, "τ");

const HALVING_COLUMNS: DataTableColumn<HalvingRow>[] = [
  { key: "halving", label: "Halving", kind: "number", value: (row) => row.halving },
  {
    key: "starts",
    label: "Begins at issuance",
    kind: "number",
    value: (row) => row.starts_at_issuance_tao,
    format: tao,
  },
  {
    key: "block",
    label: "Per block",
    kind: "number",
    value: (row) => row.block_emission_tao,
    format: tao,
  },
  {
    key: "day",
    label: "Per day",
    kind: "number",
    value: (row) => row.daily_emission_tao,
    format: tao,
  },
  { key: "status", label: "Status", kind: "status", value: (row) => row.status },
];

/**
 * TAO's supply and halving schedule: what is issued against the 21M the curve
 * approaches, what a block emits now, how much is in reserves, and when the
 * next halving can come. Evidence under Emission, which ranks where each
 * block's emission goes; this says how large that emission is and how it
 * shrinks. Nothing is fetched until the block nears the viewport, and
 * nothing but its heading renders before its answer arrives.
 */
export function ChainSupplyEvidence() {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(nearViewport ? ["/api/v1/chain/tokenomics"] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...chainTokenomicsQuery(),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const tokenomics = !nearViewport || loading ? null : (data?.data ?? null);
  const facts = supplyFacts(tokenomics);
  const segments = supplySegments(tokenomics);
  const rows = halvingRows(tokenomics);
  const removal = tokenomics && removalNote(tokenomics);

  return (
    <section
      id="chain-supply"
      className="mg-section-evidence"
      aria-labelledby="chain-supply-heading"
      ref={ref}
    >
      <SectionHead
        id="chain-supply-heading"
        name="Supply and halving"
        question="How much TAO is issued, what a block emits now, and when the next halving can come."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="TAO supply" />
        </div>
      ) : tokenomics ? (
        <>
          {facts.map((cells) => (
            <div className="mg-section-visual" key={cells[0].label}>
              <FactStrip cells={cells} />
            </div>
          ))}
          {removal && (
            <p className="mg-section-note wrap-anywhere">
              <strong>TAO removal</strong> · {removal}
            </p>
          )}
          {segments.length > 0 ? (
            <div className="mg-section-visual">
              <CompositionBreakdown
                segments={segments}
                formatValue={tao}
                legendCols={4}
                ariaLabel="TAO issuance, pool reserves and unissued supply"
                source="chain-supply"
              />
            </div>
          ) : null}
          <div className="mg-section-visual">
            <DataTable
              rows={rows}
              columns={HALVING_COLUMNS}
              rowKey={(row) => String(row.halving)}
              caption="TAO's halving schedule"
              link={RouterLink}
              source="chain-halvings"
              mobile="cards"
              dense
              storageKey="chain-halvings-columns"
            />
          </div>
        </>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "TAO supply and halving schedule · chain-direct"
          : loading
            ? "Loading TAO supply · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : supplyNote(tokenomics)}
      </p>
    </section>
  );
}
