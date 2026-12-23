import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import {
  createNativeAlerter,
  createNativeAlerterOwner,
  type NativeAlerterOptions,
} from "../src/native-alerter.ts";
import { createPgAlerterOwner } from "../src/pg-alerter-owner.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import type { PgTransactionRunner } from "../src/pg-pool.ts";
import { queueDeferred } from "./helpers/queue-fixture.ts";

let db: PGlite;
const services: Awaited<ReturnType<typeof createNativeAlerter>>[] = [];
const trigger = {
  id: "1",
  tableFilter: null,
  netuid: 7,
  eventKind: null,
  account: null,
  minAmountTao: null,
  channel: "webhook",
  destination: "https://example.com/hook",
};
const payload = { table: "account_events", netuid: 7 };
const request = (value: unknown = payload) =>
  new Request("https://alerter.invalid/evaluate", {
    method: "POST",
    body: JSON.stringify(value),
  });
const transaction: PgTransactionRunner = (callback, options) =>
  db.transaction(async (tx) => {
    assert.deepEqual(options, { isolation: "read committed" });
    const query = async <Row>(text: string, values: unknown[] = []) =>
      (await tx.query<Row>(toPositionalPlaceholders(text), values)).rows;
    return callback({
      query,
      first: async <Row>(text: string, values?: unknown[]) =>
        (await query<Row>(text, values))[0] ?? null,
      run: async (text, values = []) => ({
        changes:
          (await tx.query(toPositionalPlaceholders(text), values))
            .affectedRows ?? 0,
      }),
    });
  });

