import { useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  DataTable,
  FilterField,
  FilterSelect,
  LoadMore,
  type DataTableColumn,
} from "@jsonbored/ui-kit";
import {
  accountEventsInfiniteQuery,
  accountExtrinsicsInfiniteQuery,
} from "@/lib/metagraphed/queries";
import { AddressDisplay } from "@/components/metagraphed/address-display";
import { eventExtrinsicHref } from "@/components/metagraphed/chain-detail/chain-detail-logic";
import { RouterLink } from "@/components/metagraphed/router-link";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { ErrorState } from "@/components/metagraphed/states";
import { formatNumber } from "@/lib/metagraphed/format";
import type { AccountEvent, Extrinsic } from "@/lib/metagraphed/types";
import { EVENT_SCAN_CAP, accountEventPeer, eventKindOptions, fmtTao } from "./account-detail-logic";

const PAGE = 100;

const accountEventExtrinsicHref = ({ block_number, extrinsic_index }: AccountEvent) =>
  eventExtrinsicHref({ block_number, extrinsic_index: extrinsic_index ?? null });

const signedCallColumns: DataTableColumn<Extrinsic>[] = [
  { key: "observed_at", label: "When", kind: "time", value: (row) => row.observed_at ?? null },
  {
    key: "call",
    label: "Call",
    kind: "link",
    value: (row) => [row.call_module, row.call_function].filter(Boolean).join(".") || "—",
    href: (row) => eventExtrinsicHref(row) ?? undefined,
  },
  {
    key: "success",
    label: "Result",
    kind: "status",
    value: (row) => (row.success == null ? "—" : row.success ? "Succeeded" : "Failed"),
  },
  {
    key: "extrinsic_index",
    label: "Extrinsic",
    kind: "link",
    value: (row) => (eventExtrinsicHref(row) ? `${row.block_number}-${row.extrinsic_index}` : "—"),
    href: (row) => eventExtrinsicHref(row) ?? undefined,
  },
];

