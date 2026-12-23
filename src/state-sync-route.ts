// POST /api/v1/internal/state-sync/{family}: the write path for a producer's
// pass over one family of chain state at one finalized block
// (schemas-src/state-sync.ts, src/state-sync-store.ts). The private poller's
// state lanes post each chunk of a pass; the route is the family's only
// writer. It shares the state-snapshot route's token: both are the same
// producer's state lanes.
import {
  failedRule,
  STATE_SYNC_FAMILIES,
  StateSyncSchema,
  type StateSyncFamily,
} from "../schemas-src/state-sync.ts";
import {
  isStateHistoryFamily,
  parseStateHistory,
  STATE_HISTORY_SCOPED,
  StateHistoryScope,
} from "../schemas-src/state-history.ts";
import {
  asHistoryWriter,
  isStateHistory,
  STATE_HISTORY_BUCKET,
  STATE_HISTORY_BUSY_RETRY_SECONDS,
  STATE_HISTORY_RATE_CEILING,
  STATE_HISTORY_RATE_RETRY_SECONDS,
  STATE_SYNC_BUCKET,
  STATE_SYNC_RATE_LIMIT,
  stateHistoryDatabaseBytes,
  type StateHistoryEnv,
  type StateHistoryLimits,
  stateHistoryLimits,
} from "./state-history.ts";
import {
  STATE_SYNC_BUSY,
  STATE_SYNC_CONFLICT,
  STATE_SYNC_INVALID,
  STATE_SYNC_STALE,
  selectedStateSyncStore,
  type StateHistoryReceipt,
  type StateSyncReceipt,
  type StateSyncStore,
} from "./state-sync-store.ts";
import { timingSafeEqual } from "./webhooks.ts";
import { resolveClientIp } from "../workers/config.ts";

/** Room for the largest chunk a producer sends (a metagraph group of
 * subnets, a range of 25,000 balances) several times over. */
export const STATE_SYNC_MAX_BYTES = 16_000_000;
/** The one path under the route that names no family and is only read. */
const REGISTRATIONS = "subnet-registrations";
const TOKEN_HEADER = "x-state-snapshot-sync-token";
const PATH = /^\/api\/v1\/internal\/state-sync\/([a-z-]+)$/;

interface SyncLimiter {
  limit(options: { key: string; cost?: number }): Promise<{ success: boolean }>;
}
interface SyncEnv extends StateHistoryEnv {
  STATE_SNAPSHOT_SYNC_SECRET?: string;
  STATE_SYNC_STORE?: unknown;
  INTERNAL_SYNC_RATE_LIMITER?: SyncLimiter;
  STATE_HISTORY_RATE_LIMITER?: SyncLimiter;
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
    [STATE_SYNC_BUSY, 429],
  ] as const)
    if (error.message.startsWith(`${kind}: `))
      return [status, error.message.slice(kind.length + 2)];
  return null;
}

/** A 429 naming the bucket's numbers, or null when the post may go on. Taken
 * here rather than in the api's proxy, which holds no token and so cannot
 * tell a history post from a claim to be one. */
async function rateLimited(
  request: Request,
  env: SyncEnv,
  history: StateHistoryLimits | null,
): Promise<Response | null> {
  const client = resolveClientIp(request);
  const verdict = history
    ? await env.STATE_HISTORY_RATE_LIMITER?.limit({
        key: `${STATE_HISTORY_BUCKET}:${client}`,
        cost: history.postCost,
      })
    : await env.INTERNAL_SYNC_RATE_LIMITER?.limit({
        key: `${STATE_SYNC_BUCKET}:${client}`,
      });
  if (verdict?.success !== false) return null;
  const { windowSeconds } = history
    ? STATE_HISTORY_RATE_CEILING
    : STATE_SYNC_RATE_LIMIT;
  const limit = history ? history.postsPerMinute : STATE_SYNC_RATE_LIMIT.limit;
  return Response.json(
    {
      error: "too many state sync requests from this client",
      code: history
        ? "state_history_rate_limited"
        : "internal_sync_rate_limited",
    },
    {
      status: 429,
      headers: {
        "retry-after": String(
          history ? STATE_HISTORY_RATE_RETRY_SECONDS : windowSeconds,
        ),
        "x-ratelimit-limit": String(limit),
        "x-ratelimit-policy": `${limit};w=${windowSeconds}`,
        "x-ratelimit-remaining": "0",
      },
    },
  );
}

const fail = (status: number, error: string, code?: string) =>
  Response.json({ error, ...(code ? { code } : {}) }, { status });

/** Why a request may not reach its family at all, or null. */
function denied(
  request: Request,
  env: SyncEnv,
  family: string,
): Response | null {
  const known =
    isFamily(family) ||
    isStateHistoryFamily(family) ||
    (family === REGISTRATIONS && request.method === "GET");
  if (!known) return fail(404, "unknown state sync family");
  if (!env.STATE_SNAPSHOT_SYNC_SECRET)
    return fail(503, "state sync is not provisioned");
  if (
    !timingSafeEqual(
      request.headers.get(TOKEN_HEADER),
      env.STATE_SNAPSHOT_SYNC_SECRET,
    )
  )
    return fail(401, `provide a valid ${TOKEN_HEADER} header`);
  return null;
}

/** A post's JSON, or the refusal its body earns. */
async function jsonBody(
  request: Request,
): Promise<{ body: unknown } | { refused: Response }> {
  const text = await boundedText(request);
  if (text === 413)
    return { refused: fail(413, "state sync body exceeds the byte limit") };
  if (typeof text !== "string")
    return {
      refused: fail(400, "body must be one complete state sync chunk"),
    };
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { refused: fail(400, "body must be JSON") };
  }
}

