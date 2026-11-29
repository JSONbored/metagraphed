// Unit tests for workers/mcp-session-hub.ts (#4983 MCP half, ADR 0015).
//
// Unlike chain-firehose-hub.ts, almost the ENTIRE class here is plain-Node-
// testable: state.storage is a simple async get/put/setAlarm KV API (easy to
// stub with a real Map), and ReadableStream/TextEncoder are real Web Streams
// APIs under Node/vitest -- nothing in this file needs WebSocketPair, so
// there is no v8-ignored branch to account for.
import assert from "node:assert/strict";
import { buildSubnetStatusResourceUri } from "../src/subnet-status-subscribe.ts";
import { test, vi } from "vitest";
import {
  MCP_CHAIN_STREAM_RESOURCE_URI,
  MCP_SESSION_ID_MAX_LENGTH,
  MCP_SESSION_CLEANUP_RETRY_MS,
  MCP_SESSION_REVERSE_CALL_TIMEOUT_MS,
  MCP_SESSION_IDLE_TTL_MS,
  MCP_SESSION_KEEPALIVE_FRAME,
  MCP_SESSION_MAX_STREAM_DURATION_MS,
  MCP_SESSION_OPEN_FRAME,
  MCP_SESSION_STREAM_KEEPALIVE_MS,
  McpSessionHub,
  buildResourceUpdatedNotification,
  formatMcpSseEvent,
  isValidMcpSessionId,
} from "../workers/mcp-session-hub.ts";
import { mockEnv } from "./row-type.ts";
import type { Row } from "./row-type.ts";

/** Every stream opens with MCP_SESSION_OPEN_FRAME: read it, and say so. */
async function readOpenFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  const first = await reader.read();
  assert.equal(first.done, false, "the stream opened with a frame");
  assert.equal(new TextDecoder().decode(first.value), MCP_SESSION_OPEN_FRAME);
}

// --- isValidMcpSessionId ---------------------------------------------------------

test("isValidMcpSessionId: accepts a real crypto.randomUUID()-shaped id", () => {
  assert.equal(
    isValidMcpSessionId("3fa85f64-5717-4562-b3fc-2c963f66afa6"),
    true,
  );
});

test("isValidMcpSessionId: rejects non-strings", () => {
  assert.equal(isValidMcpSessionId(undefined), false);
  assert.equal(isValidMcpSessionId(null), false);
  assert.equal(isValidMcpSessionId(42), false);
});

test("isValidMcpSessionId: rejects an empty string", () => {
  assert.equal(isValidMcpSessionId(""), false);
});

test("isValidMcpSessionId: rejects a string longer than MCP_SESSION_ID_MAX_LENGTH", () => {
  assert.equal(
    isValidMcpSessionId("a".repeat(MCP_SESSION_ID_MAX_LENGTH)),
    true,
  );
  assert.equal(
    isValidMcpSessionId("a".repeat(MCP_SESSION_ID_MAX_LENGTH + 1)),
    false,
  );
});

test("isValidMcpSessionId: rejects characters outside visible ASCII 0x21-0x7E", () => {
  assert.equal(isValidMcpSessionId("has space"), false);
  assert.equal(isValidMcpSessionId("has\ttab"), false);
  assert.equal(isValidMcpSessionId("has\nnewline"), false);
  assert.equal(isValidMcpSessionId("emoji😀"), false);
});

// --- buildResourceUpdatedNotification / formatMcpSseEvent -----------------------

test("buildResourceUpdatedNotification: matches the MCP spec's exact shape (uri only, no other params)", () => {
  assert.deepEqual(
    buildResourceUpdatedNotification(MCP_CHAIN_STREAM_RESOURCE_URI),
    {
      jsonrpc: "2.0",
      method: "notifications/resources/updated",
      params: { uri: MCP_CHAIN_STREAM_RESOURCE_URI },
    },
  );
});

test("formatMcpSseEvent: frames a notification with an id: line and a data: line", () => {
  const notification = buildResourceUpdatedNotification(
    "metagraph://chain/stream",
  );
  assert.equal(
    formatMcpSseEvent(1, notification),
    `id: 1\ndata: ${JSON.stringify(notification)}\n\n`,
  );
});

// --- test helpers ----------------------------------------------------------------

function createStubStorage(initial: Row = {}) {
  const data = new Map(Object.entries(initial));
  let alarmTime: number | null = null;
  return {
    async get(keys: string[]) {
      const result = new Map();
      for (const key of keys) {
        if (data.has(key)) result.set(key, data.get(key));
      }
      return result;
    },
    async put(entries: Row) {
      for (const [key, value] of Object.entries(entries)) {
        data.set(key, value);
      }
    },
    async setAlarm(time: number) {
      alarmTime = time;
    },
    get lastAlarmTime() {
      return alarmTime;
    },
    get raw() {
      return data;
    },
  };
}

function stubState(initial: Row = {}): DurableObjectState {
  let pending = Promise.resolve();
  return {
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
      const work = pending.then(callback);
      pending = work.then(
        () => {},
        () => {},
      );
      return work;
    },
    storage: createStubStorage(initial),
  } as unknown as DurableObjectState;
}

function fakeChainFirehoseHubBinding() {
  const calls: Row[] = [];
  return {
    calls,
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          body: init?.body ? JSON.parse(init.body as string) : null,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }),
  };
}

function jsonRequest(url: string, body: unknown) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// --- handleSubscribe / handleUnsubscribe -----------------------------------------

test("handleSubscribe: a valid uri subscribes, persists, and notifies ChainFirehoseHub", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(hub.subscribedUris.has(MCP_CHAIN_STREAM_RESOURCE_URI), true);
  assert.equal(hub.sessionId, "session-1");
  assert.equal(firehose.calls.length, 1);
  assert.match(firehose.calls[0].url, /\/mcp-subscribe$/);
  assert.deepEqual(firehose.calls[0].body, { sessionId: "session-1" });
});

test("handleSubscribe: rejects a non-subscribable uri with 400, without touching state or notifying", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: "metagraph://registry/summary",
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(hub.subscribedUris.size, 0);
  assert.equal(firehose.calls.length, 0);
});

test("handleSubscribe: works even when CHAIN_FIREHOSE_HUB isn't bound (local/CI)", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(hub.subscribedUris.has(MCP_CHAIN_STREAM_RESOURCE_URI), true);
});

test("handleUnsubscribe: removes the uri and notifies ChainFirehoseHub once the set becomes empty", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  firehose.calls.length = 0; // discard the subscribe notification
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/unsubscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(hub.subscribedUris.size, 0);
  assert.equal(firehose.calls.length, 1);
  assert.match(firehose.calls[0].url, /\/mcp-unsubscribe$/);
});

