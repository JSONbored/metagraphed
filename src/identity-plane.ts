// The producer identity plane, as the API calls it (#13040).
//
// On the composed native database the accounts, sessions and API keys are the
// private producer tree's (ADR 0028), whose handoff
// migrations/postgres/0056_identity_plane_handoff.sql records. The plane is a
// set of SECURITY DEFINER functions, each authorizing by a credential's
// SHA-256 digest. No role here reads or writes its tables, and no raw token is
// kept past the call that hashes it.
//
//   app.begin_login, app.complete_login     metagraphed_auth_issuer
//   app.create_api_key, list, revoke        metagraphed_app, by a session's digest
//   app.authenticate                        metagraphed_app, by a key's digest
//
// A wallet login opens a plane session whose digest is the SHA-256 of the
// session token the API already returns, so the token the dashboard holds is
// also the plane credential, and nothing new crosses to the client. A key is
// `mg_` and 32 random bytes in base64url; the plane keeps only its digest.

import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import { sha256Hex } from "./sha256-hex.ts";
import { decodeSs58 } from "./ss58.ts";

/** The session audience complete_login issues. */
export const ACCOUNT_AUDIENCE = "metagraphed:account";
/** The audience this API's keys are minted for, and authenticated against. */
export const API_KEY_AUDIENCE = "https://api.metagraph.sh";
/** The one scope a key carries: reading what the API serves. */
export const API_KEY_SCOPE = "ecosystem:read";
export const API_KEY_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000;
const API_KEY_LABEL = "API key";
/** complete_login refuses a session past an hour of the database's clock; a
 * minute's margin keeps a clock ahead of it from failing every login. */
const PLANE_SESSION_MAX_MS = 59 * 60 * 1000;

// The plane's key ids and account ids are both UUIDs, read as `::text`.
const PLANE_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type PlaneSessionOutcome = "authenticated" | "blocked" | "invalid";

