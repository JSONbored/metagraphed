// The Auth.md registration store on PostgreSQL
// (migrations/postgres/0097_agent_auth.sql), bound as AGENT_AUTH_STORE.
//
// Every call is one short transaction on the application's pool, and every
// failure -- the pool at capacity, a statement timeout, a lost connection --
// is thrown to the caller, which answers it as the flow being unavailable and
// never as a credential that was issued.
//
// ## ADMISSION IS SERIALIZED, SO THE CAPS ARE EXACT
//
// A registration, a ceremony and a token are each admitted by one INSERT whose
// own WHERE clause counts the table (and the registration's own rows) against
// its cap. Under READ COMMITTED two such INSERTs running at once could both
// count below the cap and both land, so every admission first takes one
// transaction-scoped advisory lock: admissions run one at a time, each
// statement's snapshot is taken after the previous holder committed, and the
// counts it reads are the counts it is bounded by. Admission is a handful of
// writes a minute behind a per-IP limiter; one lock costs nothing at that rate.
//
// Every other write is a single conditional UPDATE or DELETE of one row, whose
// own predicate is rechecked against the row's latest version when two collide,
// so a replayed approval, poll or rotation cannot apply twice.
import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import type { PgTransaction } from "./pg-pool.ts";
import {
  AGENT_AUTH_ASSERTION_SECONDS,
  AGENT_AUTH_DEFAULT_RESOURCE,
  AGENT_AUTH_MAX_APPROVAL_ATTEMPTS,
  AGENT_AUTH_MAX_CEREMONIES_PER_REGISTRATION,
  AGENT_AUTH_MAX_PENDING_PER_EMAIL,
  AGENT_AUTH_MAX_POLLS,
  AGENT_AUTH_MAX_REGISTRATIONS,
  AGENT_AUTH_MAX_TOKENS,
  AGENT_AUTH_MAX_TOKENS_PER_REGISTRATION,
  AGENT_AUTH_POLL_SECONDS,
  AGENT_AUTH_PRUNE_MAX_CHILDREN,
  AGENT_AUTH_PRUNE_MAX_REGISTRATIONS,
  AGENT_AUTH_RECLAIM_MAX_CHILDREN,
  AGENT_AUTH_RECLAIM_MAX_REGISTRATIONS,
  AGENT_AUTH_TOKEN_RESOURCES,
  AgentAuthCapacityError,
  type AgentAuthCeremony,
  type AgentAuthRegistration,
  type AgentAuthStore,
} from "./agent-auth-store.ts";

type Row = Record<string, unknown>;
interface Statement {
  text: string;
  values: unknown[];
}

/** The one lock every admission holds for its transaction. */
const ADMISSION_LOCK = "SELECT pg_advisory_xact_lock(hashtextextended(?, 0))";
const ADMISSION_LOCK_KEY = "metagraphed:agent-auth-admission";

const REGISTRATIONS = "app.agent_auth_registrations";
const CEREMONIES = "app.agent_auth_ceremonies";
const TOKENS = "app.agent_auth_tokens";

const REGISTRATION_COLUMNS =
  "r.id, r.agent_name, r.email_hint, r.permissions, r.claim_version, " +
  "r.created_at, r.expires_at, r.approved_at, r.owner_kind, " +
  "r.owner_id::text AS owner_id, r.owner_email, r.revoked_at";
const CEREMONY_COLUMNS =
  "c.state_hash, c.registration_id, c.claim_version, c.created_at, " +
  "c.expires_at, c.oauth_consumed_at, c.owner_kind, " +
  "c.owner_id::text AS owner_id, c.owner_email, c.attempts";

/** A table's own count, read no further than its cap. */
const below = (table: string, cap: number, where = "") =>
  `(SELECT count(*) FROM (SELECT 1 FROM ${table}${where} LIMIT ${cap}) AS capped) < ${cap}`;

const REGISTRATION_CAPACITY = below(
  REGISTRATIONS,
  AGENT_AUTH_MAX_REGISTRATIONS,
);
/** Live pending registrations naming one address. Two values: the address,
 * now. */
