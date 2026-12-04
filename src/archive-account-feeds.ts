// The archive's account history, read through its postings (ADR 0032).
//
// Every sealed partition's account_events rows stay in its Parquet parts, and
// its postings name the row groups that hold each account, event kind and
// subnet. The index (`…/account_events/accounts/current.json`) names each
// partition's postings with its block range, and every Bloom group. A
// selector's token picks its candidate partitions from one Bloom object per
// group; each candidate's shard names its row groups, which are read newest
// first through the parts' page indexes.
//
// - Partitions are disjoint in blocks and so in time: one selector's
//   candidates stream newest first one after another, and the merge across
//   selectors and the chain core is the one the readers already use.
// - The chain core's `account_event_rows` answers every block from its own
//   floor up, and the archive only the blocks below it (ADR 0033): a block
//   both hold is the core's. The core must reach down to the newest indexed
//   partition, so the two never overlap and no block between them goes
//   unread. A partition the floor falls inside is read up to the block below
//   the floor. A total keeps the postings' totals through the archive's own
//   top: they are precomputed, and the core's rows below that top are a busy
//   account's tens of thousands (an account summary took 7.5 to 13 s grouping
//   them, measured 2026-11-30), so the core totals only the blocks above it.
// - A selector's stream ends at its first row below its block or time
//   window, so the partitions under it are never opened.
// - Only the newest run of contiguous partitions is read. A page that fills
//   inside it is exact. One that runs out of it while the request reaches
//   lower answers what it holds and is labelled, as the chain core's window
//   is. An aggregate needs the run to reach the request's start.
// - An account's lifetime groups (the account summary) fold the postings'
//   per-kind totals and the chain core's grouped totals above them, reading
//   no rows; a core holding every block from genesis answers them alone.
// - Anything else declines (undefined), and the caller answers as it did
//   before the index existed: before a row is consumed, or after a read that
//   ran past its budget or met an object failing its checks.
import {
  ArchiveAccountBloomSchema,
  ArchiveAccountGroupSchema,
  ArchiveAccountIndexSchema,
  ArchiveAccountPostingsSchema,
  type ArchiveAccountIndex,
  type ArchiveAccountPostings,
} from "../schemas-src/artifacts/archive-account-index.ts";
import { AccountEventsRowSchema } from "../schemas-src/lakehouse.ts";
import {
  ACCOUNT_EVENTS_COLUMNS,
  type AccountEventsRow,
} from "../generated/lakehouse/types.ts";
import type { HistoryObject } from "../schemas-src/artifacts/history-generation.ts";
import {
  BLOOM_GROUP_PARTITIONS,
  accountIndexKey,
  bloomHas,
} from "./archive-account-index.ts";
import {
  POSTING_GROUP_ROWS,
  POSTING_GROUPS_PER_PART,
  postingEntry,
  postingKey,
  postingShard,
  type PostingEntry,
} from "./archive-account-postings.ts";
import {
  chainCoreAccountWindow,
  loadChainCoreAccountTail,
  loadChainCoreAccountTotals,
} from "./chain-core-account-feed.ts";
import { recordChainCoreWindowAnswer } from "./chain-core-window.ts";
import type { ChainNetworkId } from "./chain-network.ts";
import type {
  AccountFeedSelector,
  IndexedAccountFeedEntry,
} from "./history-account-feed.ts";
import type { AccountFeedGroup } from "./history-account-feed-groups.ts";
import { feedOrder } from "./history-feed-tree.ts";
import { historyAssetSource } from "./history-asset-source.ts";
import {
  parquetReadBudget,
  r2ParquetSource,
  readIndexedParquet,
  type ParquetRangeSource,
  type ParquetReadBudget,
} from "./indexed-parquet.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { TESTNET_RAW_CAPTURE_GENESIS_FLOOR } from "./raw-capture-floors.ts";

type Bucket = Pick<R2Bucket, "get">;
type IndexedPartition = ArchiveAccountIndex["partitions"][number];

