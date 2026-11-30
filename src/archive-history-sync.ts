// /api/v1/internal/archive-sync/{head,blocks}: the producer's path into the
// archive tier (ADR 0030). GET head names the partition and block the producer
// must send next; POST blocks takes up to 16 of them, ascending and
// contiguous, in the chain-detail payload's shape. The route is unprovisioned
// without its secret, a spool directory, an origin and the archive's top block.
import { join } from "node:path";
import { parseChainDetailSync } from "./chain-detail-sync-payload.ts";
import {
  SyncBodyEncodingError,
  readChainDetailSyncBody,
} from "./chain-detail-sync-body.ts";
import { DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import {
  ArchiveOrderError,
  archiveBlockRows,
} from "./archive-history-sealer.ts";
import {
  ArchiveSpool,
  ArchiveSpoolFullError,
} from "./archive-history-spool.ts";
import { historyOriginBucket } from "./archive-history-origin.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { timingSafeEqual } from "./webhooks.ts";

const TOKEN_HEADER = "x-archive-sync-token";
const PATH = /^\/api\/v1\/internal\/archive-sync\/(head|blocks)$/;

export interface ArchiveSyncEnv {
  /** "on" builds each sealed partition's account feed (the account index). */
  ARCHIVE_ACCOUNT_FEEDS?: string;
  ARCHIVE_SYNC_SECRET?: string;
  ARCHIVE_SPOOL_DIR?: string;
  ARCHIVE_HISTORY_ENDPOINT?: string;
  ARCHIVE_HISTORY_HOSTNAME?: string;
  ARCHIVE_THROUGH_BLOCK?: string;
}

/** The action a path names, or null when it is not this route's. */
export function archiveSyncAction(pathname: string): "head" | "blocks" | null {
  return (PATH.exec(pathname)?.[1] as "head" | "blocks" | undefined) ?? null;
}

let spools = new Map<
  string,
  { spool: ArchiveSpool; queue: Promise<unknown> }
>();
registerModuleStateReset("src/archive-history-sync.ts", () => {
  spools = new Map();
});

function spoolFor(env: ArchiveSyncEnv) {
  const through = Number(env.ARCHIVE_THROUGH_BLOCK);
  if (
    !env.ARCHIVE_SPOOL_DIR ||
    !env.ARCHIVE_HISTORY_ENDPOINT ||
    !Number.isSafeInteger(through) ||
    through < 0
  )
    return null;
  const accountFeeds = env.ARCHIVE_ACCOUNT_FEEDS === "on";
  const key = `${env.ARCHIVE_SPOOL_DIR}\u0000${through}\u0000${accountFeeds}`;
  let entry = spools.get(key);
  if (!entry) {
    entry = {
      spool: new ArchiveSpool({
        dir: join(env.ARCHIVE_SPOOL_DIR),
        network: DEFAULT_CHAIN_NETWORK,
        throughBlock: through,
        accountFeeds,
        origin: historyOriginBucket({
          origin: env.ARCHIVE_HISTORY_ENDPOINT,
          host: env.ARCHIVE_HISTORY_HOSTNAME || undefined,
        }),
      }),
      queue: Promise.resolve(),
    };
    spools.set(key, entry);
  }
  return entry;
}

/** One request at a time per spool: the partition's state is a file. */
function serialized<T>(
  entry: { queue: Promise<unknown> },
  task: () => Promise<T>,
): Promise<T> {
  const run = entry.queue.then(task, task);
  entry.queue = run.catch(() => {});
  return run;
}

const HASH = /^0x[0-9a-f]{64}$/i;
const SS58 = /^[1-9A-HJ-NP-Za-km-z]{46,48}$/;

/** The header's parent hash and author, which the archive keeps and the live
 * chain-detail rows do not: carried from the payload when well formed. */
export function withHeaderFields(
  blockRows: Record<string, unknown>[],
  body: unknown,
) {
  const raw = new Map<number, Record<string, unknown>>();
  for (const block of (body as { blocks?: unknown[] }).blocks ?? [])
    if (block && typeof block === "object")
      raw.set(
        Number((block as Record<string, unknown>).block_number),
        block as Record<string, unknown>,
      );
  for (const row of blockRows) {
    const header = raw.get(Number(row.block_number));
    const parent = header?.parent_hash;
    const author = header?.author;
    row.parent_hash =
      typeof parent === "string" && HASH.test(parent)
        ? parent.toLowerCase()
        : null;
    row.author =
      typeof author === "string" && SS58.test(author) ? author : null;
  }
}

const reply = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export async function handleArchiveSync(
  request: Request,
  env: ArchiveSyncEnv,
  action: "head" | "blocks",
  options: { onError?: (error: unknown) => unknown } = {},
): Promise<Response> {
  const secret = env.ARCHIVE_SYNC_SECRET;
  const entry = spoolFor(env);
  if (!secret || !entry)
    return reply({ error: "the archive tier is not provisioned" }, 503);
  if (!timingSafeEqual(request.headers.get(TOKEN_HEADER) ?? "", secret))
    return reply({ error: "unauthorized" }, 401);
  const { spool } = entry;
  try {
    if (action === "head") {
      if (request.method !== "GET") return reply({ error: "GET only" }, 405);
      const head = await serialized(entry, () => spool.head());
      void spool.advance().catch((error) => options.onError?.(error));
      return reply({ ok: true, ...head });
    }
    if (request.method !== "POST") return reply({ error: "POST only" }, 405);
    let text: string | null;
    try {
      text = await readChainDetailSyncBody(request);
    } catch (error) {
      if (error instanceof SyncBodyEncodingError)
        return reply({ error: error.message }, error.status);
      throw error;
    }
    if (text === null) return reply({ error: "body too large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return reply({ error: "body must be JSON" }, 400);
    }
    const partition = (body as { partition?: unknown } | null)?.partition;
    if (!Number.isSafeInteger(partition) || (partition as number) < 0)
      return reply({ error: "partition must be a non-negative integer" }, 400);
    const parsed = parseChainDetailSync(body, Date.now());
    if (!parsed.ok) return reply({ error: parsed.error }, parsed.status);
    withHeaderFields(parsed.rows.blockRows, body);
    const head = await serialized(entry, () =>
      spool.accept(partition as number, archiveBlockRows(parsed.rows)),
    );
    void spool.advance().catch((error) => options.onError?.(error));
    return reply({ ok: true, ...head });
  } catch (error) {
    if (error instanceof ArchiveOrderError)
      return reply({ error: error.message, expected: error.expected }, 409);
    // The uploader is behind: the producer waits, nothing is lost.
    if (error instanceof ArchiveSpoolFullError)
      return reply(
        {
          error: error.message,
          pending_bytes: error.pendingBytes,
          limit: error.limit,
        },
        503,
        { "retry-after": "60" },
      );
    await options.onError?.(error);
    return reply({ error: "archive write failed" }, 503);
  }
}
