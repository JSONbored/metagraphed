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
//   Swap.FeeRate                     Twox64Concat(NetUid) -> u16, default
//                                      Swap.DefaultFeeRateStore, itself 33
//                                      until the chain sets it (spec 601)
//   Swap.BalancerTaoReservoir        Twox64Concat(NetUid) -> TaoBalance
//   Swap.BalancerAlphaReservoir      Twox64Concat(NetUid) -> AlphaBalance
//   AlphaAssets.TotalAlphaIssuance,  Twox64Concat(NetUid) -> AlphaBalance
//     AlphaBurned, AlphaRecycled
//   SubtensorModule.Burn             Identity(NetUid) -> TaoBalance
//   SubtensorModule.SubnetworkN      Identity(NetUid) -> u16
//   SubtensorModule.NetworksAdded    Identity(NetUid) -> bool
//   SubtensorModule.MechanismCountCurrent  Twox64Concat(NetUid) -> u8
//   SubtensorModule.MechanismEmissionSplit Twox64Concat(NetUid)
//                                      -> Option<Vec<u16>>
//
// and the spot price from the runtime itself, since the balancer's price
// depends on its weights: `SwapRuntimeApi_current_alpha_price_all`, a
// Vec<{ netuid: u16, price: u64 }> in rao per alpha (price times 10^9).
//
// Every map is a ValueQuery, so a key the block does not hold is the runtime's
// default and is captured as one; NULL is left for a value that does not
// decode, counted, never guessed. The items of ABSENCE_KEPT also name
// themselves in `absent_items` where the block holds no key, because a reader
// must tell the runtime's default from a stored value.

import {
  bytesToHex,
  storageMapPrefix,
  twox64ConcatU16StorageKey,
} from "./twox-storage-key.ts";
import {
  decode,
  decoded,
  enumerate,
  hexBytes,
  netuidAt,
  netuidSuffix,
  type Rpc,
  RPC_TIMEOUT_MS,
  storageAt,
} from "./chain-storage-read.ts";
import { encodeAccountId32 } from "./ss58.ts";
import { chainRpc } from "./chain-rpc.ts";
import { rpcUrlForNetwork } from "./chain-network.ts";
import { PRICE_REFERENCE_MODES } from "../schemas-src/market-sync.ts";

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
  // Migration 0078's columns.
  volume: string | null;
  tao_in_emission: string | null;
  alpha_in_emission: string | null;
  alpha_out_emission: string | null;
  excess_tao: string | null;
  root_sell_tao: string | null;
  protocol_alpha: string | null;
  tao_flow: string | null;
  protocol_flow: string | null;
  ema_tao_flow: string | null;
  ema_tao_flow_block: string | null;
  ema_protocol_flow: string | null;
  ema_protocol_flow_block: string | null;
  pending_server_emission: string | null;
  pending_validator_emission: string | null;
  pending_root_alpha_divs: string | null;
  pending_owner_cut: string | null;
  owner_cut_accrued: string | null;
  miner_burned: string | null;
  root_prop: string | null;
  fast_moving_price: string | null;
  locked: string | null;
  recycled_for_registration: string | null;
  balancer_quote: string | null;
  scrap_alpha: string | null;
  // Migration 0143's columns.
  burn: string | null;
  slots: number | null;
  network_added: boolean | null;
  mechanism_count: number | null;
  /** One part of 65,535 for each mechanism, as stored. */
  mechanism_split: number[] | null;
  /** The items of ABSENCE_KEPT the block held no key for; null in a sample
   * that did not record it. */
  absent_items: string[] | null;
}

const u64 = (hex: string) => decode(hex, (s) => s.uint(8)).toString();
const u128 = (hex: string) => decode(hex, (s) => s.uint(16)).toString();
const u16 = (hex: string) => decode(hex, (s) => Number(s.uint(2)));
const u8 = (hex: string) => decode(hex, (s) => Number(s.uint(1)));
const u16List = (hex: string) =>
  decode(hex, (s) =>
    Array.from({ length: s.length(256) }, () => Number(s.uint(2))),
  );
