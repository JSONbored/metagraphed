// The archive tier's write side (ADR 0030): one 50,400-block partition at a
// time, the producer's decoded blocks become the indexed Parquet history the
// cold-tier readers already serve (docs/indexed-parquet-history.md): bounded
// parts with external page indexes, a block index for every table, a packed
// hash index for blocks and extrinsics, immutable generation manifests and a
// four-segment selection. Nothing here holds an object-store credential: every
// object is staged for the deployment's spool, which uploads it.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { parquetWriteBuffer } from "hyparquet-writer";
import {
  buildParquetPageIndex,
  parquetFooter,
} from "../scripts/build-parquet-page-index.ts";
import { type ChainNetworkId } from "./chain-network.ts";
import { validateHistoryBlockIndex } from "./history-block-index.ts";
import {
  validateHistoryBlockGeneration,
  validateHistoryGeneration,
} from "./history-generation.ts";
import { HistorySelectionSchema } from "../schemas-src/artifacts/history-selection.ts";
import { CHAIN_FIREHOSE_TOPICS } from "./chain-firehose-topics.ts";
import type { HistoryObject } from "../schemas-src/artifacts/history-generation.ts";

export const ARCHIVE_PARTITION_BLOCKS = 50_400;
/** The four chain-core tables, owned by the firehose's topic list. */
export const ARCHIVE_TABLES = CHAIN_FIREHOSE_TOPICS;
export type ArchiveTable = (typeof ARCHIVE_TABLES)[number];
const HASHED: ReadonlySet<ArchiveTable> = new Set(["blocks", "extrinsics"]);
/** The readers' bounds: 65,536 rows a part, 512 rows a row group. */
const PART_ROWS = 65_536;
const ROW_GROUP = 512;
/** Rows buffered in any table before every table is cut at the next block
 * boundary. A checkpoint's rows past the part bound go into further parts, so
 * a busy block (5,824 events at #8,673,584) is never refused. */
export const ARCHIVE_CHECKPOINT_ROWS = 60_000;
const SEGMENTS = 4;

type Row = Record<string, unknown>;
type ParquetType = "INT64" | "INT32" | "STRING" | "BOOLEAN" | "DOUBLE";

/** The lakehouse column sets (schemas-src/lakehouse.ts), in their order. */
export const ARCHIVE_COLUMNS: Record<ArchiveTable, [string, ParquetType][]> = {
  blocks: [
    ["block_number", "INT64"],
    ["block_hash", "STRING"],
    ["parent_hash", "STRING"],
    ["author", "STRING"],
    ["extrinsic_count", "INT32"],
    ["event_count", "INT32"],
    ["spec_version", "INT32"],
    ["observed_at", "INT64"],
  ],
  extrinsics: [
    ["block_number", "INT64"],
    ["extrinsic_index", "INT32"],
    ["extrinsic_hash", "STRING"],
    ["signer", "STRING"],
    ["call_module", "STRING"],
    ["call_function", "STRING"],
    ["success", "BOOLEAN"],
    ["fee_tao", "DOUBLE"],
    ["tip_tao", "DOUBLE"],
    ["call_args", "STRING"],
    ["observed_at", "INT64"],
  ],
  chain_events: [
    ["block_number", "INT64"],
    ["event_index", "INT32"],
    ["pallet", "STRING"],
    ["method", "STRING"],
    ["args", "STRING"],
    ["phase", "STRING"],
    ["extrinsic_index", "INT32"],
    ["observed_at", "INT64"],
  ],
  account_events: [
    ["block_number", "INT64"],
    ["event_index", "INT32"],
    ["extrinsic_index", "INT32"],
    ["event_kind", "STRING"],
    ["hotkey", "STRING"],
    ["coldkey", "STRING"],
    ["netuid", "INT32"],
    ["uid", "INT32"],
    ["amount_tao", "DOUBLE"],
    ["alpha_amount", "DOUBLE"],
    ["observed_at", "INT64"],
  ],
};

/** One object for the spool: an immutable key and its exact bytes. */
export interface ArchiveObject {
  key: string;
  bytes: Uint8Array;
}
export type ArchiveDescriptor = HistoryObject;

