// Schema-stable empties for the six DATA_API-proxied routes (#9146).
//
// THE GAP THIS CLOSES. Every route with a `METAGRAPH_*_SOURCE` flag degrades
// to a schema-stable empty when its tier misses -- `tryDataApiTier` returns
// null and the handler builds its payload from zero rows, so a dead tier costs
// a caller freshness, never a request. These six have NO flag: they are
// forwarded straight to the DATA_API service binding, and its own comment says
// "upstream non-2xx maps to a clean error envelope". That was right while
// Postgres existed. It is not right now that it does not -- all six answered
// 502 in production, which is the one response shape the rest of this API
// never emits for a cold tier.
//
// WHY EMPTY-AND-MARKED RATHER THAN 502. A 502 tells a caller nothing except
// "retry", and retrying a decommissioned database does not help. The empty is
// paired with the same degraded marker every other tier uses
// (markDataApiTierFallbackResponse), so the response is barred from the edge
// cache and a caller reading headers can tell "no events" from "we could not
// look". Silence with a marker is honest; a 502 on a route whose data still
// exists is just broken.
//
// NOT A REPLACEMENT FOR THE REAL READERS. The chain-events routes answer from
// the chain core, whose events coverage reaches genesis (ADR 0033). This
// module is the floor underneath them: whatever a reader cannot answer, the
// caller gets a contract-shaped payload instead of an error.
//
// Every shape here comes from the SAME builder the live path uses
// (buildSubnetOwnershipHistory / buildSubnetLeaseHistory /
// buildSubnetConviction) rather than a hand-written literal, so a field added
// to a payload cannot drift out of its degraded twin.

import { ColdTierAnswerSchema } from "../schemas-src/internal-wire.ts";
import {
  CHAIN_EVENTS_LIMIT_DEFAULT,
  EXPORT_CHAIN_EVENTS_LIMIT_DEFAULT,
  EXPORT_CHAIN_EVENTS_LIMIT_MAX,
  CHAIN_EVENTS_LIMIT_MAX,
} from "./route-limits.ts";
import {
  chainBlockHeightByHash,
  chainEventsCoverage,
  loadBlockChainEventsHotTier,
  newestIndexedHeader,
  type ChainDetailAnswer,
  type ChainEventApi,
} from "./chain-core-detail.ts";
import { safeBlockNumber } from "./history-readers.ts";
import { buildSubnetConviction } from "./subnet-conviction.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { buildSubnetLeaseHistory } from "./subnet-lease-history.ts";
import { buildSubnetOwnershipHistory } from "./subnet-ownership-history.ts";
import {
  loadSubnetConvictionChainTier,
  type KvLike,
} from "./subnet-lock-state.ts";
import { answerSubnetOwnershipHistory } from "./subnet-ownership-answer.ts";
import {
  type ChainEventsQuery,
  loadChainEventsPage,
  loadChainEventsStatsColdTier,
  loadSubnetLeaseHistoryColdTier,
} from "./chain-events-cold-tier.ts";

type Row = Record<string, unknown>;

const BLOCK_CHAIN_EVENTS = /^\/api\/v1\/blocks\/(\d+)\/chain-events$/;
/**
 * The same route, admitting the `0x` block-hash form of `{ref}`.
 *
 * The ROUTER already accepts a hash (`BLOCK_CHAIN_EVENTS_PATH_PATTERN`,
 * workers/config.ts), and so does the reader underneath, which resolves a
 * hash through the chain core's block headers (`chainBlockHeightByHash`).
 * Only the tier MATCHER below was numeric-only, so a
 * hash-form request routed in, matched no tier, asked no store, and fell out of
 * `handleChainEventsFamily` as a 503 `data_tier_unavailable` -- a status that
 * says "retry, this is temporary" for a request that could never succeed. That
 * is what crawlers walking `/blocks/{hash}/chain-events` kept retrying, and why
 * the sibling `/blocks/{ref}/events` served the same hash correctly all along.
 *
 * Deliberately a SECOND constant rather than a widened first: the degraded
 * builder above pairs its match with a non-nullable `block_number`, which a
 * hash cannot supply without a lookup. Keeping that one numeric means the
 * widened form is used only where a ref is actually resolved.
 */
const BLOCK_CHAIN_EVENTS_REF =
  /^\/api\/v1\/blocks\/(\d+|0x[0-9a-fA-F]{64})\/chain-events$/;
