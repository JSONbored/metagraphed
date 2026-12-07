// Live subnet-lease state (#6719, part of the subnet-leasing/crowdloan-
// tracking epic #6717): whether a subnet is currently under a lease (via
// #6718's register_leased_network extrinsic + a crowdloan) and, if so, the
// lease's terms and accumulated-but-undistributed alpha dividends.
// Live-RPC + KV-cache route, same shape as subnet-burn.ts/network-
// parameters.mjs -- current chain state, not a historical event stream (see
// subnet-lease-history.ts for that).
//
// Storage items (pallets/subtensor/src/subnets/leasing.rs, fetched from
// opentensor/subtensor's own GitHub source 2026-07-18 to get the
// authoritative struct layout + hasher/key-width rather than guess it --
// LeaseId is a u32, NOT u64, which is easy to get wrong by analogy with the
// u64 rao/alpha VALUE types this codebase decodes everywhere else):
//   SubnetUidToLeaseId: StorageMap<_, Twox64Concat, NetUid(u16), LeaseId(u32), OptionQuery>
//   SubnetLeases: StorageMap<_, Twox64Concat, LeaseId(u32), SubnetLease<AccountId,u32,TaoBalance(u64)>, OptionQuery>
//   AccumulatedLeaseDividends: StorageMap<_, Twox64Concat, LeaseId(u32), AlphaBalance(u64), ValueQuery>
//
// SubnetLease's #[derive(Encode, Decode)] field order IS its SCALE encoding
// order (no explicit discriminants on a plain struct):
//   beneficiary: AccountId (32 bytes), coldkey: AccountId (32 bytes),
//   hotkey: AccountId (32 bytes), emissions_share: Percent (1 byte raw u8 --
//   Percent's ACCURACY==100 so from_percent(x) == from_parts(x), the raw
//   byte already IS the percent 0..=100, no further scaling), end_block:
//   Option<u32> (1-byte tag + 4 bytes LE if Some), netuid: NetUid (2 bytes
//   LE u16), cost: TaoBalance (8 bytes LE u64, rao).
//
// The per-contributor detail, read once a lease resolves:
//   SubnetLeaseShares: StorageDoubleMap<_, Twox64Concat, LeaseId, Identity, AccountId, U64F64, ValueQuery>
//   SubnetLeaseUnpaidDividends: StorageDoubleMap<_, Twox64Concat, LeaseId, Identity, AccountId, AlphaBalance(u64), ValueQuery>
// Both are keyed lease first, so one lease's entries are every key under
// `prefix ++ twox64Concat(lease_id)`, and the contributor is the key's
// trailing 32 bytes (Identity keeps the account itself). They are enumerated
// with state_getKeysPaged under that prefix, at most LEASE_ENTRY_CAP entries
// each, and their values read in one state_queryStorageAt. A U64F64 share is
// its u128 bits over 2^64: the contributor's fraction of the lease's
// dividends.
//
// And whatever the subnet, the chain-wide counter:
//   NextSubnetLeaseId: StorageValue<_, LeaseId(u32), ValueQuery, ConstU32<0>>
// the id the next lease takes, so the number of leases ever opened. Absent
// reads its default 0: a counter's default is a count, not configuration.
//
// twox64ConcatU16StorageKey/twox64ConcatU32StorageKey (src/twox-storage-
// key.mjs) compute the per-request map-key suffix; unlike subnet-burn.ts's
// single hardcoded prefix, this file needs three different item prefixes so
// they're computed via that shared module rather than each hardcoded here.

import { readLiveRpcCache, writeLiveRpcCache } from "./live-rpc-cache.ts";
import { chainRpcResult } from "./chain-rpc.ts";

import { encodeAccountId32 } from "./ss58.ts";
import { isU16Netuid } from "./subnet-recycled.ts";
import type { FieldSources } from "./field-provenance.ts";
import {
  bytesToHex,
  storageMapPrefix,
  twox64ConcatU16StorageKey,
  twox64ConcatU32StorageKey,
} from "./twox-storage-key.ts";
import {
  type ChainNetworkId,
  networkKvKey,
  rpcUrlForNetwork,
} from "./chain-network.ts";

type Row = Record<string, unknown>;

export const SUBNET_LEASE_KV_TTL = 120; // seconds -- same freshness profile as subnet-burn.ts
// Logical retry seconds; physical KV expiration is at least 60 seconds.
export const SUBNET_LEASE_NEGATIVE_KV_TTL = 10;
export const SUBNET_LEASE_RPC_TIMEOUT_MS = 5000;
/** The most contributors, and unpaid slices, one lease's read enumerates:
 * one state_getKeysPaged page. A crowdloan's contributors are bounded by
 * its own MaxContributors, well under this. */
export const LEASE_ENTRY_CAP = 1000;

