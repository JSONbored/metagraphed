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
  RangeControl,
  Raw,
  type DataTableColumn,
  type FactCells,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { SubnetNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { HistoryPageControls } from "@/components/metagraphed/history-page-controls";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { ParticipationSection } from "@/components/metagraphed/subnet-detail/participation";
import { WINDOW_OPTIONS } from "@/components/metagraphed/subnet-detail/subnet-detail-logic";
import { SubnetTimelineSection } from "@/components/metagraphed/subnet-detail/timeline";
import {
  costCursor,
  medianTenure,
  newestObservedAt,
  priceTrend,
  shortTenureCount,
  tenureDays,
} from "@/components/metagraphed/subnet-metagraph/registration-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import {
  subnetBurnHistoryQuery,
  subnetDeregistrationsQuery,
  subnetEventsQuery,
  subnetHyperparametersQuery,
  subnetRegistrationsQuery,
} from "@/lib/metagraphed/queries";
import { formatDecimal, formatNumber, formatPct, formatTao } from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type {
  AccountEvent,
  SubnetBurnHistoryPoint,
  SubnetDeregistrationEvent,
  SubnetSettings,
} from "@/lib/metagraphed/types";
import type { TrailingWindow } from "@/lib/metagraphed/url-state";
import { Route } from "./subnets.$netuid_.registrations";

const SECTIONS = [
  { id: "cost", name: "Cost" },
  { id: "arrivals", name: "Arrivals" },
  { id: "evictions", name: "Evictions" },
  { id: "rules", name: "Rules" },
  { id: "participation", name: "Participation" },
  { id: "timeline", name: "Timeline" },
] as const;

interface RuleRow {
  key: string;
  label: string;
  value: string;
  definition: string;
}

const RULE_COLUMNS: DataTableColumn<RuleRow>[] = [
  { key: "label", label: "Rule", kind: "text", lead: true, value: (row) => row.label },
  { key: "value", label: "Value", kind: "text", align: "right", value: (row) => row.value },
  {
    key: "definition",
    label: "What it does",
    kind: "text",
    wrap: true,
    value: (row) => row.definition,
  },
];

const blocks = (value: number | null | undefined) =>
  typeof value === "number" ? `${formatNumber(value)} blocks (${tenureDays(value)})` : "—";

function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

const ARRIVAL_COLUMNS: DataTableColumn<AccountEvent>[] = [
  { key: "observed_at", label: "When", kind: "time", value: (row) => row.observed_at ?? null },
  {
    key: "block_number",
    label: "Block",
    kind: "link",
    value: (row) => row.block_number,
    format: (value) => (typeof value === "number" ? `#${formatNumber(value)}` : "—"),
    href: (row) => (row.block_number != null ? `/blocks/${row.block_number}` : undefined),
  },
  { key: "uid", label: "UID", kind: "number", value: (row) => row.uid ?? null },
  {
    key: "hotkey",
    label: "Hotkey",
    kind: "link",
    lead: true,
    value: (row) => row.hotkey ?? null,
    format: (value) => shortKey(typeof value === "string" ? value : null),
    href: (row) => (row.hotkey ? `/accounts/${row.hotkey}` : undefined),
  },
];

const EVICTION_COLUMNS: DataTableColumn<SubnetDeregistrationEvent>[] = [
  { key: "observed_at", label: "When", kind: "time", value: (row) => row.observed_at },
  {
    key: "block_number",
    label: "Block",
    kind: "link",
    sortable: true,
    value: (row) => row.block_number,
    format: (value) => (typeof value === "number" ? `#${formatNumber(value)}` : "—"),
    href: (row) => `/blocks/${row.block_number}`,
  },
  { key: "uid", label: "UID", kind: "number", sortable: true, value: (row) => row.uid },
  {
    key: "hotkey",
    label: "Displaced",
    kind: "link",
    lead: true,
    value: (row) => row.hotkey,
    format: (value) => shortKey(typeof value === "string" ? value : null),
    href: (row) => `/accounts/${row.hotkey}`,
  },
  {
    key: "replaced_by_hotkey",
    label: "Replaced by",
    kind: "link",
    value: (row) => row.replaced_by_hotkey,
    format: (value) => shortKey(typeof value === "string" ? value : null),
    href: (row) => (row.replaced_by_hotkey ? `/accounts/${row.replaced_by_hotkey}` : undefined),
  },
  {
    key: "tenure_blocks",
    label: "Held for",
    kind: "number",
    sortable: true,
    definition:
      "Blocks between the displaced hotkey's registration and its eviction, read at 12 s a block.",
    value: (row) => row.tenure_blocks,
    format: (value) => tenureDays(typeof value === "number" ? value : null),
  },
];

