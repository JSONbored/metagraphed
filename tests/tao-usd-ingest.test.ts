// Tests for the TAO/USD ingestion path (#8600, MET-7458): src/uniswap-v3.ts,
// src/tao-usd-observation.ts, src/tao-usd-ingest.ts.
//
// THE BATCH FIXTURE IS A REAL CAPTURE, not a hand-written approximation of
// one: the verbatim JSON-RPC response to the call plan this code builds --
// three pools' `observe([1800, 0])` plus their balances and the anchor's
// TWAP -- taken from Ethereum mainnet at block 26,550,702 on 2026-12-03.
// Typing plausible-looking words by hand would have tested the decoder against
// a belief about Uniswap's encoding rather than against Uniswap's encoding.
//
// The manipulation cases are built FROM that capture: a push is the real
// accumulators with a different tick charged for the seconds it was held, so
// what moves is exactly what a held price would move and nothing else.

import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  decodeAddress,
  decodeFirstWord,
  decodeObserveTickCumulatives,
  encodeBalanceOf,
  encodeObserve,
  meanTick,
  priceAtTick,
  scaleBalance,
  UNISWAP_V3_SELECTORS,
} from "../src/uniswap-v3.ts";
import {
  buildObservationCalls,
  decodeObservation,
  MIN_POOL_TVL_USD,
  TAO_POOLS,
  TOKENS,
  TWAP_WINDOW_SECONDS,
} from "../src/tao-usd-observation.ts";
import {
  buildIndexRow,
  buildObservationBatch,
  indexBatchResults,
  rowFromBatch,
} from "../src/tao-usd-ingest.ts";

const CAPTURE = JSON.parse(
  fs.readFileSync(
    path.join(process.cwd(), "tests/fixtures/tao-usd-twap-batch-26550702.json"),
    "utf8",
  ),
) as {
  block_number: number;
  timestamp_seconds: number;
  response: { jsonrpc: string; id: number; result?: string }[];
};
const LIVE_BATCH = CAPTURE.response;
const LIVE_BLOCK_NUMBER = CAPTURE.block_number;
const LIVE_TIMESTAMP_SECONDS = CAPTURE.timestamp_seconds;

const DEEP_POOL = "0x433a00819c771b33fa7223a5b3499b24fbcd1bbc";
const SECOND_POOL = "0x2982d3295a0e1a99e6e88ece0e93ffdfc5c761ae";
const USDC_POOL = "0xf763bb342eb3d23c02ccb86312422fe0c1c17e94";
const ALL_POOLS = [DEEP_POOL, SECOND_POOL, USDC_POOL];

/** A pool's real `observe` reply at the captured height, failing loudly if
 * the fixture stopped carrying one. */
const liveResults = () => indexBatchResults(LIVE_BATCH);
const observeOf = (address: string) =>
  liveResults().get(`${address}:observe`) as string;

/** `observe` return bytes for two accumulators, ABI-encoded as the pool does:
 * (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s). */
function observeResult(oldest: bigint, newest: bigint): string {
  const word = (n: bigint) =>
    (n < 0n ? (1n << 256n) + n : n).toString(16).padStart(64, "0");
  return (
    "0x" +
    word(64n) + // offset of the tick array
    word(160n) + // offset of the seconds-per-liquidity array
    word(2n) +
    word(oldest) +
    word(newest) +
    word(2n) +
    word(0n) +
    word(0n)
  );
}

/**
 * The real reply with `pushTicks` more charged for the last `heldSeconds` of
 * the window: what the accumulator reads after a price pushed that far was
 * held that long before the block being read.
 */
function pushed(address: string, pushTicks: number, heldSeconds: number) {
  const [oldest, newest] = decodeObserveTickCumulatives(observeOf(address))!;
  return observeResult(
    oldest,
    newest + BigInt(pushTicks) * BigInt(heldSeconds),
  );
}

