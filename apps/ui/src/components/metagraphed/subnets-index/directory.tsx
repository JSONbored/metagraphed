import { useMemo, type ReactNode } from "react";
import {
  AnalyticsSection,
  BrandIcon,
  DataTable,
  DefinitionsProvider,
  sortRows,
  type DataTableColumn,
  type SortState,
} from "@jsonbored/ui-kit";
import { SubnetDirectoryControls } from "./directory-controls";
import { RouterLink } from "@/components/metagraphed/router-link";
import { SubnetCompareBar } from "@/components/metagraphed/compare-bar";
import { CompareToggle } from "@/components/metagraphed/compare-toggle";
import { ShareBar } from "@/components/metagraphed/share-bar";
import { DEFINITIONS } from "@/lib/metagraphed/definitions";
import { formatDecimal, formatNumber, formatSignedPct, formatTao } from "@/lib/metagraphed/format";
import { fmtAlpha, type DirectoryRow } from "./subnets-index-logic";

const signedPct = (value: unknown) => formatSignedPct(typeof value === "number" ? value : null, 1);

const DIRECTORY_DEFINITIONS = {
  ...DEFINITIONS,
  "Estimated emission share":
    "The subnet's moving price as a share of the sum of reported moving prices.",
  "Runtime alpha price": "The chain runtime's pool quote in TAO per alpha.",
  "Hourly alpha price change":
    "The latest pool quote compared with the last eligible sample at least an hour earlier.",
  "24-hour alpha price change":
    "The latest daily pool quote compared with the last available quote at least 24 hours earlier.",
  "7-day alpha price change":
    "The latest daily pool quote compared with the last available quote at least seven days earlier.",
  "Estimated alpha market cap":
    "The alpha price in TAO multiplied by reported total stake as a circulating supply proxy.",
  "Subnet volume": "The chain's SubnetVolume counter for this subnet, in TAO.",
};

export interface DirectoryFilters {
  domain: string;
  health: string;
  api: boolean;
  q: string;
}

/** The URL's sort when a sortable column carries its key, else unsorted, so a
 * stale or hand-edited link cannot leave the table claiming an order it does
 * not have (#12026). */
export function sortableSort(
  columns: readonly { key: string; sortable?: boolean }[],
  sort: SortState | null,
): SortState | null {
  return sort && columns.some((column) => column.sortable && column.key === sort.key) ? sort : null;
}

export function directoryParticipantCount({
  validator_count,
  miner_count,
}: Pick<DirectoryRow, "validator_count" | "miner_count">): number | null {
  return validator_count != null && miner_count != null ? validator_count + miner_count : null;
}

/**
 * Every subnet, sortable, with filter controls available during secondary read failures.
 *
 * `paginate={false}`: this table is the only internal link most subnet pages
 * have, and a crawler does not run our JavaScript, so every row must be in
 * the bytes the server sends (#11204, pinned by crawlable-subnet-index).
 * The page owns scrolling so the directory uses the full viewport.
 *
 * The price change is the economics snapshot's own 7-day field, not a
 * per-row history fetch. The previous table issued one query PER VISIBLE ROW
 * to compute a sparkline and a percentage -- up to 129 requests to decorate a
 * column -- and the API publishes the number directly.
 */
