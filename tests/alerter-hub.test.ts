// Unit tests for workers/alerter-hub.ts (#4984 Parts 2+3). No Durable
// Object runtime needed -- state.storage is never touched by this class
// (the trigger cache is plain in-memory instance state, refreshed from
// env.DATA_API), so it's fully Node-testable like McpSessionHub.
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import {
  ALERTER_HUB_TRIGGER_CACHE_TTL_MS,
  AlerterHub,
  createAccountEventQueue,
  SUBNET_CHANGE_DELIVERY_BUDGET_MS,
  SUBNET_CHANGE_LOOKUPS_MAX,
  SUBNET_CHANGE_SWEEP_INTERVAL_MS,
  ACCOUNT_EVENT_ATTEMPTS,
  ACCOUNT_EVENT_DELIVERY_BUDGET_MS,
  ACCOUNT_EVENT_OWED_MAX,
  ACCOUNT_EVENT_OWED_MAX_AGE_MS,
  ACCOUNT_EVENT_RECORD_INTERVAL_MS,
  ACCOUNT_EVENT_SILENT_OWED_MAX,
  ACCOUNT_EVENT_SILENT_WAITS_MS,
  ACCOUNT_EVENT_SWEEP_INTERVAL_MS,
  deliverAlertMatch,
} from "../workers/alerter-hub.ts";
import {
  AlertNotSentError,
  AlertUnresolvedError,
} from "../src/alert-delivery.ts";
import { mockEnv, type AnyFn, type Row } from "./row-type.ts";

const INTERNAL_TOKEN = "test-internal-token";
const STATE = {} as unknown as DurableObjectState;

function fakeDataApi(handler: AnyFn) {
  return { fetch: handler };
}

function triggerRow(overrides: Row = {}) {
  return {
    id: "1",
    tableFilter: null,
    netuid: 7,
    eventKind: null,
    account: null,
    minAmountTao: null,
    channel: "email",
    destination: "a@b.com",
    ...overrides,
  };
}

test("ALERTER_HUB_TRIGGER_CACHE_TTL_MS is the documented value (5 minutes)", () => {
  assert.equal(ALERTER_HUB_TRIGGER_CACHE_TTL_MS, 5 * 60 * 1000);
});

// --- deliverAlertMatch (#4984 Part 3) -----------------------------------------

test("deliverAlertMatch: webhook channel POSTs the built request and resolves true on a confirmed 2xx", async () => {
  let received: { url: unknown; init?: RequestInit } | undefined;
  const fetchFn = vi.fn(async (url: unknown, init?: RequestInit) => {
    received = { url, init };
    return new Response(null, { status: 200 });
  });
  const result = await deliverAlertMatch(
    triggerRow({ channel: "webhook", destination: "https://example.com/hook" }),
    { table: "account_events" },
    mockEnv(),
    fetchFn,
    { resolveHostnames: async () => ["93.184.216.34"] },
  );
  assert.equal(fetchFn.mock.calls.length, 1);
  assert.equal(received!.url, "https://example.com/hook");
  assert.equal(
    JSON.parse(received!.init!.body as string).type,
    "metagraph.alert",
  );
  assert.equal(result, true);
});

test('deliverAlertMatch: a trigger with NO destination declines instead of posting to "undefined"', async () => {
  // Regression coverage for a path that was previously unpinned. The builders
  // have always guarded their own destination, so this outcome predates the
  // typing change -- what it did not have was a test, which is how a later
  // "simplification" of those guards would have gone unnoticed (#11339).
  const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));
  const outcomes: unknown[] = [];
  const result = await deliverAlertMatch(
    triggerRow({ channel: "webhook", destination: undefined }),
    { table: "account_events" },
    mockEnv(),
    fetchFn,
    { onOutcome: (outcome) => outcomes.push(outcome) },
  );
  assert.equal(result, false);
  assert.equal(fetchFn.mock.calls.length, 0, "no request left the Worker");
  assert.deepEqual(outcomes, [
    { success: false, statusCode: null, responseSnippet: null },
  ]);
});

test("deliverAlertMatch: an EMPTY destination declines too", async () => {
  // "" is falsy but IS a string, so a `typeof` check alone lets it through --
  // which is why the guard tests both.
  const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));
  const result = await deliverAlertMatch(
    triggerRow({ channel: "webhook", destination: "" }),
    { table: "account_events" },
    mockEnv(),
    fetchFn,
  );
  assert.equal(result, false);
  assert.equal(fetchFn.mock.calls.length, 0);
});

test("deliverAlertMatch: falls back to the real DoH resolver when no resolveHostnames is injected", async () => {
  const fetchFn = vi.fn(async (url) => {
    const target = new URL(String(url));
    if (target.hostname === "cloudflare-dns.com") {
      const type = target.searchParams.get("type");
      const data =
        type === "A" ? "93.184.216.34" : "2606:2800:220:1:248:1893:25c8:1946";
      return new Response(JSON.stringify({ Answer: [{ data }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(null, { status: 200 });
  });
  const result = await deliverAlertMatch(
    triggerRow({ channel: "webhook", destination: "https://example.com/hook" }),
    { table: "account_events" },
    mockEnv(),
    fetchFn,
  );
  assert.equal(result, true);
  const deliveryCall = fetchFn.mock.calls.find(
    ([url]) => String(url) === "https://example.com/hook",
  );
  assert.ok(deliveryCall, "the actual webhook delivery request was sent");
});

test("deliverAlertMatch: every delivery carries a bounded AbortSignal so one slow target can't stall the shared broadcast() call indefinitely", async () => {
  let receivedSignal: AbortSignal | null | undefined;
  const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
    receivedSignal = init?.signal;
    return new Response(null, { status: 200 });
  });
  await deliverAlertMatch(
    triggerRow({
      channel: "webhook",
      destination: "https://example.com/hook",
    }),
    {},
    mockEnv(),
    fetchFn,
    { resolveHostnames: async () => ["93.184.216.34"] },
  );
  assert.ok(receivedSignal instanceof AbortSignal);
  assert.equal(receivedSignal!.aborted, false);
});

test("deliverAlertMatch: webhook delivery uses manual redirects", async () => {
  let receivedInit: RequestInit | undefined;
  const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
    receivedInit = init;
    return new Response(null, { status: 200 });
  });
  await deliverAlertMatch(
    triggerRow({
      channel: "webhook",
      destination: "https://example.com/hook",
    }),
    {},
    mockEnv(),
    fetchFn,
    { resolveHostnames: async () => ["93.184.216.34"] },
  );
  assert.equal(receivedInit!.redirect, "manual");
});

test("deliverAlertMatch: webhook channel sends nothing and resolves false when DNS resolves private", async () => {
  const fetchFn = vi.fn();
  const result = await deliverAlertMatch(
    triggerRow({
      channel: "webhook",
      destination: "https://example.com/hook",
    }),
    {},
    mockEnv(),
    fetchFn,
    { resolveHostnames: async () => ["10.0.0.1"] },
  );
  assert.equal(fetchFn.mock.calls.length, 0);
  assert.equal(result, false);
});

test("deliverAlertMatch: webhook channel sends nothing and resolves false when the destination fails the defense-in-depth URL re-check", async () => {
  const fetchFn = vi.fn();
  const result = await deliverAlertMatch(
    triggerRow({
      channel: "webhook",
      destination: "http://not-https.example.com",
    }),
    {},
    mockEnv(),
    fetchFn,
  );
  assert.equal(fetchFn.mock.calls.length, 0);
  assert.equal(result, false);
});

test("deliverAlertMatch: discord channel POSTs to the trigger's own webhook URL and resolves true on a confirmed 2xx", async () => {
  const fetchFn = vi.fn(
    async (_url?: unknown) => new Response(null, { status: 204 }),
  );
  const result = await deliverAlertMatch(
    triggerRow({
      channel: "discord",
      destination: "https://discord.com/api/webhooks/1/token",
    }),
    { table: "account_events" },
    mockEnv(),
    fetchFn,
  );
  assert.equal(
    fetchFn.mock.calls[0][0],
    "https://discord.com/api/webhooks/1/token",
  );
  assert.equal(result, true);
});

test("deliverAlertMatch: telegram channel is a silent no-op (resolves false) when TELEGRAM_BOT_TOKEN is unset", async () => {
  const fetchFn = vi.fn();
  const result = await deliverAlertMatch(
    triggerRow({ channel: "telegram", destination: "123456789" }),
    {},
    mockEnv(),
    fetchFn,
  );
  assert.equal(fetchFn.mock.calls.length, 0);
  assert.equal(result, false);
});

test("deliverAlertMatch: telegram channel POSTs to the bot API and resolves true when the token is configured", async () => {
  const fetchFn = vi.fn(
    async (_url?: unknown) => new Response(null, { status: 200 }),
  );
  const result = await deliverAlertMatch(
    triggerRow({ channel: "telegram", destination: "123456789" }),
    {},
    mockEnv({ TELEGRAM_BOT_TOKEN: "bot-token" }),
    fetchFn,
  );
  assert.equal(
    fetchFn.mock.calls[0][0],
    "https://api.telegram.org/botbot-token/sendMessage",
  );
  assert.equal(result, true);
});

test("deliverAlertMatch: email channel is a silent no-op (resolves false) when RESEND_API_KEY or RESEND_FROM_ADDRESS is unset", async () => {
  const fetchFn = vi.fn();
  const first = await deliverAlertMatch(
    triggerRow({ channel: "email" }),
    {},
    mockEnv(),
    fetchFn,
  );
  assert.equal(fetchFn.mock.calls.length, 0);
  assert.equal(first, false);
  const second = await deliverAlertMatch(
    triggerRow({ channel: "email" }),
    {},
    mockEnv({ RESEND_API_KEY: "k" }), // no from-address
    fetchFn,
  );
  assert.equal(fetchFn.mock.calls.length, 0);
  assert.equal(second, false);
});

test("deliverAlertMatch: email channel POSTs to Resend and resolves true when both secrets are configured", async () => {
  const fetchFn = vi.fn(
    async (_url?: unknown) => new Response(null, { status: 200 }),
  );
  const result = await deliverAlertMatch(
    triggerRow({ channel: "email", destination: "a@b.com" }),
    {},
    mockEnv({
      RESEND_API_KEY: "k",
      RESEND_FROM_ADDRESS: "alerts@metagraph.sh",
    }),
    fetchFn,
  );
  assert.equal(fetchFn.mock.calls[0][0], "https://api.resend.com/emails");
  assert.equal(result, true);
});

test("deliverAlertMatch: an unrecognized channel is a silent no-op (resolves false)", async () => {
  const fetchFn = vi.fn();
  const result = await deliverAlertMatch(
    triggerRow({ channel: "carrier-pigeon" }),
    {},
    mockEnv(),
    fetchFn,
  );
  assert.equal(fetchFn.mock.calls.length, 0);
  assert.equal(result, false);
});

test("deliverAlertMatch: a non-ok HTTP response is logged, not thrown, and resolves false", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const fetchFn = vi.fn(async () => new Response(null, { status: 500 }));
  let result;
  await assert.doesNotReject(async () => {
    result = await deliverAlertMatch(
      triggerRow({
        channel: "discord",
        destination: "https://discord.com/api/webhooks/1/t",
      }),
      {},
      mockEnv(),
      fetchFn,
    );
  });
  assert.equal(errorSpy.mock.calls.length, 1);
  assert.match(errorSpy.mock.calls[0][0], /HTTP 500/);
  assert.equal(result, false);
  errorSpy.mockRestore();
});

test("deliverAlertMatch: a failed delivery is attempted exactly once and recorded once -- no retry, no queue", async () => {
  // Delivery is single-attempt by design (src/alert-delivery.ts), which is why
  // the delivery log keeps no retry count and always reports 0.
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const trigger = triggerRow({
    channel: "discord",
    destination: "https://discord.com/api/webhooks/1/t",
  });
  const failing = vi.fn(async () => new Response("busy", { status: 503 }));
  const outcomes: unknown[] = [];
  const result = await deliverAlertMatch(trigger, {}, mockEnv(), failing, {
    onOutcome: (o) => outcomes.push(o),
  });
  assert.equal(result, false);
  assert.equal(failing.mock.calls.length, 1);
  assert.equal(outcomes.length, 1);
  // A request that never got a response is not tried again either.
  const unreachable = vi.fn(async () => {
    throw new Error("connection reset");
  });
  await assert.rejects(
    deliverAlertMatch(trigger, {}, mockEnv(), unreachable),
    /connection reset/,
  );
  assert.equal(unreachable.mock.calls.length, 1);
  errorSpy.mockRestore();
});

// --- deliverAlertMatch: onOutcome (#8375 delivery history) -------------------

test("deliverAlertMatch: onOutcome reports success + status code on a confirmed 2xx", async () => {
  const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
  let outcome;
  await deliverAlertMatch(
    triggerRow({
      channel: "discord",
      destination: "https://discord.com/api/webhooks/1/t",
    }),
    {},
    mockEnv(),
    fetchFn,
    { onOutcome: (o) => (outcome = o) },
  );
  assert.deepEqual(outcome, {
    success: true,
    statusCode: 204,
    responseSnippet: null,
  });
});

test("deliverAlertMatch: onOutcome reports the status code and a truncated response snippet on a non-2xx", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const longBody = "x".repeat(1000);
  const fetchFn = vi.fn(async () => new Response(longBody, { status: 500 }));
  let outcome;
  await deliverAlertMatch(
    triggerRow({
      channel: "discord",
      destination: "https://discord.com/api/webhooks/1/t",
    }),
    {},
    mockEnv(),
    fetchFn,
    { onOutcome: (o) => (outcome = o) },
  );
  assert.equal(outcome!.success, false);
  assert.equal(outcome!.statusCode, 500);
  assert.equal(outcome!.responseSnippet, "x".repeat(500));
  errorSpy.mockRestore();
});

test("deliverAlertMatch: onOutcome reports a null status code for an unrecognized channel", async () => {
  let outcome;
  await deliverAlertMatch(
    triggerRow({ channel: "carrier-pigeon" }),
    {},
    mockEnv(),
    vi.fn(),
    { onOutcome: (o) => (outcome = o) },
  );
  assert.deepEqual(outcome, {
    success: false,
    statusCode: null,
    responseSnippet: null,
  });
});