describe("Uniswap v3 word decoding", () => {
  it("returns null rather than throwing for unreadable results", () => {
    // A reverted call returns "0x"; an unreachable node can return nothing.
    for (const bad of ["0x", "", "0xzz", null, undefined, 42, {}]) {
      expect(decodeFirstWord(bad)).toBeNull();
    }
  });

  it("rejects a word that is the right length but not hex", () => {
    // The length check alone would let this through and BigInt() would throw
    // on it — which is exactly the "never throws" promise being kept.
    expect(decodeFirstWord("0x" + "z".repeat(64))).toBeNull();
    expect(decodeFirstWord("0x" + "g".repeat(64))).toBeNull();
  });

  it("scales real balances without losing the integer part", () => {
    // ~591 WETH at 18 decimals is ~5.9e20 raw: the exact place a float divide
    // would start shedding digits.
    const results = liveResults();
    const weth = scaleBalance(
      decodeFirstWord(results.get(`${DEEP_POOL}:quote`)),
      18,
    );
    expect(weth).toBeCloseTo(590.9313068348273, 10);
    const wtao = scaleBalance(
      decodeFirstWord(results.get(`${DEEP_POOL}:wtao`)),
      9,
    );
    expect(wtao).toBeCloseTo(5499.798935393, 8);
  });

  it("returns null rather than Infinity when a balance overflows a double", () => {
    // An Infinity weight would take over the weighted median outright. The
    // ceiling is ~1e290, not ~1e308: the retained-precision scaling multiplies
    // by 1e18 before the conversion.
    expect(scaleBalance(10n ** 291n, 0)).toBeNull();
    expect(scaleBalance(10n ** 280n, 0)).toBeGreaterThan(0);
  });

  it("returns null for unusable balances or decimals", () => {
    expect(scaleBalance(null, 18)).toBeNull();
    expect(scaleBalance(-1n, 18)).toBeNull();
    expect(scaleBalance(1n, -1)).toBeNull();
    expect(scaleBalance(1n, 37)).toBeNull();
    expect(scaleBalance(1n, 1.5)).toBeNull();
    expect(scaleBalance(0n, 18)).toBe(0);
  });

  it("encodes balanceOf calldata lower-cased and left-padded", () => {
    // A checksummed address is valid input everywhere else in this codebase
    // and would produce calldata a node reads as a different account.
    const encoded = encodeBalanceOf(
      "0x433A00819C771b33FA7223a5B3499b24FBCd1bBC",
    );
    expect(encoded).toBe(
      "0x70a08231" +
        "000000000000000000000000433a00819c771b33fa7223a5b3499b24fbcd1bbc",
    );
    expect(encodeBalanceOf("433a00819c771b33fa7223a5b3499b24fbcd1bbc")).toBe(
      encoded,
    );
  });

  it("reads an address out of the low 20 bytes", () => {
    expect(
      decodeAddress(
        "0x000000000000000000000000c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
      ),
    ).toBe(TOKENS.weth.address);
    expect(decodeAddress("0x")).toBeNull();
  });
});

