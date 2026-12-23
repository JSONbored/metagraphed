import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { metagraphedQueryInvalidationTarget } from "@/hooks/use-api-base";
import { useHashAnchor } from "@/hooks/use-hash-anchor";
import {
  AnalyticsPage,
  AnalyticsSection,
  DataTable,
  EntityHero,
  Fact,
  FactSentence,
  FilterField,
  FilterSelect,
  LineWithWindow,
  RangeControl,
  Raw,
  type DataTableColumn,
  type FactCells,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { SubnetNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { MechanismsEvidence } from "@/components/metagraphed/subnet-detail/mechanisms";
import { GammaEvidence } from "@/components/metagraphed/subnet-detail/gamma";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { scoreStr, taoCompact } from "@/components/metagraphed/neuron-format";
import { WINDOW_OPTIONS } from "@/components/metagraphed/subnet-detail/subnet-detail-logic";
import {
  STAT_METRICS,
  type StatMetric,
} from "@/components/metagraphed/subnet-metagraph/stat-metrics";
import {
  METRIC_META,
  hyperparameterChanges,
  latestReading,
  mergeDailyStats,
  metricChange,
  seriesFor,
  type DailyStat,
  type HyperparameterChange,
  type MetricFormat,
} from "@/components/metagraphed/subnet-metagraph/statistics-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import {
  subnetEmissionPipelineHistoryQuery,
  subnetHistoryQuery,
  subnetHyperparamsHistoryQuery,
  subnetPerformanceHistoryQuery,
  subnetValidatorEconomicsHistoryQuery,
  subnetYieldHistoryQuery,
} from "@/lib/metagraphed/queries";
import { formatNumber, formatPct, formatSignedPct } from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type { TrailingWindow } from "@/lib/metagraphed/url-state";
import { Route } from "./subnets.$netuid_.statistics";

/** "1 snapshot", "4 snapshots", or a dash while the count is unread. */
function snapshotCount(count: number | null): string {
  return `${formatNumber(count)} ${count === 1 ? "snapshot" : "snapshots"}`;
}

const SECTIONS = [
  { id: "trend", name: "Trend" },
  { id: "daily", name: "Daily" },
  { id: "changes", name: "Changes" },
  { id: "mechanisms", name: "Mechanisms" },
  { id: "gamma", name: "Gamma" },
] as const;

function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

/**
 * A metric's reading in its own unit. Alpha amounts read τ on root, where the
 * subnet's token is TAO; a yield or price is small, so it keeps its precision.
 */
function formatterFor(format: MetricFormat, netuid: number): (value: number | null) => string {
  const alpha = netuid === 0 ? "τ" : "α";
  return (value) => {
    if (value == null || !Number.isFinite(value)) return "—";
    switch (format) {
      case "alpha":
        return `${taoCompact(value)} ${alpha}`;
      case "tao":
        return `${taoCompact(value)}τ`;
      case "count":
        return formatNumber(value);
      case "share":
        return formatPct(value, 2);
      case "price":
        return `${value.toPrecision(4)}τ`;
      case "score":
        return Math.abs(value) >= 0.001 || value === 0 ? scoreStr(value) : value.toExponential(2);
    }
  };
}

const change = (value: number | null | undefined) => formatSignedPct(value, 1);

const display = (value: unknown) =>
  value == null ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value);

const CHANGE_COLUMNS: DataTableColumn<HyperparameterChange & { id: string }>[] = [
  {
    key: "block",
    label: "Block",
    kind: "link",
    sortable: true,
    value: (row) => row.block_number,
    format: (value) => (typeof value === "number" ? `#${formatNumber(value)}` : "—"),
    href: (row) => (row.block_number != null ? `/blocks/${row.block_number}` : undefined),
  },
  { key: "field", label: "Hyperparameter", sortable: true, value: (row) => row.field },
  { key: "from", label: "From", value: (row) => display(row.from) },
  { key: "to", label: "To", value: (row) => display(row.to) },
];

