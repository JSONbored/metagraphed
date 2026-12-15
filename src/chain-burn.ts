// Rank live registration costs for the active IDs at one finalized hash.
// NetworksAdded defines membership. TotalNetworks is only its cross-check.
// Query all Burn keys together, including sparse IDs and genuine zero prices.

import { chainStorageChanges } from "./chain-rpc-read.ts";
import { createSubtensorPinnedStorage } from "./subtensor-pinned-storage.ts";
import { readLiveRpcCache, writeLiveRpcCache } from "./live-rpc-cache.ts";
import { chainRpc } from "./chain-rpc.ts";
import {
  type ChainNetworkId,
  networkKvKey,
  rpcUrlForNetwork,
} from "./chain-network.ts";
import type { FieldSources } from "./field-provenance.ts";
import { raoBigToTao } from "./lib/rao.ts";

type Row = Record<string, unknown>;

/** Seconds. Matches the per-subnet route: burn moves within minutes during a
 * registration burst, so a long TTL would serve a stale price for a decision that
 * costs TAO. */
export const CHAIN_BURN_KV_TTL = 120;
/** A failed read is re-tried soon rather than cached as an answer. */
// Logical retry seconds; physical KV expiration is at least 60 seconds.
export const CHAIN_BURN_NEGATIVE_KV_TTL = 10;
export const CHAIN_BURN_RPC_TIMEOUT_MS = 12_000;

// twox128("SubtensorModule") ++ twox128("Burn"). Same fixed prefix the per-subnet
// route uses; twox128 needs XXHash64, which Node's crypto does not carry and which is
// not worth implementing for two constant strings.
const BURN_STORAGE_KEY_PREFIX =
  "0x658faa385070e074c85bf6b568cf055501be1755d08418802946bca51b686325";

/** netuid as a little-endian u16, 2 hex bytes — the Identity map-key suffix. */
function netuidStorageKeySuffix(netuid: number): string {
  const lo = (netuid % 256).toString(16).padStart(2, "0");
  const hi = Math.floor(netuid / 256)
    .toString(16)
    .padStart(2, "0");
  return lo + hi;
}

/** The netuid a Burn storage key refers to, or null when the key is not one of ours. */
export function netuidFromBurnKey(key: unknown): number | null {
  if (typeof key !== "string") return null;
  if (!key.startsWith(BURN_STORAGE_KEY_PREFIX)) return null;
  const suffix = key.slice(BURN_STORAGE_KEY_PREFIX.length);
  if (!/^[0-9a-fA-F]{4}$/.test(suffix)) return null;
  const lo = parseInt(suffix.slice(0, 2), 16);
  const hi = parseInt(suffix.slice(2, 4), 16);
  return hi * 256 + lo;
}

/** A "0x"-prefixed little-endian u64 as a BigInt, or null when malformed/absent. */
function decodeLeU64(hex: unknown): bigint | null {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]{16}$/.test(hex)) return null;
  let value = 0n;
  for (let i = hex.length - 2; i >= 2; i -= 2) {
    value = (value << 8n) | BigInt(parseInt(hex.slice(i, i + 2), 16));
  }
  return value;
}

export const CHAIN_BURN_FIELD_SOURCES = {
  burn_tao: { kind: "measured", storage: "SubtensorModule.Burn" },
  block_number: { kind: "measured", storage: "System.Number" },
  block_hash: { kind: "measured", storage: "System.BlockHash" },
  subnet_count: { kind: "measured", storage: "SubtensorModule.TotalNetworks" },
} as const satisfies FieldSources;

/**
 * Build the ranked card from the `state_queryStorageAt` changes list.
 *
 * A key present with a value is a real subnet, INCLUDING one whose burn is 0 -- netuid
 * 76 reads a genuine zero, and dropping it would hide the cheapest registration on the
 * network. An absent price is omitted. The difference between subnet_count
 * and read_count shows how many active registrations lack a measured price.
 */
