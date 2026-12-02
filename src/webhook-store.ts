// Where change-feed webhook subscriptions and their delivery outcomes live.
//
// The native application binds WEBHOOK_STORE: typed PostgreSQL tables
// (src/webhook-store-pg.ts, migration 0083), and it reads and writes nothing
// else for them. A Worker deployment without that binding keeps them in its
// control KV namespace, under `webhooks:sub:<id>` and
// `webhooks:delivery:<subscription id>:<event id>`, through the adapter below.
//
// Both stores hold the same records in the same shapes: a subscription as
// `{id, url, filters, secret, created_at, active}` and a delivery outcome as
// `deliveryRecordFor` (src/webhooks.ts) builds it, so the routes, the MCP tool
// and the consumer read one vocabulary whichever store answers.
import type { AppKv } from "./app-kv-types.ts";
import {
  WEBHOOK_KV_PREFIX,
  deliveryStorageKey,
  deliveryStoragePrefix,
  subscriptionStorageKey,
} from "./webhooks.ts";

type Row = Record<string, unknown>;

/** The most live subscriptions a store holds, and so the most one publish
 * fans out to: the one page of keys a KV list returned, which was the bound
 * before the table. A create past it is refused rather than left unlisted. */
export const WEBHOOK_MAX_LIVE_SUBSCRIPTIONS = 1000;

/** A create refused because the store already holds the most live
 * subscriptions it may. */
export class WebhookCapacityError extends Error {
  constructor() {
    super("Webhook subscriptions are at capacity");
    this.name = "WebhookCapacityError";
  }
}

export interface WebhookStore {
  /** A live subscription by its id, or null. */
  get(id: string): Promise<Row | null>;
  /** Persist a new subscription, lapsing `ttlSeconds` from now. Absent where
   * the store cannot write. */
  create?(subscription: Row, ttlSeconds: number): Promise<void>;
  /** Remove a subscription. Absent where the store cannot delete. */
  delete?(id: string): Promise<void>;
  /** Every live subscription. Absent where the store cannot enumerate. */
  list?(): Promise<Row[]>;
  /** Write one delivery outcome (`deliveryRecordFor`'s shape), lapsing
   * `ttlSeconds` from now. Absent where the store cannot write. */
  recordDelivery?(record: Row, ttlSeconds: number): Promise<void>;
  /** A subscription's delivery outcomes, at most `limit`. */
  deliveries(id: string, limit: number): Promise<Row[]>;
  /** Delete lapsed subscriptions and outcomes, at most `limit` of each. KV
   * expires its own entries, so only a table store has this. */
  purgeExpired?(
    limit: number,
  ): Promise<{ subscriptions: number; deliveries: number }>;
}

const isRow = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The KV forms, over a Worker's control namespace. A method the namespace
 * does not have is a method the store does not have. */
export function kvWebhookStore(
  kv: Partial<AppKv> & Pick<AppKv, "get">,
): WebhookStore {
  const { put, list, delete: remove } = kv;
  return {
    async get(id) {
      return (await kv.get(subscriptionStorageKey(id), {
        type: "json",
      })) as Row | null;
    },
    ...(put
      ? {
          async create(subscription, ttlSeconds) {
            await put.call(
              kv,
              subscriptionStorageKey(subscription.id),
              JSON.stringify(subscription),
              { expirationTtl: ttlSeconds },
            );
          },
          async recordDelivery(record, ttlSeconds) {
            await put.call(
              kv,
              deliveryStorageKey(record.subscription_id, record.event_id),
              JSON.stringify(record),
              { expirationTtl: ttlSeconds },
            );
          },
        }
      : {}),
    ...(remove
      ? {
          async delete(id) {
            await remove.call(kv, subscriptionStorageKey(id));
          },
        }
      : {}),
    ...(list
      ? {
          async list() {
            const { keys } = await list.call(kv, { prefix: WEBHOOK_KV_PREFIX });
            const records = await Promise.all(
              keys.map((entry) => kv.get(entry.name, { type: "json" })),
            );
            // Every stored value; the fan-out skips one that names no
            // subscription and counts it.
            return records.filter(Boolean) as Row[];
          },
        }
      : {}),
    async deliveries(id, limit) {
      // A namespace that cannot list has no outcomes to report.
      if (!list) return [];
      const { keys } = await list.call(kv, {
        prefix: deliveryStoragePrefix(id),
        limit,
      });
      const records = await Promise.all(
        keys
          .slice(0, limit)
          .map((entry) => kv.get(entry.name, { type: "json" })),
      );
      return records.filter(isRow);
    },
  };
}

const NATIVE_METHODS = [
  "get",
  "create",
  "delete",
  "list",
  "recordDelivery",
  "deliveries",
  "purgeExpired",
] as const;

/** Every method the native store has, each a function. */
function isNativeWebhookStore(value: unknown): value is WebhookStore {
  return (
    isRow(value) &&
    NATIVE_METHODS.every((method) => typeof value[method] === "function")
  );
}

/**
 * The webhook store this environment holds: the native binding where it is
 * bound, else the control KV namespace, else none.
 *
 * A bound store missing a method is refused rather than half-used: the native
 * store has every method, so a gap is a composition error, not a deployment
 * that cannot write.
 */
export function selectedWebhookStore(
  env:
    | { WEBHOOK_STORE?: unknown; METAGRAPH_CONTROL?: Partial<AppKv> }
    | null
    | undefined,
): WebhookStore | null {
  const bound = env?.WEBHOOK_STORE;
  if (bound !== undefined) {
    if (!isNativeWebhookStore(bound))
      throw new TypeError("Native webhook store capability is incomplete");
    return bound;
  }
  const kv = env?.METAGRAPH_CONTROL;
  return typeof kv?.get === "function"
    ? kvWebhookStore(kv as Partial<AppKv> & Pick<AppKv, "get">)
    : null;
}
