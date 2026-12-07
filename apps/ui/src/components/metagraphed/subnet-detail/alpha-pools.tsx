import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { DataTable, SectionHead, type DataTableColumn } from "@jsonbored/ui-kit";
import { alphaPoolDetailQuery, subnetAlphaPoolsQuery } from "@/lib/metagraphed/queries";
import {
  formatAtomicAmount,
  formatDecimal,
  formatNumber,
  formatPct,
} from "@/lib/metagraphed/format";
import { useHydrated } from "@/hooks/use-hydrated";
import { useNearViewport } from "@/hooks/use-near-viewport";
import { useRegisterApiSource } from "@/lib/metagraphed/api-source-context";
import { ErrorState } from "@/components/metagraphed/states";
import { isDataTierUnavailable } from "./subnet-detail-logic";
import type { AlphaPoolRow } from "@/lib/metagraphed/types";

const PAGE_SIZE = 25;
/** The holders an opened pool lists: the largest, which is what the reading
 * is about. The count beside them says how many there are in all. */
const HOLDERS_SHOWN = 10;

const COLUMNS: DataTableColumn<AlphaPoolRow>[] = [
  { key: "hotkey", label: "Hotkey", kind: "identifier", value: (row) => row.hotkey },
  {
    key: "alpha",
    label: "Alpha",
    kind: "number",
    value: (row) => Number(row.alpha),
    format: (_, row) => formatAtomicAmount(row.alpha, "α"),
  },
  {
    key: "share_of_subnet",
    label: "Of subnet",
    kind: "number",
    value: (row) => row.share_of_subnet,
    format: (value) => formatPct(typeof value === "number" ? value : null, 2),
  },
  {
    key: "alpha_per_share",
    label: "Alpha per share",
    kind: "number",
    value: (row) => row.alpha_per_share,
    format: (value) => formatDecimal(typeof value === "number" ? value : null, 4),
    demote: true,
  },
  {
    key: "holder_count",
    label: "Holders",
    kind: "number",
    value: (row) => row.holder_count,
    format: (value) => formatNumber(typeof value === "number" ? value : null),
  },
];

/** One pool's largest holders and how its alpha per share moved, read when
 * its row is opened. */
function AlphaPoolDetail({ netuid, hotkey }: { netuid: number; hotkey: string }) {
  const { data, isPending, isError, error, refetch } = useQuery({
    ...alphaPoolDetailQuery(netuid, hotkey),
    retry: 0,
  });
  if (isPending) return <p className="text-11 text-ink-muted">Loading holders…</p>;
  if (isError)
    return <ErrorState error={error} onRetry={() => void refetch()} context="alpha pool holders" />;
  const { holders, holder_count, history } = data.data;
  const newest = history.find((point) => point.alpha_per_share !== null);
  const oldest = [...history].reverse().find((point) => point.alpha_per_share !== null);
  return (
    <div className="flex flex-col gap-2 text-11">
      {newest && oldest && newest !== oldest ? (
        <p className="text-ink-muted">
          Alpha per share {formatDecimal(oldest.alpha_per_share, 4)} at block{" "}
          {formatNumber(oldest.epoch_block)} → {formatDecimal(newest.alpha_per_share, 4)} at block{" "}
          {formatNumber(newest.epoch_block)}
        </p>
      ) : null}
      <ol className="flex flex-col gap-1">
        {holders.slice(0, HOLDERS_SHOWN).map((holder) => (
          <li key={holder.account}>
            <Link to="/accounts/$ss58" params={{ ss58: holder.account }}>
              {holder.account}
            </Link>
            {" · "}
            {formatAtomicAmount(holder.alpha, "α")}
            {holder.share_of_pool === null ? null : ` · ${formatPct(holder.share_of_pool, 2)}`}
          </li>
        ))}
        {holder_count !== null && holder_count > HOLDERS_SHOWN ? (
          <li className="text-ink-muted">
            and {formatNumber(holder_count - HOLDERS_SHOWN)} more holders
          </li>
        ) : null}
        <li>
          <Link className="mg-section-more" to="/accounts/$ss58" params={{ ss58: hotkey }}>
            Open this hotkey
          </Link>
        </li>
      </ol>
    </div>
  );
}

/**
 * Who holds the subnet's stake, pool by pool: each hotkey's alpha pool at the
 * newest epoch, the most alpha first, with its share of the subnet's alpha and
 * its holder count; opening a pool lists its largest holders and how its
 * alpha per share has grown. A table, because the reading is a ranking.
 *
 * Evidence under the subnet's momentum, beside its AMM pool: the stake that
 * pool's price is paid into, addressable on its own anchor.
 */
export function AlphaPoolsEvidence({
  netuid,
  notStarted = false,
}: {
  netuid: number;
  /** The subnet's emission has not started, so no epoch has formed a pool. */
  notStarted?: boolean;
}) {
  const [page, setPage] = useState(0);
  const { ref, nearViewport } = useNearViewport<HTMLDivElement>();
  useRegisterApiSource(nearViewport ? [`/api/v1/subnets/${netuid}/alpha-pools`] : []);
  const { data, isPending, isError, error, refetch } = useQuery({
    ...subnetAlphaPoolsQuery(netuid),
    enabled: nearViewport,
    retry: 0,
  });
  const hydrated = useHydrated();
  const loading = nearViewport && (!hydrated || isPending);
  const rows = data?.data.rows ?? [];
  const count = data?.data.pool_count ?? null;
  const epoch = data?.data.epoch_block ?? null;
  // A subnet whose emission has not started has run no epoch, so its pools
  // are not formed: the API's declined read is that fact, not an outage.
  const unformed = notStarted && isError && isDataTierUnavailable(error);

  return (
    <section id="alpha-pools" className="mg-section-evidence" aria-labelledby="alpha-pools-heading">
      <SectionHead
        id="alpha-pools-heading"
        name="Alpha pools"
        question="Which hotkeys hold this subnet's stake, and who backs them."
      />
      <div className="mg-section-visual" ref={ref}>
        {!nearViewport ? null : unformed ? (
          <p className="mg-section-empty">
            SN{netuid} has not started emission, so it has run no epoch and no alpha pool has formed
            yet.
          </p>
        ) : isError ? (
          <ErrorState error={error} onRetry={() => void refetch()} context="alpha pools" />
        ) : (
          <DataTable
            rows={rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)}
            columns={COLUMNS}
            rowKey={(row) => row.hotkey}
            caption={`Subnet ${netuid} alpha pools`}
            source={`sn-${netuid}-alpha-pools`}
            loading={loading}
            total={rows.length}
            page={page}
            onPage={setPage}
            pageSize={PAGE_SIZE}
            expand={(row) => <AlphaPoolDetail netuid={netuid} hotkey={row.hotkey} />}
            storageKey="subnet-alpha-pools-columns"
            mobile="cards"
          />
        )}
      </div>
      <p className="mg-section-note">
        {!nearViewport
          ? "alpha pools · chain state"
          : loading
            ? "Loading alpha pools · chain state"
            : unformed
              ? "emission not started · chain state"
              : isError
                ? "chain state · retry the affected record above"
                : count === null
                  ? "No stake capture observed yet · chain state"
                  : `${formatNumber(count)} pools · epoch block ${formatNumber(epoch)} · chain state`}
      </p>
    </section>
  );
}