function fixture(overrides: Partial<NativeAlerterOptions> = {}) {
  const calls: { path: string; body: unknown }[] = [],
    outbound: Request[] = [],
    errors: unknown[] = [];
  const options: NativeAlerterOptions = {
    dataApi: {
      async fetch(request) {
        calls.push({
          path: new URL(request.url).pathname,
          body: request.method === "GET" ? null : await request.json(),
        });
        return new Response(
          JSON.stringify(
            new URL(request.url).pathname.endsWith("alert-triggers-active")
              ? { triggers: [trigger] }
              : {},
          ),
          { headers: { "content-type": "application/json" } },
        );
      },
    },
    outbound: {
      async resolve() {
        return [{ address: "93.184.216.34", family: 4 }];
      },
      async send(request, addresses, beforeSend) {
        beforeSend();
        assert.deepEqual(addresses, [{ address: "93.184.216.34", family: 4 }]);
        outbound.push(request);
        return new Response("ok");
      },
    },
    secrets: { ALERT_TRIGGERS_INTERNAL_TOKEN: "fixture-internal" },
    maxConcurrentEvaluations: 2,
    maxConcurrentInternal: 4,
    maxConcurrentOutbound: 2,
    maxRequestBytes: 4096,
    maxInternalResponseBytes: 65536,
    maxOutboundRequestBytes: 8192,
    maxOutboundResponseBytes: 4096,
    leaseMilliseconds: 60000,
    renewIntervalMillis: 10000,
    executionTimeoutMillis: 1000,
    drainTimeoutMillis: 1000,
    onBackgroundError(error) {
      errors.push(error);
    },
    ...overrides,
  };
  return {
    calls,
    outbound,
    errors,
    options,
    async start(run: PgTransactionRunner = transaction) {
      const service = await createNativeAlerter({ transaction: run }, options);
      services.push(service);
      return service;
    },
  };
}
beforeAll(() => {
  db = new PGlite();
});
beforeEach(async () => {
  await db.exec("DROP SCHEMA IF EXISTS realtime CASCADE");
  await db.exec(
    readFileSync(
      new URL("../migrations/postgres/0037_alerter_owner.sql", import.meta.url),
      "utf8",
    ),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(services.splice(0).map((service) => service.close()));
});
afterAll(async () => {
  await db.close();
});

test("exclusive owner evaluates and preserves source attempted/rate-limited counts", async () => {
  const f = fixture(),
    service = await f.start();
  assert.equal(service.state, "ready");
  assert.deepEqual(await (await service.fetch(request())).json(), {
    matched: 1,
    trigger_ids: ["1"],
    delivered: 1,
    rate_limited: 0,
  });
  assert.deepEqual(await (await service.fetch(request())).json(), {
    matched: 1,
    trigger_ids: ["1"],
    delivered: 0,
    rate_limited: 1,
  });
  assert.equal(f.outbound.length, 1);
  assert.equal(
    f.calls.filter((call) => call.path.endsWith("alert-triggers-active"))
      .length,
    1,
  );
  assert.equal(
    f.calls.filter((call) => call.path.endsWith("/matched")).length,
    2,
  );
  await assert.rejects(
    createNativeAlerter({ transaction }, f.options),
    /owned by another/,
  );
  await service.close();
  assert.equal(service.state, "closed");
  const successor = await fixture().start();
  assert.equal((await successor.fetch(request())).status, 200);
});

test("failed delivery rolls back the optimistic reservation and records source outcomes", async () => {
  let attempts = 0;
  const f = fixture({
    outbound: {
      async resolve() {
        return [{ address: "93.184.216.34", family: 4 }];
      },
      async send(_request, _addresses, beforeSend) {
        beforeSend();
        attempts++;
        return new Response("failure", { status: attempts === 1 ? 500 : 200 });
      },
    },
  });
  const service = await f.start();
  for (let i = 0; i < 2; i++)
    assert.equal((await service.fetch(request())).status, 200);
  assert.equal(attempts, 2);
  const deliveries = f.calls.filter((call) =>
    call.path.endsWith("/deliveries"),
  );
  assert.equal(deliveries.length, 2);
  assert.match(JSON.stringify(deliveries[0].body), /"success":false/);
  assert.match(JSON.stringify(deliveries[1].body), /"success":true/);
});

test("ownership loss stops internal and outbound effects and stale release cannot clear a successor", async () => {
  const f = fixture(),
    service = await f.start();
  await db.query(
    "UPDATE realtime.alerter_owner SET owner_token='00000000-0000-4000-8000-000000000002'::uuid,lease_until_ms=lease_until_ms+60000",
  );
  assert.equal((await service.fetch(request())).status, 503);
  assert.equal(f.calls.length, 0);
  assert.equal(f.outbound.length, 0);
  await service.close();
  assert.equal(
    (
      await db.query<{ token: string }>(
        "SELECT owner_token::text AS token FROM realtime.alerter_owner",
      )
    ).rows[0].token,
    "00000000-0000-4000-8000-000000000002",
  );
});

test("native admission bounds request bodies, concurrency and cancellation", async () => {
  const entered = queueDeferred(),
    release = queueDeferred();
  const f = fixture({
    maxConcurrentEvaluations: 1,
    dataApi: {
      async fetch(_request) {
        entered.resolve();
        await release.promise;
        return new Response(JSON.stringify({ triggers: [] }), {
          headers: { "content-type": "application/json" },
        });
      },
    },
  });
  const service = await f.start();
  const pending = service.fetch(request());
  await entered.promise;
  assert.equal((await service.fetch(request())).status, 503);
  release.resolve();
  assert.equal((await pending).status, 200);
  assert.equal(
    (
      await service.fetch(
        new Request("https://alerter.invalid/evaluate", {
          method: "POST",
          body: "x".repeat(4097),
        }),
      )
    ).status,
    413,
  );
  assert.equal(
    (
      await service.fetch(
        new Request("https://alerter.invalid/evaluate", {
          method: "POST",
          body: "{",
        }),
      )
    ).status,
    400,
  );
  assert.equal(
    (await service.fetch(new Request("https://alerter.invalid/other"))).status,
    404,
  );
  const controller = new AbortController();
  controller.abort(new Error("fixture aborted"));
  assert.equal(
    (
      await service.fetch(
        new Request("https://alerter.invalid/evaluate", {
          method: "POST",
          body: "{}",
          signal: controller.signal,
        }),
      )
    ).status,
    503,
  );
});

test("owner store refuses expired tokens and allows safe reconstruction", async () => {
  const store = await createPgAlerterOwner({ transaction }, 60000),
    first = await store.acquire();
  assert.ok(first);
  assert.equal(await store.acquire(), null);
  assert.equal((await store.renew(first)).token, first.token);
  await db.query("UPDATE realtime.alerter_owner SET lease_until_ms=0");
  await assert.rejects(store.renew(first), /ownership was lost/);
  const next = await store.acquire();
  assert.ok(next);
  assert.notEqual(next.token, first.token);
  await store.release(first);
  assert.equal(
    (
      await db.query<{ token: string }>(
        "SELECT owner_token::text AS token FROM realtime.alerter_owner",
      )
    ).rows[0].token,
    next.token,
  );
  await store.release(next);
});

test("configuration is explicit and bounded before acquiring an owner", async () => {
  for (const [name, value] of [
    ["maxRequestBytes", 0],
    ["maxRequestBytes", NaN],
    ["maxConcurrentEvaluations", 101],
    ["renewIntervalMillis", 30000],
    ["leaseMilliseconds", 0],
    ["executionTimeoutMillis", 60000],
  ] as const)
    await assert.rejects(
      createNativeAlerter(
        { transaction },
        { ...fixture().options, [name]: value },
      ),
      /Invalid|headroom/,
    );
  for (const overrides of [
    { dataApi: null },
    { outbound: null },
    { outbound: { resolve() {} } },
    { secrets: {} },
    { secrets: undefined },
    { secrets: { ALERT_TRIGGERS_INTERNAL_TOKEN: " " } },
    {
      secrets: {
        ALERT_TRIGGERS_INTERNAL_TOKEN: "fixture",
        TELEGRAM_BOT_TOKEN: 3,
      },
    },
    { onBackgroundError: null },
  ])
    await assert.rejects(
      createNativeAlerter({ transaction }, {
        ...fixture().options,
        ...overrides,
      } as unknown as NativeAlerterOptions),
      /capabilities are required/,
    );
});

test("owner storage rejects missing rows and unsafe stored clocks", async () => {
  const store = await createPgAlerterOwner({ transaction }, 60000);
  await db.query("DELETE FROM realtime.alerter_owner");
  await assert.rejects(store.acquire(), /ownership state/);
  await createPgAlerterOwner({ transaction }, 60000);
  await db.query(
    "UPDATE realtime.alerter_owner SET owner_token='00000000-0000-4000-8000-000000000001'::uuid,lease_until_ms=9223372036854775807",
  );
  await assert.rejects(store.acquire(), /ownership state/);
  for (const duration of [NaN, 0, 3600001])
    await assert.rejects(
      createPgAlerterOwner({ transaction }, duration),
      /Invalid alerter lease/,
    );
});

test("joint wire buffering stays within the process budget", async () => {
  const atLimit = {
    maxConcurrentEvaluations: 3,
    maxConcurrentInternal: 1,
    maxConcurrentOutbound: 1,
    maxRequestBytes: 1048576,
    maxInternalResponseBytes: 8388608,
    maxOutboundRequestBytes: 2097152,
    maxOutboundResponseBytes: 1048576,
  };
  await assert.rejects(
    createNativeAlerter(
      { transaction },
      fixture({ ...atLimit, maxConcurrentEvaluations: 4 }).options,
    ),
    /aggregate buffering/,
  );
  const service = await fixture(atLimit).start();
  assert.equal(service.state, "ready");
  await service.close();
});

test("periodic renewal retires an owner when its token is replaced", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const f = fixture({
      leaseMilliseconds: 10000,
      renewIntervalMillis: 1000,
      executionTimeoutMillis: 100,
    }),
    service = await f.start();
  await vi.advanceTimersByTimeAsync(1000);
  assert.equal(service.state, "ready");
  await db.query(
    "UPDATE realtime.alerter_owner SET owner_token='00000000-0000-4000-8000-000000000002'::uuid",
  );
  await vi.advanceTimersByTimeAsync(1000);
  assert.equal(service.state, "closing");
  assert.equal(f.calls.length, 0);
  await service.close();
});

