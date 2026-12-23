// Unit tests for workers/chain-firehose-hub.ts (#4982, ADR 0015).
//
// Every DECISION this module makes (topic parsing/matching, ingest payload
// validation, SSE framing) is a pure function, tested directly below. The
// ChainFirehoseHub class's fetch/handleIngest/broadcast and the SSE branch
// of handleSubscribe are ALSO exercised here against a stubbed `state`
// object -- ReadableStream/CountQueuingStrategy/TextEncoder are real Web
// Streams APIs under plain Node/vitest, so no Durable Object runtime is
// needed for that surface. Only the WebSocket-upgrade branch inside
// handleSubscribe (WebSocketPair/state.acceptWebSocket have no Node
// equivalent) is out of reach here -- see that branch's own /* v8 ignore */
// comment in the source and #4982's issue body.
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import {
  ALERTER_HUB_EVALUATE_TIMEOUT_MS,
  CHAIN_FIREHOSE_GRAPHQL_SUBSCRIPTION_HIGH_WATER_MARK,
  CHAIN_FIREHOSE_INGEST_TOKEN_HEADER,
  CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP,
  CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS,
  CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP,
  CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_SOCKET,
  CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE,
  CHAIN_FIREHOSE_MAX_INGEST_BODY_BYTES,
  CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS,
  CHAIN_FIREHOSE_SSE_HEARTBEAT_INTERVAL_MS,
  CHAIN_FIREHOSE_SSE_HIGH_WATER_MARK,
  CHAIN_FIREHOSE_SSE_MAX_CONNECTION_LIFETIME_MS,
  CHAIN_FIREHOSE_SSE_RETAIN_MAX_AGE_MS,
  CHAIN_FIREHOSE_SSE_RETAIN_MAX_EVENTS,
  CHAIN_FIREHOSE_TABLES,
  GRAPHQL_WS_SOCKET_TAG,
  ChainFirehoseHub,
  chainFirehoseMatchesNetuid,
  chainFirehoseMatchesTopics,
  chainFirehoseSseResumeHasGap,
  createAsyncRepeater,
  type AsyncRepeater,
  type ChainFirehoseIngestPayload,
  formatChainFirehoseSseFrame,
  formatChainFirehoseSseResetFrame,
  parseChainFirehoseNetuidFilter,
  parseChainFirehoseTopics,
  validateChainEventsSubscribePayload,
  validateChainFirehoseIngestPayload,
  shouldEmitAlerterUnreachable,
  ALERTER_UNREACHABLE_EVENT_WINDOW_MS,
  CHAIN_FIREHOSE_PUBLISHED_TABLES,
  formatChainFirehoseTopicNoticeFrame,
  unpublishedChainFirehoseTopics,
  chainFirehoseCapRefusal,
  CHAIN_FIREHOSE_CAP_HEADER,
  CHAIN_FIREHOSE_CAP_UNATTRIBUTED,
} from "../workers/chain-firehose-hub.ts";
import { ANONYMOUS_CLIENT_KEY } from "../workers/config.ts";
import { MCP_CHAIN_STREAM_RESOURCE_URI } from "../workers/mcp-session-hub.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { schema as chainEventsGraphqlSchema } from "../src/graphql.ts";
import { mockEnv, type Row } from "./row-type.ts";

// SseClientEntry/ChainEventSubscriberEntry aren't exported from the source
// module, so these reference their shape structurally through the public
// methods that accept them (mirrors the established pattern for other
// non-exported local types in this test suite).
type SseEntryLike = Parameters<ChainFirehoseHub["addSseClient"]>[0];

// --- validateChainEventsSubscribePayload (#4983 security fix) -------------------
//
// The schema is a PARAMETER since #10900 (the hub imports it lazily so the
// graphql module stays off Worker startup); tests bind the real one once.
const validatePayload = (payload: unknown) =>
  validateChainEventsSubscribePayload(payload, chainEventsGraphqlSchema);

//
// graphql-ws's wire protocol accepts query/mutation operations over the same
// `subscribe` message as subscriptions -- unchecked, a WS client could
// execute the full read API, bypassing both the POST endpoint's rate
// limiter (never consulted for an upgraded connection) and its complexity/
// depth guards. This function is the actual fix: restrict the WS transport
// to subscription operations only, validated with the SAME rules POST uses.

test("validateChainEventsSubscribePayload: accepts a well-formed subscription operation", () => {
  const errors = validatePayload({
    query: "subscription { chainEvents { table block_number } }",
  });
  assert.equal(errors, null);
});

test("validateChainEventsSubscribePayload: rejects a query operation (the actual security fix)", () => {
  const errors = validatePayload({
    query: "query { subnets { total } }",
  });
  assert.ok(errors?.length);
  assert.match(errors[0].message, /Only subscription operations/);
});

test("validateChainEventsSubscribePayload: rejects a mutation operation", () => {
  const errors = validatePayload({
    query: "mutation { __typename }",
  });
  assert.ok(errors?.length);
  assert.match(errors[0].message, /Only subscription operations/);
});

test("validateChainEventsSubscribePayload: rejects a missing/empty query", () => {
  assert.match(
    validatePayload({})![0].message,
    /Missing required field: query/,
  );
  assert.match(
    validatePayload({ query: "   " })![0].message,
    /Missing required field: query/,
  );
});

test("validateChainEventsSubscribePayload: rejects invalid GraphQL syntax", () => {
  const errors = validatePayload({
    query: "subscription { not valid (",
  });
  assert.ok(errors?.length);
  assert.match(errors[0].message, /Syntax Error/);
});

test("validateChainEventsSubscribePayload: rejects an oversized query", () => {
  const errors = validatePayload({
    query: `subscription { chainEvents { table } } # ${"x".repeat(20_000)}`,
  });
  assert.ok(errors?.length);
  assert.match(errors[0].message, /too large/);
});

test("validateChainEventsSubscribePayload: runs full schema validation (specifiedRules), rejecting an unknown field", () => {
  const errors = validatePayload({
    query: "subscription { chainEvents { doesNotExist } }",
  });
  assert.ok(errors?.length);
  assert.match(errors[0].message, /Cannot query field/);
});

// maxDepthRule/maxComplexityRule are ALSO passed to this validate() call
// (imported from the same src/graphql.ts as the POST endpoint's
// handleGraphQLRequest, same GRAPHQL_MAX_DEPTH/GRAPHQL_MAX_COMPLEXITY
// thresholds) -- not separately exercised here because ChainEvent is a
// flat, scalar-only type with no relationship fields to nest into, and a
// GraphQL subscription operation is restricted to exactly one root field
// (graphql-js's own SingleFieldSubscriptionsRule, part of specifiedRules),
// so neither rule is organically triggerable against this specific schema
// today. Both rules' own behavior is covered directly in
// tests/graphql.test.ts; what matters here is that they're wired into the
// SAME validate() call as the field-existence check above, which the
// "rejects a query/mutation operation" tests above already prove runs.

// --- createAsyncRepeater (#4983) -------------------------------------------------

test("createAsyncRepeater: a push before next() is consumed on the following next()", async () => {
  const repeater = createAsyncRepeater();
  repeater.push("a");
  repeater.push("b");
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.next(), { value: "a", done: false });
  assert.deepEqual(await it.next(), { value: "b", done: false });
});

test("createAsyncRepeater: a next() called before any push() resolves once push() happens", async () => {
  const repeater = createAsyncRepeater();
  const it = repeater![Symbol.asyncIterator]();
  const pending = it.next();
  repeater.push("late");
  assert.deepEqual(await pending, { value: "late", done: false });
});

test("createAsyncRepeater: end() completes a pending next() with done:true", async () => {
  const repeater = createAsyncRepeater();
  const it = repeater![Symbol.asyncIterator]();
  const pending = it.next();
  repeater.end();
  assert.deepEqual(await pending, { value: undefined, done: true });
});

test("createAsyncRepeater: next() after end() resolves done:true immediately", async () => {
  const repeater = createAsyncRepeater();
  repeater.end();
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.next(), { value: undefined, done: true });
});

test("createAsyncRepeater: push() after end() is silently dropped, not queued", async () => {
  const repeater = createAsyncRepeater();
  repeater.end();
  repeater.push("too late");
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.next(), { value: undefined, done: true });
});

test("createAsyncRepeater: calling end() twice is idempotent", async () => {
  const repeater = createAsyncRepeater();
  const it = repeater![Symbol.asyncIterator]();
  const pending = it.next();
  repeater.end();
  assert.doesNotThrow(() => repeater.end());
  assert.deepEqual(await pending, { value: undefined, done: true });
});

test("createAsyncRepeater: return() ends iteration (for-await early break support)", async () => {
  const repeater = createAsyncRepeater();
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.return!(), { value: undefined, done: true });
  assert.deepEqual(await it.next(), { value: undefined, done: true });
});

test("createAsyncRepeater: a real for-await loop consumes pushed values in order", async () => {
  const repeater = createAsyncRepeater();
  const seen: unknown[] = [];
  const consumer = (async () => {
    for await (const value of repeater) {
      seen.push(value);
      if (seen.length === 3) break;
    }
  })();
  repeater.push(1);
  repeater.push(2);
  repeater.push(3);
  await consumer;
  assert.deepEqual(seen, [1, 2, 3]);
});

test("createAsyncRepeater: defaults highWaterMark to CHAIN_FIREHOSE_GRAPHQL_SUBSCRIPTION_HIGH_WATER_MARK", async () => {
  const repeater = createAsyncRepeater();
  // Fills pending to exactly the default mark, none consumed yet -- not
  // overflowed (the check is pending.length >= highWaterMark, so the LAST of
  // these still finds room).
  for (
    let i = 0;
    i < CHAIN_FIREHOSE_GRAPHQL_SUBSCRIPTION_HIGH_WATER_MARK;
    i += 1
  ) {
    repeater.push(i);
  }
  // pending.length is now already at the mark -- this one overflows.
  repeater.push("one-more");
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.next(), { value: undefined, done: true });
});

test("createAsyncRepeater: ends and calls onOverflow instead of buffering past a custom highWaterMark", async () => {
  let overflowed = false;
  const repeater = createAsyncRepeater({
    highWaterMark: 2,
    onOverflow: () => {
      overflowed = true;
    },
  });
  repeater.push("a");
  repeater.push("b");
  repeater.push("c"); // exceeds the mark -> ends instead of buffering
  assert.equal(overflowed, true);
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.next(), { value: undefined, done: true });
});

test("createAsyncRepeater: overflow clears any already-buffered pending values", async () => {
  const repeater = createAsyncRepeater({ highWaterMark: 1 });
  repeater.push("fills-to-the-mark"); // pending.length 0 -> 1, at the mark
  repeater.push("triggers-overflow"); // pending.length already >= mark -> finish(), pending cleared
  repeater.push("dropped-after-finish"); // finished -> silent no-op
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.next(), { value: undefined, done: true });
});

// --- parseChainFirehoseTopics --------------------------------------------------

test("parseChainFirehoseTopics: no topics param means no filter (null)", () => {
  assert.equal(parseChainFirehoseTopics(new URLSearchParams()), null);
});

test("parseChainFirehoseTopics: parses a comma-separated known-table list", () => {
  const topics = parseChainFirehoseTopics(
    new URLSearchParams("topics=blocks,extrinsics"),
  );
  assert.deepEqual([...topics!].sort(), ["blocks", "extrinsics"]);
});

test("parseChainFirehoseTopics: trims whitespace around entries", () => {
  const topics = parseChainFirehoseTopics(
    new URLSearchParams("topics= blocks , chain_events "),
  );
  assert.deepEqual([...topics!].sort(), ["blocks", "chain_events"]);
});

test("parseChainFirehoseTopics: account_events is a recognized topic (#4984 prerequisite)", () => {
  const topics = parseChainFirehoseTopics(
    new URLSearchParams("topics=account_events"),
  );
  assert.deepEqual([...topics!], ["account_events"]);
});

test("parseChainFirehoseTopics: drops unknown table names silently", () => {
  const topics = parseChainFirehoseTopics(
    new URLSearchParams("topics=blocks,not_a_real_table"),
  );
  assert.deepEqual([...topics!], ["blocks"]);
});

test("parseChainFirehoseTopics: an all-unrecognized list yields an empty Set (matches nothing), not the everything-filter", () => {
  const topics = parseChainFirehoseTopics(new URLSearchParams("topics=bogus"));
  assert.deepEqual([...topics!], []);
});

// --- chainFirehoseMatchesTopics -------------------------------------------------

test("chainFirehoseMatchesTopics: null topics matches every payload", () => {
  assert.equal(chainFirehoseMatchesTopics({ table: "blocks" }, null), true);
});

test("chainFirehoseMatchesTopics: an explicit Set only matches its members", () => {
  const topics = new Set(["blocks"]);
  assert.equal(chainFirehoseMatchesTopics({ table: "blocks" }, topics), true);
  assert.equal(
    chainFirehoseMatchesTopics({ table: "extrinsics" }, topics),
    false,
  );
});

test("chainFirehoseMatchesTopics: an empty Set matches nothing", () => {
  assert.equal(
    chainFirehoseMatchesTopics({ table: "blocks" }, new Set()),
    false,
  );
});

// --- parseChainFirehoseNetuidFilter / chainFirehoseMatchesNetuid (#8364) --------

test("parseChainFirehoseNetuidFilter: absent, blank, non-integer, and negative all read as unfiltered", () => {
  assert.equal(parseChainFirehoseNetuidFilter(new URLSearchParams()), null);
  assert.equal(
    parseChainFirehoseNetuidFilter(new URLSearchParams("netuid=")),
    null,
  );
  assert.equal(
    parseChainFirehoseNetuidFilter(new URLSearchParams("netuid=  ")),
    null,
  );
  assert.equal(
    parseChainFirehoseNetuidFilter(new URLSearchParams("netuid=abc")),
    null,
  );
  assert.equal(
    parseChainFirehoseNetuidFilter(new URLSearchParams("netuid=3.5")),
    null,
  );
  assert.equal(
    parseChainFirehoseNetuidFilter(new URLSearchParams("netuid=-1")),
    null,
  );
});

