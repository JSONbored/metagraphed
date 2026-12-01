// The typed account stores on PostgreSQL 18 (migration 0070): users and their
// tiers, usage counters under concurrency, the rollup's receipt-guarded
// batches, the readers' order and sums, and the durable block authority.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { Client } from "pg";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../src/pg-store-runtime.ts";
import { createPgAccountUsers } from "../src/account-users-pg.ts";
import { createPgAccountUsage } from "../src/account-usage-pg.ts";
import { createPgAccountUsageReaders } from "../src/account-usage-read-pg.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { createPgAccountBlocks } from "../src/account-block-pg.ts";
import { createPgKv } from "../src/pg-kv.ts";
import { applyTieredRateLimit } from "../workers/tiered-rate-limit.ts";

const connectionString = pg18FixtureUrl().toString();
const control = new Client({
  connectionString,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const tables = [
  "users",
  "user_blocks",
  "usage_daily",
  "quota_daily",
  "route_usage_daily",
  "route_usage_receipts",
  "rpc_accounts",
  "github_accounts",
  "api_key_blocks",
  "api_key_usage_daily",
  "api_quota_daily",
  "api_usage_rollup",
  "api_usage_rollup_batches",
  "account_api_keys",
];
let runtime: PgStoreRuntime;
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const count = async (table: string) =>
  (await control.query(`SELECT count(*)::int AS n FROM app.${table}`)).rows[0]
    .n as number;
const bucket = {
  day: "2026-11-04",
  family: "a",
  cost_shape: "edge",
  request_count: 3,
  keyed_count: 2,
};
const ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";

describe(
  "the typed account stores on PostgreSQL18",
  { concurrency: false },
  () => {
    before(async () => {
      await control.connect();
      assert.equal(
        (await control.query("SHOW server_version_num")).rows[0]
          .server_version_num,
        "180006",
      );
      for (const file of [
        "0009_auth_kv.sql",
        "0010_account_state.sql",
        "0033_account_numeric.sql",
        "0035_usage_row_identity.sql",
        "0036_usage_row_identity_activate.sql",
        "0066_account_api_keys.sql",
        "0070_users_and_usage.sql",
      ])
        await control.query(migration(file));
      runtime = createPgStoreRuntime({
        connectionString,
        maxConnections: 8,
        connectionTimeoutMillis: 2000,
        idleTimeoutMillis: 1000,
        statementTimeoutMillis: 5000,
        onIdleError() {},
      });
    });
    beforeEach(async () => {
      await control.query(
        `TRUNCATE ${tables.map((name) => `app.${name}`).join(",")} RESTART IDENTITY`,
      );
      await control.query("TRUNCATE auth.kv_entries");
    });
    after(async () => {
      await runtime.close();
      await control.query("DROP SCHEMA app CASCADE; DROP SCHEMA auth CASCADE");
      await control.end();
    });

    it("a sign-in finds its user or creates one on its kind's own sequence, and keeps its first creation time", async () => {
      const users = createPgAccountUsers(runtime);
      const first = await users.signInWallet(ALICE, 1000);
      assert.deepEqual(first, { id: 1, ss58: ALICE, tier: "free" });
      const again = await users.signInWallet(ALICE, 5000);
      assert.equal(again.id, 1);
      // The two kinds' ids are separate ranges, as they always were.
      const github = await users.signInGithub(4242, "octo", 1000);
      assert.deepEqual(github, { id: 1, github_login: "octo", tier: "free" });
      const renamed = await users.signInGithub(4242, "renamed", 6000);
      assert.deepEqual(renamed, {
        id: 1,
        github_login: "renamed",
        tier: "free",
      });
      assert.deepEqual(
        (
          await control.query(
            "SELECT kind, id::text, floor(extract(epoch FROM created_at) * 1000)::bigint::text AS created, " +
              "floor(extract(epoch FROM last_login_at) * 1000)::bigint::text AS login FROM app.users ORDER BY kind",
          )
        ).rows,
        [
          { kind: "github", id: "1", created: "1000", login: "6000" },
          { kind: "rpc", id: "1", created: "1000", login: "5000" },
        ],
      );
      assert.equal(await users.promote(ALICE, "paid"), 0);
      assert.equal(await users.tier("rpc", 1), "paid");
      assert.equal(await users.tier("github", 1), "free");
      assert.equal(await users.promote("5Nobody", "paid"), null);
      // The table holds a tier only from the vocabulary, a wallet only with
      // an address and a GitHub user only with its id and login.
      for (const statement of [
        "UPDATE app.users SET tier = 'pro' WHERE kind = 'rpc'",
        "UPDATE app.users SET ss58 = NULL WHERE kind = 'rpc'",
        "UPDATE app.users SET ss58 = 'x' WHERE kind = 'github'",
        "INSERT INTO app.users(kind, id, ss58, created_at) VALUES ('other', 9, 'y', now())",
      ])
        await assert.rejects(control.query(statement), /check constraint/);
    });

    it("concurrent increments of one user's day all land, and the two kinds stay apart", async () => {
      const users = createPgAccountUsers(runtime);
      await users.signInWallet(ALICE, 1000);
      await users.signInGithub(1, "octo", 1000);
      const usage = createPgAccountUsage(runtime);
      const input = {
        accountKind: "rpc" as const,
        accountId: 1,
        day: "2026-11-04",
        route: "/fixture",
        rejected: false,
      };
      await Promise.all(
        Array.from({ length: 6 }, () => usage.increment(input)),
      );
      await usage.increment({
        ...input,
        accountKind: "github",
        rejected: true,
      });
      assert.deepEqual(
        (
          await control.query(
            "SELECT user_kind, request_count::text AS requests, rejected_count::text AS rejected " +
              "FROM app.usage_daily ORDER BY user_kind",
          )
        ).rows,
        [
          { user_kind: "github", requests: "0", rejected: "1" },
          { user_kind: "rpc", requests: "6", rejected: "0" },
        ],
      );
      // A counter references its user: an id no user holds records nothing.
      await assert.rejects(
        usage.increment({ ...input, accountId: 99 }),
        /foreign key/,
      );
      assert.equal(await count("usage_daily"), 2);
    });

    it("a rollup lands whole or not at all, and an uncertain commit replays once", async () => {
      await control.query(
        "CREATE FUNCTION app.fail_usage_group() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.route_family='z' THEN RAISE EXCEPTION 'fixture rejected group'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_usage_group BEFORE INSERT ON app.route_usage_daily FOR EACH ROW EXECUTE FUNCTION app.fail_usage_group()",
      );
      try {
        await assert.rejects(
          createPgAccountUsage(runtime).writeRollup(
            [bucket, { ...bucket, family: "z" }],
            { batchId: "rollback-fixture" },
          ),
          /fixture rejected group/,
        );
        assert.equal(await count("route_usage_daily"), 0);
        assert.equal(await count("route_usage_receipts"), 0);
      } finally {
        await control.query(
          "DROP TRIGGER fail_usage_group ON app.route_usage_daily; DROP FUNCTION app.fail_usage_group()",
        );
      }
      let calls = 0;
      const uncertain: Pick<PgStoreRuntime, "transaction"> = {
        async transaction(callback, options) {
          const value = await runtime.transaction(callback, options);
          calls += 1;
          if (calls === 1)
            throw Object.assign(new Error("fixture lost commit reply"), {
              code: "08006",
            });
          return value;
        },
      };
      await createPgAccountUsage(uncertain).writeRollup([bucket], {
        batchId: "uncertain-fixture",
      });
      assert.equal(calls, 2);
      assert.deepEqual(
        (
          await control.query(
            "SELECT request_count::text AS requests, keyed_count::text AS keyed FROM app.route_usage_daily",
          )
        ).rows,
        [{ requests: "3", keyed: "2" }],
      );
      assert.deepEqual(
        (
          await control.query(
            "SELECT applied, octet_length(digest) AS bytes FROM app.route_usage_receipts WHERE batch_id = 'uncertain-fixture'",
          )
        ).rows,
        [{ applied: true, bytes: 32 }],
      );
    });

    it("refuses an expired batch and a saturated pool without a partial write", async () => {
      await assert.rejects(
        createPgAccountUsage(runtime).writeRollup([bucket], {
          batchId: "expired-fixture",
          now: () => 0,
        }),
        /acknowledged/,
      );
      assert.equal(await count("route_usage_receipts"), 0);
      const limited = createPgStoreRuntime({
        connectionString,
        maxConnections: 1,
        connectionTimeoutMillis: 2000,
        idleTimeoutMillis: 1000,
        statementTimeoutMillis: 5000,
        onIdleError() {},
      });
      let release!: () => void;
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const held = limited.transaction(async () => {
        entered();
        await gate;
      });
      try {
        await ready;
        await assert.rejects(
          createPgAccountUsage(limited).writeRollup([bucket]),
          /at capacity/,
        );
        assert.equal(await count("route_usage_daily"), 0);
      } finally {
        release();
        await held;
        await limited.close();
      }
    });

    it("the readers keep their natural order and sum in the database", async () => {
      const users = createPgAccountUsers(runtime);
      await users.signInWallet(ALICE, 1000);
      await control.query(
        "INSERT INTO app.usage_daily(user_kind, user_id, day, route, request_count, rejected_count) VALUES " +
          "('rpc', 1, '2026-11-03', '/z', 1, 0), ('rpc', 1, '2026-11-04', '/z', 9007199254740991, 2), " +
          "('rpc', 1, '2026-11-04', '/a', 1, 0)",
      );
      const readers = createPgAccountUsageReaders(runtime);
      assert.deepEqual(
        (await readers.accountRows(1, "2026-11-01", "rpc")).map((row) => [
          row.day,
          row.route,
          row.request_count,
        ]),
        [
          ["2026-11-04", "/a", 1],
          ["2026-11-04", "/z", 9007199254740991],
          ["2026-11-03", "/z", 1],
        ],
      );
      assert.deepEqual(
        await readers.accountRows(1, "2026-11-01", "github"),
        [],
      );
      assert.deepEqual(
        (await readers.anomalyRows("2026-11-04")).map((row) => row.route),
        ["/a", "/z"],
      );
      await control.query(
        "INSERT INTO app.route_usage_daily(day, route_family, cost_shape, request_count, keyed_count) VALUES " +
          "('2026-11-03', 'b', 'edge', 2, 1), ('2026-11-04', 'b', 'edge', 2, 0), " +
          "('2026-11-04', 'a', 'edge', 4, 4), ('2026-11-04', 'c', 'llm', 4, 1), ('2026-10-01', 'd', 'llm', 99, 0)",
      );
      // Ties keep their key's order: a before b, edge before llm.
      assert.deepEqual(await readers.rollupRows("2026-11-01", "family"), [
        {
          route_family: "a",
          cost_shape: "edge",
          request_count: 4,
          keyed_count: 4,
        },
        {
          route_family: "b",
          cost_shape: "edge",
          request_count: 4,
          keyed_count: 1,
        },
        {
          route_family: "c",
          cost_shape: "llm",
          request_count: 4,
          keyed_count: 1,
        },
      ]);
      assert.deepEqual(await readers.rollupRows("2026-11-01", "shape"), [
        { cost_shape: "edge", request_count: 8, keyed_count: 5 },
        { cost_shape: "llm", request_count: 4, keyed_count: 1 },
      ]);
    });

    it("keeps durable blocks after cache expiry and never turns authority failure into a grant", async () => {
      const users = createPgAccountUsers(runtime);
      for (let id = 1; id <= 42; id += 1)
        await users.signInGithub(1000 + id, `user-${id}`, 0);
      const authority = createPgAccountBlocks(runtime);
      assert.equal(
        await authority.block({
          accountKind: "github",
          accountId: 42,
          reasonCode: "abuse_manual",
          note: null,
          blockedBy: null,
          nowMs: 0,
        }),
        "blocked",
      );
      // One active block a user: a second is left as the first stands.
      assert.equal(
        await authority.block({
          accountKind: "github",
          accountId: 42,
          reasonCode: "abuse_scraping",
          note: null,
          blockedBy: null,
          nowMs: 1,
        }),
        "already_blocked",
      );
      assert.equal((await authority.read(42, "rpc")).blocked, false);
      assert.equal((await authority.read(0, "rpc")).blocked, false);
      let clock = Date.now(),
        draws = 0;
      const kv = createPgKv(runtime, "control", { now: () => clock });
      await kv.put(
        "api-key-blocklist",
        JSON.stringify({
          blocks: [
            {
              accountKind: "github",
              accountId: 42,
              reasonCode: "abuse_manual",
            },
          ],
        }),
        { expirationTtl: 60 },
      );
      const env = {
        CONTROL_KV_STORE: kv,
        ACCOUNT_BLOCK_STORE: authority,
        KEYED: {
          limit: async () => {
            draws += 1;
            return { success: true };
          },
        },
      } as unknown as Env;
      const config = {
        anonymous: { envVar: "ANON", limit: 10, windowSeconds: 60 },
        keyed: { envVar: "KEYED", limit: 100, windowSeconds: 60 },
        keyPrefix: "fixture",
      };
      const request = () =>
        new Request("https://api.example.com/api/v1/fixture");
      const gate = (selected = env) =>
        applyTieredRateLimit(request(), selected, config, {
          oauthIdentity: { accountId: 42, tier: "paid" },
        });
      assert.equal((await gate()).allowed, false);
      clock += 61000;
      assert.equal(await kv.get("api-key-blocklist"), null);
      assert.equal((await gate()).allowed, false);
      await kv.put("api-key-blocklist", JSON.stringify({ blocks: [{}] }), {
        expirationTtl: 60,
      });
      assert.equal((await gate()).allowed, false);
      await assert.rejects(
        gate({
          ...env,
          ACCOUNT_BLOCK_STORE: {
            read: async () => {
              throw new Error("authority unavailable");
            },
          },
        } as unknown as Env),
        /authority unavailable/,
      );
      assert.equal(draws, 0);
      assert.equal(
        await authority.unblock({
          accountKind: "github",
          accountId: 42,
          note: "cleared",
          nowMs: 2,
        }),
        true,
      );
      assert.deepEqual(await authority.active(), []);
      await kv.delete("api-key-blocklist");
      assert.equal((await gate()).allowed, true);
      assert.equal(draws, 1);
    });
  },
);