test("handleUnsubscribe: works even when CHAIN_FIREHOSE_HUB isn't bound (local/CI)", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/unsubscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(hub.subscribedUris.size, 0);
});

test("handleUnsubscribe: unsubscribing something never subscribed to is a harmless no-op", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/unsubscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(res.status, 200);
  // Never had the chain URI → do not ping ChainFirehoseHub (would be a
  // spurious mcp-unsubscribe for a session that never mcp-subscribed).
  assert.equal(firehose.calls.length, 0);
});

// --- handleNotify / deliverNow ----------------------------------------------------

test("handleNotify: a notification for a URI this session never subscribed to is a no-op (delivered:false)", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/notify", {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.deepEqual(await res.json(), { ok: true, delivered: false });
});

test("handleNotify: with no open stream, coalesces into pendingUris rather than delivering immediately", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/notify", {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.deepEqual(await res.json(), { ok: true, delivered: true });
  assert.equal(hub.pendingUris.has(MCP_CHAIN_STREAM_RESOURCE_URI), true);
});

test("handleNotify: a burst of notifications before any stream opens coalesces to ONE pending marker, not a growing queue", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  for (let i = 0; i < 5; i += 1) {
    await hub.fetch(
      jsonRequest("https://mcp-session-hub.internal/notify", {
        uri: MCP_CHAIN_STREAM_RESOURCE_URI,
      }),
    );
  }
  assert.equal(hub.pendingUris.size, 1);
});

test("deliverNow: enqueues a framed SSE event, increments sequence, and clears the pending flag on success", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const enqueued: Uint8Array[] = [];
  hub.streamController = {
    enqueue: (chunk: Uint8Array) => enqueued.push(chunk),
  } as unknown as ReadableStreamDefaultController;
  hub.pendingUris.add(MCP_CHAIN_STREAM_RESOURCE_URI);
  hub.deliverNow(MCP_CHAIN_STREAM_RESOURCE_URI);
  assert.equal(hub.sequence, 1);
  assert.equal(hub.pendingUris.has(MCP_CHAIN_STREAM_RESOURCE_URI), false);
  const text = new TextDecoder().decode(enqueued[0]);
  assert.match(text, /^id: 1\ndata: /);
  assert.match(text, /notifications\/resources\/updated/);
});

test("deliverNow: an enqueue failure (stream already closed/errored) nulls streamController and leaves the uri pending for the next open", () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  hub.streamController = {
    enqueue: () => {
      throw new Error("stream closed");
    },
  } as unknown as ReadableStreamDefaultController;
  hub.pendingUris.add(MCP_CHAIN_STREAM_RESOURCE_URI);
  hub.deliverNow(MCP_CHAIN_STREAM_RESOURCE_URI);
  assert.equal(hub.streamController, null);
  assert.equal(hub.pendingUris.has(MCP_CHAIN_STREAM_RESOURCE_URI), true);
});

// --- handleStream ------------------------------------------------------------------

test("handleStream: opens an SSE stream, flushing any pending notification immediately", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/notify", {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(hub.pendingUris.size, 1);
  const res = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1"),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  // #5545: every text/event-stream response must carry nosniff, matching the
  // workers/api.ts SSE precedent and every other response-header builder.
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const reader = res.body!.getReader();
  // The owed notification IS the first byte, so no opening comment precedes it.
  const { value } = await reader.read();
  const text = new TextDecoder().decode(value);
  assert.match(text, /notifications\/resources\/updated/);
  assert.equal(hub.pendingUris.size, 0);
  // Nor follows it: the next frame is the next notification.
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/notify", {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const next = new TextDecoder().decode((await reader.read()).value);
  assert.match(next, /^id: 2\n/);
  await reader.cancel();
});

// A stream with nothing to say still writes at once. The Go MCP SDK sends
// `notifications/initialized` only after this GET returns, and a proxy that
// holds the headers until the first body byte held them for the 30 seconds
// before the first keepalive: past the client's handshake timeout, so the
// client never got past `initialize`.
test("handleStream: the opening frame is written at once, with nothing pending and no keepalive due", async () => {
  vi.useFakeTimers();
  try {
    const hub = new McpSessionHub(stubState(), mockEnv());
    await hub.fetch(
      jsonRequest("https://mcp-session-hub.internal/register", {
        sessionId: "session-1",
      }),
    );
    const res = await hub.fetch(
      new Request(
        "https://mcp-session-hub.internal/stream?sessionId=session-1",
      ),
    );
    assert.equal(res.status, 200);
    assert.equal(hub.pendingUris.size, 0, "nothing owed to deliver");
    const reader = res.body!.getReader();
    // No timer has advanced: no keepalive and no notification wrote this.
    await readOpenFrame(reader);
    assert.match(MCP_SESSION_OPEN_FRAME, /^:[^\n]*\n\n$/, "one SSE comment");
    assert.equal(hub.sequence, 0, "a comment consumes no event id");
    await reader.cancel();
  } finally {
    vi.useRealTimers();
  }
});

test("handleStream: opens fine with no sessionId query param (already known from an earlier /subscribe call)", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const res = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream"),
  );
  assert.equal(res.status, 200);
  assert.equal(hub.sessionId, "session-1"); // unchanged, not overwritten with null
  await res.body!.cancel();
});

// The opening frame takes the guarded path: a process that may no longer send
// on this session closes the stream at once rather than opening it with a byte
// it does not own, and arms no timer.
test("handleStream: a stream this process may not send on is closed at open, not opened", async () => {
  let sendable = true;
  const hub = new McpSessionHub(stubState(), mockEnv(), {
    canSend: () => sendable,
    maxQueuedFrames: 4,
  });
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/register", {
      sessionId: "session-1",
    }),
  );
  sendable = false;
  const res = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1"),
  );
  assert.equal(res.status, 200);
  assert.equal((await res.body!.getReader().read()).done, true);
  assert.equal(hub.streamController, null);
  assert.equal(hub.streamKeepaliveTimer, null);
  assert.equal(hub.streamCloseTimer, null);
});