const SUBNET_OWNERSHIP_HISTORY =
  /^\/api\/v1\/subnets\/(\d+)\/ownership-history$/;
const SUBNET_CONVICTION = /^\/api\/v1\/subnets\/(\d+)\/conviction$/;
const SUBNET_LEASE_HISTORY = /^\/api\/v1\/subnets\/(\d+)\/lease\/history$/;

/**
 * The `blocks=` window the stats route echoes back. Read from the request so
 * the degraded payload reports the window the caller ASKED for rather than a
 * default they never sent -- `window_blocks` is the denominator of everything
 * else in that payload, and a wrong one silently rescales it.
 */
function statsWindowBlocks(url: URL): number {
  const raw = Number(url.searchParams.get("blocks"));
  return Number.isInteger(raw) && raw >= 1 && raw <= 5000 ? raw : 1000;
}

/**
 * The reason a proxied route's degraded empty carries.
 *
 * DECLARED HERE rather than in `src/mcp-server.ts`, where it used to live, so
 * that GraphQL can use it too (#11423). GraphQL could not import it from there
 * -- `mcp-server.ts` imports `handleGraphQLRequest` from `graphql.ts`, so the
 * dependency only goes one way -- and that import barrier is a large part of
 * why the third surface never got the marked empty the other two serve.
 */
export const TIER_UNAVAILABLE_REASON = "tier_unavailable";

type EventReadDecline = typeof TIER_UNAVAILABLE_REASON | "data_rate_limited";

// Keep REST and GraphQL fallbacks identical even for consumers without headers.
export function declinedEventsFeed(
  reason: EventReadDecline = TIER_UNAVAILABLE_REASON,
) {
  return {
    count: 0,
    events: [],
    next_before: null,
    next_cursor: null,
    degraded: { reason },
  };
}

export function declinedEventsStats(
  windowBlocks: number,
  reason: EventReadDecline = TIER_UNAVAILABLE_REASON,
) {
  return {
    window_blocks: windowBlocks,
    groups: 0,
    activity: [],
    degraded: { reason },
  };
}

/**
 * The degraded empty for a proxied route, MARKED.
 *
 * The map below plus #9120's in-band marker, which every surface needs
 * for the same reason MCP documented: a tool result has no headers to put it
 * in, and neither does a GraphQL field.
 */
export function markedChainEventsPayload(pathname: string): Row | null {
  const payload = degradedChainEventsPayload(new URL(`https://d${pathname}`));
  return payload
    ? { ...payload, degraded: { reason: TIER_UNAVAILABLE_REASON } }
    : null;
}

/**
 * The marked empty for a proxied route, or the original failure rethrown.
 *
 * The decision a failing tier reader has to make, expressed once: a path the
 * map covers answers with the marked empty, and a path it does not keeps the
 * error that brought it here. Living here rather than at the call site is what
 * makes BOTH arms directly testable -- inside a `catch` in `graphql.ts` the
 * rethrow is unreachable, because every caller there passes a literal path the
 * map covers.
 *
 * The rethrow is the guard the map's own header asks for: a seventh proxied
 * route added without a map entry must fail loudly rather than return null,
 * which each resolver spells `?? empty` -- an UNMARKED empty, silently.
 */
export function markedChainEventsPayloadOrThrow(
  pathname: string,
  err: unknown,
): Row {
  const payload = markedChainEventsPayload(pathname);
  if (!payload) throw err;
  return payload;
}

/**
 * The schema-stable empty for whichever proxied route this URL names, or null
 * when the path is not one of the six.
 *
 * Null rather than a generic fallback on purpose: a path this module does not
 * recognise must keep its existing error behaviour, so adding a seventh route
 * to the proxy without adding it here fails loudly instead of serving an empty
 * that satisfies no schema.
 */