test("parseChainFirehoseNetuidFilter: a well-formed non-negative integer parses, including 0 (root)", () => {
  assert.equal(
    parseChainFirehoseNetuidFilter(new URLSearchParams("netuid=1")),
    1,
  );
  assert.equal(
    parseChainFirehoseNetuidFilter(new URLSearchParams("netuid=0")),
    0,
  );
  assert.equal(
    parseChainFirehoseNetuidFilter(new URLSearchParams("netuid=118")),
    118,
  );
});

test("chainFirehoseMatchesNetuid: null filter matches every payload", () => {
  assert.equal(
    chainFirehoseMatchesNetuid({ table: "account_events", netuid: 5 }, null),
    true,
  );
});

test("chainFirehoseMatchesNetuid: a row that carries netuid must match exactly", () => {
  const rows = { table: "account_events", netuid: 5 };
  assert.equal(chainFirehoseMatchesNetuid(rows, 5), true);
  assert.equal(chainFirehoseMatchesNetuid(rows, 6), false);
});

test("chainFirehoseMatchesNetuid: a row with no netuid field passes through unfiltered (the param doesn't apply to it)", () => {
  // blocks/extrinsics/chain_events carry no netuid column at all -- see the
  // function's own comment for why this is "doesn't apply" rather than "zero
  // results".
  assert.equal(
    chainFirehoseMatchesNetuid({ table: "blocks", block_number: 1 }, 5),
    true,
  );
});

test("chainFirehoseMatchesNetuid: a null/undefined payload passes through", () => {
  assert.equal(chainFirehoseMatchesNetuid(null, 5), true);
  assert.equal(chainFirehoseMatchesNetuid(undefined, 5), true);
});

test("chainFirehoseMatchesNetuid: netuid 0 (root) is matched literally, not treated as falsy/absent", () => {
  const rows = { table: "account_events", netuid: 0 };
  assert.equal(chainFirehoseMatchesNetuid(rows, 0), true);
  assert.equal(chainFirehoseMatchesNetuid(rows, 1), false);
});

// --- validateChainFirehoseIngestPayload -----------------------------------------

test("validateChainFirehoseIngestPayload: accepts a well-formed blocks payload", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({
      table: "blocks",
      block_number: 8607915,
      block_hash: "0xabc",
      extrinsic_count: 3,
      event_count: 12,
      observed_at: "2026-07-12T22:00:00.000Z",
    }),
  );
  assert.equal(result.ok, true);
  assert.equal((result.payload as Row).block_number, 8607915);
});

test("validateChainFirehoseIngestPayload: accepts a well-formed chain_events payload", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({
      table: "chain_events",
      block_number: 100,
      event_index: 0,
      pallet: "SubtensorModule",
      method: "NeuronRegistered",
      observed_at: "2026-07-12T22:00:00.000Z",
    }),
  );
  assert.equal(result.ok, true);
});

test("validateChainFirehoseIngestPayload: accepts a well-formed account_events payload (#4984 prerequisite)", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({
      table: "account_events",
      block_number: 8608870,
      event_index: 4,
      event_kind: "Transfer",
      hotkey: "5F...",
      coldkey: "5G...",
      netuid: 7,
      amount_tao: 12.5,
      observed_at: "2026-07-13T02:00:00.000Z",
    }),
  );
  assert.equal(result.ok, true);
  assert.equal((result.payload as Row).netuid, 7);
  assert.equal((result.payload as Row).amount_tao, 12.5);
});

test("validateChainFirehoseIngestPayload: accepts a boolean field (e.g. extrinsics.success)", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({
      table: "extrinsics",
      block_number: 1,
      extrinsic_index: 0,
      success: true,
    }),
  );
  assert.equal(result.ok, true);
  assert.equal((result.payload as Row).success, true);
});

test("validateChainFirehoseIngestPayload: rejects a non-string body", () => {
  assert.equal(validateChainFirehoseIngestPayload(undefined).ok, false);
  assert.equal(validateChainFirehoseIngestPayload("").ok, false);
});

test("validateChainFirehoseIngestPayload: rejects invalid JSON", () => {
  const result = validateChainFirehoseIngestPayload("not json");
  assert.equal(result.ok, false);
  assert.match(result.error, /not valid JSON/);
});

// #6672: a JSON array is now a BATCH of payloads (closes the ingest capacity
// gap without touching the rate limit -- see CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE's
// own comment), not an automatic reject -- but each element still has to be
// a well-formed payload object.
test("validateChainFirehoseIngestPayload: rejects a JSON array of non-object elements", () => {
  const result = validateChainFirehoseIngestPayload("[1,2,3]");
  assert.equal(result.ok, false);
  assert.match(result.error, /batch\[0\]/);
  assert.match(result.error, /JSON object/);
});

test("validateChainFirehoseIngestPayload: accepts a batch array of well-formed payloads", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify([
      { table: "blocks", block_number: 1 },
      { table: "blocks", block_number: 2 },
    ]),
  );
  assert.equal(result.ok, true);
  assert.ok(Array.isArray(result.payload));
  assert.equal(result.payload.length, 2);
  assert.equal(result.payload[1].block_number, 2);
});

test("validateChainFirehoseIngestPayload: rejects an empty batch array", () => {
  const result = validateChainFirehoseIngestPayload("[]");
  assert.equal(result.ok, false);
  assert.match(result.error, /must not be empty/);
});

test("validateChainFirehoseIngestPayload: rejects a batch array over CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE", () => {
  const oversized = Array.from(
    { length: CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE + 1 },
    (_, i) => ({ table: "blocks", block_number: i }),
  );
  const result = validateChainFirehoseIngestPayload(JSON.stringify(oversized));
  assert.equal(result.ok, false);
  assert.match(result.error, /exceeds/);
});

test("validateChainFirehoseIngestPayload: a batch stops at the first invalid element and reports its index", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify([
      { table: "blocks", block_number: 1 },
      { table: "not-a-real-table", block_number: 2 },
    ]),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /batch\[1\]/);
  assert.match(result.error, /table must be one of/);
});

test("validateChainFirehoseIngestPayload: rejects an unrecognized table", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({ table: "accounts", block_number: 1 }),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /table must be one of/);
});

test("validateChainFirehoseIngestPayload: rejects a missing/non-integer block_number", () => {
  assert.equal(
    validateChainFirehoseIngestPayload(JSON.stringify({ table: "blocks" })).ok,
    false,
  );
  assert.equal(
    validateChainFirehoseIngestPayload(
      JSON.stringify({ table: "blocks", block_number: "8607915" }),
    ).ok,
    false,
  );
  assert.equal(
    validateChainFirehoseIngestPayload(
      JSON.stringify({ table: "blocks", block_number: -1 }),
    ).ok,
    false,
  );
});

test("validateChainFirehoseIngestPayload: rejects an oversized string field", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({
      table: "extrinsics",
      block_number: 1,
      signer: "x".repeat(300),
    }),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /exceeds the field size limit/);
});

test("validateChainFirehoseIngestPayload: rejects a nested object/array field", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({ table: "blocks", block_number: 1, nested: { a: 1 } }),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /unsupported value type/);
});

test("validateChainFirehoseIngestPayload: rejects a body over the size cap (via the per-field cap, well under the #6672 batch-scaled raw-body cap)", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({
      table: "blocks",
      block_number: 1,
      block_hash: "x".repeat(CHAIN_FIREHOSE_MAX_INGEST_BODY_BYTES),
    }),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /exceeds the field size limit/);
});

// #6672: the raw-body byte cap itself is now sized for a full batch
// (CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE payloads), not a single payload -- a
// body genuinely over THAT is rejected before JSON.parse is even attempted.
test("validateChainFirehoseIngestPayload: rejects a raw body over the batch-scaled byte cap", () => {
  const oversizedRaw = "x".repeat(
    CHAIN_FIREHOSE_MAX_INGEST_BODY_BYTES *
      CHAIN_FIREHOSE_MAX_INGEST_BATCH_SIZE +
      1,
  );
  const result = validateChainFirehoseIngestPayload(oversizedRaw);
  assert.equal(result.ok, false);
  assert.match(result.error, /exceeds \d+ bytes/);
});

test("validateChainFirehoseIngestPayload: null fields are accepted (skipped)", () => {
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({ table: "blocks", block_number: 1, block_hash: null }),
  );
  assert.equal(result.ok, true);
});

test("validateChainFirehoseIngestPayload: a non-finite numeric field round-trips as JSON null and is accepted (skipped), not rejected as non-finite", () => {
  // JSON.stringify emits `null` for Infinity/NaN, and JSON.parse can never
  // itself produce a non-finite number from valid syntax -- the
  // !Number.isFinite branch in the source is unreachable by construction
  // (see its own /* v8 ignore */ comment) and is not exercised here.
  const result = validateChainFirehoseIngestPayload(
    JSON.stringify({
      table: "blocks",
      block_number: 1,
      extrinsic_count: Infinity,
    }),
  );
  assert.equal(result.ok, true);
  assert.equal((result.payload as Row).extrinsic_count, null);
});

// --- formatChainFirehoseSseFrame -------------------------------------------------

test("formatChainFirehoseSseFrame: frames a payload as an SSE `chain` event with an id: line", () => {
  const frame = formatChainFirehoseSseFrame(7, {
    table: "blocks",
    block_number: 1,
  });
  assert.equal(
    frame,
    'id: 7\nevent: chain\ndata: {"table":"blocks","block_number":1}\n\n',
  );
});

test("formatChainFirehoseSseResetFrame: frames a bare reset event", () => {
  assert.equal(
    formatChainFirehoseSseResetFrame(),
    "event: reset\ndata: {}\n\n",
  );
});

// --- ChainFirehoseHub: fetch/handleIngest/broadcast/SSE (Node-testable) ---------

// `graphqlWsTaggedSockets` defaults to empty -- every existing plain-firehose
// test's mock sockets are untagged, matching real state.getWebSockets(tag)
// semantics where a tag-scoped query returns only sockets accepted with
// that tag. Pass a non-empty list to simulate a socket that IS
// graphql-ws-tagged (see the hibernation-staleness tests below).
function stubState(
  webSockets: Row[] = [],
  graphqlWsTaggedSockets: Row[] = [],
): DurableObjectState {
  const data = new Map<string, unknown>();
  return {
    storage: {
      get: async (key: string) => data.get(key),
      put: async (key: string, value: unknown) => {
        data.set(key, value);
      },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
    getWebSockets: (tag?: string) => {
      if (tag === undefined) return webSockets;
      if (tag === GRAPHQL_WS_SOCKET_TAG) return graphqlWsTaggedSockets;
      return [];
    },
  } as unknown as DurableObjectState;
}

test("ChainFirehoseHub.fetch: 404s on an unrecognized path", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/nope"),
  );
  assert.equal(res.status, 404);
});

test("ChainFirehoseHub.fetch: GET /ingest is not routed to handleIngest (POST-only)", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/ingest", {
      method: "GET",
    }),
  );
  assert.equal(res.status, 404);
});

test("ChainFirehoseHub.handleIngest: 400s on an invalid payload without broadcasting", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  let broadcastCalls = 0;
  hub.broadcast = async () => {
    broadcastCalls += 1;
  };
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/ingest", {
      method: "POST",
      body: "not json",
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(broadcastCalls, 0);
});

test("ChainFirehoseHub.handleIngest: 202s and broadcasts a valid payload", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  let broadcast: Row | undefined;
  hub.broadcast = async (payload: Row) => {
    broadcast = payload;
  };
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/ingest", {
      method: "POST",
      body: JSON.stringify({ table: "blocks", block_number: 42 }),
    }),
  );
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(broadcast!.block_number, 42);
});

// #6672: a batch-array body broadcasts every element, in order, sequentially.
test("ChainFirehoseHub.handleIngest: 202s and broadcasts every element of a batch payload, in order", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const broadcasts: Row[] = [];
  hub.broadcast = async (payload: Row) => {
    broadcasts.push(payload);
  };
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/ingest", {
      method: "POST",
      body: JSON.stringify([
        { table: "blocks", block_number: 1 },
        { table: "blocks", block_number: 2 },
        { table: "blocks", block_number: 3 },
      ]),
    }),
  );
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(
    broadcasts.map((p) => p.block_number),
    [1, 2, 3],
  );
});

test("ChainFirehoseHub /subscribe (SSE): responds with a text/event-stream and an initial comment frame", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/subscribe"),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(res.headers.get("cache-control"), "no-store");
  // #5545: SSE responses must carry nosniff like every other response builder.
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const reader = res.body!.getReader();
  const { value } = await reader.read();
  assert.equal(new TextDecoder().decode(value), ": connected\n\n");
  await reader.cancel();
});

test("unpublishedChainFirehoseTopics: names the topics no producer publishes (#9583)", () => {
  assert.deepEqual(
    unpublishedChainFirehoseTopics(new Set(["chain_events", "blocks"])),
    ["chain_events"],
  );
  // Sorted, so the frame is stable regardless of the caller's ?topics= order.
  assert.deepEqual(
    unpublishedChainFirehoseTopics(new Set(["extrinsics", "account_events"])),
    ["account_events", "extrinsics"],
  );
  // Positive control: `blocks` IS published, so a blocks-only filter is not a
  // thwarted expectation and must produce no notice.
  assert.ok(CHAIN_FIREHOSE_PUBLISHED_TABLES.has("blocks"));
  assert.deepEqual(unpublishedChainFirehoseTopics(new Set(["blocks"])), []);
  // No filter means "everything there is", which is never thwarted either.
  assert.deepEqual(unpublishedChainFirehoseTopics(null), []);
  assert.deepEqual(unpublishedChainFirehoseTopics(undefined), []);
});

