// The archive tier's producer-facing side (ADR 0030): it receives one
// partition's decoded blocks in ascending order, cuts them into parts at
// block-boundary checkpoints, seals the partition's four generations, and
// queues each table's selection update behind the uploads it depends on.
//
// Every object leaves through the spool directory as an ordered SET: its
// objects' files, a set.json naming each object's key, size and MD5, and a
// READY marker written last. The deployment's uploader publishes a set's
// objects in order and writes DONE beside READY once each is verified, so
// this process never holds an object-store credential. Reads of what is
// already published (to merge generations) go through the history origin.
import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip as gunzipCallback, gzip as gzipCallback } from "node:zlib";
import { parquetMetadata, parquetReadObjects } from "hyparquet/src/index.js";
import {
  AccountFeedShardWriter,
  accountFeedLines,
  accountFeedManifest,
  joinAccountFeedRoots,
} from "./archive-account-feed.ts";
import type { HistoryFeedNode } from "../schemas-src/artifacts/history-account-feed.ts";
import {
  accountIndexObject,
  bloomFilter,
  bloomGroupObjects,
  bloomGroupOf,
  type BloomGroupState,
  type PartitionFilters,
} from "./archive-account-index.ts";
import {
  ArchiveAccountIndexSchema,
  ArchiveBloomGroupStateSchema,
  type ArchiveAccountIndex,
} from "../schemas-src/artifacts/archive-account-index.ts";
import { type ChainNetworkId } from "./chain-network.ts";
import {
  ARCHIVE_PARTITION_BLOCKS,
  ARCHIVE_TABLES,
  ArchiveOrderError,
  ArchivePartitionBuilder,
  archiveEtag,
  archiveGenerationsPrefix,
  archiveSelectionFit,
  archiveSourceIdentity,
  archiveSelectionObject,
  archiveSelectionPlan,
  buildArchiveGeneration,
  concatBytes,
  newArchivePartition,
  packedHashShards,
  partitionGenerationInputs,
  sortHashRecords,
  type ArchiveBlockRows,
  type ArchiveDescriptor,
  type ArchiveObject,
  type ArchivePartitionState,
  type ArchiveSegment,
  type ArchiveSelection,
  type ArchiveTable,
} from "./archive-history-sealer.ts";
import { validateHistoryBlockIndex } from "./history-block-index.ts";
import {
  validateHistoryBlockGeneration,
  validateHistoryGeneration,
} from "./history-generation.ts";
import { HistoryFileSchema } from "../schemas-src/artifacts/history-generation.ts";
import {
  ArchiveFeedCutSchema,
  ArchiveFeedSealSchema,
  ArchivePendingSchema,
  ArchiveSavedPartitionSchema,
  ArchiveSealedSchema,
  ArchiveSelectionStateSchema,
} from "../schemas-src/artifacts/archive-spool.ts";

const HASHED: ReadonlySet<ArchiveTable> = new Set(["blocks", "extrinsics"]);
const encoder = new TextEncoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));

/** What reads already-published history: the origin bucket. */
export interface ArchiveOriginReader {
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<unknown>;
}

export interface ArchiveSpoolConfig {
  dir: string;
  network: ChainNetworkId;
  /** The last block the archive holds: the block below the hot window. */
  throughBlock: number;
  partitionBlocks?: number;
  /** Bytes of staged sets the uploader has not yet published before the
   * spool stops accepting blocks (default 8 GiB). */
  maxPendingBytes?: number;
  /** Build each sealed partition's account feed (default off). */
  accountFeeds?: boolean;
  origin: ArchiveOriginReader;
}

/** Origin reads a merge keeps in flight. Each is a ranged GET to the archive
 * origin, latency-bound rather than bandwidth-bound, so a merge that read its
 * 4,096 hash prefixes one after another spent minutes waiting per table. */
const MERGE_READS = 32;

/** `task` over `items` with at most `width` in flight, results in order. */
async function windowed<T, R>(
  items: readonly T[],
  width: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (let at = 0; at < items.length; at += width)
    results.push(...(await Promise.all(items.slice(at, at + width).map(task))));
  return results;
}

/** The spool's own disk bound: staged sets wait for the uploader, and a stalled
 * uploader must stop the producer rather than fill the host. */
export const ARCHIVE_MAX_PENDING_BYTES = 8 * 1024 ** 3;
const PENDING_TALLY_MS = 5_000;
const gzip = promisify(gzipCallback);
const gunzip = promisify(gunzipCallback);
const decoder = new TextDecoder();
const HEX = "0123456789abcdef";
/** Rows a backfill decodes between yields to the event loop. */
const BACKFILL_ROWS = 8192;

/** What a sealed partition's account feed is built from: its account_events
 * segment and its one source file. */
type FeedSeal = ReturnType<typeof ArchiveFeedSealSchema.parse>;

/** A sealed partition's feed seal: its account_events generation and the
 * one source file every feed line names. */
function feedSealOf(
  state: ArchivePartitionState,
  sealed: ArchiveSegment,
): FeedSeal {
  return {
    partition: state.partition,
    segment: {
      network: sealed.network,
      table: "account_events",
      generation: sealed.generation,
      firstBlock: sealed.firstBlock,
      lastBlock: sealed.lastBlock,
      blockManifest: sealed.blockManifest,
      ...(sealed.hashManifest ? { hashManifest: sealed.hashManifest } : {}),
    },
    sourceSnapshot: String(state.lastBlock),
    rows: state.tables.account_events.rows,
    sourceIdentity: archiveSourceIdentity(state, "account_events"),
  };
}

const objectBytes = (object: ArchiveObject | StagedFile) =>
  typeof object.bytes === "number" ? object.bytes : object.bytes.byteLength;

const present = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

export class ArchiveSpoolFullError extends Error {
  readonly pendingBytes: number;
  readonly limit: number;

  constructor(pendingBytes: number, limit: number) {
    super(
      `the archive spool holds ${pendingBytes} unpublished bytes, past its ${limit}`,
    );
    this.pendingBytes = pendingBytes;
    this.limit = limit;
  }
}

interface SavedPartition {
  state: ArchivePartitionState;
  hashBytes: Partial<Record<ArchiveTable, number>>;
}