const i64 = (hex: string) =>
  decode(hex, (s) => BigInt.asIntN(64, s.uint(8))).toString();
const bool = (hex: string) => decode(hex, (s) => s.bool());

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

/** An unsigned fixed-point number's exact decimal text. */
function unsignedFixedText(bits: bigint, fraction: number): string {
  // Widen by a byte so the top bit never reads as a sign.
  return fixedPointText(bits, 17, fraction);
}

/** SubnetMovingPrice: an I96F32, sixteen bytes little-endian. */
export const decodeI96F32 = (hex: string) =>
  decode(hex, (s) => fixedPointText(s.uint(16), 16, 32));
/** MinerBurned, RootProp: U96F32. */
export const decodeU96F32 = (hex: string) =>
  decode(hex, (s) => unsignedFixedText(s.uint(16), 32));
/** SubnetFastMovingPrice, the beta marks: U64F64. */
export const decodeU64F64 = (hex: string) =>
  decode(hex, (s) => unsignedFixedText(s.uint(16), 64));
/** SubnetEmaTaoFlow, SubnetEmaProtocolFlow: (u64 block, I64F64 ema). */
export const decodeEmaFlow = (hex: string) =>
  decode(hex, (s) => {
    const block = s.uint(8).toString();
    return { block, ema: fixedPointText(s.uint(16), 16, 64) };
  });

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

type Scalar = string | number | boolean | number[];
type Column = Exclude<
  keyof PoolSample,
  | "netuid"
  | "price"
  | "ema_tao_flow"
  | "ema_tao_flow_block"
  | "ema_protocol_flow"
  | "ema_protocol_flow_block"
  | "absent_items"
>;

/** One per-subnet storage item: its column, where it lives, how it decodes
 * and the runtime's own default where the block holds no key. */
interface PoolItem {
  column: Column;
  pallet: string;
  item: string;
  hasher: "identity" | "twox";
  read: (hex: string) => Scalar;
  /** The ValueQuery default; null for an OptionQuery, whose absence is no
   * value. */
  fallback: Scalar | null;
}

const ZERO = "0";
const subtensor = (
  column: Column,
  item: string,
  read: (hex: string) => Scalar = u64,
  fallback: Scalar | null = ZERO,
): PoolItem => ({
  column,
  pallet: "SubtensorModule",
  item,
  hasher: "identity",
  read,
  fallback,
});
const twox = (
  column: Column,
  pallet: string,
  item: string,
  read: (hex: string) => Scalar = u64,
  fallback: Scalar | null = ZERO,
): PoolItem => ({ column, pallet, item, hasher: "twox", read, fallback });

