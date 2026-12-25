// Migration 0082 on PostgreSQL 18: chain alerts, their delivery log, push
// subscriptions and RPC usage move onto typed tables in place, and the
// previous image keeps writing the old ones while the new tables stay complete.
//
//   * Old-shape rows, as the previous image left them, are moved exactly.
//   * The previous image's own statements, run as a role granted only the old
//     tables, land in the new ones through the triggers -- the role holds no
//     grant on a new table at any point, as during a rollout.
//   * Ids from either image never collide.
//   * The routes, on the native producer store over the typed tables, answer
//     the JSON they always have.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import worker from "../workers/data-api.ts";
import { scopedSource } from "../src/native-api-process.ts";
import { unansweredAlertTriggers } from "../src/alert-state-pg.ts";
import { NATIVE_SOURCE_RELATIONS } from "../src/native-source-manifest.ts";
import { createPgProducerBindings } from "../src/pg-producer-store.ts";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createTriggerToken } from "../src/wallet-auth.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import type { Row } from "./row-type.ts";

const MIGRATION = "0082_alerts_push_rpc_usage.sql";
const url = pg18FixtureUrl();
const suffix = randomUUID().replaceAll("-", "");
const database = "alert_state_" + suffix;
const previous = "previous_image_" + suffix;
const target = new URL(url);
target.pathname = "/" + database;
const clientOptions = {
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
};
const admin = new Client({
  connectionString: url.toString(),
  ...clientOptions,
});
const control = new Client({
  connectionString: target.toString(),
  ...clientOptions,
});
// The previous image's session: the old tables' grants and nothing else.
const old = new Client({
  connectionString: target.toString(),
  ...clientOptions,
});
const runtime = createPgStoreRuntime({
  connectionString: target.toString(),
  maxConnections: 2,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 1000,
  statementTimeoutMillis: 5000,
  onIdleError() {},
});
let created = false;
let roleCreated = false;

const SS58 = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const base64Url = (bytes: number[]) => Buffer.from(bytes).toString("base64url");
const P256DH = base64Url([4, ...Array.from({ length: 64 }, (_, i) => i + 1)]);
const AUTH = base64Url(Array.from({ length: 16 }, (_, i) => 200 + i));
const NOW = Date.now();
const DAY = 86400000;
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

function migration(name: string) {
  return readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
}

/** One transaction per file, as the deployment applies them. */
async function apply(name: string) {
  await control.query("BEGIN");
  try {
    await control.query(migration(name));
    await control.query("COMMIT");
  } catch (error) {
    await control.query("ROLLBACK");
    throw error;
  }
}

async function rows(sql: string, values: unknown[] = []) {
  return (await control.query(sql, values)).rows;
}

