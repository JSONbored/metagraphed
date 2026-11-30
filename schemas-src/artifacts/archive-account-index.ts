import { z } from "zod";
import { HistoryObjectSchema } from "./history-generation.ts";

// The archive's account index (ADR 0031): which sealed partitions hold an
// account feed, and per group of 16 partitions a Bloom filter over each
// partition's distinct feed keys, split by the key's first byte.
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

export type ArchiveAccountBloom = z.infer<typeof ArchiveAccountBloomSchema>;
export type ArchiveAccountGroup = z.infer<typeof ArchiveAccountGroupSchema>;
export type ArchiveAccountIndex = z.infer<typeof ArchiveAccountIndexSchema>;
export type ArchiveBloomGroupState = z.infer<
  typeof ArchiveBloomGroupStateSchema
>;
