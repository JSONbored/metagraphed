// One runtime's metadata as the producer read it (migration 0149): the bytes
// state_getMetadata returned at the block the version went live at. The
// server names that block (GET), so the producer never chooses one.
import { z } from "zod";

export const RuntimeMetadataSyncSchema = z.strictObject({
  spec_version: z.int().min(0).max(2_147_483_647),
  block_number: z.int().min(0),
  block_hash: z.string().regex(/^0x[0-9a-f]{64}$/),
  /** Of the raw SCALE bytes, before compression. */
  metadata_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Standard base64 of the gzip of those bytes. */
  metadata_gzip: z.string().regex(/^[0-9A-Za-z+/]+={0,2}$/),
});
export type RuntimeMetadataSync = z.infer<typeof RuntimeMetadataSyncSchema>;
