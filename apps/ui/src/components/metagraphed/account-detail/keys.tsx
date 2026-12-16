import { useQuery } from "@tanstack/react-query";
import {
  AnalyticsSection,
  DataTable,
  RankGrid,
  type DataTableColumn,
  type RankGridItem,
} from "@jsonbored/ui-kit";
import {
  accountChildrenQuery,
  accountParentsQuery,
  accountPositionsQuery,
} from "@/lib/metagraphed/queries";
import { formatNumber } from "@/lib/metagraphed/format";
import type { PendingChildObservation, PendingChildUpdate } from "@/lib/metagraphed/types";
import { shortHash } from "@/lib/metagraphed/blocks";
import { RouterLink } from "@/components/metagraphed/router-link";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { ErrorState } from "@/components/metagraphed/states";
import { relatedKeys } from "./account-detail-logic";
import { AutostakeTable } from "./autostake";

const pendingColumns: DataTableColumn<PendingChildUpdate>[] = [
  {
    key: "netuid",
    label: "Subnet",
    kind: "link",
    value: (row) => row.netuid,
    format: (_, row) => `SN${row.netuid}`,
    href: (row) => `/subnets/${row.netuid}`,
  },
  {
    key: "change",
    label: "Scheduled change",
    kind: "status",
    value: (row) => (row.kind === "clear" ? "Clear children" : "Replace children"),
  },
  {
    key: "cooldown",
    label: "Cooldown ends at block",
    kind: "number",
    value: (row) => row.cool_down_block,
    format: (_, row) => formatNumber(row.cool_down_block),
    sortable: true,
  },
];

function PendingChildren({ pending }: { pending: PendingChildObservation | null }) {
  if (!pending) return <p className="mg-section-note">Pending childkey data unavailable.</p>;
  const { updates, block_number, spec_version } = pending;
  return (
    <>
      <p className="mg-section-note">
        {updates.length ? "Pending childkey changes" : "No pending childkey changes"} at{" "}
        <RouterLink href={`/blocks/${block_number}`}>block {formatNumber(block_number)}</RouterLink>
        {" · "}runtime {spec_version}
      </p>
      {updates.length > 0 && (
        <DataTable
          caption="Pending childkey changes"
          captionHidden
          rows={updates}
          rowKey={(row) => String(row.netuid)}
          columns={pendingColumns}
          source="account-pending-children"
          link={RouterLink}
          mobile="scroll"
          pageSize={10}
          dense
          expand={(row) => (
            <>
              {row.kind === "clear" ? (
                <p>This request would remove all child delegations on SN{row.netuid}.</p>
              ) : (
                <ul>
                  {row.entries.map((entry, index) => (
                    <li key={index}>
                      <RouterLink href={`/accounts/${entry.counterpart}`}>
                        {shortHash(entry.counterpart)}
                      </RouterLink>
                      {" · "}
                      {entry.proportion_fraction === null
                        ? "Share unavailable"
                        : `${formatNumber(100 * entry.proportion_fraction)}% of stake weight`}
                    </li>
                  ))}
                </ul>
              )}
              <p>Only a SetChildren event confirms application after the cooldown.</p>
              {row.kind === "clear" && spec_version === 507 && (
                <p>
                  From runtime 507, a key below the stake threshold needs active children or a
                  pending entry to request a clear, unless exempt. An empty pending entry counts.
                </p>
              )}
            </>
          )}
        />
      )}
    </>
  );
}

/**
 * Section 5 — the keys the chain ties to this account.
 *
 * The tie is named on every row, because a hotkey this coldkey stakes
 * through, a child it delegates to and a parent that delegates to it are
 * three different relationships and a bare list of addresses says none of
 * them.
 */
export function KeysSection({ ss58 }: { ss58: string }) {
  const { ref, nearViewport } = useNearViewport("320px 0px");
  const positions = useQuery({ ...accountPositionsQuery(ss58), enabled: nearViewport, retry: 0 });
  const children = useQuery({ ...accountChildrenQuery(ss58), enabled: nearViewport, retry: 0 });
  const parents = useQuery({ ...accountParentsQuery(ss58), enabled: nearViewport, retry: 0 });
  const loading = nearViewport && (positions.isPending || children.isPending || parents.isPending);
  const unavailable = positions.isError || children.isError || parents.isError;
  const incomplete =
    Boolean(positions.data?.data.degraded) ||
    children.data?.data.subnets === null ||
    parents.data?.data.subnets === null;

  const rows =
    loading || unavailable
      ? []
      : relatedKeys(
          positions.data?.data.positions ?? [],
          children.data?.data.subnets?.flatMap((subnet) => subnet.entries) ?? [],
          parents.data?.data.subnets?.flatMap((subnet) => subnet.entries) ?? [],
        );

  const items: RankGridItem[] = rows.slice(0, 20).map((row) => ({
    key: row.key,
    label: row.label,
    value: row.role,
    share: row.value,
    href: row.href,
  }));

  return (
    <AnalyticsSection
      id="keys"
      name="Keys"
      question="Hotkeys, children, parents and autostake ties linked to this account."
      visualRef={ref}
      visual={
        !nearViewport || loading ? (
          <RankGrid
            items={[]}
            cols={4}
            ariaLabel="Related keys"
            source="account-key"
            loading
            loadingItems={4}
          />
        ) : unavailable ? (
          <ErrorState
            error={positions.error ?? children.error ?? parents.error}
            onRetry={() =>
              void Promise.all([positions.refetch(), children.refetch(), parents.refetch()])
            }
            context="related key relationships"
          />
        ) : items.length > 0 ? (
          <RankGrid items={items} cols={4} ariaLabel="Related keys" source="account-key" />
        ) : incomplete ? (
          <p role="status">Some key relationships could not be verified.</p>
        ) : null
      }
      after={
        <>
          {nearViewport && !children.isPending && (
            <PendingChildren
              pending={children.isError ? null : (children.data?.data.pending ?? null)}
            />
          )}
          <AutostakeTable ss58={ss58} enabled={nearViewport} />
        </>
      }
      empty={
        !nearViewport || loading
          ? false
          : unavailable || incomplete
            ? false
            : "No hotkey, child, or parent tie recorded for this account."
      }
      footnote={
        !nearViewport
          ? "hotkey snapshots, child and parent relationships"
          : loading
            ? "Loading key relationships"
            : unavailable
              ? "Related keys unavailable"
              : positions.data?.data.degraded
                ? "Incomplete position coverage · returned relationships only"
                : incomplete
                  ? "Incomplete delegation coverage · verified relationships only"
                  : items.length > 0
                    ? `${formatNumber(rows.length)} related keys · position snapshots + RPC relationships`
                    : "No hotkey, child, or parent tie recorded for this account"
      }
    />
  );
}
