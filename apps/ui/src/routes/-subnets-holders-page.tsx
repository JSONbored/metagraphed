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
  LineWithWindow,
  RankedRails,
  Raw,
  type DataTableColumn,
  type FactCells,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { SubnetNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { AlphaPoolsEvidence } from "@/components/metagraphed/subnet-detail/alpha-pools";
import { BasketsEvidence } from "@/components/metagraphed/subnet-detail/baskets";
import { OwnerInsidersEvidence } from "@/components/metagraphed/subnet-detail/owner-insiders";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { scoreStr, taoCompact } from "@/components/metagraphed/neuron-format";
import {
  concentrationLenses,
  unlistedShare,
  type ConcentrationLensRow,
} from "@/components/metagraphed/subnet-metagraph/holders-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import {
  HOLDER_LIMIT,
  subnetConcentrationHistoryQuery,
  subnetConcentrationQuery,
  subnetHoldersQuery,
} from "@/lib/metagraphed/queries";
import { formatNumber, formatPct } from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type { SubnetHolderEntry } from "@/lib/metagraphed/types";
import { Route } from "./subnets.$netuid_.holders";

const ROOT_HOLDERS_MESSAGE = "Root TAO holdings are outside the subnet alpha ledger.";

const SECTIONS = [
  { id: "holders", name: "Holders" },
  { id: "concentration", name: "Concentration" },
  { id: "drift", name: "Drift" },
  { id: "alpha-pools", name: "Alpha pools" },
  { id: "baskets", name: "Root baskets" },
  { id: "owner-insiders", name: "Owner & insiders" },
] as const;

const share = (value: unknown) => (typeof value === "number" ? formatPct(value, 2) : "—");

function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

function holderColumns(netuid: number): DataTableColumn<SubnetHolderEntry & { rank: number }>[] {
  const unit = netuid === 0 ? "τ" : "α";
  return [
    { key: "rank", label: "#", kind: "number", sortable: true, value: (row) => row.rank },
    {
      key: "coldkey",
      label: "Coldkey",
      kind: "link",
      lead: true,
      value: (row) => row.coldkey,
      format: (value) => shortKey(typeof value === "string" ? value : null),
      href: (row) => `/accounts/${row.coldkey}`,
    },
    {
      key: "alpha",
      label: `Held (${unit})`,
      kind: "number",
      sortable: true,
      value: (row) => row.alpha,
      format: (value) => (typeof value === "number" ? taoCompact(value) : "—"),
    },
    {
      key: "share_of_total",
      label: "Share",
      kind: "number",
      sortable: true,
      value: (row) => row.share_of_total,
      format: share,
    },
    {
      key: "hotkey_count",
      label: "Through hotkeys",
      kind: "number",
      sortable: true,
      definition: "How many hotkeys this coldkey's stake on the subnet sits behind.",
      value: (row) => row.hotkey_count,
    },
  ];
}

const LENS_COLUMNS: DataTableColumn<ConcentrationLensRow>[] = [
  { key: "lens", label: "Lens", kind: "text", lead: true, value: (row) => row.lens },
  {
    key: "holders",
    label: "Holders",
    kind: "number",
    value: (row) => row.metrics.holders ?? null,
  },
  {
    key: "gini",
    label: "Gini",
    kind: "number",
    definition:
      "Zero for equal values or one participant. Higher values indicate greater inequality.",
    value: (row) => row.metrics.gini ?? null,
    format: (value) => (typeof value === "number" ? scoreStr(value) : "—"),
  },
  {
    key: "hhi_normalized",
    label: "HHI (normalized)",
    kind: "number",
    definition: "Sum of squared shares, rescaled so 0 is an even split and 1 a monopoly.",
    value: (row) => row.metrics.hhi_normalized ?? null,
    format: (value) => (typeof value === "number" ? scoreStr(value) : "—"),
  },
  {
    key: "nakamoto",
    label: "Nakamoto",
    kind: "number",
    definition: "The fewest UIDs or coldkeys with a combined share above 50%.",
    value: (row) => row.metrics.nakamoto_coefficient ?? null,
  },
  {
    key: "top_1pct",
    label: "Top 1%",
    kind: "number",
    value: (row) => row.metrics.top_1pct_share ?? null,
    format: share,
  },
  {
    key: "top_5pct",
    label: "Top 5%",
    kind: "number",
    value: (row) => row.metrics.top_5pct_share ?? null,
    format: share,
  },
];