test("formatChainFirehoseTopicNoticeFrame: an id-less notice frame (#9583)", () => {
  const frame = formatChainFirehoseTopicNoticeFrame(["chain_events"]);
  assert.equal(
    frame,
    'event: notice\ndata: {"code":"topic_not_published","topics":["chain_events"],"published":["blocks"]}\n\n',
  );
  // No `id:` -- a reconnecting client must not be able to resume "from" a
  // notice, the same reason formatChainFirehoseSseResetFrame() has none.
  assert.ok(!frame.includes("id:"));
});

test("ChainFirehoseHub /subscribe (SSE): warns a client that filtered to an unpublished topic (#9583)", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request(
      "https://chain-firehose-hub.internal/subscribe?topics=chain_events",
    ),
  );
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), ": connected\n\n");
  assert.equal(
    decoder.decode((await reader.read()).value),
    formatChainFirehoseTopicNoticeFrame(["chain_events"]),
  );
  await reader.cancel();
});

test("ChainFirehoseHub /subscribe (SSE): no notice when the filter names a published topic (#9583)", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/subscribe?topics=blocks"),
  );
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), ": connected\n\n");
  // Positive control: the same request shape with an unpublished topic emits a
  // notice as its SECOND frame (test above), so proving there is none here
  // means proving the next frame is real data instead.
  hub.broadcast({ table: "blocks", block_number: 1 });
  const second = decoder.decode((await reader.read()).value);
  assert.ok(!second.includes("event: notice"));
  assert.ok(second.includes("event: chain"));
  await reader.cancel();
});

test("ChainFirehoseHub /subscribe (SSE): rejects new clients at the global connection cap", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const responses = [];
  // Spread across many distinct IPs, well under the per-IP cap each (#5004
  // item 1's dedicated tests further below cover THAT cap specifically) --
  // this test is about the pre-existing GLOBAL cap, independent of it.
  for (let i = 0; i < CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS; i += 1) {
    const res = await hub.fetch(
      new Request("https://chain-firehose-hub.internal/subscribe", {
        headers: { "cf-connecting-ip": `198.51.100.${i % 100}` },
      }),
    );
    responses.push(res);
  }

  assert.equal(hub.sseClients.size, CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS);
  const capped = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/subscribe", {
      headers: { "cf-connecting-ip": "198.51.100.250" }, // a fresh IP, nowhere near its own per-IP cap
    }),
  );
  assert.equal(capped.status, 503);
  assert.equal(await capped.text(), "too many connections");

  await Promise.all(responses.map((res) => res.body!.cancel()));
  assert.equal(hub.sseClients.size, 0);
});

test("ChainFirehoseHub /subscribe (SSE) -> broadcast: a connected client receives a matching event, not a filtered-out one", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/subscribe?topics=blocks"),
  );
  const reader = res.body!.getReader();
  await reader.read(); // drain the initial ": connected" comment frame

  hub.broadcast({ table: "extrinsics", block_number: 1 }); // filtered out -- still consumes id 1
  hub.broadcast({ table: "blocks", block_number: 2 }); // matches -- id 2

  const { value } = await reader.read();
  assert.equal(
    new TextDecoder().decode(value),
    'id: 2\nevent: chain\ndata: {"table":"blocks","block_number":2}\n\n',
  );
  await reader.cancel();
});

test("ChainFirehoseHub broadcast: drops a stalled SSE client instead of growing its queue unboundedly", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/subscribe"),
  );
  // Never read from the body -- push past the CountQueuingStrategy high-water
  // mark so controller.desiredSize goes negative, then confirm broadcast
  // removes the client (checked indirectly via hub.sseClients emptying).
  assert.equal(hub.sseClients.size, 1);
  for (let i = 0; i < CHAIN_FIREHOSE_SSE_HIGH_WATER_MARK + 5; i += 1) {
    hub.broadcast({ table: "blocks", block_number: i });
  }
  assert.equal(hub.sseClients.size, 0);
  await res.body!.cancel();
});

test("ChainFirehoseHub broadcast: drops an SSE client whose enqueue throws for a reason other than backpressure", () => {
  // Injects a fake sseClients entry directly rather than driving a real
  // ReadableStream into this state -- desiredSize is non-negative (so the
  // backpressure branch above is NOT what's under test here) but enqueue
  // itself throws, exercising the catch-all cleanup as its own branch.
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const entry = {
    topics: null,
    controller: {
      desiredSize: 1,
      enqueue: () => {
        throw new Error("stream already closed");
      },
    },
  };
  hub.sseClients.add(entry as unknown as SseEntryLike);
  hub.broadcast({ table: "blocks", block_number: 1 });
  assert.equal(hub.sseClients.has(entry as unknown as SseEntryLike), false);
});

test("ChainFirehoseHub /subscribe (SSE): cancelling the stream removes it from sseClients", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/subscribe"),
  );
  assert.equal(hub.sseClients.size, 1);
  await res.body!.cancel();
  assert.equal(hub.sseClients.size, 0);
});

// --- SSE netuid filter (#8364) ---------------------------------------------------

test("ChainFirehoseHub /subscribe (SSE) -> broadcast: ?netuid= filters account_events to the one subnet, unfiltered tables pass through", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request(
      "https://chain-firehose-hub.internal/subscribe?topics=account_events,blocks&netuid=5",
    ),
  );
  const reader = res.body!.getReader();
  const decode = async () =>
    new TextDecoder().decode((await reader.read()).value);
  await decode(); // ": connected"
  await decode(); // #9583 notice: account_events has no producer today

  hub.broadcast({ table: "account_events", block_number: 1, netuid: 9 }); // wrong subnet -- filtered
  hub.broadcast({ table: "account_events", block_number: 2, netuid: 5 }); // id 2 -- matches
  hub.broadcast({ table: "blocks", block_number: 3 }); // id 3 -- netuid doesn't apply to blocks

  assert.equal(
    await decode(),
    'id: 2\nevent: chain\ndata: {"table":"account_events","block_number":2,"netuid":5}\n\n',
  );
  assert.equal(
    await decode(),
    'id: 3\nevent: chain\ndata: {"table":"blocks","block_number":3}\n\n',
  );
  await reader.cancel();
});

// --- SSE Last-Event-ID resume / reset (#8364) -------------------------------------

test("ChainFirehoseHub /subscribe (SSE) Last-Event-ID resume: replays only events after the given id, through this connection's own topics/netuid filters", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));

  // recordSseEvent runs on every broadcast() regardless of connected
  // clients (see its own comment) -- this history exists before the client
  // below ever connects, exactly like a real reconnect scenario.
  hub.broadcast({ table: "blocks", block_number: 1 }); // id 1
  hub.broadcast({ table: "account_events", block_number: 2, netuid: 5 }); // id 2 -- matches
  hub.broadcast({ table: "blocks", block_number: 99 }); // id 3 -- wrong TABLE (topics=account_events only)
  hub.broadcast({ table: "account_events", block_number: 4, netuid: 9 }); // id 4 -- right table, wrong subnet
  hub.broadcast({ table: "account_events", block_number: 5, netuid: 5 }); // id 5 -- matches

  const res = await hub.fetch(
    new Request(
      "https://chain-firehose-hub.internal/subscribe?topics=account_events&netuid=5",
      { headers: { "Last-Event-ID": "1" } },
    ),
  );
  const reader = res.body!.getReader();
  const decode = async () =>
    new TextDecoder().decode((await reader.read()).value);

  assert.equal(await decode(), ": connected\n\n");
  // #9583: the notice precedes the replay -- a resuming client learns the
  // topic has no producer before it starts reading history through it.
  assert.equal(
    await decode(),
    formatChainFirehoseTopicNoticeFrame(["account_events"]),
  );
  assert.equal(
    await decode(),
    'id: 2\nevent: chain\ndata: {"table":"account_events","block_number":2,"netuid":5}\n\n',
  );
  assert.equal(
    await decode(),
    'id: 5\nevent: chain\ndata: {"table":"account_events","block_number":5,"netuid":5}\n\n',
  );
  await reader.cancel();
});

test("ChainFirehoseHub /subscribe (SSE) Last-Event-ID resume: an id that has aged out of the retained buffer gets a reset frame, not a partial replay", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  for (let i = 0; i < CHAIN_FIREHOSE_SSE_RETAIN_MAX_EVENTS + 5; i += 1) {
    hub.broadcast({ table: "blocks", block_number: i });
  }
  // ids 1..5 have since been pruned by the count bound.
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/subscribe", {
      headers: { "Last-Event-ID": "1" },
    }),
  );
  const reader = res.body!.getReader();
  const decode = async () =>
    new TextDecoder().decode((await reader.read()).value);
  assert.equal(await decode(), ": connected\n\n");
  assert.equal(await decode(), "event: reset\ndata: {}\n\n");
  await reader.cancel();
});

test("ChainFirehoseHub /subscribe (SSE) Last-Event-ID resume: a malformed header gets reset rather than throwing or silently resuming from nowhere", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.broadcast({ table: "blocks", block_number: 1 });
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/subscribe", {
      headers: { "Last-Event-ID": "not-a-number" },
    }),
  );
  const reader = res.body!.getReader();
  const decode = async () =>
    new TextDecoder().decode((await reader.read()).value);
  assert.equal(await decode(), ": connected\n\n");
  assert.equal(await decode(), "event: reset\ndata: {}\n\n");
  await reader.cancel();
});

test("ChainFirehoseHub /subscribe (SSE) Last-Event-ID resume: a fresh hub with nothing ever broadcast sends no reset, even for a large-looking id", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/subscribe", {
      headers: { "Last-Event-ID": "999" },
    }),
  );
  const reader = res.body!.getReader();
  const decode = async () =>
    new TextDecoder().decode((await reader.read()).value);
  assert.equal(await decode(), ": connected\n\n");
  // Frames are strictly ordered -- if a reset had been queued after
  // "connected", it would be read before this broadcast's own frame. Reading
  // the broadcast's `id: 1` frame directly here proves no reset was sent.
  hub.broadcast({ table: "blocks", block_number: 1 });
  assert.equal(
    await decode(),
    'id: 1\nevent: chain\ndata: {"table":"blocks","block_number":1}\n\n',
  );
  await reader.cancel();
});

// --- chainFirehoseSseResumeHasGap (#8364) -----------------------------------------

test("chainFirehoseSseResumeHasGap: no gap when nothing has ever been retained, or the client is even ahead", () => {
  assert.equal(chainFirehoseSseResumeHasGap(0, 1), false);
  assert.equal(chainFirehoseSseResumeHasGap(500, 1), false);
});

test("chainFirehoseSseResumeHasGap: no gap exactly at the boundary or above it", () => {
  assert.equal(chainFirehoseSseResumeHasGap(9, 10), false);
  assert.equal(chainFirehoseSseResumeHasGap(15, 10), false);
});

test("chainFirehoseSseResumeHasGap: a gap when the id is older than what's retained", () => {
  assert.equal(chainFirehoseSseResumeHasGap(8, 10), true);
  assert.equal(chainFirehoseSseResumeHasGap(0, 10), true);
});

test("chainFirehoseSseResumeHasGap: a non-finite id is always a gap", () => {
  assert.equal(chainFirehoseSseResumeHasGap(Number.NaN, 1), true);
  assert.equal(chainFirehoseSseResumeHasGap(Number.POSITIVE_INFINITY, 1), true);
});

// --- SSE retained-event log / recordSseEvent (#8364) ------------------------------

test("ChainFirehoseHub.recordSseEvent: assigns dense, monotonically increasing ids starting at 1", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  assert.equal(hub.recordSseEvent({ table: "blocks", block_number: 1 }), 1);
  assert.equal(hub.recordSseEvent({ table: "blocks", block_number: 2 }), 2);
  assert.equal(hub.recordSseEvent({ table: "blocks", block_number: 3 }), 3);
});

test("ChainFirehoseHub.recordSseEvent: prunes by count once CHAIN_FIREHOSE_SSE_RETAIN_MAX_EVENTS is exceeded", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  for (let i = 0; i < CHAIN_FIREHOSE_SSE_RETAIN_MAX_EVENTS + 10; i += 1) {
    hub.recordSseEvent({ table: "blocks", block_number: i });
  }
  assert.equal(hub.sseEventLog.length, CHAIN_FIREHOSE_SSE_RETAIN_MAX_EVENTS);
  assert.equal(hub.sseEventLog[0]!.id, 11);
});

test("ChainFirehoseHub.recordSseEvent: prunes by age once CHAIN_FIREHOSE_SSE_RETAIN_MAX_AGE_MS is exceeded, independent of count", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
    hub.recordSseEvent({ table: "blocks", block_number: 1 }); // id 1, will age out
    vi.setSystemTime(
      new Date(Date.now() + CHAIN_FIREHOSE_SSE_RETAIN_MAX_AGE_MS + 1),
    );
    hub.recordSseEvent({ table: "blocks", block_number: 2 }); // id 2, triggers the prune
    assert.equal(hub.sseEventLog.length, 1);
    assert.equal(hub.sseEventLog[0]!.id, 2);
  } finally {
    vi.useRealTimers();
  }
});

test("ChainFirehoseHub.oldestRetainedSseEventId: 1 on a fresh hub, the log's head once populated", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  assert.equal(hub.oldestRetainedSseEventId(), 1);
  hub.recordSseEvent({ table: "blocks", block_number: 1 });
  hub.recordSseEvent({ table: "blocks", block_number: 2 });
  assert.equal(hub.oldestRetainedSseEventId(), 1);
});

// --- SSE heartbeat / max connection lifetime (#8364) ------------------------------

test("ChainFirehoseHub /subscribe (SSE): sends a heartbeat comment every CHAIN_FIREHOSE_SSE_HEARTBEAT_INTERVAL_MS", async () => {
  vi.useFakeTimers();
  try {
    const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
    const res = await hub.fetch(
      new Request("https://chain-firehose-hub.internal/subscribe"),
    );
    const reader = res.body!.getReader();
    await reader.read(); // ": connected"

    const readPromise = reader.read();
    await vi.advanceTimersByTimeAsync(CHAIN_FIREHOSE_SSE_HEARTBEAT_INTERVAL_MS);
    const { value } = await readPromise;
    assert.equal(new TextDecoder().decode(value), ": heartbeat\n\n");

    await reader.cancel();
  } finally {
    vi.useRealTimers();
  }
});