/** The object store's ETag for a single-part upload: the body's MD5. */
export function archiveEtag(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("hex");
}
const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const encoder = new TextEncoder();
const json = (value: unknown) => encoder.encode(JSON.stringify(value));
function described(key: string, bytes: Uint8Array): ArchiveDescriptor {
  return { key, etag: archiveEtag(bytes), bytes: bytes.byteLength };
}

const historyRoot = (network: ChainNetworkId, table: ArchiveTable) =>
  `metagraph/indexed-history/v1/${network}/${table}`;
const generationRoot = (
  network: ChainNetworkId,
  table: ArchiveTable,
  generation: string,
) => `${historyRoot(network, table)}/generations/${generation}`;
export const archiveSelectionKey = (
  network: ChainNetworkId,
  table: ArchiveTable,
) => `${historyRoot(network, table)}/current.json`;
/** Where every generation of one table lives: `<prefix><generation>/…`. */
export const archiveGenerationsPrefix = (
  network: ChainNetworkId,
  table: ArchiveTable,
) => `${historyRoot(network, table)}/generations/`;

export function archivePartitionBounds(
  partition: number,
  size = ARCHIVE_PARTITION_BLOCKS,
): { firstBlock: number; lastBlock: number } {
  if (!Number.isSafeInteger(partition) || partition < 0)
    throw new RangeError("Invalid archive partition");
  return {
    firstBlock: partition * size,
    lastBlock: (partition + 1) * size - 1,
  };
}

// ---- rows ------------------------------------------------------------------

/** A parsed producer block (src/chain-detail-sync-payload.ts) as the four
 * lakehouse tables, every table's rows in index order. WeightsSet events also
 * become account events, as the chain core's lakehouse view derives them. */
export interface ArchiveBlockRows {
  block: number;
  observedAt: number;
  rows: Record<ArchiveTable, Row[]>;
}

function u16Position(args: unknown, index: number): number | null {
  const value = Array.isArray(args) ? args[index] : undefined;
  const raw = Array.isArray(value) ? value[0] : value;
  return typeof raw === "number" &&
    Number.isInteger(raw) &&
    raw >= 0 &&
    raw <= 65535
    ? raw
    : null;
}

/** An event's JSON-encoded arguments, or null when they do not parse. */
function eventArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function archiveBlockRows(parsed: {
  blockRows: Row[];
  extrinsicRows: Row[];
  chainEventRows: Row[];
  accountEventRows: Row[];
}): ArchiveBlockRows[] {
  const byBlock = new Map<number, ArchiveBlockRows>();
  for (const block of parsed.blockRows) {
    const number = Number(block.block_number);
    byBlock.set(number, {
      block: number,
      observedAt: Number(block.observed_at),
      rows: {
        blocks: [
          {
            block_number: number,
            block_hash: block.block_hash,
            parent_hash: block.parent_hash ?? null,
            author: block.author ?? null,
            extrinsic_count: block.extrinsic_count,
            event_count: block.chain_event_count ?? block.event_count ?? null,
            spec_version: block.spec_version,
            observed_at: Number(block.observed_at),
          },
        ],
        extrinsics: [],
        chain_events: [],
        account_events: [],
      },
    });
  }
  const into = (table: ArchiveTable, source: Row[]) => {
    for (const row of source) {
      const entry = byBlock.get(Number(row.block_number));
      if (!entry) throw new Error("Archive row names a block not in its batch");
      // Every row tells time by its block (ADR 0029 phase 1b, migration 0059).
      entry.rows[table].push({ ...row, observed_at: entry.observedAt });
    }
  };
  into("extrinsics", parsed.extrinsicRows);
  into("chain_events", parsed.chainEventRows);
  into("account_events", parsed.accountEventRows);
  for (const entry of byBlock.values()) {
    for (const event of entry.rows.chain_events) {
      if (event.pallet !== "SubtensorModule" || event.method !== "WeightsSet")
        continue;
      const args = eventArgs(event.args);
      const netuid = u16Position(args, 0);
      entry.rows.account_events.push({
        block_number: entry.block,
        event_index: event.event_index,
        extrinsic_index: event.extrinsic_index ?? null,
        event_kind: "WeightsSet",
        hotkey: null,
        coldkey: null,
        netuid: netuid !== null && netuid < 1024 ? netuid : null,
        uid: u16Position(args, 1),
        amount_tao: null,
        alpha_amount: null,
        observed_at: entry.observedAt,
      });
    }
    entry.rows.extrinsics.sort(
      (a, b) => Number(a.extrinsic_index) - Number(b.extrinsic_index),
    );
    entry.rows.chain_events.sort(
      (a, b) => Number(a.event_index) - Number(b.event_index),
    );
    entry.rows.account_events.sort(
      (a, b) => Number(a.event_index) - Number(b.event_index),
    );
  }
  return [...byBlock.values()].sort((a, b) => a.block - b.block);
}