test("a queued renewal callback does nothing after shutdown", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const timers = vi.spyOn(globalThis, "setTimeout");
  const f = fixture({
      leaseMilliseconds: 10000,
      renewIntervalMillis: 1000,
      executionTimeoutMillis: 100,
    }),
    service = await f.start();
  const callback = timers.mock.calls.find(([, delay]) => delay === 1000)?.[0];
  assert.equal(typeof callback, "function");
  await service.close();
  if (typeof callback !== "function")
    throw new Error("missing renewal callback");
  callback();
  await Promise.resolve();
  assert.equal(service.state, "closed");
  assert.equal(f.errors.length, 0);
});

test("a pending renewal cannot extend the local expiry deadline", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const release = queueDeferred();
  let calls = 0;
  const run: PgTransactionRunner = async (callback, options) => {
    const result = await transaction(callback, options);
    if (++calls === 3) await release.promise;
    return result;
  };
  const f = fixture({
      leaseMilliseconds: 1000,
      renewIntervalMillis: 100,
      executionTimeoutMillis: 10,
    }),
    service = await f.start(run);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(service.state, "closing");
    assert.equal(f.calls.length, 0);
  } finally {
    release.resolve();
    await service.close();
  }
});

test("simultaneous evaluations reserve a trigger before sending", async () => {
  const entered = queueDeferred(),
    release = queueDeferred();
  let attempts = 0;
  const f = fixture({
    outbound: {
      async resolve() {
        return [{ address: "93.184.216.34", family: 4 }];
      },
      async send(_request, _addresses, beforeSend) {
        beforeSend();
        attempts++;
        entered.resolve();
        await release.promise;
        return new Response("ok");
      },
    },
  });
  const service = await f.start(),
    first = service.fetch(request());
  await entered.promise;
  assert.deepEqual(await (await service.fetch(request())).json(), {
    matched: 1,
    trigger_ids: ["1"],
    delivered: 0,
    rate_limited: 1,
  });
  release.resolve();
  assert.equal((await first).status, 200);
  assert.equal(attempts, 1);
});

test("failed refresh retains the source stale trigger cache", async () => {
  let now = Date.now(),
    refreshes = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const f = fixture({ leaseMilliseconds: 3600000, renewIntervalMillis: 60000 });
  f.options.dataApi = {
    async fetch(request) {
      if (new URL(request.url).pathname.endsWith("alert-triggers-active")) {
        refreshes++;
        return refreshes === 1
          ? Response.json({ triggers: [trigger] })
          : new Response("unavailable", { status: 503 });
      }
      return Response.json({});
    },
  };
  const service = await f.start();
  assert.equal((await service.fetch(request())).status, 200);
  now += 300001;
  assert.deepEqual(await (await service.fetch(request())).json(), {
    matched: 1,
    trigger_ids: ["1"],
    delivered: 1,
    rate_limited: 0,
  });
  assert.equal(refreshes, 2);
  assert.equal(f.outbound.length, 2);
});

test("a renewal response after the safe deadline cannot authorize an effect", async () => {
  let now = 100,
    calls = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const run: PgTransactionRunner = async (callback, options) => {
    const result = await transaction(callback, options);
    if (++calls === 3) now = 60100;
    return result;
  };
  const f = fixture({
      onBackgroundError() {
        throw new Error("reporter failed");
      },
    }),
    service = await f.start(run);
  assert.equal((await service.fetch(request())).status, 503);
  assert.equal(service.state, "closing");
  assert.equal(f.calls.length, 0);
  assert.equal(f.outbound.length, 0);
});

test("a late initial claim is released and cannot create an evaluator", async () => {
  let now = 100,
    calls = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const run: PgTransactionRunner = async (callback, options) => {
    const result = await transaction(callback, options);
    if (++calls === 2) now = 60100;
    return result;
  };
  await assert.rejects(
    createNativeAlerter({ transaction: run }, fixture().options),
    /safe deadline/,
  );
  assert.equal(
    (
      await db.query<{ token: string | null }>(
        "SELECT owner_token::text AS token FROM realtime.alerter_owner",
      )
    ).rows[0].token,
    null,
  );
});

test("an outbound fence cannot be reused outside its evaluation", async () => {
  let fence: (() => void) | undefined;
  const f = fixture({
      outbound: {
        async resolve() {
          return [{ address: "93.184.216.34", family: 4 }];
        },
        async send(_request, _addresses, beforeSend) {
          beforeSend();
          fence = beforeSend;
          return new Response("ok");
        },
      },
    }),
    service = await f.start();
  assert.equal((await service.fetch(request())).status, 200);
  assert.ok(fence);
  assert.throws(fence, /no evaluation context/);
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 60001);
  assert.throws(fence, /ownership is unavailable/);
  await service.close();
  assert.throws(fence, /ownership is unavailable/);
});