/** Every per-subnet item of the phase's pallets (spec 497). */
const POOL_ITEMS: readonly PoolItem[] = Object.freeze([
  subtensor("tao_in", "SubnetTAO"),
  subtensor("alpha_in", "SubnetAlphaIn"),
  subtensor("alpha_out", "SubnetAlphaOut"),
  subtensor("moving_price", "SubnetMovingPrice", decodeI96F32),
  subtensor("volume", "SubnetVolume", u128),
  subtensor("tao_in_emission", "SubnetTaoInEmission"),
  subtensor("alpha_in_emission", "SubnetAlphaInEmission"),
  subtensor("alpha_out_emission", "SubnetAlphaOutEmission"),
  subtensor("excess_tao", "SubnetExcessTao"),
  subtensor("root_sell_tao", "SubnetRootSellTao"),
  subtensor("protocol_alpha", "SubnetProtocolAlpha"),
  subtensor("tao_flow", "SubnetTaoFlow", i64),
  subtensor("protocol_flow", "SubnetProtocolFlow", i64),
  subtensor("pending_server_emission", "PendingServerEmission"),
  subtensor("pending_validator_emission", "PendingValidatorEmission"),
  subtensor("pending_root_alpha_divs", "PendingRootAlphaDivs"),
  subtensor("pending_owner_cut", "PendingOwnerCut"),
  subtensor("owner_cut_accrued", "SubnetOwnerCutAccrued"),
  subtensor("miner_burned", "MinerBurned", decodeU96F32),
  subtensor("root_prop", "RootProp", decodeU96F32),
  subtensor("fast_moving_price", "SubnetFastMovingPrice", decodeU64F64, null),
  subtensor("locked", "SubnetLocked"),
  subtensor("recycled_for_registration", "RAORecycledForRegistration"),
  // A subnet with no rate of its own pays the chain-wide default, read beside
  // the samples; this 33 (about 0.05%) is what that default is until the
  // chain stores one. Its default balancer is an even
  // quote weight (Perquintill 1/2).
  twox("fee_rate", "Swap", "FeeRate", u16, 33),
  twox("balancer_tao", "Swap", "BalancerTaoReservoir"),
  twox("balancer_alpha", "Swap", "BalancerAlphaReservoir"),
  twox("balancer_quote", "Swap", "SwapBalancer", u64, "500000000000000000"),
  twox("scrap_alpha", "Swap", "ScrapReservoirAlpha"),
  twox("alpha_issuance", "AlphaAssets", "TotalAlphaIssuance"),
  twox("alpha_burned", "AlphaAssets", "AlphaBurned"),
  twox("alpha_recycled", "AlphaAssets", "AlphaRecycled"),
  // Burn's default is runtime configuration, so an absent one is no value.
  subtensor("burn", "Burn", u64, null),
  subtensor("slots", "SubnetworkN", u16, 0),
  subtensor("network_added", "NetworksAdded", bool, false),
  twox("mechanism_count", "SubtensorModule", "MechanismCountCurrent", u8, null),
  twox(
    "mechanism_split",
    "SubtensorModule",
    "MechanismEmissionSplit",
    u16List,
    null,
  ),
]);
/** The items whose absence a sample records (migration 0143). */
const ABSENCE_KEPT: ReadonlySet<Column> = new Set<Column>([
  "alpha_out_emission",
  "burn",
  "mechanism_count",
  "mechanism_split",
]);
const EMA = Object.freeze([
  ["ema_tao_flow", "SubnetEmaTaoFlow"],
  ["ema_protocol_flow", "SubnetEmaProtocolFlow"],
] as const);
const PRICE_API = "SwapRuntimeApi_current_alpha_price_all";
/** The swap fee of every subnet with no FeeRate of its own (spec 601): the
 * runtime's `effective_fee_rate`. */
const DEFAULT_FEE_KEY = bytesToHex(
  storageMapPrefix("Swap", "DefaultFeeRateStore"),
);

function itemKey(item: PoolItem | { item: string }, netuid: number): string {
  if ("hasher" in item && item.hasher === "twox")
    return twox64ConcatU16StorageKey(
      item.pallet,
      item.item,
      netuid,
    ).toLowerCase();
  return (
    bytesToHex(storageMapPrefix("SubtensorModule", item.item)) +
    netuidSuffix(netuid)
  );
}

/**
 * Every listed subnet's pool, emissions, flows, balancer and alpha ledger at
 * `at`. Throws on an RPC failure (the caller reports it); a value that does
 * not decode is NULL and counted in `miss`.
 */