interface StorageFetchResult {
  ok: boolean;
  raw: unknown;
}

// One raw state_getStorage read. `ok` is false only on a genuine RPC
// failure (non-2xx / timeout / network error); `raw` is the JSON-RPC
// result on success, which is itself `null` for a genuinely-absent key.
async function fetchStorageRaw(
  storageKey: string,
  timeoutMs: number,
  network?: ChainNetworkId,
): Promise<StorageFetchResult> {
  try {
    const rpcResp = await fetch(rpcUrlForNetwork(network), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "state_getStorage",
        params: [storageKey],
      }),
    });
    if (!rpcResp.ok) return { ok: false, raw: undefined };
    return { ok: true, raw: chainRpcResult(await rpcResp.json()) };
  } catch {
    return { ok: false, raw: undefined };
  }
}

/**
 * The chain's `NextSubnetLeaseId` counter: how many subnet leases have ever
 * been opened. A ValueQuery with ConstU32<0>, so an absent key is 0, and the
 * counter only rises, so 0 at the head proves no lease was ever created. null
 * when the read failed or answered something that is not a u32.
 */
export async function readNextSubnetLeaseId(
  network?: ChainNetworkId,
  timeoutMs = SUBNET_LEASE_RPC_TIMEOUT_MS,
): Promise<number | null> {
  const result = await fetchStorageRaw(
    bytesToHex(storageMapPrefix("SubtensorModule", "NextSubnetLeaseId")),
    timeoutMs,
    network,
  );
  if (!result.ok) return null;
  if (result.raw === null) return 0;
  const bytes = hexToBytes(result.raw);
  return bytes && bytes.length === 4 ? readU32LE(bytes, 0) : null;
}

// "0x"-prefixed even-length hex -> raw bytes. null on anything else.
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

function readU16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readU64LEBigInt(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + i]);
  }
  return value;
}

async function rpcCall(
  method: string,
  params: unknown[],
  timeoutMs: number,
  network?: ChainNetworkId,
): Promise<StorageFetchResult> {
  try {
    const rpcResp = await fetch(rpcUrlForNetwork(network), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!rpcResp.ok) return { ok: false, raw: undefined };
    return { ok: true, raw: chainRpcResult(await rpcResp.json()) };
  } catch {
    return { ok: false, raw: undefined };
  }
}

/**
 * Every entry under one storage prefix, as [contributor bytes, value bytes]
 * pairs ordered by key -- or null when either read fails or answers out of
 * shape. At most LEASE_ENTRY_CAP keys.
 */
async function prefixEntries(
  prefix: string,
  timeoutMs: number,
  network?: ChainNetworkId,
): Promise<Array<[Uint8Array, Uint8Array]> | null> {
  const page = await rpcCall(
    "state_getKeysPaged",
    [prefix, LEASE_ENTRY_CAP, null],
    timeoutMs,
    network,
  );
  if (!page.ok || !Array.isArray(page.raw)) return null;
  const keys = page.raw as unknown[];
  if (
    !keys.every(
      (key) =>
        typeof key === "string" &&
        key.startsWith(prefix) &&
        key.length === prefix.length + 64,
    )
  )
    return null;
  if (keys.length === 0) return [];
  const read = await rpcCall(
    "state_queryStorageAt",
    [keys],
    timeoutMs,
    network,
  );
  if (!read.ok || !Array.isArray(read.raw)) return null;
  const values = new Map<string, string>();
  for (const set of read.raw as Row[]) {
    if (!Array.isArray(set?.changes)) return null;
    for (const change of set.changes as unknown[]) {
      if (!Array.isArray(change) || typeof change[0] !== "string") return null;
      if (typeof change[1] === "string")
        values.set(change[0].toLowerCase(), change[1]);
    }
  }
  const entries: Array<[Uint8Array, Uint8Array]> = [];
  for (const key of (keys as string[]).toSorted()) {
    const value = hexToBytes(values.get(key.toLowerCase()));
    const account = hexToBytes(`0x${key.slice(-64)}`);
    // A key that read back no value was removed between the two reads.
    if (value && account) entries.push([account, value]);
  }
  return entries;
}

/** A U64F64's bits over 2^64, as a number: a contributor's share. */
function u64f64ToNumber(bytes: Uint8Array): number | null {
  if (bytes.length !== 16) return null;
  let bits = 0n;
  for (let i = 15; i >= 0; i -= 1) bits = (bits << 8n) | BigInt(bytes[i]);
  return Number(bits >> 64n) + Number(bits & ((1n << 64n) - 1n)) / 2 ** 64;
}

// BigInt rao/alpha (both u64 @ 1e9 precision) -> Number display units, split
// in BigInt space first to avoid float precision loss (mirrors subnet-
// burn.mjs's / network-parameters.ts's identical conversion).
function rawToDisplay(raw: bigint): number {
  return Number(raw / 1_000_000_000n) + Number(raw % 1_000_000_000n) / 1e9;
}