test("execution and drain deadlines retain unfinished work until it settles", async () => {
  const entered = queueDeferred(),
    release = queueDeferred();
  let internalCalls = 0;
  const f = fixture({
    executionTimeoutMillis: 20,
    drainTimeoutMillis: 20,
    dataApi: {
      async fetch() {
        internalCalls++;
        entered.resolve();
        await release.promise;
        return Response.json({ triggers: [trigger] });
      },
    },
  });
  const service = await f.start(),
    pending = service.fetch(request());
  await entered.promise;
  assert.equal((await pending).status, 503);
  await assert.rejects(service.close(), /drain deadline/);
  assert.equal((await service.fetch(request())).status, 503);
  release.resolve();
  await service.close();
  assert.equal(internalCalls, 1);
  assert.equal(f.outbound.length, 0);
  assert.equal(service.state, "closed");
});

test("internal and outbound bounds fail without bypassing the source delivery result", async () => {
  const malformed = fixture({
      dataApi: {
        async fetch() {
          return new Response("x".repeat(65537));
        },
      },
    }),
    cold = await malformed.start();
  assert.deepEqual(await (await cold.fetch(request())).json(), { matched: 0 });
  await cold.close();
  const oversized = fixture({
      outbound: {
        async resolve() {
          return [{ address: "93.184.216.34", family: 4 }];
        },
        async send(_request, _addresses, beforeSend) {
          beforeSend();
          return new Response("x".repeat(4097));
        },
      },
    }),
    service = await oversized.start();
  assert.deepEqual(await (await service.fetch(request())).json(), {
    matched: 1,
    trigger_ids: ["1"],
    delivered: 1,
    rate_limited: 0,
  });
  assert.match(JSON.stringify(oversized.calls), /"success":false/);
});

test("unprovisioned optional channels retain attempted counts without ambient telemetry", async () => {
  const ambient = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("ambient fetch forbidden"));
  const f = fixture({
    secrets: Object.assign(
      { ALERT_TRIGGERS_INTERNAL_TOKEN: "fixture-only" },
      {
        POSTHOG_API_KEY: "must-not-escape",
        POSTHOG_HOST: "https://telemetry.invalid",
      },
    ),
    dataApi: {
      async fetch(request) {
        return Response.json(
          new URL(request.url).pathname.endsWith("alert-triggers-active")
            ? {
                triggers: ["telegram", "email", "webpush"].map(
                  (channel, index) => ({
                    ...trigger,
                    id: String(index + 1),
                    channel,
                  }),
                ),
              }
            : {},
        );
      },
    },
  });
  const service = await f.start();
  assert.deepEqual(await (await service.fetch(request())).json(), {
    matched: 3,
    trigger_ids: ["1", "2", "3"],
    delivered: 3,
    rate_limited: 0,
  });
  assert.equal(f.outbound.length, 0);
  assert.equal(ambient.mock.calls.length, 0);
});

