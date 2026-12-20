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
 * This supplies the two methods those call sites use, with the semantics
 * they were written against: an entry lives for the lifetime its own
 * `cache-control` states, and a response that says it must not be stored is
 * not stored. It is deliberately NOT a general HTTP cache -- no `Vary`
 * negotiation, no revalidation -- because every caller already builds a key
 * that names the variant, the contract version and the freshness stamp.
 *
 * Bounded by bytes, not by entry count: one catalog page is megabytes and
 * one block summary is hundreds of bytes, so a count says nothing about what
 * the process is holding. Insertion order is recency (a `Map` iterates in
 * it, and a hit is re-inserted), so eviction is least-recently-used.
 */

export interface ProcessEdgeCacheOptions {
  /** Total body bytes held across all entries. */
  maxBytes?: number;
  /** Largest single body stored; a larger response is served uncached. */
  maxEntryBytes?: number;
  /** Clock, in milliseconds. Injected so expiry can be tested without waiting. */
  now?: () => number;
}

interface Entry {
  body: ArrayBuffer;
  status: number;
  statusText: string;
  headers: [string, string][];
  expiresAt: number;
}

export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

/**
 * Seconds a shared cache may keep a response, or 0 when it may not keep it.
 * `s-maxage` outranks `max-age`, as it does for any shared cache.
 */
export function sharedLifetimeSeconds(headers: Headers): number {
  if (headers.has("set-cookie")) return 0;
  if ((headers.get("vary") ?? "").trim() === "*") return 0;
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

export function createProcessEdgeCache(
  options: ProcessEdgeCacheOptions = {},
): Pick<Cache, "match" | "put" | "delete"> & { readonly bytes: number } {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  let bytes = 0;

  const keyOf = (request: RequestInfo | URL): string =>
    typeof request === "string"
      ? request
      : request instanceof URL
        ? request.href
        : request.url;

  const drop = (key: string): boolean => {
    const entry = entries.get(key);
    if (!entry) return false;
    entries.delete(key);
    bytes -= entry.body.byteLength;
    return true;
  };

  return {
    get bytes() {
      return bytes;
    },
    async match(request) {
      const key = keyOf(request);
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
      const key = keyOf(request);
      const lifetime = sharedLifetimeSeconds(response.headers);
      if (response.status !== 200 || lifetime === 0) {
        await response.body?.cancel();
        return;
      }
      const body = await response.arrayBuffer();
      if (body.byteLength > maxEntryBytes) return;
      drop(key);
      entries.set(key, {
        body,
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers],
        expiresAt: now() + lifetime * 1000,
      });
      bytes += body.byteLength;
      for (const oldest of entries.keys()) {
        if (bytes <= maxBytes) break;
        drop(oldest);
      }
    },
    async delete(request) {
      return drop(keyOf(request));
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
  const installed = { default: createProcessEdgeCache(options) };
  target.caches = installed;
  return () => {
    if (target.caches === installed) delete target.caches;
  };
}