const SUBNET_LEASE_BYTES_NO_END_BLOCK = 32 + 32 + 32 + 1 + 1 + 2 + 8;
const SUBNET_LEASE_BYTES_WITH_END_BLOCK = SUBNET_LEASE_BYTES_NO_END_BLOCK + 4;

// Decode one SubnetLease<AccountId, u32, TaoBalance> SCALE-encoded value
// (see this module's header for the field-order source). Returns null on
// any malformed/wrong-length input rather than throwing -- a live-RPC route
// must stay schema-stable even against an unexpected chain-side shape.
export function decodeSubnetLease(hex: unknown): Row | null {
  const bytes = hexToBytes(hex);
  if (
    !bytes ||
    (bytes.length !== SUBNET_LEASE_BYTES_NO_END_BLOCK &&
      bytes.length !== SUBNET_LEASE_BYTES_WITH_END_BLOCK)
  ) {
    return null;
  }

  let offset = 0;
  const beneficiary = encodeAccountId32(bytes.slice(offset, offset + 32));
  offset += 32;
  const coldkey = encodeAccountId32(bytes.slice(offset, offset + 32));
  offset += 32;
  const hotkey = encodeAccountId32(bytes.slice(offset, offset + 32));
  offset += 32;

  const emissionsSharePercent = bytes[offset];
  offset += 1;

  const endBlockTag = bytes[offset];
  offset += 1;
  let endBlock: number | null = null;
  if (endBlockTag === 1) {
    if (bytes.length !== SUBNET_LEASE_BYTES_WITH_END_BLOCK) return null;
    endBlock = readU32LE(bytes, offset);
    offset += 4;
  } else if (endBlockTag === 0) {
    if (bytes.length !== SUBNET_LEASE_BYTES_NO_END_BLOCK) return null;
  } else {
    return null; // malformed Option<u32> tag
  }

  const netuid = readU16LE(bytes, offset);
  offset += 2;
  const costRao = readU64LEBigInt(bytes, offset);

  return {
    beneficiary,
    coldkey,
    hotkey,
    emissions_share_percent: emissionsSharePercent,
    end_block: endBlock,
    netuid,
    cost_tao: rawToDisplay(costRao),
  };
}

// Query the live lease state for one subnet: whether it's currently under a
// lease and, if so, the lease's terms + accumulated-but-undistributed alpha
// dividends. `leased: null` (not false) on RPC failure -- distinct from a
// confirmed "no lease" (`leased: false`), matching the schema-stable-null
// convention every sibling live-RPC route in this codebase uses (subnet-
// burn.mjs's burn_tao: null, etc). `lease: null` while `leased: true` means
// the lease was confirmed to exist but its details couldn't be fetched/
// decoded this request (transient RPC failure, or a race between the two
// sequential reads if the lease was terminated in between) -- callers
// should treat that as "retry", not "no lease".
/**
 * Where each published value came from (#9108).
 *
 * `lease` is the decoded `SubnetLeases` record. `leased` is ours: it reports
 * whether `SubnetUidToLeaseId` resolved at all, which is a fact about the
 * lookup rather than a value the chain stores.
 */
export const SUBNET_LEASE_FIELD_SOURCES = {
  leased: { kind: "reconstructed", storage: null },
  lease: { kind: "measured", storage: "SubtensorModule.SubnetLeases" },
  next_subnet_lease_id: {
    kind: "measured",
    storage: "SubtensorModule.NextSubnetLeaseId",
  },
} as const satisfies FieldSources;

/** The lease's contributors and their unpaid dividend slices, or null for
 * each list whose read failed. */
async function loadLeaseContributors(
  leaseId: number,
  timeoutMs: number,
  network?: ChainNetworkId,
): Promise<{ contributors: Row[] | null; unpaid: Row[] | null }> {
  const [shares, unpaid] = await Promise.all([
    prefixEntries(
      twox64ConcatU32StorageKey(
        "SubtensorModule",
        "SubnetLeaseShares",
        leaseId,
      ),
      timeoutMs,
      network,
    ),
    prefixEntries(
      twox64ConcatU32StorageKey(
        "SubtensorModule",
        "SubnetLeaseUnpaidDividends",
        leaseId,
      ),
      timeoutMs,
      network,
    ),
  ]);
  const contributors = shares?.map(([account, value]) => ({
    account: encodeAccountId32(account),
    share: u64f64ToNumber(value),
  }));
  const slices = unpaid?.map(([account, value]) => ({
    account: encodeAccountId32(account),
    alpha: value.length === 8 ? rawToDisplay(readU64LEBigInt(value, 0)) : null,
  }));
  return {
    // A value out of shape fails the list, never one row of it.
    contributors:
      contributors && contributors.every((row) => row.share !== null)
        ? contributors
        : null,
    unpaid: slices && slices.every((row) => row.alpha !== null) ? slices : null,
  };
}