const PENDING_HINT_CAPACITY = below(
  REGISTRATIONS,
  AGENT_AUTH_MAX_PENDING_PER_EMAIL,
  " AS hinted WHERE hinted.email_hint = ?::text " +
    "AND hinted.approved_at IS NULL AND hinted.revoked_at IS NULL " +
    "AND hinted.expires_at > ?",
);
// A registration's own ceremonies only. No global ceremony cap is admitted
// against: this one bounds them (src/agent-auth-store.ts says why).
const CEREMONY_CAPACITY = below(
  CEREMONIES,
  AGENT_AUTH_MAX_CEREMONIES_PER_REGISTRATION,
  " AS own WHERE own.registration_id = r.id",
);
const TOKEN_CAPACITY =
  below(TOKENS, AGENT_AUTH_MAX_TOKENS) +
  " AND " +
  below(
    TOKENS,
    AGENT_AUTH_MAX_TOKENS_PER_REGISTRATION,
    " AS own WHERE own.registration_id = r.id",
  );

/** A pending registration at this claim version that a ceremony may join:
 * id, claim version, created at or before, still pending after, ceremony
 * expiry within the claim's. */
const CEREMONY_ELIGIBILITY =
  "r.id = ? AND r.claim_version = ? AND r.revoked_at IS NULL " +
  "AND r.approved_at IS NULL AND r.created_at <= ? AND r.expires_at > ? " +
  "AND r.expires_at >= ?";

/** An approved, unrevoked registration whose owner still exists, exactly at
 * the approval the assertion names: id, approved at, the assertion window, the
 * assertion's expiry, and now. */
const TOKEN_ELIGIBILITY =
  "r.id = ? AND r.revoked_at IS NULL AND r.owner_kind = 'github' " +
  "AND EXISTS (SELECT 1 FROM app.users AS u WHERE u.kind = r.owner_kind AND u.id = r.owner_id) " +
  "AND r.approved_at = ? AND r.approved_at + ? = ? AND r.approved_at <= ?";

/** A ceremony still in play: unconsumed, unexpired, and for the current claim
 * version of a registration still pending. Rotating a claim therefore ends
 * every browser state already in flight. Two values: now, now. */
const ACTIVE_CEREMONY =
  "c.consumed_by IS NULL AND c.expires_at > ? AND EXISTS (" +
  `SELECT 1 FROM ${REGISTRATIONS} AS r WHERE r.id = c.registration_id ` +
  "AND r.claim_version = c.claim_version AND r.revoked_at IS NULL " +
  "AND r.approved_at IS NULL AND r.expires_at > ?)";

/** A positive decimal user id, as the owner columns hold it. */
const OWNER_ID = /^[1-9][0-9]{0,17}$/;

const num = (value: unknown) => Number(value);
const nullableNum = (value: unknown) => (value == null ? null : Number(value));
const nullableText = (value: unknown) => (value == null ? null : String(value));

function registration(row: Row | null): AgentAuthRegistration | null {
  if (!row) return null;
  // The schema permits exactly this scope. Anything else is state this build
  // did not write, and is never allowed to become token authority.
  const permissions = row.permissions;
  if (
    !Array.isArray(permissions) ||
    permissions.length !== 1 ||
    permissions[0] !== "profile"
  )
    return null;
  return {
    id: String(row.id),
    agentName: String(row.agent_name),
    emailHint: String(row.email_hint),
    permissions: ["profile"],
    claimVersion: num(row.claim_version),
    createdAt: num(row.created_at),
    expiresAt: num(row.expires_at),
    approvedAt: nullableNum(row.approved_at),
    ownerKind: row.owner_kind === "github" ? "github" : null,
    ownerId: nullableText(row.owner_id),
    ownerEmail: nullableText(row.owner_email),
    revokedAt: nullableNum(row.revoked_at),
  };
}

function ceremony(row: Row | null): AgentAuthCeremony | null {
  if (!row) return null;
  return {
    stateHash: String(row.state_hash),
    registrationId: String(row.registration_id),
    claimVersion: num(row.claim_version),
    createdAt: num(row.created_at),
    expiresAt: num(row.expires_at),
    oauthConsumedAt: nullableNum(row.oauth_consumed_at),
    ownerKind: row.owner_kind === "github" ? "github" : null,
    ownerId: nullableText(row.owner_id),
    ownerEmail: nullableText(row.owner_email),
    attempts: num(row.attempts),
  };
}

