// Auth.md registration's PostgreSQL store (src/agent-auth-store-pg.ts) over
// migration 0097 on PGlite: the claim, the browser approval, the tokens it
// leads to, revocation, admission caps and the hourly prune, each against the
// table's own constraints.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "vitest";
import { createPgAgentAuthStore } from "../src/agent-auth-store-pg.ts";
import {
  AGENT_AUTH_ASSERTION_SECONDS,
  AGENT_AUTH_MAX_CEREMONIES_PER_REGISTRATION,
  AGENT_AUTH_MAX_PENDING_PER_EMAIL,
  AGENT_AUTH_MAX_POLLS,
  AgentAuthCapacityError,
  type AgentAuthStore,
} from "../src/agent-auth-store.ts";
import type { PgTransaction } from "../src/pg-pool.ts";
import { agentAuthDb } from "./helpers/agent-auth-db.ts";

const T = 1_700_000_000;
const MCP = "https://api.metagraph.sh/mcp";
const MCP_CORE = "https://api.metagraph.sh/mcp/core";
const OWNER = { kind: "github", id: "7", email: "owner@example.com" } as const;

/** A distinct lowercase-hex SHA-256 shape per number. */
const hash = (n: number) => n.toString(16).padStart(64, "0");

function registration(
  over: Partial<Parameters<AgentAuthStore["createRegistration"]>[0]> = {},
) {
  return {
    id: "reg-1",
    agentName: "Agent",
    emailHint: " Owner@Example.com ",
    permissions: ["profile"],
    claimTokenHash: hash(1),
    userCodeHash: hash(2),
    createdAt: T,
    expiresAt: T + 600,
    ...over,
  };
}

function ceremony(
  over: Partial<Parameters<AgentAuthStore["createCeremony"]>[0]> = {},
) {
  return {
    stateHash: hash(10),
    registrationId: "reg-1",
    claimVersion: 1,
    cookieHash: hash(11),
    csrfHash: hash(12),
    createdAt: T + 10,
    expiresAt: T + 600,
    ...over,
  };
}

let fixture: Awaited<ReturnType<typeof agentAuthDb>>;
let store: AgentAuthStore;
beforeEach(async () => {
  fixture = await agentAuthDb();
  store = createPgAgentAuthStore(fixture.runtime);
});
afterEach(async () => fixture.close());

/** Register, sign the owner in and approve with the right code. */
async function approved(id = "reg-1", base = 0) {
  await store.createRegistration(
    registration({
      id,
      claimTokenHash: hash(base + 1),
      userCodeHash: hash(base + 2),
    }),
  );
  const keys = {
    stateHash: hash(base + 10),
    cookieHash: hash(base + 11),
  };
  await store.createCeremony(
    ceremony({ ...keys, registrationId: id, csrfHash: hash(base + 12) }),
  );
  await store.consumeOAuthState({ ...keys, now: T + 12 });
  await store.finishOAuth({ ...keys, owner: OWNER, now: T + 13 });
  return store.consumeCeremony({
    ...keys,
    csrfHash: hash(base + 12),
    userCodeHash: hash(base + 2),
    now: T + 20,
  });
}

