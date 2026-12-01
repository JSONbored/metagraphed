import assert from "node:assert/strict";
import { test } from "vitest";
import { selectedAccountBlockStore } from "../src/account-block-store.ts";
import { createPgAccountBlocks } from "../src/account-block-pg.ts";
import type { PgStoreRuntime } from "../src/pg-store-runtime.ts";

test("native block authority is explicit and malformed presence cannot fall back", () => {
  for (const env of [null, undefined, false, "invalid", {}])
    assert.equal(selectedAccountBlockStore(env), null);
  for (const value of [null, {}, { read: true }])
    assert.throws(
      () => selectedAccountBlockStore({ ACCOUNT_BLOCK_STORE: value }),
      /incomplete/,
    );
  const store = {
    read: async () => ({ blocked: false, reasonCode: null, message: null }),
  };
  assert.equal(
    selectedAccountBlockStore({ ACCOUNT_BLOCK_STORE: store }),
    store,
  );
});

function ledger(answers: {
  first?: (text: string, values: unknown[]) => unknown;
  query?: () => unknown[];
}) {
  const statements: { text: string; values: unknown[] }[] = [];
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(callback) {
      return callback({
        async query<Row>(text: string, values: unknown[] = []) {
          statements.push({ text, values });
          return (answers.query?.() ?? []) as Row[];
        },
        async run() {
          return { changes: 0 };
        },
        async first<Row>(text: string, values: unknown[] = []) {
          statements.push({ text, values });
          return (answers.first?.(text, values) ?? null) as Row | null;
        },
      });
    },
  };
  return { statements, store: createPgAccountBlocks(runtime) };
}

test("the gate's authority reads a user's active block by kind and id, and exposes only published reasons", async () => {
  let found = true;
  const f = ledger({
    first: () =>
      found ? { reason_code: "billing_unpaid", blocked_at: "5" } : null,
  });
  // No user holds an id that is not a positive safe integer.
  for (const id of [0, -1, 0.5, Infinity, 9007199254740992])
    assert.equal((await f.store.read(id, "rpc")).blocked, false);
  assert.equal(f.statements.length, 0);
  const verdict = await f.store.read(42, "github");
  assert.equal(verdict.blocked, true);
  assert.equal(verdict.reasonCode, "billing_unpaid");
  assert.match(
    f.statements[0]!.text,
    /FROM app\.user_blocks WHERE user_kind = \? AND user_id = \? AND unblocked_at IS NULL$/,
  );
  assert.deepEqual(f.statements[0]!.values, ["github", 42]);
  found = false;
  assert.equal((await f.store.read(42, "github")).blocked, false);
});

test("a user's current block carries its time as epoch milliseconds", async () => {
  const f = ledger({
    first: () => ({ reason_code: "abuse_manual", blocked_at: "1764583200123" }),
  });
  assert.deepEqual(await f.store.current("rpc", 7), {
    reason_code: "abuse_manual",
    blocked_at: 1764583200123,
  });
  assert.match(
    f.statements[0]!.text,
    /floor\(extract\(epoch FROM blocked_at\) \* 1000\)::bigint::text AS blocked_at/,
  );
  assert.equal(await f.store.current("rpc", 0), null);
  assert.equal(f.statements.length, 1);
  assert.equal(await ledger({}).store.current("rpc", 7), null);
});

test("a block lands only on a user, once: no user, a fresh block and a block already in place", async () => {
  const input = {
    accountKind: "rpc" as const,
    accountId: 9,
    reasonCode: "abuse_scraping" as const,
    note: "fixture",
    blockedBy: "ops",
    nowMs: 1764583200123,
  };
  assert.equal(
    await ledger({}).store.block({ ...input, accountId: 0 }),
    "no_user",
  );
  const missing = ledger({});
  assert.equal(await missing.store.block(input), "no_user");
  assert.equal(missing.statements.length, 1);
  assert.match(
    missing.statements[0]!.text,
    /FROM app\.users WHERE kind = \? AND id = \? FOR KEY SHARE/,
  );
  const fresh = ledger({
    first: (text) =>
      text.startsWith("SELECT") ? { "?column?": 1 } : { id: 3 },
  });
  assert.equal(await fresh.store.block(input), "blocked");
  assert.match(
    fresh.statements[1]!.text,
    /ON CONFLICT DO NOTHING RETURNING id$/,
  );
  assert.deepEqual(fresh.statements[1]!.values, [
    "rpc",
    9,
    "abuse_scraping",
    "fixture",
    new Date(input.nowMs),
    "ops",
  ]);
  const held = ledger({
    first: (text) => (text.startsWith("SELECT") ? { "?column?": 1 } : null),
  });
  assert.equal(await held.store.block(input), "already_blocked");
});

test("an unblock stamps the active block and says whether there was one", async () => {
  const input = {
    accountKind: "github" as const,
    accountId: 4,
    note: "cleared",
    nowMs: 1764583200123,
  };
  assert.equal(
    await ledger({}).store.unblock({ ...input, accountId: -4 }),
    false,
  );
  const lifted = ledger({ first: () => ({ id: 1 }) });
  assert.equal(await lifted.store.unblock(input), true);
  assert.match(
    lifted.statements[0]!.text,
    /^UPDATE app\.user_blocks SET unblocked_at = \?, unblocked_note = \? WHERE user_kind = \? AND user_id = \? AND unblocked_at IS NULL/,
  );
  assert.deepEqual(lifted.statements[0]!.values, [
    new Date(input.nowMs),
    "cleared",
    "github",
    4,
  ]);
  assert.equal(await ledger({}).store.unblock(input), false);
});

test("the active list is every unlifted block by user, with numeric ids and times", async () => {
  const f = ledger({
    query: () => [
      {
        account_kind: "github",
        account_id: "2",
        reason_code: "abuse_manual",
        blocked_at: "10",
      },
    ],
  });
  assert.deepEqual(await f.store.active(), [
    {
      account_kind: "github",
      account_id: 2,
      reason_code: "abuse_manual",
      blocked_at: 10,
    },
  ]);
  assert.match(
    f.statements[0]!.text,
    /WHERE unblocked_at IS NULL ORDER BY user_kind, user_id$/,
  );
});
