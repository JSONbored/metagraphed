import { useState, type FormEvent } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  DataTable,
  DefinitionsProvider,
  EntityHero,
  FactSentence,
  RangeControl,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { CopyLinkButton } from "@/components/metagraphed/copy-link-button";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useHydrated } from "@/hooks/use-hydrated";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { API_BASE } from "@/lib/metagraphed/config";
import { downloadCsvFromUrl } from "@/lib/metagraphed/csv-export";
import { earlyStart } from "@/lib/metagraphed/delegation-window";
import { DEFINITIONS } from "@/lib/metagraphed/definitions";
import {
  formatAbsoluteTime,
  formatNumber,
  formatSignedPct,
  formatTao,
} from "@/lib/metagraphed/format";
import { subnetScreenParams, subnetScreenQuery } from "@/lib/metagraphed/queries";
import {
  buildCondition,
  COLUMN_BY_KEY,
  describeCondition,
  formatMetric,
  isPercent,
  missingReasons,
  parseNetuidList,
  parseScreenFilter,
  readScreens,
  SCREEN_COLUMNS,
  SCREEN_DEFINITIONS,
  SCREEN_FILTER_MAX,
  screenTerm,
  writeScreens,
  type SavedScreen,
  type ScreenedSubnet,
  type ScreenWindow,
  type SubnetScreen,
} from "@/lib/metagraphed/subnet-screen";
import { Route, screenerSearchSchema, type ScreenerSearch } from "./subnets.screener";

const API_PATHS = ["/api/v1/chain/subnet-screener"];
const GLOSSARY = { ...DEFINITIONS, ...SCREEN_DEFINITIONS };
const WINDOWS: { value: ScreenWindow; label: string }[] = [
  { value: "1d", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "90d", label: "90d" },
];
const field =
  "mg-focus-ring min-h-11 min-w-0 w-full rounded border border-rule-strong bg-transparent px-2 text-13";
const button =
  "mg-focus-ring min-h-11 rounded border border-rule-strong px-3 text-13 hover:bg-layer";
const label = "grid min-w-0 gap-1 text-11 text-ink-muted";

const COLUMNS: DataTableColumn<ScreenedSubnet>[] = [
  {
    key: "netuid",
    label: "Subnet",
    kind: "link",
    lead: true,
    sortable: true,
    value: (row) => row.netuid,
    format: (_, row) => (row.name ? `${row.name} · SN${row.netuid}` : `SN${row.netuid}`),
    href: (row) => `/subnets/${row.netuid}`,
  },
  ...SCREEN_COLUMNS.map((entry): DataTableColumn<ScreenedSubnet> => ({
    key: entry.key,
    label: entry.label,
    kind: "number",
    sortable: true,
    demote: !entry.shown,
    definition: screenTerm(entry),
    value: (row) => row[entry.key],
    format: (value) => formatMetric(entry.unit, typeof value === "number" ? value : null),
  })),
];

/** Registers the page's source from inside `AppShell`, which owns the provider. */
function ApiSources() {
  useRegisterApiSource(API_PATHS);
  return null;
}

type Update = (next: Partial<ScreenerSearch>) => void;

function AddFilter({ conditions, update }: { conditions: string[]; update: Update }) {
  const [metric, setMetric] = useState<string>("delegation_tao_return");
  const [invalid, setInvalid] = useState(false);
  const percent = isPercent(COLUMN_BY_KEY.get(metric)!.unit);
  const full = conditions.length >= SCREEN_FILTER_MAX;
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const condition = buildCondition({
      metric,
      op: values.get("op") === "lte" ? "lte" : "gte",
      value: String(values.get("value")),
    });
    setInvalid(!condition);
    if (!condition) return;
    // One bound a side for each metric: a new one replaces the old.
    const side = condition.slice(0, condition.lastIndexOf(":") + 1);
    update({
      filter: [...conditions.filter((one) => !one.startsWith(side)), condition].join(","),
    });
    form.reset();
  };
  return (
    <form
      aria-label="Add a filter"
      className="grid grid-cols-2 items-end gap-3 scheme-light dark:scheme-dark md:grid-cols-4"
      onSubmit={add}
    >
      <label className={label}>
        Metric
        <select
          name="metric"
          className={field}
          value={metric}
          onChange={(event) => setMetric(event.target.value)}
        >
          {SCREEN_COLUMNS.map((entry) => (
            <option key={entry.key} value={entry.key}>
              {entry.label}
            </option>
          ))}
        </select>
      </label>
      <label className={label}>
        Condition
        <select name="op" className={field}>
          <option value="gte">At least</option>
          <option value="lte">At most</option>
        </select>
      </label>
      <label className={label}>
        {percent ? "Value, %" : "Value"}
        <input
          name="value"
          inputMode="decimal"
          autoComplete="off"
          maxLength={24}
          className={field}
          aria-invalid={invalid}
          onChange={() => setInvalid(false)}
        />
      </label>
      <button type="submit" className={button} disabled={full}>
        Add filter
      </button>
      {invalid ? (
        <p role="alert" className="col-span-full text-11">
          Enter a number, such as 5 or -12.5.
        </p>
      ) : null}
    </form>
  );
}

