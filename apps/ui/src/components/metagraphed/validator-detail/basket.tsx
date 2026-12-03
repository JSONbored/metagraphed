import { useQuery } from "@tanstack/react-query";
import { AnalyticsSection, DataTable, FactStrip, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import {
  validatorBasketLiveQuery,
  validatorBasketReturnsQuery,
  validatorBasketTargetsQuery,
} from "@/lib/metagraphed/queries";
import { formatAtomicAmount, formatNumber, formatPct } from "@/lib/metagraphed/format";
import { atomicToWhole } from "@/lib/metagraphed/units";
import {
  validatorBasketFacts,
  validatorBasketReturnRows,
  validatorBasketRows,
} from "./validator-detail-logic";

type Row = ReturnType<typeof validatorBasketRows>[number];
type ReturnRow = ReturnType<typeof validatorBasketReturnRows>[number];

const RETURN_COLUMNS: DataTableColumn<ReturnRow>[] = [
  { key: "window", label: "Window", value: (row) => row.window },
  {
    key: "staker",
    label: "Staker return (TWR)",
    kind: "number",
    value: (row) => row.staker_value,
    format: (_, row) => row.staker,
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
  const returnRows = validatorBasketReturnRows(history.data?.data);
  const loading = nearViewport && live.isPending;
  const facts = loading ? null : validatorBasketFacts(live.data?.data);
  const rows = loading ? [] : validatorBasketRows(live.data?.data, targets.data?.data);
  const block = live.data?.data.block_number ?? null;

  const columns: DataTableColumn<Row>[] = [
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => row.netuid,
      format: (_, row) => (row.netuid === 0 ? "TAO" : `SN${row.netuid}`),
      href: (row) => `/subnets/${row.netuid}`,
    },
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
    {
      key: "target",
      label: "Target weight",
      kind: "number",
      value: (row) => row.target,
      format: (_, row) => formatPct(row.target, 1),
    },
  ];

  return (
    <AnalyticsSection
      id="basket"
      name="Basket"
      question="The Root basket this validator runs: what it is worth, whether it may trade, and what it holds."
      visualRef={ref}
      visual={
        nearViewport && live.isError ? (
          <ErrorState
            error={live.error}
            onRetry={() => void live.refetch()}
            context="validator basket"
          />
        ) : facts ? (
          <>
            <FactStrip cells={facts} />
            {rows.length > 0 ? (
              <DataTable
                rows={rows}
                columns={columns}
                rowKey={(row) => String(row.netuid)}
                caption="Basket holdings, live from the runtime"
                link={RouterLink}
                source="validator-basket"
                pageSize={10}
                mobile="scroll"
                dense
              />
            ) : null}
            {returnRows.length > 0 ? (
              <DataTable
                rows={returnRows}
                columns={RETURN_COLUMNS}
                rowKey={(row) => row.window}
                caption="Returns over the hourly samples, each window ending at the newest"
                source="validator-basket-history"
                mobile="scroll"
                dense
              />
            ) : null}
          </>
        ) : null
      }
      empty={
        !nearViewport || loading || live.isError || facts
          ? false
          : "The runtime did not answer; retry shortly."
      }
      footnote={
        !nearViewport
          ? "basket · chain-direct"
          : loading
            ? "Loading basket"
            : block === null
              ? "Basket unavailable"
              : `Read from the runtime at block ${formatNumber(block)}${
                  targets.data?.data.accepted_at
                    ? ` · targets from the capture accepted ${targets.data.data.accepted_at}`
                    : ""
                } · chain-direct`
      }
    />
  );
}
