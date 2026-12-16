import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  AnalyticsSection,
  FactStrip,
  LineWithWindow,
  RangeControl,
  type FactCells,
} from "@jsonbored/ui-kit";
import { ROOT_NETUID } from "@/lib/metagraphed/bittensor";
import { subnetHistoryQuery } from "@/lib/metagraphed/queries";
import { subnetOhlcQuery } from "@/lib/metagraphed/subnet-ohlc-query";
import { deltaCell, formatNumber, formatTao } from "@/lib/metagraphed/format";
import { useHydrated } from "@/hooks/use-hydrated";
import { ErrorState } from "@/components/metagraphed/states";
import { taoCompact } from "@/components/metagraphed/neuron-format";
import {
  WINDOW_OPTIONS,
  changeOver,
  closePoints,
  openingLabel,
  seriesOf,
  trailing,
  volumeOver,
  windowDays,
  type Window,
} from "./subnet-detail-logic";

/**
 * Section 1 — the price line, and the three other numbers that moved with it.
 *
 * One series is drawn, not four: price is the question a reader arrives with,
 * and stake / emission / volume are its context, which is what a legend is
 * for. The window control is the section's, not the page's -- it changes what
 * this chart plots and nothing else on the page.
 */
export function MomentumSection({
  netuid,
  window,
  onWindow,
  children,
}: {
  netuid: number;
  window: Window;
  onWindow: (next: Window) => void;
  /** Evidence that belongs to this question: the pool behind the price. */
  children?: ReactNode;
}) {
  const days = windowDays(window);
  const hasAlphaMarket = netuid !== ROOT_NETUID;
  const ohlc = useQuery({
    ...subnetOhlcQuery(netuid, { interval: "1d", days }),
    enabled: hasAlphaMarket,
    retry: 0,
  });
  const history = useQuery({ ...subnetHistoryQuery(netuid, window), retry: 0 });
  const hydrated = useHydrated();
  const pricePending = hasAlphaMarket && ohlc.isPending;
  const priceError = hasAlphaMarket && ohlc.isError;
  const loading = !hydrated || pricePending || history.isPending;
  const showPriceLoading = hydrated && pricePending;

  const candles = ohlc.data?.data.candles ?? [];
  const points = closePoints(candles, days);
  const historyPoints = trailing(history.data?.data.points ?? []);
  const stakePoints = historyPoints.filter((point) => Number.isFinite(point.total_stake_alpha));

  const priceChange = changeOver(points.map((p) => p.v));
  const stakeChange = changeOver(seriesOf(stakePoints, (p) => p.total_stake_alpha));
  const emissionChange = changeOver(seriesOf(historyPoints, (p) => p.total_emission_alpha));
  const volume = volumeOver(candles, days);
  const latest = historyPoints.at(-1);

  // The WINDOW'S OPENING level, not the current one (#11693). Both of these
  // cells used to print the window's last point under the same label the hero
  // prints two inches above -- and the stake read a different series from the
  // hero's, so the page said "Total stake 2.63M α" and "Total stake 2.62M α"
  // about one subnet at one moment. The hero owns where a number IS; this
  // section owns where it CAME FROM and how far it moved.
  const opening = points[0];
  const openingStake = stakePoints[0];
  const latestStake = stakePoints.at(-1);
  const stakeDays = new Set(stakePoints.map((point) => point.snapshot_date)).size;
  const stakeCoverage =
    openingStake && latestStake
      ? `${formatNumber(stakeDays)} daily stake ${stakeDays === 1 ? "snapshot" : "snapshots"}${
          stakeDays === 1
            ? ` on ${openingStake.snapshot_date}`
            : ` from ${openingStake.snapshot_date} to ${latestStake.snapshot_date}`
        }`
      : "No daily stake snapshots in this window";
  const openingStakeCell = {
    label: openingLabel(
      "Total stake",
      window,
      openingStake ? Date.parse(`${openingStake.snapshot_date}T00:00:00Z`) : null,
    ),
    value:
      typeof openingStake?.total_stake_alpha === "number"
        ? `${taoCompact(openingStake.total_stake_alpha)}${hasAlphaMarket ? " α" : "τ"}`
        : "—",
    loading: history.isPending,
    delta: deltaCell(stakeChange),
  };
  const marketCells: FactCells = [
    {
      label: openingLabel("Alpha price", window, opening?.t),
      value: opening ? formatTao(opening.v) : "—",
      loading: ohlc.isPending,
      delta: deltaCell(priceChange),
    },
    openingStakeCell,
    {
      // Value and delta read the SAME series. Showing the current emission
      // SHARE beside a delta computed from emitted ALPHA put two different
      // measurements in one cell, and the delta then described a number the
      // cell was not displaying. The share is a hero fact; this is the flow.
      //
      // Per TEMPO, as the series is: total_emission_alpha sums each UID's
      // chain `Emission`, one epoch's payout. Labelled "Daily" it read 20x
      // low on a 360-block tempo and 72x low on SN1's 99 -- the statistics
      // page and the metagraph already call the same number per tempo.
      label: "Emission per tempo",
      value:
        typeof latest?.total_emission_alpha === "number"
          ? `${taoCompact(latest.total_emission_alpha)} α`
          : "—",
      loading: history.isPending,
      delta: deltaCell(emissionChange),
    },
    {
      label: `Volume ${window}`,
      value: volume != null ? `${taoCompact(volume)}τ` : "—",
      loading: ohlc.isPending,
    },
  ];
  const cells: FactCells = hasAlphaMarket
    ? marketCells
    : [
        openingStakeCell,
        {
          label: "Latest daily stake",
          value:
            typeof latestStake?.total_stake_alpha === "number"
              ? `${taoCompact(latestStake.total_stake_alpha)}τ`
              : "—",
          loading: history.isPending,
        },
      ];

  return (
    <AnalyticsSection
      id="momentum"
      name="Momentum"
      question={
        hasAlphaMarket
          ? "Price, stake and emission over the window."
          : "Root stake over the window."
      }
      controls={
        <RangeControl label="Window" options={WINDOW_OPTIONS} value={window} onChange={onWindow} />
      }
      visual={
        showPriceLoading ? (
          <LineWithWindow
            id={`sn-${netuid}-price`}
            points={[]}
            window={{ from: 0, to: 0 }}
            unit="τ"
            formatValue={(v) => formatTao(v)}
            ariaLabel={`Subnet ${netuid} alpha price, ${window}`}
            source={`sn-${netuid}-price`}
            loading
          />
        ) : priceError ? (
          <ErrorState
            error={ohlc.error}
            onRetry={() => void ohlc.refetch()}
            context={`${window} alpha price history`}
          />
        ) : hasAlphaMarket && points.length > 1 ? (
          <LineWithWindow
            id={`sn-${netuid}-price`}
            points={points}
            daily
            window={{ from: points[0]!.t, to: points[points.length - 1]!.t }}
            unit="τ"
            formatValue={(v) => formatTao(v)}
            ariaLabel={`Subnet ${netuid} alpha price, ${window}`}
            source={`sn-${netuid}-price`}
          />
        ) : null
      }
      legend={
        history.isError ? (
          <ErrorState
            error={history.error}
            onRetry={() => void history.refetch()}
            context={`${window} subnet stake and emission history`}
          />
        ) : (
          <FactStrip cells={cells} />
        )
      }
      footnote={
        loading ? (
          `Loading ${window} ${hasAlphaMarket ? "price and stake readings" : "Root stake"} · chain-direct`
        ) : priceError || history.isError ? (
          "chain-direct · retry the affected record above"
        ) : (
          <>
            {window} · {hasAlphaMarket ? "daily close" : "daily Root stake"}, chain-direct ·{" "}
            {stakeCoverage} ·{" "}
            {hasAlphaMarket ? (
              <>
                <Link
                  to="/subnets/$netuid/chart"
                  params={{ netuid }}
                  className="mg-section-more mg-tap-target"
                >
                  Candles
                </Link>{" "}
                ·{" "}
              </>
            ) : null}
            <Link
              to="/subnets/$netuid/statistics"
              params={{ netuid }}
              className="mg-section-more mg-tap-target"
            >
              Every daily series
            </Link>
          </>
        )
      }
      after={children}
    />
  );
}
