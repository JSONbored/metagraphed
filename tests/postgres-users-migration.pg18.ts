// Migration 0076 on PostgreSQL 18: the account state moves in place onto the
// typed tables with every id and time exact, rows that name no user stay
// behind, and while either release serves, a write to one shape lands in the
// other through its trigger -- the previous release's statements run here as
// a role that holds only the old tables, the new release's stores as a role
// that holds only the new ones, as the rollout leaves them before its grants.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client, Pool, type PoolConfig } from "pg";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../src/pg-store-runtime.ts";
import { createNativeAccountState } from "../src/native-account-state.ts";

const url = pg18FixtureUrl();
const suffix = randomUUID().replaceAll("-", "");
const database = "users_migration_" + suffix;
const previous = "users_previous_" + suffix;
const current = "users_current_" + suffix;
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
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const as = (role: string): PgStoreRuntime => {
  const login = new URL(target);
  login.username = role;
  return createPgStoreRuntime(
    {
      connectionString: login.toString(),
      maxConnections: 2,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 1000,
      statementTimeoutMillis: 5000,
      onIdleError() {},
    },
    (config: PoolConfig) => new Pool(config),
  );
};
const rows = async (text: string, values: unknown[] = []) =>
  (await control.query(text, values)).rows;
const inTransaction = async (sql: string) => {
  await control.query("BEGIN");
  try {
    await control.query(sql);
    await control.query("COMMIT");
  } catch (error) {
    await control.query("ROLLBACK");
    throw error;
  }
};

// Times as the old tables hold them: epoch milliseconds.
const CREATED = 1764583200123;
const LOGIN = 1764586800456;
const ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const BOB = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const DIGEST = "ab".repeat(32);
const CAROL = "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy";
const DAVE = "5HGjWAeFDfFCWPsjFQdVV2Msvz2XtMktvgocEZcCj68kUMaw";
const notices: string[] = [];
// Ids the sequences hand out as the suite runs (a sign-in that finds its
// user still draws one, as the identity column always did).
const ids = { carol: 0, second: 0, dave: 0, third: 0, block: 0 };
let created = false;
let previousRuntime: PgStoreRuntime | undefined;
let currentRuntime: PgStoreRuntime | undefined;