export function SubnetStatisticsPage() {
  useHashAnchor();
  const { netuid } = Route.useParams();
  const { window, metric } = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();

  const history = useQuery({ ...subnetHistoryQuery(netuid, window), retry: 0 });
  const performance = useQuery({ ...subnetPerformanceHistoryQuery(netuid, window), retry: 0 });
  const yields = useQuery({ ...subnetYieldHistoryQuery(netuid, window), retry: 0 });
  const pipeline = useQuery({ ...subnetEmissionPipelineHistoryQuery(netuid, window), retry: 0 });
  const economics = useQuery({
    ...subnetValidatorEconomicsHistoryQuery(netuid, window),
    retry: 0,
  });
  const hyperparams = useQuery({ ...subnetHyperparamsHistoryQuery(netuid), retry: 0 });

  const paths = useMemo(
    () => [
      `/api/v1/subnets/${netuid}/history?window=${window}`,
      `/api/v1/subnets/${netuid}/performance/history?window=${window}`,
      `/api/v1/subnets/${netuid}/yield/history?window=${window}`,
      `/api/v1/subnets/${netuid}/emission-pipeline/history?window=${window}`,
      `/api/v1/subnets/${netuid}/validator-economics/history?window=${window}`,
      `/api/v1/subnets/${netuid}/hyperparameters/history`,
    ],
    [netuid, window],
  );

  const rows = useMemo(
    () =>
      mergeDailyStats({
        history: history.data?.data.points,
        performance: performance.data?.data.points,
        yields: yields.data?.data.points,
        pipeline: pipeline.data?.data.points,
        economics: economics.data?.data,
      }),
    [history.data, performance.data, yields.data, pipeline.data, economics.data],
  );
  const formats = useMemo(
    () =>
      Object.fromEntries(
        STAT_METRICS.map((key) => [key, formatterFor(METRIC_META[key].format, netuid)]),
      ) as Record<StatMetric, (value: number | null) => string>,
    [netuid],
  );
  const points = useMemo(() => seriesFor(rows, metric), [rows, metric]);
  const moved = metricChange(rows, metric);
  const latest = rows[rows.length - 1];
  const changes = useMemo(
    () =>
      hyperparameterChanges(hyperparams.data?.data.entries ?? []).map((row, index) => ({
        ...row,
        id: `${row.block_number ?? "?"}-${row.field}-${index}`,
      })),
    [hyperparams.data],
  );
  const oldestSnapshot = hyperparams.data?.data.entries.at(-1);
  const meta = METRIC_META[metric];
  const format = formats[metric];
  const anyPending = history.isPending || performance.isPending || pipeline.isPending;
  const allFailed = history.isError && performance.isError && pipeline.isError;

  const columns = useMemo<DataTableColumn<DailyStat>[]>(
    () => [
      { key: "day", label: "Day", lead: true, sortable: true, value: (row) => row.day },
      ...STAT_METRICS.map((key, index): DataTableColumn<DailyStat> => ({
        key,
        label: METRIC_META[key].label,
        kind: "number",
        sortable: true,
        definition: METRIC_META[key].definition,
        // The first five read on a phone; the rest stay one tap away.
        demote: index >= 5,
        value: (row) => row[key],
        format: (value) => formats[key](typeof value === "number" ? value : null),
      })),
    ],
    [formats],
  );

  const setSearch = (next: { window?: TrailingWindow; metric?: StatMetric }) =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true });

  const cell = (key: StatMetric) => ({
    label: METRIC_META[key].label,
    // Each figure is its own series' newest reading: the newest day can hold
    // one source's row before another's has landed.
    value: formats[key](latestReading(rows, key)?.value ?? null),
    loading: anyPending,
  });
  const cells: FactCells = [
    cell("stake"),
    cell("alpha_price"),
    cell("tao_in_pool"),
    cell("emission_share"),
    cell("validators"),
    cell("active"),
  ];

  const rawRows: RawRow[] = paths.map((path) => ({
    label: path.split("/").slice(4).join("/").split("?")[0]!,
    value: `${API_BASE}${path}`,
    href: `${API_BASE}${path}`,
  }));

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
                { label: "Statistics" },
              ]}
              name={`SN${netuid} statistics`}
              sentence={
                <FactSentence>
                  The subnet day by day, every series the chain record keeps.{" "}
                  <Fact>
                    {anyPending
                      ? "loading days"
                      : `${formatNumber(rows.length)} days with a reading over ${window}`}
                  </Fact>{" "}
                  {latest ? <Fact>through {latest.day}</Fact> : null}
                </FactSentence>
              }
              cells={cells}
              live={{
                updatedAt: history.data?.meta?.generated_at ?? null,
                source: "chain-direct daily snapshots",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
            <SubnetNavigation netuid={netuid} />
          </>
        }
      >
        <AnalyticsSection
          id="trend"
          name="Trend"
          question="How one series moved over the window."
          controls={
            <>
              <FilterField label="Series">
                <FilterSelect
                  className="min-h-11 appearance-auto!"
                  value={metric}
                  onChange={(event) => setSearch({ metric: event.target.value as StatMetric })}
                >
                  {STAT_METRICS.map((key) => (
                    <option key={key} value={key}>
                      {METRIC_META[key].label}
                    </option>
                  ))}
                </FilterSelect>
              </FilterField>
              <RangeControl
                label="Window"
                options={WINDOW_OPTIONS}
                value={window}
                onChange={(next: TrailingWindow) => setSearch({ window: next })}
              />
            </>
          }
          visual={
            anyPending ? (
              <LineWithWindow
                id={`sn-${netuid}-stat`}
                points={[]}
                window={{ from: 0, to: 0 }}
                unit=""
                ariaLabel={`Subnet ${netuid} ${meta.label}, ${window}`}
                source={`sn-${netuid}-stat`}
                loading
              />
            ) : allFailed ? (
              <ErrorState
                error={history.error}
                onRetry={() => {
                  void history.refetch();
                  void performance.refetch();
                  void pipeline.refetch();
                }}
                context={`${window} subnet statistics`}
              />
            ) : points.length > 1 ? (
              <LineWithWindow
                id={`sn-${netuid}-stat`}
                points={points}
                daily
                window={{ from: points[0]!.t, to: points[points.length - 1]!.t }}
                unit=""
                formatValue={(value) => format(value)}
                ariaLabel={`Subnet ${netuid} ${meta.label}, ${window}`}
                source={`sn-${netuid}-stat`}
              />
            ) : (
              <p className="mg-section-empty">
                {points.length === 1
                  ? `One daily reading of ${meta.label.toLowerCase()} so far: ${format(points[0]!.v)}.`
                  : `No daily reading of ${meta.label.toLowerCase()} over ${window}.`}
              </p>
            )
          }
          footnote={
            moved
              ? `${meta.definition} ${format(moved.first)} → ${format(moved.last)} (${change(moved.change)}) · ${formatNumber(points.length)} days`
              : meta.definition
          }
        />
        <AnalyticsSection
          id="daily"
          name="Daily"
          question="Every series, one row a day."
          className="mg-directory-section mg-directory-section--table-first"
          visual={
            <DataTable
              rows={[...rows].reverse()}
              columns={columns}
              rowKey={(row) => row.day}
              caption={`SN${netuid} daily statistics, ${window}`}
              captionCount={rows.length}
              link={RouterLink}
              loading={anyPending}
              error={
                allFailed ? (
                  <ErrorState
                    error={history.error}
                    onRetry={() => void history.refetch()}
                    context="daily statistics"
                  />
                ) : undefined
              }
              empty="No daily snapshot over the window yet."
              // At most 90 rows, the newest first.
              paginate={false}
              mobile="cards"
              source={`sn-${netuid}-stat-day`}
              storageKey="subnet-statistics-columns"
            />
          }
          footnote="each source's own daily snapshot, joined on the UTC day · a dash is a day that source has no reading for"
        />
        <AnalyticsSection
          id="changes"
          name="Changes"
          question="When the subnet's rules changed."
          visual={
            hyperparams.isError ? (
              <ErrorState
                error={hyperparams.error}
                onRetry={() => void hyperparams.refetch()}
                context="hyperparameter history"
              />
            ) : (
              <DataTable
                rows={changes}
                columns={CHANGE_COLUMNS}
                rowKey={(row) => row.id}
                caption={`SN${netuid} hyperparameter changes`}
                captionCount={changes.length}
                link={RouterLink}
                loading={hyperparams.isPending}
                empty={
                  oldestSnapshot?.observed_at
                    ? `No hyperparameter has changed since the first snapshot, ${oldestSnapshot.observed_at.slice(0, 10)}.`
                    : "No hyperparameter snapshot recorded yet."
                }
                pageSize={25}
                mobile="cards"
                source={`sn-${netuid}-hyperparam-change`}
              />
            )
          }
          footnote={`${snapshotCount(hyperparams.data?.data.entry_count ?? null)}, each a change the chain recorded · chain-direct`}
        />
        <MechanismsEvidence netuid={netuid} />
        <GammaEvidence netuid={netuid} />
        <Raw rows={rawRows} title={`SN${netuid} statistics API`} />
      </AnalyticsPage>
    </AppShell>
  );
}
