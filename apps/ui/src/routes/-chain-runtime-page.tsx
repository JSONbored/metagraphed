import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Outlet, useParams } from "@tanstack/react-router";
import {
  AnalyticsPage,
  AnalyticsSection,
  DataTable,
  EntityHero,
  FactSentence,
  FactStrip,
  FilterField,
  FilterInput,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import { AppShell } from "@/components/metagraphed/app-shell";
import { ChainNavigation } from "@/components/metagraphed/family-nav/family-navigation";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { RuntimeTimelineChart } from "@/components/metagraphed/runtime-timeline/timeline-chart";
import { VersionNotes } from "@/components/metagraphed/runtime-timeline/version-notes";
import {
  activeFor,
  comparisonGap,
  countsLabel,
  matchesUpgrade,
  nextUpgradeLabel,
  runtimeHref,
  upgradeDate,
} from "@/components/metagraphed/runtime-timeline/runtime-timeline-logic";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { formatNumber } from "@/lib/metagraphed/format";
import {
  runtimeTimelineQuery,
  runtimeVersionQuery,
  type RuntimeChange,
  type RuntimeUpgrade,
} from "@/lib/metagraphed/queries/runtime";

const SECTIONS = [
  { id: "timeline", name: "Timeline" },
  { id: "version", name: "Version" },
  { id: "changes", name: "Changes" },
  { id: "upgrades", name: "All upgrades" },
] as const;

const API_PATHS = ["/api/v1/runtime", "/api/v1/runtime/{spec_version}"];

function ApiSources() {
  useRegisterApiSource(API_PATHS);
  return null;
}

const UPGRADE_COLUMNS: DataTableColumn<RuntimeUpgrade>[] = [
  {
    key: "spec",
    label: "Spec",
    kind: "number",
    align: "left",
    lead: true,
    value: (row) => row.spec,
  },
  {
    key: "at",
    label: "Went live",
    value: (row) => row.at ?? "",
    format: (_, row) => upgradeDate(row.at),
  },
  {
    key: "headline",
    label: "Headline",
    wrap: true,
    sortable: false,
    value: (row) => row.headline ?? "—",
  },
  {
    key: "changes",
    label: "Changes",
    value: (row) =>
      row.counts ? row.counts.added + row.counts.changed + row.counts.removed : null,
    format: (_, row) =>
      row.comparisonStatus === "first"
        ? "First runtime"
        : (countsLabel(row.counts) ?? "Not yet compared"),
  },
  { key: "active", label: "Ran for", value: (row) => activeFor(row.at, row.endedAt) ?? "—" },
  {
    key: "block",
    label: "Block",
    kind: "link",
    value: (row) => String(row.block),
    href: (row) => `/blocks/${row.block}`,
  },
];

/** A signature or value. Encoded bytes hold no space to break at. */
function Declaration({ text }: { text: string | null }) {
  return text === null ? "—" : <code className="[overflow-wrap:anywhere]">{text}</code>;
}

const CHANGE_COLUMNS: DataTableColumn<RuntimeChange>[] = [
  { key: "change", label: "Change", kind: "status", value: (row) => row.change },
  { key: "kind", label: "Kind", value: (row) => row.kind },
  {
    key: "name",
    label: "Name",
    lead: true,
    value: (row) => (row.kind === "pallet" ? row.pallet : `${row.pallet}.${row.name}`),
  },
  {
    key: "before",
    label: "Before",
    wrap: true,
    sortable: false,
    value: (row) => row.before ?? "—",
    render: (row) => <Declaration text={row.before} />,
  },
  {
    key: "after",
    label: "After",
    wrap: true,
    sortable: false,
    value: (row) => row.after ?? "—",
    render: (row) => <Declaration text={row.after} />,
  },
];

/** One version: when it ran, what changed and every declared difference. */
export function RuntimeVersionPanel({ spec }: { spec: number | null }) {
  const query = useQuery({ ...runtimeVersionQuery(spec ?? 0), enabled: spec !== null, retry: 0 });
  const [search, setSearch] = useState("");
  const version = query.data ?? null;
  const loading = spec === null || query.isPending;
  const needle = search.trim().toLowerCase();
  const changes = (version?.changes ?? []).filter((change) =>
    `${change.kind} ${change.change} ${change.pallet}.${change.name}`
      .toLowerCase()
      .includes(needle),
  );
  const gap = version ? comparisonGap(version) : null;
  const error = query.isError ? (
    <ErrorState
      error={query.error}
      context={`runtime ${spec}`}
      onRetry={() => void query.refetch()}
    />
  ) : null;

  return (
    <>
      <AnalyticsSection
        id="version"
        name={spec === null ? "Version" : `Spec ${spec}`}
        question={
          !version
            ? "When it ran, what changed and who should care."
            : version.current
              ? "The runtime Finney runs now."
              : `Replaced by spec ${version.following}.`
        }
        controls={
          <nav aria-label="Neighbouring versions" className="flex gap-4 text-13">
            {version?.previous != null ? (
              <RouterLink href={runtimeHref(version.previous)}>
                Previous: {version.previous}
              </RouterLink>
            ) : null}
            {version?.following != null ? (
              <RouterLink href={runtimeHref(version.following)}>
                Next: {version.following}
              </RouterLink>
            ) : null}
          </nav>
        }
        visual={
          error ?? (
            <FactStrip
              cells={[
                {
                  label: "Went live",
                  kind: "text",
                  value: version ? upgradeDate(version.at) : "—",
                  loading,
                },
                {
                  label: "At block",
                  kind: "text",
                  value: version ? (
                    <RouterLink href={`/blocks/${version.block}`}>
                      {formatNumber(version.block)}
                    </RouterLink>
                  ) : (
                    "—"
                  ),
                  loading,
                },
                {
                  label: "Ran for",
                  kind: "text",
                  value: !version
                    ? "—"
                    : version.current
                      ? "Still running"
                      : (activeFor(version.at, version.endedAt) ??
                        `${formatNumber(version.activeBlocks)} blocks`),
                  loading,
                },
                {
                  label: "Differences",
                  kind: "text",
                  value: !version
                    ? "—"
                    : version.comparisonStatus === "first"
                      ? "First runtime"
                      : (countsLabel(version.counts) ?? "Not yet compared"),
                  loading,
                },
              ]}
            />
          )
        }
        after={version ? <VersionNotes version={version} /> : null}
      />
      <AnalyticsSection
        id="changes"
        name="Changes"
        question={
          version?.previous != null
            ? `What spec ${spec} declares that spec ${version.previous} did not.`
            : "What the runtime declares differently from the one before it."
        }
        visual={
          !loading && (gap || !version) ? null : (
            <DataTable
              rows={changes}
              columns={CHANGE_COLUMNS}
              rowKey={(row) => `${row.kind}-${row.pallet}-${row.name}`}
              caption={`Declared differences in spec ${spec ?? ""}`}
              source="runtime-changes"
              search={{
                value: search,
                onChange: setSearch,
                placeholder: "Search by pallet, name or kind",
              }}
              pageSize={25}
              mobile="cards"
              dense
              storageKey="runtime-changes-columns"
              loading={loading}
              empty="No difference matches this search."
            />
          )
        }
        empty={gap ?? "The differences could not be read right now."}
        footnote="Compared from the metadata each runtime publishes · chain-direct. A change inside a call that keeps its signature does not show here."
      />
    </>
  );
}

/** The panel for the version running now, where the URL names none. */
export function NewestRuntimePanel() {
  const { data } = useQuery({ ...runtimeTimelineQuery(), retry: 0 });
  return <RuntimeVersionPanel spec={data?.upgrades.at(-1)?.spec ?? null} />;
}

/**
 * The upgrade timeline: the chart and the list stay mounted while the version
 * between them changes with the URL, so a reader walking the chart by keyboard
 * keeps their place.
 */
export function RuntimeTimelinePage() {
  const { spec } = useParams({ strict: false });
  const timeline = useQuery({ ...runtimeTimelineQuery(), retry: 0 });
  const [search, setSearch] = useState("");
  const upgrades = useMemo(() => timeline.data?.upgrades ?? [], [timeline.data]);
  const shown = useMemo(
    () => upgrades.filter((upgrade) => matchesUpgrade(upgrade, search)),
    [upgrades, search],
  );
  const matches = useMemo(() => new Set(shown.map((upgrade) => upgrade.spec)), [shown]);
  const newest = upgrades.at(-1) ?? null;
  const selected = spec ? Number(spec) : (newest?.spec ?? null);
  const next = timeline.data?.next;
  const loading = timeline.isPending;
  const compared = upgrades.filter((upgrade) => upgrade.comparisonStatus !== "pending").length;

  return (
    <AppShell contentKey="/chain/runtime">
      <ApiSources />
      <AnalyticsPage
        sections={SECTIONS}
        hero={
          <>
            <EntityHero
              className="mg-hero--operational"
              name="Runtime upgrades"
              sentence={
                <FactSentence>
                  Every runtime Finney has run since genesis, when each one went live and what it
                  changed. Pick a mark to read about that version.
                </FactSentence>
              }
              cells={[
                { label: "Running now", value: newest ? String(newest.spec) : "—", loading },
                {
                  label: "Upgrades",
                  value: newest ? formatNumber(upgrades.length - 1) : "—",
                  loading,
                },
                {
                  label: "Next upgrade",
                  kind: "text",
                  value: next ? nextUpgradeLabel(next) : "—",
                  loading,
                },
                {
                  label: "Latest release",
                  kind: "text",
                  value: next?.release?.url ? (
                    <a href={next.release.url} rel="noreferrer">
                      {next.release.tag}
                    </a>
                  ) : (
                    (next?.release?.tag ?? "—")
                  ),
                  loading,
                },
              ]}
            />
            <ChainNavigation inline />
          </>
        }
      >
        <AnalyticsSection
          id="timeline"
          name="Timeline"
          question="Each mark is one upgrade, stacked in the ten days it went live."
          controls={
            <FilterField label="Search upgrades by spec version, pallet or words in the notes">
              <FilterInput
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Spec, pallet or word"
              />
            </FilterField>
          }
          visual={
            timeline.isError ? (
              <ErrorState
                error={timeline.error}
                context="the runtime timeline"
                onRetry={() => void timeline.refetch()}
              />
            ) : upgrades.length > 0 ? (
              <RuntimeTimelineChart upgrades={upgrades} matches={matches} selected={selected} />
            ) : null
          }
          empty={loading ? "Loading the timeline." : "The timeline could not be read right now."}
          footnote={
            upgrades.length > 0
              ? `${formatNumber(shown.length)} of ${formatNumber(upgrades.length)} versions shown · ${formatNumber(compared)} compared so far${
                  timeline.data?.complete ? " · complete from genesis" : ""
                } · dates in UTC · chain-direct`
              : null
          }
        />
        <p className="sr-only" role="status">
          {spec ? `Showing spec ${spec}` : ""}
        </p>
        <Outlet />
        <AnalyticsSection
          id="upgrades"
          name="All upgrades"
          question="The same versions as a list, newest first."
          visual={
            <DataTable
              rows={[...shown].reverse()}
              columns={UPGRADE_COLUMNS}
              rowKey={(row) => String(row.spec)}
              rowHref={(row) => runtimeHref(row.spec)}
              link={RouterLink}
              caption="Runtime upgrades"
              source="runtime-upgrades"
              pageSize={25}
              mobile="cards"
              dense
              storageKey="runtime-upgrades-columns"
              loading={loading}
              empty="No upgrade matches this search."
            />
          }
        />
      </AnalyticsPage>
    </AppShell>
  );
}