test("ChainFirehoseHub /subscribe (SSE): heartbeat ticks are cleared on cancel -- no leaked interval", async () => {
  vi.useFakeTimers();
  try {
    const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
    const res = await hub.fetch(
      new Request("https://chain-firehose-hub.internal/subscribe"),
    );
    await res.body!.cancel();
    // If the interval survived cancellation, advancing past several ticks
    // would throw trying to enqueue on a closed/released controller (or at
    // minimum indicate a leaked timer) -- vitest's fake-timer clock has
    // nothing left scheduled once real cleanup has run, so this simply must
    // not throw.
    await vi.advanceTimersByTimeAsync(
      CHAIN_FIREHOSE_SSE_HEARTBEAT_INTERVAL_MS * 5,
    );
  } finally {
    vi.useRealTimers();
  }
});

test("ChainFirehoseHub /subscribe (SSE): force-closes and releases the connection at CHAIN_FIREHOSE_SSE_MAX_CONNECTION_LIFETIME_MS", async () => {
  vi.useFakeTimers();
  try {
    const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
    const res = await hub.fetch(
      new Request("https://chain-firehose-hub.internal/subscribe"),
    );
    assert.equal(hub.sseClients.size, 1);

    await vi.advanceTimersByTimeAsync(
      CHAIN_FIREHOSE_SSE_MAX_CONNECTION_LIFETIME_MS,
    );

    // Released immediately by the timeout itself -- independent of whether
    // the client has drained every already-queued heartbeat frame yet.
    assert.equal(hub.sseClients.size, 0);
    await res.body!.cancel();
  } finally {
    vi.useRealTimers();
  }
});

// --- SSE per-IP connection sub-quota (#5004 item 1) -------------------------------
//
// CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS is a GLOBAL cap (tested above); this is
// the per-IP sub-quota checked alongside it, so one IP can't consume the
// entire global budget in a loop. subscribeRequest below builds a real
// Request the same way every other test in this file does, just with a
// cf-connecting-ip header attached (mirroring tests/config.test.ts's own
// fakeRequest pattern for resolveClientIp, but as a real Request since
// handleSubscribe is exercised through hub.fetch here, not called directly).
function subscribeRequest(ip: string | null, query = "") {
  return new Request(
    `https://chain-firehose-hub.internal/subscribe${query}`,
    ip ? { headers: { "cf-connecting-ip": ip } } : undefined,
  );
}

test("ChainFirehoseHub /subscribe (SSE): rejects a new client from the SAME IP at the per-IP cap, well below the global cap", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const responses = [];
  for (let i = 0; i < CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP; i += 1) {
    responses.push(await hub.fetch(subscribeRequest("203.0.113.9")));
  }
  assert.equal(hub.sseClients.size, CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP);
  assert.ok(
    CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP < CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS,
  );

  const capped = await hub.fetch(subscribeRequest("203.0.113.9"));
  assert.equal(capped.status, 503);
  assert.equal(await capped.text(), "too many connections");
  // The per-IP cap didn't consume any of the global budget beyond this IP's
  // own connections -- the rejection is purely from sseClientsByIp, not
  // sseClients hitting CHAIN_FIREHOSE_MAX_SSE_CONNECTIONS.
  assert.equal(hub.sseClients.size, CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP);

  await Promise.all(responses.map((res) => res.body!.cancel()));
});

test("ChainFirehoseHub /subscribe (SSE): a DIFFERENT IP is unaffected by another IP's per-IP cap", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const responses = [];
  for (let i = 0; i < CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP; i += 1) {
    responses.push(await hub.fetch(subscribeRequest("203.0.113.9")));
  }
  const otherIp = await hub.fetch(subscribeRequest("198.51.100.4"));
  assert.equal(otherIp.status, 200);
  await Promise.all([...responses, otherIp].map((res) => res.body!.cancel()));
});

test("ChainFirehoseHub /subscribe (SSE): cancelling one connection frees that IP's slot for a new one", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const responses = [];
  for (let i = 0; i < CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP; i += 1) {
    responses.push(await hub.fetch(subscribeRequest("203.0.113.9")));
  }
  await responses[0].body!.cancel();
  assert.equal(
    hub.sseClientsByIp.get("203.0.113.9"),
    CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP - 1,
  );

  const reconnected = await hub.fetch(subscribeRequest("203.0.113.9"));
  assert.equal(reconnected.status, 200);
  assert.equal(
    hub.sseClientsByIp.get("203.0.113.9"),
    CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP,
  );

  await Promise.all(
    [...responses.slice(1), reconnected].map((res) => res.body!.cancel()),
  );
});

test("ChainFirehoseHub /subscribe (SSE): requests with no cf-connecting-ip header share the anonymous bucket", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const responses = [];
  for (let i = 0; i < CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP; i += 1) {
    responses.push(await hub.fetch(subscribeRequest(null)));
  }
  const capped = await hub.fetch(subscribeRequest(null));
  assert.equal(capped.status, 503);
  await Promise.all(responses.map((res) => res.body!.cancel()));
});

test("ChainFirehoseHub broadcast: dropping a stalled SSE client also releases its per-IP slot (not just sseClients)", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(subscribeRequest("203.0.113.9"));
  assert.equal(hub.sseClientsByIp.get("203.0.113.9"), 1);
  for (let i = 0; i < CHAIN_FIREHOSE_SSE_HIGH_WATER_MARK + 5; i += 1) {
    hub.broadcast({ table: "blocks", block_number: i });
  }
  assert.equal(hub.sseClients.size, 0);
  assert.equal(hub.sseClientsByIp.has("203.0.113.9"), false);
  await res.body!.cancel();
});

// The per-IP quota is only meaningful if a slot comes back when its subscriber
// goes away. cancel() covers the consumer-side disconnect and the lifetime
// timeout covers the hour cap, but neither covers the UA-dependent case the
// heartbeat's own catch was written for: the stream is gone and cancel() never
// fired. That used to be swallowed, so the slot sat occupied for up to an hour
// and 20 such ghosts returned 503 to a caller with nothing live at all.
test("ChainFirehoseHub /subscribe (SSE): a heartbeat that cannot enqueue releases the per-IP slot", async () => {
  vi.useFakeTimers();
  try {
    const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
    const res = await hub.fetch(subscribeRequest("203.0.113.9"));
    assert.equal(hub.sseClientsByIp.get("203.0.113.9"), 1);

    // The runtime closed the stream without invoking cancel() -- exactly the
    // case the catch exists for. The next heartbeat's enqueue now throws.
    const entry = [...hub.sseClients][0]!;
    entry.controller.close();

    await vi.advanceTimersByTimeAsync(CHAIN_FIREHOSE_SSE_HEARTBEAT_INTERVAL_MS);

    assert.equal(hub.sseClients.size, 0, "the dead entry is still registered");
    assert.equal(
      hub.sseClientsByIp.has("203.0.113.9"),
      false,
      "the quota slot is still held by a subscriber that no longer exists",
    );
    await res.body!.cancel();
  } finally {
    vi.useRealTimers();
  }
});

test("ChainFirehoseHub.addSseClient: a second connection from the same IP increments rather than overwrites the count", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.addSseClient({ ip: "203.0.113.9" } as unknown as SseEntryLike);
  hub.addSseClient({ ip: "203.0.113.9" } as unknown as SseEntryLike);
  assert.equal(hub.sseClientsByIp.get("203.0.113.9"), 2);
});

test("ChainFirehoseHub.removeSseClient: a no-op (does not throw or touch sseClientsByIp) when the entry was never registered", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  assert.doesNotThrow(() =>
    hub.removeSseClient({ ip: "203.0.113.9" } as unknown as SseEntryLike),
  );
  assert.equal(hub.sseClientsByIp.size, 0);
});

test("ChainFirehoseHub broadcast: fans out to WebSockets via the stubbed state.getWebSockets(), honoring their attached topic filter", () => {
  const sent: Row[] = [];
  const ws = {
    deserializeAttachment: () => ({ topics: ["blocks"] }),
    send: (message: Row) => sent.push(message),
  } as unknown as WebSocket;
  const hub = new ChainFirehoseHub(stubState([ws]), mockEnv({}));
  hub.broadcast({ table: "extrinsics", block_number: 1 });
  hub.broadcast({ table: "blocks", block_number: 2 });
  assert.deepEqual(sent, [
    JSON.stringify({ table: "blocks", block_number: 2 }),
  ]);
});

test("ChainFirehoseHub broadcast: a WebSocket with no attachment (null topics) receives everything", () => {
  const sent: Row[] = [];
  const ws = {
    deserializeAttachment: () => null,
    send: (message: Row) => sent.push(message),
  } as unknown as WebSocket;
  const hub = new ChainFirehoseHub(stubState([ws]), mockEnv({}));
  hub.broadcast({ table: "chain_events", block_number: 3 });
  assert.equal(sent.length, 1);
});

test("ChainFirehoseHub broadcast: a WebSocket whose deserializeAttachment throws is treated as unfiltered, not crashed", () => {
  const sent: Row[] = [];
  const ws = {
    deserializeAttachment: () => {
      throw new Error("boom");
    },
    send: (message: Row) => sent.push(message),
  } as unknown as WebSocket;
  const hub = new ChainFirehoseHub(stubState([ws]), mockEnv({}));
  hub.broadcast({ table: "blocks", block_number: 1 });
  assert.equal(sent.length, 1);
});

test("ChainFirehoseHub broadcast: a WebSocket whose send() throws (dead socket) doesn't stop the rest of the fanout", () => {
  const sent: Row[] = [];
  const dead = {
    deserializeAttachment: () => null,
    send: () => {
      throw new Error("socket closed");
    },
  };
  const alive = {
    deserializeAttachment: () => null,
    send: (message: Row) => sent.push(message),
  };
  const hub = new ChainFirehoseHub(stubState([dead, alive]), mockEnv({}));
  hub.broadcast({ table: "blocks", block_number: 1 });
  assert.equal(sent.length, 1);
});

// Sentry METAGRAPHED-3: state.getWebSockets() itself (not a per-socket op)
// threw a bare Cloudflare "internal error" under concurrent load. Unlike the
// per-socket guards above, this call had no try/catch at all -- a throw here
// used to abort the whole broadcast(), losing SSE/GraphQL/MCP/alerter
// delivery too, not just the WS population.
test("ChainFirehoseHub broadcast: state.getWebSockets() throwing doesn't crash the broadcast or drop SSE delivery", () => {
  const throwingState = {
    getWebSockets: () => {
      throw new Error("internal error; reference = deadbeef");
    },
  } as unknown as DurableObjectState;
  const sseSent: Row[] = [];
  const entry = {
    topics: null,
    controller: {
      desiredSize: 1,
      enqueue: (message: Row) => sseSent.push(message),
    },
  };
  const hub = new ChainFirehoseHub(throwingState, mockEnv({}));
  hub.sseClients.add(entry as unknown as SseEntryLike);
  assert.doesNotThrow(() =>
    hub.broadcast({ table: "blocks", block_number: 1 }),
  );
  assert.equal(sseSent.length, 1);
});

test("ChainFirehoseHub broadcast: state.getWebSockets(tag) throwing for the graphql-ws tag alone doesn't crash the broadcast", () => {
  const sent: Row[] = [];
  const ws = {
    deserializeAttachment: () => null,
    send: (message: Row) => sent.push(message),
  } as unknown as WebSocket;
  const partiallyThrowingState = {
    getWebSockets: (tag: string | undefined) => {
      if (tag === GRAPHQL_WS_SOCKET_TAG) {
        throw new Error("internal error; reference = deadbeef");
      }
      return [ws];
    },
  } as unknown as DurableObjectState;
  const hub = new ChainFirehoseHub(partiallyThrowingState, mockEnv({}));
  assert.doesNotThrow(() =>
    hub.broadcast({ table: "blocks", block_number: 1 }),
  );
  assert.equal(sent.length, 1);
});

test("ChainFirehoseHub.webSocketMessage: a no-op for a plain firehose socket (not registered in graphqlWsSockets)", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  await assert.doesNotReject(() =>
    hub.webSocketMessage({} as unknown as WebSocket, "ignored"),
  );
});

test("ChainFirehoseHub.webSocketMessage: routes to the graphql-ws onMessage callback registered for that socket, decoding a binary frame", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const ws = {} as unknown as WebSocket;
  const received: string[] = [];
  hub.graphqlWsSockets.set(ws, {
    onMessageCb: async (text: string) => {
      received.push(text);
    },
  });
  await hub.webSocketMessage(ws, '{"type":"ping"}');
  await hub.webSocketMessage(
    ws,
    new TextEncoder().encode('{"type":"pong"}').buffer as ArrayBuffer,
  );
  assert.deepEqual(received, ['{"type":"ping"}', '{"type":"pong"}']);
});

test("ChainFirehoseHub.webSocketClose: closes the socket, swallowing an already-closed error", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  let closedWith: [number | undefined, string | undefined] | undefined;
  hub.webSocketClose(
    {
      close: (c: number, r: string) => (closedWith = [c, r]),
    } as unknown as WebSocket,
    1000,
    "bye",
  );
  assert.deepEqual(closedWith, [1000, "bye"]);
  assert.doesNotThrow(() =>
    hub.webSocketClose(
      {
        close: () => {
          throw new Error("already closed");
        },
      } as unknown as WebSocket,
      1000,
      "bye",
    ),
  );
});

test("ChainFirehoseHub.webSocketClose: calls the graphql-ws closed() cleanup and removes the socket entry", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const ws = { close: () => {} } as unknown as WebSocket;
  let closedWith: [number | undefined, string | undefined] | undefined;
  hub.graphqlWsSockets.set(ws, {
    closedCb: async (code?: number, reason?: string) => {
      closedWith = [code, reason];
    },
  });
  hub.webSocketClose(ws, 1000, "bye");
  assert.deepEqual(closedWith, [1000, "bye"]);
  assert.equal(hub.graphqlWsSockets.has(ws), false);
});

