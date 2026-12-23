import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FilterInput } from "@jsonbored/ui-kit";
import { useState } from "react";
import { ErrorState } from "@/components/metagraphed/states";
import { ChangeKind, SubnetChange } from "@/components/metagraphed/subnet-change";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { formatNumber } from "@/lib/metagraphed/format";
import { subnetChangesQuery } from "@/lib/metagraphed/queries";
import type { SubnetsSearch } from "@/routes/subnets.index";
import { WatchlistChanges } from "./watchlist-changes";

export interface ActivityProps {
  search: SubnetsSearch;
  update: (next: Partial<SubnetsSearch>) => void;
}

const button =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-4 text-13 hover:bg-layer";
const field = "grid min-w-0 gap-1 text-11 text-ink-muted";

function ActivityFilters({ search, update }: ActivityProps) {
  const [kind, setKind] = useState(search.change);
  return (
    <form
      aria-label="Filter subnet changes"
      className="grid grid-cols-2 items-end gap-3 md:grid-cols-4 scheme-light dark:scheme-dark"
      onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const number = (name: string) => (values.get(name) ? Number(values.get(name)) : -1);
        update({
          change: kind,
          sn: number("sn"),
          height: number("height"),
          day: String(values.get("day")),
        });
      }}
    >
      <label className={field}>
        Change type
        <ChangeKind value={kind} onChange={setKind} />
      </label>
      <label className={field}>
        Subnet number
        <FilterInput
          leadingIcon={false}
          className="min-h-11 border-rule!"
          type="number"
          name="sn"
          placeholder="All subnets"
          min={0}
          max={65535}
          defaultValue={search.sn < 0 ? "" : search.sn}
        />
      </label>
      <label className={field}>
        At or before block
        <FilterInput
          leadingIcon={false}
          className="min-h-11 border-rule!"
          name="height"
          placeholder="Latest"
          type="number"
          min={0}
          defaultValue={search.height < 0 ? "" : search.height}
        />
      </label>
      <label className={field}>
        Date (UTC)
        <FilterInput
          leadingIcon={false}
          className="min-h-11 border-rule!"
          name="day"
          type="date"
          defaultValue={search.day}
        />
      </label>
      <div className="col-span-full flex flex-wrap gap-3">
        <button type="submit" className={button}>
          Apply filters
        </button>
        <button
          type="reset"
          className="mg-focus-ring min-h-11 px-2 text-13 underline underline-offset-2"
          onClick={() => {
            setKind("");
            update({ change: "", sn: -1, height: -1, day: "" });
          }}
        >
          Clear filters
        </button>
      </div>
    </form>
  );
}

export function NetworkActivity({ search, update }: ActivityProps) {
  const { sn, change, height, day, pageKey } = search;
  useRegisterApiSource(["/api/v1/chain/subnet-changes"]);
  const query = useQuery({
    ...subnetChangesQuery({
      netuid: sn >= 0 ? sn : undefined,
      kind: change,
      to_block: height >= 0 ? height : undefined,
      since: day ? `${day}T00:00:00Z` : undefined,
      until: day ? `${day}T23:59:59.999Z` : undefined,
      cursor: pageKey,
    }),
    retry: 0,
  });
  const result = query.data?.data;
  return (
    <div className="space-y-4">
      <WatchlistChanges />
      <ActivityFilters key={`${sn}-${change}-${height}-${day}`} search={search} update={update} />
      {query.isError ? (
        <ErrorState
          error={query.error}
          onRetry={() => void query.refetch()}
          context="subnet activity"
        />
      ) : null}
      <p className="text-13 text-ink-muted" role="status">
        {query.isPending
          ? "Loading subnet activity…"
          : result
            ? `${query.isError ? "Last available reading · " : ""}${formatNumber(result.total)} matching ${result.total === 1 ? "change" : "changes"} · observed through block ${formatNumber(result.observed_block)}`
            : "Activity is unavailable."}
      </p>
      {result ? (
        result.entries.length ? (
          <ol className="divide-rule divide-y" aria-label="Subnet changes">
            {result.entries.map((entry, index) => (
              <li
                key={`${entry.netuid}-${entry.kind}-${entry.block_number}-${index}`}
                className="grid min-w-0 gap-2 py-4 sm:grid-cols-[5rem_minmax(0,1fr)]"
              >
                <Link
                  className="text-13 text-accent self-start font-medium underline underline-offset-2"
                  to="/subnets/$netuid/registrations"
                  params={{ netuid: entry.netuid }}
                  hash="timeline"
                >
                  SN{entry.netuid}
                </Link>
                <SubnetChange entry={entry} />
              </li>
            ))}
          </ol>
        ) : (
          <p className="mg-section-empty">No changes on this page match the filters.</p>
        )
      ) : null}
      <div className="flex flex-wrap gap-3">
        {pageKey ? (
          <button type="button" className={button} onClick={() => update({ pageKey: "" })}>
            Latest changes
          </button>
        ) : null}
        {result?.next_cursor ? (
          <button
            type="button"
            className={button}
            onClick={() => update({ pageKey: result.next_cursor ?? "" })}
          >
            Older changes
          </button>
        ) : null}
      </div>
    </div>
  );
}
