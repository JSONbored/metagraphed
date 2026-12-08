// The Root-basket serving builders (#13163) -- shared by the REST handlers
// (/chain/baskets, /validators/{hotkey}/basket), the GraphQL resolver and the
// MCP tool, so the surfaces cannot drift. Pure + exported for tests; the
// loaders resolve the capture store (the ROOT_BASKET_STORE seam the capture
// receiver already owns) and hand the rows in.
//
// THE DECLINE IS A NULL CAPTURE. A completed capture is a verified complete
// enumeration of every fund (migration 0021's completion triggers), so with a
// capture present an empty basket list or an absent fund IS a measurement.
// With no store bound -- today's deployed Workers -- or no completed capture
// accepted yet, `capture: null` with `fund_count: null` is the only honest
// answer, never a fabricated zero-fund chain.
//
// Quantities stay the canonical decimal text the capture lane stores (u64
// rao / alpha atomic; Q64.64 bits as u128), never rounded through a float.
import { selectedRootBasketStore } from "./root-basket-store.ts";
import { selectedMarketStore } from "./market-store.ts";
import type { MarketStore } from "./pg-market.ts";
import type { FieldSources } from "./field-provenance.ts";

/** The bound market store; null when its binding is malformed (a decline);
 * undefined when none is bound, so the capture tables answer. */
function marketStore(env: unknown): MarketStore | null | undefined {
  try {
    return selectedMarketStore(env) ?? undefined;
  } catch (error) {
    console.error("market store binding is malformed:", error);
    return null;
  }
}

/** A market read, declined (null) when it fails. */
async function readMarket<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    console.error("market basket read failed:", error);
    return null;
  }
}
import { decodeSs58, encodeAccountId32 } from "./ss58.ts";

/** The receiver's fund ceiling (ROOT_BASKET_CAPTURE_LIMITS.funds), restated
 * here as a literal because the capture-write module that owns it is
 * deliberately kept out of the request-worker graphs (it imports
 * node:crypto for the acceptance digest). tests/validator-baskets.test.ts
 * pins the two numbers together. */
export const VALIDATOR_BASKETS_FUND_CAP = 2_048;

type Row = Record<string, unknown>;

const U64_MAX = 18446744073709551615n;
const U128_MAX = 340282366920938463463374607431768211455n;

function decimalTextOrNull(value: unknown, max: bigint): string | null {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value))
    return null;
  return BigInt(value) <= max ? value : null;
}

