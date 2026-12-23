import { useQuery } from "@tanstack/react-query";
import { FactStrip } from "@jsonbored/ui-kit";
import { RouterLink } from "@/components/metagraphed/router-link";
import { formatAtomicAmount, formatNumber, formatPct } from "@/lib/metagraphed/format";
import { subnetLendingQuery, type SubnetLending } from "@/lib/metagraphed/lending-queries";
import { parseUnsignedDecimal } from "@/lib/metagraphed/units";

const rate = (bps: number) => formatPct(bps / 10_000, 2);

/** Open interest as a share of its limit, or null when either is unknown. */
export function shareUsed(used: string | null, limit: string | null): number | null {
  const total = parseUnsignedDecimal(limit);
  const part = parseUnsignedDecimal(used);
  if (part === null || !total) return null;
  return Number((part * 10_000n) / total) / 10_000;
}

/** What borrowing on one subnet costs: the configured floor and caps, the
 * subnet rate they give, and how much of the short limit is used. */
export function LendingRatesEvidence({ data }: { data?: SubnetLending }) {
  const market = data?.market;
  if (!data || data.block_number === null || !market)
    return <p className="mg-section-note">Borrowing rates unavailable.</p>;
  const { shorts, longs } = market;
  const closed = [
    shorts.enabled ? null : "shorts",
    longs.enabled ? null : "longs",
    longs.buy_longs_enabled ? null : "buy longs",
  ].filter(Boolean);
  return (
    <>
      <div className="mg-section-visual">
        <FactStrip
          cells={[
            { label: "Short rate a year", value: rate(shorts.rate_bps) },
            {
              label: "Short limit used",
              value: formatPct(shareUsed(shorts.open_interest_rao, shorts.open_interest_limit_rao)),
            },
            { label: "Long rate a year", value: rate(longs.rate_bps) },
            { label: "TAO lifted by longs", value: formatAtomicAmount(longs.lifted_tao_rao, "τ") },
          ]}
        />
      </div>
      <p className="mg-section-note">
        Borrowing rates at{" "}
        <RouterLink className="mg-focus-ring underline" href={`/blocks/${data.block_number}`}>
          block {formatNumber(data.block_number)}
        </RouterLink>
        . Shorts start at {rate(shorts.base_rate_bps)}, set by the staker yield, and rise toward{" "}
        {rate(shorts.rate_cap_bps)} as their limit fills. Longs and buy longs pay the greater of the{" "}
        {rate(longs.apr_floor_bps)} floor and a {rate(longs.staker_yield_bps)} staker yield, up to{" "}
        {rate(longs.rate_cap_bps)}. A position whose debt outgrows its backing pays more.
        {closed.length > 0 && ` New ${closed.join(" and ")} are off.`}
        {market.dissolving && " This subnet is being dissolved, so its positions settle."}
      </p>
    </>
  );
}

export function LendingRates({ netuid }: { netuid: number }) {
  const query = useQuery({ ...subnetLendingQuery(netuid), retry: 0 });
  if (query.isPending) return <p className="mg-section-note">Loading borrowing rates…</p>;
  return <LendingRatesEvidence data={query.isError ? undefined : query.data.data} />;
}
