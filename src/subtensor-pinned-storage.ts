// Pinned SubtensorModule storage reads, shared by every Worker-side lane that
// has to look at the chain's per-netuid maps.
//
// Extracted from src/emission-drift-check.ts, which grew the whole idiom
// first: one `state_queryStorageAt` per storage ITEM covering every netuid at
// once (so a network-wide sweep is ~a dozen round trips, not ~1,300), every
// read pinned to a single block hash, and the netuid recovered from each
// returned key's own trailing u16 rather than from the response's ordering.
//
// PINNING IS THE POINT, not an optimisation. The values these maps carry move
// every block and some of them (theta, the gate bar) recompute on a 360-block
// boundary, so an unpinned sweep mixes states that never coexisted and
// publishes a capture artefact as if it were chain state. Both callers today
// -- the drift check and the live-economics refresh -- exist specifically to
// be checkable against the block they were read at, which an unpinned read
// makes impossible.
//
// Extracted rather than copied: a second hand-rolled copy of the key layout is
// how the two lanes would start disagreeing about which block they read, which
// is the exact failure the pinning exists to prevent.

import { chainRpc } from "./chain-rpc.ts";
import {
  chainBlockHash,
  chainHeaderNumber,
  chainStorageChanges,
  chainStorageKeys,
} from "./chain-rpc-read.ts";

/** twox128("SubtensorModule") -- the pallet half of every key here. */
const SUBTENSOR_PALLET_PREFIX = "658faa385070e074c85bf6b568cf0555";

/**
 * The netuid as a u16 little-endian hex suffix. These maps are Identity-hashed
 * on the map key, so the netuid is appended raw with no hasher prefix -- which
 * is also what makes netuidFromStorageKey below able to read it back.
 */
function netuidStorageSuffix(netuid: number): string {
  return (
    (netuid % 256).toString(16).padStart(2, "0") +
    Math.floor(netuid / 256)
      .toString(16)
      .padStart(2, "0")
  );
}

/** Inverse of netuidStorageSuffix, read off the tail of a returned key. */
function netuidFromStorageKey(key: string): number {
  const suffix = key.slice(-4);
  return (
    Number.parseInt(suffix.slice(0, 2), 16) +
    Number.parseInt(suffix.slice(2, 4), 16) * 256
  );
}

/** Full storage key for one Identity-hashed netuid map entry. */
function netuidStorageKey(itemHash: string, netuid: number): string {
  return `0x${SUBTENSOR_PALLET_PREFIX}${itemHash}${netuidStorageSuffix(netuid)}`;
}