function columnValue(type: ParquetType, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  switch (type) {
    case "INT64":
      return BigInt(Number(value));
    case "INT32":
      return Number(value);
    case "DOUBLE":
      return Number(value);
    case "BOOLEAN":
      return Boolean(value);
    case "STRING":
      return typeof value === "string" ? value : JSON.stringify(value);
  }
}

/** One part: Parquet in 512-row groups, Snappy, every column nullable. */
export function archiveParquet(table: ArchiveTable, rows: Row[]): Uint8Array {
  if (rows.length < 1 || rows.length > PART_ROWS)
    throw new RangeError("Archive part row count outside its bound");
  const buffer = parquetWriteBuffer({
    columnData: ARCHIVE_COLUMNS[table].map(([name, type]) => ({
      name,
      type,
      nullable: true,
      data: rows.map((row) => columnValue(type, row[name])),
    })),
    rowGroupSize: ROW_GROUP,
    codec: "SNAPPY",
    statistics: false,
  } as Parameters<typeof parquetWriteBuffer>[0]);
  return new Uint8Array(buffer);
}

function memoryBuffer(bytes: Uint8Array) {
  return {
    byteLength: bytes.byteLength,
    async slice(start: number, end = bytes.byteLength) {
      return bytes.slice(start, end).buffer as ArrayBuffer;
    },
  };
}

/** One hash index record: the raw hash, then its file id and file row, LE. */
export function hashRecord(
  hex: string,
  fileId: number,
  row: number,
): Uint8Array {
  const record = new Uint8Array(40);
  record.set(Buffer.from(hex, "hex"), 0);
  const view = new DataView(record.buffer);
  view.setUint32(32, fileId, true);
  view.setUint32(36, row, true);
  return record;
}

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** A buffer of 40-byte hash records sorted by their bytes (hash, then
 * pointer), as the reader's binary search requires. */
export function sortHashRecords(records: Uint8Array): Uint8Array {
  if (records.byteLength % 40 !== 0)
    throw new Error("Hash records are not whole 40-byte records");
  const views: Uint8Array[] = [];
  for (let at = 0; at < records.byteLength; at += 40)
    views.push(records.subarray(at, at + 40));
  views.sort((a, b) => Buffer.compare(a, b));
  return concatBytes(views);
}

/** The 4,096 three-hex-digit prefix counts of sorted hash records. */
export function hashPrefixCounts(sorted: Uint8Array): number[] {
  const counts = new Array<number>(4096).fill(0);
  for (let at = 0; at < sorted.byteLength; at += 40)
    counts[(sorted[at] << 4) | (sorted[at + 1] >> 4)] += 1;
  return counts;
}

// ---- the partition builder -------------------------------------------------

interface PartRecord extends ArchiveDescriptor {
  rowStart: number;
  rows: number;
  index: ArchiveDescriptor;
}
/** [block, first file row, rows, observed_at] for one block's rows. */
type Run = [number, number, number, number];

/** The resumable state of one partition, persisted at every checkpoint. */
export interface ArchivePartitionState {
  version: 1;
  network: ChainNetworkId;
  partition: number;
  partitionBlocks: number;
  firstBlock: number;
  lastBlock: number;
  /** The next block the producer must send. */
  next: number;
  tables: Record<
    ArchiveTable,
    { rows: number; parts: PartRecord[]; runs: Run[] }
  >;
}

