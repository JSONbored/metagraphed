// The OAuth provider's KV on typed tables (src/pg-oauth-kv.ts, migration
// 0082): clients, grants and tokens as rows, every other key on the generic
// namespace, the generic namespace's key, expiry and list contracts kept, and
// the real provider unable to tell the difference.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { afterAll, beforeAll, beforeEach, describe, test } from "vitest";
import { createPgOAuthKv } from "../src/pg-oauth-kv.ts";
import { createPgOAuthProvider } from "../src/pg-oauth-provider.ts";
import type { AppKv } from "../src/app-kv-types.ts";
import {
  authorizeRequest,
  nativeOAuthFixture,
  oauthContext,
  oauthOptions,
  tokenRequest,
  verifier,
} from "./helpers/native-oauth-fixture.ts";
import { webhookOAuthDb } from "./helpers/webhook-oauth-db.ts";

type Row = Record<string, unknown>;
const T0 = Date.parse("2026-11-30T12:00:00Z");
const S0 = T0 / 1000;

let fixture: Awaited<ReturnType<typeof webhookOAuthDb>>;
let clock = T0;
let kv: AppKv;
beforeAll(async () => {
  fixture = await webhookOAuthDb();
});
beforeEach(async () => {
  clock = T0;
  await fixture.db.exec(
    "TRUNCATE auth.kv_entries, app.oauth_provider_clients, app.oauth_provider_grants, app.oauth_provider_tokens",
  );
  kv = createPgOAuthKv(fixture.runtime, { now: () => clock });
});
afterAll(async () => {
  await fixture.close();
});

async function rows(table: string) {
  return (await fixture.db.query<Row>(`SELECT * FROM ${table} ORDER BY 1, 2`))
    .rows;
}
async function genericKeys() {
  return (
    await fixture.db.query<{ key: string }>(
      "SELECT convert_from(key, 'UTF8') AS key FROM auth.kv_entries ORDER BY key",
    )
  ).rows.map((row) => row.key);
}

