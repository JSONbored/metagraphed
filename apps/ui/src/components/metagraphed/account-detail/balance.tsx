import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { LineWithWindow, RangeControl } from "@jsonbored/ui-kit";
import { ErrorState } from "@/components/metagraphed/states";
import { accountBalanceHistoryQuery } from "@/lib/metagraphed/queries";
import type {
  AccountBalanceDay,
  AccountBalanceHistory,
  BalancePeriod,
} from "@/lib/metagraphed/types";
import { formatNumber } from "@/lib/metagraphed/format";
import { balanceHistoryNote, balanceStepPoints, fmtCompactTao } from "./account-detail-logic";

const periods = [
  { value: "30d", label: "30d" },
  { value: "90d", label: "90d" },
  { value: "180d", label: "180d" },
  { value: "365d", label: "365d" },
] as const;

const button =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-3 text-13 hover:bg-layer";

function BalanceRecord({ point }: { point: AccountBalanceDay }) {
  return (
    <li className="border-t border-rule py-2">
      <div className="flex flex-wrap justify-between gap-x-3">
        <time dateTime={point.day}>{point.day}</time>
        <Link
          to="/blocks/$ref"
          params={{ ref: String(point.block_number) }}
          className="mg-focus-ring min-h-11 underline underline-offset-2"
        >
          Block {formatNumber(point.block_number)}
        </Link>
      </div>
      {point.carried ? <p>Opening balance carried from {point.source_day}</p> : null}
      <BalanceAmounts point={point} />
    </li>
  );
}

function BalanceAmounts({
  point,
}: {
  point: Pick<
    AccountBalanceDay,
    "free_rao" | "reserved_rao" | "frozen_rao" | "misc_frozen_rao" | "fee_frozen_rao" | "total_rao"
  >;
}) {
  return (
    <dl className="grid gap-1">
      {[
        ["Free", point.free_rao],
        ["Reserved", point.reserved_rao],
        ...(point.frozen_rao === null
          ? [
              ["Miscellaneous lock", point.misc_frozen_rao],
              ["Fee lock", point.fee_frozen_rao],
            ]
          : [["Frozen", point.frozen_rao]]),
        ["Total", point.total_rao],
      ].map(([label, amount]) => (
        <div className="flex flex-wrap justify-between gap-x-2" key={label}>
          <dt className="text-ink-muted">{label}</dt>
          <dd className="break-all tabular-nums">{amount} rao</dd>
        </div>
      ))}
    </dl>
  );
}

function BalancePage({ data }: { data: AccountBalanceHistory }) {
  const line = balanceStepPoints(data.points);
  const first = data.points[0];
  const last = data.points.at(-1);
  return (
    <div className="space-y-3">
      <p className="text-ink-muted" role="status">
        {data.since} to {data.through} UTC · {balanceHistoryNote(data)}
      </p>
      {data.account_first_day && data.account_last_day ? (
        <p className="text-ink-muted">
          Account records · {data.account_first_day} to {data.account_last_day}
        </p>
      ) : null}
      {data.window_truncated && data.captured_from ? (
        <p>Earliest daily record across all accounts · {data.captured_from}</p>
      ) : null}
      {line.length > 1 ? (
        <LineWithWindow
          points={line}
          className="mr-4 sm:mr-10 lg:mr-4"
          step
          window={{ from: line[0].t, to: line[line.length - 1].t }}
          unit="TAO"
          formatValue={fmtCompactTao}
          ariaLabel="Free plus reserved TAO by day"
          source="account-balance-history"
          zeroBaseline
        />
      ) : null}
      {last ? (
        <p>
          {formatNumber(last.total_tao)} TAO · Free plus reserved at {last.source_day}
        </p>
      ) : null}
      {first?.carried ? <p>Opening balance carried from {first.source_day}</p> : null}
      {line.length > 1 ? (
        <p>Between recorded changes, the chart carries forward the last known balance.</p>
      ) : null}
      {data.genesis ? (
        <details className="border-t border-rule">
          <summary className="mg-focus-ring min-h-11 cursor-pointer py-2">
            Balance at genesis
          </summary>
          <p>
            <Link
              to="/blocks/$ref"
              params={{ ref: "0" }}
              className="mg-focus-ring inline-flex min-h-11 items-center underline underline-offset-2"
            >
              Block 0
            </Link>{" "}
            has no timestamp and is separate from the first UTC daily close.
          </p>
          {data.genesis.balance ? (
            <BalanceAmounts point={{ ...data.genesis.balance, frozen_rao: null }} />
          ) : (
            <p>This account had no entry at genesis.</p>
          )}
        </details>
      ) : null}
      {last ? (
        <details>
          <summary className="mg-focus-ring min-h-11 cursor-pointer py-2">
            Exact balances and source blocks
          </summary>
          <p>Frozen funds can overlap other balances. The total counts free and reserved only.</p>
          <ol className="mt-2">
            {[...data.points].reverse().map((point) => (
              <BalanceRecord key={point.day} point={point} />
            ))}
          </ol>
        </details>
      ) : null}
    </div>
  );
}

export function BalanceHistory({ ss58 }: { ss58: string }) {
  const [period, setPeriod] = useState<BalancePeriod>("90d");
  const [pages, setPages] = useState<string[]>([]);
  const before = pages.at(-1);
  const query = useQuery({ ...accountBalanceHistoryQuery(ss58, period, before), retry: 0 });
  const data = query.data?.data;
  const next = data?.next_before;
  return (
    <section aria-label="Balance by day" className="min-w-0 space-y-3 border-t border-rule pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Balance by day</h3>
        <RangeControl
          label="Balance window"
          options={periods}
          value={period}
          onChange={(value) => {
            setPeriod(value);
            setPages([]);
          }}
        />
      </div>
      {query.isPending ? (
        <LineWithWindow
          loading
          points={[]}
          window={{ from: 0, to: 0 }}
          unit="TAO"
          ariaLabel="Loading balance history"
          source="account-balance-history"
        />
      ) : query.isError ? (
        <ErrorState
          error={query.error}
          onRetry={() => void query.refetch()}
          context="balance history"
        />
      ) : !data || data.degraded ? (
        <p role="status">Balance history unavailable</p>
      ) : (
        <BalancePage data={data} />
      )}
      {next || pages.length ? (
        <div className="flex flex-wrap gap-2">
          <button
            className={button}
            type="button"
            disabled={!next || query.isError}
            onClick={() => next && setPages([...pages, next])}
          >
            Older balances
          </button>
          <button
            className={button}
            type="button"
            disabled={!pages.length}
            onClick={() => setPages(pages.slice(0, -1))}
          >
            Newer balances
          </button>
          {pages.length > 1 ? (
            <button type="button" className={button} onClick={() => setPages([])}>
              Latest
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