/** One bounded reclaim of expired state, children first: this registration's
 * oldest expired children and the tables' oldest, then registrations whose
 * claim and approval windows have both passed and that hold no child. */
async function reclaim(
  tx: PgTransaction,
  registrationId: string | null,
  now: number,
): Promise<void> {
  for (const [table, key] of [
    [TOKENS, "token_hash"],
    [CEREMONIES, "state_hash"],
  ] as const)
    await tx.run(
      `DELETE FROM ${table} WHERE ${key} IN (` +
        `(SELECT ${key} FROM ${table} WHERE registration_id = ?::text AND expires_at <= ? ` +
        `ORDER BY expires_at, ${key} LIMIT ?) UNION ` +
        `(SELECT ${key} FROM ${table} WHERE expires_at <= ? ` +
        `ORDER BY expires_at, ${key} LIMIT ?))`,
      [
        registrationId,
        now,
        AGENT_AUTH_RECLAIM_MAX_CHILDREN,
        now,
        AGENT_AUTH_RECLAIM_MAX_CHILDREN,
      ],
    );
  await tx.run(
    `DELETE FROM ${REGISTRATIONS} WHERE id IN (` +
      `SELECT r.id FROM ${REGISTRATIONS} AS r ` +
      "WHERE ((r.approved_at IS NULL AND r.expires_at <= ?) " +
      "OR (r.approved_at IS NOT NULL AND r.approved_at + ? <= ?)) " +
      `AND NOT EXISTS (SELECT 1 FROM ${TOKENS} AS t WHERE t.registration_id = r.id) ` +
      `AND NOT EXISTS (SELECT 1 FROM ${CEREMONIES} AS c WHERE c.registration_id = r.id) ` +
      "ORDER BY r.expires_at, r.id LIMIT ?)",
    [
      now,
      AGENT_AUTH_ASSERTION_SECONDS,
      now,
      AGENT_AUTH_RECLAIM_MAX_REGISTRATIONS,
    ],
  );
}