describe("keys land in their own tables", () => {
  test("a client, a grant and a token are rows; any other key stays generic", async () => {
    await kv.put("client:c1", JSON.stringify({ clientId: "c1" }));
    await kv.put("grant:rpc-7:g1", JSON.stringify({ id: "g1" }), {
      expirationTtl: 600,
    });
    await kv.put("token:rpc-7:g1:t1", JSON.stringify({ id: "t1" }), {
      expiration: S0 + 3600,
    });
    await kv.put("enterprise-jti:abc", "1", { expirationTtl: 60 });
    assert.deepEqual(await rows("app.oauth_provider_clients"), [
      { client_id: "c1", value: { clientId: "c1" }, expires_at: null },
    ]);
    const [grant] = await rows("app.oauth_provider_grants");
    assert.equal(grant!.user_id, "rpc-7");
    assert.equal(grant!.grant_id, "g1");
    assert.equal((grant!.expires_at as Date).getTime(), T0 + 600_000);
    const [token] = await rows("app.oauth_provider_tokens");
    assert.deepEqual(
      [token!.user_id, token!.grant_id, token!.token_id],
      ["rpc-7", "g1", "t1"],
    );
    assert.deepEqual(await genericKeys(), ["enterprise-jti:abc"]);
    assert.equal(await kv.get("enterprise-jti:abc"), "1");
    // A metadata-document client id is the whole rest of the key.
    await kv.put("client:https://client.example/a:b", "{}");
    assert.equal(await kv.get("client:https://client.example/a:b"), "{}");
  });

  test("a value reads back in every representation, as jsonb renders it", async () => {
    await kv.put("grant:u:g", '{"b":1,  "a":[true]}');
    assert.equal(await kv.get("grant:u:g"), '{"a": [true], "b": 1}');
    assert.equal(await kv.get("grant:u:g", "text"), '{"a": [true], "b": 1}');
    assert.deepEqual(await kv.get("grant:u:g", "json"), { a: [true], b: 1 });
    assert.deepEqual(await kv.get("grant:u:g", { type: "json" }), {
      a: [true],
      b: 1,
    });
    const buffer = await kv.get("grant:u:g", "arrayBuffer");
    assert.equal(
      Buffer.from(buffer!).toString("utf8"),
      '{"a": [true], "b": 1}',
    );
    const stream = await kv.get("grant:u:g", "stream");
    assert.equal(await new Response(stream).text(), '{"a": [true], "b": 1}');
    await assert.rejects(
      kv.get("grant:u:g", "blob" as "text"),
      /Unsupported KV representation/,
    );
    assert.equal(await kv.get("grant:u:missing"), null);
  });

  test("a key no table could hold is absent, refused on write, and ignored on delete", async () => {
    for (const key of [
      "client:",
      "grant:u",
      "grant:u:",
      "grant::g",
      "grant:u:g:x",
      "token:u:g",
      "token::g:t",
      "token:u:g:t:x",
      "client:\u0000",
      "grant:u\u0000:g",
      "token:u:g:t\u0000",
    ]) {
      assert.equal(await kv.get(key, "json"), null, key);
      assert.equal(await kv.consume!(key), null, key);
      await kv.delete(key);
      await assert.rejects(
        kv.put(key, "{}"),
        /names no client, grant or token/,
        key,
      );
    }
    await assert.rejects(
      kv.get("grant:u", "blob" as "text"),
      /Unsupported KV representation/,
    );
    assert.deepEqual(await genericKeys(), []);
  });

  test("the generic namespace's key contract holds for every key", async () => {
    for (const operation of [
      () => kv.get(""),
      () => kv.get("client:" + "x".repeat(506)),
      () => kv.put("grant:u:\ud800", "{}"),
      () => kv.delete("token:" + "é".repeat(300)),
      () => kv.consume!(""),
    ])
      await assert.rejects(operation(), /UTF-8 contract/);
    await assert.rejects(kv.get(7 as unknown as string), /must be text/);
    // The longest key a table can hold is the longest key KV could.
    const longest = "client:" + "x".repeat(505);
    await kv.put(longest, "{}");
    assert.equal(await kv.get(longest), "{}");
  });

  test("a typed write takes JSON text, no metadata, and the generic expiry rules", async () => {
    await assert.rejects(
      kv.put("client:c", new Uint8Array([123, 125])),
      /JSON text/,
    );
    await assert.rejects(
      kv.put("client:c", "{}", { metadata: { a: 1 } }),
      /no metadata/,
    );
    await assert.rejects(
      kv.put("client:c", "{}", { expiration: S0 + 100, expirationTtl: 100 }),
      /mutually exclusive/,
    );
    for (const expirationTtl of [59, 60.5])
      await assert.rejects(
        kv.put("client:c", "{}", { expirationTtl }),
        /at least 60 whole seconds/,
      );
    for (const expiration of [S0, S0 - 1, S0 + 0.5])
      await assert.rejects(
        kv.put("client:c", "{}", { expiration }),
        /future second/,
      );
    await assert.rejects(kv.put("client:c", "[1]"), /check constraint/);
    await assert.rejects(kv.put("client:c", "not json"), /json/i);
    // A put without an expiry clears the one it had, as KV does.
    await kv.put("client:c", "{}", { expirationTtl: 60 });
    await kv.put("client:c", '{"v":2}');
    assert.deepEqual(await rows("app.oauth_provider_clients"), [
      { client_id: "c", value: { v: 2 }, expires_at: null },
    ]);
    // Generic keys keep their own rules, including metadata.
    await kv.put("other:k", "v", { metadata: { a: 1 } });
    assert.deepEqual((await kv.list({ prefix: "other:" })).keys, [
      { name: "other:k", metadata: { a: 1 } },
    ]);
  });

  test("an expired row is absent to get, list and consume, and consume leaves it", async () => {
    await kv.put("token:u:g:t", '{"id":"t"}', { expirationTtl: 60 });
    await kv.put("token:u:g:forever", '{"id":"f"}');
    clock += 60_000;
    assert.equal(await kv.get("token:u:g:t"), null);
    assert.deepEqual(
      (await kv.list({ prefix: "token:u:g:" })).keys.map((key) => key.name),
      ["token:u:g:forever"],
    );
    assert.equal(await kv.consume!("token:u:g:t"), null);
    assert.equal((await rows("app.oauth_provider_tokens")).length, 2);
    clock = T0;
    assert.equal(await kv.consume!("token:u:g:t"), '{"id": "t"}');
    assert.equal(await kv.consume!("token:u:g:t"), null);
    assert.equal(await kv.consume!("token:u:g:missing"), null);
    await kv.put("pending:k", "v");
    assert.equal(await kv.consume!("pending:k"), "v");
    assert.equal(await kv.consume!("pending:k"), null);
  });

  test("delete removes exactly its row", async () => {
    await kv.put("grant:u:g1", "{}");
    await kv.put("grant:u:g2", "{}");
    await kv.put("other:k", "v");
    await kv.delete("grant:u:g1");
    await kv.delete("other:k");
    assert.deepEqual(
      (await rows("app.oauth_provider_grants")).map((row) => row.grant_id),
      ["g2"],
    );
    assert.deepEqual(await genericKeys(), []);
  });
});

