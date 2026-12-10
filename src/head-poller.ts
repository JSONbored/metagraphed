// Chain head poller — the firehose's ingest source after the box (#204).
//
// The retired box-side relay forwarded Postgres NOTIFY payloads produced by
// indexer-rs; with the box gone the DO polls the public archive endpoint
// itself. ONLY the `blocks` lane: extrinsics/chain_events/account_events need
// SCALE decoding against runtime metadata, which is the Containers indexer's
// job (#209) — a Worker faking those lanes from undecoded bytes would serve
// wrong data, and serving a quarter of the stream honestly beats serving four
// lanes wrongly.
//
// Pure functions here; the DO owns storage/broadcast (chain-firehose-hub.ts).
// Every RPC is plain HTTP JSON-RPC against CHAIN_HEAD_RPC_URL — the same
// public endpoint everything else already reads (live-verified for months).

// The wire shapes moved to schemas-src (#11008); this module keeps the poller.
// RE-EXPORTED, not re-inferred: `z.infer<typeof HeadBlockSchema>` here would be
// a second declaration of a generated-shape type, which is exactly what
// validate:type-duplicates exists to catch -- and did.
import {
  BlockBodySchema,
  HeadBlockSchema,
} from "../schemas-src/head-poller-wire.ts";
import type { HeadBlock } from "../schemas-src/head-poller-wire.ts";
export { HeadBlockSchema };
export type { HeadBlock } from "../schemas-src/head-poller-wire.ts";
import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex, storageMapPrefix, twox128 } from "./twox-storage-key.ts";
import { chainRpc } from "./chain-rpc.ts";
import { DEFAULT_SS58_PREFIX, encodeAccountId32 } from "./ss58.ts";

/**
 * The shared, VALIDATED client (#11194).
 *
 * This file used to carry its own copy of the envelope type and the call. Both
 * were byte-identical to raw-chain-capture.ts's, and both CAST the response
 * rather than parsing it -- see src/chain-rpc.ts for why that matters at a
 * boundary served by a public archive nobody here operates.
 */
async function rpc(
  url: string,
  method: string,
  params: unknown[],
  fetchImpl: typeof fetch,
): Promise<unknown> {
  return chainRpc(url, method, params, { fetchImpl });
}

export function hexToNumber(hex: unknown): number {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex)) {
    throw new Error(`not a hex quantity: ${String(hex)}`);
  }
  return Number.parseInt(hex, 16);
}

