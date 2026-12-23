// Live runtime-API answers (runtime spec 497): a swap quote, the stake fee,
// and the beta baskets' per-account and per-validator state, each read at the
// finalized head through the deployment's chain endpoint (CHAIN_HEAD_RPC_URL,
// mainnet's public entrypoint when none is set). Shared by REST, GraphQL and
// MCP, so the three surfaces cannot disagree.
//
// THE CALLS ARE v497's (opentensor/subtensor `runtime/src/lib.rs` and the
// `pallets/subtensor/runtime-api` declarations), checked against finney's own
// metadata:
//
//   SwapRuntimeApi_current_alpha_price(netuid: u16) -> u64
//   SwapRuntimeApi_sim_swap_tao_for_alpha(netuid: u16, tao: u64) -> SimSwapResult
//   SwapRuntimeApi_sim_swap_alpha_for_tao(netuid: u16, alpha: u64) -> SimSwapResult
//     SimSwapResult { tao_amount, alpha_amount, tao_fee, alpha_fee,
//                     tao_slippage, alpha_slippage }  (six u64)
//   StakeInfoRuntimeApi_get_stake_fee(origin: Option<(AccountId32, u16)>,
//     origin_coldkey: AccountId32, destination: Option<(AccountId32, u16)>,
//     destination_coldkey: AccountId32, amount: u64) -> u64
//   BetaBasketRuntimeApi_get_root_basket_owed(account) -> u64
//   BetaBasketRuntimeApi_get_root_basket_portfolio(account) -> Vec<BasketPosition>
//   BetaBasketRuntimeApi_get_beta_portfolio(account) -> Vec<BetaPosition>
//   BetaBasketRuntimeApi_get_root_basket_claim_previews(account)
//     -> Vec<BasketClaimPreview>
//   BetaBasketRuntimeApi_get_validator_basket_summary(hotkey) -> BasketSummary
//   BetaBasketRuntimeApi_get_basket_trading_status(hotkey) -> BasketTradingStatus
//   BetaBasketRuntimeApi_get_beta_pricing(hotkey) -> Option<BetaPricing>
//
// The per-pair calls (get_basket_position, get_beta_position,
// get_basket_claim_preview, get_basket_payout) are each one row of the
// portfolio calls above, and get_validator_basket / get_validator_basket_nav
// are fields of the summary, so the account and validator reads serve them.
//
// ONE BLOCK, ALL OR NOTHING. Every call of one answer is made at the same
// finalized hash, in one JSON-RPC batch. If any call fails or any answer does
// not decode, the whole answer is the schema-stable decline (block_number and
// block_hash null, every value null): a half-read answer would pair values
// from a runtime that moved a shape with values that did not, and nothing in
// it would say which. With the block set, a null optional value (a validator
// with no beta pricing) is the runtime's own None.
//
// BOUNDED. Three requests per answer (head, header, the batch), each under
// RUNTIME_API_TIMEOUT_MS; the answer is cached for about a block in the
// METAGRAPH_CONTROL namespace, a failed read for a few seconds, through the
// live-RPC cache every live chain read shares.

import { chainRpc, chainRpcBatch } from "./chain-rpc.ts";
import { chainBlockHash, chainHeaderNumber } from "./chain-rpc-read.ts";
import { rpcUrlForNetwork } from "./chain-network.ts";
import { decode, type Scale } from "./chain-storage-read.ts";
import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex, storageMapPrefix } from "./twox-storage-key.ts";
import { fixedPointText } from "./market-capture.ts";
import { accountIdFromSs58, isFinneySs58Address } from "./finney-ss58.ts";
import { readLiveRpcCache, writeLiveRpcCache } from "./live-rpc-cache.ts";
import { SWAP_DIRECTIONS } from "../schemas-src/route-queries.ts";
import type { StakeEndpoint } from "../generated/graphql/types.ts";

