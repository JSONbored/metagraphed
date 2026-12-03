import { createHash } from "node:crypto";
import { boundedInternalJson, internalJson } from "./internal-json.ts";
import { z } from "zod";
import { timingSafeEqual } from "./webhooks.ts";
import type { RetainedBlocksStore } from "./retained-blocks-store.ts";

const integer = z.number().int().nonnegative().safe();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const network = z.enum(["mainnet", "testnet"]);
const text = z.string().max(8192).nullable();
const number = z.number().int().safe().nullable();
const row = z.tuple([number, text, text, text, number, number, number, number]);
const source = z.strictObject({
  network,
  table: z.literal("blocks"),
  bucket: z.string().min(1).max(128),
  key: z.string().min(1).max(8192),
  etag: z.string().min(1).max(256),
  bytes: integer.min(1),
  rows: integer.min(1),
});
const Input = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("status"),
    network,
    after: integer.default(0),
    generation: hash.optional(),
  }),
  z.strictObject({ kind: z.literal("begin"), identity: hash, source }),
  z.strictObject({
    kind: z.literal("chunk"),
    identity: hash,
    start: integer,
    rows: z.array(row).min(1).max(4000),
  }),
  z.strictObject({
    kind: z.literal("publish"),
    network,
    table_uuid: z.string().uuid(),
    snapshot: z.string().regex(/^[0-9]+$/),
    sequence: integer,
    generated_at: integer,
    source_rows: integer,
    sources: z.array(hash).max(32768),
    coverage: z.string().max(8192).nullable(),
  }),
]);
export type RetainedBlocksSyncInput = z.infer<typeof Input>;
interface SyncEnv {
  RETAINED_BLOCKS_STORE?: RetainedBlocksStore;
  RETAINED_BLOCKS_SYNC_SECRET?: string;
}
const fail = (status: number, error: string) => internalJson({ error }, status);
export function retainedBlockDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function handleRetainedBlocksSync(
  request: Request,
  env: SyncEnv,
  now = Date.now(),
): Promise<Response> {
  if (!env.RETAINED_BLOCKS_SYNC_SECRET || !env.RETAINED_BLOCKS_STORE)
    return fail(503, "retained blocks sync is not provisioned");
  if (
    !timingSafeEqual(
      request.headers.get("x-retained-blocks-sync-token"),
      env.RETAINED_BLOCKS_SYNC_SECRET,
    )
  )
    return fail(401, "invalid retained blocks sync credential");
  if (request.method !== "POST")
    return fail(405, "retained blocks sync requires POST");
  const parsed = Input.safeParse(
    await boundedInternalJson(request, 1024 * 1024).catch(() => null),
  );
  if (!parsed.success) return fail(400, "invalid retained blocks sync request");
  try {
    return await env.RETAINED_BLOCKS_STORE.sync(parsed.data, now);
  } catch {
    return fail(
      503,
      "retained blocks sync failed; verify receipt before retrying",
    );
  }
}
