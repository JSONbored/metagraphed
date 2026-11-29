import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  ACCOUNT_AUDIENCE,
  API_KEY_AUDIENCE,
  API_KEY_LIFETIME_MS,
  API_KEY_SCOPE,
  createPgIdentityPlane,
  isPlaneKeyId,
  PlaneDenied,
  PlaneKeyLimit,
  selectedIdentityPlane,
  walletSubject,
} from "../src/identity-plane.ts";
import { sha256Hex } from "../src/sha256-hex.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

type Call = { text: string; values: unknown[] };

/** One login's statements, in order; each answer is a row list or an error. */
function fakeRuntime(answers: (Record<string, unknown>[] | Error)[] = []) {
  const calls: Call[] = [];
  const next = () => {
    const answer = answers.shift() ?? [];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return {
    calls,
    runtime: {
      producer: {
        query: async (text: string, values: unknown[] = []) => {
          calls.push({ text, values });
          return next();
        },
        first: async (text: string, values: unknown[] = []) => {
          calls.push({ text, values });
          return next()[0] ?? null;
        },
        run: async (text: string, values: unknown[] = []) => {
          calls.push({ text, values });
          next();
          return { changes: 0 };
        },
      },
    } as never,
  };
}

const sqlError = (code: string) =>
  Object.assign(new Error(`sqlstate ${code}`), { code });
const PUBLIC_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const SS58 = encodeAccountId32(PUBLIC_KEY)!;
const SUBJECT = [...PUBLIC_KEY]
  .map((b) => b.toString(16).padStart(2, "0"))
  .join("");
const KEY_ID = "4d1f7b0e-8f3a-4c2d-9b1e-1a2b3c4d5e6f";
const NOW = Date.UTC(2026, 10, 28, 20, 0, 0);

describe("a wallet login opens its plane session", () => {
  test("begin then complete, as the issuer, with the token's digest and the address's key", async () => {
    const issuer = fakeRuntime([[], [{ status: "authenticated" }]]);
    const app = fakeRuntime();
    const plane = createPgIdentityPlane(
      { app: app.runtime, issuer: issuer.runtime },
      () => NOW,
    );
    const outcome = await plane.openWalletSession(
      SS58,
      "session-token",
      NOW + 3_600_000,
    );
    assert.equal(outcome, "authenticated");
    assert.equal(app.calls.length, 0);
    const [begin, complete] = issuer.calls;
    assert.match(begin!.text, /app\.begin_login\(\?, 'wallet'/);
    const state = begin!.values[0];
    assert.match(String(state), /^[0-9a-f]{64}$/);
    assert.match(complete!.text, /app\.complete_login\(\?, 'wallet'/);
    assert.deepEqual(complete!.values.slice(0, 4), [
      state,
      SUBJECT,
      SS58,
      await sha256Hex("session-token"),
    ]);
    // Held a minute inside the hour complete_login allows.
    assert.equal(
      complete!.values[4],
      new Date(NOW + 59 * 60_000).toISOString(),
    );
  });

  test("a disabled account is blocked, anything else invalid, a bad address never asked", async () => {
    const blocked = fakeRuntime([[], [{ status: "blocked" }]]);
    const plane = createPgIdentityPlane({
      app: fakeRuntime().runtime,
      issuer: blocked.runtime,
    });
    assert.equal(
      await plane.openWalletSession(SS58, "t", NOW + 1000),
      "blocked",
    );
    const odd = fakeRuntime([[], [{ status: "surprising" }]]);
    const plane2 = createPgIdentityPlane({
      app: fakeRuntime().runtime,
      issuer: odd.runtime,
    });
    assert.equal(
      await plane2.openWalletSession(SS58, "t", NOW + 1000),
      "invalid",
    );
    const never = fakeRuntime();
    const plane3 = createPgIdentityPlane({
      app: fakeRuntime().runtime,
      issuer: never.runtime,
    });
    assert.equal(
      await plane3.openWalletSession("not-an-address", "t", NOW + 1000),
      "invalid",
    );
    assert.equal(never.calls.length, 0);
  });
});

describe("keys", () => {
  test("a key is minted for this API's audience and scope, keeping only its digest", async () => {
    const app = fakeRuntime([[{ key_id: KEY_ID }]]);
    const plane = createPgIdentityPlane(
      { app: app.runtime, issuer: fakeRuntime().runtime },
      () => NOW,
    );
    const minted = await plane.createApiKey("session-token");
    assert.equal(minted.keyId, KEY_ID);
    assert.match(minted.key, /^mg_[A-Za-z0-9_-]{43}$/);
    assert.equal(minted.expiresAt, NOW + API_KEY_LIFETIME_MS);
    const [call] = app.calls;
    assert.match(call!.text, /app\.create_api_key\(/);
    assert.deepEqual(call!.values, [
      await sha256Hex("session-token"),
      ACCOUNT_AUDIENCE,
      await sha256Hex(minted.key),
      "API key",
      API_KEY_AUDIENCE,
      [API_KEY_SCOPE],
      new Date(NOW + API_KEY_LIFETIME_MS).toISOString(),
    ]);
    // The raw key never reaches the database.
    assert.ok(!JSON.stringify(app.calls).includes(minted.key));
    const second = fakeRuntime([[{ key_id: KEY_ID }]]);
    const again = await createPgIdentityPlane({
      app: second.runtime,
      issuer: fakeRuntime().runtime,
    }).createApiKey("session-token");
    assert.notEqual(again.key, minted.key);
  });

  test("the plane's refusals are named: denied, at the limit, or no key id", async () => {
    const mint = (answer: Record<string, unknown>[] | Error) =>
      createPgIdentityPlane({
        app: fakeRuntime([answer]).runtime,
        issuer: fakeRuntime().runtime,
      }).createApiKey("t");
    await assert.rejects(mint(sqlError("42501")), PlaneDenied);
    await assert.rejects(mint(sqlError("54000")), PlaneKeyLimit);
    await assert.rejects(mint(sqlError("08006")), /sqlstate 08006/);
    await assert.rejects(mint([{ key_id: "key_abc" }]), /no key id/);
    // A code that is no SQLSTATE string names no refusal: the error passes on.
    await assert.rejects(
      mint(Object.assign(new Error("odd code"), { code: 42 })),
      /odd code/,
    );
    // Nor does a thrown value that is not an Error, which becomes one.
    const thrown = createPgIdentityPlane({
      app: {
        producer: {
          first: async () => {
            throw "connection reset";
          },
        },
      } as never,
      issuer: fakeRuntime().runtime,
    });
    await assert.rejects(thrown.createApiKey("t"), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "connection reset");
      return true;
    });
  });

  test("a list holds only this API's keys, with times as epoch milliseconds", async () => {
    const created = new Date(NOW - 1000);
    const app = fakeRuntime([
      [
        {
          key_id: KEY_ID,
          audience: API_KEY_AUDIENCE,
          created_at: created,
          expires_at: "2027-11-28T20:00:00.000Z",
          revoked_at: null,
        },
        {
          key_id: "5e2a8c1f-0b3d-4e5f-8a9b-0c1d2e3f4a5b",
          audience: "https://other.example/mcp",
          created_at: created,
          expires_at: created,
          revoked_at: null,
        },
        {
          // A time the driver cannot read is no listing.
          key_id: "6f3b9d2a-1c4e-4f60-9b7a-2d3e4f5a6b7c",
          audience: API_KEY_AUDIENCE,
          created_at: "not a time",
          expires_at: created,
          revoked_at: null,
        },
      ],
    ]);
    const plane = createPgIdentityPlane({
      app: app.runtime,
      issuer: fakeRuntime().runtime,
    });
    assert.deepEqual(await plane.listApiKeys("t"), [
      {
        keyId: KEY_ID,
        createdAt: created.getTime(),
        expiresAt: Date.parse("2027-11-28T20:00:00.000Z"),
        revokedAt: null,
      },
    ]);
    assert.deepEqual(app.calls[0]!.values, [
      await sha256Hex("t"),
      ACCOUNT_AUDIENCE,
    ]);
    await assert.rejects(
      createPgIdentityPlane({
        app: fakeRuntime([sqlError("42501")]).runtime,
        issuer: fakeRuntime().runtime,
      }).listApiKeys("t"),
      PlaneDenied,
    );
  });

  test("a revoke names a UUID or asks nothing", async () => {
    const app = fakeRuntime([[{ revoked: true }], [{ revoked: false }]]);
    const plane = createPgIdentityPlane({
      app: app.runtime,
      issuer: fakeRuntime().runtime,
    });
    assert.equal(await plane.revokeApiKey("t", KEY_ID), true);
    assert.equal(await plane.revokeApiKey("t", KEY_ID), false);
    assert.equal(await plane.revokeApiKey("t", "key_abc"), false);
    assert.equal(app.calls.length, 2);
    assert.deepEqual(app.calls[0]!.values, [
      await sha256Hex("t"),
      ACCOUNT_AUDIENCE,
      KEY_ID,
    ]);
    await assert.rejects(
      createPgIdentityPlane({
        app: fakeRuntime([sqlError("42501")]).runtime,
        issuer: fakeRuntime().runtime,
      }).revokeApiKey("t", KEY_ID),
      PlaneDenied,
    );
  });

  test("only an API key authenticates, by its digest, for this API's audience and scope", async () => {
    const app = fakeRuntime([
      [
        {
          account_id: "acct",
          credential_kind: "api_key",
          expires_at: "2027-01-01T00:00:00Z",
        },
      ],
      [
        {
          account_id: "acct",
          credential_kind: "session",
          expires_at: "2027-01-01T00:00:00Z",
        },
      ],
      [],
      [{ account_id: "acct", credential_kind: "api_key", expires_at: null }],
    ]);
    const plane = createPgIdentityPlane({
      app: app.runtime,
      issuer: fakeRuntime().runtime,
    });
    assert.deepEqual(await plane.authenticateApiKey("mg_key"), {
      accountId: "acct",
      expiresAt: Date.parse("2027-01-01T00:00:00Z"),
    });
    assert.equal(await plane.authenticateApiKey("mg_key"), null);
    assert.equal(await plane.authenticateApiKey("mg_key"), null);
    // A key the plane holds with no expiry reads as expiring at the epoch.
    assert.deepEqual(await plane.authenticateApiKey("mg_key"), {
      accountId: "acct",
      expiresAt: 0,
    });
    assert.deepEqual(app.calls[0]!.values, [
      await sha256Hex("mg_key"),
      API_KEY_AUDIENCE,
      API_KEY_SCOPE,
    ]);
  });
});

test("helpers: key ids, wallet subjects and the binding selector", () => {
  assert.equal(isPlaneKeyId(KEY_ID), true);
  assert.equal(isPlaneKeyId("key_abc"), false);
  assert.equal(isPlaneKeyId(KEY_ID.toUpperCase()), false);
  assert.equal(walletSubject(SS58), SUBJECT);
  assert.equal(walletSubject("nope"), null);
  const plane = createPgIdentityPlane({
    app: fakeRuntime().runtime,
    issuer: fakeRuntime().runtime,
  });
  assert.equal(selectedIdentityPlane({ IDENTITY_PLANE: plane }), plane);
  assert.equal(selectedIdentityPlane({}), null);
  assert.equal(selectedIdentityPlane({ IDENTITY_PLANE: null }), null);
  assert.equal(selectedIdentityPlane({ IDENTITY_PLANE: "plane" }), null);
  assert.equal(
    selectedIdentityPlane({ IDENTITY_PLANE: { createApiKey() {} } }),
    null,
  );
  assert.equal(selectedIdentityPlane(null), null);
});
