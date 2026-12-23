// Chain alert triggers, their delivery log and web push subscriptions on their
// typed tables (ADR 0029 phase 6, migrations/postgres/0082_alerts_push_rpc_usage.sql):
// every statement the alert and push routes run, in one place.
//
// The tables keep time as timestamptz, a threshold in rao, a filter as text[],
// a condition as jsonb, an owner token as its SHA-256 and push keys as bytes.
// Each statement converts at its edge, so the rows it returns are already the
// API's shapes: epoch milliseconds, TAO, a JS array and object, hex and
// unpadded base64url.
//
// Every statement is a single one on the caller's runner, named by its
// schema, with numbered parameters (some are used twice).

import type { PgSql } from "./pg-sql.ts";
import type {
  AlertConditionInput,
  AlertTriggerValidated,
} from "./alert-triggers.ts";
import type { PushSubscriptionKeys } from "../schemas-src/internal-wire.ts";

/** Delivery records kept per trigger: the Alert Center's "last 20". */
export const ALERT_DELIVERY_LOG_RETAIN = 20;

/** An int8 the driver could not hold exactly stays a string (src/pg-sql.ts). */
type Int8 = number | string;

/** One trigger in the API's shapes. A type, not an interface, so it passes
 * where the shared views take a plain record. */
export type AlertTriggerRow = {
  id: Int8;
  owner_ss58: string | null;
  name: string | null;
  table_filter: string[] | null;
  netuid: number | null;
  event_kind: string | null;
  account: string | null;
  min_amount_tao: number | null;
  condition: AlertConditionInput | null;
  channel: string;
  destination: string;
  active: boolean;
  created_at: Int8;
  updated_at: Int8;
  last_matched_at: Int8 | null;
  match_count: Int8;
};

/** Who may act on a trigger: the digest of its owner token, and the wallet
 * address that created it, if one did. */
export type AlertTriggerOwner = {
  owner_token_sha256: string;
  owner_ss58: string | null;
};

export type AlertDeliveryRow = {
  id: Int8;
  delivered_at: Int8;
  success: boolean;
  status_code: number | null;
  response_snippet: string | null;
};

export interface AlertDeliveryRecord {
  triggerId: string;
  deliveredAt: number;
  success: boolean;
  statusCode: number | null;
  responseSnippet: string | null;
}

export type PushSubscriptionRow = {
  id: Int8;
  endpoint: string;
  user_agent: string | null;
  created_at: Int8;
  last_used_at: Int8 | null;
};

const ms = (column: string) =>
  `floor(extract(epoch FROM ${column}) * 1000)::bigint`;
const time = (param: string) => `to_timestamp(${param}::bigint / 1000.0)`;
// Rounded up to a whole rao: every amount a threshold is compared with is one.
const rao = (param: string) => `ceil(${param}::numeric * 1000000000)::bigint`;
const fromBase64Url = (param: string) =>
  `decode(rpad(translate(${param}, '-_', '+/'), (length(${param}) + 3) / 4 * 4, '='), 'base64')`;
// PostgreSQL's base64 wraps at 76 characters; the newline and padding go.
const toBase64Url = (column: string) =>
  `translate(encode(${column}, 'base64'), E'+/=\\n', '-_')`;

const TRIGGER = `id, owner_ss58, name, table_filter, netuid, event_kind, account,
  (min_amount_rao::numeric / 1000000000)::float8 AS min_amount_tao, condition,
  channel, destination, active, ${ms("created_at")} AS created_at,
  ${ms("updated_at")} AS updated_at, ${ms("last_matched_at")} AS last_matched_at,
  match_count`;
const SUBSCRIPTION = `id, endpoint, user_agent, ${ms("created_at")} AS created_at,
  ${ms("last_used_at")} AS last_used_at`;

function conditionJson(condition: AlertConditionInput | null): string | null {
  return condition === null ? null : JSON.stringify(condition);
}

export async function countActiveAlertTriggers(
  sql: PgSql,
  ownerSs58: string,
): Promise<number> {
  const [row] = await sql.unsafe<{ count: number }>(
    "SELECT count(*)::int AS count FROM app.alert_triggers WHERE owner_ss58 = $1 AND active",
    [ownerSs58],
  );
  return row?.count ?? 0;
}

export async function insertAlertTrigger(
  sql: PgSql,
  ownerTokenSha256: string,
  ownerSs58: string | null,
  v: AlertTriggerValidated,
  now: number,
): Promise<AlertTriggerRow | undefined> {
  const [row] = await sql.unsafe<AlertTriggerRow>(
    `INSERT INTO app.alert_triggers (owner_token_sha256, owner_ss58, name,
       table_filter, netuid, event_kind, account, min_amount_rao, condition,
       channel, destination, active, created_at, updated_at)
     VALUES (decode($1, 'hex'), $2, $3, $4::text[], $5, $6, $7, ${rao("$8")},
       $9::jsonb, $10, $11, $12, ${time("$13")}, ${time("$13")})
     RETURNING ${TRIGGER}`,
    [
      ownerTokenSha256,
      ownerSs58,
      v.name,
      v.tableFilter,
      v.netuid,
      v.eventKind,
      v.account,
      v.minAmountTao,
      conditionJson(v.condition),
      v.channel,
      v.destination,
      v.active,
      now,
    ],
  );
  return row;
}