test("ChainFirehoseHub.webSocketError: a no-op for a plain firehose socket", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  assert.doesNotThrow(() =>
    hub.webSocketError({} as unknown as WebSocket, new Error("boom")),
  );
});

test("ChainFirehoseHub.webSocketError: calls the graphql-ws closed() cleanup with an internal-error close code", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const ws = {} as unknown as WebSocket;
  let closedWith: [number | undefined, string | undefined] | undefined;
  hub.graphqlWsSockets.set(ws, {
    closedCb: async (code?: number, reason?: string) => {
      closedWith = [code, reason];
    },
  });
  hub.webSocketError(ws, new Error("boom"));
  assert.deepEqual(closedWith, [1011, "boom"]);
  assert.equal(hub.graphqlWsSockets.has(ws), false);
});

test("ChainFirehoseHub.webSocketError: falls back to a generic reason when no error/message is given", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const ws = {} as unknown as WebSocket;
  let closedWith: [number | undefined, string | undefined] | undefined;
  hub.graphqlWsSockets.set(ws, {
    closedCb: async (code?: number, reason?: string) => {
      closedWith = [code, reason];
    },
  });
  hub.webSocketError(ws, undefined);
  assert.deepEqual(closedWith, [1011, "internal error"]);
});

// --- releaseWsIpSlot / per-IP WS connection sub-quota (#5004 item 1) ------------
//
// The accept-time increment itself lives inside handleSubscribe's
// WebSocket-upgrade branch, which is /* v8 ignore */-marked in the source
// (WebSocketPair/state.acceptWebSocket have no Node equivalent -- same
// convention as every other WS-accept-path test gap in this file). The
// RELEASE half, though, runs inside webSocketClose/webSocketError -- both
// already exercised under plain Node/vitest above via stubbed `ws` objects
// -- so releaseWsIpSlot's branches are tested directly here the same way,
// by seeding hub.wsClientsByIp directly (mirroring how other tests in this
// file seed hub.sseClients/hub.graphqlWsSockets directly) rather than
// needing a real accept step.

test("ChainFirehoseHub.webSocketClose: releases the per-IP WS slot recorded in the socket's attachment", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.wsClientsByIp.set("203.0.113.9", 1);
  const ws = {
    deserializeAttachment: () => ({ topics: null, ip: "203.0.113.9" }),
    close: () => {},
  } as unknown as WebSocket;
  hub.webSocketClose(ws, 1000, "bye");
  assert.equal(hub.wsClientsByIp.has("203.0.113.9"), false);
});

test("ChainFirehoseHub.webSocketClose: decrements (not deletes) when other connections from the same IP remain", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.wsClientsByIp.set("203.0.113.9", 3);
  const ws = {
    deserializeAttachment: () => ({ ip: "203.0.113.9" }),
    close: () => {},
  } as unknown as WebSocket;
  hub.webSocketClose(ws, 1000, "bye");
  assert.equal(hub.wsClientsByIp.get("203.0.113.9"), 2);
});

test("ChainFirehoseHub.webSocketError: also releases the per-IP WS slot (not just webSocketClose)", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.wsClientsByIp.set("198.51.100.4", 1);
  const ws = {
    deserializeAttachment: () => ({ ip: "198.51.100.4" }),
  } as unknown as WebSocket;
  hub.webSocketError(ws, new Error("boom"));
  assert.equal(hub.wsClientsByIp.has("198.51.100.4"), false);
});

test("ChainFirehoseHub.releaseWsIpSlot: a no-op when the attachment has no ip (e.g. a legacy/malformed attachment)", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.wsClientsByIp.set("203.0.113.9", 1);
  assert.doesNotThrow(() =>
    hub.releaseWsIpSlot({
      deserializeAttachment: () => ({ topics: null }),
    } as unknown as WebSocket),
  );
  // Unrelated IP's count is untouched -- nothing to attribute the release to.
  assert.equal(hub.wsClientsByIp.get("203.0.113.9"), 1);
});

test("ChainFirehoseHub.releaseWsIpSlot: a no-op when deserializeAttachment returns null", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  assert.doesNotThrow(() =>
    hub.releaseWsIpSlot({
      deserializeAttachment: () => null,
    } as unknown as WebSocket),
  );
});

test("ChainFirehoseHub.releaseWsIpSlot: a no-op when this DO instance never recorded that IP (e.g. a socket accepted by a prior, now-replaced instance)", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  assert.doesNotThrow(() =>
    hub.releaseWsIpSlot({
      deserializeAttachment: () => ({ ip: "203.0.113.9" }),
    } as unknown as WebSocket),
  );
  assert.equal(hub.wsClientsByIp.has("203.0.113.9"), false);
});

test("ChainFirehoseHub.rebuildWsClientsByIp: reconstructs per-IP counts from surviving hibernatable WebSocket attachments", () => {
  const hub = new ChainFirehoseHub(
    stubState([
      { deserializeAttachment: () => ({ ip: "203.0.113.9" }) },
      { deserializeAttachment: () => ({ ip: "203.0.113.9", topics: null }) },
      { deserializeAttachment: () => ({ ip: "198.51.100.4" }) },
    ]),
    mockEnv({}),
  );

  hub.wsClientsByIp.set("stale-before-rebuild", 99);
  hub.rebuildWsClientsByIp();

  assert.equal(hub.wsClientsByIp.get("203.0.113.9"), 2);
  assert.equal(hub.wsClientsByIp.get("198.51.100.4"), 1);
  assert.equal(hub.wsClientsByIp.has("stale-before-rebuild"), false);
});

test("ChainFirehoseHub.rebuildWsClientsByIp: ignores malformed attachments while preserving valid counts", () => {
  const hub = new ChainFirehoseHub(
    stubState([
      { deserializeAttachment: () => ({ ip: "203.0.113.9" }) },
      { deserializeAttachment: () => ({ topics: null }) },
      { deserializeAttachment: () => null },
      {
        deserializeAttachment: () => {
          throw new Error("bad attachment");
        },
      },
    ]),
    mockEnv({}),
  );

  assert.doesNotThrow(() => hub.rebuildWsClientsByIp());
  assert.equal(hub.wsClientsByIp.size, 1);
  assert.equal(hub.wsClientsByIp.get("203.0.113.9"), 1);
});

// --- subscribeChainEvents / unsubscribeChainEvents / broadcast (#4983) ----------

test("ChainFirehoseHub.subscribeChainEvents: broadcast delivers matching payloads to the returned repeater", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const repeater = hub.subscribeChainEvents(
    new Set(["blocks"]),
    undefined,
    undefined,
  );
  hub.broadcast({ table: "extrinsics", block_number: 1 }); // filtered out
  hub.broadcast({ table: "blocks", block_number: 2 }); // matches
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.next(), {
    value: { table: "blocks", block_number: 2 },
    done: false,
  });
});

test("ChainFirehoseHub.subscribeChainEvents: null topics receives every table", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const repeater = hub.subscribeChainEvents(null, undefined, undefined);
  hub.broadcast({ table: "chain_events", block_number: 1 });
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.next(), {
    value: { table: "chain_events", block_number: 1 },
    done: false,
  });
});

test("ChainFirehoseHub.unsubscribeChainEvents: ends the repeater and stops further delivery", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const repeater = hub.subscribeChainEvents(null, undefined, undefined);
  assert.equal(hub.chainEventSubscribers.size, 1);
  hub.unsubscribeChainEvents(repeater!);
  assert.equal(hub.chainEventSubscribers.size, 0);
  const it = repeater![Symbol.asyncIterator]();
  assert.deepEqual(await it.next(), { value: undefined, done: true });
});

test("ChainFirehoseHub.unsubscribeChainEvents: a non-matching repeater in a NON-empty set leaves the real entry intact", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.subscribeChainEvents(null, undefined, undefined); // one real entry, so the loop body actually runs
  const foreign = {
    end() {},
  } as unknown as AsyncRepeater<ChainFirehoseIngestPayload>;
  hub.unsubscribeChainEvents(foreign);
  assert.equal(hub.chainEventSubscribers.size, 1);
});

test("ChainFirehoseHub.unsubscribeChainEvents: unsubscribing a repeater not in the set is a no-op", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const foreign = {
    end() {},
  } as unknown as AsyncRepeater<ChainFirehoseIngestPayload>;
  assert.doesNotThrow(() => hub.unsubscribeChainEvents(foreign));
});

test("ChainFirehoseHub.broadcast: a REGISTERED graphql-ws-tagged WebSocket is excluded from the plain firehose send() loop", () => {
  const sent: Row[] = [];
  const ws = { deserializeAttachment: () => null } as unknown as WebSocket;
  const hub = new ChainFirehoseHub(stubState([ws], [ws]), mockEnv({}));
  hub.graphqlWsSockets.set(ws, { onMessageCb: async () => {} });
  ws.send = ((message: Row) => sent.push(message)) as unknown as typeof ws.send; // would fail the test if called
  hub.broadcast({ table: "blocks", block_number: 1 });
  assert.equal(sent.length, 0);
});

// --- Hibernation-survival staleness (Bug 1, found by adversarial review) --------
//
// A Durable Object is reconstructed from scratch (constructor runs again) on
// every hibernation wake / idle eviction / Worker redeploy. The WebSocket
// objects themselves survive (state.getWebSockets(), tag included), but
// graphqlWsSockets/graphqlWsServer are fresh, in-memory-only state that does
// NOT. A socket tagged graphql-ws at accept time but absent from the fresh
// graphqlWsSockets WeakMap is exactly that scenario -- these tests assert it
// gets closed (forcing a clean client reconnect) rather than silently
// misrouted through the plain-firehose send path (wire-protocol corruption)
// or having its messages silently dropped.

test("ChainFirehoseHub.broadcast: a STALE graphql-ws-tagged WebSocket (tagged but unregistered) is closed, not sent to or silently skipped", () => {
  const sent: Row[] = [];
  let closedWith: [number | undefined, string | undefined] | undefined;
  const ws = {
    deserializeAttachment: () => null,
    send: (message: Row) => sent.push(message),
    close: (code: number, reason: string) => {
      closedWith = [code, reason];
    },
  } as unknown as WebSocket;
  const hub = new ChainFirehoseHub(stubState([ws], [ws]), mockEnv({}));
  // Deliberately NOT registered in hub.graphqlWsSockets -- simulates a
  // post-hibernation-reconstruction instance that never re-opened it.
  hub.broadcast({ table: "blocks", block_number: 1 });
  assert.equal(sent.length, 0);
  assert.equal(closedWith![0], 1012);
});

test("ChainFirehoseHub.webSocketMessage: a STALE graphql-ws-tagged WebSocket is closed rather than silently dropping the message", async () => {
  let closedWith: [number | undefined, string | undefined] | undefined;
  const ws = {
    close: (code: number, reason: string) => {
      closedWith = [code, reason];
    },
  } as unknown as WebSocket;
  const hub = new ChainFirehoseHub(stubState([ws], [ws]), mockEnv({}));
  await hub.webSocketMessage(ws, "some graphql-ws protocol message");
  assert.equal(closedWith![0], 1012);
});

test("ChainFirehoseHub.webSocketMessage: an untagged (genuinely plain) socket with no graphqlWsSockets entry stays a silent no-op", async () => {
  const ws = {
    close: () => assert.fail("should not be closed"),
  } as unknown as WebSocket;
  const hub = new ChainFirehoseHub(stubState([ws]), mockEnv({})); // not tagged
  await assert.doesNotReject(() => hub.webSocketMessage(ws, "ignored"));
});

test("ChainFirehoseHub.isGraphqlWsTaggedSocket / closeStaleGraphqlWsSocket: direct unit coverage", () => {
  const ws = { close: () => {} } as unknown as WebSocket;
  const taggedHub = new ChainFirehoseHub(stubState([ws], [ws]), mockEnv({}));
  assert.equal(taggedHub.isGraphqlWsTaggedSocket(ws), true);
  const untaggedHub = new ChainFirehoseHub(stubState([ws]), mockEnv({}));
  assert.equal(untaggedHub.isGraphqlWsTaggedSocket(ws), false);
  assert.doesNotThrow(() => taggedHub.closeStaleGraphqlWsSocket(ws));
  assert.doesNotThrow(() =>
    taggedHub.closeStaleGraphqlWsSocket({
      close: () => {
        throw new Error("already closed");
      },
    } as unknown as WebSocket),
  );
});

// --- CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS (Finding 1, found by adversarial review) --

test("ChainFirehoseHub.subscribeChainEvents: returns null (not a repeater) once at CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  for (let i = 0; i < CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS; i += 1) {
    assert.notEqual(hub.subscribeChainEvents(null, undefined, undefined), null);
  }
  assert.equal(
    hub.chainEventSubscribers.size,
    CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS,
  );
  assert.equal(hub.subscribeChainEvents(null, undefined, undefined), null);
  assert.equal(
    hub.chainEventSubscribers.size,
    CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS,
  );
});

// --- CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP (#5004 item 2) -------------
//
// The per-IP counterpart to the global cap above: CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP
// bounds how many graphql-ws SOCKETS one IP can open, but graphql-ws itself
// imposes no per-socket subscription-count limit -- so without this, a single
// IP using just one of its (already capped) sockets could still multiplex its
// way up to the ENTIRE global CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS budget.
// clientIp is threaded from handleSubscribe's WS-upgrade branch through
// graphql-ws's opened()/context() chain into src/graphql.ts's
// chainEventsSubscribe resolver as context.clientIp, which passes it here as
// subscribeChainEvents's second argument -- see that resolver and
// graphqlWsServer's context callback in the source for the other half of the
// wiring (not Node-testable; same v8-ignored reachability class as every
// other WS-accept-path branch in this file). subscribeChainEvents/
// unsubscribeChainEvents are plain methods, though, so the actual cap logic
// under test here is called directly, the same way the global-cap test above
// does.

