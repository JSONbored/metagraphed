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
import { SubnetNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { HistoryPageControls } from "@/components/metagraphed/history-page-controls";
import { ErrorState } from "@/components/metagraphed/states";
import { CandleChart } from "@/components/metagraphed/subnet-chart/candle-chart";
import { seriesChange } from "@/components/metagraphed/subnet-chart/candle-geometry";
import {
  CHART_INTERVALS,
  type ChartInterval,
  type ChartRange,
  type ChartUnit,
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
import { historyCursor } from "@/lib/metagraphed/history-cursor";
import { subnetOhlcQuery } from "@/lib/metagraphed/subnet-ohlc-query";
import {
  formatAmount,
  formatCompactUsd,
  formatNumber,
  formatSignedPct,
  formatTao,
  formatUsd,
} from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type { SubnetOhlcCandle } from "@/lib/metagraphed/types";
import { Route } from "./subnets.$netuid_.chart";

const SECTIONS = [
  { id: "price", name: "Price" },
  { id: "candles", name: "Candles" },
] as const;

const INTERVAL_OPTIONS = CHART_INTERVALS.map((value) => ({ value, label: value }));
const UNIT_OPTIONS: { value: ChartUnit; label: string }[] = [
  { value: "tao", label: "TAO" },
  { value: "usd", label: "USD" },
];

/** A price or volume in the chart's unit. */
const formatIn = (unit: ChartUnit) => (value: number | null | undefined) =>
  unit === "usd" ? formatUsd(value) : formatTao(value ?? undefined);

/** A window's volume in the unit, for a narrow fact cell: in dollars a busy
 * subnet's day reaches five or six figures, which clipped as "$75,3…". */
const formatVolumeIn = (unit: ChartUnit) => (value: number | null | undefined) =>
  unit === "usd" ? formatCompactUsd(value) : formatTao(value ?? undefined);

/** A served candle's own figure in the unit: its `_usd` twin in dollars. */
const inUnit = (
  row: SubnetOhlcCandle,
  unit: ChartUnit,
  field: "open" | "high" | "low" | "close",
): number | null => (unit === "usd" ? (row[`${field}_usd`] ?? null) : row[field]);

const signedPct = (ratio: number | null | undefined) => formatSignedPct(ratio, 1);

// A ratio, so the same in either unit: one rate prices a candle's every field.
const candleChange = (row: SubnetOhlcCandle) =>
  row.open > 0 ? (row.close - row.open) / row.open : null;

function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

function columns(interval: ChartInterval, unit: ChartUnit): DataTableColumn<SubnetOhlcCandle>[] {
  const price = formatIn(unit);
  return [
    {
      key: "bucket",
      label: interval === "1d" || interval === "1w" ? "Day" : "Time (UTC)",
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
      value: (row) => inUnit(row, unit, "open"),
      format: (v) => price(v == null ? null : Number(v)),
    },
    {
      key: "high",
      label: "High",
      kind: "number",
      value: (row) => inUnit(row, unit, "high"),
      format: (v) => price(v == null ? null : Number(v)),
    },
    {
      key: "low",
      label: "Low",
      kind: "number",
      value: (row) => inUnit(row, unit, "low"),
      format: (v) => price(v == null ? null : Number(v)),
    },
    {
      key: "close",
      label: "Close",
      kind: "number",
      sortable: true,
      value: (row) => inUnit(row, unit, "close"),
      format: (v) => price(v == null ? null : Number(v)),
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
      label: unit === "usd" ? "Volume $" : "Volume τ",
      kind: "number",
      sortable: true,
      definition:
        unit === "usd"
          ? "TAO staked into and unstaked out of the subnet's pool in the bucket, at the bucket's own TAO/USD rate."
          : "TAO staked into and unstaked out of the subnet's pool in the bucket.",
      value: (row) => (unit === "usd" ? (row.volume_usd ?? null) : row.volume_tao),
      format: (v) => price(v == null ? null : Number(v)),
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
  const unit = search.unit;
  const range = resolveRange(interval, search.range);
  const days = rangeDays(range);
  const before = historyCursor.parse(search.before);
  const ohlc = useQuery({
    ...subnetOhlcQuery(netuid, { interval, days, before: before || undefined }),
    retry: 0,
  });

  const paths = useMemo(() => {
    const params = new URLSearchParams({ interval, days: String(days) });
    if (before) params.set("before", before);
    return [`/api/v1/subnets/${netuid}/ohlc?${params}`];
  }, [netuid, interval, days, before]);
  const answer = ohlc.data?.data;
  const served = useMemo(() => answer?.candles ?? [], [answer]);
  const candles = useMemo(() => chartCandles(served, unit), [served, unit]);
  const price = formatIn(unit);
  // In USD, a candle older than the TAO/USD index has no price and is left out.
  const unpriced = unit === "usd" ? chartCandles(served).length - candles.length : 0;
  const newestFirst = useMemo(
    () => [...served].sort((a, b) => b.bucket_start - a.bucket_start),
    [served],
  );
  const summary = useMemo(() => seriesChange(candles), [candles]);
  const trades = useMemo(() => served.reduce((sum, c) => sum + c.event_count, 0), [served]);
  const loading = ohlc.isPending;
  const root = answer?.root_excluded === true;
  const unavailable = ohlc.isError || answer?.declined;
  const partial =
    answer?.window_truncated ||
    (before && answer?.coverage_until && before > answer.coverage_until);
  const jump = (cursor: string) =>
    void navigate({ search: (prev) => ({ ...prev, before: cursor }), resetScroll: false });

  const setInterval = (next: ChartInterval) =>
    void navigate({
      search: { interval: next, range: defaultRange(next), unit, before },
      replace: true,
    });
  const setRange = (next: ChartRange) =>
    void navigate({ search: { interval, range: next, unit, before }, replace: true });
  const setUnit = (next: ChartUnit) =>
    void navigate({ search: { interval, range, unit: next, before }, replace: true });
  const rangeOptions = RANGES_FOR[interval].map((value) => ({ value, label: value }));

  const last = candles.length > 0 ? candles[candles.length - 1]! : null;
  const period = partial || unpriced ? "shown" : range;
  const cells: FactCells = [
    { label: "Last close", value: last ? price(last.close) : "—", loading },
    { label: `Change (${period})`, value: signedPct(summary?.change), loading },
    { label: `High (${period})`, value: summary ? price(summary.high) : "—", loading },
    { label: `Low (${period})`, value: summary ? price(summary.low) : "—", loading },
    {
      label: `Volume (${period})`,
      value: summary ? formatVolumeIn(unit)(summary.volume) : "—",
      loading,
    },
    {
      label: partial ? "Recorded trades" : "Trades",
      value: unavailable || (partial && !served.length) ? "—" : formatNumber(trades),
      loading,
    },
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
    ? "Root has no pool. Its price is fixed at one."
    : unavailable
      ? "Candle history is unavailable. Refresh to try again."
      : partial
        ? "This window extends beyond recorded coverage. Trade activity is unknown."
        : "No stake or unstake traded on this subnet over the window.";
  const chartEmpty = unpriced
    ? "These trades have no USD reading for their bucket. Select TAO to view the candles."
    : empty;

  const footnote = [
    `${interval} candles over ${range}`,
    partial ? "partial window, figures cover recorded candles only" : null,
    answer?.coverage_from && answer.coverage_until
      ? `Source coverage from ${answer.coverage_from.slice(0, 16).replace("T", " ")} until ${answer.coverage_until.slice(0, 16).replace("T", " ")} UTC`
      : null,
    unpriced > 0
      ? `Candles omitted from the chart for missing TAO/USD readings in their bucket — ${formatNumber(unpriced)}`
      : null,
    interval === "1w" ? "Dates select whole weeks by their Monday start" : null,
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
          <>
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
                  The subnet&apos;s alpha price in {unit === "usd" ? "US dollars" : "TAO"}, candle
                  by candle, with what traded.{" "}
                  <Fact>
                    {loading
                      ? "loading candles"
                      : last
                        ? `${formatNumber(candles.length)} ${interval} ${candles.length === 1 ? "candle" : "candles"}`
                        : chartEmpty}
                  </Fact>{" "}
                  {summary ? (
                    <Fact>{signedPct(summary.change)} over the displayed candles</Fact>
                  ) : null}
                </FactSentence>
              }
              cells={cells}
              live={
                before
                  ? undefined
                  : {
                      updatedAt: last ? new Date(last.t).toISOString() : null,
                      source: "chain-direct stake events",
                      onRefresh: () =>
                        void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
                    }
              }
            />
            <SubnetNavigation netuid={netuid} />
          </>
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
              <RangeControl label="Unit" options={UNIT_OPTIONS} value={unit} onChange={setUnit} />
            </>
          }
          visual={
            <div className="grid min-w-0 gap-3">
              {netuid > 0 ? (
                <HistoryPageControls
                  before={before}
                  next={unavailable ? null : answer?.next_before}
                  older="Older candles"
                  jump={jump}
                />
              ) : null}
              {error ??
                (loading || candles.length > 0 ? (
                  <CandleChart
                    id={`sn-${netuid}-candles`}
                    candles={candles}
                    formatPrice={(value) => price(value)}
                    formatVolume={(value) => formatVolumeIn(unit)(value)}
                    formatTime={(t) => candleTime(t, interval)}
                    ariaLabel={`Subnet ${netuid} alpha price in ${unit === "usd" ? "US dollars" : "TAO"}, ${interval} candles over ${range}`}
                    source={`sn-${netuid}-candle`}
                    loading={loading}
                  />
                ) : (
                  <p className="mg-section-empty">{chartEmpty}</p>
                ))}
            </div>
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
              columns={columns(interval, unit)}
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
          footnote={
            unit === "usd"
              ? "prices in US dollars per alpha at each candle's own TAO/USD rate · volume counts both directions"
              : "prices in TAO per alpha · volume counts both directions"
          }
        />
        <Raw rows={rawRows} title={`SN${netuid} candles API`} />
      </AnalyticsPage>
    </AppShell>
  );
}
