// Change-feed webhook subscriptions and delivery outcomes on PostgreSQL
// (migrations/postgres/0083_webhook_and_oauth_provider_tables.sql).
//
// The records keep the shapes the KV store held (src/webhook-store.ts), so
// every route, the MCP tool and the consumer answer exactly as before. A
// subscription id is matched as the exact lowercase text it was created as, as
// a KV key was: another spelling of the same UUID finds nothing.
//
// The signing secret is kept as given, because it keys every delivery's
// HMAC-SHA256 and must be read back to sign; it leaves this module only inside
// the record the consumer signs with and the delete route compares against.
//
// Every call is one short transaction on the application's pool; a failure is
// thrown to the caller, whose existing handling answers it.
import type { PgStoreRuntime } from "./pg-store-runtime.ts";
import {
  WEBHOOK_MAX_LIVE_SUBSCRIPTIONS,
  WebhookCapacityError,
  type WebhookStore,
} from "./webhook-store.ts";

type Row = Record<string, unknown>;

export interface PgWebhookStoreOptions {
  /** Millisecond clock, injectable for deterministic expiry tests. */
  now?: () => number;
}

/** Keyset page size for enumerating every live subscription. */
const ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT_ID_PATTERN = /^[0-9a-f]{32}$/;
const STATES = new Set(["delivered", "pending", "dead"]);

/** A timestamp as `Date#toISOString` renders it, from the database. */
const iso = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const SUBSCRIPTION_COLUMNS =
  "id::text AS id, url, filter_netuids, filter_kinds, signing_secret, " +
  `${iso("created_at")} AS created_at`;

interface SubscriptionRow {
  id: string;
  url: string;
  filter_netuids: number[] | null;
  filter_kinds: string[] | null;
  signing_secret: string;
  created_at: string;
}

interface DeliveryRow {
  event_id: string;
  state: string;
  attempts: number;
  reason: string | null;
  status_code: number | null;
  last_attempt_at: string;
  next_attempt_at: string | null;
}

function subscriptionRecord(row: SubscriptionRow): Row {
  return {
    id: row.id,
    url: row.url,
    filters: {
      ...(row.filter_netuids
        ? { netuids: row.filter_netuids.map(Number) }
        : {}),
      ...(row.filter_kinds ? { kinds: row.filter_kinds } : {}),
    },
    secret: row.signing_secret,
    created_at: row.created_at,
    active: true,
  };
}

/** A filter facet as stored: absent is NULL, present is its array. */
function facet(filters: unknown, name: "netuids" | "kinds"): unknown[] | null {
  const value =
    filters && typeof filters === "object" ? (filters as Row)[name] : undefined;
  if (value === undefined) return null;
  if (!Array.isArray(value))
    throw new TypeError(`Webhook filter ${name} must be an array`);
  return value;
}

function isoTime(value: unknown, label: string): string {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(time))
    throw new TypeError(`Webhook ${label} must be an ISO timestamp`);
  return new Date(time).toISOString();
}

function ttl(seconds: number): number {
  if (!Number.isSafeInteger(seconds) || seconds <= 0)
    throw new RangeError("Webhook record lifetime must be whole seconds");
  return seconds * 1000;
}

