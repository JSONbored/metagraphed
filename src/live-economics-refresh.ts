// The live-economics refresh as a Worker cron -- the last GitHub Actions data
// lane, moved onto Cloudflare with the rest of them.
//
// WHAT THIS WRITES, AND WHY THAT IS DELICATE. KV `economics:current` is the
// LIVE tier for /api/v1/economics, /api/v1/subnets/{netuid}'s economics
// overlay and /api/v1/chain/emission-pipeline. resolveLiveEconomics prefers it
// over the published R2 economics.json whenever it passes four gates
// (contract_version, captured_at freshness, row count vs the summary, and
// emission_share summing to ~1) -- and NONE of those gates look at the
// per-subnet fields. So a writer that omits a field does not degrade to R2: it
// SHADOWS a complete R2 artifact with an incomplete blob, and the field simply
// disappears from the API. That has already happened twice (chain_state, then
// every alpha_price_change_*), which is why this module builds the blob with
// the SAME scripts/lib/economics-artifacts.ts builder the R2 artifact is built
// with, rather than assembling a second shape by hand.
//
// WHERE THE INPUTS COME FROM. The retired workflow shelled out to a Python
// bittensor-SDK capture (scripts/fetch-native-subnets.py, one bulk
// get_all_metagraphs_info plus fourteen pinned storage reads) and then to
// scripts/refresh-economics.ts. A Worker has no SDK, so every value is read
// the way src/emission-drift-check.ts already reads the pipeline maps -- one
// `state_queryStorageAt` per storage ITEM across all netuids, pinned to one
// block hash (src/subtensor-pinned-storage.ts) -- with the two aggregates that
// are genuinely per-UID (stake and the validator/miner split) taken from the
// `neurons` table the poller Container keeps on a 15-minute tick, rather
// than re-walking ~33k double-map entries over RPC.
//
// The alpha price is not a storage item at all: it is the swap pallet's
// computed price, read with one `state_call` of
// SwapRuntimeApi_current_alpha_price_all at the same pinned block.
//
// The sweep reads active NetworksAdded flags at the same finalized hash.
// It uses the registry only to enrich matching registrations. This makes
// registration_allowed PINNED where the SDK path read it off the bulk call at
// its own height. The `registration_allowed_pinned` companion field (#8744)
// stays in the row regardless: it is half of a published pair whose whole
// purpose is to let a reader see the two instants, and dropping it because
// this writer happens to make them equal would break the shape for the R2
// tier that still has two.
//
// THE D1 READS GO THROUGH THE BINDING, not the Cloudflare HTTP API. That is
// not a preference: the repo's CLOUDFLARE_API_TOKEN has no store read permission,
// which is why the Actions path's alpha_price_change_* fields 403'd into nulls
// (#9189) -- and null change fields on a KV blob that shadows R2 look exactly
// like "no history exists". The binding has no token to be missing.
//
// TOLERANCE. Any chain or D1 failure, and any blob that fails the
// shouldPublishEconomics content floor, SKIPS the KV write and returns a
// summary. The last good value survives, and the serve path falls back
// KV -> R2 either way. This lane never throws: a refresh that could not read
// the chain is one stale window, and a cron that throws is a cron whose result
// nobody can read.

import { buildEconomicsArtifact } from "../scripts/lib/economics-artifacts.ts";
import { shouldPublishEconomics } from "../scripts/economics-floor.ts";
import {
  MAX_POOL_LIQUIDITY_TAX_BPS,
  type PendingPoolTax,
} from "../schemas-src/shared.ts";
import { decode } from "./chain-storage-read.ts";
import { alphaPriceHistoryCutoff } from "../scripts/lib/load-alpha-price-history.ts";
import {
  ALPHA_PRICE_DAYS_SQL,
  ALPHA_PRICE_HOUR_SQL,
  indexAlphaPriceHistoryByNetuid,
  indexAlphaPriceHourByNetuid,
} from "./alpha-price-change.ts";
import { CONTRACT_VERSION } from "./contracts.ts";
import {
  EMISSION_BAR_RANK_KEY,
  PRICE_GATE_ENABLED_KEY,
  FLOW_GATE_ENABLED_KEY,
  FLOW_PRICE_MATURITY_LAMBDA_KEY,
  emissionBarRank,
  FINNEY_PRICE_ONLY_FROM,
} from "./emission-pipeline.ts";
import {
  decodeEmissionGateRuntimeInfo,
  EMISSION_GATE_FROM_SPEC,
  EMISSION_GATE_RUNTIME_API,
  type EmissionGateRuntimeInfo,
} from "./emission-gate-runtime-api.ts";
import { readCreditedFlow } from "./credited-flow-runtime-api.ts";
import { readFinneyMarkets } from "./finney-markets.ts";
import { KV_ECONOMICS_CURRENT } from "./kv-keys.ts";
import { minerReadinessMethod } from "./miner-readiness.ts";
import {
  decodeLeU64,
  decodeLeU128,
  u64f64U128ToFloat,
  u96f32U128ToFloat,
} from "./network-parameters.ts";
import { encodeAccountId32 } from "./ss58.ts";
import { createSubtensorPinnedStorage } from "./subtensor-pinned-storage.ts";
import type { StorageReadResult } from "../workers/storage.ts";
import { readStore } from "./read-store.ts";
import { selectedNeuronAggregateStore } from "./neuron-aggregate-store.ts";
import { raoBigToTao } from "./lib/rao.ts";

type Row = Record<string, unknown>;

/** The registry supplies display names for matching registrations only. */
export const LIVE_ECONOMICS_SUBNETS_ARTIFACT_PATH = "/metagraph/subnets.json";

/** Public archive endpoint, the default every other chain-reading lane here
 * uses. Overridable per-deploy via LIVE_ECONOMICS_RPC_URL. */
export const LIVE_ECONOMICS_DEFAULT_RPC_URL =
  "https://archive.chain.opentensor.ai";