describe("the TWAP oracle read", () => {
  it("encodes observe([seconds, 0]) as one dynamic uint32 array", () => {
    expect(encodeObserve(1800)).toBe(
      UNISWAP_V3_SELECTORS.observe +
        (32).toString(16).padStart(64, "0") +
        (2).toString(16).padStart(64, "0") +
        (1800).toString(16).padStart(64, "0") +
        "0".repeat(64),
    );
    for (const bad of [0, -1, 1.5, 2 ** 32, NaN]) {
      expect(() => encodeObserve(bad)).toThrow(RangeError);
    }
  });

  it("decodes the two accumulators out of a real reply, signs included", () => {
    expect(decodeObserveTickCumulatives(observeOf(DEEP_POOL))).toEqual([
      22_250_097_865_584n,
      22_250_431_447_596n,
    ]);
    // The USDC pool's tick is negative, so its accumulators are too: read as
    // two's complement, not as a 2^256-sized positive number.
    expect(decodeObserveTickCumulatives(observeOf(USDC_POOL))).toEqual([
      -1_763_230_650_744n,
      -1_763_261_671_944n,
    ]);
  });

  it("refuses anything that is not two accumulators", () => {
    const real = observeOf(DEEP_POOL);
    for (const bad of [
      "0x",
      null,
      42,
      real.slice(0, -1), // not whole words
      real.slice(0, 2 + 64 * 4), // array runs past the data
      "0x" + "zz".repeat(32 * 8),
      // offset not word-aligned
      "0x" + (63).toString(16).padStart(64, "0") + real.slice(66),
      // an array of three
      "0x" +
        real.slice(2, 2 + 128) +
        (3).toString(16).padStart(64, "0") +
        real.slice(2 + 192),
    ]) {
      expect(decodeObserveTickCumulatives(bad)).toBeNull();
    }
  });

  it("reads a reply without its 0x prefix the same way", () => {
    const real = observeOf(DEEP_POOL);
    expect(decodeObserveTickCumulatives(real.slice(2))).toEqual(
      decodeObserveTickCumulatives(real),
    );
  });

  it("rounds the mean tick toward negative infinity, as OracleLibrary does", () => {
    expect(meanTick([0n, 1n], 1800)).toBe(0);
    expect(meanTick([0n, -1n], 1800)).toBe(-1);
    expect(meanTick([0n, -3600n], 1800)).toBe(-2);
    expect(meanTick([0n, -3601n], 1800)).toBe(-3);
    expect(meanTick([10n, 3610n], 1800)).toBe(2);
    expect(meanTick([0n, 887_273n * 1800n], 1800)).toBeNull();
    expect(meanTick([0n, 1n], 0)).toBeNull();
    expect(meanTick([0n, 1n], 1.5)).toBeNull();
  });

  it("prices a tick in the quote token, decimals corrected", () => {
    expect(priceAtTick(0, 18, 18)).toBe(1);
    // The captured USDC pool: wTAO (9) per USDC (6) at mean tick -17,234.
    expect(priceAtTick(-17_234, 9, 6)).toBeCloseTo(178.4737, 3);
    for (const [tick, d0, d1] of [
      [1.5, 9, 6],
      [0, -1, 6],
      [0, 9, 37],
    ]) {
      expect(priceAtTick(tick, d0, d1)).toBeNull();
    }
  });

  it("refuses a price that overflows to Infinity or underflows to zero", () => {
    // Far outside Uniswap's tick range, where 1.0001^tick leaves a double.
    expect(priceAtTick(10_000_000, 0, 0)).toBeNull();
    expect(priceAtTick(-10_000_000, 0, 0)).toBeNull();
  });
});

describe("the call plan", () => {
  it("asks for a TWAP and both balances per TAO pool, plus the anchor's TWAP", () => {
    const calls = buildObservationCalls();
    expect(calls).toHaveLength(1 + TAO_POOLS.length * 3);
    expect(calls[0].id).toBe("anchor:observe");
    for (const pool of TAO_POOLS) {
      for (const leg of ["observe", "wtao", "quote"]) {
        expect(calls.some((c) => c.id === `${pool.address}:${leg}`)).toBe(true);
      }
    }
    expect(TAO_POOLS.map((p) => p.address)).toEqual(ALL_POOLS);
  });

  it("reads no spot price at all: every price call is the 30-minute observe", () => {
    // `slot0` is what one block's trade sets. Its selector appearing anywhere
    // in the plan is the regression this pins.
    const window = encodeObserve(TWAP_WINDOW_SECONDS);
    expect(TWAP_WINDOW_SECONDS).toBe(1800);
    const priced = buildObservationCalls().filter(
      (c) => !c.data.startsWith("0x70a08231"),
    );
    expect(priced).toHaveLength(1 + TAO_POOLS.length);
    for (const call of priced) expect(call.data).toBe(window);
    for (const call of buildObservationCalls())
      expect(call.data.startsWith("0x3850c7bd")).toBe(false);
  });

  it("reads the USDC pool's quote balance from USDC, not WETH", () => {
    const quote = buildObservationCalls().find(
      (c) => c.id === `${USDC_POOL}:quote`,
    )!;
    expect(quote.to).toBe(TOKENS.usdc.address);
  });

  it("pins every call in the batch to one height", () => {
    const batch = buildObservationBatch("0x1951f6e");
    expect(batch).toHaveLength(buildObservationCalls().length);
    for (const entry of batch) {
      expect(entry.method).toBe("eth_call");
      expect(entry.params[1]).toBe("0x1951f6e");
    }
  });

  it("matches results by id, not by array position", () => {
    const shuffled = [...LIVE_BATCH].reverse();
    expect(indexBatchResults(shuffled)).toEqual(indexBatchResults(LIVE_BATCH));
  });

  it("drops entries carrying an error rather than binding undefined", () => {
    const withError = LIVE_BATCH.map((entry) =>
      entry.id === 2
        ? { jsonrpc: "2.0", id: 2, error: { code: -32000 } }
        : entry,
    );
    const results = indexBatchResults(withError);
    expect(results.has(`${DEEP_POOL}:wtao`)).toBe(false);
    expect(results.has(`${DEEP_POOL}:observe`)).toBe(true);
  });

  it("ignores malformed or out-of-range entries", () => {
    expect(indexBatchResults(null).size).toBe(0);
    expect(indexBatchResults({ error: "boom" }).size).toBe(0);
    expect(
      indexBatchResults([{ id: "x" }, { id: 1.5 }, { id: 99 }, null]).size,
    ).toBe(0);
  });
});