describe(
  "alerts, push and RPC usage on typed tables",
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
      // The old tables as the native bootstrap built them.
      for (const name of [
        "0000_source_metadata.sql",
        "0010_account_state.sql",
        "0011_account_state_activate.sql",
        "0038_rpc_usage.sql",
        "0042_rpc_usage_archive.sql",
        "0043_rpc_usage_archive_prune.sql",
      ])
        await apply(name);

      // Rows as the previous image wrote them. Ids come from the old identity:
      // four triggers, the fourth deleted, so the old sequence has given out an
      // id no row holds.
      const trigger = `INSERT INTO app.chain_alert_triggers (owner_token, name,
      table_filter, netuid, event_kind, account, min_amount_tao, condition,
      channel, destination, active, created_at, updated_at, last_matched_at,
      match_count, owner_ss58) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`;
      await control.query(trigger, [
        "token-one",
        "big stake",
        '["account_events","chain_events"]',
        7,
        "StakeAdded",
        SS58,
        0.1,
        '{"metric":"subnet_alpha_price_rank","operator":"lt","threshold":3}',
        "webhook",
        "https://hooks.example/x",
        true,
        1785000000000,
        1785000001000,
        1785000002000,
        4,
        null,
      ]);
      // The array literal an earlier writer stored by mistake.
      await control.query(trigger, [
        "token-two",
        null,
        '{"account_events"}',
        null,
        null,
        null,
        12.5,
        null,
        "email",
        "a@b.com",
        false,
        1785000003000,
        1785000003000,
        null,
        0,
        SS58,
      ]);
      await control.query(trigger, [
        "token-three",
        null,
        "not json",
        3,
        null,
        null,
        1e-10,
        "null",
        "telegram",
        "12345",
        true,
        1785000004000,
        1785000004000,
        null,
        0,
        null,
      ]);
      await control.query(trigger, [
        "token-four",
        null,
        null,
        4,
        null,
        null,
        1234567.123456789,
        null,
        "email",
        "c@d.com",
        true,
        1,
        1,
        null,
        0,
        null,
      ]);
      await control.query("DELETE FROM app.chain_alert_triggers WHERE id = 4");
      const delivery = `INSERT INTO app.chain_alert_deliveries (trigger_id,
      delivered_at, success, status_code, retry_count, response_snippet)
      VALUES ($1,$2,$3,$4,0,$5)`;
      await control.query(delivery, [1, 1785000005000, true, 200, null]);
      await control.query(delivery, [1, 1785000006000, false, 500, "boom"]);
      await control.query(delivery, [2, 1785000007000, false, 0, null]);
      const push = `INSERT INTO app.watch_push_subscriptions (address, endpoint,
      p256dh, auth, user_agent, created_at, last_used_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`;
      await control.query(push, [
        SS58,
        "https://push.example/one",
        P256DH,
        AUTH,
        "Firefox",
        1785000008000,
        1785000009000,
      ]);
      // Key material no browser issues: it cannot deliver, and is not carried.
      await control.query(push, [
        SS58,
        "https://push.example/bad",
        "AAAA",
        AUTH,
        null,
        1785000010000,
        null,
      ]);
      const rpc = `INSERT INTO app.rpc_usage_events VALUES
      ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1)`;
      const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
      await control.query(rpc, [
        id(1),
        NOW - 3600000,
        "public",
        '"finney"',
        '"node-a"',
        '"provider-a"',
        "miss",
        true,
        2,
        12.5,
        200,
      ]);
      await control.query(rpc, [
        id(2),
        NOW - 3600000,
        "fullnode",
        '"fullnode"',
        '""',
        '""',
        "bypass",
        false,
        0,
        7,
        503,
      ]);
      // A NUL in an identity, a fractional count, and a row past 93 days: none
      // has a typed form worth keeping.
      await control.query(rpc, [
        id(3),
        NOW - 3600000,
        "public",
        '"a\\u0000b"',
        '"node-a"',
        '""',
        "miss",
        true,
        1,
        1,
        200,
      ]);
      await control.query(rpc, [
        id(4),
        NOW - 3600000,
        "public",
        '"finney"',
        '"node-a"',
        '""',
        "miss",
        true,
        1.5,
        1,
        200,
      ]);
      await control.query(rpc, [
        id(5),
        NOW - 94 * DAY,
        "public",
        '"finney"',
        '"node-a"',
        '""',
        "miss",
        true,
        1,
        1,
        200,
      ]);

      await apply(MIGRATION);

      await control.query(`CREATE ROLE ${previous} NOLOGIN`);
      roleCreated = true;
      await control.query(`GRANT USAGE ON SCHEMA app TO ${previous}`);
      await control.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON app.chain_alert_triggers,
        app.chain_alert_deliveries, app.watch_push_subscriptions,
        app.rpc_usage_events, app.rpc_usage_archive_days,
        app.rpc_usage_prune_state TO ${previous}`,
      );
      await control.query(
        `GRANT USAGE, UPDATE ON SEQUENCE app.chain_alert_triggers_id_seq,
        app.chain_alert_deliveries_id_seq, app.watch_push_subscriptions_id_seq
        TO ${previous}`,
      );
      await old.connect();
      await old.query(`SET ROLE ${previous}`);
      await old.query("SET search_path = pg_catalog, app, pg_temp");
    });

    after(async () => {
      await runtime.close();
      await old.end().catch(() => {});
      if (roleCreated) await control.query(`DROP OWNED BY ${previous}`);
      await control.end();
      if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      if (roleCreated) await admin.query(`DROP ROLE ${previous}`);
      await admin.end();
    });

    it("moves every old row exactly, in its typed form", async () => {
      assert.deepEqual(
        await rows(`SELECT id::int, encode(owner_token_sha256, 'hex') AS digest,
        owner_ss58, name, table_filter, netuid, event_kind, account,
        min_amount_rao::text, condition, channel, destination, active,
        (extract(epoch FROM created_at) * 1000)::bigint::text AS created_at,
        (extract(epoch FROM updated_at) * 1000)::bigint::text AS updated_at,
        (extract(epoch FROM last_matched_at) * 1000)::bigint::text AS last_matched_at,
        match_count::int FROM app.alert_triggers ORDER BY id`),
        [
          {
            id: 1,
            digest: sha256("token-one"),
            owner_ss58: null,
            name: "big stake",
            table_filter: ["account_events", "chain_events"],
            netuid: 7,
            event_kind: "StakeAdded",
            account: SS58,
            min_amount_rao: "100000000",
            condition: {
              metric: "subnet_alpha_price_rank",
              operator: "lt",
              threshold: 3,
            },
            channel: "webhook",
            destination: "https://hooks.example/x",
            active: true,
            created_at: "1785000000000",
            updated_at: "1785000001000",
            last_matched_at: "1785000002000",
            match_count: 4,
          },
          {
            id: 2,
            digest: sha256("token-two"),
            owner_ss58: SS58,
            name: null,
            table_filter: ["account_events"],
            netuid: null,
            event_kind: null,
            account: null,
            min_amount_rao: "12500000000",
            condition: null,
            channel: "email",
            destination: "a@b.com",
            active: false,
            created_at: "1785000003000",
            updated_at: "1785000003000",
            last_matched_at: null,
            match_count: 0,
          },
          {
            // Unreadable filter text read back as no filter, and still does; a
            // sub-rao threshold rounds up to the one rao that meets it.
            id: 3,
            digest: sha256("token-three"),
            owner_ss58: null,
            name: null,
            table_filter: null,
            netuid: 3,
            event_kind: null,
            account: null,
            min_amount_rao: "1",
            condition: null,
            channel: "telegram",
            destination: "12345",
            active: true,
            created_at: "1785000004000",
            updated_at: "1785000004000",
            last_matched_at: null,
            match_count: 0,
          },
        ],
      );
      assert.deepEqual(
        await rows(`SELECT id::int, trigger_id::int, success, status_code,
        response_snippet, (extract(epoch FROM delivered_at) * 1000)::bigint::text AS at
        FROM app.alert_deliveries ORDER BY id`),
        [
          {
            id: 1,
            trigger_id: 1,
            success: true,
            status_code: 200,
            response_snippet: null,
            at: "1785000005000",
          },
          {
            id: 2,
            trigger_id: 1,
            success: false,
            status_code: 500,
            response_snippet: "boom",
            at: "1785000006000",
          },
          {
            id: 3,
            trigger_id: 2,
            success: false,
            status_code: null,
            response_snippet: null,
            at: "1785000007000",
          },
        ],
      );
      assert.deepEqual(
        await rows(`SELECT id::int, address, endpoint, p256dh, auth, user_agent,
        (extract(epoch FROM last_used_at) * 1000)::bigint::text AS used
        FROM app.push_subscriptions`),
        [
          {
            id: 1,
            address: SS58,
            endpoint: "https://push.example/one",
            p256dh: Buffer.from(P256DH, "base64url"),
            auth: Buffer.from(AUTH, "base64url"),
            user_agent: "Firefox",
            used: "1785000009000",
          },
        ],
      );
      assert.deepEqual(
        await rows(`SELECT event_id, pool, network, endpoint_id, provider, cache,
        ok, attempts, latency_ms, status, sample_weight::int,
        (extract(epoch FROM occurred_at) * 1000)::bigint::text AS at
        FROM app.rpc_requests ORDER BY event_id`),
        [
          {
            event_id: "00000000-0000-4000-8000-000000000001",
            pool: "public",
            network: "finney",
            endpoint_id: "node-a",
            provider: "provider-a",
            cache: "miss",
            ok: true,
            attempts: 2,
            latency_ms: 13,
            status: 200,
            sample_weight: 1,
            at: String(NOW - 3600000),
          },
          {
            event_id: "00000000-0000-4000-8000-000000000002",
            pool: "fullnode",
            network: "fullnode",
            endpoint_id: null,
            provider: null,
            cache: "bypass",
            ok: false,
            attempts: 0,
            latency_ms: 7,
            status: 503,
            sample_weight: 1,
            at: String(NOW - 3600000),
          },
        ],
      );
    });

    it("starts each new sequence past every id the old one gave out", async () => {
      // Trigger 4 was deleted; its id is still never given again.
      assert.deepEqual(
        await rows(`SELECT nextval('app.alert_triggers_id_seq')::int AS t,
        nextval('app.alert_deliveries_id_seq')::int AS d,
        nextval('app.push_subscriptions_id_seq')::int AS p`),
        [{ t: 5, d: 4, p: 3 }],
      );
    });

    it("no role but the owner may run its functions, and the previous image holds no grant on the new tables", async () => {
      const callable = await rows(
        `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'app' AND p.proname = ANY($1)
         AND has_function_privilege($2, p.oid, 'EXECUTE')`,
        [
          [
            "alert_trigger_from_legacy",
            "alert_delivery_from_legacy",
            "push_subscription_from_legacy",
            "rpc_request_from_legacy",
            "chain_alert_triggers_follow",
            "chain_alert_deliveries_follow",
            "watch_push_subscriptions_follow",
            "rpc_usage_events_follow",
            "legacy_row_takes_typed_id",
          ],
          previous,
        ],
      );
      assert.deepEqual(callable, []);
      for (const table of [
        "alert_triggers",
        "alert_deliveries",
        "push_subscriptions",
        "rpc_requests",
      ])
        assert.equal(
          (
            await rows(
              "SELECT has_table_privilege($1, $2, 'SELECT,INSERT') AS held",
              [previous, `app.${table}`],
            )
          )[0].held,
          false,
        );
    });

    it("keeps the new tables complete while the previous image writes the old ones", async () => {
      // Create, as the old create route does.
      const createdRow = (
        await old.query(
          `INSERT INTO chain_alert_triggers
          (owner_token, name, table_filter, netuid, event_kind, account, min_amount_tao, condition, channel, destination, active, owner_ss58, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        RETURNING *`,
          [
            "token-five",
            "old image",
            '["blocks"]',
            9,
            null,
            null,
            2,
            null,
            "discord",
            "https://discord.com/api/webhooks/1/x",
            true,
            SS58,
            1785000020000,
            1785000020000,
          ],
        )
      ).rows[0];
      // Its id is the new sequence's, past the new image's own draw above.
      assert.equal(Number(createdRow.id), 6);
      const [moved] = await rows(
        `SELECT encode(owner_token_sha256, 'hex') AS digest, table_filter,
        min_amount_rao::text, owner_ss58 FROM app.alert_triggers WHERE id = 6`,
      );
      assert.deepEqual(moved, {
        digest: sha256("token-five"),
        table_filter: ["blocks"],
        min_amount_rao: "2000000000",
        owner_ss58: SS58,
      });

      // A match the new image counted, then one the previous image counts: the
      // two add, neither overwrites.
      await control.query(
        "UPDATE app.alert_triggers SET match_count = match_count + 1 WHERE id = 1",
      );
      await old.query(
        `UPDATE chain_alert_triggers
         SET match_count = match_count + 1,
             last_matched_at = $1
         WHERE id IN ($2, $3)
         RETURNING id`,
        [1785000030000, "1", "6"],
      );
      assert.deepEqual(
        await rows(`SELECT id::int, match_count::int,
        (extract(epoch FROM last_matched_at) * 1000)::bigint::text AS at
        FROM app.alert_triggers WHERE id IN (1, 6) ORDER BY id`),
        [
          { id: 1, match_count: 6, at: "1785000030000" },
          { id: 6, match_count: 1, at: "1785000030000" },
        ],
      );

      // An edit, as the old PATCH route writes it.
      await old.query(
        `UPDATE chain_alert_triggers SET
      name = $1,
      table_filter = $2,
      netuid = $3,
      event_kind = $4,
      account = $5,
      min_amount_tao = $6,
      condition = $7,
      channel = $8,
      destination = $9,
      active = $10,
      updated_at = $11
    WHERE id = $12
    RETURNING *`,
        [
          "renamed",
          null,
          9,
          null,
          null,
          null,
          null,
          "discord",
          "https://discord.com/api/webhooks/1/x",
          false,
          1785000040000,
          "6",
        ],
      );
      assert.deepEqual(
        await rows(
          "SELECT name, table_filter, min_amount_rao, active FROM app.alert_triggers WHERE id = 6",
        ),
        [
          {
            name: "renamed",
            table_filter: null,
            min_amount_rao: null,
            active: false,
          },
        ],
      );

      // Its delivery log: an attempt, then the prune.
      await old.query(
        `INSERT INTO chain_alert_deliveries
          (trigger_id, delivered_at, success, status_code, retry_count, response_snippet)
        VALUES ($1, $2, $3, $4, 0, $5)`,
        ["6", 1785000050000, false, 502, "bad gateway"],
      );
      const [logged] = await rows(
        "SELECT id::int, status_code, response_snippet FROM app.alert_deliveries WHERE trigger_id = 6",
      );
      assert.deepEqual(logged, {
        id: 5,
        status_code: 502,
        response_snippet: "bad gateway",
      });
      await old.query(
        `DELETE FROM chain_alert_deliveries
        WHERE trigger_id = $1
          AND id NOT IN (
            SELECT id FROM chain_alert_deliveries
            WHERE trigger_id = $2
            ORDER BY delivered_at DESC
            LIMIT $3
          )`,
        ["1", "1", 1],
      );
      assert.deepEqual(
        await rows(
          "SELECT id::int FROM app.alert_deliveries WHERE trigger_id = 1",
        ),
        [{ id: 2 }],
      );

      // A device: registered, its keys renewed, used, then pruned.
      const upsert = `INSERT INTO watch_push_subscriptions
        (address, endpoint, p256dh, auth, user_agent, created_at)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (endpoint) DO UPDATE SET
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        user_agent = EXCLUDED.user_agent
      WHERE watch_push_subscriptions.address = EXCLUDED.address
      RETURNING id, endpoint, user_agent, created_at, last_used_at`;
      const device = (
        await old.query(upsert, [
          SS58,
          "https://push.example/two",
          P256DH,
          AUTH,
          "Chrome",
          1785000060000,
        ])
      ).rows[0];
      assert.equal(Number(device.id), 4);
      const renewed = base64Url(Array.from({ length: 16 }, (_, i) => i));
      await old.query(upsert, [
        SS58,
        "https://push.example/two",
        P256DH,
        renewed,
        "Chrome 2",
        1785000061000,
      ]);
      await old.query(
        `UPDATE watch_push_subscriptions SET last_used_at = $1
        WHERE endpoint = $2`,
        [1785000062000, "https://push.example/two"],
      );
      assert.deepEqual(
        await rows(`SELECT id::int, auth, user_agent,
        (extract(epoch FROM created_at) * 1000)::bigint::text AS created,
        (extract(epoch FROM last_used_at) * 1000)::bigint::text AS used
        FROM app.push_subscriptions WHERE endpoint = 'https://push.example/two'`),
        [
          {
            id: 4,
            auth: Buffer.from(renewed, "base64url"),
            user_agent: "Chrome 2",
            created: "1785000060000",
            used: "1785000062000",
          },
        ],
      );
      await old.query(
        "DELETE FROM watch_push_subscriptions WHERE endpoint = $1",
        ["https://push.example/two"],
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM app.push_subscriptions WHERE id = 4",
          )
        )[0].n,
        0,
      );

      // RPC usage: a flush as the old store writes it, then the old prune.
      await old.query(
        `INSERT INTO app.rpc_usage_events
          (event_id,occurred_at,pool,network_key,endpoint_key,provider_key,cache,ok,attempts,latency_ms,status,sample_weight)
          SELECT event_id::uuid,occurred_at::bigint,pool,network_key,endpoint_key,provider_key,cache,ok::boolean,attempts::float8,latency_ms::float8,status::float8,sample_weight::bigint
          FROM (VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)) AS incoming(event_id,occurred_at,pool,network_key,endpoint_key,provider_key,cache,ok,attempts,latency_ms,status,sample_weight)
          ON CONFLICT (event_id) DO NOTHING`,
        [
          "00000000-0000-4000-8000-000000000009",
          String(NOW - 40 * DAY),
          "fullnode",
          '"fullnode"',
          '"node-f"',
          '"provider-f"',
          "bypass",
          true,
          1,
          30,
          200,
          "1",
        ],
      );
      assert.deepEqual(
        await rows(
          "SELECT endpoint_id, latency_ms FROM app.rpc_requests WHERE event_id = '00000000-0000-4000-8000-000000000009'",
        ),
        [{ endpoint_id: "node-f", latency_ms: 30 }],
      );
      const pruned = (
        await old.query(
          "SELECT app.rpc_usage_prune($1::bigint,10000) AS removed",
          [String(NOW - 31 * DAY)],
        )
      ).rows[0].removed;
      assert.equal(pruned, 1);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM app.rpc_requests WHERE pool = 'fullnode'",
          )
        )[0].n,
        1,
      );

      // A delete takes the trigger's log with it.
      await old.query("DELETE FROM chain_alert_triggers WHERE id = $1", ["6"]);
      assert.deepEqual(
        await rows(
          "SELECT (SELECT count(*)::int FROM app.alert_triggers WHERE id = 6) AS t, (SELECT count(*)::int FROM app.alert_deliveries WHERE trigger_id = 6) AS d",
        ),
        [{ t: 0, d: 0 }],
      );
    });

    it("serves every alert and push route from the typed tables with the JSON it always answered", async () => {
      const source = scopedSource(runtime, {
        name: "app",
        schema: "app",
        owner: url.username,
        relations: NATIVE_SOURCE_RELATIONS.app,
        access: "read-write",
      });
      const env = dataApiEnv({
        ...createPgProducerBindings(source, []),
        ALERT_TRIGGER_CREATE_TOKEN: "create",
        ALERT_TRIGGERS_INTERNAL_TOKEN: "internal",
        WATCH_TRIGGER_TOKEN_SECRET: "watch",
        ALERT_ACCOUNT_EVENTS_DAILY_LIMIT: "50",
      });
      const ctx = {
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext;
      const call = async (
        path: string,
        init: {
          method?: string;
          headers?: Record<string, string>;
          body?: unknown;
        } = {},
      ) => {
        const response = await worker.fetch(
          new Request(`https://data.test/api/v1/${path}`, {
            method: init.method ?? "GET",
            headers: { "content-type": "application/json", ...init.headers },
            body:
              init.body === undefined ? undefined : JSON.stringify(init.body),
          }),
          env,
          ctx,
        );
        return {
          status: response.status,
          body: (await response.json()) as Row,
        };
      };
      const watch = {
        "x-watch-trigger-token": await createTriggerToken("watch", {
          ss58: SS58,
        }),
      };
      const internal = { "x-alert-triggers-internal-token": "internal" };
      const condition = { metric: "subnet_change", netuids: [11] };
      const watching = await call("alerts/triggers", {
        method: "POST",
        headers: watch,
        body: { channel: "email", destination: "e@f.com", condition },
      });
      assert.equal(watching.status, 201);
      assert.deepEqual(watching.body.condition, condition);
      const unwatched = await call(`alerts/triggers/${watching.body.id}`, {
        method: "DELETE",
        headers: { "x-alert-trigger-owner-token": watching.body.owner_token },
      });
      assert.equal(unwatched.status, 200);

      const createdTrigger = await call("alerts/triggers", {
        method: "POST",
        headers: watch,
        body: {
          channel: "email",
          destination: "e@f.com",
          netuid: 11,
          table_filter: ["account_events"],
          min_amount_tao: 0.1,
        },
      });
      assert.equal(createdTrigger.status, 201);
      const { owner_token: token, ...view } = createdTrigger.body;
      const id = view.id as string;
      assert.match(token, /^[0-9a-f]{64}$/);
      assert.equal(Number(id) > 6, true);
      assert.deepEqual(
        { ...view, created_at: 0, updated_at: 0 },
        {
          id,
          name: null,
          table_filter: ["account_events"],
          netuid: 11,
          event_kind: null,
          account: null,
          min_amount_tao: 0.1,
          condition: null,
          channel: "email",
          destination: "e@f.com",
          active: true,
          created_at: 0,
          updated_at: 0,
          last_matched_at: null,
          match_count: 0,
          owner_ss58: SS58,
        },
      );
      assert.equal(typeof view.created_at, "number");
      assert.equal(view.created_at, view.updated_at);
      assert.deepEqual(
        await rows(
          "SELECT encode(owner_token_sha256, 'hex') AS digest FROM app.alert_triggers WHERE id = $1",
          [id],
        ),
        [{ digest: sha256(token) }],
      );

      const owner = { "x-alert-trigger-owner-token": token };
      assert.deepEqual(
        await call(`alerts/triggers/${id}`, { headers: owner }),
        { status: 200, body: view },
      );
      assert.equal(
        (
          await call(`alerts/triggers/${id}`, {
            headers: { "x-alert-trigger-owner-token": sha256(token) },
          })
        ).status,
        404,
      );
      const patched = await call(`alerts/triggers/${id}`, {
        method: "PATCH",
        headers: owner,
        body: { name: "renamed" },
      });
      assert.equal(patched.status, 200);
      assert.deepEqual(
        { ...patched.body, updated_at: 0 },
        { ...view, name: "renamed", updated_at: 0 },
      );

      const matched = await call("internal/alert-triggers/matched", {
        method: "POST",
        headers: internal,
        body: { trigger_ids: [id, id, "999999"] },
      });
      assert.deepEqual(matched.body, { updated: 1 });
      const active = await call("internal/alert-triggers-active", {
        headers: internal,
      });
      const evaluated = (
        active.body.triggers as Record<string, unknown>[]
      ).find((t) => t.id === id);
      assert.deepEqual(evaluated, {
        id,
        name: "renamed",
        tableFilter: ["account_events"],
        netuid: 11,
        eventKind: null,
        account: null,
        minAmountTao: 0.1,
        condition: null,
        channel: "email",
        destination: "e@f.com",
      });

      // 25 attempts, one of them for a trigger that no longer exists: the log
      // keeps the newest 20, each once, newest first.
      const records = Array.from({ length: 25 }, (_, i) => ({
        trigger_id: id,
        delivered_at: 1785000100000 + i * 1000,
        success: i % 2 === 0,
        status_code: i % 2 === 0 ? 200 : 500,
        response_snippet: i % 2 === 0 ? null : `failed ${i}`,
      }));
      const logged = await call("internal/alert-triggers/deliveries", {
        method: "POST",
        headers: internal,
        body: {
          records: [
            ...records,
            { trigger_id: "999999", delivered_at: 1, success: true },
          ],
        },
      });
      assert.deepEqual(logged, { status: 200, body: { inserted: 25 } });
      // Only the newest delivery says whether the receiver answers: an error
      // status is an answer, no status is none.
      const silent = async () =>
        (
          await unansweredAlertTriggers({
            unsafe: (text: string) => rows(text),
          } as unknown as Parameters<typeof unansweredAlertTriggers>[0])
        ).has(String(id));
      const deliver = (second: number, status: number | null) =>
        rows(
          `INSERT INTO app.alert_deliveries (trigger_id, delivered_at, success, status_code)
           VALUES ($1, to_timestamp(1785000200 + $2::int), false, $3)`,
          [id, second, status],
        );
      assert.equal(await silent(), false);
      await rows("BEGIN");
      await deliver(1, null);
      assert.equal(await silent(), true);
      // Another alert's receiver, until it is the same one.
      await rows(
        `INSERT INTO app.alert_deliveries (trigger_id, delivered_at, success, status_code)
         VALUES (2, to_timestamp(1785000202), false, 500)`,
      );
      assert.equal(await silent(), true);
      await rows(
        `UPDATE app.alert_triggers t SET channel = o.channel, destination = o.destination
         FROM app.alert_triggers o WHERE t.id = 2 AND o.id = $1`,
        [id],
      );
      assert.equal(await silent(), false);
      await deliver(3, null);
      assert.equal(await silent(), true);
      await deliver(4, 500);
      assert.equal(await silent(), false);
      await rows("ROLLBACK");
      const deliveries = await call(`watch/triggers/${id}/deliveries`, {
        headers: watch,
      });
      assert.equal(deliveries.body.deliveries.length, 20);
      assert.deepEqual(deliveries.body.deliveries[0], {
        id: deliveries.body.deliveries[0].id,
        delivered_at: 1785000124000,
        success: true,
        status_code: 200,
        retry_count: 0,
        response_snippet: null,
      });
      assert.deepEqual(
        deliveries.body.deliveries[1].response_snippet,
        "failed 23",
      );
      assert.equal(
        deliveries.body.deliveries.at(-1).delivered_at,
        1785000105000,
      );

      const listed = await call("watch/triggers", { headers: watch });
      assert.deepEqual(
        (listed.body.triggers as { id: string }[]).map((t) => t.id),
        [id, "2"],
      );
      assert.equal(
        (listed.body.triggers as Record<string, unknown>[])[0].match_count,
        1,
      );
      assert.equal(
        (listed.body.triggers as Record<string, unknown>[])[1].min_amount_tao,
        12.5,
      );

      // Push: subscribe, list, the delivery read, revoke.
      const subscribed = await call("watch/push-subscriptions", {
        method: "POST",
        headers: watch,
        body: {
          endpoint: "https://push.example/three",
          p256dh: P256DH,
          auth: AUTH,
          user_agent: "Safari",
        },
      });
      assert.equal(subscribed.status, 201);
      assert.deepEqual(
        { ...subscribed.body.subscription, created_at: 0 },
        {
          id: subscribed.body.subscription.id,
          endpoint: "https://push.example/three",
          user_agent: "Safari",
          created_at: 0,
          last_used_at: null,
        },
      );
      const devices = await call("watch/push-subscriptions", {
        headers: watch,
      });
      assert.deepEqual(
        (devices.body.subscriptions as { endpoint: string }[]).map(
          (d) => d.endpoint,
        ),
        ["https://push.example/three", "https://push.example/one"],
      );
      assert.equal(devices.body.subscriptions[1].last_used_at, 1785000009000);
      const keys = await call(
        `internal/push-subscription?endpoint=${encodeURIComponent("https://push.example/one")}`,
        { headers: internal },
      );
      // The bytes a browser gave, handed on as the string it gave them in.
      assert.deepEqual(keys.body, {
        subscription: {
          endpoint: "https://push.example/one",
          p256dh: P256DH,
          auth: AUTH,
        },
      });
      const stamped = (
        await call("watch/push-subscriptions", { headers: watch })
      ).body.subscriptions[1].last_used_at;
      assert.ok(stamped > 1785000009000);
      const removed = await call(
        `watch/push-subscriptions/${subscribed.body.subscription.id}`,
        { method: "DELETE", headers: watch },
      );
      assert.deepEqual(removed.body, {
        deleted: true,
        id: subscribed.body.subscription.id,
      });

      // An alert the previous image creates after the new image's never takes
      // the new image's ids.
      const after = (
        await old.query(
          "INSERT INTO chain_alert_triggers (owner_token, channel, destination, created_at, updated_at) VALUES ($1, 'email', 'g@h.com', 1, 1) RETURNING id",
          ["token-later"],
        )
      ).rows[0];
      assert.equal(Number(after.id) > Number(id), true);

      const deleted = await call(`alerts/triggers/${id}`, {
        method: "DELETE",
        headers: owner,
      });
      assert.deepEqual(deleted.body, { id, deleted: true });
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM app.alert_deliveries WHERE trigger_id = $1",
            [id],
          )
        )[0].n,
        0,
      );
    });
  },
);