// WAS A 409, and the refusal was measured doing harm: 112 of them on one
// deployed version, every one from a real client reconnecting on a five-minute
// metronome -- the same period as this class's own stream cap, whose entire
// design depends on that reconnect being allowed.
//
// The refusal asked "is a stream registered?" when what matters is "is a stream
// ALIVE?", and those come apart whenever a connection drops without the
// runtime running `cancel`. Then the corpse holds the slot forever.
test("handleStream: a second GET TAKES OVER, and the first stream is closed", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const first = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1"),
  );
  assert.equal(first.status, 200);
  const firstReader = first.body!.getReader();

  const second = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1"),
  );
  assert.equal(second.status, 200, "the client asking now is the live one");

  // The first stream is ENDED, not abandoned: a client holding it reads EOF
  // and reconnects rather than waiting forever on a channel we stopped using.
  await readOpenFrame(firstReader);
  assert.equal((await firstReader.read()).done, true);

  // And the notification channel belongs to the second.
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/notify", {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const secondReader = second.body!.getReader();
  await readOpenFrame(secondReader);
  const frame = new TextDecoder().decode((await secondReader.read()).value);
  assert.match(frame, /notifications\/resources\/updated/);
  await secondReader.cancel();
});

// The other half of the repair: nothing used to be written to an idle stream,
// so a connection dropped without `cancel` was discovered only by the next real
// notification -- which on a quiet session is never.
// A frame that never landed must not consume an event id: the ids are the only
// record of what a client has seen, and a gap in them is a gap in that record.
test("deliverNow: a failed enqueue leaves the uri pending AND the sequence untouched", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  hub.streamController = {
    enqueue: () => {
      throw new Error("stream is gone");
    },
  } as unknown as ReadableStreamDefaultController;
  hub.pendingUris.add(MCP_CHAIN_STREAM_RESOURCE_URI);
  const before = hub.sequence;

  hub.deliverNow(MCP_CHAIN_STREAM_RESOURCE_URI);

  assert.equal(hub.sequence, before, "an undelivered frame consumed no id");
  assert.equal(
    hub.pendingUris.has(MCP_CHAIN_STREAM_RESOURCE_URI),
    true,
    "and the uri is still owed to the client",
  );
  assert.equal(hub.streamController, null, "the dead stream was released");
});

// The invariant deliverNow's own comment describes, now that ONE guard owns it:
// when the flush loop's first enqueue throws, it releases the stream -- and
// every REMAINING pending uri must stay pending rather than being dropped by a
// silent no-op that still deleted it.
test("deliverNow: once the stream dies mid-flush, the rest stay pending", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const second = buildSubnetStatusResourceUri(7);
  for (const uri of [MCP_CHAIN_STREAM_RESOURCE_URI, second]) {
    await hub.fetch(
      jsonRequest("https://mcp-session-hub.internal/subscribe", {
        sessionId: "session-1",
        uri,
      }),
    );
    hub.pendingUris.add(uri);
  }
  hub.streamController = {
    enqueue: () => {
      throw new Error("stream is gone");
    },
  } as unknown as ReadableStreamDefaultController;

  for (const uri of [...hub.pendingUris]) hub.deliverNow(uri);

  assert.deepEqual(
    [...hub.pendingUris].sort(),
    [MCP_CHAIN_STREAM_RESOURCE_URI, second].sort(),
    "both are still owed; the second never even had a stream to try",
  );
  assert.equal(hub.sequence, 0, "and neither consumed an event id");
});

test("handleStream: an idle stream is kept alive, and a dead one is discovered", async () => {
  vi.useFakeTimers();
  try {
    const hub = new McpSessionHub(stubState(), mockEnv());
    await hub.fetch(
      jsonRequest("https://mcp-session-hub.internal/subscribe", {
        sessionId: "session-1",
        uri: MCP_CHAIN_STREAM_RESOURCE_URI,
      }),
    );
    const res = await hub.fetch(
      new Request(
        "https://mcp-session-hub.internal/stream?sessionId=session-1",
      ),
    );
    const reader = res.body!.getReader();
    await readOpenFrame(reader);

    vi.advanceTimersByTime(MCP_SESSION_STREAM_KEEPALIVE_MS);
    const frame = new TextDecoder().decode((await reader.read()).value);
    assert.equal(frame, MCP_SESSION_KEEPALIVE_FRAME);
    assert.match(frame, /^:/, "an SSE comment, ignored by every client");

    // Now the connection dies WITHOUT the runtime telling us -- the case that
    // produced the metronome. The next keepalive finds it, within 30 seconds,
    // and releases the slot so the client's reconnect is served.
    hub.streamController = {
      enqueue: () => {
        throw new Error("stream is gone");
      },
    } as unknown as ReadableStreamDefaultController;
    vi.advanceTimersByTime(MCP_SESSION_STREAM_KEEPALIVE_MS);
    assert.equal(hub.streamController, null);
    assert.equal(hub.streamKeepaliveTimer, null);
    await reader.cancel();
  } finally {
    vi.useRealTimers();
  }
});

test("handleNotify: with a stream already open, delivers immediately (deliverNow) instead of coalescing into pendingUris", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const streamRes = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1"),
  );
  const reader = streamRes.body!.getReader();
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/notify", {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(hub.pendingUris.size, 0);
  assert.equal(hub.sequence, 1);
  await readOpenFrame(reader);
  const { value } = await reader.read();
  assert.match(
    new TextDecoder().decode(value),
    /notifications\/resources\/updated/,
  );
  await reader.cancel();
});

test("handleStream: cancelling the stream clears streamController, allowing a new stream to open", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const first = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1"),
  );
  await first.body!.cancel();
  assert.equal(hub.streamController, null);
  const second = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1"),
  );
  assert.equal(second.status, 200);
  await second.body!.cancel();
});

test("handleStream: auto-closes after MCP_SESSION_MAX_STREAM_DURATION_MS, per the spec's 'servers may disconnect SSE streams at will' allowance", async () => {
  vi.useFakeTimers();
  try {
    const hub = new McpSessionHub(stubState(), mockEnv());
    await hub.fetch(
      jsonRequest("https://mcp-session-hub.internal/subscribe", {
        sessionId: "session-1",
        uri: MCP_CHAIN_STREAM_RESOURCE_URI,
      }),
    );
    const res = await hub.fetch(
      new Request(
        "https://mcp-session-hub.internal/stream?sessionId=session-1",
      ),
    );
    const reader = res.body!.getReader();
    assert.notEqual(hub.streamController, null);
    vi.advanceTimersByTime(MCP_SESSION_MAX_STREAM_DURATION_MS);
    // Let the microtask queue (the setTimeout callback + controller.close())
    // flush before asserting -- fake timers fire synchronously but the
    // ReadableStream's close() resolution is still a microtask.
    await vi.runAllTimersAsync();
    assert.equal(hub.streamController, null);
    assert.equal(hub.streamCloseTimer, null);
    assert.equal(hub.streamKeepaliveTimer, null, "the keepalive stops with it");
    // Drain the keepalives the stream wrote while it was idle, then EOF. The
    // frames are the point of them: an idle stream is now visibly alive.
    await readOpenFrame(reader);
    let read = await reader.read();
    let keepalives = 0;
    while (!read.done) {
      assert.equal(
        new TextDecoder().decode(read.value),
        MCP_SESSION_KEEPALIVE_FRAME,
      );
      keepalives += 1;
      read = await reader.read();
    }
    assert.equal(read.done, true);
    assert.ok(
      keepalives > 0,
      "an idle stream did not sit silent for 5 minutes",
    );
  } finally {
    vi.useRealTimers();
  }
});

