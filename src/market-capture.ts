// Each subnet's market state, read from one finalized block's storage beside
// the gamma capture (src/chain-gamma-capture.ts) and written as
// market.pool_samples (migration 0074, ADR 0029 phase 4).
//
// THE SHAPES ARE v497's (opentensor/subtensor `pallets/subtensor/src/lib.rs`,
// `pallets/swap/src/pallet/mod.rs`, `pallets/alpha-assets/src/lib.rs`):
//
//   SubtensorModule.SubnetTAO        Identity(NetUid) -> TaoBalance (u64)
//   SubtensorModule.SubnetAlphaIn    Identity(NetUid) -> AlphaBalance (u64)
//   SubtensorModule.SubnetAlphaOut   Identity(NetUid) -> AlphaBalance (u64)
//   SubtensorModule.SubnetMovingPrice Identity(NetUid) -> I96F32 (i128 bits)
//   Swap.FeeRate                     Twox64Concat(NetUid) -> u16, default 33
//   Swap.BalancerTaoReservoir        Twox64Concat(NetUid) -> TaoBalance
//   Swap.BalancerAlphaReservoir      Twox64Concat(NetUid) -> AlphaBalance
//   AlphaAssets.TotalAlphaIssuance,  Twox64Concat(NetUid) -> AlphaBalance
//     AlphaBurned, AlphaRecycled
//
// and the spot price from the runtime itself, since the balancer's price
// depends on its weights: `SwapRuntimeApi_current_alpha_price_all`, a
// Vec<{ netuid: u16, price: u64 }> in rao per alpha (price times 10^9).
//
// Every map is a ValueQuery, so a key the block does not hold is the runtime's
// default and is captured as one; NULL is left for a value that does not
// decode, counted, never guessed.

import {
  bytesToHex,
  storageMapPrefix,
  twox64ConcatU16StorageKey,
} from "./twox-storage-key.ts";
import {
  decode,
  decoded,
  netuidSuffix,
  type Rpc,
  RPC_TIMEOUT_MS,
  storageAt,
} from "./chain-storage-read.ts";
import { chainRpc } from "./chain-rpc.ts";
import { rpcUrlForNetwork } from "./chain-network.ts";

/** One subnet's sampled market state; u64 values as decimal text. */
export interface PoolSample {
  netuid: number;
  tao_in: string | null;
  alpha_in: string | null;
  alpha_out: string | null;
  price: string | null;
  moving_price: string | null;
  balancer_tao: string | null;
  balancer_alpha: string | null;
  fee_rate: number | null;
  alpha_issuance: string | null;
  alpha_burned: string | null;
  alpha_recycled: string | null;
}

const identity = (item: string) =>
  bytesToHex(storageMapPrefix("SubtensorModule", item));
const POOL = Object.freeze({
  taoIn: identity("SubnetTAO"),
  alphaIn: identity("SubnetAlphaIn"),
  alphaOut: identity("SubnetAlphaOut"),
  movingPrice: identity("SubnetMovingPrice"),
});
const TWOX = Object.freeze([
  ["fee_rate", "Swap", "FeeRate"],
  ["balancer_tao", "Swap", "BalancerTaoReservoir"],
  ["balancer_alpha", "Swap", "BalancerAlphaReservoir"],
  ["alpha_issuance", "AlphaAssets", "TotalAlphaIssuance"],
  ["alpha_burned", "AlphaAssets", "AlphaBurned"],
  ["alpha_recycled", "AlphaAssets", "AlphaRecycled"],
] as const);
/** Swap's DefaultFeeRate: about 0.05%. */
const DEFAULT_FEE_RATE = 33;
const PRICE_API = "SwapRuntimeApi_current_alpha_price_all";

const u64 = (hex: string) => decode(hex, (s) => s.uint(8)).toString();
const u16 = (hex: string) => decode(hex, (s) => Number(s.uint(2)));

/**
 * A signed fixed-point number's exact decimal text: `bits` is the two's
 * complement of `width` bytes with `fraction` fractional bits. Every binary
 * fraction has a finite decimal, so nothing is rounded.
 */
export function fixedPointText(
  bits: bigint,
  width: number,
  fraction: number,
): string {
  const span = 1n << BigInt(width * 8);
  const signed = bits >= span >> 1n ? bits - span : bits;
  const negative = signed < 0n;
  const magnitude = negative ? -signed : signed;
  const whole = magnitude >> BigInt(fraction);
  const part = magnitude & ((1n << BigInt(fraction)) - 1n);
  // part / 2^f = part * 5^f / 10^f, an integer over a power of ten.
  const digits = (part * 5n ** BigInt(fraction))
    .toString()
    .padStart(fraction, "0")
    .replace(/0+$/, "");
  const text = digits ? `${whole}.${digits}` : `${whole}`;
  return negative && magnitude !== 0n ? `-${text}` : text;
}

