// The archive's account index (ADR 0031): Bloom filters that prune a feed
// key to the partitions it appears in, grouped by 16 partitions so a reader
// needs one object per group, and the index naming every partition's feed
// and every group.
import { Buffer } from "node:buffer";
import { historySha256 } from "./history-sha256.ts";
import { archiveEtag, type ArchiveObject } from "./archive-history-sealer.ts";
import type {
  ArchiveAccountBloom,
  ArchiveAccountGroup,
  ArchiveAccountIndex,
  ArchiveBloomGroupState,
} from "../schemas-src/artifacts/archive-account-index.ts";
import type { HistoryObject } from "../schemas-src/artifacts/history-generation.ts";

export const BLOOM_BITS_PER_KEY = 10;
export const BLOOM_PROBES = 7;
export const BLOOM_GROUP_PARTITIONS = 16;

const encoder = new TextEncoder();
type Descriptor = HistoryObject;
/** A group's state: each partition's filters, by partition. */
export type BloomGroupState = ArchiveBloomGroupState;
/** One partition's filters, by key prefix byte. */
export type PartitionFilters = ArchiveBloomGroupState[string];
type Filter = PartitionFilters[string];

/** The probe positions of `key`, a SHA-256 hex digest, in a filter of `bits`
 * bits: double hashing over the digest's own bytes after its first, which
 * every key in one filter shares. */
export function bloomPositions(key: string, bits: number): number[] {
  const h1 = Number.parseInt(key.slice(2, 10), 16);
  // `| 1` makes the step odd; `>>> 0` keeps it unsigned, since a 32-bit OR
  // of a value of 2^31 or more is negative and its positions would be too.
  const h2 = (Number.parseInt(key.slice(10, 18), 16) | 1) >>> 0;
  const positions: number[] = [];
  for (let i = 0; i < BLOOM_PROBES; i++) positions.push((h1 + i * h2) % bits);
  return positions;
}

/** A filter over distinct `keys`, as base64. */
export function bloomFilter(keys: readonly string[]): Filter {
  const bytes = Math.max(8, Math.ceil((keys.length * BLOOM_BITS_PER_KEY) / 8));
  const bits = bytes * 8;
  const filter = new Uint8Array(bytes);
  for (const key of keys)
    for (const position of bloomPositions(key, bits))
      filter[position >>> 3] |= 1 << (position & 7);
  return { bits, filter: Buffer.from(filter).toString("base64") };
}

/** Whether `key` may be in the filter (false: certainly not). */
export function bloomHas(bits: number, filter: string, key: string): boolean {
  const bytes = Buffer.from(filter, "base64");
  return bloomPositions(key, bits).every(
    (position) => (bytes[position >>> 3] & (1 << (position & 7))) !== 0,
  );
}

export const accountIndexRoot = (network: string) =>
  `metagraph/indexed-history/v1/${network}/account_events/accounts/`;
export const accountIndexKey = (network: string) =>
  `${accountIndexRoot(network)}current.json`;
export const bloomGroupOf = (partition: number) =>
  Math.floor(partition / BLOOM_GROUP_PARTITIONS);

const object = (key: string, value: unknown): ArchiveObject => ({
  key,
  bytes: encoder.encode(JSON.stringify(value)),
});
const described = (item: ArchiveObject): Descriptor => ({
  key: item.key,
  etag: archiveEtag(item.bytes),
  bytes: item.bytes.byteLength,
});
const addressed = (prefix: string, value: unknown): ArchiveObject => {
  const bytes = encoder.encode(JSON.stringify(value));
  return { key: `${prefix}-${historySha256(bytes)}.json`, bytes };
};

/** The group's 256 Bloom objects and its manifest from its state, all
 * content-addressed, the manifest last. */
export function bloomGroupObjects(
  network: "mainnet" | "testnet",
  group: number,
  state: BloomGroupState,
): { objects: ArchiveObject[]; manifest: Descriptor } {
  const root = `${accountIndexRoot(network)}v1/blooms/${group}/`;
  const partitions = Object.keys(state)
    .map(Number)
    .sort((a, b) => a - b);
  const objects: ArchiveObject[] = [];
  const prefixes: Descriptor[] = [];
  for (let byte = 0; byte < 256; byte++) {
    const prefix = byte.toString(16).padStart(2, "0");
    const value: ArchiveAccountBloom = {
      version: 1,
      network,
      group,
      prefix,
      partitions: partitions.map((partition) => ({
        partition,
        ...state[String(partition)][prefix],
      })),
    };
    const item = addressed(`${root}${prefix}`, value);
    objects.push(item);
    prefixes.push(described(item));
  }
  const manifest: ArchiveAccountGroup = {
    version: 1,
    network,
    group,
    partitions,
    prefixes,
  };
  const item = addressed(`${root}manifest`, manifest);
  objects.push(item);
  return { objects, manifest: described(item) };
}

/** The index object, every partition and group in ascending order. */
export function accountIndexObject(index: ArchiveAccountIndex): ArchiveObject {
  const sorted: ArchiveAccountIndex = {
    ...index,
    partitions: [...index.partitions].sort((a, b) => a.partition - b.partition),
    groups: [...index.groups].sort((a, b) => a.group - b.group),
  };
  return object(accountIndexKey(index.network), sorted);
}
