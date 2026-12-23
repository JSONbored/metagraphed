// GET and POST /api/v1/internal/chain-blobs-sync: how a call argument too long
// for its row reaches the store (migration 0152). GET reads on through the
// extrinsics for such arguments, history and new blocks alike, and names those
// whose bytes are missing with the block and extrinsic to read them from; POST
// stores one. The private poller answers both with one loop, and authenticates
// with the state lanes' token.
//
// The bytes are taken only where their own BLAKE2b-256 is the hash a stored
// call names, so nothing else can be put here.
import { gunzipSync } from "node:zlib";
import { blake2b } from "@noble/hashes/blake2.js";
import { ChainBlobSyncSchema } from "../schemas-src/chain-blobs-sync.ts";
import { selectedChainBlobStore } from "./chain-core-blobs.ts";
import type { ChainBlobReceiver } from "./chain-blobs-receiver.ts";
import { timingSafeEqual } from "./webhooks.ts";

/** A block's body is at most 5 MB on Finney, so an argument is less. Runtime
 * code is compressed already: its gzip in base64 is a third longer. */
export const CHAIN_BLOB_MAX_RAW_BYTES = 8_000_000;
export const CHAIN_BLOB_MAX_BODY_BYTES = 11_000_000;
/** Blocks one GET reads for long arguments: about a second's work. */
export const CHAIN_BLOB_SCAN_BLOCKS = 2_000;
export const CHAIN_BLOB_LIST = 50;
const TOKEN_HEADER = "x-state-snapshot-sync-token";

interface SyncEnv {
  STATE_SNAPSHOT_SYNC_SECRET?: string;
  CHAIN_BLOB_STORE?: unknown;
}

/** The posted bytes and their hash, or the refusal to answer with. */
function admit(
  text: string,
): { hash: Uint8Array; bytes: Uint8Array } | [number, string] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return [400, "body must be JSON"];
  }
  const parsed = ChainBlobSyncSchema.safeParse(body);
  if (!parsed.success) return [400, "body must be one argument's bytes"];
  let bytes: Buffer;
  try {
    bytes = gunzipSync(Buffer.from(parsed.data.bytes_gzip, "base64"), {
      maxOutputLength: CHAIN_BLOB_MAX_RAW_BYTES,
    });
  } catch (error) {
    return error instanceof RangeError
      ? [413, "the bytes exceed the limit"]
      : [400, "bytes_gzip must be gzip"];
  }
  const hash = blake2b(bytes, { dkLen: 32 });
  if (`0x${Buffer.from(hash).toString("hex")}` !== parsed.data.blake2_256)
    return [400, "blake2_256 does not match the bytes"];
  return { hash, bytes };
}

export async function handleChainBlobsSync(
  request: Request,
  env: SyncEnv,
  deps: { onError?: (error: unknown) => Promise<unknown> } = {},
): Promise<Response> {
  const fail = (status: number, error: string) =>
    Response.json({ error }, { status });
  const report = async (error: unknown) => {
    await deps.onError?.(error).catch(() => {});
  };
  if (!env.STATE_SNAPSHOT_SYNC_SECRET)
    return fail(503, "chain blob sync is not provisioned");
  if (
    !timingSafeEqual(
      request.headers.get(TOKEN_HEADER),
      env.STATE_SNAPSHOT_SYNC_SECRET,
    )
  )
    return fail(401, `provide a valid ${TOKEN_HEADER} header`);
  if (request.method !== "GET" && request.method !== "POST")
    return fail(405, "GET what is missing, or POST one argument's bytes");
  let store: ReturnType<typeof selectedChainBlobStore>;
  try {
    store = selectedChainBlobStore(env);
  } catch (error) {
    await report(error);
    return fail(503, "chain blob store is misconfigured");
  }
  if (!store) return fail(503, "chain blob store is unavailable");

  try {
    if (request.method === "GET") {
      const scan = await store.scan(CHAIN_BLOB_SCAN_BLOCKS);
      return Response.json(
        { ok: true, ...scan, missing: await store.missing(CHAIN_BLOB_LIST) },
        { headers: { "cache-control": "no-store" } },
      );
    }
    const length = request.headers.get("content-length");
    if (
      length !== null &&
      (!/^\d+$/.test(length) || Number(length) > CHAIN_BLOB_MAX_BODY_BYTES)
    )
      return fail(413, "body exceeds the byte limit");
    const text = await request.text().catch(() => null);
    if (text === null) return fail(400, "body must be one argument's bytes");
    if (Buffer.byteLength(text) > CHAIN_BLOB_MAX_BODY_BYTES)
      return fail(413, "body exceeds the byte limit");
    const admitted = admit(text);
    if (Array.isArray(admitted)) return fail(...admitted);
    const outcome = await store.write(admitted.hash, admitted.bytes);
    if (outcome === "unknown")
      return fail(409, "no stored call names those bytes");
    return Response.json(
      outcome === "written"
        ? { ok: true, written: 1 }
        : { ok: true, written: 0, already_applied: true },
    );
  } catch (error) {
    await report(error);
    return fail(503, "the bytes were not stored or read; retry");
  }
}

/** What the native process binds for the data role's route. */
export const chainBlobReceiver: ChainBlobReceiver = Object.freeze({
  receive: (
    request: Request,
    env: unknown,
    deps: { onError?: (error: unknown) => Promise<unknown> },
  ) => handleChainBlobsSync(request, env as SyncEnv, deps),
});