/** One claimed account-event alert, as the data tier answers it. */
const dueEvent = (overrides: Partial<typeof trigger> = {}) => ({
  trigger: { ...trigger, ...overrides },
  from_block: 9,
  to_block: 9,
  event_count: 1,
  count_exact: true,
  events: [
    {
      block_number: 9,
      event_index: 1,
      extrinsic_index: null,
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
  unanswered: false,
});
const sweepEvents = (service: { fetch(request: Request): Promise<Response> }) =>
  service.fetch(
    new Request("https://alerter.invalid/account-events", { method: "POST" }),
  );

test("an account-event alert is sent once, and none after the sweeps are told to end", async () => {
  /** How often one alert is sent over three sweeps. */
  const sends = async (fails: boolean, ended: boolean) => {
    let sent = 0;
    const base = fixture().options;
    const f = fixture({
      dataApi: {
        async fetch(input) {
          return new URL(input.url).pathname.endsWith("/events")
            ? Response.json({ due: [dueEvent()] })
            : base.dataApi.fetch(input);
        },
      },
      outbound: {
        ...base.outbound,
        async send(input, addresses, beforeSend) {
          sent += 1;
          if (fails) throw new Error("connection failed");
          return base.outbound.send(input, addresses, beforeSend);
        },
      },
    });
    const service = await f.start();
    // Loads the alerts; the block itself matches none.
    await service.fetch(request({ table: "blocks", block_number: 9 }));
    if (ended) service.endSweep();
    for (let i = 0; i < 3; i += 1) {
      const response = await sweepEvents(service);
      assert.equal(response.status, 204);
    }
    await service.close();
    services.splice(services.indexOf(service), 1);
    return sent;
  };
  assert.equal(await sends(false, false), 1);
  assert.equal(await sends(true, false), 1);
  assert.equal(await sends(false, true), 0);
});

test("an account-event alert whose receiver cannot be resolved was not sent, and is tried again", async () => {
  // The sender looks this channel's name up; no answer and no such name alike.
  for (const resolve of [
    async () => {
      throw new Error("SERVFAIL");
    },
    async () => [],
  ]) {
    let lookups = 0,
      sent = 0;
    const base = fixture().options;
    const f = fixture({
      secrets: {
        ALERT_TRIGGERS_INTERNAL_TOKEN: "fixture",
        TELEGRAM_BOT_TOKEN: "fixture",
      },
      dataApi: {
        async fetch(input) {
          return new URL(input.url).pathname.endsWith("/events")
            ? Response.json({
                due: [dueEvent({ channel: "telegram", destination: "123" })],
              })
            : base.dataApi.fetch(input);
        },
      },
      outbound: {
        async resolve(...args) {
          lookups += 1;
          return lookups === 1 ? resolve() : base.outbound.resolve(...args);
        },
        async send(...args) {
          sent += 1;
          return base.outbound.send(...args);
        },
      },
    });
    const service = await f.start();
    await service.fetch(request({ table: "blocks", block_number: 9 }));
    await sweepEvents(service);
    assert.deepEqual([lookups, sent], [1, 0]);
    await sweepEvents(service);
    assert.deepEqual([lookups, sent], [2, 1]);
    await service.close();
    services.splice(services.indexOf(service), 1);
  }
});

test("account-event alerts claimed before the lease was lost are sent by the evaluator that follows", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const base = fixture().options;
  let claims = 0;
  const sent: string[] = [];
  const f = fixture({
    maxConcurrentOutbound: 1,
    renewIntervalMillis: 60_000 / 4,
    dataApi: {
      async fetch(input) {
        if (!new URL(input.url).pathname.endsWith("/events"))
          return base.dataApi.fetch(input);
        claims += 1;
        return Response.json({
          due:
            claims === 1
              ? ["1", "2"].map((id) =>
                  dueEvent({ id, destination: `https://example.com/${id}` }),
                )
              : [],
        });
      },
    },
    outbound: {
      ...base.outbound,
      async send(...args) {
        sent.push(new URL(args[0].url).pathname.slice(1));
        const response = await base.outbound.send(...args);
        // Another holder, until its lease runs out.
        if (sent.length === 1)
          await db.exec(
            "UPDATE realtime.alerter_owner SET owner_token=gen_random_uuid(),lease_until_ms=0",
          );
        return response;
      },
    },
  });
  const service = await createNativeAlerterOwner({ transaction }, f.options, 5);
  await service.fetch(request({ table: "blocks", block_number: 9 }));
  sent.length = 0;
  await sweepEvents(service);
  assert.deepEqual(sent, ["1"]);
  await vi.waitFor(() => assert.equal(service.state, "ready"));
  await vi.waitFor(async () => {
    assert.equal((await sweepEvents(service)).status, 204);
    assert.deepEqual(sent, ["1", "2"]);
  });
  await service.close();
});

test("more alerts than the evaluator may look up or send at once each go out, one at a time", async () => {
  for (const distinctHosts of [true, false]) {
    const entered = queueDeferred(),
      release = queueDeferred();
    let lookups = 0,
      sends = 0,
      busy = 0,
      most = 0;
    const f = fixture({
      maxConcurrentOutbound: 1,
      dataApi: {
        async fetch(request) {
          return Response.json(
            new URL(request.url).pathname.endsWith("alert-triggers-active")
              ? {
                  triggers: [
                    trigger,
                    {
                      ...trigger,
                      id: "2",
                      destination: distinctHosts
                        ? "https://other.example.com/hook"
                        : trigger.destination,
                    },
                  ],
                }
              : {},
          );
        },
      },
      outbound: {
        async resolve() {
          lookups++;
          if (distinctHosts) {
            entered.resolve();
            await release.promise;
          }
          return [{ address: "93.184.216.34", family: 4 }];
        },
        async send(_request, _addresses, beforeSend) {
          beforeSend();
          sends++;
          most = Math.max(most, ++busy);
          if (!distinctHosts) {
            entered.resolve();
            await release.promise;
          }
          await new Promise((resolve) => setTimeout(resolve, 0));
          busy--;
          return new Response("ok");
        },
      },
    });
    const service = await f.start(),
      pending = service.fetch(request());
    await entered.promise;
    release.resolve();
    assert.deepEqual(await (await pending).json(), {
      matched: 2,
      trigger_ids: ["1", "2"],
      delivered: 2,
      rate_limited: 0,
    });
    assert.equal(sends, 2);
    // One name is looked up once an evaluation.
    assert.equal(lookups, distinctHosts ? 2 : 1);
    assert.equal(most, 1);
    await service.close();
  }
});

test("a writeback waits for an internal place and is not dropped", async () => {
  const entered = queueDeferred(),
    release = queueDeferred(),
    delivered = queueDeferred();
  let deliveryLogs = 0;
  const f = fixture({
      maxConcurrentInternal: 1,
      outbound: {
        async resolve() {
          return [{ address: "93.184.216.34", family: 4 }];
        },
        async send(_request, _addresses, beforeSend) {
          beforeSend();
          delivered.resolve();
          return new Response("ok");
        },
      },
      dataApi: {
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path.endsWith("alert-triggers-active"))
            return Response.json({ triggers: [trigger] });
          if (path.endsWith("/matched")) {
            entered.resolve();
            await release.promise;
          }
          if (path.endsWith("/deliveries")) deliveryLogs++;
          return Response.json({});
        },
      },
    }),
    service = await f.start(),
    pending = service.fetch(request());
  await entered.promise;
  await delivered.promise;
  // Delivery completion schedules its log while the match writeback holds
  // the only internal permit. Let that scheduled work ask for one.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(deliveryLogs, 0);
  release.resolve();
  assert.equal((await pending).status, 200);
  assert.equal(deliveryLogs, 1);
});

/** Five subnet-change alerts due at once in an evaluator with two places of
 * each kind, as production has. */
