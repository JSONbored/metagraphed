// History posts on the state-sync route: what marks one, the rate limit it
// spends, and the database size past which it is refused.
//
// The producer's live lanes and a walk of old blocks share one route and one
// token. A walk is hundreds of thousands of posts, so it must never take what
// the live lanes need:
//
//   - it spends a bucket of its own (STATE_HISTORY_RATE_LIMITER), never the
//     300 a minute the live lanes share;
//   - a process runs only a few of its writes at once, so the rest of the
//     pool stays free, and src/db/state-sync.ts refuses one rather than queue
//     it behind a live pass's lock;
//   - it is refused once the database passes a configured size. A live pass
//     never is.
//
// The mark is in the body, which is read only after the token matched: an
// unverified post always spends the live bucket. Every request spends one
// per-client total before that (STATE_SYNC_RATE_LIMITER), so naming both kinds
// adds nothing past it. Each bound is a setting of
// the data role, with the default beside it here.

import { registerModuleStateReset } from "./module-state-registry.ts";
import type { StateSyncStore } from "./state-sync-store.ts";

/** The per-client bucket the live lanes spend, shared with every other
 * internal sync route (workers/api.ts internalSyncRateLimited). */
export const STATE_SYNC_BUCKET = "internal-sync";
/** INTERNAL_SYNC_RATE_LIMITER's native policy. */
export const STATE_SYNC_RATE_LIMIT = { limit: 300, windowSeconds: 60 };
export const STATE_HISTORY_BUCKET = "state-history";
/** STATE_HISTORY_RATE_LIMITER's native policy, in units. A stored policy never
 * changes, so the setting decides how many units each post costs. */
export const STATE_HISTORY_RATE_CEILING = { limit: 6000, windowSeconds: 60 };
/** The most history posts a minute a deployment may set. */
export const STATE_HISTORY_MAX_POSTS_PER_MINUTE = 600;
export const STATE_SYNC_TOTAL_BUCKET = "state-sync-total";
/** STATE_SYNC_RATE_LIMITER's native policy: every request one client makes to
 * the route, whatever it says it is, taken by the api before the body is
 * read. The live bucket and the most history may be set to both fit in it, so
 * neither can use up the other's share. */
export const STATE_SYNC_TOTAL_RATE_LIMIT = {
  limit: STATE_SYNC_RATE_LIMIT.limit + STATE_HISTORY_MAX_POSTS_PER_MINUTE,
  windowSeconds: 60,
};
/** The seconds a history post over that rate waits before it is resent: the
 * window rolls by the second, so room returns well before it has passed. */
export const STATE_HISTORY_RATE_RETRY_SECONDS = 5;
/** The seconds a history post refused as busy waits before it is resent. */
export const STATE_HISTORY_BUSY_RETRY_SECONDS = 2;

/** The families that are walks of old blocks by definition. */
const WALKS: ReadonlySet<unknown> = new Set([
  "subnet-history",
  "gamma-network-history",
]);

/** Whether a parsed body is a history post: one marked `historical`, or a
 * walk family's. */
export function isStateHistory(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const { family, historical } = body as Record<string, unknown>;
  return historical === true || WALKS.has(family);
}

export interface StateHistoryEnv {
  STATE_HISTORY_MAX_DATABASE_BYTES?: string;
  STATE_HISTORY_MAX_WRITERS?: string;
  STATE_HISTORY_POSTS_PER_MINUTE?: string;
}
export interface StateHistoryLimits {
  /** The database size past which history is refused. */
  maxBytes: number;
  /** The history writes one process runs at once. */
  maxWriters: number;
  /** What each post spends of STATE_HISTORY_RATE_CEILING. */
  postCost: number;
  /** The posts a minute that cost admits: the setting, or just under it where
   * the ceiling is no multiple of it. */
  postsPerMinute: number;
}

function wholeNumber(
  env: StateHistoryEnv,
  name: keyof StateHistoryEnv,
  unset: number,
  max: number,
): number {
  const text = env[name] ?? String(unset);
  const value = /^[1-9][0-9]{0,14}$/.test(text) ? Number(text) : Infinity;
  if (value > max) throw new TypeError(`Invalid setting: ${name}`);
  return value;
}

export function stateHistoryLimits(env: StateHistoryEnv): StateHistoryLimits {
  const posts = wholeNumber(
    env,
    "STATE_HISTORY_POSTS_PER_MINUTE",
    300,
    STATE_HISTORY_MAX_POSTS_PER_MINUTE,
  );
  const postCost = Math.ceil(STATE_HISTORY_RATE_CEILING.limit / posts);
  return {
    maxBytes: wholeNumber(
      env,
      "STATE_HISTORY_MAX_DATABASE_BYTES",
      800_000_000_000,
      Number.MAX_SAFE_INTEGER,
    ),
    maxWriters: wholeNumber(env, "STATE_HISTORY_MAX_WRITERS", 2, 32),
    postCost,
    postsPerMinute: Math.floor(STATE_HISTORY_RATE_CEILING.limit / postCost),
  };
}

// The history writes each store is running, and its last measured size.
let writing = new WeakMap<StateSyncStore, number>();
let measured = new WeakMap<
  StateSyncStore,
  { at: number; bytes: Promise<number> }
>();
registerModuleStateReset("src/state-history.ts", () => {
  writing = new WeakMap();
  measured = new WeakMap();
});

/** Run one history write, or answer null where `max` are already running. */
export async function asHistoryWriter<T>(
  store: StateSyncStore,
  max: number,
  run: () => Promise<T>,
): Promise<T | null> {
  const running = writing.get(store) ?? 0;
  if (running >= max) return null;
  writing.set(store, running + 1);
  try {
    return await run();
  } finally {
    writing.set(store, writing.get(store)! - 1);
  }
}

/** How long one measurement answers for. Measuring reads the size of every
 * file the database has, and at the history limit it grows a few GB at most
 * in this time. */
export const STATE_HISTORY_MEASURE_MS = 300_000;

/** The database's size, measured at most once in STATE_HISTORY_MEASURE_MS
 * however many posts ask at once. A failed measurement is not kept. */
export function stateHistoryDatabaseBytes(
  store: StateSyncStore,
  now: number,
): Promise<number> {
  const held = measured.get(store);
  if (held && now - held.at < STATE_HISTORY_MEASURE_MS) return held.bytes;
  if (!store.databaseBytes)
    return Promise.reject(new TypeError("The store cannot be measured"));
  const bytes = store.databaseBytes();
  measured.set(store, { at: now, bytes });
  bytes.catch(() => measured.delete(store));
  return bytes;
}
