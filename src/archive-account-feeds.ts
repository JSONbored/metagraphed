// The archive's account feeds, read through its index (ADR 0031).
//
// Every sealed partition has its own immutable feed, and the index
// (`…/account_events/accounts/current.json`) names each one with its block
// range, and every Bloom group. A selector's key picks its candidate
// partitions from one Bloom object per group, so a sparse account costs those
// reads plus one tree descent per partition it appears in.
//
// - Partitions are disjoint in blocks and so in time: one selector's
//   candidates stream newest first one after another, and the merge across
//   selectors and the chain core is the one the readers already use.
// - Above the newest indexed partition the chain core's `account_event_rows`
//   answers, and it must reach down to that partition, so the two never
//   overlap and no block between them goes unread.
// - A time window (`observedStart`) ends at its first older row, so the
//   partitions below it are never opened.
// - Only the newest run of contiguous partitions is read. A page that fills
//   inside it is exact. One that runs out of it while the request reaches
//   lower answers what it holds and is labelled, as the chain core's window
//   is. An aggregate needs the run to reach the request's start.
// - Anything else declines (undefined), and the caller answers as it did
//   before the index existed: before a row is consumed, or after a read that
//   ran past its budget or met an object failing its checks.
import {
  ArchiveAccountBloomSchema,
  ArchiveAccountGroupSchema,
  ArchiveAccountIndexSchema,
  type ArchiveAccountIndex,
} from "../schemas-src/artifacts/archive-account-index.ts";
import {
  HistoryAccountFeedSchema,
  type HistoryAccountFeed,
} from "../schemas-src/artifacts/history-account-feed.ts";
import type { HistoryObject } from "../schemas-src/artifacts/history-generation.ts";
import {
  BLOOM_GROUP_PARTITIONS,
  accountIndexKey,
  bloomHas,
} from "./archive-account-index.ts";
import { loadChainCoreAccountTail } from "./chain-core-account-feed.ts";
import { recordChainCoreWindowAnswer } from "./chain-core-window.ts";
import type { ChainNetworkId } from "./chain-network.ts";
import {
  accountFeedQueryKey,
  iterateAccountFeed,
  validateAccountFeed,
  type AccountFeedSelector,
  type IndexedAccountFeedEntry,
} from "./history-account-feed.ts";
import { accountFeedReadAhead } from "./history-account-feed-groups.ts";
import { historyAssetSource } from "./history-asset-source.ts";
import { parquetReadBudget, r2ParquetSource } from "./indexed-parquet.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { TESTNET_RAW_CAPTURE_GENESIS_FLOOR } from "./raw-capture-floors.ts";

type Bucket = Pick<R2Bucket, "get">;
type IndexedPartition = ArchiveAccountIndex["partitions"][number];

const INDEX_BYTES = 4 * 1024 * 1024;
const BLOOM_BYTES = 1024 * 1024;
const MANIFEST_BYTES = 16 * 1024;
const CACHED_OBJECTS = 1024;

/** Group manifests, Bloom objects and feed manifests never change under one
 * key and ETag, so a process reads each once. */
const immutable = new Map<string, Promise<unknown>>();
/** The index only grows, so a request may read one up to INDEX_TTL_MS old:
 * a partition published since is read by the next. */
let indexes = new WeakMap<
  Bucket,
  Map<string, { expires: number; value: Promise<ArchiveAccountIndex | null> }>
>();
const INDEX_TTL_MS = 30_000;
registerModuleStateReset("src/archive-account-feeds.ts", () => {
  immutable.clear();
  indexes = new WeakMap();
});

function accountIndex(
  bucket: Bucket,
  network: ChainNetworkId,
): Promise<ArchiveAccountIndex | null> {
  const entries = indexes.get(bucket) ?? new Map();
  indexes.set(bucket, entries);
  const prior = entries.get(network);
  if (prior && prior.expires > Date.now()) return prior.value;
  const value = (async () => {
    const object = await bucket.get(accountIndexKey(network));
    if (!object) return null;
    if (object.size > INDEX_BYTES)
      throw new Error("Archive account index exceeds budget");
    const index = ArchiveAccountIndexSchema.parse(await object.json());
    if (index.network !== network)
      throw new Error("Archive account index scope mismatch");
    return index;
  })();
  value.catch(() => entries.delete(network));
  entries.set(network, { expires: Date.now() + INDEX_TTL_MS, value });
  return value;
}

