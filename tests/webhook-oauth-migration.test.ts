// Migration 0084's move and forwarding trigger, held against the stores that
// read the result: rows the previous image wrote into auth.kv_entries are the
// rows this image reads, before the migration and after it, for every write
// the previous image can make. (tests/webhook-oauth-tables.pg18.ts holds the
// same on PostgreSQL 18 under the previous image's own login.)
import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import { createPgKv } from "../src/pg-kv.ts";
import { createPgOAuthKv } from "../src/pg-oauth-kv.ts";
import { kvWebhookStore } from "../src/webhook-store.ts";
import { createPgWebhookStore } from "../src/webhook-store-pg.ts";
import { deliveryRecordFor } from "../src/webhooks.ts";
import {
  WEBHOOK_OAUTH_MIGRATION,
  migrationText,
  webhookOAuthDb,
} from "./helpers/webhook-oauth-db.ts";

type Row = Record<string, unknown>;
const SUB = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const EVENT = "ab".repeat(16);
const DAY = 86_400;

const subscription = (id: string, extra: Row = {}): Row => ({
  id,
  url: "https://hooks.example.com/mg",
  filters: { kinds: ["subnets"] },
  secret: "s".repeat(64),
  created_at: "2026-11-30T12:00:00.123Z",
  active: true,
  ...extra,
});
const outcome = (
  id: string,
  event = EVENT,
  disposition: "delivered" | "dead" = "dead",
) =>
  deliveryRecordFor({
    subscriptionId: id,
    eventId: event,
    result: { status: "failed", reason: "http-404", status_code: 404 },
    disposition,
    attempts: 1,
    nowIso: "2026-11-30T12:01:00.000Z",
  });

let fixture: Awaited<ReturnType<typeof webhookOAuthDb>> | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