export const RUNTIME_API_TIMEOUT_MS = 8_000;
/** About one block: a quote is a function of the pool, which moves per block. */
export const RUNTIME_API_CACHE_SECONDS = 12;
export const RUNTIME_API_FAILURE_CACHE_SECONDS = 5;
/** The largest u64, the runtime's amount type. */
export const U64_MAX = (1n << 64n) - 1n;
/** Vec bounds, far above anything the runtime holds. */
const VEC_MAX = 65_536;

export { SWAP_DIRECTIONS };
export type SwapDirection = (typeof SWAP_DIRECTIONS)[number];

export interface RuntimeApiEnv {
  CHAIN_HEAD_RPC_URL?: string;
  METAGRAPH_CONTROL?: {
    get?: (key: string, options: { type: "json" }) => Promise<unknown>;
    put?: (
      key: string,
      value: string,
      options: { expirationTtl: number },
    ) => Promise<unknown>;
  };
}

/** Where one answer was read: the finalized block, or null on the decline. */
export interface RuntimeApiRead {
  block_number: number | null;
  block_hash: string | null;
  queried_at: string;
}

// ── Argument encoding ──────────────────────────────────────────────────────

export function le(value: bigint, width: number): string {
  let out = "";
  for (let i = 0; i < width; i += 1)
    out += Number((value >> BigInt(8 * i)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  return out;
}

export function accountHex(ss58: string): string {
  const id = isFinneySs58Address(ss58) ? accountIdFromSs58(ss58) : null;
  if (!id) throw new RangeError("not a finney SS58 address");
  return Array.from(id, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A non-negative integer amount in the runtime's u64, or null. */
export function parseU64Amount(value: unknown): bigint | null {
  const text =
    typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : value;
  if (typeof text !== "string" || !/^\d{1,20}$/.test(text)) return null;
  const amount = BigInt(text);
  return amount <= U64_MAX ? amount : null;
}

export function isNetuid(value: unknown): value is number {
  return (
    Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 65_535
  );
}

// ── Decoding ───────────────────────────────────────────────────────────────

const u64 = (s: Scale) => s.uint(8).toString();
/** U64F64: exact decimal text. */
const u64f64 = (s: Scale) => fixedPointText(s.uint(16), 17, 64);

export interface SwapQuote {
  tao_amount: string;
  alpha_amount: string;
  tao_fee: string;
  alpha_fee: string;
  tao_slippage: string;
  alpha_slippage: string;
}

export function decodeSimSwap(hex: string): SwapQuote {
  return decode(hex, (s) => ({
    tao_amount: u64(s),
    alpha_amount: u64(s),
    tao_fee: u64(s),
    alpha_fee: u64(s),
    tao_slippage: u64(s),
    alpha_slippage: u64(s),
  }));
}

export const decodeU64 = (hex: string) => decode(hex, u64);

export interface BasketPosition {
  hotkey: string;
  beta: string;
  beta_total: string;
  nav_tao: string;
  value_tao: string;
  spot_value_tao: string;
}

export interface BetaPosition {
  hotkey: string;
  beta: string;
  display_beta: string;
  display_price: string;
  value_tao: string;
  spot_value_tao: string;
  provisional: boolean;
}

export interface BasketClaimPreview {
  hotkey: string;
  owed_shares: string;
  accrued_tao: string;
  redeemable_tao: string;
  forfeited_tao_est: string;
  rows: number;
  rows_to_sell: number;
  dust_rows: number;
  swept: number;
  flushed_credits: number;
}

export function decodeBasketPositions(hex: string): BasketPosition[] {
  return decode(hex, (s) =>
    Array.from({ length: s.length(VEC_MAX) }, () => ({
      hotkey: s.account(),
      beta: u64(s),
      beta_total: u64(s),
      nav_tao: u64(s),
      value_tao: u64(s),
      spot_value_tao: u64(s),
    })),
  );
}

export function decodeBetaPositions(hex: string): BetaPosition[] {
  return decode(hex, (s) =>
    Array.from({ length: s.length(VEC_MAX) }, () => ({
      hotkey: s.account(),
      beta: u64(s),
      display_beta: u64f64(s),
      display_price: u64f64(s),
      value_tao: u64(s),
      spot_value_tao: u64(s),
      provisional: s.bool(),
    })),
  );
}

export function decodeClaimPreviews(hex: string): BasketClaimPreview[] {
  return decode(hex, (s) =>
    Array.from({ length: s.length(VEC_MAX) }, () => ({
      hotkey: s.account(),
      owed_shares: u64(s),
      accrued_tao: u64(s),
      redeemable_tao: u64(s),
      forfeited_tao_est: u64(s),
      rows: Number(s.uint(4)),
      rows_to_sell: Number(s.uint(4)),
      dust_rows: Number(s.uint(4)),
      swept: Number(s.uint(4)),
      flushed_credits: Number(s.uint(4)),
    })),
  );
}

export interface BasketSummaryHolding {
  netuid: number;
  alpha: string;
  spot_tao: string;
  realizable_tao: string;
}

export interface BasketSummary {
  nav_tao: string;
  spot_nav_tao: string;
  shares: string;
  deposited_tao: string;
  redeemed_tao: string;
  holdings: BasketSummaryHolding[];
}

export function decodeBasketSummary(hex: string): BasketSummary {
  return decode(hex, (s) => {
    s.account(); // the hotkey asked about
    return {
      nav_tao: u64(s),
      spot_nav_tao: u64(s),
      shares: u64(s),
      deposited_tao: u64(s),
      redeemed_tao: u64(s),
      holdings: Array.from({ length: s.length(VEC_MAX) }, () => ({
        netuid: Number(s.uint(2)),
        alpha: u64(s),
        spot_tao: u64(s),
        realizable_tao: u64(s),
      })),
    };
  });
}

export interface BasketTradingStatus {
  enabled: boolean;
  frozen: boolean;
  refill_blocks: string;
  tao_available: string;
  budget_tao: string;
}

export function decodeTradingStatus(hex: string): BasketTradingStatus {
  return decode(hex, (s) => ({
    enabled: s.bool(),
    frozen: s.bool(),
    refill_blocks: u64(s),
    tao_available: u64(s),
    budget_tao: u64(s),
  }));
}

export interface BetaPricing {
  spot_price: string;
  display_price: string;
  stake_price: string;
  staker_yield: string;
  staker_twr: string;
  bag_index: string;
  stake_index: string;
  first_block: string;
  provisional: boolean;
  spot_nav_tao: string;
  shares: string;
  display_shares: string;
}

export function decodeBetaPricing(hex: string): BetaPricing | null {
  return decode(hex, (s) =>
    s.option(() => {
      s.account(); // the hotkey asked about
      return {
        spot_price: u64f64(s),
        display_price: u64f64(s),
        stake_price: u64f64(s),
        staker_yield: u64f64(s),
        staker_twr: u64f64(s),
        bag_index: u64f64(s),
        stake_index: u64f64(s),
        first_block: u64(s),
        provisional: s.bool(),
        spot_nav_tao: u64(s),
        shares: u64(s),
        display_shares: u64f64(s),
      };
    }),
  );
}

// ── The read ───────────────────────────────────────────────────────────────

export interface RuntimeCall {
  method: string;
  /** SCALE-encoded arguments, `0x`-prefixed; for a storage read, the key. */
  args: string;
  /** A storage read (state_getStorage) at the same hash instead of a
   * runtime call: an absent value is its type's default, answered `0x00`
   * (an empty Vec), never a failure. */
  storage?: true;
}

export function runtimeApiUrl(env: RuntimeApiEnv | undefined): string {
  return env?.CHAIN_HEAD_RPC_URL || rpcUrlForNetwork("mainnet");
}

/** Every call's raw answer at `hash`, or null when any of them did not
 * answer. Throws nothing. */
export async function callAt(
  url: string,
  hash: string,
  calls: readonly RuntimeCall[],
  fetchImpl?: typeof fetch,
): Promise<string[] | null> {
  try {
    const results = await chainRpcBatch(
      url,
      calls.map((call) =>
        call.storage
          ? { method: "state_getStorage", params: [call.args, hash] }
          : { method: "state_call", params: [call.method, call.args, hash] },
      ),
      { timeoutMs: RUNTIME_API_TIMEOUT_MS, fetchImpl },
    );
    const answers: string[] = [];
    for (const [index, result] of results.entries()) {
      if (result.ok && calls[index].storage && result.result == null) {
        answers.push("0x00");
        continue;
      }
      if (!result.ok || typeof result.result !== "string") return null;
      answers.push(result.result);
    }
    return answers;
  } catch {
    return null;
  }
}

/**
 * Every call's raw answer at one finalized block, or null when any of them
 * did not answer. Throws nothing: the caller serves the decline.
 */
export async function callAtFinalized(
  url: string,
  calls: readonly RuntimeCall[],
  fetchImpl?: typeof fetch,
): Promise<{
  block_number: number;
  block_hash: string;
  answers: string[];
} | null> {
  const options = { timeoutMs: RUNTIME_API_TIMEOUT_MS, fetchImpl };
  try {
    const hash = chainBlockHash(
      await chainRpc(url, "chain_getFinalizedHead", [], options),
      "chain_getFinalizedHead",
    );
    const number = chainHeaderNumber(
      await chainRpc(url, "chain_getHeader", [hash], options),
    );
    const answers = await callAt(url, hash, calls, fetchImpl);
    return answers && { block_number: number, block_hash: hash, answers };
  } catch {
    return null;
  }
}

/**
 * One answer through the shared live-RPC cache: a success for about a block,
 * a decline for a few seconds under its own key. A cache failure is never an
 * answer failure.
 */
export async function cachedAnswer<T extends RuntimeApiRead>(
  env: RuntimeApiEnv | undefined,
  key: string,
  compute: () => Promise<T>,
): Promise<T> {
  const kv = env?.METAGRAPH_CONTROL;
  if (typeof kv?.get === "function") {
    try {
      const cached = await readLiveRpcCache<T>(
        kv,
        key,
        (value) => typeof value === "object" && value !== null,
      );
      if (cached) return cached;
    } catch {
      // A KV read failure falls through to the chain.
    }
  }
  const answer = await compute();
  if (typeof kv?.put === "function") {
    const ok = answer.block_number !== null;
    try {
      await writeLiveRpcCache(kv, key, answer, {
        ttlSeconds: ok
          ? RUNTIME_API_CACHE_SECONDS
          : RUNTIME_API_FAILURE_CACHE_SECONDS,
        negative: !ok,
      });
    } catch {
      // A KV write failure is not the caller's.
    }
  }
  return answer;
}

/** The calls' decoded answers with their block, or the decline. */
export async function readDecoded<T>(
  env: RuntimeApiEnv | undefined,
  calls: readonly RuntimeCall[],
  assemble: (answers: string[], block: number) => T,
  fetchImpl?: typeof fetch,
): Promise<{ read: RuntimeApiRead; value: T | null }> {
  const queried_at = new Date().toISOString();
  const raw = await callAtFinalized(runtimeApiUrl(env), calls, fetchImpl);
  if (raw !== null) {
    try {
      return {
        read: {
          block_number: raw.block_number,
          block_hash: raw.block_hash,
          queried_at,
        },
        value: assemble(raw.answers, raw.block_number),
      };
    } catch {
      // A shape this runtime does not answer in: the decline.
    }
  }
  return {
    read: { block_number: null, block_hash: null, queried_at },
    value: null,
  };
}

// ── Swap quote ─────────────────────────────────────────────────────────────

export interface SwapQuoteResult extends RuntimeApiRead {
  schema_version: 1;
  netuid: number;
  direction: SwapDirection;
  /** The input: rao of TAO (tao_for_alpha) or of alpha (alpha_for_tao). */
  amount: string;
  /** current_alpha_price: rao of TAO per alpha, times 10^9. */
  spot_price: string | null;
  quote: SwapQuote | null;
}

export async function loadSwapQuote(
  env: RuntimeApiEnv | undefined,
  netuid: number,
  direction: SwapDirection,
  amount: bigint,
  fetchImpl?: typeof fetch,
): Promise<SwapQuoteResult> {
  const key = `runtime-api:swap-quote:${netuid}:${direction}:${amount}`;
  return cachedAnswer(env, key, async () => {
    const netuidArg = le(BigInt(netuid), 2);
    const { read, value } = await readDecoded(
      env,
      [
        {
          method: "SwapRuntimeApi_current_alpha_price",
          args: `0x${netuidArg}`,
        },
        {
          method:
            direction === "tao_for_alpha"
              ? "SwapRuntimeApi_sim_swap_tao_for_alpha"
              : "SwapRuntimeApi_sim_swap_alpha_for_tao",
          args: `0x${netuidArg}${le(amount, 8)}`,
        },
      ],
      ([price, quote]) => ({
        spot_price: decodeU64(price),
        quote: decodeSimSwap(quote),
      }),
      fetchImpl,
    );
    return {
      schema_version: 1,
      netuid,
      direction,
      amount: amount.toString(),
      ...read,
      spot_price: value?.spot_price ?? null,
      quote: value?.quote ?? null,
    };
  });
}

// ── Stake fee ──────────────────────────────────────────────────────────────

/** A stake position, in the published shape. */
export type { StakeEndpoint };

export interface StakeFeeRequest {
  amount: bigint;
  origin: StakeEndpoint | null;
  origin_coldkey: string;
  destination: StakeEndpoint | null;
  destination_coldkey: string;
}

export interface StakeFeeResult extends RuntimeApiRead {
  schema_version: 1;
  amount: string;
  origin: StakeEndpoint | null;
  origin_coldkey: string;
  destination: StakeEndpoint | null;
  destination_coldkey: string;
  /** The fee in rao the runtime would charge the move. */
  fee: string | null;
}

function endpointArg(endpoint: StakeEndpoint | null): string {
  return endpoint === null
    ? "00"
    : `01${accountHex(endpoint.hotkey)}${le(BigInt(endpoint.netuid), 2)}`;
}

/** The SCALE arguments of get_stake_fee; throws on an address that is not
 * a finney account. */
export function stakeFeeArgs(request: StakeFeeRequest): string {
  return (
    "0x" +
    endpointArg(request.origin) +
    accountHex(request.origin_coldkey) +
    endpointArg(request.destination) +
    accountHex(request.destination_coldkey) +
    le(request.amount, 8)
  );
}

export async function loadStakeFee(
  env: RuntimeApiEnv | undefined,
  request: StakeFeeRequest,
  fetchImpl?: typeof fetch,
): Promise<StakeFeeResult> {
  const args = stakeFeeArgs(request);
  return cachedAnswer(env, `runtime-api:stake-fee:${args}`, async () => {
    const { read, value } = await readDecoded(
      env,
      [{ method: "StakeInfoRuntimeApi_get_stake_fee", args }],
      ([fee]) => decodeU64(fee),
      fetchImpl,
    );
    return {
      schema_version: 1,
      amount: request.amount.toString(),
      origin: request.origin,
      origin_coldkey: request.origin_coldkey,
      destination: request.destination,
      destination_coldkey: request.destination_coldkey,
      ...read,
      fee: value,
    };
  });
}

// ── One account's baskets ──────────────────────────────────────────────────

/** get_beta_portfolio visits at most this many of the account's staking
 * relationships (subtensor `BETA_PRICING_PAGE_FUNDS`, staking/beta_pricing.rs)
 * and has no continuation, so past it the beta list is not the whole
 * portfolio. */
export const BETA_PORTFOLIO_RELATIONSHIP_CAP = 256;

/** SubtensorModule.StakingHotkeys(account): Blake2_128Concat over the
 * account id. */
function stakingHotkeysKey(accountIdHex: string): string {
  const id = Uint8Array.from(
    accountIdHex.match(/../g)!.map((b) => parseInt(b, 16)),
  );
  const prefix = storageMapPrefix("SubtensorModule", "StakingHotkeys");
  const hash = blake2b(id, { dkLen: 16 });
  const key = new Uint8Array(prefix.length + hash.length + id.length);
  key.set(prefix, 0);
  key.set(hash, prefix.length);
  key.set(id, prefix.length + hash.length);
  return bytesToHex(key);
}

/** StakingHotkeys(account)'s storage key for a finney SS58 address. */
export function stakingHotkeysKeyFor(ss58: string): string {
  return stakingHotkeysKey(accountHex(ss58));
}

/** How many accounts a SCALE Vec<AccountId> holds; the whole value is
 * read, so a value that is not one is refused. */
export function decodeAccountCount(hex: string): number {
  return decode(hex, (s) => {
    const n = s.length(1_000_000);
    s.fixed(32 * n);
    return n;
  });
}

export interface AccountBasketsResult extends RuntimeApiRead {
  schema_version: 1;
  ss58: string;
  /** get_root_basket_owed: TAO in rao the root baskets owe this account. */
  owed_tao: string | null;
  positions: BasketPosition[] | null;
  beta_positions: BetaPosition[] | null;
  claim_previews: BasketClaimPreview[] | null;
  /** StakingHotkeys(account)'s length at the same block. */
  staking_hotkey_count: number | null;
  /** False when the account has more staking relationships than
   * get_beta_portfolio visits, so `beta_positions` may omit some. */
  beta_positions_complete: boolean | null;
}

export async function loadAccountBaskets(
  env: RuntimeApiEnv | undefined,
  ss58: string,
  fetchImpl?: typeof fetch,
): Promise<AccountBasketsResult> {
  const id = accountHex(ss58);
  const args = `0x${id}`;
  return cachedAnswer(env, `runtime-api:account-baskets:${ss58}`, async () => {
    const { read, value } = await readDecoded(
      env,
      [
        { method: "BetaBasketRuntimeApi_get_root_basket_owed", args },
        { method: "BetaBasketRuntimeApi_get_root_basket_portfolio", args },
        { method: "BetaBasketRuntimeApi_get_beta_portfolio", args },
        { method: "BetaBasketRuntimeApi_get_root_basket_claim_previews", args },
        {
          method: "StakingHotkeys",
          args: stakingHotkeysKey(id),
          storage: true,
        },
      ],
      ([owed, portfolio, beta, previews, staking]) => ({
        owed_tao: decodeU64(owed),
        positions: decodeBasketPositions(portfolio),
        beta_positions: decodeBetaPositions(beta),
        claim_previews: decodeClaimPreviews(previews),
        staking_hotkey_count: decodeAccountCount(staking),
      }),
      fetchImpl,
    );
    const count = value?.staking_hotkey_count ?? null;
    return {
      schema_version: 1,
      ss58,
      ...read,
      owed_tao: value?.owed_tao ?? null,
      positions: value?.positions ?? null,
      beta_positions: value?.beta_positions ?? null,
      claim_previews: value?.claim_previews ?? null,
      staking_hotkey_count: count,
      beta_positions_complete:
        count === null ? null : count <= BETA_PORTFOLIO_RELATIONSHIP_CAP,
    };
  });
}

// ── One validator's basket, live ───────────────────────────────────────────

export interface ValidatorBasketLiveResult extends RuntimeApiRead {
  schema_version: 1;
  hotkey: string;
  summary: BasketSummary | null;
  trading: BasketTradingStatus | null;
  /** The runtime's None (no pricing yet) when the block is set. */
  pricing: BetaPricing | null;
}

export async function loadValidatorBasketLive(
  env: RuntimeApiEnv | undefined,
  hotkey: string,
  fetchImpl?: typeof fetch,
): Promise<ValidatorBasketLiveResult> {
  const args = `0x${accountHex(hotkey)}`;
  return cachedAnswer(
    env,
    `runtime-api:validator-basket:${hotkey}`,
    async () => {
      const { read, value } = await readDecoded(
        env,
        [
          { method: "BetaBasketRuntimeApi_get_validator_basket_summary", args },
          { method: "BetaBasketRuntimeApi_get_basket_trading_status", args },
          { method: "BetaBasketRuntimeApi_get_beta_pricing", args },
        ],
        ([summary, trading, pricing]) => ({
          summary: decodeBasketSummary(summary),
          trading: decodeTradingStatus(trading),
          pricing: decodeBetaPricing(pricing),
        }),
        fetchImpl,
      );
      return {
        schema_version: 1,
        hotkey,
        ...read,
        summary: value?.summary ?? null,
        trading: value?.trading ?? null,
        pricing: value?.pricing ?? null,
      };
    },
  );
}

// ── Arguments, shared by REST, GraphQL and MCP ─────────────────────────────

/** A caller's arguments the runtime cannot be asked about: a 400. */
export class RuntimeApiArgumentError extends Error {}

function optionalText(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  return String(value);
}

function optionalNetuid(value: unknown, name: string): number | null {
  const text = optionalText(value);
  if (text === null) return null;
  const netuid = Number(text);
  if (!/^\d+$/.test(text) || !isNetuid(netuid))
    throw new RuntimeApiArgumentError(`${name} must be a netuid, 0-65535.`);
  return netuid;
}

function finneyAccount(value: string, name: string): string {
  if (!isFinneySs58Address(value))
    throw new RuntimeApiArgumentError(
      `${name} must be a valid finney SS58 address.`,
    );
  return value;
}

function endpoint(
  hotkey: unknown,
  netuid: unknown,
  side: "origin" | "destination",
): StakeEndpoint | null {
  const key = optionalText(hotkey);
  const subnet = optionalNetuid(netuid, `${side}_netuid`);
  if (key === null && subnet === null) return null;
  if (key === null || subnet === null)
    throw new RuntimeApiArgumentError(
      `${side}_hotkey and ${side}_netuid go together: give both or neither.`,
    );
  return { hotkey: finneyAccount(key, `${side}_hotkey`), netuid: subnet };
}

/** A stake-fee request from query or tool arguments; throws
 * RuntimeApiArgumentError on one the runtime cannot be asked. */
export function stakeFeeRequest(
  args: Record<string, unknown>,
): StakeFeeRequest {
  const amount = parseU64Amount(args.amount);
  if (amount === null)
    throw new RuntimeApiArgumentError(
      "amount must be a decimal integer from 0 to 18446744073709551615.",
    );
  const originColdkey = optionalText(args.origin_coldkey);
  if (originColdkey === null)
    throw new RuntimeApiArgumentError("origin_coldkey is required.");
  const origin = endpoint(args.origin_hotkey, args.origin_netuid, "origin");
  const destination = endpoint(
    args.destination_hotkey,
    args.destination_netuid,
    "destination",
  );
  if (origin === null && destination === null)
    throw new RuntimeApiArgumentError(
      "A stake move needs an origin or a destination position.",
    );
  return {
    amount,
    origin,
    origin_coldkey: finneyAccount(originColdkey, "origin_coldkey"),
    destination,
    destination_coldkey: finneyAccount(
      optionalText(args.destination_coldkey) ?? originColdkey,
      "destination_coldkey",
    ),
  };
}

/** A swap-quote request's direction and amount; throws
 * RuntimeApiArgumentError on one the runtime cannot be asked. */
export function swapQuoteRequest(args: Record<string, unknown>): {
  direction: SwapDirection;
  amount: bigint;
} {
  const direction = args.direction;
  if (!SWAP_DIRECTIONS.includes(direction as SwapDirection))
    throw new RuntimeApiArgumentError(
      "direction must be tao_for_alpha or alpha_for_tao.",
    );
  const amount = parseU64Amount(args.amount);
  if (amount === null)
    throw new RuntimeApiArgumentError(
      "amount must be a decimal integer from 0 to 18446744073709551615.",
    );
  return { direction: direction as SwapDirection, amount };
}

/** A finney account argument; throws RuntimeApiArgumentError otherwise. */
export function runtimeApiAccount(value: unknown, name: string): string {
  return finneyAccount(typeof value === "string" ? value : "", name);
}