export function degradedChainEventsPayload(url: URL): Row | null {
  const path = url.pathname;

  if (
    path === "/api/v1/chain-events" ||
    // The bulk export answers the same schema and degrades to the same
    // shape (#11600). It has to be listed: the dispatch admits only paths this
    // map covers, and a path added to the router without being added here
    // returns 503 data_tier_unavailable instead of the marked empty -- which
    // is exactly what happened when this route was first wired.
    path === "/api/v1/export/chain-events"
  ) {
    // Mirrors the feed's own cold-store answer: no rows, and both cursor forms
    // null so a paging client stops rather than re-requesting the same page.
    return declinedEventsFeed();
  }

  if (path === "/api/v1/chain-events/stats") {
    return declinedEventsStats(statsWindowBlocks(url));
  }

  const block = BLOCK_CHAIN_EVENTS.exec(path);
  if (block) {
    return { block_number: Number(block[1]), count: 0, events: [] };
  }

  const ownership = SUBNET_OWNERSHIP_HISTORY.exec(path);
  if (ownership) {
    return buildSubnetOwnershipHistory([], Number(ownership[1]));
  }

  const lease = SUBNET_LEASE_HISTORY.exec(path);
  if (lease) {
    return buildSubnetLeaseHistory([], Number(lease[1]));
  }

  const conviction = SUBNET_CONVICTION.exec(path);
  if (conviction) {
    // No rows and no live rate reads: the leaderboard is empty and the rates
    // are null rather than 0, which would read as "measured zero".
    return buildSubnetConviction([], Number(conviction[1]), {
      unlockRate: null,
      maturityRate: null,
    });
  }

  return null;
}

/**
 * The real answer for whichever proxied route this URL names, or null when no
 * reader covers it (or the reader itself declines).
 *
 * The floor above is what a caller gets when nothing can answer; this is the
 * step before it. Both
 * live in this module so the six proxied paths are matched in exactly one
 * place: a route that gains a cold tier is a branch here, not a second URL
 * table somewhere else that can silently disagree with this one.
 *
 * Callers MUST try this before degradedChainEventsPayload and must NOT mark
 * its result as a degraded fallback -- these are real, current rows, and
 * flagging them would bar them from the edge cache for no reason.
 *
 * `/blocks/{n}/chain-events` is covered too, but by `hotTierBlockChainEvents`
 * below rather than here, because its caller routes a block outside the
 * events coverage as a gap rather than a miss.
 *
 * Conviction is covered too, but NOT from the lakehouse -- it reads live chain
 * storage (#9319, src/subnet-lock-state.ts). The note that stood here said
 * conviction "additionally needs live UnlockRate/MaturityRate RPC reads that no
 * lakehouse query can stand in for": the right observation with the wrong
 * conclusion. Since the rates have to be read live anyway, the four lock maps
 * are read in the same pass and the capture tier is skipped entirely -- no
 * subnet_locks table, no migration, no producer cron.
 *
 * Every one of the six now has a reader; nothing is left uncovered here.
 */
/**
 * A cold-tier answer and the name of the tier that produced it.
 *
 * The tier travels WITH the payload because `meta.source` exists to report
 * which store answered, and only this function knows. Deriving it at the call
 * site would mean a second copy of the path table, free to disagree -- which is
 * exactly what happened when conviction (a live CHAIN read, #9319) was reported
 * as `lakehouse-cold-tier` because that was the only label the caller had.
 */
/**
 * GENERIC over its payload, defaulting to `Row`.
 *
 * Pinned to `Row`, the hot tier's own typed payload could not be assigned to
 * it -- `BlockChainEventsPayload` is an interface, and TypeScript never gives
 * one an implicit index signature -- so the assembly site wrote
 * `hot.data as unknown as ColdTierAnswer["data"]` and the consumer then wrote
 * `answer.data as { events?: unknown }` to get the field back (#11339). The
 * default keeps every existing `ColdTierAnswer` spelling working unchanged.
 */
export interface ColdTierAnswer<T = Row> {
  data: T;
  source: string;
  /** Every row of the answer's window is finalized, so the answer cannot
   * change under its key: it earns the long edge TTL. Read only when the
   * answer is written to the cache, never from a cached entry. */
  final?: boolean;
}

/**
 * One of these as it comes BACK OUT of the edge cache, or null (#11194).
 *
 * Lives beside the type rather than at the call site because this is where
 * "what a cold-tier answer is" is decided, and a cache read is the one place
 * that fact is not guaranteed: the entry was written by a PREVIOUS deploy of
 * this Worker, so "our own code wrote it" says nothing about its shape.
 *
 * Null means MISS, which recomputes -- strictly better than serving an entry
 * whose `source` no longer parses under a `meta.source` claiming a tier it did
 * not come from, which is the mislabelling ColdTierAnswer exists to prevent.
 */
export function parseCachedColdTierAnswer(
  value: unknown,
): ColdTierAnswer | null {
  const parsed = ColdTierAnswerSchema.safeParse(value);
  return parsed.success ? (parsed.data as ColdTierAnswer) : null;
}

/** The ownership and lease-history branches' label. */
const LAKEHOUSE_TIER = "lakehouse-cold-tier";
/** The chain core: the chain-events feed, its export, its stats and one
 * block's events (ADR 0033). */