// --- handleTerminate / alarm --------------------------------------------------------

test("handleTerminate: unsubscribes from ChainFirehoseHub (using the request body's sessionId), closes any open stream, and clears state", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const streamRes = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1"),
  );
  firehose.calls.length = 0;
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "session-1",
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(hub.terminated, true);
  assert.equal(hub.subscribedUris.size, 0);
  assert.equal(hub.streamController, null);
  assert.equal(firehose.calls.length, 1);
  assert.match(firehose.calls[0].url, /\/mcp-unsubscribe$/);
  await streamRes.body!.cancel().catch(() => {}); // already closed by terminate
});

test("handleTerminate: calling it twice is idempotent (second call doesn't re-notify)", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  firehose.calls.length = 0;
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "session-1",
    }),
  );
  assert.equal(firehose.calls.length, 1);
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "session-1",
    }),
  );
  assert.equal(firehose.calls.length, 1); // unchanged -- no second notify
});

test("handleTerminate: calling the method directly a second time (bypassing fetch()'s own terminated-gate, as alarm() does) is still a no-op", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  firehose.calls.length = 0;
  await hub.handleTerminate(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "session-1",
    }),
  );
  assert.equal(hub.terminated, true);
  const res = await hub.handleTerminate(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "session-1",
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(firehose.calls.length, 1); // unchanged -- no second notify
});

test("handleTerminate: with a known but unsubscribed session, never calls ChainFirehoseHub at all", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/unsubscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  firehose.calls.length = 0;
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "session-1",
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(firehose.calls.length, 0);
});

test("handleStream: rejects an arbitrary session id that has not subscribed", async () => {
  const state = stubState();
  const hub = new McpSessionHub(state, mockEnv());
  const res = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=attacker"),
  );
  assert.equal(res.status, 404);
  assert.equal((state.storage as Row).raw.size, 0);
  assert.equal((state.storage as Row).lastAlarmTime, null);
});

test("handleTerminate: rejects an arbitrary session id without persisting a tombstone", async () => {
  const state = stubState();
  const hub = new McpSessionHub(state, mockEnv());
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "attacker",
    }),
  );
  assert.equal(res.status, 404);
  assert.equal((state.storage as Row).raw.size, 0);
});

test("fetch: any route other than /notify 404s once the session is terminated", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "session-1",
    }),
  );
  const subscribeRes = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(subscribeRes.status, 404);
  const streamRes = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1"),
  );
  assert.equal(streamRes.status, 404);
});

test("fetch: /notify still resolves (as a no-op) even for a terminated session -- a race with ChainFirehoseHub forgetting it, not an error", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "session-1",
    }),
  );
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/notify", {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(res.status, 200);
});

test("fetch: an unrecognized path 404s", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const res = await hub.fetch(
    new Request("https://mcp-session-hub.internal/nope"),
  );
  assert.equal(res.status, 404);
});

test("alarm: self-terminates using the persisted sessionId (no caller to hand it one)", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const state = stubState();
  const hub = new McpSessionHub(
    state,
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  firehose.calls.length = 0;

  // Simulate a fresh DO instance waking to run the alarm -- hydrate() has to
  // recover sessionId from storage, not from a live `this.sessionId`.
  const revivedHub = new McpSessionHub(
    state,
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  await revivedHub.alarm();
  assert.equal(revivedHub.terminated, true);
  assert.equal(firehose.calls.length, 1);
  assert.deepEqual(firehose.calls[0].body, { sessionId: "session-1" });
});

test("touch: sets a Durable Object alarm MCP_SESSION_IDLE_TTL_MS in the future", async () => {
  const state = stubState();
  const hub = new McpSessionHub(state, mockEnv());
  const before = Date.now();
  await hub.touch();
  const alarmTime = (state.storage as Row).lastAlarmTime;
  assert.ok(alarmTime >= before + MCP_SESSION_IDLE_TTL_MS);
  assert.ok(alarmTime <= Date.now() + MCP_SESSION_IDLE_TTL_MS + 1000);
});

// --- #6034 subnet status subscription -------------------------------------------

function fakeSubnetStatusHubBinding() {
  const calls: Row[] = [];
  return {
    calls,
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          body: init?.body ? JSON.parse(init.body as string) : null,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }),
  };
}

test("handleSubscribe: subnet status uri registers with SubnetStatusHub, not the firehose", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const statusHub = fakeSubnetStatusHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({
      CHAIN_FIREHOSE_HUB: firehose,
      SUBNET_STATUS_HUB: statusHub,
    }),
  );
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: "metagraph://subnet/42/status",
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(hub.subscribedUris.has("metagraph://subnet/42/status"), true);
  assert.equal(firehose.calls.length, 0);
  assert.equal(statusHub.calls.length, 1);
  assert.match(statusHub.calls[0].url, /\/mcp-subscribe$/);
  assert.deepEqual(statusHub.calls[0].body, {
    sessionId: "session-1",
    netuid: 42,
  });
});

test("handleUnsubscribe: subnet status uri unregisters that netuid from SubnetStatusHub", async () => {
  const statusHub = fakeSubnetStatusHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ SUBNET_STATUS_HUB: statusHub }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: "metagraph://subnet/7/status",
    }),
  );
  statusHub.calls.length = 0;
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/unsubscribe", {
      sessionId: "session-1",
      uri: "metagraph://subnet/7/status",
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(hub.subscribedUris.size, 0);
  assert.equal(statusHub.calls.length, 1);
  assert.match(statusHub.calls[0].url, /\/mcp-unsubscribe$/);
  assert.deepEqual(statusHub.calls[0].body, {
    sessionId: "session-1",
    netuid: 7,
  });
});

test("handleStream: opens for a session subscribed only to subnet status", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: "metagraph://subnet/3/status",
    }),
  );
  const res = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1", {
      method: "GET",
    }),
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type")!, /text\/event-stream/);
  // Close promptly so the stream timeout doesn't linger in the test process.
  await res.body!.cancel();
});

