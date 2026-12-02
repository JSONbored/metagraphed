import assert from "node:assert/strict";
import { test } from "vitest";
import { createPgAccountUsers } from "../src/account-users-pg.ts";
import type { PgStoreRuntime } from "../src/pg-store-runtime.ts";

/** A runtime whose every statement is recorded and answered by `answer`. */
function fixture(answer: (text: string) => unknown) {
  const statements: { text: string; values: unknown[] }[] = [];
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(callback) {
      return callback({
        async query<Row>() {
          return [] as Row[];
        },
        async first<Row>(text: string, values: unknown[] = []) {
          statements.push({ text, values });
          return (answer(text) ?? null) as Row | null;
        },
        async run() {
          return { changes: 0 };
        },
      });
    },
  };
  return { statements, users: createPgAccountUsers(runtime) };
}

const NOW = Date.UTC(2026, 11, 1, 10, 0, 0, 123);

test("a wallet signs in on its own kind's sequence, keeping its first creation time", async () => {
  const f = fixture(() => ({ id: "7", ss58: "5Fixture", tier: "community" }));
  assert.deepEqual(await f.users.signInWallet("5Fixture", NOW), {
    id: 7,
    ss58: "5Fixture",
    tier: "community",
  });
  const [statement] = f.statements;
  assert.match(
    statement!.text,
    /^INSERT INTO app\.users \(kind, id, ss58, created_at, last_login_at\) VALUES \('rpc', nextval\('app\.rpc_accounts_id_seq'\), \?, \?, \?\) ON CONFLICT \(ss58\) DO UPDATE SET last_login_at = EXCLUDED\.last_login_at /,
  );
  // Both times are the request's own clock, to the millisecond.
  assert.deepEqual(statement!.values, [
    "5Fixture",
    new Date(NOW),
    new Date(NOW),
  ]);
});

test("a GitHub account signs in on the GitHub sequence and refreshes its login name", async () => {
  const f = fixture(() => ({ id: 3, github_login: "renamed", tier: "free" }));
  assert.deepEqual(await f.users.signInGithub(99, "renamed", NOW), {
    id: 3,
    github_login: "renamed",
    tier: "free",
  });
  const [statement] = f.statements;
  assert.match(statement!.text, /nextval\('app\.github_accounts_id_seq'\)/);
  assert.match(
    statement!.text,
    /ON CONFLICT \(github_user_id\) DO UPDATE SET github_login = EXCLUDED\.github_login, last_login_at = EXCLUDED\.last_login_at/,
  );
  assert.deepEqual(statement!.values, [
    99,
    "renamed",
    new Date(NOW),
    new Date(NOW),
  ]);
});

test("a sign-in the store answers with no user, or no usable id, fails loudly", async () => {
  for (const answer of [null, { id: "0" }, { id: "-1" }, { id: "x" }]) {
    const f = fixture(() => answer);
    await assert.rejects(f.users.signInWallet("5Fixture", NOW));
    await assert.rejects(f.users.signInGithub(1, "fixture", NOW));
  }
});

test("a tier is read by kind and id, and no user is null rather than a default", async () => {
  const found = fixture(() => ({ tier: "paid" }));
  assert.equal(await found.users.tier("github", 5), "paid");
  assert.deepEqual(found.statements[0], {
    text: "SELECT tier FROM app.users WHERE kind = ? AND id = ?",
    values: ["github", 5],
  });
  assert.equal(await fixture(() => null).users.tier("rpc", 5), null);
});

test("a promotion moves the wallet user and counts the live keys that carry its tier", async () => {
  const f = fixture((text) =>
    text.startsWith("UPDATE") ? { id: "11" } : { n: 4 },
  );
  assert.equal(await f.users.promote("5Fixture", "paid"), 4);
  assert.deepEqual(
    f.statements.map((statement) => statement.values),
    [["paid", "5Fixture"], [11]],
  );
  assert.match(
    f.statements[0]!.text,
    /^UPDATE app\.users SET tier = \? WHERE kind = 'rpc' AND ss58 = \?/,
  );
  assert.match(
    f.statements[1]!.text,
    /FROM app\.account_api_keys WHERE account_kind = 'rpc' AND account_id = \? AND revoked_at IS NULL/,
  );
  // No user moves nothing; a count the store does not answer is none.
  const none = fixture(() => null);
  assert.equal(await none.users.promote("5Nobody", "paid"), null);
  assert.equal(none.statements.length, 1);
  const uncounted = fixture((text) =>
    text.startsWith("UPDATE") ? { id: 2 } : null,
  );
  assert.equal(await uncounted.users.promote("5Fixture", "free"), 0);
});
