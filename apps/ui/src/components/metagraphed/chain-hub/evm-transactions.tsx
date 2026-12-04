import { useQuery } from "@tanstack/react-query";
import { DataTable, type DataTableColumn, type RawRow } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { shortHash } from "@/lib/metagraphed/blocks";
import { formatNumber } from "@/lib/metagraphed/format";
import { evmTransactionsQuery } from "@/lib/metagraphed/queries";
import type { ChainEvent, EvmTransactionDetail, EvmTransactionRow } from "@/lib/metagraphed/types";

const HASH = /^0x[0-9a-f]{64}$/;

/** The transaction hash an Ethereum.Executed event carries, lowercased, or
 * null for any other event or an unreadable hash. */
export function executedTransactionHash(event: ChainEvent | null): string | null {
  if (!event || event.pallet !== "Ethereum" || event.method !== "Executed") return null;
  const args = event.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const hash = (args as Record<string, unknown>).transaction_hash;
  if (typeof hash !== "string") return null;
  const lower = hash.toLowerCase();
  return HASH.test(lower) ? lower : null;
}

/** The transaction's detail as identifier rows for an event's Raw block. */
export function evmTransactionRawRows(detail: EvmTransactionDetail | null): RawRow[] {
  if (!detail) return [];
  const rows: RawRow[] = [
    { label: "evm.status", value: detail.status ?? "unknown" },
    { label: "evm.from", value: detail.from ?? "—" },
    { label: "evm.to", value: detail.to ?? "—" },
  ];
  if (detail.contract_address)
    rows.push({ label: "evm.contract_address", value: detail.contract_address });
  rows.push(
    { label: "evm.value (wei)", value: detail.value ?? "—" },
    { label: "evm.nonce", value: detail.nonce ?? "—" },
    {
      label: "evm.gas_used",
      value: detail.gas_used === null ? "not yet posted" : formatNumber(detail.gas_used),
    },
    { label: "evm.logs", value: formatNumber(detail.log_count) },
  );
  return rows;
}

const COLUMNS: DataTableColumn<EvmTransactionRow>[] = [
  {
    key: "observed_at",
    label: "When",
    kind: "time",
    value: (row) => (row.observed_at === null ? null : new Date(row.observed_at).toISOString()),
  },
  {
    key: "hash",
    label: "Transaction",
    kind: "link",
    value: (row) => row.hash,
    format: (_, row) => shortHash(row.hash) ?? row.hash,
    href: (row) => `/events/${row.block_number}/${row.event_index}`,
  },
  {
    key: "from",
    label: "From",
    kind: "text",
    value: (row) => (row.from ? (shortHash(row.from) ?? row.from) : "—"),
  },
  {
    key: "to",
    label: "To",
    kind: "text",
    value: (row) => (row.to ? (shortHash(row.to) ?? row.to) : "—"),
  },
  { key: "status", label: "Status", kind: "status", value: (row) => row.status ?? "unknown" },
];

/**
 * The newest EVM transactions, under the chain's Throughput section: each one
 * links to its Ethereum.Executed event, where its receipt detail reads. Renders
 * nothing until near the viewport, on a failed read, or with none indexed.
 */
export function EvmTransactionsTable({ enabled }: { enabled: boolean }) {
  const query = useQuery({ ...evmTransactionsQuery(10), enabled, retry: 0 });
  const rows = query.isError ? [] : (query.data?.data ?? []);
  if (rows.length === 0) return null;
  return (
    <DataTable
      rows={rows}
      columns={COLUMNS}
      rowKey={(row) => row.hash}
      caption="Newest EVM transactions, from their Ethereum.Executed events"
      link={RouterLink}
      source="evm-transactions"
      pageSize={10}
      mobile="scroll"
      dense
    />
  );
}