export function DirectorySection({
  rows,
  total,
  domains,
  filters,
  onFilter,
  unknownApiCount = 0,
  filterState = "ready",
  status,
  sort = null,
  onSort,
}: {
  rows: readonly DirectoryRow[];
  total: number;
  domains: readonly string[];
  filters: DirectoryFilters;
  onFilter: (next: Partial<DirectoryFilters>) => void;
  unknownApiCount?: number;
  filterState?: "ready" | "pending" | "unavailable";
  status?: ReactNode;
  /** Unknown or missing sort keys use the directory default. */
  sort?: SortState | null;
  onSort?: (next: SortState | null) => void;
}) {
  const largestEmission = useMemo(
    () => Math.max(0, ...rows.map((row) => row.emission_share ?? 0)),
    [rows],
  );
  const columns = useMemo<DataTableColumn<DirectoryRow>[]>(
    () => [
      {
        key: "netuid",
        label: "UID",
        kind: "number",
        value: (row) => row.netuid,
        sortable: true,
        width: 72,
      },
      {
        key: "name",
        label: "Name",
        width: "23%",
        kind: "text",
        lead: true,
        sortable: true,
        value: (row) => row.name ?? `Subnet ${row.netuid}`,
        render: (row) => (
          <span className="mg-dt-entity">
            <BrandIcon
              size={20}
              // The directory can render every subnet at once. Only use the
              // registry's curated icon here; probing website favicons and
              // repository avatars for every iconless row creates a fan-out
              // of doomed proxy requests before reaching the same monogram.
              // Detail pages keep the richer candidate ladder, where it costs
              // at most one entity-sized fallback chain.
              iconUrl={row.icon_url}
              netuid={row.netuid}
              name={row.name}
              fallback={row.netuid}
              decorative
            />
            <span className="truncate" title={row.name ?? undefined}>
              {row.name ?? `Subnet ${row.netuid}`}
            </span>
          </span>
        ),
      },
      {
        key: "domain",
        label: "Domain",
        kind: "text",
        demote: true,
        value: (row) => row.domain ?? "—",
      },
      {
        key: "emission",
        label: "Est. emission",
        kind: "number",
        sortable: true,
        value: (row) => (row.emission_share == null ? null : row.emission_share * 100),
        format: (value) => (typeof value === "number" ? `${formatDecimal(value, 3)}%` : "—"),
        // The exact share, with a bar against the largest share listed (#12013).
        render: (row) => (
          <ShareBar
            value={row.emission_share}
            largest={largestEmission}
            label={
              row.emission_share == null ? "—" : `${formatDecimal(row.emission_share * 100, 3)}%`
            }
          />
        ),
        definition: "Estimated emission share",
      },
      {
        key: "price",
        label: "Price",
        kind: "number",
        sortable: true,
        definition: "Runtime alpha price",
        value: (row) => row.alpha_price_tao ?? null,
        format: (value) => (typeof value === "number" ? `${formatDecimal(value, 4)}τ` : "—"),
      },
      {
        key: "priceChange1h",
        label: "Δ 1h",
        kind: "delta",
        demote: true,
        sortable: true,
        definition: "Hourly alpha price change",
        value: (row) => row.alpha_price_change_1h ?? null,
        format: signedPct,
      },
      {
        key: "priceChange1d",
        label: "Δ 24h",
        kind: "delta",
        sortable: true,
        definition: "24-hour alpha price change",
        value: (row) => row.alpha_price_change_1d ?? null,
        format: signedPct,
      },
      {
        key: "priceChange",
        label: "Δ 7d",
        kind: "delta",
        sortable: true,
        definition: "7-day alpha price change",
        value: (row) => row.alpha_price_change_7d ?? null,
        format: signedPct,
      },
      {
        key: "marketCap",
        label: "Market cap",
        kind: "number",
        sortable: true,
        definition: "Estimated alpha market cap",
        value: (row) => row.alpha_market_cap_tao ?? null,
        format: (value) => (typeof value === "number" ? formatTao(value) : "—"),
      },
      {
        key: "neurons",
        label: "Validators / miners",
        kind: "number",
        demote: true,
        sortable: true,
        definition: "Miners / Validators",
        value: directoryParticipantCount,
        format: (_, row) =>
          row.validator_count == null && row.miner_count == null
            ? "—"
            : `${formatNumber(row.validator_count ?? null)} / ${formatNumber(row.miner_count ?? null)}`,
      },
      { key: "health", label: "Health", kind: "status", value: (row) => row.health ?? "unknown" },
      {
        key: "volume",
        label: "Volume",
        kind: "number",
        demote: true,
        sortable: true,
        definition: "Subnet volume",
        value: (row) => row.subnet_volume_tao ?? null,
        format: (value) => (typeof value === "number" ? `${fmtAlpha(value)}τ` : "—"),
      },
      {
        key: "surfaces",
        label: "Surfaces",
        kind: "number",
        demote: true,
        sortable: true,
        value: (row) => row.surfaces_count ?? null,
      },
      {
        key: "readiness",
        label: "Readiness",
        kind: "number",
        demote: true,
        sortable: true,
        value: (row) => row.integration_readiness ?? null,
        format: (value) => (typeof value === "number" ? `${value}/100` : "—"),
      },
      {
        key: "curation",
        label: "Curation",
        kind: "text",
        demote: true,
        value: (row) => row.curation_level ?? "—",
      },
      {
        key: "api",
        label: "API spec",
        kind: "status",
        demote: true,
        value: (row) => row.api_spec ?? "unknown",
      },
      {
        // #11613 rebuilt this table and dropped the compare selection #11611
        // had put here; #11616 restores it as a cell rather than a table mode.
        key: "compare",
        label: "Compare",
        kind: "text",
        value: () => "",
        render: (row) => <CompareToggle netuid={row.netuid} />,
        definition: "Compare",
      },
    ],
    [largestEmission],
  );
  const activeSort: SortState = sortableSort(columns, sort) ?? { key: "emission", dir: "desc" };
  const sortValue = columns.find((column) => column.key === activeSort?.key)?.value;
  // The URL controls the sort, so DataTable expects the rows already ordered.
  const orderedRows = sortValue ? sortRows(rows, activeSort, sortValue) : rows;

  return (
    <AnalyticsSection
      id="directory"
      name="Directory"
      question="Search and compare every subnet."
      className="mg-directory-section mg-directory-section--table-first"
      visual={
        <>
          <SubnetDirectoryControls filters={filters} domains={domains} onChange={onFilter} />
          {status}
          {unknownApiCount > 0 ? (
            <p className="mb-4 text-13 text-ink-muted">
              API spec coverage is unknown for {formatNumber(unknownApiCount)} indexed
              {unknownApiCount === 1 ? " subnet" : " subnets"}.
            </p>
          ) : null}
          {filterState !== "ready" ? (
            <p role="status" className="border-y border-border py-8 text-13 text-ink-muted">
              {filterState === "pending"
                ? "Loading the data needed for these filters…"
                : "These filters need data that is currently unavailable. Retry the source or reset the filters."}
            </p>
          ) : (
            <DefinitionsProvider definitions={DIRECTORY_DEFINITIONS}>
              <DataTable
                rows={orderedRows}
                columns={columns}
                rowKey={(row) => String(row.netuid)}
                // The table appends the row count itself; the caption says what was
                // filtered OUT, which the count alone cannot.
                caption={
                  rows.length === total
                    ? "Every application subnet, plus root"
                    : `${formatNumber(rows.length)} of ${formatNumber(total)} chain netuids`
                }
                rowHref={(row) => `/subnets/${row.netuid}`}
                link={RouterLink}
                // Every row in the server-rendered bytes -- see the note above.
                paginate={false}
                sort={activeSort}
                onSort={(next) => {
                  // Clearing descending emission would immediately restore it.
                  // Let that header alternate between the two directions.
                  const resetEmission = !next && activeSort.key === "emission";
                  onSort?.(resetEmission ? { ...activeSort, dir: "asc" } : next);
                }}
                source="subnet-row"
                storageKey="subnets-directory-columns"
                mobile="cards"
                compactMobileLabels
                className="mg-subnet-directory max-lg:[&_td[data-mobile-lead=true]]:before:hidden [&_.mg-dt-status]:self-start [&_.mg-dt-menu-trigger]:min-h-11 [&_.mg-dt-menu-trigger]:min-w-11"
                empty="No subnets match these filters."
              />
            </DefinitionsProvider>
          )}
          <SubnetCompareBar />
        </>
      }
    />
  );
}
