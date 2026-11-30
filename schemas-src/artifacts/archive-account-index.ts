import { z } from "zod";
import { HistoryObjectSchema } from "./history-generation.ts";

// The archive's account index (ADR 0032): which sealed partitions hold
// account postings, and per group of 16 partitions a Bloom filter over each
// partition's posting tokens, split by the token's first byte.
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const network = z.enum(["mainnet", "testnet"]);
const prefix = z.string().regex(/^[0-9a-f]{2}$/);
const filter = z.strictObject({
  bits: count.positive().max(2 ** 31),
  filter: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/),
});

/** One (group, prefix byte): each partition's filter for keys starting so. */
export const ArchiveAccountBloomSchema = z.strictObject({
  version: z.literal(1),
  network,
  group: count,
  prefix,
  partitions: z.array(filter.extend({ partition: count })).max(16),
});

/** A spool's own record of one group: each partition's filter per prefix. */
export const ArchiveBloomGroupStateSchema = z.record(
  z.string().regex(/^[0-9]+$/),
  z.record(prefix, filter),
);

/** A group's 256 Bloom objects, in prefix order. */
export const ArchiveAccountGroupSchema = z.strictObject({
  version: z.literal(1),
  network,
  group: count,
  partitions: z.array(count).max(16),
  prefixes: z.array(HistoryObjectSchema).length(256),
});

/** Every partition with a published feed, and every Bloom group. */
export const ArchiveAccountIndexSchema = z.strictObject({
  version: z.literal(1),
  network,
  partitions: z.array(
    z.strictObject({
      partition: count,
      firstBlock: count,
      lastBlock: count,
      manifest: HistoryObjectSchema,
    }),
  ),
  groups: z.array(
    z.strictObject({ group: count, manifest: HistoryObjectSchema }),
  ),
});

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

/** One account's totals for one (kind, subnet) in one partition (ADR 0032):
 * kind, netuid, count, first and last block, first and last time, TAO and
 * alpha sums. */
export const ArchiveAccountPostingTotalSchema = z.tuple([
  z.string().nullable(),
  count.nullable(),
  count.positive(),
  count,
  count,
  count,
  count,
  z.number().nullable(),
  z.number().nullable(),
]);

/** One postings shard: [token, row-group deltas, totals], tokens ascending. */
export const ArchiveAccountPostingShardSchema = z.array(
  z.tuple([hex64, z.array(count), z.array(ArchiveAccountPostingTotalSchema)]),
);

/** A sealed partition's postings: its parts (whose row groups the postings
 * name), its packed shards and each shard's end offset. */
export const ArchiveAccountPostingsSchema = z.strictObject({
  /** 2 adds the (account, kind) and (kind, subnet) tokens. */
  version: z.union([z.literal(1), z.literal(2)]),
  network,
  partition: count,
  generation: hex64,
  firstBlock: count,
  lastBlock: count,
  rows: count,
  sourceIdentity: hex64,
  parts: z
    .array(
      HistoryObjectSchema.extend({
        rowStart: count,
        rows: count.positive().max(65536),
        index: HistoryObjectSchema,
      }),
    )
    .max(4096),
  pack: HistoryObjectSchema,
  offsets: z.array(count).length(4097),
});

export type ArchiveAccountBloom = z.infer<typeof ArchiveAccountBloomSchema>;
export type ArchiveAccountGroup = z.infer<typeof ArchiveAccountGroupSchema>;
export type ArchiveAccountIndex = z.infer<typeof ArchiveAccountIndexSchema>;
export type ArchiveBloomGroupState = z.infer<
  typeof ArchiveBloomGroupStateSchema
>;
export type ArchiveAccountPostingTotal = z.infer<
  typeof ArchiveAccountPostingTotalSchema
>;
export type ArchiveAccountPostings = z.infer<
  typeof ArchiveAccountPostingsSchema
>;