export function newArchivePartition(
  network: ChainNetworkId,
  partition: number,
  partitionBlocks = ARCHIVE_PARTITION_BLOCKS,
): ArchivePartitionState {
  const { firstBlock, lastBlock } = archivePartitionBounds(
    partition,
    partitionBlocks,
  );
  return {
    version: 1,
    network,
    partition,
    partitionBlocks,
    firstBlock,
    lastBlock,
    next: firstBlock,
    tables: Object.fromEntries(
      ARCHIVE_TABLES.map((t) => [
        t,
        { rows: 0, parts: [] as PartRecord[], runs: [] as Run[] },
      ]),
    ) as ArchivePartitionState["tables"],
  };
}

/** The file identity a partition's parts are keyed under, per table. */
export function archiveSourceIdentity(
  state: Pick<ArchivePartitionState, "network" | "firstBlock" | "lastBlock">,
  table: ArchiveTable,
): string {
  return sha256(
    `archive:${state.network}:${table}:${state.firstBlock}-${state.lastBlock}`,
  );
}

/** Blocks buffered since the last checkpoint. Not persisted: a restart
 * resumes the producer at `next`, the first block after the checkpoint. */
export class ArchivePartitionBuilder {
  readonly state: ArchivePartitionState;
  private buffered: ArchiveBlockRows[] = [];
  private bufferedRows = 0;

  constructor(state: ArchivePartitionState) {
    this.state = state;
  }

  /** The block the producer must send next, counting buffered blocks. */
  get next(): number {
    return this.buffered.at(-1)?.block !== undefined
      ? this.buffered.at(-1)!.block + 1
      : this.state.next;
  }

  get complete(): boolean {
    return this.next > this.state.lastBlock;
  }

  /** Contiguous ascending blocks from `next`, inside the partition. */
  accept(blocks: ArchiveBlockRows[]): void {
    let expected = this.next;
    for (const block of blocks) {
      if (block.block !== expected || block.block > this.state.lastBlock)
        throw new ArchiveOrderError(expected);
      expected++;
    }
    for (const block of blocks) {
      this.buffered.push(block);
      this.bufferedRows = Math.max(
        this.bufferedRows,
        ...ARCHIVE_TABLES.map((t) =>
          this.buffered.reduce((n, b) => n + b.rows[t].length, 0),
        ),
      );
    }
  }

  get checkpointDue(): boolean {
    return this.bufferedRows >= ARCHIVE_CHECKPOINT_ROWS || this.complete;
  }

  /** Cut every table's buffered rows into a part at this block boundary and
   * return the parts with their page indexes. The caller persists `state`
   * only after staging the returned objects. */
  async checkpoint(): Promise<{
    objects: ArchiveObject[];
    hashes: Partial<Record<ArchiveTable, Uint8Array>>;
    /** The account_events rows cut here, from file row `rowStart`. */
    accountRows: { rowStart: number; rows: Row[] } | null;
  }> {
    const objects: ArchiveObject[] = [];
    const hashes: Partial<Record<ArchiveTable, Uint8Array>> = {};
    let accountRows: { rowStart: number; rows: Row[] } | null = null;
    if (!this.buffered.length) return { objects, hashes, accountRows };
    for (const table of ARCHIVE_TABLES) {
      const record = this.state.tables[table];
      const rows: Row[] = [];
      const records: Uint8Array[] = [];
      for (const block of this.buffered) {
        const blockRows = block.rows[table];
        if (blockRows.length)
          record.runs.push([
            block.block,
            record.rows + rows.length,
            blockRows.length,
            block.observedAt,
          ]);
        if (HASHED.has(table))
          for (const [offset, row] of blockRows.entries()) {
            const hash = String(
              row[table === "blocks" ? "block_hash" : "extrinsic_hash"] ?? "",
            ).toLowerCase();
            if (!/^0x[0-9a-f]{64}$/.test(hash))
              throw new Error("Archive row carries no valid hash");
            records.push(
              hashRecord(hash.slice(2), 0, record.rows + rows.length + offset),
            );
          }
        rows.push(...blockRows);
      }
      if (HASHED.has(table)) hashes[table] = concatBytes(records);
      if (table === "account_events" && rows.length)
        accountRows = { rowStart: record.rows, rows };
      // Parts of at most PART_ROWS rows each: a block's rows may run across a
      // part boundary, and the readers take a row range from every part it
      // reaches.
      for (let start = 0; start < rows.length; start += PART_ROWS) {
        const chunk = rows.slice(start, start + PART_ROWS);
        const ordinal = record.parts.length;
        const bytes = archiveParquet(table, chunk);
        const identity = archiveSourceIdentity(this.state, table);
        const key = `${historyRoot(this.state.network, table)}/${identity}/${String(ordinal).padStart(5, "0")}-${sha256(bytes)}.parquet`;
        const etag = archiveEtag(bytes);
        const file = memoryBuffer(bytes);
        const index = await buildParquetPageIndex(
          file,
          key,
          etag,
          await parquetFooter(file),
        );
        const indexKey = key.replace(/\.parquet$/, ".page-index.json");
        const indexBytes = json(index);
        objects.push({ key, bytes }, { key: indexKey, bytes: indexBytes });
        record.parts.push({
          key,
          etag,
          bytes: bytes.byteLength,
          rowStart: record.rows,
          rows: chunk.length,
          index: described(indexKey, indexBytes),
        });
        record.rows += chunk.length;
      }
    }
    this.state.next = this.buffered.at(-1)!.block + 1;
    this.buffered = [];
    this.bufferedRows = 0;
    return { objects, hashes, accountRows };
  }
}

