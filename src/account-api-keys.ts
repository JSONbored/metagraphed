// API keys the application mints, verifies and revokes in its own PostgreSQL
// (ADR 0029 phase 6, migrations/postgres/0066_account_api_keys.sql). No third
// party sits in the request path: the key's row is the whole of its state.
//
// The form is ADR 0020's: `mg_<prefix>_<secret>`, an 8-byte public prefix and
// a 32-byte secret, both lowercase hex. The prefix finds the row and is the
// key's id everywhere a key is named (the account's list, a revocation, a
// log). The secret is the credential: only its SHA-256 is stored, and a
// verifier compares the digests in constant time. A secret of 32 random bytes
// needs no slow hash, since there is nothing guessable to protect.
//
// This module holds the form and the store's contract. The store itself is
// src/account-api-keys-pg.ts, and the verifier every request meets is
// src/api-key-validation.ts.

import { sha256Hex } from "./sha256-hex.ts";
import { timingSafeEqual } from "./webhooks.ts";

/** The one scope a key carries: reading what the API and MCP server serve. A
 * key without it verifies as no key at all. */
export const ACCOUNT_API_KEY_SCOPE = "api:read";

/** Live keys one account may hold at once. Revoked keys do not count. */
export const ACCOUNT_API_KEY_LIMIT = 10;

const KEY_FORM = /^mg_([0-9a-f]{16})_([0-9a-f]{64})$/;
const KEY_ID_FORM = /^[0-9a-f]{16}$/;

export interface AccountApiKeyParts {
  /** The public prefix: the key's id. */
  keyId: string;
  secret: string;
}

export interface AccountApiKey {
  keyId: string;
  /** The owning account's tier: a key carries its account's, read live. */
  tier: string;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export type AccountApiKeyMint =
  | { ok: true; key: string; keyId: string; tier: string; createdAt: number }
  | { ok: false; reason: "no_account" | "limit" };

/** What a presented key is. `invalid` covers every key that is not a live key
 * of this store -- unknown prefix, wrong secret, missing scope -- so a caller
 * cannot tell which of those it was. */
export type AccountApiKeyVerdict =
  | { status: "valid"; keyId: string; accountId: number; tier: string }
  | { status: "revoked" }
  | { status: "invalid" };

export interface AccountApiKeyStore {
  mint(accountId: number): Promise<AccountApiKeyMint>;
  list(accountId: number): Promise<AccountApiKey[]>;
  /** True when the account holds the key, now revoked (again or for the
   * first time); false when it holds no key by that id. */
  revoke(accountId: number, keyId: string): Promise<boolean>;
  authenticate(key: AccountApiKeyParts): Promise<AccountApiKeyVerdict>;
}

function randomHex(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A new key. `key` is returned to its holder once, at creation, and never
 * stored or shown again. */
export function generateAccountApiKey(): AccountApiKeyParts & { key: string } {
  const keyId = randomHex(8);
  const secret = randomHex(32);
  return { keyId, secret, key: `mg_${keyId}_${secret}` };
}

/** The parts of a key in this store's form, or null for anything else: a key
 * minted by an earlier verifier, a session token, or noise. */
export function parseAccountApiKey(value: unknown): AccountApiKeyParts | null {
  if (typeof value !== "string") return null;
  const match = KEY_FORM.exec(value);
  return match ? { keyId: match[1]!, secret: match[2]! } : null;
}

export function isAccountApiKeyId(value: unknown): value is string {
  return typeof value === "string" && KEY_ID_FORM.test(value);
}

/** The stored digest of a secret, as lowercase hex. */
export function accountApiKeyDigest(secret: string): Promise<string> {
  return sha256Hex(secret);
}

/** Whether a presented secret is the one whose digest was stored, compared in
 * constant time over the two digests. */
export async function accountApiKeySecretMatches(
  secret: string,
  storedDigest: unknown,
): Promise<boolean> {
  if (typeof storedDigest !== "string" || storedDigest.length !== 64)
    return false;
  return timingSafeEqual(await accountApiKeyDigest(secret), storedDigest);
}