function dueChanges(
  overrides: Partial<NativeAlerterOptions> = {},
  destination = (id: string) => `https://example.com/${id}`,
  channel = "webhook",
) {
  const ids = ["1", "2", "3", "4", "5"];
  const owed = new Set(ids);
  const recorded: { trigger_id: string; delivered: boolean }[] = [];
  const sent: string[] = [];
  let reads = 0;
  const most = { internal: 0, outbound: 0 };
  const busy = { internal: 0, outbound: 0 };
  const during = async <T>(
    kind: "internal" | "outbound",
    value: () => T | Promise<T>,
  ) => {
    most[kind] = Math.max(most[kind], ++busy[kind]);
    try {
      // Long enough for whatever else may begin to have begun.
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await value();
    } finally {
      busy[kind]--;
    }
  };
  const triggers = ids.map((id) => ({
    ...trigger,
    id,
    netuid: null,
    channel,
    destination: destination(id),
    condition: { metric: "subnet_change", netuids: [7] },
  }));
  const f = fixture({
    maxConcurrentInternal: 2,
    maxConcurrentOutbound: 2,
    dataApi: {
      fetch: (input) =>
        during("internal", async () => {
          const { pathname } = new URL(input.url);
          if (pathname.endsWith("alert-triggers-active"))
            return Response.json({ triggers });
          if (!pathname.endsWith("/changes")) return Response.json({});
          if (input.method === "POST") {
            const outcome = (await input.json()) as (typeof recorded)[number];
            recorded.push(outcome);
            owed.delete(outcome.trigger_id);
            return Response.json({ recorded: true });
          }
          reads++;
          return Response.json({
            due: [...owed].map((trigger_id) => ({
              trigger_id,
              since: "2026-12-21T00:00:00.000Z",
              until: "2026-12-22T00:00:00.000Z",
              change_count: 0,
              changes: [],
              missed: null,
            })),
          });
        }),
    },
    outbound: {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      send: (input, _addresses, beforeSend) => {
        beforeSend();
        sent.push(new URL(input.url).pathname.slice(1));
        return during("outbound", () => new Response("ok"));
      },
    },
    ...overrides,
  });
  return { ids, f, sent, recorded, most, reads: () => reads };
}
const block = () => request({ table: "blocks", block_number: 9 });

test("more subnet-change alerts than places all go out once, in turn, and each is recorded once", async () => {
  const { ids, f, sent, recorded, most, reads } = dueChanges();
  const service = await f.start();
  // One block reads what is owed, the next sends it.
  assert.equal((await service.fetch(block())).status, 200);
  assert.equal((await service.fetch(block())).status, 200);
  assert.deepEqual(sent, ids);
  assert.deepEqual(
    recorded.toSorted((a, b) => a.trigger_id.localeCompare(b.trigger_id)),
    ids.map((trigger_id) => ({ trigger_id, delivered: true })),
  );
  assert.equal(most.outbound, 2);
  assert.ok(most.internal <= 2);
  assert.equal(reads(), 1);
  assert.deepEqual(f.errors, []);
});

