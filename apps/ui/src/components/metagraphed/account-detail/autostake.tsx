import { useQuery } from "@tanstack/react-query";
import { DataTable, type DataTableColumn } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { accountAutostakeQuery } from "@/lib/metagraphed/queries";
import { shortHash } from "@/lib/metagraphed/blocks";
import { formatNumber } from "@/lib/metagraphed/format";
import type { AccountAutostake } from "@/lib/metagraphed/types";

/** One autostake tie: where this account's incentive goes on a subnet, or
 * which accounts send theirs here. */
export interface AutostakeTie {
  key: string;
  netuid: number;
  direction: "Autostakes to" | "Autostaked into by";
  counterpart: string | null;
  count: number;
}

/** Flattens the autostake read into one ranked list of ties, subnet first. */
export function autostakeTies(data: AccountAutostake | undefined): AutostakeTie[] {
  if (!data) return [];
  const out: AutostakeTie[] = [
    ...data.destinations.map((row) => ({
      key: `to-${row.netuid}`,
      netuid: row.netuid,
      direction: "Autostakes to" as const,
      counterpart: row.hotkey,
      count: 1,
    })),
    ...data.incoming.map((row) => ({
      key: `from-${row.netuid}`,
      netuid: row.netuid,
      direction: "Autostaked into by" as const,
      counterpart: row.sources[0] ?? null,
      count: row.source_count,
    })),
  ];
  return out.sort((a, b) => a.netuid - b.netuid || a.key.localeCompare(b.key));
}

const COLUMNS: DataTableColumn<AutostakeTie>[] = [
  {
    key: "netuid",
    label: "Subnet",
    kind: "link",
    sortable: true,
    value: (row) => row.netuid,
    format: (_, row) => `SN${row.netuid}`,
    href: (row) => `/subnets/${row.netuid}`,
  },
  { key: "direction", label: "Autostake", kind: "status", value: (row) => row.direction },
  {
    key: "counterpart",
    label: "Account",
    kind: "link",
    value: (row) => row.counterpart ?? "—",
    format: (_, row) => (row.counterpart ? (shortHash(row.counterpart) ?? row.counterpart) : "—"),
    href: (row) => (row.counterpart ? `/accounts/${row.counterpart}` : undefined),
  },
  {
    key: "count",
    label: "Accounts",
    kind: "number",
    sortable: true,
    value: (row) => row.count,
    format: (value) => formatNumber(typeof value === "number" ? value : null),
  },
];

/**
 * The account's autostake ties (`/accounts/{ss58}/autostake`), shown under
 * the Keys section: the hotkey its mining incentive is staked to on each
 * subnet where it set one, and the accounts that autostake into it. Renders
 * nothing until read, on a failed read, or when the account has no tie.
 */
export function AutostakeTable({ ss58, enabled }: { ss58: string; enabled: boolean }) {
  const query = useQuery({ ...accountAutostakeQuery(ss58), enabled, retry: 0 });
  const rows = query.isError ? [] : autostakeTies(query.data?.data);
  if (rows.length === 0) return null;
  return (
    <DataTable
      rows={rows}
      columns={COLUMNS}
      rowKey={(row) => row.key}
      caption="Autostake ties per subnet, from the chain's autostake maps"
      link={RouterLink}
      source="account-autostake"
      pageSize={10}
      mobile="scroll"
      dense
    />
  );
}
