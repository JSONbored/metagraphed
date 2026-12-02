// Migration 0083 on PostgreSQL 18: webhook subscriptions and the OAuth
// provider's state written the way the previous image writes them (the
// generic KV, under a login with no grant on the new tables), moved in place
// by the migration, kept complete by its trigger while that image keeps
// writing, and read by this image's stores as the same records -- a sign-in
// made on the previous image keeps working on this one. Then the published
// redelivery contract on the native queue with the typed store: eight
// attempts on the stated backoff, and one subscriber's deliveries in order.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../src/pg-store-runtime.ts";
import { createPgKv } from "../src/pg-kv.ts";
import { kvWebhookStore } from "../src/webhook-store.ts";
import { createPgWebhookStore } from "../src/webhook-store-pg.ts";
import { createPgOAuthProvider } from "../src/pg-oauth-provider.ts";
import { createPgQueueTransport } from "../src/pg-queue.ts";
import {
  WEBHOOK_DELIVERY_TTL_SECONDS,
  deliveryRecordFor,
} from "../src/webhooks.ts";
import {
  WEBHOOK_QUEUE_MAX_ATTEMPTS,
  webhookRetryDelaySeconds,
} from "../src/webhook-queue.ts";
import { handleWebhookQueue } from "../workers/api.ts";
import {
  authorizeRequest,
  nativeOAuthFixture,
  oauthContext,
  oauthOptions,
  tokenRequest,
  verifier,
} from "./helpers/native-oauth-fixture.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";