export function createPgAgentAuthStore(
  runtime: Pick<PgStoreRuntime, "transaction">,
): AgentAuthStore {
  const one = (statement: Statement) =>
    runtime.transaction((tx) =>
      tx.first<Row>(statement.text, statement.values),
    );

  /**
   * Run one capped INSERT under the admission lock. A refusal of a write that
   * was otherwise eligible is the cap: reclaim once and try the same INSERT
   * again, which stays the only authority on admission. Still refused and
   * still eligible is a full store, reported after the reclaim has committed.
   */
  async function admit(
    insert: Statement,
    eligible: Statement,
    registrationId: string | null,
    now: number,
  ): Promise<Row | null> {
    const outcome = await runtime.transaction(async (tx) => {
      await tx.query(ADMISSION_LOCK, [ADMISSION_LOCK_KEY]);
      const admitted = await tx.first<Row>(insert.text, insert.values);
      if (admitted) return { row: admitted, full: false };
      if (!(await tx.first(eligible.text, eligible.values)))
        return { row: null, full: false };
      await reclaim(tx, registrationId, now);
      const retried = await tx.first<Row>(insert.text, insert.values);
      if (retried) return { row: retried, full: false };
      return {
        row: null,
        full: (await tx.first(eligible.text, eligible.values)) !== null,
      };
    });
    if (outcome.full) throw new AgentAuthCapacityError();
    return outcome.row;
  }

  const getRegistration = async (id: string) =>
    registration(
      await one({
        text: `SELECT ${REGISTRATION_COLUMNS} FROM ${REGISTRATIONS} AS r WHERE r.id = ?`,
        values: [id],
      }),
    );

  return {
    async ready() {
      try {
        await runtime.transaction(async (tx) => {
          for (const [table, columns] of [
            ["app.users", "kind, id"],
            [
              REGISTRATIONS,
              "id, agent_name, email_hint, permissions, claim_token_hash, " +
                "user_code_hash, claim_version, created_at, expires_at, " +
                "approved_at, owner_kind, owner_id, owner_email, revoked_at, " +
                "poll_count, next_poll_at",
            ],
            [
              CEREMONIES,
              "state_hash, registration_id, claim_version, cookie_hash, " +
                "csrf_hash, created_at, expires_at, oauth_consumed_at, " +
                "owner_kind, owner_id, owner_email, attempts, consumed_by",
            ],
            [
              TOKENS,
              "token_hash, registration_id, claim_version, resource, " +
                "created_at, expires_at",
            ],
          ])
            await tx.query(`SELECT ${columns} FROM ${table} LIMIT 0`);
        });
        return true;
      } catch {
        return false;
      }
    },

    async createRegistration(input) {
      const emailHint = input.emailHint.trim().toLowerCase();
      return registration(
        await admit(
          {
            text:
              `INSERT INTO ${REGISTRATIONS} AS r ` +
              "(id, agent_name, email_hint, permissions, claim_token_hash, " +
              "user_code_hash, created_at, expires_at) " +
              "SELECT ?::text, ?::text, ?::text, ?::text[], ?::text, ?::text, " +
              `?::bigint, ?::bigint WHERE ${REGISTRATION_CAPACITY} ` +
              `AND ${PENDING_HINT_CAPACITY} ` +
              `ON CONFLICT DO NOTHING RETURNING ${REGISTRATION_COLUMNS}`,
            values: [
              input.id,
              input.agentName,
              emailHint,
              [...input.permissions],
              input.claimTokenHash,
              input.userCodeHash,
              input.createdAt,
              input.expiresAt,
              emailHint,
              input.createdAt,
            ],
          },
          {
            // An address at its pending budget is refused, not a full store:
            // reclaiming expired rows cannot free what it counts.
            text:
              `SELECT 1 AS present WHERE ${PENDING_HINT_CAPACITY} ` +
              "AND NOT EXISTS (" +
              `SELECT 1 FROM ${REGISTRATIONS} WHERE id = ? OR claim_token_hash = ?)`,
            values: [
              emailHint,
              input.createdAt,
              input.id,
              input.claimTokenHash,
            ],
          },
          null,
          input.createdAt,
        ),
      );
    },

    getRegistration,

    async readClaim(claimTokenHash, now) {
      return registration(
        await one({
          text:
            `SELECT ${REGISTRATION_COLUMNS} FROM ${REGISTRATIONS} AS r ` +
            "WHERE r.claim_token_hash = ? AND r.revoked_at IS NULL " +
            "AND r.approved_at IS NULL AND r.created_at <= ? AND r.expires_at > ?",
          values: [claimTokenHash, now, now],
        }),
      );
    },

    async createCeremony(input) {
      if (input.expiresAt <= input.createdAt) return null;
      const eligibility = [
        input.registrationId,
        input.claimVersion,
        input.createdAt,
        input.createdAt,
        input.expiresAt,
      ];
      return ceremony(
        await admit(
          {
            text:
              `INSERT INTO ${CEREMONIES} AS c ` +
              "(state_hash, registration_id, claim_version, cookie_hash, " +
              "csrf_hash, created_at, expires_at) " +
              "SELECT ?::text, r.id, r.claim_version, ?::text, ?::text, " +
              `?::bigint, ?::bigint FROM ${REGISTRATIONS} AS r ` +
              `WHERE ${CEREMONY_ELIGIBILITY} AND ${CEREMONY_CAPACITY} ` +
              `ON CONFLICT DO NOTHING RETURNING ${CEREMONY_COLUMNS}`,
            values: [
              input.stateHash,
              input.cookieHash,
              input.csrfHash,
              input.createdAt,
              input.expiresAt,
              ...eligibility,
            ],
          },
          {
            text:
              `SELECT 1 AS present FROM ${REGISTRATIONS} AS r ` +
              `WHERE ${CEREMONY_ELIGIBILITY} AND NOT EXISTS (` +
              `SELECT 1 FROM ${CEREMONIES} WHERE state_hash = ?)`,
            values: [...eligibility, input.stateHash],
          },
          input.registrationId,
          input.createdAt,
        ),
      );
    },

    async getCeremony({ stateHash, cookieHash, now }) {
      return ceremony(
        await one({
          text:
            `SELECT ${CEREMONY_COLUMNS} FROM ${CEREMONIES} AS c ` +
            `WHERE c.state_hash = ? AND c.cookie_hash = ? AND ${ACTIVE_CEREMONY}`,
          values: [stateHash, cookieHash, now, now],
        }),
      );
    },

    async consumeOAuthState({ stateHash, cookieHash, now }) {
      return ceremony(
        await one({
          text:
            `UPDATE ${CEREMONIES} AS c SET oauth_consumed_at = ?::bigint ` +
            "WHERE c.state_hash = ? AND c.cookie_hash = ? " +
            `AND c.oauth_consumed_at IS NULL AND ${ACTIVE_CEREMONY} ` +
            `RETURNING ${CEREMONY_COLUMNS}`,
          values: [now, stateHash, cookieHash, now, now],
        }),
      );
    },

    async finishOAuth({ stateHash, cookieHash, owner, now }) {
      if (owner.kind !== "github" || !OWNER_ID.test(owner.id)) return null;
      const email = owner.email.trim().toLowerCase();
      return ceremony(
        await one({
          text:
            `UPDATE ${CEREMONIES} AS c SET owner_kind = 'github', ` +
            "owner_id = ?::bigint, owner_email = ?::text " +
            "WHERE c.state_hash = ? AND c.cookie_hash = ? " +
            "AND c.oauth_consumed_at IS NOT NULL AND c.owner_kind IS NULL " +
            "AND EXISTS (SELECT 1 FROM app.users AS u WHERE u.kind = 'github' AND u.id = ?::bigint) " +
            `AND EXISTS (SELECT 1 FROM ${REGISTRATIONS} AS hint ` +
            "WHERE hint.id = c.registration_id AND hint.email_hint = ?::text) " +
            `AND ${ACTIVE_CEREMONY} RETURNING ${CEREMONY_COLUMNS}`,
          values: [
            owner.id,
            email,
            stateHash,
            cookieHash,
            owner.id,
            email,
            now,
            now,
          ],
        }),
      );
    },

    async consumeCeremony({
      stateHash,
      cookieHash,
      csrfHash,
      userCodeHash,
      now,
    }) {
      // One transaction. The attempt is counted whether or not the code was
      // right; only this attempt's own marker can approve the registration, so
      // a retry or replay cannot renew the approval horizon.
      const attempt = crypto.randomUUID();
      return registration(
        await runtime.transaction(async (tx) => {
          const counted = await tx.first<{ consumed_by: unknown }>(
            `UPDATE ${CEREMONIES} AS c SET attempts = c.attempts + 1, ` +
              "consumed_by = CASE WHEN c.csrf_hash = ?::text AND EXISTS (" +
              `SELECT 1 FROM ${REGISTRATIONS} AS code WHERE code.id = c.registration_id ` +
              "AND code.user_code_hash = ?::text AND code.email_hint = c.owner_email" +
              ") THEN ?::text ELSE NULL END " +
              "WHERE c.state_hash = ? AND c.cookie_hash = ? " +
              "AND c.owner_kind = 'github' AND c.owner_id IS NOT NULL " +
              "AND c.oauth_consumed_at IS NOT NULL " +
              "AND EXISTS (SELECT 1 FROM app.users AS u WHERE u.kind = c.owner_kind AND u.id = c.owner_id) " +
              `AND c.attempts < ? AND ${ACTIVE_CEREMONY} RETURNING c.consumed_by`,
            [
              csrfHash,
              userCodeHash,
              attempt,
              stateHash,
              cookieHash,
              AGENT_AUTH_MAX_APPROVAL_ATTEMPTS,
              now,
              now,
            ],
          );
          if (counted?.consumed_by !== attempt) return null;
          return tx.first<Row>(
            `UPDATE ${REGISTRATIONS} AS r SET approved_at = ?::bigint, ` +
              "owner_kind = c.owner_kind, owner_id = c.owner_id, owner_email = c.owner_email " +
              `FROM ${CEREMONIES} AS c WHERE c.state_hash = ? AND c.consumed_by = ? ` +
              "AND c.registration_id = r.id AND c.claim_version = r.claim_version " +
              "AND r.approved_at IS NULL AND r.revoked_at IS NULL AND r.expires_at > ? " +
              `RETURNING ${REGISTRATION_COLUMNS}`,
            [now, stateHash, attempt, now],
          );
        }),
      );
    },

    async pollClaim(claimTokenHash, now) {
      const row = await one({
        text:
          `UPDATE ${REGISTRATIONS} AS r SET poll_count = r.poll_count + 1, ` +
          "next_poll_at = ?::bigint WHERE r.claim_token_hash = ? " +
          "AND r.revoked_at IS NULL AND r.next_poll_at <= ? AND r.poll_count < ? " +
          "AND ((r.approved_at IS NULL AND r.expires_at > ?) " +
          "OR (r.approved_at IS NOT NULL AND r.approved_at + ? > ?)) " +
          `RETURNING ${REGISTRATION_COLUMNS}`,
        values: [
          now + AGENT_AUTH_POLL_SECONDS,
          claimTokenHash,
          now,
          AGENT_AUTH_MAX_POLLS,
          now,
          AGENT_AUTH_ASSERTION_SECONDS,
          now,
        ],
      });
      if (row) {
        const polled = registration(row);
        if (!polled) return { status: "missing" };
        return polled.approvedAt === null
          ? { status: "pending", registration: polled }
          : {
              status: "approved",
              registration: polled,
              issuedAt: polled.approvedAt,
              assertionExpiresAt:
                polled.approvedAt + AGENT_AUTH_ASSERTION_SECONDS,
            };
      }
      const current = await one({
        text:
          "SELECT revoked_at, approved_at, expires_at, poll_count, next_poll_at " +
          `FROM ${REGISTRATIONS} WHERE claim_token_hash = ?`,
        values: [claimTokenHash],
      });
      if (!current) return { status: "missing" };
      if (current.revoked_at != null) return { status: "revoked" };
      const approvedAt = nullableNum(current.approved_at);
      const expires =
        approvedAt === null
          ? num(current.expires_at)
          : approvedAt + AGENT_AUTH_ASSERTION_SECONDS;
      if (expires <= now || num(current.poll_count) >= AGENT_AUTH_MAX_POLLS)
        return { status: "expired" };
      return {
        status: "rate_limited",
        retryAfter: Math.max(1, num(current.next_poll_at) - now),
      };
    },

    async rotateClaim(input) {
      return registration(
        await one({
          text:
            `UPDATE ${REGISTRATIONS} AS r SET claim_token_hash = ?::text, ` +
            "user_code_hash = ?::text, claim_version = r.claim_version + 1, " +
            "poll_count = 0, next_poll_at = ?::bigint " +
            "WHERE r.id = ? AND r.claim_token_hash = ? AND r.revoked_at IS NULL " +
            "AND ((r.approved_at IS NULL AND r.expires_at > ?) " +
            "OR (r.approved_at IS NOT NULL AND r.approved_at + ? > ?)) " +
            `RETURNING ${REGISTRATION_COLUMNS}`,
          values: [
            input.nextClaimTokenHash,
            input.nextUserCodeHash,
            input.now,
            input.registrationId,
            input.claimTokenHash,
            input.now,
            AGENT_AUTH_ASSERTION_SECONDS,
            input.now,
          ],
        }),
      );
    },

    async issueToken(input) {
      const resource = input.resource ?? AGENT_AUTH_DEFAULT_RESOURCE;
      // A token lives inside the assertion window it was issued under, and no
      // longer than that window's length from now.
      if (
        !AGENT_AUTH_TOKEN_RESOURCES.includes(resource) ||
        input.now >= input.assertionExpiresAt ||
        input.expiresAt <= input.now ||
        input.expiresAt > input.assertionExpiresAt ||
        input.expiresAt > input.now + AGENT_AUTH_ASSERTION_SECONDS
      )
        return false;
      const eligibility = [
        input.registrationId,
        input.issuedAt,
        AGENT_AUTH_ASSERTION_SECONDS,
        input.assertionExpiresAt,
        input.now,
      ];
      return (
        (await admit(
          {
            text:
              `INSERT INTO ${TOKENS} AS t ` +
              "(token_hash, registration_id, claim_version, resource, created_at, expires_at) " +
              "SELECT ?::text, r.id, r.claim_version, ?::text, ?::bigint, ?::bigint " +
              `FROM ${REGISTRATIONS} AS r WHERE ${TOKEN_ELIGIBILITY} AND ${TOKEN_CAPACITY} ` +
              "ON CONFLICT DO NOTHING RETURNING t.token_hash",
            values: [
              input.tokenHash,
              resource,
              input.now,
              input.expiresAt,
              ...eligibility,
            ],
          },
          {
            text:
              `SELECT 1 AS present FROM ${REGISTRATIONS} AS r ` +
              `WHERE ${TOKEN_ELIGIBILITY} AND NOT EXISTS (` +
              `SELECT 1 FROM ${TOKENS} WHERE token_hash = ?)`,
            values: [...eligibility, input.tokenHash],
          },
          input.registrationId,
          input.now,
        )) !== null
      );
    },

    async resolveToken(tokenHash, now) {
      const row = await one({
        text:
          `SELECT ${REGISTRATION_COLUMNS}, t.expires_at AS token_expires_at, t.resource ` +
          `FROM ${TOKENS} AS t JOIN ${REGISTRATIONS} AS r ` +
          "ON r.id = t.registration_id AND r.claim_version = t.claim_version " +
          "JOIN app.users AS u ON u.kind = r.owner_kind AND u.id = r.owner_id " +
          "WHERE t.token_hash = ? AND t.created_at <= ? AND t.expires_at > ? " +
          "AND r.revoked_at IS NULL AND r.owner_kind = 'github' " +
          "AND r.approved_at <= ? AND r.approved_at + ? > ?",
        values: [tokenHash, now, now, now, AGENT_AUTH_ASSERTION_SECONDS, now],
      });
      const resolved = registration(row);
      return resolved
        ? {
            ...resolved,
            tokenExpiresAt: num(row!.token_expires_at),
            resource: String(row!.resource),
          }
        : null;
    },

    async revokeToken(tokenHash) {
      await runtime.transaction((tx) =>
        tx.run(`DELETE FROM ${TOKENS} WHERE token_hash = ?`, [tokenHash]),
      );
    },

    async revokeRegistration({ registrationId, ownerId, now }) {
      if (!OWNER_ID.test(ownerId)) return false;
      const revoked = await one({
        text:
          `UPDATE ${REGISTRATIONS} SET revoked_at = ?::bigint ` +
          "WHERE id = ? AND owner_kind = 'github' AND owner_id = ?::bigint " +
          "AND revoked_at IS NULL RETURNING id",
        values: [now, registrationId, ownerId],
      });
      return revoked !== null;
    },

    async prune(now) {
      return runtime.transaction(async (tx) => {
        const deleted = async (text: string, values: unknown[]) =>
          num(
            (
              await tx.first<{ n: unknown }>(
                `WITH gone AS (${text} RETURNING 1) SELECT count(*)::int AS n FROM gone`,
                values,
              )
            )?.n,
          );
        const tokens = await deleted(
          `DELETE FROM ${TOKENS} WHERE token_hash IN (` +
            `SELECT token_hash FROM ${TOKENS} WHERE expires_at <= ? ` +
            "ORDER BY expires_at, token_hash LIMIT ?)",
          [now, AGENT_AUTH_PRUNE_MAX_CHILDREN],
        );
        const ceremonies = await deleted(
          `DELETE FROM ${CEREMONIES} WHERE state_hash IN (` +
            `SELECT state_hash FROM ${CEREMONIES} WHERE expires_at <= ? ` +
            "ORDER BY expires_at, state_hash LIMIT ?)",
          [now, AGENT_AUTH_PRUNE_MAX_CHILDREN],
        );
        // Approval precedes the claim's expiry, so a claim that expired a full
        // assertion window ago has outlived every assertion it led to.
        const registrations = await deleted(
          `DELETE FROM ${REGISTRATIONS} AS r WHERE r.id IN (` +
            `SELECT id FROM ${REGISTRATIONS} WHERE expires_at <= ? ` +
            "ORDER BY expires_at, id LIMIT ?) " +
            `AND NOT EXISTS (SELECT 1 FROM ${TOKENS} AS t WHERE t.registration_id = r.id) ` +
            `AND NOT EXISTS (SELECT 1 FROM ${CEREMONIES} AS c WHERE c.registration_id = r.id)`,
          [
            now - AGENT_AUTH_ASSERTION_SECONDS,
            AGENT_AUTH_PRUNE_MAX_REGISTRATIONS,
          ],
        );
        return { tokens, ceremonies, registrations };
      });
    },
  };
}