test("ChainFirehoseHub.subscribeChainEvents: rejects a new subscription from the SAME IP at the per-IP cap, well below the global cap", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  assert.ok(
    CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP <
      CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS,
  );
  for (let i = 0; i < CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP; i += 1) {
    assert.notEqual(
      hub.subscribeChainEvents(null, "203.0.113.9", undefined),
      null,
    );
  }
  assert.equal(
    hub.chainEventSubscribersByIp.get("203.0.113.9"),
    CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP,
  );

  const capped = hub.subscribeChainEvents(null, "203.0.113.9", undefined);
  assert.equal(capped, null);
  // The per-IP rejection didn't consume any of the global budget beyond this
  // IP's own subscriptions -- proves the rejection came from the per-IP
  // check, not CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS.
  assert.equal(
    hub.chainEventSubscribers.size,
    CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP,
  );
});

test("ChainFirehoseHub.subscribeChainEvents: a DIFFERENT IP is unaffected by another IP's per-IP cap", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  for (let i = 0; i < CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP; i += 1) {
    hub.subscribeChainEvents(null, "203.0.113.9", undefined);
  }
  const otherIpRepeater = hub.subscribeChainEvents(
    null,
    "198.51.100.4",
    undefined,
  );
  assert.notEqual(otherIpRepeater, null);
  assert.equal(hub.chainEventSubscribersByIp.get("198.51.100.4"), 1);
});

test("ChainFirehoseHub.unsubscribeChainEvents: releases the subscribing IP's slot, freeing room for a new subscription from the same IP", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const repeaters: (AsyncRepeater<ChainFirehoseIngestPayload> | null)[] = [];
  for (let i = 0; i < CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP; i += 1) {
    repeaters.push(hub.subscribeChainEvents(null, "203.0.113.9", undefined));
  }
  assert.equal(hub.subscribeChainEvents(null, "203.0.113.9", undefined), null); // capped

  hub.unsubscribeChainEvents(repeaters[0]!);
  assert.equal(
    hub.chainEventSubscribersByIp.get("203.0.113.9"),
    CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP - 1,
  );

  const reconnected = hub.subscribeChainEvents(null, "203.0.113.9", undefined);
  assert.notEqual(reconnected, null);
  assert.equal(
    hub.chainEventSubscribersByIp.get("203.0.113.9"),
    CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP,
  );
});

test("ChainFirehoseHub.unsubscribeChainEvents: deletes (not zeroes) the IP's map entry once its last subscription ends", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const repeater = hub.subscribeChainEvents(null, "203.0.113.9", undefined);
  assert.equal(hub.chainEventSubscribersByIp.get("203.0.113.9"), 1);
  hub.unsubscribeChainEvents(repeater!);
  assert.equal(hub.chainEventSubscribersByIp.has("203.0.113.9"), false);
});

test("ChainFirehoseHub.unsubscribeChainEvents: a defensive no-op when the entry carries a clientIp that was never (or is no longer) tracked in chainEventSubscribersByIp", () => {
  // Structurally shouldn't happen via the normal subscribeChainEvents path
  // (which always pairs the entry's clientIp with an increment), but this
  // mirrors the same defensive shape releaseWsIpSlot/removeSseClient already
  // use elsewhere in this class for an untracked IP -- seeded directly here
  // (like several other tests in this file seed hub.sseClients/
  // hub.graphqlWsSockets directly) to exercise that guard as its own branch.
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const repeater = createAsyncRepeater<ChainFirehoseIngestPayload>();
  const entry = { repeater, topics: null, clientIp: "203.0.113.9" };
  hub.chainEventSubscribers.add(
    entry as unknown as Parameters<typeof hub.chainEventSubscribers.add>[0],
  );
  assert.doesNotThrow(() => hub.unsubscribeChainEvents(repeater!));
  assert.equal(hub.chainEventSubscribersByIp.has("203.0.113.9"), false);
});

test("ChainFirehoseHub.subscribeChainEvents: an undefined clientIp (e.g. a caller not going through the real WS/graphql-ws path) skips the per-IP check entirely, sharing no bucket and never getting capped by it", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  for (
    let i = 0;
    i < CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP + 5;
    i += 1
  ) {
    assert.notEqual(hub.subscribeChainEvents(null, undefined, undefined), null);
  }
  assert.equal(
    hub.chainEventSubscribers.size,
    CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_IP + 5,
  );
  assert.equal(hub.chainEventSubscribersByIp.size, 0);
});

test("ChainFirehoseHub.unsubscribeChainEvents: unsubscribing a repeater that was subscribed with no clientIp doesn't touch chainEventSubscribersByIp", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const repeater = hub.subscribeChainEvents(null, undefined, undefined);
  assert.doesNotThrow(() => hub.unsubscribeChainEvents(repeater!));
  assert.equal(hub.chainEventSubscribersByIp.size, 0);
});

// --- CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_SOCKET -----------------------
//
// Defense-in-depth alongside the per-IP cap above: a hard, socket-scoped
// invariant via the SAME connection object stamped on ctx.extra at opened()
// time and threaded through context.graphqlWsConnection into
// subscribeChainEvents's third argument.

test("ChainFirehoseHub.subscribeChainEvents: enforces the per-socket active subscription cap independent of clientIp", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const connection = {
    activeSubscriptions: CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_SOCKET,
  };
  assert.equal(hub.subscribeChainEvents(null, "203.0.113.9", connection), null);
  assert.equal(hub.chainEventSubscribers.size, 0);
  assert.equal(hub.chainEventSubscribersByIp.has("203.0.113.9"), false);
});

test("ChainFirehoseHub.subscribeChainEvents: a DIFFERENT socket (same IP) is unaffected by another socket's per-socket cap", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const fullSocket = {
    activeSubscriptions: CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_SOCKET,
  };
  const freshSocket = { activeSubscriptions: 0 };
  assert.equal(hub.subscribeChainEvents(null, "203.0.113.9", fullSocket), null);
  const repeater = hub.subscribeChainEvents(null, "203.0.113.9", freshSocket);
  assert.notEqual(repeater, null);
  assert.equal(freshSocket.activeSubscriptions, 1);
});

test("ChainFirehoseHub.subscribeChainEvents: increments connection.activeSubscriptions on success", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const connection = { activeSubscriptions: 0 };
  hub.subscribeChainEvents(null, undefined, connection);
  hub.subscribeChainEvents(null, undefined, connection);
  assert.equal(connection.activeSubscriptions, 2);
});

test("ChainFirehoseHub.unsubscribeChainEvents: decrements connection.activeSubscriptions, floored at 0", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const connection = { activeSubscriptions: 0 };
  const repeater = hub.subscribeChainEvents(null, undefined, connection);
  assert.equal(connection.activeSubscriptions, 1);
  hub.unsubscribeChainEvents(repeater!);
  assert.equal(connection.activeSubscriptions, 0);
  assert.doesNotThrow(() => hub.unsubscribeChainEvents(repeater!)); // already removed, no-op
});

test("ChainFirehoseHub.subscribeChainEvents: an undefined connection skips the per-socket check entirely", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  for (
    let i = 0;
    i < CHAIN_FIREHOSE_MAX_GRAPHQL_SUBSCRIPTIONS_PER_SOCKET + 5;
    i += 1
  ) {
    assert.notEqual(hub.subscribeChainEvents(null, undefined, undefined), null);
  }
});

test("ChainFirehoseHub.broadcast: a subscription that overflows its buffer is dropped and its counters released", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const connection = { activeSubscriptions: 0 };
  const repeater = hub.subscribeChainEvents(null, "203.0.113.9", connection);
  for (
    let i = 0;
    i < CHAIN_FIREHOSE_GRAPHQL_SUBSCRIPTION_HIGH_WATER_MARK + 1;
    i += 1
  ) {
    hub.broadcast({ table: "blocks", block_number: i });
  }
  assert.equal(hub.chainEventSubscribers.size, 0);
  assert.equal(hub.chainEventSubscribersByIp.has("203.0.113.9"), false);
  assert.equal(connection.activeSubscriptions, 0);
  assert.deepEqual(await repeater![Symbol.asyncIterator]().next(), {
    value: undefined,
    done: true,
  });
});

test("GRAPHQL_WS_SOCKET_TAG is the documented tag string", () => {
  assert.equal(GRAPHQL_WS_SOCKET_TAG, "graphql-ws");
});

test("the Worker protocol lazily loads its schema and disposes an active quiet subscription", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const frames: { type: string }[] = [];
  let message!: (value: string) => Promise<void>;
  const closed = hub.graphqlWsServer.opened(
    {
      protocol: "graphql-transport-ws",
      send: (value) => {
        frames.push(JSON.parse(value));
      },
      close: () => {},
      onMessage: (callback) => {
        message = callback;
      },
    },
    { ip: "203.0.113.1", graphqlWsConnection: { activeSubscriptions: 0 } },
  );
  await message(JSON.stringify({ type: "connection_init" }));
  const subscription = message(
    JSON.stringify({
      id: "worker",
      type: "subscribe",
      payload: { query: "subscription { chainEvents { table } }" },
    }),
  );
  await vi.waitFor(() => assert.equal(hub.chainEventSubscribers.size, 1));
  await hub.broadcast({ table: "blocks", block_number: 1 });
  await vi.waitFor(() =>
    assert.ok(frames.some((frame) => frame.type === "next")),
  );
  hub.disposeNativeConnections();
  await subscription;
  await closed(1000, "finished");
  assert.equal(hub.chainEventSubscribers.size, 0);
  assert.ok(frames.some((frame) => frame.type === "complete"));
});

test("CHAIN_FIREHOSE_INGEST_TOKEN_HEADER and CHAIN_FIREHOSE_TABLES are the documented constants", () => {
  assert.equal(
    CHAIN_FIREHOSE_INGEST_TOKEN_HEADER,
    "x-chain-firehose-sync-token",
  );
  assert.deepEqual([...CHAIN_FIREHOSE_TABLES].sort(), [
    "account_events",
    "blocks",
    "chain_events",
    "extrinsics",
  ]);
});

// --- MCP resource-subscription notify loop (#4983 MCP half) ---------------------

function fakeMcpSessionHubBinding(
  overrides: Record<string, () => Response> = {},
) {
  const calls: Row[] = [];
  return {
    calls,
    idFromName: (name: string) => name,
    get: (sessionId: string) => ({
      fetch: async (url: string | URL, init: RequestInit) => {
        calls.push({ sessionId, url, init });
        if (overrides[sessionId]) return overrides[sessionId]();
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }),
  };
}

test("mcpSubscribeSession / mcpUnsubscribeSession: idempotent Set add/delete", () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.mcpSubscribeSession("s1");
  hub.mcpSubscribeSession("s1"); // double-subscribe is a no-op
  assert.deepEqual([...hub.mcpSubscribedSessions], ["s1"]);
  hub.mcpUnsubscribeSession("s2"); // never subscribed -- harmless no-op
  assert.deepEqual([...hub.mcpSubscribedSessions], ["s1"]);
  hub.mcpUnsubscribeSession("s1");
  assert.equal(hub.mcpSubscribedSessions.size, 0);
});

test("ChainFirehoseHub.fetch: /mcp-unsubscribe refuses the same bodies", async () => {
  // Both halves, because an unsubscribe that accepted an absent id would call
  // `delete(undefined)` -- a silent no-op that reports ok while the real
  // session stays subscribed.
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.mcpSubscribeSession("s1");
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/mcp-unsubscribe", {
      method: "POST",
      body: "{}",
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(hub.mcpSubscribedSessions.has("s1"), true);
});

test("ChainFirehoseHub.fetch: GET /latest returns the latest broadcast payload, null before any broadcast", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const before = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/latest"),
  );
  assert.deepEqual(await before.json(), { payload: null });

  await hub.broadcast({ table: "blocks", block_number: 42 });
  const after = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/latest"),
  );
  assert.deepEqual(await after.json(), {
    payload: { table: "blocks", block_number: 42 },
  });
});

test("ChainFirehoseHub.fetch: POST /mcp-subscribe registers the session", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/mcp-subscribe", {
      method: "POST",
      body: JSON.stringify({ sessionId: "s1" }),
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(hub.mcpSubscribedSessions.has("s1"), true);
});

test("ChainFirehoseHub.fetch: POST /mcp-unsubscribe removes the session", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.mcpSubscribeSession("s1");
  const res = await hub.fetch(
    new Request("https://chain-firehose-hub.internal/mcp-unsubscribe", {
      method: "POST",
      body: JSON.stringify({ sessionId: "s1" }),
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(hub.mcpSubscribedSessions.has("s1"), false);
});

// #11194. `as { sessionId: string }` over a body without one added `undefined`
// to mcpSubscribedSessions, and broadcast() calls
// `MCP_SESSION_HUB.idFromName(sessionId)` on EVERY member for EVERY block --
// inside a best-effort `catch`, so the poisoned entry costs one swallowed throw
// per block for the life of the object, and nothing ever removes it. The
// unsubscribe path cannot: no caller sends `{ sessionId: undefined }` twice.
//
// Both halves are asserted, because the 400 alone would not prove the Set was
// left clean, and a clean Set alone would not prove the caller was told.
test("ChainFirehoseHub.fetch: a body with no sessionId is refused, not indexed", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  for (const body of ["{}", '{"sessionId":null}', '{"sessionId":""}', "junk"]) {
    const res = await hub.fetch(
      new Request("https://chain-firehose-hub.internal/mcp-subscribe", {
        method: "POST",
        body,
      }),
    );
    assert.equal(res.status, 400, `expected 400 for body ${body}`);
  }
  assert.equal(hub.mcpSubscribedSessions.size, 0);
});

test("broadcast: with no MCP-subscribed sessions, never calls MCP_SESSION_HUB", async () => {
  const mcpHub = fakeMcpSessionHubBinding();
  const hub = new ChainFirehoseHub(
    stubState(),
    mockEnv({ MCP_SESSION_HUB: mcpHub }),
  );
  await hub.broadcast({ table: "blocks", block_number: 1 });
  assert.equal(mcpHub.calls.length, 0);
});

test("broadcast: with a subscribed session but MCP_SESSION_HUB unbound, never throws and skips the loop", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  hub.mcpSubscribeSession("s1");
  await assert.doesNotReject(() =>
    hub.broadcast({ table: "blocks", block_number: 1 }),
  );
});