/** SubnetMovingPrice: an I96F32, sixteen bytes little-endian. */
export const decodeI96F32 = (hex: string) =>
  decode(hex, (s) => fixedPointText(s.uint(16), 16, 32));

/** The runtime's spot prices: rao per alpha, by netuid. */
export function decodeSubnetPrices(hex: string): Map<number, string> {
  return decode(hex, (s) => {
    const out = new Map<number, string>();
    const count = s.length(65_536);
    for (let i = 0; i < count; i += 1) {
      const netuid = Number(s.uint(2));
      out.set(netuid, s.uint(8).toString());
    }
    return out;
  });
}

/**
 * Every listed subnet's pool, balancer and alpha ledger at `at`. Throws on an
 * RPC failure (the caller reports it); a value that does not decode is NULL
 * and counted in `miss`.
 */
export async function loadPoolSamples(
  rpc: Rpc,
  at: string,
  netuids: readonly number[],
  miss: { undecoded: number },
): Promise<PoolSample[]> {
  const twox = (item: (typeof TWOX)[number], netuid: number) =>
    twox64ConcatU16StorageKey(item[1], item[2], netuid).toLowerCase();
  const keys = [
    ...Object.values(POOL).flatMap((prefix) =>
      netuids.map((n) => prefix + netuidSuffix(n)),
    ),
    ...TWOX.flatMap((item) => netuids.map((n) => twox(item, n))),
  ];
  const values = await storageAt(rpc, keys, at);
  const priceHex = await rpc("state_call", [PRICE_API, "0x", at]);
  const prices =
    typeof priceHex === "string"
      ? decoded(priceHex, decodeSubnetPrices, miss)
      : null;
  if (typeof priceHex !== "string") miss.undecoded += 1;

  const held = <T>(
    key: string,
    read: (hex: string) => T,
    fallback: T,
  ): T | null => {
    const value = values.get(key.toLowerCase());
    return value === undefined ? fallback : decoded(value, read, miss);
  };
  return netuids.map((netuid) => {
    const at = (prefix: string) => prefix + netuidSuffix(netuid);
    const ledger = (index: number) => held(twox(TWOX[index], netuid), u64, "0");
    return {
      netuid,
      tao_in: held(at(POOL.taoIn), u64, "0"),
      alpha_in: held(at(POOL.alphaIn), u64, "0"),
      alpha_out: held(at(POOL.alphaOut), u64, "0"),
      // A subnet the runtime does not price (none it lists) is unknown, not 0.
      price: prices?.get(netuid) ?? null,
      moving_price: held(at(POOL.movingPrice), decodeI96F32, "0"),
      fee_rate: held(twox(TWOX[0], netuid), u16, DEFAULT_FEE_RATE),
      balancer_tao: ledger(1),
      balancer_alpha: ledger(2),
      alpha_issuance: ledger(3),
      alpha_burned: ledger(4),
      alpha_recycled: ledger(5),
    };
  });
}

const TAO_USD_PRICE = bytesToHex(
  storageMapPrefix("SubtensorModule", "TaoUsdPrice"),
);

/**
 * The oracle's TaoUsdPrice storage at the block before `block`, from an
 * archive endpoint: the anchor the feed build folds an accepted price from
 * where no feed it holds has one yet (src/pg-market.ts). "none" is a block
 * before the first feed; null is a read that did not answer whole.
 */
export function taoUsdAnchorReader(rpc: Rpc) {
  return async (
    block: number,
  ): Promise<
    { fedAt: number; feed: string; accepted: string } | "none" | null
  > => {
    if (!Number.isSafeInteger(block) || block < 1) return null;
    try {
      const hash = await rpc("chain_getBlockHash", [block - 1]);
      if (typeof hash !== "string") return null;
      const value = await rpc("state_getStorage", [TAO_USD_PRICE, hash]);
      if (value === null) return "none";
      if (typeof value !== "string") return null;
      return decode(value, (s) => ({
        accepted: s.uint(8).toString(),
        feed: s.uint(8).toString(),
        fedAt: Number(s.uint(8)),
      }));
    } catch {
      return null;
    }
  };
}

/** The anchor reader over the deployment's archive endpoint
 * (CHAIN_HEAD_RPC_URL), mainnet's public archive when none is set. */
export function taoUsdArchiveAnchor(env: { CHAIN_HEAD_RPC_URL?: string }) {
  const url = env.CHAIN_HEAD_RPC_URL || rpcUrlForNetwork("mainnet");
  return taoUsdAnchorReader((method, params) =>
    chainRpc(url, method, params, { timeoutMs: RPC_TIMEOUT_MS }),
  );
}