test("deliverAlertMatch: onOutcome reports a null status code when telegram/email is unconfigured", async () => {
  let outcome;
  await deliverAlertMatch(
    triggerRow({ channel: "telegram", destination: "@chan" }),
    {},
    mockEnv(),
    vi.fn(),
    { onOutcome: (o) => (outcome = o) },
  );
  assert.equal(outcome!.success, false);
  assert.equal(outcome!.statusCode, null);
});

test("deliverAlertMatch: onOutcome reports a null status code when the webhook URL resolves private (never reached a real response)", async () => {
  let outcome;
  await deliverAlertMatch(
    triggerRow({
      channel: "webhook",
      destination: "https://example.com/hook",
    }),
    {},
    mockEnv(),
    vi.fn(),
    {
      resolveHostnames: async () => ["10.0.0.1"],
      onOutcome: (o) => (outcome = o),
    },
  );
  assert.deepEqual(outcome, {
    success: false,
    statusCode: null,
    responseSnippet: null,
  });
});

test("deliverAlertMatch: onOutcome is optional -- omitting it changes nothing about the return value", async () => {
  const fetchFn = vi.fn(async () => new Response(null, { status: 200 }));
  const result = await deliverAlertMatch(
    triggerRow({
      channel: "discord",
      destination: "https://discord.com/api/webhooks/1/t",
    }),
    {},
    mockEnv(),
    fetchFn,
  );
  assert.equal(result, true);
});

test("deliverAlertMatch: a rejected fetch (network error) propagates as a rejection rather than being swallowed here", async () => {
  const fetchFn = vi.fn(async () => {
    throw new Error("network down");
  });
  await assert.rejects(
    () =>
      deliverAlertMatch(
        triggerRow({
          channel: "discord",
          destination: "https://discord.com/api/webhooks/1/t",
        }),
        {},
        mockEnv(),
        fetchFn,
      ),
    /network down/,
  );
});

test("deliverAlertMatch: defaults fetchFn to the global fetch when not injected", async () => {
  const originalFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return new Response(null, { status: 200 });
  };
  try {
    await deliverAlertMatch(
      triggerRow({
        channel: "discord",
        destination: "https://discord.com/api/webhooks/1/t",
      }),
      {},
      mockEnv(),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(called, true);
});

// --- isTriggerCacheStale / refreshTriggers -----------------------------------

test("isTriggerCacheStale: true before any load, false immediately after a successful refresh", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(
        async () =>
          new Response(JSON.stringify({ triggers: [] }), { status: 200 }),
      ),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  assert.equal(hub.isTriggerCacheStale(), true);
  await hub.refreshTriggers();
  assert.equal(hub.isTriggerCacheStale(), false);
});

test("refreshTriggers: a no-op when DATA_API is unbound", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({ ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN }),
  );
  await hub.refreshTriggers();
  assert.deepEqual(hub.triggers, []);
  assert.equal(hub.triggersLoadedAt, 0);
});

test("refreshTriggers: a no-op when ALERT_TRIGGERS_INTERNAL_TOKEN is unset", async () => {
  let called = false;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        called = true;
        return new Response(JSON.stringify({ triggers: [] }), { status: 200 });
      }),
    }),
  );
  await hub.refreshTriggers();
  assert.equal(called, false);
  assert.deepEqual(hub.triggers, []);
});

test("refreshTriggers: fetches the internal active-list route with the correct URL and header", async () => {
  let receivedUrl: string | undefined;
  let receivedToken: string | undefined;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url, init) => {
        receivedUrl = String(url);
        receivedToken = init.headers["x-alert-triggers-internal-token"];
        return new Response(JSON.stringify({ triggers: [triggerRow()] }), {
          status: 200,
        });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  assert.equal(
    receivedUrl,
    "https://data-api.internal/api/v1/internal/alert-triggers-active",
  );
  assert.equal(receivedToken, INTERNAL_TOKEN);
  assert.equal(hub.triggers.length, 1);
  assert.notEqual(hub.triggersLoadedAt, 0);
});

// --- refreshTriggers: metric-snapshot refresh (#6746/#6747) -----------------

test("refreshTriggers: never fetches the metric snapshot when no active trigger has a condition", async () => {
  const calledUrls: string[] = [];
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url) => {
        calledUrls.push(String(url));
        return new Response(
          JSON.stringify({ triggers: [triggerRow(), triggerRow({ id: "2" })] }),
          { status: 200 },
        );
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  assert.equal(calledUrls.length, 1);
  assert.ok(calledUrls[0].includes("alert-triggers-active"));
});