export function buildChainBurn(
  changes: unknown,
  subnetCount: number | null,
  {
    queriedAt,
    pin,
  }: {
    queriedAt: string;
    pin?: { blockNumber: number; blockHash: string };
  },
): Row {
  const rows: Array<{ netuid: number; burn_tao: number }> = [];
  if (Array.isArray(changes)) {
    for (const entry of changes) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const netuid = netuidFromBurnKey(entry[0]);
      if (netuid === null) continue;
      const rao = decodeLeU64(entry[1]);
      if (rao === null) continue;
      rows.push({ netuid, burn_tao: raoBigToTao(rao) });
    }
  }
  // Cheapest first: the ranking answers "where should I register", so the useful end
  // leads. Ties break on netuid so the order is stable between reads.
  rows.sort((a, b) => a.burn_tao - b.burn_tao || a.netuid - b.netuid);
  const values = rows.map((r) => r.burn_tao);
  return {
    schema_version: 1,
    queried_at: queriedAt,
    block_number: pin?.blockNumber ?? null,
    block_hash: pin?.blockHash ?? null,
    // What the CHAIN says exists, kept separate from how many we could read: a gap
    // between the two is the signal that a read was partial, and collapsing them would
    // hide it.
    subnet_count: subnetCount,
    read_count: rows.length,
    cheapest_burn_tao: values.length ? values[0] : null,
    dearest_burn_tao: values.length ? values[values.length - 1] : null,
    median_burn_tao: values.length
      ? values[Math.floor((values.length - 1) / 2)]
      : null,
    subnets: rows,
  };
}

async function loadChainBurnSnapshot(
  env: Env,
  network?: ChainNetworkId,
): Promise<Row> {
  const cacheKey = networkKvKey("chain-burn", network);
  const kv = env?.METAGRAPH_CONTROL;
  if (typeof kv?.get === "function") {
    try {
      const cached = await readLiveRpcCache(kv, cacheKey);
      if (cached) return cached as Row;
    } catch {
      // A KV read failure is non-fatal -- fall through to the live RPC.
    }
  }

  const queriedAt = new Date().toISOString();
  const url = rpcUrlForNetwork(network);
  let payload: Row;
  let rpcOk = false;

  let total: number | null = null;
  try {
    const storage = createSubtensorPinnedStorage({
      rpcUrl: url,
      timeoutMs: CHAIN_BURN_RPC_TIMEOUT_MS,
    });
    const pin = await storage.pinHead(true);
    const { blockHash } = pin;
    const active = await storage.activeNetuids(blockHash);
    total = active.length;
    const keys = active.map(
      (id) => BURN_STORAGE_KEY_PREFIX + netuidStorageKeySuffix(id),
    );
    const result = await chainRpc(
      url,
      "state_queryStorageAt",
      [keys, blockHash],
      { timeoutMs: CHAIN_BURN_RPC_TIMEOUT_MS },
    );
    const changes = chainStorageChanges(result, blockHash);
    const pending = new Set(keys);
    for (const [key] of changes) {
      if (!pending.delete(key)) throw new Error("Unexpected Burn key");
    }
    payload = buildChainBurn(changes, total, { queriedAt, pin });
    // Only a read that produced at least one subnet is worth the full TTL; an empty
    // list is indistinguishable from a failed call and must not be cached as an answer.
    rpcOk = (payload.read_count as number) > 0;
  } catch {
    payload = buildChainBurn(null, total, { queriedAt });
  }

  if (typeof kv?.put === "function") {
    try {
      await writeLiveRpcCache(kv, cacheKey, payload, {
        ttlSeconds: rpcOk ? CHAIN_BURN_KV_TTL : CHAIN_BURN_NEGATIVE_KV_TTL,
        negative: !rpcOk,
      });
    } catch {
      // A KV write failure is non-fatal.
    }
  }
  return payload;
}

/**
 * The served card: the snapshot plus its provenance.
 *
 * Attached outside the loader so it never enters the KV blob -- an entry cached before
 * a provenance change would otherwise serve the old map for the rest of its TTL. It is
 * also the single point REST, MCP and GraphQL inherit it from, rather than three call
 * sites kept in step by hand.
 */
export async function loadChainBurn(
  env: Env,
  network?: ChainNetworkId,
): Promise<Row> {
  return {
    ...(await loadChainBurnSnapshot(env, network)),
    field_sources: CHAIN_BURN_FIELD_SOURCES,
  };
}