/**
 * twox128(<item name>) for every per-netuid map this sweep reads. Hardcoded
 * digests rather than runtime hashing, matching every other storage reader in
 * this repo (src/subnet-burn.ts, src/network-parameters.ts,
 * src/emission-drift-check.ts): a pallet item's digest is fixed for the life
 * of the item, and the names are recorded here so the mapping stays auditable.
 *
 * The eight items the emission harness also reads carry IDENTICAL digests
 * there -- held against tests/fixtures/emission-pipeline.json's own
 * `item_hashes` by tests/live-economics-refresh.test.ts, so the two lanes can
 * never drift onto different keys for the same storage item.
 */
export const ECONOMICS_STORAGE_MAPS = {
  /** SubtensorModule.SubnetAlphaIn -- u64 rao. */
  alpha_in_pool: "2ce12f7007574647d692ac7edf8b7a53",
  /** SubtensorModule.SubnetAlphaOut -- u64 rao. */
  alpha_out_pool: "7837978cc6746112a2c9e680a18cfcb9",
  /** SubtensorModule.SubnetTAO -- u64 rao. */
  tao_in_pool: "7a57dce016211512d1700561066b85a3",
  /** SubtensorModule.SubnetVolume -- u128 rao (wider than the pools above). */
  subnet_volume: "3c3226e141696000b4b239c65bc2b2b4",
  /** SubtensorModule.MaxAllowedUids -- u16. */
  max_uids: "fabe6b131d9fa6e6d6cacbe7586c3b8a",
  /** SubtensorModule.MaxAllowedValidators -- u16. */
  max_validators: "741b883d2519eed91857993bfd4df0ba",
  /** SubtensorModule.SubnetOwner -- AccountId32. */
  owner_coldkey: "36e3e82152c8758267395fe524fbbd16",
  /** SubtensorModule.SubnetOwnerHotkey -- AccountId32. */
  owner_hotkey: "68b7553499633fe05caf4d8a51aefe5c",
  /** SubtensorModule.Burn -- u64 rao, the live registration cost. */
  registration_cost: "01be1755d08418802946bca51b686325",
  /** SubtensorModule.SubnetMovingPrice -- fixed point, see decodeMovingPrice. */
  moving_price: "1abf1b0f4fd14f7b72ee50f9d91d5915",
  /**
   * SubtensorModule.SubnetMechanism -- u16. 0 is Stable, 1 is Dynamic.
   *
   * Read for the deregistration order (#10285), where it is not cosmetic:
   * `get_moving_alpha_price` returns a FLAT 1.0 for mechanism 0 rather than
   * the subnet's `moving_price`, so a Stable subnet sorts at the top of the
   * price order instead of the bottom. Every subnet on mainnet reads 1 today,
   * which is exactly why it has to be read rather than assumed -- the
   * assumption is invisible until one sudo call falsifies it.
   */
  subnet_mechanism: "306afce653cf1dfd6333a3c30d8d347e",
  /**
   * SubtensorModule.NetworkRegisteredAt -- u64 block height.
   *
   * The subnet's own registration height, which is both the immunity clock's
   * start and the pruning order's tie-break. The registry index carries a
   * `registered_at_block` too, but it is a publish-cycle behind this sweep
   * (see the `block` note below), and an immunity verdict computed from a
   * height read at a different block than the tip it is compared against is
   * exactly the kind of mixed-instant answer the pinning here exists to stop.
   */
  network_registered_at: "271d29b9b717ce3d8c571f1cbc180fa2",
  /** SubtensorModule.NetworkRegistrationAllowed -- bool, absent is FALSE. */
  registration_allowed: "d5fe74da02c7b4bbb340fb368eee3e77",
  /** SubtensorModule.MinerBurned -- U96F32 FRACTION, never rao. */
  miner_burned: "1eac6222ebba7feba4ca36a94736815e",
  /** SubtensorModule.SubnetEmissionEnabled -- bool, absent is TRUE. */
  emission_enabled: "c97bb5c5631e5f593b5bd2da84a5fa16",
  /** SubtensorModule.SubtokenEnabled -- bool, absent is FALSE. */
  subtoken_enabled: "e9348e9224ea06c9c2da12ce69e619c5",
  /** SubtensorModule.FirstEmissionBlockNumber -- u64 block height. */
  first_emission_block: "e4cfee4e36f2419d8863a3fda65c428f",
  /** SubtensorModule.SubnetTaoInEmission -- u64 rao. */
  tao_in_emission: "dd62ae7237581e8f6a684f1ecae06215",
  /** SubtensorModule.SubnetExcessTao -- u64 rao. */
  excess_tao: "857b0a5b920bc5e41cb0695a4b7d38e7",
  /** SubtensorModule.SubnetAlphaInEmission -- u64 rao. */
  alpha_in_emission: "1905df3b2516a166b6f9fba54fef1cd8",
  /** SubtensorModule.SubnetAlphaOutEmission -- u64 rao. NOT a constant 1.0:
   * it is a per-subnet halving curve that reads 1.0 today only because no
   * subnet has crossed its first threshold. */
  alpha_out_emission: "25257fbc5458419b7bc7e8c44c521521",
  /**
   * SubtensorModule.SubnetStakerYieldEma -- u64 nano-bps (runtime 508+).
   *
   * The chain's own measurement of what alpha stakers earn: each epoch it
   * annualises nominator dividends after take over the tempo's peak stake,
   * and blends that into this average (half-life StakerYieldHalfLifeBlocks,
   * 7 days by default). OptionQuery: absent until a subnet's first sample.
   */
  staker_yield_ema: "c65fe1b7623e85ea354c801b31ae35f8",
} as const;

/** SubnetStakerYieldEma stores whole basis points times this scale. */
export const STAKER_YIELD_EMA_SCALE = 1_000_000_000;

