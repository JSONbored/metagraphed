// The stake capital seam (MET-7467): an account's own holdings and a
// validator's pools, valued in TAO, with each pool's yield. Its PostgreSQL
// implementation is src/db/state-stake-capital.ts.
//
// TWO MEANINGS, KEPT APART. An ACCOUNT's capital is what it holds: its
// coldkey's AlphaV2 shares of each (hotkey, subnet) pool times that pool's
// TotalHotkeyAlpha over its TotalHotkeySharesV2, never the pool itself, which
// is every nominator's. A VALIDATOR's capital is its pools: TotalHotkeyAlpha
// on each subnet, everything staked to it. A value in TAO is alpha times the
// subnet's newest daily pool price (market.pool_days), and root's alpha is
// TAO. A subnet with no positive price leaves its value unknown.
//
// YIELD is a pool's own growth, the one rate every holder of the pool earns
// after the validator's take: value per share, TotalHotkeyAlpha over
// TotalHotkeySharesV2, at the subnet's newest epoch against its newest epoch at
// least YIELD_WINDOW_DAYS earlier. Stake and unstake move alpha and shares
// together, so only emission moves it. Compounded to a year. A pool absent
// from the earlier epoch, or a subnet whose epochs do not yet reach back a
// whole window, has no yield (null), never a guess from a shorter span.
//
// NOT EVERY WEEK MAKES A YEAR. Compounding supposes that every week repeats on
// the larger pool the last one left. A small pool that takes in a steady amount
// grows by a large part of itself, then by ever less. Past the point where the
// compounding is more than half of the yearly figure there is no yearly figure:
// the week's growth is published and the yield is null, with the reason.

export const YIELD_WINDOW_DAYS = 7;

/** The provenance a body built from this seam carries, which is what lets
 * the edge's legacy-capital guard (workers/data-api-tier.ts) tell it from a
 * body whose capital was metagraph voting weight. */
export const STAKE_POOLS_CAPITAL_SOURCE = "stake_pools";
const YEAR_SECONDS = 365 * 86_400;

/** One pool, or one account's position in one. */
export interface CapitalRow {
  hotkey: string;
  netuid: number;
  /** Alpha (TAO on root): the account's own on a position, the pool's whole
   * on a validator's pool. */
  alpha: number;
  /** alpha in TAO at the subnet's newest price, or null without one. */
  tao: number | null;
  /** The price's own stamp (epoch ms), or null on root and without one. */
  priced_at: number | null;
  /** The pool's value-per-share growth over the window, a fraction, or null
   * when it was not measured. */
  growth: number | null;
  /** That growth compounded to a year. Null without a growth, or where
   * a year of it would be mostly compounding. */
  yield: number | null;
}

export interface StakeCapitalRead {
  rows: CapitalRow[];
  /** The newest epoch the pools rest on, epoch ms. */
  capturedAt: number;
}

export interface StakeCapitalStore {
  /** One address's own positions read as a coldkey, root included, and its
   * pools read as a hotkey, on one price table; null before the producer has
   * observed both stake families. */
  accountPortfolio(
    address: string,
  ): Promise<{ holdings: StakeCapitalRead; pools: StakeCapitalRead } | null>;
  /** Each named hotkey's pools, and every pool's total in TAO (the
   * dominance denominator, priced subnets only); null before observed. */
  hotkeyPools(
    hotkeys: readonly string[],
  ): Promise<(StakeCapitalRead & { networkTao: number }) | null>;
  /** Many coldkeys' own positions at once, keyed by coldkey (SS58), and
   * every pool's total in TAO; null before observed. Callers that only use
   * current positions can skip the historical yield lookup. */
  accountsHoldings(
    coldkeys: readonly string[],
    options?: { includeYield?: boolean },
  ): Promise<{
    byColdkey: Map<string, CapitalRow[]>;
    networkTao: number;
    capturedAt: number;
  } | null>;
  /** Each named coldkey's own total in TAO, keyed by coldkey (SS58): absent
   * for one holding nothing, null for one holding on an unpriced subnet; and
   * every pool's total. Ranks many accounts without reading their positions;
   * null before observed. A caller publishing its own memoized ranking may
   * wait for this minute's totals before it updates its cache. */
  accountsTotals(
    coldkeys: readonly string[],
    options?: { waitForRefresh?: boolean },
  ): Promise<{
    totals: Map<string, number | null>;
    networkTao: number;
  } | null>;
}