interface SelectWork {
  table: ArchiveTable;
  segment: ArchiveSegment & { rows: number };
  /** Every set up to this sequence must be uploaded first. */
  after: number;
}
type Pending = ReturnType<typeof ArchivePendingSchema.parse>;
const sameWork = (a: SelectWork, b: SelectWork) =>
  a.table === b.table &&
  a.segment.generation === b.segment.generation &&
  a.segment.firstBlock === b.segment.firstBlock;
/** How long a selection that nothing can join waits before the next repair. */
const REPAIR_MS = 60_000;
type Listed = { key?: unknown; bytes?: unknown; md5?: unknown };
export interface ArchiveHead {
  network: ChainNetworkId;
  partition: number | null;
  next: number | null;
  firstBlock: number | null;
  lastBlock: number | null;
  done: boolean;
  pendingSelections: number;
}

/** One network's archive spool. head() and accept() are serialized by the
 * caller; advance() runs beside them, so what both write (pending.json and
 * the outbox's sequence) goes through exclusive(). */
export class ArchiveSpool {
  private readonly config: Required<Omit<ArchiveSpoolConfig, "origin">> & {
    origin: ArchiveOriginReader;
  };
  private builder: ArchivePartitionBuilder | null | undefined;
  private working = false;
  private tally: { at: number; bytes: number } | undefined;
  private lock: Promise<unknown> = Promise.resolve();
  private repairAt = 0;
  private feedRun: Promise<void> | null = null;
  /** Partitions this feed run could not respill: retried by the next run. */
  private readonly backfillHeld = new Set<number>();
  private feedCheckAt = 0;

  constructor(config: ArchiveSpoolConfig) {
    const partitionBlocks = config.partitionBlocks ?? ARCHIVE_PARTITION_BLOCKS;
    if ((config.throughBlock + 1) % partitionBlocks !== 0)
      throw new RangeError("The archive must end at a partition boundary");
    this.config = {
      ...config,
      partitionBlocks,
      maxPendingBytes: config.maxPendingBytes ?? ARCHIVE_MAX_PENDING_BYTES,
      accountFeeds: config.accountFeeds ?? false,
    };
  }

  private get stateDir() {
    return join(this.config.dir, "state", this.config.network);
  }
  private get outbox() {
    return join(this.config.dir, "outbox");
  }
  private path(name: string) {
    return join(this.stateDir, name);
  }