export async function findAlertTrigger(
  sql: PgSql,
  id: string,
): Promise<(AlertTriggerRow & AlertTriggerOwner) | undefined> {
  const [row] = await sql.unsafe<AlertTriggerRow & AlertTriggerOwner>(
    `SELECT ${TRIGGER}, encode(owner_token_sha256, 'hex') AS owner_token_sha256
     FROM app.alert_triggers WHERE id = $1`,
    [id],
  );
  return row;
}

export async function findAlertTriggerOwner(
  sql: PgSql,
  id: string,
): Promise<AlertTriggerOwner | undefined> {
  const [row] = await sql.unsafe<AlertTriggerOwner>(
    `SELECT encode(owner_token_sha256, 'hex') AS owner_token_sha256, owner_ss58
     FROM app.alert_triggers WHERE id = $1`,
    [id],
  );
  return row;
}

export async function updateAlertTrigger(
  sql: PgSql,
  id: string,
  v: AlertTriggerValidated,
  now: number,
): Promise<AlertTriggerRow | undefined> {
  const [row] = await sql.unsafe<AlertTriggerRow>(
    `UPDATE app.alert_triggers SET name = $2, table_filter = $3::text[],
       netuid = $4, event_kind = $5, account = $6, min_amount_rao = ${rao("$7")},
       condition = $8::jsonb, channel = $9, destination = $10, active = $11,
       updated_at = ${time("$12")}
     WHERE id = $1
     RETURNING ${TRIGGER}`,
    [
      id,
      v.name,
      v.tableFilter,
      v.netuid,
      v.eventKind,
      v.account,
      v.minAmountTao,
      conditionJson(v.condition),
      v.channel,
      v.destination,
      v.active,
      now,
    ],
  );
  return row;
}

/** Its delivery log goes with it (the foreign key cascades). */
export async function deleteAlertTrigger(sql: PgSql, id: string) {
  await sql.unsafe<never>("DELETE FROM app.alert_triggers WHERE id = $1", [id]);
}

export function activeAlertTriggers(sql: PgSql): Promise<AlertTriggerRow[]> {
  return sql.unsafe<AlertTriggerRow>(
    `SELECT ${TRIGGER} FROM app.alert_triggers WHERE active ORDER BY id`,
  );
}

/** The active triggers whose receiver gave no answer to the newest recorded
 * delivery it was sent, whichever trigger that was for. */
export async function unansweredAlertTriggers(
  sql: PgSql,
): Promise<Set<string>> {
  const rows = await sql.unsafe<{ id: Int8 }>(
    `WITH receivers AS (
       SELECT DISTINCT ON (t.channel, t.destination) t.channel, t.destination,
         NOT last.success AND last.status_code IS NULL AS silent
       FROM app.alert_triggers t CROSS JOIN LATERAL (
         SELECT d.id, d.delivered_at, d.success, d.status_code
         FROM app.alert_deliveries d WHERE d.trigger_id = t.id
         ORDER BY d.delivered_at DESC, d.id DESC LIMIT 1) last
       ORDER BY t.channel, t.destination, last.delivered_at DESC, last.id DESC)
     SELECT t.id FROM app.alert_triggers t
     JOIN receivers r USING (channel, destination)
     WHERE t.active AND r.silent`,
  );
  return new Set(rows.map(({ id }) => String(id)));
}

export function ownerAlertTriggers(
  sql: PgSql,
  ownerSs58: string,
): Promise<AlertTriggerRow[]> {
  return sql.unsafe<AlertTriggerRow>(
    `SELECT ${TRIGGER} FROM app.alert_triggers WHERE owner_ss58 = $1
     ORDER BY created_at DESC, id DESC`,
    [ownerSs58],
  );
}

/** Counts one match on each trigger named, however often it is named, and
 * answers how many triggers there were. */
export async function recordAlertTriggerMatches(
  sql: PgSql,
  ids: readonly string[],
  now: number,
): Promise<number> {
  const rows = await sql.unsafe<{ id: Int8 }>(
    `UPDATE app.alert_triggers
     SET match_count = match_count + 1, last_matched_at = ${time("$1")}
     WHERE id = ANY($2::bigint[])
     RETURNING id`,
    [now, ids],
  );
  return rows.length;
}

/** Appends one record per delivery attempt, in the order given, then prunes
 * each trigger named to its newest ALERT_DELIVERY_LOG_RETAIN, and answers how
 * many it appended. A record for a trigger deleted in the meantime is dropped
 * with it. */