test("handleNotify: delivers a subnet status update on an open stream", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: "metagraph://subnet/3/status",
    }),
  );
  const streamRes = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=session-1", {
      method: "GET",
    }),
  );
  assert.equal(streamRes.status, 200);
  const reader = streamRes.body!.getReader();
  const notifyRes = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/notify", {
      uri: "metagraph://subnet/3/status",
    }),
  );
  assert.equal(notifyRes.status, 200);
  await readOpenFrame(reader);
  const { value } = await reader.read();
  const frame = new TextDecoder().decode(value);
  assert.match(frame, /notifications\/resources\/updated/);
  assert.match(frame, /metagraph:\/\/subnet\/3\/status/);
  await reader.cancel();
});

test("handleTerminate: clears SubnetStatusHub membership for status subscribers", async () => {
  const statusHub = fakeSubnetStatusHubBinding();
  const hub = new McpSessionHub(
    stubState(),
    mockEnv({ SUBNET_STATUS_HUB: statusHub }),
  );
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: "metagraph://subnet/5/status",
    }),
  );
  statusHub.calls.length = 0;
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/terminate", {
      sessionId: "session-1",
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(statusHub.calls.length, 1);
  assert.match(statusHub.calls[0].url, /\/mcp-unsubscribe-session$/);
  assert.deepEqual(statusHub.calls[0].body, { sessionId: "session-1" });
});

test("MCP_SESSION_MAX_STREAM_DURATION_MS and MCP_SESSION_IDLE_TTL_MS are the documented magnitudes (minutes, not ms/hours by mistake)", () => {
  assert.equal(MCP_SESSION_MAX_STREAM_DURATION_MS, 5 * 60 * 1000);
  assert.equal(MCP_SESSION_IDLE_TTL_MS, 30 * 60 * 1000);
});

// --- #8997: session-lifecycle telemetry -------------------------------------
//
// This class was entirely uninstrumented — no telemetry import, zero capture
// calls — along with the other three Durable Objects. SSE stream open/close,
// subscription lifecycle and idle expiry were all invisible, on the one class
// that owns the streaming half of an advertised capability
// (MCP_CAPABILITIES declares resources.subscribe: true).
//
// recordUsageEvent posts through globalThis.fetch, so capturing that is how a
// plain-Node test observes it without changing the source's shape.

function telemetryEnv(extra: Row = {}) {
  return mockEnv({ POSTHOG_PROJECT_TOKEN: "phc_test_token", ...extra });
}

function captureCaptures() {
  const posted: Row[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(init!.body as string) });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  return {
    posted,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

test("#8997: a subscribe records one usage_event for the session route", async () => {
  const cap = captureCaptures();
  try {
    const hub = new McpSessionHub(
      stubState(),
      telemetryEnv({ CHAIN_FIREHOSE_HUB: fakeChainFirehoseHubBinding() }),
    );
    const res = await hub.fetch(
      jsonRequest("https://hub.internal/subscribe", {
        sessionId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        uri: MCP_CHAIN_STREAM_RESOURCE_URI,
      }),
    );
    assert.equal(res.status, 200);
    await vi.waitFor(() => assert.ok(cap.posted.length >= 1));

    const usage = cap.posted.find(
      (p) => (p.body as Row).event === "usage_event",
    );
    assert.ok(usage, "expected a usage_event");
    const props = (usage!.body as Row).properties as Row;
    assert.equal(props.route, "mcp-session-hub:subscribe");
    assert.equal(props.ok, true);
    assert.equal(typeof props.duration_ms, "number");
  } finally {
    cap.restore();
  }
});

// /notify fires once per resource update per subscribed session, so its volume
// scales with chain activity rather than user actions. On a project already far
// over its free-tier allowance (#9004) that is the one route here worth NOT
// counting — and this pins that as a decision rather than an oversight.
test("#8997: /notify is deliberately not instrumented", async () => {
  const cap = captureCaptures();
  try {
    const hub = new McpSessionHub(
      stubState(),
      telemetryEnv({ CHAIN_FIREHOSE_HUB: fakeChainFirehoseHubBinding() }),
    );
    await hub.fetch(
      jsonRequest("https://hub.internal/subscribe", {
        sessionId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        uri: MCP_CHAIN_STREAM_RESOURCE_URI,
      }),
    );
    const before = cap.posted.length;

    for (let i = 0; i < 5; i += 1) {
      await hub.fetch(
        jsonRequest("https://hub.internal/notify", {
          uri: MCP_CHAIN_STREAM_RESOURCE_URI,
        }),
      );
    }

    const routes = cap.posted
      .slice(before)
      .map((p) => ((p.body as Row).properties as Row)?.route);
    assert.deepEqual(
      routes.filter((r) => r === "mcp-session-hub:notify"),
      [],
    );
  } finally {
    cap.restore();
  }
});

test("#8997: an action against a terminated session records a failure", async () => {
  const cap = captureCaptures();
  try {
    const hub = new McpSessionHub(
      stubState({ terminated: true }),
      telemetryEnv({ CHAIN_FIREHOSE_HUB: fakeChainFirehoseHubBinding() }),
    );
    const res = await hub.fetch(
      jsonRequest("https://hub.internal/subscribe", {
        sessionId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        uri: MCP_CHAIN_STREAM_RESOURCE_URI,
      }),
    );
    assert.equal(res.status, 404);
    await vi.waitFor(() => assert.ok(cap.posted.length >= 1));
    const props = (cap.posted[0].body as Row).properties as Row;
    assert.equal(props.route, "mcp-session-hub:subscribe");
    assert.equal(props.ok, false);
  } finally {
    cap.restore();
  }
});

test("#8997: telemetry never fails the session operation", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("posthog unreachable");
  }) as unknown as typeof fetch;
  try {
    const hub = new McpSessionHub(
      stubState(),
      telemetryEnv({ CHAIN_FIREHOSE_HUB: fakeChainFirehoseHubBinding() }),
    );
    const res = await hub.fetch(
      jsonRequest("https://hub.internal/subscribe", {
        sessionId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        uri: MCP_CHAIN_STREAM_RESOURCE_URI,
      }),
    );
    assert.equal(res.status, 200);
  } finally {
    globalThis.fetch = original;
  }
});

