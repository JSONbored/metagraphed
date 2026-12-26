import { shortKey } from "@/lib/metagraphed/resolve-address";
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
  RangeControl,
  RankedRails,
  Raw,
  type DataTableColumn,
  type FactCells,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { SubnetNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { WeightCommitsEvidence } from "@/components/metagraphed/subnet-detail/weight-commits";
import { WeightDelegatesEvidence } from "@/components/metagraphed/subnet-detail/weight-delegates";
import { WeightSimilarityEvidence } from "@/components/metagraphed/subnet-detail/weight-similarity";
import { WeightMatrixHeatmap } from "@/components/metagraphed/subnet-metagraph/weight-matrix-heatmap";
import {
  WEIGHT_WINDOWS,
  type WeightWindow,
} from "@/components/metagraphed/subnet-metagraph/weight-windows";
import {
  formatGap,
  settersByGap,
  summarizeSetters,
} from "@/components/metagraphed/subnet-metagraph/weights-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { subnetWeightMatrixQuery, subnetWeightSettersQuery } from "@/lib/metagraphed/queries";
import { formatDecimal, formatNumber, formatPct } from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type { SubnetWeightSetter } from "@/lib/metagraphed/types";
import { Route } from "./subnets.$netuid_.weights";

const SECTIONS = [
  { id: "setters", name: "Setters" },
  { id: "share", name: "Share" },
  { id: "cadence", name: "Cadence" },
  { id: "matrix", name: "Matrix" },
  { id: "agreement", name: "Agreement" },
] as const;

const WINDOW_OPTIONS = WEIGHT_WINDOWS.map((value) => ({ value, label: value }));

const setterKey = (setter: SubnetWeightSetter) => setter.hotkey ?? `uid-${setter.uid ?? "?"}`;

const setterLabel = (setter: SubnetWeightSetter) =>
  setter.uid != null ? `UID ${setter.uid}` : shortKey(setter.hotkey);

const tempos = (value: number | null | undefined) =>
  typeof value === "number" ? formatDecimal(value, 2) : "—";

function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

const COLUMNS: DataTableColumn<SubnetWeightSetter>[] = [
  {
    key: "uid",
    label: "UID",
    kind: "number",
    sortable: true,
    value: (row) => row.uid,
  },
  {
    key: "hotkey",
    label: "Validator",
    kind: "link",
    lead: true,
    sortable: true,
    value: (row) => row.hotkey,
    format: (value) => shortKey(typeof value === "string" ? value : null),
    href: (row) => (row.hotkey ? `/validators/${row.hotkey}` : undefined),
  },
  {
    key: "weight_sets",
    label: "Weight sets",
    kind: "number",
    sortable: true,
    value: (row) => row.weight_sets,
    format: (value) => (typeof value === "number" ? formatNumber(value) : "—"),
  },
  {
    key: "share",
    label: "Share",
    kind: "number",
    sortable: true,
    definition: "This validator's share of every WeightsSet on the subnet over the window.",
    value: (row) => row.share,
    format: (value) => (typeof value === "number" ? formatPct(value, 1) : "—"),
  },
  {
    key: "since",
    label: "Since last set",
    kind: "number",
    sortable: true,
    definition: "From the validator's newest WeightsSet to the moment this window was read.",
    value: (row) => row.seconds_since_last_set ?? null,
    format: (_, row) => formatGap(row.seconds_since_last_set),
  },
  {
    key: "tempos",
    label: "Tempos since",
    kind: "number",
    sortable: true,
    definition: "The same gap in the subnet's tempos: one tempo is one epoch.",
    value: (row) => row.tempos_since_last_set ?? null,
    format: (_, row) => tempos(row.tempos_since_last_set),
  },
  {
    key: "status",
    label: "Status",
    kind: "status",
    sortable: true,
    value: (row) => (row.overdue === true ? "overdue" : row.overdue === false ? "current" : null),
  },
];

export function SubnetWeightsPage() {
  useHashAnchor();
  const { netuid } = Route.useParams();
  const { window } = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const setters = useQuery({ ...subnetWeightSettersQuery(netuid, window), retry: 0 });
  const matrix = useQuery({ ...subnetWeightMatrixQuery(netuid), retry: 0 });

  const paths = useMemo(
    () => [
      `/api/v1/subnets/${netuid}/weights/setters?window=${window}`,
      `/api/v1/subnets/${netuid}/weight-matrix`,
    ],
    [netuid, window],
  );
  const answer = setters.data?.data;
  const rows = useMemo(() => answer?.setters ?? [], [answer]);
  const summary = useMemo(() => summarizeSetters(rows, window), [rows, window]);
  const byGap = useMemo(() => settersByGap(rows).slice(0, 15), [rows]);
  const byShare = useMemo(
    () =>
      rows
        .filter((row) => typeof row.share === "number" && row.share > 0)
        .sort((a, b) => (b.share ?? 0) - (a.share ?? 0))
        .slice(0, 15),
    [rows],
  );
  const multiple = answer?.overdue_tempo_multiple ?? null;
  const overdueCount = answer?.overdue_setter_count ?? summary.overdue;
  const loading = setters.isPending;
  const setWindow = (next: WeightWindow) =>
    void navigate({ search: { window: next }, replace: true });

  const cells: FactCells = [
    { label: "Setters", value: formatNumber(answer?.distinct_setters ?? null), loading },
    { label: `Weight sets (${window})`, value: formatNumber(answer?.weight_sets ?? null), loading },
    {
      label: "Sets per setter per day",
      value: summary.setsPerSetterDay == null ? "—" : formatDecimal(summary.setsPerSetterDay, 1),
      loading,
    },
    {
      label: "Median gap",
      value:
        summary.medianTemposSince == null ? "—" : `${tempos(summary.medianTemposSince)} tempos`,
      loading,
    },
    { label: "Overdue", value: formatNumber(overdueCount), loading },
    {
      label: "Tempo",
      value: answer?.tempo != null ? `${formatNumber(answer.tempo)} blocks` : "—",
      loading,
    },
  ];

  const rawRows: RawRow[] = paths.map((path) => ({
    label: path.includes("/weight-matrix") ? "weight-matrix" : "weights/setters",
    value: `${API_BASE}${path}`,
    href: `${API_BASE}${path}`,
  }));

  const error = setters.isError ? (
    <ErrorState
      error={setters.error}
      onRetry={() => void setters.refetch()}
      context={`${window} weight setters`}
    />
  ) : null;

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
                { label: "Weights" },
              ]}
              name={`SN${netuid} weights`}
              sentence={
                <FactSentence>
                  The validators that set weights on the subnet, and how closely they keep up.{" "}
                  <Fact>
                    {loading
                      ? "loading setters"
                      : `${formatNumber(answer?.distinct_setters ?? 0)} validators set weights over ${window}`}
                  </Fact>{" "}
                  <Fact>
                    {loading
                      ? "loading cadence"
                      : overdueCount > 0
                        ? `${formatNumber(overdueCount)} overdue`
                        : "none overdue"}
                  </Fact>
                </FactSentence>
              }
              cells={cells}
              live={{
                updatedAt: answer?.observed_at ?? null,
                source: "chain-direct WeightsSet events",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
            <SubnetNavigation netuid={netuid} />
          </>
        }
      >
        <AnalyticsSection
          id="setters"
          name="Setters"
          question="Every validator that set weights over the window."
          className="mg-directory-section mg-directory-section--table-first"
          controls={
            <RangeControl
              label="Window"
              options={WINDOW_OPTIONS}
              value={window}
              onChange={setWindow}
            />
          }
          visual={
            <DataTable
              rows={rows}
              columns={COLUMNS}
              rowKey={setterKey}
              caption={`SN${netuid} weight setters, ${window}`}
              captionCount={rows.length}
              link={RouterLink}
              loading={loading}
              error={error ?? undefined}
              empty="No validator set weights on this subnet over the window."
              // One row per validator: at most the subnet's permits.
              paginate={false}
              mobile="cards"
              source={`sn-${netuid}-setter`}
            />
          }
          footnote={
            multiple != null && answer?.tempo != null
              ? `overdue after ${formatNumber(multiple)} tempos (${formatNumber(multiple * answer.tempo)} blocks) without a set · chain-direct`
              : "chain-direct WeightsSet events"
          }
        />
        <AnalyticsSection
          id="share"
          name="Share"
          question="Whose weight sets the subnet runs on."
          visual={
            error ??
            (byShare.length > 0 ? (
              <RankedRails
                items={byShare.map((row) => ({
                  key: setterKey(row),
                  label: setterLabel(row),
                  value: row.share ?? 0,
                  href: row.hotkey ? `/validators/${row.hotkey}` : undefined,
                  detail: [
                    { key: "hotkey", label: "Hotkey", value: shortKey(row.hotkey) },
                    { key: "sets", label: "Weight sets", value: formatNumber(row.weight_sets) },
                  ],
                }))}
                formatValue={(value) => formatPct(value, 1)}
                columns={{ value: "Share", name: "Validator", track: "Share of weight sets" }}
                ariaLabel={`Subnet ${netuid} validators by share of weight sets`}
                source={`sn-${netuid}-setter`}
              />
            ) : loading ? null : (
              <p className="mg-section-empty">No weight sets over the window.</p>
            ))
          }
          footnote={
            summary.topShare != null
              ? `the busiest validator made ${formatPct(summary.topShare, 1)} of ${formatNumber(summary.sets)} sets`
              : undefined
          }
        />
        <AnalyticsSection
          id="cadence"
          name="Cadence"
          question="Who is falling behind."
          visual={
            error ??
            (byGap.length > 0 ? (
              <RankedRails
                items={byGap.map((row) => ({
                  key: setterKey(row),
                  label: setterLabel(row),
                  value: row.tempos_since_last_set ?? 0,
                  href: row.hotkey ? `/validators/${row.hotkey}` : undefined,
                  detail: [
                    { key: "hotkey", label: "Hotkey", value: shortKey(row.hotkey) },
                    {
                      key: "since",
                      label: "Since last set",
                      value: formatGap(row.seconds_since_last_set),
                    },
                    {
                      key: "status",
                      label: "Status",
                      value: row.overdue === true ? "overdue" : "current",
                    },
                  ],
                }))}
                formatValue={(value) => `${formatDecimal(value, 2)} tempos`}
                columns={{ value: "Gap", name: "Validator", track: "Tempos since last set" }}
                ariaLabel={`Subnet ${netuid} validators by tempos since their last weight set`}
                source={`sn-${netuid}-setter`}
              />
            ) : loading ? null : (
              <p className="mg-section-empty">No validator&apos;s last set is known.</p>
            ))
          }
          footnote="the longest gaps first, measured when the window was read"
        />
        <AnalyticsSection
          id="matrix"
          name="Matrix"
          question="Which UIDs each validator's current weights land on."
          visual={
            matrix.isError ? (
              <ErrorState
                error={matrix.error}
                onRetry={() => void matrix.refetch()}
                context="weight matrix"
              />
            ) : matrix.data?.data.degraded === false && matrix.data.data.setters.length > 0 ? (
              <WeightMatrixHeatmap matrix={matrix.data.data} />
            ) : matrix.isPending ? null : (
              <p className="mg-section-empty">No validator&apos;s current weights are recorded.</p>
            )
          }
          footnote="each validator's current weight vector, not the window above"
        />
        <AnalyticsSection
          id="agreement"
          name="Agreement"
          question="How alike the validators weight the miners, and who follows whom."
          empty={false}
        >
          <WeightSimilarityEvidence netuid={netuid} />
          <WeightDelegatesEvidence netuid={netuid} />
          <WeightCommitsEvidence netuid={netuid} />
        </AnalyticsSection>
        <Raw rows={rawRows} title={`SN${netuid} weights API`} />
      </AnalyticsPage>
    </AppShell>
  );
}
