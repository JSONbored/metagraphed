// Migration 0108: the account id sequences move from the old D1-shaped tables
// (0010's identity sequences) to the typed tables 0083 made, so dropping an
// old table can never take away the sequence sign-ups and blocks allocate
// from. Proved on PostgreSQL 18: the old tables are dropped the way the later
// retirement will drop them, and a wallet sign-in, a GitHub sign-in and a
// block then take the next ids, none reused.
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
import { createPgAccountUsers } from "../src/account-users-pg.ts";

const url = pg18FixtureUrl();
const database = "account_sequences_" + randomUUID().replaceAll("-", "");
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
const value = async (sql: string) =>
  Object.values((await control.query(sql)).rows[0] ?? {})[0];

const CREATED = 1764583200123;
const ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const BOB = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const CAROL = "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy";
/** What the retirement will do once nothing reads the old tables: the
 * write-back triggers first, then the tables. */
const RETIRE_OLD_TABLES = `
  DROP TRIGGER users_to_accounts ON app.users;
  DROP TRIGGER user_blocks_to_api_key_blocks ON app.user_blocks;
  DROP TABLE app.rpc_accounts, app.github_accounts, app.api_key_blocks;`;

let created = false;
let runtime: PgStoreRuntime | undefined;

describe(
  "migration 0108 gives the account id sequences to the typed tables",
  { concurrency: false },
  () => {
    before(async () => {
      await admin.connect();
      await admin.query(`CREATE DATABASE ${database}`);
      created = true;
      await control.connect();
      for (const file of [
        "0010_account_state.sql",
        "0033_account_numeric.sql",
        "0035_usage_row_identity.sql",
        "0036_usage_row_identity_activate.sql",
        "0066_account_api_keys.sql",
      ])
        await inTransaction(migration(file));
      await control.query(
        "INSERT INTO app.rpc_accounts(ss58, tier, created_at, last_login_at) VALUES " +
          "($1, 'free', $3, NULL), ($2, 'paid', $3, NULL)",
        [ALICE, BOB, CREATED],
      );
      await control.query(
        "INSERT INTO app.github_accounts(github_user_id, github_login, tier, created_at, last_login_at) " +
          "VALUES (9001, 'octo', 'community', $1, NULL)",
        [CREATED],
      );
      await control.query(
        "INSERT INTO app.api_key_blocks(account_kind, account_id, reason_code, note, blocked_at, blocked_by, unblocked_at, unblocked_note) " +
          "VALUES ('rpc', 2, 'billing_unpaid', 'unpaid', $1, 'ops', NULL, NULL)",
        [CREATED],
      );
      await inTransaction(migration("0083_users_and_usage.sql"));
    });

    after(async () => {
      await runtime?.close();
      await control.end();
      if (created) await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.end();
    });

    it("without 0108, dropping the old table takes the sign-up sequence with it", async () => {
      await control.query("BEGIN");
      try {
        await control.query(
          RETIRE_OLD_TABLES.replace(
            "app.rpc_accounts, app.github_accounts, app.api_key_blocks",
            "app.rpc_accounts, app.github_accounts",
          ),
        );
        await assert.rejects(
          control.query("SELECT nextval('app.rpc_accounts_id_seq')"),
          /does not exist/,
        );
      } finally {
        await control.query("ROLLBACK");
      }
      // And the block sequence is the old table's own: the drop refuses.
      await control.query("BEGIN");
      try {
        await assert.rejects(
          control.query("DROP TABLE app.api_key_blocks"),
          /depend/,
        );
      } finally {
        await control.query("ROLLBACK");
      }
    });

    it("moves each sequence to its typed table at the position it stood", async () => {
      await inTransaction(
        migration("0108_account_sequences_owned_by_typed_tables.sql"),
      );
      const owners = (
        await control.query(
          "SELECT s.relname AS sequence, t.relname AS owner " +
            "FROM pg_catalog.pg_depend d " +
            "JOIN pg_catalog.pg_class s ON s.oid = d.objid " +
            "JOIN pg_catalog.pg_class t ON t.oid = d.refobjid " +
            "WHERE d.deptype = 'a' AND s.relkind = 'S' AND s.relname IN " +
            "('rpc_accounts_id_seq', 'github_accounts_id_seq', 'api_key_blocks_id_seq') " +
            "ORDER BY 1",
        )
      ).rows;
      assert.deepEqual(owners, [
        { sequence: "api_key_blocks_id_seq", owner: "user_blocks" },
        { sequence: "github_accounts_id_seq", owner: "users" },
        { sequence: "rpc_accounts_id_seq", owner: "users" },
      ]);
      assert.equal(
        await value("SELECT last_value FROM app.rpc_accounts_id_seq"),
        "2",
      );
      assert.equal(
        await value("SELECT last_value FROM app.github_accounts_id_seq"),
        "1",
      );
      assert.equal(
        await value("SELECT last_value FROM app.api_key_blocks_id_seq"),
        "1",
      );
    });

    it("after the old tables are dropped, sign-ups and blocks take the next ids", async () => {
      await inTransaction(RETIRE_OLD_TABLES);
      runtime = createPgStoreRuntime(
        {
          connectionString: target.toString(),
          maxConnections: 2,
          connectionTimeoutMillis: 2000,
          idleTimeoutMillis: 1000,
          statementTimeoutMillis: 5000,
          onIdleError() {},
        },
        (config: PoolConfig) => new Pool(config),
      );
      const users = createPgAccountUsers(runtime);
      const carol = await users.signInWallet(CAROL, CREATED + 1000);
      assert.equal(carol.id, 3);
      const alice = await users.signInWallet(ALICE, CREATED + 2000);
      assert.equal(alice.id, 1);
      const github = await users.signInGithub(9002, "cat", CREATED + 3000);
      assert.equal(github.id, 2);
      assert.equal(
        await value(
          "INSERT INTO app.user_blocks(user_kind, user_id, reason_code, blocked_at) " +
            "VALUES ('rpc', 3, 'abuse_manual', now()) RETURNING id",
        ),
        "2",
      );
    });
  },
);
