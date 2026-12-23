import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AnalyticsPage,
  EntityHero,
  FactSentence,
  Raw,
  SectionHead,
  type FactCells,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { verifiedPipeline } from "@/components/metagraphed/chain-hub/chain-hub-logic";
import { ChainEconomicsEvidence } from "@/components/metagraphed/chain-hub/economics";
import { GammaDetails } from "@/components/metagraphed/chain-hub/gamma";
import { ChainLendingEvidence } from "@/components/metagraphed/chain-hub/lending";
import {
  ChainHoldersEvidence,
  ChainYieldEvidence,
} from "@/components/metagraphed/chain-hub/ownership";
import { PoolTaxEvidence } from "@/components/metagraphed/chain-hub/pool-tax";
import { ChainSupplyEvidence } from "@/components/metagraphed/chain-hub/supply";
import { ChainNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { ErrorState } from "@/components/metagraphed/states";
import { metagraphedQueryInvalidationTarget } from "@/hooks/use-api-base";
import { useHashAnchor } from "@/hooks/use-hash-anchor";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useSubnetNames } from "@/hooks/use-subnet-names";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { API_BASE } from "@/lib/metagraphed/config";
import { formatAmount, formatCompactUsd, formatUsd } from "@/lib/metagraphed/format";
import { chainTokenomicsQuery, emissionPipelineQuery } from "@/lib/metagraphed/queries";

const SECTIONS = [
  { id: "chain-supply", name: "Supply" },
  { id: "chain-yield", name: "Yield" },
  { id: "chain-holders", name: "Ownership" },
  { id: "pool-tax", name: "Pool tax" },
  { id: "lending", name: "Lending" },
  { id: "chain-economics", name: "Stake and baskets" },
  { id: "gamma-details", name: "Gamma" },
] as const;

const API_PATHS = [
  "/api/v1/chain/tokenomics",
  "/api/v1/chain/yield",
  "/api/v1/chain/holders",
  "/api/v1/chain/emission-pipeline",
  "/api/v1/chain/economics",
  "/api/v1/chain/gamma",
  "/api/v1/gamma/deposits",
  "/api/v1/gamma/spends",
];

function ApiSources() {
  useRegisterApiSource(API_PATHS);
  return null;
}

/** The pool tax and the lending settings, both read from one finalized state. */
function FinalizedSettings() {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  const pipeline = useQuery({ ...emissionPipelineQuery(), enabled: nearViewport, retry: 0 });
  const state = pipeline.isError ? undefined : verifiedPipeline(pipeline.data?.data)?.chain_state;
  return (
    <>
      <section
        id="pool-tax"
        className="mg-section-evidence"
        aria-labelledby="pool-tax-heading"
        ref={ref}
      >
        <SectionHead
          id="pool-tax-heading"
          name="Pool tax"
          question="What the chain takes from subnet pools each year."
        />
        {pipeline.isError ? (
          <ErrorState
            error={pipeline.error}
            onRetry={() => void pipeline.refetch()}
            context="the finalized chain settings"
          />
        ) : (
          <PoolTaxEvidence pending={pipeline.isPending} state={state} />
        )}
      </section>
      <ChainLendingEvidence pending={pipeline.isPending} state={state} />
    </>
  );
}

export function ChainEconomicsPage() {
  useHashAnchor();
  const queryClient = useQueryClient();
  const nameOf = useSubnetNames();
  const tokenomics = useQuery({ ...chainTokenomicsQuery(), retry: 0 });
  const supply = tokenomics.data?.data;
  const loading = tokenomics.isPending;
  const cells: FactCells = [
    { label: "TAO price", value: formatUsd(supply?.usd_per_tao), loading },
    { label: "Value of issued TAO", value: formatCompactUsd(supply?.issued_value_usd), loading },
    { label: "Root stake", value: formatAmount(supply?.root_stake_tao ?? null, "τ"), loading },
    {
      label: "In subnet pools",
      value: formatAmount(supply?.holdings?.subnet_reserves_tao ?? null, "τ"),
      loading,
    },
  ];
  const rawRows: RawRow[] = API_PATHS.map((path) => ({
    label: path.replace("/api/v1/", ""),
    value: `${API_BASE}${path}`,
    href: `${API_BASE}${path}`,
  }));

  return (
    <AppShell>
      <ApiSources />
      <AnalyticsPage
        sections={SECTIONS}
        hero={
          <>
            <EntityHero
              className="mg-hero--entity"
              crumbs={[{ label: "Chain", href: "/chain" }, { label: "Economics" }]}
              name="Chain economics"
              sentence={
                <FactSentence>
                  How much TAO exists, what stake earns, and the settings that move both.
                </FactSentence>
              }
              cells={cells}
              live={{
                updatedAt: supply?.captured_at ?? null,
                source: "chain-direct",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
            <ChainNavigation inline />
          </>
        }
      >
        <ChainSupplyEvidence />
        <ChainYieldEvidence />
        <ChainHoldersEvidence nameOf={nameOf} />
        <FinalizedSettings />
        <ChainEconomicsEvidence />
        <GammaDetails nameOf={nameOf} />
        <Raw rows={rawRows} title="Chain economics API" />
      </AnalyticsPage>
    </AppShell>
  );
}