export async function loadPoolSamples(
  rpc: Rpc,
  at: string,
  netuids: readonly number[],
  miss: { undecoded: number },
): Promise<PoolSample[]> {
  const keys = [
    ...POOL_ITEMS.flatMap((item) => netuids.map((n) => itemKey(item, n))),
    ...EMA.flatMap(([, item]) => netuids.map((n) => itemKey({ item }, n))),
    DEFAULT_FEE_KEY,
  ];
  const values = await storageAt(rpc, keys, at);
  const priceHex = await rpc("state_call", [PRICE_API, "0x", at]);
  const prices =
    typeof priceHex === "string"
      ? decoded(priceHex, decodeSubnetPrices, miss)
      : null;
  if (typeof priceHex !== "string") miss.undecoded += 1;
  const defaultFeeHex = values.get(DEFAULT_FEE_KEY.toLowerCase());
  const defaultFee =
    defaultFeeHex === undefined ? undefined : decoded(defaultFeeHex, u16, miss);

  return netuids.map((netuid) => {
    // A subnet the runtime does not price (none it lists) is unknown, not 0.
    const sample = {
      netuid,
      price: prices?.get(netuid) ?? null,
    } as PoolSample;
    const items: Record<Column, Scalar | null> = sample;
    const absent: string[] = [];
    for (const item of POOL_ITEMS) {
      const value = values.get(itemKey(item, netuid).toLowerCase());
      const fallback =
        item.column === "fee_rate" && defaultFee !== undefined
          ? defaultFee
          : item.fallback;
      items[item.column] =
        value === undefined ? fallback : decoded(value, item.read, miss);
      if (value === undefined && ABSENCE_KEPT.has(item.column))
        absent.push(item.column);
    }
    sample.absent_items = absent;
    for (const [column, item] of EMA) {
      const value = values.get(itemKey({ item }, netuid).toLowerCase());
      const ema =
        value === undefined ? null : decoded(value, decodeEmaFlow, miss);
      sample[column] = ema?.ema ?? null;
      sample[`${column}_block`] = ema?.block ?? null;
    }
    return sample;
  });
}

/** The chain's economics at one block (market.chain_samples, 0078), with
 * the block's hash and runtime spec. */
export interface ChainSample {
  block_hash: string;
  spec_version: number | null;
  total_issuance: string | null;
  total_stake: string | null;
  block_emission: string | null;
  tao_weight: string | null;
  moving_alpha: string | null;
  root_basket_nav: string | null;
  bag_index: string | null;
  stake_index: string | null;
  basket_trading_enabled: boolean | null;
  // Migration 0081: what registering a subnet costs.
  network_registration_cost: string | null;
  network_min_lock_cost: string | null;
  network_last_lock_cost: string | null;
  network_lock_reduction_interval: string | null;
  // Migration 0088: flow, emission-gate, basket-trading and lease parameters.
  tao_flow_cutoff: string | null;
  flow_norm_exponent: string | null;
  flow_ema_smoothing_factor: string | null;
  emission_bar_rank: string | null;
  subnet_emission_weights_rate_limit: string | null;
  tao_in_refund_deployment_block: string | null;
  basket_trade_max_slippage_bps: string | null;
  basket_trade_refill_blocks: string | null;
  basket_trade_price_reference_mode: string | null;
  next_subnet_lease_id: string | null;
  // Migration 0143: the active subnets, root included.
  total_networks: string | null;
}

const priceReferenceMode = (hex: string) =>
  decode(hex, (s) => PRICE_REFERENCE_MODES[s.variant(2)]);
const u16Text = (hex: string) => decode(hex, (s) => s.uint(2).toString());
const u32Text = (hex: string) => decode(hex, (s) => s.uint(4).toString());
/** TaoFlowCutoff: an I64F64, exact. */
const decodeI64F64 = (hex: string) =>
  decode(hex, (s) => fixedPointText(s.uint(16), 16, 64));

const GLOBALS: readonly (readonly [
  keyof ChainSample,
  string,
  (hex: string) => string | boolean,
])[] = Object.freeze([
  ["total_issuance", "TotalIssuance", u64],
  ["total_stake", "TotalStake", u64],
  ["block_emission", "BlockEmission", u64],
  ["tao_weight", "TaoWeight", u64],
  ["moving_alpha", "SubnetMovingAlpha", decodeI96F32],
  ["basket_trading_enabled", "BasketTradingEnabled", bool],
  ["network_min_lock_cost", "NetworkMinLockCost", u64],
  ["network_last_lock_cost", "NetworkLastLockCost", u64],
  ["network_lock_reduction_interval", "NetworkLockReductionInterval", u64],
  ["tao_flow_cutoff", "TaoFlowCutoff", decodeI64F64],
  ["flow_norm_exponent", "FlowNormExponent", decodeU64F64],
  ["flow_ema_smoothing_factor", "FlowEmaSmoothingFactor", u64],
  ["emission_bar_rank", "EmissionBarRank", u16Text],
  ["subnet_emission_weights_rate_limit", "SubnetEmissionWeightsRateLimit", u64],
  ["tao_in_refund_deployment_block", "TaoInRefundDeploymentBlock", u64],
  ["basket_trade_max_slippage_bps", "BasketTradeMaxSlippageBps", u16Text],
  ["basket_trade_refill_blocks", "BasketTradeRefillBlocks", u64],
  [
    "basket_trade_price_reference_mode",
    "BasketTradePriceReferenceMode",
    priceReferenceMode,
  ],
  ["next_subnet_lease_id", "NextSubnetLeaseId", u32Text],
  ["total_networks", "TotalNetworks", u16Text],
]);