describe("decoding a real observation", () => {
  it("reproduces the live reading at block 26,550,702", () => {
    const observation = decodeObservation(liveResults());
    expect(observation.ethUsd).toBeCloseTo(1605.569, 2);
    expect(observation.rejected).toEqual([]);
    expect(observation.pools.map((p) => p.address)).toEqual(ALL_POOLS);
    const [deep, second, usdc] = observation.pools;
    expect(deep.usd_per_tao).toBeCloseTo(179.3504, 3);
    expect(deep.eth_per_tao).toBeCloseTo(0.1117052, 6);
    expect(second.usd_per_tao).toBeCloseTo(179.0457, 3);
    // Priced DIRECTLY: no anchor in its price, and no ETH ratio recorded.
    expect(usdc.usd_per_tao).toBeCloseTo(178.4737, 3);
    expect(usdc.eth_per_tao).toBeUndefined();
    expect(Math.round(deep.liquidity_usd)).toBe(1_935_172);
    expect(Math.round(second.liquidity_usd)).toBe(250_393);
    expect(Math.round(usdc.liquidity_usd)).toBe(893_620);
    for (const pool of observation.pools)
      expect(pool.liquidity_usd).toBeGreaterThanOrEqual(MIN_POOL_TVL_USD);
  });

  it("excludes a pool whose observe reverts OLD, and never prices it from spot", () => {
    // The real revert a pool returns when its buffer does not reach back the
    // window (captured on the 0.3% pool for a 60-day window at this height).
    const reverted = LIVE_BATCH.map((entry) =>
      entry.id === 4
        ? {
            jsonrpc: "2.0",
            id: 4,
            error: {
              code: 3,
              message: "execution reverted: OLD",
              data: "0x08c379a0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000034f4c440000000000000000000000000000000000000000000000000000000000",
            },
          }
        : entry,
    );
    const observation = decodeObservation(indexBatchResults(reverted));
    expect(observation.rejected).toEqual([
      { address: SECOND_POOL, reason: "twap_unavailable" },
    ]);
    // Its balances still read; nothing about them is turned into a price.
    expect(observation.pools.map((p) => p.address)).toEqual([
      DEEP_POOL,
      USDC_POOL,
    ]);
  });

  it("excludes a pool whose observe decodes to a tick no pool can hold", () => {
    // Well-formed bytes whose mean over the window is past tick 887,272: not
    // a pool's answer, so the pool is excluded rather than priced from it.
    const results = liveResults();
    results.set(`${SECOND_POOL}:observe`, observeResult(0n, 887_273n * 1800n));
    expect(decodeObservation(results).rejected).toEqual([
      { address: SECOND_POOL, reason: "twap_unavailable" },
    ]);
  });

  it("rejects a pool whose balances do not read", () => {
    const results = liveResults();
    results.delete(`${DEEP_POOL}:quote`);
    expect(decodeObservation(results).rejected).toEqual([
      { address: DEEP_POOL, reason: "balance_unreadable" },
    ]);
  });

  it("without the anchor, rejects both WETH pools but still reads the USDC pool", () => {
    const results = liveResults();
    results.delete("anchor:observe");
    const observation = decodeObservation(results);
    expect(observation.ethUsd).toBeNull();
    expect(observation.rejected).toEqual([
      { address: DEEP_POOL, reason: "anchor_unavailable" },
      { address: SECOND_POOL, reason: "anchor_unavailable" },
    ]);
    expect(observation.pools.map((p) => p.address)).toEqual([USDC_POOL]);
  });

  it("rejects a pool below the TVL floor and names why", () => {
    const dust = "0x" + 1n.toString(16).padStart(64, "0");
    const results = liveResults();
    results.set(`${DEEP_POOL}:wtao`, dust);
    results.set(`${DEEP_POOL}:quote`, dust);
    expect(decodeObservation(results).rejected).toEqual([
      { address: DEEP_POOL, reason: "below_tvl_floor" },
    ]);
  });

  it("returns a defined result for a wholly empty batch", () => {
    const observation = decodeObservation(new Map());
    expect(observation.ethUsd).toBeNull();
    expect(observation.pools).toEqual([]);
    expect(observation.rejected).toHaveLength(TAO_POOLS.length);
  });
});

