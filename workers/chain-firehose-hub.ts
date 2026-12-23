import {
  mcpSessionService,
  type McpSessionServiceEnv,
} from "../src/mcp-session-service.ts";
import {
  alerterService,
  type AlerterServiceEnv,
} from "../src/alerter-service.ts";
import type { NeonWriteEnv } from "../src/neon-write.ts";
// ChainFirehoseHub -- the realtime chain-event fanout (#4982, ADR 0015,
// docs/realtime-firehose.md). The first Durable Object in this codebase.
//
// One global instance (idFromName("global")) receives #4980's NOTIFY
// payloads from the #4981 box-side relay on an authenticated internal
// endpoint and fans each one out to connected clients over SSE and
// WebSocket. Reached only through workers/api.ts's CHAIN_FIREHOSE_HUB
// binding -- a Durable Object is never internet-addressable on its own, so
// every auth check lives in workers/api.ts (handleChainFirehoseIngest),
// not here.
//
// This module is split in two for testability: the functions below make
// every actual decision (topic filtering, payload validation, SSE framing)
// and are plain, pure, unit-tested code. The ChainFirehoseHub class at the
// bottom is thin runtime glue over the Durable Object / WebSocket
// hibernation APIs (state.acceptWebSocket, ReadableStream controllers,
// WebSocketPair) -- none of which this repo's plain-vitest harness can drive
// (no @cloudflare/vitest-pool-workers / Miniflare here). Per #4982's own
// issue body ("note any coverage gap explicitly rather than skipping
// silently"), that glue is marked with an explicit /* v8 ignore */ block
// rather than pretending it's covered.
//
// GraphQL subscriptions (#4983) are a second WS "mode" on this SAME class --
// negotiated via Sec-WebSocket-Protocol: graphql-transport-ws on the SAME
// /subscribe path the plain firehose WS uses, not a separate DO or a second
// event pipeline (matches #4983's own issue body: "a thin protocol adapter
// on top of the existing hub"). See handleSubscribe/webSocketMessage/
// webSocketClose's graphql-ws branches, and src/graphql.ts's
// GRAPHQL_SUBSCRIPTION_CONTEXT_KEY for the other half of the wiring.

import { isDurableObjectReset } from "../src/durable-object-reset.ts";
import {
  GraphQLError,
  type GraphQLSchema,
  execute,
  getOperationAST,
  parse,
  specifiedRules,
  subscribe,
  validate,
} from "graphql";
import {
  GRAPHQL_TRANSPORT_WS_PROTOCOL,
  makeServer,
  type ConnectionInitMessage,
  type Server as GraphqlWsServer,
  type WebSocket as GraphqlWsSocket,
} from "graphql-ws";
import {
  fetchBlockAt,
  fetchHeadNumber,
  planHeadPoll,
  type HeadBlock,
} from "../src/head-poller.ts";
import {
  recordExceptionEvent,
  recordUsageEvent,
} from "../src/usage-telemetry.ts";
import { ANONYMOUS_CLIENT_KEY, resolveClientIp } from "./config.ts";
import {
  CHAIN_FIREHOSE_PUBLISHED_TABLES,
  CHAIN_FIREHOSE_TABLES,
} from "../src/chain-firehose-topics.ts";
// graphql-limits, NOT graphql.ts (#10900). This module holds a Durable Object
// class the entry must export statically, so everything it imports at module
// scope is Worker STARTUP cost — and src/graphql.ts evaluates the whole
// executable schema (312KB SDL + every resolver) on import. That one static
// edge held the largest block of startup CPU on the critical path while
// startup sat at the 400ms platform limit, failing deploys with code 10021.
// The limits and rules are pure AST helpers and come from the light module;
// the schema itself is imported lazily below, on the first subscribe.
import {
  GRAPHQL_MAX_COMPLEXITY,
  GRAPHQL_MAX_QUERY_BYTES,
  GRAPHQL_MAX_DEPTH,
  GRAPHQL_SUBSCRIPTION_CONTEXT_KEY,
  maxComplexityRule,
  maxDepthRule,
} from "../src/graphql-limits.ts";

/**
 * The executable chain-events schema, evaluated on FIRST SUBSCRIBE rather
 * than at isolate startup. Memoized as the import promise itself so a burst
 * of concurrent first-subscribers still evaluates the module once. The same
 * lazy-import pattern workers/api.ts already applies to this exact module at
 * its /api/v1/graphql route (and to src/mcp-server.ts, #10424).
 */
let chainEventsGraphqlSchemaMemo: Promise<GraphQLSchema> | null = null;
function chainEventsGraphqlSchema(): Promise<GraphQLSchema> {
  return (chainEventsGraphqlSchemaMemo ??= import("../src/graphql.ts").then(
    (module) => module.schema,
  ));
}
import { MCP_CHAIN_STREAM_RESOURCE_URI } from "./mcp-session-hub.ts";
import { badRequest, parseRequestBody } from "../src/hub-request.ts";
import { HubRequiredSessionIdBodySchema } from "../schemas-src/internal-wire.ts";
import { registerModuleStateReset } from "../src/module-state-registry.ts";
import { mirrorBlocksHeadToNeon } from "../src/capture-state-neon-write.ts";

export const CHAIN_FIREHOSE_INGEST_TOKEN_HEADER = "x-chain-firehose-sync-token";

// The topic vocabulary moved to src/chain-firehose-topics.ts (#10238) -- see
// that file for why. Re-exported here so nothing that already imports it from
// the hub had to change; new callers should take it from the leaf, which does
// not drag this Durable Object (and through it GraphQL and the MCP server)
// into their bundle.
export {
  CHAIN_FIREHOSE_TABLES,
  CHAIN_FIREHOSE_PUBLISHED_TABLES,
} from "../src/chain-firehose-topics.ts";
import type { ChainFirehoseHubState } from "./do-state.ts";

/**
 * Requested topics that no producer currently publishes, sorted for a stable
 * frame. `null` (no filter) returns none: that caller asked for everything and
 * gets everything there is, which is not a thwarted expectation.
 */
export function unpublishedChainFirehoseTopics(
  topics: Set<string> | null | undefined,
): string[] {
  if (!topics) return [];
  return [...topics]
    .filter((topic) => !CHAIN_FIREHOSE_PUBLISHED_TABLES.has(topic))
    .sort();
}

// Headroom over Postgres's 8000-byte NOTIFY payload cap (the trigger's own
// payload is already far smaller than this -- see the trigger's comment).
export const CHAIN_FIREHOSE_MAX_INGEST_BODY_BYTES = 16_000;

// #6672: the ingest rate limit (workers/api.ts's CHAIN_FIREHOSE_INGEST_RATE_LIMIT)
// costs by REQUEST, not payload size -- one POST always consumes exactly one
// unit of the Workers Rate Limiting binding, regardless of body size. Batching
// N rows into a single request's array body therefore multiplies effective
// throughput by N WITHOUT touching that rate limit or the retired relay's own
// conservative client-side pacing at all -- the actual lever #6451's two
// incident rounds established as dangerous to touch carelessly. 10 comfortably
// closes the ~3.5-4x production/ingest gap #6672 measured (~3,600-3,700
// rows/min production vs. ~960-1,200 rows/min single-payload-per-request
// capacity) with headroom for growth, without over-sizing a single request/
// response cycle. The raw-body byte cap below is sized to this batch size
// times the existing single-payload cap -- see that constant's own comment.
export const CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE = 10;

// Found by adversarial review: bounds how long broadcast() will WAIT on the
// #4984 AlerterHub singleton's own /evaluate call (see below), independent
// of whatever AlerterHub's own internal timeouts add up to (a worst-case
// ~4s trigger-cache refresh plus an ~8s-per-batch bounded-concurrency
// delivery fan-out -- workers/alerter-hub.ts's ALERT_TRIGGER_REFRESH_TIMEOUT_MS
// and ALERT_DELIVERY_TIMEOUT_MS). Generous enough not to truncate a normal
// evaluate() cycle, but a real ceiling so a slow/stuck evaluator can no
// longer stall handleIngest()'s response to the box-side relay indefinitely.
export const ALERTER_HUB_EVALUATE_TIMEOUT_MS = 15_000;
/** How long an account-event sweep may take: its last delivery begins within
 * ACCOUNT_EVENT_DELIVERY_BUDGET_MS and has 8 s (workers/alerter-hub.ts). Under
 * the native evaluator's own execution limit of 30 s. */
export const ACCOUNT_EVENT_SWEEP_TIMEOUT_MS = 25_000;

// #9440: how often an unreachable AlerterHub may be reported from here.
//
// broadcast() runs once per chain event, so this is the one capture in this
// file whose natural rate is the chain's, not a user's. The window makes the
// cost of reporting an alerting outage independent of how long it lasts --
// the same shape, and the same reasoning, as shouldEmitCondition in
// workers/wss-lb.ts.
export const ALERTER_UNREACHABLE_EVENT_WINDOW_MS = 5 * 60 * 1000;

let alerterUnreachableLastSentMs: number | null = null;

registerModuleStateReset("workers/chain-firehose-hub.ts", () => {
  alerterUnreachableLastSentMs = null;
});

/** True at most once per window per isolate. Exported for tests. */
export function shouldEmitAlerterUnreachable(
  nowMs: number = Date.now(),
): boolean {
  if (
    alerterUnreachableLastSentMs !== null &&
    nowMs - alerterUnreachableLastSentMs < ALERTER_UNREACHABLE_EVENT_WINDOW_MS
  ) {
    return false;
  }
  alerterUnreachableLastSentMs = nowMs;
  return true;
}

// Per-field string length bound -- generous over every string field the
// trigger actually emits (call_module/call_function/pallet/method/signer/
// block_hash), catching a malformed or hostile ingest payload as a clean 400
// rather than an oversized SSE frame reaching every connected client.
export const CHAIN_FIREHOSE_MAX_FIELD_STRING_BYTES = 256;

// SSE: how many queued-but-unflushed frames a client may accumulate (via the
// stream's CountQueuingStrategy) before it's treated as stalled and dropped.
// Hard caps on concurrent clients this hub instance accepts bound the DO's
// worst-case fanout set. Cloudflare's WebSocket object exposes no confirmed,
// documented backpressure signal (no verified `bufferedAmount` equivalent for
// hibernatable sockets), so a per-message byte watermark isn't a reliable WS
// primitive here; the connection cap plus per-send try/catch are the bounds.
export const CHAIN_FIREHOSE_SSE_HIGH_WATER_MARK = 64;
/**
 * Which cap turned a subscriber away.
 *
 * ALL FOUR RETURN THE SAME BODY, deliberately -- a distinct message per cap
 * would tell a scraper which limit it had hit and how to spread around it. What
 * changes is that the LOG now says, because the two facts are operationally
 * opposite and were indistinguishable in production (#10744):
 *
 *   - a GLOBAL cap means every subscriber is being refused. An outage.
 *   - a PER-IP cap means one client is being contained. The design working.
 *
 * On 2026-08-11 a headless-browser farm on Azure addresses drew a steady stream
 * of 503s from /subscribe, and nothing in the telemetry could say which of those
 * two it was.
 */
export type ChainFirehoseCapKind =
  "ws-global" | "ws-per-ip" | "sse-global" | "sse-per-ip";

/**
 * Header carrying the cap kind back to the Worker. STRIPPED AT THE EDGE.
 *
 * The tail was the only place the kind could be read (#10744), and a tail is
 * not a record: /api/v1/chain/stream ran at 95% 5xx for days and no query
 * could say which of two operationally OPPOSITE conditions it was -- a global
 * cap (every subscriber refused: an outage) or a per-IP cap (one client
 * contained: the design working). Every refusal was an unsampled
 * `usage_event` with `error_code: null`, so the volume was paid for and the
 * diagnosis was not bought.
 *
 * A HEADER THE EDGE REMOVES, rather than a distinct body or error code,
 * because #10744's reason for one uniform response still holds: a scraper
 * that learns WHICH limit it hit learns whether to rotate addresses. So
 * `handleChainFirehoseStream` reads this, records it, and deletes it before
 * the response continues -- the Worker learns, the caller does not.
 */
export const CHAIN_FIREHOSE_CAP_HEADER = "x-metagraph-cap";