const INDEX_BYTES = 4 * 1024 * 1024;
const BLOOM_BYTES = 1024 * 1024;
const MANIFEST_BYTES = 1024 * 1024;
const PAGE_INDEX_BYTES = 1024 * 1024;
const SHARD_BYTES = 8 * 1024 * 1024;
/** Row groups a selector's stream reads ahead of the one it yields. */
const READ_AHEAD = 32;
/** Candidate partitions whose postings a stream reads ahead. */
const PARTITIONS_AHEAD = 16;
/** Shards a lifetime fold reads at once. */
const TOTALS_AT_ONCE = 16;
const CACHED_OBJECTS = 1024;

/** Group manifests, Bloom objects, postings manifests and page indexes never
 * change under one key and ETag, so a process reads each once. */
const immutable = new Map<string, Promise<unknown>>();
/** Postings shards, immutable under their pack's key and ETag, kept to
 * SHARD_CACHE_BYTES by their own size, oldest first: a count alone would let
 * a few large shards hold far more than it suggests. */
const shards = new Map<string, { read: Promise<Uint8Array>; bytes: number }>();
let shardBytes = 0;
const SHARD_CACHE_BYTES = 32 * 1024 * 1024;
/** Decoded row groups, immutable under their part's key and ETag: an archive
 * read is a few hundred milliseconds, so a page viewed again, or paged
 * through, reads none. Kept to ROW_CACHE_BYTES, oldest first, by an estimate
 * of each group's decoded size. */
const rowGroups = new Map<
  string,
  { read: Promise<Record<string, unknown>[]>; bytes: number }
>();
let rowGroupBytes = 0;
const ROW_CACHE_BYTES = 64 * 1024 * 1024;
const ROW_BYTES_ESTIMATE = 512;

function forgetRowGroup(id: string) {
  const entry = rowGroups.get(id);
  if (!entry) return;
  rowGroups.delete(id);
  rowGroupBytes -= entry.bytes;
}

function forgetShard(id: string) {
  const entry = shards.get(id);
  if (!entry) return;
  shards.delete(id);
  shardBytes -= entry.bytes;
}
/** The index only grows, so a request may read one up to INDEX_TTL_MS old:
 * a partition published since is read by the next. */
let indexes = new WeakMap<
  Bucket,
  Map<string, { expires: number; value: Promise<ArchiveAccountIndex | null> }>