async function loadSubnetLeaseSnapshot(
  env: Env,
  netuid: number,
  network?: ChainNetworkId,
): Promise<Row> {
  if (!isU16Netuid(netuid)) {
    throw new RangeError("netuid must be an integer in the u16 range 0..65535");
  }

  // Leases are per-chain: the same netuid is a different subnet on testnet.
  const cacheKey = networkKvKey(`lease:${netuid}`, network);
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
  const timeout = SUBNET_LEASE_RPC_TIMEOUT_MS;

  let leased: boolean | null = null;
  let lease: Row | null = null;
  let rpcOk = false;

  const leaseIdKey = twox64ConcatU16StorageKey(
    "SubtensorModule",
    "SubnetUidToLeaseId",
    netuid,
  );
  const [leaseIdResult, nextSubnetLeaseId] = await Promise.all([
    fetchStorageRaw(leaseIdKey, timeout, network),
    readNextSubnetLeaseId(network, timeout),
  ]);

  let leaseId: number | null = null;
  if (leaseIdResult.ok) {
    if (leaseIdResult.raw === null) {
      leased = false;
      rpcOk = true;
    } else {
      const leaseIdBytes = hexToBytes(leaseIdResult.raw);
      if (leaseIdBytes && leaseIdBytes.length === 4) {
        leaseId = readU32LE(leaseIdBytes, 0);
        leased = true;
      }
    }
  }

  if (leased === true && leaseId != null) {
    const leaseKey = twox64ConcatU32StorageKey(
      "SubtensorModule",
      "SubnetLeases",
      leaseId,
    );
    const dividendsKey = twox64ConcatU32StorageKey(
      "SubtensorModule",
      "AccumulatedLeaseDividends",
      leaseId,
    );
    const [leaseResult, dividendsResult, detail] = await Promise.all([
      fetchStorageRaw(leaseKey, timeout, network),
      fetchStorageRaw(dividendsKey, timeout, network),
      loadLeaseContributors(leaseId, timeout, network),
    ]);

    const decoded =
      leaseResult.ok && typeof leaseResult.raw === "string"
        ? decodeSubnetLease(leaseResult.raw)
        : null;

    if (decoded) {
      let accumulatedDividendsAlpha: number | null = null;
      let dividendsOk = false;
      if (dividendsResult.ok) {
        if (dividendsResult.raw === null) {
          accumulatedDividendsAlpha = 0; // ValueQuery default
          dividendsOk = true;
        } else if (
          typeof dividendsResult.raw === "string" &&
          /^0x[0-9a-fA-F]{16}$/.test(dividendsResult.raw)
        ) {
          accumulatedDividendsAlpha = rawToDisplay(
            readU64LEBigInt(hexToBytes(dividendsResult.raw) as Uint8Array, 0),
          );
          dividendsOk = true;
        }
      }
      // Positive-cache only when both sub-reads succeed (mirrors network-
      // parameters.mjs: a partial failure shouldn't cache a stale-looking
      // result for the full TTL).
      lease = {
        lease_id: leaseId,
        ...decoded,
        accumulated_dividends_alpha: accumulatedDividendsAlpha,
        contributors: detail.contributors,
        unpaid_dividends: detail.unpaid,
      };
      rpcOk =
        dividendsOk && detail.contributors !== null && detail.unpaid !== null;
    }
  }

  const payload: Row = {
    schema_version: 1,
    netuid,
    leased,
    lease,
    next_subnet_lease_id: nextSubnetLeaseId,
    queried_at: queriedAt,
  };
  // The counter is chain-wide: a failed read of it is as transient as any.
  if (nextSubnetLeaseId === null) rpcOk = false;

  if (typeof kv?.put === "function") {
    try {
      await writeLiveRpcCache(kv, cacheKey, payload, {
        ttlSeconds: rpcOk ? SUBNET_LEASE_KV_TTL : SUBNET_LEASE_NEGATIVE_KV_TTL,
        negative: !rpcOk,
      });
    } catch {
      // KV write failure is non-fatal.
    }
  }

  return payload;
}

/**
 * The served record: the body above plus its provenance map.
 *
 * Attached outside the loader so it never enters the KV blob, and so REST,
 * GraphQL and MCP all inherit it from one point rather than three call sites
 * kept in step by hand (#9108).
 */
export async function loadSubnetLease(
  env: Env,
  netuid: number,
  network?: ChainNetworkId,
): Promise<Row> {
  return {
    ...(await loadSubnetLeaseSnapshot(env, netuid, network)),
    field_sources: SUBNET_LEASE_FIELD_SOURCES,
  };
}
