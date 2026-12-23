import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { RangeControl } from "@jsonbored/ui-kit";
import { ErrorState } from "@/components/metagraphed/states";
import { Account, Block } from "@/components/metagraphed/subnet-change";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { formatAbsoluteTime, formatNumber } from "@/lib/metagraphed/format";
import {
  WATCHED_SUBNETS_MAX,
  watchlistChangesQuery,
} from "@/lib/metagraphed/queries/watchlist-changes";
import type { ApiSchema } from "@/lib/metagraphed/types";
import { useWatchlist } from "@/lib/metagraphed/watchlist";

type Changes = ApiSchema<"WatchlistChangesArtifact">;
type Change = Changes["entries"][number];

const periods = [
  { value: "1", label: "24h" },
  { value: "3", label: "3d" },
  { value: "7", label: "7d" },
] as const;

const LABELS: Record<Change["kind"], string> = {
  registered: "Registered",
  reregistered: "Registered again",
  deregistered: "Deregistered",
  owner_changed: "Owner changed",
  rebranded: "Rebranded",
  repository_changed: "Repository changed",
  identity_changed: "Identity changed",
  take_changed: "Validator take changed",
  holder_moved: "Large stake movement",
  net_flow: "Net stake flow",
  liquidity_changed: "Liquidity changed",
  emission_changed: "Emission changed",
};

const SOURCES: Record<Changes["sources"][number]["source"], string> = {
  registry: "registrations and identities",
  stake_events: "stake movements",
  validator_takes: "validator takes",
  stake_flows: "stake flows",
  daily_pools: "liquidity and emission",
};

const EVIDENCE: Record<Change["evidence"], string> = {
  exact: "Exact block",
  first_observed: "First observed here",
  measured: "Measured between two readings",
};

const count = (total: number, noun: string) =>
  `${formatNumber(total)} ${noun}${total === 1 ? "" : "s"}`;

const button =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-4 text-13 hover:bg-layer";

function Entry({ entry }: { entry: Change }) {
  return (
    <li className="grid min-w-0 gap-2 py-3 text-13 [overflow-wrap:anywhere] sm:grid-cols-[5rem_minmax(0,1fr)]">
      <Link
        className="self-start font-medium text-accent underline underline-offset-2"
        to="/subnets/$netuid"
        params={{ netuid: entry.netuid }}
      >
        SN{entry.netuid}
      </Link>
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <strong>{LABELS[entry.kind]}</strong>
          {entry.amount_tao !== null ? <span>{formatNumber(entry.amount_tao)} TAO</span> : null}
          {entry.change_pct !== null ? <span>{formatNumber(entry.change_pct)}%</span> : null}
          <Block height={entry.block} />
          {entry.at ? (
            <time className="text-ink-muted" dateTime={entry.at}>
              {formatAbsoluteTime(entry.at)}
            </time>
          ) : null}
        </div>
        {entry.account ? (
          <p>
            <Account ss58={entry.account} />
            {entry.counterparty ? (
              <>
                {" → "}
                <Account ss58={entry.counterparty} />
              </>
            ) : null}
          </p>
        ) : null}
        {entry.changes.map((change) => (
          <p key={change.field}>
            <span className="text-ink-muted">{change.field.replaceAll("_", " ")}</span>{" "}
            {change.before ?? "Unset"} → {change.after ?? "Removed"}
          </p>
        ))}
        <p className="text-11 text-ink-muted">
          {EVIDENCE[entry.evidence]}
          {entry.from_block !== null ? ` · from block ${formatNumber(entry.from_block)}` : ""}
        </p>
      </div>
    </li>
  );
}

/** "What changed across my watchlist since yesterday?", from the subnets
 * starred in this browser. Nothing is asked for while none is. */
export function WatchlistChanges() {
  const { ids } = useWatchlist("subnet");
  const [days, setDays] = useState<(typeof periods)[number]["value"]>("1");
  const [page, setPage] = useState<{ cursor: string; until: string } | null>(null);
  const netuids = [...ids]
    .map(Number)
    .filter((id) => Number.isInteger(id))
    .sort((a, b) => a - b);
  const watched = netuids.slice(0, WATCHED_SUBNETS_MAX);
  useRegisterApiSource(watched.length ? ["/api/v1/chain/watchlist-changes"] : []);
  const query = useQuery({
    ...watchlistChangesQuery({ netuids: watched, days: Number(days), page }),
    enabled: watched.length > 0,
    retry: 0,
  });
  const data = query.data?.data;
  const missing = data?.sources.filter((source) => source.status !== "measured") ?? [];
  return (
    <section aria-label="Your watchlist" className="space-y-3 border-b border-rule pb-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Your watchlist</h3>
        {watched.length ? (
          <RangeControl
            label="Watchlist window"
            options={periods}
            value={days}
            onChange={(value) => {
              setDays(value);
              setPage(null);
            }}
          />
        ) : null}
      </div>
      {watched.length === 0 ? (
        <p className="text-13 text-ink-muted">
          Star a subnet to see what changed on it here. Stars stay in this browser.
        </p>
      ) : query.isError ? (
        <ErrorState
          error={query.error}
          onRetry={() => void query.refetch()}
          context="watchlist changes"
        />
      ) : (
        <>
          <p className="text-13 text-ink-muted" role="status">
            {!data
              ? "Loading watchlist changes…"
              : data.total === null
                ? "Watchlist changes are unavailable."
                : `${count(data.total, "change")} on ${count(watched.length, "watched subnet")} since ${formatAbsoluteTime(data.since)}`}
            {netuids.length > watched.length
              ? ` · first ${formatNumber(watched.length)} of ${formatNumber(netuids.length)}`
              : ""}
          </p>
          {missing.length ? (
            <ul className="text-11 text-ink-muted">
              {missing.map((source) => (
                <li key={source.source}>
                  {source.status === "unavailable" ? "Not read" : "Partly read"}:{" "}
                  {SOURCES[source.source]}
                  {source.note ? ` · ${source.note}` : ""}
                </li>
              ))}
            </ul>
          ) : null}
          {data?.entries.length ? (
            <ol className="divide-y divide-rule" aria-label="Watchlist changes">
              {data.entries.map((entry) => (
                <Entry key={entry.id} entry={entry} />
              ))}
            </ol>
          ) : null}
          <div className="flex flex-wrap gap-3">
            {page ? (
              <button type="button" className={button} onClick={() => setPage(null)}>
                Latest watchlist changes
              </button>
            ) : null}
            {data?.next_cursor ? (
              <button
                type="button"
                className={button}
                onClick={() => setPage({ cursor: data.next_cursor!, until: data.until })}
              >
                Older watchlist changes
              </button>
            ) : null}
            <Link to="/settings" hash="alerts" className="self-center text-13 underline">
              Get these as an alert
            </Link>
          </div>
        </>
      )}
    </section>
  );
}