/**
 * Whether the refusal could be attributed to a caller at all.
 *
 * A per-IP cap is only "one client contained" if the IP is a real client. When
 * `cf-connecting-ip` is absent, `resolveClientIp` collapses to ONE fixed
 * bucket by design -- correct for a rate limiter, but it means every
 * unattributable caller shares a single 20-slot quota, and the 21st is refused
 * because of the 20 before it that may be nothing to do with it. That reads
 * identically to a real per-IP cap from outside, so the two are named apart
 * here and the suffix is what tells them apart in a query.
 */
export const CHAIN_FIREHOSE_CAP_UNATTRIBUTED = "unattributed";

/** The 503 every cap answers with, and the one line that tells them apart. */
export function chainFirehoseCapRefusal(
  kind: ChainFirehoseCapKind,
  observed: number,
  limit: number,
  /**
   * The client key the cap was counted against, when the cap is per-IP. Only
   * ever compared against the anonymous fallback -- the address itself never
   * leaves this function, and never rides the header.
   */
  clientKey?: string,
): Response {
  const unattributed =
    clientKey !== undefined && clientKey === ANONYMOUS_CLIENT_KEY;
  const label = unattributed
    ? `${kind}:${CHAIN_FIREHOSE_CAP_UNATTRIBUTED}`
    : kind;
  // Same labelled shape src/history-readers.ts gives its suppressed queries, for the same
  // reason: the tail is where every occurrence can be read, and the response
  // deliberately will not carry it.
  console.error("[chain-firehose] cap", label, `${observed}/${limit}`);
  return new Response("too many connections", {
    status: 503,
    headers: { [CHAIN_FIREHOSE_CAP_HEADER]: label },
  });
}

export const CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS = 1000;
export const CHAIN_FIREHOSE_MAX_WS_CONNECTIONS = 1000;

/**
 * How far past its scheduled time an alarm has to be before `/poll-start`
 * treats it as dead and re-arms it (#10766).
 *
 * ## Why this one has a grace period and #10764's does not
 *
 * `enqueueStatement` in the retired write-buffer Durable Object fixed the identical
 * class of bug -- an orphaned alarm read as "one is pending, nothing to do" --
 * and arms on `existingAlarm === null || existingAlarm <= now`, with no slack
 * at all. That is right THERE and would be wrong here, because the two alarms
 * have opposite shapes.
 *
 * The buffer's alarm is scheduled ten minutes out and its handler is a drain
 * that either runs or does not, so any scheduled time in the past is an
 * orphan. This one is scheduled SIX SECONDS out and re-armed in a `finally`
 * that runs when the tick FINISHES -- and a tick that catches up 25 blocks
 * spends 25 serial `fetchBlockAt` calls (three RPC round trips each) plus a
 * Neon write on every one. A scheduled time in the past is that lane's normal
 * steady state while it is working, not evidence of anything.
 *
 * FIVE MINUTES, and the two bounds it sits between are what pick it:
 *
 *  * The FLOOR is one legitimate tick. The alarm re-arms at `Date.now() +
 *    CHAIN_HEAD_POLL_INTERVAL_MS` (6s) in a `finally`, but that clock starts
 *    when the tick FINISHES, and a tick that catches up 25 blocks does 25
 *    serial `fetchBlockAt` round trips plus a Neon write each. A bound tight
 *    enough to trip on a slow catch-up would re-arm an alarm that is merely
 *    working, and two alarms racing the same `head:last_seen` is a worse
 *    failure than the one being repaired.
 *
 *  * The CEILING is the bootstrap's own cadence. The cron that calls
 *    `/poll-start` runs every 15 minutes, so anything at or over that would
 *    let a wedged poller survive a tick of its own repair.
 *
 * Not derived from the poll interval, deliberately -- see
 * src/producer-cadence.ts. Fifty missed 6-second ticks is arithmetic that
 * means nothing; "longer than any real tick, shorter than the repair cadence"
 * is the actual statement.
 */
export const CHAIN_HEAD_ALARM_OVERDUE_MS = 5 * 60 * 1000;

// #8364: a periodic SSE comment (`: heartbeat\n\n`) so a client -- and any
// intermediary proxy that times out an idle connection -- sees traffic even
// during a chain-quiet stretch. A comment, never a named event: EventSource
// never surfaces comment lines to onmessage, so this can't be mistaken for
// real data the same way the pre-existing `: connected\n\n` frame can't.
export const CHAIN_FIREHOSE_SSE_HEARTBEAT_INTERVAL_MS = 15_000;

// #8364: forces a reconnect every hour rather than letting a connection run
// indefinitely, so a rolling deploy or DO migration drains predictably
// instead of waiting on however long clients happen to stay open.
// EventSource reconnects automatically on a server-initiated close; the
// Last-Event-ID resume path below (recordSseEvent/handleSubscribe) is what
// keeps that reconnect gap-free instead of forcing a full snapshot refetch.
export const CHAIN_FIREHOSE_SSE_MAX_CONNECTION_LIFETIME_MS = 60 * 60 * 1000;

// #8364: the retained-event ring buffer's two independent bounds -- "the
// most recent 500 events or 10 minutes, whichever is smaller" per the
// issue's own spec. Both are enforced on every recordSseEvent call
// (whichever bound is currently tighter prunes first), so the buffer can
// never grow past either limit regardless of traffic shape: a quiet period
// can't let it balloon past the age bound just because volume never hit the
// count bound, and a burst can't let it balloon past the count bound just
// because it happened too fast to hit the age bound.
export const CHAIN_FIREHOSE_SSE_RETAIN_MAX_EVENTS = 500;
export const CHAIN_FIREHOSE_SSE_RETAIN_MAX_AGE_MS = 10 * 60 * 1000;

// #5004 item 1: the two caps above are GLOBAL -- one IP looping connection
// attempts can legitimately consume the entire budget and lock out every
// other client of that transport. This is a per-IP sub-quota (resolved via
// resolveClientIp, workers/config.ts -- the SAME cf-connecting-ip-only
// resolution workers/data-api.ts's rate limiters already use, not a
// separate IP-extraction scheme) checked in ADDITION to, not instead of, the
// global caps above. Deliberately well under them (20 vs. 1000): generous
// enough for any real client (a browser tab or two, a reconnect race) while
// still bounding a single actor to a small slice of the global budget rather
// than all of it. SSE and WS share this same constant (no principled reason
// found for the two transports to need different per-IP headroom) -- see
// handleSubscribe's SSE branch and WS-upgrade branch below.
export const CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP = 20;

// graphql-ws multiplexes many independent `subscribe` operations over ONE
// WebSocket connection (the library only rejects a *duplicate* operation id
// on the same socket, never a total count -- confirmed against its own
// source, no size limit exists there). Without this, the WS connection cap
// above bounds sockets but not subscriptions: a single raw client speaking
// the wire protocol directly (no compliant library required) could open
// unboundedly many `chainEvents` subscriptions on one socket, each one
// costing a real execute()+send() on every future broadcast(). This is a
// GLOBAL cap (matching CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS/_WS_CONNECTIONS'
// own global-not-per-IP shape) checked in subscribeChainEvents below.
export const CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS = 1000;

// #5004 item 2: the per-IP counterpart to the global cap above. The
// WS-connection-count cap (CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP) bounds how
// many graphql-ws SOCKETS one IP can open, but graphql-ws imposes no
// per-socket limit on how many `chainEvents` subscriptions get multiplexed
// onto a single already-open socket -- so a single IP, using just ONE of its
// (now capped) connections, could still multiplex its way up to the entire
// global CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS budget on its own. Checked
// in subscribeChainEvents below, in ADDITION to the global cap, the same
// "sub-quota alongside the global cap" shape CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP
// already established for SSE/WS connections. Reuses that same 20 value --
// no principled reason found for GraphQL-subscription headroom to differ
// from connection headroom, and it's still generous for any real client.
export const CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP = 20;

// Defense-in-depth alongside the per-IP cap above, not a replacement for it:
// CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP is keyed on resolveClientIp,
// which falls back to a shared "anonymous" bucket rather than ever leaving a
// socket untracked -- so in practice it already bounds per-socket multiplexing
// too. This cap doesn't depend on IP resolution at all: it's a hard invariant
// on the SAME connection object graphql-ws hands back from opened(), scoped
// for the life of one socket regardless of how clientIp resolves. Checked in
// subscribeChainEvents below, in ADDITION to both caps above.
export const CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_SOCKET = 16;

// Bounds createAsyncRepeater()'s internal `pending` buffer (below) -- a
// SEPARATE vector from subscription COUNT: even one subscription, once
// admitted past every cap above, could previously accumulate an unbounded
// number of un-consumed broadcast() payloads in memory if its consumer
// stalled (a slow client, a dropped connection graphql-ws hasn't noticed
// yet). Once a subscription's buffer exceeds this, it's dropped instead of
// growing forever -- see createAsyncRepeater's onOverflow.
export const CHAIN_FIREHOSE_GRAPHQL_SUBSCRIPTION_HIGH_WATER_MARK = 64;

// Hibernation tag distinguishing a graphql-ws socket from a plain firehose
// one -- webSocketMessage/webSocketClose/webSocketError route on
// graphqlWsSockets.has(ws) directly rather than this tag (a WeakMap lookup
// is simpler than filtering state.getWebSockets(tag) per callback), but the
// tag is still passed to state.acceptWebSocket so a future admin/debug tool
// can enumerate the two populations separately via state.getWebSockets(tag).
export const GRAPHQL_WS_SOCKET_TAG = "graphql-ws";

type ChainFirehoseFieldValue = string | number | boolean | null;

// Loosely-shaped: the four source tables carry different columns beyond
// `table`/`block_number`, and validateSingleChainFirehoseIngestPayload
// bounds every OTHER field to a bounded scalar rather than enumerating them.
export interface ChainFirehoseIngestPayload {
  table: string;
  block_number: number;
  [key: string]: ChainFirehoseFieldValue;
}

type ValidationResult<T> =
  { ok: true; payload: T } | { ok: false; error: string };

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

// null => no filter (every table). An empty Set means every requested topic
// was unrecognized -- the caller matches nothing, rather than silently
// falling back to "everything" for a typo'd topic name.
export function parseChainFirehoseTopics(
  searchParams: URLSearchParams,
): Set<string> | null {
  const raw = searchParams.get("topics");
  if (!raw) return null;
  const requested = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const matched = requested.filter((entry) => CHAIN_FIREHOSE_TABLES.has(entry));
  return new Set(matched);
}

export function chainFirehoseMatchesTopics(
  payload: { table?: unknown } | null | undefined,
  topics: Set<string> | null | undefined,
): boolean {
  if (topics === null || topics === undefined) return true;
  return topics.has(payload?.table as string);
}

