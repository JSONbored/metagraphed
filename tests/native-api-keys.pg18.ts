// API keys end to end on PostgreSQL 18 (migration 0066): a key minted through
// a wallet session answers on /api/v1, opens an MCP session that lists every
// tool, and is refused once revoked -- through the complete native
// environment, with every migration applied and no outbound request at all.
// The store's own limit, digest and revocation rules are then held against
// the real engine under concurrent mints.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { Client, Pool, type PoolConfig } from "pg";
import { getPublicKey, secretFromSeed, sign } from "@scure/sr25519";
import { createNativeEnvironment } from "../src/native-environment.ts";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createPgAccountApiKeys } from "../src/account-api-keys-pg.ts";
import {
  ACCOUNT_API_KEY_LIMIT,
  parseAccountApiKey,
} from "../src/account-api-keys.ts";
import { API_KEY_REFUSAL_MESSAGES } from "../src/api-key-validation.ts";
import { listToolDefinitions } from "../src/mcp-server.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { nativeEnvironmentFixture } from "./helpers/native-environment-fixture.ts";
import { nativeOAuthFixture } from "./helpers/native-oauth-fixture.ts";
import {
  migrationStatements,
  nonTransactional,
} from "./helpers/migration-sql.ts";
import { pg18Applies, pg18FixtureUrl } from "./helpers/pg18-fixture.ts";

const url = pg18FixtureUrl();
const database = "native_api_keys_" + randomUUID().replaceAll("-", "");
const target = new URL(url);
target.pathname = "/" + database;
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
let created = false;
let directory = "";
let oauth: Awaited<ReturnType<typeof nativeOAuthFixture>>;
let outbound = 0;
const originalFetch = globalThis.fetch;
const applications: Awaited<ReturnType<typeof createNativeEnvironment>>[] = [];
const poolFactory = (config: PoolConfig) => new Pool(config);

function options() {
  return nativeEnvironmentFixture(
    target.toString(),
    url.username,
    { assets: join(directory, "assets"), archive: join(directory, "archive") },
    oauth.module,
  );
}

function json(body: object, headers: Record<string, string> = {}) {
  return {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

function mcp(headers: Record<string, string>, body: object) {
  return json(body, {
    accept: "application/json, text/event-stream",
    ...headers,
  });
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "fixture", version: "1" },
  },
};

/** The router's success envelope's payload, as the dashboard reads it. */
async function data<T>(response: Response): Promise<T> {
  return ((await response.json()) as { data: T }).data;
}

/** A JSON-RPC answer, whether it came as JSON or as one SSE message. */
async function rpcAnswer(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!(response.headers.get("content-type") ?? "").includes("event-stream"))
    return JSON.parse(text) as Record<string, unknown>;
  const data = text
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  return JSON.parse(data.at(-1)!) as Record<string, unknown>;
}

