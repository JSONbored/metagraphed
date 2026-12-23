import { useQuery } from "@tanstack/react-query";
import { FactStrip, SectionHead, type FactCells } from "@jsonbored/ui-kit";
import {
  emissionPipelineQuery,
  subnetAlphaAssetsQuery,
  subnetPoolQuery,
  subnetSwapQuery,
  subnetSwapQuoteQuery,
} from "@/lib/metagraphed/queries";
import {
  formatAtomicAmount,
  formatNumber,
  formatPct,
  formatSignificantPct,
} from "@/lib/metagraphed/format";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { PoolTaxEvidence } from "../chain-hub/pool-tax";
import { verifiedPipeline } from "../chain-hub/chain-hub-logic";
import { ErrorState } from "@/components/metagraphed/states";
import { LendingRates } from "./lending-rates";
import { PoolRuntime } from "./pool-runtime";
import {
  ONE_WHOLE_RAW,
  poolFlowFacts,
  poolFlowNote,
  poolNote,
  poolReserveCells,
  stakerYieldShare,
  swapFeeShare,
  swapQuoteFacts,
  swapQuoteNote,
} from "./subnet-detail-logic";

/**
 * What stands behind the price: the subnet's balancer pool (`Swap.Balancer*`,
 * `Swap.FeeRate`) and its alpha accounting (`AlphaAssets.*`) -- how much TAO
 * and alpha the pool holds, the fee it keeps, and how much alpha has been
 * issued, burned and recycled.
 *
 * Evidence under Momentum, beside the price it explains, not an eighth page
 * question. Each capture declines on its own: a reading the chain has not
 * yet given renders as not captured, never as an empty pool or a zero
 * issuance. Nothing is fetched until the block nears the viewport.
 */
