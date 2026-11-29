// POST /api/v1/internal/state-snapshot-sync/{family}: the write path for a
// producer's complete read of one storage family (schemas-src/state-snapshot.ts),
// replacing what the family's tables held. The private poller posts one
// snapshot per family per pass; the route is the family's only writer.
import {
  STATE_SNAPSHOT_FAMILIES,
  StateSnapshotSchema,
  type StateSnapshotFamily,
} from "../schemas-src/state-snapshot.ts";
import {
  STATE_SNAPSHOT_STALE,
  selectedStateSnapshotStore,
} from "./state-snapshot-store.ts";
import { timingSafeEqual } from "./webhooks.ts";

/** Room for the largest family (about 33,000 dividend rows) several times over. */
export const STATE_SNAPSHOT_MAX_BYTES = 16_000_000;
const TOKEN_HEADER = "x-state-snapshot-sync-token";
const PATH = /^\/api\/v1\/internal\/state-snapshot-sync\/([a-z-]+)$/;

interface SyncEnv {
  STATE_SNAPSHOT_SYNC_SECRET?: string;
  STATE_SNAPSHOT_STORE?: unknown;
}

/** The family a path names, or null when it is not this route's. */
export function stateSnapshotFamily(pathname: string): string | null {
  return PATH.exec(pathname)?.[1] ?? null;
}

function isFamily(value: string): value is StateSnapshotFamily {
  return (STATE_SNAPSHOT_FAMILIES as readonly string[]).includes(value);
}

async function boundedText(request: Request): Promise<string | number> {
  const length = request.headers.get("content-length");
  if (
    length !== null &&
    (!/^\d+$/.test(length) || Number(length) > STATE_SNAPSHOT_MAX_BYTES)
  )
    return 413;
  if (!request.body) return 400;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > STATE_SNAPSHOT_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return 413;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch {
    return 400;
  } finally {
    reader.releaseLock();
  }
}

export async function handleStateSnapshotSync(
  request: Request,
  env: SyncEnv,
  family: string,
  deps: { onError?: (error: unknown) => Promise<unknown> } = {},
): Promise<Response> {
  const fail = (status: number, error: string) =>
    Response.json({ error }, { status });
  if (!isFamily(family)) return fail(404, "unknown state snapshot family");
  if (!env.STATE_SNAPSHOT_SYNC_SECRET)
    return fail(503, "state snapshot sync is not provisioned");
  if (
    !timingSafeEqual(
      request.headers.get(TOKEN_HEADER),
      env.STATE_SNAPSHOT_SYNC_SECRET,
    )
  )
    return fail(401, `provide a valid ${TOKEN_HEADER} header`);
  const text = await boundedText(request);
  if (text === 413) return fail(413, "state snapshot exceeds the byte limit");
  if (typeof text !== "string")
    return fail(400, "body must be one complete state snapshot");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(400, "body must be JSON");
  }
  const parsed = StateSnapshotSchema.safeParse(body);
  if (!parsed.success || parsed.data.family !== family)
    return fail(400, `body must be one complete ${family} snapshot`);
  let store;
  try {
    store = selectedStateSnapshotStore(env);
  } catch (error) {
    await deps.onError?.(error).catch(() => {});
    return fail(503, "state snapshot store is misconfigured");
  }
  if (!store) return fail(503, "state snapshot store is unavailable");
  try {
    return Response.json({ ok: true, ...(await store.replace(parsed.data)) });
  } catch (error) {
    // An older read than the stored one never succeeds on retry: say so.
    if (
      error instanceof Error &&
      error.message.startsWith(STATE_SNAPSHOT_STALE)
    )
      return fail(409, `${family} already holds a newer read`);
    await deps.onError?.(error).catch(() => {});
    return fail(503, "state snapshot was not written; retry the same read");
  }
}