describe("lists walk one family in key order", () => {
  beforeEach(async () => {
    for (const key of [
      "client:a",
      "client:b",
      "client:c",
      "grant:rpc-1:g1",
      "grant:rpc-1:g2",
      "grant:rpc-10:g1",
      "grant:7:g9",
      "token:rpc-1:g1:t1",
      "token:rpc-1:g1:t2",
      "token:rpc-1:g2:t1",
      "token:7:g9:t1",
    ])
      await kv.put(key, "{}");
    await kv.put("grant:rpc-2:g1", "{}", { expiration: S0 + 3600 });
  });
  const names = async (settings: Parameters<AppKv["list"]>[0]) =>
    (await kv.list(settings)).keys.map((key) => key.name);

  test("every prefix the provider lists, and any narrower one", async () => {
    assert.deepEqual(await names({ prefix: "client:" }), [
      "client:a",
      "client:b",
      "client:c",
    ]);
    assert.deepEqual(await names({ prefix: "client:b" }), ["client:b"]);
    assert.deepEqual(await names({ prefix: "grant:" }), [
      "grant:7:g9",
      "grant:rpc-1:g1",
      "grant:rpc-1:g2",
      "grant:rpc-10:g1",
      "grant:rpc-2:g1",
    ]);
    assert.deepEqual(await names({ prefix: "grant:rpc-1:" }), [
      "grant:rpc-1:g1",
      "grant:rpc-1:g2",
    ]);
    assert.deepEqual(await names({ prefix: "grant:rpc-1" }), [
      "grant:rpc-1:g1",
      "grant:rpc-1:g2",
      "grant:rpc-10:g1",
    ]);
    assert.deepEqual(await names({ prefix: "grant:rpc-1:g2" }), [
      "grant:rpc-1:g2",
    ]);
    assert.deepEqual(await names({ prefix: "grant:rpc-1:g2:" }), []);
    assert.deepEqual(await names({ prefix: "grant:rpc-1\u0000" }), []);
    assert.deepEqual(await names({ prefix: "token:rpc-1:g1:" }), [
      "token:rpc-1:g1:t1",
      "token:rpc-1:g1:t2",
    ]);
    assert.deepEqual(await names({ prefix: "token:" }), [
      "token:7:g9:t1",
      "token:rpc-1:g1:t1",
      "token:rpc-1:g1:t2",
      "token:rpc-1:g2:t1",
    ]);
    const [expiring] = (await kv.list({ prefix: "grant:rpc-2:" })).keys;
    assert.deepEqual(expiring, {
      name: "grant:rpc-2:g1",
      expiration: S0 + 3600,
    });
  });

  test("a cursor resumes after the last key it named, and only for its own list", async () => {
    const first = await kv.list({ prefix: "grant:", limit: 2 });
    assert.equal(first.list_complete, false);
    assert.deepEqual(
      first.keys.map((key) => key.name),
      ["grant:7:g9", "grant:rpc-1:g1"],
    );
    const second = await kv.list({
      prefix: "grant:",
      limit: 2,
      cursor: first.cursor,
    });
    assert.deepEqual(
      second.keys.map((key) => key.name),
      ["grant:rpc-1:g2", "grant:rpc-10:g1"],
    );
    const third = await kv.list({
      prefix: "grant:",
      limit: 2,
      cursor: second.cursor,
    });
    assert.deepEqual(
      third.keys.map((key) => key.name),
      ["grant:rpc-2:g1"],
    );
    assert.equal(third.list_complete, true);
    assert.equal("cursor" in third, false);
    await assert.rejects(
      kv.list({ prefix: "grant:rpc-1:", cursor: first.cursor }),
      /scope differs/,
    );
    await assert.rejects(
      kv.list({ prefix: "token:", cursor: first.cursor }),
      /scope differs/,
    );
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const cursor of [
      "x".repeat(8193),
      "not base64url!",
      "YR",
      Buffer.from("not json").toString("base64url"),
    ])
      await assert.rejects(
        kv.list({ prefix: "grant:", cursor }),
        /Invalid KV cursor/,
      );
    for (const cursor of [
      encode({}),
      encode([1, "grant:", "grant:"]),
      encode([2, "grant:", "grant:", ["a", "b"]]),
      encode([1, "grant:", "grant:", "a:b"]),
      encode([1, "grant:", "grant:", ["a"]]),
      encode([1, "grant:", "grant:", ["a", 7]]),
    ])
      await assert.rejects(
        kv.list({ prefix: "grant:", cursor }),
        /scope differs/,
      );
  });

  test("limits, spanning prefixes and other families are refused or passed on", async () => {
    for (const limit of [0, 1001, 1.5])
      await assert.rejects(
        kv.list({ prefix: "client:", limit }),
        /Invalid KV list limit/,
      );
    for (const prefix of ["", "c", "grant", "tok", null, undefined])
      await assert.rejects(
        kv.list(prefix === undefined ? {} : { prefix }),
        /spans more than one key family/,
      );
    await assert.rejects(kv.list(), /spans more than one key family/);
    await assert.rejects(
      kv.list({ prefix: 7 as unknown as string }),
      /must be text/,
    );
    await kv.put("enterprise-jti:x", "1", { expirationTtl: 120 });
    assert.deepEqual(await names({ prefix: "enterprise-jti:" }), [
      "enterprise-jti:x",
    ]);
  });
});