test("refreshTriggers: fetches the dereg-risk snapshot route when an active trigger has a condition, and populates the snapshot", async () => {
  const calledUrls: string[] = [];
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url) => {
        const s = String(url);
        calledUrls.push(s);
        if (s.includes("alert-triggers-active")) {
          return new Response(
            JSON.stringify({
              triggers: [
                triggerRow({
                  condition: {
                    metric: "subnet_alpha_price_rank",
                    operator: "gt",
                    threshold: 100,
                  },
                }),
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            current_block: 1000,
            subnets: [{ netuid: 7, alpha_price_tao: 1 }],
            immune_neurons: [
              { netuid: 7, hotkey: "5Fhot", immunity_expires_at_block: 1500 },
            ],
          }),
          { status: 200 },
        );
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  assert.equal(calledUrls.length, 2);
  assert.ok(
    calledUrls.some((u) => u.includes("alert-triggers-dereg-risk-snapshot")),
  );
  assert.equal(hub.metricSnapshot.subnetAlphaPriceRank.get(7), 1);
  assert.equal(
    hub.metricSnapshot.neuronImmunityCountdownBlocks.get("7:5Fhot"),
    500,
  );
});

test("refreshTriggers: the metric-snapshot fetch carries the internal token header and a bounded AbortSignal", async () => {
  let receivedToken: string | undefined;
  let receivedSignal: AbortSignal | undefined;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url, init) => {
        const s = String(url);
        if (s.includes("alert-triggers-active")) {
          return new Response(
            JSON.stringify({
              triggers: [
                triggerRow({
                  condition: {
                    metric: "subnet_alpha_price_rank",
                    operator: "gt",
                    threshold: 0,
                  },
                }),
              ],
            }),
            { status: 200 },
          );
        }
        receivedToken = init.headers["x-alert-triggers-internal-token"];
        receivedSignal = init.signal;
        return new Response(
          JSON.stringify({ current_block: 1, subnets: [], immune_neurons: [] }),
          { status: 200 },
        );
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  assert.equal(receivedToken, INTERNAL_TOKEN);
  assert.ok(receivedSignal instanceof AbortSignal);
});

test("refreshTriggers: a failed metric-snapshot fetch keeps the stale/empty snapshot, never throws", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url) => {
        const s = String(url);
        if (s.includes("alert-triggers-active")) {
          return new Response(
            JSON.stringify({
              triggers: [
                triggerRow({
                  condition: {
                    metric: "subnet_alpha_price_rank",
                    operator: "gt",
                    threshold: 0,
                  },
                }),
              ],
            }),
            { status: 200 },
          );
        }
        throw new Error("network down");
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await assert.doesNotReject(() => hub.refreshTriggers());
  assert.equal(hub.metricSnapshot.subnetAlphaPriceRank.size, 0);
  assert.equal(hub.metricSnapshot.neuronImmunityCountdownBlocks.size, 0);
});

test("refreshTriggers: a non-ok metric-snapshot response keeps the stale/empty snapshot", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url) => {
        const s = String(url);
        if (s.includes("alert-triggers-active")) {
          return new Response(
            JSON.stringify({
              triggers: [
                triggerRow({
                  condition: {
                    metric: "subnet_alpha_price_rank",
                    operator: "gt",
                    threshold: 0,
                  },
                }),
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("", { status: 500 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  assert.equal(hub.metricSnapshot.subnetAlphaPriceRank.size, 0);
});

test("refreshMetricSnapshot: a no-op when DATA_API/token is unbound, called directly (own defensive guard, independent of refreshTriggers' own check)", async () => {
  const hub = new AlerterHub(STATE, mockEnv());
  await assert.doesNotReject(() => hub.refreshMetricSnapshot());
  assert.equal(hub.metricSnapshot.subnetAlphaPriceRank.size, 0);
});

test("refreshTriggers: the DATA_API fetch carries a bounded AbortSignal so a slow Postgres query can't stall ChainFirehoseHub's own broadcast()-wide wait", async () => {
  let receivedSignal: AbortSignal | undefined;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (_url, init) => {
        receivedSignal = init.signal;
        return new Response(JSON.stringify({ triggers: [] }), { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  assert.ok(receivedSignal instanceof AbortSignal);
  assert.equal(receivedSignal!.aborted, false);
});

test("refreshTriggers: keeps the stale cache when the upstream response is not ok", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(
        async () =>
          new Response(JSON.stringify({ error: "nope" }), { status: 500 }),
      ),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  hub.triggers = [triggerRow({ id: "existing" })];
  await hub.refreshTriggers();
  assert.equal(hub.triggers[0].id, "existing");
  assert.equal(hub.triggersLoadedAt, 0);
});

test("refreshTriggers: keeps the stale cache when the body's triggers field isn't an array", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(
        async () =>
          new Response(JSON.stringify({ triggers: "not-an-array" }), {
            status: 200,
          }),
      ),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  hub.triggers = [triggerRow({ id: "existing" })];
  await hub.refreshTriggers();
  assert.equal(hub.triggers[0].id, "existing");
});

test("refreshTriggers: keeps the stale cache and never throws when the fetch itself rejects", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        throw new Error("network down");
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  hub.triggers = [triggerRow({ id: "existing" })];
  await assert.doesNotReject(() => hub.refreshTriggers());
  assert.equal(hub.triggers[0].id, "existing");
});

test("refreshTriggers: keeps the stale cache and never throws when upstream.json() itself throws", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(
        async () => new Response("not json", { status: 200 }),
      ),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  hub.triggers = [triggerRow({ id: "existing" })];
  await assert.doesNotReject(() => hub.refreshTriggers());
  assert.equal(hub.triggers[0].id, "existing");
});

// --- refreshTriggers: lastDeliveredAt pruning (#5024) -------------------------

test("refreshTriggers: prunes lastDeliveredAt entries for trigger ids no longer present in the fresh triggers list", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(
        async () =>
          new Response(
            JSON.stringify({ triggers: [triggerRow({ id: "1" })] }),
            { status: 200 },
          ),
      ),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  // "1" is still active after the refresh; "2" and "3" are stale (deleted
  // or deactivated triggers whose rate-limit bookkeeping should not live
  // forever).
  hub.lastDeliveredAt.set("1", Date.now());
  hub.lastDeliveredAt.set("2", Date.now());
  hub.lastDeliveredAt.set("3", Date.now());
  await hub.refreshTriggers();
  assert.deepEqual([...hub.lastDeliveredAt.keys()], ["1"]);
});

test("refreshTriggers: never prunes lastDeliveredAt when the refresh fails (stale cache kept, not the trigger of a fetch that didn't happen)", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(
        async () =>
          new Response(JSON.stringify({ error: "nope" }), { status: 500 }),
      ),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  hub.lastDeliveredAt.set("stale-but-untouched", Date.now());
  await hub.refreshTriggers();
  assert.equal(hub.lastDeliveredAt.has("stale-but-untouched"), true);
});

test("refreshTriggers: never prunes lastDeliveredAt when DATA_API/token is unbound (refresh skipped entirely)", async () => {
  const hub = new AlerterHub(STATE, mockEnv());
  hub.lastDeliveredAt.set("untouched", Date.now());
  await hub.refreshTriggers();
  assert.equal(hub.lastDeliveredAt.has("untouched"), true);
});

// --- ensureTriggersLoaded -----------------------------------------------------

test("ensureTriggersLoaded: refreshes when the cache is stale", async () => {
  let calls = 0;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        calls += 1;
        return new Response(JSON.stringify({ triggers: [] }), { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.ensureTriggersLoaded();
  assert.equal(calls, 1);
});

test("ensureTriggersLoaded: skips the refresh entirely once the cache is fresh", async () => {
  let calls = 0;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        calls += 1;
        return new Response(JSON.stringify({ triggers: [] }), { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.ensureTriggersLoaded();
  await hub.ensureTriggersLoaded();
  assert.equal(calls, 1);
});

test("ensureTriggersLoaded: coalesces concurrent stale-cache calls into ONE refresh", async () => {
  let calls = 0;
  let resolveFetch: (() => void) | undefined;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(
        () =>
          new Promise((resolve) => {
            calls += 1;
            resolveFetch = () =>
              resolve(
                new Response(JSON.stringify({ triggers: [] }), {
                  status: 200,
                }),
              );
          }),
      ),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  const first = hub.ensureTriggersLoaded();
  const second = hub.ensureTriggersLoaded();
  resolveFetch!();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});

// --- matchingTriggers / evaluate -----------------------------------------------

test("matchingTriggers: filters the cache via triggerMatchesEvent", () => {
  const hub = new AlerterHub(STATE, mockEnv());
  hub.triggers = [
    triggerRow({ id: "1", netuid: 7 }),
    triggerRow({ id: "2", netuid: 8 }),
  ];
  const matches = hub.matchingTriggers({ table: "account_events", netuid: 7 });
  assert.deepEqual(
    matches.map((t) => t.id),
    ["1"],
  );
});

test("matchingTriggers: a trigger with NO filters matches every event (#11339)", () => {
  // The evaluator's fields used to reach `triggerMatchesEvent` through
  // `trigger as unknown as EvaluatorAlertTrigger`; the schema names them now
  // and the call site turns each ABSENT one into `null`. That distinction is
  // the whole behaviour here: `null` means "no filter", so an unfiltered
  // trigger fires on anything -- while `undefined` reaching a strict
  // comparison would have made it fire on nothing.
  const hub = new AlerterHub(STATE, mockEnv());
  hub.triggers = [
    // Built literally, NOT through `triggerRow`: that helper defaults
    // `netuid: 7`, so it can never produce the absent-filter shape this test
    // is about -- and the `?? null` arm it exercises stayed uncovered while a
    // test that looked like this one passed.
    { id: "bare", channel: "email", destination: "a@b.com" },
    triggerRow({ id: "scoped", netuid: 8 }),
  ];
  const matches = hub.matchingTriggers({
    table: "account_events",
    netuid: 7,
  });
  assert.deepEqual(
    matches.map((t) => t.id),
    ["bare"],
    "the unfiltered trigger fired; the netuid-scoped one did not",
  );
});

test("matchingTriggers: a condition trigger matches against the hub's own cached metricSnapshot", () => {
  const hub = new AlerterHub(STATE, mockEnv());
  hub.triggers = [
    triggerRow({
      id: "1",
      netuid: 7,
      condition: {
        metric: "subnet_alpha_price_rank",
        operator: "lte",
        threshold: 5,
      },
    }),
  ];
  hub.metricSnapshot = {
    subnetAlphaPriceRank: new Map([[7, 3]]),
    neuronImmunityCountdownBlocks: new Map(),
  };
  const matches = hub.matchingTriggers({ table: "account_events", netuid: 7 });
  assert.deepEqual(
    matches.map((t) => t.id),
    ["1"],
  );
});

test("evaluate: an end-to-end condition trigger delivers when refreshTriggers populates a matching metricSnapshot", async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url) => {
        const s = String(url);
        if (s.includes("alert-triggers-active")) {
          return new Response(
            JSON.stringify({
              triggers: [
                triggerRow({
                  id: "1",
                  netuid: 7,
                  condition: {
                    metric: "subnet_alpha_price_rank",
                    operator: "eq",
                    threshold: 1,
                  },
                }),
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            current_block: 1,
            subnets: [{ netuid: 7, alpha_price_tao: 1 }],
            immune_neurons: [],
          }),
          { status: 200 },
        );
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
    { deliver },
  );
  const result = await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.equal(result.matched, 1);
  assert.equal(result.delivered, 1);
  assert.equal(deliver.mock.calls.length, 1);
});

test("evaluate: returns {matched:0} and never calls deliver when nothing matches", async () => {
  const deliver = vi.fn();
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [triggerRow({ netuid: 7 })];
  hub.triggersLoadedAt = Date.now(); // fresh -- skip the refresh path
  const result = await hub.evaluate({ table: "account_events", netuid: 99 });
  assert.deepEqual(result, { matched: 0 });
  assert.equal(deliver.mock.calls.length, 0);
});

test("evaluate: reports every matching trigger and calls deliver once per match", async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [
    triggerRow({ id: "1", netuid: 7 }),
    triggerRow({ id: "2", netuid: 7 }),
    triggerRow({ id: "3", netuid: 8 }),
  ];
  hub.triggersLoadedAt = Date.now();
  const payload = { table: "account_events", netuid: 7 };
  const result = await hub.evaluate(payload);
  assert.equal(result.matched, 2);
  assert.deepEqual(result.trigger_ids!.sort(), ["1", "2"]);
  assert.equal(result.delivered, 2);
  assert.equal(result.rate_limited, 0);
  assert.equal(deliver.mock.calls.length, 2);
  assert.equal(deliver.mock.calls[0][1], payload);
});

test("evaluate: a burst of matches for the SAME trigger within the rate-limit window delivers once and skips the rest", async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [triggerRow({ netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const payload = { table: "account_events", netuid: 7 };

  const first = await hub.evaluate(payload);
  assert.equal(first.delivered, 1);
  assert.equal(first.rate_limited, 0);

  const second = await hub.evaluate(payload);
  assert.equal(second.matched, 1); // still reported as a real match...
  assert.equal(second.delivered, 0); // ...but not delivered again this soon
  assert.equal(second.rate_limited, 1);

  assert.equal(deliver.mock.calls.length, 1);
});

test("evaluate: a DIFFERENT trigger's match is never rate-limited by another trigger's recent delivery", async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [
    triggerRow({ id: "1", netuid: 7 }),
    triggerRow({ id: "2", netuid: 7 }),
  ];
  hub.triggersLoadedAt = Date.now();
  const payload = { table: "account_events", netuid: 7 };

  await hub.evaluate(payload); // delivers both "1" and "2" once
  hub.lastDeliveredAt.delete("2"); // simulate "2" being outside its own window already
  const second = await hub.evaluate(payload);
  assert.equal(second.delivered, 1); // only "2" delivers again
  assert.equal(second.rate_limited, 1); // "1" is still within its window
});

test("evaluate: once the rate-limit window elapses, the same trigger can deliver again", async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [triggerRow({ id: "1", netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const payload = { table: "account_events", netuid: 7 };

  await hub.evaluate(payload);
  // Simulate the window having elapsed rather than waiting on a real clock.
  hub.lastDeliveredAt.set("1", Date.now() - 10 * 60 * 1000);
  const result = await hub.evaluate(payload);
  assert.equal(result.delivered, 1);
  assert.equal(result.rate_limited, 0);
  assert.equal(deliver.mock.calls.length, 2);
});

test("evaluate: a rejecting deliver call never fails the overall evaluation, and rolls back the rate-limit exactly like an explicit false return (#5023)", async () => {
  const deliver = vi.fn().mockRejectedValue(new Error("delivery exploded"));
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [triggerRow({ id: "1", netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const result = await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.equal(result.matched, 1);
  assert.equal(result.delivered, 1); // still counted as "attempted"
  // The optimistic set is rolled back on a rejection exactly like an
  // explicit `false` return -- no prior entry existed, so it's deleted
  // outright, leaving the trigger free to retry on the very next match.
  assert.equal(hub.lastDeliveredAt.has("1"), false);
});

// --- evaluate: rate-limit rollback on failed delivery (#5023) -----------------

test("evaluate: an explicit `false` return from deliver rolls back the optimistic rate-limit set (no prior entry -> deleted outright)", async () => {
  const deliver = vi.fn().mockResolvedValue(false);
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [triggerRow({ id: "1", netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const result = await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.equal(result.delivered, 1); // still attempted
  assert.equal(hub.lastDeliveredAt.has("1"), false);
});

test("evaluate: a failed delivery lets the VERY NEXT matching event retry immediately instead of waiting out the rate-limit window", async () => {
  const deliver = vi.fn().mockResolvedValue(false);
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [triggerRow({ id: "1", netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const payload = { table: "account_events", netuid: 7 };

  const first = await hub.evaluate(payload);
  assert.equal(first.delivered, 1);
  assert.equal(first.rate_limited, 0);

  // No sleep, no clock mocking -- if the rollback hadn't happened, this
  // second call (fired immediately after the first) would be rate-limited.
  const second = await hub.evaluate(payload);
  assert.equal(second.delivered, 1);
  assert.equal(second.rate_limited, 0);
  assert.equal(deliver.mock.calls.length, 2);
});

test("evaluate: a failed delivery rolls back to the PRIOR timestamp (not a full delete) when an earlier successful delivery already set one", async () => {
  const deliver = vi.fn();
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [triggerRow({ id: "1", netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const oldTimestamp = Date.now() - 10 * 60 * 1000; // well outside the window
  hub.lastDeliveredAt.set("1", oldTimestamp);

  deliver.mockResolvedValueOnce(false);
  const result = await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.equal(result.delivered, 1); // attempted, but failed
  // Rolled back to the exact prior value, not deleted -- the Map still
  // reflects "last known good delivery was a while ago", which is also
  // "not currently rate-limited", so behavior is equivalent either way,
  // but this asserts the documented rollback mechanics precisely.
  assert.equal(hub.lastDeliveredAt.get("1"), oldTimestamp);
});

test("evaluate: a SUCCESSFUL delivery keeps the optimistic set in place (no rollback)", async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = [triggerRow({ id: "1", netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const before = Date.now();
  await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.ok(hub.lastDeliveredAt.get("1")! >= before);
});

test("evaluate: caps the delivery fan-out at ALERT_DELIVERY_CONCURRENCY (8) in-flight deliveries -- a broad-condition trigger set matching MANY distinct triggers on one event must not open one outbound fetch per match", async () => {
  const TRIGGER_COUNT = 20;
  let inFlight = 0;
  let maxInFlight = 0;
  const resolvers: Array<() => void> = [];
  const deliver = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        resolvers.push(() => {
          inFlight -= 1;
          resolve(true);
        });
      }),
  );
  const hub = new AlerterHub(STATE, mockEnv(), { deliver });
  hub.triggers = Array.from({ length: TRIGGER_COUNT }, (_, i) =>
    triggerRow({ id: String(i), netuid: 7 }),
  );
  hub.triggersLoadedAt = Date.now();

  const evaluatePromise = hub.evaluate({ table: "account_events", netuid: 7 });
  // Let every microtask-queued deliver() call actually start.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(inFlight, 8);
  assert.equal(maxInFlight, 8);

  // Drain in waves of 8, confirming the cap holds throughout, not just at
  // the start.
  while (resolvers.length > 0) {
    const wave = resolvers.splice(0, resolvers.length);
    wave.forEach((r) => r());
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(inFlight <= 8);
  }

  const result = await evaluatePromise;
  assert.equal(result.delivered, TRIGGER_COUNT);
  assert.equal(deliver.mock.calls.length, TRIGGER_COUNT);
  assert.equal(maxInFlight, 8);
});

test("evaluate: triggers a refresh first when the cache is stale", async () => {
  let refreshed = false;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        refreshed = true;
        return new Response(
          JSON.stringify({ triggers: [triggerRow({ netuid: 7 })] }),
          { status: 200 },
        );
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  const result = await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.equal(refreshed, true);
  assert.equal(result.matched, 1);
});

// --- writeBackMatchCounts (#5022) ----------------------------------------------

test("writeBackMatchCounts: no-op when DATA_API is unbound", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({ ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN }),
  );
  await assert.doesNotReject(() => hub.writeBackMatchCounts(["1"]));
});

test("writeBackMatchCounts: no-op when ALERT_TRIGGERS_INTERNAL_TOKEN is unset", async () => {
  let called = false;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        called = true;
        return new Response(null, { status: 200 });
      }),
    }),
  );
  await hub.writeBackMatchCounts(["1"]);
  assert.equal(called, false);
});

test("writeBackMatchCounts: no-op when triggerIds is empty", async () => {
  let called = false;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        called = true;
        return new Response(null, { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.writeBackMatchCounts([]);
  assert.equal(called, false);
});

test("writeBackMatchCounts: POSTs the matched trigger ids with the correct URL/header/body/timeout", async () => {
  let received: Row | undefined;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url, init) => {
        received = { url: String(url), init };
        return new Response(null, { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.writeBackMatchCounts(["1", "2"]);
  assert.equal(
    received!.url,
    "https://data-api.internal/api/v1/internal/alert-triggers/matched",
  );
  assert.equal(received!.init.method, "POST");
  assert.equal(
    received!.init.headers["x-alert-triggers-internal-token"],
    INTERNAL_TOKEN,
  );
  assert.deepEqual(JSON.parse(received!.init.body), {
    trigger_ids: ["1", "2"],
  });
  assert.ok(received!.init.signal instanceof AbortSignal);
});

test("writeBackMatchCounts: logs but never throws on a non-ok response", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => new Response(null, { status: 500 })),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await assert.doesNotReject(() => hub.writeBackMatchCounts(["1"]));
  assert.equal(errorSpy.mock.calls.length, 1);
  assert.match(errorSpy.mock.calls[0][0], /HTTP 500/);
  errorSpy.mockRestore();
});

test("writeBackMatchCounts: never throws when the fetch itself rejects (network error / AbortSignal timeout)", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        throw new Error("timeout");
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await assert.doesNotReject(() => hub.writeBackMatchCounts(["1"]));
});

// --- writeBackDeliveryLog (#8375) ----------------------------------------------

function deliveryRecord(overrides: Row = {}) {
  return {
    triggerId: "1",
    deliveredAt: 1700000000000,
    success: true,
    statusCode: 200,
    responseSnippet: null,
    ...overrides,
  };
}

test("writeBackDeliveryLog: no-op when DATA_API is unbound", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({ ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN }),
  );
  await assert.doesNotReject(() =>
    hub.writeBackDeliveryLog([deliveryRecord()]),
  );
});

test("writeBackDeliveryLog: no-op when ALERT_TRIGGERS_INTERNAL_TOKEN is unset", async () => {
  let called = false;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        called = true;
        return new Response(null, { status: 200 });
      }),
    }),
  );
  await hub.writeBackDeliveryLog([deliveryRecord()]);
  assert.equal(called, false);
});

test("writeBackDeliveryLog: no-op when records is empty", async () => {
  let called = false;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        called = true;
        return new Response(null, { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.writeBackDeliveryLog([]);
  assert.equal(called, false);
});

test("writeBackDeliveryLog: POSTs the records with the correct URL/header/body/timeout", async () => {
  let received: Row | undefined;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url, init) => {
        received = { url: String(url), init };
        return new Response(null, { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.writeBackDeliveryLog([
    deliveryRecord(),
    deliveryRecord({
      triggerId: "2",
      success: false,
      statusCode: 500,
      responseSnippet: "err",
    }),
  ]);
  assert.equal(
    received!.url,
    "https://data-api.internal/api/v1/internal/alert-triggers/deliveries",
  );
  assert.equal(received!.init.method, "POST");
  assert.equal(
    received!.init.headers["x-alert-triggers-internal-token"],
    INTERNAL_TOKEN,
  );
  assert.deepEqual(JSON.parse(received!.init.body), {
    records: [
      {
        trigger_id: "1",
        delivered_at: 1700000000000,
        success: true,
        status_code: 200,
        response_snippet: null,
      },
      {
        trigger_id: "2",
        delivered_at: 1700000000000,
        success: false,
        status_code: 500,
        response_snippet: "err",
      },
    ],
  });
  assert.ok(received!.init.signal instanceof AbortSignal);
});

test("writeBackDeliveryLog: logs but never throws on a non-ok response", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => new Response(null, { status: 500 })),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await assert.doesNotReject(() =>
    hub.writeBackDeliveryLog([deliveryRecord()]),
  );
  assert.equal(errorSpy.mock.calls.length, 1);
  assert.match(errorSpy.mock.calls[0][0], /HTTP 500/);
  errorSpy.mockRestore();
});

test("writeBackDeliveryLog: never throws when the fetch itself rejects (network error / AbortSignal timeout)", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        throw new Error("timeout");
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await assert.doesNotReject(() =>
    hub.writeBackDeliveryLog([deliveryRecord()]),
  );
});

// --- evaluate: delivery-log integration (#8375) --------------------------------

test("evaluate: writes back a delivery record for every DELIVERED trigger (not a rate-limited match)", async () => {
  // A real deliverAlertMatch invokes the injected onOutcome just before
  // resolving -- this stub mirrors that contract rather than just resolving
  // a bare boolean, since evaluate()'s own delivery-log write-back is driven
  // entirely by that callback, not by the boolean return value.
  const deliver = vi.fn(
    async (
      _trigger: unknown,
      _payload: unknown,
      _env: unknown,
      _fetchFn: unknown,
      opts?: { onOutcome?: AnyFn },
    ) => {
      opts?.onOutcome?.({
        success: true,
        statusCode: 200,
        responseSnippet: null,
      });
      return true;
    },
  );
  let received: Row | undefined;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url, init) => {
        if (String(url).includes("/deliveries")) {
          received = { url: String(url), init };
        }
        return new Response(null, { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
    { deliver },
  );
  hub.triggers = [triggerRow({ id: "1" })];
  hub.triggersLoadedAt = Date.now();
  await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.ok(received, "the delivery-log write-back was called");
  const body = JSON.parse(received!.init.body);
  assert.equal(body.records.length, 1);
  assert.equal(body.records[0].trigger_id, "1");
});

test("evaluate: never writes back a delivery record for a match that was rate-limited", async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  let deliveryLogCalled = false;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url) => {
        if (String(url).includes("/deliveries")) deliveryLogCalled = true;
        return new Response(null, { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
    { deliver },
  );
  hub.triggers = [triggerRow({ id: "1" })];
  hub.triggersLoadedAt = Date.now();
  hub.lastDeliveredAt.set("1", Date.now());
  await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.equal(deliver.mock.calls.length, 0);
  assert.equal(deliveryLogCalled, false);
});

test("evaluate: a rejected deliver() still writes back a delivery record (attempted, no HTTP response)", async () => {
  const deliver = vi.fn().mockRejectedValue(new Error("delivery exploded"));
  let received: Row | undefined;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url, init) => {
        if (String(url).includes("/deliveries")) {
          received = { url: String(url), init };
        }
        return new Response(null, { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
    { deliver },
  );
  hub.triggers = [triggerRow({ id: "1" })];
  hub.triggersLoadedAt = Date.now();
  await hub.evaluate({ table: "account_events", netuid: 7 });
  const body = JSON.parse(received!.init.body);
  assert.deepEqual(body.records[0], {
    trigger_id: "1",
    delivered_at: body.records[0].delivered_at,
    success: false,
    status_code: null,
    response_snippet: null,
  });
});

// --- evaluate: write-back integration (#5022) ----------------------------------

test("evaluate: writes back the FULL matched trigger id list, including a match that was rate-limited (not just the ones that clear it)", async () => {
  let receivedBody: Row | undefined;
  const deliver = vi.fn().mockResolvedValue(true);
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (_url, init) => {
        receivedBody = JSON.parse(init.body);
        return new Response(null, { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
    { deliver },
  );
  hub.triggers = [
    triggerRow({ id: "1", netuid: 7 }),
    triggerRow({ id: "2", netuid: 7 }),
  ];
  hub.triggersLoadedAt = Date.now();
  hub.lastDeliveredAt.set("1", Date.now()); // "1" starts inside its rate-limit window
  const result = await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.equal(result.rate_limited, 1);
  assert.equal(result.delivered, 1);
  assert.deepEqual(receivedBody!.trigger_ids.sort(), ["1", "2"]);
});

test("evaluate: the delivery fan-out and the match-count write-back run CONCURRENTLY, not sequentially", async () => {
  let resolveDelivery: (() => void) | undefined;
  const deliver = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        resolveDelivery = () => resolve(true);
      }),
  );
  let writebackObserved = false;
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        writebackObserved = true;
        return new Response(null, { status: 200 });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
    { deliver },
  );
  hub.triggers = [triggerRow({ id: "1", netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const evaluatePromise = hub.evaluate({ table: "account_events", netuid: 7 });
  // Let every microtask-queued step run -- if the write-back were
  // sequenced AFTER the delivery fan-out (the bug this test guards
  // against), it could never have started yet, since delivery is
  // deliberately held open below.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(writebackObserved, true);
  resolveDelivery!();
  await evaluatePromise;
});

test("evaluate: a write-back failure never affects the evaluate() response shape", async () => {
  const deliver = vi.fn().mockResolvedValue(true);
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async () => {
        throw new Error("data-api unreachable");
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
    { deliver },
  );
  hub.triggers = [triggerRow({ id: "1", netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const result = await hub.evaluate({ table: "account_events", netuid: 7 });
  assert.deepEqual(result, {
    matched: 1,
    trigger_ids: ["1"],
    delivered: 1,
    rate_limited: 0,
  });
});

// --- fetch (the /evaluate route) -----------------------------------------------

test("fetch: POST /evaluate with a valid JSON body returns the evaluate() result", async () => {
  const hub = new AlerterHub(STATE, mockEnv());
  hub.triggers = [triggerRow({ netuid: 7 })];
  hub.triggersLoadedAt = Date.now();
  const res = await hub.fetch(
    new Request("https://alerter-hub.internal/evaluate", {
      method: "POST",
      body: JSON.stringify({ table: "account_events", netuid: 7 }),
    }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    matched: 1,
    trigger_ids: [triggerRow().id],
    delivered: 1,
    rate_limited: 0,
  });
});

test("fetch: POST /evaluate with malformed JSON returns 400", async () => {
  const hub = new AlerterHub(STATE, mockEnv());
  const res = await hub.fetch(
    new Request("https://alerter-hub.internal/evaluate", {
      method: "POST",
      body: "not json",
    }),
  );
  assert.equal(res.status, 400);
});

test("fetch: an unrecognized path 404s", async () => {
  const hub = new AlerterHub(STATE, mockEnv());
  const res = await hub.fetch(new Request("https://alerter-hub.internal/nope"));
  assert.equal(res.status, 404);
});

test("fetch: GET /evaluate (wrong method) 404s", async () => {
  const hub = new AlerterHub(STATE, mockEnv());
  const res = await hub.fetch(
    new Request("https://alerter-hub.internal/evaluate"),
  );
  assert.equal(res.status, 404);
});

// --- webpush channel (#8385) --------------------------------------------------
//
// Covers the delivery path end to end EXCEPT the network: the VAPID signing and
// aes128gcm encryption themselves are unit-tested in tests/web-push.test.ts
// (including a real RFC 8291 round-trip decrypt), so these tests assert the
// channel's own wiring — provisioning guards, subscription lookup, and the
// 404/410 prune contract.

const VAPID_ENV = {
  VAPID_PUBLIC_KEY:
    "BJ2rXk8jTBLm2vSBM4dTHLmVUvB6nrM1sZ0X8kQ4rTqUW9YvL2nOaPqRsTuVwXyZaBcDeFgHiJkLmNoPqRsTuVw",
  VAPID_PRIVATE_KEY: "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789abcdefg",
  VAPID_SUBJECT: "mailto:ops@metagraph.sh",
};

const PUSH_ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc123";

/** A real P-256 subscription, so encryption actually runs rather than being stubbed. */
async function realSubscription() {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const raw = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const b64 = (b: Uint8Array) =>
    btoa(String.fromCharCode(...b))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  return {
    endpoint: PUSH_ENDPOINT,
    p256dh: b64(raw),
    auth: b64(crypto.getRandomValues(new Uint8Array(16))),
  };
}

/** A VAPID keypair the signer will actually accept. */
async function realVapid() {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  )) as CryptoKeyPair;
  const raw = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const jwk = (await crypto.subtle.exportKey(
    "jwk",
    pair.privateKey,
  )) as JsonWebKey;
  const b64 = (b: Uint8Array) =>
    btoa(String.fromCharCode(...b))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  return {
    VAPID_PUBLIC_KEY: b64(raw),
    VAPID_PRIVATE_KEY: jwk.d as string,
    VAPID_SUBJECT: "mailto:ops@metagraph.sh",
  };
}

test("deliverAlertMatch: webpush records a failure when VAPID isn't provisioned", async () => {
  for (const missing of [
    "VAPID_PUBLIC_KEY",
    "VAPID_PRIVATE_KEY",
    "VAPID_SUBJECT",
  ]) {
    const env = mockEnv({ ...VAPID_ENV, [missing]: undefined });
    const outcomes: Row[] = [];
    const ok = await deliverAlertMatch(
      triggerRow({ channel: "webpush", destination: PUSH_ENDPOINT }) as never,
      { netuid: 7 },
      env,
      vi.fn() as never,
      { onOutcome: (o: Row) => outcomes.push(o) },
    );
    assert.equal(ok, false, missing);
    assert.equal(outcomes[0]!.success, false);
    assert.match(String(outcomes[0]!.responseSnippet), /not provisioned/);
  }
});

test("deliverAlertMatch: webpush records 'device expired' when the subscription is gone", async () => {
  // DATA_API resolves the endpoint to nothing -- the device was pruned.
  const env = mockEnv({
    ...VAPID_ENV,
    ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    DATA_API: fakeDataApi(
      async () => new Response(JSON.stringify({ subscription: null })),
    ),
  });
  const outcomes: Row[] = [];
  const ok = await deliverAlertMatch(
    triggerRow({ channel: "webpush", destination: PUSH_ENDPOINT }) as never,
    { netuid: 7 },
    env,
    vi.fn() as never,
    { onOutcome: (o: Row) => outcomes.push(o) },
  );
  assert.equal(ok, false);
  assert.equal(outcomes[0]!.responseSnippet, "device expired");
});

test("deliverAlertMatch: webpush is a recorded failure when DATA_API isn't bound", async () => {
  const env = mockEnv({ ...VAPID_ENV, DATA_API: undefined });
  const outcomes: Row[] = [];
  const ok = await deliverAlertMatch(
    triggerRow({ channel: "webpush", destination: PUSH_ENDPOINT }) as never,
    { netuid: 7 },
    env,
    vi.fn() as never,
    { onOutcome: (o: Row) => outcomes.push(o) },
  );
  assert.equal(ok, false);
  assert.equal(outcomes[0]!.responseSnippet, "device expired");
});

// #11194: the lookup is parsed, so a 200 carrying something else is the same
// answer as no subscription -- which it already was, via a three-field
// truthiness check. What changed is that a body which is not JSON at all, or a
// subscription with a non-string key, now lands there too instead of reaching
// the encryption with `undefined` key material.
test("deliverAlertMatch: webpush treats an unreadable subscription lookup as no device", async () => {
  for (const body of [
    "<html>captive portal</html>",
    JSON.stringify({ subscription: { endpoint: PUSH_ENDPOINT, p256dh: 42 } }),
    JSON.stringify({
      subscription: { endpoint: PUSH_ENDPOINT, p256dh: "", auth: "" },
    }),
    JSON.stringify({ subscription: {} }),
  ]) {
    const env = mockEnv({
      ...VAPID_ENV,
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
      DATA_API: fakeDataApi(async () => new Response(body, { status: 200 })),
    });
    const outcomes: Row[] = [];
    const ok = await deliverAlertMatch(
      triggerRow({ channel: "webpush", destination: PUSH_ENDPOINT }) as never,
      { netuid: 7 },
      env,
      vi.fn() as never,
      { onOutcome: (o: Row) => outcomes.push(o) },
    );
    assert.equal(ok, false, `expected a decline for ${body.slice(0, 40)}`);
    assert.equal(outcomes[0]!.responseSnippet, "device expired");
  }
});

test("deliverAlertMatch: webpush survives a DATA_API lookup that throws or 500s", async () => {
  for (const dataApi of [
    fakeDataApi(async () => {
      throw new Error("binding down");
    }),
    fakeDataApi(async () => new Response("nope", { status: 500 })),
  ]) {
    const env = mockEnv({
      ...VAPID_ENV,
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
      DATA_API: dataApi,
    });
    const outcomes: Row[] = [];
    // Must never throw into ChainFirehoseHub's ingest path.
    const ok = await deliverAlertMatch(
      triggerRow({ channel: "webpush", destination: PUSH_ENDPOINT }) as never,
      { netuid: 7 },
      env,
      vi.fn() as never,
      { onOutcome: (o: Row) => outcomes.push(o) },
    );
    assert.equal(ok, false);
    // The device may be there: what was not looked up was not sent.
    assert.deepEqual(outcomes, [
      {
        success: false,
        statusCode: null,
        responseSnippet: "the device could not be looked up",
        unread: true,
      },
    ]);
  }
});

test("deliverAlertMatch: webpush POSTs an encrypted, VAPID-signed request and resolves true", async () => {
  const sub = await realSubscription();
  const vapid = await realVapid();
  let received: { url: unknown; init?: RequestInit } | undefined;
  const env = mockEnv({
    ...vapid,
    ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    DATA_API: fakeDataApi(
      async () => new Response(JSON.stringify({ subscription: sub })),
    ),
  });
  const fetchFn = vi.fn(async (url: unknown, init?: RequestInit) => {
    received = { url, init };
    return new Response(null, { status: 201 });
  });
  const outcomes: Row[] = [];
  const ok = await deliverAlertMatch(
    triggerRow({
      channel: "webpush",
      destination: PUSH_ENDPOINT,
      name: "My alert",
    }) as never,
    { netuid: 64, event_kind: "StakeAdded" },
    env,
    fetchFn as never,
    { onOutcome: (o: Row) => outcomes.push(o) },
  );
  assert.equal(ok, true);
  assert.equal(outcomes[0]!.success, true);
  assert.equal(received!.url, PUSH_ENDPOINT);
  const headers = received!.init!.headers as Record<string, string>;
  assert.match(
    headers.authorization,
    /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/,
  );
  assert.equal(headers["content-encoding"], "aes128gcm");
  // Body is ciphertext, never the plaintext payload.
  const body = received!.init!.body as Uint8Array;
  assert.ok(body.byteLength > 0);
  assert.ok(!new TextDecoder().decode(body).includes("StakeAdded"));
});

test("deliverAlertMatch: webpush prunes the device on 404/410 and says so in history", async () => {
  for (const status of [404, 410]) {
    const sub = await realSubscription();
    const vapid = await realVapid();
    const dataApiCalls: Array<{ method: string; body: unknown }> = [];
    const env = mockEnv({
      ...vapid,
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
      DATA_API: fakeDataApi(async (_url: unknown, init?: RequestInit) => {
        dataApiCalls.push({
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return new Response(JSON.stringify({ subscription: sub }));
      }),
    });
    const outcomes: Row[] = [];
    const ok = await deliverAlertMatch(
      triggerRow({ channel: "webpush", destination: PUSH_ENDPOINT }) as never,
      { netuid: 7 },
      env,
      vi.fn(async () => new Response("gone", { status })) as never,
      { onOutcome: (o: Row) => outcomes.push(o) },
    );
    assert.equal(ok, false, String(status));
    assert.equal(outcomes[0]!.statusCode, status);
    assert.equal(outcomes[0]!.responseSnippet, "device expired");
    // The row is actually pruned rather than retried forever.
    const del = dataApiCalls.find((c) => c.method === "DELETE");
    assert.ok(del, `expected a prune on ${status}`);
    assert.deepEqual(del!.body, { endpoint: PUSH_ENDPOINT });
  }
});

test("deliverAlertMatch: webpush leaves a transient 5xx to the normal retry path, unpruned", async () => {
  const sub = await realSubscription();
  const vapid = await realVapid();
  const methods: string[] = [];
  const env = mockEnv({
    ...vapid,
    ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    DATA_API: fakeDataApi(async (_url: unknown, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      return new Response(JSON.stringify({ subscription: sub }));
    }),
  });
  const outcomes: Row[] = [];
  const ok = await deliverAlertMatch(
    triggerRow({ channel: "webpush", destination: PUSH_ENDPOINT }) as never,
    { netuid: 7 },
    env,
    vi.fn(async () => new Response("busy", { status: 503 })) as never,
    { onOutcome: (o: Row) => outcomes.push(o) },
  );
  assert.equal(ok, false);
  assert.equal(outcomes[0]!.statusCode, 503);
  assert.notEqual(outcomes[0]!.responseSnippet, "device expired");
  assert.ok(!methods.includes("DELETE"), "a 503 must not prune the device");
});

test("deliverAlertMatch: webpush refuses a stored subscription with an unusable endpoint", async () => {
  // Defense in depth: intake validates the endpoint, but a row that predates
  // that (or slipped past it) must not produce a signed request aimed
  // somewhere unintended — buildPushRequest returns null and the delivery is
  // recorded as a failure rather than throwing.
  const sub = await realSubscription();
  const vapid = await realVapid();
  const env = mockEnv({
    ...vapid,
    ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    DATA_API: fakeDataApi(
      async () =>
        new Response(
          JSON.stringify({
            subscription: { ...sub, endpoint: "http://insecure.example/push" },
          }),
        ),
    ),
  });
  const fetchFn = vi.fn();
  const outcomes: Row[] = [];
  const ok = await deliverAlertMatch(
    triggerRow({ channel: "webpush", destination: PUSH_ENDPOINT }) as never,
    { netuid: 7 },
    env,
    fetchFn as never,
    { onOutcome: (o: Row) => outcomes.push(o) },
  );
  assert.equal(ok, false);
  assert.equal(outcomes[0]!.success, false);
  // Nothing was ever sent.
  assert.equal(fetchFn.mock.calls.length, 0);
});

// --- #8997: delivery-failure telemetry ---------------------------------------
//
// This class had no telemetry at all, along with the other three Durable
// Objects. A delivery hub that silently stops delivering is the classic DO
// failure, and it was invisible.
//
// FAILURES ONLY, deliberately. evaluate() runs once per chain event, so a
// per-evaluation (or even per-delivery) event would scale with chain activity
// on a project already ~33x over its PostHog free tier (#9004). A failed
// delivery is bounded by how often an endpoint is actually broken.

function captureTelemetry() {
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

const TELEMETRY_ENV = { POSTHOG_PROJECT_TOKEN: "phc_test_token" };

test("#8997: a FAILED delivery emits one usage_event", async () => {
  const cap = captureTelemetry();
  try {
    const deliver = vi.fn().mockResolvedValue(false);
    const hub = new AlerterHub(STATE, mockEnv(TELEMETRY_ENV), { deliver });
    hub.triggers = [triggerRow({ netuid: 7 })];
    hub.triggersLoadedAt = Date.now();
    await hub.evaluate({ table: "account_events", netuid: 7 });

    const usage = cap.posted.filter(
      (p) => (p.body as Row).event === "usage_event",
    );
    assert.equal(usage.length, 1);
    const props = (usage[0].body as Row).properties as Row;
    assert.equal(props.route, "alerter-hub:deliver");
    assert.equal(props.ok, false);
  } finally {
    cap.restore();
  }
});

test("#8997: a REJECTED delivery counts as a failure too", async () => {
  const cap = captureTelemetry();
  try {
    const deliver = vi
      .fn()
      .mockRejectedValue(new Error("endpoint unreachable"));
    const hub = new AlerterHub(STATE, mockEnv(TELEMETRY_ENV), { deliver });
    hub.triggers = [triggerRow({ netuid: 7 })];
    hub.triggersLoadedAt = Date.now();
    await hub.evaluate({ table: "account_events", netuid: 7 });

    const usage = cap.posted.filter(
      (p) => (p.body as Row).event === "usage_event",
    );
    assert.equal(usage.length, 1);
    assert.equal(
      ((usage[0].body as Row).properties as Row).route,
      "alerter-hub:deliver",
    );
  } finally {
    cap.restore();
  }
});

// The half that keeps this affordable: a SUCCESSFUL delivery is silent.
test("#8997: a successful delivery emits nothing", async () => {
  const cap = captureTelemetry();
  try {
    const deliver = vi.fn().mockResolvedValue(true);
    const hub = new AlerterHub(STATE, mockEnv(TELEMETRY_ENV), { deliver });
    hub.triggers = [
      triggerRow({ id: "1", netuid: 7 }),
      triggerRow({ id: "2", netuid: 7 }),
    ];
    hub.triggersLoadedAt = Date.now();
    await hub.evaluate({ table: "account_events", netuid: 7 });

    assert.deepEqual(
      cap.posted.filter((p) => (p.body as Row).event === "usage_event"),
      [],
    );
  } finally {
    cap.restore();
  }
});

test("#8997: telemetry never fails the evaluation", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("posthog unreachable");
  }) as unknown as typeof fetch;
  try {
    const deliver = vi.fn().mockResolvedValue(false);
    const hub = new AlerterHub(STATE, mockEnv(TELEMETRY_ENV), { deliver });
    hub.triggers = [triggerRow({ netuid: 7 })];
    hub.triggersLoadedAt = Date.now();
    const result = await hub.evaluate({ table: "account_events", netuid: 7 });
    // ChainFirehoseHub's broadcast() awaits this — it must still resolve.
    assert.equal(result.matched, 1);
  } finally {
    globalThis.fetch = original;
  }
});

// --- #9440: trigger-refresh failure telemetry --------------------------------
//
// #8997 gave this class delivery telemetry, which covers "an endpoint is
// broken". It does not cover the quieter and worse failure: a hub whose
// trigger cache stops refreshing keeps evaluating every chain event against
// whatever it last loaded, forever. Deliveries still fire, so the
// failures-only delivery event stays silent, and triggers created, edited or
// deactivated after the failure simply never take effect.
//
// Bounded by ALERTER_HUB_TRIGGER_CACHE_TTL_MS (5 min), which gates the refresh
// attempt itself -- so unlike a per-evaluation event this cannot scale with
// chain activity.

test("#9440: a THROWN trigger refresh emits one usage_event", async () => {
  const cap = captureTelemetry();
  try {
    const hub = new AlerterHub(
      STATE,
      mockEnv({
        ...TELEMETRY_ENV,
        DATA_API: fakeDataApi(async () => {
          throw new Error("data-api unreachable");
        }),
        ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
      }),
    );
    await hub.refreshTriggers();

    const usage = cap.posted.filter(
      (p) => (p.body as Row).event === "usage_event",
    );
    assert.equal(usage.length, 1);
    const props = (usage[0].body as Row).properties as Row;
    assert.equal(props.route, "alerter-hub:trigger-refresh");
    assert.equal(props.ok, false);
  } finally {
    cap.restore();
  }
});

test("#9440: a NON-2XX trigger refresh is reported identically", async () => {
  // The same silent-stale-cache failure through a different door: a 500 left
  // the cache untouched and said nothing. From the hub's side the two are the
  // same event -- the refresh did not happen.
  const cap = captureTelemetry();
  try {
    const hub = new AlerterHub(
      STATE,
      mockEnv({
        ...TELEMETRY_ENV,
        DATA_API: fakeDataApi(
          async () => new Response("nope", { status: 500 }),
        ),
        ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
      }),
    );
    await hub.refreshTriggers();

    const usage = cap.posted.filter(
      (p) => (p.body as Row).event === "usage_event",
    );
    assert.equal(usage.length, 1);
    assert.equal(
      ((usage[0].body as Row).properties as Row).route,
      "alerter-hub:trigger-refresh",
    );
    // The stale cache is still served -- the degradation is correct and stays.
    assert.equal(hub.triggersLoadedAt, 0);
  } finally {
    cap.restore();
  }
});

test("#9440: a SUCCESSFUL trigger refresh emits nothing", async () => {
  const cap = captureTelemetry();
  try {
    const hub = new AlerterHub(
      STATE,
      mockEnv({
        ...TELEMETRY_ENV,
        DATA_API: fakeDataApi(
          async () =>
            new Response(JSON.stringify({ triggers: [] }), { status: 200 }),
        ),
        ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
      }),
    );
    await hub.refreshTriggers();

    assert.deepEqual(
      cap.posted.filter((p) => (p.body as Row).event === "usage_event"),
      [],
    );
  } finally {
    cap.restore();
  }
});

// --- #9440: evaluate() faults reach PostHog ----------------------------------
//
// This class imported no exception capture at all, and ChainFirehoseHub's
// ping swallowed the rejection -- so a hub failing BEFORE it reached any
// delivery produced nothing on either side of the boundary: no
// delivery-failure event (none was attempted), no exception. Alerting stopped
// silently.

test("#9440: a thrown evaluate() is captured and still propagates", async () => {
  const cap = captureTelemetry();
  try {
    const hub = new AlerterHub(STATE, mockEnv(TELEMETRY_ENV));
    // Force the fault inside evaluate() itself.
    hub.evaluate = async () => {
      throw new Error("evaluate exploded");
    };
    await assert.rejects(
      hub.fetch(
        new Request("https://alerter-hub.internal/evaluate", {
          method: "POST",
          body: JSON.stringify({ table: "account_events", netuid: 7 }),
        }),
      ),
      /evaluate exploded/,
    );

    const exceptions = cap.posted.filter(
      (p) => (p.body as Row).event === "$exception",
    );
    assert.equal(exceptions.length, 1);
    const props = (exceptions[0].body as Row).properties as Row;
    assert.equal(props.route, "alerter-hub:evaluate");
    assert.equal(props.error_code, "internal_error");
  } finally {
    cap.restore();
  }
});

test("#9440: a successful evaluate() captures nothing", async () => {
  const cap = captureTelemetry();
  try {
    const hub = new AlerterHub(STATE, mockEnv(TELEMETRY_ENV));
    hub.triggers = [];
    hub.triggersLoadedAt = Date.now();
    const res = await hub.fetch(
      new Request("https://alerter-hub.internal/evaluate", {
        method: "POST",
        body: JSON.stringify({ table: "account_events", netuid: 7 }),
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(
      cap.posted.filter((p) => (p.body as Row).event === "$exception"),
      [],
    );
  } finally {
    cap.restore();
  }
});

// --- #11194: the dereg-risk snapshot is parsed, and its failures are reported --

// A conditioned trigger, so refreshTriggers() actually reaches the snapshot
// fetch (it is gated on at least one active trigger carrying a condition).
function conditionedTriggersResponse() {
  return new Response(
    JSON.stringify({
      triggers: [
        triggerRow({
          condition: {
            metric: "neuron_immunity_countdown_blocks",
            operator: "lt",
            threshold: 100,
          },
        }),
      ],
    }),
    { status: 200 },
  );
}

// THE TWO EMPTIES. A `current_block` of the wrong type ALREADY produced an
// empty snapshot before this change -- buildDeregRiskSnapshot's
// `Number.isFinite` guard saw to that -- so this is not a crash being fixed.
// What it fixes is that the empty was indistinguishable from "the producer had
// nothing to report", on the path that decides whether a user's alert fires.
//
// So this asserts the REPORT, not the map: the map was already empty, and a
// test that only checked it would pass against the cast it replaced.
test("#11194: a snapshot this hub cannot read is reported, not just quietly empty", async () => {
  const cap = captureTelemetry();
  try {
    const hub = new AlerterHub(
      STATE,
      mockEnv({
        ...TELEMETRY_ENV,
        DATA_API: fakeDataApi(async (url) => {
          if (String(url).includes("alert-triggers-active")) {
            return conditionedTriggersResponse();
          }
          return new Response(
            JSON.stringify({
              current_block: "1000",
              subnets: [],
              immune_neurons: [
                { netuid: 7, hotkey: "5Fhot", immunity_expires_at_block: 1500 },
              ],
            }),
            { status: 200 },
          );
        }),
        ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
      }),
    );
    await hub.refreshTriggers();
    assert.equal(hub.metricSnapshot.neuronImmunityCountdownBlocks.size, 0);
    const usage = cap.posted.filter(
      (p) =>
        ((p.body as Row).properties as Row)?.route ===
        "alerter-hub:metric-snapshot-refresh",
    );
    assert.equal(usage.length, 1);
    assert.equal(((usage[0].body as Row).properties as Row).ok, false);
  } finally {
    cap.restore();
  }
});

// #9440's lesson, which this refresh never got: a refresh that silently does
// not happen looks exactly like one with nothing to do. This is the refresh
// currently failing EVERY time -- the route's chain-table reads went with the
// box's Postgres (#9193), so it answers 503 -- and it said nothing at all.
test("#11194: a non-ok snapshot refresh is reported, not swallowed", async () => {
  const cap = captureTelemetry();
  try {
    const hub = new AlerterHub(
      STATE,
      mockEnv({
        ...TELEMETRY_ENV,
        DATA_API: fakeDataApi(async (url) => {
          if (String(url).includes("alert-triggers-active")) {
            return conditionedTriggersResponse();
          }
          return new Response(
            JSON.stringify({
              error: "no handler on the data tier for this route",
            }),
            { status: 503 },
          );
        }),
        ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
      }),
    );
    await hub.refreshTriggers();
    const usage = cap.posted.filter(
      (p) =>
        ((p.body as Row).properties as Row)?.route ===
        "alerter-hub:metric-snapshot-refresh",
    );
    assert.equal(usage.length, 1);
  } finally {
    cap.restore();
  }
});

// #11194: per-ROW trigger parsing. `Array.isArray(body.triggers)` checked the
// envelope and nothing checked the rows, so a trigger with no `id` reached the
// rate-limit map keyed on `undefined` -- one bucket shared by every id-less
// trigger, rate-limiting them against each other.
test("#11194: a trigger row without an id is dropped; the rest of the page loads", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(
        async () =>
          new Response(
            JSON.stringify({
              triggers: [
                { channel: "webhook", destination: "https://x.example" },
                "not a trigger at all",
                triggerRow({ id: "keeper", netuid: 7 }),
              ],
            }),
            { status: 200 },
          ),
      ),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  assert.deepEqual(
    hub.triggers.map((t) => t.id),
    ["keeper"],
  );
});

// A snapshot that carries rows but NO current_block is a partial answer the
// builder already handles (`Number.isFinite` refuses it), not a malformed one:
// the schema passes it through as null and the caller hands `undefined` on.
test("#11194: a snapshot with a null current_block loads the rows it does have", async () => {
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url) => {
        if (String(url).includes("alert-triggers-active")) {
          return conditionedTriggersResponse();
        }
        return new Response(
          JSON.stringify({
            current_block: null,
            subnets: [{ netuid: 7, alpha_price_tao: 1 }],
            immune_neurons: [],
          }),
          { status: 200 },
        );
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  assert.equal(hub.metricSnapshot.subnetAlphaPriceRank.get(7), 1);
  assert.equal(hub.metricSnapshot.neuronImmunityCountdownBlocks.size, 0);
});

// The other half: a HEALTHY refresh stays silent. This runs behind a gate that
// only opens when a condition trigger exists, but it still must not emit per
// refresh cycle on a working deployment.
test("#11194: a healthy snapshot refresh emits nothing", async () => {
  const cap = captureTelemetry();
  try {
    const hub = new AlerterHub(
      STATE,
      mockEnv({
        ...TELEMETRY_ENV,
        DATA_API: fakeDataApi(async (url) => {
          if (String(url).includes("alert-triggers-active")) {
            return conditionedTriggersResponse();
          }
          return new Response(
            JSON.stringify({
              current_block: 1000,
              subnets: [],
              immune_neurons: [
                { netuid: 7, hotkey: "5Fhot", immunity_expires_at_block: 1500 },
              ],
            }),
            { status: 200 },
          );
        }),
        ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
      }),
    );
    await hub.refreshTriggers();
    assert.equal(
      hub.metricSnapshot.neuronImmunityCountdownBlocks.get("7:5Fhot"),
      500,
    );
    assert.deepEqual(
      cap.posted.filter(
        (p) =>
          ((p.body as Row).properties as Row)?.route ===
          "alerter-hub:metric-snapshot-refresh",
      ),
      [],
    );
  } finally {
    cap.restore();
  }
});

test("refreshTriggers: the schema establishes the evaluator's fields (#11339)", async () => {
  // The evaluator's fields used to arrive at `triggerMatchesEvent` through
  // `trigger as unknown as EvaluatorAlertTrigger`, because
  // AlertTriggerRowSchema stopped at `id`/`channel`. It names them now, so a
  // trigger stored WITHOUT an optional filter parses with that field absent --
  // and the evaluator call site turns each absent one into `null`, which is
  // "no filter" rather than "filter on nothing".
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(
        async () =>
          new Response(
            JSON.stringify({
              triggers: [
                // Every optional filter absent: the sparse shape a hand-created
                // trigger actually has.
                { id: "1", channel: "webhook", destination: "https://x.test" },
                // And one carrying them, to prove the parse keeps what IS there.
                {
                  id: "2",
                  channel: "webhook",
                  destination: "https://y.test",
                  netuid: 64,
                  tableFilter: ["chain_events"],
                  eventKind: "transfer",
                },
              ],
            }),
            { status: 200 },
          ),
      ),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  const [sparse, full] = hub.triggers;
  assert.equal(sparse?.id, "1", "the sparse trigger survived the parse");
  assert.equal(sparse?.netuid, undefined, "absent stays absent, not 0");
  assert.equal(full?.netuid, 64, "and a present filter is kept, typed");
  assert.deepEqual(full?.tableFilter, ["chain_events"]);
  assert.equal(full?.eventKind, "transfer");
});

// --- the subnet-change watch -------------------------------------------------

const CHANGE = {
  id: "7-owner_changed-9-1",
  netuid: 7,
  registered_at_block: 1,
  kind: "owner_changed",
  block: 9,
  at: "2026-12-21T12:00:00.000Z",
  evidence: "exact",
  first_observed_block: null,
  from_block: null,
  from_at: null,
  account: null,
  counterparty: null,
  amount_tao: null,
  change_pct: null,
  changes: [],
  source_url: "https://metagraph.sh/blocks/9",
};
const owed = (id: string) => ({
  trigger_id: id,
  since: "2026-12-21T00:00:00.000Z",
  until: "2026-12-22T00:00:00.000Z",
  change_count: 1,
  changes: [CHANGE],
  missed: null,
});

/** A hub holding two watches and one ordinary trigger, its deliveries a spy:
 * no request leaves. */
function changeHub(
  deliver: AnyFn,
  answer: AnyFn = () => Response.json({ due: [owed("1"), owed("9")] }),
  options: { concurrency?: number } = {},
) {
  const calls: { path: string; method: string; body: Row | null }[] = [];
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url: string, init?: RequestInit) => {
        const { pathname } = new URL(url);
        calls.push({
          path: pathname.replace("/api/v1/internal/alert-triggers/", ""),
          method: init?.method ?? "GET",
          body: init?.body ? JSON.parse(init.body as string) : null,
        });
        return answer(pathname, init);
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
    { ...options, deliver: deliver as typeof deliverAlertMatch },
  );
  const condition = { metric: "subnet_change" as const, netuids: [7] };
  hub.triggers = [
    triggerRow({ id: "1", netuid: null, condition }),
    triggerRow({ id: "2", netuid: null, condition }),
    triggerRow({ id: "3" }),
  ] as typeof hub.triggers;
  hub.triggersLoadedAt = Date.now();
  return { hub, calls };
}
const block = { table: "blocks", block_number: 9 };
const confirmed = async (
  _trigger: unknown,
  _payload: unknown,
  _env: unknown,
  _fetch: unknown,
  opts: { onOutcome: AnyFn },
) => {
  opts.onOutcome({ success: true, statusCode: 200, responseSnippet: null });
  return true;
};

test("subnet changes: read on one block, sent and recorded on the next", async () => {
  const deliver = vi.fn(confirmed);
  const { hub, calls } = changeHub(deliver);
  const ping = () =>
    hub.fetch(
      new Request("https://alerter-hub.internal/evaluate", {
        method: "POST",
        body: JSON.stringify(block),
      }),
    );
  assert.equal((await ping()).status, 200);
  assert.deepEqual(calls, [{ path: "changes", method: "GET", body: null }]);
  assert.equal(deliver.mock.calls.length, 0);
  await ping();
  // Trigger 9 was paused after the list was cached, so it is not sent.
  assert.equal(deliver.mock.calls.length, 1);
  const [trigger, payload] = deliver.mock.calls[0]! as unknown as [Row, Row];
  assert.equal(trigger.id, "1");
  assert.equal(payload.event_kind, "subnet_change");
  assert.deepEqual(calls[1], {
    path: "changes",
    method: "POST",
    body: { trigger_id: "1", delivered: true },
  });
  assert.deepEqual(
    calls
      .slice(2)
      .map((call) => call.path)
      .sort(),
    ["deliveries", "matched"],
  );
  // Nothing is read again before the interval is over.
  await ping();
  assert.equal(calls.length, 4);
  hub.changesReadAt -= SUBNET_CHANGE_SWEEP_INTERVAL_MS;
  await ping();
  assert.equal(calls.length, 5);
});

test("subnet changes: a failed delivery is recorded as failed, and an unrecorded one is logged", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const offline = async () => {
      throw new Error("unreachable");
    };
    const failed = changeHub(offline);
    await failed.hub.sweepSubnetChanges(block);
    await failed.hub.sweepSubnetChanges(block);
    assert.deepEqual(failed.calls[1]!.body, {
      trigger_id: "1",
      delivered: false,
    });
    assert.equal(
      failed.calls.some((call) => call.path === "matched"),
      false,
    );

    const lost = changeHub(confirmed, (path: string, init?: RequestInit) => {
      if (init?.method === "POST" && path.endsWith("/changes"))
        throw new Error("gone");
      return Response.json({ due: [owed("1")] });
    });
    await lost.hub.sweepSubnetChanges(block);
    await lost.hub.sweepSubnetChanges(block);
    assert.match(String(logged.mock.calls.at(-1)![0]), /not recorded/);
  } finally {
    logged.mockRestore();
  }
});

test("subnet changes: what this process refused to send is no attempt, and goes first on the next block", async () => {
  const sent: string[] = [];
  let full = true;
  const deliver = vi.fn(
    async (...args: Parameters<typeof confirmed>): Promise<boolean> => {
      const { id } = args[0] as Row;
      if (full && id === "2") throw new AlertNotSentError("no place");
      sent.push(id);
      return confirmed(...args);
    },
  );
  const { hub, calls } = changeHub(
    deliver,
    () => Response.json({ due: ["1", "2", "4", "5"].map(owed) }),
    { concurrency: 2 },
  );
  hub.triggers = ["1", "2", "4", "5"].map((id) =>
    triggerRow({ id, condition: { metric: "subnet_change", netuids: [7] } }),
  ) as typeof hub.triggers;
  const recorded = () =>
    calls.flatMap(({ path, body }) =>
      path === "changes" && body ? [body] : [],
    );
  await hub.sweepSubnetChanges(block);
  await hub.sweepSubnetChanges(block);
  assert.deepEqual(sent, ["1"]);
  assert.deepEqual(recorded(), [{ trigger_id: "1", delivered: true }]);
  full = false;
  await hub.sweepSubnetChanges(block);
  assert.deepEqual(sent, ["1", "2", "4", "5"]);
  assert.equal(recorded().length, 4);
});

test("subnet changes: an outcome that was not recorded is told again before anything is read or sent", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    let refusals = 2;
    const deliver = vi.fn(confirmed);
    const { hub, calls } = changeHub(
      deliver,
      (path: string, init?: RequestInit) => {
        if (init?.method === "POST" && path.endsWith("/changes")) {
          if (refusals-- > 1) throw new AlertNotSentError("no place");
          if (refusals === 0) return new Response(null, { status: 503 });
        }
        return Response.json({ due: [owed("1")] });
      },
    );
    await hub.sweepSubnetChanges(block);
    await hub.sweepSubnetChanges(block);
    // The data tier still holds it owed: a read now would send it again.
    hub.changesReadAt = 0;
    await hub.sweepSubnetChanges(block);
    assert.deepEqual(hub.unrecorded, ["1"]);
    await hub.sweepSubnetChanges(block);
    assert.deepEqual(hub.unrecorded, []);
    assert.equal(deliver.mock.calls.length, 1);
    const changes = calls.filter(({ path }) => path === "changes");
    assert.deepEqual(
      changes.map(({ method }) => method),
      ["GET", "POST", "POST", "POST"],
    );
    await hub.sweepSubnetChanges(block);
    assert.equal(calls.at(-1)!.method, "GET");
  } finally {
    logged.mockRestore();
  }
});

test("subnet changes: a failed delivery that was not recorded is told once, and one never accepted holds nothing back", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [deliver, status] of [
      // Each telling of a failure is an attempt, even one that seems lost.
      [async () => Promise.reject(new Error("unreachable")), 503],
      [confirmed, 400],
    ] as const) {
      const { hub, calls } = changeHub(deliver, (_path, init) =>
        init?.method === "POST"
          ? new Response(null, { status })
          : Response.json({ due: [owed("1")] }),
      );
      for (let ping = 0; ping < 4; ping += 1)
        await hub.sweepSubnetChanges(block);
      assert.deepEqual(hub.unrecorded, []);
      assert.equal(
        calls.filter(
          ({ path, method }) => path === "changes" && method === "POST",
        ).length,
        1,
      );
    }
  } finally {
    logged.mockRestore();
  }
});

test("subnet changes: nothing more is sent while a delivery is not recorded", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const deliver = vi.fn(confirmed);
    const { hub } = changeHub(
      deliver,
      (_path, init) =>
        init?.method === "POST"
          ? new Response(null, { status: 503 })
          : Response.json({ due: [owed("1"), owed("2")] }),
      { concurrency: 1 },
    );
    for (let ping = 0; ping < 4; ping += 1) await hub.sweepSubnetChanges(block);
    assert.equal(deliver.mock.calls.length, 1);
    assert.equal(hub.owedChanges.length, 1);
  } finally {
    logged.mockRestore();
  }
});

test("subnet changes: a device that cannot be looked up is tried again, and in the end is an attempt", async () => {
  const deliver = vi.fn(
    async (...args: Parameters<typeof confirmed>): Promise<boolean> => {
      args[4].onOutcome({
        success: false,
        statusCode: null,
        responseSnippet: null,
        unread: true,
      });
      return false;
    },
  );
  const { hub, calls } = changeHub(deliver, () =>
    Response.json({ due: [owed("1")] }),
  );
  const recorded = () =>
    calls.flatMap(({ path, body }) =>
      path === "changes" && body ? [body] : [],
    );
  for (let ping = 0; ping < SUBNET_CHANGE_LOOKUPS_MAX; ping += 1)
    await hub.sweepSubnetChanges(block);
  assert.deepEqual(recorded(), []);
  await hub.sweepSubnetChanges(block);
  assert.equal(deliver.mock.calls.length, SUBNET_CHANGE_LOOKUPS_MAX);
  assert.deepEqual(recorded(), [{ trigger_id: "1", delivered: false }]);
  assert.deepEqual(hub.owedChanges, []);
});

test("subnet changes: a ping that is already late sends nothing", async () => {
  const deliver = vi.fn(confirmed);
  const { hub } = changeHub(deliver);
  await hub.sweepSubnetChanges(block);
  await hub.sweepSubnetChanges(
    block,
    Date.now() - SUBNET_CHANGE_DELIVERY_BUDGET_MS,
  );
  assert.equal(deliver.mock.calls.length, 0);
  await hub.sweepSubnetChanges(block);
  assert.equal(deliver.mock.calls.length, 1);
});

test("subnet changes: slow receivers leave the rest for the next block, and no read comes between", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
      vi.setSystemTime(Date.now() + SUBNET_CHANGE_SWEEP_INTERVAL_MS);
      return confirmed(...args);
    });
    const { hub, calls } = changeHub(
      deliver,
      () => Response.json({ due: [owed("1"), owed("2")] }),
      { concurrency: 1 },
    );
    const sent = () => deliver.mock.calls.map(([one]) => (one as Row).id);
    await hub.sweepSubnetChanges(block);
    await hub.sweepSubnetChanges(block);
    assert.deepEqual(sent(), ["1"]);
    await hub.sweepSubnetChanges(block);
    assert.deepEqual(sent(), ["1", "2"]);
    assert.equal(calls.filter(({ method }) => method === "GET").length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test("subnet changes: a block that comes while they are sent reads nothing", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
    await held;
    return confirmed(...args);
  });
  const { hub, calls } = changeHub(deliver);
  await hub.sweepSubnetChanges(block);
  const sending = hub.sweepSubnetChanges(block);
  hub.changesReadAt = 0;
  await hub.sweepSubnetChanges(block);
  assert.equal(calls.length, 1);
  release();
  await sending;
  assert.equal(deliver.mock.calls.length, 1);
});

test("deliverAlertMatch: a lookup this process had no place for is passed on, not taken for a bad name", async () => {
  const refuse = async (): Promise<never> => {
    throw new AlertNotSentError("no place");
  };
  await assert.rejects(
    deliverAlertMatch(
      triggerRow({
        channel: "webhook",
        destination: "https://example.com/hook",
      }) as never,
      {},
      mockEnv(),
      vi.fn() as never,
      { resolveHostnames: refuse },
    ),
    AlertNotSentError,
  );
  await assert.rejects(
    deliverAlertMatch(
      triggerRow({ channel: "webpush", destination: PUSH_ENDPOINT }) as never,
      {},
      mockEnv({
        ...VAPID_ENV,
        ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
        DATA_API: fakeDataApi(refuse),
      }),
      vi.fn() as never,
    ),
    AlertNotSentError,
  );
});

test("subnet changes: a refused read owes nothing and waits for the next interval", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { hub, calls } = changeHub(
      confirmed,
      () => new Response(null, { status: 503 }),
    );
    await hub.sweepSubnetChanges(block);
    await hub.sweepSubnetChanges(block);
    assert.equal(calls.length, 1);
    assert.deepEqual(hub.owedChanges, []);
    assert.match(String(logged.mock.calls[0]![0]), /watch read failed/);
  } finally {
    logged.mockRestore();
  }
});