export function PoolEvidence({
  netuid,
  stakerYieldBps,
}: {
  netuid: number;
  /** `SubnetStakerYieldEma` from the page's economics row, basis points a year. */
  stakerYieldBps?: number | null;
}) {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(
    nearViewport
      ? [
          ...(netuid > 0 ? ["/api/v1/chain/emission-pipeline"] : []),
          `/api/v1/subnets/${netuid}/swap`,
          `/api/v1/subnets/${netuid}/alpha-assets`,
          `/api/v1/subnets/${netuid}/pool`,
          `/api/v1/subnets/${netuid}/swap-quote`,
          ...(netuid > 0 ? [`/api/v1/subnets/${netuid}/lending`] : []),
        ]
      : [],
  );
  // What staking one TAO and unstaking one alpha would fetch, simulated by the
  // runtime at the finalized head.
  const stakeQuote = useQuery({
    ...subnetSwapQuoteQuery(netuid, "tao_for_alpha", ONE_WHOLE_RAW),
    enabled: nearViewport,
    retry: 0,
  });
  const unstakeQuote = useQuery({
    ...subnetSwapQuoteQuery(netuid, "alpha_for_tao", ONE_WHOLE_RAW),
    enabled: nearViewport,
    retry: 0,
  });
  const swap = useQuery({ ...subnetSwapQuery(netuid), enabled: nearViewport, retry: 0 });
  const assets = useQuery({ ...subnetAlphaAssetsQuery(netuid), enabled: nearViewport, retry: 0 });
  // The pool's emission and flow storage, sampled at chain blocks.
  const sampled = useQuery({ ...subnetPoolQuery(netuid), enabled: nearViewport, retry: 0 });
  const emission = useQuery({
    ...emissionPipelineQuery(),
    enabled: nearViewport && netuid > 0,
    retry: 0,
  });
  const pipeline = emission.isError ? null : verifiedPipeline(emission.data?.data);
  const subnet = pipeline?.subnets.find((row) => row.netuid === netuid);
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || swap.isPending || assets.isPending);
  const pool = loading || swap.isError ? null : (swap.data?.data.swap ?? null);
  // What the pool holds is the subnet's own reserves (`SubnetTAO`,
  // `SubnetAlphaIn`), the pair its price is the ratio of. The balancer's
  // `BalancerTaoReservoir`/`BalancerAlphaReservoir` read zero on every subnet
  // and are not the pool's holdings, so they are not shown as such.
  const reserves = poolReserveCells(loading ? null : sampled.data?.data.latest);
  const accounting = loading ? null : (assets.data?.data.alpha_assets ?? null);

  const poolCells: FactCells | null =
    nearViewport && !loading
      ? [
          ...reserves,
          {
            label: "Swap fee",
            value: (
              <span
                title={
                  pool?.fee_rate == null
                    ? undefined
                    : `Swap.FeeRate ${formatNumber(pool.fee_rate)} of 65,535`
                }
              >
                {formatPct(swapFeeShare(pool?.fee_rate ?? null), 2)}
              </span>
            ),
          },
          {
            label: "Staker yield",
            value: (
              <span title="SubtensorModule.SubnetStakerYieldEma · trailing, a year, after validator take">
                {formatSignificantPct(stakerYieldShare(stakerYieldBps))}
              </span>
            ),
          },
        ]
      : null;
  const accountingCells: FactCells | null = accounting
    ? [
        { label: "Alpha issued", value: formatAtomicAmount(accounting.total_issuance, "α") },
        { label: "Alpha burned", value: formatAtomicAmount(accounting.burned, "α") },
        { label: "Alpha recycled", value: formatAtomicAmount(accounting.recycled, "α") },
      ]
    : null;
  const flowFacts = loading ? [] : poolFlowFacts(sampled.data?.data.latest);
  const quoteCells = loading
    ? null
    : swapQuoteFacts(stakeQuote.data?.data, unstakeQuote.data?.data);
  const failed = nearViewport && (swap.isError || assets.isError || sampled.isError);

  return (
    <section id="pool" className="mg-section-evidence" aria-labelledby="pool-heading" ref={ref}>
      <SectionHead
        id="pool-heading"
        name="Pool"
        question="What the subnet's pool holds, the fee it keeps, what its stakers have been earning, and how much alpha has been issued, burned and recycled."
      />
      {nearViewport && swap.isError ? (
        <div className="mg-section-visual">
          <ErrorState error={swap.error} onRetry={() => void swap.refetch()} context="pool state" />
        </div>
      ) : null}
      {poolCells ? (
        <div className="mg-section-visual">
          <FactStrip cells={poolCells} />
        </div>
      ) : null}
      {nearViewport && netuid > 0 ? (
        <>
          <PoolRuntime pipeline={pipeline} subnet={subnet} pending={emission.isPending} />
          <PoolTaxEvidence
            netuid={netuid}
            pending={emission.isPending}
            state={pipeline?.chain_state}
            pendingTax={subnet?.pending_pool_tax}
          />
          <LendingRates netuid={netuid} />
        </>
      ) : null}
      {nearViewport && assets.isError ? (
        <div className="mg-section-visual">
          <ErrorState
            error={assets.error}
            onRetry={() => void assets.refetch()}
            context="alpha accounting"
          />
        </div>
      ) : accountingCells ? (
        <div className="mg-section-visual">
          <FactStrip cells={accountingCells} />
        </div>
      ) : null}
      {nearViewport && sampled.isError ? (
        <div className="mg-section-visual">
          <ErrorState
            error={sampled.error}
            onRetry={() => void sampled.refetch()}
            context="pool emission and flow"
          />
        </div>
      ) : (
        flowFacts.map((cells) => (
          <div className="mg-section-visual" key={cells[0].label}>
            <FactStrip cells={cells} />
          </div>
        ))
      )}
      {quoteCells ? (
        <div className="mg-section-visual">
          <FactStrip cells={quoteCells} />
          <p className="mg-section-note">{swapQuoteNote(stakeQuote.data?.data)}</p>
        </div>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "pool and alpha accounting · chain-direct"
          : loading
            ? "Loading pool and alpha accounting · chain-direct"
            : failed
              ? "chain-direct · retry the affected record above"
              : `${poolNote(pool, accounting)} · ${poolFlowNote(sampled.data?.data.latest)}`}
      </p>
    </section>
  );
}
