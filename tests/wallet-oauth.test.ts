// Wallet sign-in on the OAuth authorization server (src/wallet-oauth.ts).
//
// The signature is the whole credential here, so each refusal is driven
// against the real verifier: a real sr25519 key signs the challenge the page
// rendered, and the grant comes out naming the wallet's `rpc_accounts` row.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";
import {
  getPublicKey,
  secretFromSeed,
  sign as sr25519Sign,
} from "@scure/sr25519";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { encodeAccountId32 } from "../src/ss58.ts";
import {
  handleWalletAuthorize,
  WALLET_ACCOUNT_UPSERT_URL,
  walletOAuthUserId,
} from "../src/wallet-oauth.ts";
import type { Row } from "./row-type.ts";

// The package's runtime file imports "cloudflare:workers"; never load it.
vi.mock("@cloudflare/workers-oauth-provider", () => ({
  getOAuthApi: () => {
    throw new Error("the real provider is never reached in these tests");
  },
}));

const NONCE = "c".repeat(48);
const CLAUDE = "https://claude.ai/oauth/claude-code-client-metadata";

const AUTH_REQUEST = {
  responseType: "code",
  clientId: CLAUDE,
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  scope: ["profile"],
  state: "client-state",
};

function createFakeKv(extra: Record<string, unknown> = {}) {
  const store = new Map<string, string>();
  return {
    async get(key: string, options?: unknown) {
      const value = store.get(key);
      if (value === undefined) return null;
      const json =
        options === "json" ||
        (typeof options === "object" &&
          options !== null &&
          (options as { type?: string }).type === "json");
      return json ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    _store: store,
    ...extra,
  };
}

function makeWallet(seedByte: number) {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => (i + seedByte) % 256);
  const secretKey = secretFromSeed(seed);
  return { secretKey, ss58: encodeAccountId32(getPublicKey(secretKey))! };
}