// #8364: server-side netuid filter, the counterpart to the client's own
// (necessarily client-side, pre-this-change) accountEventMatchesNetuid in
// apps/ui/src/hooks/use-chain-stream.ts -- sending only a subnet's own rows
// over the wire instead of every subnet's and filtering after delivery.
// null => no filter. A missing/blank/non-integer/negative `netuid` param
// also degrades to "no filter" rather than a 400: unlike `topics`, which
// validates against a fixed known vocabulary a typo should visibly narrow to
// empty, netuid is open-ended numeric input with no vocabulary to check a
// typo against, so failing open (matching parseChainFirehoseTopics's OWN
// documented exception to itself) is the safer read of "malformed input".
export function parseChainFirehoseNetuidFilter(
  searchParams: URLSearchParams,
): number | null {
  const raw = searchParams.get("netuid");
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

// Only `account_events` rows carry a `netuid` field at all (see
// CHAIN_FIREHOSE_TABLES's own comment: it's one of four columns that table
// carries directly, unlike the other three) -- every other table's rows have
// no netuid to filter on, so they pass through UNFILTERED rather than being
// silently dropped. A client combining `topics=blocks&netuid=1` therefore
// still gets every block: the netuid param simply doesn't apply to a table
// that isn't netuid-scoped, the same way an irrelevant query param is
// ordinarily ignored rather than treated as an implicit zero-result filter.
export function chainFirehoseMatchesNetuid(
  // `ChainFirehoseIngestPayload`'s `netuid` is only reachable via its
  // string-index signature (no table's row type declares it as a named
  // field -- see CHAIN_FIREHOSE_TABLES's own comment on why account_events
  // is looser-typed than the other three), which is too permissive for
  // `chainFirehoseMatchesTopics`'s `{ table?: unknown }` pattern here: TS's
  // no-overlap check rejects a literal `{ netuid?: unknown }` parameter type
  // against that interface. `Record<string, unknown>` matches its actual
  // shape instead.
  payload: Record<string, unknown> | null | undefined,
  netuid: number | null,
): boolean {
  if (netuid === null) return true;
  // ABSENT and NULL are different facts and must not be collapsed.
  //
  // Absent (`undefined`) means the topic carries no subnet dimension at all --
  // a `blocks` payload has no netuid key -- so a netuid filter has nothing to
  // say about it and the row is delivered, as before.
  if (payload == null || payload.netuid === undefined) return true;
  // Explicitly null means THIS event has no subnet: account_events.netuid is a
  // nullable column and enqueue_chain_firehose()'s jsonb_build_object emits the
  // key as null rather than dropping it. That is not a match for any specific
  // netuid, and it especially is not a match for 0 -- which is where it landed,
  // because the guard above only tested `undefined` and left `Number(null) === 0`
  // to decide. netuid 0 is a real, actively-used subscription target, so every
  // subnet-less Transfer was being pushed to root subscribers as if it were theirs.
  if (payload.netuid === null) return false;
  return Number(payload.netuid) === netuid;
}

// Validates ONE already-parsed payload object against the shape
// notify_chain_firehose() actually emits. Deliberately loose on which
// optional fields are present (the three tables carry different columns) but
// strict on: a known `table`, a well-formed `block_number`, and every field
// being a bounded scalar (never nested JSON) -- an oversized or malformed
// payload is rejected as a clean 400 rather than reaching SSE/WS fanout.
// Factored out of validateChainFirehoseIngestPayload (#6672) so a batch-array
// body can run every element through the exact same rules as a lone object.
function validateSingleChainFirehoseIngestPayload(
  parsed: unknown,
): ValidationResult<ChainFirehoseIngestPayload> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "each payload must be a JSON object" };
  }
  const record = parsed as Record<string, unknown>;
  if (!CHAIN_FIREHOSE_TABLES.has(record.table as string)) {
    return {
      ok: false,
      error: `table must be one of ${[...CHAIN_FIREHOSE_TABLES].join(", ")}`,
    };
  }
  if (
    !Number.isInteger(record.block_number) ||
    (record.block_number as number) < 0
  ) {
    return { ok: false, error: "block_number must be a non-negative integer" };
  }
  for (const [key, value] of Object.entries(record)) {
    if (value === null) continue;
    if (typeof value === "string") {
      if (utf8ByteLength(value) > CHAIN_FIREHOSE_MAX_FIELD_STRING_BYTES) {
        return { ok: false, error: `${key} exceeds the field size limit` };
      }
      continue;
    }
    if (typeof value === "number") {
      /* v8 ignore next 3 -- defensive: JSON.parse can never produce a
         non-finite number (Infinity/NaN aren't valid JSON syntax; malformed
         text fails at the JSON.parse call above instead) */
      if (!Number.isFinite(value)) {
        return { ok: false, error: `${key} must be a finite number` };
      }
      continue;
    }
    if (typeof value === "boolean") continue;
    return { ok: false, error: `${key} has an unsupported value type` };
  }
  return { ok: true, payload: record as ChainFirehoseIngestPayload };
}

// Validates a raw ingest body: either ONE JSON object (the original shape --
// see validateSingleChainFirehoseIngestPayload above) or a JSON array of up
// to CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE such objects (#6672's batching --
// see that constant's own comment for why this closes the ingest capacity
// gap without touching the rate limit). Returns `payload` as a single object
// for the former (unchanged shape/behavior for every existing single-object
// caller) or an array for the latter -- handleIngest below dispatches on
// Array.isArray(payload) to broadcast one or many.
export function validateChainFirehoseIngestPayload(
  raw: unknown,
): ValidationResult<ChainFirehoseIngestPayload | ChainFirehoseIngestPayload[]> {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, error: "request body must be a non-empty JSON string" };
  }
  // Sized for the batch case (a lone object can't realistically approach
  // this on its own -- its own per-field caps already bound it far below a
  // single CHAIN_FIREHOSE_MAX_INGEST_BODY_BYTES share of this).
  const maxBodyBytes =
    CHAIN_FIREHOSE_MAX_INGEST_BODY_BYTES * CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE;
  if (utf8ByteLength(raw) > maxBodyBytes) {
    return {
      ok: false,
      error: `request body exceeds ${maxBodyBytes} bytes`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "request body is not valid JSON" };
  }
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return { ok: false, error: "batch array must not be empty" };
    }
    if (parsed.length > CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE) {
      return {
        ok: false,
        error: `batch array exceeds ${CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE} payloads`,
      };
    }
    const payloads: ChainFirehoseIngestPayload[] = [];
    for (const [index, item] of parsed.entries()) {
      const result = validateSingleChainFirehoseIngestPayload(item);
      if (!result.ok) {
        return { ok: false, error: `batch[${index}]: ${result.error}` };
      }
      payloads.push(result.payload);
    }
    return { ok: true, payload: payloads };
  }
  return validateSingleChainFirehoseIngestPayload(parsed);
}

// #8364 added the `id:` line (Last-Event-ID resume); `event: chain` itself is
// UNCHANGED, deliberately -- the shipped, already-tested client contract
// (apps/ui/src/hooks/use-chain-stream.ts's buildChainStreamUrl/onEvent, and
// every consumer built on it since #8444) reads the row's own `table` field
// out of the JSON `data:` payload rather than branching on the SSE `event:`
// name, so renaming it per-kind (as #8364's issue text -- written before this
// endpoint existed -- originally described) would be a breaking change to
// production consumers for no behavioral gain. See the issue for the full
// rationale.
export function formatChainFirehoseSseFrame(
  id: number,
  payload: unknown,
): string {
  return `id: ${id}\nevent: chain\ndata: ${JSON.stringify(payload)}\n\n`;
}

// #8364: the resume-vs-reset decision, extracted as its own pure function so
// the boundary condition has exactly one implementation and can be unit
// tested directly rather than only indirectly through a full SSE round trip.
//
// `oldestRetainedId` is "the smallest id this hub can still prove is
// intact" -- ChainFirehoseHub.oldestRetainedSseEventId() folds the
// log-is-currently-empty case into that SAME reading rather than treating it
// as a special case: when nothing has ever been retained, that method
// returns 1 (nextSseEventId's initial value), so `hasGap` below is false for
// any non-negative lastEventId -- exactly right, since an empty buffer with
// nothing EVER broadcast has nothing to have aged out of. When the buffer
// HAS held events but has since drained (by age, during a quiet stretch),
// nextSseEventId is the correct stand-in for "one past the last id we can
// prove is still intact".
//
// A gap exists when `lastEventId` sits strictly below `oldestRetainedId - 1`
// -- i.e. there is at least one id between what the client last saw and what
// this hub still retains that has since been pruned. `lastEventId ===
// oldestRetainedId - 1` is the exact boundary: the client is asking to
// resume from precisely where the retained log begins, so replaying
// everything with `id > lastEventId` is complete, not a gap. A non-finite
// `lastEventId` (a malformed or missing header value parsed with `Number()`)
// is always treated as a gap -- there's no id to reason about at all.
export function chainFirehoseSseResumeHasGap(
  lastEventId: number,
  oldestRetainedId: number,
): boolean {
  return !Number.isFinite(lastEventId) || lastEventId < oldestRetainedId - 1;
}

// #8364: sent instead of a replay when a reconnecting client's Last-Event-ID
// has aged out of the retained buffer (or wasn't parseable at all) -- tells
// the client its incremental resume can't be trusted, so it must snapshot-
// refetch before trusting further stream frames. No `id:` of its own: a
// reset isn't a numbered event in the stream's sequence, and giving it one
// would let a SECOND aged-out reconnect resume "from" the reset itself
// instead of refetching again.
export function formatChainFirehoseSseResetFrame(): string {
  return `event: reset\ndata: {}\n\n`;
}

// #9583: sent once, at connect, when a client filtered to topics nothing
// publishes. Its own event type so an existing client ignores it (EventSource
// delivers only listened-for types), and no `id:` for the same reason `reset`
// has none -- it is not a numbered event in the stream's sequence, and a
// resuming client must not be able to resume "from" it.
export function formatChainFirehoseTopicNoticeFrame(topics: string[]): string {
  const payload = JSON.stringify({
    code: "topic_not_published",
    topics,
    published: [...CHAIN_FIREHOSE_PUBLISHED_TABLES].sort(),
  });
  return `event: notice\ndata: ${payload}\n\n`;
}

// Sentry METAGRAPHED-3: state.getWebSockets() itself -- not a per-socket
// operation like ws.send()/deserializeAttachment() above, which broadcast()
// already guards individually -- threw a bare Cloudflare "internal error"
// under concurrent load (16 occurrences in the same second, lining up with
// the retired relay's CHAIN_FIREHOSE_FORWARD_CONCURRENCY=16 hitting this
// same DO instance's broadcast() at once). Unguarded, that crashed the whole
// broadcast() call -- losing SSE/GraphQL/MCP/alerter delivery too, not just
// the WS population -- and surfaced to the relay as a 500 requiring a full
// retry. Failing open to an empty array skips only this cycle's plain/
// graphql-ws fanout; every other broadcast population is unaffected, and the
// next broadcast() retries getWebSockets() fresh.
function safeGetWebSockets(
  state: ChainFirehoseHubState,
  tag?: string,
): WebSocket[] {
  try {
    return state.getWebSockets(tag);
  } catch {
    return [];
  }
}

// graphql-ws's wire protocol accepts ANY operation type over the same
// `subscribe` message -- query and mutation included, not just subscription
// (a real client can send `subscription { __typename }`-shaped envelopes
// carrying a query/mutation document just as easily). Left unchecked, that
// would let a client execute the full read API over this WS transport,
// bypassing BOTH /api/v1/graphql POST's rate limiter (graphqlRateLimited,
// workers/api.ts -- never consulted for an upgraded connection) and its
// complexity/depth guards (this function reuses the SAME maxDepthRule/
// maxComplexityRule graphql.ts's POST handler applies, rather than
// defaulting to graphql-ws's bare specifiedRules). Restricting this
// transport to subscription operations only is the actual fix for both --
// wired into makeServer's onSubscribe below. Pure and unit-tested directly
// (no WS connection needed): returns null when the payload is valid, or a
// non-empty GraphQLError[] describing why it was rejected.
export function validateChainEventsSubscribePayload(
  payload: unknown,
  // The schema arrives as a PARAMETER (#10900): importing it statically here
  // is what put the whole graphql module on the Worker startup path. The
  // function stays pure and directly unit-testable — the caller owns when the
  // schema gets evaluated.
  schema: GraphQLSchema,
): readonly GraphQLError[] | null {
  const query = (payload as { query?: unknown } | null | undefined)?.query;
  if (typeof query !== "string" || !query.trim()) {
    return [new GraphQLError("Missing required field: query.")];
  }
  if (new TextEncoder().encode(query).length > GRAPHQL_MAX_QUERY_BYTES) {
    return [new GraphQLError("GraphQL query is too large.")];
  }
  let document: ReturnType<typeof parse>;
  try {
    document = parse(query);
  } catch (err) {
    return [new GraphQLError((err as Error).message)];
  }
  const operationName = (
    payload as { operationName?: string } | null | undefined
  )?.operationName;
  const operation = getOperationAST(document, operationName);
  if (!operation || operation.operation !== "subscription") {
    return [
      new GraphQLError(
        "Only subscription operations are supported over this WebSocket transport; use POST /api/v1/graphql for queries and mutations.",
      ),
    ];
  }
  const validationErrors = validate(schema, document, [
    ...specifiedRules,
    maxDepthRule(GRAPHQL_MAX_DEPTH),
    maxComplexityRule(GRAPHQL_MAX_COMPLEXITY),
  ]);
  return validationErrors.length > 0 ? validationErrors : null;
}

export interface AsyncRepeater<T> {
  push(value: T): void;
  end(): void;
  [Symbol.asyncIterator](): AsyncIterator<T>;
}

