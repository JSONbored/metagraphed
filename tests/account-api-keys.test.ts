import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  ACCOUNT_API_KEY_LIMIT,
  ACCOUNT_API_KEY_SCOPE,
  accountApiKeyDigest,
  accountApiKeySecretMatches,
  generateAccountApiKey,
  isAccountApiKeyId,
  parseAccountApiKey,
} from "../src/account-api-keys.ts";
import { createPgAccountApiKeys } from "../src/account-api-keys-pg.ts";
import type { PgTransaction } from "../src/pg-pool.ts";
import { sha256Hex } from "../src/sha256-hex.ts";

const KEY_ID = "0123456789abcdef";
const SECRET = "fe".repeat(32);

describe("the key form", () => {
  test("a minted key is mg_<16 hex>_<64 hex>, fresh every time, and parses back into its parts", () => {
    const minted = generateAccountApiKey();
    assert.match(minted.key, /^mg_[0-9a-f]{16}_[0-9a-f]{64}$/);
    assert.equal(minted.key, `mg_${minted.keyId}_${minted.secret}`);
    assert.deepEqual(parseAccountApiKey(minted.key), {
      keyId: minted.keyId,
      secret: minted.secret,
    });
    assert.notEqual(generateAccountApiKey().key, minted.key);
    assert.ok(isAccountApiKeyId(minted.keyId));
  });

  test("anything not in the form is no key of this store", () => {
    for (const value of [
      undefined,
      42,
      "",
      `Bearer mg_${KEY_ID}_${SECRET}`,
      `mg_${KEY_ID}_${SECRET}0`,
      `mg_${KEY_ID.toUpperCase()}_${SECRET}`,
      `mg_${KEY_ID}${SECRET}`,
      "mg_aVeryOpaqueUnkeyGeneratedSuffixHere",
    ])
      assert.equal(parseAccountApiKey(value), null, String(value));
    for (const value of [undefined, "", KEY_ID.slice(1), `${KEY_ID}0`, "key_1"])
      assert.equal(isAccountApiKeyId(value), false, String(value));
  });

  test("only the secret's SHA-256 is compared, and only a digest of its length can match", async () => {
    const digest = await accountApiKeyDigest(SECRET);
    assert.equal(digest, await sha256Hex(SECRET));
    assert.equal(await accountApiKeySecretMatches(SECRET, digest), true);
    assert.equal(
      await accountApiKeySecretMatches(SECRET.replace("f", "0"), digest),
      false,
    );
    for (const stored of [null, 42, digest.slice(1), `${digest}0`, SECRET])
      assert.equal(
        await accountApiKeySecretMatches(SECRET, stored),
        false,
        String(stored),
      );
  });
});

interface Statement {
  text: string;
  values: unknown[];
}

/** A transaction runner that answers each statement from `answer` and
 * records it, as the PostgreSQL store sees its pool. */
function scripted(
  answer: (statement: Statement) => unknown[] | Promise<unknown[]>,
) {
  const statements: Statement[] = [];
  const tx: PgTransaction = {
    async query<Row>(text: string, values: unknown[] = []) {
      statements.push({ text, values });
      return (await answer({ text, values })) as Row[];
    },
    async first<Row>(text: string, values: unknown[] = []) {
      statements.push({ text, values });
      return (((await answer({ text, values })) as Row[])[0] ?? null) as Row;
    },
    async run(text: string, values: unknown[] = []) {
      statements.push({ text, values });
      return { changes: (await answer({ text, values })).length };
    },
  };
  return {
    statements,
    store: createPgAccountApiKeys({
      transaction: (callback) => callback(tx),
    }),
  };
}

