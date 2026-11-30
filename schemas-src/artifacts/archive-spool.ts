import { z } from "zod";
import { CHAIN_FIREHOSE_TOPICS } from "../../src/chain-firehose-topics.ts";
import { HistoryObjectSchema } from "./history-generation.ts";

// The archive spool's own state files (src/archive-history-spool.ts), read back
// from its directory at every restart: a partition's checkpoint, the lowest
// sealed partition, the queued selection work and each table's selection.
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const network = z.enum(["mainnet", "testnet"]);
const table = z.enum(CHAIN_FIREHOSE_TOPICS);
const part = HistoryObjectSchema.extend({
  rowStart: count,
  rows: count.positive().max(65536),
  index: HistoryObjectSchema,
});
const tableState = z.strictObject({
  rows: count,
  parts: z.array(part),
  /** [block, first file row, rows, observed_at] */
  runs: z.array(z.tuple([count, count, count.positive(), count])),
});

export const ArchiveSavedPartitionSchema = z.strictObject({
  state: z.strictObject({
    version: z.literal(1),
    network,
    partition: count,
    partitionBlocks: count.positive(),
    firstBlock: count,
    lastBlock: count,
    next: count,
    tables: z.strictObject({
      blocks: tableState,
      extrinsics: tableState,
      chain_events: tableState,
      account_events: tableState,
    }),
  }),
  hashBytes: z.partialRecord(table, count),
});

/** One checkpoint's rows in a partition's account feed spill: its first row
 * and its row count (ADR 0031). */
export const ArchiveFeedCutSchema = z.tuple([count, count.positive()]);

/** What a sealed partition's account feed is built from (ADR 0031). */
export const ArchiveFeedSealSchema = z.strictObject({
  partition: count,
  segment: z.strictObject({
    network,
    table: z.literal("account_events"),
    generation: z.string().regex(/^[0-9a-f]{64}$/),
    firstBlock: count,
    lastBlock: count,
    blockManifest: HistoryObjectSchema,
    hashManifest: HistoryObjectSchema.optional(),
  }),
  sourceSnapshot: z.string().regex(/^[0-9]+$/),
  rows: count,
  sourceIdentity: z.string().regex(/^[0-9a-f]{64}$/),
});

export const ArchiveSealedSchema = z.strictObject({
  lowest: count,
  /** Absent in a spool sealed before the archive could grow upward. */
  highest: count.optional(),
});

const segment = z.strictObject({
  network,
  table,
  generation: z.string().regex(/^[0-9a-f]{64}$/),
  firstBlock: count,
  lastBlock: count,
  blockManifest: HistoryObjectSchema,
  hashManifest: HistoryObjectSchema.optional(),
  rows: count,
});

export const ArchiveSelectionStateSchema = z.strictObject({
  version: z.literal(2),
  network,
  table,
  segments: z.array(segment),
});

export const ArchivePendingSchema = z.strictObject({
  version: z.literal(1),
  work: z.array(z.strictObject({ table, segment, after: count })),
  lastSelect: z.partialRecord(table, count).optional(),
});
