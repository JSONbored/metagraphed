// GET and POST /api/v1/internal/chain-blobs-sync: how a call argument too long
// for its row reaches the store (migration 0152). GET reads on through the
// extrinsics for such arguments, history and new blocks alike, and names those
// whose bytes are missing with the block and extrinsic to read them from; POST
// takes one argument's bytes, gzipped, as its body. The private poller answers
// both with one loop, and authenticates with the state lanes' token.
//
// The bytes are kept only where their own BLAKE2b-256 is the hash a stored call
// names, so nothing else can be put here, and none is claimed for them.
import { gunzipSync } from "node:zlib";
import { blake2b } from "@noble/hashes/blake2.js";
import { selectedChainBlobStore } from "./chain-core-blobs.ts";
import type { ChainBlobReceiver } from "./chain-blobs-receiver.ts";
import { timingSafeEqual } from "./webhooks.ts";

/** Subtensor's blocks hold at most 10 MiB, three quarters of it for calls. */
export const CHAIN_BLOB_MAX_RAW_BYTES = 10_485_760;
/** What the service takes in one request, which such a call's bytes fit even
 * where gzip saves nothing. */
export const CHAIN_BLOB_MAX_BODY_BYTES = 8_388_608;
/** One GET reads slices of this many blocks for about this long, and commits
 * each, so one slow slice costs no other. */
export const CHAIN_BLOB_SCAN_BLOCKS = 200;
export const CHAIN_BLOB_SCAN_MS = 3_000;
export const CHAIN_BLOB_LIST = 50;
/** The most a producer may ask for beside those: it reads 64,000 bytes of an
 * answer, and one entry takes about 260. */
export const CHAIN_BLOB_LIST_MORE = 150;
const TOKEN_HEADER = "x-state-snapshot-sync-token";

interface SyncEnv {
  STATE_SNAPSHOT_SYNC_SECRET?: string;
  CHAIN_BLOB_STORE?: unknown;
}

/** The posted bytes, or the refusal to answer with. */
function unpacked(body: ArrayBuffer): Buffer | [number, string] {
  if (body.byteLength > CHAIN_BLOB_MAX_BODY_BYTES)
    return [413, "body exceeds the byte limit"];
  try {
    return gunzipSync(body, { maxOutputLength: CHAIN_BLOB_MAX_RAW_BYTES });
  } catch (error) {
    return error instanceof RangeError
      ? [413, "the bytes exceed the limit"]
      : [400, "body must be one argument's bytes, gzipped"];
  }
}

export async function handleChainBlobsSync(
  request: Request,
  env: SyncEnv,
  deps: {
    onError?: (error: unknown) => Promise<unknown>;
    now?: () => number;
  } = {},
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
      // `more`: how many of the list the producer cannot use, so that they
      // never fill it and hide the rest.
      const more = new URL(request.url).searchParams.get("more") ?? "0";
      if (!/^\d{1,4}$/.test(more) || Number(more) > CHAIN_BLOB_LIST_MORE)
        return fail(400, `more must be 0 to ${CHAIN_BLOB_LIST_MORE}`);
      const now = deps.now ?? Date.now;
      const until = now() + CHAIN_BLOB_SCAN_MS;
      let scan = await store.scan(CHAIN_BLOB_SCAN_BLOCKS);
      while (scan.scanned_through < scan.complete_through && now() < until) {
        const next = await store.scan(CHAIN_BLOB_SCAN_BLOCKS);
        const still = next.scanned_through === scan.scanned_through;
        scan = next;
        if (still) break;
      }
      return Response.json(
        {
          ok: true,
          ...scan,
          missing: await store.missing(CHAIN_BLOB_LIST + Number(more)),
        },
        { headers: { "cache-control": "no-store" } },
      );
    }
    const length = request.headers.get("content-length");
    if (
      length !== null &&
      (!/^\d+$/.test(length) || Number(length) > CHAIN_BLOB_MAX_BODY_BYTES)
    )
      return fail(413, "body exceeds the byte limit");
    const body = await request.arrayBuffer().catch(() => null);
    if (body === null) return fail(400, "body could not be read");
    const bytes = unpacked(body);
    if (Array.isArray(bytes)) return fail(...bytes);
    const outcome = await store.write(blake2b(bytes, { dkLen: 32 }), bytes);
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