export function createPgWebhookStore(
  runtime: Pick<PgStoreRuntime, "transaction">,
  options: PgWebhookStoreOptions = {},
): WebhookStore {
  const clock = options.now ?? Date.now;
  const now = () => new Date(clock()).toISOString();
  return {
    async get(id) {
      if (!ID_PATTERN.test(id)) return null;
      const row = await runtime.transaction((tx) =>
        tx.first<SubscriptionRow>(
          `SELECT ${SUBSCRIPTION_COLUMNS} FROM app.webhook_subscriptions ` +
            "WHERE id = ?::uuid AND expires_at > ?::timestamptz",
          [id, now()],
        ),
      );
      return row ? subscriptionRecord(row) : null;
    },

    async create(subscription, ttlSeconds) {
      const id = subscription.id;
      if (typeof id !== "string" || !ID_PATTERN.test(id))
        throw new TypeError("Webhook subscription id must be a lowercase UUID");
      const createdAt = isoTime(subscription.created_at, "created_at");
      // One creator at a time, so the live count and the insert agree: past
      // the cap a create is refused, never stored beyond what a publish reads.
      const { changes } = await runtime.transaction(async (tx) => {
        await tx.run(
          "SELECT pg_advisory_xact_lock(hashtextextended('app.webhook_subscriptions', 0))",
        );
        return tx.run(
          "INSERT INTO app.webhook_subscriptions " +
            "(id, url, filter_netuids, filter_kinds, signing_secret, created_at, expires_at) " +
            "SELECT ?::uuid, ?, ?::integer[], ?::text[], ?, ?::timestamptz, ?::timestamptz " +
            "WHERE (SELECT count(*) FROM app.webhook_subscriptions WHERE expires_at > ?::timestamptz) < ?",
          [
            id,
            subscription.url,
            facet(subscription.filters, "netuids"),
            facet(subscription.filters, "kinds"),
            subscription.secret,
            createdAt,
            new Date(Date.parse(createdAt) + ttl(ttlSeconds)).toISOString(),
            now(),
            WEBHOOK_MAX_LIVE_SUBSCRIPTIONS,
          ],
        );
      });
      if (changes !== 1) throw new WebhookCapacityError();
    },

    async delete(id) {
      if (!ID_PATTERN.test(id)) return;
      // Its delivery records go with it (ON DELETE CASCADE).
      await runtime.transaction((tx) =>
        tx.run("DELETE FROM app.webhook_subscriptions WHERE id = ?::uuid", [
          id,
        ]),
      );
    },

    // One bounded read: a create past the cap is refused, so the cap is every
    // live subscription, and the bound holds even over rows written around
    // this store.
    async list() {
      const rows: SubscriptionRow[] = await runtime.transaction((tx) =>
        tx.query<SubscriptionRow>(
          `SELECT ${SUBSCRIPTION_COLUMNS} FROM app.webhook_subscriptions ` +
            "WHERE expires_at > ?::timestamptz ORDER BY id LIMIT ?",
          [now(), WEBHOOK_MAX_LIVE_SUBSCRIPTIONS],
        ),
      );
      return rows.map(subscriptionRecord);
    },

    async recordDelivery(record, ttlSeconds) {
      const subscriptionId = record.subscription_id;
      const eventId = record.event_id;
      const state = record.state;
      const attempts = record.round;
      if (
        typeof subscriptionId !== "string" ||
        !ID_PATTERN.test(subscriptionId)
      )
        throw new TypeError("Webhook delivery names no subscription");
      if (typeof eventId !== "string" || !EVENT_ID_PATTERN.test(eventId))
        throw new TypeError("Webhook delivery names no event");
      if (typeof state !== "string" || !STATES.has(state))
        throw new TypeError("Webhook delivery state is unknown");
      if (!Number.isSafeInteger(attempts) || (attempts as number) < 1)
        throw new TypeError("Webhook delivery attempts must be positive");
      const lastAttempt = isoTime(record.last_attempt_at, "last_attempt_at");
      const nextAttempt =
        record.next_attempt_at == null
          ? null
          : isoTime(record.next_attempt_at, "next_attempt_at");
      // An outcome for a subscription deleted mid-delivery is dropped, as the
      // subscription's status can no longer be read. A delivered one stamps
      // the subscription's last delivery.
      await runtime.transaction((tx) =>
        tx.run(
          "WITH written AS (" +
            "INSERT INTO app.webhook_deliveries (subscription_id, event_id, state, attempts, " +
            "reason, status_code, last_attempt_at, next_attempt_at, expires_at) " +
            "SELECT ?::uuid, decode(?, 'hex'), ?, ?, ?, ?, ?::timestamptz, ?::timestamptz, ?::timestamptz " +
            "WHERE EXISTS (SELECT FROM app.webhook_subscriptions WHERE id = ?::uuid) " +
            "ON CONFLICT (subscription_id, event_id) DO UPDATE SET state = excluded.state, " +
            "attempts = excluded.attempts, reason = excluded.reason, " +
            "status_code = excluded.status_code, last_attempt_at = excluded.last_attempt_at, " +
            "next_attempt_at = excluded.next_attempt_at, expires_at = excluded.expires_at " +
            "RETURNING subscription_id, state, last_attempt_at) " +
            "UPDATE app.webhook_subscriptions s " +
            "SET last_delivered_at = greatest(s.last_delivered_at, w.last_attempt_at) " +
            "FROM written w WHERE s.id = w.subscription_id AND w.state = 'delivered'",
          [
            subscriptionId,
            eventId,
            state,
            attempts,
            typeof record.reason === "string" ? record.reason : null,
            Number.isInteger(record.status_code) ? record.status_code : null,
            lastAttempt,
            nextAttempt,
            new Date(Date.parse(now()) + ttl(ttlSeconds)).toISOString(),
            subscriptionId,
          ],
        ),
      );
    },

    async deliveries(id, limit) {
      if (!ID_PATTERN.test(id)) return [];
      const rows = await runtime.transaction((tx) =>
        tx.query<DeliveryRow>(
          "SELECT encode(event_id, 'hex') AS event_id, state, attempts, reason, status_code, " +
            `${iso("last_attempt_at")} AS last_attempt_at, ` +
            `${iso("next_attempt_at")} AS next_attempt_at ` +
            "FROM app.webhook_deliveries WHERE subscription_id = ?::uuid " +
            "AND expires_at > ?::timestamptz ORDER BY last_attempt_at DESC LIMIT ?",
          [id, now(), limit],
        ),
      );
      return rows.map((row) => ({
        subscription_id: id,
        event_id: row.event_id,
        state: row.state,
        round: Number(row.attempts),
        reason: row.reason,
        status_code: row.status_code === null ? null : Number(row.status_code),
        last_attempt_at: row.last_attempt_at,
        next_attempt_at: row.next_attempt_at,
      }));
    },

    async purgeExpired(limit) {
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError("Webhook purge limit must be a positive integer");
      const at = now();
      // Oldest lapse first through each table's expiry index; rows a
      // concurrent purge holds are left to it.
      return runtime.transaction(async (tx) => {
        const subscriptions = await tx.run(
          "DELETE FROM app.webhook_subscriptions WHERE id IN (" +
            "SELECT id FROM app.webhook_subscriptions WHERE expires_at <= ?::timestamptz " +
            "ORDER BY expires_at LIMIT ? FOR UPDATE SKIP LOCKED)",
          [at, limit],
        );
        const deliveries = await tx.run(
          "DELETE FROM app.webhook_deliveries WHERE (subscription_id, event_id) IN (" +
            "SELECT subscription_id, event_id FROM app.webhook_deliveries " +
            "WHERE expires_at <= ?::timestamptz ORDER BY expires_at LIMIT ? FOR UPDATE SKIP LOCKED)",
          [at, limit],
        );
        return {
          subscriptions: subscriptions.changes,
          deliveries: deliveries.changes,
        };
      });
    },
  };
}
