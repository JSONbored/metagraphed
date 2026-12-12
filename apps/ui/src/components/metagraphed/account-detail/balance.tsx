import { useQuery } from "@tanstack/react-query";
import { LineWithWindow } from "@jsonbored/ui-kit";
import { ErrorState } from "@/components/metagraphed/states";
import { accountBalanceHistoryQuery } from "@/lib/metagraphed/queries";
import { balanceHistoryNote, balanceStepPoints, fmtCompactTao } from "./account-detail-logic";

/**
 * The account's balance by UTC day (`/accounts/{ss58}/balance/history`), drawn
 * inside the Flow section: how the money moved over time sits beside where the
 * stake moved, and the page keeps its seven sections (the page-shape rule).
 *
 * One point per day the balance changed, the balance from before the window
 * carried in at its first day. A failed read is an error with a retry and a
 * declined one says unavailable, never an empty account; an empty series says
 * where the record begins.
 */
export function BalanceHistory({ ss58 }: { ss58: string }) {
  const query = useQuery({ ...accountBalanceHistoryQuery(ss58), retry: 0 });

  if (query.isPending) {
    return (
      <LineWithWindow
        loading
        points={[]}
        window={{ from: 0, to: 0 }}
        unit="TAO"
        ariaLabel="Loading balance history"
        source="account-balance-history"
      />
    );
  }
  if (query.isError) {
    return (
      <ErrorState
        error={query.error}
        onRetry={() => void query.refetch()}
        context="balance history"
      />
    );
  }

  const data = query.data.data;
  const points = data.degraded ? [] : data.points;
  const line = balanceStepPoints(points);
  return (
    <div className="space-y-3">
      {line.length > 1 ? (
        <LineWithWindow
          points={line}
          daily
          window={{ from: line[0].t, to: line[line.length - 1].t }}
          unit="TAO"
          formatValue={fmtCompactTao}
          ariaLabel="Free plus reserved TAO by day"
          source="account-balance-history"
          zeroBaseline
        />
      ) : null}
      <p className="text-ink-muted" role={data.degraded ? "status" : undefined}>
        Balance by day · {balanceHistoryNote(data)}
      </p>
    </div>
  );
}