function signHex(secretKey: Uint8Array, message: string) {
  return [...sr25519Sign(secretKey, new TextEncoder().encode(message))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

let upserts: Request[];
let completed: Row[];

beforeEach(() => {
  upserts = [];
  completed = [];
});

function helpers(overrides: Record<string, unknown> = {}): OAuthHelpers {
  return {
    lookupClient: async () => ({
      clientId: CLAUDE,
      clientName: "Claude",
      redirectUris: [AUTH_REQUEST.redirectUri],
    }),
    completeAuthorization: async (options: Row) => {
      completed.push(options);
      return { redirectTo: "https://claude.ai/api/mcp/auth_callback?code=x" };
    },
    ...overrides,
  } as unknown as OAuthHelpers;
}

function walletEnv(overrides: Record<string, unknown> = {}) {
  return {
    OAUTH_KV: createFakeKv(),
    METAGRAPH_CONTROL: createFakeKv(),
    API_KEY_LOOKUP_INTERNAL_TOKEN: "test-lookup-token",
    DATA_API: {
      fetch: async (request: Request) => {
        upserts.push(request);
        return new Response(JSON.stringify({ id: 7, tier: "free" }));
      },
    },
    OAUTH_PROVIDER: helpers(),
    ...overrides,
  } as unknown as Env & { OAUTH_KV: ReturnType<typeof createFakeKv> };
}

async function seed(
  env: { OAUTH_KV: ReturnType<typeof createFakeKv> },
  nonce = NONCE,
  request: Row = AUTH_REQUEST,
) {
  await env.OAUTH_KV.put(`oauth-pending:${nonce}`, JSON.stringify(request));
}

function post(fields: Record<string, string>) {
  return new Request("https://api.metagraph.sh/authorize/wallet", {
    method: "POST",
    body: new URLSearchParams(fields),
  });
}

async function challenge(
  env: Env,
  ss58: string,
  nonce = NONCE,
): Promise<string> {
  const response = await handleWalletAuthorize(
    post({ consent_nonce: nonce, ss58 }),
    env,
  );
  assert.equal(response.status, 200);
  const html = await response.text();
  return /<pre id="wallet-challenge">([^<]*)<\/pre>/.exec(html)![1]!;
}

describe("handleWalletAuthorize", () => {
  test("the consent's choice to sign the client's other sessions out reaches the signed step", async () => {
    const wallet = makeWallet(43);
    const env = walletEnv();
    await seed(env);
    const first = await handleWalletAuthorize(
      post({ consent_nonce: NONCE, ss58: wallet.ss58, sign_out_others: "yes" }),
      env,
    );
    const html = await first.text();
    const message = /<pre id="wallet-challenge">([^<]*)<\/pre>/.exec(html)![1]!;
    const signed = await handleWalletAuthorize(
      post({
        consent_nonce: NONCE,
        ss58: wallet.ss58,
        signature: `0x${signHex(wallet.secretKey, message)}`,
      }),
      env,
    );
    assert.equal(signed.status, 302);
    assert.equal(completed[0]!.revokeExistingGrants, true);
  });

  test("signs in: the rendered challenge, signed, mints a grant for the wallet's rpc account", async () => {
    const wallet = makeWallet(41);
    const env = walletEnv();
    await seed(env);
    const first = await handleWalletAuthorize(
      post({ consent_nonce: NONCE, ss58: wallet.ss58 }),
      env,
    );
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.equal(
      first.headers.get("content-security-policy"),
      "frame-ancestors 'none'",
    );
    const html = await first.text();
    const message = /<pre id="wallet-challenge">([^<]*)<\/pre>/.exec(html)![1]!;
    assert.match(
      message,
      new RegExp(
        `^metagraphed MCP sign-in; client: claude\\.ai; ss58: ${wallet.ss58}; nonce: [0-9a-f]{32}$`,
      ),
    );
    // The request is still pending: nothing is consumed until a signature
    // has verified.
    assert.ok(env.OAUTH_KV._store.has(`oauth-pending:${NONCE}`));

    const signed = await handleWalletAuthorize(
      post({
        consent_nonce: NONCE,
        ss58: wallet.ss58,
        signature: `0x${signHex(wallet.secretKey, message)}`,
      }),
      env,
    );
    assert.equal(signed.status, 302);
    assert.equal(
      signed.headers.get("location"),
      "https://claude.ai/api/mcp/auth_callback?code=x",
    );
    assert.equal(env.OAUTH_KV._store.has(`oauth-pending:${NONCE}`), false);
    assert.equal(upserts.length, 1);
    assert.equal(upserts[0]!.url, WALLET_ACCOUNT_UPSERT_URL);
    assert.equal(
      upserts[0]!.headers.get("x-api-key-lookup-token"),
      "test-lookup-token",
    );
    assert.deepEqual(await upserts[0]!.json(), { ss58: wallet.ss58 });
    assert.equal(completed.length, 1);
    assert.deepEqual(completed[0]!.request, AUTH_REQUEST);
    assert.equal(completed[0]!.userId, "rpc-7");
    assert.deepEqual(completed[0]!.scope, ["profile"]);
    assert.deepEqual(completed[0]!.metadata, { ss58: wallet.ss58 });
    assert.deepEqual(completed[0]!.props, {
      accountKind: "rpc",
      accountId: 7,
      ss58: wallet.ss58,
    });
    assert.equal(completed[0]!.revokeExistingGrants, false);

    // Single use: the same signature again finds nothing pending.
    const replayed = await handleWalletAuthorize(
      post({
        consent_nonce: NONCE,
        ss58: wallet.ss58,
        signature: signHex(wallet.secretKey, message),
      }),
      env,
    );
    assert.equal(replayed.status, 400);
    assert.match(await replayed.text(), /expired/);
    assert.equal(completed.length, 1);
  });

  test("a bare signature (btcli without 0x) verifies too, and a DCR client is named as claimed", async () => {
    const wallet = makeWallet(42);
    const env = walletEnv({
      OAUTH_PROVIDER: helpers({
        lookupClient: async () => ({ clientId: "dcr-1", clientName: " Cli " }),
      }),
    });
    await seed(env, NONCE, { ...AUTH_REQUEST, clientId: "dcr-1" });
    const message = await challenge(env, wallet.ss58);
    assert.match(message, /client: Cli \(name self-reported\);/);
    const signed = await handleWalletAuthorize(
      post({
        consent_nonce: NONCE,
        ss58: wallet.ss58,
        signature: signHex(wallet.secretKey, message),
      }),
      env,
    );
    assert.equal(signed.status, 302);
  });

  test("a wrong signature costs the challenge, not the request", async () => {
    const wallet = makeWallet(43);
    const other = makeWallet(44);
    const env = walletEnv();
    await seed(env);
    const message = await challenge(env, wallet.ss58);
    const refused = await handleWalletAuthorize(
      post({
        consent_nonce: NONCE,
        ss58: wallet.ss58,
        signature: signHex(other.secretKey, message),
      }),
      env,
    );
    assert.equal(refused.status, 401);
    const page = await refused.text();
    assert.match(page, /role="alert"/);
    assert.match(page, /did not verify for that address/);
    assert.match(page, new RegExp(`name="consent_nonce" value="${NONCE}"`));
    assert.ok(env.OAUTH_KV._store.has(`oauth-pending:${NONCE}`));
    assert.equal(completed.length, 0);

    // The challenge is gone: the right signature over it is now too late,
    // and a fresh one completes.
    const late = await handleWalletAuthorize(
      post({
        consent_nonce: NONCE,
        ss58: wallet.ss58,
        signature: signHex(wallet.secretKey, message),
      }),
      env,
    );
    assert.equal(late.status, 400);
    assert.match(await late.text(), /expired or was already used/);
    const fresh = await challenge(env, wallet.ss58);
    const signed = await handleWalletAuthorize(
      post({
        consent_nonce: NONCE,
        ss58: wallet.ss58,
        signature: signHex(wallet.secretKey, fresh),
      }),
      env,
    );
    assert.equal(signed.status, 302);
  });

  test("a signature that is not 64 bytes of hex is refused, and costs the challenge", async () => {
    const wallet = makeWallet(52);
    const env = walletEnv();
    await seed(env);
    await challenge(env, wallet.ss58);
    const refused = await handleWalletAuthorize(
      post({ consent_nonce: NONCE, ss58: wallet.ss58, signature: "0xnot-hex" }),
      env,
    );
    assert.equal(refused.status, 401);
    assert.match(await refused.text(), /did not verify for that address/);
    const challenges = (
      env as unknown as { METAGRAPH_CONTROL: { _store: Map<string, string> } }
    ).METAGRAPH_CONTROL._store;
    assert.equal(challenges.size, 0, "the challenge was consumed");
  });

  test("a challenge answers only the request it was issued for", async () => {
    const wallet = makeWallet(45);
    const env = walletEnv();
    const second = "d".repeat(48);
    await seed(env);
    await seed(env, second);
    const message = await challenge(env, wallet.ss58);
    const crossed = await handleWalletAuthorize(
      post({
        consent_nonce: second,
        ss58: wallet.ss58,
        signature: signHex(wallet.secretKey, message),
      }),
      env,
    );
    assert.equal(crossed.status, 400);
    assert.match(await crossed.text(), /expired or was already used/);
    assert.equal(completed.length, 0);
  });

  test("an address that is not a Bittensor wallet returns to the choices, saying so", async () => {
    const env = walletEnv();
    await seed(env);
    const refused = await handleWalletAuthorize(
      post({ consent_nonce: NONCE, ss58: "not-an-address" }),
      env,
    );
    assert.equal(refused.status, 400);
    const page = await refused.text();
    assert.match(page, /not a Bittensor wallet address/);
    assert.match(page, /Connect your MCP client/);
  });

  test("a pending request under a nonce no consent screen issued gets the generic notice", async () => {
    const wallet = makeWallet(46);
    const env = walletEnv();
    await seed(env, "not-hex");
    const refused = await handleWalletAuthorize(
      post({ consent_nonce: "not-hex", ss58: wallet.ss58 }),
      env,
    );
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /could not continue/);
  });

  test("no challenge store, no account storage, no oauth: refused before anyone signs", async () => {
    const wallet = makeWallet(47);
    const withoutStore = walletEnv({ METAGRAPH_CONTROL: undefined });
    await seed(withoutStore);
    const noStore = await handleWalletAuthorize(
      post({ consent_nonce: NONCE, ss58: wallet.ss58 }),
      withoutStore,
    );
    assert.equal(noStore.status, 503);
    assert.match(await noStore.text(), /wallet sign-in is not provisioned/);
    for (const overrides of [
      { DATA_API: undefined },
      { API_KEY_LOOKUP_INTERNAL_TOKEN: undefined },
    ]) {
      const env = walletEnv(overrides);
      await seed(env);
      const refused = await handleWalletAuthorize(
        post({ consent_nonce: NONCE, ss58: wallet.ss58 }),
        env,
      );
      assert.equal(refused.status, 503);
      assert.match(await refused.text(), /account storage is not provisioned/);
    }
    const noOauth = await handleWalletAuthorize(
      post({ consent_nonce: NONCE, ss58: wallet.ss58 }),
      walletEnv({ OAUTH_KV: undefined }),
    );
    assert.equal(noOauth.status, 503);
    assert.match(await noOauth.text(), /oauth is not provisioned/);
  });

  test("the request must name a pending authorization and a known client", async () => {
    const wallet = makeWallet(48);
    const env = walletEnv();
    const missing = await handleWalletAuthorize(
      post({ ss58: wallet.ss58 }),
      env,
    );
    assert.equal(missing.status, 400);
    assert.match(await missing.text(), /missing consent token/);
    const malformed = await handleWalletAuthorize(
      new Request("https://api.metagraph.sh/authorize/wallet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
      env,
    );
    assert.equal(malformed.status, 400);
    const unknown = await handleWalletAuthorize(
      post({ consent_nonce: NONCE, ss58: wallet.ss58 }),
      env,
    );
    assert.equal(unknown.status, 400);
    assert.match(await unknown.text(), /expired; start again/);
    await seed(env);
    const noClient = await handleWalletAuthorize(
      post({ consent_nonce: NONCE, ss58: wallet.ss58 }),
      env,
      { getHelpers: async () => helpers({ lookupClient: async () => null }) },
    );
    assert.equal(noClient.status, 400);
    assert.match(await noClient.text(), /unknown client_id/);
  });

  test("the RPC login's limiter holds this route too, and an allowed caller passes", async () => {
    const wallet = makeWallet(49);
    const keys: string[] = [];
    const limited = walletEnv({
      WALLET_AUTH_RATE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          keys.push(key);
          return { success: false };
        },
      },
    });
    await seed(limited);
    const refused = await handleWalletAuthorize(
      post({ consent_nonce: NONCE, ss58: wallet.ss58 }),
      limited,
    );
    assert.equal(refused.status, 429);
    assert.equal(keys.length, 1);
    const allowed = walletEnv({
      WALLET_AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
    });
    await seed(allowed);
    assert.ok((await challenge(allowed, wallet.ss58)).length > 0);
  });

  test("a request consumed between the read and the write mints nothing", async () => {
    const wallet = makeWallet(50);
    const env = walletEnv({
      OAUTH_KV: createFakeKv({ consume: async () => null }),
    });
    await seed(env);
    const message = await challenge(env, wallet.ss58);
    const raced = await handleWalletAuthorize(
      post({
        consent_nonce: NONCE,
        ss58: wallet.ss58,
        signature: signHex(wallet.secretKey, message),
      }),
      env,
    );
    assert.equal(raced.status, 400);
    assert.equal(upserts.length, 0);
    assert.equal(completed.length, 0);
  });

  test("an account write that fails, or names no account, mints nothing", async () => {
    for (const answer of [
      () => new Response("down", { status: 500 }),
      () => new Response(JSON.stringify({ tier: "free" })),
      () => new Response("not json"),
    ]) {
      const wallet = makeWallet(51);
      const env = walletEnv({ DATA_API: { fetch: async () => answer() } });
      await seed(env);
      const message = await challenge(env, wallet.ss58);
      const refused = await handleWalletAuthorize(
        post({
          consent_nonce: NONCE,
          ss58: wallet.ss58,
          signature: signHex(wallet.secretKey, message),
        }),
        env,
      );
      assert.equal(refused.status, 502);
      assert.match(await refused.text(), /account storage failed/);
      assert.equal(completed.length, 0);
    }
  });
});

describe("walletOAuthUserId", () => {
  test("never a bare number, and never a colon the provider's token format would split on", () => {
    assert.equal(walletOAuthUserId(7), "rpc-7");
    assert.doesNotMatch(walletOAuthUserId(7), /^\d+$|:/);
  });
});
