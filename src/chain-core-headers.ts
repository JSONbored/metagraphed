// The chain core's header repair (migration 0066): the producer's way to
// post the parent hash and author of blocks the core stored before it kept
// them.
//
// A block stored before 0066 renders its parent hash from the previous
// block's row, but its author is chain state the core never held: the Aura
// authority its header's slot names. The producer walks the blocks that lack
// one (GET .../chain-detail-sync/headers), re-reads each header and the
// authorities at it, and posts the fields back (POST, the same path), a
// bounded batch a request, under the chain-detail sync token. The store
// fills a missing field and never rewrites a held one, and refuses a request
// whose fields disagree with what the core holds.
import type { ChainCoreStore } from "./chain-core-pg.ts";

/** The most headers one request reads or repairs. */
export const CHAIN_CORE_HEADER_BATCH = 512;

/** One block's re-read header fields, as the producer posts them. */
export interface ChainCoreHeader {
  block_number: number;
  block_hash: string;
  parent_hash: string;
  author: string | null;
}

/** A page of held blocks that lack an author, and where the next page starts. */
export interface ChainCoreHeadersPending {
  blocks: { block_number: number; block_hash: string }[];
  /** The `below` of the next page, or null once the lowest held block is passed. */
  next: number | null;
}

export interface ChainCoreHeaderRepair {
  /** Blocks whose missing fields this request filled. */
  repaired: number;
  /** Posted blocks the core does not hold, left for the writer. */
  unheld: number;
}

const HASH = /^0x[0-9a-fA-F]{64}$/;
const SS58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{46,48}$/;

/** The network the chain-detail lane reads, as the chain core names it. */
export const CHAIN_CORE_HEADER_NETWORK = "finney";

/** A response the route sends as JSON: its body and status. */
export interface HeaderRouteAnswer {
  body: Record<string, unknown>;
  status: number;
}

const refuse = (error: string, status = 400): HeaderRouteAnswer => ({
  body: { error },
  status,
});

function isIndex(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** `{headers: [{block_number, block_hash, parent_hash, author}]}`, each field
 * checked, or the reason the whole body is refused. */
export function parseChainCoreHeaders(
  body: unknown,
): ChainCoreHeader[] | string {
  const list =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as { headers?: unknown }).headers
      : undefined;
  if (!Array.isArray(list) || list.length === 0)
    return "body must be {headers:[...]} with at least one header";
  if (list.length > CHAIN_CORE_HEADER_BATCH)
    return `at most ${CHAIN_CORE_HEADER_BATCH} headers per request`;
  const seen = new Set<number>();
  const headers: ChainCoreHeader[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return "headers[] entries must be objects";
    const entry = raw as Record<string, unknown>;
    if (!isIndex(entry.block_number)) return "block_number must be an index";
    if (typeof entry.block_hash !== "string" || !HASH.test(entry.block_hash))
      return "block_hash must be 0x + 64 hex";
    if (typeof entry.parent_hash !== "string" || !HASH.test(entry.parent_hash))
      return "parent_hash must be 0x + 64 hex";
    if (!(
      entry.author === null ||
      (typeof entry.author === "string" && SS58_ADDRESS.test(entry.author))
    ))
      return "author must be an SS58 address, or null";
    if (seen.has(entry.block_number)) return "a block is named twice";
    seen.add(entry.block_number);
    headers.push({
      block_number: entry.block_number,
      block_hash: entry.block_hash.toLowerCase(),
      parent_hash: entry.parent_hash.toLowerCase(),
      author: entry.author as string | null,
    });
  }
  return headers;
}

/** The pending page's `below` and `limit` query parameters, or the reason
 * they are refused. */
export function parseHeadersPendingQuery(
  url: URL,
): { below: number | null; limit: number } | string {
  const below = url.searchParams.get("below");
  const limit = url.searchParams.get("limit");
  const parsedBelow = below === null ? null : Number(below);
  const parsedLimit = limit === null ? 256 : Number(limit);
  if (parsedBelow !== null && !(isIndex(parsedBelow) && /^\d+$/.test(below!)))
    return "below must be a block number";
  if (
    !Number.isSafeInteger(parsedLimit) ||
    parsedLimit < 1 ||
    parsedLimit > CHAIN_CORE_HEADER_BATCH
  )
    return `limit must be 1 to ${CHAIN_CORE_HEADER_BATCH}`;
  return { below: parsedBelow, limit: parsedLimit };
}

/** The store, when the deployment binds a chain core that repairs headers. */
export function chainCoreHeaderStore(
  env: unknown,
): Required<Pick<ChainCoreStore, "headersPending" | "repairHeaders">> | null {
  const store = (env as { CHAIN_CORE_STORE?: ChainCoreStore } | null)
    ?.CHAIN_CORE_STORE;
  if (!store?.headersPending || !store.repairHeaders) return null;
  const { headersPending, repairHeaders } = store;
  return {
    headersPending: headersPending.bind(store),
    repairHeaders: repairHeaders.bind(store),
  };
}

/** GET: a page of held blocks that lack an author. */
export async function answerHeadersPending(
  env: unknown,
  url: URL,
): Promise<HeaderRouteAnswer> {
  const store = chainCoreHeaderStore(env);
  if (!store) return refuse("no chain core bound for this route", 503);
  const query = parseHeadersPendingQuery(url);
  if (typeof query === "string") return refuse(query);
  try {
    const page = await store.headersPending(
      CHAIN_CORE_HEADER_NETWORK,
      query.below,
      query.limit,
    );
    return { body: { ok: true, ...page }, status: 200 };
  } catch {
    return refuse("header page read failed", 503);
  }
}

/** POST: fill held blocks' missing header fields. A disagreement with what
 * the core holds is a 409 naming the block, and nothing of the request is
 * written. */
export async function answerHeadersRepair(
  env: unknown,
  body: unknown,
): Promise<HeaderRouteAnswer> {
  const store = chainCoreHeaderStore(env);
  if (!store) return refuse("no chain core bound for this route", 503);
  const headers = parseChainCoreHeaders(body);
  if (typeof headers === "string") return refuse(headers);
  try {
    const outcome = await store.repairHeaders(
      CHAIN_CORE_HEADER_NETWORK,
      headers,
    );
    return { body: { ok: true, ...outcome }, status: 200 };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/^block \d+ /.test(message)) return refuse(message, 409);
    return refuse("header repair failed", 503);
  }
}