/** The StorageValues that are counters, with their ValueQuery default: a
 * block that holds none has counted nothing, which is a measured 0, not an
 * unknown. NextSubnetLeaseId is ConstU32<0>, the leases ever opened. */
const COUNTER_DEFAULTS: ReadonlyMap<keyof ChainSample, string> = new Map([
  ["next_subnet_lease_id", "0"],
]);

/** A runtime API call's SCALE answer at `at`, decoded; null (counted) when it
 * does not answer or decode. */
async function runtimeCall<T>(
  rpc: Rpc,
  method: string,
  args: string,
  at: string,
  read: (hex: string) => T,
  miss: { undecoded: number },
): Promise<T | null> {
  const hex = await rpc("state_call", [method, args, at]);
  if (typeof hex !== "string") {
    miss.undecoded += 1;
    return null;
  }
  return decoded(hex, read, miss);
}

/** The chain-wide sample: the economics StorageValues (NULL where the block
 * holds none, since their defaults are runtime configuration, except the
 * NextSubnetLeaseId counter, whose default 0 is a count: no lease ever
 * opened) and the beta baskets' chain-wide marks. */
export async function loadChainSample(
  rpc: Rpc,
  at: string,
  miss: { undecoded: number },
): Promise<ChainSample> {
  const keys = GLOBALS.map(([, item]) =>
    bytesToHex(storageMapPrefix("SubtensorModule", item)),
  );
  const values = await storageAt(rpc, keys, at);
  const version = (await rpc("state_getRuntimeVersion", [at])) as {
    specVersion?: unknown;
  } | null;
  const globals = new Map<keyof ChainSample, string | boolean | null>();
  GLOBALS.forEach(([column, , read], index) => {
    const value = values.get(keys[index].toLowerCase());
    globals.set(
      column,
      value === undefined
        ? (COUNTER_DEFAULTS.get(column) ?? null)
        : decoded(value, read, miss),
    );
  });
  const text = (column: keyof ChainSample) => {
    const value = globals.get(column);
    return typeof value === "string" ? value : null;
  };
  const enabled = globals.get("basket_trading_enabled");
  const index = await runtimeCall(
    rpc,
    "BetaBasketRuntimeApi_get_beta_index",
    "0x",
    at,
    (hex) =>
      decode(hex, (s) => [
        unsignedFixedText(s.uint(16), 64),
        unsignedFixedText(s.uint(16), 64),
      ]),
    miss,
  );
  return {
    block_hash: at,
    spec_version:
      typeof version?.specVersion === "number" ? version.specVersion : null,
    total_issuance: text("total_issuance"),
    total_stake: text("total_stake"),
    block_emission: text("block_emission"),
    tao_weight: text("tao_weight"),
    moving_alpha: text("moving_alpha"),
    // BasketTradingEnabled is a ValueQuery bool: absent is false.
    basket_trading_enabled: typeof enabled === "boolean" ? enabled : false,
    root_basket_nav: await runtimeCall(
      rpc,
      "BetaBasketRuntimeApi_get_root_basket_total_nav",
      "0x",
      at,
      u64,
      miss,
    ),
    bag_index: index?.[0] ?? null,
    stake_index: index?.[1] ?? null,
    network_registration_cost: await runtimeCall(
      rpc,
      "SubnetRegistrationRuntimeApi_get_network_registration_cost",
      "0x",
      at,
      u64,
      miss,
    ),
    network_min_lock_cost: text("network_min_lock_cost"),
    network_last_lock_cost: text("network_last_lock_cost"),
    network_lock_reduction_interval: text("network_lock_reduction_interval"),
    tao_flow_cutoff: text("tao_flow_cutoff"),
    flow_norm_exponent: text("flow_norm_exponent"),
    flow_ema_smoothing_factor: text("flow_ema_smoothing_factor"),
    emission_bar_rank: text("emission_bar_rank"),
    subnet_emission_weights_rate_limit: text(
      "subnet_emission_weights_rate_limit",
    ),
    tao_in_refund_deployment_block: text("tao_in_refund_deployment_block"),
    basket_trade_max_slippage_bps: text("basket_trade_max_slippage_bps"),
    basket_trade_refill_blocks: text("basket_trade_refill_blocks"),
    basket_trade_price_reference_mode: text(
      "basket_trade_price_reference_mode",
    ),
    next_subnet_lease_id: text("next_subnet_lease_id"),
    total_networks: text("total_networks"),
  };
}

