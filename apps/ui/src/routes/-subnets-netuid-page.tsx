import { useMemo } from "react";
import { Link } from "@tanstack/react-router";
import { ROOT_NETUID } from "@/lib/metagraphed/bittensor";
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { metagraphedQueryInvalidationTarget } from "@/hooks/use-api-base";
import { useNearViewport } from "@/hooks/use-near-viewport";
import {
  AnalyticsPage,
  BrandIcon,
  DataTable,
  EntityHero,
  Fact,
  FactSentence,
  Raw,
  RawCode,
  type DataTableColumn,
  type FactCells,
  type FactNodes,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { SubnetNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { RouterLink } from "@/components/metagraphed/router-link";
import { StakeUnstakeLauncher } from "@/components/metagraphed/stake-unstake-launcher";
import { WatchEntitySheet } from "@/components/metagraphed/watch-entity-sheet";
import { CopyLinkButton } from "@/components/metagraphed/copy-link-button";
import { apiSnippet } from "@/components/metagraphed/endpoint-snippet";
import { taoCompact } from "@/components/metagraphed/neuron-format";
import { MomentumSection } from "@/components/metagraphed/subnet-detail/momentum";
import { EmissionSplitSection } from "@/components/metagraphed/subnet-detail/emission-split";
import { RevenueSection } from "@/components/metagraphed/subnet-detail/revenue";
import { ValidatorsSection } from "@/components/metagraphed/subnet-detail/validators";
import { SurfacesSection } from "@/components/metagraphed/subnet-detail/surfaces";
import { CommitmentsEvidence } from "@/components/metagraphed/subnet-detail/commitments";
import { PoolEvidence } from "@/components/metagraphed/subnet-detail/pool";
import { SubnetAbout } from "@/components/metagraphed/subnet-detail/about";
import { TreasuryEvidence } from "@/components/metagraphed/subnet-detail/treasury";
import { ServicesEvidence } from "@/components/metagraphed/subnet-detail/services";
import { BasketsEvidence } from "@/components/metagraphed/subnet-detail/baskets";
import { AlphaPoolsEvidence } from "@/components/metagraphed/subnet-detail/alpha-pools";
import { ActivitySection } from "@/components/metagraphed/subnet-detail/activity";
import { ParticipationSection } from "@/components/metagraphed/subnet-detail/participation";
import { PeersSection } from "@/components/metagraphed/subnet-detail/peers";
import { SubnetTimelineSection } from "@/components/metagraphed/subnet-detail/timeline";
import { OwnershipSection } from "@/components/metagraphed/subnet-detail/ownership";
import { Openings } from "@/components/metagraphed/subnet-detail/openings";
import {
  emissionNotStarted,
  emissionRank,
  subnetHeroLinks,
  subnetUptimePct,
  topValidator,
  uptimeSentence,
  type Window,
} from "@/components/metagraphed/subnet-detail/subnet-detail-logic";
import {
  economicsQuery,
  subnetOwnershipHistoryQuery,
  subnetProfileQuery,
  subnetUptimeQuery,
  subnetValidatorsQuery,
} from "@/lib/metagraphed/queries";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { formatDecimal, formatNumber, formatPct, formatTao } from "@/lib/metagraphed/format";
import { API_BASE } from "@/lib/metagraphed/config";
import type { SubnetOwnershipChange } from "@/lib/metagraphed/types";
import { Route } from "./subnets.$netuid";

/** The public reads behind this page, for the ⌘J drawer and the Raw block. */
const apiPaths = (netuid: number) => [
  `/api/v1/subnets/${netuid}/profile`,
  `/api/v1/subnets/${netuid}/ohlc`,
  `/api/v1/subnets/${netuid}/history`,
  `/api/v1/subnets/${netuid}/emission-split/history`,
  `/api/v1/subnets/${netuid}/validators`,
  `/api/v1/subnets/${netuid}/surfaces`,
  `/api/v1/subnets/${netuid}/uptime`,
  `/api/v1/subnets/${netuid}/event-summary`,
  `/api/v1/subnets/${netuid}/cost-to-participate`,
  `/api/v1/subnets/${netuid}/registrations`,
  `/api/v1/subnets/${netuid}/ownership-history`,
  `/api/v1/economics`,
];

const EVIDENCE_LINKS = [
  ["mechanisms", "statistics", "Mechanisms"],
  ["gamma", "statistics", "Gamma"],
  ["weight-delegates", "weights", "Weight delegates"],
  ["weight-similarity", "weights", "Weight similarity"],
  ["owner-insiders", "holders", "Owner & insiders"],
] as const;

/** Reader tasks linked through the section anchors. */
const SECTIONS = [
  { id: "overview", name: "Overview" },
  { id: "momentum", name: "Market & stake" },
  { id: "validators", name: "Participants" },
  { id: "activity", name: "Activity" },
  { id: "ownership", name: "Ownership" },
  { id: "surfaces", name: "Build & API" },
] as const;

const OWNERSHIP_COLUMNS: DataTableColumn<SubnetOwnershipChange>[] = [
  {
    key: "observed_at",
    label: "When",
    kind: "time",
    value: (row) => row.observed_at ?? null,
  },
  { key: "block_number", label: "Block", kind: "number", value: (row) => row.block_number },
  {
    key: "old_coldkey",
    label: "From",
    kind: "identifier",
    value: (row) => row.old_coldkey ?? "—",
  },
  { key: "new_coldkey", label: "To", kind: "identifier", value: (row) => row.new_coldkey ?? "—" },
];

/**
 * Registers this page's reads with the ⌘J drawer.
 *
 * A component, not a hook call in `SubnetDetailPage`: the provider lives
 * INSIDE `AppShell`, which the page renders, so the page's own body is
 * outside the context it needs.
 */
function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

/**
 * Ownership history belongs in the raw disclosure, not in the first detail
 * read. The closed disclosure has no layout box, so its intersection anchor
 * naturally waits for a reader to open and reach this evidence.
 */
function OwnershipHistory({ netuid }: { netuid: number }) {
  const { ref, nearViewport } = useNearViewport<HTMLDivElement>("160px 0px");
  const ownership = useQuery({
    ...subnetOwnershipHistoryQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const changes = ownership.data?.data.ownership_changes ?? [];
  const openings = ownership.data?.data.registrations ?? [];

  return (
    <div ref={ref}>
      <Openings openings={openings} />
      {!nearViewport || ownership.isPending ? (
        <DataTable
          rows={[]}
          columns={OWNERSHIP_COLUMNS}
          rowKey={() => "ownership-pending"}
          caption={`SN${netuid} ownership history`}
          source={`sn-${netuid}-ownership`}
          loading
          dense
          mobile="cards"
        />
      ) : ownership.isError ? (
        <p className="mg-section-empty">Ownership history is unavailable.</p>
      ) : changes.length > 0 ? (
        <DataTable
          rows={changes}
          columns={OWNERSHIP_COLUMNS}
          rowKey={(change) => `${change.block_number}-${change.new_coldkey}`}
          caption={`SN${netuid} ownership history`}
          link={RouterLink}
          source={`sn-${netuid}-ownership`}
          dense
          mobile="cards"
        />
      ) : (
        <p className="mg-section-empty">No ownership changes have been recorded.</p>
      )}
    </div>
  );
}

export function SubnetDetailPage() {
  const { netuid } = Route.useParams();
  const { window } = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const paths = useMemo(() => apiPaths(netuid), [netuid]);

  const { data: profileResult } = useSuspenseQuery(subnetProfileQuery(netuid));
  const profile = profileResult.data;
  const economics = useQuery({ ...economicsQuery({ fields: "detail" }), retry: 0 });
  const uptime = useQuery({ ...subnetUptimeQuery(netuid, "90d"), retry: 0 });
  const validators = useQuery({ ...subnetValidatorsQuery(netuid), retry: 0 });

  const rows = economics.data?.data ?? [];
  const row = rows.find((entry) => entry.netuid === netuid) ?? null;
  const rank = emissionRank(rows, netuid);
  const uptimePct = subnetUptimePct(uptime.data?.data);
  const uptimeState = uptime.isPending ? "pending" : uptime.isError ? "error" : "ready";
  const delegateTarget = topValidator(validators.data?.data.validators ?? []);
  const surfaceCount = profile.surface_count ?? profile.surfaces?.length ?? 0;
  const activeUids =
    (typeof row?.miner_count === "number" ? row.miner_count : 0) +
    (typeof row?.validator_count === "number" ? row.validator_count : 0);
  const name = profile.name ?? profile.native_name ?? `Subnet ${netuid}`;
  const isRoot = netuid === ROOT_NETUID;

  const sentence: FactNodes = [
    <Fact key="rank">
      {economics.isPending
        ? "loading emission rank"
        : rank != null
          ? `Ranked #${rank} by emission`
          : "Unranked"}
    </Fact>,
    <Fact key="surfaces">
      {surfaceCount > 0 ? `${formatNumber(surfaceCount)} surfaces published` : "No surfaces yet"}
    </Fact>,
    <Fact key="uids">
      {row?.max_uids ? `${formatNumber(activeUids)}/${formatNumber(row.max_uids)} UIDs` : "—"}
    </Fact>,
    <Fact key="up">{uptimeSentence(uptimePct, uptimeState)}</Fact>,
    <Fact key="registration">
      {economics.isPending
        ? "loading registration state"
        : row?.registration_allowed === true
          ? "Registration open"
          : row?.registration_allowed === false
            ? "Registration closed"
            : "Registration state unavailable"}
    </Fact>,
    <Fact key="curation">{profile.curation_level ?? "uncurated"}</Fact>,
  ];

  const overviewCells = [
    {
      label: "Emission share",
      value: typeof row?.emission_share === "number" ? `${formatPct(row.emission_share, 3)}` : "—",
      loading: economics.isPending,
    },
    {
      label: "Total stake",
      // Root's stake is TAO: there is no root alpha, and its price is 1.
      value: row
        ? isRoot
          ? `${taoCompact(row.total_stake_alpha)}τ`
          : `${taoCompact(row.total_stake_alpha)} α`
        : "—",
      loading: economics.isPending,
    },
    {
      label: isRoot ? "Validators" : "Miners / Validators",
      value: isRoot
        ? formatNumber(row?.validator_count ?? null)
        : `${formatNumber(row?.miner_count ?? null)} / ${formatNumber(row?.validator_count ?? null)}`,
      loading: economics.isPending,
    },
    {
      label: "Uptime 90d",
      value: uptimePct != null ? `${formatDecimal(uptimePct, 1)}%` : "—",
      loading: uptime.isPending,
    },
    {
      label: "Readiness",
      value:
        typeof profile.integration_readiness === "number"
          ? `${profile.integration_readiness}/100`
          : "—",
    },
  ] as const satisfies FactCells;
  const cells: FactCells = isRoot
    ? overviewCells
    : [
        {
          label: "Alpha price",
          value: row ? formatTao(row.alpha_price_tao) : "—",
          loading: economics.isPending,
        },
        ...overviewCells,
      ];

  const rawRows: RawRow[] = [
    { label: "netuid", value: String(netuid) },
    { label: "slug", value: profile.slug ?? `sn-${netuid}` },
    ...(profile.project_publisher
      ? [
          {
            label: "Project publisher",
            value: profile.project_publisher.name,
            href: profile.project_publisher.source_url,
          },
        ]
      : []),
    ...(row?.owner_coldkey ? [{ label: "Owner coldkey", value: String(row.owner_coldkey) }] : []),
    ...(row?.owner_hotkey ? [{ label: "Owner hotkey", value: String(row.owner_hotkey) }] : []),
    ...(profile.website
      ? [{ label: "Website", value: profile.website, href: profile.website }]
      : []),
    ...(profile.docs ? [{ label: "Docs", value: profile.docs, href: profile.docs }] : []),
    ...(profile.repo ? [{ label: "Repository", value: profile.repo, href: profile.repo }] : []),
    ...(profile.dashboard
      ? [{ label: "Dashboard", value: profile.dashboard, href: profile.dashboard }]
      : []),
    ...paths.map((path) => ({
      label: path.split("/").slice(4).join("/") || "economics",
      value: `${API_BASE}${path}`,
      href: `${API_BASE}${path}`,
    })),
    ...(netuid === ROOT_NETUID
      ? []
      : [
          {
            label: "revenue",
            value: `${API_BASE}/api/v1/subnets/${netuid}/revenue`,
            href: `${API_BASE}/api/v1/subnets/${netuid}/revenue`,
          },
        ]),
  ];

  return (
    <AppShell>
      <ApiSources paths={paths} />
      <AnalyticsPage
        sections={isRoot ? SECTIONS.filter((section) => section.id !== "ownership") : SECTIONS}
        hero={
          <section id="overview" aria-label="Overview" className="scroll-mt-(--mg-sticky-offset)">
            <EntityHero
              className="mg-hero--entity mg-hero--subnet"
              crumbs={[{ label: "Subnets", href: "/subnets" }, { label: `SN${netuid}` }]}
              avatar={
                <BrandIcon
                  size={40}
                  name={name}
                  iconUrl={profile.icon_url}
                  netuid={netuid}
                  subnetSlug={profile.slug}
                  decorative
                />
              }
              name={name}
              action={
                delegateTarget?.hotkey ? (
                  <StakeUnstakeLauncher
                    hotkey={delegateTarget.hotkey}
                    netuid={netuid}
                    subnetName={name}
                    validatorName={`UID ${delegateTarget.uid}`}
                  />
                ) : null
              }
              secondary={
                <>
                  <WatchEntitySheet netuid={netuid} name={name} />
                  <CopyLinkButton
                    label="Copy link to this subnet"
                    size="sm"
                    className="mg-hero-icon-action"
                  />
                </>
              }
              sentence={<FactSentence>{sentence}</FactSentence>}
              cells={cells}
              live={{
                // The cells are the chain's live economics; the registry profile
                // publishes daily, so dating the hero by it read "9h ago" beside
                // a price read seconds earlier.
                updatedAt:
                  economics.data?.meta?.generated_at ?? profileResult.meta?.generated_at ?? null,
                source: "chain + registry",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
            <SubnetAbout description={profile.description} links={subnetHeroLinks(profile)} />
            <SubnetNavigation netuid={netuid} />
          </section>
        }
      >
        <MomentumSection
          netuid={netuid}
          window={window}
          onWindow={(next: Window) => void navigate({ search: { window: next }, replace: true })}
        >
          <PoolEvidence netuid={netuid} stakerYieldBps={row?.staker_yield_bps} />
          <TreasuryEvidence netuid={netuid} />
          <BasketsEvidence netuid={netuid} />
          <AlphaPoolsEvidence netuid={netuid} notStarted={emissionNotStarted(row, netuid)} />
        </MomentumSection>
        <EmissionSplitSection netuid={netuid} window={window}>
          <ul className="flex flex-wrap gap-x-4 gap-y-2 text-13" aria-label="Related subnet data">
            {EVIDENCE_LINKS.map(([id, page, label]) => (
              <li key={id} id={id}>
                <Link
                  to={`/subnets/$netuid/${page}`}
                  params={{ netuid }}
                  hash={id}
                  className="text-ink-strong underline underline-offset-4"
                >
                  {label}
                </Link>
              </li>
            ))}
          </ul>
          {/* Root is emitted no TAO, so a revenue-against-emission ledger has
              nothing to measure there and could only ever read "Unavailable". */}
          {isRoot ? null : <RevenueSection netuid={netuid} />}
        </EmissionSplitSection>
        <PeersSection
          netuid={netuid}
          economics={rows}
          economicsPending={economics.isPending}
          economicsError={economics.isError ? economics.error : null}
          onRetryEconomics={() => void economics.refetch()}
        />
        <ValidatorsSection netuid={netuid} />
        <ParticipationSection
          netuid={netuid}
          economics={row}
          economicsPending={economics.isPending}
        />
        <ActivitySection netuid={netuid} />
        {isRoot ? null : <OwnershipSection key={`control-${netuid}`} netuid={netuid} />}
        <SubnetTimelineSection key={netuid} netuid={netuid} />
        <SurfacesSection netuid={netuid} name={name}>
          <ServicesEvidence netuid={netuid} />
          <CommitmentsEvidence netuid={netuid} />
        </SurfacesSection>
        <Raw rows={rawRows} title={`SN${netuid} identifiers, sources and API`}>
          <RawCode label="curl">
            {apiSnippet("curl", `${API_BASE}/api/v1/subnets/${netuid}/profile`)}
          </RawCode>
          <RawCode label="Uptime badge">
            {`[![SN${netuid} uptime](${API_BASE}/api/v1/subnets/${netuid}/badge.svg)](https://metagraph.sh/subnets/${netuid})`}
          </RawCode>
          <OwnershipHistory netuid={netuid} />
        </Raw>
      </AnalyticsPage>
    </AppShell>
  );
}
