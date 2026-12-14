// POST /api/v1/internal/state-sync/{family}: the write path for a producer's
// pass over one family of chain state at one finalized block
// (schemas-src/state-sync.ts, src/state-sync-store.ts). The private poller's
// state lanes post each chunk of a pass; the route is the family's only
// writer. It shares the state-snapshot route's token: both are the same
// producer's state lanes.
import {
  STATE_SYNC_FAMILIES,
  StateSyncSchema,
  type StateSyncFamily,
} from "../schemas-src/state-sync.ts";
import {
  STATE_SYNC_CONFLICT,
  STATE_SYNC_INVALID,
  STATE_SYNC_STALE,
  selectedStateSyncStore,
} from "./state-sync-store.ts";
import { timingSafeEqual } from "./webhooks.ts";

/** Room for the largest chunk a producer sends (a metagraph group of
 * subnets, a range of 25,000 balances) several times over. */
export const STATE_SYNC_MAX_BYTES = 16_000_000;
const TOKEN_HEADER = "x-state-snapshot-sync-token";
const PATH = /^\/api\/v1\/internal\/state-sync\/([a-z-]+)$/;

interface SyncEnv {
  STATE_SNAPSHOT_SYNC_SECRET?: string;
  STATE_SYNC_STORE?: unknown;
}

/** The family a path names, or null when it is not this route's. */
export function stateSyncFamily(pathname: string): string | null {
  return PATH.exec(pathname)?.[1] ?? null;
}

function isFamily(value: string): value is StateSyncFamily {
  return (STATE_SYNC_FAMILIES as readonly string[]).includes(value);
}

async function boundedText(request: Request): Promise<string | number> {
  const length = request.headers.get("content-length");
  if (
    length !== null &&
    (!/^\d+$/.test(length) || Number(length) > STATE_SYNC_MAX_BYTES)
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
      if (bytes > STATE_SYNC_MAX_BYTES) {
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

/** The status a store's refusal answers with, or null for a fault. */
function refusal(error: unknown): [number, string] | null {
  if (!(error instanceof Error)) return null;
  for (const [kind, status] of [
    [STATE_SYNC_INVALID, 400],
    [STATE_SYNC_STALE, 409],
    [STATE_SYNC_CONFLICT, 409],
  ] as const)
    if (error.message.startsWith(`${kind}: `))
      return [status, error.message.slice(kind.length + 2)];
  return null;
}

export async function handleStateSync(
  request: Request,
  env: SyncEnv,
  family: string,
  deps: { onError?: (error: unknown) => Promise<unknown> } = {},
): Promise<Response> {
  const fail = (status: number, error: string) =>
    Response.json({ error }, { status });
  if (!isFamily(family)) return fail(404, "unknown state sync family");
  if (!env.STATE_SNAPSHOT_SYNC_SECRET)
    return fail(503, "state sync is not provisioned");
  if (
    !timingSafeEqual(
      request.headers.get(TOKEN_HEADER),
      env.STATE_SNAPSHOT_SYNC_SECRET,
    )
  )
    return fail(401, `provide a valid ${TOKEN_HEADER} header`);
  if (request.method === "GET") {
    if (family !== "subnets") return fail(405, "only subnets has a plan");
    try {
      const store = selectedStateSyncStore(env);
      if (!store?.subnetBoundaries) return fail(503, "planner unavailable");
      return Response.json(
        { ok: true, plan: await store.subnetBoundaries() },
        { headers: { "cache-control": "no-store" } },
      );
    } catch (error) {
      await deps.onError?.(error).catch(() => {});
      return fail(503, "subnet change blocks unavailable");
    }
  }
  const text = await boundedText(request);
  if (text === 413) return fail(413, "state sync body exceeds the byte limit");
  if (typeof text !== "string")
    return fail(400, "body must be one complete state sync chunk");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return fail(400, "body must be JSON");
  }
  const parsed = StateSyncSchema.safeParse(body);
  if (!parsed.success || parsed.data.family !== family)
    return fail(400, `body must be one complete ${family} chunk`);
  let store;
  try {
    store = selectedStateSyncStore(env);
  } catch (error) {
    await deps.onError?.(error).catch(() => {});
    return fail(503, "state sync store is misconfigured");
  }
  if (!store) return fail(503, "state sync store is unavailable");
  try {
    return Response.json({ ok: true, ...(await store.write(parsed.data)) });
  } catch (error) {
    // A refusal never succeeds on retry of the same chunk: say why.
    const refused = refusal(error);
    if (refused) return fail(refused[0], refused[1]);
    await deps.onError?.(error).catch(() => {});
    return fail(503, "state sync chunk was not written; retry the same chunk");
  }
}