function immutableJson(
  bucket: Bucket,
  object: HistoryObject,
  bound: number,
): Promise<unknown> {
  const id = `${object.key} ${object.etag}`;
  const cached = immutable.get(id);
  if (cached) return cached;
  const read = (async () => {
    if (object.bytes > bound)
      throw new Error("Archive account index object exceeds budget");
    const found = await bucket.get(object.key);
    if (!found || found.etag !== object.etag || found.size !== object.bytes)
      throw new Error("Archive account index object differs from its name");
    return found.json();
  })();
  read.catch(() => immutable.delete(id));
  if (immutable.size >= CACHED_OBJECTS)
    immutable.delete(immutable.keys().next().value!);
  immutable.set(id, read);
  return read;
}

/** A partition's feed, checked against the index entry that names it. */
async function partitionFeed(
  bucket: Bucket,
  network: ChainNetworkId,
  partition: IndexedPartition,
): Promise<HistoryAccountFeed> {
  const input = await immutableJson(bucket, partition.manifest, MANIFEST_BYTES);
  const { generation, selection } = HistoryAccountFeedSchema.parse(input);
  if (
    selection.network !== network ||
    selection.firstBlock !== partition.firstBlock ||
    selection.lastBlock !== partition.lastBlock ||
    partition.manifest.key !==
      `metagraph/indexed-history/v1/${network}/account_events/generations/${generation}/accounts/v1/manifest.json`
  )
    throw new Error("Archive account feed differs from its index entry");
  return validateAccountFeed(input, selection);
}

/** Which of `partitions` may hold `key`: those a filter admits, and any no
 * filter covers, since an absent filter proves nothing. */
async function candidates(
  bucket: Bucket,
  index: ArchiveAccountIndex,
  partitions: readonly IndexedPartition[],
  key: string,
): Promise<IndexedPartition[]> {
  const prefix = Number.parseInt(key.slice(0, 2), 16);
  const groups = new Map(index.groups.map((g) => [g.group, g.manifest]));
  const admitted = new Set<number>();
  const filtered = new Set<number>();
  const wanted = new Set(
    partitions.map((p) => Math.floor(p.partition / BLOOM_GROUP_PARTITIONS)),
  );
  for (const number of wanted) {
    const manifest = groups.get(number);
    if (!manifest) continue;
    const group = ArchiveAccountGroupSchema.parse(
      await immutableJson(bucket, manifest, BLOOM_BYTES),
    );
    const bloom = ArchiveAccountBloomSchema.parse(
      await immutableJson(bucket, group.prefixes[prefix], BLOOM_BYTES),
    );
    if (
      group.network !== index.network ||
      group.group !== number ||
      bloom.network !== index.network ||
      bloom.group !== number ||
      Number.parseInt(bloom.prefix, 16) !== prefix
    )
      throw new Error("Archive account Bloom group differs from its name");
    for (const filter of bloom.partitions) {
      filtered.add(filter.partition);
      if (bloomHas(filter.bits, filter.filter, key))
        admitted.add(filter.partition);
    }
  }
  return partitions.filter(
    (p) => admitted.has(p.partition) || !filtered.has(p.partition),
  );
}

function declined(error: unknown): undefined {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(
    JSON.stringify({
      event: "archive-account-read",
      ok: false,
      reason: reason.slice(0, 300),
    }),
  );
  return undefined;
}

interface ArchiveRead {
  tail: IndexedAccountFeedEntry[];
  /** Per selector, its candidate partitions, newest first. */
  partitions: IndexedPartition[][];
  /** Whether the run reaches the request's start. */
  whole: boolean;
}