describe("the PostgreSQL key store", () => {
  test("mint locks the account, counts its live keys and stores only the secret's digest", async () => {
    const created = new Date("2026-12-01T09:00:00Z");
    const { store, statements } = scripted(({ text }) =>
      text.includes("FOR UPDATE")
        ? [{ tier: "pro" }]
        : text.includes("count(*)")
          ? [{ n: ACCOUNT_API_KEY_LIMIT - 1 }]
          : [{ created_at: created }],
    );
    const minted = await store.mint(7);
    assert.ok(minted.ok);
    assert.equal(minted.tier, "pro");
    assert.equal(minted.createdAt, created.getTime());
    const parts = parseAccountApiKey(minted.key)!;
    assert.equal(parts.keyId, minted.keyId);
    assert.deepEqual(
      statements.map((s) => s.values),
      [
        [7],
        [7],
        [minted.keyId, await sha256Hex(parts.secret), 7, ACCOUNT_API_KEY_SCOPE],
      ],
    );
    assert.match(
      statements[0]!.text,
      /FROM app\.users WHERE kind = 'rpc' AND id = \? FOR UPDATE/,
    );
    assert.match(statements[2]!.text, /decode\(\?, 'hex'\)/);
    // The raw key and its secret never reach a statement.
    assert.ok(!JSON.stringify(statements).includes(parts.secret));
  });

  test("mint refuses an account at its limit, a missing account and a malformed id", async () => {
    const full = scripted(({ text }) =>
      text.includes("FOR UPDATE")
        ? [{ tier: null }]
        : [{ n: ACCOUNT_API_KEY_LIMIT }],
    );
    assert.deepEqual(await full.store.mint(7), { ok: false, reason: "limit" });
    assert.equal(full.statements.length, 2);

    const missing = scripted(() => []);
    assert.deepEqual(await missing.store.mint(7), {
      ok: false,
      reason: "no_account",
    });
    assert.equal(missing.statements.length, 1);

    const untouched = scripted(() => {
      throw new Error("not reached");
    });
    for (const id of [0, -1, 1.5, Number.NaN, 2 ** 53])
      assert.deepEqual(await untouched.store.mint(id), {
        ok: false,
        reason: "no_account",
      });
    assert.equal(untouched.statements.length, 0);
  });

  test("mint with no live-key count reads as none, and the account's default tier stands in for a blank one", async () => {
    const { store } = scripted(({ text }) =>
      text.includes("FOR UPDATE")
        ? [{ tier: "" }]
        : text.includes("count(*)")
          ? []
          : [{ created_at: "2026-12-01T09:00:00Z" }],
    );
    const minted = await store.mint(7);
    assert.ok(minted.ok);
    assert.equal(minted.tier, "free");
  });

  test("mint fails loudly when the store answers no creation time", async () => {
    const { store } = scripted(({ text }) =>
      text.includes("FOR UPDATE")
        ? [{ tier: "free" }]
        : text.includes("count(*)")
          ? [{ n: 0 }]
          : [{ created_at: "not a time" }],
    );
    await assert.rejects(store.mint(7), /no creation time/);
  });

  test("list maps the account's rows newest first and drops a row it cannot read", async () => {
    const { store, statements } = scripted(() => [
      {
        prefix: KEY_ID,
        tier: "pro",
        created_at: new Date(2000),
        last_used_at: new Date(3000),
        revoked_at: null,
      },
      {
        prefix: "fedcba9876543210",
        tier: null,
        created_at: "1970-01-01T00:00:01Z",
        last_used_at: null,
        revoked_at: "1970-01-01T00:00:04Z",
      },
      { prefix: "not-a-key-id", created_at: new Date(1) },
      { prefix: KEY_ID, created_at: null },
    ]);
    assert.deepEqual(await store.list(7), [
      {
        keyId: KEY_ID,
        tier: "pro",
        createdAt: 2000,
        lastUsedAt: 3000,
        revokedAt: null,
      },
      {
        keyId: "fedcba9876543210",
        tier: "free",
        createdAt: 1000,
        lastUsedAt: null,
        revokedAt: 4000,
      },
    ]);
    assert.deepEqual(statements[0]!.values, [7, 100]);
    assert.deepEqual(await store.list(0), []);
    assert.equal(statements.length, 1);
  });

  test("revoke names the account and the key, and answers whether the account holds it", async () => {
    const held = scripted(() => [{ prefix: KEY_ID }]);
    assert.equal(await held.store.revoke(7, KEY_ID), true);
    assert.deepEqual(held.statements[0]!.values, [KEY_ID, 7]);
    assert.match(held.statements[0]!.text, /COALESCE\(revoked_at, now\(\)\)/);
    const other = scripted(() => []);
    assert.equal(await other.store.revoke(7, KEY_ID), false);
    for (const [account, key] of [
      [0, KEY_ID],
      [7, "key_fixture"],
    ] as const)
      assert.equal(await other.store.revoke(account, key), false);
    assert.equal(other.statements.length, 1);
  });

  test("authenticate: a live key verifies with its account and tier, and stamps a stale last use", async () => {
    const digest = await sha256Hex(SECRET);
    const { store, statements } = scripted(({ text }) =>
      text.startsWith("SELECT")
        ? [
            {
              digest,
              revoked: false,
              account_id: "7",
              tier: "pro",
              stale: true,
            },
          ]
        : [{}],
    );
    assert.deepEqual(
      await store.authenticate({ keyId: KEY_ID, secret: SECRET }),
      { status: "valid", keyId: KEY_ID, accountId: 7, tier: "pro" },
    );
    assert.deepEqual(statements[0]!.values, [KEY_ID, ACCOUNT_API_KEY_SCOPE]);
    assert.match(statements[1]!.text, /SET last_used_at = now\(\)/);
    assert.deepEqual(statements[1]!.values, [KEY_ID]);
  });

  test("authenticate: a key used within the minute writes nothing", async () => {
    const digest = await sha256Hex(SECRET);
    const { store, statements } = scripted(() => [
      { digest, revoked: false, account_id: "7", tier: null, stale: false },
    ]);
    assert.deepEqual(
      await store.authenticate({ keyId: KEY_ID, secret: SECRET }),
      { status: "valid", keyId: KEY_ID, accountId: 7, tier: "free" },
    );
    assert.equal(statements.length, 1);
  });

  test("authenticate: the secret is checked before revocation, so a prefix alone learns nothing", async () => {
    const digest = await sha256Hex(SECRET);
    const revoked = scripted(() => [
      { digest, revoked: true, account_id: "7", tier: "free", stale: true },
    ]);
    assert.deepEqual(
      await revoked.store.authenticate({ keyId: KEY_ID, secret: SECRET }),
      { status: "revoked" },
    );
    assert.deepEqual(
      await revoked.store.authenticate({
        keyId: KEY_ID,
        secret: SECRET.replace("f", "0"),
      }),
      { status: "invalid" },
    );
    // A revoked key is never stamped as used.
    assert.ok(revoked.statements.every((s) => s.text.startsWith("SELECT")));
  });

  test("authenticate: an unknown key, an unreadable revocation and an unusable account fail closed", async () => {
    const digest = await sha256Hex(SECRET);
    const unknown = scripted(() => []);
    assert.deepEqual(
      await unknown.store.authenticate({ keyId: KEY_ID, secret: SECRET }),
      { status: "invalid" },
    );
    const unreadable = scripted(() => [
      { digest, revoked: null, account_id: "7", tier: "free", stale: false },
    ]);
    assert.deepEqual(
      await unreadable.store.authenticate({ keyId: KEY_ID, secret: SECRET }),
      { status: "revoked" },
    );
    for (const account_id of ["0", "-3", "x", null])
      assert.deepEqual(
        await scripted(() => [
          { digest, revoked: false, account_id, tier: "free", stale: true },
        ]).store.authenticate({ keyId: KEY_ID, secret: SECRET }),
        { status: "invalid" },
        String(account_id),
      );
  });

  test("a failure of the pool is thrown to the caller, never answered as a verdict", async () => {
    const { store } = scripted(() => {
      throw new Error("PostgreSQL runtime is at capacity");
    });
    await assert.rejects(
      store.authenticate({ keyId: KEY_ID, secret: SECRET }),
      /at capacity/,
    );
    await assert.rejects(store.mint(7), /at capacity/);
    await assert.rejects(store.list(7), /at capacity/);
    await assert.rejects(store.revoke(7, KEY_ID), /at capacity/);
  });
});
