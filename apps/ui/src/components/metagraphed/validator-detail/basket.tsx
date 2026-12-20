import { useQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  DataTable,
  FactStrip,
  RankedRails,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import {
  validatorBasketLiveQuery,
  validatorBasketReturnsQuery,
  validatorBasketTargetsQuery,
} from "@/lib/metagraphed/queries";
import {
  basketPeriod,
  basketPeriodQuery,
  basketReach,
  basketReachFacts,
  basketReachQuery,
  basketStandingTable,
  type BasketStandingRow,
} from "@/lib/metagraphed/basket-period-queries";
import { formatAtomicAmount, formatNumber, formatPct } from "@/lib/metagraphed/format";
import {
  asRao,
  asRawAlpha,
  atomicToWhole,
  raoToTao,
  rawAlphaToAlpha,
} from "@/lib/metagraphed/units";
import {
  shortKey,
  validatorBasketAdditionalTargets,
  validatorBasketFacts,
  validatorBasketReturnRows,
  basketAbsenceNote,
  basketHasLiveEvidence,
  basketHasTargets,
  basketHoldingsCaption,
  validatorBasketRows,
} from "./validator-detail-logic";

type Row = ReturnType<typeof validatorBasketRows>[number];
type ReturnRow = ReturnType<typeof validatorBasketReturnRows>[number];
type TargetRow = ReturnType<typeof validatorBasketAdditionalTargets>[number];

const SUBNET_COLUMN: DataTableColumn<{ netuid: number }> = {
  key: "netuid",
  label: "Subnet",
  kind: "link",
  value: (row) => row.netuid,
  format: (_, row) => (row.netuid === 0 ? "TAO" : `SN${row.netuid}`),
  href: (row) => `/subnets/${row.netuid}`,
};

const TARGET_WEIGHT_COLUMN: DataTableColumn<{ target: number | null }> = {
  key: "target",
  label: "Target weight",
  kind: "number",
  value: (row) => row.target,
  format: (_, row) => formatPct(row.target, 1),
};

const TARGET_COLUMNS: DataTableColumn<TargetRow>[] = [SUBNET_COLUMN, TARGET_WEIGHT_COLUMN];

function holdingAmounts(row: Row) {
  const amount = BigInt(row.alpha);
  return (
    <FactStrip
      cells={[
        row.netuid === 0
          ? { label: "TAO cash", value: `${raoToTao(asRao(amount))}τ` }
          : { label: "Alpha held", value: `${rawAlphaToAlpha(asRawAlpha(amount))} α` },
        { label: "Spot value", value: `${raoToTao(asRao(BigInt(row.spot_tao)))}τ` },
        { label: "Realizable value", value: `${raoToTao(asRao(BigInt(row.realizable_tao)))}τ` },
      ]}
    />
  );
}

const RETURN_COLUMNS: DataTableColumn<ReturnRow>[] = [
  { key: "window", label: "Window", value: (row) => row.window },
  {
    key: "staker",
    label: "Staker return",
    kind: "number",
    value: (row) => row.staker_value,
    format: (_, row) => row.staker,
  },
  {
    key: "apy",
    label: "Staker APY",
    kind: "number",
    value: (row) => row.apy_value,
    format: (_, row) => row.apy,
  },
  {
    key: "holder",
    label: "Holder return (display price)",
    kind: "number",
    value: (row) => row.holder_value,
    format: (_, row) => row.holder,
  },
  { key: "baseline", label: "Baseline", value: (row) => row.baseline },
];

const STANDING_COLUMNS: DataTableColumn<BasketStandingRow>[] = [
  { key: "rank", label: "Rank", value: (row) => row.rank },
  {
    key: "hotkey",
    label: "Fund",
    kind: "link",
    value: (row) => row.hotkey,
    format: (_, row) => (row.self ? "This validator" : shortKey(row.hotkey)),
    href: (row) => `/validators/${row.hotkey}`,
  },
  {
    key: "staker",
    label: "Staker return",
    kind: "number",
    value: (row) => row.staker_value,
    format: (_, row) => row.staker,
  },
  {
    key: "apy",
    label: "Staker APY",
    kind: "number",
    value: (row) => row.apy_value,
    format: (_, row) => row.apy,
  },
  {
    key: "holder",
    label: "Holder return (display price)",
    kind: "number",
    value: (row) => row.holder_value,
    format: (_, row) => row.holder,
  },
];

/** The shared period every fund is compared over on this page. */
const STANDING_WINDOW = "7d" as const;

/**
 * The validator's Root basket: its NAV, trading state and holdings read live
 * from the runtime (`BetaBasketRuntimeApi`), each holding beside the target
 * weight the hourly capture holds for its subnet.
 */
export function BasketSection({ hotkey }: { hotkey: string }) {
  const { ref, nearViewport } = useNearViewport("320px 0px");
  const live = useQuery({ ...validatorBasketLiveQuery(hotkey), enabled: nearViewport, retry: 0 });
  const targets = useQuery({
    ...validatorBasketTargetsQuery(hotkey),
    enabled: nearViewport,
    retry: 0,
  });
  const history = useQuery({
    ...validatorBasketReturnsQuery(hotkey),
    enabled: nearViewport,
    retry: 0,
  });
  const period = useQuery({
    ...basketPeriodQuery(STANDING_WINDOW),
    enabled: nearViewport,
    retry: 0,
  });
  const coverage = useQuery({ ...basketReachQuery(), enabled: nearViewport, retry: 0 });
  const returnRows = validatorBasketReturnRows(history.data?.data);
  const shared = basketPeriod(period.data?.data);
  const standingRows = basketStandingTable(shared, hotkey);
  const reachFacts = basketReachFacts(basketReach(coverage.data?.data), hotkey);
  const liveBasket = live.data?.data;
  const targetCapture = targets.data?.data;
  const block = liveBasket?.block_number ?? null;
  const hasLiveBasket = basketHasLiveEvidence(liveBasket);
  const liveFundBlock = hasLiveBasket ? block : null;
  const absence = basketAbsenceNote(targetCapture, history.data?.data, liveFundBlock);
  const loading = nearViewport && (live.isPending || (!hasLiveBasket && targets.isPending));
  const knownFund =
    hasLiveBasket || (targetCapture?.stale === false && targetCapture.fund_present === true);
  const facts = knownFund && !absence ? validatorBasketFacts(liveBasket) : null;
  const rows = live.isError || !facts ? [] : validatorBasketRows(liveBasket, targetCapture);
  const hasHoldingTargets = basketHasTargets(rows);
  const additionalTargets = validatorBasketAdditionalTargets(rows, targetCapture);
  const holdingsCaption = targets.isPending
    ? "Basket holdings, live from the runtime. Loading target allocation."
    : basketHoldingsCaption(targetCapture);
  const targetCaptureNote = targetCapture?.accepted_at
    ? `target capture accepted ${targetCapture.accepted_at}${targetCapture.stale ? " (stale)" : ""}`
    : null;
  const emptyBasket =
    !nearViewport || loading || live.isError || facts
      ? false
      : block === null
        ? "Live basket data is unavailable. Try again shortly."
        : "The latest reads did not establish a current basket.";

  const columns: DataTableColumn<Row>[] = [
    SUBNET_COLUMN,
    {
      key: "spot",
      label: "Value at spot",
      kind: "number",
      sortable: true,
      value: (row) => atomicToWhole(row.spot_tao),
      format: (_, row) => formatAtomicAmount(row.spot_tao, "τ"),
    },
    {
      key: "realizable",
      label: "Realizable",
      kind: "number",
      value: (row) => atomicToWhole(row.realizable_tao),
      format: (_, row) => formatAtomicAmount(row.realizable_tao, "τ"),
    },
    ...(hasHoldingTargets ? [{ ...TARGET_WEIGHT_COLUMN, label: "Target (reward direction)" }] : []),
  ];

  return (
    <AnalyticsSection
      id="basket"
      name="Basket"
      question="The Root basket this validator runs: what it is worth, whether it may trade, and what it holds."
      visualRef={ref}
      visual={
        !absence && nearViewport && live.isError ? (
          <ErrorState
            error={live.error}
            onRetry={() => void live.refetch()}
            context="validator basket"
          />
        ) : facts ? (
          <>
            <FactStrip cells={facts} />
            {rows.length > 0 ? (
              <div className="space-y-3">
                <RankedRails
                  items={[...rows]
                    .sort((a, b) => Number(b.spot_tao) - Number(a.spot_tao))
                    .slice(0, 10)
                    .map((row) => ({
                      key: String(row.netuid),
                      label: row.netuid === 0 ? "TAO" : `SN${row.netuid}`,
                      value: Number(row.spot_tao),
                      secondary: Number(row.realizable_tao),
                      href: `/subnets/${row.netuid}`,
                      detail: [
                        {
                          key: "spot",
                          label: "Value at spot",
                          value: formatAtomicAmount(row.spot_tao, "τ"),
                        },
                        {
                          key: "realizable",
                          label: "Realizable",
                          value: formatAtomicAmount(row.realizable_tao, "τ"),
                        },
                      ],
                    }))}
                  formatValue={(value) => formatAtomicAmount(String(value), "τ")}
                  formatSecondary={(value) => formatAtomicAmount(String(value), "τ")}
                  scale="sqrt"
                  columns={{
                    value: "Spot",
                    name: "Subnet",
                    track: "Relative",
                    secondary: "Realizable",
                  }}
                  ariaLabel="Validator basket holdings by subnet"
                  source="validator-basket-rails"
                />
                <DataTable
                  rows={rows}
                  columns={columns}
                  rowKey={(row) => String(row.netuid)}
                  caption={holdingsCaption}
                  link={RouterLink}
                  expand={holdingAmounts}
                  source="validator-basket"
                  pageSize={10}
                  mobile="scroll"
                  dense
                />
              </div>
            ) : (
              <p className="text-13 text-ink-muted">No holdings reported at the finalized block.</p>
            )}
            {history.isError ? (
              <ErrorState
                error={history.error}
                onRetry={() => void history.refetch()}
                context="basket returns"
              />
            ) : history.isPending ? (
              <p role="status" className="text-13 text-ink-muted">
                Loading basket returns
              </p>
            ) : returnRows.length > 0 ? (
              <DataTable
                rows={returnRows}
                columns={RETURN_COLUMNS}
                rowKey={(row) => row.window}
                caption="Returns over the hourly samples, each window ending at the newest"
                source="validator-basket-history"
                mobile="scroll"
                dense
              />
            ) : (
              <p className="text-13 text-ink-muted">Basket return windows are unavailable.</p>
            )}
            {standingRows.length > 0 && shared ? (
              <DataTable
                rows={standingRows}
                columns={STANDING_COLUMNS}
                rowKey={(row) => row.key}
                caption={`Every fund over the same ${shared.window} blocks${
                  shared.start_block && shared.end_block
                    ? ` (${formatNumber(Number(shared.start_block))} to ${formatNumber(Number(shared.end_block))})`
                    : ""
                }: the leaders${
                  shared.ranked_count === null ? "" : ` of ${shared.ranked_count} ranked`
                }, and this fund`}
                link={RouterLink}
                source="chain-basket-returns"
                mobile="scroll"
                dense
              />
            ) : null}
            {reachFacts ? <FactStrip cells={reachFacts} /> : null}
          </>
        ) : null
      }
      empty={absence ?? emptyBasket}
      footnote={
        absence
          ? "complete basket capture · chain-direct"
          : !nearViewport
            ? "basket · chain-direct"
            : loading
              ? "Loading basket"
              : [
                  block === null
                    ? "Basket unavailable"
                    : `Read from the runtime at block ${formatNumber(block)}`,
                  targetCaptureNote,
                  block === null ? null : "chain-direct",
                ]
                  .filter(Boolean)
                  .join(" · ")
      }
      after={
        nearViewport && !loading && !absence && additionalTargets.length > 0 ? (
          <DataTable
            rows={additionalTargets}
            columns={TARGET_COLUMNS}
            rowKey={(row) => String(row.netuid)}
            caption={
              hasHoldingTargets ? "Additional future reward targets" : "Future reward targets"
            }
            link={RouterLink}
            source="validator-basket-targets"
            pageSize={10}
            mobile="scroll"
            dense
          />
        ) : null
      }
    />
  );
}