export class ArchiveOrderError extends Error {
  readonly expected: number;
  constructor(expected: number) {
    super(`Archive blocks must continue at #${expected}`);
    this.expected = expected;
  }
}

// ---- generations -----------------------------------------------------------

/** One table's generation: its objects and its selection segment. */
export interface ArchiveGeneration {
  table: ArchiveTable;
  segment: ArchiveSegment;
  objects: ArchiveObject[];
}
export interface ArchiveSegment {
  network: ChainNetworkId;
  table: ArchiveTable;
  generation: string;
  firstBlock: number;
  lastBlock: number;
  blockManifest: ArchiveDescriptor;
  hashManifest?: ArchiveDescriptor;
}

/** A generation's inputs: its file descriptors' contents, block runs as
 * [block, fileId, first row, rows, observed_at], hash records as
 * [hex, fileId, row]. */
export interface GenerationInputs {
  network: ChainNetworkId;
  table: ArchiveTable;
  firstBlock: number;
  lastBlock: number;
  files: {
    sourceIdentity: string;
    rows: number;
    parts: (ArchiveDescriptor & {
      rowStart: number;
      rows: number;
      index: ArchiveDescriptor;
    })[];
  }[];
  runs: [number, number, number, number, number][];
  /** 40-byte hash records, any order (hashed tables only). */
  hashes: Uint8Array;
}

export function archiveGenerationId(inputs: GenerationInputs): string {
  return sha256(
    JSON.stringify([
      "archive-generation-v1",
      inputs.network,
      inputs.table,
      inputs.firstBlock,
      inputs.lastBlock,
      inputs.files.map((f) => [f.sourceIdentity, f.parts.map((p) => p.etag)]),
    ]),
  );
}

function blockIndexObjects(
  inputs: GenerationInputs,
  generation: string,
  root: string,
): { objects: ArchiveObject[]; index: ArchiveObject; runs: number } {
  const runs = [...inputs.runs].sort(
    (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2],
  );
  const byPrefix = new Map<number, typeof runs>();
  for (const run of runs) {
    const prefix = run[0] >>> 16;
    const group = byPrefix.get(prefix) ?? [];
    group.push(run);
    byPrefix.set(prefix, group);
  }
  const objects: ArchiveObject[] = [];
  const shards = [];
  for (const prefix of [...byPrefix.keys()].sort((a, b) => a - b)) {
    const group = byPrefix.get(prefix)!;
    const bytes = new Uint8Array(group.length * 24);
    const view = new DataView(bytes.buffer);
    group.forEach(([block, fileId, rowStart, rows, observedAt], i) => {
      view.setUint32(i * 24, block, true);
      view.setUint32(i * 24 + 4, fileId, true);
      view.setUint32(i * 24 + 8, rowStart, true);
      view.setUint32(i * 24 + 12, rows, true);
      view.setBigUint64(i * 24 + 16, BigInt(observedAt), true);
    });
    const name = prefix.toString(16).padStart(4, "0");
    const key = `${root}/blocks/${name}.bin`;
    objects.push({ key, bytes });
    shards.push({
      version: 1 as const,
      generation,
      network: inputs.network,
      table: inputs.table,
      prefix: name,
      key,
      etag: archiveEtag(bytes),
      bytes: bytes.byteLength,
      rows: group.reduce((n, run) => n + run[3], 0),
      runs: group.length,
      firstBlock: group[0][0],
      lastBlock: group.at(-1)![0],
    });
  }
  const rows = inputs.files.reduce((n, f) => n + f.rows, 0);
  const indexBytes = json({
    version: 1,
    generation,
    network: inputs.network,
    table: inputs.table,
    state: "complete",
    rows,
    runs: runs.length,
    shards,
  });
  return {
    objects,
    index: { key: `${root}/blocks/index.json`, bytes: indexBytes },
    runs: runs.length,
  };
}

