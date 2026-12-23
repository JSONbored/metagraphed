// One call argument's bytes as the producer read them from its block
// (migration 0152). The server names what is missing (GET), and finds the hash
// from the bytes itself.
import { z } from "zod";

export const ChainBlobSyncSchema = z.strictObject({
  /** BLAKE2b-256 of the bytes, as the extrinsic's row names them. */
  blake2_256: z.string().regex(/^0x[0-9a-f]{64}$/),
  /** Standard base64 of the gzip of the bytes. */
  bytes_gzip: z.string().regex(/^[0-9A-Za-z+/]+={0,2}$/),
});
export type ChainBlobSync = z.infer<typeof ChainBlobSyncSchema>;