function ActiveFilters({
  conditions,
  applied,
  update,
}: {
  conditions: string[];
  applied: SubnetScreen["filters"];
  update: Update;
}) {
  if (!conditions.length) return null;
  return (
    <ul aria-label="Active filters" className="flex min-w-0 flex-wrap gap-2">
      {conditions.map((condition) => {
        const unmeasured =
          applied.find((one) => condition.startsWith(`${one.metric}:${one.op}:`))?.unmeasured ?? 0;
        return (
          <li key={condition} className="min-w-0">
            <button
              type="button"
              className={`${button} text-left`}
              aria-label={`Remove filter ${describeCondition(condition)}`}
              onClick={() =>
                update({ filter: conditions.filter((one) => one !== condition).join(",") })
              }
            >
              {describeCondition(condition)}
              {unmeasured > 0 ? (
                <span className="text-ink-muted">
                  {" "}
                  · {formatNumber(unmeasured)} without a reading
                </span>
              ) : null}
              <span aria-hidden> ×</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Named screens in this browser. Each is only the link it came from. */
function SavedScreens({ search }: { search: ScreenerSearch }) {
  const navigate = Route.useNavigate();
  const hydrated = useHydrated();
  const [screens, setScreens] = useState<SavedScreen[] | null>(null);
  const [failed, setFailed] = useState(false);
  const saved = screens ?? (hydrated ? readScreens() : []);
  const write = (next: SavedScreen[]) => {
    const kept = writeScreens(next);
    setFailed(!kept);
    if (kept) setScreens(kept);
  };
  return (
    <div className="grid min-w-0 gap-3">
      <form
        aria-label="Save this screen"
        className="flex min-w-0 flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const name = String(new FormData(form).get("name")).trim();
          if (!name) return;
          write([
            { name, search: JSON.stringify(search) },
            ...saved.filter((one) => one.name !== name),
          ]);
          form.reset();
        }}
      >
        <label className={`${label} flex-1`}>
          Save these filters as
          <input name="name" autoComplete="off" maxLength={60} className={field} />
        </label>
        <button type="submit" className={button}>
          Save
        </button>
      </form>
      {failed ? (
        <p role="alert" className="text-11">
          This browser did not keep the screen. Copy the link instead.
        </p>
      ) : null}
      {saved.length ? (
        <ul aria-label="Saved screens" className="flex min-w-0 flex-wrap gap-2">
          {saved.map((one) => (
            <li key={one.name} className="flex min-w-0">
              <button
                type="button"
                className={`${button} min-w-0 break-words text-left`}
                onClick={() => {
                  let stored: unknown = null;
                  try {
                    stored = JSON.parse(one.search);
                  } catch {
                    // An unreadable screen opens the default one.
                  }
                  void navigate({ search: screenerSearchSchema.parse(stored) });
                }}
              >
                {one.name}
              </button>
              <button
                type="button"
                className={button}
                aria-label={`Delete ${one.name}`}
                onClick={() => write(saved.filter((other) => other !== one))}
              >
                <span aria-hidden>×</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** One subnet across every period, and why any of its cells are blank. */
function RowDetail({ row, days }: { row: ScreenedSubnet; days: number }) {
  const missing = missingReasons(row);
  return (
    <div className="grid min-w-0 gap-3 whitespace-normal text-11">
      <dl className="grid min-w-0 grid-cols-2 gap-3 md:grid-cols-4">
        {row.comparison.map((period) => (
          <div key={period.window} className="min-w-0">
            <dt className="text-ink-muted">{period.window}</dt>
            <dd className="tabular-nums">
              Price {formatSignedPct(period.price_return_tao, 1)}
              <br />
              Delegation {formatSignedPct(period.delegation_tao_return, 1)} in TAO,{" "}
              {formatSignedPct(period.delegation_alpha_return, 2)} in alpha
            </dd>
          </div>
        ))}
      </dl>
      <p className="break-words">
        Registered at block {formatNumber(row.registered_at_block)}.{" "}
        {row.sampled_from_block === null
          ? "No reading starts this period."
          : `Market figures start at block ${formatNumber(row.sampled_from_block)}, ${formatAbsoluteTime(row.sampled_from)}.`}
        {row.delegation_from_block === null
          ? null
          : ` Delegation runs from epoch block ${formatNumber(row.delegation_from_block)} to ${formatNumber(row.delegation_to_block)}.${earlyStart(row.delegation_start_early_hours, days)}`}
        {row.last_push_at ? ` Last push ${formatAbsoluteTime(row.last_push_at)}.` : null}
        {row.endpoints_checked_at
          ? ` Endpoints checked ${formatAbsoluteTime(row.endpoints_checked_at)}.`
          : null}
      </p>
      {missing.length ? (
        <ul className="grid gap-1 text-ink-muted">
          {missing.map(({ reason, labels }) => (
            <li key={reason}>
              {labels.join(", ")}: {reason}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function Coverage({ data }: { data: SubnetScreen }) {
  return (
    <p role="status" className="text-11 text-ink-muted">
      {formatNumber(data.total)} of {formatNumber(data.network_count)} active subnets, read at block{" "}
      {formatNumber(data.observed_block)}, {formatAbsoluteTime(data.captured_at)}.{" "}
      {data.flow_from && data.flow_until
        ? `Flows cover ${formatAbsoluteTime(data.flow_from)} to ${formatAbsoluteTime(data.flow_until)}.`
        : "Recorded flows do not cover this period."}
    </p>
  );
}

export function ScreenerPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const conditions = parseScreenFilter(search.filter);
  const sort = search.sort === "netuid" || COLUMN_BY_KEY.has(search.sort) ? search.sort : "";
  const screen = {
    ...search,
    sort,
    filter: conditions.join(","),
    subnets: parseNetuidList(search.subnets),
  };
  const query = useQuery({ ...subnetScreenQuery(screen), placeholderData: keepPreviousData });
  const data = query.data;
  const update: Update = (next) =>
    void navigate({ search: (prev) => ({ ...prev, ...next }), replace: true, resetScroll: false });
  const setExit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const parsed = screenerSearchSchema.parse({
      exit: Number(values.get("exit")),
      subnets: parseNetuidList(String(values.get("subnets"))),
    });
    update({ exit: parsed.exit, subnets: parsed.subnets });
  };
  const csv = () => {
    const url = new URL(`${API_BASE}${API_PATHS[0]}`);
    for (const [key, value] of Object.entries(subnetScreenParams(screen)))
      url.searchParams.set(key, String(value));
    downloadCsvFromUrl(url.toString());
  };

  return (
    <AppShell>
      <ApiSources />
      <EntityHero
        className="mg-hero--compare"
        crumbs={[{ label: "Subnets", href: "/subnets" }, { label: "Screener" }]}
        name="Subnet screener"
        sentence={
          <FactSentence>
            Every active subnet, filtered by what was measured. A blank says why, and nothing is
            scored.
          </FactSentence>
        }
        secondary={<CopyLinkButton label="Copy link to this screen" size="sm" />}
      />
      <AnalyticsSection
        id="screen"
        name="Screen"
        question="Set a period, add filters and open a subnet for its figures over every period."
        controls={
          <RangeControl
            label="Period"
            options={WINDOWS}
            value={search.window}
            onChange={(window) => update({ window })}
          />
        }
        footnote="/api/v1/chain/subnet-screener · chain state, recorded trades, registry and probes"
      >
        <div className="grid min-w-0 gap-4">
          <AddFilter conditions={conditions} update={update} />
          <ActiveFilters conditions={conditions} applied={data?.filters ?? []} update={update} />
          <form
            key={`${search.exit}-${screen.subnets}`}
            aria-label="Exit size and subnets"
            className="grid grid-cols-2 items-end gap-3 md:grid-cols-4"
            onSubmit={setExit}
          >
            <label className={label}>
              Exit size, TAO
              <input
                name="exit"
                inputMode="decimal"
                autoComplete="off"
                defaultValue={search.exit}
                className={field}
              />
            </label>
            <label className={label}>
              Only these netuids
              <input
                name="subnets"
                autoComplete="off"
                placeholder="1, 7, 64"
                defaultValue={screen.subnets}
                className={field}
              />
            </label>
            <button type="submit" className={button}>
              Apply
            </button>
            <button type="button" className={button} onClick={csv}>
              Download CSV
            </button>
          </form>
          <SavedScreens search={screen} />
          {query.isError ? (
            <ErrorState
              error={query.error}
              onRetry={() => void query.refetch()}
              context="the subnet screen"
            />
          ) : (
            <>
              {data ? <Coverage data={data} /> : null}
              <DefinitionsProvider definitions={GLOSSARY}>
                <DataTable
                  rows={data?.subnets ?? []}
                  columns={COLUMNS}
                  rowKey={(row) => String(row.netuid)}
                  caption="Screened subnets"
                  loading={query.isPending}
                  empty="No active subnet has a reading that passes every filter."
                  sort={sort ? { key: sort, dir: search.order } : null}
                  onSort={(next) => update({ sort: next?.key ?? "", order: next?.dir ?? "desc" })}
                  paginate={false}
                  expand={(row) => <RowDetail row={row} days={data!.window_days} />}
                  link={RouterLink}
                  source="subnet-screener"
                  storageKey="subnet-screener-columns"
                />
              </DefinitionsProvider>
              <p className="text-11 text-ink-muted">
                Delegation returns are at spot prices after validator take. The exit figures
                estimate a sale worth {formatTao(search.exit)} at the newest reading. A subnet
                without a reading matches no filter on it and sorts last.
              </p>
            </>
          )}
        </div>
      </AnalyticsSection>
    </AppShell>
  );
}
