import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Wallet } from "lucide-react";
import { isValidSs58 } from "@/lib/metagraphed/accounts";
import type { AddressLabel } from "@/lib/metagraphed/address-labels";
import { formatNumber, formatTao } from "@/lib/metagraphed/format";
import { ACCOUNT_BALANCES_LIMIT, accountBalancesQuery } from "@/lib/metagraphed/queries";
import type { AccountBalances } from "@/lib/metagraphed/types";

/**
 * The labeled addresses one bulk balance read covers: valid addresses only,
 * by label name, at most the API's bound. The order is the row order.
 */
export function labeledAccounts(labels: Record<string, AddressLabel>): string[] {
  return Object.keys(labels)
    .filter(isValidSs58)
    .sort(
      (a, b) =>
        (labels[a]?.name ?? "").localeCompare(labels[b]?.name ?? "") || a.localeCompare(b),
    )
    .slice(0, ACCOUNT_BALANCES_LIMIT);
}

/** The rows of one answer, each beside its label, and the block they share. */
export function LabeledBalances({
  labels,
  answer,
}: {
  labels: Record<string, AddressLabel>;
  answer: AccountBalances;
}) {
  return (
    <div className="mt-3">
      <ul className="divide-y divide-border rounded border border-border">
        {answer.balances.map((row) => (
          <li key={row.ss58} className="flex items-center justify-between gap-3 px-2.5 py-1.5">
            <Link
              to="/accounts/$ss58"
              params={{ ss58: row.ss58 }}
              className="min-w-0 truncate text-13 font-medium text-ink-strong hover:underline"
            >
              {labels[row.ss58]?.name ?? row.ss58}
            </Link>
            <span className="shrink-0 font-mono text-13 tabular-nums text-ink-strong">
              {formatTao(row.balance_tao)}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-1.5 text-11 text-ink-muted">
        {answer.queried_at_block == null
          ? "No balance read is available right now."
          : `All read at block ${formatNumber(answer.queried_at_block)}.`}
      </p>
    </div>
  );
}

/**
 * Balances of the labeled addresses, on request (#14604).
 *
 * Labels never leave this browser, and reading balances has to name the
 * addresses to the API. So nothing is asked until the button is pressed, and
 * the button says what it sends: the addresses, never a label's name or note.
 */
export function AddressLabelBalances({ labels }: { labels: Record<string, AddressLabel> }) {
  const accounts = useMemo(() => labeledAccounts(labels), [labels]);
  const [asked, setAsked] = useState(false);
  const query = useQuery({
    ...accountBalancesQuery(accounts),
    enabled: asked && accounts.length > 0,
    retry: 0,
  });
  if (accounts.length === 0) return null;
  const which =
    accounts.length === Object.keys(labels).length ? "these" : `the first ${accounts.length}`;
  return (
    <div className="mt-3">
      <button
        type="button"
        onClick={() => setAsked(true)}
        disabled={asked && query.isFetching}
        className="inline-flex min-h-9 items-center gap-1.5 rounded border border-border bg-card px-2.5 py-1 text-13 font-medium text-ink-strong transition-colors hover:border-accent/40 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Wallet className="size-3.5" aria-hidden />
        Show balances
      </button>
      <p className="mt-1.5 text-11 text-ink-muted">
        {`Sends ${which} addresses to the API in one request. Label names and notes are not sent.`}
      </p>
      {query.isError ? (
        <p className="mt-2 text-13 text-ink-muted" role="status">
          Couldn&apos;t read the balances. Try again in a moment.
        </p>
      ) : null}
      {query.data ? <LabeledBalances labels={labels} answer={query.data.data} /> : null}
    </div>
  );
}