describe("the Auth.md registration store on PostgreSQL", () => {
  test("is ready only once the migration's relations answer", async () => {
    assert.equal(await store.ready(), true);
    const bare = await agentAuthDb({ migrate: false });
    try {
      assert.equal(await createPgAgentAuthStore(bare.runtime).ready(), false);
    } finally {
      await bare.close();
    }
  });

  test("a registration is stored normalized, once, and read back by its claim", async () => {
    const created = await store.createRegistration(registration());
    assert.deepEqual(created, {
      id: "reg-1",
      agentName: "Agent",
      emailHint: "owner@example.com",
      permissions: ["profile"],
      claimVersion: 1,
      createdAt: T,
      expiresAt: T + 600,
      approvedAt: null,
      ownerKind: null,
      ownerId: null,
      ownerEmail: null,
      revokedAt: null,
    });
    // The same id, or the same claim token, is never a second registration.
    assert.equal(await store.createRegistration(registration()), null);
    assert.equal(
      await store.createRegistration(registration({ id: "reg-other" })),
      null,
    );
    assert.deepEqual(await store.getRegistration("reg-1"), created);
    assert.equal(await store.getRegistration("reg-none"), null);
    assert.deepEqual(await store.readClaim(hash(1), T + 1), created);
    assert.equal(await store.readClaim(hash(1), T + 600), null);
    assert.equal(await store.readClaim(hash(99), T + 1), null);
  });

  test("one address holds only a few live pending registrations", async () => {
    const pending = (n: number, over = {}) =>
      store.createRegistration(
        registration({
          id: `reg-${n}`,
          claimTokenHash: hash(100 + n),
          userCodeHash: hash(200 + n),
          ...over,
        }),
      );
    for (let n = 0; n < AGENT_AUTH_MAX_PENDING_PER_EMAIL; n++)
      assert.ok(await pending(n));
    // The next for that address, however it is spelled, is refused without
    // reporting a full store; another address is still admitted.
    assert.equal(await pending(10, { emailHint: "OWNER@example.COM" }), null);
    assert.ok(await pending(11, { emailHint: "other@example.com" }));
    // A claim that has expired no longer counts against its address.
    assert.ok(await pending(12, { createdAt: T + 600, expiresAt: T + 1200 }));
  });

  test("a claim polls pending, at its interval, until the owner approves it", async () => {
    await store.createRegistration(registration());
    assert.deepEqual(await store.pollClaim(hash(99), T + 1), {
      status: "missing",
    });
    const pending = await store.pollClaim(hash(1), T + 1);
    assert.equal(pending.status, "pending");
    assert.deepEqual(await store.pollClaim(hash(1), T + 2), {
      status: "rate_limited",
      retryAfter: 4,
    });
    assert.deepEqual(await store.pollClaim(hash(1), T + 600), {
      status: "expired",
    });
  });

  test("only the verified owner's browser, with the agent's code, approves", async () => {
    await store.createRegistration(registration());
    // A ceremony needs a live, pending registration at its claim version.
    assert.equal(
      await store.createCeremony(ceremony({ expiresAt: T + 10 })),
      null,
    );
    assert.equal(
      await store.createCeremony(ceremony({ claimVersion: 2 })),
      null,
    );
    const started = await store.createCeremony(ceremony());
    assert.equal(started?.attempts, 0);
    assert.equal(started?.oauthConsumedAt, null);
    assert.equal(started?.ownerId, null);
    const keys = { stateHash: hash(10), cookieHash: hash(11) };
    assert.deepEqual(
      await store.getCeremony({ ...keys, now: T + 11 }),
      started,
    );
    assert.equal(
      await store.getCeremony({ ...keys, cookieHash: hash(13), now: T + 11 }),
      null,
    );

    // The OAuth state is spent once.
    const consumed = await store.consumeOAuthState({ ...keys, now: T + 12 });
    assert.equal(consumed?.oauthConsumedAt, T + 12);
    assert.equal(await store.consumeOAuthState({ ...keys, now: T + 12 }), null);

    // The owner must be a stored user whose address is the registration's.
    assert.equal(
      await store.finishOAuth({ ...keys, owner: OWNER, now: T + 13 }),
      null,
    );
    await fixture.addUser(7);
    assert.equal(
      await store.finishOAuth({
        ...keys,
        owner: { ...OWNER, email: "other@example.com" },
        now: T + 13,
      }),
      null,
    );
    assert.equal(
      await store.finishOAuth({
        ...keys,
        owner: { ...OWNER, id: "0" },
        now: T + 13,
      }),
      null,
    );
    const finished = await store.finishOAuth({
      ...keys,
      owner: { ...OWNER, email: " OWNER@example.com" },
      now: T + 13,
    });
    assert.equal(finished?.ownerId, "7");
    assert.equal(finished?.ownerKind, "github");
    assert.equal(finished?.ownerEmail, "owner@example.com");

    // A wrong code, or the right code with the wrong CSRF value, approves
    // nothing and spends an attempt.
    const attempt = {
      ...keys,
      csrfHash: hash(12),
      userCodeHash: hash(2),
      now: T + 20,
    };
    assert.equal(
      await store.consumeCeremony({ ...attempt, userCodeHash: hash(3) }),
      null,
    );
    assert.equal(
      await store.consumeCeremony({ ...attempt, csrfHash: hash(3) }),
      null,
    );
    assert.equal(
      (await store.getCeremony({ ...keys, now: T + 20 }))?.attempts,
      2,
    );
    const approval = await store.consumeCeremony(attempt);
    assert.equal(approval?.approvedAt, T + 20);
    assert.equal(approval?.ownerId, "7");
    assert.equal(approval?.ownerEmail, "owner@example.com");
    // Spent: a replay approves nothing, and the claim is no longer pending.
    assert.equal(await store.consumeCeremony(attempt), null);
    assert.equal(await store.readClaim(hash(1), T + 21), null);
    assert.deepEqual(await store.pollClaim(hash(1), T + 21), {
      status: "approved",
      registration: approval,
      issuedAt: T + 20,
      assertionExpiresAt: T + 20 + AGENT_AUTH_ASSERTION_SECONDS,
    });
  });

  test("approval attempts are bounded per browser ceremony", async () => {
    await fixture.addUser(7);
    await store.createRegistration(registration());
    const keys = { stateHash: hash(10), cookieHash: hash(11) };
    await store.createCeremony(ceremony());
    await store.consumeOAuthState({ ...keys, now: T + 12 });
    await store.finishOAuth({ ...keys, owner: OWNER, now: T + 13 });
    const attempt = {
      ...keys,
      csrfHash: hash(12),
      userCodeHash: hash(3),
      now: T + 20,
    };
    for (let i = 0; i < 5; i++)
      assert.equal(await store.consumeCeremony(attempt), null);
    // The sixth is refused before the code is compared, even a right one.
    assert.equal(
      await store.consumeCeremony({ ...attempt, userCodeHash: hash(2) }),
      null,
    );
    assert.equal((await store.getRegistration("reg-1"))?.approvedAt, null);
  });

  test("an approved registration issues audience-bound tokens inside its window", async () => {
    await fixture.addUser(7);
    assert.ok(await approved());
    const window = {
      registrationId: "reg-1",
      issuedAt: T + 20,
      assertionExpiresAt: T + 20 + AGENT_AUTH_ASSERTION_SECONDS,
      now: T + 30,
      expiresAt: T + 20 + AGENT_AUTH_ASSERTION_SECONDS,
    };
    assert.equal(
      await store.issueToken({ ...window, tokenHash: hash(30) }),
      true,
    );
    // The same token, another approval, a foreign audience or a lifetime past
    // the window is never issued.
    assert.equal(
      await store.issueToken({ ...window, tokenHash: hash(30) }),
      false,
    );
    for (const refused of [
      { issuedAt: T + 21 },
      { resource: "https://api.metagraph.sh/other" },
      { expiresAt: window.assertionExpiresAt + 1 },
      { expiresAt: T + 30 },
      { now: window.assertionExpiresAt },
    ])
      assert.equal(
        await store.issueToken({ ...window, tokenHash: hash(31), ...refused }),
        false,
        JSON.stringify(refused),
      );

    const resolved = await store.resolveToken(hash(30), T + 31);
    assert.equal(resolved?.id, "reg-1");
    assert.equal(resolved?.ownerId, "7");
    assert.equal(resolved?.resource, MCP);
    assert.equal(resolved?.tokenExpiresAt, window.expiresAt);
    assert.equal(await store.resolveToken(hash(30), window.expiresAt), null);
    assert.equal(await store.resolveToken(hash(99), T + 31), null);

    await store.revokeToken(hash(30));
    assert.equal(await store.resolveToken(hash(30), T + 31), null);

    assert.equal(
      await store.issueToken({
        ...window,
        tokenHash: hash(32),
        resource: MCP_CORE,
      }),
      true,
    );
    const core = await store.resolveToken(hash(32), T + 31);
    assert.equal(core?.resource, MCP_CORE);
  });

  test("only the approving owner revokes a registration, and revocation ends its tokens", async () => {
    await fixture.addUser(7);
    await approved();
    await store.issueToken({
      registrationId: "reg-1",
      issuedAt: T + 20,
      assertionExpiresAt: T + 3620,
      tokenHash: hash(30),
      now: T + 30,
      expiresAt: T + 3620,
    });
    for (const ownerId of ["8", "x", ""])
      assert.equal(
        await store.revokeRegistration({
          registrationId: "reg-1",
          ownerId,
          now: T + 40,
        }),
        false,
      );
    assert.equal(
      await store.revokeRegistration({
        registrationId: "reg-1",
        ownerId: "7",
        now: T + 40,
      }),
      true,
    );
    assert.equal(
      await store.revokeRegistration({
        registrationId: "reg-1",
        ownerId: "7",
        now: T + 41,
      }),
      false,
    );
    assert.equal(await store.resolveToken(hash(30), T + 42), null);
    assert.deepEqual(await store.pollClaim(hash(1), T + 42), {
      status: "revoked",
    });
    assert.equal((await store.getRegistration("reg-1"))?.revokedAt, T + 40);
  });

  test("removing the owner's user removes everything it approved", async () => {
    await fixture.addUser(7);
    await approved();
    await fixture.db.query("DELETE FROM app.users WHERE id = 7");
    assert.equal(await store.getRegistration("reg-1"), null);
  });

  test("rotating a claim retires its token, its code and every ceremony in flight", async () => {
    await store.createRegistration(registration());
    await store.createCeremony(ceremony());
    const rotation = {
      registrationId: "reg-1",
      claimTokenHash: hash(1),
      nextClaimTokenHash: hash(40),
      nextUserCodeHash: hash(41),
      now: T + 15,
    };
    const rotated = await store.rotateClaim(rotation);
    assert.equal(rotated?.claimVersion, 2);
    assert.equal(await store.rotateClaim(rotation), null);
    assert.equal(await store.readClaim(hash(1), T + 16), null);
    assert.equal((await store.readClaim(hash(40), T + 16))?.claimVersion, 2);
    assert.equal(
      await store.getCeremony({
        stateHash: hash(10),
        cookieHash: hash(11),
        now: T + 16,
      }),
      null,
    );
    // The new version polls at once: the interval restarts with the claim.
    assert.equal((await store.pollClaim(hash(40), T + 15)).status, "pending");
  });

  test("a full registration refuses new ceremonies until expired ones are reclaimed", async () => {
    await store.createRegistration(registration());
    for (let i = 0; i < AGENT_AUTH_MAX_CEREMONIES_PER_REGISTRATION; i++)
      assert.ok(
        await store.createCeremony(
          ceremony({ stateHash: hash(100 + i), expiresAt: T + 20 }),
        ),
      );
    await assert.rejects(
      store.createCeremony(
        ceremony({ stateHash: hash(200), createdAt: T + 11 }),
      ),
      AgentAuthCapacityError,
    );
    // Once they expire, admission reclaims them and admits the next.
    const admitted = await store.createCeremony(
      ceremony({ stateHash: hash(200), createdAt: T + 21 }),
    );
    assert.equal(admitted?.stateHash, hash(200));
    const left = await fixture.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.agent_auth_ceremonies",
    );
    assert.equal(left.rows[0]?.n, 1);
  });

  test("the prune deletes expired children, then registrations past every assertion", async () => {
    await fixture.addUser(7);
    await approved();
    await store.issueToken({
      registrationId: "reg-1",
      issuedAt: T + 20,
      assertionExpiresAt: T + 3620,
      tokenHash: hash(30),
      now: T + 30,
      expiresAt: T + 3620,
    });
    await store.createRegistration(
      registration({
        id: "reg-2",
        claimTokenHash: hash(50),
        userCodeHash: hash(51),
      }),
    );
    assert.deepEqual(await store.prune(T + 30), {
      tokens: 0,
      ceremonies: 0,
      registrations: 0,
    });
    assert.deepEqual(await store.prune(T + 3620), {
      tokens: 1,
      ceremonies: 1,
      registrations: 0,
    });
    const past = T + 600 + AGENT_AUTH_ASSERTION_SECONDS;
    assert.deepEqual(await store.prune(past), {
      tokens: 0,
      ceremonies: 0,
      registrations: 2,
    });
  });
});