// #9446: a DO alarm that throws is retried by the platform and recorded
// NOWHERE -- there is no request to fail and no caller to notice, and this
// file's one capture site covers `deliver` only. An alarm stuck in a retry
// loop was therefore indistinguishable from a hub with no sessions to expire,
// which is the state it is in almost all the time.
test("alarm: a failed expiry is captured and schedules a durable retry", async () => {
  const posted: Row[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  try {
    let nextAlarm: number | Date | null = null;
    // Storage that throws on read: hydrate() is the first thing alarm() does.
    const brokenState = {
      ...stubState(),
      storage: {
        get: async () => {
          throw new Error("storage unreachable");
        },
        put: async () => {},
        deleteAll: async () => {},
        setAlarm: async (time: number | Date) => {
          nextAlarm = time;
        },
      },
    } as unknown as DurableObjectState;
    const hub = new McpSessionHub(
      brokenState,
      mockEnv({ POSTHOG_PROJECT_TOKEN: "phc_test_token" }),
    );

    await assert.doesNotReject(hub.alarm());
    assert.ok(
      Number(nextAlarm) >= Date.now() + MCP_SESSION_CLEANUP_RETRY_MS - 1_000,
    );

    const exceptions = posted.filter(
      (p) => (p.body as Row).event === "$exception",
    );
    assert.equal(exceptions.length, 1);
    const properties = (exceptions[0].body as Row).properties as Row;
    assert.equal(properties.route, "mcp-session-hub:alarm");
    assert.equal(properties.error_code, "internal_error");
  } finally {
    globalThis.fetch = original;
  }
});

test("alarm: a healthy expiry captures nothing", async () => {
  const posted: Row[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    posted.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  try {
    const hub = new McpSessionHub(
      stubState(),
      mockEnv({ POSTHOG_PROJECT_TOKEN: "phc_test_token" }),
    );
    await hub.alarm();
    assert.deepEqual(
      posted.filter((p) => (p.body as Row).event === "$exception"),
      [],
    );
  } finally {
    globalThis.fetch = original;
  }
});

// --- /register: a session exists from `initialize`, not from `resources/subscribe` ---
//
// Before this, the hub learned a session only from resources/subscribe. So the
// canonical initialize-then-GET sequence always missed, and its answer -- 405, "this
// endpoint offers no SSE stream" -- is one a conformant client may believe forever.
// Such a client never re-opens the stream after subscribing, and every
// notifications/resources/updated is delivered to nobody.

test("handleRegister records the session without subscribing it to anything", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const response = await hub.fetch(
    new Request("https://mcp-session-hub.internal/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-1" }),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(hub.sessionId, "s-1");
  assert.equal(
    hub.subscribedUris.size,
    0,
    "registration is not a subscription",
  );
});

test("handleRegister arms the idle alarm, so an abandoned session still reaps", async () => {
  const state = stubState();
  const hub = new McpSessionHub(state, mockEnv());
  const before = Date.now();
  await hub.fetch(
    new Request("https://mcp-session-hub.internal/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-1" }),
    }),
  );
  const alarm = (state.storage as unknown as { lastAlarmTime: number | null })
    .lastAlarmTime;
  assert.ok(
    alarm !== null && alarm >= before + MCP_SESSION_IDLE_TTL_MS - 5_000,
    "registering must not create state nothing will clean up",
  );
});

test("handleRegister is idempotent for the same session id", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const register = () =>
    hub.fetch(
      new Request("https://mcp-session-hub.internal/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "s-1" }),
      }),
    );
  assert.equal((await register()).status, 200);
  assert.equal((await register()).status, 200);
  assert.equal(hub.sessionId, "s-1");
});

test("handleRegister refuses a different session id on the same object", async () => {
  // Reachable only via a hash collision on idFromName; refusing is still cheaper
  // than letting one session's id overwrite another's.
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    new Request("https://mcp-session-hub.internal/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-1" }),
    }),
  );
  const response = await hub.fetch(
    new Request("https://mcp-session-hub.internal/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-2" }),
    }),
  );
  assert.equal(response.status, 409);
  assert.equal(hub.sessionId, "s-1");
});

test("handleRegister rejects a missing session id rather than persisting a null", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const response = await hub.fetch(
    new Request("https://mcp-session-hub.internal/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
  );
  assert.equal(response.status, 400);
  assert.equal(hub.sessionId, null);
});

test("a registered session opens a stream with NOTHING subscribed", async () => {
  // The whole point: the GET channel is the server's side of the connection, opened
  // once at startup. What it carries is decided later, by subscribe.
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    new Request("https://mcp-session-hub.internal/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-1" }),
    }),
  );
  const response = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=s-1"),
  );
  assert.equal(response.status, 200);
  await response.body?.cancel();
});

test("an unregistered session still finds no stream", async () => {
  // Registration is what makes a stream real; a bare Durable Object name is not a
  // session, or any UUID would open one.
  const hub = new McpSessionHub(stubState(), mockEnv());
  const response = await hub.fetch(
    new Request("https://mcp-session-hub.internal/stream?sessionId=s-unknown"),
  );
  assert.equal(response.status, 404);
});

test("DELETE terminates a session that only ever registered", async () => {
  // This returned "session not found" before, so a well-behaved client could not
  // release its hub after a bare initialize.
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    new Request("https://mcp-session-hub.internal/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-1" }),
    }),
  );
  const response = await hub.fetch(
    new Request("https://mcp-session-hub.internal/terminate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-1" }),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(hub.terminated, true);
});

test("a terminated session is not resurrected by a late register", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const register = () =>
    hub.fetch(
      new Request("https://mcp-session-hub.internal/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "s-1" }),
      }),
    );
  await register();
  await hub.fetch(
    new Request("https://mcp-session-hub.internal/terminate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-1" }),
    }),
  );
  const response = await register();
  assert.equal(response.status, 404, "the terminated gate answers first");
  assert.equal(hub.terminated, true);
});

// --- boundary parsing (#11194) ---------------------------------------------
//
// Both of these used to pass silently. `as { sessionId: string }` over a body
// without one assigned `undefined` onto session state; `as string[]` over a
// stored STRING was handed to `new Set(...)`, which iterates a string by
// character. Neither threw, and both produce a session that looks alive and
// delivers nothing.

test("handleSubscribe: a body missing sessionId is a 400, not an undefined session", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(res.status, 400);
  // The cast assigned `undefined` here and carried on.
  assert.equal(hub.sessionId, null);
  assert.equal(hub.subscribedUris.size, 0);
});

test("handleSubscribe: a body whose sessionId is the wrong type is a 400", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: 42,
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(hub.sessionId, null);
});

test("handleUnsubscribe: a body missing sessionId is a 400, and removes nothing", async () => {
  // The direction that matters: an unsubscribe accepted with `undefined` would
  // set `this.sessionId = undefined` and then delete the uri anyway, leaving a
  // session subscribed upstream (ChainFirehoseHub still holds the id) while
  // this object believes it is not.
  const hub = new McpSessionHub(stubState(), mockEnv());
  await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/subscribe", {
      sessionId: "session-1",
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/unsubscribe", {
      uri: MCP_CHAIN_STREAM_RESOURCE_URI,
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(hub.sessionId, "session-1");
  assert.equal(hub.subscribedUris.has(MCP_CHAIN_STREAM_RESOURCE_URI), true);
});

