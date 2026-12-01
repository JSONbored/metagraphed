import { useQuery } from "@tanstack/react-query";
import { FactStrip, LineWithWindow, SectionHead, type FactCells } from "@jsonbored/ui-kit";
import { subnetGammaHistoryQuery, subnetGammaQuery } from "@/lib/metagraphed/queries";
import {
  formatAbsoluteTime,
  formatAtomicAmount,
  formatTaoPerAlpha,
} from "@/lib/metagraphed/format";
import { u64f64ToNumber } from "@/lib/metagraphed/units";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { ErrorState } from "@/components/metagraphed/states";
import { gammaNote, gammaPricePoints } from "./subnet-detail-logic";

const captureTime = (t: number) => formatAbsoluteTime(new Date(t).toISOString()) ?? "";

/**
 * The subnet's gamma state (`SubtensorModule.SubnetGamma*`): the highest price
 * its alpha mints gamma at, read from the raw U64F64 bits as TAO per alpha,
 * and the alpha emission still on its way to becoming gamma. The capture
 * series draws the price over time.
 *
 * Evidence under Value flow, beside the gamma shares the declared split
 * routes, not an eighth page question. Nothing is fetched until the block
 * nears the viewport, and a route that has observed no capture says so
 * instead of drawing zeros.
 */
export function GammaEvidence({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLElement>();
  useRegisterApiSource(
    nearViewport
      ? [`/api/v1/subnets/${netuid}/gamma`, `/api/v1/subnets/${netuid}/gamma/history`]
      : [],
  );
  const current = useQuery({ ...subnetGammaQuery(netuid), enabled: nearViewport, retry: 0 });
  const history = useQuery({
    ...subnetGammaHistoryQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || current.isPending);
  const gamma = loading ? null : (current.data?.data.gamma ?? null);
  const points = history.isSuccess ? gammaPricePoints(history.data.data.points) : [];

  const cells: FactCells | null = gamma
    ? [
        {
          label: "Gamma price",
          value: (
            <span title={gamma.price === null ? undefined : `U64F64 raw bits ${gamma.price}`}>
              {formatTaoPerAlpha(u64f64ToNumber(gamma.price))}
            </span>
          ),
        },
        { label: "Pending gamma", value: formatAtomicAmount(gamma.pending_emission, "α") },
        {
          label: "Unconverted gamma",
          value: formatAtomicAmount(gamma.unconverted_emission, "α"),
        },
      ]
    : null;

  return (
    <section id="gamma" className="mg-section-evidence" aria-labelledby="gamma-heading" ref={ref}>
      <SectionHead
        id="gamma-heading"
        name="Gamma"
        question="The highest price this subnet's alpha mints gamma at, and the alpha still waiting to become gamma."
      />
      {nearViewport && current.isError ? (
        <div className="mg-section-visual">
          <ErrorState
            error={current.error}
            onRetry={() => void current.refetch()}
            context="gamma state"
          />
        </div>
      ) : cells ? (
        <div className="mg-section-visual">
          <FactStrip cells={cells} />
        </div>
      ) : null}
      {cells && points.length > 1 ? (
        <div className="mg-section-visual">
          <LineWithWindow
            compact
            id={`sn-${netuid}-gamma-price`}
            points={points}
            window={{ from: points[0]!.t, to: points[points.length - 1]!.t }}
            unit="τ"
            formatValue={formatTaoPerAlpha}
            formatDate={captureTime}
            formatRange={(from, to) => `${captureTime(from)} → ${captureTime(to)}`}
            ariaLabel={`Subnet ${netuid} gamma price over its captures`}
            source={`sn-${netuid}-gamma-price`}
          />
        </div>
      ) : null}
      <p className="mg-section-note">
        {!nearViewport
          ? "gamma state · chain-direct"
          : loading
            ? "Loading gamma state · chain-direct"
            : current.isError
              ? "chain-direct · retry the affected record above"
              : gammaNote(gamma, history.data?.data.point_count ?? null, history.isError)}
      </p>
    </section>
  );
}