  /** `task` alone among the spool's shared writers. A seal that read
   * pending.json while advance() held an older copy through a merge was lost
   * when advance() wrote that copy back, and the next partition's segment
   * could then never join its selection. */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.lock.then(task, task);
    this.lock = run.catch(() => {});
    return run;
  }

  /** Read, change and write pending.json in one exclusive step. */
  private updatePending(change: (pending: Pending) => void): Promise<Pending> {
    return this.exclusive(async () => {
      const pending: Pending = (await this.readJson(
        "pending.json",
        ArchivePendingSchema,
      )) ?? { version: 1, work: [] };
      change(pending);
      await this.writeJson("pending.json", pending);
      return pending;
    });
  }

  private async readJson<T>(
    name: string,
    schema: { parse(value: unknown): T },
  ): Promise<T | null> {
    try {
      return schema.parse(
        JSON.parse(await readFile(this.path(name), "utf8")) as unknown,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async writeJson(name: string, value: unknown): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    const temporary = this.path(`.${name}.tmp`);
    await writeFile(temporary, JSON.stringify(value));
    await rename(temporary, this.path(name));
  }

  /** The highest sealed partition of a spool whose sealed.json predates its
   * `highest`: every seal leaves its `sealed-<partition>.json` behind. */
  private async sealedHighest(): Promise<number> {
    let names: string[] = [];
    try {
      names = await readdir(this.stateDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let highest = -1;
    for (const name of names) {
      const match = /^sealed-(\d+)\.json$/.exec(name);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    return highest;
  }

  /** The partition being filled, newest first; null once genesis is sealed. */
  private async active(): Promise<ArchivePartitionBuilder | null> {
    if (this.builder !== undefined) return this.builder;
    const saved = await this.readJson(
      "partition.json",
      ArchiveSavedPartitionSchema,
    );
    if (saved) {
      // Hash records appended after the last checkpoint belong to blocks the
      // producer resends: cut them off.
      for (const table of HASHED)
        await truncate(
          this.path(`hash-${table}.bin`),
          saved.hashBytes[table] ?? 0,
        );
      this.builder = new ArchivePartitionBuilder(saved.state);
      return this.builder;
    }
    const sealed = await this.readJson("sealed.json", ArchiveSealedSchema);
    const top =
      (this.config.throughBlock + 1) / this.config.partitionBlocks - 1;
    // The archive grows both ways from what it holds: up to a raised top
    // first, one contiguous partition at a time (the selection takes a segment
    // only where it joins), then on down to genesis.
    const highest = sealed
      ? (sealed.highest ?? (await this.sealedHighest()))
      : -1;
    const partition = !sealed
      ? top
      : highest < top
        ? highest + 1
        : sealed.lowest - 1;
    if (partition < 0) {
      this.builder = null;
      return null;
    }
    const state = newArchivePartition(
      this.config.network,
      partition,
      this.config.partitionBlocks,
    );
    await this.resetHashes();
    await this.writeJson("partition.json", {
      state,
      hashBytes: { blocks: 0, extrinsics: 0 },
    } satisfies SavedPartition);
    this.builder = new ArchivePartitionBuilder(state);
    return this.builder;
  }

  private async resetHashes() {
    await mkdir(this.stateDir, { recursive: true });
    for (const table of HASHED)
      await writeFile(this.path(`hash-${table}.bin`), "");
  }

  async head(): Promise<ArchiveHead> {
    const builder = await this.active();
    const pending =
      (await this.readJson("pending.json", ArchivePendingSchema))?.work ?? [];
    return {
      network: this.config.network,
      partition: builder?.state.partition ?? null,
      next: builder?.next ?? null,
      firstBlock: builder?.state.firstBlock ?? null,
      lastBlock: builder?.state.lastBlock ?? null,
      done: builder === null,
      pendingSelections: pending.length,
    };
  }

  /** Accept the producer's next contiguous blocks of `partition`. */
  async accept(
    partition: number,
    blocks: ArchiveBlockRows[],
  ): Promise<ArchiveHead> {
    const builder = await this.active();
    if (!builder || builder.state.partition !== partition)
      throw new ArchiveOrderError(builder?.next ?? -1);
    const pending = await this.pendingBytes();
    if (pending > this.config.maxPendingBytes)
      throw new ArchiveSpoolFullError(pending, this.config.maxPendingBytes);
    builder.accept(blocks);
    if (builder.checkpointDue) await this.checkpoint(builder);
    if (builder.complete) await this.seal(builder);
    return this.head();
  }

  private async checkpoint(builder: ArchivePartitionBuilder) {
    // A failed staging leaves partition.json at the previous checkpoint and
    // drops the buffered blocks: the producer resends from `next`.
    try {
      const { objects, hashes, accountRows } = await builder.checkpoint();
      if (objects.length)
        await this.stage(`parts-${builder.state.partition}`, objects);
      if (this.config.accountFeeds && accountRows)
        await this.spillFeed(builder.state, accountRows);
      const hashBytes: Partial<Record<ArchiveTable, number>> = {};
      for (const table of HASHED) {
        const records = hashes[table];
        if (records && records.byteLength)
          await appendFile(this.path(`hash-${table}.bin`), records);
        hashBytes[table] = (await stat(this.path(`hash-${table}.bin`))).size;
      }
      await this.writeJson("partition.json", {
        state: builder.state,
        hashBytes,
      } satisfies SavedPartition);
    } catch (error) {
      this.builder = undefined;
      throw error;
    }
  }

  private async seal(builder: ArchivePartitionBuilder) {
    const state = builder.state;
    const objects: ArchiveObject[] = [];
    const work: SelectWork[] = [];
    for (const table of ARCHIVE_TABLES) {
      const hashes = HASHED.has(table)
        ? new Uint8Array(await readFile(this.path(`hash-${table}.bin`)))
        : undefined;
      const generation = buildArchiveGeneration(
        partitionGenerationInputs(state, table, hashes),
      );
      objects.push(...generation.objects);
      work.push({
        table,
        segment: { ...generation.segment, rows: state.tables[table].rows },
        after: 0,
      });
    }
    const sequence = await this.stage(`seal-${state.partition}`, objects);
    const feed = this.path(`feed-${state.partition}`);
    // A partition with account rows and no spill was joined part way through:
    // the backfill rebuilds its feed from its parts, so it gets no seal here.
    if (
      this.config.accountFeeds &&
      (!state.tables.account_events.rows || (await present(feed)))
    ) {
      const sealed = work.find((w) => w.table === "account_events")!.segment;
      await mkdir(feed, { recursive: true });
      await writeFile(
        join(feed, "seal.json"),
        JSON.stringify(feedSealOf(state, sealed)),
      );
    }
    await this.updatePending((pending) => {
      pending.work.push(...work.map((w) => ({ ...w, after: sequence })));
    });
    const previous = await this.readJson("sealed.json", ArchiveSealedSchema);
    await this.writeJson("sealed.json", {
      lowest: Math.min(previous?.lowest ?? state.partition, state.partition),
      highest: Math.max(
        previous?.highest ??
          (previous ? await this.sealedHighest() : state.partition),
        state.partition,
      ),
    });
    await rename(
      this.path("partition.json"),
      this.path(`sealed-${state.partition}.json`),
    );
    this.builder = undefined;
    if (this.config.accountFeeds) this.startFeeds();
  }

  // ---- the account index ---------------------------------------------------

  /** Append a checkpoint's account feed lines, bucketed by their first two
   * token digits, to the partition's spill. A checkpoint that fails after
   * this is resent with the same rows at the same ordinals, so its lines
   * repeat exactly and the build drops the repeats. */
  private async spillFeed(
    state: ArchivePartitionState,
    cut: { rowStart: number; rows: Record<string, unknown>[] },
  ) {
    const dir = this.path(`feed-${state.partition}`);
    // A spill holds a partition from its first row: one the builder joined
    // part way through is left to the backfill once it seals.
    if (cut.rowStart > 0 && !(await present(dir))) return;
    const identity = archiveSourceIdentity(state, "account_events");
    const buckets = new Map<string, string[]>();
    cut.rows.forEach((row, i) => {
      for (const line of accountFeedLines(row, identity, cut.rowStart + i)) {
        const bucket = line.slice(0, 2);
        const lines = buckets.get(bucket);
        if (lines) lines.push(line);
        else buckets.set(bucket, [line]);
      }
    });
    await mkdir(dir, { recursive: true });
    for (const [bucket, lines] of buckets)
      await appendFile(
        join(dir, `${bucket}.gz`),
        await gzip(lines.join("\n") + "\n", { level: 1 }),
      );
    // The rows this cut holds, after its lines: a build checks that the cuts
    // cover the partition's rows before it stages anything.
    await appendFile(
      join(dir, "cuts.jsonl"),
      JSON.stringify([cut.rowStart, cut.rows.length]) + "\n",
    );
  }

  /** Whether a spill's recorded cuts hold every one of `rows` rows. */
  private async spillCovers(dir: string, rows: number): Promise<boolean> {
    if (rows === 0) return true;
    const text = await readFile(join(dir, "cuts.jsonl"), "utf8").catch(
      () => "",
    );
    const cuts = text
      .split("\n")
      .filter(Boolean)
      .map((line) => ArchiveFeedCutSchema.parse(JSON.parse(line)))
      .sort((a, b) => a[0] - b[0]);
    let next = 0;
    for (const [start, count] of cuts) {
      if (start > next) return false;
      next = Math.max(next, start + count);
    }
    return next === rows;
  }

  private startFeeds() {
    void this.buildFeeds().catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(
        JSON.stringify({
          event: "archive-account-feed",
          ok: false,
          reason: reason.slice(0, 300),
        }),
      );
    });
  }

  private async feedSeal(name: string): Promise<FeedSeal | null> {
    try {
      const text = await readFile(
        join(this.stateDir, name, "seal.json"),
        "utf8",
      );
      return ArchiveFeedSealSchema.parse(JSON.parse(text));
    } catch {
      return null;
    }
  }

  /** A Bloom group's filters as this spool last published them. */
  private async bloomGroup(group: number): Promise<BloomGroupState> {
    const saved = await this.readJson(
      `accounts-group-${group}.json`,
      ArchiveBloomGroupStateSchema,
    );
    return saved ?? {};
  }

  /** The account index as this spool last published it. */
  private async accountIndex(): Promise<ArchiveAccountIndex> {
    const saved = await this.readJson(
      "accounts-index.json",
      ArchiveAccountIndexSchema,
    );
    return (
      saved ?? {
        version: 1,
        network: this.config.network,
        partitions: [],
        groups: [],
      }
    );
  }

  /** One spill bucket's lines, none when the partition had none there. */
  private async spillBucket(dir: string, bucket: string): Promise<string[]> {
    let raw: Buffer;
    try {
      raw = await readFile(join(dir, `${bucket}.gz`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const lines = decoder.decode(await gunzip(raw)).split("\n");
    lines.pop();
    return lines;
  }

  /** Build the account feed of every sealed partition whose spill is whole,
   * one at a time, and stage it: each shard's packs and nodes as a set, then
   * its directory, plan and manifest as the last, so the manifest is
   * published after everything it reaches. A call while a build runs joins
   * that build. */
  buildFeeds(): Promise<void> {
    this.feedRun ??= this.runFeeds().finally(() => {
      this.feedRun = null;
    });
    return this.feedRun;
  }

  private async runFeeds(): Promise<void> {
    this.backfillHeld.clear();
    for (;;) {
      // A build stages its feed like any set: past the spool's disk bound it
      // waits for the uploader, and advance() starts it again.
      if ((await this.pendingBytes()) > this.config.maxPendingBytes) return;
      let names: string[] = [];
      try {
        names = await readdir(this.stateDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      let next: FeedSeal | null = null;
      for (const name of names.filter((n) => /^feed-\d+$/.test(n)).sort()) {
        next = await this.feedSeal(name);
        if (next) break;
      }
      if (next) await this.buildFeed(next);
      else if (!(await this.backfillFeed(names))) return;
    }
  }

  /** Respill one sealed partition that has no feed, newest first: one sealed
   * before the builder ran, or whose spill missed rows. Its published
   * account_events parts are read in file order, so its lines are the ones a
   * whole live spill holds; its seal goes last, so an interrupted backfill
   * starts over. False when every sealed partition has a feed. */
  private async backfillFeed(names: readonly string[]): Promise<boolean> {
    const fed = new Set(
      (await this.accountIndex()).partitions.map((p) => p.partition),
    );
    for (const partition of this.backfillHeld) fed.add(partition);
    const unfed = names
      .map((name) => /^sealed-(\d+)\.json$/.exec(name))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]))
      .filter((partition) => !fed.has(partition))
      .sort((a, b) => b - a);
    for (const partition of unfed) {
      try {
        if (await this.respill(partition)) return true;
      } catch (error) {
        // One partition that cannot be respilled (its parts not yet
        // published, say) holds none older: it waits for the next run.
        this.backfillHeld.add(partition);
        await rm(this.path(`feed-${partition}`), {
          recursive: true,
          force: true,
        });
        const reason = error instanceof Error ? error.message : String(error);
        console.error(
          JSON.stringify({
            event: "archive-account-feed-backfill",
            ok: false,
            partition,
            reason: reason.slice(0, 300),
          }),
        );
      }
    }
    return false;
  }

  /** Respill one sealed partition from its parts; false when it has no
   * saved state. */
  private async respill(partition: number): Promise<boolean> {
    const saved = await this.readJson(
      `sealed-${partition}.json`,
      ArchiveSavedPartitionSchema,
    );
    if (!saved) return false;
    const { state } = saved;
    const started = Date.now();
    const dir = this.path(`feed-${partition}`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    for (const part of state.tables.account_events.parts) {
      const bytes = await this.originRange(part, 0, part.bytes);
      const file = {
        byteLength: bytes.byteLength,
        slice: (start: number, end?: number) =>
          bytes.slice(start, end).buffer as ArrayBuffer,
      };
      const metadata = parquetMetadata(file.slice(0));
      if (Number(metadata.num_rows) !== part.rows)
        throw new Error("Archive part rows differ from its record");
      // A slice at a time, so the decode never holds the event loop long.
      for (let start = 0; start < part.rows; start += BACKFILL_ROWS) {
        const end = Math.min(part.rows, start + BACKFILL_ROWS);
        const rows = (await parquetReadObjects({
          file,
          metadata,
          rowStart: start,
          rowEnd: end,
        })) as Record<string, unknown>[];
        if (rows.length !== end - start)
          throw new Error("Archive part rows differ from its record");
        await this.spillFeed(state, {
          rowStart: part.rowStart + start,
          rows,
        });
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    const { segment } = buildArchiveGeneration(
      partitionGenerationInputs(state, "account_events"),
    );
    // The published generation is the one these parts make.
    await this.originJson(segment.blockManifest);
    await writeFile(
      join(dir, "seal.json"),
      JSON.stringify(feedSealOf(state, segment)),
    );
    console.log(
      JSON.stringify({
        event: "archive-account-feed-backfill",
        partition,
        rows: state.tables.account_events.rows,
        ms: Date.now() - started,
      }),
    );
    return true;
  }

  private async buildFeed(seal: FeedSeal) {
    const started = Date.now();
    const dir = this.path(`feed-${seal.partition}`);
    const generations = archiveGenerationsPrefix(
      this.config.network,
      "account_events",
    );
    const base = `${generations}${seal.segment.generation}/accounts/v1/`;
    if (!(await this.spillCovers(dir, seal.rows))) {
      // Discarded before anything is staged: the backfill rebuilds it.
      await rm(dir, { recursive: true, force: true });
      console.error(
        JSON.stringify({
          event: "archive-account-feed",
          ok: false,
          partition: seal.partition,
          reason: "the spill's cuts miss rows; rebuilding from its parts",
        }),
      );
      return;
    }
    const roots: HistoryFeedNode[] = [];
    const filters: PartitionFilters = {};
    // Every row has at least its all-accounts line, so a spill that misses
    // an ordinal missed a row, which the entry census cannot see.
    const seen = new Uint8Array(Math.ceil(seal.rows / 8));
    let whole = true;
    let entries = 0;
    let staged = 0;
    for (const high of HEX) {
      const writer = new AccountFeedShardWriter(base + high);
      for (const low of HEX) {
        const lines = await this.spillBucket(dir, high + low);
        // Fixed-width hex tokens: a line sort is a token sort, and a repeat
        // of the same row lands beside its first copy.
        lines.sort();
        let previous: string | undefined;
        const keys: string[] = [];
        for (const line of lines) {
          if (line === previous) continue;
          if (previous?.slice(0, 166) === line.slice(0, 166))
            throw new Error("Two account feed rows share one token");
          await writer.add(line);
          previous = line;
          const ordinal = Number.parseInt(line.slice(158, 166), 16);
          if (ordinal < seal.rows) seen[ordinal >>> 3] |= 1 << (ordinal & 7);
          else whole = false;
          const key = line.slice(0, 64);
          if (keys[keys.length - 1] !== key) keys.push(key);
        }
        filters[high + low] = bloomFilter(keys);
        await new Promise((resolve) => setImmediate(resolve));
      }
      const root = await writer.finish();
      if (root) roots.push(root);
      entries += writer.rows;
      staged += writer.objects.reduce((sum, o) => sum + objectBytes(o), 0);
      if (writer.objects.length)
        await this.stage(`feed-${seal.partition}-${high}`, writer.objects);
    }
    for (let row = 0; whole && row < seal.rows; row++)
      whole = (seen[row >>> 3] & (1 << (row & 7))) !== 0;
    if (!whole) {
      // The cuts said whole and the lines did not. Nothing names what was
      // staged, so the manifest stays unpublished and the backfill rebuilds.
      await rm(dir, { recursive: true, force: true });
      console.error(
        JSON.stringify({
          event: "archive-account-feed",
          ok: false,
          partition: seal.partition,
          reason: "the spill misses rows; rebuilding from its parts",
        }),
      );
      return;
    }
    if (entries < seal.rows || entries > seal.rows * 13)
      throw new Error("Account feed census is outside its rows");
    const joined = joinAccountFeedRoots(base, roots);
    const feed = accountFeedManifest(
      base,
      seal.segment,
      seal.sourceSnapshot,
      seal.rows,
      [{ sourceIdentity: seal.sourceIdentity, rows: seal.rows }],
      joined.root,
    );
    // The partition joins its Bloom group and the index, published after
    // its feed so the index never names an unpublished manifest.
    const group = bloomGroupOf(seal.partition);
    const state = await this.bloomGroup(group);
    state[String(seal.partition)] = filters;
    const blooms = bloomGroupObjects(this.config.network, group, state);
    const index = await this.accountIndex();
    const manifest = feed[feed.length - 1];
    index.partitions = [
      ...index.partitions.filter((p) => p.partition !== seal.partition),
      {
        partition: seal.partition,
        firstBlock: seal.segment.firstBlock,
        lastBlock: seal.segment.lastBlock,
        manifest: {
          key: manifest.key,
          etag: archiveEtag(manifest.bytes),
          bytes: manifest.bytes.byteLength,
        },
      },
    ];
    index.groups = [
      ...index.groups.filter((g) => g.group !== group),
      { group, manifest: blooms.manifest },
    ];
    const last = [
      ...joined.objects,
      ...feed,
      ...blooms.objects,
      accountIndexObject(index),
    ];
    staged += last.reduce((sum, o) => sum + objectBytes(o), 0);
    await this.stage(`feed-${seal.partition}`, last);
    await this.writeJson(`accounts-group-${group}.json`, state);
    await this.writeJson("accounts-index.json", index);
    await rm(dir, { recursive: true, force: true });
    console.log(
      JSON.stringify({
        event: "archive-account-feed",
        ok: true,
        partition: seal.partition,
        rows: seal.rows,
        entries,
        bytes: staged,
        ms: Date.now() - started,
      }),
    );
  }

  /** Publish queued selections whose inputs are uploaded: the first queued
   * segment that joins its table's selection, one at a time; a merge it needs
   * is staged with its selection after it. A segment the selection already
   * holds leaves the queue; when none joins, the sealed partition the gap
   * lacks is queued again from its own files. */
  async advance(): Promise<void> {
    // A seal starts its own build; this picks up one a restart interrupted.
    if (this.config.accountFeeds && Date.now() - this.feedCheckAt > 60_000) {
      this.feedCheckAt = Date.now();
      this.startFeeds();
    }
    if (this.working) return;
    this.working = true;
    try {
      for (;;) {
        const pending = await this.readJson(
          "pending.json",
          ArchivePendingSchema,
        );
        if (!pending?.work.length) return;
        const selections = new Map<ArchiveTable, ArchiveSelection | null>();
        const selectionOf = async (table: ArchiveTable) => {
          if (!selections.has(table)) {
            const read = await this.readJson(
              `selection-${table}.json`,
              ArchiveSelectionStateSchema,
            );
            selections.set(table, read);
          }
          return selections.get(table) ?? null;
        };
        const held: SelectWork[] = [];
        let next: SelectWork | undefined;
        for (const work of pending.work) {
          const fit = archiveSelectionFit(
            await selectionOf(work.table),
            work.segment,
          );
          if (fit === "covered") held.push(work);
          else if (fit === "joins") {
            next = work;
            break;
          }
        }
        if (held.length) {
          await this.updatePending((p) => {
            p.work = p.work.filter((w) => !held.some((h) => sameWork(h, w)));
          });
          console.log(
            JSON.stringify({
              event: "archive-selection-held",
              work: held.map((w) => [
                w.table,
                w.segment.firstBlock,
                w.segment.lastBlock,
              ]),
            }),
          );
          continue;
        }
        if (!next) {
          if (await this.repair(pending, selectionOf)) continue;
          return;
        }
        if (
          !(await this.uploadedThrough(
            Math.max(next.after, pending.lastSelect?.[next.table] ?? 0),
          ))
        )
          return;
        const current = await selectionOf(next.table);
        const started = Date.now();
        const plan = archiveSelectionPlan(current, next.segment);
        let segments = plan.segments;
        const objects: (ArchiveObject | StagedFile)[] = [];
        if (plan.merge !== null) {
          const merged = await this.merge(
            segments[plan.merge],
            segments[plan.merge + 1],
          );
          objects.push(...merged.objects);
          segments = [
            ...segments.slice(0, plan.merge),
            merged.segment,
            ...segments.slice(plan.merge + 2),
          ];
        }
        const selection: ArchiveSelection = {
          version: 2,
          network: this.config.network,
          table: next.table,
          segments,
        };
        objects.push(archiveSelectionObject(selection));
        const staged = await this.stage(`select-${next.table}`, objects);
        await this.writeJson(`selection-${next.table}.json`, selection);
        const done = next;
        const left = await this.updatePending((p) => {
          p.work = p.work.filter((w) => !sameWork(w, done));
          p.lastSelect = { ...p.lastSelect, [done.table]: staged };
        });
        console.log(
          JSON.stringify({
            event: "archive-selection",
            table: next.table,
            firstBlock: segments[0].firstBlock,
            lastBlock: segments[segments.length - 1].lastBlock,
            segments: segments.length,
            merged: plan.merge !== null,
            // What the bucket grows by: a merge's rewritten indexes and the
            // selection, measured for the archive bucket's sizing.
            bytes: objects.reduce((sum, o) => sum + objectBytes(o), 0),
            ms: Date.now() - started,
            pending: left.work.length,
          }),
        );
      }
    } finally {
      this.working = false;
    }
  }

  /** Queue again what a lost seal left out: each table's sealed partition just
   * below and just above its selection, rebuilt from the partition's sealed
   * state and its seal set's listing (every object's key, size and MD5, which
   * is the descriptor's ETag), when no queued work holds it. True when any
   * was queued; a search that finds none waits REPAIR_MS for the next. */
  private async repair(
    pending: Pending,
    selectionOf: (table: ArchiveTable) => Promise<ArchiveSelection | null>,
  ): Promise<boolean> {
    if (Date.now() - this.repairAt < REPAIR_MS) return false;
    const size = this.config.partitionBlocks;
    const queued = new Set(
      pending.work.map((w) => `${w.table}:${w.segment.firstBlock}`),
    );
    const rebuilt: SelectWork[] = [];
    for (const table of ARCHIVE_TABLES) {
      const segments = (await selectionOf(table))?.segments ?? [];
      if (!segments.length) continue;
      const below = segments[0].firstBlock / size - 1;
      const above = (segments[segments.length - 1].lastBlock + 1) / size;
      for (const partition of [below, above]) {
        if (!Number.isSafeInteger(partition) || partition < 0) continue;
        if (queued.has(`${table}:${partition * size}`)) continue;
        const work = await this.sealedWork(partition, table);
        if (work) rebuilt.push(work);
      }
    }
    const waiting = pending.work.map((w) => [
      w.table,
      w.segment.firstBlock,
      w.segment.lastBlock,
    ]);
    if (!rebuilt.length) {
      this.repairAt = Date.now();
      console.log(
        JSON.stringify({ event: "archive-selection-waiting", waiting }),
      );
      return false;
    }
    await this.updatePending((p) => {
      for (const work of rebuilt)
        if (!p.work.some((w) => sameWork(w, work))) p.work.push(work);
    });
    console.log(
      JSON.stringify({
        event: "archive-selection-repair",
        rebuilt: rebuilt.map((w) => [
          w.table,
          w.segment.firstBlock,
          w.segment.lastBlock,
        ]),
        waiting,
      }),
    );
    return true;
  }

  /** One table's selection work for a sealed partition, from its files. */
  private async sealedWork(
    partition: number,
    table: ArchiveTable,
  ): Promise<SelectWork | null> {
    const saved = await this.readJson(
      `sealed-${partition}.json`,
      ArchiveSavedPartitionSchema,
    );
    const name = new RegExp(`^\\d+-seal-${partition}$`);
    const set = (await this.sequenceNumbers())
      .filter((entry) => name.test(entry.name))
      .at(-1);
    if (!saved || !set) return null;
    const listing: unknown = JSON.parse(
      await readFile(join(this.outbox, set.name, "set.json"), "utf8"),
    );
    const objects: unknown =
      listing && typeof listing === "object"
        ? Reflect.get(listing, "objects")
        : null;
    if (!Array.isArray(objects)) return null;
    const prefix = archiveGenerationsPrefix(this.config.network, table);
    const described = (suffix: string) => {
      for (const object of objects as Listed[]) {
        const key = object?.key;
        if (
          typeof key === "string" &&
          key.startsWith(prefix) &&
          key.endsWith(suffix) &&
          key.slice(prefix.length, -suffix.length).length === 64
        )
          return { key, etag: object.md5, bytes: object.bytes };
      }
      return null;
    };
    const blockManifest = described("/block-manifest.json");
    if (!blockManifest) return null;
    const generation = blockManifest.key.slice(
      prefix.length,
      prefix.length + 64,
    );
    const hashManifest = HASHED.has(table) ? described("/manifest.json") : null;
    if (HASHED.has(table) && !hashManifest?.key.includes(generation))
      return null;
    return ArchivePendingSchema.parse({
      version: 1,
      work: [
        {
          table,
          after: set.seq,
          segment: {
            network: this.config.network,
            table,
            generation,
            firstBlock: saved.state.firstBlock,
            lastBlock: saved.state.lastBlock,
            blockManifest,
            ...(hashManifest ? { hashManifest } : {}),
            rows: saved.state.tables[table].rows,
          },
        },
      ],
    }).work[0];
  }

  // ---- the outbox ----------------------------------------------------------

  private async sequenceNumbers(): Promise<{ name: string; seq: number }[]> {
    let names: string[] = [];
    try {
      names = await readdir(this.outbox);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return names
      .map((name) => ({ name, seq: Number(name.split("-")[0]) }))
      .filter(({ seq }) => Number.isSafeInteger(seq))
      .sort((a, b) => a.seq - b.seq);
  }

  /** Bytes of the staged sets without their uploader's DONE, re-read at most
   * every few seconds (a POST arrives several times a second). */
  private async pendingBytes(): Promise<number> {
    const now = Date.now();
    if (this.tally && now - this.tally.at < PENDING_TALLY_MS)
      return this.tally.bytes;
    let bytes = 0;
    for (const { name } of await this.sequenceNumbers()) {
      const done = await stat(join(this.outbox, name, "DONE")).then(
        () => true,
        () => false,
      );
      if (done) continue;
      const set: unknown = await readFile(
        join(this.outbox, name, "set.json"),
        "utf8",
      )
        .then((text): unknown => JSON.parse(text))
        .catch(() => null);
      const objects: unknown =
        set && typeof set === "object" ? Reflect.get(set, "objects") : null;
      if (!Array.isArray(objects)) continue;
      for (const object of objects) {
        const size: unknown =
          object && typeof object === "object"
            ? Reflect.get(object, "bytes")
            : null;
        if (typeof size === "number") bytes += size;
      }
    }
    this.tally = { at: now, bytes };
    return bytes;
  }

  /** Every set up to `sequence` carries its uploader's DONE. */
  private async uploadedThrough(sequence: number): Promise<boolean> {
    for (const { name, seq } of await this.sequenceNumbers()) {
      if (seq > sequence) break;
      try {
        await stat(join(this.outbox, name, "DONE"));
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Write one ordered set and mark it READY; returns its sequence. The
   * sequence is the outbox's last plus one, so two stagings at once (a
   * checkpoint's parts and a selection) take it one after the other. */
  private stage(
    label: string,
    objects: (ArchiveObject | StagedFile)[],
  ): Promise<number> {
    return this.exclusive(() => this.stageSet(label, objects));
  }

  private async stageSet(
    label: string,
    objects: (ArchiveObject | StagedFile)[],
  ): Promise<number> {
    await mkdir(this.outbox, { recursive: true });
    const last = (await this.sequenceNumbers()).at(-1)?.seq ?? 0;
    const seq = last + 1;
    const name = `${String(seq).padStart(12, "0")}-${label}`;
    const temporary = join(this.outbox, `.${name}`);
    await mkdir(temporary, { recursive: true });
    const listed = [];
    for (const [ordinal, object] of objects.entries()) {
      const file = `${String(ordinal).padStart(6, "0")}.obj`;
      if ("path" in object) {
        await rename(object.path, join(temporary, file));
        listed.push({
          file,
          key: object.key,
          bytes: object.bytes,
          md5: object.md5,
        });
      } else {
        await writeFile(join(temporary, file), object.bytes);
        listed.push({
          file,
          key: object.key,
          bytes: object.bytes.byteLength,
          md5: archiveEtag(object.bytes),
        });
      }
    }
    await writeFile(
      join(temporary, "set.json"),
      JSON.stringify({ version: 1, sequence: seq, label, objects: listed }),
    );
    await rename(temporary, join(this.outbox, name));
    await writeFile(join(this.outbox, name, "READY"), "");
    this.tally = undefined;
    return seq;
  }

  // ---- merging published generations -------------------------------------

  private async originJson(descriptor: ArchiveDescriptor): Promise<unknown> {
    const object = (await this.config.origin.get(descriptor.key)) as {
      etag?: string;
      json?: () => Promise<unknown>;
    } | null;
    if (!object?.json || object.etag !== descriptor.etag)
      throw new Error(`Archive origin is missing ${descriptor.key}`);
    return object.json();
  }

  private async originRange(
    descriptor: { key: string; etag: string },
    offset: number,
    length: number,
  ): Promise<Uint8Array> {
    if (length === 0) return new Uint8Array();
    const object = (await this.config.origin.get(descriptor.key, {
      range: { offset, length },
    })) as { etag?: string; arrayBuffer?: () => Promise<ArrayBuffer> } | null;
    if (!object?.arrayBuffer || object.etag !== descriptor.etag)
      throw new Error(`Archive origin is missing ${descriptor.key}`);
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (bytes.byteLength !== length)
      throw new Error(`Archive origin truncated ${descriptor.key}`);
    return bytes;
  }

  /** Two adjacent published generations as one: their parts reused, their
   * file ids renumbered, their indexes rewritten. The hash index streams one
   * prefix at a time, so a merge's memory is bounded by its largest prefix. */
  private async merge(
    lower: ArchiveSegment & { rows: number },
    upper: ArchiveSegment & { rows: number },
  ): Promise<{
    objects: (ArchiveObject | StagedFile)[];
    segment: ArchiveSegment & { rows: number };
  }> {
    const { network, table } = lower;
    const scopeOf = (s: ArchiveSegment) => ({
      generation: s.generation,
      network,
      table,
    });
    const blockManifests = await Promise.all(
      [lower, upper].map(async (s) =>
        validateHistoryBlockGeneration(
          await this.originJson(s.blockManifest),
          scopeOf(s),
        ),
      ),
    );
    const files = (
      await Promise.all(
        blockManifests.map((m) =>
          Promise.all(
            m.files.map(async (f) =>
              HistoryFileSchema.parse(await this.originJson(f)),
            ),
          ),
        ),
      )
    ).flat();
    const shift = blockManifests[0].files.length;
    const generation = createHash("sha256")
      .update(
        JSON.stringify([
          "archive-merge-v1",
          network,
          table,
          lower.generation,
          upper.generation,
        ]),
      )
      .digest("hex");
    const root = `metagraph/indexed-history/v1/${network}/${table}/generations/${generation}`;
    const scope = { generation, network, table };
    const objects: (ArchiveObject | StagedFile)[] = [];
    const fileDescriptors = files.map((file, fileId) => {
      const bytes = json({ ...file, generation, fileId });
      const key = `${root}/files/${String(fileId).padStart(5, "0")}.json`;
      objects.push({ key, bytes });
      return {
        key,
        etag: archiveEtag(bytes),
        bytes: bytes.byteLength,
        rows: file.rows,
      };
    });
    const rows = fileDescriptors.reduce((n, f) => n + f.rows, 0);

    // Block index: shards by 16-bit prefix; the boundary prefix may hold runs
    // of both, the lower's first since their ranges do not overlap.
    const indexes = await Promise.all(
      blockManifests.map((m, i) =>
        this.originJson(m.blockIndex).then((index) =>
          validateHistoryBlockIndex(index, {
            ...scopeOf(i === 0 ? lower : upper),
            fileRows: m.files.map((f) => f.rows),
          }),
        ),
      ),
    );
    const byPrefix = new Map<
      string,
      {
        bytes: Uint8Array[];
        rows: number;
        runs: number;
        first: number;
        last: number;
      }
    >();
    const shardReads = indexes.flatMap((index, i) =>
      index.shards.map((shard) => ({ i, shard })),
    );
    const shardBytes = await windowed(shardReads, MERGE_READS, ({ shard }) =>
      this.originRange(shard, 0, shard.bytes),
    );
    for (const [read, { i, shard }] of shardReads.entries()) {
      const bytes = shardBytes[read];
      if (i === 1) {
        const view = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        );
        for (let at = 0; at < bytes.byteLength; at += 24)
          view.setUint32(at + 4, view.getUint32(at + 4, true) + shift, true);
      }
      const entry = byPrefix.get(shard.prefix) ?? {
        bytes: [],
        rows: 0,
        runs: 0,
        first: shard.firstBlock,
        last: shard.lastBlock,
      };
      entry.bytes.push(bytes);
      entry.rows += shard.rows;
      entry.runs += shard.runs;
      entry.first = Math.min(entry.first, shard.firstBlock);
      entry.last = Math.max(entry.last, shard.lastBlock);
      byPrefix.set(shard.prefix, entry);
    }
    const shards = [];
    for (const prefix of [...byPrefix.keys()].sort()) {
      const entry = byPrefix.get(prefix)!;
      const bytes = new Uint8Array(entry.runs * 24);
      let at = 0;
      for (const part of entry.bytes) {
        bytes.set(part, at);
        at += part.byteLength;
      }
      const key = `${root}/blocks/${prefix}.bin`;
      objects.push({ key, bytes });
      shards.push({
        version: 1 as const,
        ...scope,
        prefix,
        key,
        etag: archiveEtag(bytes),
        bytes: bytes.byteLength,
        rows: entry.rows,
        runs: entry.runs,
        firstBlock: entry.first,
        lastBlock: entry.last,
      });
    }
    const indexValue = {
      version: 1,
      ...scope,
      state: "complete",
      rows,
      runs: shards.reduce((n, s) => n + s.runs, 0),
      shards,
    };
    validateHistoryBlockIndex(indexValue, {
      ...scope,
      fileRows: fileDescriptors.map((f) => f.rows),
    });
    const indexBytes = json(indexValue);
    objects.push({ key: `${root}/blocks/index.json`, bytes: indexBytes });
    const sourceSnapshot = String(upper.lastBlock);
    const blockManifest = {
      version: 1,
      ...scope,
      state: "complete",
      sourceSnapshot,
      rows,
      files: fileDescriptors,
      blockIndex: {
        key: `${root}/blocks/index.json`,
        etag: archiveEtag(indexBytes),
        bytes: indexBytes.byteLength,
      },
    };
    validateHistoryBlockGeneration(blockManifest, scope);

    let hashManifest: ArchiveDescriptor | undefined;
    if (HASHED.has(table) && lower.hashManifest && upper.hashManifest) {
      const manifests = await Promise.all(
        [lower, upper].map(async (s) =>
          validateHistoryGeneration(
            await this.originJson(s.hashManifest!),
            scopeOf(s),
          ),
        ),
      );
      const temporary = join(
        this.config.dir,
        "state",
        `.merge-${generation}.bin`,
      );
      const out = await open(temporary, "w");
      const md5 = createHash("md5");
      const counts: number[] = [];
      let bytesWritten = 0;
      try {
        const prefixes = Array.from({ length: 4096 }, (_, prefix) => prefix);
        for (let start = 0; start < prefixes.length; start += MERGE_READS) {
          const reads = await windowed(
            prefixes.slice(start, start + MERGE_READS),
            MERGE_READS,
            (prefix) =>
              Promise.all(
                manifests.map((m) => {
                  const shard = m.shards[prefix];
                  return this.originRange(
                    shard,
                    shard.offset ?? 0,
                    shard.bytes,
                  );
                }),
              ),
          );
          for (const [a, b] of reads) {
            const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
            for (let at = 0; at < b.byteLength; at += 40)
              view.setUint32(
                at + 32,
                view.getUint32(at + 32, true) + shift,
                true,
              );
            // A shifted file id can reorder equal hashes' pointer bytes: sort
            // the prefix whole rather than trusting either side's order.
            const merged = sortHashRecords(concatBytes([a, b]));
            md5.update(merged);
            await out.write(merged);
            bytesWritten += merged.byteLength;
            counts.push(merged.byteLength / 40);
          }
        }
      } finally {
        await out.close();
      }
      const key = `${root}/hash/packed.bin`;
      const etag = md5.digest("hex");
      const manifest = {
        version: 1,
        ...scope,
        state: "complete",
        sourceSnapshot,
        rows,
        files: fileDescriptors,
        shards: packedHashShards(scope, key, etag, counts),
      };
      validateHistoryGeneration(manifest, scope);
      const manifestBytes = json(manifest);
      objects.push(
        { path: temporary, key, bytes: bytesWritten, md5: etag },
        { key: `${root}/manifest.json`, bytes: manifestBytes },
      );
      hashManifest = {
        key: `${root}/manifest.json`,
        etag: archiveEtag(manifestBytes),
        bytes: manifestBytes.byteLength,
      };
    }
    const blockManifestBytes = json(blockManifest);
    objects.push({
      key: `${root}/block-manifest.json`,
      bytes: blockManifestBytes,
    });
    return {
      objects,
      segment: {
        network,
        table,
        generation,
        firstBlock: lower.firstBlock,
        lastBlock: upper.lastBlock,
        blockManifest: {
          key: `${root}/block-manifest.json`,
          etag: archiveEtag(blockManifestBytes),
          bytes: blockManifestBytes.byteLength,
        },
        ...(hashManifest ? { hashManifest } : {}),
        rows: lower.rows + upper.rows,
      },
    };
  }
}

/** A large object already written to disk, moved into its set. */
interface StagedFile {
  path: string;
  key: string;
  bytes: number;
  md5: string;
}