const PRICE_VIEWS = [
  { value: "chart", label: "Trend" },
  { value: "metagraph", label: "Finalized" },
  { value: "timed", label: "Timed" },
] as const;
const PRICE_BUTTON =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-4 text-13 hover:bg-layer";

const PRICE_COLUMNS: DataTableColumn<SubnetBurnHistoryPoint>[] = [
  {
    key: "observed_at",
    label: "Observed (UTC)",
    kind: "text",
    lead: true,
    value: (row) => row.observed_at,
    format: (_, row) => row.observed_at.replace("T", " ").replace("Z", ""),
  },
  {
    key: "burn_tao",
    label: "Cost (TAO)",
    kind: "number",
    value: (row) => row.burn_tao,
    format: (_, row) => formatDecimal(row.burn_tao, 9),
  },
  ...(["block_number", "epoch_block", "registered_at_block"] as const).map(
    (field, index): DataTableColumn<SubnetBurnHistoryPoint> => ({
      key: field,
      label: ["Observed block", "Last epoch", "Registered at"][index]!,
      kind: "link",
      value: (row) => row[field],
      format: (_, row) => (row[field] == null ? "—" : `#${formatNumber(row[field])}`),
      href: (row) => (row[field] == null ? undefined : `/blocks/${row[field]}`),
    }),
  ),
];

export function PriceRecords({ series }: { series: "metagraph" | "timed" }) {
  const { netuid } = Route.useParams();
  const before = costCursor.parse(Route.useSearch().before);
  const navigate = Route.useNavigate();
  const page = useQuery({
    ...subnetBurnHistoryQuery(netuid, "all", { series, before: before || undefined, limit: 25 }),
    retry: 0,
  });
  const result = page.data?.data;
  const next = !page.isError && result?.series === series ? result.next_before : null;
  const jump = (cursor: string) =>
    void navigate({ search: (prev) => ({ ...prev, before: cursor }), resetScroll: false });

  return (
    <div className="grid min-w-0 gap-3 text-13">
      <HistoryPageControls before={before} next={next} older="Older prices" jump={jump} />
      {page.isPending ? (
        <p role="status">Loading recorded prices…</p>
      ) : page.isError ? (
        <ErrorState
          error={page.error}
          onRetry={() => void page.refetch()}
          context="registration prices"
        />
      ) : result?.series !== series ? (
        <div role="alert">
          Price history is unavailable.{" "}
          <button type="button" className={PRICE_BUTTON} onClick={() => void page.refetch()}>
            Retry
          </button>
        </div>
      ) : (
        <>
          <p role="status" className="text-11 text-ink-muted">
            {series === "metagraph"
              ? "Finalized epoch, daily and latest observations. Registration blocks separate reused subnet IDs."
              : "Timed samples have no verified block or registration. Gaps may exist."}{" "}
            {result.points.length > 0 && !next ? "Start of recorded prices." : null}
          </p>
          <DataTable
            rows={result.points}
            columns={series === "timed" ? PRICE_COLUMNS.slice(0, 2) : PRICE_COLUMNS}
            rowKey={(row) => row.observed_at}
            caption={`SN${netuid} registration prices`}
            captionCount={null}
            link={RouterLink}
            empty="No recorded prices in this range."
            mobile="cards"
            pageSize={25}
            source={`sn-${netuid}-prices-${series}`}
          />
        </>
      )}
    </div>
  );
}

