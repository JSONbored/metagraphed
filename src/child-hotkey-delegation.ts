// ChildKeys and ParentKeys are keyed by (account, netuid). PendingChildKeys
// reverses them and carries a cooldown even when its vector is empty. Query
// each map at the same finalized hash across the actual network membership.
// The stored detail has its own capture times and never fills in a failed RPC.

import { readLiveRpcCache, writeLiveRpcCache } from "./live-rpc-cache.ts";
import { blake2b } from "@noble/hashes/blake2.js";
import { encodeAccountId32 } from "./ss58.ts";
import { accountIdFromSs58, isFinneySs58Address } from "./finney-ss58.ts";
import {
  createSubtensorPinnedStorage,
  type SubtensorPinnedStorage,
} from "./subtensor-pinned-storage.ts";
import { storageMapPrefix, bytesToHex } from "./twox-storage-key.ts";
import type { FieldSources } from "./field-provenance.ts";
import {
  buildChildKeyDetail,
  buildParentKeyDetail,
  loadChildKeyDetail,
} from "./child-key-detail.ts";
import {
  type ChainNetworkId,
  networkKvKey,
  rpcUrlForNetwork,
} from "./chain-network.ts";

export const CHILD_HOTKEY_KV_TTL = 120; // seconds -- live chain state, same profile as subnet-lease.ts
// Logical retry seconds; physical KV expiration is at least 60 seconds.
export const CHILD_HOTKEY_NEGATIVE_KV_TTL = 10;
export const CHILD_HOTKEY_RPC_TIMEOUT_MS = 5000;

function blake2_128Concat(bytes: Uint8Array): Uint8Array {
  const hash = blake2b(bytes, { dkLen: 16 });
  const out = new Uint8Array(hash.length + bytes.length);
  out.set(hash, 0);
  out.set(bytes, hash.length);
  return out;
}

function hexToBytes(hex: unknown): Uint8Array | null {
  if (typeof hex !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(hex)) {
    return null;
  }
  const body = hex.slice(2);
  const bytes = new Uint8Array(body.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(body.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function readU64LEBigInt(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + i]);
  }
  return value;
}

interface CompactU32Result {
  value: number;
  nextOffset: number;
}

// SCALE Compact<u32> at `offset`. Returns { value, nextOffset } or null on a
// malformed/unsupported encoding. Modes 0/1/2 (single-byte/two-byte/four-byte)
// cover every realistic Vec length here (the pallet caps children at 5 per
// hotkey); mode 3 (big-integer) is intentionally NOT decoded -- a delegation
// list would never legitimately need it, so treating it as a decode failure
// is safer than guessing at an unbounded byte-length prefix.
function readCompactU32(
  bytes: Uint8Array,
  offset: number,
): CompactU32Result | null {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  const mode = first & 0b11;
  if (mode === 0b00) {
    return { value: first >>> 2, nextOffset: offset + 1 };
  }
  if (mode === 0b01) {
    if (offset + 2 > bytes.length) return null;
    const value = (first | (bytes[offset + 1] << 8)) >>> 2;
    return { value, nextOffset: offset + 2 };
  }
  if (mode === 0b10) {
    if (offset + 4 > bytes.length) return null;
    const value =
      ((bytes[offset] |
        (bytes[offset + 1] << 8) |
        (bytes[offset + 2] << 16) |
        (bytes[offset + 3] << 24)) >>>
        2) >>>
      0;
    return { value, nextOffset: offset + 4 };
  }
  return null; // mode 0b11: big-integer, unsupported here
}

// u64 proportion (0..u64::MAX represents 0..100% of stake-weight, per the
// pallet's own "Ensures sum(proportions) <= u64::MAX" invariant) -> a plain
// 0..1 float. Split whole/remainder in BigInt space first for the same
// precision reason src/network-parameters.ts's u64f64ToFloat does.
const U64_SCALE = 2n ** 64n;
function proportionToFraction(raw: bigint): number {
  const whole = raw / U64_SCALE;
  const remainder = raw % U64_SCALE;
  return Number(whole) + Number(remainder) / Number(U64_SCALE);
}