export interface PlaneApiKey {
  keyId: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export interface PlaneCredential {
  accountId: string;
  expiresAt: number;
}

export interface IdentityPlane {
  /** Open the plane session a verified wallet login holds. */
  openWalletSession(
    ss58: string,
    sessionToken: string,
    expiresAtMs: number,
  ): Promise<PlaneSessionOutcome>;
  createApiKey(
    sessionToken: string,
  ): Promise<{ keyId: string; key: string; expiresAt: number }>;
  listApiKeys(sessionToken: string): Promise<PlaneApiKey[]>;
  revokeApiKey(sessionToken: string, keyId: string): Promise<boolean>;
  /** The account a live key of this API belongs to, or null. */
  authenticateApiKey(rawKey: string): Promise<PlaneCredential | null>;
}

/** The plane refused the session: not live, not this account's, or not
 * allowed to manage keys (SQLSTATE 42501). */
export class PlaneDenied extends Error {
  override name = "PlaneDenied";
}

/** The account already holds the plane's maximum of active keys (54000). */
export class PlaneKeyLimit extends Error {
  override name = "PlaneKeyLimit";
}

function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error))
    return undefined;
  const code = (error as { code: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function classified(error: unknown): Error {
  const state = sqlState(error);
  if (state === "42501")
    return new PlaneDenied("the identity plane denied the session");
  if (state === "54000")
    return new PlaneKeyLimit("the account holds the active API key limit");
  return error instanceof Error ? error : new Error(String(error));
}

function base64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function epochMs(value: unknown): number | null {
  if (value == null) return null;
  const time =
    value instanceof Date ? value.getTime() : new Date(String(value)).getTime();
  return Number.isFinite(time) ? time : null;
}

/** A key id the plane mints: a UUID, never a credential. */
export function isPlaneKeyId(value: unknown): value is string {
  return typeof value === "string" && PLANE_UUID.test(value);
}

/** An account id the plane names. No serving account has it, so it travels
 * apart from `accountId`, which every consumer reads as a serving account. */
export function isPlaneAccountId(value: unknown): value is string {
  return typeof value === "string" && PLANE_UUID.test(value);
}

/** A wallet identity's subject: the address's 32-byte public key in hex, the
 * only form app.identities admits for provider 'wallet'. */
export function walletSubject(ss58: string): string | null {
  const decoded = decodeSs58(ss58);
  return decoded && decoded.publicKey.length === 32
    ? hex(decoded.publicKey)
    : null;
}

type PlaneRuntime = Pick<PgStoreRuntime, "producer">;

export function createPgIdentityPlane(
  runtimes: { app: PlaneRuntime; issuer: PlaneRuntime },
  now: () => number = Date.now,
): IdentityPlane {
  const { app, issuer } = runtimes;
  return {
    async openWalletSession(ss58, sessionToken, expiresAtMs) {
      const subject = walletSubject(ss58);
      if (!subject) return "invalid";
      const expiresAt = Math.min(expiresAtMs, now() + PLANE_SESSION_MAX_MS);
      const state = hex(randomBytes(32));
      const sessionDigest = await sha256Hex(sessionToken);
      await issuer.producer.query(
        "SELECT app.begin_login(?, 'wallet', '{}'::jsonb)",
        [state],
      );
      const row = await issuer.producer.first<{ status: unknown }>(
        "SELECT status FROM app.complete_login(?, 'wallet', ?, ?, ?, ?::timestamptz)",
        [
          state,
          subject,
          ss58,
          sessionDigest,
          new Date(expiresAt).toISOString(),
        ],
      );
      return row?.status === "authenticated" || row?.status === "blocked"
        ? row.status
        : "invalid";
    },

    async createApiKey(sessionToken) {
      const key = `mg_${base64Url(randomBytes(32))}`;
      const [sessionDigest, keyDigest] = await Promise.all([
        sha256Hex(sessionToken),
        sha256Hex(key),
      ]);
      const expiresAt = now() + API_KEY_LIFETIME_MS;
      let row: { key_id: unknown } | null;
      try {
        row = await app.producer.first<{ key_id: unknown }>(
          "SELECT app.create_api_key(?, ?, ?, ?, ?, ?::text[], ?::timestamptz)::text AS key_id",
          [
            sessionDigest,
            ACCOUNT_AUDIENCE,
            keyDigest,
            API_KEY_LABEL,
            API_KEY_AUDIENCE,
            [API_KEY_SCOPE],
            new Date(expiresAt).toISOString(),
          ],
        );
      } catch (error) {
        throw classified(error);
      }
      if (!isPlaneKeyId(row?.key_id))
        throw new Error("the identity plane answered no key id");
      return { keyId: row.key_id, key, expiresAt };
    },

    async listApiKeys(sessionToken) {
      const sessionDigest = await sha256Hex(sessionToken);
      let rows: {
        key_id: unknown;
        audience: unknown;
        created_at: unknown;
        expires_at: unknown;
        revoked_at: unknown;
      }[];
      try {
        rows = await app.producer.query(
          "SELECT key_id::text AS key_id, audience, created_at, expires_at, revoked_at FROM app.list_api_keys(?, ?)",
          [sessionDigest, ACCOUNT_AUDIENCE],
        );
      } catch (error) {
        throw classified(error);
      }
      // The account's keys for other audiences are not this API's to show.
      return rows.flatMap((row) => {
        const createdAt = epochMs(row.created_at);
        const expiresAt = epochMs(row.expires_at);
        if (
          row.audience !== API_KEY_AUDIENCE ||
          !isPlaneKeyId(row.key_id) ||
          createdAt === null ||
          expiresAt === null
        )
          return [];
        return [
          {
            keyId: row.key_id,
            createdAt,
            expiresAt,
            revokedAt: epochMs(row.revoked_at),
          },
        ];
      });
    },

    async revokeApiKey(sessionToken, keyId) {
      if (!isPlaneKeyId(keyId)) return false;
      const sessionDigest = await sha256Hex(sessionToken);
      try {
        const row = await app.producer.first<{ revoked: unknown }>(
          "SELECT app.revoke_api_key(?, ?, ?::uuid) AS revoked",
          [sessionDigest, ACCOUNT_AUDIENCE, keyId],
        );
        return row?.revoked === true;
      } catch (error) {
        throw classified(error);
      }
    },

    async authenticateApiKey(rawKey) {
      const digest = await sha256Hex(rawKey);
      const row = await app.producer.first<{
        account_id: unknown;
        credential_kind: unknown;
        expires_at: unknown;
      }>(
        "SELECT account_id::text AS account_id, credential_kind, expires_at FROM app.authenticate(?, ?, ?)",
        [digest, API_KEY_AUDIENCE, API_KEY_SCOPE],
      );
      // Only an API key answers here: a session or an OAuth access token for
      // this audience is not a key, whatever its scopes.
      if (
        row?.credential_kind !== "api_key" ||
        typeof row.account_id !== "string"
      )
        return null;
      return {
        accountId: row.account_id,
        expiresAt: epochMs(row.expires_at) ?? 0,
      };
    },
  };
}

/** The plane a native environment binds, or null where none is bound (the
 * Worker deployments, or a native process configured without it). */
export function selectedIdentityPlane(env: unknown): IdentityPlane | null {
  if (!env || typeof env !== "object" || !("IDENTITY_PLANE" in env))
    return null;
  const plane = (env as { IDENTITY_PLANE: unknown }).IDENTITY_PLANE;
  if (!plane || typeof plane !== "object") return null;
  const candidate = plane as Partial<Record<keyof IdentityPlane, unknown>>;
  return typeof candidate.openWalletSession === "function" &&
    typeof candidate.createApiKey === "function" &&
    typeof candidate.listApiKeys === "function" &&
    typeof candidate.revokeApiKey === "function" &&
    typeof candidate.authenticateApiKey === "function"
    ? (plane as IdentityPlane)
    : null;
}