test("broadcast: notifies every MCP-subscribed session's McpSessionHub with a pointer-only uri", async () => {
  const mcpHub = fakeMcpSessionHubBinding();
  const hub = new ChainFirehoseHub(
    stubState(),
    mockEnv({ MCP_SESSION_HUB: mcpHub }),
  );
  hub.mcpSubscribeSession("s1");
  hub.mcpSubscribeSession("s2");
  await hub.broadcast({ table: "chain_events", block_number: 7 });
  assert.equal(mcpHub.calls.length, 2);
  const sessionIds = mcpHub.calls.map((c) => c.sessionId).sort();
  assert.deepEqual(sessionIds, ["s1", "s2"]);
  for (const call of mcpHub.calls) {
    assert.match(call.url, /\/notify$/);
    assert.equal(call.init.method, "POST");
    assert.deepEqual(JSON.parse(call.init.body), {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    });
  }
});

test("broadcast: an unreachable/erroring session hub is best-effort -- doesn't throw and doesn't block the other sessions", async () => {
  const mcpHub = fakeMcpSessionHubBinding({
    s1: () => {
      throw new Error("session DO unreachable");
    },
  });
  const hub = new ChainFirehoseHub(
    stubState(),
    mockEnv({ MCP_SESSION_HUB: mcpHub }),
  );
  hub.mcpSubscribeSession("s1");
  hub.mcpSubscribeSession("s2");
  await assert.doesNotReject(() =>
    hub.broadcast({ table: "blocks", block_number: 1 }),
  );
  const sessionIds = mcpHub.calls.map((c) => c.sessionId).sort();
  assert.deepEqual(sessionIds, ["s1", "s2"]);
});

test("broadcast selects native MCP sessions without falling back after a malformed selection", async () => {
  const calls: { id: string; body: unknown }[] = [];
  const native = {
    fetch: async (id: string, request: Request) => {
      calls.push({ id, body: await request.json() });
      return new Response("{}");
    },
  };
  for (const selected of [native, null]) {
    const legacy = fakeMcpSessionHubBinding();
    const hub = new ChainFirehoseHub(
      stubState(),
      mockEnv({ MCP_SESSION_SERVICE: selected, MCP_SESSION_HUB: legacy }),
    );
    hub.mcpSubscribeSession("native-session");
    await hub.broadcast({ table: "blocks", block_number: 1 });
    assert.equal(legacy.calls.length, 0);
  }
  assert.deepEqual(calls, [
    { id: "native-session", body: { uri: MCP_CHAIN_STREAM_RESOURCE_URI } },
  ]);
});

// --- ALERTER_HUB ping (#4984 Part 2) ---------------------------------------------

function fakeAlerterHubBinding(overrides: Record<string, () => Response> = {}) {
  const calls: Row[] = [];
  return {
    calls,
    idFromName: (name: string) => name,
    get: (name: string) => ({
      fetch: async (url: string | URL, init: RequestInit) => {
        calls.push({ name, url, init });
        if (overrides[name]) return overrides[name]();
        return new Response(JSON.stringify({ matched: 0 }), { status: 200 });
      },
    }),
  };
}

test("broadcast: with ALERTER_HUB unbound, never throws and skips the ping", async () => {
  const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
  await assert.doesNotReject(() =>
    hub.broadcast({ table: "account_events", block_number: 1 }),
  );
});

test("broadcast: pings ALERTER_HUB's singleton /evaluate route with the full payload", async () => {
  const alerterHub = fakeAlerterHubBinding();
  const hub = new ChainFirehoseHub(
    stubState(),
    mockEnv({ ALERTER_HUB: alerterHub }),
  );
  const payload = {
    table: "account_events",
    block_number: 7,
    netuid: 7,
    amount_tao: 12.5,
  };
  await hub.broadcast(payload);
  assert.equal(alerterHub.calls.length, 1);
  assert.equal(alerterHub.calls[0].name, "global");
  assert.match(alerterHub.calls[0].url, /\/evaluate$/);
  assert.equal(alerterHub.calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(alerterHub.calls[0].init.body), payload);
});

test("broadcast: an unreachable/erroring AlerterHub is best-effort -- doesn't throw and doesn't block ingest", async () => {
  const alerterHub = fakeAlerterHubBinding({
    global: () => {
      throw new Error("alerter hub unreachable");
    },
  });
  const hub = new ChainFirehoseHub(
    stubState(),
    mockEnv({ ALERTER_HUB: alerterHub }),
  );
  await assert.doesNotReject(() =>
    hub.broadcast({ table: "account_events", block_number: 1 }),
  );
  assert.equal(alerterHub.calls.length, 1);
});

test("broadcast: the ALERTER_HUB ping carries a bounded AbortSignal, so a slow/stuck AlerterHub.evaluate() can't stall broadcast() (and therefore handleIngest's response) indefinitely", async () => {
  const alerterHub = fakeAlerterHubBinding();
  const hub = new ChainFirehoseHub(
    stubState(),
    mockEnv({ ALERTER_HUB: alerterHub }),
  );
  await hub.broadcast({ table: "account_events", block_number: 1 });
  assert.equal(alerterHub.calls.length, 1);
  const { signal } = alerterHub.calls[0].init;
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
});

test("broadcast: a block starts an account-event sweep and does not wait for it", async () => {
  const urls: string[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const alerterHub = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (url: string, init: RequestInit) => {
        urls.push(new URL(url).pathname);
        signals.push(init.signal);
        // A sweep that never ends, and one that fails at once.
        if (!url.endsWith("/account-events")) return new Response("{}");
        if (urls.length > 2) throw new Error("gone");
        return new Promise<Response>(() => {});
      },
    }),
  };
  const hub = new ChainFirehoseHub(
    stubState(),
    mockEnv({ ALERTER_HUB: alerterHub }),
  );
  await hub.broadcast({ table: "blocks", block_number: 1 });
  await hub.broadcast({ table: "blocks", block_number: 2 });
  assert.deepEqual(urls, [
    "/evaluate",
    "/account-events",
    "/evaluate",
    "/account-events",
  ]);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
  // Only a new block starts one.
  await hub.broadcast({ table: "account_events", block_number: 2 });
  assert.equal(urls.length, 5);
});

test("ALERTER_HUB_EVALUATE_TIMEOUT_MS is generous enough to cover AlerterHub's own worst-case refresh+delivery cycle", () => {
  // Documents the reasoning, not just the number: workers/alerter-hub.ts's
  // own ALERT_TRIGGER_REFRESH_TIMEOUT_MS (4000) plus ALERT_DELIVERY_TIMEOUT_MS
  // (8000, but bounded-concurrency so one slow batch, not summed across every
  // match) should together stay comfortably under this ceiling.
  assert.equal(ALERTER_HUB_EVALUATE_TIMEOUT_MS, 15_000);
  assert.ok(ALERTER_HUB_EVALUATE_TIMEOUT_MS > 4000 + 8000);
});

test("broadcast: pings ALERTER_HUB unconditionally, unlike the per-session MCP loop -- no subscribe step required", async () => {
  const alerterHub = fakeAlerterHubBinding();
  const mcpHub = fakeMcpSessionHubBinding();
  const hub = new ChainFirehoseHub(
    stubState(),
    mockEnv({
      ALERTER_HUB: alerterHub,
      MCP_SESSION_HUB: mcpHub,
    }),
  );
  // No mcpSubscribeSession call -- the MCP loop should stay silent while the
  // alerter ping still fires.
  await hub.broadcast({ table: "account_events", block_number: 1 });
  assert.equal(alerterHub.calls.length, 1);
  assert.equal(mcpHub.calls.length, 0);
});

// --- #8997: connection-lifecycle telemetry -----------------------------------
//
// Fourth and last of the four Durable Objects. This class is per-chain-event by
// NATURE — broadcast() fans out on every firehose row — so instrumenting it the
// way the other three were would make it the single largest new event source in
// the project, on an account already ~30x over its PostHog free tier (#9004).
//
// So: connection open/close only. Bounded by how many clients connect, not by
// how busy the chain is.

function captureFirehoseTelemetry() {
  const posted: Row[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(init!.body as string) });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return {
    posted,
    routes: () =>
      posted
        .filter((p) => (p.body as Row).event === "usage_event")
        .map((p) => ((p.body as Row).properties as Row).route),
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

const FIREHOSE_TELEMETRY_ENV = { POSTHOG_PROJECT_TOKEN: "phc_test_token" };

test("#8997: an SSE connect and disconnect each emit one event", () => {
  const cap = captureFirehoseTelemetry();
  try {
    const hub = new ChainFirehoseHub(
      stubState(),
      mockEnv(FIREHOSE_TELEMETRY_ENV),
    );
    const entry = { ip: "203.0.113.9" } as unknown as SseEntryLike;
    hub.addSseClient(entry);
    hub.removeSseClient(entry);
    assert.deepEqual(cap.routes(), [
      "chain-firehose-hub:sse-open",
      "chain-firehose-hub:sse-close",
    ]);
  } finally {
    cap.restore();
  }
});

// removeSseClient is reached from FOUR paths — cancel, the lifetime timeout,
// and both of broadcast()'s cleanup branches — so a double-remove must count
// one disconnect, not four. The emit sits after the delete guard for exactly
// this reason.
test("#8997: a repeated remove counts one disconnect, not several", () => {
  const cap = captureFirehoseTelemetry();
  try {
    const hub = new ChainFirehoseHub(
      stubState(),
      mockEnv(FIREHOSE_TELEMETRY_ENV),
    );
    const entry = { ip: "203.0.113.9" } as unknown as SseEntryLike;
    hub.addSseClient(entry);
    hub.removeSseClient(entry);
    hub.removeSseClient(entry);
    hub.removeSseClient(entry);
    assert.equal(
      cap.routes().filter((r) => r === "chain-firehose-hub:sse-close").length,
      1,
    );
  } finally {
    cap.restore();
  }
});

// The half that keeps this affordable: nothing is emitted per broadcast, per
// row, or per subscriber fan-out.
test("#8997: a broadcast emits no telemetry", async () => {
  const cap = captureFirehoseTelemetry();
  try {
    const hub = new ChainFirehoseHub(
      stubState(),
      mockEnv(FIREHOSE_TELEMETRY_ENV),
    );
    // No SSE client registered: broadcast still runs its full fan-out path,
    // and the point is that the path itself emits nothing. Attaching a fake
    // client would only add a stream controller to stub, not strengthen the
    // assertion.
    for (let i = 0; i < 10; i += 1) {
      await hub.broadcast([
        { table: "account_events", netuid: 7 } as unknown as Row,
      ] as unknown as Parameters<ChainFirehoseHub["broadcast"]>[0]);
    }
    assert.deepEqual(cap.routes(), []);
  } finally {
    cap.restore();
  }
});

test("#8997: telemetry never fails a connection operation", () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("posthog unreachable");
  }) as unknown as typeof fetch;
  try {
    const hub = new ChainFirehoseHub(
      stubState(),
      mockEnv(FIREHOSE_TELEMETRY_ENV),
    );
    const entry = { ip: "203.0.113.9" } as unknown as SseEntryLike;
    assert.doesNotThrow(() => hub.addSseClient(entry));
    assert.equal(hub.sseClientsByIp.get("203.0.113.9"), 1);
  } finally {
    globalThis.fetch = original;
  }
});

// --- #9440: reporting an unreachable AlerterHub ------------------------------
//
// broadcast() pings AlerterHub once per chain event, and that ping's catch was
// bare. It was the outer half of an end-to-end blind spot: AlerterHub records
// only failed DELIVERIES, so a hub that is unreachable, timing out, or
// throwing before it reaches a trigger delivers nothing and reports nothing --
// and this side swallowed the evidence. Alerting could stop completely with no
// signal on either side of the boundary.
//
// The guard is what keeps reporting it affordable: an unbounded capture here
// would emit thousands per hour during exactly the incident it exists to
// report, on a project already over its PostHog allowance (#9004).

test("#9440: the alerter-unreachable guard admits once per window", () => {
  // The guard is isolate-global by design (that is what bounds the cost), so
  // a test asserting its window has to start from a known state -- earlier
  // tests in this file drive broadcast() against hubs with no ALERTER_HUB
  // binding and legitimately trip it.
  resetModuleState();
  const t0 = 1_000_000;
  assert.equal(shouldEmitAlerterUnreachable(t0), true);
  assert.equal(shouldEmitAlerterUnreachable(t0 + 1), false);
  assert.equal(
    shouldEmitAlerterUnreachable(t0 + ALERTER_UNREACHABLE_EVENT_WINDOW_MS - 1),
    false,
  );
  // One event per window is enough to say "alerting is down"; the duration of
  // the outage is visible from the run of them.
  assert.equal(
    shouldEmitAlerterUnreachable(t0 + ALERTER_UNREACHABLE_EVENT_WINDOW_MS),
    true,
  );
});

test("#9440: the guard's state does not leak across test files", () => {
  // Registered with the module-state registry, so a burst in one file cannot
  // suppress the first capture in the next -- the cross-file channel that
  // registry exists to close.
  resetModuleState();
  assert.equal(shouldEmitAlerterUnreachable(1), true);
});

// --- #9900 follow-up: the WS transport emits a disconnect event too ---------
//
// SSE has had sse-open/sse-close since #8997; WS had neither, so "is anyone
// consuming the firehose" was answerable for one transport and silent for the
// other. The RELEASE half is testable here for the same reason the per-IP
// quota tests above are — webSocketClose/webSocketError run under plain Node
// with a stubbed `ws`. The ACCEPT half stays untested (and therefore
// un-emitted); see releaseWsIpSlot's own comment in the source.

