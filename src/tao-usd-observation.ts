// #8600: turn one batch of Ethereum `eth_call` results into an index reading.
// MET-7458: three pools, read as 30-minute TWAPs.
//
// Everything here is pure. The Worker in workers/data-api.ts owns the two HTTP
// requests (a block height, then one batch pinned to it) and the Postgres
// write; this module owns which calls to make and what the answers mean, so
// both are testable without a network or a database.
//
// PINNED TO A HEIGHT, WHICH IS WHY IT IS IDEMPOTENT. Every call in a tick is
// made at one block number, and `observed_at` is that block's own timestamp
// rather than the wall clock. Re-running a tick therefore produces a row
// identical in both unique-constraint columns, so the ON CONFLICT in the
// ingestion path is a real no-op and not a race with a differing timestamp.
// It is also what makes the reading reproducible by a third party, which is
// ADR 0025 decision 5's whole point.
//
// A CALL PLAN, NOT A POSITIONAL BATCH. JSON-RPC batch responses may come back
// in any order, and a decoder that trusts array position is one reordering
// proxy away from pricing wTAO with a USDC balance. Each call carries an id
// and the decoder matches on it.

import {
  decodeFirstWord,
  decodeObserveTickCumulatives,
  encodeBalanceOf,
  encodeObserve,
  meanTick,
  priceAtTick,
  scaleBalance,
} from "./uniswap-v3.ts";
import type { PoolReading } from "./tao-usd-index.ts";

/** ERC-20s this index reads. Addresses are canonical mainnet, lower-cased. */
export const TOKENS = {
  wtao: {
    address: "0x77e06c9eccf2e797fd462a92b6d7642ef85b0a44",
    decimals: 9,
  },
  weth: {
    address: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
    decimals: 18,
  },
  usdc: {
    address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
    decimals: 6,
  },
} as const;

/**
 * The anchor leg. USDC is token0 and WETH is token1 — Uniswap v3 orders a
 * pool's tokens by address, and 0xa0b8… sorts below 0xc02a…, so this ordering
 * is fixed for the life of the pool rather than a convention we chose.
 */
export const WETH_USDC_POOL = {
  address: "0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640",
  fee: 500,
} as const;

/**
 * The TAO leg: three pools, two quoted in WETH and one directly in USDC
 * (ADR 0025 amendment, MET-7458). wTAO (0x77e0…) sorts below both WETH
 * (0xc02a…) and USDC (0xa0b8…), so wTAO is token0 in every one and the pool's
 * own price is the quote token per wTAO.
 *
 * The USDC pool is priced DIRECTLY in USD, without the ETH anchor. Measured
 * 2026-12-03 it held $897,944 TVL, $25,849 of in-range depth per 2% move and
 * $211k of 24h volume, priced 0.54% from the composed index -- the thinness
 * that kept USDC pools out on 2026-07-31 ($81k/day for all three combined) no
 * longer describes it. A direct leg is also the one source that does not
 * share the anchor's failure mode.
 */
export const TAO_POOLS = [
  {
    address: "0x433a00819c771b33fa7223a5b3499b24fbcd1bbc",
    fee: 10_000,
    quote: "weth",
  },
  {
    address: "0x2982d3295a0e1a99e6e88ece0e93ffdfc5c761ae",
    fee: 3_000,
    quote: "weth",
  },
  {
    address: "0xf763bb342eb3d23c02ccb86312422fe0c1c17e94",
    fee: 10_000,
    quote: "usdc",
  },
] as const;

/** ADR 0025 criterion 2b: a pool below this TVL does not qualify. */
export const MIN_POOL_TVL_USD = 250_000;

/**
 * The window every price is averaged over: 30 minutes of each pool's own
 * oracle, the anchor included (ADR 0025 amendment, MET-7458).
 *
 * Chosen against the ring buffers measured 2026-12-03. A pool writes at most
 * one observation a block, so 1,800 s needs at most 151. The anchor holds 723
 * and the USDC pool 300, so they always cover the window. The WETH pools hold
 * 60 and 128, against at most 16 and 11 writing blocks in any 150 over 30 h.
 * A pool that cannot answer the whole window is excluded as `twap_unavailable`.
 * It is never priced from spot, and no shorter window is substituted.
 */
export const TWAP_WINDOW_SECONDS = 1_800;

/** One `eth_call` to make, tagged so the decoder never trusts array order. */
export interface ObservationCall {
  id: string;
  to: string;
  data: string;
}

const OBSERVE = encodeObserve(TWAP_WINDOW_SECONDS);

/**
 * Every call one observation needs: the anchor pool's TWAP, and each TAO
 * pool's TWAP plus both token balances (the TVL that becomes its weight).
 * No `slot0`: a spot read is what one block's trade can set.
 */
