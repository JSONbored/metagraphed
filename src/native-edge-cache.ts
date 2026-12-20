/**
 * A process-local stand-in for the Workers Cache API.
 *
 * Every cached read in this codebase reaches its store through
 * `caches.default` and treats an absent global as "this runtime has no
 * cache". That was written for the test suite. It is also exactly what a
 * Node process looks like, so once the API moved off the Workers runtime the
 * same guard turned every request into a rebuild: each response carried
 * `x-metagraph-cache: miss`, repeats included, and a read that aggregates
 * for seconds aggregated for seconds every time.
 *
 * This supplies the methods those call sites use, with the semantics they
 * were written against: an entry lives for the lifetime its own
 * `cache-control` states, a response that says it must not be stored is not
 * stored, and a response that names request headers in `Vary` is served back
 * only to a request carrying the same values for them -- compared, as the
 * Cache API compares them, against the request the entry was stored under.
 * There is no revalidation: every caller already builds a key that names the
 * contract version and the freshness stamp.
 *
 * Bounded by bytes, not by entry count: one catalog page is megabytes and
 * one block summary is hundreds of bytes, so a count says nothing about what
 * the process is holding. An entry is charged for its key and headers and a
 * fixed overhead as well as its body, because a route with tiny bodies and
 * unbounded keys would otherwise hold far more than the budget says.
 * Insertion order is recency (a `Map` iterates in it, and a hit is
 * re-inserted), so eviction is least-recently-used.
 */

import { BlockEventRevisions } from "./block-event-cache.ts";

export interface ProcessEdgeCacheOptions {
  /** Total bytes charged across all entries: bodies, keys, headers, overhead. */
  maxBytes?: number;
  /** Largest single body stored; a larger response is served uncached. */
  maxEntryBytes?: number;
  /** Clock, in milliseconds. Injected so expiry can be tested without waiting. */
  now?: () => number;
}

interface Entry {
  url: string;
  body: ArrayBuffer;
  status: number;
  statusText: string;
  headers: [string, string][];
  expiresAt: number;
  cost: number;
}

/**
 * Charged per entry on top of what can be measured: the entry object, its
 * Map slot and the array wrappers. A deliberate overestimate -- the budget is
 * a ceiling on what the process holds, so erring high is the safe direction.
 */
export const ENTRY_OVERHEAD_BYTES = 512;

export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

/**
 * Seconds a shared cache may keep a response, or 0 when it may not keep it.
 * `s-maxage` outranks `max-age`, as it does for any shared cache.
 */
export function sharedLifetimeSeconds(headers: Headers): number {
  if (headers.has("set-cookie")) return 0;
  if (varyNames(headers).includes("*")) return 0;
  const directives = new Map<string, string>();
  for (const part of (headers.get("cache-control") ?? "").split(",")) {
    const [name, value = ""] = part.trim().toLowerCase().split("=", 2);
    if (name) directives.set(name, value.trim());
  }
  if (
    directives.has("no-store") ||
    directives.has("no-cache") ||
    directives.has("private")
  )
    return 0;
  const stated = directives.get("s-maxage") ?? directives.get("max-age");
  if (stated === undefined || !/^\d+$/.test(stated)) return 0;
  return Number(stated);
}

/**
 * What one entry is charged against the budget. Strings count two bytes a
 * character, the width the engine may store them at.
 */
export function entryCostBytes(
  key: string,
  headers: readonly (readonly [string, string])[],
  bodyBytes: number,
): number {
  const characters = headers.reduce(
    (sum, [name, value]) => sum + name.length + value.length,
    key.length,
  );
  return bodyBytes + ENTRY_OVERHEAD_BYTES + 2 * characters;
}

/** The request header names a response varies on, lowercased. */
export function varyNames(headers: Headers): string[] {
  return (headers.get("vary") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

export function createProcessEdgeCache(
  options: ProcessEdgeCacheOptions = {},
): Pick<Cache, "match" | "put" | "delete"> & { readonly bytes: number } {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  // The header names the stored response for a URL varies on. Present only
  // while at least one of its variants is held, so it cannot outgrow them.
  const variants = new Map<string, { names: string[]; keys: Set<string> }>();
  let bytes = 0;

  const urlOf = (request: RequestInfo | URL): string =>
    typeof request === "string"
      ? request
      : request instanceof URL
        ? request.href
        : request.url;

  // A key naming the variant: the URL, then the request's value for each
  // header the stored response varies on. A bare string or URL carries no
  // headers, which is itself a value -- the absent one.
  const keyOf = (request: RequestInfo | URL, names: readonly string[]) => {
    const headers = request instanceof Request ? request.headers : null;
    return [
      urlOf(request),
      ...names.map((name) => `${name}=${headers?.get(name) ?? ""}`),
    ].join("\n");
  };

  const drop = (key: string): boolean => {
    const entry = entries.get(key);
    if (!entry) return false;
    entries.delete(key);
    const group = variants.get(entry.url)!;
    group.keys.delete(key);
    if (!group.keys.size) variants.delete(entry.url);
    bytes -= entry.cost;
    return true;
  };

  return {
    get bytes() {
      return bytes;
    },
    async match(request) {
      const group = variants.get(urlOf(request));
      const key = keyOf(request, group?.names ?? []);
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now()) {
        drop(key);
        return undefined;
      }
      // Re-insert so the Map's iteration order stays least-recently-used.
      entries.delete(key);
      entries.set(key, entry);
      // A copy per hit: a Response body is single-use, and two requests may
      // be reading the same entry at once.
      return new Response(entry.body.slice(0), {
        status: entry.status,
        statusText: entry.statusText,
        headers: entry.headers,
      });
    },
    async put(request, response) {
      const lifetime = sharedLifetimeSeconds(response.headers);
      if (response.status !== 200 || lifetime === 0) {
        await response.body?.cancel();
        return;
      }
      const url = urlOf(request);
      const names = varyNames(response.headers).sort();
      const key = keyOf(request, names);
      const headers = [...response.headers];
      const body = await response.arrayBuffer();
      if (body.byteLength > maxEntryBytes) return;
      // When the representation policy changes, remove every obsolete
      // key. An older response must never reappear after a later eviction.
      const current = variants.get(url);
      if (current && current.names.join(",") !== names.join(",")) {
        for (const oldKey of current.keys) drop(oldKey);
      }
      drop(key);
      const cost = entryCostBytes(key, headers, body.byteLength);
      entries.set(key, {
        url,
        body,
        status: response.status,
        statusText: response.statusText,
        headers,
        expiresAt: now() + lifetime * 1000,
        cost,
      });
      const group = variants.get(url) ?? { names, keys: new Set<string>() };
      group.keys.add(key);
      variants.set(url, group);
      bytes += cost;
      for (const oldest of entries.keys()) {
        if (bytes <= maxBytes) break;
        drop(oldest);
      }
    },
    async delete(request) {
      const group = variants.get(urlOf(request));
      return drop(keyOf(request, group?.names ?? []));
    },
  };
}

/**
 * Give this process a `caches.default` if the runtime has none, and return
 * the release that takes it away again. A runtime that already provides the
 * Cache API keeps its own, and the release then does nothing.
 */
export function installProcessEdgeCache(
  options?: ProcessEdgeCacheOptions,
): () => void {
  const target = globalThis as { caches?: unknown };
  if (target.caches !== undefined) return () => {};
  const installed = {
    default: Object.assign(createProcessEdgeCache(options), {
      blockEvents: new BlockEventRevisions(),
    }),
  };
  target.caches = installed;
  return () => {
    if (target.caches === installed) delete target.caches;
  };
}