// Decode a Vec<(u64, AccountId)> SCALE value (ChildKeys/ParentKeys' value
// type). Returns null on malformed input; [] for a genuinely empty list
// (the ValueQuery default when nothing is set). counterpartKey names the
// decoded account field ("child" or "parent").
export function decodeProportionAccountList(
  hex: unknown,
  counterpartKey: string,
): Array<Record<string, unknown>> | null {
  const bytes = hexToBytes(hex);
  if (!bytes) return null;
  const lenResult = readCompactU32(bytes, 0);
  if (!lenResult) return null;
  const { value: count, nextOffset } = lenResult;
  const entries: Array<Record<string, unknown>> = [];
  let offset = nextOffset;
  for (let i = 0; i < count; i += 1) {
    if (offset + 8 + 32 > bytes.length) return null;
    const proportionRaw = readU64LEBigInt(bytes, offset);
    offset += 8;
    const account = encodeAccountId32(bytes.slice(offset, offset + 32));
    offset += 32;
    entries.push({
      [counterpartKey]: account,
      proportion: proportionRaw.toString(),
      proportion_fraction: proportionToFraction(proportionRaw),
    });
  }
  if (offset !== bytes.length) return null; // trailing bytes -- malformed
  return entries;
}

interface DelegationRow {
  netuid: number;
  entries: Array<Record<string, unknown>>;
}

interface PendingUpdate extends DelegationRow {
  kind: "clear" | "replace";
  cool_down_block: number;
}

interface DelegationObservation {
  block_number: number;
  block_hash: string;
  spec_version: number;
  checked_netuids: number[];
}

function decodePending(netuid: number, raw: string): PendingUpdate {
  const bytes = hexToBytes(raw);
  if (!bytes || bytes.length < 9) throw new Error("Missing childkey cooldown");
  const height = Number(readU64LEBigInt(bytes, bytes.length - 8));
  const entries = decodeProportionAccountList(raw.slice(0, -16), "child");
  if (!entries || !Number.isSafeInteger(height))
    throw new Error("Invalid pending childkeys");
  // SCALE vectors use the shortest length encoding. In particular a
  // non-canonical or incomplete prefix must never look like a clear.
  if (entries.length > 5 || bytes[0] !== entries.length << 2)
    throw new Error("Invalid childkey length");
  return {
    netuid,
    kind: entries.length === 0 ? "clear" : "replace",
    cool_down_block: height,
    entries,
  };
}

// A readKeys batch requires an explicit answer for every key, including
// absent storage. Never publish a partial page as a complete observation.
async function readDelegations<T>(
  reader: SubtensorPinnedStorage,
  observation: DelegationObservation,
  key: (suffix: string) => string,
  decode: (netuid: number, raw: string) => T,
): Promise<T[] | null> {
  const rows: T[] = [];
  const { checked_netuids: ids, block_hash: hash } = observation;
  try {
    for (let i = 0; i < ids.length; i += 128) {
      const page = ids.slice(i, i + 128);
      const keys = page.map((id) =>
        key(bytesToHex(new Uint8Array([id & 255, id >> 8])).slice(2)),
      );
      const values = await reader.readKeys(keys, hash);
      for (const [j, name] of keys.entries()) {
        const raw = values.get(name)!;
        if (raw !== null) rows.push(decode(page[j], raw));
      }
    }
    return rows;
  } catch {
    return null;
  }
}

