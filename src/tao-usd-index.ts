// #8600: compute the TAO/USD index from on-chain pool readings.
//
// The method is ADR 0025's, as amended for MET-7458: a liquidity-weighted
// median across qualifying wTAO pools, each already priced in USD -- the two
// wTAO/WETH pools through the ETH/USDC anchor, the wTAO/USDC pool directly --
// with 2% outlier rejection and a quorum of two of the three below which
// nothing publishes. Every price arriving here is its pool's 30-minute TWAP
// (src/tao-usd-observation.ts), never a spot read.
//
// WHY THE DIRECT USDC POOL NOW, WHEN 2026-07-31 REFUSED IT. Then, all three
// wTAO/USDC pools traded $81k/day combined and a $55k one mispriced by 0.85%.
// Measured 2026-12-03 the 1% pool alone held $898k TVL and traded $211k/day,
// 0.54% from the composed index; and with only two WETH pools above the floor
// the quorum hung on the thinner one's TVL hovering at $250k, which declined
// every tick from 05:26Z to 15:30Z that day. See the ADR amendment.
//
// TOTAL BY CONSTRUCTION. Every degenerate input has a defined return and this
// never throws: no pools, one pool, unanimous pools, a wild outlier, a pool
// reporting zero/negative/non-finite price or liquidity, a missing or absurd
// ETH leg. It returns null-with-a-reason rather than a fabricated number,
// matching resolvePriceAtTx's posture in src/price-at-tx.ts.

/** The lane name the ingestion write reports and buffers under. */
export const TAO_USD_INDEX_NEON_LANE = "tao-usd-index";

/** How a `usd_per_tao` was arrived at, or why there isn't one. */
export type FiatPriceBasis = "wrapped_onchain_median" | "insufficient_pools";

/** ADR 0025 decision 4 (amended): two of the three pools, or publish nothing. */
export const MIN_QUALIFYING_POOLS = 2;

/** ADR 0025 decision 3: reject a pool more than this far from the median. */
export const OUTLIER_THRESHOLD = 0.02;

/** One wTAO pool reading, already in USD. */
export interface PoolReading {
  /** Pool contract address — published in `pools_excluded`, so it must be real. */
  address: string;
  /** wTAO priced in USD: the pool's TWAP, times the anchor for a WETH pool. */
  usd_per_tao: number;
  /** Pool TVL in USD, the weight. ADR 0025 weights by liquidity, not volume. */
  liquidity_usd: number;
  /** A WETH pool's own ratio, kept so the composition stays checkable. */
  eth_per_tao?: number;
}

/** Why a pool that was read did not end up contributing. */
export type ExclusionReason =
  /** Price or liquidity was zero, negative, or non-finite. */
  | "unusable_reading"
  /** Further than OUTLIER_THRESHOLD from the unweighted median. */
  | "outlier"
  /** Survived rejection, but too few others did for anything to publish. */
  | "below_quorum";

export interface PoolExclusion {
  address: string;
  reason: ExclusionReason;
}

export interface TaoUsdIndex {
  usd_per_tao: number | null;
  price_basis: FiatPriceBasis;
  pool_count: number;
  /** ADR 0025 decision 7's published shape: addresses that did not contribute. */
  pools_excluded: string[];
  /**
   * The same set, each with its reason. Kept alongside rather than replacing
   * `pools_excluded`: the ADR fixes that field's shape as the published
   * contract, while the stored provenance row (#8600 requirement 3) has to be
   * able to say WHY a pool dropped out, and deriving that downstream would
   * mean re-implementing the rejection rules to guess at them.
   */
  exclusions: PoolExclusion[];
  /** The anchor leg, published so a consumer can check the composition.
   * Null when it did not read -- the WETH pools are then already excluded
   * upstream, and the USDC pool alone is below quorum. */
  eth_usd: number | null;
}