/** Network-level (non-map) items, read once at the same pinned block. */
const BASE_ECONOMICS_STORAGE_VALUES = {
  emission_bar_rank: EMISSION_BAR_RANK_KEY,
  /** SubtensorModule.PriceGateEnabled -- bool, absent means TRUE. */
  price_gate_enabled: PRICE_GATE_ENABLED_KEY,
  /** SubtensorModule.FlowGateEnabled -- bool, absent means FALSE. */
  flow_gate_enabled: FLOW_GATE_ENABLED_KEY,
  /** SubtensorModule.FlowPriceMaturityLambda -- U64F64, absent means 0. */
  flow_price_maturity_lambda: FLOW_PRICE_MATURITY_LAMBDA_KEY,
  /** SubtensorModule.TotalIssuance -- u64 rao. */
  total_issuance: "57c875e4cff74148e4628f264b974c80",
  /** SubtensorModule.EmissionGateBar -- U64F64 (theta). */
  emission_gate_bar: "7c9b0d2964cc73e7519676c3cc4d5df9",
  /** SubtensorModule.EmissionBarQuantile -- U64F64. */
  emission_bar_quantile: "a772007dde2ed63e0f21b5f9d7f16650",
  /** SubtensorModule.EmissionGateExponent -- U64F64; UNSET is not zero. */
  emission_gate_exponent: "88c70e8dd0cf4af3aeb977ba2eee1df4",
  /**
   * SubtensorModule.NetworkImmunityPeriod -- u64 blocks.
   *
   * How long after registration a subnet cannot be deregistered. Network-wide,
   * so it belongs with the other chain_state scalars rather than on each row.
   * Read 864,000 (~120 days) at block 8,808,300; the pallet's own mock carries
   * 1,296,000, so this is read rather than constant-folded.
   */
  network_immunity_period: "be4bea261cfe8a2b911e689c943bbd43",
  subnet_limit: "a336e39c4086c4d5f43b7e6dff8a04f6",
  cleanup_queue: "1b3f4fb9309f90f6e26d5767a2118eca",
  registration_queue: "7317bfa2e1d07976bf90ee457ab92d9c",
} as const;

export const ECONOMICS_STORAGE_VALUES = {
  ...BASE_ECONOMICS_STORAGE_VALUES,
  /** SubtensorModule.RemovalMode -- enum, 0 Burn / 1 Recycle; absent means Burn. */
  tao_removal_mode: "c85fdcb5bca625dcbfbc4618b50fd8cd",
  /** SubtensorModule.TotalTaoBurned -- u64 rao, absent means 0. */
  total_tao_burned: "4c64018ba8475248d0e12a4c69d89bac",
  /** SubtensorModule.TotalTaoRecycled -- u64 rao, absent means 0. */
  total_tao_recycled: "5ebed771c1b5aa7118785d812b018b98",
  /** SubtensorModule.PoolLiquidityTaxBps -- u16, absent means 0 (off). */
  pool_liquidity_tax_bps: "4df25233a2007b4979f87ea9f5743bd7",
  // The runtime rolls both counters at on_initialize. These refer to
  // block N-1 even if the removal mode has since changed in block N.
  tao_burned_last_block: "2691b8e1bf51be46f2d523e670d5ec1c",
  tao_recycled_last_block: "e150f83c641b0a98017a2dd1122d5ab9",
  issuance_accounting_gap: "c4e932510daf776c59b31dac102cd9b7",
  staker_yield_half_life_blocks: "89db9ac8a3964344aae4ef9860d9772e",
} as const;

type MapName = keyof typeof ECONOMICS_STORAGE_MAPS;
type StorageMaps = Record<MapName, Map<number, string>>;

/** A u64 rao map entry as TAO. `absentAsZero` distinguishes the two real
 * cases: a pool reserve that is simply not there is unknown (null), while a
 * disabled subnet's emission channel is a measured zero -- 57 subnets read 0
 * on both TAO channels and coercing that to null would hide a real reading. */
export function decodeRaoTao(
  raw: string | undefined,
  absentAsZero = false,
): number | null {
  const rao = decodeLeU64(raw);
  if (rao === null) return absentAsZero ? 0 : null;
  return raoBigToTao(rao);
}

/** A little-endian unsigned integer of `byteLen` bytes as a Number. Used for
 * the two u16 hyperparameters, which are small by construction. */
export function decodeLeUintNumber(
  raw: string | undefined,
  byteLen: number,
): number | null {
  if (typeof raw !== "string" || !raw.startsWith("0x")) return null;
  const body = raw.slice(2);
  if (body.length < byteLen * 2) return null;
  let value = 0;
  for (let i = byteLen * 2 - 2; i >= 0; i -= 2) {
    const byte = Number.parseInt(body.slice(i, i + 2), 16);
    if (!Number.isFinite(byte)) return null;
    value = value * 256 + byte;
  }
  return value;
}

/**
 * A Substrate bool where ABSENCE IS MEANINGFUL, not missing data.
 *
 * SubnetEmissionEnabled defaults to TRUE -- absent storage is enabled and
 * `0x00` is disabled -- so a naive "is the key set" check inverts the meaning
 * for the ~57 subnets that carry no entry at all. NetworkRegistrationAllowed
 * and SubtokenEnabled have no true-by-default behaviour and pass `false`.
 */
export function decodeOptionalBool(
  raw: string | undefined,
  fallback: boolean,
): boolean {
  if (raw === undefined) return fallback;
  if (raw === "0x00") return false;
  if (raw === "0x01") return true;
  return fallback;
}

/** First runtime with TAO removal accounting and the pool liquidity tax. */
export const TAO_REMOVAL_FROM_SPEC = 508;

// Runtime 508 emitted a report for each charge. From 509 this Identity
// map holds charges through the pinned state until the next report.
const PENDING_POOL_TAX_KEY = "0600f524fd5f543c88470e23c93948a9";