test("subnet changes: nothing is read without a block, a watch or the data tier", async () => {
  const { hub, calls } = changeHub(confirmed);
  await hub.sweepSubnetChanges(null);
  await hub.sweepSubnetChanges({ table: "account_events" });
  hub.triggers = hub.triggers.slice(2);
  await hub.sweepSubnetChanges(block);
  assert.deepEqual(calls, []);
  for (const env of [
    mockEnv(),
    mockEnv({ DATA_API: fakeDataApi(async () => assert.fail("read")) }),
  ])
    await new AlerterHub(STATE, env).sweepSubnetChanges(block);
});

// --- account-event alerts ----------------------------------------------------

const eventsOwed = (id: string, unanswered = false) => ({
  trigger: triggerRow({ id, destination: `${id}@b.com` }),
  unanswered,
  from_block: 8,
  to_block: 9,
  event_count: 1,
  count_exact: true,
  events: [
    {
      block_number: 9,
      event_index: 1,
      extrinsic_index: 2,
      observed_at: "2026-12-23T12:00:00.000Z",
      pallet: "SubtensorModule",
      event_kind: "StakeAdded",
      hotkey: null,
      coldkey: "COLD",
      netuid: 7,
      amount_tao: 1,
      alpha_amount: null,
    },
  ],
  last_today: false,
});