/** A number that can take part in arithmetic without poisoning it. */
function usable(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * The value at which cumulative weight crosses half the total.
 *
 * Not an interpolated median: with a handful of pools, returning an actual
 * observed price is more defensible than inventing one between two of them.
 * Assumes a non-empty, positively-weighted input — both guaranteed by the
 * caller below.
 */
function weightedMedian(
  entries: readonly { value: number; weight: number }[],
): number {
  const sorted = [...entries].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, entry) => sum + entry.weight, 0);
  // Written as accumulate-and-break rather than return-from-loop so there is
  // no trailing unreachable return to explain away: the crossing is always
  // found, because cumulative reaches `total` on the last entry.
  let result = sorted[0].value;
  let cumulative = 0;
  for (const entry of sorted) {
    result = entry.value;
    cumulative += entry.weight;
    if (cumulative * 2 >= total) break;
  }
  return result;
}

/** Plain median, used only to locate outliers before weighting them. */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

/**
 * Compute the index, or say why it cannot be computed.
 *
 * Every pool arrives priced in USD, so `ethUsd` is not a multiplier here: it
 * is the anchor the WETH pools were priced through, published beside the
 * index so the composition stays checkable. A missing anchor has already
 * excluded the WETH pools in src/tao-usd-observation.ts.
 */
export function computeTaoUsdIndex(input: {
  pools: readonly PoolReading[];
  ethUsd: number | null;
}): TaoUsdIndex {
  const pools = Array.isArray(input.pools) ? input.pools : [];
  const ethUsd = usable(input.ethUsd) ? input.ethUsd : null;

  // Structurally unusable readings are excluded before any statistic sees
  // them -- a zero, negative, or NaN price would otherwise drag a mean, skew a
  // median, or silently zero the weight sum.
  const usableReadings: PoolReading[] = [];
  const excluded: string[] = [];
  for (const pool of pools) {
    if (usable(pool?.usd_per_tao) && usable(pool?.liquidity_usd)) {
      usableReadings.push(pool);
    } else if (typeof pool?.address === "string") {
      excluded.push(pool.address);
    }
  }

  // Every pool that was read is accounted for in one of these two lists, at
  // every return below -- the invariant a test pins directly.
  const unavailable = (reason: ExclusionReason): TaoUsdIndex => {
    const all = [
      ...excluded.map((address) => ({
        address,
        reason: "unusable_reading" as ExclusionReason,
      })),
      ...usableReadings.map((p) => ({ address: p.address, reason })),
    ];
    return {
      usd_per_tao: null,
      price_basis: "insufficient_pools",
      pool_count: 0,
      pools_excluded: all.map((e) => e.address),
      exclusions: all,
      eth_usd: ethUsd,
    };
  };

  if (usableReadings.length < MIN_QUALIFYING_POOLS)
    return unavailable("below_quorum");

  // Outliers are located against the UNWEIGHTED median, so a single huge pool
  // cannot define "normal" and evict the pools disagreeing with it.
  const reference = median(usableReadings.map((p) => p.usd_per_tao));
  const exclusions: PoolExclusion[] = excluded.map((address) => ({
    address,
    reason: "unusable_reading",
  }));
  const survivors: PoolReading[] = [];
  for (const pool of usableReadings) {
    const deviation = Math.abs(pool.usd_per_tao - reference) / reference;
    if (deviation > OUTLIER_THRESHOLD)
      exclusions.push({ address: pool.address, reason: "outlier" });
    else survivors.push(pool);
  }

  // ADR 0025: rejection can never manufacture a quorum. If removing outliers
  // drops below the floor, nothing publishes -- we do not fall back to the
  // pre-rejection set, which would publish the very prices just rejected.
  if (survivors.length < MIN_QUALIFYING_POOLS) {
    const all = [
      ...exclusions,
      ...survivors.map((p) => ({
        address: p.address,
        reason: "below_quorum" as ExclusionReason,
      })),
    ];
    return {
      usd_per_tao: null,
      price_basis: "insufficient_pools",
      pool_count: 0,
      pools_excluded: all.map((e) => e.address),
      exclusions: all,
      eth_usd: ethUsd,
    };
  }

  const usdPerTao = weightedMedian(
    survivors.map((pool) => ({
      value: pool.usd_per_tao,
      weight: pool.liquidity_usd,
    })),
  );

  return {
    usd_per_tao: usdPerTao,
    price_basis: "wrapped_onchain_median",
    pool_count: survivors.length,
    pools_excluded: exclusions.map((e) => e.address),
    exclusions,
    eth_usd: ethUsd,
  };
}