/** One validator's beta basket at a block (market.basket_samples, 0078). */
export interface BasketFund {
  hotkey: string;
  nav_tao: string;
  spot_nav_tao: string;
  shares: string;
  deposited_tao: string;
  redeemed_tao: string;
  holdings_count: number;
  /** The weight vector's length, where the runtime has one (to spec 448). */
  targets_count?: number | null;
  spot_price: string | null;
  display_price: string | null;
  stake_price: string | null;
  staker_yield: string | null;
  staker_twr: string | null;
  display_shares: string | null;
  first_block: string | null;
  provisional: boolean | null;
  trading_frozen: boolean;
}

export interface BasketHolding {
  hotkey: string;
  netuid: number;
  alpha: string;
  /** Rao: the alpha at the pool's spot price, and what redeeming it fetches. */
  spot_tao: string;
  realizable_tao: string;
}

/** What one basket capture read, recorded with it (market.chain_samples'
 * basket receipt, migration 0104): the funds the runtime listed and how many
 * carried a pricing mark, the holdings their summaries listed, the pricing
 * pages followed (every read made under one runtime spec, the chain
 * sample's). The received counts are the store's own, written in the
 * capture's transaction. */
export interface BasketReceipt {
  funds_expected: number;
  funds_priced: number;
  holdings_expected: number;
  pricing_pages: number;
}

export interface BasketSnapshot {
  funds: BasketFund[];
  /** Every fund's holding on every subnet it holds (netuid 0 is its TAO). */
  holdings: BasketHolding[];
  receipt: BasketReceipt;
}

/** The runtime's specVersion at `at`, or null when it does not answer one. */
async function specVersionAt(rpc: Rpc, at: string): Promise<number | null> {
  const version = (await rpc("state_getRuntimeVersion", [at])) as {
    specVersion?: unknown;
  } | null;
  return typeof version?.specVersion === "number" ? version.specVersion : null;
}

interface Summary {
  hotkey: string;
  nav_tao: string;
  spot_nav_tao: string;
  shares: string;
  deposited_tao: string;
  redeemed_tao: string;
  holdings: Omit<BasketHolding, "hotkey">[];
}

/** get_all_validator_baskets: Vec<BasketSummary>, each a hotkey, five u64s
 * and its holdings (u16 netuid, u64 alpha, u64 spot, u64 realizable). */
export function decodeBasketSummaries(hex: string): Summary[] {
  return decode(hex, (s) =>
    Array.from({ length: s.length(65_536) }, () => {
      const hotkey = s.account();
      const [nav_tao, spot_nav_tao, shares, deposited_tao, redeemed_tao] =
        Array.from({ length: 5 }, () => s.uint(8).toString());
      const holdings = Array.from({ length: s.length(65_536) }, () => {
        const netuid = Number(s.uint(2));
        const alpha = s.uint(8).toString();
        const spot_tao = s.uint(8).toString();
        const realizable_tao = s.uint(8).toString();
        return { netuid, alpha, spot_tao, realizable_tao };
      });
      return {
        hotkey,
        nav_tao,
        spot_nav_tao,
        shares,
        deposited_tao,
        redeemed_tao,
        holdings,
      };
    }),
  );
}

