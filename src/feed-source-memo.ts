import { registerModuleStateReset } from "./module-state-registry.ts";

/** How long a composed source is reused. */
const FEED_SOURCE_TTL_MS = 60_000;
/** One entry a source, and one a subnet whose feed was read. */
const FEED_SOURCE_ENTRIES = 256;

interface Entry {
  expiresAt: number;
  items: Promise<unknown>;
}

let memo = new WeakMap<object, Map<string, Entry>>();
registerModuleStateReset("src/feed-source-memo.ts", () => {
  memo = new WeakMap();
});

/**
 * One load of a feed source at a time, reused for a minute.
 *
 * A source reads several PostgreSQL tables. The REST feeds sit behind the edge
 * cache, but a GraphQL document can select the feed ten times and an MCP batch
 * can call it ten times, so what they share is the composition itself. The
 * promise is what is kept: concurrent readers wait for one load, and a load
 * that fails is forgotten rather than reused.
 */
export function sharedFeedLoad<T>(
  env: object,
  key: string,
  load: () => Promise<T>,
  now: number = Date.now(),
): Promise<T> {
  const entries = memo.get(env) ?? new Map<string, Entry>();
  memo.set(env, entries);
  const held = entries.get(key);
  if (held && now < held.expiresAt) return held.items as Promise<T>;
  const items = load();
  const entry = { expiresAt: now + FEED_SOURCE_TTL_MS, items };
  // Re-inserted, so the first key is always the oldest load.
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > FEED_SOURCE_ENTRIES) {
    entries.delete(entries.keys().next().value!);
  }
  items.catch(() => {
    if (entries.get(key) === entry) entries.delete(key);
  });
  return items;
}