const owedTo = (
  id: string,
  destination: string,
  attempts = 0,
  claimedAt = Date.now(),
) => ({
  trigger: triggerRow({
    id,
    destination,
  }) as unknown as AlerterHub["triggers"][number],
  payload: {},
  attempts,
  claimedAt,
});

/** A hub with one account-event alert, whose claims answer in turn and then
 * owe nothing. */
function eventHub(deliver: AnyFn, ...claims: unknown[][]) {
  const calls: { path: string; body: Row | null }[] = [];
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname.split("/").at(-1)!;
        calls.push({
          path,
          body: init?.body ? JSON.parse(init.body as string) : null,
        });
        return Response.json({
          due: (path === "events" && claims.shift()) || [],
        });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
    { deliver: deliver as typeof deliverAlertMatch, concurrency: 3 },
  );
  hub.triggers = [triggerRow()] as typeof hub.triggers;
  hub.triggersLoadedAt = Date.now();
  const claimed = () => calls.filter(({ path }) => path === "events").length;
  return { hub, calls, claimed };
}
/** A receiver answering each try with the next status, or not at all. */
const answering = (...statuses: (number | null)[]) =>
  vi.fn(
    async (
      _trigger: unknown,
      _payload: unknown,
      _env: unknown,
      _fetch: unknown,
      opts: { onOutcome: AnyFn },
    ) => {
      const statusCode = statuses.shift() ?? null;
      if (statusCode === null) throw new Error("no answer");
      const success = statusCode < 300;
      opts.onOutcome({ success, statusCode, responseSnippet: null });
      return success;
    },
  );