test("handleTerminate: a body this hub cannot read is a 400, not a tombstone", async () => {
  // Terminate is the one route that can create durable state for an ARBITRARY
  // Durable Object name, so an unreadable body must not reach it.
  const hub = new McpSessionHub(stubState(), mockEnv());
  const res = await hub.fetch(
    new Request("https://mcp-session-hub.internal/terminate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json at all",
    }),
  );
  assert.equal(res.status, 400);
  assert.equal(hub.terminated, false);
});

test("handleNotify: a body missing uri is a 400", async () => {
  const hub = new McpSessionHub(stubState(), mockEnv());
  const res = await hub.fetch(
    jsonRequest("https://mcp-session-hub.internal/notify", {}),
  );
  assert.equal(res.status, 400);
});

test("hydrate: a stored value of the WRONG TYPE does not become a set of characters", async () => {
  // THE SILENT ONE. `new Set("abc")` is {"a","b","c"} -- three single-letter
  // "uris" that match nothing, so the session subscribes to nothing and no
  // notification is ever delivered.
  const hub = new McpSessionHub(
    stubState({
      sessionId: "session-1",
      subscribedUris: "metagraph://chain/stream",
      sequence: 3,
    }),
    mockEnv(),
  );
  await hub.hydrate();
  assert.equal(hub.subscribedUris.size, 0);
  assert.equal(hub.subscribedUris.has("m"), false);
});

test("hydrate: a well-formed record still round-trips every field", async () => {
  const hub = new McpSessionHub(
    stubState({
      sessionId: "session-9",
      subscribedUris: [MCP_CHAIN_STREAM_RESOURCE_URI],
      pendingUris: [MCP_CHAIN_STREAM_RESOURCE_URI],
      sequence: 7,
      terminated: false,
    }),
    mockEnv(),
  );
  await hub.hydrate();
  assert.equal(hub.sessionId, "session-9");
  assert.equal(hub.subscribedUris.has(MCP_CHAIN_STREAM_RESOURCE_URI), true);
  assert.equal(hub.pendingUris.has(MCP_CHAIN_STREAM_RESOURCE_URI), true);
  assert.equal(hub.sequence, 7);
});

test("hydrate: an empty object hydrates to defaults rather than throwing", async () => {
  const hub = new McpSessionHub(stubState({}), mockEnv());
  await hub.hydrate();
  assert.equal(hub.sessionId, null);
  assert.equal(hub.subscribedUris.size, 0);
  assert.equal(hub.sequence, 0);
  assert.equal(hub.terminated, false);
});

test("a restored stream repairs reverse membership before opening", async () => {
  const firehose = fakeChainFirehoseHubBinding();
  const hub = new McpSessionHub(
    stubState({
      sessionId: "session-1",
      subscribedUris: [MCP_CHAIN_STREAM_RESOURCE_URI],
    }),
    mockEnv({ CHAIN_FIREHOSE_HUB: firehose }),
  );
  const response = await hub.fetch(
    new Request("https://hub.internal/stream?sessionId=session-1"),
  );
  try {
    assert.equal(response.status, 200);
    assert.equal(firehose.calls.length, 1);
    assert.match(firehose.calls[0].url, /mcp-subscribe$/);
  } finally {
    await response.body?.cancel();
  }
});

test("a refused reverse registration cannot acknowledge a subscription", async () => {
  for (const uri of [
    MCP_CHAIN_STREAM_RESOURCE_URI,
    buildSubnetStatusResourceUri(7),
  ]) {
    const binding = {
      idFromName: (name: string) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 503 }) }),
    };
    const hub = new McpSessionHub(
      stubState(),
      mockEnv({ CHAIN_FIREHOSE_HUB: binding, SUBNET_STATUS_HUB: binding }),
    );
    await assert.rejects(
      () =>
        hub.fetch(
          jsonRequest("https://hub.internal/subscribe", {
            sessionId: "session-1",
            uri,
          }),
        ),
      /subscription registration failed/,
    );
    await assert.rejects(
      () =>
        hub.fetch(
          new Request("https://hub.internal/stream?sessionId=session-1"),
        ),
      /subscription registration failed/,
    );
    assert.equal(hub.streamController, null);
  }
});

test("reverse unsubscription and termination remain retryable after refusal", async () => {
  for (const uri of [
    MCP_CHAIN_STREAM_RESOURCE_URI,
    buildSubnetStatusResourceUri(7),
  ]) {
    for (const route of ["unsubscribe", "terminate"]) {
      let fail = true;
      let calls = 0;
      const binding = {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async () => {
            calls += 1;
            return new Response(null, { status: fail ? 503 : 200 });
          },
        }),
      };
      const state = stubState({
        sessionId: "session-1",
        subscribedUris: [uri],
      });
      const env = mockEnv({
        CHAIN_FIREHOSE_HUB: binding,
        SUBNET_STATUS_HUB: binding,
      });
      let hub = new McpSessionHub(state, env);
      const request = () =>
        jsonRequest(`https://hub.internal/${route}`, {
          sessionId: "session-1",
          uri,
        });
      await assert.rejects(() => hub.fetch(request()), /unsubscription failed/);
      assert.equal(hub.terminated, false);
      assert.equal(hub.subscribedUris.has(uri), true);
      fail = false;
      // A rejecting native input gate resets the object. Retry a fresh instance
      // against the durable state rather than relying on the old instance.
      hub = new McpSessionHub(state, env);
      assert.equal((await hub.fetch(request())).status, 200);
      assert.equal(calls, 2, "retry reaches the same reverse owner again");
    }
  }
});

test("a restored invalid subscription refuses a stream without opening one", async () => {
  const hub = new McpSessionHub(
    stubState({
      sessionId: "session-1",
      subscribedUris: ["metagraph://invalid"],
    }),
    mockEnv(),
  );
  const response = await hub.fetch(new Request("https://hub.internal/stream"));
  assert.equal(response.status, 400);
  assert.equal(hub.streamController, null);
});