async function planArchiveRead(
  env: unknown,
  bucket: Bucket,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  aggregate: boolean,
  pageSize?: number,
): Promise<ArchiveRead | undefined> {
  const index = await accountIndex(bucket, network);
  if (!index) return undefined;
  const newest = [...index.partitions].sort(
    (a, b) => b.firstBlock - a.firstBlock,
  );
  if (!newest.length) return undefined;
  const run = [newest[0]];
  for (const partition of newest.slice(1)) {
    if (partition.lastBlock + 1 !== run[run.length - 1].firstBlock) break;
    run.push(partition);
  }
  const floor = network === "mainnet" ? 0 : TESTNET_RAW_CAPTURE_GENESIS_FLOOR;
  const requestedStart = Math.max(
    floor,
    Math.min(...selectors.map((s) => s.blockStart ?? floor)),
  );
  const whole = run[run.length - 1].firstBlock <= requestedStart;
  if (aggregate && !whole) return undefined;
  const tail = await loadChainCoreAccountTail(
    env,
    selectors,
    network,
    run[0].lastBlock,
    aggregate,
    pageSize,
  );
  if (!tail) return undefined;
  const requestedEnd = Math.max(
    ...selectors.map((s) => s.blockEnd ?? Number.MAX_SAFE_INTEGER),
  );
  const inRange = run.filter(
    (p) => p.lastBlock >= requestedStart && p.firstBlock <= requestedEnd,
  );
  const partitions = [];
  for (const selector of selectors)
    partitions.push(
      await candidates(
        bucket,
        index,
        inRange,
        await accountFeedQueryKey(selector),
      ),
    );
  return { tail, partitions, whole };
}

/**
 * The account feed from the archive's index and the chain core above it, or
 * undefined when they cannot answer this request (see the head of this file).
 * `pageSize` is the rows a page needs; an aggregate passes none.
 */
export async function loadArchiveAccountFeed<T>(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  aggregate: boolean,
  consume: (streams: AsyncGenerator<IndexedAccountFeedEntry>[]) => Promise<T>,
  pageSize?: number,
): Promise<T | undefined> {
  const bucket = (env as { METAGRAPH_ARCHIVE?: Bucket } | null | undefined)
    ?.METAGRAPH_ARCHIVE;
  if (!bucket) return undefined;
  const plan = await planArchiveRead(
    env,
    bucket,
    selectors,
    network,
    aggregate,
    pageSize,
  ).catch(declined);
  if (!plan) return undefined;
  const source = historyAssetSource(
    env,
    historyAssetSource(env, r2ParquetSource(bucket), "NATIVE_HISTORY"),
    "ACCOUNT_HISTORY",
  );
  const budget = aggregate
    ? parquetReadBudget(128 * 1024 * 1024, 1024)
    : parquetReadBudget(24 * 1024 * 1024, 128);
  const readPage = aggregate ? accountFeedReadAhead(source, budget) : undefined;
  let exhausted = 0;
  const streams: AsyncGenerator<IndexedAccountFeedEntry>[] = selectors.map(
    (selector, i) =>
      (async function* () {
        // Rows run newest first across the partitions, so the first one
        // older than a time window's start ends the window: the partitions
        // below it are never opened.
        const cutoff = selector.observedStart;
        const open = { ...selector, observedStart: undefined };
        for (const partition of plan.partitions[i]) {
          const feed = await partitionFeed(bucket, network, partition);
          for await (const entry of iterateAccountFeed(
            source,
            feed,
            cutoff == null ? selector : open,
            budget,
            readPage,
          )) {
            const observed = entry.row.observed_at;
            if (cutoff != null && observed !== null && observed < cutoff)
              return;
            yield entry;
          }
        }
        exhausted += 1;
      })(),
  );
  const { tail } = plan;
  if (tail.length)
    streams.push(
      (async function* () {
        yield* tail;
      })(),
    );
  // A read past its budget, or an object that fails its checks, declines
  // too: every consumer folds fresh state per call, so the reads below can
  // answer in its place.
  const answer = await consume(streams).catch(declined);
  if (answer === undefined) return undefined;
  // Every selector read to the run's oldest partition while the request
  // reaches lower: what lies below is not in this answer.
  if (!plan.whole && exhausted === selectors.length)
    recordChainCoreWindowAnswer();
  return answer;
}