export interface SubtensorPinnedStorageOptions {
  rpcUrl: string;
  /** Injected in tests; defaults to the runtime's own fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** The block every read in one sweep is pinned to. */
export interface PinnedBlock {
  blockNumber: number;
  blockHash: string;
  parentHash: string;
}

export interface SubtensorPinnedStorage {
  /** Chain tip, resolved to the hash every subsequent read pins to. */
  pinHead(finalized?: boolean): Promise<PinnedBlock>;
  /** Active NetworksAdded keys at this hash, including root. */
  activeNetuids(blockHash: string): Promise<number[]>;
  /** One storage item across `netuids`, keyed by netuid. Absent keys are omitted. */
  readNetuidMap(
    itemHash: string,
    blockHash: string,
    netuids: number[],
  ): Promise<Map<number, string>>;
  runtimeSpec(blockHash: string): Promise<number>;
  /** Exact keys across pallets. Omitted or duplicate answers reject the batch. */
  readKeys(
    keys: string[],
    blockHash: string,
  ): Promise<Map<string, string | null>>;
  /** One plain (non-map) storage item at the pinned block. */
  readValue(itemHash: string, blockHash: string): Promise<string | null>;
  /** Named plain items in one call. An unset key must explicitly return null. */
  readValues(
    items: Record<string, string>,
    blockHash: string,
  ): Promise<Record<string, string | null>>;
  /**
   * One runtime API call (`state_call`) at the pinned block: the SCALE-encoded
   * answer as hex. A value the runtime computes rather than stores -- the swap
   * pallet's price is one -- is only the runtime's own when the runtime
   * computed it, at the block every other read in the sweep came from.
   */
  callRuntime(method: string, data: string, blockHash: string): Promise<string>;
}

/**
 * Build a pinned-storage reader against one RPC endpoint.
 *
 * The request id counter is closure state, deliberately: a module-level
 * counter would be shared across every reader in the isolate (and would need
 * a module-state-registry reset), while an id that restarts per reader is
 * exactly as valid -- JSON-RPC ids only have to be unique within a connection.
 */
export function createSubtensorPinnedStorage(
  options: SubtensorPinnedStorageOptions,
): SubtensorPinnedStorage {
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;
  let rpcId = 0;
  // Economics and lending inspect the same immutable post-state. Retain one
  // successful read per reader, keyed by the exact hash (including on forks).
  let lastRuntime: { blockHash: string; spec: number } | undefined;

  async function call<T>(method: string, params: unknown[]): Promise<T> {
    // The incrementing id is carried through rather than dropped -- see
    // ChainRpcOptions.id. Everything else here was the shared client already,
    // including the throw-on-error this reader depends on (#11194).
    return (await chainRpc(options.rpcUrl, method, params, {
      fetchImpl: doFetch,
      timeoutMs,
      id: (rpcId += 1),
    })) as T;
  }

  // An omitted key cannot stand in for an explicit null. A missing flag can
  // otherwise enable emission, or an unanswered queue can look empty.
  async function readKeys(keys: string[], blockHash: string) {
    const result = await call("state_queryStorageAt", [keys, blockHash]);
    const pending = new Set(keys);
    const values = new Map<string, string | null>();
    for (const [key, value] of chainStorageChanges(result, blockHash)) {
      if (!pending.delete(key)) throw new Error("Unexpected storage key");
      values.set(key, value);
    }
    if (pending.size) throw new Error("Incomplete storage response");
    return values;
  }

  return {
    readKeys,
    async runtimeSpec(blockHash) {
      if (lastRuntime?.blockHash === blockHash) return lastRuntime.spec;
      const version = await call<{ specVersion: number }>(
        "state_getRuntimeVersion",
        [blockHash],
      );
      if (!Number.isSafeInteger(version.specVersion)) {
        throw new Error("Missing runtime spec");
      }
      lastRuntime = { blockHash, spec: version.specVersion };
      return version.specVersion;
    },
    async pinHead(finalized = false): Promise<PinnedBlock> {
      const method = finalized
        ? "chain_getFinalizedHead"
        : "chain_getBlockHash";
      const blockHash = chainBlockHash(await call<unknown>(method, []), method);
      const header = await call<{ number: string; parentHash: string }>(
        "chain_getHeader",
        [blockHash],
      );
      const blockNumber = chainHeaderNumber(header);
      return { blockNumber, blockHash, parentHash: header.parentHash };
    },
    async activeNetuids(blockHash: string): Promise<number[]> {
      // TotalNetworks counts registrations. It is not the largest ID.
      // Only accept a fully enumerated, internally consistent membership.
      const prefix = `0x${SUBTENSOR_PALLET_PREFIX}0e30450fc4d507a846032a7fa65d9a43`;
      const count = await this.readValue(
        "5f3bb7bcd0a076a48abf8c256d221721",
        blockHash,
      );
      if (!count || !/^0x[0-9a-f]{4}$/i.test(count)) {
        throw new Error("Missing TotalNetworks");
      }
      const total = netuidFromStorageKey(count);
      const active = new Set<number>();
      const seen = new Set<string>();
      let after: string | null = null;
      // Bound the walk independently of the subnet limit. A full last
      // page without exhaustion cannot replace the last valid snapshot.
      for (let page = 0; page < 5; page++) {
        const keys = chainStorageKeys(
          await call("state_getKeysPaged", [prefix, 256, after, blockHash]),
        );
        if (keys.length > 256) throw new Error("Oversized NetworksAdded page");
        for (const key of keys) {
          if (
            !key.startsWith(prefix) ||
            !/^[0-9a-f]{4}$/.test(key.slice(prefix.length)) ||
            seen.has(key)
          ) {
            throw new Error("Invalid NetworksAdded key");
          }
          seen.add(key);
        }
        const pending = new Set(keys);
        if (keys.length) {
          const result = await call("state_queryStorageAt", [keys, blockHash]);
          for (const [key, value] of chainStorageChanges(result, blockHash)) {
            if (
              !pending.delete(key) ||
              (value !== "0x00" && value !== "0x01")
            ) {
              throw new Error("Invalid NetworksAdded response");
            }
            if (value === "0x01") active.add(netuidFromStorageKey(key));
          }
        }
        if (pending.size) throw new Error("Incomplete NetworksAdded page");
        if (keys.length < 256) {
          if (!active.has(0) || active.size !== total) {
            throw new Error("NetworksAdded disagrees with TotalNetworks");
          }
          return [...active].sort((a, b) => a - b);
        }
        after = keys.at(-1)!;
      }
      throw new Error("NetworksAdded walk exceeded its bound");
    },
    async readNetuidMap(
      itemHash: string,
      blockHash: string,
      netuids: number[],
    ): Promise<Map<number, string>> {
      const keys = netuids.map((netuid) => netuidStorageKey(itemHash, netuid));
      const values = await readKeys(keys, blockHash);
      const out = new Map<number, string>();
      for (const [key, value] of values) {
        if (value === null) continue;
        out.set(netuidFromStorageKey(key), value);
      }
      return out;
    },
    readValue(itemHash: string, blockHash: string): Promise<string | null> {
      return call<string | null>("state_getStorage", [
        `0x${SUBTENSOR_PALLET_PREFIX}${itemHash}`,
        blockHash,
      ]);
    },
    async readValues(items, blockHash) {
      const prefix = `0x${SUBTENSOR_PALLET_PREFIX}`;
      const keys = Object.entries(items).map(
        ([name, hash]) => [name, prefix + hash] as const,
      );
      const values = await readKeys(
        keys.map(([, key]) => key),
        blockHash,
      );
      return Object.fromEntries(
        keys.map(([name, key]) => [name, values.get(key)!]),
      );
    },
    async callRuntime(
      method: string,
      data: string,
      blockHash: string,
    ): Promise<string> {
      const result = await call<unknown>("state_call", [
        method,
        data,
        blockHash,
      ]);
      if (typeof result !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(result))
        throw new Error(`${method} answered no SCALE bytes`);
      return result;
    },
  };
}