test("#9900: a WS disconnect emits one ws-close event", () => {
  const cap = captureFirehoseTelemetry();
  try {
    const hub = new ChainFirehoseHub(
      stubState(),
      mockEnv(FIREHOSE_TELEMETRY_ENV),
    );
    hub.wsClientsByIp.set("203.0.113.9", 1);
    hub.webSocketClose(
      {
        deserializeAttachment: () => ({ ip: "203.0.113.9" }),
        close: () => {},
      } as unknown as WebSocket,
      1000,
      "bye",
    );
    assert.deepEqual(cap.routes(), ["chain-firehose-hub:ws-close"]);
  } finally {
    cap.restore();
  }
});

test("#9900: webSocketError also emits ws-close, so an errored socket is not a silent disconnect", () => {
  const cap = captureFirehoseTelemetry();
  try {
    const hub = new ChainFirehoseHub(
      stubState(),
      mockEnv(FIREHOSE_TELEMETRY_ENV),
    );
    hub.wsClientsByIp.set("198.51.100.4", 1);
    hub.webSocketError(
      {
        deserializeAttachment: () => ({ ip: "198.51.100.4" }),
      } as unknown as WebSocket,
      new Error("boom"),
    );
    assert.deepEqual(cap.routes(), ["chain-firehose-hub:ws-close"]);
  } finally {
    cap.restore();
  }
});

// Same guarantee removeSseClient's own test asserts: releaseWsIpSlot is
// reached from BOTH webSocketClose and webSocketError, and its early returns
// mean an already-released socket must not emit a second disconnect.
test("#9900: a repeated release counts one disconnect, not several", () => {
  const cap = captureFirehoseTelemetry();
  try {
    const hub = new ChainFirehoseHub(
      stubState(),
      mockEnv(FIREHOSE_TELEMETRY_ENV),
    );
    hub.wsClientsByIp.set("203.0.113.9", 1);
    const ws = {
      deserializeAttachment: () => ({ ip: "203.0.113.9" }),
      close: () => {},
    } as unknown as WebSocket;
    hub.webSocketClose(ws, 1000, "bye");
    hub.webSocketClose(ws, 1000, "bye");
    hub.webSocketClose(ws, 1000, "bye");
    assert.equal(
      cap.routes().filter((r) => r === "chain-firehose-hub:ws-close").length,
      1,
    );
  } finally {
    cap.restore();
  }
});

test("#9900: a release with no ip in the attachment emits nothing", () => {
  const cap = captureFirehoseTelemetry();
  try {
    const hub = new ChainFirehoseHub(
      stubState(),
      mockEnv(FIREHOSE_TELEMETRY_ENV),
    );
    hub.wsClientsByIp.set("203.0.113.9", 1);
    hub.releaseWsIpSlot({
      deserializeAttachment: () => ({ topics: null }),
    } as unknown as WebSocket);
    assert.deepEqual(cap.routes(), []);
  } finally {
    cap.restore();
  }
});

// ── which cap refused (#10744) ──────────────────────────────────────────────

/** Swap console.error for the duration of one assertion, and restore it. */
function withCapLog<T>(fn: (lines: string[]) => T): T {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return fn(lines);
  } finally {
    console.error = original;
  }
}

test("every cap answers the SAME body — a distinct one would map the limits", () => {
  // Telling a scraper which limit it hit is telling it how to spread around
  // that limit. The response must not carry the distinction.
  withCapLog((lines) => {
    for (const kind of [
      "ws-global",
      "ws-per-ip",
      "sse-global",
      "sse-per-ip",
    ] as const) {
      const r = chainFirehoseCapRefusal(kind, 20, 20);
      assert.equal(r.status, 503);
    }
    assert.equal(lines.length, 4, "but each one is logged");
  });
});

test("the LOG names the cap, because the two mean opposite things", () => {
  // A global cap means every subscriber is refused -- an outage. A per-IP cap
  // means one client is contained -- the design working. Production could not
  // tell them apart, so a headless-browser farm read the same as an outage.
  withCapLog((lines) => {
    chainFirehoseCapRefusal("sse-per-ip", 20, 20);
    chainFirehoseCapRefusal("sse-global", 1000, 1000);
    assert.match(lines[0]!, /\[chain-firehose\] cap sse-per-ip 20\/20/);
    assert.match(lines[1]!, /\[chain-firehose\] cap sse-global 1000\/1000/);
  });
});

test("the observed count rides along, so a near-miss is visible too", () => {
  withCapLog((lines) => {
    chainFirehoseCapRefusal("ws-global", 1000, 1000);
    assert.ok(
      lines[0]!.includes("1000/1000"),
      "observed/limit, not just the fact of a refusal",
    );
  });
});

// ── Which cap refused, and who is allowed to know (#10606) ─────────────────
//
// /api/v1/chain/stream ran at 95% 5xx for days while nothing could say which
// of two OPPOSITE conditions it was: a global cap (every subscriber refused —
// an outage) or a per-IP cap (one client contained — the design working).
// #10744 wrote the answer to the tail, and a tail is not a record: every
// refusal was an unsampled usage_event carrying error_code: null.
describe("chain-firehose cap attribution", () => {
  test("each cap names itself on the internal header", async () => {
    const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
    const opened = [];
    for (let i = 0; i < CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP; i += 1) {
      opened.push(await hub.fetch(subscribeRequest("203.0.113.7")));
    }
    const capped = await hub.fetch(subscribeRequest("203.0.113.7"));
    assert.equal(capped.status, 503);
    assert.equal(capped.headers.get(CHAIN_FIREHOSE_CAP_HEADER), "sse-per-ip");
    await Promise.all(opened.map((res) => res.body!.cancel()));
  });

  test("an unattributable caller is named apart from a real per-IP cap", async () => {
    // THE DISTINCTION THAT WAS MISSING. With no cf-connecting-ip,
    // resolveClientIp collapses every caller into ONE fixed bucket — correct
    // for a rate limiter, but it means the 21st unattributable connection is
    // refused because of 20 that may have nothing to do with it. From outside
    // that is indistinguishable from one client being contained, and the two
    // call for opposite responses.
    const hub = new ChainFirehoseHub(stubState(), mockEnv({}));
    const opened = [];
    for (let i = 0; i < CHAIN_FIREHOSE_MAX_CONNECTIONS_PER_IP; i += 1) {
      opened.push(await hub.fetch(subscribeRequest(null)));
    }
    const capped = await hub.fetch(subscribeRequest(null));
    assert.equal(capped.status, 503);
    assert.equal(
      capped.headers.get(CHAIN_FIREHOSE_CAP_HEADER),
      `sse-per-ip:${CHAIN_FIREHOSE_CAP_UNATTRIBUTED}`,
    );
    await Promise.all(opened.map((res) => res.body!.cancel()));
  });

  test("the global cap is never labelled unattributed", async () => {
    // It is not counted per address at all, so the suffix would be a claim
    // about a dimension that does not apply — and would make a global outage
    // read as an addressing problem.
    const refusal = chainFirehoseCapRefusal("sse-global", 1000, 1000);
    assert.equal(refusal.headers.get(CHAIN_FIREHOSE_CAP_HEADER), "sse-global");
  });

  test("the body stays identical across every cap", async () => {
    // #10744's decision, still standing: a distinct body would tell a scraper
    // which limit it hit and therefore whether rotating addresses helps. The
    // header is what carries the difference, and the edge deletes it.
    const bodies = await Promise.all(
      (
        [
          chainFirehoseCapRefusal("sse-global", 1000, 1000),
          chainFirehoseCapRefusal("ws-global", 1000, 1000),
          chainFirehoseCapRefusal("sse-per-ip", 20, 20, "203.0.113.7"),
          chainFirehoseCapRefusal("ws-per-ip", 20, 20, ANONYMOUS_CLIENT_KEY),
        ] as Response[]
      ).map((res) => res.text()),
    );
    assert.equal(
      new Set(bodies).size,
      1,
      "the caller must not be able to tell the caps apart",
    );
    assert.equal(bodies[0], "too many connections");
  });

  test("the address itself never rides the header", async () => {
    const refusal = chainFirehoseCapRefusal(
      "sse-per-ip",
      20,
      20,
      "203.0.113.7",
    );
    assert.equal(
      refusal.headers.get(CHAIN_FIREHOSE_CAP_HEADER)?.includes("203.0.113.7"),
      false,
    );
  });
});

// #11021: the alarm's `finally` re-arms the poll chain, and `setAlarm` rejects
// like everything else once the object is reset. These pin the two arms of that
// guard -- swallowing a deploy is only acceptable because /poll-start's cron
// re-arms an alarm that is missing OR OVERDUE; swallowing anything else would
// hide a hub that has genuinely stopped scheduling.
function alarmState(setAlarmImpl: () => Promise<void>): DurableObjectState {
  return {
    getWebSockets: () => [],
    storage: {
      get: async () => null,
      put: async () => {},
      setAlarm: setAlarmImpl,
    },
  } as unknown as DurableObjectState;
}

test.each([
  "Durable Object reset because its code was updated.",
  "Connection closed: this Durable Object instance is no longer active. Reconnect or retry the request.",
])(
  "alarm: a retired instance does not report a scheduling fault: %s",
  async (message) => {
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    // Must not reject: the poll chain is restarted by the 15-minute /poll-start
    // bootstrap, and letting this escape is what made every deploy an uncaught
    // exception on ChainFirehoseHub.alarm.
    try {
      const hub = new ChainFirehoseHub(
        alarmState(async () => {
          throw new Error(message);
        }),
        mockEnv({ CHAIN_HEAD_POLL_ENABLED: "false" }),
      );
      await hub.alarm();
    } finally {
      console.error = original;
    }
    assert.deepEqual(errors, []);
  },
);

test("alarm: any OTHER setAlarm failure is still reported (#11021)", async () => {
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const hub = new ChainFirehoseHub(
      alarmState(async () => {
        throw new Error("storage quota exceeded");
      }),
      mockEnv({ CHAIN_HEAD_POLL_ENABLED: "false" }),
    );
    await hub.alarm();
  } finally {
    console.error = original;
  }
  // Recorded rather than rethrown -- a throw out of a `finally` masks what the
  // `try` was propagating -- but it MUST still reach the error channel, or a
  // hub that has stopped scheduling looks exactly like a deploy.
  assert.match(JSON.stringify(errors), /storage quota exceeded/);
});
test("MCP reverse membership survives a fresh firehose object", async () => {
  const state = stubState();
  const first = new ChainFirehoseHub(state, mockEnv({}));
  await Promise.all([
    first.updateMcpSubscription("s1", true),
    first.updateMcpSubscription("s2", true),
  ]);
  const restored = new ChainFirehoseHub(state, mockEnv({}));
  await restored.hydrateMcpSubscriptions();
  assert.deepEqual([...restored.mcpSubscribedSessions], ["s1", "s2"]);
  await restored.updateMcpSubscription("s1", false);
  const again = new ChainFirehoseHub(state, mockEnv({}));
  await again.hydrateMcpSubscriptions();
  assert.deepEqual([...again.mcpSubscribedSessions], ["s2"]);
});

test("MCP membership persistence failure refuses success and permits a later retry", async () => {
  const state = stubState();
  const write = state.storage.put.bind(state.storage);
  state.storage.put = vi
    .fn()
    .mockRejectedValue(new Error("storage unavailable"));
  const hub = new ChainFirehoseHub(state, mockEnv({}));
  await assert.rejects(
    () => hub.updateMcpSubscription("s1", true),
    /unavailable/,
  );
  assert.equal(hub.mcpSubscribedSessions.size, 0);
  state.storage.put = write;
  await hub.updateMcpSubscription("s1", true);
  assert.deepEqual([...hub.mcpSubscribedSessions], ["s1"]);
});

test("malformed persisted MCP membership cannot be treated as empty", async () => {
  const state = stubState();
  await state.storage.put("mcp:subscribed-sessions", ["s1", 7]);
  const hub = new ChainFirehoseHub(state, mockEnv({}));
  await assert.rejects(
    () => hub.hydrateMcpSubscriptions(),
    /Invalid persisted/,
  );
});

test("MCP membership hydration retries a failed storage read", async () => {
  const cap = captureFirehoseTelemetry();
  try {
    const state = stubState();
    const read = state.storage.get.bind(state.storage);
    state.storage.get = vi
      .fn()
      .mockRejectedValue(new Error("read unavailable"));
    const hub = new ChainFirehoseHub(state, mockEnv(FIREHOSE_TELEMETRY_ENV));
    await assert.rejects(
      () => hub.hydrateMcpSubscriptions(),
      /read unavailable/,
    );
    await hub.broadcast({ table: "blocks", block_number: 42 });
    await hub.broadcast({ table: "blocks", block_number: 43 });
    assert.equal(hub.latestPayload?.block_number, 43);
    assert.deepEqual(cap.routes(), [
      "chain-firehose-hub:mcp-membership-unavailable",
    ]);
    state.storage.get = read;
    await hub.updateMcpSubscription("s1", true);
    assert.deepEqual([...hub.mcpSubscribedSessions], ["s1"]);
    await hub.broadcast({ table: "blocks", block_number: 44 });
    state.storage.get = vi.fn().mockRejectedValue(new Error("second outage"));
    hub.mcpMembershipHydration = undefined;
    await hub.broadcast({ table: "blocks", block_number: 45 });
    assert.equal(hub.latestPayload?.block_number, 45);
    assert.deepEqual(cap.routes(), [
      "chain-firehose-hub:mcp-membership-unavailable",
      "chain-firehose-hub:mcp-membership-unavailable",
    ]);
  } finally {
    cap.restore();
  }
});

test("MCP membership rejects an oversized durable value before writing it", async () => {
  const state = stubState();
  const hub = new ChainFirehoseHub(state, mockEnv({}));
  for (let n = 0; n < 2_000; n += 1)
    hub.mcpSubscribeSession(`${n}-${"x".repeat(100)}`);
  await assert.rejects(() => hub.updateMcpSubscription("new", true), /budget/);
  assert.equal(hub.mcpSubscribedSessions.has("new"), false);
  assert.equal(await state.storage.get("mcp:subscribed-sessions"), undefined);
});