/** The row for one set of results at the captured height. */
const rowOf = (results: Map<string, unknown>) =>
  buildIndexRow({
    observation: decodeObservation(results),
    blockNumber: LIVE_BLOCK_NUMBER,
    blockTimestampSeconds: LIVE_TIMESTAMP_SECONDS,
  })!;

describe("manipulation resistance (MET-7458)", () => {
  const live = () => rowOf(liveResults()).usd_per_tao!;

  it("a one-block spot push barely moves the index", () => {
    // +20% on the dominant pool (1,823 ticks), held for one 12 s block before
    // the read. A spot read would publish it whole; the 30-minute mean moves
    // by 12/1800 of it.
    const results = liveResults();
    results.set(`${DEEP_POOL}:observe`, pushed(DEEP_POOL, 1_823, 12));
    const moved = rowOf(results).usd_per_tao!;
    expect(Math.abs(moved / live() - 1)).toBeLessThan(0.0015);
    expect(Math.pow(1.0001, 1_823) - 1).toBeGreaterThan(0.199);
  });

  it("a push inside the block being read does not move it at all", () => {
    // The accumulator charges a tick for the seconds it was current: zero.
    const results = liveResults();
    results.set(`${DEEP_POOL}:observe`, pushed(DEEP_POOL, 1_823, 0));
    expect(rowOf(results).usd_per_tao).toBe(live());
  });

  it("the window is really read: a price held the whole window moves it fully", () => {
    // Guards the guard. If the decoder ignored the accumulators, the cases
    // above would pass on a constant.
    const results = liveResults();
    results.set(`${DEEP_POOL}:observe`, pushed(DEEP_POOL, 100, 1_800));
    expect(rowOf(results).usd_per_tao! / live()).toBeCloseTo(
      Math.pow(1.0001, 100),
      6,
    );
  });

  it("losing any one pool still prices", () => {
    for (const lost of ALL_POOLS) {
      const results = liveResults();
      results.delete(`${lost}:observe`);
      const row = rowOf(results);
      expect(row.price_basis, lost).toBe("wrapped_onchain_median");
      expect(row.pool_count, lost).toBe(2);
      expect(row.usd_per_tao, lost).toBeGreaterThan(0);
      expect(row.pools.find((p) => p.address === lost)).toEqual({
        address: lost,
        included: false,
        reason: "twap_unavailable",
      });
    }
  });

  it("losing two declines", () => {
    for (const kept of ALL_POOLS) {
      const results = liveResults();
      for (const lost of ALL_POOLS.filter((a) => a !== kept))
        results.delete(`${lost}:observe`);
      const row = rowOf(results);
      expect(row.usd_per_tao, kept).toBeNull();
      expect(row.price_basis, kept).toBe("insufficient_pools");
      expect(row.pools.find((p) => p.address === kept)?.reason).toBe(
        "below_quorum",
      );
    }
  });

  it("with three pools an outlier is rejected and the other two still price", () => {
    // The USDC pool's whole-window TWAP held 5% high: past the 2% band from
    // the median, which with three pools is a real pool's price.
    const results = liveResults();
    results.set(`${USDC_POOL}:observe`, pushed(USDC_POOL, 488, 1_800));
    const row = rowOf(results);
    expect(row.price_basis).toBe("wrapped_onchain_median");
    expect(row.pool_count).toBe(2);
    expect(row.pools.find((p) => p.address === USDC_POOL)).toMatchObject({
      included: false,
      reason: "outlier",
    });
    expect(row.usd_per_tao).toBe(live());
  });
});