type Row = Record<string, unknown>;
const url = pg18FixtureUrl();
const suffix = randomUUID().replaceAll("-", "");
const database = `webhook_oauth_${suffix}`;
const previousRole = `previous_image_${suffix}`;
const target = new URL(url);
target.pathname = `/${database}`;
const admin = new Client({
  connectionString: url.toString(),
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const control = new Client({
  connectionString: target.toString(),
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const runtimeFor = (role?: string) => {
  const connection = new URL(target);
  if (role) connection.searchParams.set("options", `-c role=${role}`);
  return createPgStoreRuntime({
    connectionString: connection.toString(),
    maxConnections: 3,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 5000,
    onIdleError(error) {
      throw error;
    },
  });
};

let created = false;
let roleCreated = false;
let previous: PgStoreRuntime;
let current: PgStoreRuntime;
let native: Awaited<ReturnType<typeof nativeOAuthFixture>>;

const SUB = "0f8fad5b-d9cb-469f-a165-70867728950e";
const LAPSED = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const LATER = "16fd2706-8baf-433b-82eb-8c7fada847da";

function subscription(id: string): Row {
  return {
    id,
    url: "https://hooks.example.com/mg",
    filters: { netuids: [1, 7] },
    secret: "s".repeat(64),
    created_at: new Date().toISOString(),
    active: true,
  };
}
const outcome = (
  id: string,
  event: string,
  disposition: "delivered" | "retry",
) =>
  deliveryRecordFor({
    subscriptionId: id,
    eventId: event,
    result:
      disposition === "delivered"
        ? { status: "delivered", status_code: 200 }
        : { status: "failed", reason: "http-503", status_code: 503 },
    disposition,
    attempts: disposition === "delivered" ? 1 : 3,
    nowIso: new Date(
      Date.now() - (disposition === "delivered" ? 1000 : 0),
    ).toISOString(),
    nextAttemptAt: new Date(Date.now() + 1_200_000).toISOString(),
  });
const byEvent = (rows: Row[]) =>
  [...rows].sort((a, b) =>
    String(a.event_id).localeCompare(String(b.event_id)),
  );
const count = async (table: string) =>
  (await control.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]
    .n as number;

/** The provider as the previous image composed it: its helpers and token
 * endpoint over the generic namespace, as the previous image's login. */
function previousProvider() {
  const env = { OAUTH_KV: createPgKv(previous, "oauth-provider") };
  return {
    helpers: native.module.getOAuthApi(oauthOptions, env),
    fetch: (request: Request) =>
      new native.module.OAuthProvider(oauthOptions).fetch(
        request,
        env,
        oauthContext,
      ),
  };
}

async function signIn(
  provider: {
    helpers: ReturnType<typeof previousProvider>["helpers"];
    fetch: (request: Request) => Promise<Response>;
  },
  clientId: string,
) {
  const request = await provider.helpers.parseAuthRequest(
    authorizeRequest(clientId),
  );
  const { redirectTo } = await provider.helpers.completeAuthorization({
    request,
    userId: "rpc-7",
    scope: ["profile"],
    props: { accountId: 7 },
    metadata: { label: "fixture" },
    revokeExistingGrants: false,
  });
  const response = await provider.fetch(
    tokenRequest({
      grant_type: "authorization_code",
      client_id: clientId,
      code: new URL(redirectTo).searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri: "https://client.example/callback",
    }),
  );
  assert.equal(response.status, 200);
  return (await response.json()) as {
    access_token: string;
    refresh_token: string;
  };
}

describe(
  "webhook and OAuth provider tables on PostgreSQL 18",
  { concurrency: false },
  () => {
    before(async () => {
      await admin.connect();
      assert.equal(
        (await admin.query("SHOW server_version_num")).rows[0]
          .server_version_num,
        "180006",
      );
      await admin.query(`CREATE DATABASE ${database}`);
      created = true;
      await control.connect();
      for (const sql of [
        migration("0009_auth_kv.sql"),
        "CREATE SCHEMA app",
        migration("0026_jobs.sql"),
        migration("0062_jobs_message_body_cap.sql"),
      ])
        await control.query(sql);
      // The previous image's login: the generic KV and nothing else.
      await control.query(`CREATE ROLE ${previousRole} NOLOGIN`);
      roleCreated = true;
      await control.query(
        `GRANT USAGE ON SCHEMA auth, app TO ${previousRole};
       GRANT SELECT, INSERT, UPDATE, DELETE ON auth.kv_entries TO ${previousRole}`,
      );
      previous = runtimeFor(previousRole);
      current = runtimeFor();
      native = await nativeOAuthFixture();
    });
    after(async () => {
      try {
        await previous?.close();
        await current?.close();
        await native?.close();
        await control.end();
        if (created)
          await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
        if (roleCreated) await admin.query(`DROP ROLE ${previousRole}`);
      } finally {
        await admin.end();
      }
    });

    let oldClient = "";
    let oldTokens: { access_token: string; refresh_token: string };

    it("moves every live row of the five forms and nothing else", async () => {
      assert.equal(
        (
          await previous.producer.first<{ who: string }>(
            "SELECT current_user AS who",
          )
        )?.who,
        previousRole,
      );
      const store = kvWebhookStore(createPgKv(previous, "control"));
      await store.create!(subscription(SUB), 180 * 86400);
      await store.recordDelivery!(
        outcome(SUB, "ab".repeat(16), "delivered"),
        WEBHOOK_DELIVERY_TTL_SECONDS,
      );
      await store.recordDelivery!(
        outcome(SUB, "cd".repeat(16), "retry"),
        WEBHOOK_DELIVERY_TTL_SECONDS,
      );
      // A lapsed subscription and an unrelated control key stay behind.
      await control.query(
        "INSERT INTO auth.kv_entries (namespace, key, value, expires_at) VALUES " +
          "('control', convert_to($1, 'UTF8'), convert_to($2, 'UTF8'), 1), " +
          "('control', convert_to('webhooks:last-dispatched', 'UTF8'), convert_to('e', 'UTF8'), NULL)",
        [`webhooks:sub:${LAPSED}`, JSON.stringify(subscription(LAPSED))],
      );
      const old = previousProvider();
      const client = await old.helpers.createClient({
        redirectUris: ["https://client.example/callback"],
        tokenEndpointAuthMethod: "none",
      });
      oldClient = client.clientId;
      oldTokens = await signIn(old, oldClient);

      await control.query(
        migration("0083_webhook_and_oauth_provider_tables.sql"),
      );

      assert.equal(await count("app.webhook_subscriptions"), 1);
      assert.equal(await count("app.webhook_deliveries"), 2);
      assert.equal(await count("app.oauth_provider_clients"), 1);
      assert.equal(await count("app.oauth_provider_grants"), 1);
      assert.ok((await count("app.oauth_provider_tokens")) >= 1);
      // The rows stay where they were for the previous image and a revert.
      assert.equal(
        (
          await control.query(
            "SELECT count(*)::int AS n FROM auth.kv_entries WHERE namespace = 'oauth-provider'",
          )
        ).rows[0].n,
        (await count("app.oauth_provider_clients")) +
          (await count("app.oauth_provider_grants")) +
          (await count("app.oauth_provider_tokens")),
      );
      const typed = createPgWebhookStore(current);
      assert.deepEqual(await typed.get(SUB), await store.get(SUB));
      assert.equal(await typed.get(LAPSED), null);
      assert.deepEqual(
        byEvent(await typed.deliveries(SUB, 256)),
        byEvent(await store.deliveries(SUB, 256)),
      );
      assert.notEqual(
        (
          await control.query(
            "SELECT last_delivered_at FROM app.webhook_subscriptions",
          )
        ).rows[0].last_delivered_at,
        null,
      );
    });

    it("serves a sign-in made on the previous image", async () => {
      const provider = createPgOAuthProvider(
        current,
        native.module,
        oauthOptions,
      );
      const bearer = await provider.fetch(
        new Request("https://server.example/mcp", {
          headers: { authorization: `Bearer ${oldTokens.access_token}` },
        }),
        {},
        oauthContext,
      );
      assert.equal(bearer.status, 200);
      assert.deepEqual(await bearer.json(), { accountId: 7 });
      const refreshed = await provider.fetch(
        tokenRequest({
          grant_type: "refresh_token",
          client_id: oldClient,
          refresh_token: oldTokens.refresh_token,
        }),
        {},
        oauthContext,
      );
      assert.equal(refreshed.status, 200);
      assert.equal(
        (await provider.helpers({}).listUserGrants("rpc-7")).items.length,
        1,
      );
    });

    it("keeps the tables complete while the previous image writes, as its own login", async () => {
      const privileges = (
        await control.query(
          `SELECT has_table_privilege($1, 'app.webhook_subscriptions', 'SELECT,INSERT') AS tables,
           has_function_privilege($1, 'app.kv_forward_put(text,bytea,bytea,bigint)', 'EXECUTE') AS put,
           has_function_privilege($1, 'app.kv_forward_delete(text,bytea)', 'EXECUTE') AS remove,
           has_function_privilege($1, 'app.kv_entries_forward()', 'EXECUTE') AS forward,
           has_function_privilege($1, 'app.kv_entries_unwind()', 'EXECUTE') AS unwind,
           (SELECT array_agg(proname::text ORDER BY proname) FROM pg_proc WHERE prosecdef
              AND pronamespace = 'app'::regnamespace) AS definers`,
          [previousRole],
        )
      ).rows[0];
      assert.deepEqual(privileges, {
        tables: false,
        put: false,
        remove: false,
        forward: false,
        unwind: false,
        definers: ["kv_entries_forward", "kv_entries_unwind"],
      });
      const store = kvWebhookStore(createPgKv(previous, "control"));
      const typed = createPgWebhookStore(current);
      await store.create!(subscription(LATER), 180 * 86400);
      assert.deepEqual(await typed.get(LATER), await store.get(LATER));
      await store.recordDelivery!(
        outcome(LATER, "ef".repeat(16), "retry"),
        WEBHOOK_DELIVERY_TTL_SECONDS,
      );
      assert.deepEqual(
        await typed.deliveries(LATER, 256),
        await store.deliveries(LATER, 256),
      );
      await store.delete!(SUB);
      assert.equal(await typed.get(SUB), null);
      assert.deepEqual(await typed.deliveries(SUB, 256), []);

      const old = previousProvider();
      const tokens = await signIn(old, oldClient);
      const provider = createPgOAuthProvider(
        current,
        native.module,
        oauthOptions,
      );
      const bearer = (token: string) =>
        provider.fetch(
          new Request("https://server.example/mcp", {
            headers: { authorization: `Bearer ${token}` },
          }),
          {},
          oauthContext,
        );
      assert.equal((await bearer(tokens.access_token)).status, 200);
      const grants = (await old.helpers.listUserGrants("rpc-7")).items;
      assert.equal(grants.length, 2);
      for (const grant of grants)
        await old.helpers.revokeGrant(grant.id, "rpc-7");
      assert.equal((await bearer(tokens.access_token)).status, 401);
      assert.equal(await count("app.oauth_provider_grants"), 0);
      assert.equal(await count("app.oauth_provider_tokens"), 0);

      // A value the tables cannot hold never fails the previous image's write.
      await createPgKv(previous, "oauth-provider").put(
        "client:nul",
        JSON.stringify({ clientId: "nul", clientName: "a\u0000b" }),
      );
      assert.equal(
        (
          await control.query(
            "SELECT count(*)::int AS n FROM app.oauth_provider_clients WHERE client_id = 'nul'",
          )
        ).rows[0].n,
        0,
      );
    });

    it("brings back on a revert nothing this image revoked or unsubscribed", async () => {
      const old = previousProvider();
      const tokens = await signIn(old, oldClient);
      const provider = createPgOAuthProvider(
        current,
        native.module,
        oauthOptions,
      );
      const grants = (await provider.helpers({}).listUserGrants("rpc-7")).items;
      assert.ok(grants.length >= 1);
      for (const grant of grants)
        await provider.helpers({}).revokeGrant(grant.id, "rpc-7");
      // The previous image, serving again, finds no grant and refuses the
      // token it minted itself.
      assert.equal((await old.helpers.listUserGrants("rpc-7")).items.length, 0);
      const refused = await old.fetch(
        new Request("https://server.example/mcp", {
          headers: { authorization: `Bearer ${tokens.access_token}` },
        }),
      );
      assert.equal(refused.status, 401);
      const store = kvWebhookStore(createPgKv(previous, "control"));
      const gone = randomUUID();
      await store.create!(subscription(gone), 86400);
      assert.notEqual(await createPgWebhookStore(current).get(gone), null);
      await createPgWebhookStore(current).delete!(gone);
      assert.equal(await store.get(gone), null);
    });

    it("keeps the redelivery contract on the native queue: eight attempts, the stated backoff, one subscriber in order", async () => {
      const typed = createPgWebhookStore(current);
      const A = randomUUID(),
        B = randomUUID(),
        C = randomUUID();
      for (const id of [A, B, C]) await typed.create!(subscription(id), 86400);
      const queue = await createPgQueueTransport(current, {
        maxMessages: 1000,
        maxBytes: 1_000_000,
        leaseMilliseconds: 60_000,
        executionTimeoutMillis: 30_000,
        drainTimeoutMillis: 1000,
      });
      const deliveries = queue.binding("webhook-deliveries");
      const body = JSON.stringify({ type: "metagraph.publish" });
      const env = { WEBHOOK_STORE: typed } as unknown as Env;
      const ctx = { waitUntil() {} } as never;
      const due = () =>
        control.query("UPDATE jobs.messages SET available_at_ms = 0");
      try {
        // One subscriber's two events go out in the order they were enqueued,
        // one after the other, while another subscriber is served beside them.
        const log: string[] = [];
        for (const [subscription_id, event_id] of [
          [A, "a1".repeat(16)],
          [A, "a2".repeat(16)],
          [B, "b1".repeat(16)],
        ]) {
          await deliveries.send({ subscription_id, event_id, body });
          await sleep(3);
        }
        await due();
        const first = await queue.run(
          "webhook-deliveries",
          (batch) =>
            handleWebhookQueue(batch, env, ctx, async ({ subscription }) => {
              const id = subscription!.id === A ? "A" : "B";
              log.push(`${id}+`);
              await sleep(id === "A" ? 25 : 5);
              log.push(`${id}-`);
              return { status: "delivered", status_code: 200 };
            }) as Promise<void>,
        );
        assert.equal(first.acknowledged, 3);
        assert.deepEqual(
          log.filter((entry) => entry.startsWith("A")),
          ["A+", "A-", "A+", "A-"],
        );
        assert.ok(
          log.indexOf("B+") < log.lastIndexOf("A+"),
          "B is not queued behind A",
        );
        assert.deepEqual(
          (await typed.deliveries(A, 256)).map((row) => row.event_id).sort(),
          ["a1".repeat(16), "a2".repeat(16)],
        );

        // A subscriber that keeps failing is tried eight times, then dead.
        await deliveries.send({
          subscription_id: C,
          event_id: "c1".repeat(16),
          body,
        });
        const delays: number[] = [];
        for (
          let attempt = 1;
          attempt <= WEBHOOK_QUEUE_MAX_ATTEMPTS;
          attempt++
        ) {
          await due();
          const settled = await queue.run("webhook-deliveries", (batch) => {
            assert.equal(batch.messages[0]!.attempts, attempt);
            return handleWebhookQueue(batch, env, ctx, async () => ({
              status: "failed",
              retryable: true,
              reason: "http-503",
              status_code: 503,
            })) as Promise<void>;
          });
          const [record] = await typed.deliveries(C, 1);
          assert.equal(record!.round, attempt);
          if (attempt < WEBHOOK_QUEUE_MAX_ATTEMPTS) {
            assert.equal(settled.retried, 1);
            assert.equal(record!.state, "pending");
            const { rows } = await control.query(
              "SELECT available_at_ms - floor(extract(epoch FROM clock_timestamp()) * 1000) AS ms FROM jobs.messages",
            );
            delays.push(Math.round(Number(rows[0].ms) / 1000));
          } else {
            assert.equal(settled.acknowledged, 1);
            assert.equal(record!.state, "dead");
            assert.equal(record!.next_attempt_at, null);
          }
        }
        const promised = [1, 2, 3, 4, 5, 6, 7].map((n) =>
          webhookRetryDelaySeconds(n),
        );
        assert.deepEqual(promised, [300, 600, 1200, 2400, 4800, 9600, 19200]);
        delays.forEach((delay, index) =>
          assert.ok(
            Math.abs(delay - promised[index]!) <= 5,
            `attempt ${index + 1}: ${delay}s`,
          ),
        );
        assert.equal(await count("jobs.messages"), 0);
      } finally {
        await queue.close();
      }
    });
  },
);
