import { shortKey } from "@/lib/metagraphed/resolve-address";
import { useMemo } from "react";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { metagraphedQueryInvalidationTarget } from "@/hooks/use-api-base";
import {
  AnalyticsPage,
  AnalyticsSection,
  DataTable,
  EntityHero,
  Fact,
  FactSentence,
  FilterField,
  FilterSelect,
  RankedRails,
  Raw,
  StackedColumns,
  type DataTableColumn,
  type FactCells,
  type RawRow,
  type StackedColumn,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { SubnetNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { ErrorState } from "@/components/metagraphed/states";
import { scoreStr, taoCompact } from "@/components/metagraphed/neuron-format";
import {
  DISTRIBUTION_METRICS,
  type DistributionMetric,
} from "@/components/metagraphed/subnet-metagraph/distribution-metrics";
import {
  METRIC_META,
  binNeurons,
  coldkeyTotals,
  median,
  metricValue,
} from "@/components/metagraphed/subnet-metagraph/distribution-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import {
  subnetConcentrationQuery,
  subnetMetagraphQuery,
  subnetPerformanceQuery,
} from "@/lib/metagraphed/queries";
import { formatDecimal, formatNumber, formatPct } from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type {
  ConcentrationMetrics,
  ScoreDistribution,
  SubnetConcentration,
  SubnetPerformance,
} from "@/lib/metagraphed/types";
import { Route } from "./subnets.$netuid_.distribution";

const SECTIONS = [
  { id: "spread", name: "Spread" },
  { id: "leaders", name: "Leaders" },
  { id: "owners", name: "Owners" },
  { id: "concentration", name: "Concentration" },
  { id: "scores", name: "Scores" },
] as const;

function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

interface ConcentrationRow {
  key: string;
  label: string;
  card: ConcentrationMetrics | undefined;
}

/** The API's own scorecards, one per lens: counted over the holders above zero. */
function concentrationRows(
  concentration: SubnetConcentration | undefined,
  performance: SubnetPerformance | undefined,
): ConcentrationRow[] {
  return [
    { key: "stake", label: "Voting weight, per UID", card: concentration?.stake },
    { key: "entity_stake", label: "Voting weight, per coldkey", card: concentration?.entity_stake },
    {
      key: "validator_stake",
      label: "Validator voting weight",
      card: concentration?.validator_stake,
    },
    { key: "emission", label: "Emission, per UID", card: concentration?.emission },
    {
      key: "entity_emission",
      label: "Emission, per coldkey",
      card: concentration?.entity_emission,
    },
    { key: "incentive", label: "Incentive", card: performance?.incentive },
    { key: "dividends", label: "Dividends, validators", card: performance?.dividends },
  ];
}

interface ScoreRow {
  key: string;
  label: string;
  spread: ScoreDistribution | undefined;
}

/** The scorecard the API publishes for the page's metric, if it publishes one. */
function cardFor(
  metric: DistributionMetric,
  concentration: SubnetConcentration | undefined,
  performance: SubnetPerformance | undefined,
): ConcentrationMetrics | undefined {
  if (metric === "stake") return concentration?.stake;
  if (metric === "emission") return concentration?.emission;
  if (metric === "incentive") return performance?.incentive;
  if (metric === "dividends") return performance?.dividends;
  return undefined;
}

export function SubnetDistributionPage() {
  const { netuid } = Route.useParams();
  const { metric } = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const { data: result } = useSuspenseQuery(subnetMetagraphQuery(netuid));
  const concentrationQuery = useQuery({ ...subnetConcentrationQuery(netuid), retry: 0 });
  const performanceQuery = useQuery({ ...subnetPerformanceQuery(netuid), retry: 0 });
  const concentration = concentrationQuery.data?.data;
  const performance = performanceQuery.data?.data;
  const metagraph = result.data;
  const neurons = metagraph.neurons;
  const unit = metric === "stake" ? "" : netuid === 0 ? " τ" : " α";
  const meta = METRIC_META[metric];
  const format = (value: number | null) =>
    value == null ? "—" : meta.scale === "ratio" ? scoreStr(value) : `${taoCompact(value)}${unit}`;

  const paths = useMemo(
    () => [
      `/api/v1/subnets/${netuid}/metagraph`,
      `/api/v1/subnets/${netuid}/concentration`,
      `/api/v1/subnets/${netuid}/performance`,
    ],
    [netuid],
  );
  const values = useMemo(
    () =>
      neurons.map((neuron) => metricValue(neuron, metric)).filter((v): v is number => v != null),
    [neurons, metric],
  );
  const current = {
    measured: values.length,
    zero: values.filter((v) => v === 0).length,
    median: median(values),
    max: values.length > 0 ? Math.max(...values) : null,
  };
  const card = cardFor(metric, concentration, performance);
  const cardLoading = concentrationQuery.isPending || performanceQuery.isPending;
  const rows = useMemo(
    () => concentrationRows(concentration, performance),
    [concentration, performance],
  );
  const scoreRows: ScoreRow[] = [
    { key: "consensus", label: "Consensus", spread: performance?.consensus },
    { key: "validator_trust", label: "Validator trust", spread: performance?.validator_trust },
  ];
  const binned = useMemo(() => binNeurons(neurons, metric), [neurons, metric]);
  const owners = useMemo(() => coldkeyTotals(neurons, metric), [neurons, metric]);
  const leaders = useMemo(() => {
    const valued = neurons
      .map((neuron) => ({ neuron, v: metricValue(neuron, metric) ?? 0 }))
      .filter((x) => x.v > 0);
    const total = valued.reduce((sum, x) => sum + x.v, 0);
    return valued
      .sort((a, b) => b.v - a.v)
      .slice(0, 15)
      .map((x) => ({ ...x, share: total > 0 ? x.v / total : 0 }));
  }, [neurons, metric]);

  const columns: StackedColumn[] = useMemo(() => {
    const segments = (validators: number, miners: number) => [
      { key: "validators", label: "Validators", value: validators },
      { key: "miners", label: "Miners", value: miners },
    ];
    return [
      {
        key: "zero",
        label: `${meta.label} of zero`,
        axisLabel: "0",
        total: binned.zero.validators + binned.zero.miners,
        segments: segments(binned.zero.validators, binned.zero.miners),
      },
      ...binned.bins.map((bin) => ({
        key: bin.key,
        label: `${meta.label} ${bin.label}${meta.scale === "amount" ? unit : ""}`,
        axisLabel: bin.label,
        total: bin.validators + bin.miners,
        segments: segments(bin.validators, bin.miners),
      })),
    ];
  }, [binned, meta, unit]);

  const setMetric = (next: DistributionMetric) =>
    void navigate({ search: { metric: next }, replace: true });

  const cells: FactCells = [
    { label: "UIDs measured", value: formatNumber(current.measured) },
    { label: "At zero", value: formatNumber(current.zero) },
    { label: "Median", value: format(current.median) },
    { label: "Largest", value: format(current.max) },
    {
      label: "Top 10% hold",
      value: card?.top_10pct_share == null ? "—" : formatPct(card.top_10pct_share, 1),
      loading: cardLoading,
    },
    {
      label: "Gini",
      value: card?.gini == null ? "—" : formatDecimal(card.gini, 3),
      loading: cardLoading,
    },
  ];

  const pct = (value: unknown) => (typeof value === "number" ? formatPct(value, 1) : "—");
  const concentrationColumns: DataTableColumn<ConcentrationRow>[] = [
    { key: "label", label: "Lens", kind: "text", lead: true, value: (row) => row.label },
    {
      key: "holders",
      label: "Holders",
      kind: "number",
      sortable: true,
      definition: "UIDs or coldkeys above zero: every figure on the row is counted over them.",
      value: (row) => row.card?.holders ?? null,
      format: (value) => (typeof value === "number" ? formatNumber(value) : "—"),
    },
    {
      key: "gini",
      label: "Gini",
      kind: "number",
      sortable: true,
      definition:
        "Zero for equal values or one participant. Higher values indicate greater inequality.",
      value: (row) => row.card?.gini ?? null,
      format: (value) => (typeof value === "number" ? formatDecimal(value, 3) : "—"),
    },
    {
      key: "nakamoto",
      label: "Nakamoto",
      kind: "number",
      sortable: true,
      definition: "The fewest holders that together hold more than half.",
      value: (row) => row.card?.nakamoto_coefficient ?? null,
      format: (value) => (typeof value === "number" ? formatNumber(value) : "—"),
    },
    {
      key: "top1",
      label: "Top 1%",
      kind: "number",
      sortable: true,
      value: (row) => row.card?.top_1pct_share ?? null,
      format: pct,
    },
    {
      key: "top10",
      label: "Top 10%",
      kind: "number",
      sortable: true,
      value: (row) => row.card?.top_10pct_share ?? null,
      format: pct,
    },
  ];
  const score = (value: unknown) => (typeof value === "number" ? scoreStr(value) : "—");
  const scoreColumns: DataTableColumn<ScoreRow>[] = [
    { key: "label", label: "Score", kind: "text", lead: true, value: (row) => row.label },
    {
      key: "count",
      label: "UIDs",
      kind: "number",
      value: (row) => row.spread?.count ?? null,
      format: (value) => (typeof value === "number" ? formatNumber(value) : "—"),
    },
    {
      key: "p10",
      label: "p10",
      kind: "number",
      value: (row) => row.spread?.p10 ?? null,
      format: score,
    },
    {
      key: "p50",
      label: "Median",
      kind: "number",
      value: (row) => row.spread?.p50 ?? null,
      format: score,
    },
    {
      key: "p90",
      label: "p90",
      kind: "number",
      value: (row) => row.spread?.p90 ?? null,
      format: score,
    },
    {
      key: "mean",
      label: "Mean",
      kind: "number",
      value: (row) => row.spread?.mean ?? null,
      format: score,
    },
  ];

  const rawRows: RawRow[] = [
    ...paths.map((path) => ({
      label: "metagraph",
      value: `${API_BASE}${path}`,
      href: `${API_BASE}${path}`,
    })),
    ...(metagraph.block_number != null
      ? [{ label: "block", value: String(metagraph.block_number) }]
      : []),
  ];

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
                { label: "Distribution" },
              ]}
              name={`SN${netuid} distribution`}
              sentence={
                <FactSentence>
                  How the subnet&apos;s {meta.label.toLowerCase()} spreads across its UIDs.{" "}
                  <Fact>{formatNumber(current.zero)} UIDs at zero</Fact>{" "}
                  <Fact>
                    {card?.top_10pct_share == null
                      ? `${formatNumber(current.measured)} UIDs measured`
                      : `the top 10% hold ${formatPct(card.top_10pct_share, 1)}`}
                  </Fact>
                </FactSentence>
              }
              cells={cells}
              live={{
                updatedAt: metagraph.captured_at ?? result.meta?.generated_at ?? null,
                source: "chain-direct metagraph",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
            <SubnetNavigation netuid={netuid} />
          </>
        }
      >
        <AnalyticsSection
          id="spread"
          name="Spread"
          question={`How many UIDs hold how much ${meta.label.toLowerCase()}.`}
          controls={
            <FilterField label="Metric">
              <FilterSelect
                className="min-h-11 appearance-auto!"
                value={metric}
                onChange={(event) => setMetric(event.target.value as DistributionMetric)}
              >
                {DISTRIBUTION_METRICS.map((m) => (
                  <option key={m} value={m}>
                    {METRIC_META[m].label}
                  </option>
                ))}
              </FilterSelect>
            </FilterField>
          }
          visual={
            current.measured > 0 ? (
              <StackedColumns
                id={`sn-${netuid}-distribution`}
                columns={columns}
                seriesOrder={["validators", "miners"]}
                formatValue={(value) => `${formatNumber(value)} ${value === 1 ? "UID" : "UIDs"}`}
                ariaLabel={`Subnet ${netuid} UIDs by ${meta.label.toLowerCase()}`}
                columnLabel="Range"
                columnSource={`sn-${netuid}-distribution-bin`}
              />
            ) : (
              <p className="mg-section-empty">
                The metagraph carries no {meta.label} for this subnet.
              </p>
            )
          }
          footnote={[
            meta.definition,
            meta.scale === "amount" ? "bins by powers of ten" : "bins in tenths",
            binned.unread > 0 ? `${formatNumber(binned.unread)} UIDs unread` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        />
        <AnalyticsSection
          id="leaders"
          name="Leaders"
          question={`The UIDs with the most ${meta.label.toLowerCase()}.`}
          visual={
            leaders.length > 0 ? (
              <RankedRails
                items={leaders.map(({ neuron, v, share }) => ({
                  key: String(neuron.uid),
                  label: `UID ${neuron.uid}`,
                  value: share,
                  href: neuron.hotkey
                    ? `/${neuron.validator_permit === true ? "validators" : "accounts"}/${neuron.hotkey}`
                    : undefined,
                  detail: [
                    { key: "value", label: meta.label, value: format(v) },
                    { key: "hotkey", label: "Hotkey", value: shortKey(neuron.hotkey) },
                    {
                      key: "role",
                      label: "Role",
                      value: neuron.validator_permit === true ? "validator" : "miner",
                    },
                  ],
                }))}
                formatValue={(value) => formatPct(value, 1)}
                columns={{
                  value: "Share",
                  name: "UID",
                  track: `Share of ${meta.label.toLowerCase()}`,
                }}
                ariaLabel={`Subnet ${netuid} UIDs by share of ${meta.label.toLowerCase()}`}
                source={`sn-${netuid}-distribution-uid`}
              />
            ) : (
              <p className="mg-section-empty">No UID holds any {meta.label.toLowerCase()}.</p>
            )
          }
          footnote="the fifteen largest, as shares of the subnet's total"
        />
        <AnalyticsSection
          id="owners"
          name="Owners"
          question={`Which coldkeys hold the ${meta.label.toLowerCase()}, across all their UIDs.`}
          visual={
            owners.length > 0 ? (
              <RankedRails
                items={owners.map((row) => ({
                  key: row.coldkey,
                  label: shortKey(row.coldkey),
                  value: row.share,
                  href: `/accounts/${row.coldkey}`,
                  detail: [
                    { key: "uids", label: "UIDs", value: formatNumber(row.uids) },
                    { key: "total", label: meta.label, value: format(row.total) },
                  ],
                }))}
                formatValue={(value) => formatPct(value, 1)}
                columns={{
                  value: "Share",
                  name: "Coldkey",
                  track: `Share of ${meta.label.toLowerCase()}`,
                }}
                ariaLabel={`Subnet ${netuid} coldkeys by share of ${meta.label.toLowerCase()}`}
                source={`sn-${netuid}-distribution-coldkey`}
              />
            ) : (
              <p className="mg-section-empty">No coldkey holds any {meta.label.toLowerCase()}.</p>
            )
          }
          footnote="a coldkey's UIDs summed; the fifteen largest"
        />
        <AnalyticsSection
          id="concentration"
          name="Concentration"
          question="How concentrated are voting weight and rewards?"
          visual={
            <DataTable
              rows={rows}
              columns={concentrationColumns}
              rowKey={(row) => row.key}
              caption={`SN${netuid} concentration by lens`}
              captionCount={rows.length}
              loading={concentrationQuery.isPending || performanceQuery.isPending}
              error={
                concentrationQuery.isError || performanceQuery.isError ? (
                  <ErrorState
                    error={concentrationQuery.error ?? performanceQuery.error}
                    onRetry={() => {
                      void concentrationQuery.refetch();
                      void performanceQuery.refetch();
                    }}
                    context="concentration scorecards"
                  />
                ) : undefined
              }
              paginate={false}
              mobile="cards"
              source={`sn-${netuid}-distribution-lens`}
            />
          }
          footnote="counted over holders above zero · /concentration and /performance"
        />
        <AnalyticsSection
          id="scores"
          name="Scores"
          question="Where the 0–1 consensus scores sit across the UIDs."
          visual={
            <DataTable
              rows={scoreRows}
              columns={scoreColumns}
              rowKey={(row) => row.key}
              caption={`SN${netuid} score spread`}
              captionCount={scoreRows.length}
              loading={performanceQuery.isPending}
              paginate={false}
              mobile="cards"
              source={`sn-${netuid}-distribution-score`}
            />
          }
          footnote="validator trust over permitted validators; the rest over every UID"
        />
        <Raw rows={rawRows} title={`SN${netuid} metagraph API`} />
      </AnalyticsPage>
    </AppShell>
  );
}