>();
const INDEX_TTL_MS = 30_000;
registerModuleStateReset("src/archive-account-feeds.ts", () => {
  immutable.clear();
  shards.clear();
  shardBytes = 0;
  rowGroups.clear();
  rowGroupBytes = 0;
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

/** The lowest block the archive's account index holds a partition from, or
 * null when it holds none (no binding, no index, no partition): what a read
 * that must know whether rows below the chain core's floor are the archive's
 * asks (src/chain-core-counterparties.ts). An index that cannot be read
 * throws. */
export async function archiveAccountIndexLowest(
  env: unknown,
  network: ChainNetworkId,
): Promise<number | null> {
  const bucket = (env as { METAGRAPH_ARCHIVE?: Bucket } | null | undefined)
    ?.METAGRAPH_ARCHIVE;
  if (!bucket) return null;
  const index = await accountIndex(bucket, network);
  if (!index || index.partitions.length === 0) return null;
  return index.partitions.reduce(
    (lowest, partition) => Math.min(lowest, partition.firstBlock),
    Number.MAX_SAFE_INTEGER,
  );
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

/** A partition's postings, checked against the index entry that names them. */
async function partitionPostings(
  bucket: Bucket,
  network: ChainNetworkId,
  partition: IndexedPartition,
): Promise<ArchiveAccountPostings> {
  const postings = ArchiveAccountPostingsSchema.parse(
    await immutableJson(bucket, partition.manifest, MANIFEST_BYTES),
  );
  if (
    postings.network !== network ||
    postings.partition !== partition.partition ||
    postings.firstBlock !== partition.firstBlock ||
    postings.lastBlock !== partition.lastBlock ||
    partition.manifest.key !==
      `metagraph/indexed-history/v1/${network}/account_events/generations/${postings.generation}/accounts/postings-v${postings.version}/manifest.json`
  )
    throw new Error("Archive account postings differ from their index entry");
  return postings;
}

/** One token's entry in a partition's postings, or null. */
async function shardEntry(
  bucket: Bucket,
  postings: ArchiveAccountPostings,
  key: string,
): Promise<PostingEntry | null> {
  const shard = postingShard(key);
  const offset = postings.offsets[shard];
  const length = postings.offsets[shard + 1] - offset;
  if (length < 0 || length > SHARD_BYTES)
    throw new Error("Archive account posting shard exceeds budget");
  if (length === 0) return null;
  const id = `${postings.pack.key} ${postings.pack.etag} ${shard}`;
  let cached = shards.get(id);
  if (!cached) {
    const read = (async () => {
      const found = await bucket.get(postings.pack.key, {
        range: { offset, length },
      });
      if (!found || found.etag !== postings.pack.etag)
        throw new Error("Archive account postings pack differs from its name");
      const bytes = new Uint8Array(await found.arrayBuffer());
      if (bytes.byteLength !== length)
        throw new Error("Archive account postings pack truncated");
      return bytes;
    })();
    const entry = { read, bytes: 0 };
    shards.set(id, entry);
    cached = entry;
    read.then(
      (bytes) => {
        if (shards.get(id) !== entry) return;
        entry.bytes = bytes.byteLength;
        shardBytes += entry.bytes;
        while (shardBytes > SHARD_CACHE_BYTES && shards.size > 1)
          forgetShard(shards.keys().next().value!);
      },
      () => {
        if (shards.get(id) === entry) forgetShard(id);
      },
    );
  }
  return postingEntry(await cached.read, key);
}

/** The narrowest token a partition of postings `version` holds for every row
 * a selector admits, or null for every row. Version 2 names a side's events
 * of one kind and one kind's events in one subnet; the Bloom groups are
 * pruned by selectorKey, which every version holds. */
function rowKey(selector: AccountFeedSelector, version: number): string | null {
  if (version >= 2 && selector.kind != null) {
    if (selector.side === "hotkey")
      return postingKey("H", `${selector.account}:${selector.kind}`);
    if (selector.side === "coldkey")
      return postingKey("C", `${selector.account}:${selector.kind}`);
    if (selector.netuid != null)
      return postingKey("K", `${selector.kind}:${selector.netuid}`);
  }
  return selectorKey(selector);
}

/** The token a selector's rows all carry, or null for every row. */
function selectorKey(selector: AccountFeedSelector): string | null {
  if (selector.side === "hotkey") return postingKey("h", selector.account);
  if (selector.side === "coldkey") return postingKey("c", selector.account);
  if (selector.kind != null) return postingKey("k", selector.kind);
  if (selector.netuid != null) return postingKey("n", selector.netuid);
  return null;
}

const NUMERIC = new Set([
  "block_number",
  "event_index",
  "extrinsic_index",
  "netuid",
  "uid",
  "amount_tao",
  "alpha_amount",
  "observed_at",
]);
const rowSchema = AccountEventsRowSchema.required();

/** Whether a row is one the selector admits. */
function admits(selector: AccountFeedSelector, row: AccountEventsRow) {
  const block = row.block_number!,
    observed = row.observed_at!,
    event = row.event_index!;
  if (
    (selector.side !== "all" && row[selector.side] !== selector.account) ||
    (selector.kind != null && row.event_kind !== selector.kind) ||
    (selector.netuid != null && row.netuid !== selector.netuid) ||
    (selector.counterparty !== undefined &&
      (selector.side === "hotkey" ? row.coldkey : row.hotkey) !==
        selector.counterparty) ||
    block > (selector.blockEnd ?? 0xffffffff) ||
    observed > (selector.observedEnd ?? Number.MAX_SAFE_INTEGER)
  )
    return false;
  const cursor = selector.cursor;
  return (
    !cursor ||
    observed < cursor[0] ||
    (observed === cursor[0] &&
      (block < cursor[1] || (block === cursor[1] && event < cursor[2])))
  );
}

/** The row groups of a partition a selector's narrowest token names, every
 * group for a selector with none. */
async function partitionGroups(
  bucket: Bucket,
  postings: ArchiveAccountPostings,
  selector: AccountFeedSelector,
): Promise<number[]> {
  const key =
    selectorKey(selector) === null ? null : rowKey(selector, postings.version);
  if (key === null)
    return postings.parts.flatMap((part, ordinal) =>
      Array.from(
        { length: Math.ceil(part.rows / POSTING_GROUP_ROWS) },
        (_, group) => ordinal * POSTING_GROUPS_PER_PART + group,
      ),
    );
  return (await shardEntry(bucket, postings, key))?.groups ?? [];
}

/** One selector's rows, newest first, from the row groups `items` names in
 * order, each with its partition's postings: READ_AHEAD of them in flight
 * across partition boundaries, so a walk through many sparse partitions is
 * one pipeline rather than a round trip each. Returns early, with `ended`
 * set, at the first row below the selector's block or time window. */
async function* rowGroupRows(
  bucket: Bucket,
  source: ParquetRangeSource,
  budget: ParquetReadBudget,
  items: () => Promise<{
    postings: ArchiveAccountPostings;
    group: number;
  } | null>,
  selector: AccountFeedSelector,
  window: { ended: boolean },
): AsyncGenerator<IndexedAccountFeedEntry> {
  const read = async (postings: ArchiveAccountPostings, group: number) => {
    const part = postings.parts[Math.floor(group / POSTING_GROUPS_PER_PART)];
    const start = (group % POSTING_GROUPS_PER_PART) * POSTING_GROUP_ROWS;
    if (!part || start >= part.rows)
      throw new Error("Archive account posting names no row group");
    const end = Math.min(part.rows, start + POSTING_GROUP_ROWS);
    const id = `${part.key} ${part.etag} ${start}`;
    let cached = rowGroups.get(id);
    if (!cached) {
      const entry = {
        read: (async () => {
          const index = await immutableJson(
            bucket,
            part.index,
            PAGE_INDEX_BYTES,
          );
          return readIndexedParquet(
            source,
            index,
            start,
            end,
            [...ACCOUNT_EVENTS_COLUMNS],
            budget,
          );
        })(),
        bytes: (end - start) * ROW_BYTES_ESTIMATE,
      };
      rowGroups.set(id, entry);
      rowGroupBytes += entry.bytes;
      while (rowGroupBytes > ROW_CACHE_BYTES && rowGroups.size > 1)
        forgetRowGroup(rowGroups.keys().next().value!);
      entry.read.catch(() => {
        if (rowGroups.get(id) === entry) forgetRowGroup(id);
      });
      cached = entry;
    }
    const rows = await cached.read;
    return { postings, part, start, rows };
  };
  // Each read is marked handled when it starts, so one a page no longer
  // needs cannot surface as an unhandled rejection.
  const pending: ReturnType<typeof read>[] = [];
  let drained = false;
  const fill = async () => {
    while (!drained && pending.length < READ_AHEAD) {
      const item = await items();
      if (!item) {
        drained = true;
        return;
      }
      const reading = read(item.postings, item.group);
      reading.catch(() => {});
      pending.push(reading);
    }
  };
  await fill();
  while (pending.length) {
    const { postings, part, start, rows } = await pending.shift()!;
    await fill();
    for (let i = rows.length - 1; i >= 0; i--) {
      const raw: Record<string, unknown> = { ...rows[i] };
      for (const column of NUMERIC)
        if (typeof raw[column] === "bigint") raw[column] = Number(raw[column]);
      const row = rowSchema.parse(raw);
      if (
        row.block_number === null ||
        row.observed_at === null ||
        row.event_index === null
      )
        throw new Error("Archive account row lacks its feed order");
      if (
        row.block_number < (selector.blockStart ?? 0) ||
        row.observed_at < (selector.observedStart ?? 0)
      ) {
        window.ended = true;
        return;
      }
      if (!admits(selector, row)) continue;
      yield {
        token:
          "0".repeat(64) +
          feedOrder(row.observed_at, row.block_number, row.event_index) +
          postings.sourceIdentity +
          (part.rowStart + start + i).toString(16).padStart(8, "0"),
        row,
      };
    }
  }
}

/** Which of `partitions` may hold `key`: those a filter admits, and any no
 * filter covers, since an absent filter proves nothing. */
async function candidates(
  bucket: Bucket,
  index: ArchiveAccountIndex,
  partitions: readonly IndexedPartition[],
  key: string | null,
): Promise<IndexedPartition[]> {
  if (key === null) return [...partitions];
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
  index: ArchiveAccountIndex;
  /** The run's partitions the request's blocks reach, newest first. */
  run: IndexedPartition[];
  /** The newest block the archive answers; the chain core answers above. */
  top: number;
  /** The core's rows above `top`; none for a total, which reads its own. */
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
  partial = false,
  /** A total, cut at the archive's own top (see the head of this file). */
  totals = false,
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
  // The core answers from its floor up and must reach the run's top: the
  // archive keeps only the blocks below that floor, except for a total (see
  // the head of this file). A core whose head is below the run's top (its
  // follower stalled) answers only above the run, as before it took what it
  // holds.
  const window = await chainCoreAccountWindow(env, network);
  if (window === null || window.floor > run[0].lastBlock + 1) return undefined;
  const coreFloor =
    window.head >= run[0].lastBlock ? window.floor : run[0].lastBlock + 1;
  const top = totals
    ? run[0].lastBlock
    : Math.min(run[0].lastBlock, coreFloor - 1);
  const held = run.filter((p) => p.firstBlock <= top);
  const floor = network === "mainnet" ? 0 : TESTNET_RAW_CAPTURE_GENESIS_FLOOR;
  const requestedStart = Math.max(
    floor,
    Math.min(...selectors.map((s) => s.blockStart ?? floor)),
  );
  const whole =
    (held.length ? held[held.length - 1].firstBlock : coreFloor) <=
    requestedStart;
  if (aggregate && !whole && !partial) return undefined;
  const tail = totals
    ? []
    : await loadChainCoreAccountTail(
        env,
        selectors,
        network,
        top,
        aggregate,
        pageSize,
      );
  if (!tail) return undefined;
  const requestedEnd = Math.max(
    ...selectors.map((s) => s.blockEnd ?? Number.MAX_SAFE_INTEGER),
  );
  const inRange = held.filter(
    (p) => p.lastBlock >= requestedStart && p.firstBlock <= requestedEnd,
  );
  const keys = selectors.map(selectorKey);
  const partitions = [];
  for (const key of keys)
    partitions.push(await candidates(bucket, index, inRange, key));
  return { index, run: inRange, top, tail, partitions, whole };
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
  let exhausted = 0;
  const streams: AsyncGenerator<IndexedAccountFeedEntry>[] = selectors.map(
    (requested, i) =>
      (async function* () {
        // The archive's rows stop below the core's floor, where the core's
        // own rows begin: a partition the floor falls inside holds both.
        const selector = {
          ...requested,
          blockEnd: Math.min(requested.blockEnd ?? plan.top, plan.top),
        };
        // Rows run newest first across the partitions, so the first one
        // below the selector's window ends it: the partitions under it are
        // never opened. The next PARTITIONS_AHEAD candidates' postings and
        // row-group lists are read while one is consumed.
        const window = { ended: false };
        const queue = plan.partitions[i];
        const prepare = (partition: IndexedPartition) => {
          const prepared = (async () => {
            const postings = await partitionPostings(
              bucket,
              network,
              partition,
            );
            const groups = await partitionGroups(bucket, postings, selector);
            return { postings, groups };
          })();
          prepared.catch(() => {});
          return prepared;
        };
        const pending: ReturnType<typeof prepare>[] = [];
        let next = 0;
        const fill = () => {
          while (pending.length < PARTITIONS_AHEAD && next < queue.length)
            pending.push(prepare(queue[next++]));
        };
        fill();
        // The row groups of every candidate, newest first, one partition
        // after another.
        let current: Awaited<ReturnType<typeof prepare>> | null = null;
        let at = -1;
        const items = async () => {
          while (!current || at < 0) {
            const prepared = pending.shift();
            if (!prepared) return null;
            current = await prepared;
            fill();
            at = current.groups.length - 1;
          }
          return { postings: current.postings, group: current.groups[at--] };
        };
        yield* rowGroupRows(bucket, source, budget, items, selector, window);
        if (!window.ended) exhausted += 1;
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

/**
 * An account's groups (the account summary) from the postings' per-kind
 * totals through the archive's top and the core's grouped totals above it,
 * reading no rows of the archive; from the core alone once it holds every
 * block from genesis. Undefined unless the selectors are one account's hotkey
 * and/or coldkey sides with no bounds; and, unless `partial`, unless the two
 * reach genesis. `whole` says whether they are the account's lifetime.
 */
export async function loadArchiveAccountGroups(
  env: unknown,
  selectors: readonly AccountFeedSelector[],
  network: ChainNetworkId,
  partial = false,
): Promise<{ groups: AccountFeedGroup[]; whole: boolean } | undefined> {
  const bucket = (env as { METAGRAPH_ARCHIVE?: Bucket } | null | undefined)
    ?.METAGRAPH_ARCHIVE;
  const account = selectors[0]?.account;
  const sides = new Set(selectors.map((s) => s.side));
  if (
    selectors.length < 1 ||
    selectors.length > 2 ||
    sides.size !== selectors.length ||
    selectors.some(
      (s) =>
        s.side === "all" ||
        s.account !== account ||
        s.kind != null ||
        s.netuid != null ||
        s.counterparty !== undefined ||
        s.blockStart !== undefined ||
        s.blockEnd !== undefined ||
        s.observedStart !== undefined ||
        s.observedEnd !== undefined ||
        s.cursor != null,
    )
  )
    return undefined;
  try {
    // Once the core reaches genesis it holds the lifetime whole.
    const genesis =
      network === "mainnet" ? 0 : TESTNET_RAW_CAPTURE_GENESIS_FLOOR;
    const window = await chainCoreAccountWindow(env, network);
    if (window !== null && window.floor <= genesis) {
      const totals = await loadChainCoreAccountTotals(
        env,
        selectors,
        network,
        window.floor - 1,
      );
      if (totals) return { groups: totals, whole: true };
    }
    if (!bucket) return undefined;
    const plan = await planArchiveRead(
      env,
      bucket,
      selectors,
      network,
      true,
      undefined,
      partial,
      true,
    );
    if (!plan || (!plan.whole && !partial)) return undefined;
    const above = await loadChainCoreAccountTotals(
      env,
      selectors,
      network,
      plan.top,
    );
    if (!above) return undefined;
    const side = sides.size === 2 ? "a" : sides.has("hotkey") ? "h" : "c";
    const key = postingKey(side, account);
    const groups = new Map<string, AccountFeedGroup>();
    const fold = (
      kind: string | null,
      netuid: number | null,
      count: number,
      blocks: [number, number],
      observed: [number, number],
      tao: number | null,
      alpha: number | null,
    ) => {
      const id = JSON.stringify([kind, netuid]);
      let group = groups.get(id);
      if (!group) {
        if (groups.size >= 4096)
          throw new Error("Account feed aggregate group budget exceeded");
        group = {
          event_kind: kind,
          netuid,
          event_count: 0,
          total_tao: null,
          total_alpha: null,
          first_block: blocks[0],
          last_block: blocks[1],
          first_observed: observed[0],
          last_observed: observed[1],
        };
        groups.set(id, group);
      }
      group.event_count += count;
      if (tao !== null) group.total_tao = (group.total_tao ?? 0) + tao;
      if (alpha !== null) group.total_alpha = (group.total_alpha ?? 0) + alpha;
      group.first_block = Math.min(group.first_block, blocks[0]);
      group.last_block = Math.max(group.last_block, blocks[1]);
      group.first_observed = Math.min(group.first_observed, observed[0]);
      group.last_observed = Math.max(group.last_observed, observed[1]);
    };
    const found = await candidates(bucket, plan.index, plan.run, key);
    const entries: (PostingEntry | null)[] = [];
    for (let at = 0; at < found.length; at += TOTALS_AT_ONCE)
      entries.push(
        ...(await Promise.all(
          found
            .slice(at, at + TOTALS_AT_ONCE)
            .map(async (partition) =>
              shardEntry(
                bucket,
                await partitionPostings(bucket, network, partition),
                key,
              ),
            ),
        )),
      );
    for (const entry of entries) {
      for (const [
        kind,
        netuid,
        count,
        fb,
        lb,
        fo,
        lo,
        tao,
        alpha,
      ] of entry?.totals ?? [])
        fold(kind, netuid, count, [fb, lb], [fo, lo], tao, alpha);
    }
    for (const group of above)
      fold(
        group.event_kind,
        group.netuid,
        group.event_count,
        [group.first_block, group.last_block],
        [group.first_observed, group.last_observed],
        group.total_tao,
        group.total_alpha,
      );
    return { groups: [...groups.values()], whole: plan.whole };
  } catch (error) {
    return declined(error);
  }
}