describe("the real provider on the typed tables", () => {
  let native: Awaited<ReturnType<typeof nativeOAuthFixture>>;
  beforeAll(async () => {
    native = await nativeOAuthFixture();
  });
  afterAll(async () => {
    await native?.close();
  });

  test("registration, consent, exchange, refresh, listing, revocation and purge", async () => {
    const provider = createPgOAuthProvider(
      fixture.runtime,
      native.module,
      oauthOptions,
    );
    const helpers = provider.helpers({});
    const registered = await provider.fetch(
      new Request("https://server.example/oauth/register", {
        method: "POST",
        body: JSON.stringify({
          client_name: "fixture",
          redirect_uris: ["https://client.example/callback"],
          token_endpoint_auth_method: "none",
        }),
      }),
      {},
      oauthContext,
    );
    assert.equal(registered.status, 201);
    const clientId = ((await registered.json()) as { client_id: string })
      .client_id;
    const signIn = async (revokeExistingGrants?: boolean) => {
      const request = await helpers.parseAuthRequest(
        authorizeRequest(clientId),
      );
      const { redirectTo } = await helpers.completeAuthorization({
        request,
        userId: "rpc-7",
        scope: ["profile"],
        props: { accountId: 7 },
        metadata: { label: "fixture" },
        ...(revokeExistingGrants === undefined ? {} : { revokeExistingGrants }),
      });
      const exchanged = await provider.fetch(
        tokenRequest({
          grant_type: "authorization_code",
          client_id: clientId,
          code: new URL(redirectTo).searchParams.get("code")!,
          code_verifier: verifier,
          redirect_uri: "https://client.example/callback",
        }),
        {},
        oauthContext,
      );
      assert.equal(exchanged.status, 200);
      return (await exchanged.json()) as {
        access_token: string;
        refresh_token: string;
      };
    };
    const bearer = (token: string) =>
      provider.fetch(
        new Request("https://server.example/mcp", {
          headers: { authorization: `Bearer ${token}` },
        }),
        {},
        oauthContext,
      );

    const first = await signIn(false);
    assert.deepEqual(await (await bearer(first.access_token)).json(), {
      accountId: 7,
    });
    const refreshed = await provider.fetch(
      tokenRequest({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: first.refresh_token,
      }),
      {},
      oauthContext,
    );
    assert.equal(refreshed.status, 200);
    const second = await signIn(false);
    assert.equal((await helpers.listUserGrants("rpc-7")).items.length, 2);
    assert.deepEqual(
      (await helpers.listClients()).items.map((client) => client.clientId),
      [clientId],
    );
    // The consent's offer to sign the client's other sessions out.
    const third = await signIn(true);
    assert.equal((await helpers.listUserGrants("rpc-7")).items.length, 1);
    assert.equal((await bearer(first.access_token)).status, 401);
    assert.equal((await bearer(second.access_token)).status, 401);
    assert.equal((await bearer(third.access_token)).status, 200);
    // Nothing of these forms reached the generic namespace.
    assert.deepEqual(await genericKeys(), []);
    const [grant] = (await helpers.listUserGrants("rpc-7")).items;
    await helpers.revokeGrant(grant!.id, "rpc-7");
    assert.equal((await bearer(third.access_token)).status, 401);
    assert.equal((await rows("app.oauth_provider_tokens")).length, 0);
    // A token whose grant is gone is found and purged.
    await fixture.db.query(
      "INSERT INTO app.oauth_provider_tokens (user_id, grant_id, token_id, value) VALUES ('rpc-7', 'gone', 'orphan', $1)",
      [JSON.stringify({ userId: "rpc-7", grantId: "gone", id: "orphan" })],
    );
    const purged = await helpers.purgeExpiredData();
    assert.equal(purged.done, true);
    assert.equal(purged.tokensPurged, 1);
    await helpers.deleteClient(clientId);
    assert.equal(await helpers.lookupClient(clientId), null);
  });
});