// A minimal push-based async iterator: push() delivers a value to whichever
// `next()` call is currently pending (or buffers it if none is), end()
// terminates the sequence. Backs the GraphQL `chainEvents` subscription field
// (#4983, src/graphql.ts's chainEventsSubscribe) -- graphql-js's subscribe()
// consumes this the same way it would any other AsyncIterable subscription
// source. No dependency on graphql/graphql-ws/the DO runtime, so it's fully
// unit-tested on its own.
//
// `pending` is bounded by `highWaterMark`: a stalled consumer (a slow client,
// or a dropped connection graphql-ws hasn't noticed yet) would otherwise let
// push() accumulate payloads forever, a per-subscription memory-exhaustion
// vector independent of the subscription-count caps in subscribeChainEvents
// below. Once the buffer would exceed the mark, the repeater ends itself and
// calls `onOverflow` (subscribeChainEvents wires this to unsubscribe the
// entry) instead of buffering further.
export function createAsyncRepeater<T>({
  highWaterMark = CHAIN_FIREHOSE_GRAPHQL_SUBSCRIPTION_HIGH_WATER_MARK,
  onOverflow = null,
}: {
  highWaterMark?: number;
  onOverflow?: (() => void) | null;
} = {}): AsyncRepeater<T> {
  const pending: T[] = [];
  let waitingResolve: ((result: IteratorResult<T, undefined>) => void) | null =
    null;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    pending.length = 0;
    if (waitingResolve) {
      const resolve = waitingResolve;
      waitingResolve = null;
      resolve({ value: undefined, done: true });
    }
  };
  return {
    push(value: T) {
      if (finished) return;
      if (waitingResolve) {
        const resolve = waitingResolve;
        waitingResolve = null;
        resolve({ value, done: false });
      } else {
        if (pending.length >= highWaterMark) {
          finish();
          if (onOverflow) onOverflow();
          return;
        }
        pending.push(value);
      }
    },
    end() {
      finish();
    },
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<T, undefined>> {
          const next = pending.shift();
          if (next !== undefined) {
            return Promise.resolve({ value: next, done: false });
          }
          if (finished) {
            return Promise.resolve({
              value: undefined,
              done: true,
            });
          }
          return new Promise((resolve) => {
            waitingResolve = resolve;
          });
        },
        return(): Promise<IteratorResult<T, undefined>> {
          finish();
          return Promise.resolve({
            value: undefined,
            done: true,
          });
        },
      };
    },
  };
}

interface SseClientEntry {
  controller: ReadableStreamDefaultController;
  topics: Set<string> | null;
  ip: string;
  // #8364. `netuid` mirrors `topics`' null-means-unfiltered contract.
  // heartbeat/lifetime are the two setInterval/setTimeout handles
  // handleSubscribe's SSE branch starts for this connection -- stored on the
  // entry (rather than only closed over by the stream's own start/cancel
  // callbacks) so BOTH cancel() and the lifetime timeout's own forced-close
  // path can clear the other's timer; without that, a server-initiated close
  // at the lifetime cap would leak the heartbeat interval, since
  // controller.close() does not itself invoke the ReadableStream's cancel().
  netuid: number | null;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  lifetimeTimer?: ReturnType<typeof setTimeout>;
}

// #8364: one retained broadcast, keyed by the monotonically increasing id
// ChainFirehoseHub.recordSseEvent assigns. `ts` is wall-clock ingest time,
// used only to enforce CHAIN_FIREHOSE_SSE_RETAIN_MAX_AGE_MS -- id order
// (not ts order) is what recordSseEvent/handleSubscribe's replay logic
// actually relies on for ordering, since ids are assigned in broadcast order
// by construction.
interface SseRetainedEvent {
  id: number;
  ts: number;
  payload: ChainFirehoseIngestPayload;
}

export interface GraphqlWsConnectionInfo {
  activeSubscriptions: number;
}

interface ChainEventSubscriberEntry {
  repeater: AsyncRepeater<ChainFirehoseIngestPayload> | null;
  topics: Set<string> | null;
  clientIp: string | undefined;
  connection: GraphqlWsConnectionInfo | undefined;
}

interface GraphqlWsSocketEntry {
  onMessageCb?: (data: string) => Promise<void>;
  closedCb?: (code?: number, reason?: string) => Promise<void>;
}

interface ChainEventsGraphqlWsExtra {
  ip: string | undefined;
  graphqlWsConnection: GraphqlWsConnectionInfo;
}

export interface NativeChainHeadSource {
  head(): Promise<number>;
  block(height: number): Promise<HeadBlock>;
  write(block: HeadBlock): Promise<void>;
}

export interface NativeChainLifecycle {
  schema: GraphQLSchema;
  assertActive(): void;
  broadcast(payload: ChainFirehoseIngestPayload): Promise<void>;
  head: NativeChainHeadSource;
}

export interface ChainFirehoseHubEnv
  extends NeonWriteEnv, McpSessionServiceEnv, AlerterServiceEnv {
  CHAIN_HEAD_POLL_ENABLED?: string;
  CHAIN_HEAD_RPC_URL?: string;
  CHAIN_HEAD_POLL_INTERVAL_MS?: string;
  CHAIN_HEAD_EVENT_COUNT_ENABLED?: string;
  CHAIN_HEAD_AUTHOR_ENABLED?: string;
}

// Only the WebSocket-upgrade branch of handleSubscribe below needs a real
// Durable Object runtime (WebSocketPair/state.acceptWebSocket have no Node
// equivalent -- no @cloudflare/vitest-pool-workers/Miniflare in this repo,
// see this module's header comment). Everything else on this class --
// fetch's routing, handleIngest, the SSE branch of handleSubscribe,
// webSocketMessage/Close/Error, and broadcast's fanout to both SSE clients
// and a stubbed state.getWebSockets() -- runs and is unit-tested under plain
// Node/vitest (ReadableStream/CountQueuingStrategy/TextEncoder are real Web
// Streams APIs there), so only that one branch is /* v8 ignore */-marked
// below, not the whole class -- see #4982's issue body ("note any coverage
// gap explicitly rather than skipping silently").
export class ChainFirehoseHub implements DurableObject {
  state: ChainFirehoseHubState;
  env: ChainFirehoseHubEnv;
  native?: NativeChainLifecycle;
  sseClients: Set<SseClientEntry>;
  // #5004 item 1: live SSE/WS connection count per client IP, mirroring
  // sseClients/state.getWebSockets() but keyed by resolveClientIp(request)
  // instead of by connection -- the per-IP sub-quota above. Both WS "modes"
  // (plain firehose and graphql-ws) share wsClientsByIp: they both accept a
  // WebSocketPair from the SAME handleSubscribe entry point and both count
  // against the same per-IP WS budget (see handleSubscribe's WS-upgrade
  // branch). WebSockets are hibernatable and survive fresh DO
  // reconstruction, so wsClientsByIp must be rebuilt from
  // state.getWebSockets() attachments before each WS admission check rather
  // than trusting this constructor-fresh Map alone.
  sseClientsByIp: Map<string, number>;
  wsClientsByIp: Map<string, number>;
  // #4983: GraphQL subscriptions over WS, negotiated via
  // Sec-WebSocket-Protocol on the SAME /subscribe path -- see the class
  // header comment. chainEventSubscribers holds active createAsyncRepeater()
  // instances (one per live `chainEvents` subscription, keyed indirectly
  // via topics); graphqlWsSockets maps a hibernated WebSocket -> the
  // graphql-ws callbacks registered for it (onMessage from the adapter's
  // own onMessage() registration, closed from Server.opened()'s return
  // value) since hibernation delivers messages/close events through this
  // class's own webSocketMessage/webSocketClose, not socket-level listeners.
  chainEventSubscribers: Set<ChainEventSubscriberEntry>;
  // #5004 item 2: live `chainEvents` GraphQL-subscription count per client
  // IP -- the per-IP sub-quota counterpart to sseClientsByIp/wsClientsByIp
  // above, same Map-of-counts shape. Incremented in subscribeChainEvents,
  // decremented in unsubscribeChainEvents (looked up via the clientIp
  // stashed on each chainEventSubscribers entry, since unsubscribe is only
  // ever called with the repeater, not the IP). Same hibernation-survival
  // convention as every other in-memory Map on this class: resets to empty
  // on a fresh DO reconstruction, not meant to survive it.
  chainEventSubscribersByIp: Map<string, number>;
  graphqlWsSockets: WeakMap<WebSocket, GraphqlWsSocketEntry>;
  // #4983 MCP half: the most recent broadcast payload, for the
  // metagraph://chain/stream MCP resource's resources/read (a pointer/
  // notification-only protocol -- the client always re-reads current state
  // rather than the notification carrying it, see notifyMcpSessions).
  // mcpSubscribedSessions holds the STRING session ids interested in that
  // one resource (not connection objects -- MCP sessions are
  // McpSessionHub, a SEPARATE Durable Object per session id, reached by
  // name, not a live handle this class holds onto).
  latestPayload: ChainFirehoseIngestPayload | null;
  mcpSubscribedSessions: Set<string>;
  mcpMembershipHydration?: Promise<void>;
  mcpMembershipWrites: Promise<void> = Promise.resolve();
  mcpMembershipUnavailableReported = false;
  graphqlWsServer: GraphqlWsServer<ChainEventsGraphqlWsExtra>;
  // #8364: the SSE Last-Event-ID resume buffer. nextSseEventId is the id the
  // NEXT recorded event will receive (so it also doubles as "one past the
  // highest id ever assigned" when the log is currently empty -- see
  // handleSubscribe's resume-vs-reset decision, which relies on exactly that
  // reading). Resets to empty/1 on a fresh DO reconstruction, same
  // not-meant-to-survive-hibernation convention as every other in-memory Map/
  // Set on this class -- a reconnect after a DO restart simply finds nothing
  // to replay and gets a plain fresh stream, not a reset frame (there is
  // nothing to have aged out of an empty buffer).
  sseEventLog: SseRetainedEvent[];
  nextSseEventId: number;
  // The last head-poller failure message sent to the $exception inbox. In-
  // memory on purpose (same not-meant-to-survive-hibernation convention as
  // the Maps/Sets above): a DO restart re-capturing one event per surviving
  // failure is the desired behavior, not a leak.
  lastCapturedHeadPollerError?: string;

  constructor(
    state: ChainFirehoseHubState,
    env: ChainFirehoseHubEnv,
    native?: NativeChainLifecycle,
  ) {
    this.state = state;
    this.env = env;
    this.native = native;
    this.sseClients = new Set();
    this.sseClientsByIp = new Map();
    this.wsClientsByIp = new Map();
    this.chainEventSubscribers = new Set();
    this.chainEventSubscribersByIp = new Map();
    this.graphqlWsSockets = new WeakMap();
    this.latestPayload = null;
    this.mcpSubscribedSessions = new Set();
    this.sseEventLog = [];
    this.nextSseEventId = 1;
    this.graphqlWsServer = makeServer<
      ConnectionInitMessage["payload"],
      ChainEventsGraphqlWsExtra
    >({
      // A FUNCTION, so the schema module is evaluated on the first subscribe
      // rather than in this Durable Object's constructor (#10900) — graphql-ws
      // resolves a promise-returning schema option per operation.
      schema: () => this.native?.schema ?? chainEventsGraphqlSchema(),
      execute,
      subscribe,
      // graphql-ws only invokes these once a real connection_init/subscribe
      // message lands over an actual WebSocketPair upgrade; same
      // reachability class as handleSubscribe's own v8-ignored branch.
      // validateChainEventsSubscribePayload (the actual decision logic
      // onSubscribe delegates to) is unit-tested directly.
      /* v8 ignore start */
      onSubscribe: async (_ctx, _id, payload) =>
        validateChainEventsSubscribePayload(
          payload,
          this.native?.schema ?? (await chainEventsGraphqlSchema()),
        ) || undefined,
      // #5004 item 2: ctx.extra is whatever this.graphqlWsServer.opened() was
      // called with as its second argument (graphql-ws's own Context.extra
      // field -- confirmed against its type definitions, not guessed) --
      // handleSubscribe's isGraphqlWs branch below passes { ip: clientIp,
      // graphqlWsConnection }. Threading both into context makes them
      // reachable as context.clientIp/context.graphqlWsConnection in
      // src/graphql.ts's chainEventsSubscribe resolver, which passes them on
      // to subscribeChainEvents for the per-IP and per-socket caps.
      context: (ctx) => ({
        [GRAPHQL_SUBSCRIPTION_CONTEXT_KEY]: this,
        clientIp: ctx.extra.ip,
        graphqlWsConnection: ctx.extra.graphqlWsConnection,
      }),
      /* v8 ignore stop */
    });
  }