export function buildObservationCalls(): ObservationCall[] {
  const calls: ObservationCall[] = [
    { id: "anchor:observe", to: WETH_USDC_POOL.address, data: OBSERVE },
  ];
  for (const pool of TAO_POOLS) {
    calls.push({
      id: `${pool.address}:observe`,
      to: pool.address,
      data: OBSERVE,
    });
    calls.push({
      id: `${pool.address}:wtao`,
      to: TOKENS.wtao.address,
      data: encodeBalanceOf(pool.address),
    });
    calls.push({
      id: `${pool.address}:quote`,
      to: TOKENS[pool.quote].address,
      data: encodeBalanceOf(pool.address),
    });
  }
  return calls;
}

export interface Observation {
  /** ETH priced in USD, the anchor's TWAP. Null if it did not read. */
  ethUsd: number | null;
  /** Pools that read cleanly and clear the TVL floor. */
  pools: PoolReading[];
  /** Pools that read but did not qualify, and why — never silently dropped. */
  rejected: { address: string; reason: string }[];
}

/** A pool's TWAP, token1 per token0, or null when the window is not covered. */
function twap(
  result: unknown,
  decimals0: number,
  decimals1: number,
): number | null {
  const cumulatives = decodeObserveTickCumulatives(result);
  if (cumulatives === null) return null;
  const tick = meanTick(cumulatives, TWAP_WINDOW_SECONDS);
  return tick === null ? null : priceAtTick(tick, decimals0, decimals1);
}

/**
 * Decode one batch into pool readings.
 *
 * `results` maps a call id to that call's raw `eth_call` result. A missing or
 * unreadable entry costs its own pool and nothing else: requirement 4(a) is
 * that one failing read must not fail the run, and the natural way to honour
 * that is for every read to be independently optional here rather than for the
 * caller to wrap the whole batch in a try.
 *
 * A reverted `observe` -- the pool's buffer does not reach back the window --
 * arrives as a missing entry and excludes the pool as `twap_unavailable`.
 */
export function decodeObservation(
  results: ReadonlyMap<string, unknown>,
): Observation {
  const rejected: { address: string; reason: string }[] = [];

  // USDC per WETH. The anchor quotes token1-per-token0 = WETH per USDC, so
  // the leg we want is its reciprocal.
  const wethPerUsdc = twap(
    results.get("anchor:observe"),
    TOKENS.usdc.decimals,
    TOKENS.weth.decimals,
  );
  const ethUsd = wethPerUsdc !== null ? 1 / wethPerUsdc : null;

  const pools: PoolReading[] = [];
  for (const pool of TAO_POOLS) {
    const quote = TOKENS[pool.quote];
    // Quote token per wTAO over the window.
    const quotePerTao = twap(
      results.get(`${pool.address}:observe`),
      TOKENS.wtao.decimals,
      quote.decimals,
    );
    if (quotePerTao === null) {
      rejected.push({ address: pool.address, reason: "twap_unavailable" });
      continue;
    }

    const taoBalance = scaleBalance(
      decodeFirstWord(results.get(`${pool.address}:wtao`)),
      TOKENS.wtao.decimals,
    );
    const quoteBalance = scaleBalance(
      decodeFirstWord(results.get(`${pool.address}:quote`)),
      quote.decimals,
    );
    if (taoBalance === null || quoteBalance === null) {
      rejected.push({ address: pool.address, reason: "balance_unreadable" });
      continue;
    }

    // USD per quote token: 1 for USDC (the anchor's own assumption), the
    // anchor's TWAP for WETH. Without the anchor a WETH pool has no USD to
    // price in or to compare against the floor, so it is rejected on that
    // basis rather than admitted on an unchecked one; the USDC pool does not
    // depend on it.
    const usdPerQuote = pool.quote === "usdc" ? 1 : ethUsd;
    if (usdPerQuote === null) {
      rejected.push({ address: pool.address, reason: "anchor_unavailable" });
      continue;
    }

    // TVL both sides, valued by the pool's OWN averaged ratio and then in USD.
    // Not circular: nothing here uses the index being computed.
    const liquidityUsd =
      (taoBalance * quotePerTao + quoteBalance) * usdPerQuote;
    if (!(liquidityUsd >= MIN_POOL_TVL_USD)) {
      rejected.push({ address: pool.address, reason: "below_tvl_floor" });
      continue;
    }

    pools.push({
      address: pool.address,
      usd_per_tao: quotePerTao * usdPerQuote,
      liquidity_usd: liquidityUsd,
      // The pool's own ratio, kept for a WETH pool so the composition stays
      // checkable against the published anchor.
      ...(pool.quote === "weth" ? { eth_per_tao: quotePerTao } : {}),
    });
  }

  return { ethUsd, pools, rejected };
}