export async function appendAlertDeliveries(
  sql: PgSql,
  records: readonly AlertDeliveryRecord[],
): Promise<number> {
  const appended = await sql.unsafe<{ id: Int8 }>(
    `INSERT INTO app.alert_deliveries
       (trigger_id, delivered_at, success, status_code, response_snippet)
     SELECT r.trigger_id, ${time("r.delivered_at")}, r.success, r.status_code,
       r.response_snippet
     FROM unnest($1::bigint[], $2::bigint[], $3::boolean[], $4::smallint[], $5::text[])
       WITH ORDINALITY AS r (trigger_id, delivered_at, success, status_code,
         response_snippet, position)
     WHERE EXISTS (SELECT FROM app.alert_triggers t WHERE t.id = r.trigger_id)
     ORDER BY r.position
     RETURNING id`,
    [
      records.map((r) => r.triggerId),
      records.map((r) => r.deliveredAt),
      records.map((r) => r.success),
      records.map((r) => r.statusCode),
      records.map((r) => r.responseSnippet),
    ],
  );
  await sql.unsafe<never>(
    `DELETE FROM app.alert_deliveries d USING (
       SELECT id, row_number() OVER (
         PARTITION BY trigger_id ORDER BY delivered_at DESC, id DESC) AS n
       FROM app.alert_deliveries WHERE trigger_id = ANY($1::bigint[])
     ) ranked
     WHERE d.id = ranked.id AND ranked.n > $2`,
    [[...new Set(records.map((r) => r.triggerId))], ALERT_DELIVERY_LOG_RETAIN],
  );
  return appended.length;
}

export function alertTriggerDeliveries(
  sql: PgSql,
  triggerId: string,
): Promise<AlertDeliveryRow[]> {
  return sql.unsafe<AlertDeliveryRow>(
    `SELECT id, ${ms("delivered_at")} AS delivered_at, success, status_code,
       response_snippet
     FROM app.alert_deliveries WHERE trigger_id = $1
     ORDER BY delivered_at DESC, id DESC LIMIT $2`,
    [triggerId, ALERT_DELIVERY_LOG_RETAIN],
  );
}

export function pushSubscriptionsOf(
  sql: PgSql,
  address: string,
): Promise<PushSubscriptionRow[]> {
  return sql.unsafe<PushSubscriptionRow>(
    `SELECT ${SUBSCRIPTION} FROM app.push_subscriptions WHERE address = $1
     ORDER BY created_at DESC, id DESC`,
    [address],
  );
}

/** The address an endpoint is registered to, if it is. */
export async function pushEndpointOwner(
  sql: PgSql,
  endpoint: string,
): Promise<string | undefined> {
  const [row] = await sql.unsafe<{ address: string }>(
    "SELECT address FROM app.push_subscriptions WHERE endpoint = $1",
    [endpoint],
  );
  return row?.address;
}

export async function countPushSubscriptions(
  sql: PgSql,
  address: string,
): Promise<number> {
  const [row] = await sql.unsafe<{ count: number }>(
    "SELECT count(*)::int AS count FROM app.push_subscriptions WHERE address = $1",
    [address],
  );
  return row?.count ?? 0;
}

/** Registers an endpoint to an address, or renews its keys when that address
 * already holds it. An endpoint held by another address is never reassigned:
 * nothing is written and no row is returned. */
export async function upsertPushSubscription(
  sql: PgSql,
  address: string,
  endpoint: string,
  p256dh: string,
  auth: string,
  userAgent: string | null,
  now: number,
): Promise<PushSubscriptionRow | undefined> {
  const [row] = await sql.unsafe<PushSubscriptionRow>(
    `INSERT INTO app.push_subscriptions
       (address, endpoint, p256dh, auth, user_agent, created_at)
     VALUES ($1, $2, ${fromBase64Url("$3")}, ${fromBase64Url("$4")}, $5, ${time("$6")})
     ON CONFLICT (endpoint) DO UPDATE SET
       p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, user_agent = EXCLUDED.user_agent
     WHERE push_subscriptions.address = EXCLUDED.address
     RETURNING ${SUBSCRIPTION}`,
    [address, endpoint, p256dh, auth, userAgent, now],
  );
  return row;
}

/** The deleted subscription's id, when the address held it. */
export async function deletePushSubscription(
  sql: PgSql,
  id: string,
  address: string,
): Promise<Int8 | undefined> {
  const [row] = await sql.unsafe<{ id: Int8 }>(
    "DELETE FROM app.push_subscriptions WHERE id = $1 AND address = $2 RETURNING id",
    [id, address],
  );
  return row?.id;
}

/** An endpoint's keys for a delivery, stamping its last use. */
export async function usePushSubscription(
  sql: PgSql,
  endpoint: string,
  now: number,
): Promise<PushSubscriptionKeys | undefined> {
  const [row] = await sql.unsafe<PushSubscriptionKeys>(
    `UPDATE app.push_subscriptions SET last_used_at = ${time("$2")}
     WHERE endpoint = $1
     RETURNING endpoint, ${toBase64Url("p256dh")} AS p256dh,
       ${toBase64Url("auth")} AS auth`,
    [endpoint, now],
  );
  return row;
}

export async function deletePushEndpoint(sql: PgSql, endpoint: string) {
  await sql.unsafe<never>(
    "DELETE FROM app.push_subscriptions WHERE endpoint = $1",
    [endpoint],
  );
}