const sweepRequest = () =>
  new Request("https://alerter-hub.internal/account-events", {
    method: "POST",
  });

test("account events: claimed and sent once, and claimed again a minute later", async () => {
  const deliver = answering(200);
  // The second alert is one this hub's own list does not hold yet.
  const { hub, calls, claimed } = eventHub(deliver, [
    eventsOwed("1"),
    eventsOwed("2"),
  ]);
  assert.equal((await hub.fetch(sweepRequest())).status, 204);
  assert.equal(claimed(), 1);
  assert.deepEqual(
    deliver.mock.calls.map(([trigger]) => (trigger as Row).id),
    ["1", "2"],
  );
  const payload = deliver.mock.calls[0]![1] as Row;
  assert.equal(payload.table, "account_events");
  assert.equal(payload.event_kind, "StakeAdded");
  assert.deepEqual(
    calls.find(({ path }) => path === "matched")!.body!.trigger_ids,
    ["1", "2"],
  );
  const log = calls.find(({ path }) => path === "deliveries")!.body!
    .records as Row[];
  assert.deepEqual(
    log.map((record) => [record.trigger_id, record.success]),
    [
      ["1", true],
      ["2", false],
    ],
  );
  await hub.sweepAccountEvents();
  assert.equal(claimed(), 1);
  assert.equal(deliver.mock.calls.length, 2);
  hub.eventsReadAt -= ACCOUNT_EVENT_SWEEP_INTERVAL_MS;
  await hub.sweepAccountEvents();
  assert.equal(claimed(), 2);
  assert.equal(
    (
      await hub.fetch(
        new Request("https://alerter-hub.internal/account-events"),
      )
    ).status,
    404,
  );
});

