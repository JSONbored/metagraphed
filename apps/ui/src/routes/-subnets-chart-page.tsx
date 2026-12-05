import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { metagraphedQueryInvalidationTarget } from "@/hooks/use-api-base";
import {
  AnalyticsPage,
  AnalyticsSection,
  DataTable,
  EntityHero,
  Fact,
  FactSentence,
  RangeControl,
  Raw,
  type DataTableColumn,
  type FactCells,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { ErrorState } from "@/components/metagraphed/states";
import { CandleChart } from "@/components/metagraphed/subnet-chart/candle-chart";
import { seriesChange } from "@/components/metagraphed/subnet-chart/candle-geometry";
import {
  CHART_INTERVALS,
  type ChartInterval,
  type ChartRange,
} from "@/components/metagraphed/subnet-chart/chart-intervals";
import {
  RANGES_FOR,
  candleTime,
  chartCandles,
  defaultRange,
  rangeDays,
  resolveRange,
} from "@/components/metagraphed/subnet-chart/chart-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { subnetOhlcQuery } from "@/lib/metagraphed/queries";
import { formatAmount, formatNumber, formatPct, formatTao } from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type { SubnetOhlcCandle } from "@/lib/metagraphed/types";
import { Route } from "./subnets.$netuid_.chart";

const SECTIONS = [
  { id: "price", name: "Price" },
  { id: "candles", name: "Candles" },
] as const;

const INTERVAL_OPTIONS = CHART_INTERVALS.map((value) => ({ value, label: value }));

const signedPct = (ratio: number | null | undefined) =>
  typeof ratio === "number" && Number.isFinite(ratio)
    ? `${ratio > 0 ? "+" : ""}${formatPct(ratio, 1)}`
    : "—";

const candleChange = (row: SubnetOhlcCandle) =>
  row.open > 0 ? (row.close - row.open) / row.open : null;

function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

function columns(interval: ChartInterval): DataTableColumn<SubnetOhlcCandle>[] {
  return [
    {
      key: "bucket",
      label: interval === "1d" || interval === "1w" ? "Day" : "Hour (UTC)",
      kind: "text",
      lead: true,
      sortable: true,
      value: (row) => row.bucket_start,
      format: (_, row) => candleTime(row.bucket_start, interval),
    },
    {
      key: "open",
      label: "Open",
      kind: "number",
      value: (row) => row.open,
      format: (v) => formatTao(Number(v)),
    },
    {
      key: "high",
      label: "High",
      kind: "number",
      value: (row) => row.high,
      format: (v) => formatTao(Number(v)),
    },
    {
      key: "low",
      label: "Low",
      kind: "number",
      value: (row) => row.low,
      format: (v) => formatTao(Number(v)),
    },
    {
      key: "close",
      label: "Close",
      kind: "number",
      sortable: true,
      value: (row) => row.close,
      format: (v) => formatTao(Number(v)),
    },
    {
      key: "change",
      label: "Change",
      kind: "delta",
      sortable: true,
      definition: "From the candle's open to its close.",
      value: (row) => candleChange(row),
      format: (_, row) => signedPct(candleChange(row)),
    },
    {
      key: "volume_tao",
      label: "Volume τ",
      kind: "number",
      sortable: true,
      definition: "TAO staked into and unstaked out of the subnet's pool in the bucket.",
      value: (row) => row.volume_tao,
      format: (v) => formatTao(Number(v)),
    },
    {
      key: "volume_alpha",
      label: "Volume α",
      kind: "number",
      sortable: true,
      value: (row) => row.volume_alpha,
      format: (v) => formatAmount(Number(v), "α"),
    },
    {
      key: "trades",
      label: "Trades",
      kind: "number",
      sortable: true,
      definition: "Stake and unstake events that priced the bucket.",
      value: (row) => row.event_count,
      format: (v) => formatNumber(Number(v)),
    },
  ];
}

export function SubnetChartPage() {
  const { netuid } = Route.useParams();
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const interval = search.interval;
  const range = resolveRange(interval, search.range);
  const days = rangeDays(range);
  const ohlc = useQuery({ ...subnetOhlcQuery(netuid, { interval, days }), retry: 0 });

  const paths = useMemo(
    () => [`/api/v1/subnets/${netuid}/ohlc?interval=${interval}&days=${days}`],
    [netuid, interval, days],
  );
  const answer = ohlc.data?.data;
  const served = useMemo(() => answer?.candles ?? [], [answer]);
  const candles = useMemo(() => chartCandles(served), [served]);
  const newestFirst = useMemo(
    () => [...served].sort((a, b) => b.bucket_start - a.bucket_start),
    [served],
  );
  const summary = useMemo(() => seriesChange(candles), [candles]);
  const trades = useMemo(() => served.reduce((sum, c) => sum + c.event_count, 0), [served]);
  const loading = ohlc.isPending;
  const root = answer?.root_excluded === true;

  const setInterval = (next: ChartInterval) =>
    void navigate({ search: { interval: next, range: defaultRange(next) }, replace: true });
  const setRange = (next: ChartRange) =>
    void navigate({ search: { interval, range: next }, replace: true });
  const rangeOptions = RANGES_FOR[interval].map((value) => ({ value, label: value }));

  const last = candles.length > 0 ? candles[candles.length - 1]! : null;
  const cells: FactCells = [
    { label: "Last close", value: last ? formatTao(last.close) : "—", loading },
    { label: `Change (${range})`, value: signedPct(summary?.change), loading },
    { label: `High (${range})`, value: summary ? formatTao(summary.high) : "—", loading },
    { label: `Low (${range})`, value: summary ? formatTao(summary.low) : "—", loading },
    { label: `Volume (${range})`, value: summary ? formatTao(summary.volume) : "—", loading },
    { label: "Trades", value: formatNumber(trades), loading },
  ];

  const rawRows: RawRow[] = paths.map((path) => ({
    label: "ohlc",
    value: `${API_BASE}${path}`,
    href: `${API_BASE}${path}`,
  }));

  const error = ohlc.isError ? (
    <ErrorState
      error={ohlc.error}
      onRetry={() => void ohlc.refetch()}
      context={`${interval} alpha price candles`}
    />
  ) : null;

  const empty = root
    ? "Root has no pool: its price is fixed at one, so it has no candles."
    : answer?.declined
      ? "The candle read was declined this time; nothing about the window is known. Refresh to read it again."
      : "No stake or unstake traded on this subnet over the window.";

  const footnote = [
    `${interval} candles over ${range}`,
    answer?.window_truncated ? "the newest 2000 of a longer window" : null,
    "a bucket with no trade is no candle",
    "chain-direct stake events",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <AppShell>
      <ApiSources paths={paths} />
      <AnalyticsPage
        sections={SECTIONS}
        hero={
          <EntityHero
            className="mg-hero--entity"
            crumbs={[
              { label: "Subnets", href: "/subnets" },
              { label: `SN${netuid}`, href: `/subnets/${netuid}` },
              { label: "Chart" },
            ]}
            name={`SN${netuid} price chart`}
            sentence={
              <FactSentence>
                The subnet&apos;s alpha price in TAO, candle by candle, with what traded.{" "}
                <Fact>
                  {loading
                    ? "loading candles"
                    : last
                      ? `${formatNumber(candles.length)} ${interval} candles`
                      : "no candles in the window"}
                </Fact>{" "}
                <Fact>
                  {loading ? "loading change" : `${signedPct(summary?.change)} over ${range}`}
                </Fact>
              </FactSentence>
            }
            cells={cells}
            live={{
              updatedAt: last ? new Date(last.t).toISOString() : null,
              source: "chain-direct stake events",
              onRefresh: () =>
                void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
            }}
          />
        }
      >
        <AnalyticsSection
          id="price"
          name="Price"
          question="Where the alpha price opened, ranged and closed in each bucket."
          controls={
            <>
              <RangeControl
                label="Interval"
                options={INTERVAL_OPTIONS}
                value={interval}
                onChange={setInterval}
              />
              <RangeControl
                label="Window"
                options={rangeOptions}
                value={range}
                onChange={setRange}
              />
            </>
          }
          visual={
            error ??
            (loading || candles.length > 0 ? (
              <CandleChart
                id={`sn-${netuid}-candles`}
                candles={candles}
                formatPrice={(value) => formatTao(value)}
                formatVolume={(value) => formatTao(value)}
                formatTime={(t) => candleTime(t, interval)}
                ariaLabel={`Subnet ${netuid} alpha price, ${interval} candles over ${range}`}
                source={`sn-${netuid}-candle`}
                loading={loading}
              />
            ) : (
              <p className="mg-section-empty">{empty}</p>
            ))
          }
          footnote={footnote}
        />
        <AnalyticsSection
          id="candles"
          name="Candles"
          question="Every candle in the window, newest first."
          className="mg-directory-section mg-directory-section--table-first"
          visual={
            <DataTable
              rows={newestFirst}
              columns={columns(interval)}
              rowKey={(row) => String(row.bucket_start)}
              caption={`SN${netuid} ${interval} candles, ${range}`}
              captionCount={newestFirst.length}
              loading={loading}
              error={error ?? undefined}
              empty={empty}
              mobile="cards"
              source={`sn-${netuid}-candle-row`}
            />
          }
          footnote="prices in TAO per alpha · volume counts both directions"
        />
        <Raw rows={rawRows} title={`SN${netuid} candles API`} />
      </AnalyticsPage>
    </AppShell>
  );
}