/** The packed hash object and its 4,096 shard descriptors. */
export function packedHashShards(
  scope: { generation: string; network: ChainNetworkId; table: ArchiveTable },
  key: string,
  etag: string,
  counts: number[],
) {
  let offset = 0;
  return counts.map((rows, prefix) => {
    const shard = {
      version: 1 as const,
      ...scope,
      prefix: prefix.toString(16).padStart(3, "0"),
      key,
      etag,
      rows,
      bytes: rows * 40,
      offset,
    };
    offset += rows * 40;
    return shard;
  });
}

function hashObjects(
  inputs: GenerationInputs,
  generation: string,
  root: string,
): { packed: ArchiveObject; shards: unknown[] } {
  const packed = sortHashRecords(inputs.hashes);
  const key = `${root}/hash/packed.bin`;
  return {
    packed: { key, bytes: packed },
    shards: packedHashShards(
      { generation, network: inputs.network, table: inputs.table },
      key,
      archiveEtag(packed),
      hashPrefixCounts(packed),
    ),
  };
}

/** Every object of one generation, validated by the readers' own contracts
 * before anything is staged. */
export function buildArchiveGeneration(
  inputs: GenerationInputs,
): ArchiveGeneration {
  const generation = archiveGenerationId(inputs);
  const root = generationRoot(inputs.network, inputs.table, generation);
  const scope = { generation, network: inputs.network, table: inputs.table };
  const objects: ArchiveObject[] = [];
  const files = inputs.files.map((file, fileId) => {
    const bytes = json({
      version: 1,
      ...scope,
      fileId,
      sourceIdentity: file.sourceIdentity,
      rows: file.rows,
      parts: file.parts,
    });
    const key = `${root}/files/${String(fileId).padStart(5, "0")}.json`;
    objects.push({ key, bytes });
    return { ...described(key, bytes), rows: file.rows };
  });
  const rows = files.reduce((n, f) => n + f.rows, 0);
  const sourceSnapshot = String(inputs.lastBlock);

  const blockIndex = blockIndexObjects(inputs, generation, root);
  validateHistoryBlockIndex(
    JSON.parse(new TextDecoder().decode(blockIndex.index.bytes)),
    {
      ...scope,
      fileRows: files.map((f) => f.rows),
    },
  );
  objects.push(...blockIndex.objects, blockIndex.index);
  const blockManifest = {
    version: 1,
    ...scope,
    state: "complete",
    sourceSnapshot,
    rows,
    files,
    blockIndex: described(blockIndex.index.key, blockIndex.index.bytes),
  };
  validateHistoryBlockGeneration(blockManifest, scope);
  const blockManifestBytes = json(blockManifest);
  const blockManifestObject = {
    key: `${root}/block-manifest.json`,
    bytes: blockManifestBytes,
  };

  let hashManifest: ArchiveDescriptor | undefined;
  if (HASHED.has(inputs.table)) {
    const { packed, shards } = hashObjects(inputs, generation, root);
    const manifest = {
      version: 1,
      ...scope,
      state: "complete",
      sourceSnapshot,
      rows,
      files,
      shards,
    };
    validateHistoryGeneration(manifest, scope);
    const manifestBytes = json(manifest);
    objects.push(packed, {
      key: `${root}/manifest.json`,
      bytes: manifestBytes,
    });
    hashManifest = described(`${root}/manifest.json`, manifestBytes);
  }
  // The block manifest last: a segment names it, so it is published after
  // everything it reaches.
  objects.push(blockManifestObject);
  return {
    table: inputs.table,
    objects,
    segment: {
      network: inputs.network,
      table: inputs.table,
      generation,
      firstBlock: inputs.firstBlock,
      lastBlock: inputs.lastBlock,
      blockManifest: described(blockManifestObject.key, blockManifestBytes),
      ...(hashManifest ? { hashManifest } : {}),
    },
  };
}

