// Bittensor wallet sign-in for the OAuth 2.1 authorization server.
//
// ## WHY A SECOND WAY IN
//
// The consent screen (src/oauth-consent.ts) asks one question -- may this
// client act as you -- and until now could only take the answer through
// GitHub. Someone whose identity on this network is a wallet had no way to
// connect an MCP client as themselves, and a deployment whose GitHub OAuth App
// credential was unavailable could connect no one at all: every grant hung on
// one third party's secret.
//
// A wallet signature needs no third party. The person proves control of an
// ss58 address by signing a server-issued, single-use challenge -- the
// primitive the RPC account login has used since ADR 0021
// (src/wallet-auth.ts) -- and the grant is minted for the `rpc_accounts` row
// that address already owns, or one created for it, exactly as that login
// creates it.
//
// ## THE FLOW
//
// GET /authorize renders the consent screen and stashes the parsed request
// under a single-use consent nonce (src/github-oauth.ts). Choosing the wallet
// posts the address to POST /authorize/wallet, which issues an `oauth`
// challenge bound to that nonce and to the client the screen named, and
// renders the text to sign. The signature comes back to the same route. Only
// once it verifies is the pending request consumed -- so a wrong signature
// costs the challenge, not the authorization -- the account upserted over the
// internal DATA_API route, and the grant minted with `accountKind: "rpc"` in
// its props, which is how the MCP gate (src/mcp-server.ts) knows which account
// table the id belongs to.
//
// ## WHAT IS NOT TRUSTED
//
// Nothing in the form but the address and the signature. The request the
// challenge is bound to and the client named in the signed text are
// re-derived from the pending request on every step, so a forged field only
// changes the message the server verifies against, and the signature fails.
import type {
  AuthRequest,
  ClientInfo,
  OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { asJsonObject } from "../schemas-src/json-request.ts";
import { resolveClientIp } from "../workers/config.ts";
import { API_KEY_LOOKUP_TOKEN_HEADER } from "./api-key-validation.ts";
import {
  consumeKvText,
  oauthPendingKv,
  type AppKv,
  type OAuthPendingEnv,
} from "./app-kv.ts";
import {
  authorizationPageResponse,
  consentPageResponse,
  consumeSignOutChoice,
  defaultGetOAuthHelpers,
  OAUTH_PENDING_KV_PREFIX,
  recordSignOutChoice,
  stringOrNull,
} from "./github-oauth.ts";
import { oauthAccountIdFrom } from "./oauth-account-tier.ts";
import { relyingPartyLabel, renderWalletSignPage } from "./oauth-consent.ts";
import {
  issueWalletChallenge,
  verifyWalletChallenge,
  type WalletChallengeBinding,
} from "./wallet-auth.ts";

/** The internal route that owns the `rpc_accounts` write for this flow. */
export const WALLET_ACCOUNT_UPSERT_URL =
  "https://internal/api/v1/internal/accounts/rpc/upsert";

// What a wallet or btcli prints: 64 bytes of hex, with or without `0x`.
const SIGNATURE = /^(?:0x)?([0-9a-fA-F]{128})$/;

/**
 * Why an attempt did not complete, in words that say what to do next. A
 * failure returns the person to the consent screen for the same request, so
 * every notice ends in the one step that works: enter the address again.
 */
const RETRY_NOTICES: Record<string, string> = {
  invalid_ss58:
    "That is not a Bittensor wallet address. Enter an SS58 address, which starts with 5.",
  challenge_expired_or_missing:
    "The message to sign expired or was already used. Enter your address for a new one.",
  invalid_signature:
    "The signature did not verify for that address. Enter your address to sign a new message.",
};
const DEFAULT_RETRY_NOTICE =
  "Wallet sign-in could not continue. Enter your address to try again.";

/** Where an OAuth grant minted here lives in the provider's own storage.
 * The provider reads a token as `userId:grantId:secret`, so a user id may not
 * hold a colon, and a bare number is a GitHub account's (src/github-oauth.ts):
 * the prefix keeps the two id spaces from ever naming one grant list. */
export function walletOAuthUserId(accountId: number): string {
  return `rpc-${accountId}`;
}

interface WalletOAuthDeps {
  // Injectable OAuthHelpers resolver (tests).
  getHelpers?: (env: Env) => Promise<OAuthHelpers>;
}

// The native composition binds the RPC login's limiter into this environment
// too (src/native-rate-policies.ts); a Worker deployment without it runs
// unlimited, as every limiter here fails open when its binding is absent.
interface WalletAuthRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

type WalletOAuthEnv = Env &
  OAuthPendingEnv & { WALLET_AUTH_RATE_LIMITER?: WalletAuthRateLimiter };

function plainResponse(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function formText(form: FormData | null, name: string): string {
  const value = form?.get(name);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * The parsed request a consent nonce names, or null.
 *
 * Read without consuming: the request stays pending until a signature has
 * verified, so a mistyped address or a declined wallet prompt does not send
 * the person back to their client to start over.
 */
async function pendingRequest(
  store: Pick<AppKv, "get">,
  nonce: string,
): Promise<AuthRequest | null> {
  const pending = await store.get(`${OAUTH_PENDING_KV_PREFIX}${nonce}`, {
    type: "json",
  });
  return pending && typeof pending === "object"
    ? (pending as AuthRequest)
    : null;
}

/**
 * POST /authorize/wallet -- both steps of wallet sign-in.
 *
 * Without a signature, issue a challenge for the address and render the text
 * to sign. With one, verify it, then consume the pending request, upsert the
 * account and mint the grant.
 */
export async function handleWalletAuthorize(
  request: Request,
  env: WalletOAuthEnv,
  deps: WalletOAuthDeps = {},
): Promise<Response> {
  const pendingStore = oauthPendingKv(env);
  if (!pendingStore) {
    return plainResponse("oauth is not provisioned on this deployment", 503);
  }
  // Checked before any challenge is issued (#8640's lesson): a deployment
  // that cannot store the account must refuse up front, not after someone
  // has already signed.
  if (!env.DATA_API || !env.API_KEY_LOOKUP_INTERNAL_TOKEN) {
    return plainResponse(
      "account storage is not provisioned on this deployment",
      503,
    );
  }
  // Same ceiling as the RPC login's challenge and verify routes
  // (workers/data-api.ts WALLET_AUTH_RATE_LIMIT): this route is reachable
  // before any identity exists, so it is keyed by client address.
  if (env.WALLET_AUTH_RATE_LIMITER?.limit) {
    const { success } = await env.WALLET_AUTH_RATE_LIMITER.limit({
      key: resolveClientIp(request),
    });
    if (!success) {
      return plainResponse("too many wallet sign-in attempts; slow down", 429);
    }
  }
  const form = await request.formData().catch(() => null);
  const nonce = formText(form, "consent_nonce");
  if (!nonce) return plainResponse("missing consent token", 400);
  const authRequest = await pendingRequest(pendingStore, nonce);
  if (!authRequest) {
    return plainResponse(
      "this authorization request has expired; start again from your client",
      400,
    );
  }
  const helpers = await (deps.getHelpers ?? defaultGetOAuthHelpers)(env);
  const client = await helpers.lookupClient(authRequest.clientId);
  if (!client) return plainResponse("unknown client_id", 400);
  const binding: WalletChallengeBinding = {
    request: nonce,
    client: relyingPartyLabel(
      authRequest.clientId,
      stringOrNull(client.clientName),
    ),
  };
  const ss58 = formText(form, "ss58");
  const signature = formText(form, "signature");
  if (!signature) {
    // The consent screen's choice arrives with the address; the signing page
    // that follows does not repeat it.
    await recordSignOutChoice(pendingStore, nonce, form);
    const issued = await issueWalletChallenge(env, ss58, "oauth", binding);
    if (!issued.ok) return retry(issued.code, authRequest, client, nonce);
    return authorizationPageResponse(
      renderWalletSignPage({
        clientId: authRequest.clientId,
        clientName: stringOrNull(client.clientName),
        ss58,
        message: issued.message,
        expiresInSeconds: issued.expiresInSeconds,
        nonce,
      }),
    );
  }
  const verified = await verifyWalletChallenge(
    env,
    ss58,
    SIGNATURE.exec(signature)?.[1] ?? signature,
    "oauth",
    binding,
  );
  if (!verified.ok) return retry(verified.code, authRequest, client, nonce);

  // Single-use from here: consumed before the account write, so a replayed
  // POST (a double click, a back button) cannot mint a second grant. The
  // entry is written once per nonce, so what is consumed is the request read
  // above.
  const consumed = await consumeKvText(
    pendingStore,
    `${OAUTH_PENDING_KV_PREFIX}${nonce}`,
  );
  if (!consumed) {
    return plainResponse(
      "this authorization request has expired; start again from your client",
      400,
    );
  }
  const upsert = await env.DATA_API.fetch(
    new Request(WALLET_ACCOUNT_UPSERT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [API_KEY_LOOKUP_TOKEN_HEADER]: env.API_KEY_LOOKUP_INTERNAL_TOKEN,
      },
      body: JSON.stringify({ ss58 }),
    }),
  );
  if (!upsert.ok) return plainResponse("account storage failed", 502);
  const accountId = oauthAccountIdFrom(
    (asJsonObject(await upsert.json().catch(() => null)) ?? {}).id,
  );
  if (accountId === null) return plainResponse("account storage failed", 502);
  const { redirectTo } = await helpers.completeAuthorization({
    request: authRequest,
    userId: walletOAuthUserId(accountId),
    scope: authRequest.scope,
    metadata: { ss58 },
    props: { accountKind: "rpc", accountId, ss58 },
    // As the GitHub sign-in does (src/github-oauth.ts): a new sign-in leaves
    // the account's other grants for this client to their own lifetimes,
    // unless the consent chose to sign them out.
    revokeExistingGrants: await consumeSignOutChoice(pendingStore, nonce),
  });
  return Response.redirect(redirectTo, 302);
}

/** Back to the consent screen for the same request, saying why. */
function retry(
  code: string,
  authRequest: AuthRequest,
  client: ClientInfo,
  nonce: string,
): Response {
  if (code === "challenge_store_unavailable") {
    return plainResponse(
      "wallet sign-in is not provisioned on this deployment",
      503,
    );
  }
  return consentPageResponse(
    authRequest,
    client,
    nonce,
    RETRY_NOTICES[code] ?? DEFAULT_RETRY_NOTICE,
    code === "invalid_signature" ? 401 : 400,
  );
}
