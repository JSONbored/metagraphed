import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { DataTable, RankedRails, SectionHead, type DataTableColumn } from "@jsonbored/ui-kit";
import { AddressDisplay } from "@/components/metagraphed/address-display";
import { shortKey } from "@/lib/metagraphed/resolve-address";
import {
  alphaPoolDetailQuery,
  economicsQuery,
  subnetAlphaPoolsQuery,
} from "@/lib/metagraphed/queries";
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
import { DelegationReturns } from "@/components/metagraphed/delegation-returns";
import { PoolHistory, PoolLookup } from "./pool-history";
import { emissionNotStarted, isDataTierUnavailable } from "./subnet-detail-logic";
import type { AlphaPoolRow } from "@/lib/metagraphed/types";

const PAGE_SIZE = 25;
/** The holders an opened pool lists: the largest, which is what the reading
 * is about. The count beside them says how many there are in all. */
const HOLDERS_SHOWN = 10;

const COLUMNS: DataTableColumn<AlphaPoolRow>[] = [
  {
    key: "hotkey",
    label: "Hotkey",
    kind: "identifier",
    value: (row) => row.hotkey,
    render: (row) => <AddressDisplay ss58={row.hotkey} compact fallback="—" />,
  },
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

/** The current holders are independent of the selected history page. */
function PoolHolders({ netuid, hotkey, gone }: { netuid: number; hotkey: string; gone: boolean }) {
  const { data, isPending, isError, error, refetch } = useQuery({
    ...alphaPoolDetailQuery(netuid, hotkey),
    retry: 0,
  });
  if (isPending) return <p className="text-11 text-ink-muted">Loading holders…</p>;
  if (isError)
    return <ErrorState error={error} onRetry={() => void refetch()} context="alpha pool holders" />;
  const { holders, holder_count } = data.data;
  return (
    <div className="flex flex-col gap-2 text-11">
      <p className="text-ink-muted">
        {holder_count === null
          ? `${gone ? "Last recorded" : "Current"} holders unavailable`
          : holder_count === 0
            ? `No ${gone ? "recorded" : "current"} holders`
            : `Largest ${gone ? "last recorded" : "current"} holders`}
      </p>
      <ol className="flex flex-col gap-1">
        {holders.slice(0, HOLDERS_SHOWN).map((holder) => (
          <li key={holder.account} className="break-all">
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
 * Evidence on the holders page, which lists who owns the alpha: this is the
 * same stake by the hotkey it sits behind, addressable on its own anchor.
 */
export function AlphaPoolsEvidence({ netuid }: { netuid: number }) {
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
  const ended = data?.data.registration_ended_at_block ?? null;
  // A subnet whose emission has not started has run no epoch, so its pools
  // are not formed: the API's declined read is that fact, not an outage.
  const declined = isError && isDataTierUnavailable(error);
  const economics = useQuery({
    ...economicsQuery({ fields: "detail" }),
    enabled: declined,
    retry: 0,
  });
  const row = economics.data?.data.find((entry) => entry.netuid === netuid);
  const unformed = declined && emissionNotStarted(row, netuid);

  return (
    <section id="alpha-pools" className="mg-section-evidence" aria-labelledby="alpha-pools-heading">
      <SectionHead
        id="alpha-pools-heading"
        name="Alpha pools"
        question="Which hotkeys hold this subnet's stake, and who backs them."
      />
      <div className="mg-section-visual" ref={ref}>
        {ended !== null ? (
          <p className="mb-3 text-13 font-medium">
            SN{netuid} no longer exists. It was gone by block {formatNumber(ended)}. These are the
            last pools recorded for it.
          </p>
        ) : null}
        {nearViewport ? <PoolLookup key={netuid} netuid={netuid} /> : null}
        {nearViewport && netuid > 0 && !unformed ? (
          <DelegationReturns key={`returns-${netuid}`} subject={{ netuid }} />
        ) : null}
        {!nearViewport ? null : unformed ? (
          <p className="mg-section-empty">
            SN{netuid} has not started emission, so it has run no epoch and no alpha pool has formed
            yet.
          </p>
        ) : isError ? (
          <ErrorState error={error} onRetry={() => void refetch()} context="alpha pools" />
        ) : (
          <div className="space-y-3">
            {rows.length > 0 ? (
              <RankedRails
                items={rows.slice(0, 10).map((row) => ({
                  key: row.hotkey,
                  label: shortKey(row.hotkey),
                  value: Number(row.alpha),
                  ...(row.share_of_subnet === null ? {} : { secondary: row.share_of_subnet }),
                  href: `/accounts/${row.hotkey}`,
                  detail: [
                    {
                      key: "alpha",
                      label: "Alpha",
                      value: formatAtomicAmount(row.alpha, "α"),
                    },
                    {
                      key: "share",
                      label: "Of subnet",
                      value: formatPct(row.share_of_subnet, 2),
                    },
                    {
                      key: "holders",
                      label: "Holders",
                      value: formatNumber(row.holder_count),
                    },
                  ],
                }))}
                formatValue={(value) => formatAtomicAmount(String(value), "α")}
                formatSecondary={(value) => formatPct(value, 2)}
                scale="sqrt"
                secondaryScale="own"
                columns={{
                  value: "Alpha",
                  name: "Hotkey",
                  track: "Relative",
                  secondary: "Of subnet",
                }}
                ariaLabel={`Largest alpha pools on subnet ${netuid}`}
                source={`sn-${netuid}-alpha-pool-rails`}
              />
            ) : null}
            <DataTable
              // The whole pool set is in memory, so the table owns its paging:
              // a sort orders every pool, not one page of them.
              rows={rows}
              columns={COLUMNS}
              rowKey={(row) => row.hotkey}
              caption={`Subnet ${netuid} alpha pools`}
              source={`sn-${netuid}-alpha-pools`}
              loading={loading}
              pageSize={PAGE_SIZE}
              expand={(row) => (
                <div className="grid min-w-0 gap-4 whitespace-normal">
                  <PoolHistory key={row.hotkey} netuid={netuid} hotkey={row.hotkey} />
                  <PoolHolders netuid={netuid} hotkey={row.hotkey} gone={ended !== null} />
                </div>
              )}
              storageKey="subnet-alpha-pools-columns"
              mobile="cards"
            />
          </div>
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