/** One sealed partition's generation inputs per table. */
export function partitionGenerationInputs(
  state: ArchivePartitionState,
  table: ArchiveTable,
  hashes: Uint8Array = new Uint8Array(),
): GenerationInputs {
  const record = state.tables[table];
  return {
    network: state.network,
    table,
    firstBlock: state.firstBlock,
    lastBlock: state.lastBlock,
    files: record.rows
      ? [
          {
            sourceIdentity: archiveSourceIdentity(state, table),
            rows: record.rows,
            parts: record.parts,
          },
        ]
      : [],
    runs: record.runs.map(([block, rowStart, rows, observedAt]) => [
      block,
      0,
      rowStart,
      rows,
      observedAt,
    ]),
    hashes,
  };
}

// ---- selection -------------------------------------------------------------

export interface ArchiveSelection {
  version: 2;
  network: ChainNetworkId;
  table: ArchiveTable;
  segments: (ArchiveSegment & { rows: number })[];
}

/** Whether a selection already holds `added`'s blocks, takes it at one of
 * its ends, or neither (it joins only where it is contiguous). */
export function archiveSelectionFit(
  current: ArchiveSelection | null,
  added: ArchiveSegment,
): "covered" | "joins" | "apart" {
  const segments = current?.segments ?? [];
  if (!segments.length) return "joins";
  for (const s of segments) {
    if (s.firstBlock <= added.firstBlock && added.lastBlock <= s.lastBlock)
      return "covered";
    if (s.firstBlock <= added.lastBlock && added.firstBlock <= s.lastBlock)
      return "apart";
  }
  const first = segments[0].firstBlock;
  const last = segments[segments.length - 1].lastBlock;
  return added.lastBlock + 1 === first || last + 1 === added.firstBlock
    ? "joins"
    : "apart";
}

/** Where a new segment goes, and which adjacent pair to merge when that would
 * make five: the pair with the fewest rows, so segments stay balanced and a
 * merge rewrites indexes in proportion to what it combines. */
export function archiveSelectionPlan(
  current: ArchiveSelection | null,
  added: ArchiveSegment & { rows: number },
): {
  segments: (ArchiveSegment & { rows: number })[];
  merge: number | null;
} {
  const segments = [...(current?.segments ?? [])];
  const at = segments.findIndex((s) => s.firstBlock > added.lastBlock);
  const index = at === -1 ? segments.length : at;
  const before = segments[index - 1],
    after = segments[index];
  if (
    (before && before.lastBlock + 1 !== added.firstBlock) ||
    (after && added.lastBlock + 1 !== after.firstBlock)
  )
    throw new Error("Archive segment does not join the selection contiguously");
  segments.splice(index, 0, added);
  if (segments.length <= SEGMENTS) return { segments, merge: null };
  let merge = 0;
  for (let i = 1; i + 1 < segments.length; i++)
    if (
      segments[i].rows + segments[i + 1].rows <
      segments[merge].rows + segments[merge + 1].rows
    )
      merge = i;
  return { segments, merge };
}

export function archiveSelectionObject(
  selection: ArchiveSelection,
): ArchiveObject {
  const value = {
    version: 2 as const,
    network: selection.network,
    table: selection.table,
    segments: selection.segments.map((segment) => ({
      network: segment.network,
      table: segment.table,
      generation: segment.generation,
      firstBlock: segment.firstBlock,
      lastBlock: segment.lastBlock,
      blockManifest: segment.blockManifest,
      ...(segment.hashManifest ? { hashManifest: segment.hashManifest } : {}),
    })),
  };
  HistorySelectionSchema.parse(value);
  const bytes = json(value);
  if (bytes.byteLength > 16 * 1024)
    throw new Error("Archive selection exceeds its size budget");
  return {
    key: archiveSelectionKey(selection.network, selection.table),
    bytes,
  };
}