test("account events: only what cannot have arrived is sent again", async () => {
  const tries = async (
    ...answers: (number | "unsent" | "unresolved" | "nameless" | null)[]
  ) => {
    const deliver = vi.fn(
      async (
        _trigger: unknown,
        _payload: unknown,
        _env: unknown,
        _fetch: unknown,
        opts: { onOutcome: AnyFn },
      ) => {
        const answer = answers.shift() ?? null;
        if (answer === null) throw new Error("no answer");
        if (answer === "unsent") throw new AlertNotSentError("capacity");
        if (answer === "nameless") throw new AlertUnresolvedError();
        const success = answer === 200;
        opts.onOutcome({
          success,
          statusCode: answer === "unresolved" ? null : answer,
          responseSnippet: null,
          ...(answer === "unresolved" ? { unresolved: true } : {}),
        });
        return success;
      },
    );
    const { hub, calls } = eventHub(deliver, [eventsOwed("1")]);
    for (let sweep = 0; sweep < 5; sweep += 1) await hub.sweepAccountEvents();
    // One match, however often it was tried.
    assert.equal(calls.filter(({ path }) => path === "matched").length, 1);
    assert.deepEqual(hub.accountEvents.owed, []);
    return deliver.mock.calls.length;
  };
  assert.equal(await tries(429, 200), 2);
  assert.equal(await tries("unsent", 200), 2);
  assert.equal(await tries("unresolved", 200), 2);
  assert.equal(await tries("nameless", 200), 2);
  // What this process did not let begin is no attempt.
  assert.equal(await tries("unsent", "unsent", "unsent", "unsent", 200), 5);
  assert.equal(await tries(429, 429, 429, 200), ACCOUNT_EVENT_ATTEMPTS);
  // It may have arrived: a gateway answers 502 or 504 for a receiver that took
  // it, and no answer says nothing.
  for (const answer of [null, 500, 502, 503, 504])
    assert.equal(await tries(answer, 200), 1, String(answer));
  // It never will.
  assert.equal(await tries(404, 200), 1);
});

test("deliverAlertMatch: a name that cannot be resolved now was never sent; an unsafe one never will be", async () => {
  const outcome = async (resolveHostnames: () => Promise<string[]>) => {
    let reported: unknown;
    await deliverAlertMatch(
      {
        ...triggerRow({
          channel: "webhook",
          destination: "https://example.com/hook",
        }),
      } as Parameters<typeof deliverAlertMatch>[0],
      {},
      mockEnv(),
      async () => assert.fail("sent"),
      { resolveHostnames, onOutcome: (result) => (reported = result) },
    );
    return reported;
  };
  const failed = { success: false, statusCode: null, responseSnippet: null };
  assert.deepEqual(
    await outcome(async () => {
      throw new Error("SERVFAIL");
    }),
    { ...failed, unresolved: true },
  );
  assert.deepEqual(await outcome(async () => ["10.0.0.1"]), failed);
});

test("account events: never more at once than the evaluator may send", async () => {
  let sending = 0;
  let most = 0;
  const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
    sending += 1;
    most = Math.max(most, sending);
    await Promise.resolve();
    sending -= 1;
    return confirmed(...args);
  });
  const { hub } = eventHub(
    deliver,
    Array.from({ length: 9 }, (_, i) => eventsOwed(String(i))),
  );
  await hub.sweepAccountEvents();
  assert.equal(deliver.mock.calls.length, 9);
  assert.equal(most, 2);
});

test("account events: slow receivers leave the rest for the next sweep, which claims all the same", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
      vi.setSystemTime(Date.now() + ACCOUNT_EVENT_DELIVERY_BUDGET_MS);
      return confirmed(...args);
    });
    const ids = ["1", "2", "3"];
    const { hub, claimed } = eventHub(
      deliver,
      ids.map((id) => eventsOwed(id)),
    );
    await hub.sweepAccountEvents();
    assert.equal(hub.accountEvents.owed.length, 1);
    vi.setSystemTime(Date.now() + ACCOUNT_EVENT_SWEEP_INTERVAL_MS);
    await hub.sweepAccountEvents();
    assert.equal(claimed(), 2);
    assert.deepEqual(
      deliver.mock.calls.map(([trigger]) => (trigger as Row).id),
      ids,
    );
  } finally {
    vi.useRealTimers();
  }
});

test("account events: nothing more is claimed while too many alerts wait", async () => {
  const { hub, claimed } = eventHub(confirmed);
  hub.accountEvents.owed = Array.from({ length: ACCOUNT_EVENT_OWED_MAX }, () =>
    owedTo("1", "a"),
  );
  await hub.sweepAccountEvents();
  assert.equal(claimed(), 0);
  assert.equal(hub.accountEvents.owed.length, 0);
  await hub.sweepAccountEvents();
  assert.equal(claimed(), 1);
});