interface Pricing {
  spot_price: string;
  display_price: string;
  stake_price: string;
  staker_yield: string;
  staker_twr: string;
  display_shares: string;
  first_block: string;
  provisional: boolean;
}

/** get_all_beta_pricing: a page of BetaPricing (a hotkey, seven U64F64 marks
 * of which the bag and stake index are the snapshot's own, the baseline block,
 * the provisional flag, spot NAV, shares and display shares) and the next
 * page's cursor. */
export function decodeBetaPricingPage(hex: string): {
  pricing: Map<string, Pricing>;
  next: string | null;
} {
  return decode(hex, (s) => {
    const pricing = new Map<string, Pricing>();
    const count = s.length(65_536);
    for (let i = 0; i < count; i += 1) {
      const hotkey = s.account();
      const [spot, display, stake, yieldMark, twr] = Array.from(
        { length: 5 },
        () => unsignedFixedText(s.uint(16), 64),
      );
      s.uint(16); // bag index: the snapshot's, in the chain sample
      s.uint(16); // stake index: likewise
      const firstBlock = s.uint(8).toString();
      const provisional = s.bool();
      s.uint(8); // spot NAV: the summary's
      s.uint(8); // shares: the summary's
      const displayShares = unsignedFixedText(s.uint(16), 64);
      pricing.set(hotkey, {
        spot_price: spot,
        display_price: display,
        stake_price: stake,
        staker_yield: yieldMark,
        staker_twr: twr,
        display_shares: displayShares,
        first_block: firstBlock,
        provisional,
      });
    }
    const next = s.option(() => bytesToHex(s.fixed(32)));
    return { pricing, next };
  });
}

const PRICING_PAGE = 255;
const PRICING_PAGES_MAX = 64;
const FROZEN = bytesToHex(
  storageMapPrefix("SubtensorModule", "BasketTradingFrozen"),
);

/** The u32 page size, little-endian hex. */
const u32Hex = (n: number) =>
  [0, 8, 16, 24]
    .map((shift) => ((n >>> shift) & 0xff).toString(16).padStart(2, "0"))
    .join("");

/** Every validator's basket at `at`, or null when any part of the capture
 * did not read whole: the fund list, any pricing page (and a cursor still
 * open at the page cap), or the frozen-fund listing. A partial read is never
 * a complete-looking generation, so the previous capture keeps serving with
 * its own block (#12019). An RPC failure throws; a value that does not
 * decode is counted. */
