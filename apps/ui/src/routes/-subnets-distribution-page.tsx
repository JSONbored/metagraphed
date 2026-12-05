import { useMemo } from "react";
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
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
import { scoreStr, taoCompact } from "@/components/metagraphed/neuron-format";
import {
  DISTRIBUTION_METRICS,
  type DistributionMetric,
} from "@/components/metagraphed/subnet-metagraph/distribution-metrics";
import {
  METRIC_META,
  binNeurons,
  coldkeyTotals,
  gini,
  median,
  metricValue,
  topShare,
} from "@/components/metagraphed/subnet-metagraph/distribution-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { subnetMetagraphQuery } from "@/lib/metagraphed/queries";
import { formatDecimal, formatNumber, formatPct } from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type { MetagraphNeuron } from "@/lib/metagraphed/types";
import { Route } from "./subnets.$netuid_.distribution";

const SECTIONS = [
  { id: "spread", name: "Spread" },
  { id: "leaders", name: "Leaders" },
  { id: "owners", name: "Owners" },
  { id: "metrics", name: "Every metric" },
] as const;

const shortKey = (key?: string | null) =>
  typeof key === "string" && key.length > 14 ? `${key.slice(0, 6)}…${key.slice(-4)}` : (key ?? "—");

function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

interface MetricRow {
  metric: DistributionMetric;
  label: string;
  measured: number;
  zero: number;
  median: number | null;
  max: number | null;
  topTen: number | null;
  gini: number | null;
}

function metricRow(neurons: readonly MetagraphNeuron[], metric: DistributionMetric): MetricRow {
  const values = neurons
    .map((neuron) => metricValue(neuron, metric))
    .filter((v): v is number => v != null);
  return {
    metric,
    label: METRIC_META[metric].label,
    measured: values.length,
    zero: values.filter((v) => v === 0).length,
    median: median(values),
    max: values.length > 0 ? Math.max(...values) : null,
    topTen: topShare(values, 10),
    gini: gini(values),
  };
}

export function SubnetDistributionPage() {
  const { netuid } = Route.useParams();
  const { metric } = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const { data: result } = useSuspenseQuery(subnetMetagraphQuery(netuid));
  const metagraph = result.data;
  const neurons = metagraph.neurons;
  const unit = netuid === 0 ? "τ" : "α";
  const meta = METRIC_META[metric];
  const format = (value: number | null) =>
    value == null ? "—" : meta.scale === "ratio" ? scoreStr(value) : `${taoCompact(value)} ${unit}`;

  const paths = useMemo(() => [`/api/v1/subnets/${netuid}/metagraph`], [netuid]);
  const rows = useMemo(() => DISTRIBUTION_METRICS.map((m) => metricRow(neurons, m)), [neurons]);
  const current = rows.find((row) => row.metric === metric)!;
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
        label: `${meta.label} ${bin.label}${meta.scale === "amount" ? ` ${unit}` : ""}`,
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
    { label: "Top 10's share", value: current.topTen == null ? "—" : formatPct(current.topTen, 1) },
    { label: "Gini", value: current.gini == null ? "—" : formatDecimal(current.gini, 3) },
  ];

  const metricColumns: DataTableColumn<MetricRow>[] = [
    { key: "label", label: "Metric", kind: "text", lead: true, value: (row) => row.label },
    {
      key: "zero",
      label: "At zero",
      kind: "number",
      sortable: true,
      value: (row) => row.zero,
      format: (_, row) => `${formatNumber(row.zero)} of ${formatNumber(row.measured)}`,
    },
    {
      key: "topTen",
      label: "Top 10's share",
      kind: "number",
      sortable: true,
      value: (row) => row.topTen,
      format: (value) => (typeof value === "number" ? formatPct(value, 1) : "—"),
    },
    {
      key: "gini",
      label: "Gini",
      kind: "number",
      sortable: true,
      definition: "0 when every UID holds the same, 1 when one UID holds it all.",
      value: (row) => row.gini,
      format: (value) => (typeof value === "number" ? formatDecimal(value, 3) : "—"),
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
                  {current.topTen == null
                    ? "no holder measured"
                    : `the top ten hold ${formatPct(current.topTen, 1)}`}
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
                formatValue={(value) => `${formatNumber(value)} UIDs`}
                ariaLabel={`Subnet ${netuid} UIDs by ${meta.label.toLowerCase()}`}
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
                  href: neuron.hotkey ? `/accounts/${neuron.hotkey}` : undefined,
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
          id="metrics"
          name="Every metric"
          question="How concentrated each field is, side by side."
          visual={
            <DataTable
              rows={rows}
              columns={metricColumns}
              rowKey={(row) => row.metric}
              caption={`SN${netuid} concentration by metric`}
              captionCount={rows.length}
              paginate={false}
              mobile="cards"
              source={`sn-${netuid}-distribution-metric`}
            />
          }
          footnote="stake weight and emission are amounts; the rest are 0–1 scores"
        />
        <Raw rows={rawRows} title={`SN${netuid} metagraph API`} />
      </AnalyticsPage>
    </AppShell>
  );
}