test("an evaluation waits for another's places, and one that ends first never sends", async () => {
  for (const kind of ["outbound", "dns"] as const)
    for (const ends of [false, true]) {
      const entered = queueDeferred(),
        gate = queueDeferred();
      const sent: string[] = [];
      let asked = 0;
      const hold = async (used: "outbound" | "dns") => {
        if (used !== kind || ++asked > 1) return;
        entered.resolve();
        await gate.promise;
      };
      const f = fixture({
        maxConcurrentOutbound: 1,
        executionTimeoutMillis: 5000,
        dataApi: {
          async fetch(input) {
            return Response.json(
              new URL(input.url).pathname.endsWith("alert-triggers-active")
                ? {
                    triggers: [7, 8].map((netuid) => ({
                      ...trigger,
                      id: String(netuid),
                      netuid,
                      destination: `https://sn${netuid}.example.com/hook`,
                    })),
                  }
                : {},
            );
          },
        },
        outbound: {
          async resolve() {
            await hold("dns");
            return [{ address: "93.184.216.34", family: 4 }];
          },
          async send(input, _addresses, beforeSend) {
            beforeSend();
            sent.push(new URL(input.url).hostname);
            await hold("outbound");
            return new Response("ok");
          },
        },
      });
      const service = await f.start();
      const first = service.fetch(request({ ...payload, netuid: 7 }));
      await entered.promise;
      const controller = new AbortController();
      const second = service.fetch(
        new Request("https://alerter.invalid/evaluate", {
          method: "POST",
          body: JSON.stringify({ ...payload, netuid: 8 }),
          signal: controller.signal,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(sent.includes("sn8.example.com"), false);
      if (ends) controller.abort(new Error("ping abandoned"));
      else gate.resolve();
      await second;
      gate.resolve();
      assert.equal((await first).status, 200);
      assert.deepEqual(
        sent,
        ends ? ["sn7.example.com"] : ["sn7.example.com", "sn8.example.com"],
        `${kind} ${ends}`,
      );
      await service.close();
    }
});

test("an abandoned block costs no attempt to what it did not send", async () => {
  const gate = queueDeferred(),
    entered = queueDeferred();
  const { ids, f, sent, recorded } = dueChanges();
  const { send } = f.options.outbound;
  f.options.outbound.send = async (...args) => {
    const response = await send(...args);
    if (sent.length === 2) entered.resolve();
    await gate.promise;
    return response;
  };
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const service = await f.start();
  await service.fetch(block());
  const controller = new AbortController();
  const abandoned = service.fetch(
    new Request("https://alerter.invalid/evaluate", {
      method: "POST",
      body: JSON.stringify({ table: "blocks", block_number: 9 }),
      signal: controller.signal,
    }),
  );
  await entered.promise;
  controller.abort(new Error("ping abandoned"));
  gate.resolve();
  await abandoned;
  assert.deepEqual(sent, ids.slice(0, 2));
  assert.equal(recorded.length, 0);
  await service.fetch(block());
  assert.deepEqual(sent, ids);
  // The two that were answered are delivered, and the three that never left
  // have had no attempt.
  assert.deepEqual(
    recorded.toSorted((a, b) => a.trigger_id.localeCompare(b.trigger_id)),
    ids.map((trigger_id) => ({ trigger_id, delivered: true })),
  );
  logged.mockRestore();
});

test("a name that never answers is a failed attempt, and the others go out", async () => {
  const { ids, f, sent, recorded } = dueChanges(
    { lookupTimeoutMillis: 20 },
    (id) => `https://sn${id}.example.com/${id}`,
  );
  const { resolve } = f.options.outbound;
  const hung = queueDeferred();
  f.options.outbound.resolve = async (host, signal) => {
    if (host === "sn1.example.com") await hung.promise;
    return resolve(host, signal);
  };
  const service = await f.start();
  await service.fetch(block());
  await service.fetch(block());
  assert.deepEqual(sent.toSorted(), ids.slice(1));
  assert.deepEqual(
    recorded.toSorted((a, b) => a.trigger_id.localeCompare(b.trigger_id)),
    ids.map((trigger_id) => ({ trigger_id, delivered: trigger_id !== "1" })),
  );
  hung.resolve();
});

test("a lookup that fails inside the send itself is a failed delivery", async () => {
  const { ids, f, sent, recorded } = dueChanges(
    {
      secrets: {
        ALERT_TRIGGERS_INTERNAL_TOKEN: "fixture",
        TELEGRAM_BOT_TOKEN: "fixture",
      },
    },
    () => "123",
    "telegram",
  );
  f.options.outbound.resolve = async () => {
    throw new Error("SERVFAIL");
  };
  const service = await f.start();
  await service.fetch(block());
  await service.fetch(block());
  assert.deepEqual(sent, []);
  assert.deepEqual(
    recorded.map(({ delivered }) => delivered),
    ids.map(() => false),
  );
});

test("a lookup refused inside the send itself is no failed delivery either", async () => {
  // Only a webhook's name is looked up before it is sent; this channel's is
  // looked up by the sender.
  const entered = queueDeferred(),
    gate = queueDeferred();
  const { ids, f, sent, recorded } = dueChanges(
    {
      secrets: {
        ALERT_TRIGGERS_INTERNAL_TOKEN: "fixture",
        TELEGRAM_BOT_TOKEN: "fixture",
      },
    },
    () => "123",
    "telegram",
  );
  const { resolve } = f.options.outbound;
  let lookups = 0;
  f.options.outbound.resolve = async (...args) => {
    if (++lookups === 1) {
      entered.resolve();
      await gate.promise;
      args[1].throwIfAborted();
    }
    return resolve(...args);
  };
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const service = await f.start();
  await service.fetch(block());
  const controller = new AbortController();
  const abandoned = service.fetch(
    new Request("https://alerter.invalid/evaluate", {
      method: "POST",
      body: JSON.stringify({ table: "blocks", block_number: 9 }),
      signal: controller.signal,
    }),
  );
  await entered.promise;
  controller.abort(new Error("ping abandoned"));
  gate.resolve();
  await abandoned;
  assert.deepEqual([sent, recorded], [[], []]);
  await service.fetch(block());
  assert.equal(sent.length, ids.length);
  assert.ok(recorded.every(({ delivered }) => delivered));
  logged.mockRestore();
});

test("an alert sent as the lease is lost is recorded by the evaluator that follows, not sent again", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { f, sent, recorded, reads } = dueChanges({
    renewIntervalMillis: 60_000 / 4,
  });
  const { send } = f.options.outbound;
  f.options.outbound.send = async (...args) => {
    const response = await send(...args);
    // Another holder, until its lease runs out.
    if (sent.length === 1)
      await db.exec(
        "UPDATE realtime.alerter_owner SET owner_token=gen_random_uuid(),lease_until_ms=0",
      );
    return response;
  };
  const service = await createNativeAlerterOwner(
    { transaction },
    { ...f.options, maxConcurrentOutbound: 1 },
    5,
  );
  await service.fetch(block());
  await service.fetch(block());
  assert.deepEqual(sent, ["1"]);
  assert.equal(recorded.length, 0);
  await vi.waitFor(() => assert.equal(service.state, "ready"));
  await vi.waitFor(async () => {
    await service.fetch(block());
    assert.equal(recorded.length, 5);
  });
  assert.deepEqual(recorded[0], { trigger_id: "1", delivered: true });
  assert.deepEqual(sent, ["1", "2", "3", "4", "5"]);
  assert.equal(reads(), 2);
  await service.close();
});

test("malformed DNS and unsafe channel resolutions never reach delivery", async () => {
  for (const unsafe of [false, true]) {
    let sends = 0;
    const f = fixture({
        secrets: {
          ALERT_TRIGGERS_INTERNAL_TOKEN: "fixture",
          TELEGRAM_BOT_TOKEN: "fixture",
        },
        dataApi: {
          async fetch(request) {
            return Response.json(
              new URL(request.url).pathname.endsWith("alert-triggers-active")
                ? {
                    triggers: [
                      unsafe
                        ? {
                            ...trigger,
                            channel: "telegram",
                            destination: "123",
                          }
                        : trigger,
                    ],
                  }
                : {},
            );
          },
        },
        outbound: {
          async resolve() {
            return [{ address: "127.0.0.1", family: unsafe ? 4 : 6 }];
          },
          async send() {
            sends++;
            return new Response("ok");
          },
        },
      }),
      service = await f.start();
    assert.deepEqual(await (await service.fetch(request())).json(), {
      matched: 1,
      trigger_ids: ["1"],
      delivered: 1,
      rate_limited: 0,
    });
    assert.equal(sends, 0);
    await service.close();
  }
});

const owner = () =>
  db
    .query<{ token: string | null }>(
      "SELECT owner_token::text AS token FROM realtime.alerter_owner",
    )
    .then(({ rows }) => rows[0]?.token ?? null);

test("an alerter that starts beside the lease's holder stands by, then takes over", async () => {
  const logged = vi.spyOn(console, "log").mockImplementation(() => {});
  const old = await fixture().start();
  const held = await owner();
  const f = fixture();
  let failing = false;
  const next = await createNativeAlerterOwner(
    {
      transaction: (callback, options) => {
        if (failing) {
          failing = false;
          return Promise.reject(new Error("storage unavailable"));
        }
        return transaction(callback, options);
      },
    },
    f.options,
    5,
  );
  assert.equal(next.state, "closing");
  next.endSweep(); // It holds no sweep to end.
  assert.equal((await next.fetch(request())).status, 503);
  assert.equal(await owner(), held);
  assert.equal((await old.fetch(request())).status, 200);
  // Another fault is reported and does not end the wait.
  failing = true;
  await vi.waitFor(() => assert.equal(f.errors.length, 1));
  assert.match(String(f.errors[0]), /storage unavailable/);
  await old.close();
  await vi.waitFor(() => assert.equal(next.state, "ready"));
  assert.equal((await next.fetch(request())).status, 200);
  assert.notEqual(await owner(), held);
  assert.equal(f.errors.length, 1);
  next.endSweep();
  await next.close();
  assert.equal(next.state, "closed");
  assert.equal(await owner(), null);
  assert.deepEqual(
    logged.mock.calls.map(([line]) => JSON.parse(line as string).event),
    ["native-alerter-standby", "native-alerter-taken-over"],
  );
});

test("a standing-by alerter whose reporter throws keeps asking", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const old = await fixture().start();
  let calls = 0,
    failing = false;
  const next = await createNativeAlerterOwner(
    {
      transaction: (callback, options) =>
        failing
          ? Promise.reject(new Error("storage unavailable"))
          : transaction(callback, options),
    },
    fixture({
      onBackgroundError() {
        calls++;
        failing = false;
        throw new Error("reporter unavailable");
      },
    }).options,
    5,
  );
  failing = true;
  await vi.waitFor(() => assert.equal(calls, 1));
  await old.close();
  await vi.waitFor(() => assert.equal(next.state, "ready"));
  await next.close();
});

test("closing a standing-by alerter leaves the holder its lease, and other first-start faults still fail", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const old = await fixture().start();
  const held = await owner();
  const next = await createNativeAlerterOwner(
    { transaction },
    fixture().options,
    60000,
  );
  await next.close();
  assert.equal(next.state, "closed");
  assert.equal(await owner(), held);
  await old.close();
  await assert.rejects(
    createNativeAlerterOwner(
      { transaction: () => Promise.reject(new Error("storage unavailable")) },
      fixture().options,
    ),
    /storage unavailable/,
  );
  // With nobody holding it, the lease is taken at once, and a close whose
  // release fails can be tried again.
  let refuse = false;
  const alone = await createNativeAlerterOwner(
    {
      transaction: (callback, options) =>
        refuse
          ? Promise.reject(new Error("release failed"))
          : transaction(callback, options),
    },
    fixture().options,
  );
  assert.equal(alone.state, "ready");
  refuse = true;
  await assert.rejects(alone.close(), /release failed/);
  refuse = false;
  await alone.close();
  assert.equal(alone.state, "closed");
});