const CHAIN_CORE_TIER = "chain-detail-hot-tier";
/** Conviction reads chain storage at request time -- no captured tier exists. */
const LIVE_CHAIN_TIER = "live-chain-storage";

export async function coldTierChainEventsPayload(
  env: Env | null | undefined,
  url: URL,
  /** Which chain to read (#8700). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ColdTierAnswer | null> {
  const lake = (data: Row | null): ColdTierAnswer | null =>
    data ? { data, source: LAKEHOUSE_TIER } : null;
  // Branches whose reader has no network dimension yet DECLINE off mainnet
  // rather than answering from `chain.*`. Returning null sends the caller to
  // its documented empty/404; silently reading mainnet would hand back another
  // chain's history under a testnet path, which is well-formed and therefore
  // undetectable downstream.
  const mainnetOnlyBranch = network !== DEFAULT_CHAIN_NETWORK;
  const ownership = SUBNET_OWNERSHIP_HISTORY.exec(url.pathname);
  if (ownership) {
    if (mainnetOnlyBranch) return null;
    // Through the composer, not the reader: MCP and GraphQL answer this route
    // from the same function, so the path table here stays the URL matcher it
    // is rather than a second place that decides what the payload contains.
    return lake(await answerSubnetOwnershipHistory(env, ownership[1]));
  }
  // #9146: the all-events feed, from the chain core's events family (ADR
  // 0033), which holds every pallet and method genesis-to-head -- including
  // kinds the curated account_events stream drops entirely (PrometheusServed
  // exists only here). The reader bounds each page to a block window and
  // declines a window the events coverage does not span.
  // The bulk export uses the same reader and rows with export bounds.
  const core = (data: Row | null, final = false): ColdTierAnswer | null =>
    data ? { data, source: CHAIN_CORE_TIER, final } : null;
  const feed = url.pathname === "/api/v1/chain-events";
  if (feed || url.pathname === "/api/v1/export/chain-events") {
    const read = await loadChainEventsPage(
      env,
      feed ? chainEventsQueryFromUrl(url) : exportChainEventsQueryFromUrl(url),
      network,
    );
    return read ? core({ ...read.page }, read.final) : null;
  }
  const lease = SUBNET_LEASE_HISTORY.exec(url.pathname);
  if (lease) {
    const found = await loadSubnetLeaseHistoryColdTier(
      env,
      Number(lease[1]),
      network,
    );
    // A verified-empty history is an ANSWER; only an inconclusive read keeps
    // the marked empty below.
    return found
      ? lake(buildSubnetLeaseHistory(found.rows, Number(lease[1])) as Row)
      : null;
  }
  if (url.pathname === "/api/v1/chain-events/stats") {
    // The chain core answers the recent window it holds whole (#13360).
    const stats = await loadChainEventsStatsColdTier(
      env,
      url.searchParams.get("blocks"),
      network,
    );
    return core(stats ? { ...stats } : null);
  }
  const conviction = SUBNET_CONVICTION.exec(url.pathname);
  if (conviction) {
    if (mainnetOnlyBranch) return null;
    // The one branch that does not touch the lakehouse: it reads chain storage
    // directly, exactly as /sudo/key and the upgrade radar do -- see
    // src/subnet-lock-state.ts's header for why no captured tier is involved.
    // `env` IS used on this branch after all -- for the KV cache, not for a
    // store. The chain read itself talks to finney directly; without the cache
    // a sweep across subnets throttles the endpoint and every netuid starts
    // declining at once (#9335).
    const board = (await loadSubnetConvictionChainTier(Number(conviction[1]), {
      kv: (env?.METAGRAPH_CONTROL ?? null) as KvLike | null,
    })) as Row | null;
    return board ? { data: board, source: LIVE_CHAIN_TIER } : null;
  }
  return null;
}

/**
 * The feed query this URL names, in the reader's own shape.
 *
 * One builder, because the router validates the query and the reader executes
 * it: two copies of this extraction would let a value be rejected that the
 * reader never saw, or accepted that it cannot express.
 */
export function chainEventsQueryFromUrl(url: URL): ChainEventsQuery {
  const params = url.searchParams;
  return {
    limit: chainEventsLimit(params.get("limit")),
    pallet: params.get("pallet"),
    method: params.get("method"),
    pool_tax_netuid: params.get("pool_tax_netuid"),
    block: params.get("block"),
    extrinsic: params.get("extrinsic"),
    cursor: params.get("cursor"),
    before: params.get("before"),
  };
}

/**
 * The same feed's query at EXPORT bounds (#11600).
 *
 * Deliberately narrower than chainEventsQueryFromUrl in one respect and wider
 * in another. Wider: the limit clamps to 25,000 rather than 100. Narrower: no
 * `cursor`, `block` or `extrinsic`.
 *
 * No cursor because an export that needs paging is the paginated route with
 * extra steps, and a caller who pages a PAID route pays per page -- `before`
 * is kept so a large range is walked in deliberate, priced chunks instead.
 * No `block`/`extrinsic` because a single-block lookup is already cheap and
 * already free on /api/v1/chain-events; charging export rates for it would be
 * selling the same answer at 250x.
 */
export function exportChainEventsQueryFromUrl(url: URL): ChainEventsQuery {
  const params = url.searchParams;
  return {
    limit: exportChainEventsLimit(params.get("limit")),
    pallet: params.get("pallet"),
    method: params.get("method"),
    before: params.get("before"),
  };
}

/** Clamped, not rejected -- matching the paginated twin's behaviour. */
function exportChainEventsLimit(raw: string | null): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1)
    return EXPORT_CHAIN_EVENTS_LIMIT_DEFAULT;
  return Math.min(parsed, EXPORT_CHAIN_EVENTS_LIMIT_MAX);
}

