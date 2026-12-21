// GET /api/v1/chain/tokenomics: TAO's supply, its emission and halving
// schedule and reserve breakdown, from one economics capture.
// Shared by the REST handler and the MCP tool, so the two cannot drift.
//
// EVERY FIGURE IS THE CHAIN'S OWN OR ITS RUNTIME'S ARITHMETIC.
//
//   - Issued supply is `TotalIssuance` at the capture's block.
//   - Block emission is derived from it by the runtime's own halving rule
//     (src/block-emission.ts), never read from the stale `BlockEmission`
//     storage item, which still reads the pre-halving 1 TAO.
//   - The ceiling the halving curve approaches is the runtime constant
//     2 x 10,500,000 TAO. A halving n begins when issuance reaches
//     21M x (1 - 2^-n): 10.5M, 15.75M, 18.375M, ... Each threshold is exact
//     in rao.
//   - SubnetTAO gives the reserves for root and each subnet. Subtracting
//     these from issuance leaves a residual that includes cumulative burns
//     and any signed IssuanceAccountingGap between the two ledgers.
//
// THE NEXT HALVING'S DATE IS AN ESTIMATE, AND SAYS SO. It assumes the current
// block emission every 12-second block. Recycled TAO leaves TotalIssuance,
// which slows issuance below that rate, so the date is the earliest the
// halving can come, not a forecast of when it will.
//
// BURNED TAO IS STILL IN TotalIssuance. Since runtime 508 the chain's default
// removal mode is Burn: the TAO leaves the Balances ledger and TotalIssuance
// keeps counting it, so the emission schedule treats it as issued for good.
// `tao_removal` carries the current mode and the independent running totals.
// Switching to recycle leaves previously burned TAO counted as issued.
//
// THE DECLINE IS NULL. A capture without a block or a usable issuance gives
// null, which the route answers with 503: a supply page computed without the
// issuance it is about would be a different page that looks the same.
import {
  blockEmissionForIssuance,
  HALVING_SUPPLY_DENOMINATOR_RAO,
} from "./block-emission.ts";
import { raoBigToTao, toRaoBig } from "./lib/rao.ts";
import type {
  ChainTokenomicsArtifact,
  ChainTokenomicsHalving,
} from "../schemas-src/routes/chain-tokenomics.ts";

/** The supply the halving curve approaches, in TAO: the runtime constant. */
export const MAX_SUPPLY_TAO = raoBigToTao(HALVING_SUPPLY_DENOMINATOR_RAO);
/** Subtensor's block time. */
export const BLOCK_SECONDS = 12;
/** Blocks in a day at that block time. */
export const BLOCKS_PER_DAY = 86_400 / BLOCK_SECONDS;
/** Halvings the schedule lists, counting the start: down to 1/256 TAO a block. */
export const TOKENOMICS_SCHEDULE_HALVINGS = 8;

/** The issuance, in rao, at which halving `n` begins: 21M x (1 - 2^-n). Exact
 * for every n the schedule lists, since 21e15 is divisible by 2^15. */
export function halvingThresholdRao(n: number): bigint {
  return (
    HALVING_SUPPLY_DENOMINATOR_RAO -
    (HALVING_SUPPLY_DENOMINATOR_RAO >> BigInt(n))
  );
}

type Row = Record<string, unknown>;

const record = (value: unknown): Row | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;

