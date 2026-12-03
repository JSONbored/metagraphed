// Live current registration (recycle/burn) cost for one subnet (#6321), via
// RPC. Shared by GET /api/v1/subnets/{netuid}/burn.
//
// min_burn_tao/max_burn_tao (src/subnet-hyperparams.ts, from the
// subnet_hyperparams D1/Postgres tier) are the static floor/ceiling — the
// actual current price sits anywhere between the two, moving with recent
// registration activity (an auction-like mechanism), and isn't derivable
// from the bounds alone. SubtensorModule::Burn is the chain's own live
// current value, confirmed live 2026-07-17 to match exactly what the
// Bittensor SDK's own `Subtensor.recycle(netuid)` helper returns
// (`get_hyperparameter(param_name="Burn", netuid=netuid)`, then
// `Balance.from_rao`) — same u64-rao StorageMap<NetUid, u64> shape as
// SubtensorModule::RAORecycledForRegistration (src/subnet-recycled.ts),
// so this mirrors that file's live-RPC + KV-cache approach rather than
// adding a new capture pipeline. Cached for a much shorter TTL than
// recycled_tao's 600s: registration bursts can move this within minutes.
//
// Storage key = twox128("SubtensorModule") ++ twox128("Burn") ++ <netuid as
// u16, little-endian, Identity hasher — no hash on the map key itself>. The
// twox128 prefix pair is fixed (hardcoded below, matching subnet-
// recycled.mjs's/sudo-key.ts's own precedent) since twox128 needs XXHash64,
// not in Node's built-in crypto and not worth implementing for two constant
// strings; only the trailing 2-byte netuid suffix is computed per request.
// Verified live against finney (bittensor 10.5.0,
// substrate.create_storage_key("SubtensorModule", "Burn", [netuid])) and via
// a raw state_getStorage RPC call for netuid 1 (result 0x20a1070000000000 =
// 500000 rao, matching Subtensor.recycle(1) exactly).
//
// Pinned to the finalized head (#13609). Burn decays every block, and an
// unpinned read answers at whatever block the endpoint's best head is -- on
// 2026-12-03 that was one ahead of the archive on five subnets, so no reader
// could say which block a value belonged to. The read now takes the finalized
// head's hash, reads Burn at that hash, and publishes the block's number and
// hash beside the value; a pin that cannot be established serves null rather
// than an unattributed value.

import { readLiveRpcCache, writeLiveRpcCache } from "./live-rpc-cache.ts";
import { chainRpcResult } from "./chain-rpc.ts";

import { isU16Netuid } from "./subnet-recycled.ts";
import {
  type ChainNetworkId,
  networkKvKey,
  rpcUrlForNetwork,
} from "./chain-network.ts";

export const BURN_KV_TTL = 120; // seconds — moves within minutes during registration bursts
// Logical retry seconds; physical KV expiration is at least 60 seconds.
export const BURN_NEGATIVE_KV_TTL = 10;
export const BURN_RPC_TIMEOUT_MS = 5000;

// twox128("SubtensorModule") ++ twox128("Burn").
const BURN_STORAGE_KEY_PREFIX =
  "0x658faa385070e074c85bf6b568cf055501be1755d08418802946bca51b686325";

// netuid (0..65535) as a u16, little-endian, 2 hex bytes — the Identity-hashed
// map-key suffix appended to the fixed prefix above. Same shape as subnet-
// recycled.mjs's own helper, duplicated rather than imported (self-contained
// file convention this codebase already uses for account-balance.ts/
// sudo-key.ts's own decode helpers).
function netuidStorageKeySuffix(netuid: number): string {
  const lo = (netuid % 256).toString(16).padStart(2, "0");
  const hi = Math.floor(netuid / 256)
    .toString(16)
    .padStart(2, "0");
  return lo + hi;
}

const BLOCK_HASH = /^0x[0-9a-fA-F]{64}$/;

/** A header's block number: a "0x"-prefixed hex string, as Substrate's
 * `chain_getHeader` returns it, or null for anything else. */
function headerNumber(header: unknown): number | null {
  const number =
    header && typeof header === "object"
      ? (header as { number?: unknown }).number
      : null;
  if (typeof number !== "string" || !/^0x[0-9a-fA-F]{1,13}$/.test(number))
    return null;
  return Number.parseInt(number.slice(2), 16);
}

// Decode a "0x"-prefixed, 16-hex-char (8-byte) little-endian u64 into a
// BigInt. Returns null for anything else (malformed/short/absent result).
function decodeLeU64(hex: unknown): bigint | null {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]{16}$/.test(hex)) {
    return null;
  }
  let value = 0n;
  for (let i = hex.length - 2; i >= 2; i -= 2) {
    value = (value << 8n) | BigInt(parseInt(hex.slice(i, i + 2), 16));
  }
  return value;
}

