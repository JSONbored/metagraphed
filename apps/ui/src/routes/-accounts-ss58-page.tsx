import { truncateSs58 } from "@/lib/metagraphed/resolve-address";
import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Star } from "lucide-react";
import { metagraphedQueryInvalidationTarget, useNetwork } from "@/hooks/use-api-base";
import {
  AnalyticsPage,
  CopyButton,
  EntityHero,
  Fact,
  FactSentence,
  Raw,
  type FactCells,
  type FactNodes,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { CopyLinkButton } from "@/components/metagraphed/copy-link-button";
import { PositionsSection } from "@/components/metagraphed/account-detail/positions";
import { FlowSection } from "@/components/metagraphed/account-detail/flow";
import { CounterpartiesSection } from "@/components/metagraphed/account-detail/counterparties";
import { ActivitySection } from "@/components/metagraphed/account-detail/activity";
import { KeysSection } from "@/components/metagraphed/account-detail/keys";
import { GammaSection } from "@/components/metagraphed/account-detail/gamma";
import { BasketsSection } from "@/components/metagraphed/account-detail/baskets";
import {
  EVENT_SCAN_CAP,
  balanceReasonRows,
  fmtSignedTao,
  fmtTao,
  type FlowWindow,
} from "@/components/metagraphed/account-detail/account-detail-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import {
  SUBNETS_ALL_LIMIT,
  accountBalanceQuery,
  accountIdentityQuery,
  accountPortfolioQuery,
  accountPositionsQuery,
  accountQuery,
  accountStakeFlowQuery,
  subnetsQuery,
} from "@/lib/metagraphed/queries";
import { formatNumber } from "@/lib/metagraphed/format";
import { useRelativeTime } from "@/hooks/use-time-format";
import { API_BASE } from "@/lib/metagraphed/config";
import { isPoolCapital } from "@/lib/metagraphed/validator-principal";
import { useWatchlist } from "@/lib/metagraphed/watchlist";
import { Route } from "./accounts.$ss58";

const overview = { id: "overview", name: "Overview" };
const holdings = { id: "positions", name: "Positions" };
const activity = { id: "activity", name: "Activity" };
const participation = { id: "keys", name: "Participation" };
const SECTIONS = [overview, holdings, activity, participation];
const ACTIVITY_FIRST = [overview, activity, holdings, participation];

// Account detail only needs the display name for position and flow labels.
// Fetching the directory's complete registry record here adds fields that
// cannot change this page's first answer.
const ACCOUNT_SUBNET_NAME_FIELDS = "netuid,name";

const apiPaths = (ss58: string) => [
  `/api/v1/accounts/${ss58}`,
  `/api/v1/accounts/${ss58}/balance`,
  `/api/v1/accounts/${ss58}/positions`,
  `/api/v1/accounts/${ss58}/locks`,
  `/api/v1/accounts/${ss58}/portfolio`,
  `/api/v1/accounts/${ss58}/stake-flow`,
  `/api/v1/accounts/${ss58}/balance/history`,
  `/api/v1/accounts/${ss58}/performance`,
  `/api/v1/accounts/${ss58}/counterparties`,
  `/api/v1/accounts/${ss58}/events`,
  `/api/v1/accounts/${ss58}/extrinsics`,
  `/api/v1/accounts/${ss58}/children`,
  `/api/v1/accounts/${ss58}/parents`,
  `/api/v1/accounts/${ss58}/identity`,
  `/api/v1/accounts/${ss58}/gamma`,
  `/api/v1/accounts/${ss58}/baskets`,
  `/api/v1/accounts/${ss58}/root-claim`,
];

/** Registers this page's reads with the ⌘J drawer, from inside AppShell's provider. */
function ApiSources({ paths }: { paths: string[] }) {
  useRegisterApiSource(paths);
  return null;
}

