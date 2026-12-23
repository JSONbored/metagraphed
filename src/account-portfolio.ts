// A hotkey's cross-subnet neuron memberships, scores and emission, and (MET-7467)
// the address's own stake. The neurons' stake_tao is voting weight, not
// principal, and is never priced: capital comes from the stake capital seam
// (src/stake-capital-store.ts), the address's own AlphaV2 shares as a coldkey
// valued through each pool, and yield from each membership pool's own
// value-per-share growth. Distinct from /accounts/{ss58}/subnets,
// which returns only the bare registration footprint
// (netuid/uid/stake/permit/active). Pure + exported for unit tests; the Worker
// does the store read + envelope. Null-safe: no positions -> schema-stable empty card.

import { loadStoreAlphaPricesByNetuid } from "./metagraph-neurons.ts";
import { numberOrZero, round9 } from "./lib/rao.ts";
import { nonNegativeIntOrNull } from "./read-store.ts";
import {
  oldestPriceStamp,
  STAKE_POOLS_CAPITAL_SOURCE,
  totalTao,
  meanYield,
  type YieldEvidence,
  YIELD_WINDOW_DAYS,
  type CapitalRow,
  type StakeCapitalRead,
} from "./stake-capital-store.ts";

export { STAKE_POOLS_CAPITAL_SOURCE };

/** The account's own holdings and its membership pools, from the seam. */
export interface AccountPortfolioCapital {
  holdings: StakeCapitalRead;
  pools: StakeCapitalRead;
}

/** A read's epoch-ms stamp as ISO, or null for a read that rests on none. */
const isoOrNull = (ms: number) => (ms > 0 ? new Date(ms).toISOString() : null);

// The neurons-tier columns the portfolio reads for one hotkey.
export const ACCOUNT_PORTFOLIO_READ_COLUMNS =
  "netuid, uid, stake_tao, emission_tao, rank, trust, incentive, " +
  "dividends, validator_permit, active, captured_at";

// A nullable 0..1 score cell -> rounded number, or null when absent/non-finite.
function nullableScore(value: unknown): number | null {
  if (value == null) return null;
  // Blank cells coerce via Number("") → 0; trim rejects "" / whitespace-only.
  if (typeof value === "string" && value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? round9(n) : null;
}

interface CaptureStamp {
  ms: number;
  value: string;
}

// Guard 0/negative epoch ms (a blank/sentinel cell) so captured_at never stamps
// the 1970 epoch; mirrors epochMsStamp in concentration.ts / subnet-performance.ts.
function captureStamp(value: unknown): CaptureStamp | null {
  let ms: number;
  if (typeof value === "number" && Number.isFinite(value)) {
    ms = value;
  } else if (typeof value === "string" && /^\d+$/.test(value)) {
    ms = Number(value);
  } else {
    return null;
  }
  if (ms <= 0) return null;
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return null;
  return { ms, value: date.toISOString() };
}

type Row = Record<string, unknown>;

const UNAVAILABLE_PORTFOLIO_CAPITAL = {
  total_stake_tao: null,
  stake_breakdown: null,
  overall_yield: null,
  stake_concentration: null,
  capital_source: null,
  stake_captured_at: null,
  stake_priced_at: null,
  yield_window_days: YIELD_WINDOW_DAYS,
};

function membershipIdentity(value: unknown): [number | null, number | null] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return [null, null];
  }
  const row = value as Row;
  return [nonNegativeIntOrNull(row.netuid), nonNegativeIntOrNull(row.uid)];
}

function compareNullableIds(a: number | null, b: number | null): number {
  if (a === null) return b === null ? 0 : 1;
  return b === null ? -1 : a - b;
}

function compareMemberships(a: unknown, b: unknown): number {
  const [aNetuid, aUid] = membershipIdentity(a);
  const [bNetuid, bUid] = membershipIdentity(b);
  return compareNullableIds(aNetuid, bNetuid) || compareNullableIds(aUid, bUid);
}

/** Clear old direct/compound service values without losing membership evidence. */
export function unavailableAccountPortfolioCapital(portfolio: Row): Row {
  return {
    ...portfolio,
    ...UNAVAILABLE_PORTFOLIO_CAPITAL,
    ...(Array.isArray(portfolio.positions)
      ? {
          positions: portfolio.positions
            .map((value: unknown) =>
              value !== null &&
              typeof value === "object" &&
              !Array.isArray(value)
                ? { ...value, stake_alpha: null, yield: null }
                : value,
            )
            .sort(compareMemberships),
        }
      : {}),
  };
}