export async function loadBaskets(
  rpc: Rpc,
  at: string,
  miss: { undecoded: number },
): Promise<BasketSnapshot | null> {
  // Every read names `at`, so one runtime answers them all; the spec is read
  // before and after, and a capture whose runtime is unknown or answered
  // under two specs (a node behind a balancer that moved, or an upgrade the
  // hash did not pin) is refused rather than decoded under the wrong shape.
  const specBefore = await specVersionAt(rpc, at);
  if (specBefore === null) {
    miss.undecoded += 1;
    return null;
  }
  const summaries = await runtimeCall(
    rpc,
    "BetaBasketRuntimeApi_get_all_validator_baskets",
    "0x",
    at,
    decodeBasketSummaries,
    miss,
  );
  if (summaries === null) return null;
  const pricing = new Map<string, Pricing>();
  let cursor: string | null = null;
  let pages = 0;
  for (let page = 0; page < PRICING_PAGES_MAX; page += 1) {
    pages = page + 1;
    const args: string =
      cursor === null
        ? "0x00" + u32Hex(PRICING_PAGE)
        : "0x01" + cursor.slice(2) + u32Hex(PRICING_PAGE);
    const answer = await runtimeCall(
      rpc,
      "BetaBasketRuntimeApi_get_all_beta_pricing",
      args,
      at,
      decodeBetaPricingPage,
      miss,
    );
    // A page that did not read leaves every later fund unpriced: refuse.
    if (answer === null) return null;
    for (const [hotkey, mark] of answer.pricing) pricing.set(hotkey, mark);
    cursor = answer.next;
    if (cursor === null) break;
  }
  // The page cap reached with a cursor still open is a truncated list.
  if (cursor !== null) {
    miss.undecoded += 1;
    return null;
  }
  const frozenKeys = await enumerate(rpc, FROZEN, at);
  // An unlisted frozen map would store every fund as tradeable: refuse.
  if (frozenKeys === null) {
    miss.undecoded += 1;
    return null;
  }
  const specAfter = await specVersionAt(rpc, at);
  if (specAfter !== specBefore) {
    miss.undecoded += 1;
    return null;
  }
  const frozen = new Set(
    frozenKeys.flatMap((key) => {
      const rest = key.slice(FROZEN.length);
      if (!/^[0-9a-f]{96}$/.test(rest)) {
        miss.undecoded += 1;
        return [];
      }
      return [encodeAccountId32(hexBytes("0x" + rest.slice(32)))!];
    }),
  );
  return {
    funds: summaries.map((summary) => {
      const mark = pricing.get(summary.hotkey);
      return {
        hotkey: summary.hotkey,
        nav_tao: summary.nav_tao,
        spot_nav_tao: summary.spot_nav_tao,
        shares: summary.shares,
        deposited_tao: summary.deposited_tao,
        redeemed_tao: summary.redeemed_tao,
        holdings_count: summary.holdings.length,
        spot_price: mark?.spot_price ?? null,
        display_price: mark?.display_price ?? null,
        stake_price: mark?.stake_price ?? null,
        staker_yield: mark?.staker_yield ?? null,
        staker_twr: mark?.staker_twr ?? null,
        display_shares: mark?.display_shares ?? null,
        first_block: mark?.first_block ?? null,
        provisional: mark?.provisional ?? null,
        trading_frozen: frozen.has(summary.hotkey),
      };
    }),
    holdings: summaries.flatMap((summary) =>
      summary.holdings.map((holding) => ({
        hotkey: summary.hotkey,
        ...holding,
      })),
    ),
    receipt: {
      funds_expected: summaries.length,
      funds_priced: summaries.filter((summary) => pricing.has(summary.hotkey))
        .length,
      holdings_expected: summaries.reduce(
        (sum, summary) => sum + summary.holdings.length,
        0,
      ),
      pricing_pages: pages,
    },
  };
}

const MECH_WEIGHT_DELEGATE = bytesToHex(
  storageMapPrefix("SubtensorModule", "MechWeightDelegate"),
);

/** MechWeightDelegate whole: (Identity mechanism index, Blake2_128Concat
 * validator) -> delegate; null when the map could not be listed whole. */
export async function loadMechWeightDelegates(
  rpc: Rpc,
  at: string,
  miss: { undecoded: number },
): Promise<
  { mechanismIndex: number; hotkey: string; delegate: string }[] | null
> {
  const keys = await enumerate(rpc, MECH_WEIGHT_DELEGATE, at);
  if (keys === null) return null;
  const values = await storageAt(rpc, keys, at);
  const out: { mechanismIndex: number; hotkey: string; delegate: string }[] =
    [];
  for (const key of keys) {
    const rest = key.slice(MECH_WEIGHT_DELEGATE.length);
    const value = values.get(key);
    if (!/^[0-9a-f]{100}$/.test(rest) || value === undefined) {
      miss.undecoded += 1;
      continue;
    }
    const delegate = decoded(
      value,
      (hex) => decode(hex, (s) => s.account()),
      miss,
    );
    if (delegate === null) continue;
    out.push({
      mechanismIndex: netuidAt(rest, 0),
      hotkey: encodeAccountId32(hexBytes("0x" + rest.slice(36)))!,
      delegate,
    });
  }
  return out;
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
