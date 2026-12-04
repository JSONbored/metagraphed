import { useQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  DataTable,
  FactStrip,
  type DataTableColumn,
  type FactCells,
} from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { ErrorState } from "@/components/metagraphed/states";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { accountAutostakeQuery } from "@/lib/metagraphed/queries";
import { shortHash } from "@/lib/metagraphed/blocks";
import type { AccountAutostake, AccountEvent } from "@/lib/metagraphed/types";
import { fmtTao } from "./account-detail-logic";

type Destination = AccountAutostake["destinations"][number];
type Incoming = AccountAutostake["incoming"][number];

const DESTINATION_COLUMNS: DataTableColumn<Destination>[] = [
  {
    key: "netuid",
    label: "Subnet",
    kind: "link",
    sortable: true,
    value: (row) => row.netuid,
    format: (_, row) => `SN${row.netuid}`,
    href: (row) => `/subnets/${row.netuid}`,
  },
  {
    key: "hotkey",
    label: "Staked to",
    kind: "link",
    value: (row) => row.hotkey,
    format: (_, row) => shortHash(row.hotkey) ?? row.hotkey,
    href: (row) => `/accounts/${row.hotkey}`,
  },
];

const INCOMING_COLUMNS: DataTableColumn<Incoming>[] = [
  {
    key: "netuid",
    label: "Subnet",
    kind: "link",
    sortable: true,
    value: (row) => row.netuid,
    format: (_, row) => `SN${row.netuid}`,
    href: (row) => `/subnets/${row.netuid}`,
  },
  {
    key: "source_count",
    label: "Accounts autostaking here",
    kind: "number",
    sortable: true,
    value: (row) => row.source_count,
  },
  {
    key: "first",
    label: "First listed",
    kind: "link",
    value: (row) => row.sources[0] ?? "—",
    format: (_, row) => (row.sources[0] ? (shortHash(row.sources[0]) ?? row.sources[0]) : "—"),
    href: (row) => (row.sources[0] ? `/accounts/${row.sources[0]}` : undefined),
  },
];

const EVENT_COLUMNS: DataTableColumn<AccountEvent>[] = [
  { key: "observed_at", label: "When", kind: "time", value: (row) => row.observed_at ?? null },
  {
    key: "netuid",
    label: "Subnet",
    kind: "link",
    value: (row) => (row.netuid == null ? "—" : `SN${row.netuid}`),
    href: (row) => (row.netuid == null ? undefined : `/subnets/${row.netuid}`),
  },
  {
    key: "amount_tao",
    label: "Amount",
    kind: "number",
    value: (row) => row.amount_tao ?? null,
    format: (value) => (typeof value === "number" ? fmtTao(value, 4) : "—"),
  },
  {
    key: "block_number",
    label: "Event",
    kind: "link",
    value: (row) =>
      row.block_number == null
        ? "—"
        : row.event_index == null
          ? String(row.block_number)
          : `${row.block_number} · ${row.event_index}`,
    href: (row) =>
      row.block_number == null
        ? undefined
        : row.event_index == null
          ? `/blocks/${row.block_number}`
          : `/events/${row.block_number}/${row.event_index}`,
  },
];

const countLabel = (value: number | null) => (value === null ? "—" : value.toLocaleString());

/**
 * Where this account's mining incentive is staked as it is paid, on each
 * subnet where it set an autostake destination, which accounts autostake into
 * it, and its newest AutoStakeAdded payouts. Counts stay "—" until the
 * producer has read the autostake maps, so a 0 is a measured zero.
 */
export function AutostakeSection({ ss58 }: { ss58: string }) {
  const { ref, nearViewport } = useNearViewport("320px 0px");
  const query = useQuery({ ...accountAutostakeQuery(ss58), enabled: nearViewport, retry: 0 });
  const loading = nearViewport && query.isPending;
  const data = loading || query.isError ? undefined : query.data?.data;
  const destinations = data?.destinations ?? [];
  const incoming = data?.incoming ?? [];
  const events = data?.history?.events ?? [];
  const unread = data !== undefined && data.destination_count === null;

  const cells: FactCells = [
    {
      label: "Subnets with a destination",
      value: countLabel(data?.destination_count ?? null),
      loading,
    },
    { label: "Subnets autostaking in", value: countLabel(data?.incoming_count ?? null), loading },
    {
      label: "Read at block",
      value: data?.observed_block == null ? "—" : `#${data.observed_block.toLocaleString()}`,
      loading,
    },
  ];
  const hasRows = destinations.length > 0 || incoming.length > 0 || events.length > 0;

  return (
    <AnalyticsSection
      id="autostake"
      name="Autostake"
      question="Where this account's mining incentive is staked as it is paid, and which accounts autostake into it."
      visualRef={ref}
      visual={
        nearViewport && query.isError ? (
          <ErrorState
            error={query.error}
            onRetry={() => void query.refetch()}
            context="autostake"
          />
        ) : destinations.length > 0 ? (
          <DataTable
            rows={destinations}
            columns={DESTINATION_COLUMNS}
            rowKey={(row) => String(row.netuid)}
            caption="Autostake destination per subnet"
            link={RouterLink}
            source="account-autostake"
            pageSize={10}
            mobile="scroll"
            dense
          />
        ) : null
      }
      after={
        incoming.length > 0 || events.length > 0 ? (
          <>
            {incoming.length > 0 ? (
              <DataTable
                rows={incoming}
                columns={INCOMING_COLUMNS}
                rowKey={(row) => String(row.netuid)}
                caption="Accounts autostaking into this one, per subnet"
                link={RouterLink}
                source="account-autostake"
                pageSize={10}
                mobile="scroll"
                dense
              />
            ) : null}
            {events.length > 0 ? (
              <DataTable
                rows={events}
                columns={EVENT_COLUMNS}
                rowKey={(row) => `${row.block_number}-${row.event_index}`}
                caption="Newest AutoStakeAdded payouts, from indexed events"
                link={RouterLink}
                source="account-autostake"
                pageSize={10}
                mobile="scroll"
                dense
              />
            ) : null}
          </>
        ) : null
      }
      legend={hasRows || loading ? <FactStrip cells={cells} /> : null}
      empty={
        !nearViewport || loading || query.isError || hasRows
          ? false
          : unread
            ? "The autostake maps have not been read yet; retry shortly."
            : "This account sets no autostake destination and none autostakes into it."
      }
      footnote={
        !nearViewport
          ? "autostake · chain state"
          : loading
            ? "Loading autostake"
            : query.isError
              ? "Autostake unavailable"
              : data?.history?.covered_since
                ? `Payouts since ${data.history.covered_since}`
                : "Autostake maps and indexed payouts"
      }
    />
  );
}