export interface AccountPortfolioPosition {
  netuid: number;
  uid: number | null;
  role: "validator" | "miner";
  active: boolean;
  /** The address's own alpha in this membership's pool (TAO on root); null
   * without the stake capital read. */
  stake_alpha: number | null;
  emission_alpha: number;
  rank: number | null;
  trust: number | null;
  incentive: number | null;
  dividends: number | null;
  /** The membership pool's annualized value-per-share growth, or null. */
  yield: number | null;
  /** That pool's measured growth, and why it has no yield. */
  pool_growth_7d?: number | null;
  yield_unavailable_reason?: YieldEvidence["yield_unavailable_reason"];
}

interface AccountStakeBreakdown {
  root_stake_tao: number;
  alpha_stake_tao: number | null;
  subnets: Array<{
    netuid: number;
    hotkey_count: number;
    stake_alpha: number;
    stake_tao: number | null;
    priced_at: string | null;
  }>;
}

export interface AccountPortfolioResult extends Partial<YieldEvidence> {
  schema_version: 1;
  ss58: string;
  captured_at: string | null;
  subnet_count: number;
  position_count: number;
  validator_count: number;
  miner_count: number;
  /** The address's own stake as a coldkey, in TAO, root included. */
  total_stake_tao: number | null;
  /** Components of the same pool-backed read used for the total. */
  stake_breakdown: AccountStakeBreakdown | null;
  total_emission_tao: number;
  overall_yield: number | null;
  stake_concentration: unknown;
  capital_source: typeof STAKE_POOLS_CAPITAL_SOURCE | null;
  stake_captured_at: string | null;
  stake_priced_at: string | null;
  yield_window_days: number;
  positions: AccountPortfolioPosition[];
}

// Shape one hotkey's neuron rows into the cross-subnet portfolio. Null-safe on
// junk/sparse rows — an empty array yields a schema-stable empty card.
export function buildAccountPortfolio(
  rows: Array<Record<string, unknown>> | null | undefined,
  ss58: string,
  {
    // Required per-netuid emission pricing. Voting weight is never priced as
    // principal; a missing price does not remove the membership row.
    priceByNetuid,
    // The stake capital seam's read, or null/absent without one: every
    // capital field then stays null, never zero.
    capital = null,
  }: {
    priceByNetuid: Map<number, number | null>;
    capital?: AccountPortfolioCapital | null;
  },
): AccountPortfolioResult {
  const poolKey = (netuid: number) => `${ss58}:${netuid}`;
  const held = new Map<string, number>();
  for (const row of capital?.holdings.rows ?? [])
    held.set(
      `${row.hotkey}:${row.netuid}`,
      (held.get(`${row.hotkey}:${row.netuid}`) ?? 0) + row.alpha,
    );
  const pools = new Map(
    (capital?.pools.rows ?? []).map((row) => [
      `${row.hotkey}:${row.netuid}`,
      row,
    ]),
  );
  const list = Array.isArray(rows) ? rows : [];
  const positions: AccountPortfolioPosition[] = [];
  const netuids = new Set<number>();
  let validatorCount = 0;
  let totalEmission = 0;
  let capturedAt: CaptureStamp | null = null;
  for (const row of list) {
    const netuid = nonNegativeIntOrNull(row?.netuid);
    if (netuid == null) continue;
    netuids.add(netuid);
    const captured = captureStamp(row?.captured_at);
    if (captured && (capturedAt == null || captured.ms > capturedAt.ms)) {
      capturedAt = captured;
    }
    const emission = numberOrZero(row?.emission_tao);
    const isValidator = Number(row?.validator_permit) === 1;
    if (isValidator) validatorCount += 1;
    const rowPrice = priceByNetuid.get(netuid);
    const price =
      netuid === 0
        ? 1
        : typeof rowPrice === "number" &&
            Number.isFinite(rowPrice) &&
            rowPrice >= 0
          ? rowPrice
          : null;
    if (price != null) {
      totalEmission += emission * price;
    }
    positions.push({
      netuid,
      uid: nonNegativeIntOrNull(row?.uid),
      role: isValidator ? "validator" : "miner",
      active: Number(row?.active) === 1,
      stake_alpha: capital ? round9(held.get(poolKey(netuid)) ?? 0) : null,
      emission_alpha: round9(emission),
      rank: nullableScore(row?.rank),
      trust: nullableScore(row?.trust),
      incentive: nullableScore(row?.incentive),
      dividends: nullableScore(row?.dividends),
      yield: pools.get(poolKey(netuid))?.yield ?? null,
      ...(capital ? positionYield(pools.get(poolKey(netuid))) : {}),
    });
  }
  positions.sort(compareMemberships);
  return {
    schema_version: 1,
    ss58,
    captured_at: capturedAt?.value ?? null,
    subnet_count: netuids.size,
    position_count: positions.length,
    validator_count: validatorCount,
    miner_count: positions.length - validatorCount,
    ...UNAVAILABLE_PORTFOLIO_CAPITAL,
    ...(capital ? portfolioCapital(capital) : {}),
    total_emission_tao: round9(totalEmission),
    positions,
  };
}