/** The chain's current head number, from one cheap header read. */
export async function fetchHeadNumber(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number> {
  const header = (await rpc(url, "chain_getHeader", [], fetchImpl)) as {
    number?: unknown;
  };
  return hexToNumber(header?.number);
}

/**
 * Storage key for `System.Events`: twox128("System") ++ twox128("Events").
 *
 * DERIVED, not hardcoded. The pallet and item names are the only inputs a
 * human should ever have to read here; the hash is computed by the same
 * `storageMapPrefix` every other storage reader in this codebase uses
 * (src/twox-storage-key.ts), so this key cannot drift from the rest of the
 * repo and cannot be mistyped into something that silently reads the wrong
 * slot. tests/twox-storage-key.test.ts already proves that derivation against
 * the official xxHash vectors and a known-good chain key.
 *
 * Metadata-independent by construction: both halves hash literal names, so the
 * key is identical on every Substrate runtime and survives a runtime upgrade.
 * That is what makes reading it legal for this module, which must never
 * pretend to decode what only the indexer can.
 */
import { SYSTEM_EVENTS_STORAGE_KEY } from "./twox-storage-key.ts";
// Re-exported because this module's callers and tests have always addressed
// the key through it; the single declaration lives in twox-storage-key.ts.
export { SYSTEM_EVENTS_STORAGE_KEY };

/**
 * Storage key for `Aura.Authorities`: twox128("Aura") ++ twox128("Authorities").
 *
 * Derived for the same reasons as SYSTEM_EVENTS_STORAGE_KEY above, and legal
 * for this module on the same grounds: hashing two literal names needs no
 * runtime metadata, and the `Vec<[u8; 32]>` it returns is read by length and
 * offset rather than decoded against a type registry.
 */
export const AURA_AUTHORITIES_KEY = bytesToHex(
  storageMapPrefix("Aura", "Authorities"),
);

/**
 * The item count of a SCALE-encoded `Vec<T>`, read from its compact length
 * prefix WITHOUT decoding a single item.
 *
 * This is what lets the poller report an event count while honouring this
 * module's rule that it never fakes decoded data: the prefix is unambiguous
 * SCALE and metadata-independent, so the COUNT is knowable even though the
 * event CONTENTS are not. Verified against the live archive endpoint at blocks
 * 8,771,446 / 8,771,000 / 8,771,459 -> 320 / 268 / 256, matching
 * chain_detail_blocks and /chain-events exactly.
 *
 * Compact encoding (SCALE spec), by the low two bits of the first byte:
 *   00 single-byte  value = b0 >> 2                       (0..63)
 *   01 two-byte     value = u16le >> 2                    (0..2^14-1)
 *   10 four-byte    value = u32le >> 2                    (0..2^30-1)
 *   11 big-integer  (b0 >> 2) + 4 following LE bytes
 *
 * Returns null rather than throwing on anything malformed or truncated: the
 * caller treats an unreadable count as unknown, which is already a state the
 * schema and the UI handle.
 */
export function scaleCompactLength(hex: unknown): number | null {
  if (typeof hex !== "string" || !/^0x([0-9a-fA-F]{2})+$/.test(hex))
    return null;
  const bytes = hex.slice(2);
  const at = (i: number) => Number.parseInt(bytes.slice(i * 2, i * 2 + 2), 16);
  if (bytes.length < 2) return null;
  const b0 = at(0);
  const mode = b0 & 0b11;
  if (mode === 0b00) return b0 >> 2;
  if (mode === 0b01) {
    if (bytes.length < 4) return null;
    return ((at(1) << 8) | b0) >>> 2;
  }
  if (mode === 0b10) {
    if (bytes.length < 8) return null;
    return (((at(3) << 24) | (at(2) << 16) | (at(1) << 8) | b0) >>> 0) >>> 2;
  }
  // 0b11: the next (b0 >> 2) + 4 bytes are a little-endian integer. An event
  // count needs nowhere near 2^30, so this branch exists for completeness --
  // and is capped at Number.MAX_SAFE_INTEGER rather than trusted blindly.
  const len = (b0 >> 2) + 4;
  if (bytes.length < (len + 1) * 2) return null;
  let n = 0;
  for (let i = len; i >= 1; i--) {
    n = n * 256 + at(i);
    if (!Number.isSafeInteger(n)) return null;
  }
  return n;
}

/**
 * How many events one block emitted, or null when that cannot be read.
 *
 * One `state_getStorage` against `System.Events` at this block's hash. The
 * whole blob comes back (11-17 KB in practice) to read the 1-4 byte prefix --
 * there is no JSON-RPC way to ask for a byte range, and `state_getStorageSize`
 * answers in bytes, not items. That cost is the reason the caller gates this
 * behind a kill switch.
 */
export async function fetchEventCountAt(
  url: string,
  blockHash: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number | null> {
  try {
    const raw = await rpc(
      url,
      "state_getStorage",
      [SYSTEM_EVENTS_STORAGE_KEY, blockHash],
      fetchImpl,
    );
    // A block with no events at all stores nothing under the key. That is a
    // real, readable zero -- distinct from the null an unreadable RPC yields.
    if (raw === null || raw === undefined) return 0;
    return scaleCompactLength(raw);
  } catch {
    // Fail SOFT: the block row matters, its count does not. Losing the height
    // because a storage read failed would be the worse trade.
    return null;
  }
}

// How many bytes the SCALE compact integer at the front of `hex` occupies.
// scaleCompactLength reads the VALUE; a payload that follows the prefix also
// needs to know where it ends. Mirrors that function's mode table exactly.
export function scaleCompactPrefixBytes(hex: string): number | null {
  if (hex.length < 2) return null;
  const b0 = Number.parseInt(hex.slice(0, 2), 16);
  if (!Number.isFinite(b0)) return null;
  const mode = b0 & 0b11;
  if (mode === 0b00) return 1;
  if (mode === 0b01) return 2;
  if (mode === 0b10) return 4;
  return (b0 >> 2) + 5;
}

/** Aura's digest engine id, ASCII "aura" — the four bytes after the log tag. */
const AURA_ENGINE_ID = "61757261";
/** `DigestItem::PreRuntime` — SCALE variant index 6. */
const PRE_RUNTIME_TAG = "06";

/**
 * The Aura slot this block was produced in, from the header's own PreRuntime
 * digest log, or null when the header carries no readable Aura log.
 *
 * Costs no RPC: `chain_getBlock` already returned this header. Layout is
 * `0x06` (PreRuntime) ++ 4-byte engine id ++ a compact-length-prefixed payload
 * whose first 8 bytes are the slot as a little-endian u64.
 *
 * Returns a bigint, not a number: a slot is a u64, and the modulo that selects
 * the authority has to be exact. Reducing it through a double would start
 * mis-attributing blocks once the slot passes 2^53 rather than failing loudly.
 */
export function auraSlotFromDigest(logs: unknown): bigint | null {
  if (!Array.isArray(logs)) return null;
  for (const log of logs) {
    if (typeof log !== "string" || !/^0x([0-9a-fA-F]{2})+$/.test(log)) continue;
    const body = log.slice(2);
    if (body.slice(0, 2) !== PRE_RUNTIME_TAG) continue;
    if (body.slice(2, 10).toLowerCase() !== AURA_ENGINE_ID) continue;
    const payload = body.slice(10);
    const prefix = scaleCompactPrefixBytes(payload);
    if (prefix === null) return null;
    const slotHex = payload.slice(prefix * 2, prefix * 2 + 16);
    if (slotHex.length !== 16) return null;
    // Little-endian u64: walk the byte pairs back to front.
    let be = "";
    for (let i = 0; i < 8; i += 1) be = slotHex.slice(i * 2, i * 2 + 2) + be;
    if (!/^[0-9a-fA-F]{16}$/.test(be)) return null;
    return BigInt(`0x${be}`);
  }
  return null;
}

/** One Aura authority as the chain stores it. */
export interface AuraAuthority {
  /** Its SCALE encoding as a spec-500 `PqAuthorityId`, the AuthorityAccount map key. */
  key: Uint8Array;
  /** The sr25519 public key of a classical authority; null for a post-quantum one. */
  legacy: Uint8Array | null;
}

function hexBytes(hex: unknown): Uint8Array | null {
  if (typeof hex !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array((hex.length - 2) / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16);
  }
  return out;
}

/** A SCALE compact integer at `at`, bounded to what an authority set can hold. */
function readCompact(
  bytes: Uint8Array,
  at: number,
): { value: number; next: number } | null {
  if (at >= bytes.length) return null;
  const mode = bytes[at]! & 0b11;
  if (mode === 0b00) return { value: bytes[at]! >> 2, next: at + 1 };
  if (mode === 0b01) {
    if (at + 2 > bytes.length) return null;
    return {
      value: (bytes[at]! | (bytes[at + 1]! << 8)) >>> 2,
      next: at + 2,
    };
  }
  if (mode === 0b10) {
    if (at + 4 > bytes.length) return null;
    const value =
      (bytes[at]! |
        (bytes[at + 1]! << 8) |
        (bytes[at + 2]! << 16) |
        (bytes[at + 3]! << 24)) >>>
      2;
    return { value, next: at + 4 };
  }
  // Big-integer mode: no authority set or public key comes near 2^30.
  return null;
}

function readU64(bytes: Uint8Array, at: number): bigint | null {
  if (at + 8 > bytes.length) return null;
  let value = 0n;
  for (let i = 7; i >= 0; i -= 1)
    value = (value << 8n) | BigInt(bytes[at + i]!);
  return value;
}

function readU32(bytes: Uint8Array, at: number): number | null {
  if (at + 4 > bytes.length) return null;
  return (
    (bytes[at]! |
      (bytes[at + 1]! << 8) |
      (bytes[at + 2]! << 16) |
      (bytes[at + 3]! << 24)) >>>
    0
  );
}

/**
 * One spec-500 `PqAuthorityId` at `at`: `Legacy([u8; 32])` (tag 0) or
 * `Pq { scheme: ConsensusSchemeId, public: Vec<u8> }` (tag 1, scheme 1..=4).
 * Null on any other tag or scheme rather than a guess at its length.
 */
function readPqAuthorityId(
  bytes: Uint8Array,
  at: number,
): { authority: AuraAuthority; next: number } | null {
  const tag = bytes[at];
  if (tag === 0) {
    if (at + 33 > bytes.length) return null;
    return {
      authority: {
        key: bytes.slice(at, at + 33),
        legacy: bytes.slice(at + 1, at + 33),
      },
      next: at + 33,
    };
  }
  if (tag === 1) {
    const scheme = bytes[at + 1];
    if (scheme === undefined || scheme < 1 || scheme > 4) return null;
    const length = readCompact(bytes, at + 2);
    if (length === null) return null;
    const next = length.next + length.value;
    if (next > bytes.length) return null;
    return { authority: { key: bytes.slice(at, next), legacy: null }, next };
  }
  return null;
}

function readAuthorityVec(
  bytes: Uint8Array,
  at: number,
): { authorities: AuraAuthority[]; next: number } | null {
  const count = readCompact(bytes, at);
  if (count === null) return null;
  const authorities: AuraAuthority[] = [];
  let next = count.next;
  for (let i = 0; i < count.value; i += 1) {
    const entry = readPqAuthorityId(bytes, next);
    if (entry === null) return null;
    authorities.push(entry.authority);
    next = entry.next;
  }
  return { authorities, next };
}

/**
 * The `Aura.Authorities` value, in either layout the chain has stored.
 *
 * Through spec 499 it is `Vec<[u8; 32]>`: a compact length, then that many
 * sr25519 keys. Spec 500's migration rewrote it as `Vec<PqAuthorityId>`, where
 * every entry is at least 33 bytes, so for a non-empty set the two layouts never
 * share a length and the byte count alone says which one this is. Reading the
 * new layout at a 32-byte stride would not fail: it is longer, so it passes any
 * truncation check, and attributes the block to the wrong key. Null on anything
 * malformed, because a wrong author is worse than an absent one.
 */
export function decodeAuraAuthorities(
  hex: unknown,
): { pq: boolean; authorities: AuraAuthority[] } | null {
  const bytes = hexBytes(hex);
  if (bytes === null) return null;
  const count = readCompact(bytes, 0);
  if (count === null || count.value <= 0) return null;
  if (bytes.length === count.next + count.value * 32) {
    const authorities: AuraAuthority[] = [];
    for (let i = 0; i < count.value; i += 1) {
      const start = count.next + i * 32;
      const legacy = bytes.slice(start, start + 32);
      const key = new Uint8Array(33);
      key.set(legacy, 1);
      authorities.push({ key, legacy });
    }
    return { pq: false, authorities };
  }
  const decoded = readAuthorityVec(bytes, 0);
  if (decoded === null || decoded.next !== bytes.length) return null;
  return { pq: true, authorities: decoded.authorities };
}

/**
 * The producer of a block, given the SCALE-encoded `Aura.Authorities` value
 * and that block's slot: `authorities[slot % authorities.length]`, SS58.
 *
 * This is the whole answer through spec 499, when an authority's key is its
 * account. From spec 500 an authority may be post-quantum or mapped to another
 * account, so a set in the new layout needs the rest of the state
 * resolveAuraAuthor reads, and this returns null for it.
 */
export function authorFromAuthorities(
  authoritiesHex: unknown,
  slot: bigint | null,
): string | null {
  if (slot === null) return null;
  const decoded = decodeAuraAuthorities(authoritiesHex);
  if (decoded === null || decoded.pq) return null;
  const index = Number(slot % BigInt(decoded.authorities.length));
  return encodeAccountId32(
    decoded.authorities[index]!.legacy!,
    DEFAULT_SS58_PREFIX,
  );
}

/** `Aura.PendingAuthorities` (spec 500): the set that takes over at a slot. */
export const AURA_PENDING_AUTHORITIES_KEY = bytesToHex(
  storageMapPrefix("Aura", "PendingAuthorities"),
);
/** `AdminUtils.PqAuraFromSlot` (spec 500): the first slot sealed post-quantum. */
export const PQ_AURA_FROM_SLOT_KEY = bytesToHex(
  storageMapPrefix("AdminUtils", "PqAuraFromSlot"),
);
/** `AdminUtils.PendingAuraAccounts` (spec 500): authority accounts staged for a slot. */
export const PENDING_AURA_ACCOUNTS_KEY = bytesToHex(
  storageMapPrefix("AdminUtils", "PendingAuraAccounts"),
);
/**
 * The runtime's `AuraRotationBlockAuthor` (spec 500), a `parameter_types!`
 * storage value, so its key is twox128(":AuraRotationBlockAuthor:"). It holds
 * the sealing account of a block that replaced the authority set mid-execution.
 */
export const AURA_ROTATION_BLOCK_AUTHOR_KEY = bytesToHex(
  twox128(":AuraRotationBlockAuthor:"),
);
const AUTHORITY_ACCOUNT_PREFIX = storageMapPrefix(
  "AdminUtils",
  "AuthorityAccount",
);

/** `AdminUtils.AuthorityAccount[authority]`: Blake2_128Concat of the SCALE key. */
export function authorityAccountKey(authority: AuraAuthority): string {
  const hash = blake2b(authority.key, { dkLen: 16 });
  const key = new Uint8Array(
    AUTHORITY_ACCOUNT_PREFIX.length + hash.length + authority.key.length,
  );
  key.set(AUTHORITY_ACCOUNT_PREFIX, 0);
  key.set(hash, AUTHORITY_ACCOUNT_PREFIX.length);
  key.set(authority.key, AUTHORITY_ACCOUNT_PREFIX.length + hash.length);
  return bytesToHex(key);
}

function sameAuthority(a: AuraAuthority, b: AuraAuthority): boolean {
  return (
    a.key.length === b.key.length && a.key.every((byte, i) => byte === b.key[i])
  );
}

/** The spec-500 state a block's author is resolved from, as raw storage hex. */
export interface AuraAuthorState {
  authorities: unknown;
  pendingAuthorities?: unknown;
  pqAuraFromSlot?: unknown;
  pendingAuraAccounts?: unknown;
  rotationBlockAuthor?: unknown;
  /**
   * `AdminUtils.AuthorityAccount` by authorityAccountKey: an AccountId32 hex,
   * or null when the map has no entry. A key absent from the map was not read.
   */
  authorityAccounts: Map<string, unknown>;
}

/** The authority that sealed `slot`: the pending set once its slot arrives. */
export function slotAuthority(
  state: Pick<AuraAuthorState, "authorities" | "pendingAuthorities">,
  slot: bigint,
): AuraAuthority | null {
  const current = decodeAuraAuthorities(state.authorities);
  if (current === null) return null;
  let set = current.authorities;
  if (state.pendingAuthorities != null) {
    const bytes = hexBytes(state.pendingAuthorities);
    const at = bytes === null ? null : readU64(bytes, 0);
    const pending =
      bytes === null || at === null ? null : readAuthorityVec(bytes, 8);
    if (pending === null || pending.next !== bytes!.length) return null;
    if (slot >= at! && pending.authorities.length > 0) {
      set = pending.authorities;
    }
  }
  // Both sets are non-empty here (a decoded set has at least one entry, and an
  // empty pending set never takes over), so the index always names one.
  return set[Number(slot % BigInt(set.length))]!;
}

/**
 * A spec-500 block's author, the way the runtime pays it
 * (`BlockAuthorFromAura::get_block_author` and
 * `AdminUtils::resolve_authority_account`):
 *
 * 1. A block that replaced the authority set mid-execution recorded its own
 *    sealing account in `AuraRotationBlockAuthor`; that wins for this block.
 * 2. Otherwise the sealing authority is `set[slot % n]`, where the set is
 *    `Aura.PendingAuthorities` once its slot has arrived, else
 *    `Aura.Authorities`.
 * 3. Its account is the `AdminUtils.PendingAuraAccounts` entry once that slot
 *    has arrived. Otherwise, after post-quantum activation
 *    (`PqAuraFromSlot <= slot`), it is the `AuthorityAccount` mapping, and a
 *    classical key still in the roster keeps its own account. Before
 *    activation it is the mapping if there is one, else the classical key.
 *
 * Null whenever the state is malformed, incomplete, or names no account.
 */
export function resolveAuraAuthor(
  state: AuraAuthorState,
  slot: bigint | null,
  blockNumber: number,
): string | null {
  if (slot === null) return null;
  if (state.rotationBlockAuthor != null) {
    const bytes = hexBytes(state.rotationBlockAuthor);
    if (bytes === null) return null;
    const number = readU32(bytes, 0);
    const savedSlot = readU64(bytes, 4);
    if (number === null || savedSlot === null) return null;
    if (number === blockNumber && savedSlot === slot) {
      if (bytes.length === 13 && bytes[12] === 0) return null;
      if (bytes.length !== 45 || bytes[12] !== 1) return null;
      return encodeAccountId32(bytes.slice(13, 45), DEFAULT_SS58_PREFIX);
    }
  }
  const authority = slotAuthority(state, slot);
  if (authority === null) return null;

  if (state.pendingAuraAccounts != null) {
    const bytes = hexBytes(state.pendingAuraAccounts);
    const enactSlot = bytes === null ? null : readU64(bytes, 0);
    const count = bytes === null ? null : readCompact(bytes, 8);
    if (bytes === null || enactSlot === null || count === null) return null;
    let next = count.next;
    for (let i = 0; i < count.value; i += 1) {
      const entry = readPqAuthorityId(bytes, next);
      if (entry === null || entry.next + 32 > bytes.length) return null;
      if (slot >= enactSlot && sameAuthority(entry.authority, authority)) {
        return encodeAccountId32(
          bytes.slice(entry.next, entry.next + 32),
          DEFAULT_SS58_PREFIX,
        );
      }
      next = entry.next + 32;
    }
    if (next !== bytes.length) return null;
  }

  const accountKey = authorityAccountKey(authority);
  if (!state.authorityAccounts.has(accountKey)) return null;
  const mapped = state.authorityAccounts.get(accountKey);
  const mappedBytes = mapped == null ? null : hexBytes(mapped);
  if (mapped != null && (mappedBytes === null || mappedBytes.length !== 32)) {
    return null;
  }
  if (mappedBytes !== null) {
    return encodeAccountId32(mappedBytes, DEFAULT_SS58_PREFIX);
  }

  let pqActive = false;
  if (state.pqAuraFromSlot != null) {
    const bytes = hexBytes(state.pqAuraFromSlot);
    const from =
      bytes === null || bytes.length !== 8 ? null : readU64(bytes, 0);
    if (from === null) return null;
    pqActive = slot >= from;
  }
  if (authority.legacy === null) return null;
  if (pqActive) {
    const current = decodeAuraAuthorities(state.authorities);
    if (
      current === null ||
      !current.authorities.some((entry) => sameAuthority(entry, authority))
    ) {
      return null;
    }
  }
  return encodeAccountId32(authority.legacy, DEFAULT_SS58_PREFIX);
}

/**
 * Every value a spec-500 author needs beyond `Aura.Authorities`, in one
 * `state_queryStorageAt`: the four plain values and the AuthorityAccount entry
 * of each authority either set could seal with. A pending set adds its own
 * entries in a second call only in the slots before it takes over, when it
 * holds keys the current set does not.
 */
async function fetchAuraAuthorState(
  url: string,
  hash: string,
  authoritiesHex: unknown,
  authorities: AuraAuthority[],
  slot: bigint,
  fetchImpl: typeof fetch,
): Promise<AuraAuthorState> {
  const read = async (keys: string[]) => {
    const result = (await rpc(
      url,
      "state_queryStorageAt",
      [keys, hash],
      fetchImpl,
    )) as { changes?: [string, string | null][] }[] | null;
    const values = new Map<string, unknown>(keys.map((key) => [key, null]));
    for (const set of result ?? []) {
      for (const [key, value] of set.changes ?? []) {
        values.set(key.toLowerCase(), value);
      }
    }
    return values;
  };
  const plainKeys = [
    AURA_PENDING_AUTHORITIES_KEY,
    PQ_AURA_FROM_SLOT_KEY,
    PENDING_AURA_ACCOUNTS_KEY,
    AURA_ROTATION_BLOCK_AUTHOR_KEY,
  ];
  const accountKeys = authorities.map(authorityAccountKey);
  const values = await read([...plainKeys, ...accountKeys]);
  const state: AuraAuthorState = {
    authorities: authoritiesHex,
    pendingAuthorities: values.get(AURA_PENDING_AUTHORITIES_KEY),
    pqAuraFromSlot: values.get(PQ_AURA_FROM_SLOT_KEY),
    pendingAuraAccounts: values.get(PENDING_AURA_ACCOUNTS_KEY),
    rotationBlockAuthor: values.get(AURA_ROTATION_BLOCK_AUTHOR_KEY),
    authorityAccounts: new Map(
      accountKeys.map((key) => [key, values.get(key) ?? null]),
    ),
  };
  const sealing = slotAuthority(state, slot);
  if (sealing !== null) {
    const key = authorityAccountKey(sealing);
    if (!state.authorityAccounts.has(key)) {
      state.authorityAccounts.set(key, (await read([key])).get(key));
    }
  }
  return state;
}

/**
 * This block's author, or null when it cannot be derived.
 *
 * One extra `state_getStorage` through spec 499, and one more
 * `state_queryStorageAt` for a spec-500 authority set (fetchAuraAuthorState).
 * Fail-SOFT for the same reason fetchEventCountAt is: the block row matters,
 * its author does not. State is read at this block's hash rather than at head,
 * so a set rotation between the poll and the read cannot mis-attribute the block.
 */
async function fetchAuthorAt(
  url: string,
  hash: string,
  number: number,
  logs: unknown,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const slot = auraSlotFromDigest(logs);
  if (slot === null) return null;
  try {
    const raw = await rpc(
      url,
      "state_getStorage",
      [AURA_AUTHORITIES_KEY, hash],
      fetchImpl,
    );
    const decoded = decodeAuraAuthorities(raw);
    if (decoded === null) return null;
    if (!decoded.pq) return authorFromAuthorities(raw, slot);
    const state = await fetchAuraAuthorState(
      url,
      hash,
      raw,
      decoded.authorities,
      slot,
      fetchImpl,
    );
    return resolveAuraAuthor(state, slot, number);
  } catch {
    return null;
  }
}

/**
 * One finalized-ish block at an exact height, as a firehose `blocks` payload.
 * Three reads: hash at height, header, body (for the extrinsic count the UI's
 * block rail renders). Scalar fields only, per the ingest validator's rules.
 */
export async function fetchBlockAt(
  url: string,
  number: number,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
  /**
   * Whether to spend one extra `state_getStorage` on this block's event count.
   * Off by default so every existing caller (and every test) keeps its exact
   * request count; the head poller opts in via CHAIN_HEAD_EVENT_COUNT_ENABLED.
   */
  withEventCount = false,
  /**
   * Whether to spend one extra `state_getStorage` on this block's author.
   * Off by default for the same reason as withEventCount: every existing
   * caller keeps its exact request count. The head poller opts in via
   * CHAIN_HEAD_AUTHOR_ENABLED.
   */
  withAuthor = false,
): Promise<HeadBlock> {
  const hash = (await rpc(
    url,
    "chain_getBlockHash",
    [number],
    fetchImpl,
  )) as string;
  if (typeof hash !== "string" || !hash.startsWith("0x")) {
    throw new Error(`no hash at height ${number}`);
  }
  const parsed = BlockBodySchema.safeParse(
    await rpc(url, "chain_getBlock", [hash], fetchImpl),
  );
  if (!parsed.success) {
    // Refuse rather than emit a block with an invented extrinsic count. The
    // caller's alarm re-arms, so a malformed response costs one tick, not the
    // lane -- and the height is retried on the next.
    throw new Error(`chain_getBlock: malformed response at height ${number}`);
  }
  const { header, extrinsics } = parsed.data.block;
  return {
    table: "blocks",
    block_number: number,
    block_hash: hash,
    parent_hash: header.parentHash,
    extrinsic_count: extrinsics.length,
    // Awaited, not raced with the reads above: fetchEventCountAt needs the hash
    // those produced. It never throws (see its own catch), so a storage-read
    // failure degrades the count to null and leaves the block intact.
    event_count: withEventCount
      ? await fetchEventCountAt(url, hash, fetchImpl)
      : null,
    // Same posture as event_count: awaited (it needs the hash above), never
    // throws, and degrades to null rather than costing the height.
    author: withAuthor
      ? await fetchAuthorAt(url, hash, number, header.digest?.logs, fetchImpl)
      : null,
    observed_at: now(),
  };
}

/**
 * Which heights to emit this tick. Bounded on purpose: after an outage the
 * poller catches up at most `maxCatchUp` blocks per tick rather than hammering
 * the endpoint with an unbounded burst — deeper history is the backfill's job,
 * not the live poller's. `lastSeen = null` (first ever tick) starts AT the
 * head, not behind it: the poller's contract is "live from now", and the gap
 * behind it belongs to the reconciling backfill.
 */
export function heightsToEmit(
  lastSeen: number | null,
  head: number,
  maxCatchUp = 25,
): number[] {
  if (!Number.isInteger(head) || head < 0) return [];
  if (lastSeen === null || lastSeen >= head) {
    return lastSeen === null ? [head] : [];
  }
  const start = Math.max(lastSeen + 1, head - maxCatchUp + 1);
  const out: number[] = [];
  for (let n = start; n <= head; n += 1) out.push(n);
  return out;
}

/** Live catch-up may skip; persistence must retry the oldest uncommitted height.
 * Both paths share the existing 25-block RPC budget. A full live window gives
 * one slot to an older retry; steady live traffic leaves up to 24 repair slots.
 */
export function planHeadPoll(
  lastSeen: number | null,
  writeNext: number,
  head: number,
) {
  const live = heightsToEmit(lastSeen, head);
  if (live.length === 25 && writeNext <= head && !live.includes(writeNext))
    live.shift();
  const requested = new Set(live);
  const writes: number[] = [];
  for (let height = writeNext; height <= head; height += 1) {
    if (!requested.has(height) && requested.size >= 25) break;
    requested.add(height);
    writes.push(height);
  }
  return { live, writes };
}