const finite = (value: unknown): number | null => {
  if (typeof value === "string" && !value.trim()) return null;
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

/** A finite, non-negative TAO amount as rao, or null. */
function taoRao(value: unknown): bigint | null {
  const tao = finite(value);
  return tao === null || tao < 0 ? null : toRaoBig(tao);
}

/** The schedule from the start through TOKENOMICS_SCHEDULE_HALVINGS. */
function schedule(halvings: number): ChainTokenomicsHalving[] {
  const rows: ChainTokenomicsHalving[] = [];
  for (let n = 0; n <= TOKENOMICS_SCHEDULE_HALVINGS; n += 1) {
    const perBlock = raoBigToTao(1_000_000_000n >> BigInt(n));
    rows.push({
      halving: n,
      starts_at_issuance_tao: raoBigToTao(halvingThresholdRao(n)),
      block_emission_tao: perBlock,
      daily_emission_tao: perBlock * BLOCKS_PER_DAY,
      reached: n <= halvings,
    });
  }
  return rows;
}

/**
 * Subtract each pool reserve exactly once. A duplicate subnet or missing
 * reserve invalidates the residual even if the arithmetic still adds up.
 */
function holdings(subnets: unknown, issuanceRao: bigint) {
  if (!Array.isArray(subnets) || subnets.length === 0) return null;
  let subnetRao = 0n;
  let rootRao: bigint | null = null;
  const seen = new Set<number>();
  for (const entry of subnets) {
    const row = record(entry);
    const reserve = taoRao(row?.tao_in_pool_tao);
    if (row === null || reserve === null) return null;
    const netuid = row.netuid;
    if (
      typeof netuid !== "number" ||
      !Number.isInteger(netuid) ||
      netuid < 0 ||
      netuid > 65_535 ||
      seen.has(netuid)
    ) {
      return null;
    }
    seen.add(netuid);
    if (netuid === 0) rootRao = reserve;
    else subnetRao += reserve;
  }
  if (rootRao === null) return null;
  const outside = issuanceRao - subnetRao - rootRao;
  // Reserves above the issuance would be a capture that does not add up.
  if (outside < 0n) return null;
  return {
    subnet_reserves_tao: raoBigToTao(subnetRao),
    root_reserve_tao: raoBigToTao(rootRao),
    outside_reserves_tao: raoBigToTao(outside),
    subnet_count: subnets.length - 1,
  };
}

// Keep these words out of Number, including the signed gap. Reject
// noncanonical decimal strings and values wider than the storage item.
function exactRao(raw: unknown, signed: boolean): string | null {
  if (typeof raw !== "string" || !/^(0|-?[1-9][0-9]{0,38})$/.test(raw))
    return null;
  const n = BigInt(raw);
  const word = signed ? BigInt.asIntN(128, n) : BigInt.asUintN(64, n);
  return word === n ? raw : null;
}

/** The capture's removal accounting, each part kept only in the form the
 * chain wrote it. Null when the capture carries none. */
function removal(value: unknown): ChainTokenomicsArtifact["tao_removal"] {
  const row = record(value);
  if (row === null) return null;
  const total = (amount: unknown) => {
    const tao = finite(amount);
    return tao !== null && tao >= 0 ? tao : null;
  };
  const { mode } = row;
  const readings: NonNullable<ChainTokenomicsArtifact["tao_removal"]> = {
    mode: mode === "burn" || mode === "recycle" ? mode : null,
    burned_tao: total(row.burned_tao),
    recycled_tao: total(row.recycled_tao),
  };
  for (const name of [
    "burned_last_block_rao",
    "recycled_last_block_rao",
    "issuance_accounting_gap_rao",
  ] as const) {
    if (Object.hasOwn(row, name)) {
      readings[name] = exactRao(
        row[name],
        name === "issuance_accounting_gap_rao",
      );
    }
  }
  return readings;
}

/** The tokenomics of one economics capture, or null when it carries no block
 * or no usable issuance. Pure. */
export function buildChainTokenomics(
  economics: unknown,
): ChainTokenomicsArtifact | null {
  const blob = record(economics);
  const chainState = record(blob?.chain_state);
  const block = finite(chainState?.block);
  const issuanceRao = taoRao(chainState?.total_issuance_tao);
  if (block === null || issuanceRao === null) return null;
  const emission = blockEmissionForIssuance(issuanceRao);
  if (emission === null) return null;
  const capturedAt =
    typeof blob?.captured_at === "string" ? blob.captured_at : null;
  const capturedMs = capturedAt === null ? Number.NaN : Date.parse(capturedAt);

  const next = emission.halvings + 1;
  const nextAtRao = halvingThresholdRao(next);
  const remainingRao = nextAtRao - issuanceRao;
  const blocks =
    emission.rao_per_block > 0n
      ? Number(
          (remainingRao + emission.rao_per_block - 1n) / emission.rao_per_block,
        )
      : null;
  const estimatedAt =
    blocks === null || !Number.isFinite(capturedMs)
      ? null
      : new Date(capturedMs + blocks * BLOCK_SECONDS * 1000).toISOString();

  const issuanceTao = raoBigToTao(issuanceRao);
  const usd = finite(record(blob?.tao_usd)?.usd_per_tao);
  const rootStake = finite(record(blob?.summary)?.total_root_value_tao);
  return {
    schema_version: 1,
    block,
    captured_at: capturedAt,
    max_supply_tao: MAX_SUPPLY_TAO,
    total_issuance_tao: issuanceTao,
    unissued_tao: raoBigToTao(HALVING_SUPPLY_DENOMINATOR_RAO - issuanceRao),
    tao_removal: removal(chainState?.tao_removal),
    issued_fraction: issuanceTao / MAX_SUPPLY_TAO,
    halvings: emission.halvings,
    block_emission_tao: emission.tao_per_block,
    daily_emission_tao: emission.tao_per_block * BLOCKS_PER_DAY,
    next_halving: {
      halving: next,
      starts_at_issuance_tao: raoBigToTao(nextAtRao),
      remaining_tao: raoBigToTao(remainingRao),
      blocks_at_current_rate: blocks,
      earliest_at: estimatedAt,
    },
    schedule: schedule(emission.halvings),
    holdings: holdings(blob?.subnets, issuanceRao),
    root_stake_tao: rootStake !== null && rootStake >= 0 ? rootStake : null,
    usd_per_tao: usd !== null && usd > 0 ? usd : null,
    issued_value_usd: usd !== null && usd > 0 ? issuanceTao * usd : null,
  };
}