describe("the stored row", () => {
  it("is built end to end from the real batch", () => {
    const row = rowFromBatch({
      blockNumber: LIVE_BLOCK_NUMBER,
      blockTimestampSeconds: LIVE_TIMESTAMP_SECONDS,
      response: LIVE_BATCH,
    })!;
    expect(row.block_number).toBe(LIVE_BLOCK_NUMBER);
    // The liquidity-weighted median: the 1% WETH pool carries 63% of it.
    expect(row.usd_per_tao).toBeCloseTo(179.3504, 3);
    expect(row.price_basis).toBe("wrapped_onchain_median");
    expect(row.pool_count).toBe(3);
    expect(row.eth_usd).toBeCloseTo(1605.569, 2);
    expect(row.pools.every((p) => p.included)).toBe(true);
    expect(row.pools.map((p) => p.usd_per_tao! > 0)).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("times the row by the block, never by the wall clock", () => {
    // Asserted against a deliberately OLD height: a live block's timestamp is
    // within seconds of `now`, so the real one would pass either way.
    const backfill = rowFromBatch({
      blockNumber: 20_000_000,
      blockTimestampSeconds: 1_500_000_000,
      response: LIVE_BATCH,
    })!;
    expect(backfill.observed_at).toBe(1_500_000_000_000);
    expect(backfill.observed_at).toBeLessThan(Date.now() - 86_400_000);
  });

  it("is byte-identical when the same height is ingested twice", () => {
    const once = rowFromBatch({
      blockNumber: LIVE_BLOCK_NUMBER,
      blockTimestampSeconds: LIVE_TIMESTAMP_SECONDS,
      response: LIVE_BATCH,
    });
    const twice = rowFromBatch({
      blockNumber: LIVE_BLOCK_NUMBER,
      blockTimestampSeconds: LIVE_TIMESTAMP_SECONDS,
      response: [...LIVE_BATCH].reverse(),
    });
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
  });

  it("records a pool once when a caller reports it twice", () => {
    const observation = decodeObservation(liveResults());
    const row = buildIndexRow({
      observation: {
        ...observation,
        rejected: [{ address: DEEP_POOL, reason: "twap_unavailable" }],
      },
      blockNumber: LIVE_BLOCK_NUMBER,
      blockTimestampSeconds: LIVE_TIMESTAMP_SECONDS,
    })!;
    expect(row.pools.filter((p) => p.address === DEEP_POOL)).toHaveLength(1);
    expect(row.pools.find((p) => p.address === DEEP_POOL)).toMatchObject({
      included: true,
      usd_per_tao: expect.any(Number),
      eth_per_tao: expect.any(Number),
    });
  });

  it("refuses to build a row without a usable height or timestamp", () => {
    const observation = decodeObservation(liveResults());
    for (const blockNumber of [0, -1, 1.5, NaN]) {
      expect(
        buildIndexRow({
          observation,
          blockNumber,
          blockTimestampSeconds: LIVE_TIMESTAMP_SECONDS,
        }),
      ).toBeNull();
    }
    for (const seconds of [0, -1, 1.5, NaN, Infinity]) {
      expect(
        buildIndexRow({
          observation,
          blockNumber: LIVE_BLOCK_NUMBER,
          blockTimestampSeconds: seconds,
        }),
      ).toBeNull();
    }
  });

  it("still writes a row when the anchor is gone, every pool accounted for", () => {
    // The USDC pool alone is one of three: below quorum, and said so.
    const results = liveResults();
    results.delete("anchor:observe");
    const row = rowOf(results);
    expect(row.usd_per_tao).toBeNull();
    expect(row.eth_usd).toBeNull();
    expect(row.price_basis).toBe("insufficient_pools");
    expect(row.pool_count).toBe(0);
    expect(
      Object.fromEntries(row.pools.map((p) => [p.address, p.reason])),
    ).toEqual({
      [USDC_POOL]: "below_quorum",
      [DEEP_POOL]: "anchor_unavailable",
      [SECOND_POOL]: "anchor_unavailable",
    });
  });

  it("holds the invariant the table's CHECK constraint enforces", () => {
    // "null iff insufficient_pools" — the DB refuses anything else.
    for (const response of [LIVE_BATCH, [], LIVE_BATCH.slice(0, 1)]) {
      const row = rowFromBatch({
        blockNumber: LIVE_BLOCK_NUMBER,
        blockTimestampSeconds: LIVE_TIMESTAMP_SECONDS,
        response,
      })!;
      expect(row.usd_per_tao === null).toBe(
        row.price_basis === "insufficient_pools",
      );
    }
  });
});