describe(
  "API keys in the application's own database",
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
      const root = new URL("../migrations/postgres/", import.meta.url);
      for (const file of readdirSync(root).filter(pg18Applies).sort()) {
        const text = readFileSync(new URL(file, root), "utf8");
        if (nonTransactional(text)) {
          for (const statement of migrationStatements(text))
            await control.query(statement);
          continue;
        }
        await control.query("BEGIN");
        try {
          if (file === "0019_raw_capture_activate.sql")
            await control.query(
              "INSERT INTO app.raw_capture_budget(id) VALUES(1)",
            );
          await control.query(text);
          await control.query("COMMIT");
        } catch (error) {
          await control.query("ROLLBACK");
          throw error;
        }
      }
      directory = await mkdtemp(join(tmpdir(), "native-api-keys-"));
      await mkdir(join(directory, "assets"), { mode: 0o700 });
      await mkdir(join(directory, "archive"), { mode: 0o700 });
      // The static asset tree refuses to start empty.
      await writeFile(
        join(directory, "assets", "fixture.txt"),
        "native fixture\n",
        { mode: 0o600 },
      );
      oauth = await nativeOAuthFixture();
      // No SaaS in the request path: any outbound request fails the suite.
      globalThis.fetch = async () => {
        outbound++;
        throw new Error("API keys must not make outbound requests");
      };
    });
    afterEach(async () => {
      for (const application of applications.splice(0))
        await application.close();
    });
    after(async () => {
      globalThis.fetch = originalFetch;
      if (oauth) await oauth.close();
      if (directory) await rm(directory, { recursive: true, force: true });
      await control.end();
      if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.end();
    });

    it("a dashboard-minted key answers on /api/v1, opens MCP with every tool, and is refused once revoked", async () => {
      // The fixture server admits twelve connections in all.
      const requested = options();
      requested.postgres.maxConnections = 5;
      const application = await createNativeEnvironment(requested, poolFactory);
      applications.push(application);
      const call = (path: string, init: RequestInit = {}) =>
        application.fetch(new Request(`https://fixture.example${path}`, init));

      // The dashboard's sign-in: a wallet signs the challenge it is given.
      const secretKey = secretFromSeed(
        Uint8Array.from({ length: 32 }, (_, index) => index + 7),
      );
      const ss58 = encodeAccountId32(getPublicKey(secretKey))!;
      const challenge = await call(
        "/api/v1/auth/wallet/challenge",
        json({ ss58 }),
      );
      assert.equal(challenge.status, 200, await challenge.clone().text());
      const { message } = await data<{ message: string }>(challenge);
      const signature = Buffer.from(
        sign(secretKey, new TextEncoder().encode(message)),
      ).toString("hex");
      const verified = await call(
        "/api/v1/auth/wallet/verify",
        json({ ss58, signature }),
      );
      assert.equal(verified.status, 200, await verified.clone().text());
      const { session_token } = await data<{ session_token: string }>(verified);
      const session = { authorization: `Bearer ${session_token}` };

      // The dashboard's mint.
      const minted = await call("/api/v1/keys", {
        method: "POST",
        headers: session,
      });
      assert.equal(minted.status, 201, await minted.clone().text());
      const { key, key_id: keyId } = await data<{
        key: string;
        key_id: string;
      }>(minted);
      const parts = parseAccountApiKey(key);
      assert.ok(parts, "a key in the store's form");
      assert.equal(parts.keyId, keyId);

      // Only the secret's digest is stored, with the key's owner and scope.
      const stored = await control.query(
        "SELECT k.prefix, encode(k.secret_sha256, 'hex') AS digest, k.scopes, " +
          "k.last_used_at, k.revoked_at, a.ss58 " +
          "FROM app.account_api_keys k " +
          "JOIN app.users a ON a.kind = k.account_kind AND a.id = k.account_id",
      );
      assert.equal(stored.rowCount, 1);
      const row = stored.rows[0];
      assert.equal(row.prefix, keyId);
      assert.equal(
        row.digest,
        createHash("sha256").update(parts.secret).digest("hex"),
      );
      assert.deepEqual(row.scopes, ["api:read"]);
      assert.equal(row.ss58, ss58);
      assert.equal(row.last_used_at, null);
      assert.equal(row.revoked_at, null);

      const listed = await data<{
        keys: { key_id: string; revocation_state: string }[];
      }>(await call("/api/v1/keys", { headers: session }));
      assert.deepEqual(
        listed.keys.map((k) => [k.key_id, k.revocation_state]),
        [[keyId, "active"]],
      );
      assert.ok(!JSON.stringify(listed).includes(key));

      // REST answers the key.
      const keyed = { authorization: `Bearer ${key}` };
      const health = await call("/api/v1/health", { headers: keyed });
      assert.equal(health.status, 200, await health.clone().text());
      await health.text();
      assert.notEqual(
        (
          await control.query(
            "SELECT last_used_at FROM app.account_api_keys WHERE prefix = $1",
            [keyId],
          )
        ).rows[0].last_used_at,
        null,
        "a key that verified carries its last use",
      );

      // MCP opens a session on the key. Its default listing is the discovery
      // profile, which reaches every tool through search_tools and
      // invoke_tool; ?catalog=full lists every tool by name.
      const initialized = await call("/mcp", mcp(keyed, INITIALIZE));
      assert.equal(initialized.status, 200, await initialized.clone().text());
      const sessionId = initialized.headers.get("mcp-session-id");
      const opened = await rpcAnswer(initialized);
      assert.ok(opened.result, JSON.stringify(opened));
      const sessionHeaders = {
        ...keyed,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      };
      for (const [path, profile] of [
        ["/mcp", "discovery"],
        ["/mcp?catalog=full", "full"],
      ] as const) {
        const tools = await call(
          path,
          mcp(sessionHeaders, { jsonrpc: "2.0", id: 2, method: "tools/list" }),
        );
        assert.equal(tools.status, 200, await tools.clone().text());
        const listing = (await rpcAnswer(tools)) as {
          result: { tools: { name: string }[] };
        };
        assert.deepEqual(
          listing.result.tools.map((tool) => tool.name).sort(),
          listToolDefinitions(profile)
            .map((tool) => tool.name)
            .sort(),
          path,
        );
      }
      assert.ok(listToolDefinitions("full").length > 100);

      // Revoked through the dashboard: refused on its next request, on every
      // surface, with the reason.
      const revoked = await call(`/api/v1/keys/${keyId}`, {
        method: "DELETE",
        headers: session,
      });
      assert.equal(revoked.status, 200, await revoked.clone().text());
      await revoked.text();
      for (const [path, init] of [
        ["/api/v1/health", { headers: keyed }],
        ["/mcp", mcp(keyed, INITIALIZE)],
      ] as const) {
        const refused = await call(path, init);
        assert.equal(refused.status, 401, path);
        assert.equal(refused.headers.get("x-api-key-refusal"), "key_revoked");
        assert.ok(
          (await refused.text()).includes(API_KEY_REFUSAL_MESSAGES.key_revoked),
        );
      }

      // A forged secret under a real prefix is no key, and a key in an older
      // form meets only the placeholder root key, which verifies nothing.
      for (const [credential, code] of [
        [`mg_${keyId}_${"0".repeat(64)}`, "invalid_key"],
        [`mg_${"A".repeat(43)}`, "key_verifier_unconfigured"],
      ] as const) {
        const refused = await call("/api/v1/health", {
          headers: { authorization: `Bearer ${credential}` },
        });
        assert.equal(refused.status, 401, credential);
        assert.equal(refused.headers.get("x-api-key-refusal"), code);
        await refused.text();
      }
      assert.equal(outbound, 0);
    });

    it("the store holds an account to its live-key limit under concurrent mints, and verifies by digest, scope and owner", async () => {
      // Four mints at once, within the fixture server's twelve connections.
      const RACERS = 4;
      const runtime = createPgStoreRuntime({
        connectionString: target.toString(),
        maxConnections: RACERS,
        connectionTimeoutMillis: 2000,
        idleTimeoutMillis: 1000,
        statementTimeoutMillis: 5000,
        onIdleError() {},
      });
      try {
        const account = Number(
          (
            await control.query(
              "INSERT INTO app.users(kind, id, ss58, created_at) " +
                "VALUES ('rpc', nextval('app.rpc_accounts_id_seq'), 'fixture-limit', now()) RETURNING id",
            )
          ).rows[0].id,
        );
        const store = createPgAccountApiKeys(runtime);
        // Two places left under the limit, four mints racing for them: the
        // account row's lock lets exactly two through.
        const earlier = [];
        for (let index = 0; index < ACCOUNT_API_KEY_LIMIT - 2; index += 1)
          earlier.push(await store.mint(account));
        assert.ok(earlier.every((result) => result.ok));
        const results = await Promise.all(
          Array.from({ length: RACERS }, () => store.mint(account)),
        );
        assert.equal(results.filter((result) => result.ok).length, 2);
        assert.equal(
          results.filter((result) => !result.ok && result.reason === "limit")
            .length,
          RACERS - 2,
        );
        const minted = [...earlier, ...results].filter((result) => result.ok);
        assert.equal(minted.length, ACCOUNT_API_KEY_LIMIT);
        assert.deepEqual(await store.mint(account + 1000), {
          ok: false,
          reason: "no_account",
        });

        const [first, second] = minted as Extract<
          (typeof minted)[number],
          { ok: true }
        >[];
        const parts = parseAccountApiKey(first!.key)!;
        assert.deepEqual(await store.authenticate(parts), {
          status: "valid",
          keyId: parts.keyId,
          accountId: account,
          tier: "free",
        });
        // The account's tier is read live, so a promotion moves the key.
        await control.query(
          "UPDATE app.users SET tier = 'paid' WHERE kind = 'rpc' AND id = $1",
          [account],
        );
        assert.equal(
          ((await store.authenticate(parts)) as { tier: string }).tier,
          "paid",
        );
        assert.deepEqual(
          await store.authenticate({ ...parts, secret: "0".repeat(64) }),
          { status: "invalid" },
        );
        assert.deepEqual(
          await store.authenticate({
            keyId: "ffffffffffffffff",
            secret: parts.secret,
          }),
          { status: "invalid" },
        );

        // Revocation is the owner's, final, and frees a place under the limit.
        assert.equal(await store.revoke(account + 1000, parts.keyId), false);
        assert.equal(await store.revoke(account, parts.keyId), true);
        assert.deepEqual(await store.authenticate(parts), {
          status: "revoked",
        });
        assert.equal(await store.revoke(account, parts.keyId), true);
        assert.ok((await store.mint(account)).ok);
        assert.deepEqual(await store.mint(account), {
          ok: false,
          reason: "limit",
        });
        const listed = await store.list(account);
        assert.equal(listed.length, ACCOUNT_API_KEY_LIMIT + 1);
        assert.equal(listed.filter((key) => key.revokedAt !== null).length, 1);

        // A key without the API's scope is no key of the API.
        const other = parseAccountApiKey(second!.key)!;
        await control.query(
          "UPDATE app.account_api_keys SET scopes = ARRAY['other:read'] WHERE prefix = $1",
          [other.keyId],
        );
        assert.deepEqual(await store.authenticate(other), {
          status: "invalid",
        });

        // The table refuses what the store would never write.
        for (const [statement, values] of [
          [
            "INSERT INTO app.account_api_keys(prefix, secret_sha256, account_id, scopes) VALUES ('NOT-HEX', decode(repeat('00', 32), 'hex'), $1, ARRAY['api:read'])",
            [account],
          ],
          [
            "INSERT INTO app.account_api_keys(prefix, secret_sha256, account_id, scopes) VALUES ('0000000000000000', decode('00', 'hex'), $1, ARRAY['api:read'])",
            [account],
          ],
          [
            "INSERT INTO app.account_api_keys(prefix, secret_sha256, account_id, scopes) VALUES ('0000000000000000', decode(repeat('00', 32), 'hex'), $1, ARRAY[]::text[])",
            [account],
          ],
          [
            "INSERT INTO app.account_api_keys(prefix, secret_sha256, account_id, scopes) VALUES ('0000000000000000', decode(repeat('00', 32), 'hex'), $1, ARRAY['api:read'])",
            [account + 1000],
          ],
        ] as const)
          await assert.rejects(control.query(statement, [...values]));

        // A deleted account takes its keys with it.
        await control.query(
          "DELETE FROM app.users WHERE kind = 'rpc' AND id = $1",
          [account],
        );
        assert.equal(
          (
            await control.query(
              "SELECT count(*)::int AS n FROM app.account_api_keys WHERE account_id = $1",
              [account],
            )
          ).rows[0].n,
          0,
        );
      } finally {
        await runtime.close();
      }
    });
  },
);
