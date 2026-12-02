import { useQuery } from "@tanstack/react-query";
import { FactStrip, SectionHead } from "@jsonbored/ui-kit";
import { ErrorState } from "@/components/metagraphed/states";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { chainEconomicsQuery } from "@/lib/metagraphed/queries";
import { chainEconomicsFacts, chainEconomicsNote } from "./chain-hub-logic";

/**
 * The chain's economics as sampled at a block: issuance, stake, the block
 * emission, the TAO weight, the moving alpha and the beta baskets' root NAV
 * and trading switch. Evidence under Emission splits, beside the emission it
 * sizes. Nothing is fetched until the block nears the viewport.
 */
export function ChainEconomicsEvidence() {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(nearViewport ? ["/api/v1/chain/economics"] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...chainEconomicsQuery(),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const facts = loading ? [] : chainEconomicsFacts(data?.data.latest);

  return (
    <section
      id="chain-economics"
      className="mg-section-evidence"
      aria-labelledby="chain-economics-heading"
      ref={ref}
    >
      <SectionHead
        id="chain-economics-heading"
        name="Chain economics"
        question="How much TAO is issued and staked, what a block emits, and where the beta baskets stand."
      />
      {nearViewport && isError ? (
        <div className="mg-section-visual">
          <ErrorState error={error} onRetry={() => void refetch()} context="chain economics" />
        </div>
      ) : (
        facts.map((cells) => (
          <div className="mg-section-visual" key={cells[0].label}>
            <FactStrip cells={cells} />
          </div>
        ))
      )}
      <p className="mg-section-note">
        {!nearViewport
          ? "chain economics · chain-direct"
          : loading
            ? "Loading chain economics · chain-direct"
            : isError
              ? "chain-direct · retry the affected record above"
              : chainEconomicsNote(data?.data.latest)}
      </p>
    </section>
  );
}