export function AccountDetailPage() {
  const formatRelative = useRelativeTime();
  const { network } = useNetwork();
  const { ss58 } = Route.useParams();
  const { window } = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const { isWatched, toggle: toggleWatch } = useWatchlist("account");
  const watched = isWatched(ss58);
  const paths = useMemo(() => apiPaths(ss58), [ss58]);

  // This aggregate is deliberately non-suspending. The endpoint composes a
  // lifetime scan and a recent-event feed, while the four other first-screen
  // reads are independent and normally much faster. Suspending here made that
  // one slow lane hold the entire route response for several seconds.
  const summaryQuery = useQuery({ ...accountQuery(ss58), retry: 0 });
  const summaryResult = summaryQuery.data;
  const summary = summaryResult?.data ?? null;
  const balance = useQuery({ ...accountBalanceQuery(ss58), retry: 0 });
  const identity = useQuery({ ...accountIdentityQuery(ss58), retry: 0 });
  const positions = useQuery({ ...accountPositionsQuery(ss58), retry: 0 });
  const portfolio = useQuery({ ...accountPortfolioQuery(ss58), retry: 0 });
  const stakePortfolio = isPoolCapital(portfolio.data?.data.capital_source)
    ? portfolio.data?.data
    : undefined;
  const flow = useQuery({ ...accountStakeFlowQuery(ss58, { window }), retry: 0 });
  const subnets = useQuery({
    ...subnetsQuery({ limit: SUBNETS_ALL_LIMIT, fields: ACCOUNT_SUBNET_NAME_FIELDS }),
    retry: 0,
  });

  const nameOf = useMemo(() => {
    const map = new Map<number, string>();
    for (const subnet of subnets.data?.data ?? []) {
      map.set(subnet.netuid, subnet.name ?? `Subnet ${subnet.netuid}`);
    }
    return (netuid: number) => map.get(netuid) ?? `SN${netuid}`;
  }, [subnets.data]);

  // `null` when the query has not answered, never 0. A failed positions read
  // rendering "0 positions" is indistinguishable from an account that holds
  // nothing, and the two are opposite facts (#8818).
  const held = positions.data?.data.degraded ? null : (positions.data?.data.positions ?? null);
  const free = balance.data?.data.balance_tao ?? null;
  const subnetCount = held ? new Set(held.map((position) => position.netuid)).size : null;
  const positionCount = held === null ? null : (positions.data?.data.position_count ?? null);
  const scanCapped = Boolean(summary?.event_scan_capped);
  const name = identity.data?.data.name?.trim() || truncateSs58(ss58);

  // The sentence dates the account; the strip counts it (#11693). Balance,
  // the subnet count and the net flow were chips AND cells, so four of six
  // numbers in this hero were printed twice, one line apart.
  const sentence: FactNodes = summary
    ? [
        <Fact key="first">
          {summary.first_seen_at
            ? `first seen ${formatRelative(summary.first_seen_at)}`
            : "first seen —"}
        </Fact>,
        " · ",
        <Fact key="last">
          {summary.last_seen_at
            ? `last active ${formatRelative(summary.last_seen_at)}`
            : "last active —"}
        </Fact>,
      ]
    : [];

  const cells: FactCells = [
    { label: "Balance (free + reserved)", value: fmtTao(free, 4), loading: balance.isPending },
    // The address's own stake as a staking account comes from the portfolio's
    // stake pools; the legacy /positions response identifies no quantity basis.
    {
      label: "Staked value",
      value: fmtTao(stakePortfolio?.total_stake_tao, 4),
      loading: portfolio.isPending,
    },
    {
      // One cell, not two. `position_count` and the number of DISTINCT netuids
      // among those positions are different measures, but they agree for most
      // accounts, so "Positions 61" beside "Subnets 61" read as one number
      // typed twice. Slashed, the pair says what it is: 61 positions spread
      // over 61 subnets, and it stops being ambiguous the moment they differ.
      label: "Recorded ties / subnets",
      value:
        positionCount === null || subnetCount === null
          ? "—"
          : `${formatNumber(positionCount)} / ${formatNumber(subnetCount)}`,
      loading: positions.isPending,
    },
    {
      // Never a bare number above the cap: the summary describes the scanned
      // prefix there, and printing it as a total understates a whale by an
      // unknown amount.
      label: "Events",
      value:
        summary === null
          ? "—"
          : scanCapped
            ? `> ${formatNumber(EVENT_SCAN_CAP)}`
            : formatNumber(summary.event_count),
      loading: summaryQuery.isPending,
    },
    {
      label: `Net flow ${window}`,
      value: fmtSignedTao(flow.data?.data.net_flow_tao ?? null),
      loading: flow.isPending,
    },
  ];

  const parts = balance.data?.data;
  const rawRows: RawRow[] = [
    { label: "ss58", value: ss58 },
    // The hero's one balance, split as the chain holds it. Frozen overlaps the
    // other two (locks hold part of free and reserved), so the three never sum.
    ...(parts && parts.free_tao != null && parts.reserved_tao != null
      ? [
          {
            label: "Free / reserved / frozen",
            value: `${fmtTao(parts.free_tao, 4)} / ${fmtTao(parts.reserved_tao, 4)} / ${fmtTao(parts.frozen_tao ?? null, 4)}`,
          },
        ]
      : []),
    ...balanceReasonRows(parts),
    ...(identity.data?.data.name ? [{ label: "Identity", value: identity.data.data.name }] : []),
    ...(identity.data?.data.url
      ? [{ label: "Identity URL", value: identity.data.data.url, href: identity.data.data.url }]
      : []),
    ...paths.map((path) => ({
      label: path.split("/").slice(5).join("/") || "summary",
      value: `${API_BASE}${path}`,
      href: `${API_BASE}${path}`,
    })),
  ];

  // Keep failed or incomplete reads visible. Only two confirmed empty
  // snapshots move activity ahead of the holdings tables.
  const stake = stakePortfolio?.stake_breakdown;
  const activityFirst =
    !positions.isError &&
    !portfolio.isError &&
    held?.length === 0 &&
    positionCount === 0 &&
    stake?.root_stake_tao === 0 &&
    stake.alpha_stake_tao === 0 &&
    stake.subnets.length === 0;
  const positionSection = (
    <PositionsSection
      key="positions"
      ss58={ss58}
      nameOf={nameOf}
      stakePortfolio={stakePortfolio}
      stakePending={portfolio.isPending}
    />
  );
  const activitySection = (
    <ActivitySection
      key="activity"
      ss58={ss58}
      nameOf={nameOf}
      kinds={summary?.event_kinds ?? []}
      eventCount={summary?.event_count ?? null}
      summaryPending={summaryQuery.isPending}
      scanCapped={scanCapped}
    />
  );
  const baskets = <BasketsSection key="baskets" ss58={ss58} />;

  return (
    <AppShell>
      <ApiSources paths={paths} />
      <AnalyticsPage
        sections={activityFirst ? ACTIVITY_FIRST : SECTIONS}
        hero={
          <section id="overview" aria-label="Overview" className="scroll-mt-(--mg-sticky-offset)">
            <EntityHero
              className="mg-hero--entity"
              crumbs={[{ label: "Accounts", href: "/accounts" }, { label: truncateSs58(ss58) }]}
              name={name}
              secondary={
                <>
                  <button
                    type="button"
                    className="mg-hero-icon-action justify-center"
                    aria-label="Watch account"
                    aria-pressed={watched}
                    title={watched ? "Remove from watchlist" : "Save to watchlist"}
                    onClick={() => toggleWatch(ss58)}
                  >
                    <Star
                      aria-hidden="true"
                      className={watched ? "size-4 fill-current text-accent" : "size-4"}
                    />
                  </button>
                  <CopyLinkButton
                    label="Copy link to this account"
                    size="sm"
                    className="mg-hero-icon-action"
                  />
                </>
              }
              sentence={
                <>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-13">
                    <Fact>{network.label}</Fact>
                    <span className="inline-flex min-w-0 items-center">
                      <code className="min-w-0 break-all text-ink-strong">{ss58}</code>
                      <CopyButton value={ss58} label="account address" compact />
                    </span>
                  </div>
                  <FactSentence>
                    {sentence}
                    {summaryQuery.isPending ? " Activity history is loading." : null}
                    {summaryQuery.isError
                      ? " Activity history is temporarily unavailable; the independent evidence below remains usable."
                      : null}
                  </FactSentence>
                </>
              }
              cells={cells}
              live={{
                updatedAt: summaryResult?.meta?.generated_at ?? null,
                source: "RPC + snapshot/index reads",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
          </section>
        }
      >
        {activityFirst
          ? [activitySection, positionSection, baskets]
          : [positionSection, baskets, activitySection]}
        <FlowSection
          ss58={ss58}
          window={window}
          onWindow={(next: FlowWindow) =>
            void navigate({ search: (prev) => ({ ...prev, window: next }), replace: true })
          }
          nameOf={nameOf}
        />
        <CounterpartiesSection ss58={ss58} />
        <KeysSection ss58={ss58} />
        <GammaSection ss58={ss58} nameOf={nameOf} />
        <Raw rows={rawRows} title="Account identifiers, identity and API" />
      </AnalyticsPage>
    </AppShell>
  );
}