export function SubnetHoldersPage() {
  useHashAnchor();
  const { netuid } = Route.useParams();
  const queryClient = useQueryClient();
  const holders = useQuery({ ...subnetHoldersQuery(netuid, HOLDER_LIMIT), retry: 0 });
  const concentration = useQuery({ ...subnetConcentrationQuery(netuid), retry: 0 });
  const history = useQuery({ ...subnetConcentrationHistoryQuery(netuid, "90d"), retry: 0 });

  const paths = useMemo(
    () => [
      `/api/v1/subnets/${netuid}/holders?limit=${HOLDER_LIMIT}`,
      `/api/v1/subnets/${netuid}/concentration`,
      `/api/v1/subnets/${netuid}/concentration/history`,
    ],
    [netuid],
  );
  const columns = useMemo(() => holderColumns(netuid), [netuid]);
  const answer = holders.data?.data;
  const rows = useMemo(
    () => (answer?.holders ?? []).map((holder, index) => ({ ...holder, rank: index + 1 })),
    [answer],
  );
  const lenses = concentrationLenses(concentration.data?.data);
  const entityStake = concentration.data?.data.entity_stake;
  const points = useMemo(
    () =>
      (history.data?.data.points ?? [])
        .flatMap((point) =>
          typeof point.stake_gini === "number"
            ? [{ t: Date.parse(`${point.snapshot_date}T00:00:00Z`), v: point.stake_gini }]
            : [],
        )
        .filter((point) => Number.isFinite(point.t))
        .sort((a, b) => a.t - b.t),
    [history.data],
  );
  const unit = netuid === 0 ? "τ" : "α";
  const asset = netuid === 0 ? "TAO" : "alpha";
  const rest = unlistedShare(rows.map((row) => row.share_of_total));

  const cells: FactCells = [
    {
      label: "Holders",
      value: formatNumber(answer?.holder_count ?? null),
      loading: holders.isPending,
    },
    {
      label: netuid === 0 ? "TAO measured" : "Alpha measured",
      value: answer?.total_alpha != null ? `${taoCompact(answer.total_alpha)} ${unit}` : "—",
      loading: holders.isPending,
    },
    {
      label: "Top 5 / 10 / 20",
      value: answer
        ? [
            answer.concentration.top5_share,
            answer.concentration.top10_share,
            answer.concentration.top20_share,
          ]
            .map((value) => share(value))
            .join(" / ")
        : "—",
      loading: holders.isPending,
    },
    {
      label: "Majority by coldkey",
      value: formatNumber(entityStake?.nakamoto_coefficient ?? null),
      loading: concentration.isPending,
    },
    {
      label: "Voting weight Gini",
      value: typeof entityStake?.gini === "number" ? scoreStr(entityStake.gini) : "—",
      loading: concentration.isPending,
    },
  ];

  const rawRows: RawRow[] = paths.map((path) => ({
    label: path.split("/").slice(4).join("/"),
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
                { label: "Holders" },
              ]}
              name={`SN${netuid} holders`}
              sentence={
                <FactSentence>
                  How holdings and voting weight are distributed.{" "}
                  <Fact>
                    {holders.isPending
                      ? "loading holders"
                      : answer?.holder_count != null
                        ? `${formatNumber(answer.holder_count)} coldkeys hold ${asset}`
                        : "holder count unavailable"}
                  </Fact>{" "}
                  <Fact>
                    {concentration.isPending
                      ? "loading concentration"
                      : entityStake?.nakamoto_coefficient != null
                        ? `${formatNumber(entityStake.nakamoto_coefficient)} coldkeys account for over half the voting weight`
                        : "concentration unavailable"}
                  </Fact>
                </FactSentence>
              }
              cells={cells}
              live={{
                updatedAt: answer?.captured_at ?? null,
                source: "chain-direct positions",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
            <SubnetNavigation netuid={netuid} />
          </>
        }
      >
        <AnalyticsSection
          id="holders"
          name="Holders"
          question={`The largest holders of the subnet's ${asset}.`}
          visual={
            <div className="space-y-3">
              {rows.length > 0 ? (
                <RankedRails
                  items={rows.slice(0, 10).map((row) => ({
                    key: row.coldkey,
                    label: shortKey(row.coldkey),
                    value: row.alpha,
                    ...(row.share_of_total === null ? {} : { secondary: row.share_of_total }),
                    href: `/accounts/${row.coldkey}`,
                    detail: [
                      { key: "held", label: "Held", value: `${taoCompact(row.alpha)} ${unit}` },
                      { key: "share", label: "Share", value: formatPct(row.share_of_total, 2) },
                      {
                        key: "hotkeys",
                        label: "Through hotkeys",
                        value: formatNumber(row.hotkey_count),
                      },
                    ],
                  }))}
                  formatValue={taoCompact}
                  formatSecondary={(value) => formatPct(value, 2)}
                  scale="sqrt"
                  secondaryScale="own"
                  columns={{
                    value: `Held (${unit})`,
                    name: "Coldkey",
                    track: "Relative",
                    secondary: "Share",
                  }}
                  ariaLabel={`Largest holders on subnet ${netuid}`}
                  source={`sn-${netuid}-holder-rails`}
                />
              ) : null}
              <DataTable
                rows={rows}
                columns={columns}
                rowKey={(row) => row.coldkey}
                caption={`SN${netuid} top holders`}
                captionCount={null}
                link={RouterLink}
                loading={holders.isPending}
                error={
                  holders.isError ? (
                    <ErrorState
                      error={holders.error}
                      onRetry={() => void holders.refetch()}
                      context="subnet holders"
                    />
                  ) : answer?.degraded ? (
                    <p className="mg-section-empty">
                      {answer.degraded.reason === "root_not_in_alpha_map"
                        ? ROOT_HOLDERS_MESSAGE
                        : `Holders are unavailable while the position ledger is unproven (${answer.degraded.reason}).`}
                    </p>
                  ) : undefined
                }
                empty={
                  netuid === 0 ? ROOT_HOLDERS_MESSAGE : "No alpha holders recorded on this subnet."
                }
                pageSize={25}
                mobile="cards"
                source={`sn-${netuid}-holder`}
              />
            </div>
          }
          footnote={
            netuid === 0
              ? "Voting weight below comes from registered UIDs."
              : rest != null
                ? `the ${formatNumber(rows.length)} largest of ${formatNumber(answer?.holder_count ?? null)} · ${formatPct(rest, 1)} held by the rest · includes stake behind hotkeys with no UID here`
                : "includes stake behind hotkeys with no UID on this subnet"
          }
        />
        <AnalyticsSection
          id="concentration"
          name="Concentration"
          question="How evenly voting weight and emission are spread."
          visual={
            <DataTable
              rows={lenses}
              columns={LENS_COLUMNS}
              rowKey={(row) => row.key}
              caption={`SN${netuid} concentration`}
              captionCount={null}
              loading={concentration.isPending}
              error={
                concentration.isError ? (
                  <ErrorState
                    error={concentration.error}
                    onRetry={() => void concentration.refetch()}
                    context="concentration"
                  />
                ) : undefined
              }
              empty="No concentration reading for this subnet."
              paginate={false}
              mobile="cards"
              source={`sn-${netuid}-lens`}
            />
          }
          footnote="Each coldkey groups its registered UIDs. Voting weight can include a weighted Root contribution."
        />
        <AnalyticsSection
          id="drift"
          name="Drift"
          question="Is voting weight becoming more concentrated?"
          visual={
            history.isPending ? (
              <LineWithWindow
                id={`sn-${netuid}-gini`}
                points={[]}
                window={{ from: 0, to: 0 }}
                unit=""
                ariaLabel={`Subnet ${netuid} voting weight Gini by day`}
                source={`sn-${netuid}-gini`}
                loading
              />
            ) : history.isError ? (
              <ErrorState
                error={history.error}
                onRetry={() => void history.refetch()}
                context="concentration history"
              />
            ) : points.length > 1 ? (
              <LineWithWindow
                id={`sn-${netuid}-gini`}
                points={points}
                daily
                window={{ from: points[0]!.t, to: points[points.length - 1]!.t }}
                unit=""
                formatValue={(v) => scoreStr(v)}
                ariaLabel={`Subnet ${netuid} voting weight Gini by day`}
                source={`sn-${netuid}-gini`}
              />
            ) : (
              <p className="mg-section-empty">Fewer than two daily readings so far.</p>
            )
          }
          footnote={`voting weight Gini by UID, one reading a day · ${formatNumber(points.length)} days`}
        />
        <AlphaPoolsEvidence netuid={netuid} />
        <BasketsEvidence netuid={netuid} />
        <OwnerInsidersEvidence netuid={netuid} />
        <Raw rows={rawRows} title={`SN${netuid} holder API`} />
      </AnalyticsPage>
    </AppShell>
  );
}