export function selectedStakeCapitalStore(
  env: unknown,
): StakeCapitalStore | null {
  if (!env || typeof env !== "object" || !("STAKE_CAPITAL_STORE" in env))
    return null;
  const store = (env as Record<string, unknown>).STAKE_CAPITAL_STORE;
  if (
    !store ||
    typeof store !== "object" ||
    !(
      [
        "accountPortfolio",
        "hotkeyPools",
        "accountsHoldings",
        "accountsTotals",
      ] as const
    ).every(
      (method) =>
        typeof (store as Record<string, unknown>)[method] === "function",
    )
  )
    throw new TypeError("Invalid native stake capital store");
  return store as StakeCapitalStore;
}

/** A value-per-share ratio over `seconds` as its growth and that growth
 * compounded to a year. No growth for an unusable ratio or a span shorter than
 * the window, and no year where compounding would be more than half of it:
 * twice the growth simply repeated, which is about 2.5% a week. */
export function poolYield(
  ratio: unknown,
  seconds: unknown,
): Pick<CapitalRow, "growth" | "yield"> {
  const r = Number(ratio);
  const s = Number(seconds);
  if (
    ratio == null ||
    seconds == null ||
    !Number.isFinite(r) ||
    r <= 0 ||
    !Number.isFinite(s) ||
    s < YIELD_WINDOW_DAYS * 86_400
  )
    return { growth: null, yield: null };
  const growth = r - 1;
  const windows = YEAR_SECONDS / s;
  const annual = Math.pow(r, windows) - 1;
  return {
    growth,
    yield: growth > 0 && annual > 2 * growth * windows ? null : annual,
  };
}

/** Sum of the rows' TAO values, or null when any row's value is unknown, so a
 * total never silently leaves a holding out. */
export function totalTao(rows: readonly CapitalRow[]): number | null {
  let total = 0;
  for (const row of rows) {
    if (row.tao === null) return null;
    total += row.tao;
  }
  return total;
}

export const YIELD_UNAVAILABLE_REASONS = [
  "growth_not_measured",
  "growth_too_fast_to_annualize",
] as const;

interface Yielding extends Pick<CapitalRow, "tao" | "growth" | "yield"> {
  /** The part of `tao` its yield covers, when it is itself a mean. */
  coverage?: number;
}

/**
 * The TAO-weighted mean growth of the rows whose growth was measured, and the
 * mean yield of those that have one. A yield that leaves rows out says how
 * much of the measured value it covers, and is null below half of it.
 */
export function meanYield(rows: readonly Yielding[]) {
  let measured = 0;
  let growth = 0;
  let yearly = 0;
  let sum = 0;
  let covered = 0;
  for (const row of rows) {
    if (row.tao === null || row.tao <= 0 || row.growth === null) continue;
    measured += row.tao;
    growth += row.tao * row.growth;
    if (row.yield === null) continue;
    yearly += row.tao;
    sum += row.tao * row.yield;
    covered += row.tao * (row.coverage ?? 1);
  }
  const coverage = measured > 0 ? covered / measured : null;
  const annual = coverage !== null && coverage >= 0.5 ? sum / yearly : null;
  return {
    yield: annual,
    evidence: {
      pool_growth_7d: measured > 0 ? growth / measured : null,
      yield_coverage: coverage,
      yield_unavailable_reason:
        annual !== null
          ? null
          : YIELD_UNAVAILABLE_REASONS[measured > 0 ? 1 : 0],
    },
  };
}
export type YieldEvidence = ReturnType<typeof meanYield>["evidence"];

/** The oldest price a set of values rests on (ISO), as its one honest stamp;
 * null when none was priced (root alone is TAO and carries none). */
export function oldestPriceStamp(rows: readonly CapitalRow[]): string | null {
  let oldest: number | null = null;
  for (const row of rows)
    if (row.priced_at !== null && (oldest === null || row.priced_at < oldest))
      oldest = row.priced_at;
  return oldest !== null && oldest > 0 ? new Date(oldest).toISOString() : null;
}