/** A history chunk that gave way: the same one succeeds later. */
const busy = (error: string) =>
  Response.json(
    { error, code: "state_history_busy" },
    {
      status: 429,
      headers: { "retry-after": String(STATE_HISTORY_BUSY_RETRY_SECONDS) },
    },
  );

/** One history write, inside the size and the share history may take. */
async function writeHistory<Receipt>(
  store: StateSyncStore,
  limits: StateHistoryLimits,
  write: () => Promise<Receipt>,
): Promise<Receipt | Response> {
  const bytes = await stateHistoryDatabaseBytes(store, Date.now());
  if (bytes > limits.maxBytes)
    return fail(
      507,
      `the database holds ${bytes} bytes, past the ${limits.maxBytes} history may fill; stop posting history`,
      "state_history_storage_full",
    );
  return (
    (await asHistoryWriter(store, limits.maxWriters, write)) ??
    busy("other history chunks are being written")
  );
}

type Write = (
  store: StateSyncStore,
) => Promise<StateSyncReceipt | StateHistoryReceipt>;

/** The write a live body asks for: a pass, or one of the two families'
 * own historical modes. Otherwise the first path and rule it failed. */
function liveWrite(family: string, body: unknown): Write | string {
  const parsed = StateSyncSchema.safeParse(body);
  if (!parsed.success) return failedRule(parsed.error);
  if (parsed.data.family !== family) return `family: expected ${family}`;
  return (store) => store.write(parsed.data);
}

/** The write a walk's body asks for (schemas-src/state-history.ts), or the
 * first path and rule it failed. Null when the walk does not write the
 * family. */
function historyWrite(family: string, body: unknown): Write | string | null {
  const read = parseStateHistory(family, body);
  if (!read) return null;
  if ("failed" in read) return read.failed;
  const { post } = read;
  return (store) => {
    if (!store.writeHistory) throw new TypeError("The store writes no history");
    return store.writeHistory(post);
  };
}

/** Which subnet each netuid was, by block, for the producer to cut its ranges
 * at. */
async function subnetRegistrations(
  env: SyncEnv,
  deps: { onError?: (error: unknown) => Promise<unknown> },
): Promise<Response> {
  try {
    const store = selectedStateSyncStore(env);
    if (!store?.registrations)
      return fail(503, "subnet registrations are unavailable");
    return Response.json(
      { ok: true, ...(await store.registrations()) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    await deps.onError?.(error).catch(() => {});
    return fail(503, "subnet registrations are unavailable");
  }
}

/** What the walk has landed of a family, for the producer to resume from. */
async function historyCoverage(
  request: Request,
  env: SyncEnv,
  family: string,
  deps: { onError?: (error: unknown) => Promise<unknown> },
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const after = query.get("after") ?? "-1";
  const scope = query.get("scope") ?? "";
  // As a post names it, so a scope no post could carry never reaches the store.
  const scoped = STATE_HISTORY_SCOPED.has(family)
    ? StateHistoryScope.safeParse(scope).success
    : scope === "";
  if (!/^(-1|[0-9]{1,15})$/.test(after) || !scoped)
    return fail(
      400,
      "expected after=<block>, and scope=<Pallet.Item> for storage",
    );
  try {
    const store = selectedStateSyncStore(env);
    if (!store?.history) return fail(503, "state history is unavailable");
    return Response.json(
      { ok: true, ...(await store.history(family, scope, Number(after))) },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    await deps.onError?.(error).catch(() => {});
    return fail(503, "state history is unavailable");
  }
}

export async function handleStateSync(
  request: Request,
  env: SyncEnv,
  family: string,
  deps: { onError?: (error: unknown) => Promise<unknown> } = {},
): Promise<Response> {
  const denial = denied(request, env, family);
  if (denial) return (await rateLimited(request, env, null)) ?? denial;
  if (request.method === "GET") {
    const limited = await rateLimited(request, env, null);
    if (limited) return limited;
    if (family === REGISTRATIONS) return subnetRegistrations(env, deps);
    if (isStateHistoryFamily(family))
      return historyCoverage(request, env, family, deps);
    if (family !== "subnets")
      return fail(405, "only subnets and the history families can be read");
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
  const read = await jsonBody(request);
  let history: StateHistoryLimits | null = null;
  if ("body" in read && isStateHistory(read.body))
    try {
      history = stateHistoryLimits(env);
    } catch (error) {
      await deps.onError?.(error).catch(() => {});
      return fail(503, "state history settings are invalid");
    }
  const limited = await rateLimited(request, env, history);
  if (limited) return limited;
  if ("refused" in read) return read.refused;
  const write = history
    ? (historyWrite(family, read.body) ?? liveWrite(family, read.body))
    : liveWrite(family, read.body);
  if (typeof write === "string")
    return fail(400, `body must be one complete ${family} chunk (${write})`);
  let store;
  try {
    store = selectedStateSyncStore(env);
  } catch (error) {
    await deps.onError?.(error).catch(() => {});
    return fail(503, "state sync store is misconfigured");
  }
  if (!store) return fail(503, "state sync store is unavailable");
  try {
    const landing = store;
    const receipt = history
      ? await writeHistory(landing, history, () => write(landing))
      : await write(landing);
    if (receipt instanceof Response) return receipt;
    return Response.json({ ok: true, ...receipt });
  } catch (error) {
    const refused = refusal(error);
    if (refused?.[0] === 429) return busy(refused[1]);
    // Any other refusal never succeeds on retry of the same chunk: say why.
    if (refused) return fail(refused[0], refused[1]);
    await deps.onError?.(error).catch(() => {});
    return fail(503, "state sync chunk was not written; retry the same chunk");
  }
}
