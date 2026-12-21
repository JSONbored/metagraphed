import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AddressDisplay } from "@/components/metagraphed/address-display";
import { metagraphedQueryInvalidationTarget } from "@/hooks/use-api-base";
import {
  AnalyticsPage,
  AnalyticsSection,
  CompositionBreakdown,
  DataTable,
  EntityHero,
  Fact,
  FactSentence,
  FactStrip,
  FilterField,
  FilterSelect,
  LineWithWindow,
  MarkerRail,
  RangeControl,
  RankedRails,
  Raw,
  type DataTableColumn,
  type FactCells,
  type FactNodes,
  type RawRow,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { ChainNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { HubSections } from "@/components/metagraphed/hub-prose";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { GammaDetails } from "@/components/metagraphed/chain-hub/gamma";
import { ChainEconomicsEvidence } from "@/components/metagraphed/chain-hub/economics";
import { ChainSupplyEvidence } from "@/components/metagraphed/chain-hub/supply";
import { PoolTaxEvidence } from "@/components/metagraphed/chain-hub/pool-tax";
import { ChainLendingEvidence } from "@/components/metagraphed/chain-hub/lending";
import {
  ChainHoldersEvidence,
  ChainYieldEvidence,
} from "@/components/metagraphed/chain-hub/ownership";
import { EvmTransactionsTable } from "@/components/metagraphed/chain-hub/evm-transactions";
import {
  CHAIN_WINDOWS,
  callSegments,
  feePoints,
  inProgressFeeDay,
  summarizeFeeWindow,
  flowRails,
  fmtCount,
  fmtShare,
  fmtTao,
  governanceKinds,
  governanceRows,
  indexedHead,
  lastCompleteDay,
  pipelineRails,
  pipelineTally,
  gateLabel,
  verifiedPipeline,
  type ChainWindowValue,
  type GovernanceRow,
  summarizeTransferWindow,
  transferPoints,
} from "@/components/metagraphed/chain-hub/chain-hub-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRefetchInterval } from "@/hooks/use-refetch-interval";
import {
  blocksQuery,
  blocksSummaryQuery,
  chainActivityQuery,
  chainCallsQuery,
  chainConcentrationQuery,
  chainFeesQuery,
  chainTransfersDailyQuery,
  chainEmissionSplitsQuery,
  chainStakeFlowQuery,
  economicsQuery,
  emissionPipelineQuery,
  governanceConfigChangesQuery,
  runtimeVersionHistoryQuery,
  sudoCallsQuery,
} from "@/lib/metagraphed/queries";
import { formatDecimal, formatNumber, formatPct } from "@/lib/metagraphed/format";
import type { ChainEmissionSplitRow } from "@/lib/metagraphed/types";
import { API_BASE } from "@/lib/metagraphed/config";
import { Route } from "./chain.index";

const SECTIONS = [
  { id: "throughput", name: "Throughput" },
  { id: "fees", name: "Fees and transfers" },
  { id: "stake-flow", name: "Stake flow" },
  { id: "concentration", name: "Concentration" },
  { id: "emission", name: "Emission" },
  { id: "emission-splits", name: "Emission splits" },
  { id: "governance", name: "Governance" },
] as const;

const API_PATHS = [
  "/api/v1/blocks",
  "/api/v1/blocks/summary",
  "/api/v1/chain/activity",
  "/api/v1/chain/calls",
  "/api/v1/chain/fees",
  "/api/v1/chain/transfers/daily",
  "/api/v1/chain/stake-flow",
  "/api/v1/chain/concentration",
  "/api/v1/chain/emission-pipeline",
  "/api/v1/chain/emission-splits",
  "/api/v1/chain/tokenomics",
  "/api/v1/chain/economics",
  "/api/v1/chain/gamma",
  "/api/v1/gamma/deposits",
  "/api/v1/gamma/spends",
  "/api/v1/runtime",
  "/api/v1/sudo",
  "/api/v1/governance/config-changes",
];

function ApiSources() {
  useRegisterApiSource(API_PATHS);
  return null;
}

export function ExplorerPage() {
  const { window } = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const [govKind, setGovKind] = useState("");
  const { ref: throughputRef, nearViewport: throughputNearViewport } = useNearViewport("0px 0px");
  const { ref: feesRef, nearViewport: feesNearViewport } = useNearViewport("0px 0px");
  const { ref: flowRef, nearViewport: flowNearViewport } = useNearViewport("0px 0px");
  const { ref: concentrationRef, nearViewport: concentrationNearViewport } =
    useNearViewport("0px 0px");
  const { ref: emissionRef, nearViewport: emissionNearViewport } = useNearViewport("0px 0px");
  const { ref: lendingRef, nearViewport: lendingNearViewport } = useNearViewport("0px 0px");
  const { ref: governanceRef, nearViewport: governanceNearViewport } = useNearViewport("0px 0px");
  const { ref: splitsRef, nearViewport: splitsNearViewport } = useNearViewport("0px 0px");
  const [splitScope, setSplitScope] = useState<"custom" | "all">("custom");
  // One section answers both "what the chain charged" and "how much TAO
  // moved": the page-shape rule caps /chain at seven sections, and fees and
  // transfers are both daily balance movement over the same window.
  const [movement, setMovement] = useState<"fees" | "volume_tao" | "transfer_count">("fees");
  const transferSeries = movement === "transfer_count" ? "transfer_count" : "volume_tao";

  // Daily activity is one independently fallible rollup, not the route's
  // availability gate. If its projection declines, the blocks, calls, fees,
  // stake, emission, and governance sources below can still answer. Keeping
  // this as a normal query also avoids blocking the whole SSR stream on the
  // slowest overview source.
  const activity = useQuery({ ...chainActivityQuery(window), retry: 0 });
  const blocks = useQuery({ ...blocksSummaryQuery(), retry: 0 });
  const feed = useQuery({
    ...blocksQuery({ limit: 1 }),
    refetchInterval: useRefetchInterval(15_000),
    retry: 0,
  });
  const calls = useQuery({
    ...chainCallsQuery(window),
    enabled: throughputNearViewport,
    retry: 0,
  });
  const fees = useQuery({ ...chainFeesQuery(window), enabled: feesNearViewport, retry: 0 });
  const transfers = useQuery({
    ...chainTransfersDailyQuery(window === "30d" ? 30 : 7),
    enabled: feesNearViewport,
    retry: 0,
  });
  const flow = useQuery({ ...chainStakeFlowQuery(window), enabled: flowNearViewport, retry: 0 });
  const concentration = useQuery({
    ...chainConcentrationQuery(),
    enabled: concentrationNearViewport,
    retry: 0,
  });
  const runtime = useQuery({
    ...runtimeVersionHistoryQuery(),
    enabled: governanceNearViewport,
    retry: 0,
  });
  const sudo = useQuery({
    ...sudoCallsQuery({ limit: 50 }),
    enabled: governanceNearViewport,
    retry: 0,
  });
  const config = useQuery({
    ...governanceConfigChangesQuery({ limit: 50 }),
    enabled: governanceNearViewport,
    retry: 0,
  });
  const pipeline = useQuery({
    ...emissionPipelineQuery(),
    enabled: emissionNearViewport || lendingNearViewport,
    retry: 0,
  });
  const economics = useQuery({
    ...economicsQuery({ fields: "identity" }),
    enabled: emissionNearViewport || flowNearViewport || splitsNearViewport,
    retry: 0,
  });
  // The split each subnet's emission is DECLARED to follow (MET-7365): the
  // owner's cut is per subnet since runtime 497, not a fixed 18%.
  const splits = useQuery({
    ...chainEmissionSplitsQuery(),
    enabled: splitsNearViewport,
    retry: 0,
  });

  const nameOf = useMemo(() => {
    const map = new Map<number, string>();
    for (const row of economics.data?.data ?? []) {
      map.set(row.netuid, row.name ?? `Subnet ${row.netuid}`);
    }
    return (netuid: number) => map.get(netuid) ?? `SN${netuid}`;
  }, [economics.data]);

  const days = activity.data?.data.days ?? [];
  const latest = lastCompleteDay(days);
  const segments = callSegments(calls.data?.data.calls ?? []);
  // Fees chart whole UTC days only; the day in progress is disclosed in the
  // footnote rather than drawn as a drop (#12027).
  const feeAsOfDay = (fees.data?.data.observed_at ?? fees.data?.meta.generated_at)?.slice(0, 10);
  const points = feePoints(fees.data?.data.daily ?? [], feeAsOfDay);
  const feeToday = inProgressFeeDay(fees.data?.data.daily ?? [], feeAsOfDay);
  const flowRailItems = flowRails(flow.data?.data.subnets ?? [], nameOf, (value) =>
    fmtTao(value, 0),
  );
  const summary = blocks.data?.data;
  const head = indexedHead(feed.data?.data[0], summary);
  const stake = concentration.data?.data.stake;

  const gov = useMemo(
    () =>
      governanceRows(
        runtime.data?.data.transitions ?? [],
        sudo.data?.data ?? [],
        config.data?.data ?? [],
      ),
    [runtime.data, sudo.data, config.data],
  );
  const shownGov = govKind ? gov.filter((row) => row.kind === govKind) : gov;
  const sample = pipeline.isError ? null : verifiedPipeline(pipeline.data?.data);
  const emissionRail = useMemo(
    () => pipelineRails(sample?.subnets ?? [], nameOf),
    [sample, nameOf],
  );
  const aggregate = sample?.aggregate;
  const tally = useMemo(() => pipelineTally(sample?.subnets ?? []), [sample]);
  const governanceLoading =
    governanceNearViewport && (runtime.isPending || sudo.isPending || config.isPending);
  const governanceUnavailable =
    governanceNearViewport && runtime.isError && sudo.isError && config.isError;
  const governanceError = runtime.error ?? sudo.error ?? config.error;

  const setWindow = (next: ChainWindowValue) => {
    navigate({ search: (prev) => ({ ...prev, window: next }), replace: true });
  };

  // The head block and the block time were chips AND cells -- and at two
  // different precisions, "12s blocks" above "Block time p50 12.0s", which
  // reads as two measurements of one thing (#11693). The strip keeps them.
  const sentence: FactNodes = [
    <Fact key="per">
      {blocks.isPending
        ? "loading throughput"
        : summary?.throughput?.mean_extrinsics_per_block
          ? `${formatDecimal(summary.throughput.mean_extrinsics_per_block, 1)} extrinsics/block`
          : "—"}
    </Fact>,
  ];

  const cells: FactCells = [
    {
      label: "Head block",
      value: head ? formatNumber(head.height) : "—",
      loading: !head && (feed.isPending || blocks.isPending),
    },
    {
      label: "Block time p50",
      value: summary?.block_time?.p50_ms
        ? `${formatDecimal(summary.block_time.p50_ms / 1000, 1)}s`
        : "—",
      loading: blocks.isPending,
    },
    // The last COMPLETE day, not the one in progress -- see lastCompleteDay.
    {
      label: `Extrinsics ${latest?.day ?? ""}`.trim(),
      value: fmtCount(latest?.extrinsic_count),
      loading: activity.isPending,
    },
    { label: "Events", value: fmtCount(latest?.event_count), loading: activity.isPending },
    { label: "Signers", value: fmtCount(latest?.unique_signers), loading: activity.isPending },
  ];

  const feeDays = fees.data?.data.daily ?? [];
  const feeWindow = summarizeFeeWindow(feeDays);

  const feeCells: FactCells = [
    {
      label: `Fees ${window}`,
      value: feeWindow ? fmtTao(feeWindow.totalFeeTao, 4) : "—",
      loading: fees.isPending,
    },
    {
      label: "Per extrinsic",
      value: fmtTao(feeWindow?.averageFeeTao, 6),
      loading: fees.isPending,
    },
    {
      label: `Tips ${window}`,
      value: feeWindow ? fmtTao(feeWindow.totalTipTao, 4) : "—",
      loading: fees.isPending,
    },
    {
      label: "Days measured",
      value: feeWindow ? formatNumber(fees.data?.data.day_count ?? feeWindow.dayCount) : "—",
      loading: fees.isPending,
    },
  ];

  const transferRows = transfers.data?.data.degraded ? [] : (transfers.data?.data.rows ?? []);
  const transferWindow = summarizeTransferWindow(transferRows);
  const transferLine = transferPoints(transferRows, transferSeries);
  const transferIsVolume = transferSeries === "volume_tao";
  const formatTransferValue = (value: number) =>
    transferIsVolume ? fmtTao(value, 2) : formatNumber(value);
  const transferCells: FactCells = [
    {
      label: `Transfers ${window}`,
      value: transferWindow ? fmtCount(transferWindow.transfers) : "—",
      loading: transfers.isPending,
    },
    {
      label: `Volume ${window}`,
      value: transferWindow ? fmtTao(transferWindow.volumeTao, 2) : "—",
      loading: transfers.isPending,
    },
    {
      label: "Busiest day's senders",
      value: transferWindow ? formatNumber(transferWindow.peakSenders) : "—",
      loading: transfers.isPending,
    },
    {
      label: "Days measured",
      value: transferWindow ? formatNumber(transferWindow.dayCount) : "—",
      loading: transfers.isPending,
    },
  ];

  const concentrationRail = useMemo(() => {
    const rows = [
      // The stake lens counts each positive UID membership separately.
      // Keep Gini off the percentage axis.
      { key: "stake-top1", label: "Top 1% of UIDs", value: stake?.top_1pct_share },
      { key: "stake-top5", label: "Top 5%", value: stake?.top_5pct_share },
      { key: "stake-top10", label: "Top 10%", value: stake?.top_10pct_share },
      { key: "stake-top20", label: "Top 20%", value: stake?.top_20pct_share },
    ];
    return rows
      .filter((row) => typeof row.value === "number")
      .map((row) => ({ key: row.key, label: row.label, value: (row.value as number) * 100 }));
  }, [stake]);

  const splitRows = (splits.data?.data.subnets ?? []).filter(
    (row) => splitScope === "all" || !row.is_default,
  );
  const pct = (value: unknown) => (typeof value === "number" ? formatPct(value, 1) : "—");
  const splitColumns: DataTableColumn<ChainEmissionSplitRow>[] = [
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => nameOf(row.netuid),
      href: (row) => `/subnets/${row.netuid}`,
    },
    { key: "owner", label: "Owner", kind: "number", value: (row) => row.owner, format: pct },
    {
      key: "validator",
      label: "Validators",
      kind: "number",
      value: (row) => row.validator,
      format: pct,
    },
    { key: "miner", label: "Miners", kind: "number", value: (row) => row.miner, format: pct },
    {
      key: "burn",
      label: "Burn + recycle",
      kind: "number",
      value: (row) => row.burn + row.recycle,
      format: pct,
    },
    {
      key: "gamma",
      label: "Gamma",
      kind: "text",
      value: (row) =>
        row.gamma_shares.length === 0
          ? "—"
          : row.gamma_shares
              .map((gamma) => `SN${gamma.target_netuid} ${formatPct(gamma.share, 1)}`)
              .join(", "),
    },
    { key: "stage", label: "Stage", kind: "status", value: (row) => row.stage.replace("_", " ") },
    {
      key: "consensus",
      label: "Consensus",
      kind: "status",
      // "null" is the chain's name for the consensus mode that runs no
      // consensus; printed bare it reads as a missing value.
      value: (row) => (row.epoch_consensus === "null" ? "null consensus" : row.epoch_consensus),
    },
  ];

  const govColumns: DataTableColumn<GovernanceRow>[] = [
    { key: "at", label: "When", kind: "time", value: (row) => row.at },
    { key: "kind", label: "Kind", kind: "status", value: (row) => row.kind },
    { key: "summary", label: "Change", kind: "text", value: (row) => row.summary },
    {
      key: "block",
      label: "Block",
      kind: "link",
      value: (row) => (row.block == null ? "—" : String(row.block)),
      href: (row) => (row.block == null ? undefined : `/blocks/${row.block}`),
    },
    {
      key: "signer",
      label: "Signer",
      kind: "identifier",
      demote: true,
      value: (row) => row.signer ?? "—",
      render: (row) => <AddressDisplay ss58={row.signer} compact fallback="—" />,
    },
  ];

  const hydrated = useHydrated();
  const rawRows: RawRow[] = API_PATHS.map((path) => ({
    label: path.replace("/api/v1/", ""),
    value: `${API_BASE}${path}`,
    href: `${API_BASE}${path}`,
  }));

  return (
    <AppShell>
      <ApiSources />
      <AnalyticsPage
        className="mg-page--chain-story"
        sections={SECTIONS}
        hero={
          <>
            <EntityHero
              className="mg-hero--operational mg-hero--chain"
              name="Chain"
              sentence={
                <FactSentence>
                  What the chain is doing right now, and what it charged for it. {sentence}
                </FactSentence>
              }
              cells={cells}
              live={{
                updatedAt: head?.observedAt ?? null,
                source: "indexed block",
                onRefresh: () =>
                  void queryClient.invalidateQueries(metagraphedQueryInvalidationTarget()),
              }}
            />
            <ChainNavigation inline />
          </>
        }
      >
        <AnalyticsSection
          className="mg-chain-throughput"
          id="throughput"
          name="Throughput"
          question="What the chain's extrinsics are actually doing."
          visualRef={throughputRef}
          controls={
            <RangeControl
              label="Window"
              options={CHAIN_WINDOWS}
              value={window}
              onChange={setWindow}
            />
          }
          visual={
            <div className="grid gap-6">
              {activity.isError ? (
                <ErrorState
                  error={activity.error}
                  context="daily chain activity"
                  onRetry={() => void activity.refetch()}
                />
              ) : null}
              {!throughputNearViewport || calls.isPending ? (
                <CompositionBreakdown
                  formatValue={(value) => fmtCount(value)}
                  legendCols={3}
                  ariaLabel="Extrinsics by call module"
                  source="chain-call"
                  loading
                />
              ) : segments.length > 0 ? (
                <CompositionBreakdown
                  segments={segments}
                  formatValue={(value) => fmtCount(value)}
                  // Throughput sits beside its reading lens on wide screens.
                  // Three columns retain the whole module name and measured
                  // value instead of turning the ranked legend into ellipses.
                  legendCols={3}
                  ariaLabel="Extrinsics by call module"
                  source="chain-call"
                />
              ) : null}
            </div>
          }
          // The same extrinsics' EVM side: the newest Ethereum.Executed
          // transactions, each linking to its event.
          after={
            // The section is a two-column grid at desktop width; without the
            // span the table is auto-placed in the narrow heading column.
            <div className="lg:col-span-2">
              <EvmTransactionsTable enabled={throughputNearViewport} />
            </div>
          }
          // Per-module totals for the window, not an hourly series:
          // /chain/calls publishes the former and nothing else.
          //
          // The three stream routes hang off THIS section's footnote and
          // nowhere else on the page. They were reachable through the hub's
          // nine-tab strip until #11619 removed it, and the footnote is where
          // the design system already puts a section's one way down into its
          // rows -- the same slot and the same `.mg-section-more` set as a
          // "show all N". Throughput is the section they belong under: it
          // says what the extrinsics are doing in aggregate, and the streams
          // are the same extrinsics one at a time.
          footnote={
            <>
              {!throughputNearViewport
                ? `${window} call-module mix · chain-direct · row by row: `
                : calls.isPending
                  ? `Loading ${window} call mix · chain-direct · row by row: `
                  : calls.isError
                    ? "Call mix is temporarily unavailable · chain-direct · row by row: "
                    : `${window} · ${fmtCount(
                        calls.data?.data.total_extrinsics,
                      )} extrinsics across ${formatNumber(
                        calls.data?.data.call_count ?? 0,
                      )} modules · chain-direct · row by row: `}
              <RouterLink href="/chain/blocks" className="mg-section-more">
                blocks
              </RouterLink>
              {" · "}
              <RouterLink href="/chain/extrinsics" className="mg-section-more">
                extrinsics
              </RouterLink>
              {" · "}
              <RouterLink href="/chain/events" className="mg-section-more">
                events
              </RouterLink>
            </>
          }
        />
        <AnalyticsSection
          id="fees"
          name="Fees and transfers"
          question="What the chain charged, and how much TAO moved between accounts."
          visualRef={feesRef}
          controls={
            <FilterField label="Series">
              <FilterSelect
                value={movement}
                onChange={(event) =>
                  setMovement(
                    event.target.value === "transfer_count"
                      ? "transfer_count"
                      : event.target.value === "volume_tao"
                        ? "volume_tao"
                        : "fees",
                  )
                }
              >
                <option value="fees">Fees</option>
                <option value="volume_tao">Transfer volume</option>
                <option value="transfer_count">Transfers</option>
              </FilterSelect>
            </FilterField>
          }
          visual={
            movement === "fees" ? (
              fees.isError ? (
                <ErrorState
                  error={fees.error}
                  context="daily fees"
                  onRetry={() => void fees.refetch()}
                />
              ) : !feesNearViewport || fees.isPending ? (
                <LineWithWindow
                  id="chain-fees"
                  points={[]}
                  window={{ from: 0, to: 0 }}
                  unit="τ"
                  formatValue={(value) => fmtTao(value, 4)}
                  ariaLabel={`Daily fees, ${window}`}
                  source="chain-fees"
                  loading
                />
              ) : points.length > 1 ? (
                <LineWithWindow
                  id="chain-fees"
                  points={points}
                  daily
                  window={{ from: points[0]!.t, to: points[points.length - 1]!.t }}
                  unit="τ"
                  formatValue={(value) => fmtTao(value, 4)}
                  ariaLabel={`Daily fees, ${window}`}
                  source="chain-fees"
                />
              ) : null
            ) : transfers.isError ? (
              <ErrorState
                error={transfers.error}
                context="daily transfers"
                onRetry={() => void transfers.refetch()}
              />
            ) : !feesNearViewport || transfers.isPending ? (
              <LineWithWindow
                id="chain-transfers"
                points={[]}
                window={{ from: 0, to: 0 }}
                unit={transferIsVolume ? "τ" : "transfers"}
                formatValue={formatTransferValue}
                ariaLabel={`Daily transfers, ${window}`}
                source="chain-transfers"
                loading
              />
            ) : transferLine.length > 1 ? (
              <LineWithWindow
                id="chain-transfers"
                points={transferLine}
                daily
                window={{ from: transferLine[0]!.t, to: transferLine[transferLine.length - 1]!.t }}
                unit={transferIsVolume ? "τ" : "transfers"}
                formatValue={formatTransferValue}
                ariaLabel={`Daily ${transferIsVolume ? "transfer volume" : "transfers"}, ${window}`}
                source="chain-transfers"
              />
            ) : (
              <p className="mg-section-empty">No whole day of transfers is covered yet.</p>
            )
          }
          legend={<FactStrip cells={movement === "fees" ? feeCells : transferCells} />}
          footnote={
            movement === "fees"
              ? !feesNearViewport
                ? `${window} · signed extrinsic fees · chain-direct`
                : fees.isPending
                  ? `Loading ${window} fees · chain-direct`
                  : fees.isError
                    ? "Fee history is temporarily unavailable · chain-direct"
                    : `${window} · signed extrinsics only · chain-direct${
                        feeToday
                          ? ` · ${feeToday.day} UTC in progress, ${fmtTao(feeToday.total_fee_tao, 4)} so far, not charted`
                          : ""
                      }`
              : transfers.data?.data.coverage_complete === false
                ? `${window} · native TAO transfers, whole UTC days · chain-direct · the index does not reach every day yet`
                : `${window} · native TAO transfers, whole UTC days · chain-direct`
          }
        />
        <AnalyticsSection
          id="stake-flow"
          name="Stake flow"
          question="Where stake moved."
          visualRef={flowRef}
          visual={
            flow.isError ? (
              <ErrorState
                error={flow.error}
                context="stake flow"
                onRetry={() => void flow.refetch()}
              />
            ) : !flowNearViewport || flow.isPending ? (
              <RankedRails
                items={[]}
                formatValue={(value) => fmtTao(value, 0)}
                formatSecondary={(value) => fmtTao(value, 0)}
                scale="sqrt"
                columns={{
                  value: "Staked in",
                  name: "Subnet",
                  track: "Against the largest inflow",
                  secondary: "Unstaked out",
                }}
                limit={12}
                ariaLabel="Stake moved per subnet"
                source="chain-flow"
                loading
                className="min-h-96"
                loadingRows={hydrated ? 12 : 4}
                loadingSecondary
              />
            ) : flowRailItems.length > 0 ? (
              <RankedRails
                items={flowRailItems}
                formatValue={(value) => fmtTao(value, 0)}
                formatSecondary={(value) => fmtTao(value, 0)}
                scale="sqrt"
                columns={{
                  value: "Staked in",
                  name: "Subnet",
                  track: "Against the largest inflow",
                  secondary: "Unstaked out",
                }}
                limit={12}
                ariaLabel="Stake moved per subnet"
                source="chain-flow"
              />
            ) : null
          }
          footnote={
            !flowNearViewport
              ? `${window} stake inflow and outflow by subnet · chain-direct`
              : flow.isPending
                ? `Loading ${window} stake flow · chain-direct`
                : flow.isError
                  ? "Stake flow is temporarily unavailable · chain-direct"
                  : `${window} · the 12 busiest, ordered by inflow · net ${fmtTao(
                      flow.data?.data.network?.net_flow_tao,
                      0,
                    )} across ${formatNumber(flow.data?.data.subnet_count ?? 0)} subnets · chain-direct`
          }
        />
        <AnalyticsSection
          id="concentration"
          name="Concentration"
          question="How is voting weight distributed across subnet UIDs?"
          visualRef={concentrationRef}
          visual={
            !concentrationNearViewport || concentration.isPending ? (
              <MarkerRail
                loading
                loadingRows={4}
                max={100}
                formatValue={(value) => `${formatDecimal(value, 1)}%`}
                columns={{ ratio: "Share", name: "Measure", scale: "0–100%" }}
                ariaLabel="Voting weight concentration by UID"
                source="chain-concentration"
              />
            ) : concentrationRail.length > 0 ? (
              <MarkerRail
                items={concentrationRail}
                max={100}
                formatValue={(value) => `${formatDecimal(value, 1)}%`}
                columns={{ ratio: "Share", name: "Measure", scale: "0–100%" }}
                ariaLabel="Voting weight concentration by UID"
                source="chain-concentration"
              />
            ) : null
          }
          empty={
            concentration.isError
              ? "Voting weight concentration is temporarily unavailable."
              : "No concentration measure for this window."
          }
          footnote={
            !concentrationNearViewport
              ? "UID shares and Nakamoto coefficient · chain-direct"
              : concentration.isPending
                ? "Loading voting weight concentration · chain-direct"
                : concentration.isError
                  ? "Voting weight concentration is temporarily unavailable · chain-direct"
                  : stake
                    ? `${formatNumber(stake.holders ?? null)} UIDs with weight · Gini ${formatDecimal(stake.gini ?? null, 3)} · Nakamoto ${formatNumber(
                        stake.nakamoto_coefficient ?? null,
                      )} (fewest UIDs above 50% combined). Root stake can contribute on multiple subnets.`
                    : "No concentration reading is published for this window · chain-direct"
          }
          after={<ChainHoldersEvidence nameOf={nameOf} />}
        />
        <AnalyticsSection
          id="emission"
          name="Emission"
          question="How much of this block’s emission did each subnet receive?"
          visualRef={emissionRef}
          visual={
            pipeline.isError ? (
              <ErrorState
                error={pipeline.error}
                context="the emission pipeline"
                onRetry={() => void pipeline.refetch()}
              />
            ) : !emissionNearViewport || pipeline.isPending ? (
              <RankedRails
                items={[]}
                formatValue={(value: number) => fmtShare(value, 3)}
                scale="sqrt"
                columns={{ value: "Paid share", name: "Subnet", track: "Share of block emission" }}
                ariaLabel="Subnets by the share of emission they receive"
                source="chain-emission"
                loading
                loadingRows={12}
              />
            ) : emissionRail.length > 0 ? (
              <RankedRails
                items={emissionRail}
                formatValue={(value: number) => fmtShare(value, 3)}
                scale="sqrt"
                columns={{ value: "Paid share", name: "Subnet", track: "Share of block emission" }}
                ariaLabel="Subnets by the share of emission they receive"
                source="chain-emission"
              />
            ) : null
          }
          empty="No verified emission shares to display."
          legend={
            <FactStrip
              cells={[
                {
                  label: "Paid",
                  value: sample
                    ? `${formatNumber(tally.paid)} / ${formatNumber(tally.total)}`
                    : "—",
                  loading: !emissionNearViewport || pipeline.isPending,
                },
                {
                  label: "Block emission",
                  value: fmtTao(sample?.block_emission_tao, 4),
                  loading: !emissionNearViewport || pipeline.isPending,
                },
                {
                  label: "Pool liquidity",
                  value: fmtTao(aggregate?.tao_in_emission, 4),
                  loading: !emissionNearViewport || pipeline.isPending,
                },
                {
                  label: "Chain buys",
                  value: fmtTao(aggregate?.excess_tao, 4),
                  loading: !emissionNearViewport || pipeline.isPending,
                },
              ]}
            />
          }
          // Ranked by what a subnet is PAID, not by what it would be paid
          // before the gate -- ranking by the pre-gate figure puts a disabled
          // subnet above a paid one, which is the gate stated backwards.
          footnote={
            !emissionNearViewport
              ? "paid emission share and eligibility state · chain-direct"
              : pipeline.isPending
                ? "Loading live emission state · chain-direct"
                : pipeline.isError
                  ? "Live emission state is temporarily unavailable · chain-direct"
                  : !sample
                    ? "The emission reconstruction could not be verified. Rankings are withheld."
                    : `Block ${formatNumber(sample.chain_state.block)} · ${gateLabel(sample)} · ${formatNumber(
                        tally.ineligible,
                      )} ineligible · ${formatNumber(tally.disabled)} switched off · ${formatNumber(
                        tally.zeroWeighted,
                      )} enabled with zero share`
          }
          after={
            <>
              <ChainSupplyEvidence />
              <ChainYieldEvidence />
              <PoolTaxEvidence pending={pipeline.isPending} state={sample?.chain_state} />
              <ChainLendingEvidence
                sectionRef={lendingRef}
                pending={pipeline.isPending}
                state={sample?.chain_state}
              />
            </>
          }
        />
        <AnalyticsSection
          id="emission-splits"
          name="Emission splits"
          question="Where each subnet's emission goes, as the chain declares it."
          visualRef={splitsRef}
          controls={
            <FilterField label="Subnets">
              <FilterSelect
                value={splitScope}
                onChange={(event) => setSplitScope(event.target.value === "all" ? "all" : "custom")}
              >
                <option value="custom">Custom splits</option>
                <option value="all">Every subnet</option>
              </FilterSelect>
            </FilterField>
          }
          visual={
            <DataTable
              rows={splitRows}
              columns={splitColumns}
              rowKey={(row) => String(row.netuid)}
              caption="Each subnet's declared emission split"
              link={RouterLink}
              source="chain-emission-splits"
              pageSize={25}
              mobile="cards"
              dense
              storageKey="chain-emission-splits-columns"
              loading={!splitsNearViewport || splits.isPending}
              error={
                splits.isError ? (
                  <ErrorState
                    error={splits.error}
                    context="emission splits"
                    onRetry={() => void splits.refetch()}
                  />
                ) : undefined
              }
              empty={
                splits.data?.data.observed_block == null
                  ? "No emission split capture has been observed yet."
                  : "Every subnet follows the runtime's default split."
              }
            />
          }
          footnote={
            !splitsNearViewport || splits.isPending
              ? "declared emission splits · chain-direct"
              : splits.isError || splits.data?.data.observed_block == null
                ? "Declared emission splits are not available yet · chain-direct"
                : `${formatNumber(splits.data.data.custom_count ?? 0)} of ${formatNumber(
                    splits.data.data.subnet_count ?? 0,
                  )} subnets set their own split · ${formatNumber(
                    splits.data.data.gamma_share_count ?? 0,
                  )} route emission to gamma · block ${formatNumber(
                    splits.data.data.observed_block,
                  )} · chain-direct`
          }
          after={
            <>
              <ChainEconomicsEvidence />
              <GammaDetails nameOf={nameOf} />
            </>
          }
        />
        <AnalyticsSection
          id="governance"
          name="Governance"
          question="What changed about how the chain runs."
          visualRef={governanceRef}
          controls={
            <FilterField label="Kind">
              <FilterSelect value={govKind} onChange={(event) => setGovKind(event.target.value)}>
                <option value="">Any kind</option>
                {governanceKinds(gov).map((kind) => (
                  <option key={kind} value={kind}>
                    {kind}
                  </option>
                ))}
              </FilterSelect>
            </FilterField>
          }
          visual={
            <DataTable
              rows={shownGov}
              columns={govColumns}
              rowKey={(row) => row.key}
              caption="Runtime upgrades, sudo calls and config changes"
              link={RouterLink}
              source="chain-governance"
              pageSize={25}
              mobile="cards"
              dense
              storageKey="chain-governance-columns"
              loading={!governanceNearViewport || governanceLoading}
              error={
                governanceUnavailable && governanceError ? (
                  <ErrorState
                    error={governanceError}
                    context="governance changes"
                    onRetry={() => {
                      void runtime.refetch();
                      void sudo.refetch();
                      void config.refetch();
                    }}
                  />
                ) : undefined
              }
              empty="No governance changes were indexed for this history."
            />
          }
          // Three routes and three tables answered one question, and a reader
          // had to know which of the three a change would have landed in.
          footnote={
            !governanceNearViewport
              ? "runtime upgrades, sudo calls and AdminUtils changes · chain-direct"
              : governanceLoading
                ? "Loading governance changes · chain-direct"
                : governanceUnavailable
                  ? "Governance sources are temporarily unavailable · chain-direct"
                  : `${formatNumber(shownGov.length)} of ${formatNumber(
                      gov.length,
                    )} changes · runtime upgrades, sudo calls and AdminUtils config, one stream · chain-direct`
          }
        />
        <Raw rows={hydrated ? rawRows : []} title="Chain API">
          {/* Keep every endpoint accessible without JS. Mount the per-row
              clipboard controls only once the browser can use them. */}
          {!hydrated && (
            <ul>
              {rawRows.map(({ label, href, value }) => (
                <li key={label}>
                  <a href={href}>{value}</a>
                </li>
              ))}
            </ul>
          )}
        </Raw>
        <HubSections path="/chain" />
      </AnalyticsPage>
    </AppShell>
  );
}