/** The feed's page size, clamped to the same 1-100 range data-api enforced. */
function chainEventsLimit(raw: string | null): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1)
    return CHAIN_EVENTS_LIMIT_DEFAULT;
  return Math.min(parsed, CHAIN_EVENTS_LIMIT_MAX);
}

// Re-exported from the module that owns per-route ceilings (#10109). It used
// to be declared here AND, with a different value, in src/data-api-mcp.ts --
// one name, two numbers, and openapi.json published the one this path never
// uses.
export { CHAIN_EVENTS_LIMIT_DEFAULT, CHAIN_EVENTS_LIMIT_MAX };
export { EXPORT_CHAIN_EVENTS_LIMIT_DEFAULT, EXPORT_CHAIN_EVENTS_LIMIT_MAX };

export interface BlockChainEventsPayload {
  block_number: number;
  count: number;
  events: ChainEventApi[];
}

/**
 * The answer for `/api/v1/blocks/{ref}/chain-events` (#9208, #9260), or null
 * when this URL is not that route.
 *
 * From the chain core alone (ADR 0033): a numeric ref is the height itself and
 * a 0x hash resolves through the core's block headers, which it keeps for all
 * of history. Inside the events family's coverage the block is read whole, so
 * an empty block is a measurement. Outside it the read DECLINES as a `gap`
 * (the caller's typed 503) rather than an `events: []` no caller can tell from
 * a quiet block -- which was the whole of #9260. A height above every indexed
 * header is `unknown`: there is no block to read. A hash the core does not hold,
 * an unreadable coverage or a failed read is a `miss`.
 *
 * The `tier` on the answer is what callers name as the source, so it is the
 * chain core's.
 */
export async function hotTierBlockChainEvents(
  env: Env | null | undefined,
  url: URL,
  /** Which chain to read (#8700). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<
  | ChainDetailAnswer<BlockChainEventsPayload>
  | { kind: "unknown"; block: number; head: number }
  | null
> {
  const block = BLOCK_CHAIN_EVENTS_REF.exec(url.pathname);
  if (!block) return null;
  const ref = block[1]!;
  const height =
    safeBlockNumber(ref) ?? (await chainBlockHeightByHash(env, ref, network));
  if (height === null) return { kind: "miss" };
  const coverage = await chainEventsCoverage(env, network);
  if (!coverage) return { kind: "miss" };
  if (height < coverage.floor || height > coverage.head) {
    // Events can trail the headers, so only a height above every indexed
    // header names no block. Anything else is history not covered here.
    if (height > coverage.head && network === DEFAULT_CHAIN_NETWORK) {
      const head = await newestIndexedHeader(env);
      if (head !== null && height > head)
        return { kind: "unknown", block: height, head };
    }
    return {
      kind: "gap",
      block: height,
      seam: coverage.floor - 1,
      coverage: { ...coverage, headObservedAt: null },
    };
  }
  const data = await loadBlockChainEventsHotTier(env, height, network);
  return data ? { kind: "answer", data } : { kind: "miss" };
}