function decodePendingPoolTax(
  raw: string | undefined,
  block: number,
): PendingPoolTax | null {
  if (!raw || !/^0x[0-9a-fA-F]{48}$/.test(raw)) return null;
  const [start, tao, alpha] = decode(
    raw,
    (s) => [s.uint(8), s.uint(8), s.uint(8)] as const,
  );
  if (start === 0n || start > BigInt(block)) return null;
  return {
    start_block: start.toString(),
    tao_removed_rao: tao.toString(),
    alpha_recycled_rao: alpha.toString(),
  };
}

/**
 * SubtensorModule.RemovalMode. Absent is the runtime default, Burn: removed
 * TAO leaves Balances issuance while TotalIssuance keeps counting it. Null
 * for a byte the enum does not define, so a new mode is never read as an old
 * one.
 */
export function decodeTaoRemovalMode(
  raw: string | null | undefined,
): "burn" | "recycle" | null {
  if (raw === undefined || raw === null || raw === "0x00") return "burn";
  return raw === "0x01" ? "recycle" : null;
}

// v508+ writes the previous-block counters even at zero and stores the
// opening difference once at migration. Never invent a measurement when
// the key is missing, including on an upgrade boundary before migration.
function removalReadings(values: Record<string, string | null>) {
  const gap = decodeLeU128(values.issuance_accounting_gap);
  return {
    burned_last_block_rao:
      decodeLeU64(values.tao_burned_last_block)?.toString() ?? null,
    recycled_last_block_rao:
      decodeLeU64(values.tao_recycled_last_block)?.toString() ?? null,
    issuance_accounting_gap_rao:
      gap === null ? null : BigInt.asIntN(128, gap).toString(),
  };
}

// StakerYieldHalfLifeBlocks is a u64 ValueQuery whose setter rejects zero.
// Preserve the distinction between an explicit 50,400 and the default.
function yieldHalfLife(raw: string | null | undefined) {
  const blocks = raw === null ? 50_400n : decodeLeU64(raw);
  return {
    staker_yield_half_life_blocks: blocks ? blocks.toString() : null,
    staker_yield_half_life_defaulted: blocks ? raw === null : null,
  };
}

/** A ValueQuery u64 rao total as TAO: absent is the chain's own zero, and a
 * value of another width is null rather than a guess. */
export function decodeRaoTotal(raw: string | null | undefined): number | null {
  if (raw === undefined || raw === null) return 0;
  const rao = decodeLeU64(raw);
  return rao === null ? null : raoBigToTao(rao);
}

/** SubtensorModule.PoolLiquidityTaxBps, a little-endian u16. Absent is the
 * runtime default 0 (off). */
export function decodePoolLiquidityTaxBps(
  raw: string | null | undefined,
): number | null {
  if (raw === undefined || raw === null) return 0;
  if (!/^0x[0-9a-fA-F]{4}$/.test(raw)) return null;
  const bps = Number.parseInt(raw.slice(4, 6) + raw.slice(2, 4), 16);
  return bps <= MAX_POOL_LIQUIDITY_TAX_BPS ? bps : null;
}

/** AccountId32 storage value -> SS58, or null when absent/malformed. */
export function decodeAccountId(raw: string | undefined): string | null {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(raw)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = Number.parseInt(raw.slice(2 + i * 2, 4 + i * 2), 16);
  }
  return encodeAccountId32(bytes);
}

/**
 * SubnetMovingPrice: `I96F32`, a 128-bit word with 32 fractional bits, so the
 * value is `bits / 2^32`, full stop.
 *
 * Published as `moving_price_pinned`, the emission pipeline's stage-1 input
 * (#8744) and what `emission_share` is the share of (ADR 0023 decision 1).
 * Until #9224 it was decoded at U64F64, which published it 2^32 too small; the
 * error survived because the reconstruction only uses it as a ratio against
 * the other subnets', where a uniform factor cancels.
 *
 * It is NOT the alpha price. It used to be published as `alpha_price_tao`
 * too, and a parity check against the archive on 2026-12-03 found that field
 * off the runtime's price on 131 of 131 subnets: by 0.6% at the median and
 * 99.8% on a subnet registered days earlier, whose average had not caught up
 * with its pool. The price is now the runtime's own, read by
 * {@link decodeSubnetPrices}.
 */
export function decodeMovingPrice(raw: string | undefined): number | null {
  const bits = decodeLeU128(raw);
  return bits === null ? null : u96f32U128ToFloat(bits);
}

/**
 * The runtime API every subnet's alpha price is read from:
 * `SwapRuntimeApi::current_alpha_price_all() -> Vec<SubnetPrice>`, where
 * `SubnetPrice` is `{ netuid: u16, price: u64 }` and the price is rao of TAO
 * per alpha. It is what `current_alpha_price(netuid)` answers for each subnet,
 * which is the swap pallet's `current_price`: a balancer's weighted price over
 * the two reserves, so the plain reserve ratio (`spot_price_tao`) equals it
 * only while the weights are even. 1 TAO for a Stable subnet such as Root.
 */
export const ALPHA_PRICE_RUNTIME_CALL =
  "SwapRuntimeApi_current_alpha_price_all";

/** A SCALE compact length prefix: the count and the bytes it took. Modes 0-2
 * only -- a 2^30-entry vector is not a list of subnets. */
