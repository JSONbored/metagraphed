import { Link } from "@tanstack/react-router";
import { RouterLink } from "@/components/metagraphed/router-link";
import { formatNumber, formatPct } from "@/lib/metagraphed/format";
import type {
  ChainEvent,
  EmissionPipelineChainState,
  EmissionPipelineSubnet,
} from "@/lib/metagraphed/types";
import {
  asRao,
  asRawAlpha,
  parseUnsignedDecimal,
  raoToTao,
  rawAlphaToAlpha,
} from "@/lib/metagraphed/units";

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
  pendingTax,
}: {
  state?: EmissionPipelineChainState;
  pending: boolean;
  netuid?: number;
  pendingTax?: EmissionPipelineSubnet["pending_pool_tax"];
}) {
  if (netuid === 0) return null;
  const rate = state?.pool_liquidity_tax_bps;
  const block = state?.block;
  const pinned =
    block != null &&
    Number.isSafeInteger(block) &&
    block > 0 &&
    /^0x[0-9a-f]{64}$/i.test(state?.block_hash ?? "");
  const start = Number(pendingTax?.start_block);
  const tao = parseUnsignedDecimal(pendingTax?.tao_removed_rao);
  const alpha = parseUnsignedDecimal(pendingTax?.alpha_recycled_rao);
  return (
    <p className="mg-section-note">
      <strong>Annual pool liquidity tax</strong>{" "}
      {pending ? (
        "loading"
      ) : rate == null || !pinned ? (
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
      non-root pools each block.{" "}
      {!pending &&
      pinned &&
      netuid != null &&
      (state?.spec_version ?? 0) >= 509 &&
      tao !== null &&
      alpha !== null &&
      Number.isSafeInteger(start) &&
      start > 0 &&
      start <= block ? (
        <>
          <strong>Awaiting a tax report</strong> · From{" "}
          <RouterLink href={`/blocks/${start}`} className="mg-focus-ring underline">
            block {formatNumber(start)}
          </RouterLink>{" "}
          through {formatNumber(block)}, the chain removed {raoToTao(asRao(tao))}τ and recycled{" "}
          {rawAlphaToAlpha(asRawAlpha(alpha))} α.{" "}
        </>
      ) : null}
      <ReportsLink netuid={netuid} />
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