/** Account events and calls directly signed by the address use independent feeds. */
export function ActivitySection({
  ss58,
  nameOf,
  kinds,
  eventCount,
  summaryPending,
  scanCapped,
}: {
  ss58: string;
  nameOf: (netuid: number) => string;
  kinds: readonly { kind: string; count: number }[];
  eventCount: number | null;
  summaryPending: boolean;
  scanCapped: boolean;
}) {
  const [kind, setKind] = useState("");
  const [showCalls, setShowCalls] = useState(false);
  const { ref, nearViewport } = useNearViewport("320px 0px");

  const query = useInfiniteQuery({
    ...accountEventsInfiniteQuery(ss58, { limit: PAGE, ...(kind ? { kind } : {}) }),
    enabled: nearViewport && !showCalls,
    retry: 0,
  });
  const calls = useInfiniteQuery({
    ...accountExtrinsicsInfiniteQuery(ss58, PAGE),
    enabled: nearViewport && showCalls,
    retry: 0,
  });

  const events = useMemo(
    () => (query.data?.pages ?? []).flatMap((page) => page.data),
    [query.data],
  );
  const initialError = query.isError && events.length === 0;
  const signedCalls = useMemo(
    () => (calls.data?.pages ?? []).flatMap((page) => page.data),
    [calls.data],
  );
  const callsError = calls.isError && signedCalls.length === 0;
  const callsCursorInvalid = calls.data?.pages.at(-1)?.cursorInvalid;

  const columns: DataTableColumn<AccountEvent>[] = [
    { key: "observed_at", label: "When", kind: "time", value: (row) => row.observed_at ?? null },
    {
      key: "event_kind",
      label: "Kind",
      kind: "status",
      value: (row) => accountEventPeer(row, ss58).kind,
    },
    {
      key: "netuid",
      label: "Subnet",
      kind: "link",
      value: (row) => (typeof row.netuid === "number" ? nameOf(row.netuid) : "—"),
      href: (row) => (typeof row.netuid === "number" ? `/subnets/${row.netuid}` : undefined),
    },
    {
      key: "amount_tao",
      label: "Amount",
      kind: "number",
      value: (row) => row.amount_tao ?? null,
      format: (value) => (typeof value === "number" ? fmtTao(value, 4) : "—"),
    },
    {
      key: "hotkey",
      label: "Related key",
      kind: "identifier",
      value: (row) => accountEventPeer(row, ss58).address ?? "—",
      render: (row) => (
        <AddressDisplay ss58={accountEventPeer(row, ss58).address} compact fallback="—" />
      ),
      demote: true,
    },
    {
      key: "block_number",
      label: "Block",
      kind: "link",
      value: (row) => (row.block_number == null ? "—" : String(row.block_number)),
      href: (row) => (row.block_number == null ? undefined : `/blocks/${row.block_number}`),
    },
    {
      key: "extrinsic_index",
      label: "Extrinsic",
      kind: "link",
      value: (row) => (accountEventExtrinsicHref(row) ? `#${row.extrinsic_index}` : "—"),
      href: (row) => accountEventExtrinsicHref(row) ?? undefined,
    },
  ];

  return (
    <AnalyticsSection
      id="activity"
      name="Activity"
      question="Account events and calls signed by this address."
      visualRef={ref}
      controls={
        <>
          <FilterField label="View">
            <FilterSelect
              value={showCalls ? "calls" : "events"}
              onChange={(event) => setShowCalls(event.target.value === "calls")}
            >
              <option value="events">Account events</option>
              <option value="calls">Signed calls</option>
            </FilterSelect>
          </FilterField>
          {showCalls ? null : (
            <FilterField label="Kind">
              <FilterSelect value={kind} onChange={(event) => setKind(event.target.value)}>
                <option value="">Any kind</option>
                {eventKindOptions(kinds).map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </FilterSelect>
            </FilterField>
          )}
        </>
      }
      visual={
        showCalls ? (
          <>
            <DataTable
              key="signed-calls"
              rows={signedCalls}
              columns={signedCallColumns}
              rowKey={(row) => eventExtrinsicHref(row) ?? row.extrinsic_hash ?? ""}
              caption="Signed calls"
              link={RouterLink}
              source="account-signed-calls"
              paginate={false}
              loading={calls.isPending}
              error={
                callsError ? (
                  <ErrorState
                    error={calls.error}
                    onRetry={() => void calls.refetch()}
                    context="signed calls"
                  />
                ) : undefined
              }
              empty="No signed calls were returned for this address."
              mobile="cards"
              dense
            />
            {calls.hasNextPage || callsCursorInvalid || (calls.error && signedCalls.length > 0) ? (
              <LoadMore
                hasMore={Boolean(calls.hasNextPage)}
                isLoading={calls.isFetchingNextPage}
                onLoadMore={() => void calls.fetchNextPage()}
                shown={signedCalls.length}
                error={calls.error}
                cursorInvalid={callsCursorInvalid}
              />
            ) : null}
          </>
        ) : (
          <>
            <DataTable
              key="account-events"
              rows={events}
              columns={columns}
              rowKey={(row) => `${row.block_number}-${row.event_index}`}
              caption="Account events"
              link={RouterLink}
              source="account-event"
              paginate={false}
              loading={!nearViewport || query.isPending}
              error={
                initialError ? (
                  <ErrorState
                    error={query.error}
                    onRetry={() => void query.refetch()}
                    context="account events"
                  />
                ) : undefined
              }
              empty={kind ? "No events match this filter." : "No account events were returned."}
              mobile="cards"
              dense
              storageKey="account-events-columns"
            />
            {query.hasNextPage || (query.error && events.length > 0) ? (
              <LoadMore
                hasMore={Boolean(query.hasNextPage)}
                isLoading={query.isFetchingNextPage}
                onLoadMore={() => void query.fetchNextPage()}
                shown={events.length}
                total={kind ? undefined : (eventCount ?? undefined)}
                error={query.error as Error | null}
              />
            ) : null}
          </>
        )
      }
      footnote={
        showCalls
          ? "Newest-first calls signed by this address · chain-direct"
          : !nearViewport
            ? "newest-first account event ledger · chain-direct"
            : query.isPending
              ? "Loading account events · chain-direct"
              : initialError
                ? "Account events are temporarily unavailable · chain-direct"
                : scanCapped
                  ? `More than ${formatNumber(EVENT_SCAN_CAP)} events: the summary above describes the scanned prefix, not the whole account. This feed is complete — page through it.`
                  : eventCount === null
                    ? `${formatNumber(events.length)} loaded · account total ${summaryPending ? "loading" : "unavailable"} · chain-direct`
                    : `${formatNumber(eventCount)} events · chain-direct`
      }
    />
  );
}