/** One membership pool's growth and why it has no yield, whatever it holds. */
function positionYield(pool: CapitalRow | undefined) {
  const { evidence } = meanYield(pool ? [{ ...pool, tao: 1 }] : []);
  const { pool_growth_7d, yield_unavailable_reason } = evidence;
  return { pool_growth_7d, yield_unavailable_reason };
}

/** Group only the address's own holdings, independently of registration rows. */
function accountStakeBreakdown(
  rows: readonly CapitalRow[],
): AccountStakeBreakdown {
  let root = 0;
  const bySubnet = new Map<number, CapitalRow[]>();
  for (const row of rows) {
    if (row.netuid === 0) {
      root += row.alpha;
      continue;
    }
    const sameSubnet = bySubnet.get(row.netuid);
    if (sameSubnet) sameSubnet.push(row);
    else bySubnet.set(row.netuid, [row]);
  }
  const subnets = Array.from(bySubnet, ([netuid, positions]) => {
    const tao = totalTao(positions);
    return {
      netuid,
      hotkey_count: new Set(positions.map((row) => row.hotkey)).size,
      stake_alpha: round9(positions.reduce((sum, row) => sum + row.alpha, 0)),
      stake_tao: tao === null ? null : round9(tao),
      priced_at: tao === null ? null : oldestPriceStamp(positions),
    };
  }).sort((a, b) => a.netuid - b.netuid);
  const root_stake_tao = round9(root);
  // Sum the published values so the rows and both totals reconcile at rao precision.
  let alpha = 0;
  for (const { stake_tao } of subnets) {
    if (stake_tao === null) {
      return { root_stake_tao, alpha_stake_tao: null, subnets };
    }
    alpha += stake_tao;
  }
  return { root_stake_tao, alpha_stake_tao: round9(alpha), subnets };
}

/** The card's capital fields from the seam's reads. */
function portfolioCapital({ holdings }: AccountPortfolioCapital) {
  const breakdown = accountStakeBreakdown(holdings.rows);
  const alpha = breakdown.alpha_stake_tao;
  const mean = meanYield(holdings.rows);
  return {
    total_stake_tao:
      alpha === null ? null : round9(breakdown.root_stake_tao + alpha),
    stake_breakdown: breakdown,
    overall_yield: mean.yield,
    ...mean.evidence,
    capital_source: STAKE_POOLS_CAPITAL_SOURCE,
    stake_captured_at: isoOrNull(holdings.capturedAt),
    stake_priced_at: oldestPriceStamp(holdings.rows),
  } as const;
}

// Shared store loader (REST + MCP parity): read every neuron registered under this
// hotkey and shape the portfolio. Cold/absent -> empty card. Like the former
// account-subnets registration D1 loader (removed in #4772) but reads the full
// economics columns.
export async function loadAccountPortfolio(
  runner: (
    sql: string,
    params: unknown[],
  ) => Promise<Array<Record<string, unknown>>>,
  ss58: string,
  capital: AccountPortfolioCapital | null = null,
): Promise<AccountPortfolioResult> {
  const [rows, priceByNetuid] = await Promise.all([
    runner(
      `SELECT ${ACCOUNT_PORTFOLIO_READ_COLUMNS} FROM neurons WHERE hotkey = ? ORDER BY netuid`,
      [ss58],
    ),
    // #9051: TAO-price emission totals from the snapshot stores mirror.
    loadStoreAlphaPricesByNetuid(runner),
  ]);
  return buildAccountPortfolio(rows, ss58, { priceByNetuid, capital });
}