async function observeDelegations(
  accountId: Uint8Array,
  itemName: string,
  counterpartKey: string,
  network?: ChainNetworkId,
) {
  const reader = createSubtensorPinnedStorage({
    rpcUrl: rpcUrlForNetwork(network),
    timeoutMs: CHILD_HOTKEY_RPC_TIMEOUT_MS,
  });
  const { blockHash, blockNumber } = await reader.pinHead(true);
  const [ids, spec] = await Promise.all([
    reader.activeNetuids(blockHash),
    reader.runtimeSpec(blockHash),
  ]);
  const observation = {
    block_number: blockNumber,
    block_hash: blockHash,
    spec_version: spec,
    checked_netuids: ids.filter((id) => id !== 0),
  };
  const account = bytesToHex(blake2_128Concat(accountId)).slice(2);
  const prefix = bytesToHex(storageMapPrefix("SubtensorModule", itemName));
  const queue = bytesToHex(
    storageMapPrefix("SubtensorModule", "PendingChildKeys"),
  );
  const [rows, pending] = await Promise.all([
    readDelegations(
      reader,
      observation,
      (suffix) => prefix + account + suffix,
      (netuid, raw) => {
        const entries = decodeProportionAccountList(raw, counterpartKey);
        if (!entries) throw new Error("Invalid delegation");
        return { netuid, entries };
      },
    ),
    itemName === "ChildKeys" && (spec === 506 || spec === 507)
      ? readDelegations(
          reader,
          observation,
          (suffix) => queue + suffix + account,
          decodePending,
        )
      : null,
  ]);
  return { observation, rows, pending };
}

/**
 * The cacheable body -- exactly what goes into KV. `field_sources` is
 * deliberately not part of it (#9108).
 */
export interface ChildHotkeyGraphSnapshot {
  schema_version: 1;
  account: string;
  subnets: DelegationRow[] | null;
  observation: DelegationObservation | null;
  pending_updates?: PendingUpdate[] | null;
  queried_at: string;
}

async function loadChildHotkeyGraph(
  env: Env,
  ss58: string,
  itemName: string,
  counterpartKey: string,
  cacheKeyPrefix: string,
  network?: ChainNetworkId,
): Promise<ChildHotkeyGraphSnapshot> {
  if (!isFinneySs58Address(ss58)) {
    throw new RangeError("ss58 must be a valid finney SS58 account address");
  }
  const accountId = accountIdFromSs58(ss58)!;

  // Delegation graphs are per-chain: the same hotkey can hold entirely
  // different child/parent sets on testnet.
  const cacheKey = networkKvKey(
    `${cacheKeyPrefix}:finalized:${ss58}`,
    network,
  );
  const kv = env?.METAGRAPH_CONTROL;
  if (typeof kv?.get === "function") {
    try {
      const cached = await readLiveRpcCache(kv, cacheKey);
      if (cached) return cached as ChildHotkeyGraphSnapshot;
    } catch {
      // KV read failure is non-fatal — fall through to the live RPC.
    }
  }

  const queriedAt = new Date().toISOString();
  const { observation, rows, pending } = await observeDelegations(
    accountId,
    itemName,
    counterpartKey,
    network,
  ).catch(() => ({ observation: null, rows: null, pending: null }));
  const children = itemName === "ChildKeys";
  const ok = rows !== null && (!children || pending !== null);

  const payload: ChildHotkeyGraphSnapshot = {
    schema_version: 1,
    account: ss58,
    observation,
    subnets: rows && rows.filter((row) => row.entries.length > 0),
    ...(children ? { pending_updates: pending } : {}),
    queried_at: queriedAt,
  };

  if (typeof kv?.put === "function") {
    try {
      await writeLiveRpcCache(kv, cacheKey, payload, {
        ttlSeconds: ok ? CHILD_HOTKEY_KV_TTL : CHILD_HOTKEY_NEGATIVE_KV_TTL,
        negative: !ok,
      });
    } catch {
      // KV write failure is non-fatal.
    }
  }

  return payload;
}

// Query every child hotkey (and its per-subnet proportion/take context) this
// hotkey currently delegates stake-weight to. `subnets: null` on RPC
// failure; `subnets: []` when the hotkey genuinely has no children anywhere
// (the common case) -- schema-stable, never throws on a live-RPC failure.
/**
 * Where each published value came from (#9108).
 *
 * `subnets` is `reconstructed`, not a read of ChildKeys. The chain
 * stores one entry per (hotkey, netuid); this groups every entry for the
 * account by subnet and attaches the take rate charged. The rows are made of
 * chain readings, but the shape is ours -- and `reconstructed` with
 * `storage: null` is the honest way to say "assembled from many reads" rather
 * than naming one item and implying a single lookup produced it.
 */