function toIso(ms: unknown): string | null {
  if (ms == null) return null;
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function nonNegativeInt(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

const ACCOUNT_HEX = /^0x[0-9a-f]{64}$/;

/** A stored 0x account id back to its finney SS58 spelling, or null. */
function hexToSs58(hex: string): string | null {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  }
  return encodeAccountId32(bytes);
}

/** A caller's SS58 hotkey to the 0x account-id hex the capture tables key on. */
export function basketAccountHex(ss58: string): string | null {
  const decoded = decodeSs58(ss58);
  if (!decoded) return null;
  let hex = "0x";
  for (const byte of decoded.publicKey) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** A capture this many blocks behind the newest chain sample has missed two
 * hourly basket samples (2 x BASKET_SAMPLE_SPACING, src/pg-market.ts): the
 * previous whole capture still serves, marked stale (#12019). */
export const BASKET_STALE_BLOCKS = 600;

/** The capture's staleness against the newest chain sample, or null when
 * that sample is not known (the capture tables name none). */
function captureStale(
  finalizedBlock: string,
  newestChainBlock: string | null,
): boolean | null {
  if (newestChainBlock === null) return null;
  return (
    BigInt(newestChainBlock) - BigInt(finalizedBlock) > BASKET_STALE_BLOCKS
  );
}

export function formatBasketCapture(row: Row | null): Row | null {
  const finalizedBlock = decimalTextOrNull(row?.finalized_block, U64_MAX);
  const blockHash =
    typeof row?.finalized_block_hash === "string" &&
    ACCOUNT_HEX.test(row.finalized_block_hash)
      ? row.finalized_block_hash
      : null;
  const spec = nonNegativeInt(row?.runtime_spec_version);
  const newestChainBlock = decimalTextOrNull(row?.newest_chain_block, U64_MAX);
  const decoder =
    typeof row?.decoder_version === "string" && row.decoder_version !== ""
      ? row.decoder_version
      : null;
  // A capture row missing its identity names no source to attribute values
  // to; decline rather than serve quantities nothing pins to a block.
  if (
    finalizedBlock === null ||
    blockHash === null ||
    spec === null ||
    decoder === null
  )
    return null;
  return {
    finalized_block: finalizedBlock,
    finalized_block_hash: blockHash,
    runtime_spec_version: spec,
    decoder_version: decoder,
    accepted_at: toIso(row?.accepted_at_ms),
    newest_chain_block: newestChainBlock,
    stale: captureStale(finalizedBlock, newestChainBlock),
    receipt: captureReceipt(row),
  };
}

/** The capture's receipt (migration 0104): what it read beside what it
 * wrote, or null when the capture recorded none (one taken before the
 * receipt existed, or the app.root_basket_* path). Every count or none. */
function captureReceipt(row: Row | null): Row | null {
  const counts = {
    funds_expected: nonNegativeInt(row?.funds_expected),
    funds_received: nonNegativeInt(row?.funds_received),
    funds_priced: nonNegativeInt(row?.funds_priced),
    holdings_expected: nonNegativeInt(row?.holdings_expected),
    holdings_received: nonNegativeInt(row?.holdings_received),
    pricing_pages: nonNegativeInt(row?.pricing_pages),
  };
  if (Object.values(counts).some((count) => count === null)) return null;
  return {
    ...counts,
    complete:
      counts.funds_received === counts.funds_expected &&
      counts.holdings_received === counts.holdings_expected,
  };
}

export function formatBasketFund(row: Row): Row | null {
  const accountId =
    typeof row?.hotkey === "string" && ACCOUNT_HEX.test(row.hotkey)
      ? row.hotkey
      : null;
  // A fund without a usable account id names nothing; drop it rather than
  // serve a basket that cannot be attributed.
  if (accountId === null) return null;
  const provisional =
    row?.provisional == null
      ? null
      : Number(row.provisional) === 1
        ? true
        : Number(row.provisional) === 0
          ? false
          : null;
  const firstBlock = decimalTextOrNull(row?.first_block, U64_MAX);
  return {
    hotkey: hexToSs58(accountId),
    account_id: accountId,
    shares_atomic: decimalTextOrNull(row?.shares_atomic, U64_MAX),
    spot_nav_rao: decimalTextOrNull(row?.spot_nav_rao, U64_MAX),
    realizable_nav_rao: decimalTextOrNull(row?.realizable_nav_rao, U64_MAX),
    deposited_rao: decimalTextOrNull(row?.deposited_rao, U64_MAX),
    redeemed_rao: decimalTextOrNull(row?.redeemed_rao, U64_MAX),
    display_price_q64_bits: decimalTextOrNull(
      row?.display_price_q64_bits,
      U128_MAX,
    ),
    stake_price_q64_bits: decimalTextOrNull(
      row?.stake_price_q64_bits,
      U128_MAX,
    ),
    staker_twr_q64_bits: decimalTextOrNull(row?.staker_twr_q64_bits, U128_MAX),
    pending_entitlement_q64_bits: decimalTextOrNull(
      row?.pending_entitlement_q64_bits,
      U128_MAX,
    ),
    provisional,
    // A provisional baseline stores first_block='0', which is a placeholder
    // rather than a stamped block; serve it as null.
    first_block: firstBlock === "0" ? null : firstBlock,
    holdings_count: nonNegativeInt(row?.holdings_count),
    targets_count: nonNegativeInt(row?.targets_count),
  };
}

function formatHolding(row: Row): Row | null {
  const netuid = nonNegativeInt(row?.netuid);
  if (netuid === null || netuid > 65535) return null;
  return {
    netuid,
    quantity_atomic: decimalTextOrNull(row?.quantity_atomic, U64_MAX),
    quantity_unit:
      row?.quantity_unit === "rao" || row?.quantity_unit === "alpha_atomic"
        ? row.quantity_unit
        : null,
    spot_value_rao: decimalTextOrNull(row?.spot_value_rao, U64_MAX),
    realizable_value_rao: decimalTextOrNull(row?.realizable_value_rao, U64_MAX),
  };
}

function formatTarget(row: Row): Row | null {
  const netuid = nonNegativeInt(row?.netuid);
  const weight = nonNegativeInt(row?.weight);
  if (netuid === null || netuid > 65535 || weight === null || weight > 65535)
    return null;
  return { netuid, weight };
}

export function buildValidatorBaskets(
  loaded: { capture: Row | null; funds?: Row[] } | null,
): Row {
  const capture = formatBasketCapture(loaded?.capture ?? null);
  if (capture === null) {
    return { schema_version: 1, capture: null, fund_count: null, baskets: [] };
  }
  const baskets = (loaded?.funds ?? [])
    .map((row) => formatBasketFund(row))
    .filter((row): row is Row => row !== null);
  return { schema_version: 1, capture, fund_count: baskets.length, baskets };
}

export function buildValidatorBasket(
  loaded: {
    capture: Row | null;
    fund?: Row | null;
    holdings?: Row[];
    targets?: Row[];
  } | null,
  hotkey: string,
): Row {
  const capture = formatBasketCapture(loaded?.capture ?? null);
  if (capture === null) {
    return {
      schema_version: 1,
      hotkey,
      capture: null,
      basket: null,
      holdings: [],
      targets: [],
    };
  }
  const basket = loaded?.fund ? formatBasketFund(loaded.fund) : null;
  return {
    schema_version: 1,
    hotkey,
    capture,
    basket,
    holdings:
      basket === null
        ? []
        : (loaded?.holdings ?? [])
            .map((row) => formatHolding(row))
            .filter((row): row is Row => row !== null),
    targets:
      basket === null
        ? []
        : (loaded?.targets ?? [])
            .map((row) => formatTarget(row))
            .filter((row): row is Row => row !== null),
  };
}

// ── History and comparable returns (#12020) ────────────────────────────────
//
// One validator's hourly basket samples (market.basket_samples, migration
// 0078) and the 1d/7d/30d returns read off them. Every sample is the
// runtime's own value (BetaBasketRuntimeApi) at its capture block; a return
// is our arithmetic over two of them, so it is labelled reconstructed.
//
// A RETURN IS SERVED ONLY WHERE THE SAMPLES SUPPORT IT. Its end is the fund's
// newest sample; its baseline is the newest sample at or before end minus
// the window, and only within BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS of that
// target -- a gap or a short history is `insufficient_history`, never a
// shorter window passed off as the full one. Both ends must carry the same
// stamped first_block: a fund life is never stitched to the next one
// (`fund_life_changed`), and an unstamped (provisional) baseline names no
// life to compare (`unstamped_fund_life`). A zero or unread start mark leaves
// that return null; the other may still be served.
//
// THE ROOT STAKER'S RETURN IS READ OFF BasketRate, NOT BasketTwr. The runtime
// names BasketTwr its canonical staker series, but only an inline dividend
// mint compounds it: a deferred dividend's batched conversion
// (basket_flush.rs, deferred_dividends.rs) advances BasketRate and mints the
// shares without touching it, so a fund paid that way shows a flat TWR while
// its stakers earn. root_staker_return is the basket shares one staked TAO
// earned between the two samples, valued at the end's realizable NAV per
// share: (BasketRate_end - BasketRate_start) * nav_end / shares_end. The
// samples carry BasketRate as the pending-entitlement mark,
// staker_yield = (BasketRate - rate0) * spot_price, and rate0 is fixed for a
// fund life, so the difference is y_end/s_end - y_start/s_start exactly.

/** The longest window, thirty days of 7,200 blocks, plus the baseline
 * tolerance: the span the market store reads (pg-market's
 * BASKET_HISTORY_SPAN_BLOCKS, which tests/validator-basket-history.test.ts
 * pins to this one -- restated because the pg module stays out of the
 * request graphs that import this one). */
export const BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS = 600;
export const BASKET_HISTORY_SPAN_BLOCKS =
  30 * 7_200 + BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS;
/** A return's decimal places, rounded half away from zero. */
export const BASKET_RETURN_DECIMALS = 18;
/** The return arithmetic's version: bumped whenever a formula, the baseline
 * rule or the rounding changes, so two answers name the rule they share. */
export const BASKET_RETURN_METHODOLOGY_VERSION = 2;
/** The seconds root_staker_apy annualizes over: 365 days. */
export const BASKET_APY_YEAR_SECONDS = 365 * 86_400;
/** root_staker_apy's decimal places: an annualized float, not exact. */
export const BASKET_APY_DECIMALS = 12;

export const BASKET_RETURN_WINDOWS = [
  { window: "1d", blocks: 7_200 },
  { window: "7d", blocks: 50_400 },
  { window: "30d", blocks: 216_000 },
] as const;

export const VALIDATOR_BASKET_HISTORY_FIELD_SOURCES = {
  capture: { kind: "measured", storage: "System.BlockHash" },
  methodology: { kind: "reconstructed", storage: null },
  point_count: { kind: "reconstructed", storage: null },
  points: {
    kind: "measured",
    storage: "BetaBasketRuntimeApi.get_all_validator_baskets",
  },
  returns: { kind: "reconstructed", storage: null },
  coverage: { kind: "reconstructed", storage: null },
} as const satisfies FieldSources;

const BASKET_RETURN_METHODOLOGY = Object.freeze({
  version: BASKET_RETURN_METHODOLOGY_VERSION,
  span_blocks: BASKET_HISTORY_SPAN_BLOCKS,
  baseline_tolerance_blocks: BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS,
  return_decimals: BASKET_RETURN_DECIMALS,
});

type HistoryPoint = {
  block_number: string;
  observed_at: string | null;
  shares_atomic: string | null;
  spot_nav_rao: string | null;
  realizable_nav_rao: string | null;
  deposited_rao: string | null;
  redeemed_rao: string | null;
  display_price_q64_bits: string | null;
  stake_price_q64_bits: string | null;
  staker_twr_q64_bits: string | null;
  spot_price_q64_bits: string | null;
  pending_entitlement_q64_bits: string | null;
  first_block: string | null;
  provisional: boolean | null;
  trading_frozen: boolean | null;
  holdings_count: number | null;
};

function flag(value: unknown): boolean | null {
  if (value == null) return null;
  const n = Number(value);
  return n === 1 ? true : n === 0 ? false : null;
}

export function formatBasketHistoryPoint(row: Row): HistoryPoint | null {
  const block = decimalTextOrNull(row?.block_number, U64_MAX);
  // A sample with no block names no instant; drop it rather than chart it.
  if (block === null) return null;
  const firstBlock = decimalTextOrNull(row?.first_block, U64_MAX);
  return {
    block_number: block,
    observed_at: toIso(row?.observed_at_ms),
    shares_atomic: decimalTextOrNull(row?.shares_atomic, U64_MAX),
    spot_nav_rao: decimalTextOrNull(row?.spot_nav_rao, U64_MAX),
    realizable_nav_rao: decimalTextOrNull(row?.realizable_nav_rao, U64_MAX),
    deposited_rao: decimalTextOrNull(row?.deposited_rao, U64_MAX),
    redeemed_rao: decimalTextOrNull(row?.redeemed_rao, U64_MAX),
    display_price_q64_bits: decimalTextOrNull(
      row?.display_price_q64_bits,
      U128_MAX,
    ),
    stake_price_q64_bits: decimalTextOrNull(
      row?.stake_price_q64_bits,
      U128_MAX,
    ),
    staker_twr_q64_bits: decimalTextOrNull(row?.staker_twr_q64_bits, U128_MAX),
    spot_price_q64_bits: decimalTextOrNull(row?.spot_price_q64_bits, U128_MAX),
    pending_entitlement_q64_bits: decimalTextOrNull(
      row?.pending_entitlement_q64_bits,
      U128_MAX,
    ),
    // first_block '0' is the provisional baseline's placeholder, not a block.
    first_block: firstBlock === "0" ? null : firstBlock,
    provisional: flag(row?.provisional),
    trading_frozen: flag(row?.trading_frozen),
    holdings_count: nonNegativeInt(row?.holdings_count),
  };
}

/** end / start - 1 exactly, as a decimal string of BASKET_RETURN_DECIMALS
 * places rounded half away from zero; null when either mark is unread or
 * the start is zero (no ratio exists). */
export function basketReturn(
  endBits: string | null,
  startBits: string | null,
): string | null {
  if (endBits === null || startBits === null) return null;
  const start = BigInt(startBits);
  if (start === 0n) return null;
  return ratioText([BigInt(endBits) - start, start]);
}

/** numerator / denominator (denominator positive) as a decimal string of
 * BASKET_RETURN_DECIMALS places rounded half away from zero. */
export function ratioText([value, denominator]: [bigint, bigint]): string {
  const scale = 10n ** BigInt(BASKET_RETURN_DECIMALS);
  let numerator = value * scale;
  const negative = numerator < 0n;
  if (negative) numerator = -numerator;
  let quotient = numerator / denominator;
  if ((numerator % denominator) * 2n >= denominator) quotient += 1n;
  const whole = quotient / scale;
  const fraction = (quotient % scale)
    .toString()
    .padStart(BASKET_RETURN_DECIMALS, "0");
  return `${negative && quotient !== 0n ? "-" : ""}${whole}.${fraction}`;
}

/** The root staker's return between two samples of one fund life as an
 * exact ratio: the basket shares one staked rao earned between them
 * (BasketRate_end - BasketRate_start, read as y_end/s_end - y_start/s_start
 * off the pending-entitlement and raw spot marks) times the end's realizable
 * NAV per share. Null where a mark is unread or a divisor is zero. */
export function rootStakerRatio(
  start: HistoryPoint,
  end: HistoryPoint,
): [bigint, bigint] | null {
  const marks = [
    start.pending_entitlement_q64_bits,
    start.spot_price_q64_bits,
    end.pending_entitlement_q64_bits,
    end.spot_price_q64_bits,
    end.realizable_nav_rao,
    end.shares_atomic,
  ];
  if (marks.some((mark) => mark === null)) return null;
  const [y0, s0, y1, s1, nav, shares] = marks.map((mark) => BigInt(mark!));
  if (s0 === 0n || s1 === 0n || shares === 0n) return null;
  return [(y1 * s0 - y0 * s1) * nav, s1 * s0 * shares];
}

/** A return compounded to a year over the seconds between its samples,
 * (1 + r)^(year / seconds) - 1, as a decimal string of BASKET_APY_DECIMALS
 * places: a float, so not exact. Null without both times, a positive span,
 * or a finite answer. */
export function annualized(
  ratio: [bigint, bigint] | null,
  startAt: string | null,
  endAt: string | null,
): string | null {
  if (ratio === null || startAt === null || endAt === null) return null;
  const seconds = (Date.parse(endAt) - Date.parse(startAt)) / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const scale = 10n ** BigInt(BASKET_RETURN_DECIMALS);
  const r = Number((ratio[0] * scale) / ratio[1]) / Number(scale);
  if (!Number.isFinite(r) || r <= -1) return null;
  const apy = Math.pow(1 + r, BASKET_APY_YEAR_SECONDS / seconds) - 1;
  return Number.isFinite(apy) ? apy.toFixed(BASKET_APY_DECIMALS) : null;
}

function either(a: boolean | null, b: boolean | null): boolean | null {
  if (a === true || b === true) return true;
  return a === false && b === false ? false : null;
}

/** The rows a return reads: the two samples bracketing its period, and
 * the targets those samples answer for. */
type ReturnPeriod = {
  window: string;
  window_blocks: number;
  target_start_block: bigint | null;
  target_end_block: bigint | null;
  start: HistoryPoint | undefined;
  end: HistoryPoint | undefined;
  /** The end must lie within the tolerance of its target too (a custom or
   * benchmark end); a fixed window's end IS the fund's newest sample. */
  end_must_meet_target: boolean;
  /** No sample of this fund at all, which `no_samples` names apart from a
   * history that does not reach a target. */
  no_samples: boolean;
};

const TOLERANCE = BigInt(BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS);

/** One return over two samples under the methodology's rules: both within
 * the tolerance of their targets, one stamped fund life, exact ratios. */
function periodReturn(period: ReturnPeriod): Row {
  const { start, end } = period;
  const text = (block: bigint | null) =>
    block === null ? null : block.toString();
  const unserved = {
    window: period.window,
    window_blocks: period.window_blocks,
    target_start_block: text(period.target_start_block),
    target_end_block: text(period.target_end_block),
    start_block: null,
    start_observed_at: null,
    end_block: end?.block_number ?? null,
    end_observed_at: end?.observed_at ?? null,
    fund_first_block: end?.first_block ?? null,
    staker_twr_start_q64_bits: null,
    staker_twr_end_q64_bits: end?.staker_twr_q64_bits ?? null,
    display_price_start_q64_bits: null,
    display_price_end_q64_bits: end?.display_price_q64_bits ?? null,
    pending_entitlement_start_q64_bits: null,
    pending_entitlement_end_q64_bits: end?.pending_entitlement_q64_bits ?? null,
    staker_return: null,
    display_price_return: null,
    root_staker_return: null,
    root_staker_apy: null,
    provisional: end?.provisional ?? null,
  };
  if (end === undefined)
    return {
      ...unserved,
      status: period.no_samples ? "no_samples" : "insufficient_history",
    };
  const target = period.target_start_block;
  if (
    target === null ||
    target < 0n ||
    start === undefined ||
    BigInt(start.block_number) >= BigInt(end.block_number) ||
    // Each sample answers for its target from at or before it, never after
    // (the store's lookups guarantee it; the builder does not assume it).
    BigInt(start.block_number) > target ||
    target - BigInt(start.block_number) > TOLERANCE ||
    (period.end_must_meet_target &&
      period.target_end_block !== null &&
      (BigInt(end.block_number) > period.target_end_block ||
        period.target_end_block - BigInt(end.block_number) > TOLERANCE))
  )
    return { ...unserved, status: "insufficient_history" };
  const ends = {
    ...unserved,
    start_block: start.block_number,
    start_observed_at: start.observed_at,
    staker_twr_start_q64_bits: start.staker_twr_q64_bits,
    display_price_start_q64_bits: start.display_price_q64_bits,
    pending_entitlement_start_q64_bits: start.pending_entitlement_q64_bits,
    provisional: either(start.provisional, end.provisional),
  };
  if (start.first_block === null || end.first_block === null)
    return { ...ends, status: "unstamped_fund_life" };
  if (start.first_block !== end.first_block)
    return { ...ends, status: "fund_life_changed" };
  return {
    ...ends,
    status: "served",
    staker_return: basketReturn(
      end.staker_twr_q64_bits,
      start.staker_twr_q64_bits,
    ),
    display_price_return: basketReturn(
      end.display_price_q64_bits,
      start.display_price_q64_bits,
    ),
    ...rootStakerReturns(start, end),
  };
}

/** root_staker_return and root_staker_apy over two samples of one life. */
function rootStakerReturns(start: HistoryPoint, end: HistoryPoint): Row {
  const root = rootStakerRatio(start, end);
  return {
    root_staker_return: root === null ? null : ratioText(root),
    root_staker_apy: annualized(root, start.observed_at, end.observed_at),
  };
}

/** The newest point at or before `block`, in points ordered oldest first. */
function atOrBefore(
  points: readonly HistoryPoint[],
  block: bigint,
): HistoryPoint | undefined {
  let found: HistoryPoint | undefined;
  for (const point of points) {
    if (BigInt(point.block_number) > block) break;
    found = point;
  }
  return found;
}

function basketWindowReturn(
  points: readonly HistoryPoint[],
  spec: (typeof BASKET_RETURN_WINDOWS)[number],
): Row {
  const end = points.at(-1);
  const endBlock = end === undefined ? null : BigInt(end.block_number);
  const target = endBlock === null ? null : endBlock - BigInt(spec.blocks);
  return periodReturn({
    window: spec.window,
    window_blocks: spec.blocks,
    target_start_block: target,
    target_end_block: endBlock,
    start:
      target === null || target < 0n ? undefined : atOrBefore(points, target),
    end,
    end_must_meet_target: false,
    no_samples: end === undefined,
  });
}

/** A custom window (#12020): named target blocks, read through the two
 * samples the store looked up for them, under the same rules. `end` null is
 * the fund's newest sample. */
export type BasketReturnRange = { start: number; end: number | null };

/** A refused request parameter, as the routes' invalid_query names it. */
export type BasketQueryError = { parameter: string; message: string };

const isBlockNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/** An explicit null is an absent parameter: MCP clients send one for an
 * optional argument they leave unset. */
const absentIfNull = (value: unknown): unknown =>
  value === null ? undefined : value;

/** A history request's custom window, checked the same way for REST and
 * MCP (whose dispatch validates no schema): none without block_start, and a
 * start before its end. */
export function basketReturnRange(
  query: Readonly<Record<string, unknown>>,
): { range: BasketReturnRange | null } | { error: BasketQueryError } {
  const start = absentIfNull(query.block_start);
  const end = absentIfNull(query.block_end);
  if (start !== undefined && !isBlockNumber(start))
    return {
      error: {
        parameter: "block_start",
        message: "block_start must be a non-negative integer block height.",
      },
    };
  if (end !== undefined && !isBlockNumber(end))
    return {
      error: {
        parameter: "block_end",
        message: "block_end must be a non-negative integer block height.",
      },
    };
  if (start === undefined) {
    if (end === undefined) return { range: null };
    return {
      error: {
        parameter: "block_end",
        message:
          "block_end needs block_start: a custom window names its start target.",
      },
    };
  }
  if (end !== undefined && end <= start)
    return {
      error: {
        parameter: "block_start",
        message: "block_start must be earlier than block_end.",
      },
    };
  return { range: { start, end: end ?? null } };
}

function customWindowReturn(
  range: BasketReturnRange,
  looked: { start: Row | null; end: Row | null } | undefined,
  sampleCount: number | null,
): Row {
  const end = looked?.end ? formatBasketHistoryPoint(looked.end) : null;
  const start = looked?.start ? formatBasketHistoryPoint(looked.start) : null;
  const targetEnd =
    range.end === null
      ? end === null
        ? null
        : BigInt(end.block_number)
      : BigInt(range.end);
  const targetStart = BigInt(range.start);
  const blocks = targetEnd === null ? 0n : targetEnd - targetStart;
  return periodReturn({
    window: "custom",
    window_blocks: blocks > 0n ? Number(blocks) : 0,
    target_start_block: targetStart,
    target_end_block: targetEnd,
    start: start ?? undefined,
    end: end ?? undefined,
    end_must_meet_target: range.end !== null,
    no_samples: sampleCount === 0 || (sampleCount === null && !looked?.start),
  });
}

/** A hole in a history: consecutive samples further apart than a return's
 * baseline tolerance, so a window whose target falls inside one cannot be
 * served (pg-market's BASKET_GAP_THRESHOLD_BLOCKS, pinned to this). */
export const BASKET_GAP_THRESHOLD_BLOCKS =
  BASKET_RETURN_BASELINE_TOLERANCE_BLOCKS;

function formatGap(row: Row): Row | null {
  const after = decimalTextOrNull(row?.after_block, U64_MAX);
  const before = decimalTextOrNull(row?.before_block, U64_MAX);
  if (after === null || before === null || BigInt(before) <= BigInt(after))
    return null;
  return {
    after_block: after,
    before_block: before,
    gap_blocks: (BigInt(before) - BigInt(after)).toString(),
  };
}

/** One fund's coverage (#12020's backfill report, per fund): its oldest
 * sample ever, and over the points' span every life and every hole. */
function formatFundCoverage(
  coverage:
    | {
        from_block?: string | null;
        first?: Row | null;
        lives: Row[];
        gaps: Row[];
      }
    | undefined,
): Row | null {
  if (coverage === undefined) return null;
  const lives = coverage.lives
    .map((row) => {
      const first = decimalTextOrNull(row?.first_sample_block, U64_MAX);
      const last = decimalTextOrNull(row?.last_sample_block, U64_MAX);
      const count = nonNegativeInt(row?.sample_count);
      if (first === null || last === null || count === null) return null;
      const life = decimalTextOrNull(row?.first_block, U64_MAX);
      return {
        fund_first_block: life === "0" ? null : life,
        first_sample_block: first,
        first_observed_at: toIso(row?.first_observed_at_ms),
        last_sample_block: last,
        sample_count: count,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
  const gaps = coverage.gaps
    .map((row) => formatGap(row))
    .filter((row): row is Row => row !== null);
  // The store lists lives oldest first; the reach is read off the blocks
  // themselves rather than that order.
  type Life = (typeof lives)[number];
  const oldest = lives.reduce<Life | null>(
    (held, life) =>
      held === null ||
      BigInt(life.first_sample_block) < BigInt(held.first_sample_block)
        ? life
        : held,
    null,
  );
  const newest = lives.reduce<Life | null>(
    (held, life) =>
      held === null ||
      BigInt(life.last_sample_block) > BigInt(held.last_sample_block)
        ? life
        : held,
    null,
  );
  const first = decimalTextOrNull(coverage.first?.block_number, U64_MAX);
  return {
    gap_threshold_blocks: BASKET_GAP_THRESHOLD_BLOCKS,
    span_from_block: decimalTextOrNull(coverage.from_block, U64_MAX),
    sample_count: lives.reduce((sum, life) => sum + life.sample_count, 0),
    first_sample_block: first ?? oldest?.first_sample_block ?? null,
    first_sample_observed_at:
      first === null
        ? (oldest?.first_observed_at ?? null)
        : toIso(coverage.first?.observed_at_ms),
    newest_sample_block: newest?.last_sample_block ?? null,
    life_count: nonNegativeInt(coverage.lives[0]?.life_count) ?? lives.length,
    lives: lives.map((life) => ({
      fund_first_block: life.fund_first_block,
      first_sample_block: life.first_sample_block,
      last_sample_block: life.last_sample_block,
      sample_count: life.sample_count,
    })),
    gap_count: nonNegativeInt(coverage.gaps[0]?.gap_count) ?? gaps.length,
    largest_gap_blocks: decimalTextOrNull(
      coverage.gaps[0]?.largest_gap_blocks,
      U64_MAX,
    ),
    gaps,
  };
}

export function buildValidatorBasketHistory(
  loaded: {
    capture: Row | null;
    points?: Row[];
    coverage?: {
      from_block?: string | null;
      first?: Row | null;
      lives: Row[];
      gaps: Row[];
    };
    range?: { start: Row | null; end: Row | null };
  } | null,
  hotkey: string,
  range: BasketReturnRange | null = null,
): Row {
  const capture = formatBasketCapture(loaded?.capture ?? null);
  const base = {
    schema_version: 1,
    hotkey,
    methodology: { ...BASKET_RETURN_METHODOLOGY },
    field_sources: VALIDATOR_BASKET_HISTORY_FIELD_SOURCES,
  };
  if (capture === null) {
    return {
      ...base,
      capture: null,
      point_count: null,
      points: [],
      returns: [],
      coverage: null,
    };
  }
  const points = (loaded?.points ?? [])
    .map((row) => formatBasketHistoryPoint(row))
    .filter((row): row is HistoryPoint => row !== null)
    .sort((a, b) => {
      const d = BigInt(a.block_number) - BigInt(b.block_number);
      return d < 0n ? -1 : d > 0n ? 1 : 0;
    });
  const coverage = formatFundCoverage(loaded?.coverage);
  const fixed = BASKET_RETURN_WINDOWS.map((spec) =>
    basketWindowReturn(points, spec),
  );
  return {
    ...base,
    capture,
    point_count: points.length,
    points,
    returns:
      range === null
        ? fixed
        : [
            ...fixed,
            customWindowReturn(
              range,
              loaded?.range,
              (coverage?.sample_count as number | undefined) ?? null,
            ),
          ],
    coverage,
  };
}

/** One validator's basket history from the market store, the only store that
 * keeps one. No account id, no store, a misbound one or a failed read is the
 * decline (null). With a range, the store also looks up its two samples. */
export async function loadValidatorBasketHistory(
  env: unknown,
  accountHex: string | null,
  range: BasketReturnRange | null = null,
): Promise<{
  capture: Row;
  points: Row[];
  coverage?: {
    from_block: string | null;
    first: Row | null;
    lives: Row[];
    gaps: Row[];
  };
  range?: { start: Row | null; end: Row | null };
} | null> {
  const market = marketStore(env);
  if (!market || accountHex === null) return null;
  return readMarket(() =>
    range === null
      ? market.basketHistory(accountHex)
      : market.basketHistory(accountHex, range),
  );
}

// ── Shared benchmark periods (#12020) ──────────────────────────────────────
//
// GET /api/v1/chain/baskets/returns: every fund's return over ONE period --
// the same start and end sample blocks for all of them -- so two funds'
// numbers compare. The store samples every fund at every capture block, so a
// shared block is a real sample of each fund alive then; a fund not sampled
// at both is named, never given a shorter period. Ranking is explicit: served
// returns on stamped, non-provisional ends rank first, provisional ones after
// them (flagged), and a fund without a return never ranks.

export const BASKET_BENCHMARK_RANKINGS = [
  "root_staker_return",
  "staker_return",
  "display_price_return",
] as const;
export type BasketBenchmarkRanking = (typeof BASKET_BENCHMARK_RANKINGS)[number];

export type BasketBenchmarkRequest = {
  /** A fixed window before the end; null with a start block. */
  window: (typeof BASKET_RETURN_WINDOWS)[number]["window"] | null;
  blockStart: number | null;
  blockEnd: number | null;
  rankBy: BasketBenchmarkRanking;
};

export const BASKET_BENCHMARK_FIELD_SOURCES = {
  capture: { kind: "measured", storage: "System.BlockHash" },
  methodology: { kind: "reconstructed", storage: null },
  benchmark: { kind: "reconstructed", storage: null },
  fund_count: { kind: "reconstructed", storage: null },
  ranked_count: { kind: "reconstructed", storage: null },
  funds: { kind: "reconstructed", storage: null },
} as const satisfies FieldSources;

/** A benchmark request from the route's (or the tool's) parameters: a
 * fixed window (30d when nothing names the start) or a custom block_start,
 * never both; an optional block_end after the start; the ranked series. */
export function basketBenchmarkRequest(
  query: Readonly<Record<string, unknown>>,
): { request: BasketBenchmarkRequest } | { error: BasketQueryError } {
  const window = absentIfNull(query.window);
  const rankBy = absentIfNull(query.rank_by);
  const blockStart = absentIfNull(query.block_start);
  const blockEnd = absentIfNull(query.block_end);
  if (
    window !== undefined &&
    !BASKET_RETURN_WINDOWS.some((spec) => spec.window === window)
  )
    return {
      error: {
        parameter: "window",
        message: `window must be one of ${BASKET_RETURN_WINDOWS.map((spec) => spec.window).join(", ")}.`,
      },
    };
  if (
    rankBy !== undefined &&
    !BASKET_BENCHMARK_RANKINGS.includes(rankBy as BasketBenchmarkRanking)
  )
    return {
      error: {
        parameter: "rank_by",
        message:
          "rank_by must be root_staker_return, staker_return or display_price_return.",
      },
    };
  if (window !== undefined && blockStart !== undefined)
    return {
      error: {
        parameter: "window",
        message:
          "window and block_start each name the period's start; pass one.",
      },
    };
  // The end alone is a valid request here (a window before it), so the
  // range check reads it only beside a start.
  const checked = basketReturnRange({
    block_start: blockStart,
    block_end: blockStart === undefined ? undefined : blockEnd,
  });
  if ("error" in checked) return checked;
  if (blockEnd !== undefined && !isBlockNumber(blockEnd))
    return {
      error: {
        parameter: "block_end",
        message: "block_end must be a non-negative integer block height.",
      },
    };
  return {
    request: {
      window:
        checked.range === null
          ? ((window as BasketBenchmarkRequest["window"]) ?? "30d")
          : null,
      blockStart: checked.range?.start ?? null,
      blockEnd: (blockEnd as number | undefined) ?? null,
      rankBy:
        (rankBy as BasketBenchmarkRanking | undefined) ?? "root_staker_return",
    },
  };
}

/** The fixed window's blocks, or null for a custom start. */
export function benchmarkWindowBlocks(
  request: BasketBenchmarkRequest,
): number | null {
  if (request.window === null) return null;
  // The request's window is one of these by its type.
  return BASKET_RETURN_WINDOWS.find((spec) => spec.window === request.window)!
    .blocks;
}

/** a/b against c/d for positive denominators, exactly; a missing ratio
 * after a present one, and two missing ones equal. */
function compareRatio(
  a: [bigint, bigint] | null,
  b: [bigint, bigint] | null,
): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  const left = a[0] * b[1];
  const right = b[0] * a[1];
  return left > right ? -1 : left < right ? 1 : 0;
}

function ratio(
  end: string | null,
  start: string | null,
): [bigint, bigint] | null {
  if (end === null || start === null || BigInt(start) === 0n) return null;
  return [BigInt(end), BigInt(start)];
}

export function buildBasketBenchmark(
  loaded: {
    capture: Row | null;
    end_block?: string | null;
    start_block?: string | null;
    start_target?: string | null;
    rows: Row[];
  } | null,
  request: BasketBenchmarkRequest,
): Row {
  const capture = formatBasketCapture(loaded?.capture ?? null);
  const base = {
    schema_version: 1,
    methodology: { ...BASKET_RETURN_METHODOLOGY },
    rank_by: request.rankBy,
    field_sources: BASKET_BENCHMARK_FIELD_SOURCES,
  };
  if (loaded === null || capture === null) {
    return {
      ...base,
      capture: null,
      benchmark: null,
      fund_count: null,
      ranked_count: null,
      funds: [],
    };
  }
  const endBlock = decimalTextOrNull(loaded.end_block, U64_MAX);
  const startBlock = decimalTextOrNull(loaded.start_block, U64_MAX);
  const targetEnd =
    request.blockEnd === null
      ? BigInt(capture.finalized_block as string)
      : BigInt(request.blockEnd);
  const windowBlocks = benchmarkWindowBlocks(request);
  const targetStart =
    request.blockStart !== null
      ? BigInt(request.blockStart)
      : endBlock === null || windowBlocks === null
        ? null
        : BigInt(endBlock) - BigInt(windowBlocks);
  const byHotkey = new Map<
    string,
    { start?: HistoryPoint; end?: HistoryPoint }
  >();
  for (const row of loaded.rows) {
    const account =
      typeof row?.hotkey === "string" && ACCOUNT_HEX.test(row.hotkey)
        ? row.hotkey
        : null;
    const point = formatBasketHistoryPoint(row);
    if (account === null || point === null) continue;
    const entry = byHotkey.get(account) ?? {};
    if (point.block_number === endBlock) entry.end = point;
    else if (point.block_number === startBlock) entry.start = point;
    else continue;
    byHotkey.set(account, entry);
  }
  const anyEnd = [...byHotkey.values()].find((e) => e.end)?.end;
  const anyStart = [...byHotkey.values()].find((e) => e.start)?.start;
  // The period itself, judged the way one fund's window is.
  const period = periodReturn({
    window: request.window ?? "custom",
    // A custom start's blocks to the end; none when it starts at or past it.
    window_blocks:
      windowBlocks ??
      Number(
        targetStart !== null && targetEnd > targetStart
          ? targetEnd - targetStart
          : 0n,
      ),
    target_start_block: targetStart,
    target_end_block: targetEnd,
    start:
      startBlock === null
        ? undefined
        : (anyStart ?? ({ block_number: startBlock } as HistoryPoint)),
    end:
      endBlock === null
        ? undefined
        : (anyEnd ?? ({ block_number: endBlock } as HistoryPoint)),
    end_must_meet_target: request.blockEnd !== null,
    no_samples: endBlock === null && request.blockEnd === null,
  });
  // Only the period's own verdict on the blocks: its life checks are per fund.
  const status =
    period.status === "no_samples" || period.status === "insufficient_history"
      ? period.status
      : "served";
  const benchmark = {
    window: period.window,
    window_blocks: period.window_blocks,
    target_start_block: period.target_start_block,
    target_end_block: period.target_end_block,
    start_block: status === "served" ? startBlock : null,
    start_observed_at:
      status === "served" ? (anyStart?.observed_at ?? null) : null,
    end_block: endBlock,
    end_observed_at: anyEnd?.observed_at ?? null,
    status,
  };
  if (status !== "served") {
    return {
      ...base,
      capture,
      benchmark,
      fund_count: null,
      ranked_count: null,
      funds: [],
    };
  }
  type Entry = {
    account: string;
    row: Row;
    root: [bigint, bigint] | null;
    staker: [bigint, bigint] | null;
    holder: [bigint, bigint] | null;
  };
  const entries: Entry[] = [];
  for (const [account, { start, end }] of byHotkey) {
    const fund = periodReturn({
      window: benchmark.window as string,
      window_blocks: benchmark.window_blocks as number,
      target_start_block: targetStart,
      target_end_block: targetEnd,
      start,
      end,
      end_must_meet_target: false,
      no_samples: false,
    });
    const fundStatus =
      end === undefined
        ? "not_sampled_at_end"
        : start === undefined
          ? "not_sampled_at_start"
          : (fund.status as string);
    const served = fundStatus === "served";
    entries.push({
      account,
      root: served ? rootStakerRatio(start!, end!) : null,
      staker: served
        ? ratio(end!.staker_twr_q64_bits, start!.staker_twr_q64_bits)
        : null,
      holder: served
        ? ratio(end!.display_price_q64_bits, start!.display_price_q64_bits)
        : null,
      row: {
        rank: null,
        hotkey: hexToSs58(account),
        account_id: account,
        status: fundStatus,
        fund_first_block: (end ?? start)?.first_block ?? null,
        provisional: served
          ? fund.provisional
          : ((end ?? start)?.provisional ?? null),
        staker_twr_start_q64_bits: start?.staker_twr_q64_bits ?? null,
        staker_twr_end_q64_bits: end?.staker_twr_q64_bits ?? null,
        display_price_start_q64_bits: start?.display_price_q64_bits ?? null,
        display_price_end_q64_bits: end?.display_price_q64_bits ?? null,
        pending_entitlement_start_q64_bits:
          start?.pending_entitlement_q64_bits ?? null,
        pending_entitlement_end_q64_bits:
          end?.pending_entitlement_q64_bits ?? null,
        staker_return: served ? fund.staker_return : null,
        display_price_return: served ? fund.display_price_return : null,
        root_staker_return: served ? fund.root_staker_return : null,
        root_staker_apy: served ? fund.root_staker_apy : null,
      },
    });
  }
  // Tiers: a served return on non-provisional ends, then a provisional one,
  // then served with no return on the ranked series, then every fund not
  // served (by status). Within a tier the ranked series' ratio decides, then
  // the other series', then the account id.
  const series = (e: Entry, by: BasketBenchmarkRanking) =>
    by === "root_staker_return"
      ? e.root
      : by === "staker_return"
        ? e.staker
        : e.holder;
  const primary = (e: Entry) => series(e, request.rankBy);
  const secondary = (e: Entry) =>
    series(
      e,
      request.rankBy === "display_price_return"
        ? "staker_return"
        : "display_price_return",
    );
  const tier = (e: Entry) =>
    e.row.status !== "served"
      ? 3
      : primary(e) === null
        ? 2
        : e.row.provisional === false
          ? 0
          : 1;
  entries.sort(
    (a, b) =>
      tier(a) - tier(b) ||
      (tier(a) === 3
        ? String(a.row.status).localeCompare(String(b.row.status))
        : 0) ||
      compareRatio(primary(a), primary(b)) ||
      compareRatio(secondary(a), secondary(b)) ||
      // Accounts are the entries' keys, so two entries never tie here.
      Number(a.account > b.account) - Number(a.account < b.account),
  );
  let rank = 0;
  for (const entry of entries) {
    if (tier(entry) < 2) entry.row.rank = ++rank;
  }
  return {
    ...base,
    capture,
    benchmark,
    fund_count: entries.length,
    ranked_count: rank,
    funds: entries.map((entry) => entry.row),
  };
}

/** Every fund's marks at the shared period's blocks, from the market store.
 * No store, a misbound one or a failed read is the decline (null). */
export async function loadBasketBenchmark(
  env: unknown,
  request: BasketBenchmarkRequest,
): Promise<{
  capture: Row;
  end_block: string | null;
  start_block: string | null;
  start_target: string | null;
  rows: Row[];
} | null> {
  const market = marketStore(env);
  if (!market) return null;
  return readMarket(() =>
    market.basketBenchmark({
      blockEnd: request.blockEnd,
      blockStart: request.blockStart,
      windowBlocks: benchmarkWindowBlocks(request),
    }),
  );
}

// ── The store's backfill report (#12020) ───────────────────────────────────
//
// GET /api/v1/chain/baskets/coverage: how far the basket history reaches and
// where it has holes. The store's sampled blocks (one per capture, every
// fund at each) and the holes between them, and each fund at the newest
// capture with its first sample. One fund's own holes and lives are on its
// history route's `coverage`.

export const BASKET_COVERAGE_FIELD_SOURCES = {
  capture: { kind: "measured", storage: "System.BlockHash" },
  gap_threshold_blocks: { kind: "reconstructed", storage: null },
  store: { kind: "reconstructed", storage: null },
  fund_count: { kind: "reconstructed", storage: null },
  funds: { kind: "reconstructed", storage: null },
} as const satisfies FieldSources;

export function buildBasketCoverage(
  loaded: {
    capture: Row | null;
    store: Row | null;
    gaps: Row[];
    funds: Row[];
  } | null,
): Row {
  const capture = formatBasketCapture(loaded?.capture ?? null);
  const base = {
    schema_version: 1,
    gap_threshold_blocks: BASKET_GAP_THRESHOLD_BLOCKS,
    field_sources: BASKET_COVERAGE_FIELD_SOURCES,
  };
  if (loaded === null || capture === null) {
    return { ...base, capture: null, store: null, fund_count: null, funds: [] };
  }
  const raw = loaded.store;
  const first = decimalTextOrNull(raw?.first_sample_block, U64_MAX);
  const store =
    raw === null || first === null
      ? null
      : {
          first_sample_block: first,
          first_sample_observed_at: toIso(raw.first_sample_observed_at_ms),
          span_from_block: decimalTextOrNull(raw.span_from_block, U64_MAX),
          newest_sample_block: decimalTextOrNull(
            raw.newest_sample_block,
            U64_MAX,
          ),
          sample_block_count: nonNegativeInt(raw.sample_block_count),
          gap_count: nonNegativeInt(raw.gap_count),
          largest_gap_blocks: decimalTextOrNull(
            raw.largest_gap_blocks,
            U64_MAX,
          ),
          gaps: loaded.gaps
            .map((row) => formatGap(row))
            .filter((row): row is Row => row !== null),
        };
  const funds = loaded.funds
    .map((row) => {
      const account =
        typeof row?.hotkey === "string" && ACCOUNT_HEX.test(row.hotkey)
          ? row.hotkey
          : null;
      const firstSample = decimalTextOrNull(row?.first_sample_block, U64_MAX);
      if (account === null || firstSample === null) return null;
      const life = decimalTextOrNull(row?.fund_first_block, U64_MAX);
      return {
        hotkey: hexToSs58(account),
        account_id: account,
        first_sample_block: firstSample,
        first_sample_observed_at: toIso(row?.first_observed_at_ms),
        fund_first_block: life === "0" ? null : life,
      };
    })
    .filter((row): row is NonNullable<typeof row> => row !== null);
  return { ...base, capture, store, fund_count: funds.length, funds };
}

/** The basket store's coverage, from the market store; null declines. */
export async function loadBasketCoverage(env: unknown): Promise<{
  capture: Row;
  store: Row | null;
  gaps: Row[];
  funds: Row[];
} | null> {
  const market = marketStore(env);
  if (!market) return null;
  return readMarket(() => market.basketCoverage());
}

/** The capture-identity row the newest-capture SELECT produces, named so the
 * read is drift-covered. Bigint columns cross as text (::text casts). */
type BasketCaptureRow = {
  capture_id: string;
  finalized_block: string;
  finalized_block_hash: string;
  runtime_spec_version: number;
  decoder_version: string;
  accepted_at_ms: string | null;
};

/** One fund row of the funds SELECT, named so the read is drift-covered. */
type BasketFundRow = {
  hotkey: string;
  shares_atomic: string | null;
  spot_nav_rao: string | null;
  realizable_nav_rao: string | null;
  deposited_rao: string | null;
  redeemed_rao: string | null;
  display_price_q64_bits: string | null;
  stake_price_q64_bits: string | null;
  staker_twr_q64_bits: string | null;
  pending_entitlement_q64_bits: string | null;
  provisional: number;
  first_block: string | null;
  holdings_count: number;
  targets_count: number;
};

type BasketHoldingRow = {
  netuid: number;
  quantity_atomic: string | null;
  quantity_unit: string | null;
  spot_value_rao: string | null;
  realizable_value_rao: string | null;
};

type BasketTargetRow = { netuid: number; weight: number };

// The newest COMPLETED finney capture: completion receipts exist only for
// captures whose every child row was verified (migration 0021), so joining
// through them is what makes "newest" safe to serve. Heights compare as
// (digit count, text) -- the canonical decimal-text ordering every basket
// statement uses.
const CURRENT_CAPTURE_SQL =
  "SELECT c.capture_id, c.finalized_block, c.finalized_block_hash, " +
  "c.runtime_spec_version::int AS runtime_spec_version, c.decoder_version, " +
  "r.accepted_at_ms " +
  "FROM root_basket_captures c " +
  "JOIN root_basket_capture_completions r ON r.capture_id = c.capture_id " +
  "WHERE c.network = 'finney' " +
  "ORDER BY length(c.finalized_block) DESC, c.finalized_block DESC LIMIT 1";

const FUND_COLUMNS =
  "hotkey, shares_atomic, spot_nav_rao, realizable_nav_rao, deposited_rao, " +
  "redeemed_rao, display_price_q64_bits, stake_price_q64_bits, " +
  "staker_twr_q64_bits, pending_entitlement_q64_bits, " +
  "provisional::int AS provisional, first_block, " +
  "holdings_count::int AS holdings_count, targets_count::int AS targets_count";

/**
 * The newest completed capture with every fund, through the seam -- or null.
 *
 * Null for "no store bound" (today's deployed Workers), "no completed capture
 * yet" AND a failed read: all render as the same schema-stable decline,
 * because a caller cannot act differently on the three and an error body
 * would turn a degraded tier into a hard failure the sibling chain routes
 * never have.
 */
export async function loadValidatorBaskets(
  env: unknown,
): Promise<{ capture: Row; funds: Row[] } | null> {
  // The capture of v497's beta baskets in market.basket_samples (migration
  // 0078) wherever the market store is bound.
  const market = marketStore(env);
  if (market !== undefined) return market && readMarket(() => market.baskets());
  const store = selectedRootBasketStore(env);
  if (!store) return null;
  try {
    const capture =
      await store.read.first<BasketCaptureRow>(CURRENT_CAPTURE_SQL);
    if (!capture) return null;
    const funds = await store.read.query<BasketFundRow>(
      `SELECT ${FUND_COLUMNS} FROM root_basket_fund_snapshots ` +
        "WHERE capture_id = ? " +
        "ORDER BY length(spot_nav_rao) DESC, spot_nav_rao DESC, hotkey " +
        `LIMIT ${VALIDATOR_BASKETS_FUND_CAP}`,
      [capture.capture_id],
    );
    return { capture, funds };
  } catch (error) {
    console.error("root basket store read failed:", error);
    return null;
  }
}

/** One hotkey's basket at the newest completed capture -- same decline rules
 * as loadValidatorBaskets; `fund: null` with a capture is a measurement. */
export async function loadValidatorBasket(
  env: unknown,
  accountHex: string,
): Promise<{
  capture: Row;
  fund: Row | null;
  holdings: Row[];
  targets: Row[];
} | null> {
  const market = marketStore(env);
  if (market !== undefined)
    return market && readMarket(() => market.basket(accountHex));
  const store = selectedRootBasketStore(env);
  if (!store) return null;
  try {
    const capture =
      await store.read.first<BasketCaptureRow>(CURRENT_CAPTURE_SQL);
    if (!capture) return null;
    const fund = await store.read.first<BasketFundRow>(
      `SELECT ${FUND_COLUMNS} FROM root_basket_fund_snapshots ` +
        "WHERE capture_id = ? AND hotkey = ?",
      [capture.capture_id, accountHex],
    );
    if (!fund) return { capture, fund: null, holdings: [], targets: [] };
    // SEQUENTIAL, deliberately: each read through this seam is its own
    // admission-controlled transaction, so firing both at once can hit the
    // runtime's connection ceiling and turn a healthy store into a decline.
    const holdings = await store.read.query<BasketHoldingRow>(
      "SELECT netuid::int AS netuid, quantity_atomic, quantity_unit, " +
        "spot_value_rao, realizable_value_rao FROM root_basket_holdings " +
        "WHERE capture_id = ? AND hotkey = ? ORDER BY netuid",
      [capture.capture_id, accountHex],
    );
    const targets = await store.read.query<BasketTargetRow>(
      "SELECT netuid::int AS netuid, weight::int AS weight " +
        "FROM root_basket_targets " +
        "WHERE capture_id = ? AND hotkey = ? ORDER BY netuid",
      [capture.capture_id, accountHex],
    );
    return { capture, fund, holdings, targets };
  } catch (error) {
    console.error("root basket store read failed:", error);
    return null;
  }
}

// ── Funds by subnet (#12021) ────────────────────────────────────────────────
//
// GET /api/v1/subnets/{netuid}/baskets: the funds HOLDING a subnet and the
// funds TARGETING it, kept apart -- a holding is what a fund owns at the
// newest holdings capture, a target is the weight it is steering toward, and
// one is never inferred from the other. v497's funds hold no target weights,
// so `targeted` is a measured empty list. The holdings' block is served beside
// the basket capture's, since the two captures are separate generations.

function formatHeldFund(row: Row): Row | null {
  const accountId =
    typeof row?.hotkey === "string" && ACCOUNT_HEX.test(row.hotkey)
      ? row.hotkey
      : null;
  if (accountId === null) return null;
  return {
    hotkey: hexToSs58(accountId),
    account_id: accountId,
    quantity_atomic: decimalTextOrNull(row?.quantity_atomic, U64_MAX),
    quantity_unit:
      row?.quantity_unit === "rao" || row?.quantity_unit === "alpha_atomic"
        ? row.quantity_unit
        : null,
    spot_value_rao: decimalTextOrNull(row?.spot_value_rao, U64_MAX),
    realizable_value_rao: decimalTextOrNull(row?.realizable_value_rao, U64_MAX),
    fund_spot_nav_rao: decimalTextOrNull(row?.fund_spot_nav_rao, U64_MAX),
  };
}

function formatTargetingFund(row: Row): Row | null {
  const accountId =
    typeof row?.hotkey === "string" && ACCOUNT_HEX.test(row.hotkey)
      ? row.hotkey
      : null;
  const weight = nonNegativeInt(row?.weight);
  if (accountId === null || weight === null || weight > 65535) return null;
  return { hotkey: hexToSs58(accountId), account_id: accountId, weight };
}

export function buildSubnetBaskets(
  loaded: {
    capture: Row | null;
    holdings_block?: string | null;
    held?: Row[];
    targeted?: Row[];
  } | null,
  netuid: number,
): Row {
  const capture = formatBasketCapture(loaded?.capture ?? null);
  if (capture === null) {
    return {
      schema_version: 1,
      netuid,
      capture: null,
      holdings_block: null,
      held_count: null,
      held: [],
      target_count: null,
      targeted: [],
    };
  }
  const holdingsBlock = decimalTextOrNull(loaded?.holdings_block, U64_MAX);
  const held =
    holdingsBlock === null
      ? []
      : (loaded?.held ?? [])
          .map((row) => formatHeldFund(row))
          .filter((row): row is Row => row !== null);
  const targeted = (loaded?.targeted ?? [])
    .map((row) => formatTargetingFund(row))
    .filter((row): row is Row => row !== null);
  return {
    schema_version: 1,
    netuid,
    capture,
    holdings_block: holdingsBlock,
    held_count: holdingsBlock === null ? null : held.length,
    held,
    target_count: targeted.length,
    targeted,
  };
}

/** The funds holding and targeting one subnet, from the market store. No
 * store bound, a misbound one or a failed read is the decline (null). */
export async function loadSubnetBaskets(
  env: unknown,
  netuid: number,
): Promise<{
  capture: Row;
  holdings_block: string | null;
  held: Row[];
  targeted: Row[];
} | null> {
  const market = marketStore(env);
  if (!market) return null;
  return readMarket(() => market.subnetBaskets(netuid));
}
