// #8600: decode Uniswap v3 pool reads. Pure — no transport, no addresses.
//
// Since MET-7458 a price comes from the pool's TWAP oracle (`observe`, below),
// never from `slot0`'s spot sqrtPriceX96: one block's trade sets a spot price.
// Balances are still read as raw ERC-20 words and scaled IN BIGINT down to a
// retained precision before the one float conversion, since an 18-decimal
// balance is routinely ~10^22 raw -- past what a double holds exactly.

/** Digits retained through the single integer division. */
const PRECISION = 10n ** 18n;

/** `eth_call` selectors. Keccak prefixes of the ABI signatures. */
export const UNISWAP_V3_SELECTORS = {
  /** `token0()` */
  token0: "0x0dfe1681",
  /** `token1()` */
  token1: "0xd21220a7",
  /** `observe(uint32[] secondsAgos)` -- the pool's own TWAP oracle. */
  observe: "0x883bdbfd",
} as const;

/** `balanceOf(address)` on the ERC-20s, for pool TVL. */
export const ERC20_BALANCE_OF_SELECTOR = "0x70a08231";

/**
 * `balanceOf(address)` calldata for `holder`.
 *
 * Addresses are left-padded to a full 32-byte word and lower-cased: an
 * EIP-55 checksummed address is a valid input everywhere else in this codebase
 * and would produce calldata a node reads as a different (zero) account.
 */
export function encodeBalanceOf(holder: string): string {
  const bare = holder.startsWith("0x") ? holder.slice(2) : holder;
  return ERC20_BALANCE_OF_SELECTOR + bare.toLowerCase().padStart(64, "0");
}

/**
 * The first 32-byte word of an `eth_call` result, as a bigint.
 *
 * Returns null rather than throwing for anything that is not a readable word —
 * a reverted call returns `0x`, and an unreachable node can return null
 * outright. Both mean "no reading", which the caller turns into an excluded
 * pool rather than a fabricated price.
 */
export function decodeFirstWord(result: unknown): bigint | null {
  if (typeof result !== "string") return null;
  const hex = result.startsWith("0x") ? result.slice(2) : result;
  if (hex.length < 64) return null;
  const word = hex.slice(0, 64);
  if (!/^[0-9a-fA-F]{64}$/.test(word)) return null;
  return BigInt("0x" + word);
}

/** The address in the low 20 bytes of a returned word. Lower-cased. */
export function decodeAddress(result: unknown): string | null {
  const word = decodeFirstWord(result);
  if (word === null) return null;
  const hex = (word & ((1n << 160n) - 1n)).toString(16).padStart(40, "0");
  return "0x" + hex;
}

/** A raw on-chain balance as a human-scaled float. Null if unreadable. */
export function scaleBalance(
  raw: bigint | null,
  decimals: number,
): number | null {
  if (raw === null || raw < 0n) return null;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  // Divide in bigint down to PRECISION digits first, so a WETH balance (18
  // decimals, routinely 10^22 raw) does not lose its integer part to a float.
  const scaled = (raw * PRECISION) / 10n ** BigInt(decimals);
  const value = Number(scaled) / Number(PRECISION);
  return Number.isFinite(value) ? value : null;
}

// --- The pool's TWAP oracle (MET-7458) --------------------------------------
//
// `observe(secondsAgos)` returns the pool's tick accumulator at each requested
// age. The difference between two of them, divided by the seconds between,
// is the time-weighted mean tick over that window -- Uniswap's own
// OracleLibrary.consult, done here off-chain. A spot read (`slot0`) is the
// price at the end of the last block, which one block's trade can set; the
// mean over a window moves only as much as a price HELD against arbitrage for
// part of that window, and a push inside the block being read contributes
// nothing at all, because the accumulator charges a tick for the seconds it
// was current.
//
// A pool whose ring buffer does not reach back the whole window reverts the
// call ("OLD"). That is never answered with spot: the caller excludes the
// pool, which is what keeps the window a guarantee rather than a hope.

const UINT256 = 1n << 256n;
const INT256_MIN = 1n << 255n;

/** `observe([secondsAgo, 0])` calldata: the window's start and its end, now. */
export function encodeObserve(secondsAgo: number): string {
  if (!Number.isInteger(secondsAgo) || secondsAgo <= 0 || secondsAgo >= 2 ** 32)
    throw new RangeError("secondsAgo must be a positive uint32");
  const word = (n: number | bigint) => BigInt(n).toString(16).padStart(64, "0");
  return (
    UNISWAP_V3_SELECTORS.observe +
    word(32) + // offset of the array
    word(2) + // its length
    word(secondsAgo) +
    word(0)
  );
}

/**
 * The two tick accumulators `observe([a, 0])` returned, oldest first, or null.
 *
 * The return is `(int56[] tickCumulatives, uint160[] ...)`: two dynamic
 * arrays, so the first word is the OFFSET of the tick array, not its data.
 * Anything that does not decode to exactly two signed words is null -- a
 * reverted call (`0x`) included.
 */
export function decodeObserveTickCumulatives(
  result: unknown,
): [bigint, bigint] | null {
  if (typeof result !== "string") return null;
  const hex = result.startsWith("0x") ? result.slice(2) : result;
  if (hex.length % 64 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const words: bigint[] = [];
  for (let i = 0; i < hex.length; i += 64)
    words.push(BigInt("0x" + hex.slice(i, i + 64)));
  if (words.length < 2) return null;
  const offset = words[0];
  if (offset % 32n !== 0n) return null;
  const at = Number(offset / 32n);
  if (!Number.isSafeInteger(at) || at + 2 >= words.length) return null;
  if (words[at] !== 2n) return null;
  const signed = (w: bigint) => (w >= INT256_MIN ? w - UINT256 : w);
  return [signed(words[at + 1]), signed(words[at + 2])];
}

/**
 * The window's arithmetic mean tick, rounded toward negative infinity exactly
 * as OracleLibrary.consult rounds it, so this reads the tick the pool's own
 * library would.
 */
export function meanTick(
  cumulatives: readonly [bigint, bigint],
  seconds: number,
): number | null {
  if (!Number.isInteger(seconds) || seconds <= 0) return null;
  const span = BigInt(seconds);
  const delta = cumulatives[1] - cumulatives[0];
  let tick = delta / span;
  if (delta < 0n && delta % span !== 0n) tick -= 1n;
  // Uniswap's tick range; anything outside it is not a pool's answer.
  if (tick < -887272n || tick > 887272n) return null;
  return Number(tick);
}

/**
 * Price of token0 in token1 at a tick: 1.0001^tick, corrected for decimals.
 *
 * A tick is a 1 bp step, so this is the TWAP to the nearest basis point --
 * well inside the 2% outlier band the index judges pools by.
 */
export function priceAtTick(
  tick: number,
  decimals0: number,
  decimals1: number,
): number | null {
  if (!Number.isInteger(tick)) return null;
  if (!Number.isInteger(decimals0) || decimals0 < 0 || decimals0 > 36)
    return null;
  if (!Number.isInteger(decimals1) || decimals1 < 0 || decimals1 > 36)
    return null;
  const price = Math.pow(1.0001, tick) * Math.pow(10, decimals0 - decimals1);
  return Number.isFinite(price) && price > 0 ? price : null;
}