describe("what the store makes of rows it did not write", () => {
  /** A store whose transaction answers each statement from `answer`. */
  function scripted(answer: (text: string) => unknown) {
    const tx = {
      first: async (text: string) => answer(text),
    } as unknown as PgTransaction;
    return createPgAgentAuthStore({ transaction: (callback) => callback(tx) });
  }
  const row = {
    id: "reg-1",
    agent_name: "Agent",
    email_hint: "owner@example.com",
    permissions: ["profile", "admin"],
    claim_version: 1,
    created_at: T,
    expires_at: T + 600,
    approved_at: null,
    owner_kind: null,
    owner_id: null,
    owner_email: null,
    revoked_at: null,
  };

  test("a scope other than profile is never authority", async () => {
    const store = scripted(() => row);
    assert.equal(await store.getRegistration("reg-1"), null);
    assert.deepEqual(await store.pollClaim(hash(1), T + 1), {
      status: "missing",
    });
    const unlisted = scripted(() => ({ ...row, permissions: "profile" }));
    assert.equal(await unlisted.getRegistration("reg-1"), null);
  });

  test("a claim past its poll budget or its approval window is expired", async () => {
    const current = {
      revoked_at: null,
      approved_at: null,
      expires_at: T + 600,
      poll_count: AGENT_AUTH_MAX_POLLS,
      next_poll_at: T,
    };
    const answer = (state: Record<string, unknown>) => (text: string) =>
      text.startsWith("UPDATE") ? null : state;
    const spent = scripted(answer(current));
    assert.deepEqual(await spent.pollClaim(hash(1), T + 1), {
      status: "expired",
    });
    const lapsed = answer({ ...current, poll_count: 1, approved_at: T + 1 });
    const late = T + 1 + AGENT_AUTH_ASSERTION_SECONDS;
    assert.deepEqual(await scripted(lapsed).pollClaim(hash(1), late), {
      status: "expired",
    });
    const paced = answer({ ...current, poll_count: 1, next_poll_at: T + 1 });
    assert.deepEqual(await scripted(paced).pollClaim(hash(1), T + 1), {
      status: "rate_limited",
      retryAfter: 1,
    });
  });
});