  // Registered as context.chainFirehose by graphqlWsServer above; called from
  // src/graphql.ts's chainEventsSubscribe field resolver. Mirrors the SSE/WS
  // firehose's own topic-filter semantics (chainFirehoseMatchesTopics).
  // Returns null (not a repeater) at the global cap
  // (CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS), the per-IP cap
  // (CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP), or the per-socket cap
  // (CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_SOCKET) -- the resolver must
  // throw a GraphQLError for any of the three, never treat null as "no
  // filter"/an empty stream.
  //
  // #5004 item 2: `clientIp` is threaded from the WS upgrade through
  // graphql-ws's opened()/context() chain into src/graphql.ts's
  // chainEventsSubscribe resolver, which passes it here as context.clientIp
  // -- see graphqlWsServer's context callback above for how ctx.extra.ip gets
  // there. `clientIp` may be undefined for callers that don't go through the
  // real WS/graphql-ws path -- in production, context.clientIp is always
  // populated (resolveClientIp, workers/config.ts, falls back to a fixed
  // "anonymous" bucket rather than ever returning undefined), so the only
  // real source of a falsy clientIp here is a direct programmatic call with
  // fewer arguments (e.g. existing unit tests) -- treated the same
  // untracked/anonymous-bucket way handleSubscribe's SSE/WS branches already
  // handle a missing IP, so the per-IP check is simply skipped rather than
  // crashing or double-counting under a bogus key.
  //
  // `connection` is the SAME object stamped on ctx.extra.graphqlWsConnection
  // at opened()-time (one per socket, `{ activeSubscriptions: 0 }`) --
  // threaded through the identical context() chain as clientIp. Unlike the
  // per-IP cap, this doesn't depend on IP resolution at all: it's a hard,
  // socket-scoped invariant, defense-in-depth alongside (not instead of) the
  // per-IP cap -- see CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_SOCKET's
  // own comment for why both are worth having.
  subscribeChainEvents(
    topics: Set<string> | null,
    clientIp: string | undefined,
    connection: GraphqlWsConnectionInfo | undefined,
  ): AsyncRepeater<ChainFirehoseIngestPayload> | null {
    this.native?.assertActive();
    if (
      this.chainEventSubscribers.size >=
      CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS
    ) {
      return null;
    }
    if (
      clientIp &&
      (this.chainEventSubscribersByIp.get(clientIp) || 0) >=
        CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP
    ) {
      return null;
    }
    const activeForSocket = connection?.activeSubscriptions ?? 0;
    if (
      activeForSocket >= CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_SOCKET
    ) {
      return null;
    }
    const entry: ChainEventSubscriberEntry = {
      repeater: null,
      topics,
      clientIp,
      connection,
    };
    // onOverflow (a stalled consumer exceeding the repeater's high-water
    // mark, see createAsyncRepeater above) unsubscribes through the SAME
    // path a normal unsubscribe does, so the per-IP/per-socket counters
    // release exactly like any other cleanup.
    const repeater = createAsyncRepeater<ChainFirehoseIngestPayload>({
      onOverflow: () => this.unsubscribeChainEvents(repeater),
    });
    entry.repeater = repeater;
    this.chainEventSubscribers.add(entry);
    if (clientIp) {
      this.chainEventSubscribersByIp.set(
        clientIp,
        (this.chainEventSubscribersByIp.get(clientIp) || 0) + 1,
      );
    }
    if (connection) connection.activeSubscriptions = activeForSocket + 1;
    return repeater;
  }

  unsubscribeChainEvents(repeater: AsyncRepeater<ChainFirehoseIngestPayload>) {
    for (const entry of this.chainEventSubscribers) {
      if (entry.repeater === repeater) {
        entry.repeater.end();
        this.chainEventSubscribers.delete(entry);
        if (entry.clientIp) {
          const count = this.chainEventSubscribersByIp.get(entry.clientIp);
          if (count) {
            if (count <= 1) {
              this.chainEventSubscribersByIp.delete(entry.clientIp);
            } else {
              this.chainEventSubscribersByIp.set(entry.clientIp, count - 1);
            }
          }
        }
        if (entry.connection) {
          entry.connection.activeSubscriptions = Math.max(
            0,
            (entry.connection.activeSubscriptions ?? 1) - 1,
          );
        }
        return;
      }
    }
  }

  // Called by McpSessionHub (via its own /subscribe route) when a session
  // subscribes to metagraph://chain/stream, and on unsubscribe/termination.
  // Idempotent either way (Set semantics) -- a session double-subscribing or
  // unsubscribing something it never subscribed to is a harmless no-op.
  async hydrateMcpSubscriptions(): Promise<void> {
    if (!this.mcpMembershipHydration) {
      this.mcpMembershipHydration = (async () => {
        const stored = await this.state.storage.get("mcp:subscribed-sessions");
        if (
          stored !== undefined &&
          (!Array.isArray(stored) ||
            stored.some((id) => typeof id !== "string" || !id))
        )
          throw new Error("Invalid persisted MCP subscription membership");
        if (Array.isArray(stored)) {
          for (const id of stored) this.mcpSubscribedSessions.add(id);
        }
      })().catch((error) => {
        this.mcpMembershipHydration = undefined;
        throw error;
      });
    }
    await this.mcpMembershipHydration;
  }

  async updateMcpSubscription(
    sessionId: string,
    subscribed: boolean,
  ): Promise<void> {
    const pending = this.mcpMembershipWrites.then(async () => {
      await this.hydrateMcpSubscriptions();
      const next = new Set(this.mcpSubscribedSessions);
      if (subscribed) next.add(sessionId);
      else next.delete(sessionId);
      const value = [...next].sort();
      if (
        new TextEncoder().encode(JSON.stringify(value)).byteLength >
        120 * 1024
      )
        throw new RangeError(
          "MCP subscription membership exceeds storage budget",
        );
      await this.state.storage.put("mcp:subscribed-sessions", value);
      this.mcpSubscribedSessions = next;
    });
    this.mcpMembershipWrites = pending.catch(() => {});
    await pending;
  }

  mcpSubscribeSession(sessionId: string) {
    this.mcpSubscribedSessions.add(sessionId);
  }