async function previousImage() {
  fixture = await webhookOAuthDb({ migrate: false });
  const control = createPgKv(fixture.runtime, "control");
  const oauth = createPgKv(fixture.runtime, "oauth-provider");
  return {
    fixture,
    control,
    oauth,
    webhooks: kvWebhookStore(control),
    typed: createPgWebhookStore(fixture.runtime),
    typedOAuth: createPgOAuthKv(fixture.runtime),
  };
}
const tableCount = async (table: string) =>
  (
    await fixture!.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table}`,
    )
  ).rows[0]!.n;

describe("the move", () => {
  test("every live row of the five forms is read back as it was written", async () => {
    const old = await previousImage();
    // A delivery is listed before its subscription in key order.
    await old.webhooks.create!(subscription(SUB), 180 * DAY);
    await old.webhooks.recordDelivery!(outcome(SUB), 180 * DAY);
    await old.webhooks.recordDelivery!(
      outcome(SUB, "cd".repeat(16), "delivered"),
      180 * DAY,
    );
    await old.oauth.put("client:c1", JSON.stringify({ clientId: "c1" }));
    await old.oauth.put("grant:rpc-1:g1", JSON.stringify({ id: "g1" }), {
      expirationTtl: 600,
    });
    await old.oauth.put("token:rpc-1:g1:t1", JSON.stringify({ id: "t1" }), {
      expirationTtl: 3600,
    });
    // Left behind: a lapsed row, other forms and other namespaces.
    await old.fixture.db.query(
      "INSERT INTO auth.kv_entries (namespace, key, value, expires_at) VALUES " +
        "('control', convert_to($1, 'UTF8'), convert_to($2, 'UTF8'), 1), " +
        "('oauth-provider', convert_to('client:gone', 'UTF8'), convert_to('{}', 'UTF8'), 1)",
      [`webhooks:sub:${OTHER}`, JSON.stringify(subscription(OTHER))],
    );
    await old.control.put("webhooks:last-dispatched", "e");
    await old.control.put("webhooks:sub:not-a-uuid", "{}");
    await old.oauth.put("enterprise-jti:abc", "1", { expirationTtl: 60 });
    await old.oauth.put("grant:a:b:c", "{}");
    await old.fixture.db.query(
      "INSERT INTO auth.kv_entries (namespace, key, value) VALUES ('oauth-pending', convert_to('client:x', 'UTF8'), convert_to('{}', 'UTF8'))",
    );
    const before = (await old.fixture.db.query("SELECT * FROM auth.kv_entries"))
      .rows;

    await old.fixture.migrate();

    assert.deepEqual(await old.typed.get(SUB), await old.webhooks.get(SUB));
    assert.deepEqual(
      (await old.typed.deliveries(SUB, 256)).sort((a, b) =>
        String(a.event_id).localeCompare(String(b.event_id)),
      ),
      await old.webhooks.deliveries(SUB, 256),
    );
    assert.equal(await old.typed.get(OTHER), null);
    for (const key of ["client:c1", "grant:rpc-1:g1", "token:rpc-1:g1:t1"])
      assert.deepEqual(
        await old.typedOAuth.get(key, "json"),
        await old.oauth.get(key, "json"),
        key,
      );
    assert.equal(await tableCount("app.webhook_subscriptions"), 1);
    assert.equal(await tableCount("app.webhook_deliveries"), 2);
    assert.equal(await tableCount("app.oauth_provider_clients"), 1);
    assert.equal(await tableCount("app.oauth_provider_grants"), 1);
    assert.equal(await tableCount("app.oauth_provider_tokens"), 1);
    // The KV rows are untouched, for the previous image and a revert.
    assert.deepEqual(
      (await old.fixture.db.query("SELECT * FROM auth.kv_entries")).rows,
      before,
    );
    // A delivered outcome stamps its subscription's last delivery.
    assert.equal(
      (
        await old.fixture.db.query<{ stamped: boolean }>(
          "SELECT last_delivered_at = '2026-11-30T12:01:00Z'::timestamptz AS stamped FROM app.webhook_subscriptions",
        )
      ).rows[0]!.stamped,
      true,
    );
  });

  test("a row the tables cannot hold refuses the whole file rather than being lost", async () => {
    const old = await previousImage();
    await old.webhooks.create!(subscription(SUB), DAY);
    await old.oauth.put(
      "client:nul",
      JSON.stringify({ clientId: "nul", clientName: "a\u0000b" }),
    );
    await assert.rejects(
      old.fixture.db.transaction((tx) =>
        tx.exec(migrationText(WEBHOOK_OAUTH_MIGRATION)),
      ),
      /unsupported Unicode escape sequence/,
    );
    assert.equal(
      (
        await old.fixture.db.query<{ t: string | null }>(
          "SELECT to_regclass('app.webhook_subscriptions')::text AS t",
        )
      ).rows[0]!.t,
      null,
    );
  });
});

describe("the forwarding trigger", () => {
  test("every write the previous image makes reaches the tables", async () => {
    const old = await previousImage();
    await old.fixture.migrate();
    await old.webhooks.create!(subscription(SUB), DAY);
    assert.deepEqual(await old.typed.get(SUB), await old.webhooks.get(SUB));
    // Rewritten in place.
    await old.webhooks.create!(
      subscription(SUB, {
        url: "https://hooks.example.com/moved",
        filters: {},
      }),
      DAY,
    );
    assert.deepEqual(await old.typed.get(SUB), await old.webhooks.get(SUB));
    await old.webhooks.recordDelivery!(outcome(SUB), DAY);
    await old.webhooks.recordDelivery!(outcome(SUB, EVENT, "delivered"), DAY);
    assert.deepEqual(
      await old.typed.deliveries(SUB, 256),
      await old.webhooks.deliveries(SUB, 256),
    );
    // An outcome for a subscription the tables do not hold is dropped.
    await old.webhooks.recordDelivery!(outcome(OTHER), DAY);
    assert.deepEqual(await old.typed.deliveries(OTHER, 256), []);
    await old.control.delete(`webhooks:delivery:${SUB}:${EVENT}`);
    assert.deepEqual(await old.typed.deliveries(SUB, 256), []);
    await old.webhooks.recordDelivery!(outcome(SUB), DAY);
    await old.webhooks.delete!(SUB);
    assert.equal(await old.typed.get(SUB), null);
    assert.equal(await tableCount("app.webhook_deliveries"), 0);

    await old.oauth.put("client:c1", '{"v":1}');
    await old.oauth.put("grant:u:g", '{"v":1}', { expirationTtl: 600 });
    await old.oauth.put("token:u:g:t", '{"v":1}', { expirationTtl: 600 });
    await old.oauth.put("token:u:g:t2", '{"v":1}', { expirationTtl: 600 });
    await old.oauth.put("grant:u:g", '{"v":2}');
    for (const key of ["client:c1", "grant:u:g", "token:u:g:t"])
      assert.deepEqual(
        await old.typedOAuth.get(key, "json"),
        await old.oauth.get(key, "json"),
      );
    assert.deepEqual(
      (
        await old.fixture.db.query(
          "SELECT expires_at FROM app.oauth_provider_grants",
        )
      ).rows,
      [{ expires_at: null }],
    );
    await old.oauth.delete("token:u:g:t");
    assert.equal(await old.typedOAuth.get("token:u:g:t"), null);
    // A revoked grant takes the tokens it still had, wherever they came from.
    await old.fixture.db.query(
      "INSERT INTO app.oauth_provider_tokens (user_id, grant_id, token_id, value) VALUES ('u', 'g', 'minted-here', '{}')",
    );
    await old.oauth.delete("grant:u:g");
    assert.equal(await tableCount("app.oauth_provider_tokens"), 0);
    await old.oauth.delete("client:c1");
    assert.equal(await tableCount("app.oauth_provider_clients"), 0);

    // A row whose key moves is removed under its old key.
    await old.oauth.put("client:c2", "{}");
    await old.fixture.db.query(
      "UPDATE auth.kv_entries SET key = convert_to('client:c3', 'UTF8') WHERE key = convert_to('client:c2', 'UTF8')",
    );
    assert.deepEqual(
      (
        await old.fixture.db.query(
          "SELECT client_id FROM app.oauth_provider_clients",
        )
      ).rows,
      [{ client_id: "c3" }],
    );
    await old.fixture.db.query(
      "UPDATE auth.kv_entries SET namespace = 'elsewhere' WHERE key = convert_to('client:c3', 'UTF8')",
    );
    assert.equal(await tableCount("app.oauth_provider_clients"), 0);
    // Other keys reach nothing.
    await old.control.put("webhooks:last-dispatched", "e");
    await old.control.put("feature:x", "1");
    await old.oauth.put("enterprise-jti:x", "1", { expirationTtl: 60 });
    await old.control.delete("feature:x");
    for (const table of [
      "app.webhook_subscriptions",
      "app.oauth_provider_clients",
      "app.oauth_provider_grants",
      "app.oauth_provider_tokens",
    ])
      assert.equal(await tableCount(table), 0, table);
  });

  test("a value the tables cannot hold never fails the previous image's write", async () => {
    const old = await previousImage();
    await old.fixture.migrate();
    await old.oauth.put(
      "client:nul",
      JSON.stringify({ clientId: "nul", clientName: "a\u0000b" }),
    );
    await old.webhooks.create!(subscription(SUB, { secret: "" }), DAY);
    // The previous image's rows are written; the tables refuse what the new
    // image would refuse too.
    assert.notEqual(await old.oauth.get("client:nul", "json"), null);
    assert.notEqual(await old.webhooks.get(SUB), null);
    assert.equal(await tableCount("app.oauth_provider_clients"), 0);
    assert.equal(await tableCount("app.webhook_subscriptions"), 0);
  });

  test("only the trigger functions run as the owner, and no one else may call any of them", async () => {
    const old = await previousImage();
    await old.fixture.migrate();
    const { rows } = await old.fixture.db.query<Row>(
      "SELECT proname, prosecdef, proconfig, proacl::text AS acl FROM pg_proc " +
        "WHERE pronamespace = 'app'::regnamespace ORDER BY proname",
    );
    assert.deepEqual(
      rows.map((row) => [row.proname, row.prosecdef, row.proconfig]),
      [
        ["kv_entries_forward", true, ["search_path=pg_catalog, pg_temp"]],
        ["kv_entries_unwind", true, ["search_path=pg_catalog, pg_temp"]],
        ["kv_forward_delete", false, ["search_path=pg_catalog, pg_temp"]],
        ["kv_forward_put", false, ["search_path=pg_catalog, pg_temp"]],
      ],
    );
    for (const row of rows) assert.doesNotMatch(String(row.acl), /(^|[{,])=X/);
    // A login with the generic table alone writes through it.
    await old.fixture.db.exec(
      "CREATE ROLE previous_image; GRANT USAGE ON SCHEMA auth, app TO previous_image; " +
        "GRANT SELECT, INSERT, UPDATE, DELETE ON auth.kv_entries TO previous_image",
    );
    await old.fixture.db.exec(
      "SET ROLE previous_image; " +
        "INSERT INTO auth.kv_entries (namespace, key, value) VALUES ('oauth-provider', convert_to('client:c', 'UTF8'), convert_to('{}', 'UTF8')); " +
        "RESET ROLE",
    );
    assert.equal(await tableCount("app.oauth_provider_clients"), 1);
    await assert.rejects(
      old.fixture.db.exec(
        "SET ROLE previous_image; SELECT app.kv_forward_put('control', '\\x00', '\\x00', NULL)",
      ),
      /permission denied/,
    );
    await old.fixture.db.exec("RESET ROLE");
  });
});

describe("deletions the new image makes", () => {
  test("leave the KV rows too, so a revert brings back no unsubscribed endpoint or revoked sign-in", async () => {
    const old = await previousImage();
    await old.webhooks.create!(subscription(SUB), DAY);
    await old.webhooks.create!(subscription(OTHER), DAY);
    await old.webhooks.recordDelivery!(outcome(SUB), DAY);
    for (const key of [
      "client:c1",
      "grant:u:g",
      "token:u:g:t1",
      "token:u:g:t2",
    ])
      await old.oauth.put(key, "{}");
    await old.oauth.put("enterprise-jti:x", "1", { expirationTtl: 60 });
    await old.fixture.migrate();

    await old.typed.delete!(SUB);
    assert.equal(await old.webhooks.get(SUB), null);
    assert.notEqual(await old.webhooks.get(OTHER), null);
    // Delivery outcomes are reporting, and stay for their own lapse.
    assert.equal((await old.webhooks.deliveries(SUB, 256)).length, 1);
    await old.typedOAuth.delete("token:u:g:t1");
    assert.equal(await old.oauth.get("token:u:g:t1"), null);
    assert.equal(await old.oauth.get("token:u:g:t2"), "{}");
    // A grant revoked here takes its remaining tokens, both sides.
    await old.typedOAuth.delete("token:u:g:t2");
    await old.typedOAuth.delete("grant:u:g");
    await old.typedOAuth.delete("client:c1");
    assert.deepEqual(
      (await old.oauth.list({ prefix: "" })).keys.map((key) => key.name),
      ["enterprise-jti:x"],
    );
    // A lapsed subscription the cleanup deletes goes the same way.
    await old.fixture.db.query(
      "UPDATE app.webhook_subscriptions SET expires_at = now() - interval '1 day'",
    );
    assert.deepEqual(await old.typed.purgeExpired!(10), {
      subscriptions: 1,
      deliveries: 0,
    });
    assert.equal(await old.webhooks.get(OTHER), null);
  });

  test("a KV row that will not go never fails the deletion here", async () => {
    const old = await previousImage();
    await old.oauth.put("client:c1", "{}");
    await old.fixture.migrate();
    await old.fixture.db.exec(
      "CREATE FUNCTION auth.refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$; " +
        "CREATE TRIGGER refuse BEFORE DELETE ON auth.kv_entries FOR EACH ROW EXECUTE FUNCTION auth.refuse()",
    );
    await old.typedOAuth.delete("client:c1");
    assert.equal(await old.typedOAuth.get("client:c1"), null);
    assert.equal(await old.oauth.get("client:c1"), "{}");
  });
});