function decodeCompactLength(
  bytes: Uint8Array,
  source = "current_alpha_price_all",
): [number, number] {
  const mode = bytes[0]! & 3;
  if (mode === 0) return [bytes[0]! >> 2, 1];
  if (mode === 1 && bytes.length >= 2)
    return [(bytes[0]! | (bytes[1]! << 8)) >>> 2, 2];
  if (mode === 2 && bytes.length >= 4)
    return [
      (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>>
        2,
      4,
    ];
  throw new Error(`${source}: unsupported length prefix`);
}

// Both queues are SCALE Vecs with an empty ValueQuery default. Only the
// counts participate in do_register_network. A cleanup still holds a slot.
function queueCount(raw: string | null, cleanup: boolean): number {
  if (raw === null) return 0;
  if (!/^0x(?:[0-9a-f]{2})+$/i.test(raw))
    throw new Error("Invalid subnet queue");
  const bytes = Uint8Array.from(raw.slice(2).match(/../g)!, (pair) =>
    Number.parseInt(pair, 16),
  );
  const [count, offset] = decodeCompactLength(bytes, "subnet queue");
  let end = offset;
  if (cleanup) {
    end += count * 2;
  } else {
    // Finney 502 NetworkRegistrationInfo. Skip two AccountId32s and
    // mechid, an optional SubnetIdentityV3 (eight byte vectors), then
    // the lock balance, median price, registration block and lock ID.
    for (let i = 0; i < count; i++) {
      end += 66;
      const identity = bytes[end++];
      if (identity === 1) {
        for (let field = 0; field < 8; field++) {
          const [size, prefix] = decodeCompactLength(
            bytes.subarray(end),
            "subnet identity",
          );
          end += prefix + size;
        }
      } else if (identity !== 0) {
        throw new Error("Invalid queued registration");
      }
      end += 8 + 16 + 8 + 4;
    }
  }
  if (bytes.length !== end) throw new Error("Invalid subnet queue length");
  return count;
}

export function registrationCapacity(
  active: number,
  limit: string | null,
  cleanup: string | null,
  pending: string | null,
) {
  const cap =
    limit && /^0x[0-9a-f]{4}$/i.test(limit)
      ? decodeLeUintNumber(limit, 2)
      : null;
  const cleaning = queueCount(cleanup, true);
  const waiting = queueCount(pending, false);
  return {
    active_subnets: active,
    subnet_limit: cap,
    subnets_in_cleanup: cleaning,
    queued_registrations: waiting,
    available_slots: cap === null ? null : Math.max(0, cap - active - cleaning),
    pruning_required:
      cap === null ? null : active + cleaning >= cap && cleaning <= waiting,
  };
}

/**
 * Decode `current_alpha_price_all`'s answer into netuid -> price in TAO.
 *
 * Throws on any byte it cannot account for: a misread here would publish a
 * wrong price for every subnet, and the refresh treats a throw as one skipped
 * window, which keeps the last good blob serving.
 */
export function decodeSubnetPrices(raw: string): Map<number, number> {
  const hex = raw.slice(2);
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  if (bytes.length === 0)
    throw new Error("current_alpha_price_all: empty answer");
  const [count, offset] = decodeCompactLength(bytes);
  if (bytes.length !== offset + count * 10)
    throw new Error("current_alpha_price_all: length does not match entries");
  const prices = new Map<number, number>();
  for (let i = 0; i < count; i += 1) {
    const at = offset + i * 10;
    const netuid = bytes[at]! | (bytes[at + 1]! << 8);
    let rao = 0n;
    for (let b = 7; b >= 0; b -= 1)
      rao = (rao << 8n) | BigInt(bytes[at + 2 + b]!);
    prices.set(netuid, raoBigToTao(rao));
  }
  return prices;
}

/** Per-netuid aggregates from the `neurons` table. */
export interface NeuronAggregate {
  uid_count: number;
  validator_count: number;
  total_stake_alpha: number | null;
  max_stake_alpha: number | null;
}

/** SQLite returns NULL for SUM/MAX over an empty group. `Number(null)` is a
 * perfectly finite 0, so the null check has to come FIRST -- otherwise "we
 * measured nothing" is published as "we measured zero stake". */
function finiteOrNull(value: unknown): number | null {
  if (value == null) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

export function indexNeuronAggregates(
  rows: Row[] | null | undefined,
): Map<number, NeuronAggregate> {
  const out = new Map<number, NeuronAggregate>();
  for (const row of Array.isArray(rows) ? rows : []) {
    const netuid = Number(row?.netuid);
    if (!Number.isInteger(netuid) || netuid < 0) continue;
    out.set(netuid, {
      uid_count: Number(row.uid_count) || 0,
      validator_count: Number(row.validator_count) || 0,
      total_stake_alpha: finiteOrNull(row.total_stake_alpha),
      max_stake_alpha: finiteOrNull(row.max_stake_alpha),
    });
  }
  return out;
}

/**
 * Did the chain answer ANYTHING for this netuid?
 *
 * A netuid the registry index lists but that every one of the storage maps
 * came back empty for is not a subnet with all-zero economics -- it is a
 * netuid this sweep learned nothing about, and emitting a row of nulls and
 * zeroes for it would publish a confident answer built from no reading at all.
 * Omitting it also keeps `summary.with_economics_count` honest, which is what
 * the content floor (and resolveLiveEconomics's own row-count gate) is
 * measured against: a node that answers nothing produces zero rows and the
 * floor blocks the write, instead of a full-looking blob of empty subnets
 * shadowing the complete R2 artifact.
 */
export function subnetHasChainData(netuid: number, maps: StorageMaps): boolean {
  for (const map of Object.values(maps)) {
    if (map.has(netuid)) return true;
  }
  return false;
}

/**
 * One subnet's `economics` block, in the shape the artifact builder consumes.
 *
 * The key set is the contract here -- schemas-src/shared.ts's
 * SubnetEconomicsSchema is `.strict()`, and the KV tier shadows R2, so a
 * missing key is a field that vanishes from the API rather than one that falls
 * back. tests/live-economics-refresh.test.ts holds this against the builder's
 * own output and against that schema.
 */
export function buildSubnetEconomics(
  netuid: number,
  maps: StorageMaps,
  neurons: NeuronAggregate | undefined,
  prices: ReadonlyMap<number, number>,
  runtimeGate?: EmissionGateRuntimeInfo,
  flowGateEnabled = false,
): Row {
  const get = (name: MapName) => maps[name].get(netuid);
  const registrationAllowed = decodeOptionalBool(
    get("registration_allowed"),
    false,
  );
  const validatorCount = neurons?.validator_count ?? 0;
  const minerBurnedBits = decodeLeU128(get("miner_burned"));
  const firstEmissionBlock = decodeLeU64(get("first_emission_block"));
  const subnetVolumeRao = decodeLeU128(get("subnet_volume"));
  const stakerYieldEma = decodeLeU64(get("staker_yield_ema"));
  return {
    // --- pool + hyperparameter reads -----------------------------------
    alpha_in_pool: decodeRaoTao(get("alpha_in_pool")),
    alpha_out_pool: decodeRaoTao(get("alpha_out_pool")),
    // The runtime's price at the pinned block; null for a subnet the runtime
    // does not report one for, never a substitute.
    alpha_price_tao: prices.get(netuid) ?? null,
    max_stake_alpha: neurons?.max_stake_alpha ?? null,
    max_uids: decodeLeUintNumber(get("max_uids"), 2) ?? 0,
    max_validators: decodeLeUintNumber(get("max_validators"), 2) ?? 0,
    // num_uids - validators, floored at 0, exactly as the SDK path derived it.
    miner_count: Math.max(0, (neurons?.uid_count ?? 0) - validatorCount),
    owner_coldkey: decodeAccountId(get("owner_coldkey")),
    owner_hotkey: decodeAccountId(get("owner_hotkey")),
    registration_allowed: registrationAllowed,
    registration_cost_tao: decodeRaoTao(get("registration_cost")),
    subnet_volume_tao:
      subnetVolumeRao === null ? null : raoBigToTao(subnetVolumeRao),
    tao_in_pool_tao: decodeRaoTao(get("tao_in_pool")),
    total_stake_alpha: neurons?.total_stake_alpha ?? null,
    validator_count: validatorCount,
    // --- v440 emission-pipeline inputs (#8743/#8744) --------------------
    alpha_in_emission: decodeRaoTao(get("alpha_in_emission"), true),
    alpha_out_emission: decodeRaoTao(get("alpha_out_emission"), true),
    emission_enabled: decodeOptionalBool(get("emission_enabled"), true),
    excess_tao: decodeRaoTao(get("excess_tao"), true),
    first_emission_block:
      firstEmissionBlock === null ? null : Number(firstEmissionBlock),
    miner_burned_fraction:
      minerBurnedBits === null ? null : u96f32U128ToFloat(minerBurnedBits),
    moving_price_pinned: decodeMovingPrice(get("moving_price")),
    ...(runtimeGate
      ? {
          emission_gate: runtimeGate.inspection,
          emission_effective_price: runtimeGate.effectivePrice,
          ...(flowGateEnabled
            ? {
                emission_flow_gate_multiplier: runtimeGate.flowGateMultiplier,
              }
            : {}),
        }
      : {}),
    // Nano-bps to bps. Absent before a subnet's first sample, where the
    // runtime falls back to a seed it derives and never measured; that seed
    // is not published as a measurement.
    ...(stakerYieldEma !== null
      ? { staker_yield_bps: Number(stakerYieldEma) / STAKER_YIELD_EMA_SCALE }
      : {}),
    // Read at the pinned block here, so it agrees with its own companion by
    // construction. The pair is kept because the R2 tier still has two
    // instants and the published shape is shared.
    registration_allowed_pinned: registrationAllowed,
    subtoken_enabled: decodeOptionalBool(get("subtoken_enabled"), false),
    tao_in_emission_tao: decodeRaoTao(get("tao_in_emission"), true),
    // --- deregistration-order inputs (#10285) ---------------------------
    // Both default rather than null: the pallet reads these maps with
    // ValueQuery, so an absent key IS the default there, and publishing null
    // would make a subnet the ordering can rank look like one it cannot.
    // `DefaultZeroU16` for the mechanism, and a registration height of 0 for
    // a subnet that predates the map -- which is never immune, and sorts
    // first on the tie-break, exactly as the pallet would treat it.
    subnet_mechanism: decodeLeUintNumber(get("subnet_mechanism"), 2) ?? 0,
    registered_at_block: Number(
      decodeLeU64(get("network_registered_at")) ?? 0n,
    ),
  };
}

interface KvLike {
  put(key: string, value: string): Promise<unknown>;
}

export interface LiveEconomicsRefreshDeps {
  readArtifact?: (env: Env, path: string) => Promise<StorageReadResult>;
  fetchImpl?: typeof fetch;
  /** Clock seam; stamps generated_at / captured_at. */
  now?: () => number;
  timeoutMs?: number;
}

export interface LiveEconomicsRefreshResult {
  ok: boolean;
  written?: boolean;
  reason?: string;
  block?: number;
  subnet_count?: number;
  with_economics_count?: number;
  captured_at?: string;
}

/**
 * One refresh tick: read the registry index, sweep the chain at one pinned
 * block, aggregate D1, build the blob with the shared builder, and publish it
 * to KV only if it clears the content floor.
 *
 * Returns a summary and never throws -- see the module header on why this lane
 * is tolerant rather than loud.
 */
export async function refreshLiveEconomics(
  env: Env,
  deps: LiveEconomicsRefreshDeps = {},
): Promise<LiveEconomicsRefreshResult> {
  if (typeof deps.readArtifact !== "function") {
    return { ok: false, reason: "reader_unavailable" };
  }
  const kv: KvLike | undefined = env.METAGRAPH_CONTROL;
  if (!kv?.put) return { ok: false, reason: "kv_binding_missing" };
  // Whichever store holds the metagraph (#10158). This publishes the
  // live-economics KV blob from a full neuron aggregate plus the alpha price
  // history -- off a frozen table it would republish yesterday's economics
  // every three hours, with a fresh timestamp on it.
  // The neuron aggregate is the native state's alone: the relational
  // `neurons` table it once fell back to is no longer written, so a read
  // store without the native aggregate is no store.
  const native = selectedNeuronAggregateStore(env);
  const db = readStore(env, ["subnet_snapshots"]);
  if (!native || !db?.query) return { ok: false, reason: "store_unavailable" };

  const now = deps.now ?? Date.now;
  try {
    const read = await deps.readArtifact(
      env,
      LIVE_ECONOMICS_SUBNETS_ARTIFACT_PATH,
    );
    if (!read.ok) return { ok: false, reason: "subnets_artifact_unavailable" };
    const index = (read.data ?? {}) as { subnets?: unknown; network?: unknown };
    const subnets = (Array.isArray(index.subnets) ? index.subnets : []).filter(
      (row: Row) => Number.isInteger(row?.netuid),
    ) as Row[];
    if (subnets.length === 0) {
      // An index with no usable rows is a broken input, not an empty network.
      // Publishing from it would write an empty blob over a good KV value.
      return { ok: false, reason: "no_subnets_in_index" };
    }
    const directory = new Map(subnets.map((row) => [row.netuid, row]));

    const storage = createSubtensorPinnedStorage({
      rpcUrl:
        env.LIVE_ECONOMICS_RPC_URL ||
        env.CHAIN_HEAD_RPC_URL ||
        LIVE_ECONOMICS_DEFAULT_RPC_URL,
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.timeoutMs,
    });
    const { blockNumber, blockHash } = await storage.pinHead(true);
    const netuids = await storage.activeNetuids(blockHash);

    // `block` is the instant ECONOMICS_FIELD_SOURCES calls `read_at: "capture"`
    // -- the height the row's values were read at. On this lane that is the
    // block we just pinned: every one of the thirteen fields below comes from a
    // storage map read at `blockHash`, and there is no bulk call at a second
    // height the way the retired SDK path had.
    //
    // The index's own `block` is NOT that. It is the last registry publish's
    // bulk-call height, so it drifts a full publish cycle behind this sweep --
    // measured 2026-08-03 on the live tier, the served row carried block
    // 8755515 against a chain_state.block of 8762721, 7206 blocks (~24h) of
    // skew. Inheriting it stamps every row with a height none of its values
    // were read at, which is worse than no height because it looks like
    // provenance.
    const maps = {} as StorageMaps;
    for (const [name, hash] of Object.entries(ECONOMICS_STORAGE_MAPS)) {
      maps[name as MapName] = await storage.readNetuidMap(
        hash,
        blockHash,
        netuids,
      );
    }
    const runtimeSpec =
      blockNumber >= FINNEY_PRICE_ONLY_FROM
        ? await storage.runtimeSpec(blockHash)
        : null;
    const hasRemovalAccounting =
      runtimeSpec !== null && runtimeSpec >= TAO_REMOVAL_FROM_SPEC;
    const values = await storage.readValues(
      hasRemovalAccounting
        ? ECONOMICS_STORAGE_VALUES
        : BASE_ECONOMICS_STORAGE_VALUES,
      blockHash,
    );
    const prices = decodeSubnetPrices(
      await storage.callRuntime(ALPHA_PRICE_RUNTIME_CALL, "0x", blockHash),
    );

    const neuronRows = await native.aggregateRows();
    const neurons = indexNeuronAggregates(neuronRows);
    // `now` threaded, not defaulted: every other timestamp in this tick comes
    // from the injected clock, and a cutoff read off Date.now would put the
    // window on a different clock from the rows it bounds.
    const historyRows = await db.query(ALPHA_PRICE_DAYS_SQL, [
      alphaPriceHistoryCutoff(undefined, now),
    ]);
    const priceHistoryByNetuid = indexAlphaPriceHistoryByNetuid(historyRows);
    const priceHourByNetuid = indexAlphaPriceHourByNetuid(
      await db.query(ALPHA_PRICE_HOUR_SQL, []),
    );

    const hasGateApi =
      runtimeSpec !== null && runtimeSpec >= EMISSION_GATE_FROM_SPEC;
    const runtimeGateInfo = hasGateApi
      ? decodeEmissionGateRuntimeInfo(
          await storage.callRuntime(EMISSION_GATE_RUNTIME_API, "0x", blockHash),
        )
      : null;
    const flow = hasGateApi ? await readCreditedFlow(storage, blockHash) : null;
    const runtimeGateByNetuid = runtimeGateInfo
      ? new Map(runtimeGateInfo.map((info) => [info.netuid, info]))
      : null;
    const priceGateEnabled = hasGateApi
      ? decodeOptionalBool(values.price_gate_enabled ?? undefined, true)
      : true;
    const flowGateEnabled = hasGateApi
      ? decodeOptionalBool(values.flow_gate_enabled ?? undefined, false)
      : false;
    const maturityLambdaRaw = hasGateApi
      ? decodeLeU128(values.flow_price_maturity_lambda)
      : null;
    const pendingTax =
      runtimeSpec !== null && runtimeSpec >= 509
        ? await storage.readNetuidMap(PENDING_POOL_TAX_KEY, blockHash, netuids)
        : null;
    const markets = await readFinneyMarkets(
      storage,
      blockNumber,
      blockHash,
      netuids,
    );
    const economicsByNetuid = new Map<number, Row>();
    const pinnedSubnets: Row[] = [];
    for (const netuid of netuids) {
      if (!subnetHasChainData(netuid, maps)) continue;
      const row = directory.get(netuid);
      const gate = runtimeGateByNetuid?.get(netuid);
      const credited = flow?.rows?.get(netuid);
      const economics = buildSubnetEconomics(
        netuid,
        maps,
        neurons.get(netuid),
        prices,
        gate,
        flowGateEnabled,
      );
      economicsByNetuid.set(netuid, {
        ...economics,
        ...(credited ? { credited_flow: credited } : {}),
        ...(pendingTax && netuid !== 0
          ? {
              pending_pool_tax: decodePendingPoolTax(
                pendingTax.get(netuid),
                blockNumber,
              ),
            }
          : {}),
        ...markets?.rows.get(netuid),
      });
      if (
        row &&
        (netuid === 0 ||
          row.registered_at_block === economics.registered_at_block)
      ) {
        pinnedSubnets.push({ ...row, block: blockNumber });
        continue;
      }
      // Until the directory catches up, keep the current registration.
      // Never carry its predecessor's name or price comparisons into it.
      priceHistoryByNetuid.delete(netuid);
      priceHourByNetuid.delete(netuid);
      pinnedSubnets.push({
        netuid,
        name: `Subnet ${netuid}`,
        slug: `sn-${netuid}`,
        block: blockNumber,
      });
    }
    const stampedAt = new Date(now()).toISOString();
    const totalIssuance = decodeLeU64(values.total_issuance);
    const gateBar = decodeLeU128(values.emission_gate_bar);
    const quantile = decodeLeU128(values.emission_bar_quantile);
    const exponent = decodeLeU128(values.emission_gate_exponent);
    if (values.emission_gate_exponent != null && exponent === null) {
      throw new Error("Invalid EmissionGateExponent");
    }
    const immunityPeriodRaw = decodeLeU64(values.network_immunity_period);
    const immunityPeriod =
      immunityPeriodRaw === null ? null : Number(immunityPeriodRaw);
    const economics = buildEconomicsArtifact({
      subnets: pinnedSubnets,
      economicsByNetuid,
      generatedAt: stampedAt,
      network: typeof index.network === "string" ? index.network : null,
      capturedAt: stampedAt,
      priceHistoryByNetuid,
      priceHourByNetuid,
      readinessMethod: minerReadinessMethod(env),
      // ABSENT, not partial, when issuance could not be read. Every share in
      // the decomposition is checked against the issuance-derived block
      // emission, so a chain_state without it is a block number that looks
      // like provenance and proves nothing -- and the builder omits the key
      // entirely on null, which is the shape ChainStateSchema documents for a
      // degraded run.
      chainState:
        totalIssuance === null
          ? null
          : {
              block: blockNumber,
              block_hash: blockHash,
              ...(runtimeSpec !== null ? { spec_version: runtimeSpec } : {}),
              ...(markets ? { lending: markets.lending } : {}),
              ...(flow?.params ? { flow_params: flow.params } : {}),
              total_issuance_tao: raoBigToTao(totalIssuance),
              emission_gate_bar:
                gateBar === null ? null : u64f64U128ToFloat(gateBar),
              emission_bar_quantile:
                quantile === null ? null : u64f64U128ToFloat(quantile),
              emission_bar_rank: emissionBarRank(
                values.emission_bar_rank,
                blockNumber,
              ),
              ...(hasGateApi
                ? {
                    emission_price_gate_enabled: priceGateEnabled,
                    emission_flow_gate_enabled: flowGateEnabled,
                    emission_price_maturity_lambda:
                      maturityLambdaRaw === null
                        ? null
                        : u64f64U128ToFloat(maturityLambdaRaw),
                  }
                : {}),
              // Since runtime 508 a removal either burns (TotalIssuance keeps
              // counting the TAO) or recycles (it leaves). Without the mode
              // and the totals, total_issuance_tao cannot be read as supply.
              ...(hasRemovalAccounting
                ? {
                    ...yieldHalfLife(values.staker_yield_half_life_blocks),
                    tao_removal: {
                      ...removalReadings(values),
                      mode: decodeTaoRemovalMode(values.tao_removal_mode),
                      burned_tao: decodeRaoTotal(values.total_tao_burned),
                      recycled_tao: decodeRaoTotal(values.total_tao_recycled),
                    },
                    pool_liquidity_tax_bps: decodePoolLiquidityTaxBps(
                      values.pool_liquidity_tax_bps,
                    ),
                  }
                : {}),
              // The original GraphQL Int may only carry whole exponents
              // in range. Check the bits before conversion to double.
              emission_gate_exponent:
                exponent !== null &&
                exponent % (1n << 64n) === 0n &&
                exponent >> 64n <= 2_147_483_647n
                  ? Number(exponent >> 64n)
                  : null,
              emission_gate_exponent_value:
                exponent === null ? null : u64f64U128ToFloat(exponent),
              // Null, never a fallback constant. The deregistration order
              // (#10285) declines rather than guessing an immunity window: a
              // wrong window silently moves subnets between "prunable" and
              // "immune", and the ordering would still look plausible.
              network_immunity_period: immunityPeriod,
              ...registrationCapacity(
                netuids.length - 1,
                values.subnet_limit,
                values.cleanup_queue,
                values.registration_queue,
              ),
            },
    });
    // Match build-artifacts + refresh-economics: resolveLiveEconomics rejects
    // an off-contract blob (-> R2 fallback), so the stamp is not optional.
    economics.contract_version = CONTRACT_VERSION;

    // buildEconomicsArtifact always emits a summary carrying this count, so it
    // is read directly rather than through an `?? 0` that could never fire.
    const withEconomicsCount = (
      economics.summary as { with_economics_count: number }
    ).with_economics_count;
    const floor = shouldPublishEconomics(
      {
        with_economics_count: withEconomicsCount,
        captured_at: economics.captured_at,
      },
      netuids.length,
    );
    if (!floor.publish) {
      // The content floor, shared verbatim with the script fallback: never
      // overwrite a good live value with an empty / near-empty blob.
      return {
        ok: false,
        written: false,
        reason: `content_floor:${floor.reason}`,
        block: blockNumber,
        subnet_count: netuids.length,
        with_economics_count: withEconomicsCount,
      };
    }

    if (withEconomicsCount !== netuids.length) {
      throw new Error("Incomplete economics membership");
    }
    await kv.put(KV_ECONOMICS_CURRENT, JSON.stringify(economics));
    return {
      ok: true,
      written: true,
      block: blockNumber,
      subnet_count: netuids.length,
      with_economics_count: withEconomicsCount,
      captured_at: stampedAt,
    };
  } catch (error) {
    // One failed tick is one stale window, never an overwrite: the KV value
    // and the R2 fallback both survive untouched. handleScheduled records the
    // ok:false cron outcome, so this is contained without being silent.
    console.error(
      "[live-economics-refresh]",
      error instanceof Error ? error.message : String(error),
    );
    return { ok: false, written: false, reason: "unreachable" };
  }
}
