import { useCallback, useEffect, useState } from "react";
import { apiFetch, ApiError } from "@/lib/metagraphed/client";
import { signMessage } from "@/lib/metagraphed/wallet-injected";
import { isValidAnalyticsAccountId, syncAccountAnalytics } from "@/lib/analytics";
import type { ConnectedWallet } from "@/lib/metagraphed/wallet";

const SESSION_STORAGE_KEY = "metagraphed:api-session";

interface StoredSession {
  token: string;
  ss58: string;
  tier: string;
  expiresAtMs: number;
}

export type ApiSessionStatus = "idle" | "signing-in" | "active" | "error";

interface WalletChallengeResponse {
  message: string;
  expires_in_seconds: number;
}

interface WalletVerifyResponse {
  session_token: string;
  expires_in_seconds: number;
  account: { ss58: string; tier: string };
}

export function readStoredSession(ss58: string): StoredSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredSession;
    if (parsed.ss58 !== ss58 || parsed.expiresAtMs <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeStoredSession(session: StoredSession | null) {
  if (typeof window === "undefined") return;
  try {
    if (session) window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    else window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * The pure challenge -> sign -> verify -> session-shape half of signIn, split
 * out so it's testable without a DOM/renderHook (this suite is plain-node): POST
 * the wallet-signature challenge, sign it with the injected signer, verify the
 * signature, and shape the resulting short-lived session. Deps default to the
 * real apiFetch/signMessage/Date.now; tests inject fakes. Throws (ApiError or
 * otherwise) on any step's failure, exactly as the hook's catch expects.
 */
export async function performWalletSignIn(
  wallet: ConnectedWallet,
  {
    apiFetch: fetchImpl = apiFetch,
    signMessage: signImpl = signMessage,
    now = Date.now,
  }: {
    apiFetch?: typeof apiFetch;
    signMessage?: typeof signMessage;
    now?: () => number;
  } = {},
): Promise<StoredSession> {
  const challenge = await fetchImpl<WalletChallengeResponse>("/api/v1/auth/wallet/challenge", {
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ss58: wallet.address }),
    },
  });
  const signature = await signImpl(wallet.source, wallet.address, challenge.data.message);
  const verify = await fetchImpl<WalletVerifyResponse>("/api/v1/auth/wallet/verify", {
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ss58: wallet.address, signature }),
    },
  });
  return {
    token: verify.data.session_token,
    ss58: wallet.address,
    tier: verify.data.account.tier,
    expiresAtMs: now() + verify.data.expires_in_seconds * 1000,
  };
}

/**
 * Read the JSON payload claim of a wallet session token locally.
 *
 * The token is `base64url(JSON).signature` (src/wallet-auth.ts); this reads
 * the payload only so analytics can name the account the same way the API
 * already does. The signature is never inspected or sent anywhere.
 */
export function decodeSessionTokenPayload(token: string): Record<string, unknown> | null {
  if (typeof token !== "string" || !token) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  try {
    const encoded = token.slice(0, dot).replace(/-/g, "+").replace(/_/g, "/");
    const padded = encoded + "=".repeat((4 - (encoded.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The analytics identity for a wallet session (#14206).
 *
 * The API records authenticated usage under PostHog distinct id
 * `account:<accountId>` (`USAGE_ACCOUNT_NAMESPACE`, numeric `rpc_accounts`
 * id). The verify response only exposes ss58, so this reads the signed
 * token's `account_id` claim locally to join browser events onto that same
 * API person. Only the numeric id and tier leave this function -- never the
 * token, signature, or expiry. A token whose own `ss58` claim disagrees with
 * the stored session address is rejected rather than misattributing.
 */
export function sessionAnalyticsIdentity(
  session: Pick<StoredSession, "token" | "ss58" | "tier"> | null,
): { accountId: string; tier: string | null } | null {
  if (!session) return null;
  const claims = decodeSessionTokenPayload(session.token);
  if (!claims) return null;
  if (typeof claims.ss58 === "string" && claims.ss58 !== session.ss58) return null;
  const rawId = claims.account_id;
  const accountId =
    typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0
      ? String(rawId)
      : typeof rawId === "string"
        ? rawId
        : "";
  if (!isValidAnalyticsAccountId(accountId)) return null;
  return { accountId, tier: session.tier };
}

/** Join browser analytics to the authenticated API identity (#14206), or
 * reset it when the session ends. Deliberately separate from
 * `performWalletSignIn`, which stays a pure challenge/sign/verify function. */
export function syncSessionAnalytics(
  session: Pick<StoredSession, "token" | "ss58" | "tier"> | null,
): void {
  const identity = sessionAnalyticsIdentity(session);
  syncAccountAnalytics(identity?.accountId ?? null, identity?.tier ?? null);
}

/**
 * Wallet-signature login for key-management routes (/api/v1/keys) -- distinct
 * from use-wallet.ts's read-only connect flow. Challenge -> sign
 * (signMessage, wallet-injected.ts) -> verify -> a short-lived session token,
 * persisted in sessionStorage (cleared on tab close) so a reload within the
 * token's lifetime doesn't force re-signing. Resets whenever the connected
 * wallet address changes -- a session is scoped to the address that signed
 * it (server-side too, see src/wallet-auth.ts's verifySessionToken).
 */
export function useApiSession(wallet: ConnectedWallet | null) {
  const [status, setStatus] = useState<ApiSessionStatus>("idle");
  const [session, setSession] = useState<StoredSession | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!wallet) {
      setSession(null);
      setStatus("idle");
      syncSessionAnalytics(null);
      return;
    }
    const stored = readStoredSession(wallet.address);
    setSession(stored);
    setStatus(stored ? "active" : "idle");
    syncSessionAnalytics(stored);
  }, [wallet]);

  const signIn = useCallback(async () => {
    if (!wallet) return;
    setStatus("signing-in");
    setError(null);
    try {
      const next = await performWalletSignIn(wallet);
      writeStoredSession(next);
      setSession(next);
      setStatus("active");
      syncSessionAnalytics(next);
    } catch (err) {
      setStatus("error");
      setError(err instanceof ApiError ? err.message : "Sign-in failed. Try again.");
    }
  }, [wallet]);

  const signOut = useCallback(() => {
    writeStoredSession(null);
    setSession(null);
    setStatus("idle");
    syncSessionAnalytics(null);
  }, []);

  return {
    status,
    tier: session?.tier ?? null,
    token: session?.token ?? null,
    error,
    signIn,
    signOut,
  };
}
