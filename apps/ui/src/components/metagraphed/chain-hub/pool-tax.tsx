import { Link } from "@tanstack/react-router";
import { RouterLink } from "@/components/metagraphed/router-link";
import { formatNumber, formatPct } from "@/lib/metagraphed/format";
import type { ChainEvent, EmissionPipelineChainState } from "@/lib/metagraphed/types";

function ReportsLink({ netuid }: { netuid?: number }) {
  return (
    <Link
      className="mg-focus-ring underline"
      to="/chain/events"
      search={{
        pallet: "SubtensorModule",
        method: "PoolLiquidityTaxed",
        pool_tax_netuid: netuid,
      }}
    >
      {netuid ? `SN${netuid} tax reports` : "Pool tax reports"}
    </Link>
  );
}

export function PoolTaxEvidence({
  state,
  pending,
  netuid,
}: {
  state?: EmissionPipelineChainState;
  pending: boolean;
  netuid?: number;
}) {
  if (netuid === 0) return null;
  const rate = state?.pool_liquidity_tax_bps;
  const block = state?.block;
  return (
    <p className="mg-section-note">
      <strong>Annual pool liquidity tax</strong>{" "}
      {pending ? (
        "loading"
      ) : rate == null ||
        !block ||
        !Number.isSafeInteger(block) ||
        block < 0 ||
        !/^0x[0-9a-f]{64}$/i.test(state?.block_hash ?? "") ? (
        "unavailable"
      ) : (
        <>
          {rate === 0 ? "off (0%)" : formatPct(rate / 10000, 2)} at{" "}
          <RouterLink href={`/blocks/${block}`} className="mg-focus-ring underline">
            block {formatNumber(block)}
          </RouterLink>
        </>
      )}
      . When enabled, the chain takes the same fraction of TAO and alpha reserves from eligible
      non-root pools each block. <ReportsLink netuid={netuid} />
      {" · "}
      <Link
        className="mg-focus-ring underline"
        to="/chain/events"
        search={{ pallet: "SubtensorModule", method: "PoolLiquidityTaxBpsSet" }}
      >
        Rate changes
      </Link>
    </p>
  );
}

export function PoolTaxReport({ event }: { event: ChainEvent | null }) {
  if (event?.pallet !== "SubtensorModule" || event.method !== "PoolLiquidityTaxed") return null;
  const args = event.args as {
    netuid?: unknown;
    start_block?: unknown;
    end_block?: unknown;
  } | null;
  const id = args?.netuid;
  const netuid = Array.isArray(id) && id.length === 1 ? id[0] : id;
  if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid <= 0 || netuid > 65535)
    return null;
  const first = args?.start_block;
  const last = args?.end_block;
  const height = (n: number) => (
    <RouterLink className="mg-focus-ring underline" href={`/blocks/${n}`}>
      {formatNumber(n)}
    </RouterLink>
  );
  return (
    <p className="mg-section-note">
      <RouterLink className="mg-focus-ring underline" href={`/subnets/${netuid}`}>
        SN{netuid} pool
      </RouterLink>
      {" · "}
      {typeof first === "number" &&
      typeof last === "number" &&
      Number.isSafeInteger(first) &&
      Number.isSafeInteger(last) &&
      first >= 0 &&
      last >= first ? (
        <>
          Total for blocks {height(first)} through {height(last)}, inclusive.{" "}
        </>
      ) : first === undefined && last === undefined ? (
        "Reported for this block. "
      ) : (
        "Reporting interval unavailable. "
      )}
      The chain recycles the alpha. Its removal mode determines whether it burns or recycles the
      TAO. <ReportsLink netuid={netuid} />
    </p>
  );
}