describe(
  "migration 0076 moves the account state onto typed tables in place",
  { concurrency: false },
  () => {
    before(async () => {
      await admin.connect();
      await admin.query(`CREATE DATABASE ${database}`);
      created = true;
      await control.connect();
      control.on("notice", (notice) => notices.push(notice.message ?? ""));
      for (const file of [
        "0010_account_state.sql",
        "0033_account_numeric.sql",
        "0035_usage_row_identity.sql",
        "0036_usage_row_identity_activate.sql",
        "0066_account_api_keys.sql",
      ])
        await inTransaction(migration(file));
      // The old shape as the previous release left it.
      await control.query(
        "INSERT INTO app.rpc_accounts(ss58, tier, created_at, last_login_at) VALUES " +
          "($1, 'free', $3, $4), ($2, 'paid', $3, NULL)",
        [ALICE, BOB, CREATED, LOGIN],
      );
      await control.query(
        "INSERT INTO app.github_accounts(github_user_id, github_login, tier, created_at, last_login_at) " +
          "VALUES (9001, 'octo', 'community', $1, $2)",
        [CREATED, LOGIN],
      );
      await control.query(
        "INSERT INTO app.account_api_keys(prefix, secret_sha256, account_id, scopes, created_at) " +
          "VALUES ('0123456789abcdef', decode($1, 'hex'), 1, ARRAY['api:read'], to_timestamp(1764583200))",
        [DIGEST],
      );
      await control.query(
        "INSERT INTO app.api_key_blocks(account_kind, account_id, reason_code, note, blocked_at, blocked_by, unblocked_at, unblocked_note) VALUES " +
          "('rpc', 2, 'billing_unpaid', 'unpaid', $1, 'ops', NULL, NULL), " +
          "('github', 1, 'abuse_manual', 'review', $1, NULL, $2, 'cleared'), " +
          "('rpc', 50, 'abuse_scraping', NULL, $1, NULL, NULL, NULL)",
        [CREATED, LOGIN],
      );
      await control.query(
        "INSERT INTO app.api_key_usage_daily(account_kind, account_id, day, route, request_count, rejected_count) VALUES " +
          "('rpc', 1, '2026-11-30', '/a', 3, 1), ('github', 1, '2026-11-30', '/b', 2, 0), " +
          "('rpc', 60, '2026-11-29', '/a', 9, 0)",
      );
      await control.query(
        "INSERT INTO app.api_quota_daily(account_kind, account_id, day, units_spent, updated_at) VALUES " +
          "('rpc', 1, '2026-11-30', 25, $1), ('github', 70, '2026-11-30', 4, $1)",
        [LOGIN],
      );
      await control.query(
        "INSERT INTO app.api_usage_rollup(day, route_family, cost_shape, request_count, keyed_count) " +
          "VALUES ('2026-11-30', 'blocks', 'edge', 10, 4)",
      );
      await control.query(
        "INSERT INTO app.api_usage_rollup_batches(batch_id, sha256, expires_at, applied) " +
          "VALUES ('batch-1', $1, $2, true)",
        [DIGEST, LOGIN],
      );
    });

    after(async () => {
      await previousRuntime?.close();
      await currentRuntime?.close();
      await control.end();
      if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.query(`DROP ROLE IF EXISTS ${previous}`);
      await admin.query(`DROP ROLE IF EXISTS ${current}`);
      await admin.end();
    });

    it("refuses every row it cannot hold exactly, naming each, and changes nothing", async () => {
      const cases: { setup: string[]; refused: RegExp[] }[] = [
        {
          setup: [
            "UPDATE app.api_key_usage_daily SET request_count = 2.5 WHERE account_id = 1 AND account_kind = 'rpc'",
          ],
          refused: [
            /cannot hold \(1\): /,
            /app\.api_key_usage_daily rpc\/1 '2026-11-30' '\/a': request_count 2\.5, rejected_count 1/,
          ],
        },
        {
          setup: [
            "UPDATE app.rpc_accounts SET tier = 'pro' WHERE id = 1",
            "UPDATE app.api_key_blocks SET reason_code = 'retired_reason' WHERE id = 1",
            "UPDATE app.github_accounts SET github_user_id = 9001.5 WHERE id = 1",
          ],
          refused: [
            /cannot hold \(3\): /,
            /app\.rpc_accounts id 1: tier 'pro'/,
            /app\.api_key_blocks id 1: reason_code 'retired_reason'/,
            /app\.github_accounts id 1: tier 'community', github_user_id 9001\.5/,
          ],
        },
        {
          setup: [
            "UPDATE app.api_quota_daily SET day = '2026-02-31' WHERE account_id = 1",
            "UPDATE app.api_usage_rollup SET keyed_count = 0.5",
            "UPDATE app.api_usage_rollup_batches SET sha256 = repeat('z', 64)",
          ],
          refused: [
            /cannot hold \(3\): /,
            /app\.api_quota_daily rpc\/1 '2026-02-31': units_spent 25/,
            /app\.api_usage_rollup '2026-11-30' 'blocks' 'edge': request_count 10, keyed_count 0\.5/,
            /app\.api_usage_rollup_batches 'batch-1': sha256 'z{64}'/,
          ],
        },
      ];
      for (const { setup, refused } of cases) {
        await control.query("BEGIN");
        try {
          for (const statement of setup) await control.query(statement);
          const failure = await control
            .query(migration("0076_users_and_usage.sql"))
            .then(
              () => null,
              (error: Error & { code?: string }) => error,
            );
          assert.ok(failure, setup.join("; "));
          assert.equal(failure.code, "23514");
          for (const pattern of refused) assert.match(failure.message, pattern);
        } finally {
          await control.query("ROLLBACK");
        }
      }
      // A row that stays behind (its id is no user's) is not the file's to
      // hold, so it refuses nothing.
      await control.query("BEGIN");
      try {
        await control.query(
          "UPDATE app.api_key_usage_daily SET request_count = 1.5, day = 'not a day' WHERE account_id = 60",
        );
        await control.query(migration("0076_users_and_usage.sql"));
      } finally {
        await control.query("ROLLBACK");
      }
      assert.equal(
        (await rows("SELECT to_regclass('app.users') AS users"))[0].users,
        null,
      );
    });

    it("moves every user, key owner, block, usage, quota and rollup row with its ids and times exact", async () => {
      await inTransaction(migration("0076_users_and_usage.sql"));
      const ms = (column: string) =>
        `floor(extract(epoch FROM ${column}) * 1000)::bigint::text`;
      assert.deepEqual(
        await rows(
          `SELECT kind, id::text, ss58, github_user_id::text, github_login, tier, ` +
            `${ms("created_at")} AS created, ${ms("last_login_at")} AS login ` +
            "FROM app.users ORDER BY kind, id",
        ),
        [
          {
            kind: "github",
            id: "1",
            ss58: null,
            github_user_id: "9001",
            github_login: "octo",
            tier: "community",
            created: String(CREATED),
            login: String(LOGIN),
          },
          {
            kind: "rpc",
            id: "1",
            ss58: ALICE,
            github_user_id: null,
            github_login: null,
            tier: "free",
            created: String(CREATED),
            login: String(LOGIN),
          },
          {
            kind: "rpc",
            id: "2",
            ss58: BOB,
            github_user_id: null,
            github_login: null,
            tier: "paid",
            created: String(CREATED),
            login: null,
          },
        ],
      );
      // A key's owner is a user now, and the key itself is untouched.
      assert.deepEqual(
        await rows(
          "SELECT k.prefix, k.account_kind, u.ss58 FROM app.account_api_keys k " +
            "JOIN app.users u ON u.kind = k.account_kind AND u.id = k.account_id",
        ),
        [{ prefix: "0123456789abcdef", account_kind: "rpc", ss58: ALICE }],
      );
      assert.deepEqual(
        await rows(
          "SELECT confrelid::regclass::text AS referenced FROM pg_constraint " +
            "WHERE conrelid = 'app.account_api_keys'::regclass AND contype = 'f'",
        ),
        [{ referenced: "app.users" }],
      );
      assert.deepEqual(
        await rows(
          `SELECT id::text, user_kind, user_id::text, reason_code, note, blocked_by, ` +
            `${ms("blocked_at")} AS blocked, ${ms("unblocked_at")} AS unblocked, unblocked_note ` +
            "FROM app.user_blocks ORDER BY id",
        ),
        [
          {
            id: "1",
            user_kind: "rpc",
            user_id: "2",
            reason_code: "billing_unpaid",
            note: "unpaid",
            blocked_by: "ops",
            blocked: String(CREATED),
            unblocked: null,
            unblocked_note: null,
          },
          {
            id: "2",
            user_kind: "github",
            user_id: "1",
            reason_code: "abuse_manual",
            note: "review",
            blocked_by: null,
            blocked: String(CREATED),
            unblocked: String(LOGIN),
            unblocked_note: "cleared",
          },
        ],
      );
      assert.deepEqual(
        await rows(
          "SELECT user_kind, user_id::text, day::text, route, request_count::text, rejected_count::text " +
            "FROM app.usage_daily ORDER BY user_kind, user_id",
        ),
        [
          {
            user_kind: "github",
            user_id: "1",
            day: "2026-11-30",
            route: "/b",
            request_count: "2",
            rejected_count: "0",
          },
          {
            user_kind: "rpc",
            user_id: "1",
            day: "2026-11-30",
            route: "/a",
            request_count: "3",
            rejected_count: "1",
          },
        ],
      );
      assert.deepEqual(
        await rows(
          `SELECT user_kind, user_id::text, day::text, units_spent::text, ${ms("updated_at")} AS updated ` +
            "FROM app.quota_daily",
        ),
        [
          {
            user_kind: "rpc",
            user_id: "1",
            day: "2026-11-30",
            units_spent: "25",
            updated: String(LOGIN),
          },
        ],
      );
      assert.deepEqual(
        await rows(
          "SELECT day::text, route_family, cost_shape, request_count::text, keyed_count::text FROM app.route_usage_daily",
        ),
        [
          {
            day: "2026-11-30",
            route_family: "blocks",
            cost_shape: "edge",
            request_count: "10",
            keyed_count: "4",
          },
        ],
      );
      assert.deepEqual(
        await rows(
          `SELECT batch_id, encode(digest, 'hex') AS digest, ${ms("expires_at")} AS expires, applied ` +
            "FROM app.route_usage_receipts",
        ),
        [
          {
            batch_id: "batch-1",
            digest: DIGEST,
            expires: String(LOGIN),
            applied: true,
          },
        ],
      );
    });

    it("leaves the rows that name no user in their old tables, and no future user takes their ids", async () => {
      assert.ok(
        notices.some((notice) =>
          /^3 block, usage and quota rows name no user/.test(notice),
        ),
        notices.join("\n"),
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM app.api_key_usage_daily WHERE account_id = 60",
          )
        )[0].n,
        1,
      );
      // The sequences stand past every id a row left behind names (rpc 60,
      // github 70), so the next ids are new.
      assert.deepEqual(
        await rows(
          "SELECT last_value::int AS last FROM pg_sequences WHERE schemaname = 'app' " +
            "AND sequencename IN ('rpc_accounts_id_seq', 'github_accounts_id_seq') ORDER BY sequencename",
        ),
        [{ last: 70 }, { last: 60 }],
      );
    });

    it("the previous release's statements, as a role holding only the old tables, land in the typed tables", async () => {
      await control.query(
        `CREATE ROLE ${previous} LOGIN PASSWORD 'fixture-only'`,
      );
      await control.query(`GRANT USAGE ON SCHEMA app TO ${previous}`);
      await control.query(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON app.rpc_accounts, app.github_accounts, " +
          "app.api_key_blocks, app.api_key_usage_daily, app.api_quota_daily, app.api_usage_rollup, " +
          `app.api_usage_rollup_batches, app.account_api_keys TO ${previous}`,
      );
      await control.query(
        "GRANT USAGE ON SEQUENCE app.rpc_accounts_id_seq, app.github_accounts_id_seq, app.api_key_blocks_id_seq, " +
          `app.api_key_usage_daily_source_row_id_seq, app.api_usage_rollup_source_row_id_seq TO ${previous}`,
      );
      previousRuntime = as(previous);
      const run = <Row>(text: string, values: unknown[] = []) =>
        previousRuntime!.transaction((tx) => tx.query<Row>(text, values));
      const now = CREATED + 1000;
      // Sign-ins: a returning wallet, a new wallet and a new GitHub account.
      await run(
        "INSERT INTO app.rpc_accounts (ss58, created_at, last_login_at) VALUES ($1, $2, $2) " +
          "ON CONFLICT (ss58) DO UPDATE SET last_login_at = $2 RETURNING id, ss58, tier",
        [ALICE, now],
      );
      const [carol] = await run<{ id: string }>(
        "INSERT INTO app.rpc_accounts (ss58, created_at, last_login_at) VALUES ($1, $2, $2) " +
          "ON CONFLICT (ss58) DO UPDATE SET last_login_at = $2 RETURNING id",
        [CAROL, now],
      );
      ids.carol = Number(carol!.id);
      assert.ok(ids.carol > 60);
      const [second] = await run<{ id: string }>(
        "INSERT INTO app.github_accounts (github_user_id, github_login, created_at, last_login_at) " +
          "VALUES ($1, $2, $3, $3) ON CONFLICT (github_user_id) DO UPDATE SET github_login = $2, last_login_at = $3 " +
          "RETURNING id",
        [9002, "second", now],
      );
      ids.second = Number(second!.id);
      assert.ok(ids.second > 70);
      await run("UPDATE app.rpc_accounts SET tier = $1 WHERE ss58 = $2", [
        "community",
        BOB,
      ]);
      // A key minted on the previous release's own lock and table.
      await previousRuntime!.transaction(async (tx) => {
        await tx.query(
          "SELECT tier FROM app.rpc_accounts WHERE id = $1 FOR UPDATE",
          [ids.carol],
        );
        await tx.query(
          "INSERT INTO app.account_api_keys (prefix, secret_sha256, account_id, scopes) " +
            "VALUES ('fedcba9876543210', decode($1, 'hex'), $2, ARRAY['api:read'])",
          [DIGEST, ids.carol],
        );
      });
      // Usage, quota, a block, its lift and a block that names no user.
      await run(
        "INSERT INTO app.api_key_usage_daily(account_kind,account_id,day,route,request_count,rejected_count) " +
          "VALUES ($1,$2::numeric,$3,$4,$5::numeric,$6::numeric) ON CONFLICT(account_kind,account_id,day,route) " +
          "DO UPDATE SET request_count=excluded.request_count,rejected_count=excluded.rejected_count",
        ["rpc", "1", "2026-11-30", "/a", "4", "1"],
      );
      await run(
        "INSERT INTO app.api_quota_daily(account_kind,account_id,day,units_spent,updated_at) VALUES ($1,$2::numeric,$3,$4::numeric,$5) " +
          "ON CONFLICT(account_kind,account_id,day) DO UPDATE SET units_spent=excluded.units_spent,updated_at=excluded.updated_at",
        ["rpc", "1", "2026-11-30", "30", now],
      );
      const [blocked] = await run<{ id: string }>(
        "INSERT INTO app.api_key_blocks (account_kind, account_id, reason_code, note, blocked_at, blocked_by) " +
          "VALUES ('rpc', 1, 'abuse_manual', 'fixture', $1, NULL) ON CONFLICT DO NOTHING RETURNING id",
        [now],
      );
      ids.block = Number(blocked!.id);
      await run(
        "UPDATE app.api_key_blocks SET unblocked_at = $1, unblocked_note = 'lifted' " +
          "WHERE account_kind = 'rpc' AND account_id = 2 AND unblocked_at IS NULL",
        [now],
      );
      await run(
        "INSERT INTO app.api_key_blocks (account_kind, account_id, reason_code, blocked_at) " +
          "VALUES ('rpc', 999, 'abuse_manual', $1) ON CONFLICT DO NOTHING",
        [now],
      );
      // A rollup batch, its receipt and the prune of an expired one.
      await previousRuntime!.transaction(async (tx) => {
        await tx.query(
          "DELETE FROM app.api_usage_rollup_batches WHERE expires_at < $1",
          [now + LOGIN],
        );
        await tx.query(
          "INSERT INTO app.api_usage_rollup_batches(batch_id,sha256,expires_at,applied) VALUES ($1,$2,$3,false)",
          ["batch-2", DIGEST, now + 600000],
        );
        await tx.query(
          "INSERT INTO app.api_usage_rollup(day,route_family,cost_shape,request_count,keyed_count) VALUES ($1,$2,$3,$4::numeric,$5::numeric) " +
            "ON CONFLICT(day,route_family,cost_shape) DO UPDATE SET request_count=excluded.request_count,keyed_count=excluded.keyed_count",
          ["2026-11-30", "blocks", "edge", "12", "5"],
        );
        await tx.query(
          "UPDATE app.api_usage_rollup_batches SET applied=true WHERE batch_id=$1",
          ["batch-2"],
        );
      });

      assert.deepEqual(
        await rows(
          "SELECT kind, id::text, coalesce(ss58, github_login) AS name, tier, " +
            "floor(extract(epoch FROM last_login_at) * 1000)::bigint::text AS login FROM app.users ORDER BY kind, id",
        ),
        [
          {
            kind: "github",
            id: "1",
            name: "octo",
            tier: "community",
            login: String(LOGIN),
          },
          {
            kind: "github",
            id: String(ids.second),
            name: "second",
            tier: "free",
            login: String(now),
          },
          {
            kind: "rpc",
            id: "1",
            name: ALICE,
            tier: "free",
            login: String(now),
          },
          { kind: "rpc", id: "2", name: BOB, tier: "community", login: null },
          {
            kind: "rpc",
            id: String(ids.carol),
            name: CAROL,
            tier: "free",
            login: String(now),
          },
        ],
      );
      assert.deepEqual(
        await rows(
          "SELECT request_count::text, rejected_count::text FROM app.usage_daily WHERE user_kind = 'rpc' AND user_id = 1",
        ),
        [{ request_count: "4", rejected_count: "1" }],
      );
      assert.deepEqual(
        await rows(
          "SELECT units_spent::text FROM app.quota_daily WHERE user_kind = 'rpc' AND user_id = 1",
        ),
        [{ units_spent: "30" }],
      );
      assert.deepEqual(
        await rows(
          "SELECT id::text, user_kind, user_id::text, unblocked_note FROM app.user_blocks ORDER BY id",
        ),
        [
          { id: "1", user_kind: "rpc", user_id: "2", unblocked_note: "lifted" },
          {
            id: "2",
            user_kind: "github",
            user_id: "1",
            unblocked_note: "cleared",
          },
          {
            id: String(ids.block),
            user_kind: "rpc",
            user_id: "1",
            unblocked_note: null,
          },
        ],
      );
      assert.deepEqual(
        await rows(
          "SELECT batch_id, applied FROM app.route_usage_receipts ORDER BY batch_id",
        ),
        [{ batch_id: "batch-2", applied: true }],
      );
      assert.deepEqual(
        await rows(
          "SELECT request_count::text, keyed_count::text FROM app.route_usage_daily",
        ),
        [{ request_count: "12", keyed_count: "5" }],
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM app.account_api_keys WHERE account_kind = 'rpc' AND account_id = $1",
            [ids.carol],
          )
        )[0].n,
        1,
      );
      // Mirrored once: no trigger wrote back into the table its write came from.
      assert.equal(
        (await rows("SELECT count(*)::int AS n FROM app.rpc_accounts"))[0].n,
        3,
      );
    });

    it("the new release's stores, as a role holding only the typed tables, keep the old tables equal and share their ids", async () => {
      await control.query(
        `CREATE ROLE ${current} LOGIN PASSWORD 'fixture-only'`,
      );
      await control.query(`GRANT USAGE ON SCHEMA app TO ${current}`);
      await control.query(
        "GRANT SELECT, INSERT, UPDATE, DELETE ON app.users, app.user_blocks, app.usage_daily, " +
          `app.quota_daily, app.route_usage_daily, app.route_usage_receipts, app.account_api_keys TO ${current}`,
      );
      await control.query(
        "GRANT USAGE ON SEQUENCE app.rpc_accounts_id_seq, app.github_accounts_id_seq, " +
          `app.api_key_blocks_id_seq TO ${current}`,
      );
      currentRuntime = as(current);
      const store = createNativeAccountState(currentRuntime);
      const now = CREATED + 2000;
      const dave = await store.users.signInWallet(DAVE, now);
      ids.dave = dave.id;
      assert.ok(ids.dave > ids.carol);
      assert.equal(dave.tier, "free");
      const returning = await store.users.signInWallet(ALICE, now);
      assert.equal(returning.id, 1);
      const github = await store.users.signInGithub(9003, "third", now);
      ids.third = github.id;
      assert.ok(ids.third > ids.second);
      assert.equal(await store.users.promote(ALICE, "paid"), 1);
      assert.equal(await store.users.tier("rpc", 1), "paid");
      assert.equal(await store.users.tier("github", 1), "community");
      assert.equal(await store.users.tier("rpc", 999), null);
      const minted = await store.keys.mint(dave.id);
      assert.ok(minted.ok);
      await store.usage.increment({
        accountKind: "rpc",
        accountId: 1,
        day: "2026-11-30",
        route: "/a",
        rejected: false,
      });
      assert.equal(
        (
          await store.quota.spend({
            accountKind: "rpc",
            accountId: 1,
            cost: 5,
            limit: 1000,
            nowMs: Date.UTC(2026, 10, 30, 12),
          })
        ).used,
        35,
      );
      assert.equal(
        await store.blocks.block({
          accountKind: "rpc",
          accountId: dave.id,
          reasonCode: "abuse_key_sharing",
          note: null,
          blockedBy: "ops",
          nowMs: now,
        }),
        "blocked",
      );
      assert.equal(
        await store.blocks.block({
          accountKind: "rpc",
          accountId: 999,
          reasonCode: "abuse_manual",
          note: null,
          blockedBy: null,
          nowMs: now,
        }),
        "no_user",
      );
      assert.equal(
        await store.blocks.unblock({
          accountKind: "rpc",
          accountId: 1,
          note: "lifted again",
          nowMs: now,
        }),
        true,
      );
      await store.usage.writeRollup(
        [
          {
            day: "2026-11-30",
            family: "blocks",
            cost_shape: "edge",
            request_count: 3,
            keyed_count: 1,
          },
        ],
        { batchId: "batch-3" },
      );

      // Every change is in the old shape too, ids drawn from its sequences.
      assert.deepEqual(
        await rows(
          "SELECT id::text, ss58, tier, created_at::text, last_login_at::text FROM app.rpc_accounts ORDER BY id",
        ),
        [
          {
            id: "1",
            ss58: ALICE,
            tier: "paid",
            created_at: String(CREATED),
            last_login_at: String(now),
          },
          {
            id: "2",
            ss58: BOB,
            tier: "community",
            created_at: String(CREATED),
            last_login_at: null,
          },
          {
            id: String(ids.carol),
            ss58: CAROL,
            tier: "free",
            created_at: String(CREATED + 1000),
            last_login_at: String(CREATED + 1000),
          },
          {
            id: String(ids.dave),
            ss58: DAVE,
            tier: "free",
            created_at: String(now),
            last_login_at: String(now),
          },
        ],
      );
      assert.deepEqual(
        await rows(
          "SELECT id::text, github_user_id::text, github_login FROM app.github_accounts ORDER BY id",
        ),
        [
          { id: "1", github_user_id: "9001", github_login: "octo" },
          {
            id: String(ids.second),
            github_user_id: "9002",
            github_login: "second",
          },
          {
            id: String(ids.third),
            github_user_id: "9003",
            github_login: "third",
          },
        ],
      );
      assert.deepEqual(
        await rows(
          "SELECT request_count::text, rejected_count::text FROM app.api_key_usage_daily " +
            "WHERE account_kind = 'rpc' AND account_id = 1 AND day = '2026-11-30' AND route = '/a'",
        ),
        [{ request_count: "5", rejected_count: "1" }],
      );
      assert.deepEqual(
        await rows(
          "SELECT units_spent::text FROM app.api_quota_daily WHERE account_kind = 'rpc' AND account_id = 1 AND day = '2026-11-30'",
        ),
        [{ units_spent: "35" }],
      );
      const blocks = await rows(
        "SELECT o.id::text, o.account_id::text, o.reason_code, o.unblocked_note, " +
          "o.blocked_at = floor(extract(epoch FROM n.blocked_at) * 1000) AS same_time " +
          "FROM app.api_key_blocks o JOIN app.user_blocks n ON n.id = o.id " +
          "WHERE o.account_kind = 'rpc' AND o.account_id IN (1, $1) ORDER BY o.id",
        [ids.dave],
      );
      assert.deepEqual(
        blocks.map((row) => [
          row.account_id,
          row.reason_code,
          row.unblocked_note,
          row.same_time,
        ]),
        [
          ["1", "abuse_manual", "lifted again", true],
          [String(ids.dave), "abuse_key_sharing", null, true],
        ],
      );
      // The new block's id came from the old ledger's sequence, past the
      // previous release's own.
      assert.ok(Number(blocks[1]!.id) > Number(blocks[0]!.id));
      assert.deepEqual(
        await rows(
          "SELECT request_count::text, keyed_count::text FROM app.api_usage_rollup",
        ),
        [{ request_count: "15", keyed_count: "6" }],
      );
      assert.deepEqual(
        await rows(
          "SELECT batch_id, b.sha256 = encode(r.digest, 'hex') AS same_digest, b.applied " +
            "FROM app.api_usage_rollup_batches b JOIN app.route_usage_receipts r USING (batch_id) " +
            "WHERE batch_id = 'batch-3'",
        ),
        [{ batch_id: "batch-3", same_digest: true, applied: true }],
      );
    });

    it("after a rollback, a user the new release created signs in on the previous release as the same user", async () => {
      const [again] = await previousRuntime!.transaction((tx) =>
        tx.query<{ id: string; tier: string }>(
          "INSERT INTO app.rpc_accounts (ss58, created_at, last_login_at) VALUES ($1, $2, $2) " +
            "ON CONFLICT (ss58) DO UPDATE SET last_login_at = $2 RETURNING id, tier",
          [DAVE, CREATED + 3000],
        ),
      );
      assert.deepEqual(
        { id: Number(again!.id), tier: again!.tier },
        { id: ids.dave, tier: "free" },
      );
      // Its block and its key, both made by the new release, are the old
      // shape's too.
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM app.api_key_blocks WHERE account_kind = 'rpc' AND account_id = $1 AND unblocked_at IS NULL",
            [ids.dave],
          )
        )[0].n,
        1,
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM app.account_api_keys k JOIN app.rpc_accounts a ON a.id = k.account_id WHERE a.id = $1",
            [ids.dave],
          )
        )[0].n,
        1,
      );
    });
  },
);