/** The registration and displacement rules held beside the hyperparameters. */
export function settingRules(settings: SubnetSettings | null): RuleRow[] {
  if (!settings) return [];
  const locked = settings.collateral_lock_share_ratio;
  return [
    {
      key: "owner_immune_uid_limit",
      label: "Protected owner UIDs",
      value: formatNumber(settings.owner_immune_uid_limit),
      definition: "At most this many of the owner's UIDs can never be displaced.",
    },
    {
      key: "min_non_immune_uids",
      label: "UIDs kept displaceable",
      value: formatNumber(settings.min_non_immune_uids),
      definition: "At least this many UIDs stay open to displacement, whatever immunity others hold.",
    },
    {
      key: "collateral_lock_share_ratio",
      label: "Cost locked as collateral",
      value: locked === null ? "—" : locked === 0 ? "none" : formatPct(locked),
      definition: "The share of the registration cost locked for the miner instead of burned.",
    },
  ];
}

export function SubnetRegistrationsPage() {
  useHashAnchor();
  const { netuid } = Route.useParams();
  const { window, prices, before: cursor } = Route.useSearch();
  const before = costCursor.parse(cursor);
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();

  const burn = useQuery({ ...subnetBurnHistoryQuery(netuid, window), retry: 0 });
  const registrations = useQuery({ ...subnetRegistrationsQuery(netuid, window), retry: 0 });
  const deregistrations = useQuery({ ...subnetDeregistrationsQuery(netuid, window), retry: 0 });
  const params = useQuery({ ...subnetHyperparametersQuery(netuid), retry: 0 });
  const arrivals = useQuery({
    ...subnetEventsQuery(netuid, { kind: "NeuronRegistered" }),
    retry: 0,
  });

  const paths = useMemo(
    () => [
      `/api/v1/subnets/${netuid}/burn/history?window=${window}`,
      ...(prices === "chart"
        ? []
        : [
            `/api/v1/subnets/${netuid}/burn/history?window=all&series=${prices}&limit=25` +
              (before ? `&before=${encodeURIComponent(before)}` : ""),
          ]),
      `/api/v1/subnets/${netuid}/registrations`,
      `/api/v1/subnets/${netuid}/deregistrations`,
      `/api/v1/subnets/${netuid}/events?kind=NeuronRegistered`,
      `/api/v1/subnets/${netuid}/hyperparameters`,
      `/api/v1/subnets/${netuid}/cost-to-participate`,
      `/api/v1/subnets/${netuid}/timeline`,
    ],
    [netuid, window, prices, before],
  );

  const points = useMemo(
    () =>
      // Served newest first; the chart's window runs oldest to newest.
      priceTrend(burn.data?.data)
        .map((point) => ({ t: Date.parse(point.observed_at), v: point.burn_tao }))
        .filter((point) => Number.isFinite(point.t) && Number.isFinite(point.v))
        .sort((a, b) => a.t - b.t),
    [burn.data],
  );
  const evictions = deregistrations.data?.data.events ?? [];
  const median = medianTenure(evictions);
  const lowerBound = deregistrations.data?.data.is_lower_bound === true;
  const reg = registrations.data?.data;
  const hp = params.data?.data.hyperparameters ?? null;
  const rules: RuleRow[] = hp
    ? [
        {
          key: "registration_allowed",
          label: "Registration",
          value: hp.registration_allowed ? "open" : "closed",
          definition: "Whether the subnet accepts burned registrations at all.",
        },
        {
          key: "burn_range",
          label: "Cost floor / ceiling",
          value: `${formatTao(hp.min_burn_tao)} / ${formatTao(hp.max_burn_tao)}`,
          definition: "The registration cost never moves below the floor or above the ceiling.",
        },
        {
          key: "burn_half_life",
          label: "Cost half-life",
          value: blocks(hp.burn_half_life),
          definition: "How quickly the cost decays back toward the floor while nobody registers.",
        },
        {
          key: "burn_increase_mult",
          label: "Cost step per registration",
          value: typeof hp.burn_increase_mult === "number" ? `×${hp.burn_increase_mult}` : "—",
          definition: "The factor each registration multiplies the cost by.",
        },
        {
          key: "target_regs_per_interval",
          label: "Target registrations per interval",
          value: formatNumber(hp.target_regs_per_interval),
          definition: "The pace the cost adjustment steers toward.",
        },
        {
          key: "max_regs_per_block",
          label: "Registrations per block",
          value: formatNumber(hp.max_regs_per_block),
          definition: "At most this many registrations land in one block.",
        },
        {
          key: "immunity_period",
          label: "Immunity",
          value: blocks(hp.immunity_period),
          definition: "A new UID cannot be displaced until this many blocks after it registers.",
        },
        ...settingRules(params.data?.data.settings ?? null),
      ]
    : [];
  const dereg = deregistrations.data?.data;

  const cells: FactCells = [
    {
      label: "Registration cost",
      value: formatTao(burn.data?.data.current_burn_tao),
      loading: burn.isPending,
    },
    {
      label: `Registrations ${window}`,
      value: reg ? formatNumber(reg.registrations) : "—",
      loading: registrations.isPending,
    },
    {
      label: "Distinct registrants",
      value: reg ? formatNumber(reg.distinct_registrants) : "—",
      loading: registrations.isPending,
    },
    {
      label: `Evictions ${window}`,
      value: dereg ? `${lowerBound ? "≥ " : ""}${formatNumber(dereg.deregistrations)}` : "—",
      loading: deregistrations.isPending,
    },
    {
      label: "Median tenure",
      value: tenureDays(median),
      loading: deregistrations.isPending,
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
                { label: "Registrations" },
              ]}
              name={`SN${netuid} registrations`}
              sentence={
                <FactSentence>
                  Who arrives, what it costs, and whom each arrival displaces.{" "}
                  <Fact>
                    {registrations.isPending
                      ? "loading registrations"
                      : reg
                        ? `${formatNumber(reg.registrations)} registrations in ${window}`
                        : "registrations unavailable"}
                  </Fact>{" "}
                  <Fact>
                    {deregistrations.isPending
                      ? "loading evictions"
                      : `${formatNumber(shortTenureCount(evictions))} evicted within a day`}
                  </Fact>
                </FactSentence>
              }
              cells={cells}
              live={{
                // The route dates itself by its newest point. A response carrying
                // no generated_at (a cached or degraded envelope) still has the
                // points it was built from, so the hero reads their newest.
                updatedAt:
                  burn.data?.meta?.generated_at ?? newestObservedAt(burn.data?.data.points),
                source: "chain-direct",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
            <SubnetNavigation netuid={netuid} />
          </>
        }
      >
        <AnalyticsSection
          id="cost"
          name="Cost"
          question="Registration prices in TAO over time"
          controls={
            <div className="flex flex-wrap gap-2">
              <RangeControl
                label="Recent registrations window"
                options={WINDOW_OPTIONS}
                value={window}
                onChange={(next: TrailingWindow) =>
                  void navigate({ search: (prev) => ({ ...prev, window: next }), replace: true })
                }
              />
              <RangeControl
                label="Registration price history"
                options={PRICE_VIEWS}
                value={prices}
                onChange={(view) =>
                  void navigate({
                    search: (prev) => ({ ...prev, prices: view, before: "" }),
                    resetScroll: false,
                  })
                }
              />
            </div>
          }
          visual={
            prices !== "chart" ? (
              <PriceRecords series={prices} />
            ) : burn.isPending ? (
              <LineWithWindow
                id={`sn-${netuid}-burn`}
                points={[]}
                window={{ from: 0, to: 0 }}
                unit="τ"
                ariaLabel={`Subnet ${netuid} registration cost, ${window}`}
                source={`sn-${netuid}-burn`}
                loading
              />
            ) : burn.isError ? (
              <ErrorState
                error={burn.error}
                onRetry={() => void burn.refetch()}
                context="registration cost series"
              />
            ) : !burn.data?.data.series ? (
              points.length ? (
                <p className="mg-section-empty">
                  Latest recorded price {formatDecimal(points[0]!.v, 9)}τ at{" "}
                  {new Date(points[0]!.t).toISOString()}. The source and block are unknown.
                </p>
              ) : (
                <p role="alert">Registration prices are unavailable.</p>
              )
            ) : points.length > 1 ? (
              <LineWithWindow
                id={`sn-${netuid}-burn`}
                points={points}
                window={{ from: points[0]!.t, to: points[points.length - 1]!.t }}
                unit="τ"
                formatValue={(v) => formatTao(v)}
                ariaLabel={`Subnet ${netuid} registration cost, ${window}`}
                source={`sn-${netuid}-burn`}
                zeroBaseline
              />
            ) : (
              <p className="mg-section-empty">
                {points.length
                  ? "Only one comparable price. Select a source to see individual readings."
                  : "No recorded prices in this window."}
              </p>
            )
          }
          footnote={
            prices !== "chart"
              ? "All recorded prices, newest first. The window above applies to recent counts."
              : !burn.data?.data.series || burn.isError
                ? "Choose Finalized or Timed to browse individual readings."
                : burn.data.data.series === "timed"
                  ? `${formatNumber(points.length)} timed samples · no block or registration evidence`
                  : `${formatNumber(points.length)} comparable prices · open Finalized for all records`
          }
        />
        <AnalyticsSection
          id="arrivals"
          name="Arrivals"
          question="The newest registrations."
          visual={
            <DataTable
              rows={arrivals.data?.data.events ?? []}
              columns={ARRIVAL_COLUMNS}
              rowKey={(row) => `${row.block_number}-${row.event_index}`}
              caption={`SN${netuid} registrations`}
              captionCount={null}
              link={RouterLink}
              loading={arrivals.isPending}
              error={
                arrivals.isError ? (
                  <ErrorState
                    error={arrivals.error}
                    onRetry={() => void arrivals.refetch()}
                    context="registration events"
                  />
                ) : undefined
              }
              empty="No registrations recorded on this subnet."
              pageSize={25}
              mobile="cards"
              source={`sn-${netuid}-arrival`}
            />
          }
          footnote="the newest 100 NeuronRegistered events · chain events"
        />
        <AnalyticsSection
          id="evictions"
          name="Evictions"
          question="Whom each arrival displaced, and how long they held the slot."
          visual={
            <DataTable
              rows={evictions}
              columns={EVICTION_COLUMNS}
              rowKey={(row) => `${row.block_number}-${row.uid}`}
              caption={`SN${netuid} evictions, ${window}`}
              captionCount={dereg ? dereg.deregistrations : null}
              link={RouterLink}
              loading={deregistrations.isPending}
              error={
                deregistrations.isError ? (
                  <ErrorState
                    error={deregistrations.error}
                    onRetry={() => void deregistrations.refetch()}
                    context="evictions"
                  />
                ) : undefined
              }
              empty="No eviction could be derived in this window."
              pageSize={25}
              mobile="cards"
              source={`sn-${netuid}-eviction`}
            />
          }
          footnote={
            lowerBound
              ? "derived from UID reuse · a floor: some registrations displaced a holder the record cannot name"
              : "derived from UID reuse: a registration onto a slot another hotkey held"
          }
        />
        <AnalyticsSection
          id="rules"
          name="Rules"
          question="The hyperparameters that set the cost and protect a new UID."
          visual={
            <DataTable
              rows={rules}
              columns={RULE_COLUMNS}
              rowKey={(row) => row.key}
              caption={`SN${netuid} registration rules`}
              captionCount={null}
              loading={params.isPending}
              error={
                params.isError ? (
                  <ErrorState
                    error={params.error}
                    onRetry={() => void params.refetch()}
                    context="registration hyperparameters"
                  />
                ) : undefined
              }
              empty="No hyperparameters recorded for this subnet."
              paginate={false}
              mobile="cards"
              source={`sn-${netuid}-rule`}
            />
          }
          footnote={
            params.data?.data.block_number != null
              ? `as of block #${formatNumber(params.data.data.block_number)} · chain-direct`
              : "chain-direct"
          }
        />
        <ParticipationSection netuid={netuid} />
        <SubnetTimelineSection key={netuid} netuid={netuid} />
        <Raw rows={rawRows} title={`SN${netuid} registration API`} />
      </AnalyticsPage>
    </AppShell>
  );
}