test("an alerter that loses its lease is replaced once the lease is free", async () => {
  const logged = vi.spyOn(console, "log").mockImplementation(() => {});
  const f = fixture({ renewIntervalMillis: 5 });
  const service = await createNativeAlerterOwner({ transaction }, f.options, 5);
  assert.equal(service.state, "ready");
  await db.exec(
    "UPDATE realtime.alerter_owner SET owner_token=gen_random_uuid()," +
      "lease_until_ms=floor(extract(epoch FROM clock_timestamp())*1000)::bigint+60000",
  );
  const other = await owner();
  await vi.waitFor(() => assert.equal(service.state, "closing"));
  assert.equal((await service.fetch(request())).status, 503);
  // The retired evaluator's release never clears another holder's lease.
  assert.equal(await owner(), other);
  await db.exec(
    "UPDATE realtime.alerter_owner SET owner_token=NULL,lease_until_ms=0",
  );
  await vi.waitFor(() => assert.equal(service.state, "ready"));
  assert.equal((await service.fetch(request())).status, 200);
  assert.notEqual(await owner(), other);
  await service.close();
  assert.equal(service.state, "closed");
  assert.equal(await owner(), null);
  assert.deepEqual(
    logged.mock.calls.map(([line]) => JSON.parse(line as string).event),
    ["native-alerter-retired", "native-alerter-replaced"],
  );
});

test("an alerter retired by a storage fault gives its lease back and claims it again", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  let failing = false;
  const f = fixture({ renewIntervalMillis: 5 });
  const service = await createNativeAlerterOwner(
    {
      transaction: (callback, options) =>
        failing
          ? Promise.reject(new Error("storage unavailable"))
          : transaction(callback, options),
    },
    f.options,
    5,
  );
  const held = await owner();
  failing = true;
  // The renewal fails and retires it, then its release fails too.
  await vi.waitFor(() => assert.ok(f.errors.length >= 2));
  assert.equal(service.state, "closing");
  assert.equal(await owner(), held);
  failing = false;
  // Its lease had a minute left, so only a second release lets it back in.
  await vi.waitFor(() => assert.equal(service.state, "ready"));
  assert.notEqual(await owner(), held);
  assert.equal((await service.fetch(request())).status, 200);
  await service.close();
  assert.equal(await owner(), null);
});

test("closing an alerter whose lost lease is not back yet stops the claims", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const service = await createNativeAlerterOwner(
    { transaction },
    fixture({ renewIntervalMillis: 5 }).options,
    60000,
  );
  await db.exec(
    "UPDATE realtime.alerter_owner SET owner_token=gen_random_uuid()",
  );
  const other = await owner();
  await vi.waitFor(() => assert.equal(service.state, "closing"));
  await service.close();
  assert.equal(service.state, "closed");
  assert.equal(await owner(), other);
});