test("account events: a receiver that does not answer is tried less and less, and after those that do", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    let dead = true;
    const sent: string[] = [];
    const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
      const { id } = args[0] as Row;
      sent.push(id as string);
      if (dead && id === "dead") throw new Error("no answer");
      return confirmed(...args);
    });
    const { hub, calls } = eventHub(deliver);
    const owe = () => {
      hub.accountEvents.owed = ["dead", "alive"].map((id) => owedTo(id, id));
    };
    const sweepAfter = async (wait: number) => {
      vi.setSystemTime(Date.now() + wait);
      hub.triggersLoadedAt = Date.now();
      sent.length = 0;
      calls.length = 0;
      warned.mockClear();
      owe();
      await hub.sweepAccountEvents();
      assert.deepEqual(hub.accountEvents.owed, []);
      return [...sent];
    };
    assert.deepEqual(await sweepAfter(0), ["dead", "alive"]);
    const waits = [...ACCOUNT_EVENT_SILENT_WAITS_MS];
    for (const wait of [...waits, waits.at(-1)!]) {
      assert.deepEqual(await sweepAfter(wait - 1), ["alive"]);
      const log = calls.find(({ path }) => path === "deliveries")!.body!
        .records as Row[];
      // No record: it would push the failure out of the few that are kept.
      assert.deepEqual(
        log.map((record) => record.trigger_id),
        ["alive"],
      );
      assert.deepEqual(JSON.parse(String(warned.mock.calls[0]![0])), {
        event: "account-event-alerts-skipped",
        alerts: 1,
      });
      // It matched all the same.
      const matched = calls.find(({ path }) => path === "matched")!.body!;
      assert.deepEqual((matched.trigger_ids as string[]).toSorted(), [
        "alive",
        "dead",
      ]);
      assert.deepEqual(await sweepAfter(1), ["alive", "dead"]);
    }
    // Any answer ends it.
    dead = false;
    assert.deepEqual(await sweepAfter(waits.at(-1)!), ["alive", "dead"]);
    assert.equal(hub.accountEvents.silent.size, 0);
    assert.deepEqual(await sweepAfter(1), ["dead", "alive"]);
  } finally {
    warned.mockRestore();
    vi.useRealTimers();
  }
});

test("account events: a silent receiver's alerts wait for its one try, and go or are given up with it", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const run = async (answers: boolean) => {
      warned.mockClear();
      const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
        if (!answers && (args[0] as Row).destination === "a")
          throw new Error("no answer");
        return confirmed(...args);
      });
      const { hub, calls } = eventHub(deliver);
      // One place, as in production.
      hub.concurrency = 2;
      hub.accountEvents.silent.set("email a", { times: 1, until: 0 });
      hub.accountEvents.owed = [
        // Tried before, and older than the newest the receiver keeps.
        owedTo("0", "a", 1),
        ...["1", "2", "3"].map((id) => owedTo(id, "a")),
        // The first alert, since its owner gave it another receiver.
        owedTo("1", "b"),
        owedTo("9", "b", 0, Date.now() - ACCOUNT_EVENT_OWED_MAX_AGE_MS - 1000),
      ];
      await hub.sweepAccountEvents();
      assert.deepEqual(hub.accountEvents.owed, []);
      const matched = calls.find(({ path }) => path === "matched")!.body!;
      assert.deepEqual((matched.trigger_ids as string[]).toSorted(), [
        "1",
        "1",
        "2",
        "3",
        "9",
      ]);
      return {
        sent: deliver.mock.calls.map(([trigger]) => {
          const { id, destination } = trigger as Row;
          return `${String(id)}${String(destination)}`;
        }),
        skipped: JSON.parse(String(warned.mock.calls[0]![0])).alerts,
        silent: hub.accountEvents.silent.get("email a")?.times,
      };
    };
    assert.equal(ACCOUNT_EVENT_SILENT_OWED_MAX, 3);
    assert.deepEqual(await run(true), {
      sent: ["1b", "1a", "2a", "3a"],
      skipped: 2,
      silent: undefined,
    });
    assert.deepEqual(await run(false), {
      sent: ["1b", "1a"],
      skipped: 4,
      silent: 2,
    });
  } finally {
    warned.mockRestore();
  }
});

test("account events: a receiver the data tier knows as silent goes last from the start", async () => {
  const sent: string[] = [];
  const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
    sent.push((args[0] as Row).id as string);
    throw new Error("no answer");
  });
  const { hub } = eventHub(
    deliver,
    [eventsOwed("1", true), eventsOwed("2")],
    [eventsOwed("1", true)],
  );
  await hub.sweepAccountEvents();
  assert.deepEqual(sent, ["2", "1"]);
  const held = { ...hub.accountEvents.silent.get("email 1@b.com")! };
  assert.equal(held.times, 2);
  // What this process knows itself is newer.
  hub.eventsReadAt = 0;
  await hub.sweepAccountEvents();
  assert.deepEqual(hub.accountEvents.silent.get("email 1@b.com"), held);
  assert.deepEqual(sent, ["2", "1"]);
  // A receiver no alert has is forgotten when the alerts are read again.
  hub.env.DATA_API = fakeDataApi(async () =>
    Response.json({ triggers: [triggerRow({ destination: "2@b.com" })] }),
  );
  hub.triggersLoadedAt = 0;
  await hub.ensureTriggersLoaded();
  assert.deepEqual([...hub.accountEvents.silent.keys()], ["email 2@b.com"]);
});

test("account events: what this process does not let begin ends the sweep, and the next evaluator sends it", async () => {
  const queue = createAccountEventQueue();
  queue.owed.push(owedTo("1", "a"), owedTo("2", "b"));
  const evaluator = (deliver: AnyFn) =>
    new AlerterHub(STATE, mockEnv(), {
      deliver: deliver as typeof deliverAlertMatch,
      concurrency: 2,
      accountEvents: queue,
    });
  const lost = vi.fn(async () => {
    throw new AlertNotSentError("the lease was lost");
  });
  await evaluator(lost).sweepAccountEvents();
  assert.equal(lost.mock.calls.length, 1);
  assert.deepEqual(
    queue.owed.map(({ trigger, attempts }) => [trigger.id, attempts]),
    [
      ["2", 0],
      ["1", 0],
    ],
  );
  const next = vi.fn(confirmed);
  await evaluator(next).sweepAccountEvents();
  assert.equal(next.mock.calls.length, 2);
  assert.deepEqual(queue.owed, []);
});

test("account events: a sweep records while it sends, and a record that fails is logged", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
      vi.setSystemTime(Date.now() + ACCOUNT_EVENT_RECORD_INTERVAL_MS);
      return confirmed(...args);
    });
    const { hub } = eventHub(deliver);
    hub.accountEvents.owed = ["1", "2", "3"].map((id) => owedTo(id, id));
    const written: number[] = [];
    hub.env.DATA_API = fakeDataApi(async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/deliveries")) return Response.json({ due: [] });
      written.push(
        (JSON.parse(init!.body as string).records as unknown[]).length,
      );
      throw new Error("unreachable");
    });
    await hub.sweepAccountEvents();
    assert.deepEqual(written, [2, 1]);
    assert.match(String(logged.mock.calls[0]![0]), /delivery-log/);
  } finally {
    logged.mockRestore();
    vi.useRealTimers();
  }
});

test("account events: a name that never resolves is a receiver that does not answer", async () => {
  const deliver = vi.fn(
    async (
      _trigger: unknown,
      _payload: unknown,
      _env: unknown,
      _fetch: unknown,
      opts: { onOutcome: AnyFn },
    ) => {
      opts.onOutcome({
        success: false,
        statusCode: null,
        responseSnippet: null,
        unresolved: true,
      });
      return false;
    },
  );
  const { hub } = eventHub(deliver, [eventsOwed("1")]);
  for (let sweep = 0; sweep < ACCOUNT_EVENT_ATTEMPTS; sweep += 1) {
    assert.equal(hub.accountEvents.silent.size, 0);
    await hub.sweepAccountEvents();
  }
  assert.equal(deliver.mock.calls.length, ACCOUNT_EVENT_ATTEMPTS);
  assert.equal(hub.accountEvents.silent.get("email 1@b.com")!.times, 1);
});

test("account events: a stopping process finishes what it began, records it, and begins no more", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
      await held;
      return confirmed(...args);
    });
    const { hub, calls, claimed } = eventHub(
      deliver,
      ["1", "2", "3"].map((id) => eventsOwed(id)),
    );
    const sweep = hub.sweepAccountEvents();
    await vi.waitFor(() => assert.equal(deliver.mock.calls.length, 2));
    hub.endSweep();
    release();
    await sweep;
    assert.equal(deliver.mock.calls.length, 2);
    const log = calls.find(({ path }) => path === "deliveries")!.body!
      .records as Row[];
    assert.deepEqual(
      log.map((record) => [record.trigger_id, record.success]),
      [
        ["1", true],
        ["2", true],
      ],
    );
    assert.deepEqual(
      warned.mock.calls.map(([line]) => JSON.parse(String(line))),
      [{ event: "account-event-alerts-dropped", alerts: 1 }],
    );
    hub.eventsReadAt = 0;
    await hub.sweepAccountEvents();
    assert.equal(claimed(), 1);

    // Between two sweeps, and while the alerts are still being loaded.
    const idle = eventHub(confirmed, [eventsOwed("1")]);
    idle.hub.accountEvents.owed = [owedTo("1", "a", 1)];
    idle.hub.endSweep();
    assert.deepEqual(idle.hub.accountEvents.owed, []);
    const loading = eventHub(confirmed, [eventsOwed("1")]);
    const loaded = loading.hub.sweepAccountEvents();
    loading.hub.endSweep();
    await loaded;
    assert.equal(loading.claimed(), 0);
  } finally {
    warned.mockRestore();
  }
});

test("account events: no block waits for a sweep, and two never overlap", async () => {
  let answer!: (response: Response) => void;
  const { hub } = eventHub(confirmed);
  const reads: string[] = [];
  hub.env.DATA_API = {
    fetch: async (input) => {
      reads.push(new URL(String(input)).pathname.split("/").at(-1)!);
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    },
  };
  const sweep = hub.fetch(sweepRequest());
  await vi.waitFor(() => assert.deepEqual(reads, ["events"]));
  const evaluated = await hub.fetch(
    new Request("https://alerter-hub.internal/evaluate", {
      method: "POST",
      body: JSON.stringify(block),
    }),
  );
  assert.equal(evaluated.status, 200);
  assert.equal((await hub.fetch(sweepRequest())).status, 204);
  assert.deepEqual(reads, ["events"]);
  answer(Response.json({ due: [] }));
  assert.equal((await sweep).status, 204);
});

test("account events and subnet changes never send at the same time", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent: string[] = [];
  const deliver = vi.fn(async (...args: Parameters<typeof confirmed>) => {
    sent.push(String((args[1] as Row).table));
    await held;
    return confirmed(...args);
  });
  const change = {
    trigger: triggerRow({ id: "7" }),
    payload: { table: "subnet_changes" },
  } as unknown as AlerterHub["owedChanges"][number];
  const { hub } = eventHub(deliver, [eventsOwed("1")]);
  hub.owedChanges = [change];

  const sweep = hub.sweepAccountEvents();
  await vi.waitFor(() => assert.deepEqual(sent, ["account_events"]));
  await hub.sweepSubnetChanges(block);
  assert.equal(hub.owedChanges.length, 1);
  assert.deepEqual(sent, ["account_events"]);
  release();
  await sweep;

  const changes = hub.sweepSubnetChanges(block);
  hub.eventsReadAt = 0;
  await hub.sweepAccountEvents();
  assert.equal(hub.eventsReadAt, 0);
  await changes;
  assert.deepEqual(sent, ["account_events", "subnet_changes"]);
});

test("account events: a sweep loads the alerts itself when no block has", async () => {
  const read: string[] = [];
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url: string) => {
        const path = new URL(url).pathname.split("/").at(-1)!;
        read.push(path);
        return Response.json(
          path === "events" ? { due: [] } : { triggers: [triggerRow()] },
        );
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.sweepAccountEvents();
  assert.deepEqual(read, ["alert-triggers-active", "events"]);
});

test("account events: a failed claim is logged and waits its minute", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { hub } = eventHub(confirmed);
    const read = vi.fn(async () => new Response(null, { status: 503 }));
    hub.env.DATA_API = { fetch: read };
    await hub.sweepAccountEvents();
    await hub.sweepAccountEvents();
    assert.equal(read.mock.calls.length, 1);
    assert.match(String(logged.mock.calls[0]![0]), /account-event alerts/);
  } finally {
    logged.mockRestore();
  }
});

test("account events: nothing is claimed without such an alert or the data tier", async () => {
  const { hub, calls } = eventHub(confirmed);
  hub.triggers = [
    triggerRow({ tableFilter: ["blocks"] }),
    triggerRow({ netuid: undefined, condition: undefined }),
    triggerRow({ condition: { metric: "subnet_change", netuids: [7] } }),
  ] as typeof hub.triggers;
  await hub.sweepAccountEvents();
  assert.deepEqual(calls, []);
  for (const env of [
    mockEnv(),
    mockEnv({ DATA_API: fakeDataApi(async () => assert.fail("read")) }),
  ])
    await new AlerterHub(STATE, env).sweepAccountEvents();
});

test("the delivery log is written in bodies the data tier accepts", async () => {
  const { hub, calls } = eventHub(confirmed);
  const records = Array.from({ length: 40 }, (_, i) => ({
    triggerId: String(i),
    deliveredAt: 1,
    success: false,
    statusCode: 500,
    responseSnippet: "é".repeat(500),
  }));
  await hub.writeBackDeliveryLog(records);
  assert.ok(calls.length > 1);
  for (const { body } of calls)
    assert.ok(new TextEncoder().encode(JSON.stringify(body)).length <= 8_192);
  assert.deepEqual(
    calls.flatMap(({ body }) =>
      (body!.records as Row[]).map((record) => record.trigger_id),
    ),
    records.map(({ triggerId }) => triggerId),
  );
});

test("refreshTriggers: a subnet_change condition needs no metric snapshot", async () => {
  const urls: string[] = [];
  const hub = new AlerterHub(
    STATE,
    mockEnv({
      DATA_API: fakeDataApi(async (url: string) => {
        urls.push(url);
        return Response.json({
          triggers: [
            triggerRow({
              condition: { metric: "subnet_change", netuids: [7] },
            }),
          ],
        });
      }),
      ALERT_TRIGGERS_INTERNAL_TOKEN: INTERNAL_TOKEN,
    }),
  );
  await hub.refreshTriggers();
  assert.equal(hub.triggers.length, 1);
  assert.equal(urls.length, 1);
});
