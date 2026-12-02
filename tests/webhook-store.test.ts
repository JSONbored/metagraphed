// The webhook store (src/webhook-store.ts, src/webhook-store-pg.ts): the KV
// forms a Worker keeps, the typed tables the native application binds
// (migration 0083), and the routes, MCP tool, consumer and cron answering the
// same JSON over either.
import assert from "node:assert/strict";
import { afterAll, beforeAll, beforeEach, describe, test, vi } from "vitest";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import {
  kvWebhookStore,
  selectedWebhookStore,
  WEBHOOK_MAX_LIVE_SUBSCRIPTIONS,
  WebhookCapacityError,
  type WebhookStore,
} from "../src/webhook-store.ts";
import { createPgWebhookStore } from "../src/webhook-store-pg.ts";
import {
  WEBHOOK_DELIVERY_TTL_SECONDS,
  deliveryRecordFor,
  summarizeDeliveryRecords,
} from "../src/webhooks.ts";
import {
  handleWebhookQueue,
  WEBHOOK_SEND_CONCURRENCY,
} from "../workers/api.ts";
import { webhookOAuthDb } from "./helpers/webhook-oauth-db.ts";

type Row = Record<string, unknown>;

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const EVENT = "ab".repeat(16);
const DAY = 86_400;

function makeKv() {
  const store = new Map<string, string>();
  const puts: { key: string; ttl?: number }[] = [];
  return {
    store,
    puts,
    async get(key: string, options?: unknown) {
      const value = store.get(key);
      if (value === undefined) return null;
      return (options as { type?: string } | undefined)?.type === "json"
        ? JSON.parse(value)
        : value;
    },
    async put(
      key: string,
      value: string,
      options?: { expirationTtl?: number },
    ) {
      store.set(key, value);
      puts.push({ key, ttl: options?.expirationTtl });
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list({ prefix, limit }: { prefix?: string; limit?: number } = {}) {
      const keys = [...store.keys()]
        .filter((key) => !prefix || key.startsWith(prefix))
        .slice(0, limit)
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

function subscription(id = ID, extra: Row = {}): Row {
  return {
    id,
    url: "https://hooks.example.com/mg",
    filters: { netuids: [1, 7], kinds: [] },
    secret: "s".repeat(64),
    created_at: "2026-11-30T12:00:00.123Z",
    active: true,
    ...extra,
  };
}

function record(extra: Partial<Parameters<typeof deliveryRecordFor>[0]> = {}) {
  return deliveryRecordFor({
    subscriptionId: ID,
    eventId: EVENT,
    result: { status: "failed", reason: "http-503", status_code: 503 },
    disposition: "retry",
    attempts: 2,
    nowIso: "2026-11-30T12:05:00.000Z",
    nextAttemptAt: "2026-11-30T12:15:00.000Z",
    ...extra,
  });
}

describe("the KV store keeps the Worker's key forms", () => {
  test("writes, reads, lists and deletes under webhooks:sub and webhooks:delivery", async () => {
    const kv = makeKv();
    const store = kvWebhookStore(kv);
    await store.create!(subscription(), 100);
    await store.create!(subscription(OTHER), 100);
    kv.store.set("webhooks:sub:stray", "0");
    await store.recordDelivery!(record(), 50);
    assert.deepEqual(kv.puts, [
      { key: `webhooks:sub:${ID}`, ttl: 100 },
      { key: `webhooks:sub:${OTHER}`, ttl: 100 },
      { key: `webhooks:delivery:${ID}:${EVENT}`, ttl: 50 },
    ]);
    assert.deepEqual(await store.get(ID), subscription());
    // A stored value that is not a subscription is still handed to the
    // fan-out, which skips and counts it; a falsy one never is.
    assert.deepEqual(
      (await store.list!()).map((row) => row.id),
      [ID, OTHER],
    );
    kv.store.set("webhooks:sub:junk", "7");
    assert.equal((await store.list!()).length, 3);
    assert.deepEqual(await store.deliveries(ID, 10), [record()]);
    kv.store.set(`webhooks:delivery:${ID}:zz`, "null");
    assert.deepEqual(await store.deliveries(ID, 10), [record()]);
    assert.deepEqual(await store.deliveries(ID, 1), [record()]);
    await store.delete!(ID);
    assert.equal(await store.get(ID), null);
  });

  test("a namespace without a method yields a store without it", async () => {
    const getOnly = kvWebhookStore({ get: async () => null });
    for (const method of ["create", "delete", "list", "recordDelivery"])
      assert.equal(method in getOnly, false, method);
    assert.deepEqual(await getOnly.deliveries(ID, 5), []);
    assert.equal("purgeExpired" in kvWebhookStore(makeKv()), false);
  });

  test("selection prefers the bound store, refuses an incomplete one, and falls back to KV", () => {
    const bound = {
      get: async () => null,
      create: async () => {},
      delete: async () => {},
      list: async () => [],
      recordDelivery: async () => {},
      deliveries: async () => [],
      purgeExpired: async () => ({ subscriptions: 0, deliveries: 0 }),
    };
    assert.equal(
      selectedWebhookStore({
        WEBHOOK_STORE: bound,
        METAGRAPH_CONTROL: makeKv(),
      }),
      bound,
    );
    assert.throws(
      () =>
        selectedWebhookStore({
          WEBHOOK_STORE: { ...bound, purgeExpired: undefined },
        }),
      /webhook store capability is incomplete/,
    );
    assert.throws(
      () => selectedWebhookStore({ WEBHOOK_STORE: null }),
      /incomplete/,
    );
    assert.equal(
      typeof selectedWebhookStore({ METAGRAPH_CONTROL: makeKv() })?.list,
      "function",
    );
    assert.equal(selectedWebhookStore({ METAGRAPH_CONTROL: {} }), null);
    assert.equal(selectedWebhookStore({}), null);
    assert.equal(selectedWebhookStore(null), null);
    assert.equal(selectedWebhookStore(undefined), null);
  });
});

describe("the typed store on PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof webhookOAuthDb>>;
  let clock = Date.parse("2026-11-30T12:00:00.123Z");
  let store: WebhookStore;
  beforeAll(async () => {
    fixture = await webhookOAuthDb();
  });
  beforeEach(async () => {
    clock = Date.parse("2026-11-30T12:00:00.123Z");
    await fixture.db.exec(
      "TRUNCATE app.webhook_deliveries, app.webhook_subscriptions",
    );
    store = createPgWebhookStore(fixture.runtime, { now: () => clock });
  });
  afterAll(async () => {
    await fixture.close();
  });

  test("a subscription reads back as the KV record held it", async () => {
    await store.create!(subscription(), 180 * DAY);
    await store.create!(
      subscription(OTHER, { filters: {}, secret: "a caller's own secret" }),
      180 * DAY,
    );
    assert.deepEqual(await store.get(ID), subscription());
    assert.deepEqual(
      await store.get(OTHER),
      subscription(OTHER, { filters: {}, secret: "a caller's own secret" }),
    );
    const row = (
      await fixture.db.query<Row>(
        "SELECT filter_netuids, filter_kinds, expires_at = created_at + interval '180 days' AS lapses FROM app.webhook_subscriptions WHERE id = $1",
        [ID],
      )
    ).rows[0];
    assert.deepEqual(row, {
      filter_netuids: [1, 7],
      filter_kinds: [],
      lapses: true,
    });
    // Only the exact text it was created as finds it, as a KV key did.
    assert.equal(await store.get(ID.toUpperCase()), null);
    assert.equal(await store.get("not-a-uuid"), null);
    // Past its lapse it is gone to every reader.
    clock += 180 * DAY * 1000;
    assert.equal(await store.get(ID), null);
    assert.deepEqual(await store.list!(), []);
  });

  test("a malformed subscription is refused before it is written", async () => {
    await assert.rejects(
      store.create!(subscription("NOT-A-UUID"), DAY),
      /lowercase UUID/,
    );
    await assert.rejects(
      store.create!(subscription(ID.toUpperCase()), DAY),
      /lowercase UUID/,
    );
    await assert.rejects(
      store.create!(subscription(ID, { created_at: "yesterday" }), DAY),
      /created_at must be an ISO timestamp/,
    );
    await assert.rejects(
      store.create!(subscription(ID, { created_at: 5 }), DAY),
      /created_at/,
    );
    await assert.rejects(
      store.create!(subscription(ID, { filters: { netuids: 7 } }), DAY),
      /netuids must be an array/,
    );
    await assert.rejects(store.create!(subscription(), 0), /whole seconds/);
    await assert.rejects(store.create!(subscription(), 1.5), /whole seconds/);
    // A facet read off a non-object is absent.
    await store.create!(subscription(ID, { filters: null }), DAY);
    assert.deepEqual((await store.get(ID))?.filters, {});
  });

  test("lists at most the cap, and refuses a create past it until one lapses or goes", async () => {
    const at = "2026-11-30T12:00:00.000Z";
    const ids = Array.from(
      { length: WEBHOOK_MAX_LIVE_SUBSCRIPTIONS + 3 },
      (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    );
    // Written around the store, past the cap: one bounded read still.
    await fixture.db.query(
      "INSERT INTO app.webhook_subscriptions (id, url, signing_secret, created_at, expires_at) " +
        "SELECT id::uuid, 'https://hooks.example.com/x', 'secret-value-0123', $2::timestamptz, $2::timestamptz + interval '1 day' FROM unnest($1::text[]) AS id",
      [ids, at],
    );
    const listed = await store.list!();
    assert.deepEqual(
      listed.map((row) => row.id),
      ids.slice(0, WEBHOOK_MAX_LIVE_SUBSCRIPTIONS),
    );
    assert.deepEqual(listed[0]!.filters, {});
    await assert.rejects(
      store.create!(subscription(), 180 * DAY),
      WebhookCapacityError,
    );
    assert.equal(await store.get(ID), null);
    // Four gone leaves one place under the cap; a lapsed row holds none.
    for (const id of ids.slice(-4)) await store.delete!(id);
    await fixture.db.query(
      "UPDATE app.webhook_subscriptions SET expires_at = $2::timestamptz WHERE id = $1::uuid",
      [ids[0], at],
    );
    await store.create!(subscription(), 180 * DAY);
    await store.create!(subscription(OTHER), 180 * DAY);
    await assert.rejects(
      store.create!(
        subscription("11111111-1111-4111-8111-111111111111"),
        180 * DAY,
      ),
      WebhookCapacityError,
    );
  });

  test("delivery outcomes: the newest first, bounded, stamped, and gone with their subscription", async () => {
    await store.create!(subscription(), 180 * DAY);
    await store.recordDelivery!(record(), WEBHOOK_DELIVERY_TTL_SECONDS);
    const delivered = deliveryRecordFor({
      subscriptionId: ID,
      eventId: "cd".repeat(16),
      result: { status: "delivered", status_code: 204 },
      disposition: "delivered",
      attempts: 1,
      nowIso: "2026-11-30T13:00:00.000Z",
    });
    await store.recordDelivery!(delivered, WEBHOOK_DELIVERY_TTL_SECONDS);
    assert.deepEqual(await store.deliveries(ID, 256), [delivered, record()]);
    assert.deepEqual(await store.deliveries(ID, 1), [delivered]);
    assert.deepEqual(
      summarizeDeliveryRecords(await store.deliveries(ID, 256)),
      summarizeDeliveryRecords([record(), delivered]),
    );
    // The same event again replaces its outcome rather than adding one.
    const dead = record({ disposition: "dead", attempts: 8 });
    await store.recordDelivery!(dead, WEBHOOK_DELIVERY_TTL_SECONDS);
    assert.deepEqual(await store.deliveries(ID, 256), [delivered, dead]);
    assert.equal(
      (
        await fixture.db.query<{ stamped: boolean }>(
          "SELECT last_delivered_at = '2026-11-30T13:00:00Z'::timestamptz AS stamped FROM app.webhook_subscriptions",
        )
      ).rows[0]!.stamped,
      true,
    );
    // A reason or status that is not one is stored as none.
    await store.recordDelivery!(
      { ...record(), event_id: "ef".repeat(16), reason: 7, status_code: "500" },
      DAY,
    );
    const [odd] = (await store.deliveries(ID, 256)).filter(
      (row) => row.event_id === "ef".repeat(16),
    );
    assert.equal(odd!.reason, null);
    assert.equal(odd!.status_code, null);
    // An outcome for a subscription that is gone is dropped, not an error.
    await store.recordDelivery!({ ...record(), subscription_id: OTHER }, DAY);
    assert.deepEqual(await store.deliveries(OTHER, 256), []);
    assert.deepEqual(await store.deliveries("not-a-uuid", 256), []);
    // A lapsed outcome stops being read: the one written to last a day.
    clock += 2 * DAY * 1000;
    assert.deepEqual(await store.deliveries(ID, 256), [delivered, dead]);
    clock = Date.parse("2026-11-30T12:00:00.123Z");
    await store.delete!(ID);
    await store.delete!("not-a-uuid");
    assert.equal(
      (await fixture.db.query<Row>("SELECT FROM app.webhook_deliveries")).rows
        .length,
      0,
    );
  });

  test("an outcome the table cannot hold is refused by name", async () => {
    const cases: [Row, RegExp][] = [
      [{ subscription_id: "x" }, /names no subscription/],
      [{ subscription_id: 7 }, /names no subscription/],
      [{ event_id: "evt_1" }, /names no event/],
      [{ event_id: null }, /names no event/],
      [{ state: "lost" }, /state is unknown/],
      [{ state: 1 }, /state is unknown/],
      [{ round: 0 }, /attempts must be positive/],
      [{ round: "1" }, /attempts must be positive/],
      [{ last_attempt_at: "never" }, /last_attempt_at/],
      [{ next_attempt_at: "never" }, /next_attempt_at/],
    ];
    for (const [change, refusal] of cases)
      await assert.rejects(
        store.recordDelivery!({ ...record(), ...change }, DAY),
        refusal,
      );
    await assert.rejects(store.recordDelivery!(record(), -1), /whole seconds/);
  });

  test("the cleanup deletes lapsed rows oldest first, a bounded batch at a time", async () => {
    await store.create!(subscription(), DAY);
    await store.create!(subscription(OTHER), 3 * DAY);
    await store.recordDelivery!({ ...record(), subscription_id: OTHER }, DAY);
    await store.recordDelivery!(
      { ...record(), subscription_id: OTHER, event_id: "cd".repeat(16) },
      2 * DAY,
    );
    assert.deepEqual(await store.purgeExpired!(10), {
      subscriptions: 0,
      deliveries: 0,
    });
    clock += 2 * DAY * 1000 + 1000;
    assert.deepEqual(await store.purgeExpired!(1), {
      subscriptions: 1,
      deliveries: 1,
    });
    assert.deepEqual(await store.purgeExpired!(1), {
      subscriptions: 0,
      deliveries: 1,
    });
    assert.notEqual(await store.get(OTHER), null);
    await assert.rejects(store.purgeExpired!(0), /positive integer/);
    await assert.rejects(store.purgeExpired!(2.5), /positive integer/);
  });
});

describe("the routes, the MCP tool, the consumer and the cron over either store", () => {
  let fixture: Awaited<ReturnType<typeof webhookOAuthDb>>;
  const TOKEN = "fixture-subscription-token";
  beforeAll(async () => {
    fixture = await webhookOAuthDb();
  });
  beforeEach(async () => {
    await fixture.db.exec(
      "TRUNCATE app.webhook_deliveries, app.webhook_subscriptions",
    );
  });
  afterAll(async () => {
    await fixture.close();
  });

  const pgEnv = (extra: Row = {}) =>
    createLocalArtifactEnv({
      WEBHOOK_STORE: createPgWebhookStore(fixture.runtime),
      METAGRAPH_CONTROL: makeKv(),
      METAGRAPH_WEBHOOK_SUBSCRIPTION_TOKEN: TOKEN,
      ...extra,
    });
  const kvEnv = (extra: Row = {}) =>
    createLocalArtifactEnv({
      METAGRAPH_CONTROL: makeKv(),
      METAGRAPH_WEBHOOK_SUBSCRIPTION_TOKEN: TOKEN,
      ...extra,
    });

  async function api() {
    return import("../workers/api.ts");
  }

  async function create(env: Row, body: Row) {
    const { handleRequest } = await api();
    return handleRequest(
      new Request("https://metagraph.sh/api/v1/webhooks/subscriptions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-metagraph-webhook-subscription-token": TOKEN,
        },
        body: JSON.stringify(body),
      }),
      env as unknown as Env,
      {},
    );
  }

  async function read(env: Row, id: string) {
    const { handleRequest } = await api();
    return handleRequest(
      new Request(`https://metagraph.sh/api/v1/webhooks/subscriptions/${id}`),
      env as unknown as Env,
      {},
    );
  }

  async function remove(env: Row, id: string, secret: string) {
    const { handleRequest } = await api();
    return handleRequest(
      new Request(`https://metagraph.sh/api/v1/webhooks/subscriptions/${id}`, {
        method: "DELETE",
        headers: { "x-metagraph-webhook-secret": secret },
      }),
      env as unknown as Env,
      {},
    );
  }

  /** A body with its per-subscription values made comparable. */
  function comparable(body: Row): Row {
    const data = { ...(body.data as Row) };
    for (const key of ["id", "secret", "created_at"])
      if (key in data) data[key] = typeof data[key];
    return { ...body, data, meta: undefined };
  }

  test("create, read and delete answer the same JSON from the tables as from KV", async () => {
    const body = {
      url: "https://hooks.example.com/mg",
      filters: { netuids: [7, 1, 7], kinds: ["subnets"] },
      secret: "a-subscriber-chosen-secret",
    };
    const pg = pgEnv();
    const kv = kvEnv();
    const [fromTables, fromKv] = [
      await create(pg, body),
      await create(kv, body),
    ];
    assert.equal(fromTables.status, 201);
    assert.equal(fromKv.status, 201);
    const created = (await fromTables.json()) as { data: Row };
    assert.deepEqual(
      comparable(created as Row),
      comparable((await fromKv.json()) as Row),
    );
    const id = created.data.id as string;
    const kvId = Object.keys(
      Object.fromEntries(
        (kv.METAGRAPH_CONTROL as ReturnType<typeof makeKv>).store,
      ),
    )[0]!.slice("webhooks:sub:".length);
    // The native store wrote nothing to the control namespace.
    assert.equal(
      (pg.METAGRAPH_CONTROL as ReturnType<typeof makeKv>).store.size,
      0,
    );
    const got = (await (await read(pg, id)).json()) as { data: Row };
    assert.deepEqual(
      comparable(got as Row),
      comparable((await (await read(kv, kvId)).json()) as Row),
    );
    assert.equal(got.data.created_at, created.data.created_at);
    assert.equal(got.data.secret, undefined);
    assert.equal((await read(pg, id.toUpperCase())).status, 404);
    assert.equal((await remove(pg, id, "not-the-secret-at-all")).status, 403);
    const deleted = await remove(pg, id, body.secret);
    assert.equal(deleted.status, 200);
    assert.deepEqual(((await deleted.json()) as { data: Row }).data, {
      id,
      deleted: true,
    });
    assert.equal((await read(pg, id)).status, 404);
  });

  test("a store that cannot write is a 503 on every route", async () => {
    const failing = {
      get: async () => {
        throw new Error("read failed");
      },
      create: async () => {
        throw new Error("write failed");
      },
      delete: async () => {
        throw new Error("delete failed");
      },
      list: async () => [],
      recordDelivery: async () => {},
      deliveries: async () => {
        throw new Error("list failed");
      },
      purgeExpired: async () => ({ subscriptions: 0, deliveries: 0 }),
    };
    const env = pgEnv({ WEBHOOK_STORE: failing });
    assert.equal(
      (await create(env, { url: "https://hooks.example.com/mg" })).status,
      503,
    );
    // A failed read is a missing subscription, never a 500.
    assert.equal((await read(env, ID)).status, 404);
    // A read that works with a status read that does not reports "ok".
    const found = {
      ...failing,
      get: async () => subscription(),
    };
    const status = (await (
      await read(pgEnv({ WEBHOOK_STORE: found }), ID)
    ).json()) as { data: { delivery: Row } };
    assert.deepEqual(status.data.delivery, summarizeDeliveryRecords([]));
    assert.equal(
      (
        await remove(
          pgEnv({ WEBHOOK_STORE: found }),
          ID,
          subscription().secret as string,
        )
      ).status,
      503,
    );
    // No store at all.
    const { handleRequest } = await api();
    const none = await handleRequest(
      new Request(`https://metagraph.sh/api/v1/webhooks/subscriptions/${ID}`),
      createLocalArtifactEnv({}) as unknown as Env,
      {},
    );
    assert.equal(none.status, 503);
  });

  test("the MCP tool reads the typed store and degrades its status, never its lookup", async () => {
    const { callMcpTool } = await mcp();
    const env = pgEnv();
    const created = (await (
      await create(env, { url: "https://hooks.example.com/mg" })
    ).json()) as { data: Row };
    const id = created.data.id as string;
    const found = await callMcpTool("get_webhook_subscription", { id }, env);
    assert.equal(found.id, id);
    assert.equal(found.secret, undefined);
    assert.deepEqual(found.delivery, summarizeDeliveryRecords([]));
    const degraded = await callMcpTool(
      "get_webhook_subscription",
      { id },
      pgEnv({
        WEBHOOK_STORE: {
          ...createPgWebhookStore(fixture.runtime),
          deliveries: async () => {
            throw new Error("list failed");
          },
        },
      }),
    );
    assert.deepEqual(degraded.delivery, summarizeDeliveryRecords([]));
  });

  test("the consumer records each outcome in the table the status reads", async () => {
    const env = pgEnv();
    const created = (await (
      await create(env, { url: "https://hooks.example.com/mg" })
    ).json()) as { data: Row };
    const id = created.data.id as string;
    const acts: string[] = [];
    const message = (attempts: number, eventId: string) => ({
      body: {
        subscription_id: id,
        event_id: eventId,
        body: JSON.stringify({ type: "metagraph.publish" }),
      },
      attempts,
      ack: () => acts.push("ack"),
      retry: () => acts.push("retry"),
    });
    const outcomes: Row[] = [
      {
        status: "failed",
        retryable: true,
        reason: "http-503",
        status_code: 503,
      },
      { status: "delivered", status_code: 200 },
    ];
    await handleWebhookQueue(
      { messages: [message(3, EVENT), message(1, "cd".repeat(16))] } as never,
      env as unknown as Env,
      { waitUntil: () => {} } as never,
      vi.fn(async () => outcomes.shift()!) as never,
    );
    assert.deepEqual(acts, ["retry", "ack"]);
    const status = (await (await read(env, id)).json()) as {
      data: { delivery: Row };
    };
    assert.equal(status.data.delivery.status, "retrying");
    assert.equal(status.data.delivery.pending, 1);
    assert.equal((status.data.delivery.last_failure as Row).attempts, 3);
    assert.equal((status.data.delivery.last_failure as Row).event_id, EVENT);
    // A message whose subscription the store does not hold is acked unsent.
    acts.length = 0;
    await handleWebhookQueue(
      {
        messages: [
          {
            ...message(1, EVENT),
            body: { ...message(1, EVENT).body, subscription_id: OTHER },
          },
        ],
      } as never,
      env as unknown as Env,
      { waitUntil: () => {} } as never,
      vi.fn() as never,
    );
    assert.deepEqual(acts, ["ack"]);
  });

  test("the cron fans out from the table, keeps its watermark in KV, and purges lapsed rows", async () => {
    const { dispatchWebhooksFromChangelog } = await api();
    const sent: unknown[] = [];
    const queue = { send: async (message: unknown) => void sent.push(message) };
    const env = pgEnv({ WEBHOOK_DELIVERIES: queue });
    await create(env, { url: "https://hooks.example.com/mg" });
    await fixture.db.query(
      "INSERT INTO app.webhook_subscriptions (id, url, signing_secret, created_at, expires_at) VALUES ($1, 'https://hooks.example.com/old', 'secret-value-0123', now() - interval '200 days', now() - interval '20 days')",
      [OTHER],
    );
    const event = { type: "metagraph.publish", changes: { subnets: [7] } };
    const result = await dispatchWebhooksFromChangelog(
      env as unknown as Env,
      async () => event,
    );
    assert.deepEqual(result, { ok: true, enqueued: 1 });
    assert.equal(sent.length, 1);
    assert.equal(
      (await fixture.db.query("SELECT FROM app.webhook_subscriptions")).rows
        .length,
      1,
      "the lapsed subscription was deleted",
    );
    const control = env.METAGRAPH_CONTROL as ReturnType<typeof makeKv>;
    assert.deepEqual([...control.store.keys()], ["webhooks:last-dispatched"]);
    assert.deepEqual(
      await dispatchWebhooksFromChangelog(
        env as unknown as Env,
        async () => event,
      ),
      { ok: true, reason: "unchanged" },
    );
  });

  test("a publish keeps a bounded number of queue sends in flight, and a create past the cap is a 409", async () => {
    const { dispatchWebhooksFromChangelog } = await api();
    let inFlight = 0,
      peak = 0,
      sent = 0;
    const queue = {
      send: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        sent += 1;
      },
    };
    const env = pgEnv({ WEBHOOK_DELIVERIES: queue });
    const ids = Array.from(
      { length: WEBHOOK_MAX_LIVE_SUBSCRIPTIONS },
      (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    );
    await fixture.db.query(
      "INSERT INTO app.webhook_subscriptions (id, url, signing_secret, created_at, expires_at) " +
        "SELECT id::uuid, 'https://hooks.example.com/x', 'secret-value-0123', now(), now() + interval '1 day' FROM unnest($1::text[]) AS id",
      [ids],
    );
    const result = await dispatchWebhooksFromChangelog(
      env as unknown as Env,
      async () => ({ type: "metagraph.publish", changes: { subnets: [7] } }),
    );
    assert.deepEqual(result, {
      ok: true,
      enqueued: WEBHOOK_MAX_LIVE_SUBSCRIPTIONS,
    });
    assert.equal(sent, WEBHOOK_MAX_LIVE_SUBSCRIPTIONS);
    assert.ok(peak <= WEBHOOK_SEND_CONCURRENCY, `peak ${peak}`);
    const refused = await create(env, { url: "https://hooks.example.com/mg" });
    assert.equal(refused.status, 409);
    assert.equal(
      ((await refused.json()) as { error: { code: string } }).error.code,
      "webhooks_at_capacity",
    );
  });

  test("a failed cleanup is logged and never costs a dispatch", async () => {
    const { dispatchWebhooksFromChangelog } = await api();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const env = pgEnv({
        WEBHOOK_DELIVERIES: { send: async () => {} },
        WEBHOOK_STORE: {
          ...createPgWebhookStore(fixture.runtime),
          purgeExpired: async () => {
            throw new Error("cleanup failed");
          },
        },
      });
      assert.deepEqual(
        await dispatchWebhooksFromChangelog(
          env as unknown as Env,
          async () => ({
            type: "metagraph.publish",
            changes: { subnets: [3] },
          }),
        ),
        { ok: true, enqueued: 0 },
      );
      assert.equal(errors.mock.calls[0]![0], "webhook expiry cleanup failed:");
    } finally {
      errors.mockRestore();
    }
  });

  test("the cron declines where the watermark has no namespace to live in", async () => {
    const { dispatchWebhooksFromChangelog } = await api();
    assert.deepEqual(
      await dispatchWebhooksFromChangelog(
        pgEnv({
          WEBHOOK_DELIVERIES: { send: async () => {} },
          METAGRAPH_CONTROL: { get: async () => null },
        }) as unknown as Env,
      ),
      { ok: true, reason: "not_provisioned" },
    );
  });
});

async function mcp() {
  const { handleMcpRequest } = await import("../src/mcp-server.ts");
  return {
    async callMcpTool(name: string, args: Row, env: Row) {
      const response = await handleMcpRequest(
        new Request("https://metagraph.sh/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
        env as unknown as Env,
      );
      const body = JSON.parse(await response.text()) as {
        result: { structuredContent: Row; isError: boolean };
      };
      assert.equal(body.result.isError, false);
      return body.result.structuredContent;
    },
  };
}