import type { FieldSources } from "./field-provenance.ts";
import { raoBigToTao } from "./lib/rao.ts";

type Row = Record<string, unknown>;

// Query the live current burn/registration cost for one subnet. Uses
// METAGRAPH_CONTROL KV (120s TTL, same binding as loadSubnetRecycled/
// loadSudoKey) when present; burn_tao is null on RPC failure or a malformed
// result (schema-stable, never throws). A subnet with a genuinely zero burn
// cost reads back the chain's own 0x00...0 ValueQuery default, decoding to a
// real 0, not null.
/**
 * Where each published value came from (#9104).
 *
 * One field, one read: the current registration cost for this subnet, straight
 * off SubtensorModule.Burn. The rao-to-TAO division keeps it `measured` -- the
 * value is still that single storage read, in the unit a caller wants.
 */
export const SUBNET_BURN_FIELD_SOURCES = {
  burn_tao: { kind: "measured", storage: "SubtensorModule.Burn" },
  // The finalized block the read was pinned to (#13609); same entries as
  // subnet-conviction's queried_at_block and the basket captures.
  block_number: { kind: "measured", storage: "System.Number" },
  block_hash: { kind: "measured", storage: "System.BlockHash" },
} as const satisfies FieldSources;

async function loadSubnetBurnSnapshot(
  env: Env,
  netuid: number,
  network?: ChainNetworkId,
): Promise<Row> {
  if (!isU16Netuid(netuid)) {
    throw new RangeError("netuid must be an integer in the u16 range 0..65535");
  }

  // Testnet runs its own registration auction with its own subnets — netuid 400
  // has a real burn value there and does not exist on finney at all — so the
  // cache key must carry the network or one chain's price would be served as
  // the other's.
  const cacheKey = networkKvKey(`burn:${netuid}`, network);
  const kv = env?.METAGRAPH_CONTROL;

  if (typeof kv?.get === "function") {
    try {
      const cached = await readLiveRpcCache(kv, cacheKey);
      if (cached) return cached as Row;
    } catch {
      // KV read failure is non-fatal — fall through to the live RPC.
    }
  }

  const queriedAt = new Date().toISOString();
  let burnTao: number | null = null;
  let blockNumber: number | null = null;
  let blockHash: string | null = null;
  let rpcOk = false;

  try {
    // One deadline for the three reads, so the route's budget is unchanged.
    const signal = AbortSignal.timeout(BURN_RPC_TIMEOUT_MS);
    const url = rpcUrlForNetwork(network);
    // `undefined` for a failed or non-ok call; the decoded result otherwise.
    const call = async (method: string, params: unknown[]) => {
      const rpcResp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return rpcResp.ok ? chainRpcResult(await rpcResp.json()) : undefined;
    };
    const hash = await call("chain_getFinalizedHead", []);
    const number =
      typeof hash === "string" && BLOCK_HASH.test(hash)
        ? headerNumber(await call("chain_getHeader", [hash]))
        : null;
    if (number !== null) {
      const storageKey =
        BURN_STORAGE_KEY_PREFIX + netuidStorageKeySuffix(netuid);
      const raw = await call("state_getStorage", [storageKey, hash]);
      const rao = decodeLeU64(raw);
      if (rao != null) {
        burnTao = raoBigToTao(rao);
        rpcOk = true;
      } else if (raw === null) {
        // Genuinely unset storage reads as a real zero, not a failure —
        // mirrors loadSubnetRecycled's / loadSudoKey's unset-storage case.
        burnTao = 0;
        rpcOk = true;
      }
      if (rpcOk) {
        blockNumber = number;
        blockHash = hash as string;
      }
    }
  } catch {
    // RPC fetch failed — burn_tao stays null.
  }

  const payload: Row = {
    schema_version: 1,
    netuid,
    burn_tao: burnTao,
    block_number: blockNumber,
    block_hash: blockHash,
    queried_at: queriedAt,
  };

  if (typeof kv?.put === "function") {
    try {
      await writeLiveRpcCache(kv, cacheKey, payload, {
        ttlSeconds: rpcOk ? BURN_KV_TTL : BURN_NEGATIVE_KV_TTL,
        negative: !rpcOk,
      });
    } catch {
      // KV write failure is non-fatal.
    }
  }

  return payload;
}

/**
 * The served scorecard: the snapshot above plus its provenance map.
 *
 * Attached outside the loader so it never enters the KV blob -- at a 600s TTL
 * an entry cached before #9104 would otherwise serve without provenance for the
 * rest of its life. It is also the single point REST, GraphQL and MCP all
 * inherit it from, rather than three call sites kept in step by hand.
 */
export async function loadSubnetBurn(
  env: Env,
  netuid: number,
  network?: ChainNetworkId,
): Promise<Row> {
  return {
    ...(await loadSubnetBurnSnapshot(env, netuid, network)),
    field_sources: SUBNET_BURN_FIELD_SOURCES,
  };
}