test("native lifecycle gating orders stream restoration and DELETE", async () => {
  for (const streamFirst of [true, false]) {
    let release: (() => void) | undefined;
    let entered = false;
    let blocked = true;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const binding = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () => {
          if (blocked) {
            blocked = false;
            entered = true;
            await paused;
          }
          return new Response(null, { status: 200 });
        },
      }),
    };
    const state = stubState({
      sessionId: "session-1",
      subscribedUris: [MCP_CHAIN_STREAM_RESOURCE_URI],
    });
    const hub = new McpSessionHub(
      state,
      mockEnv({ CHAIN_FIREHOSE_HUB: binding }),
    );
    const stream = () => hub.fetch(new Request("https://hub.internal/stream"));
    const terminate = () =>
      hub.fetch(
        jsonRequest("https://hub.internal/terminate", {
          sessionId: "session-1",
        }),
      );
    const first = streamFirst ? stream() : terminate();
    await vi.waitFor(() => assert.equal(entered, true));
    const second = streamFirst ? terminate() : stream();
    release!();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(hub.terminated, true);
    assert.equal(hub.streamController, null);
    assert.equal(hub.streamKeepaliveTimer, null);
    if (streamFirst) {
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      const reader = a.body!.getReader();
      await readOpenFrame(reader);
      assert.equal((await reader.read()).done, true);
    } else {
      assert.equal(a.status, 200);
      assert.equal(b.status, 404);
    }
    const restored = new McpSessionHub(state, mockEnv());
    assert.equal(
      (await restored.fetch(new Request("https://hub.internal/stream"))).status,
      404,
    );
  }
});

test("failed idle cleanup schedules durable retries beyond the native retry budget", async () => {
  const state = stubState({
    sessionId: "session-1",
    subscribedUris: [MCP_CHAIN_STREAM_RESOURCE_URI],
  });
  const scheduled: number[] = [];
  const schedule = state.storage.setAlarm.bind(state.storage);
  state.storage.setAlarm = async (time: number | Date) => {
    scheduled.push(Number(time));
    await schedule(time);
  };
  let fail = true;
  let removals = 0;
  const binding = {
    idFromName: (name: string) => name,
    get: () => ({
      fetch: async () => {
        removals += 1;
        return new Response(null, { status: fail ? 503 : 200 });
      },
    }),
  };
  const env = mockEnv({ CHAIN_FIREHOSE_HUB: binding });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    // Each later scheduled alarm may construct a new object. No retry progress
    // depends on the instance that saw the failed reverse owner.
    const hub = new McpSessionHub(state, env);
    const before = Date.now();
    await hub.alarm();
    assert.equal(hub.terminated, false);
    assert.equal(hub.subscribedUris.has(MCP_CHAIN_STREAM_RESOURCE_URI), true);
    assert.equal(scheduled.length, attempt + 1);
    assert.ok(scheduled[attempt] >= before + MCP_SESSION_CLEANUP_RETRY_MS);
  }
  fail = false;
  await new McpSessionHub(state, env).alarm();
  assert.equal(removals, 11);
  assert.equal(scheduled.length, 10, "completed cleanup schedules no retry");
  const restored = new McpSessionHub(state, env);
  assert.equal(
    (await restored.fetch(new Request("https://hub.internal/stream"))).status,
    404,
  );
});

test("reverse cleanup deadlines preserve retryable durable state", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    assert.equal(ms, MCP_SESSION_REVERSE_CALL_TIMEOUT_MS);
    const controller = new AbortController();
    queueMicrotask(() => controller.abort(new Error("reverse owner deadline")));
    return controller.signal;
  });
  try {
    for (const operation of ["terminate", "alarm"]) {
      const state = stubState({
        sessionId: "session-1",
        subscribedUris: [MCP_CHAIN_STREAM_RESOURCE_URI],
      });
      const env = mockEnv({
        CHAIN_FIREHOSE_HUB: {
          idFromName: (name: string) => name,
          get: () => ({
            fetch: async (_url: string, init: RequestInit) =>
              new Promise<Response>((_resolve, reject) => {
                assert.ok(init.signal);
                init.signal.addEventListener(
                  "abort",
                  () => reject(init.signal!.reason),
                  { once: true },
                );
              }),
          }),
        },
      });
      const hub = new McpSessionHub(state, env);
      if (operation === "terminate") {
        await assert.rejects(
          () =>
            hub.fetch(
              jsonRequest("https://hub.internal/terminate", {
                sessionId: "session-1",
              }),
            ),
          /deadline/,
        );
      } else {
        await assert.doesNotReject(hub.alarm());
        assert.ok(Number((state.storage as Row).lastAlarmTime) > Date.now());
      }
      const restored = new McpSessionHub(state, env);
      await restored.hydrate();
      assert.equal(restored.terminated, false);
      assert.equal(
        restored.subscribedUris.has(MCP_CHAIN_STREAM_RESOURCE_URI),
        true,
      );
    }
  } finally {
    timeout.mockRestore();
  }
});

test("a failed durable cleanup retry schedule remains a platform-visible failure", async () => {
  const state = stubState({
    sessionId: "session-1",
    subscribedUris: [MCP_CHAIN_STREAM_RESOURCE_URI],
  });
  state.storage.setAlarm = async () => {
    throw new Error("alarm storage unavailable");
  };
  const binding = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => new Response(null, { status: 503 }) }),
  };
  const hub = new McpSessionHub(
    state,
    mockEnv({ CHAIN_FIREHOSE_HUB: binding }),
  );
  await assert.rejects(hub.alarm(), /alarm storage unavailable/);
});

test("idle cleanup preserves its next alarm before stalled exception reporting", async () => {
  const state = stubState({
    sessionId: "session-1",
    subscribedUris: [MCP_CHAIN_STREAM_RESOURCE_URI],
  });
  let reportingStarted = false;
  let release!: () => void;
  const reporting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    const event = JSON.parse(String(init?.body ?? "{}")) as Row;
    if (event.event === "$exception") {
      reportingStarted = true;
      await reporting;
    }
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  let work: Promise<void> | undefined;
  try {
    const hub = new McpSessionHub(
      state,
      telemetryEnv({
        CHAIN_FIREHOSE_HUB: {
          idFromName: (name: string) => name,
          get: () => ({
            fetch: async () => new Response(null, { status: 503 }),
          }),
        },
      }),
    );
    work = hub.alarm();
    await vi.waitFor(() => assert.equal(reportingStarted, true));
    assert.ok(Number((state.storage as Row).lastAlarmTime) > Date.now());
    const restored = new McpSessionHub(state, mockEnv());
    await restored.hydrate();
    assert.equal(restored.terminated, false);
    assert.equal(
      restored.subscribedUris.has(MCP_CHAIN_STREAM_RESOURCE_URI),
      true,
    );
  } finally {
    release();
    try {
      await work;
    } finally {
      globalThis.fetch = original;
    }
  }
});