export interface ChildHotkeyGraphResult extends ChildHotkeyGraphSnapshot {
  child_key_detail: Record<string, unknown> | null;
  field_sources: FieldSources;
}

export const ACCOUNT_CHILDREN_FIELD_SOURCES = {
  pending_updates: { kind: "reconstructed", storage: null },
  observation: { kind: "reconstructed", storage: null },
  subnets: { kind: "reconstructed", storage: null },
  // #13166: assembled from four stored child-key maps (ChildkeyTake,
  // PendingChildKeys, the two threshold maps, and the ChildKeys history) --
  // many reads, one block, so `reconstructed` with storage null is the
  // honest label, same reasoning as `subnets` above.
  child_key_detail: { kind: "reconstructed", storage: null },
} as const satisfies FieldSources;

async function loadAccountChildrenSnapshot(
  env: Env,
  ss58: string,
  network?: ChainNetworkId,
): Promise<ChildHotkeyGraphSnapshot> {
  return loadChildHotkeyGraph(
    env,
    ss58,
    "ChildKeys",
    "child",
    "children",
    network,
  );
}

// Query every parent hotkey currently delegating stake-weight to this
// hotkey. Same shape as loadAccountChildren, reading ParentKeys instead.
/**
 * Where each published value came from (#9108).
 *
 * `subnets` is `reconstructed`, not a read of ParentKeys. The chain
 * stores one entry per (hotkey, netuid); this groups every entry for the
 * account by subnet and attaches the take rate charged. The rows are made of
 * chain readings, but the shape is ours -- and `reconstructed` with
 * `storage: null` is the honest way to say "assembled from many reads" rather
 * than naming one item and implying a single lookup produced it.
 */
export const ACCOUNT_PARENTS_FIELD_SOURCES = {
  observation: { kind: "reconstructed", storage: null },
  subnets: { kind: "reconstructed", storage: null },
  // #13166: same honest label as the children map's entry above -- the
  // parents view's block is the account's takes plus its child-keyed
  // capture history.
  child_key_detail: { kind: "reconstructed", storage: null },
} as const satisfies FieldSources;

async function loadAccountParentsSnapshot(
  env: Env,
  ss58: string,
  network?: ChainNetworkId,
): Promise<ChildHotkeyGraphSnapshot> {
  return loadChildHotkeyGraph(
    env,
    ss58,
    "ParentKeys",
    "parent",
    "parents",
    network,
  );
}

/**
 * The served delegation graph plus the stored child-key detail (#13166) and
 * its provenance map, both attached outside the loader so neither enters the
 * KV blob (#9108; the detail is store-tier state with its own freshness, so
 * caching it under the live graph's TTL would couple the two).
 */
export async function loadAccountChildren(
  env: Env,
  ss58: string,
  network?: ChainNetworkId,
): Promise<ChildHotkeyGraphResult> {
  const snapshot = await loadAccountChildrenSnapshot(env, ss58, network);
  return {
    ...snapshot,
    child_key_detail: buildChildKeyDetail(
      await loadChildKeyDetail(env, ss58, "children", network !== "testnet"),
    ),
    field_sources: ACCOUNT_CHILDREN_FIELD_SOURCES,
  };
}

/**
 * The served delegation graph plus the stored child-key detail (#13166) and
 * its provenance map, both attached outside the loader so neither enters the
 * KV blob (#9108).
 */
export async function loadAccountParents(
  env: Env,
  ss58: string,
  network?: ChainNetworkId,
): Promise<ChildHotkeyGraphResult> {
  const snapshot = await loadAccountParentsSnapshot(env, ss58, network);
  return {
    ...snapshot,
    child_key_detail: buildParentKeyDetail(
      await loadChildKeyDetail(env, ss58, "parents", network !== "testnet"),
    ),
    field_sources: ACCOUNT_PARENTS_FIELD_SOURCES,
  };
}