  mcpUnsubscribeSession(sessionId: string) {
    this.mcpSubscribedSessions.delete(sessionId);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/ingest" && request.method === "POST") {
      return this.handleIngest(request);
    }
    if (url.pathname === "/subscribe") {
      return this.handleSubscribe(request, url);
    }
    // #204: arm (or re-arm) the head poller. Called from the main worker's
    // 15-minute cron as a self-healing bootstrap -- if the alarm chain ever
    // dies (deploy, DO eviction mid-error), the next cron tick restarts it.
    //
    // AN OVERDUE ALARM IS A DEAD ONE, and repairing only the MISSING case was
    // a bootstrap that could not reach the failure it exists for (#10766) --
    // the same fault #10764 fixed in the neon write buffer's enqueue, on a
    // different grace period and for the reason spelled out at
    // CHAIN_HEAD_ALARM_OVERDUE_MS.
    // `getAlarm()` returns the scheduled time, not a liveness check, so an
    // alarm whose handler never ran -- the storage reset mid-`setAlarm`, the
    // eviction between scheduling and firing -- reads as armed forever and
    // this branch left it alone. The lane then sits until something else
    // happens to touch the object, which is why `/api/v1/chain/indexer-lag`
    // measured a write-latency tail out to 24 minutes against a p50 of 36
    // seconds, and why the 20-minute chain-detail staleness alarm fires
    // occasionally on a lane that is otherwise keeping pace.
    if (url.pathname === "/poll-start" && request.method === "POST") {
      const existing = await this.state.storage.getAlarm();
      const now = Date.now();
      const overdue =
        existing !== null && existing < now - CHAIN_HEAD_ALARM_OVERDUE_MS;
      if (existing === null || overdue) {
        await this.state.storage.setAlarm(now + 1000);
      }
      return new Response(
        JSON.stringify({
          ok: true,
          armed: existing === null,
          // Distinct from `armed` on purpose: a caller (and the cron log)
          // should be able to tell "the poller was not running" apart from
          // "the poller was wedged", because they have different causes.
          rearmed: overdue,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.pathname === "/latest") {
      return new Response(JSON.stringify({ payload: this.latestPayload }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    // PARSED, NOT CAST (#11194). `as { sessionId: string }` over a body that
    // lacks it put `undefined` into `mcpSubscribedSessions`, and the broadcast
    // loop calls `idFromName(sessionId)` on every member of that Set for every
    // block -- so one malformed POST cost a throw per block, forever, swallowed
    // by that loop's own best-effort `catch`, with nothing that ever removes
    // the poisoned entry. A 400 here is the same call, refused where it can be
    // seen.
    if (url.pathname === "/mcp-subscribe" && request.method === "POST") {
      const body = await parseRequestBody(
        request,
        HubRequiredSessionIdBodySchema,
      );
      if (!body) return badRequest("sessionId is required");
      await this.updateMcpSubscription(body.sessionId, true);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/mcp-unsubscribe" && request.method === "POST") {
      const body = await parseRequestBody(
        request,
        HubRequiredSessionIdBodySchema,
      );
      if (!body) return badRequest("sessionId is required");
      await this.updateMcpSubscription(body.sessionId, false);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }

  // #204: the head poller. With the box-side relay gone, the hub polls the
  // public archive endpoint itself -- blocks lane only (the other three lanes
  // need SCALE decode, which is the Containers indexer's job, #209). Each new
  // block is BOTH broadcast (the stream every subscriber already speaks) and
  // offered to blocks_head. Live progress is distinct from the next durable
  // write intent; a failed sink write must not freeze serving or skip repair.
  // The alarm always re-arms, error or not: a poller that stops on one bad RPC
  // response is an outage, one that skips a tick is a hiccup.
  async alarm(): Promise<void> {
    const interval = Number(this.env.CHAIN_HEAD_POLL_INTERVAL_MS) || 6000;
    try {
      if (this.env.CHAIN_HEAD_POLL_ENABLED !== "true") return; // kill switch
      const rpcUrl =
        this.env.CHAIN_HEAD_RPC_URL || "https://archive.chain.opentensor.ai";
      // Checked, not asserted. `get<number>` named a type for a value some
      // earlier deploy wrote, and named it about storage that returns whatever
      // was put there. A string cursor wedges this lane permanently and
      // silently: heightsToEmit does `lastSeen + 1`, which CONCATENATES for a
      // string, so "14" + 1 is "141" and the emit loop starts past the head
      // and never runs. Measured, not reasoned -- heightsToEmit("14", 16) and
      // heightsToEmit("14", 99) both return []. Nothing is emitted, so nothing
      // is put back, so the bad cursor is never overwritten and the lane stays
      // silent at every head forever, with no error to alarm on.
      const storedLastSeen = await this.state.storage.get("head:last_seen");
      const lastSeen =
        typeof storedLastSeen === "number" &&
        Number.isSafeInteger(storedLastSeen) &&
        storedLastSeen >= 0 &&
        storedLastSeen < Number.MAX_SAFE_INTEGER
          ? storedLastSeen
          : null;
      const head = this.native
        ? await this.native.head.head()
        : await fetchHeadNumber(rpcUrl);
      if (!Number.isSafeInteger(head) || head === Number.MAX_SAFE_INTEGER)
        throw new Error("head height cannot produce a safe persistence cursor");
      // last_seen is live delivery progress, not a durable write receipt.
      // Pin the next write BEFORE advancing that live cursor so a sink outage
      // survives eviction and an unchanged head still gets retried. Adoption
      // resumes the legacy live position; it cannot certify older writes.
      const storedWriteNext = await this.state.storage.get("head:write_next");
      const writeNext =
        typeof storedWriteNext === "number" &&
        Number.isSafeInteger(storedWriteNext) &&
        storedWriteNext >= 0 &&
        storedWriteNext < Number.MAX_SAFE_INTEGER
          ? storedWriteNext
          : lastSeen === null
            ? head
            : lastSeen + 1;
      if (storedWriteNext !== writeNext)
        await this.state.storage.put("head:write_next", writeNext);
      const plan = planHeadPoll(lastSeen, writeNext, head);
      const blocks = new Map<
        number,
        Awaited<ReturnType<typeof fetchBlockAt>>
      >();
      const readBlock = async (height: number) => {
        const cached = blocks.get(height);
        if (cached) return cached;
        // #9417: read the event count too, so a block is complete the moment
        // it is seen rather than ~30s later when the Containers indexer lands
        // its decode. Kill-switched like the poll itself -- it is one extra
        // storage read per block, and the whole 11-17 KB blob comes back to
        // read a 1-4 byte prefix, so it must be instantly disableable if the
        // archive endpoint objects to the volume.
        const block = this.native
          ? await this.native.head.block(height)
          : await fetchBlockAt(
              rpcUrl,
              height,
              fetch,
              Date.now,
              this.env.CHAIN_HEAD_EVENT_COUNT_ENABLED !== "false",
              // #9455: derive the author too, so the head window can answer "who
              // produced this block" instead of showing null until the decode lane
              // catches up ~10-20 minutes later. Separately kill-switched from the
              // event count -- it is its own extra storage read per block, and the
              // two should be disableable independently if the endpoint objects to
              // either one's volume.
              this.env.CHAIN_HEAD_AUTHOR_ENABLED !== "false",
            );
        // Neither a cast nor a runtime check. `fetchBlockAt` returns a
        // `HeadBlock`, whose schema is declared "scalar fields only, per the
        // ingest validator's rules ... so it must not be constructible here" --
        // which is the guarantee the old
        // `block as unknown as ChainFirehoseIngestPayload` asserted past.
        //
        // A `validateSingleChainFirehoseIngestPayload` call here was the first
        // fix, and mutation-testing showed the branch could never fire:
        // `fetchBlockAt` THROWS on a malformed response rather than assembling
        // a partial payload. The compiler proves the rest, once (#11339).
        blocks.set(height, block);
        return block;
      };
      // Serving remains live even when the independent D1 write is failing.
      for (const height of plan.live) {
        const block = await readBlock(height);
        await this.broadcast(block);
        await this.state.storage.put("head:last_seen", height);
      }
      const committed = new Set<number>();
      let repairFailure: { error: unknown } | undefined;
      for (const height of plan.writes) {
        let block: Awaited<ReturnType<typeof fetchBlockAt>>;
        try {
          block = await readBlock(height);
        } catch (error) {
          repairFailure = { error };
          break;
        }
        if (this.native) await this.native.head.write(block);
        else {
          const write = await mirrorBlocksHeadToNeon(
            this.env,
            this.state,
            block,
          );
          if (write.result?.ok !== true)
            throw new Error("blocks_head write was not committed");
        }
        committed.add(height);
        // A failed/ambiguous cursor put retries the same idempotent UPSERT.
        await this.state.storage.put("head:write_next", height + 1);
      }
      // Keep the current persisted view live during bounded repair, including
      // when an older RPC block is unavailable. Out-of-order success is NOT
      // contiguous progress. A failed sink above skips this phase to avoid a
      // storm of doomed writes against the same unavailable owner.
      for (const height of plan.live) {
        if (committed.has(height)) continue;
        const block = await readBlock(height);
        if (this.native) await this.native.head.write(block);
        else {
          const write = await mirrorBlocksHeadToNeon(
            this.env,
            this.state,
            block,
          );
          if (write.result?.ok !== true)
            throw new Error("live blocks_head write was not committed");
        }
      }
      if (repairFailure) throw repairFailure.error;
    } catch (error) {
      const message = String((error as Error)?.message);
      console.error("[head-poller]", message);
      // The poller retries every ~6s, so an RPC outage repeats the identical
      // failure thousands of times -- capture only when the failure CHANGES
      // (first occurrence, or a different message), the same storm control
      // workers/data-api.ts applies to schema drift. console.error above
      // stays unconditional; per-tick detail is cheap in logs.
      if (message !== this.lastCapturedHeadPollerError) {
        this.lastCapturedHeadPollerError = message;
        await recordExceptionEvent(this.env, { error, route: "head-poller" });
      }
    } finally {
      // #11021: a deploy evicts this object, and once reset EVERY storage
      // operation rejects -- including this one, in a `finally`, where there is
      // nothing left to catch it. That is how a deploy became an uncaught
      // `outcome: exception` on ChainFirehoseHub.alarm.
      //
      // Safe to swallow, and only because the repair already exists: the
      // 15-minute cron's `/poll-start` re-arms an alarm that is MISSING OR
      // OVERDUE (#10766), and its comment names this exact case -- "an alarm
      // whose handler never ran -- the storage reset mid-`setAlarm`". So the
      // chain restarts within one cron tick rather than being lost.
      //
      // Narrow on purpose. Any OTHER setAlarm failure is still reported --
      // recorded rather than rethrown, because a throw out of a `finally`
      // masks whatever the `try` was propagating (eslint no-unsafe-finally)
      // and, here, would only become the uncaught exception this change
      // exists to remove. Recording keeps the signal: a hub that has genuinely
      // stopped scheduling must not look like a deploy, which is the silence
      // #10991's alarm work exists to prevent.
      try {
        await this.state.storage.setAlarm(Date.now() + interval);
      } catch (error) {
        if (!isDurableObjectReset(error)) {
          console.error(
            "[head-poller] setAlarm",
            String((error as Error)?.message),
          );
          await recordExceptionEvent(this.env, {
            error,
            route: "head-poller-setalarm",
          });
        }
      }
    }
  }

  async handleIngest(request: Request): Promise<Response> {
    const raw = await request.text();
    const result = validateChainFirehoseIngestPayload(raw);
    if (!result.ok) {
      return new Response(JSON.stringify({ error: result.error }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    // #6672: a batch-array payload broadcasts each element in turn, not
    // concurrently -- broadcast() iterates shared mutable state (sseClients,
    // mcpSubscribedSessions) and awaits an external AlerterHub call; there's
    // no established concurrent-broadcast precedent in this class, and a
    // batch is small (CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE) so the added
    // latency is bounded. A single-object payload's behavior is unchanged.
    if (Array.isArray(result.payload)) {
      for (const payload of result.payload) {
        await this.broadcast(payload);
      }
    } else {
      await this.broadcast(result.payload);
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 202,
      headers: { "content-type": "application/json" },
    });
  }

  handleSubscribe(request: Request, url: URL): Response {
    this.native?.assertActive();
    const topics = parseChainFirehoseTopics(url.searchParams);
    // #8364: only meaningful for the SSE branch below (WS/graphql-ws have no
    // Last-Event-ID/netuid concept in this class) -- parsed up here anyway so
    // both branches see the same URL-parsing shape as `topics` above.
    const netuid = parseChainFirehoseNetuidFilter(url.searchParams);

    /* v8 ignore start -- WebSocketPair/state.acceptWebSocket have no Node
       equivalent; see this class's header comment. */
    if (request.headers.get("upgrade") === "websocket") {
      if (
        this.state.getWebSockets().length >= CHAIN_FIREHOSE_MAX_WS_CONNECTIONS
      ) {
        return chainFirehoseCapRefusal(
          "ws-global",
          this.state.getWebSockets().length,
          CHAIN_FIREHOSE_MAX_WS_CONNECTIONS,
        );
      }
      // #5004 item 1: per-IP sub-quota, checked in addition to the global cap
      // above. Applies to BOTH WS "modes" below (plain firehose and
      // graphql-ws) -- both accept a WebSocketPair from this same branch and
      // share wsClientsByIp, so one IP can't work around the cap by opening
      // graphql-ws sockets instead of plain ones (or vice versa). Same 503
      // shape as the global-cap response above; no need for a distinct error
      // -- a client can't act on the difference and both mean "try later".
      const clientIp = resolveClientIp(request);
      this.rebuildWsClientsByIp();
      if (
        (this.wsClientsByIp.get(clientIp) || 0) >=
        CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP
      ) {
        return chainFirehoseCapRefusal(
          "ws-per-ip",
          this.wsClientsByIp.get(clientIp) ?? 0,
          CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP,
          clientIp,
        );
      }
      const requestedProtocols = (
        request.headers.get("sec-websocket-protocol") || ""
      )
        .split(",")
        .map((protocol) => protocol.trim());
      const isGraphqlWs = requestedProtocols.includes(
        GRAPHQL_TRANSPORT_WS_PROTOCOL,
      );

      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      if (isGraphqlWs) {
        this.state.acceptWebSocket(server, [GRAPHQL_WS_SOCKET_TAG]);
        // #5004 item 1: stamp the accepting IP into the attachment (like the
        // plain-firehose branch below stamps topics) so webSocketClose/
        // webSocketError -- which only ever receive the ws, not the original
        // request -- can look it up to release this IP's wsClientsByIp slot.
        // graphql-ws itself never reads this attachment, and this branch
        // never sets `topics` (that's a plain-firehose-only concept), so
        // there's no key collision to worry about.
        server.serializeAttachment({ ip: clientIp });
        this.wsClientsByIp.set(
          clientIp,
          (this.wsClientsByIp.get(clientIp) || 0) + 1,
        );
        const adapterSocket: GraphqlWsSocket = {
          protocol: GRAPHQL_TRANSPORT_WS_PROTOCOL,
          send: (data: string) => server.send(data),
          close: (code?: number, reason?: string) => server.close(code, reason),
          onMessage: (cb: (data: string) => Promise<void>) => {
            const entry = this.graphqlWsSockets.get(server) || {};
            entry.onMessageCb = cb;
            this.graphqlWsSockets.set(server, entry);
          },
        };
        // #5004 item 2: `extra` (this call's second argument) is what
        // graphql-ws exposes as ctx.extra to the context() callback above --
        // passing { ip: clientIp, graphqlWsConnection } here is what makes
        // context.clientIp/context.graphqlWsConnection (and therefore the
        // per-IP and per-socket GraphQL-subscription caps in
        // subscribeChainEvents) possible at all. graphqlWsConnection is a
        // fresh, socket-scoped counter object -- one per opened() call, so
        // one per WebSocket, never shared across sockets.
        const closedCb = this.graphqlWsServer.opened(adapterSocket, {
          ip: clientIp,
          graphqlWsConnection: { activeSubscriptions: 0 },
        });
        const entry = this.graphqlWsSockets.get(server) || {};
        entry.closedCb = closedCb;
        this.graphqlWsSockets.set(server, entry);
        return new Response(null, {
          status: 101,
          webSocket: client,
          headers: { "sec-websocket-protocol": GRAPHQL_TRANSPORT_WS_PROTOCOL },
        });
      }

      this.state.acceptWebSocket(server);
      // #5004 item 1: `ip` alongside `topics` in the SAME attachment object
      // -- webSocketClose/webSocketError read it back via
      // ws.deserializeAttachment() to release this IP's wsClientsByIp slot.
      server.serializeAttachment({
        topics: topics === null ? null : [...topics],
        ip: clientIp,
      });
      this.wsClientsByIp.set(
        clientIp,
        (this.wsClientsByIp.get(clientIp) || 0) + 1,
      );
      return new Response(null, { status: 101, webSocket: client });
    }
    /* v8 ignore stop */

    if (this.sseClients.size >= CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS) {
      return chainFirehoseCapRefusal(
        "sse-global",
        this.sseClients.size,
        CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS,
      );
    }

    // #5004 item 1: per-IP sub-quota, checked in addition to the global cap
    // above. Same 503 shape as the global-cap response -- see the WS-upgrade
    // branch's identical comment above for why no distinct error is used.
    const clientIp = resolveClientIp(request);
    const sseForIp = this.sseClientsByIp.get(clientIp) || 0;
    if (sseForIp >= CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP) {
      // Read once: the guard has already proved this is at the cap, so a second
      // `|| 0` in the refusal would be a branch that cannot be taken.
      return chainFirehoseCapRefusal(
        "sse-per-ip",
        sseForIp,
        CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP,
        clientIp,
      );
    }

    const encoder = new TextEncoder();
    // start()/cancel() below are ARROW functions specifically so `this`
    // inside them stays the ChainFirehoseHub instance rather than the
    // object literal passed to ReadableStream (a plain-function property
    // would rebind `this` to that literal) -- addSseClient/removeSseClient
    // are the single add/remove path for BOTH this.sseClients and
    // this.sseClientsByIp, so the two can never drift out of sync --
    // broadcast()'s own two cleanup paths below route through
    // removeSseClient too, not a direct sseClients.delete().
    // #8364: EventSource sets this HEADER automatically on every reconnect
    // once it has seen at least one `id:`-bearing frame -- no client code
    // required. Read once, up front, rather than inside start() below: it's
    // a property of the REQUEST, not of anything the stream constructs.
    const lastEventIdHeader = request.headers.get("Last-Event-ID");

    let entry: SseClientEntry;
    const stream = new ReadableStream(
      {
        start: (controller) => {
          entry = { controller, topics, ip: clientIp, netuid };
          this.addSseClient(entry);
          controller.enqueue(encoder.encode(": connected\n\n"));

          // #9583: before any data frame, tell a client that filtered to
          // topics nothing publishes -- otherwise the silence that follows
          // reads as a quiet chain rather than an absent producer.
          const unpublished = unpublishedChainFirehoseTopics(topics);
          if (unpublished.length > 0) {
            controller.enqueue(
              encoder.encode(formatChainFirehoseTopicNoticeFrame(unpublished)),
            );
          }

          // #8364: Last-Event-ID resume.
          if (lastEventIdHeader !== null) {
            const lastEventId = Number(lastEventIdHeader);
            const hasGap = chainFirehoseSseResumeHasGap(
              lastEventId,
              this.oldestRetainedSseEventId(),
            );
            if (hasGap) {
              controller.enqueue(
                encoder.encode(formatChainFirehoseSseResetFrame()),
              );
            } else {
              for (const recorded of this.sseEventLog) {
                if (recorded.id <= lastEventId) continue;
                if (!chainFirehoseMatchesTopics(recorded.payload, topics)) {
                  continue;
                }
                if (!chainFirehoseMatchesNetuid(recorded.payload, netuid)) {
                  continue;
                }
                controller.enqueue(
                  encoder.encode(
                    formatChainFirehoseSseFrame(recorded.id, recorded.payload),
                  ),
                );
              }
            }
          }

          // #8364: heartbeat. A `try` around the enqueue because a client that
          // disconnected without the runtime having called cancel() yet (a real
          // possibility -- cancel() timing is UA-dependent) would otherwise
          // throw here and leave the interval itself still running.
          //
          // The catch RELEASES rather than doing nothing. A throwing enqueue is
          // not noise to be swallowed: it is the disconnect signal for exactly
          // the case cancel() did not cover, and it is the only one that
          // arrives promptly. Waiting instead for the lifetime timeout meant a
          // client that had already vanished held its per-IP slot for up to an
          // hour, so 20 such ghosts returned 503 "too many connections" to a
          // caller with no live connections at all -- a quota spent on
          // subscribers that no longer exist (#9489). Releasing here bounds
          // that at one heartbeat interval instead.
          //
          // Safe against the other three release paths: removeSseClient is
          // idempotent (it returns early when the entry is already gone) and
          // clears this very interval, so a later cancel() or lifetime timeout
          // cannot double-release, whichever order they land in.
          entry.heartbeatTimer = setInterval(() => {
            try {
              this.native?.assertActive();
              controller.enqueue(encoder.encode(": heartbeat\n\n"));
            } catch {
              try {
                controller.close();
              } catch {
                // already closed by the runtime -- the release below is what
                // this tick is actually here for.
              }
              this.removeSseClient(entry);
            }
          }, CHAIN_FIREHOSE_SSE_HEARTBEAT_INTERVAL_MS);

          // #8364: max connection lifetime. removeSseClient (not a bare
          // cleanup here) because a server-initiated controller.close()
          // does NOT itself invoke this ReadableStream's cancel() -- that
          // callback only fires on CONSUMER-side cancellation, so the
          // producer side has to release its own bookkeeping (including
          // clearing the heartbeat interval, which removeSseClient now
          // does) rather than relying on cancel() to do it. removeSseClient
          // is idempotent, so this can never double-release if cancel()
          // also runs, whichever order the two land in.
          entry.lifetimeTimer = setTimeout(() => {
            try {
              controller.close();
            } catch {
              // already closed
            }
            this.removeSseClient(entry);
          }, CHAIN_FIREHOSE_SSE_MAX_CONNECTION_LIFETIME_MS);
        },
        cancel: () => {
          this.removeSseClient(entry);
        },
      },
      new CountQueuingStrategy({
        highWaterMark: CHAIN_FIREHOSE_SSE_HIGH_WATER_MARK,
      }),
    );
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
        "x-content-type-options": "nosniff",
        connection: "keep-alive",
      },
    });
  }

  // #5004 item 1: the single add path for an SSE client -- registers `entry`
  // in BOTH this.sseClients (the existing global-cap membership set) and
  // this.sseClientsByIp (the per-IP sub-quota), together, so the two never
  // drift apart. `entry.ip` is set by handleSubscribe's SSE branch above.
  /**
   * Fire-and-forget telemetry. A Durable Object has no ExecutionContext, so
   * this uses DurableObjectState.waitUntil where the runtime provides it and
   * otherwise runs detached -- never awaited, and never able to fail a
   * connection operation or a broadcast.
   */
  private emitTelemetry(route: string, ok: boolean): void {
    try {
      const pending = Promise.resolve(
        recordUsageEvent(this.env, {
          route: `chain-firehose-hub:${route}`,
          ok,
          // A connection open/close is an event, not a span of work -- there
          // is no meaningful duration to report, and reporting 0 would be a
          // fabricated measurement rather than an absent one.
          durationMs: 0,
        }),
      ).catch(() => false);
      this.state.waitUntil(pending);
    } catch {
      // Telemetry must never surface into the firehose path.
    }
  }

  addSseClient(entry: SseClientEntry) {
    this.sseClients.add(entry);
    this.sseClientsByIp.set(
      entry.ip,
      (this.sseClientsByIp.get(entry.ip) || 0) + 1,
    );
    // #8997: CONNECTION LIFECYCLE ONLY. This class is per-chain-event by
    // nature -- broadcast() fans out on every firehose row -- so instrumenting
    // it the way the other three Durable Objects were instrumented would make
    // it the single largest new event source in the project, on an account
    // already ~30x over its PostHog free tier (#9004).
    //
    // A connection open/close is bounded by how many clients connect, not by
    // how busy the chain is, and it is the signal that actually answers "is
    // anyone consuming the firehose, and are they staying connected". Nothing
    // is emitted per broadcast, per row, or per subscriber fan-out.
    this.emitTelemetry("sse-open", true);
  }

  // #8364: assigns the next monotonic id to a broadcast payload and appends
  // it to the retained-event log, pruning by BOTH bounds
  // (CHAIN_FIREHOSE_SSE_RETAIN_MAX_EVENTS / _MAX_AGE_MS) on every call -- see
  // those constants' own comment for why both run unconditionally rather
  // than picking one bound based on current traffic shape. Called once per
  // broadcast() (not once per matching client), so retained ids stay dense
  // and gap-free regardless of how many -- or how few -- clients happen to be
  // connected when a given payload arrives.
  recordSseEvent(payload: ChainFirehoseIngestPayload): number {
    const id = this.nextSseEventId;
    this.nextSseEventId += 1;
    const now = Date.now();
    this.sseEventLog.push({ id, ts: now, payload });
    while (this.sseEventLog.length > CHAIN_FIREHOSE_SSE_RETAIN_MAX_EVENTS) {
      this.sseEventLog.shift();
    }
    const cutoff = now - CHAIN_FIREHOSE_SSE_RETAIN_MAX_AGE_MS;
    while (this.sseEventLog.length > 0 && this.sseEventLog[0]!.ts < cutoff) {
      this.sseEventLog.shift();
    }
    return id;
  }

  // See chainFirehoseSseResumeHasGap's own comment for what this value means
  // and why the empty-log case needs no special handling here.
  oldestRetainedSseEventId(): number {
    return this.sseEventLog.length > 0
      ? this.sseEventLog[0]!.id
      : this.nextSseEventId;
  }

  // The single removal path for an SSE client -- used by the stream's own
  // cancel() callback, handleSubscribe's own max-lifetime timeout (#8364),
  // AND both of broadcast()'s cleanup paths (a stalled client past the
  // high-water mark, and a client whose enqueue() throws), replacing what
  // used to be three separate `sseClients.delete(entry)` call sites. Keeping
  // this as one shared method is what guarantees sseClients/sseClientsByIp
  // stay paired -- see addSseClient above -- and, as of #8364, that
  // heartbeatTimer/lifetimeTimer are cleared on EVERY path a client can
  // leave by, not just the two handleSubscribe itself knows about: a stalled
  // or erroring client cleaned up from inside broadcast() needs its timers
  // cleared exactly as much as one that cancelled normally, and before this
  // both leaked a running setInterval until the DO instance itself was torn
  // down. clearInterval/clearTimeout on an already-cleared or undefined
  // handle is a documented no-op, so calling both unconditionally here is
  // safe regardless of which cleanup path got there first.
  // A no-op if `entry` was never actually a member (nothing to release).
  removeSseClient(entry: SseClientEntry) {
    clearInterval(entry.heartbeatTimer);
    clearTimeout(entry.lifetimeTimer);
    if (!this.sseClients.delete(entry)) return;
    // Emitted AFTER the delete guard, so a double-remove (this method is
    // reached from four separate paths -- cancel, the lifetime timeout, and
    // both of broadcast()'s cleanup branches) counts one disconnect, not four.
    this.emitTelemetry("sse-close", true);
    const count = this.sseClientsByIp.get(entry.ip);
    if (!count) return;
    if (count <= 1) {
      this.sseClientsByIp.delete(entry.ip);
    } else {
      this.sseClientsByIp.set(entry.ip, count - 1);
    }
  }

  disposeNativeConnections() {
    for (const entry of [...this.sseClients]) {
      try {
        entry.controller.close();
      } catch {
        /* Already closed. */
      }
      this.removeSseClient(entry);
    }
    for (const entry of [...this.chainEventSubscribers])
      if (entry.repeater) this.unsubscribeChainEvents(entry.repeater);
  }

  recordNativeSocketClose() {
    this.emitTelemetry("ws-close", true);
  }

  // Rebuilds the per-IP WS quota from the Durable Object runtime's durable
  // hibernatable WebSocket list. Accepted sockets persist their IP in
  // serializeAttachment() in both WS branches below; after a hibernation
  // wake, idle eviction, or deploy, this in-memory Map starts empty while
  // state.getWebSockets() still includes those sockets. Recounting from the
  // durable socket attachments before admission keeps the per-IP quota
  // aligned with the same socket population used by the global cap.
  rebuildWsClientsByIp() {
    const counts = new Map<string, number>();
    for (const ws of this.state.getWebSockets()) {
      let ip: string | undefined;
      try {
        ip = ws.deserializeAttachment()?.ip;
      } catch {
        continue;
      }
      if (!ip) continue;
      counts.set(ip, (counts.get(ip) || 0) + 1);
    }
    this.wsClientsByIp = counts;
  }

  // #5004 item 1: releases a closed/errored WS connection's per-IP slot,
  // reversing the increment made at accept time in handleSubscribe's
  // WS-upgrade branch (both the plain-firehose and graphql-ws sub-branches
  // stamp {ip} into the SAME serializeAttachment() call the topics filter
  // already uses, precisely so this lookup works for either kind of
  // socket). Called from both webSocketClose and webSocketError so every
  // disconnect path -- clean close or the runtime reporting an error --
  // releases the slot; an unreleased slot would let a client ratchet down
  // its own remaining budget forever across repeated reconnects. A socket
  // accepted by a PRIOR (now-replaced) DO instance is counted after
  // rebuildWsClientsByIp() scans its durable attachment; if the close/error
  // event arrives before any admission-triggered rebuild, missing counts
  // still remain a safe no-op rather than an underflow.
  releaseWsIpSlot(ws: WebSocket) {
    let ip: string | undefined;
    try {
      ip = ws.deserializeAttachment()?.ip;
    } catch {
      return;
    }
    if (!ip) return;
    const count = this.wsClientsByIp.get(ip);
    if (!count) return;
    if (count <= 1) {
      this.wsClientsByIp.delete(ip);
    } else {
      this.wsClientsByIp.set(ip, count - 1);
    }
    // #9900 follow-up: the WS transport had no usage events at all, while SSE
    // has had `sse-open`/`sse-close` since #8364 -- so "is anyone consuming the
    // firehose" was answerable for one transport and silent for the other,
    // which reads as "nobody uses WS" rather than "we never asked".
    //
    // Emitted from HERE, after the decrement guards above, for the same reason
    // sse-close is emitted after its delete guard: this method is reached from
    // both webSocketClose and webSocketError, and an already-released socket
    // returns early above, so one disconnect counts once.
    //
    // THERE IS DELIBERATELY NO MATCHING `ws-open`, and that asymmetry is a
    // constraint, not an oversight. The accept path (handleSubscribe's
    // upgrade branch) is inside this file's `/* v8 ignore */` block because
    // WebSocketPair/state.acceptWebSocket have no Node equivalent and the
    // plain-vitest harness cannot drive them -- and codecov counts
    // v8-ignored lines against the 99%/0%-threshold patch gate, so an emit
    // there cannot land green. Closing that half needs a workerd-backed
    // harness for this DO, not another annotation.
    this.emitTelemetry("ws-close", true);
  }

  // Bounds-check helper for the hibernation-survival bug described in
  // closeStaleGraphqlWsSocket's comment: is `ws` tagged graphql-ws
  // (survives hibernation/reconstruction via state.getWebSockets(tag)),
  // regardless of whether THIS DO instance's in-memory graphqlWsSockets
  // WeakMap still has a live entry for it?
  isGraphqlWsTaggedSocket(ws: WebSocket): boolean {
    return this.state.getWebSockets(GRAPHQL_WS_SOCKET_TAG).includes(ws);
  }

  // A Durable Object is reconstructed from scratch (constructor runs again)
  // on every hibernation wake, idle eviction, AND on every Worker code
  // deploy -- graphqlWsSockets/chainEventSubscribers/graphqlWsServer are all
  // fresh, in-memory-only state that does NOT survive that cycle. The
  // WebSocket objects themselves DO survive (state.getWebSockets() still
  // returns them, tag included), but graphql-ws's own protocol state for
  // them (has connection_init been acked, which subscriptions are active)
  // lived only in the now-replaced graphqlWsServer and has no resumption
  // mechanism. Rather than let such a socket silently fall through to the
  // plain-firehose send path (raw JSON onto what the client expects to be a
  // framed graphql-transport-ws stream -- exactly the wire-protocol
  // corruption this class's other comments warn about) or silently drop its
  // incoming messages, close it cleanly (1012 "Service Restart" is the
  // semantically correct RFC 6455 code) so the client's own reconnect logic
  // re-establishes a fresh handshake against the current graphqlWsServer.
  closeStaleGraphqlWsSocket(ws: WebSocket) {
    try {
      ws.close(1012, "durable object restarted; reconnect");
    } catch {
      // already closed
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    // graphql-ws sockets: every incoming protocol message (connection_init,
    // subscribe, complete, ping/pong) is handled entirely by graphql-ws
    // itself via the onMessage callback its own opened() registered -- see
    // handleSubscribe's graphql-ws branch. Plain firehose sockets never send
    // meaningful messages (the topic filter is fixed at subscribe time via
    // the query string); webSocketMessage still has to exist to satisfy the
    // hibernation API contract even though that population is send-only.
    const entry = this.graphqlWsSockets.get(ws);
    if (entry?.onMessageCb) {
      const text =
        typeof message === "string"
          ? message
          : new TextDecoder().decode(message);
      await entry.onMessageCb(text);
      return;
    }
    if (this.isGraphqlWsTaggedSocket(ws)) {
      this.closeStaleGraphqlWsSocket(ws);
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string) {
    // #5004 item 1: release this socket's per-IP WS slot on every close,
    // graphql-ws or plain firehose alike -- see releaseWsIpSlot's comment.
    this.releaseWsIpSlot(ws);
    const entry = this.graphqlWsSockets.get(ws);
    if (entry?.closedCb) {
      entry.closedCb(code, reason);
      this.graphqlWsSockets.delete(ws);
    }
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  webSocketError(ws: WebSocket, error: unknown) {
    // #5004 item 1: same per-IP release as webSocketClose -- an error close
    // must free the slot too, or a flaky/dropped connection never gets its
    // budget back. See releaseWsIpSlot's comment.
    this.releaseWsIpSlot(ws);
    // Mirrors webSocketClose's graphql-ws cleanup -- Server.opened()'s
    // returned closed() callback must run on an error close too, not only a
    // clean one, or that connection's subscriptions leak. The hibernation
    // runtime prunes the socket from state.getWebSockets() itself either
    // way; there is no in-memory firehose connection list here to reconcile.
    const entry = this.graphqlWsSockets.get(ws);
    if (entry?.closedCb) {
      entry.closedCb(1011, (error as Error)?.message || "internal error");
      this.graphqlWsSockets.delete(ws);
    }
  }

  private async sweepAccountEvents(): Promise<void> {
    try {
      await alerterService(this.env)?.fetch(
        "https://alerter-hub.internal/account-events",
        {
          method: "POST",
          signal: AbortSignal.timeout(ACCOUNT_EVENT_SWEEP_TIMEOUT_MS),
        },
      );
    } catch {
      // The next block asks again.
    }
  }

  async broadcast(payload: ChainFirehoseIngestPayload) {
    this.native?.assertActive();
    this.latestPayload = payload;
    // #8364: recorded once per broadcast, before the per-client fanout loop,
    // so every matching client this cycle -- and every future resuming
    // client -- sees the SAME id for this payload, and so a broadcast with
    // zero currently-connected SSE clients still advances the retained log
    // (a client that connects moments later and resumes from an id before
    // this one must still find it).
    const eventId = this.recordSseEvent(payload);
    const encoder = new TextEncoder();
    for (const entry of this.sseClients) {
      if (!chainFirehoseMatchesTopics(payload, entry.topics)) continue;
      if (!chainFirehoseMatchesNetuid(payload, entry.netuid)) continue;
      if (
        entry.controller.desiredSize !== null &&
        entry.controller.desiredSize < 0
      ) {
        // Stalled client: its queue is already over the high-water mark --
        // drop it instead of enqueueing further and growing memory.
        try {
          entry.controller.close();
        } catch {
          // already closed
        }
        // #5004 item 1: removeSseClient, not a direct sseClients.delete(),
        // so this IP's sseClientsByIp slot is released too -- see
        // addSseClient/removeSseClient's comments.
        this.removeSseClient(entry);
        continue;
      }
      try {
        entry.controller.enqueue(
          encoder.encode(formatChainFirehoseSseFrame(eventId, payload)),
        );
      } catch {
        this.removeSseClient(entry);
      }
    }

    // Computed once per broadcast (not per-socket .includes() -- O(n) not
    // O(n^2)): every socket tagged graphql-ws at accept time, regardless of
    // whether this DO instance's in-memory graphqlWsSockets still recognizes
    // it (see closeStaleGraphqlWsSocket's comment for why the two can
    // diverge after a hibernation/reconstruction cycle).
    const graphqlWsTagged = new Set(
      safeGetWebSockets(this.state, GRAPHQL_WS_SOCKET_TAG),
    );
    for (const ws of safeGetWebSockets(this.state)) {
      if (graphqlWsTagged.has(ws)) {
        // graphql-ws sockets are NOT plain firehose sockets -- sending a bare
        // JSON payload onto one here would corrupt the graphql-transport-ws
        // wire protocol (a real client only ever expects framed {type: "next",
        // ...} messages). A REGISTERED one's delivery goes through
        // chainEventSubscribers below instead, via graphql-js's own
        // subscribe() calling this adapter's send() with a properly framed
        // message. An UNREGISTERED-but-tagged one is stale (survived
        // hibernation, but this instance never re-opened it) -- close it
        // rather than silently misrouting or ignoring it.
        if (!this.graphqlWsSockets.has(ws)) {
          this.closeStaleGraphqlWsSocket(ws);
        }
        continue;
      }
      let topics: Set<string> | null = null;
      try {
        const attachment = ws.deserializeAttachment();
        topics = attachment?.topics ? new Set(attachment.topics) : null;
      } catch {
        // deserializeAttachment threw -- treat as unfiltered rather than
        // dropping the client outright; topics is already null above.
      }
      if (!chainFirehoseMatchesTopics(payload, topics)) continue;
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // a dead socket throws here; the hibernation runtime reconciles
        // state.getWebSockets() on its own, nothing further to clean up
      }
    }

    if (this.native) await this.native.broadcast(payload);

    // #4983: GraphQL `chainEvents` subscriptions -- push into every matching
    // repeater; src/graphql.ts's chainEventsSubscribe is consuming these via
    // `for await`, and graphql-js's subscribe() takes it from there (executes
    // the rest of the selection set, frames the result, and calls the
    // graphql-ws adapter socket's send()).
    for (const entry of this.chainEventSubscribers) {
      if (!chainFirehoseMatchesTopics(payload, entry.topics)) continue;
      entry.repeater?.push(payload);
    }

    // #4983 MCP half: every MCP session subscribed to metagraph://chain/stream
    // gets a pointer notification (not the payload itself -- the MCP spec's
    // notifications/resources/updated carries only a uri; the client is
    // expected to follow up with resources/read, which reads this.latestPayload
    // above). One fetch per subscribed session, awaited inline like the three
    // loops above -- handleIngest returns 202 regardless, so this is a bounded
    // latency cost, not a correctness dependency. A session DO that's
    // unreachable/erroring here doesn't fail the ingest; see the try/catch.
    let mcpMembershipAvailable = true;
    try {
      await this.hydrateMcpSubscriptions();
      this.mcpMembershipUnavailableReported = false;
    } catch {
      mcpMembershipAvailable = false;
      if (!this.mcpMembershipUnavailableReported) {
        this.emitTelemetry("mcp-membership-unavailable", false);
        this.mcpMembershipUnavailableReported = true;
      }
    }
    if (
      mcpMembershipAvailable &&
      this.mcpSubscribedSessions.size > 0 &&
      (this.env.MCP_SESSION_SERVICE !== undefined || this.env.MCP_SESSION_HUB)
    ) {
      await Promise.all(
        [...this.mcpSubscribedSessions].map(async (sessionId) => {
          try {
            const sessionService = mcpSessionService(this.env, sessionId);
            if (!sessionService) return;
            await sessionService.fetch(
              "https://mcp-session-hub.internal/notify",
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ uri: MCP_CHAIN_STREAM_RESOURCE_URI }),
              },
            );
          } catch {
            // best-effort -- a dead/unreachable session DO never blocks
            // ingest or the other broadcast populations above
          }
        }),
      );
    }

    // #4984 Part 2: the alerter evaluator. A SINGLETON (idFromName("global")),
    // unlike the per-session MCP loop above -- there is exactly one
    // evaluator, not one per subscriber, so no membership Set to check
    // first. Best-effort: an unreachable/erroring AlerterHub never blocks
    // ingest or any other broadcast population.
    //
    // Bounded (found by adversarial review): AlerterHub.evaluate() can
    // itself take a while (a Postgres trigger-cache refresh, plus a
    // delivery fan-out to arbitrary user-supplied targets) -- without an
    // independent ceiling HERE, a slow evaluate() for ANY reason blocks
    // broadcast() (and therefore handleIngest's response to the box-side
    // relay) for however long that takes. This timeout only bounds how
    // long broadcast() WAITS; it does not cancel AlerterHub's own
    // in-flight work, which continues independently.
    if (this.env.ALERTER_SERVICE !== undefined || this.env.ALERTER_HUB) {
      try {
        const service = alerterService(this.env);
        await service?.fetch("https://alerter-hub.internal/evaluate", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(ALERTER_HUB_EVALUATE_TIMEOUT_MS),
        });
      } catch {
        // Still best-effort for the BROADCAST -- see the comment above; a slow
        // or dead alerter must never block the firehose.
        //
        // #9440: but it is no longer silent. This bare catch was the outer half
        // of an end-to-end blind spot: AlerterHub records only failed
        // DELIVERIES, so a hub that is unreachable, timing out, or throwing
        // before it ever reaches a trigger delivers nothing and reports
        // nothing -- and this side swallowed the evidence. Alerting could stop
        // completely with no signal on either side of the boundary.
        //
        // Rate-bounded because broadcast() runs once per chain event: an
        // unbounded capture here would emit thousands per hour during exactly
        // the incident it exists to report, which is how a project ~33x over
        // its PostHog allowance (#9004) loses the rest of its telemetry too.
        // One event per window per isolate is enough to say "alerting is
        // down"; the duration of the outage is visible from the run of them.
        if (shouldEmitAlerterUnreachable()) {
          this.emitTelemetry("alerter-unreachable", false);
        }
      }
      // Not awaited: it reads and sends for longer than a block may wait. The
      // hub runs one at a time and reports its own failures.
      if (payload.table === "blocks") void this.sweepAccountEvents();
    }
  }
}
