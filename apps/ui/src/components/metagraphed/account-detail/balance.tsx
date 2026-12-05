import { useQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  DataTable,
  LineWithWindow,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import { ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { accountBalanceHistoryQuery } from "@/lib/metagraphed/queries";
import type { AccountBalanceDay } from "@/lib/metagraphed/types";
import {
  balanceHistoryNote,
  balanceStepPoints,
  fmtCompactTao,
  fmtTao,
} from "./account-detail-logic";

/** The newest points the table lists; the chart draws the whole window. */
const TABLE_POINTS = 10;

const COLUMNS: DataTableColumn<AccountBalanceDay>[] = [
  { key: "day", label: "Day (UTC)", kind: "text", value: (row) => row.day },
  {
    key: "total",
    label: "Free + reserved",
    kind: "number",
    value: (row) => row.total_tao,
    format: (_, row) => fmtTao(row.total_tao, 4),
  },
  {
    key: "free",
    label: "Free",
    kind: "number",
    value: (row) => row.free_tao,
    format: (_, row) => fmtTao(row.free_tao, 4),
  },
  {
    key: "reserved",
    label: "Reserved",
    kind: "number",
    value: (row) => row.reserved_tao,
    format: (_, row) => fmtTao(row.reserved_tao, 4),
  },
  {
    key: "point",
    label: "Point",
    kind: "status",
    value: (row) => (row.carried ? "Carried in" : "Changed"),
  },
];

/**
 * The account's balance by UTC day (`/accounts/{ss58}/balance/history`): one
 * point per day the balance changed, the balance from before the window
 * carried in at its first day. A declined read is unavailable, never an empty
 * account; an empty series says where the record begins.
 */
export function BalanceSection({ ss58 }: { ss58: string }) {
  const { ref, nearViewport } = useNearViewport("320px 0px");
  const query = useQuery({
    ...accountBalanceHistoryQuery(ss58),
    enabled: nearViewport,
    retry: 0,
  });
  const loading = nearViewport && query.isPending;
  const data = query.isError ? undefined : query.data?.data;
  const points = data && !data.degraded ? data.points : [];
  const line = balanceStepPoints(points);
  const span = { from: line[0]?.t ?? 0, to: line.at(-1)?.t ?? 0 };
  const newest = [...points].reverse().slice(0, TABLE_POINTS);

  return (
    <AnalyticsSection
      id="balance"
      name="Balance"
      question="Free and reserved TAO by day, at each day the balance changed."
      visualRef={ref}
      visual={
        loading ? (
          <LineWithWindow
            loading
            points={[]}
            window={{ from: 0, to: 0 }}
            unit="TAO"
            ariaLabel="Loading balance history"
            source="account-balance-history"
          />
        ) : nearViewport && query.isError ? (
          <ErrorState
            error={query.error}
            onRetry={() => void query.refetch()}
            context="balance history"
          />
        ) : data?.degraded ? (
          <p role="status">Balance history is unavailable; the live balance above still answers.</p>
        ) : points.length > 0 ? (
          <div className="space-y-3">
            {line.length > 1 ? (
              <LineWithWindow
                points={line}
                window={span}
                unit="TAO"
                formatValue={fmtCompactTao}
                ariaLabel="Free plus reserved TAO by day"
                source="account-balance-history"
                zeroBaseline
              />
            ) : null}
            <DataTable
              rows={newest}
              columns={COLUMNS}
              rowKey={(row) => `${row.day}:${row.carried ? "carried" : "changed"}`}
              caption="The newest balance changes; a carried-in point is the balance held from before the window"
              source="account-balance-history"
              pageSize={TABLE_POINTS}
              mobile="scroll"
              dense
            />
          </div>
        ) : null
      }
      empty={
        !nearViewport || loading || query.isError || !data || data.degraded || points.length > 0
          ? false
          : data.captured_from
            ? `No balance recorded for this account in the window; history begins ${data.captured_from}.`
            : "No balance history has been captured yet."
      }
      footnote={
        !nearViewport
          ? "balance by day · chain-direct"
          : loading
            ? "Loading balance history"
            : balanceHistoryNote(data)
      }
    />
  );
}
