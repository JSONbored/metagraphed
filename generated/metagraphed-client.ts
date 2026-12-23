/**
 * This file was auto-generated from public/metagraph/openapi.json.
 * Do not make direct changes to the file.
 */

import type { components, paths } from "metagraphed-contract";

export type ApiPaths = paths;
export type ApiComponents = components;
export type ApiSchema<Name extends keyof components["schemas"]> =
  components["schemas"][Name];

export type SuccessEnvelope<Data = unknown> = Omit<
  components["schemas"]["SuccessEnvelope"],
  "data"
> & {
  data: Data;
};

export type ErrorEnvelope = components["schemas"]["ErrorEnvelope"];
export type ApiEnvelope<Data = unknown> = SuccessEnvelope<Data> | ErrorEnvelope;

export type SubnetIndexEntry = components["schemas"]["SubnetIndexEntry"];
export type SubnetDetail = components["schemas"]["SubnetDetail"];
export type Surface = components["schemas"]["Surface"];
export type CandidateSurface = components["schemas"]["CandidateSurface"];
export type EndpointResource = components["schemas"]["EndpointResource"];
export type EndpointPool = components["schemas"]["RpcPool"];
export type Provider = components["schemas"]["Provider"];
export type HealthSurface = components["schemas"]["HealthSurface"];
export type HealthSummary = components["schemas"]["HealthSummaryArtifact"];
export type EvidenceClaim = components["schemas"]["EvidenceClaim"];
export type AdapterSnapshot = components["schemas"]["AdapterArtifact"];

export type ApiPath = keyof paths;
export type GetOperation<Path extends ApiPath> =
  paths[Path] extends { get: infer Operation } ? Operation : never;
export type QueryParams<Path extends ApiPath> =
  GetOperation<Path> extends { parameters: { query?: infer Query } }
    ? Query
    : never;
export type PathParams<Path extends ApiPath> =
  GetOperation<Path> extends { parameters: { path?: infer Params } }
    ? Params
    : never;
export type JsonResponse<Path extends ApiPath> =
  GetOperation<Path> extends {
    responses: {
      200: {
        content: {
          "application/json": infer Body;
        };
      };
    };
  }
    ? Body
    : never;

export interface MetagraphedFetchOptions<Path extends ApiPath>
  extends Omit<RequestInit, "method" | "body"> {
  baseUrl?: string;
  pathParams?: PathParams<Path>;
  query?: QueryParams<Path>;
  /** Abort the request after this many ms (default 30000). Pass 0 to disable. An explicit `signal` takes precedence. */
  timeoutMs?: number;
}

/** Thrown on a non-2xx response (or a JSON-RPC error). Carries the HTTP status, the API error code, and the parsed error envelope. Mirrors the Python client's MetagraphedError. */
export class MetagraphedError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly envelope: ErrorEnvelope | undefined;
  constructor(
    message: string,
    status: number,
    code?: string,
    envelope?: ErrorEnvelope,
  ) {
    super(message);
    this.name = "MetagraphedError";
    this.status = status;
    this.code = code;
    this.envelope = envelope;
  }
}

function isErrorEnvelope(body: unknown): body is ErrorEnvelope {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { ok?: unknown }).ok === false
  );
}

/** Keep checked paging errors consistent across REST, MCP and SDK consumers. */
function responseErrorCode(envelope: ErrorEnvelope | undefined): string | undefined {
  switch (envelope?.meta?.catalog_paging?.reason) {
    case "catalog_changed": return "catalog_restart_required";
    case "catalog_budget_exceeded": return "catalog_budget_exceeded";
    case "catalog_unavailable": return "artifact_unavailable";
    default: return envelope?.error?.code;
  }
}

/** Validate before yielding; update only the iterator's private query copy. */
function nextPageCursor(
  page: unknown,
  query: Record<string, unknown>,
  state: { total?: number; collection?: string },
): unknown {
  const body = page as { data?: Record<string, unknown>; meta?: { pagination?: {
    snapshot?: unknown; cursor?: unknown; total?: unknown; returned?: unknown;
    collection?: unknown; next_cursor?: unknown;
  } } } | null;
  const p = body?.meta?.pagination;
  if (query.page_snapshot === undefined) return p?.next_cursor;
  const fail = () => { throw new MetagraphedError(
    "Catalog page could not be verified. Restart results from the first page.",
    409, "catalog_restart_required",
  ); };
  const rows = typeof p?.collection === "string" ? body?.data?.[p.collection] : undefined;
  const cursor = query.cursor === undefined ? 0 : Number(query.cursor);
  if (!p || !Array.isArray(rows) || typeof p.snapshot !== "string" ||
    !/^v1[.][0-9a-f]{64}$/.test(p.snapshot) ||
    (query.page_snapshot !== "start" && p.snapshot !== query.page_snapshot) ||
    !Number.isSafeInteger(cursor) || cursor < 0 ||
    (query.page_snapshot === "start" && cursor !== 0) || p.cursor !== cursor ||
    p.returned !== rows.length || !Number.isSafeInteger(p.total) ||
    (state.total !== undefined && p.total !== state.total) ||
    (state.collection !== undefined && p.collection !== state.collection)) return fail();
  const total = p.total as number;
  const end = cursor + rows.length;
  if (total < end || (p.next_cursor === null ? end !== total :
    rows.length === 0 || p.next_cursor !== end || end >= total)) return fail();
  query.page_snapshot = p.snapshot;
  state.total = total;
  state.collection = p.collection as string;
  return p.next_cursor;
}

async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new MetagraphedError(
      `Response body was not valid JSON (status ${response.status})`,
      response.status,
    );
  }
}

function resolveSignal(
  signal: AbortSignal | null | undefined,
  timeoutMs: number,
): AbortSignal | undefined {
  if (signal) {
    return signal;
  }
  return timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
}

/**
 * Fetch a typed GET endpoint. Resolves to the success envelope on 2xx and
 * THROWS a MetagraphedError (carrying status + error code + envelope) on any
 * non-2xx, so a resolved value is always a success.
 */
export async function metagraphedFetch<Path extends ApiPath>(
  path: Path,
  options: MetagraphedFetchOptions<Path> = {},
): Promise<JsonResponse<Path>> {
  const {
    baseUrl = "https://api.metagraph.sh",
    pathParams,
    query,
    timeoutMs = 30000,
    signal,
    ...init
  } = options;
  const resolvedPath = interpolatePath(
    String(path),
    pathParams as Record<string, string | number> | undefined,
  );
  const url = new URL(resolvedPath, baseUrl);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }
  const response = await fetch(url, {
    ...init,
    ...(url.searchParams.has("page_snapshot") ? { cache: "no-store" as const } : {}),
    method: "GET",
    headers: {
      accept: "application/json",
      ...(init.headers || {}),
    },
    signal: resolveSignal(signal, timeoutMs),
  });
  if (url.searchParams.has("page_snapshot") && response.status === 304)
    throw new MetagraphedError("Checked catalog requires a current response body. Restart results.", 304, "catalog_restart_required");
  const body = await readJsonBody(response);
  if (!response.ok) {
    const envelope = isErrorEnvelope(body) ? body : undefined;
    throw new MetagraphedError(
      envelope?.error?.message ??
        `GET ${url.pathname} failed with status ${response.status}`,
      response.status,
      responseErrorCode(envelope),
      envelope,
    );
  }
  return body as JsonResponse<Path>;
}

/**
 * Follow cursor pagination for a list endpoint, yielding each page's success
 * envelope until meta.pagination.next_cursor is exhausted.
 */
export async function* metagraphedPaginate<Path extends ApiPath>(
  path: Path,
  options: MetagraphedFetchOptions<Path> = {},
): AsyncGenerator<JsonResponse<Path>, void, unknown> {
  const baseQuery: Record<string, unknown> = {
    ...(options.query as Record<string, unknown> | undefined),
  };
  const state: { total?: number; collection?: string } = {};
  let cursor: unknown = baseQuery.cursor;
  for (;;) {
    if (cursor !== undefined && cursor !== null) {
      baseQuery.cursor = cursor;
    }
    const page = await metagraphedFetch(path, {
      ...options,
      query: baseQuery as unknown as QueryParams<Path>,
    });
    const next = nextPageCursor(page, baseQuery, state);
    yield page;
    if (next === undefined || next === null) {
      return;
    }
    cursor = next;
  }
}

export interface JsonRpcRequest {
  method: string;
  params?: unknown[];
}

export interface MetagraphedRpcOptions {
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal | null;
  id?: number | string;
}

/**
 * Call the read-only Subtensor RPC proxy (POST /rpc/v1/<network>) and return the
 * JSON-RPC result. Throws MetagraphedError on an HTTP or JSON-RPC-level error.
 */
export async function metagraphedRpc<Result = unknown>(
  network: string,
  request: JsonRpcRequest,
  options: MetagraphedRpcOptions = {},
): Promise<Result> {
  const {
    baseUrl = "https://api.metagraph.sh",
    timeoutMs = 30000,
    signal,
    id = 1,
  } = options;
  const url = new URL(`/rpc/v1/${encodeURIComponent(network)}`, baseUrl);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: request.method,
      params: request.params ?? [],
    }),
    signal: resolveSignal(signal, timeoutMs),
  });
  const body = await readJsonBody(response);
  if (!response.ok) {
    const envelope = isErrorEnvelope(body) ? body : undefined;
    throw new MetagraphedError(
      envelope?.error?.message ??
        `RPC ${request.method} failed with status ${response.status}`,
      response.status,
      responseErrorCode(envelope),
      envelope,
    );
  }
  const rpcError = (
    body as { error?: { code?: unknown; message?: unknown } }
  )?.error;
  if (rpcError) {
    throw new MetagraphedError(
      typeof rpcError.message === "string" ? rpcError.message : "JSON-RPC error",
      response.status,
      rpcError.code === undefined || rpcError.code === null
        ? undefined
        : String(rpcError.code),
    );
  }
  return (body as { result?: Result })?.result as Result;
}

// Manual linear-time scan rather than a regex: a regex equivalent to this
// (matching /\{([^}]+)\}/g against a path built from arbitrary segments)
// was flagged by CodeQL as ReDoS-prone (quadratic backtracking on inputs with
// many unmatched "{"). This has the same semantics -- an unmatched or empty
// "{}" is left as literal text, matching the regex's [^}]+ (one-or-more)
// requirement -- with guaranteed O(n) time.
function interpolatePath(
  path: string,
  params: Record<string, string | number> | undefined,
) {
  if (!params) {
    return path;
  }
  let result = "";
  let i = 0;
  while (i < path.length) {
    const open = path.indexOf("{", i);
    if (open === -1) {
      result += path.slice(i);
      break;
    }
    const close = path.indexOf("}", open + 1);
    if (close === -1 || close === open + 1) {
      result += path.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    result += path.slice(i, open);
    const key = path.slice(open + 1, close);
    const value = params[key];
    if (value === undefined || value === null) {
      throw new Error(`Missing path parameter: ${key}`);
    }
    result += encodeURIComponent(String(value));
    i = close + 1;
  }
  return result;
}

// ---------------------------------------------------------------------------
// DX layer (issue #750): an opt-in client wrapper over the typed surface above
// adding retries/backoff, ETag conditional caching, convenience methods, and a
// fetchAll auto-pagination helper. The typed core (metagraphedFetch etc.) is
// unchanged and stays the zero-config entrypoint. Everything here is additive
// and tree-shakeable: import createMetagraphedClient only if you want it.
// ---------------------------------------------------------------------------

/** Opt-in retry/backoff configuration. Retries are OFF unless enabled. */
export interface RetryOptions {
  /** Max retry attempts after the first try (default 2). 0 disables retries. */
  retries?: number;
  /** Base backoff in ms before exponential growth + jitter (default 200). */
  minDelayMs?: number;
  /** Backoff ceiling in ms (default 10000). */
  maxDelayMs?: number;
  /** Retryable HTTP statuses (default 429, 500, 502, 503, 504). */
  statuses?: number[];
}

/** Pluggable ETag store. Defaults to a bounded in-memory LRU when caching is on. */
export interface EtagCache {
  get(key: string): { etag: string; body: unknown } | undefined;
  set(key: string, entry: { etag: string; body: unknown }): void;
}

const DEFAULT_CACHE_MAX_ENTRIES = 256;

/**
 * A bounded in-memory LRU ETag store — the default when caching is enabled. Evicts
 * the least-recently-used entry once it exceeds maxEntries, so a long-lived client
 * over high-cardinality URLs (per-subnet detail, paginated cursor pages) can't grow
 * the cache without bound. Pass a custom { get, set } store for different eviction
 * or persistence, or call createLruEtagCache(n) directly to size it.
 */
export function createLruEtagCache(
  maxEntries: number = DEFAULT_CACHE_MAX_ENTRIES,
): EtagCache {
  const entries = new Map<string, { etag: string; body: unknown }>();
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry !== undefined) {
        entries.delete(key);
        entries.set(key, entry);
      }
      return entry;
    },
    set(key, entry) {
      entries.delete(key);
      entries.set(key, entry);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        entries.delete(oldest);
      }
    },
  };
}

export interface MetagraphedClientOptions {
  /** API origin (default https://api.metagraph.sh). */
  baseUrl?: string;
  /** Per-request timeout in ms (default 30000; 0 disables). */
  timeoutMs?: number;
  /** Extra headers merged into every request. */
  headers?: Record<string, string>;
  /** Fetch implementation (default globalThis.fetch); useful for tests. */
  fetch?: typeof fetch;
  /** Opt-in retries: true (defaults), a retry count, or full RetryOptions. */
  retry?: RetryOptions | number | boolean;
  /** Opt-in ETag conditional caching: true (a bounded in-memory LRU) or a custom { get, set } store. */
  cache?: boolean | EtagCache;
}

const RETRYABLE_STATUSES = [429, 500, 502, 503, 504];

function resolveRetry(
  retry: RetryOptions | number | boolean | undefined,
): Required<RetryOptions> | null {
  if (!retry) {
    return null;
  }
  const opts: RetryOptions =
    typeof retry === "number"
      ? { retries: retry }
      : retry === true
        ? {}
        : retry;
  const retries = opts.retries ?? 2;
  if (retries <= 0) {
    return null;
  }
  return {
    retries,
    minDelayMs: opts.minDelayMs ?? 200,
    maxDelayMs: opts.maxDelayMs ?? 10000,
    statuses: opts.statuses ?? RETRYABLE_STATUSES,
  };
}

/**
 * Backoff before the next attempt: honor a Retry-After header (delta-seconds or
 * an HTTP date) when present, otherwise exponential backoff with equal jitter
 * (50-100% of the computed backoff), both capped at maxDelayMs.
 */
function retryDelayMs(
  response: Response | undefined,
  attempt: number,
  retry: Required<RetryOptions>,
): number {
  const header = response ? response.headers.get("retry-after") : null;
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) {
      return Math.min(Math.max(0, seconds) * 1000, retry.maxDelayMs);
    }
    const dateMs = Date.parse(header);
    if (Number.isFinite(dateMs)) {
      return Math.min(Math.max(0, dateMs - Date.now()), retry.maxDelayMs);
    }
  }
  const expo = Math.min(retry.minDelayMs * 2 ** attempt, retry.maxDelayMs);
  return Math.round(expo * (0.5 + Math.random() / 2));
}

function sleep(
  ms: number,
  signal: AbortSignal | null | undefined,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new MetagraphedError("Request aborted during retry backoff", 0));
    };
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, ms);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new MetagraphedError("Request aborted during retry backoff", 0));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function buildRequestUrl(
  path: string,
  baseUrl: string,
  pathParams: Record<string, string | number> | undefined,
  query: Record<string, unknown> | undefined,
): URL {
  const url = new URL(interpolatePath(path, pathParams), baseUrl);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

function mergeRequestHeaders(
  clientHeaders: Record<string, string> | undefined,
  requestHeaders: HeadersInit | undefined,
): Record<string, string> {
  const merged: Record<string, string> = { accept: "application/json" };
  for (const [key, value] of Object.entries(clientHeaders || {})) {
    merged[key.toLowerCase()] = value;
  }
  if (requestHeaders) {
    new Headers(requestHeaders).forEach((value, key) => {
      merged[key.toLowerCase()] = value;
    });
  }
  return merged;
}

function hashCacheKeyPart(value: string): string {
  let high = 0xdeadbeef;
  let low = 0x41c6ce57;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high =
    Math.imul(high ^ (high >>> 16), 2246822507) ^
    Math.imul(low ^ (low >>> 13), 3266489909);
  low =
    Math.imul(low ^ (low >>> 16), 2246822507) ^
    Math.imul(high ^ (high >>> 13), 3266489909);
  return (
    (low >>> 0).toString(16).padStart(8, "0") +
    (high >>> 0).toString(16).padStart(8, "0")
  );
}

function buildEtagCacheKey(
  url: URL,
  requestHeaders: Record<string, string>,
): string {
  const headerKey = hashCacheKeyPart(
    Object.entries(requestHeaders)
      .filter(([key]) => key !== "if-none-match")
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => key + ":" + value)
      .join("\n"),
  );
  return url.toString() + "\n" + headerKey;
}

/**
 * A typed client with opt-in retries + ETag caching, ergonomic convenience
 * methods for the v1 collections, and fetchAll auto-pagination. Build one with
 * createMetagraphedClient.
 */
export interface MetagraphedClient {
  request<Path extends ApiPath>(
    path: Path,
    options?: MetagraphedFetchOptions<Path>,
  ): Promise<JsonResponse<Path>>;
  paginate<Path extends ApiPath>(
    path: Path,
    options?: MetagraphedFetchOptions<Path>,
  ): AsyncGenerator<JsonResponse<Path>, void, unknown>;
  fetchAll<Item = unknown, Path extends ApiPath = ApiPath>(
    path: Path,
    options?: MetagraphedFetchOptions<Path>,
  ): Promise<Item[]>;
  rpc<Result = unknown>(
    network: string,
    request: JsonRpcRequest,
    options?: MetagraphedRpcOptions,
  ): Promise<Result>;
  subnets(
    query?: QueryParams<"/api/v1/subnets">,
    options?: MetagraphedFetchOptions<"/api/v1/subnets">,
  ): Promise<JsonResponse<"/api/v1/subnets">>;
  getSubnet(
    netuid: number,
    options?: MetagraphedFetchOptions<"/api/v1/subnets/{netuid}">,
  ): Promise<JsonResponse<"/api/v1/subnets/{netuid}">>;
  providers(
    query?: QueryParams<"/api/v1/providers">,
    options?: MetagraphedFetchOptions<"/api/v1/providers">,
  ): Promise<JsonResponse<"/api/v1/providers">>;
  getProvider(
    slug: string,
    options?: MetagraphedFetchOptions<"/api/v1/providers/{slug}">,
  ): Promise<JsonResponse<"/api/v1/providers/{slug}">>;
  surfaces(
    query?: QueryParams<"/api/v1/surfaces">,
    options?: MetagraphedFetchOptions<"/api/v1/surfaces">,
  ): Promise<JsonResponse<"/api/v1/surfaces">>;
  endpoints(
    query?: QueryParams<"/api/v1/endpoints">,
    options?: MetagraphedFetchOptions<"/api/v1/endpoints">,
  ): Promise<JsonResponse<"/api/v1/endpoints">>;
  candidates(
    query?: QueryParams<"/api/v1/candidates">,
    options?: MetagraphedFetchOptions<"/api/v1/candidates">,
  ): Promise<JsonResponse<"/api/v1/candidates">>;
  profiles(
    query?: QueryParams<"/api/v1/profiles">,
    options?: MetagraphedFetchOptions<"/api/v1/profiles">,
  ): Promise<JsonResponse<"/api/v1/profiles">>;
  health(
    options?: MetagraphedFetchOptions<"/api/v1/health">,
  ): Promise<JsonResponse<"/api/v1/health">>;
}

/**
 * Build a configured client. All enhancements are opt-in: with no options it
 * behaves like metagraphedFetch (no retries, no caching). Enable retries with
 * { retry: true } and ETag caching with { cache: true }.
 */
export function createMetagraphedClient(
  clientOptions: MetagraphedClientOptions = {},
): MetagraphedClient {
  const baseUrl = clientOptions.baseUrl ?? "https://api.metagraph.sh";
  const fetchImpl = clientOptions.fetch ?? globalThis.fetch;
  const retry = resolveRetry(clientOptions.retry);
  const store: EtagCache | null = clientOptions.cache
    ? clientOptions.cache === true
      ? createLruEtagCache()
      : clientOptions.cache
    : null;

  async function request<Path extends ApiPath>(
    path: Path,
    options: MetagraphedFetchOptions<Path> = {},
  ): Promise<JsonResponse<Path>> {
    const {
      baseUrl: requestBaseUrl,
      pathParams,
      query,
      timeoutMs = clientOptions.timeoutMs ?? 30000,
      signal,
      headers,
      ...init
    } = options;
    const url = buildRequestUrl(
      String(path),
      requestBaseUrl ?? baseUrl,
      pathParams as Record<string, string | number> | undefined,
      query as Record<string, unknown> | undefined,
    );
    const checked = url.searchParams.has("page_snapshot");
    let attempt = 0;
    let retriedUncachedNotModified = false;
    for (;;) {
      const requestHeaders = mergeRequestHeaders(clientOptions.headers, headers);
      const key = buildEtagCacheKey(url, requestHeaders);
      const cached = !checked && !retriedUncachedNotModified && store ? store.get(key) : undefined;
      if (cached) {
        requestHeaders["if-none-match"] = cached.etag;
      } else if (checked || retriedUncachedNotModified) {
        delete requestHeaders["if-none-match"];
        delete requestHeaders["if-modified-since"];
      }
      let response: Response;
      try {
        response = await fetchImpl(url, {
          ...init,
          ...(checked ? { cache: "no-store" as const } : {}),
          method: "GET",
          headers: requestHeaders,
          signal: resolveSignal(signal, timeoutMs),
        });
      } catch (error) {
        // A caller-initiated abort is intentional — never retry it. Transient
        // transport failures (DNS, connection reset, or the per-attempt timeout
        // firing) are retried within the retry budget, then rethrown.
        if (signal && signal.aborted) {
          throw error;
        }
        if (!checked && retry && attempt < retry.retries) {
          await sleep(retryDelayMs(undefined, attempt, retry), signal);
          attempt += 1;
          continue;
        }
        throw error;
      }
      if (response.status === 304) {
        if (checked) throw new MetagraphedError(
          "Checked catalog requires a current response body. Restart results.",
          304, "catalog_restart_required",
        );
        if (cached) {
          return cached.body as JsonResponse<Path>;
        }
        // Not Modified, but the store no longer has the entry (a shared/evicting
        // store can drop it between send and receipt). Re-issue once without
        // conditional headers to get a full body, but never loop on repeated 304s.
        if (retriedUncachedNotModified) {
          throw new MetagraphedError(
            "GET " + url.pathname + " returned 304 without a cached response",
            response.status,
          );
        }
        retriedUncachedNotModified = true;
        continue;
      }
      if (
        !checked && retry &&
        retry.statuses.includes(response.status) &&
        attempt < retry.retries
      ) {
        await sleep(retryDelayMs(response, attempt, retry), signal);
        attempt += 1;
        continue;
      }
      const body = await readJsonBody(response);
      if (!response.ok) {
        const envelope = isErrorEnvelope(body) ? body : undefined;
        throw new MetagraphedError(
          envelope?.error?.message ??
            "GET " + url.pathname + " failed with status " + response.status,
          response.status,
          responseErrorCode(envelope),
          envelope,
        );
      }
      if (!checked && store) {
        const etag = response.headers.get("etag");
        if (etag) {
          store.set(key, { etag, body });
        }
      }
      return body as JsonResponse<Path>;
    }
  }

  async function* paginate<Path extends ApiPath>(
    path: Path,
    options: MetagraphedFetchOptions<Path> = {},
  ): AsyncGenerator<JsonResponse<Path>, void, unknown> {
    const baseQuery: Record<string, unknown> = {
      ...(options.query as Record<string, unknown> | undefined),
    };
    const state: { total?: number; collection?: string } = {};
    let cursor: unknown = baseQuery.cursor;
    for (;;) {
      if (cursor !== undefined && cursor !== null) {
        baseQuery.cursor = cursor;
      }
      const page = await request(path, {
        ...options,
        query: baseQuery as unknown as QueryParams<Path>,
      });
      const next = nextPageCursor(page, baseQuery, state);
      yield page;
      if (next === undefined || next === null) {
        return;
      }
      cursor = next;
    }
  }

  async function fetchAll<Item = unknown, Path extends ApiPath = ApiPath>(
    path: Path,
    options: MetagraphedFetchOptions<Path> = {},
  ): Promise<Item[]> {
    const items: Item[] = [];
    for await (const page of paginate(path, options)) {
      // List endpoints nest their rows under data[meta.pagination.collection]
      // (e.g. data.subnets), not as a bare array. Resolve the collection key,
      // falling back to a flat data array or the single array-valued field.
      const data = (page as { data?: unknown }).data;
      if (Array.isArray(data)) {
        items.push(...(data as Item[]));
        continue;
      }
      if (typeof data !== "object" || data === null) {
        continue;
      }
      const record = data as Record<string, unknown>;
      const collection = (
        page as { meta?: { pagination?: { collection?: unknown } } }
      ).meta?.pagination?.collection;
      if (typeof collection === "string" && Array.isArray(record[collection])) {
        items.push(...(record[collection] as Item[]));
        continue;
      }
      const arrays = Object.values(record).filter((value) =>
        Array.isArray(value),
      );
      if (arrays.length === 1) {
        items.push(...(arrays[0] as Item[]));
      }
    }
    return items;
  }

  function rpc<Result = unknown>(
    network: string,
    rpcRequest: JsonRpcRequest,
    options: MetagraphedRpcOptions = {},
  ): Promise<Result> {
    return metagraphedRpc<Result>(network, rpcRequest, { baseUrl, ...options });
  }

  return {
    request,
    paginate,
    fetchAll,
    rpc,
    subnets: (query, options) =>
      request("/api/v1/subnets", { ...options, query }),
    getSubnet: (netuid, options) =>
      request("/api/v1/subnets/{netuid}", {
        ...options,
        pathParams: { netuid } as PathParams<"/api/v1/subnets/{netuid}">,
      }),
    providers: (query, options) =>
      request("/api/v1/providers", { ...options, query }),
    getProvider: (slug, options) =>
      request("/api/v1/providers/{slug}", {
        ...options,
        pathParams: { slug } as PathParams<"/api/v1/providers/{slug}">,
      }),
    surfaces: (query, options) =>
      request("/api/v1/surfaces", { ...options, query }),
    endpoints: (query, options) =>
      request("/api/v1/endpoints", { ...options, query }),
    candidates: (query, options) =>
      request("/api/v1/candidates", { ...options, query }),
    profiles: (query, options) =>
      request("/api/v1/profiles", { ...options, query }),
    health: (options) => request("/api/v1/health", { ...options }),
  };
}

/**
 * Every string-enum query parameter the published contract declares, keyed by
 * route path then parameter name. "as const", so a consumer derives literal
 * unions instead of restating them (#10994).
 */
/** /api/v1/accounts `format`. */
export const QUERY_ENUM_ACCOUNTS__FORMAT = ["json","csv"] as const;
/** /api/v1/accounts `sort`. */
export const QUERY_ENUM_ACCOUNTS__SORT = ["total_stake","total_emission","subnet_count","uid_count","validator_count","stake_dominance","last_active"] as const;
/** /api/v1/accounts/top-holders `format`. */
export const QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__FORMAT = ["json","csv"] as const;
/** /api/v1/accounts/top-holders `sort`. */
export const QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__SORT = ["total_tao","free_tao","delegated_tao","net_flow_7d","net_flow_30d","net_flow_90d"] as const;
/** /api/v1/accounts/{ss58}/axon-removals `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_AXON_REMOVALS__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/accounts/{ss58}/balance/history `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_BALANCE_HISTORY__WINDOW = ["30d","90d","180d","365d"] as const;
/** /api/v1/accounts/{ss58}/counterparties `format`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_COUNTERPARTIES__FORMAT = ["json","csv"] as const;
/** /api/v1/accounts/{ss58}/deregistrations `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_DEREGISTRATIONS__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/accounts/{ss58}/events `format`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_EVENTS__FORMAT = ["json","csv"] as const;
/** /api/v1/accounts/{ss58}/extrinsics `format`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_EXTRINSICS__FORMAT = ["json","csv"] as const;
/** /api/v1/accounts/{ss58}/history `format`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_HISTORY__FORMAT = ["json","csv"] as const;
/** /api/v1/accounts/{ss58}/identity-history `format`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_IDENTITY_HISTORY__FORMAT = ["json","csv"] as const;
/** /api/v1/accounts/{ss58}/performance `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_PERFORMANCE__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/accounts/{ss58}/prometheus `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_PROMETHEUS__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/accounts/{ss58}/registrations `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_REGISTRATIONS__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/accounts/{ss58}/relations `family`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_RELATIONS__FAMILY = ["identity","proxy","multisig","key_swap","evm","liquidity","limit_order","lease","crowdloan","gamma","hashed_account","safe_mode","contract","stake"] as const;
/** /api/v1/accounts/{ss58}/serving `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_SERVING__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/accounts/{ss58}/stake-flow `direction`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__DIRECTION = ["all","in","out"] as const;
/** /api/v1/accounts/{ss58}/stake-flow `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/accounts/{ss58}/stake-moves `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_MOVES__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/accounts/{ss58}/subnets/{netuid}/history `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_SUBNETS_BY_NETUID_HISTORY__WINDOW = ["7d","30d","90d","1y","all"] as const;
/** /api/v1/accounts/{ss58}/transfers `direction`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__DIRECTION = ["all","sent","received"] as const;
/** /api/v1/accounts/{ss58}/transfers `format`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__FORMAT = ["json","csv"] as const;
/** /api/v1/accounts/{ss58}/weight-setters `window`. */
export const QUERY_ENUM_ACCOUNTS_BY_SS58_WEIGHT_SETTERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/agent-catalog `order`. */
export const QUERY_ENUM_AGENT_CATALOG__ORDER = ["asc","desc"] as const;
/** /api/v1/agent-catalog `sort`. */
export const QUERY_ENUM_AGENT_CATALOG__SORT = ["netuid","callable_count","completeness_score","example_count"] as const;
/** /api/v1/blocks `format`. */
export const QUERY_ENUM_BLOCKS__FORMAT = ["json","csv"] as const;
/** /api/v1/blocks/{ref}/events `format`. */
export const QUERY_ENUM_BLOCKS_BY_REF_EVENTS__FORMAT = ["json","csv"] as const;
/** /api/v1/blocks/{ref}/extrinsics `format`. */
export const QUERY_ENUM_BLOCKS_BY_REF_EXTRINSICS__FORMAT = ["json","csv"] as const;
/** /api/v1/candidates `confidence`. */
export const QUERY_ENUM_CANDIDATES__CONFIDENCE = ["low","medium","high"] as const;
/** /api/v1/candidates `format`. */
export const QUERY_ENUM_CANDIDATES__FORMAT = ["json","csv"] as const;
/** /api/v1/candidates `kind`. */
export const QUERY_ENUM_CANDIDATES__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/candidates `order`. */
export const QUERY_ENUM_CANDIDATES__ORDER = ["asc","desc"] as const;
/** /api/v1/candidates `sort`. */
export const QUERY_ENUM_CANDIDATES__SORT = ["confidence","id","kind","name","netuid","provider","state"] as const;
/** /api/v1/candidates `state`. */
export const QUERY_ENUM_CANDIDATES__STATE = ["schema-invalid","schema-valid","maintainer-review","verified","stale","rejected"] as const;
/** /api/v1/chain-events `format`. */
export const QUERY_ENUM_CHAIN_EVENTS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/activity `format`. */
export const QUERY_ENUM_CHAIN_ACTIVITY__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/activity `window`. */
export const QUERY_ENUM_CHAIN_ACTIVITY__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/alpha-volume `format`. */
export const QUERY_ENUM_CHAIN_ALPHA_VOLUME__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/axon-removals `format`. */
export const QUERY_ENUM_CHAIN_AXON_REMOVALS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/axon-removals `window`. */
export const QUERY_ENUM_CHAIN_AXON_REMOVALS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/baskets/returns `rank_by`. */
export const QUERY_ENUM_CHAIN_BASKETS_RETURNS__RANK_BY = ["root_staker_return","staker_return","display_price_return"] as const;
/** /api/v1/chain/baskets/returns `window`. */
export const QUERY_ENUM_CHAIN_BASKETS_RETURNS__WINDOW = ["1d","7d","30d"] as const;
/** /api/v1/chain/calls `format`. */
export const QUERY_ENUM_CHAIN_CALLS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/calls `group_by`. */
export const QUERY_ENUM_CHAIN_CALLS__GROUP_BY = ["module","module_function"] as const;
/** /api/v1/chain/calls `window`. */
export const QUERY_ENUM_CHAIN_CALLS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/concentration/history `window`. */
export const QUERY_ENUM_CHAIN_CONCENTRATION_HISTORY__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/chain/concentration/subnets `lens`. */
export const QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__LENS = ["emission","stake","entity_emission","entity_stake","validator_stake"] as const;
/** /api/v1/chain/concentration/subnets `order`. */
export const QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__ORDER = ["asc","desc"] as const;
/** /api/v1/chain/concentration/subnets `sort`. */
export const QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__SORT = ["nakamoto_coefficient","gini","holders","top_1pct_share","total","netuid"] as const;
/** /api/v1/chain/delegation-returns `window`. */
export const QUERY_ENUM_CHAIN_DELEGATION_RETURNS__WINDOW = ["1d","7d","30d","90d"] as const;
/** /api/v1/chain/deregistrations `format`. */
export const QUERY_ENUM_CHAIN_DEREGISTRATIONS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/deregistrations `window`. */
export const QUERY_ENUM_CHAIN_DEREGISTRATIONS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/economics `window`. */
export const QUERY_ENUM_CHAIN_ECONOMICS__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/chain/emission-pipeline `order`. */
export const QUERY_ENUM_CHAIN_EMISSION_PIPELINE__ORDER = ["asc","desc"] as const;
/** /api/v1/chain/emission-pipeline `sort`. */
export const QUERY_ENUM_CHAIN_EMISSION_PIPELINE__SORT = ["final_share","emission_share","weighted_share","gated_share","gate_delta","distance_to_bar","tao_in_emission","excess_tao","tao_total","liquidity_fraction","miner_burned","netuid"] as const;
/** /api/v1/chain/fees `format`. */
export const QUERY_ENUM_CHAIN_FEES__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/fees `window`. */
export const QUERY_ENUM_CHAIN_FEES__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/governance/emission-changes `kind`. */
export const QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__KIND = ["param","subnet","flow"] as const;
/** /api/v1/chain/governance/emission-changes `param`. */
export const QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__PARAM = ["emission_gate_bar","emission_bar_quantile","emission_gate_exponent","emission_bar_rank","price_gate_enabled","flow_gate_enabled","flow_price_maturity_lambda","block_emission_halvings"] as const;
/** /api/v1/chain/holders `sort`. */
export const QUERY_ENUM_CHAIN_HOLDERS__SORT = ["top1_share","top5_share","top10_share","top20_share","holder_count","total_alpha"] as const;
/** /api/v1/chain/prometheus `format`. */
export const QUERY_ENUM_CHAIN_PROMETHEUS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/prometheus `window`. */
export const QUERY_ENUM_CHAIN_PROMETHEUS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/registrations `format`. */
export const QUERY_ENUM_CHAIN_REGISTRATIONS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/registrations `window`. */
export const QUERY_ENUM_CHAIN_REGISTRATIONS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/revenue-coverage `window`. */
export const QUERY_ENUM_CHAIN_REVENUE_COVERAGE__WINDOW = ["1d","7d","30d"] as const;
/** /api/v1/chain/serving `format`. */
export const QUERY_ENUM_CHAIN_SERVING__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/serving `window`. */
export const QUERY_ENUM_CHAIN_SERVING__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/signers `format`. */
export const QUERY_ENUM_CHAIN_SIGNERS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/signers `sort`. */
export const QUERY_ENUM_CHAIN_SIGNERS__SORT = ["tx_count","total_fee_tao"] as const;
/** /api/v1/chain/signers `window`. */
export const QUERY_ENUM_CHAIN_SIGNERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/stake-flow `format`. */
export const QUERY_ENUM_CHAIN_STAKE_FLOW__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/stake-flow `window`. */
export const QUERY_ENUM_CHAIN_STAKE_FLOW__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/stake-moves `format`. */
export const QUERY_ENUM_CHAIN_STAKE_MOVES__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/stake-moves `window`. */
export const QUERY_ENUM_CHAIN_STAKE_MOVES__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/stake-transfers `format`. */
export const QUERY_ENUM_CHAIN_STAKE_TRANSFERS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/stake-transfers `window`. */
export const QUERY_ENUM_CHAIN_STAKE_TRANSFERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/stream `topics`. */
export const QUERY_ENUM_CHAIN_STREAM__TOPICS = ["blocks","extrinsics","chain_events","account_events"] as const;
/** /api/v1/chain/subnet-changes `kind`. */
export const QUERY_ENUM_CHAIN_SUBNET_CHANGES__KIND = ["registered","deregistered","owner_changed","token_changed","identity_changed"] as const;
/** /api/v1/chain/subnet-lifecycle `format`. */
export const QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/subnet-lifecycle `window`. */
export const QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__WINDOW = ["7d","30d","90d","1y","all"] as const;
/** /api/v1/chain/subnet-screener `format`. */
export const QUERY_ENUM_CHAIN_SUBNET_SCREENER__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/subnet-screener `order`. */
export const QUERY_ENUM_CHAIN_SUBNET_SCREENER__ORDER = ["asc","desc"] as const;
/** /api/v1/chain/subnet-screener `sort`. */
export const QUERY_ENUM_CHAIN_SUBNET_SCREENER__SORT = ["netuid","alpha_price_tao","price_return_tao","price_return_usd","max_drawdown","volatility","downside_deviation","delegation_alpha_return","delegation_tao_return","delegation_usd_return","delegation_coverage","net_flow_tao","flow_acceleration_tao","volume_tao","turnover","pool_tao","exit_price_impact","exit_cost","tao_emission_share","tao_emission_per_day","alpha_supply_growth","alpha_burned","alpha_recycled","miner_burned_fraction","owner_cut_alpha","owner_emission_share","validators","validator_hhi","validator_hhi_change","top_validator_share","registration_age_days","owner_changes","deregistration_rank","immunity_days_left","days_since_push","commits_13w","endpoints_probed","endpoints_ok_share"] as const;
/** /api/v1/chain/subnet-screener `window`. */
export const QUERY_ENUM_CHAIN_SUBNET_SCREENER__WINDOW = ["1d","7d","30d","90d"] as const;
/** /api/v1/chain/transfer-pairs `format`. */
export const QUERY_ENUM_CHAIN_TRANSFER_PAIRS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/transfer-pairs `sort`. */
export const QUERY_ENUM_CHAIN_TRANSFER_PAIRS__SORT = ["volume","count"] as const;
/** /api/v1/chain/transfer-pairs `window`. */
export const QUERY_ENUM_CHAIN_TRANSFER_PAIRS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/transfers `format`. */
export const QUERY_ENUM_CHAIN_TRANSFERS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/transfers `window`. */
export const QUERY_ENUM_CHAIN_TRANSFERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/turnover `format`. */
export const QUERY_ENUM_CHAIN_TURNOVER__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/turnover `window`. */
export const QUERY_ENUM_CHAIN_TURNOVER__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/chain/weights `format`. */
export const QUERY_ENUM_CHAIN_WEIGHTS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/weights `window`. */
export const QUERY_ENUM_CHAIN_WEIGHTS__WINDOW = ["7d","30d"] as const;
/** /api/v1/chain/weights/setters `format`. */
export const QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__FORMAT = ["json","csv"] as const;
/** /api/v1/chain/weights/setters `window`. */
export const QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/contracts `order`. */
export const QUERY_ENUM_CONTRACTS__ORDER = ["asc","desc"] as const;
/** /api/v1/contracts `sort`. */
export const QUERY_ENUM_CONTRACTS__SORT = ["id","path","contract_version"] as const;
/** /api/v1/coverage-depth `agent_status`. */
export const QUERY_ENUM_COVERAGE_DEPTH__AGENT_STATUS = ["callable","base-layer","candidate","needs-evidence","blocked"] as const;
/** /api/v1/coverage-depth `blocker_level`. */
export const QUERY_ENUM_COVERAGE_DEPTH__BLOCKER_LEVEL = ["none","hard-blocked","needs-review","missing-data"] as const;
/** /api/v1/coverage-depth `format`. */
export const QUERY_ENUM_COVERAGE_DEPTH__FORMAT = ["json","csv"] as const;
/** /api/v1/coverage-depth `order`. */
export const QUERY_ENUM_COVERAGE_DEPTH__ORDER = ["asc","desc"] as const;
/** /api/v1/coverage-depth `sort`. */
export const QUERY_ENUM_COVERAGE_DEPTH__SORT = ["agent_status","blocker_level","name","netuid","priority_score","score","tier"] as const;
/** /api/v1/coverage-depth `tier`. */
export const QUERY_ENUM_COVERAGE_DEPTH__TIER = ["agent-ready","machine-usable","candidate-review","needs-evidence","hard-blocked","missing-interface"] as const;
/** /api/v1/curation `coverage_level`. */
export const QUERY_ENUM_CURATION__COVERAGE_LEVEL = ["native-only","manifested","probed"] as const;
/** /api/v1/curation `curation_level`. */
export const QUERY_ENUM_CURATION__CURATION_LEVEL = ["native","candidate-discovered","community-seeded","machine-verified","maintainer-reviewed","adapter-backed"] as const;
/** /api/v1/curation `order`. */
export const QUERY_ENUM_CURATION__ORDER = ["asc","desc"] as const;
/** /api/v1/curation `sort`. */
export const QUERY_ENUM_CURATION__SORT = ["coverage_level","curation_level","name","netuid"] as const;
/** /api/v1/domains/{tag}/summary `tag`. */
export const QUERY_ENUM_DOMAINS_BY_TAG_SUMMARY__TAG = ["agents","compute","data","finance","inference","media","prediction","privacy","robotics","science","search","security","storage","training"] as const;
/** /api/v1/economics `format`. */
export const QUERY_ENUM_ECONOMICS__FORMAT = ["json","csv"] as const;
/** /api/v1/economics `order`. */
export const QUERY_ENUM_ECONOMICS__ORDER = ["asc","desc"] as const;
/** /api/v1/economics `registration_allowed`. */
export const QUERY_ENUM_ECONOMICS__REGISTRATION_ALLOWED = ["true","false"] as const;
/** /api/v1/economics `sort`. */
export const QUERY_ENUM_ECONOMICS__SORT = ["alpha_fdv_tao","alpha_market_cap_tao","alpha_price_change_1d","alpha_price_change_1h","alpha_price_change_1m","alpha_price_change_7d","alpha_price_tao","block","emission_share","max_stake_alpha","max_uids","max_validators","miner_count","miner_readiness","name","netuid","open_slots","registration_cost_tao","subnet_volume_tao","total_stake_alpha","validator_count"] as const;
/** /api/v1/economics/trends `format`. */
export const QUERY_ENUM_ECONOMICS_TRENDS__FORMAT = ["json","csv"] as const;
/** /api/v1/economics/trends `window`. */
export const QUERY_ENUM_ECONOMICS_TRENDS__WINDOW = ["7d","30d","90d","1y","all"] as const;
/** /api/v1/endpoint-incidents `kind`. */
export const QUERY_ENUM_ENDPOINT_INCIDENTS__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/endpoint-incidents `order`. */
export const QUERY_ENUM_ENDPOINT_INCIDENTS__ORDER = ["asc","desc"] as const;
/** /api/v1/endpoint-incidents `severity`. */
export const QUERY_ENUM_ENDPOINT_INCIDENTS__SEVERITY = ["critical","warning","info"] as const;
/** /api/v1/endpoint-incidents `sort`. */
export const QUERY_ENUM_ENDPOINT_INCIDENTS__SORT = ["detected_at","endpoint_id","kind","last_checked","netuid","provider","severity","state","status"] as const;
/** /api/v1/endpoint-incidents `state`. */
export const QUERY_ENUM_ENDPOINT_INCIDENTS__STATE = ["active","resolved"] as const;
/** /api/v1/endpoint-incidents `status`. */
export const QUERY_ENUM_ENDPOINT_INCIDENTS__STATUS = ["ok","degraded","failed","unknown"] as const;
/** /api/v1/endpoint-pools `kind`. */
export const QUERY_ENUM_ENDPOINT_POOLS__KIND = ["subtensor-rpc","subtensor-wss","archive"] as const;
/** /api/v1/endpoint-pools `order`. */
export const QUERY_ENUM_ENDPOINT_POOLS__ORDER = ["asc","desc"] as const;
/** /api/v1/endpoint-pools `sort`. */
export const QUERY_ENUM_ENDPOINT_POOLS__SORT = ["eligible_count","endpoint_count","id","kind"] as const;
/** /api/v1/endpoints `format`. */
export const QUERY_ENUM_ENDPOINTS__FORMAT = ["json","csv"] as const;
/** /api/v1/endpoints `kind`. */
export const QUERY_ENUM_ENDPOINTS__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/endpoints `known_status`. */
export const QUERY_ENUM_ENDPOINTS__KNOWN_STATUS = ["true","false"] as const;
/** /api/v1/endpoints `layer`. */
export const QUERY_ENUM_ENDPOINTS__LAYER = ["bittensor-base","data-provider","docs-provider","subnet-app"] as const;
/** /api/v1/endpoints `order`. */
export const QUERY_ENUM_ENDPOINTS__ORDER = ["asc","desc"] as const;
/** /api/v1/endpoints `pool_eligible`. */
export const QUERY_ENUM_ENDPOINTS__POOL_ELIGIBLE = ["true","false"] as const;
/** /api/v1/endpoints `publication_state`. */
export const QUERY_ENUM_ENDPOINTS__PUBLICATION_STATE = ["candidate","verified","monitored","pool-eligible","disabled","rejected"] as const;
/** /api/v1/endpoints `sort`. */
export const QUERY_ENUM_ENDPOINTS__SORT = ["kind","last_checked","latency_ms","layer","netuid","pool_eligible","provider","publication_state","score","status"] as const;
/** /api/v1/endpoints `status`. */
export const QUERY_ENUM_ENDPOINTS__STATUS = ["ok","degraded","failed","unknown"] as const;
/** /api/v1/evidence `order`. */
export const QUERY_ENUM_EVIDENCE__ORDER = ["asc","desc"] as const;
/** /api/v1/evidence `sort`. */
export const QUERY_ENUM_EVIDENCE__SORT = ["claim","source_url","subject","verified_at"] as const;
/** /api/v1/extrinsics `format`. */
export const QUERY_ENUM_EXTRINSICS__FORMAT = ["json","csv"] as const;
/** /api/v1/extrinsics `success`. */
export const QUERY_ENUM_EXTRINSICS__SUCCESS = ["true","false"] as const;
/** /api/v1/fixtures `order`. */
export const QUERY_ENUM_FIXTURES__ORDER = ["asc","desc"] as const;
/** /api/v1/fixtures `sort`. */
export const QUERY_ENUM_FIXTURES__SORT = ["captured_at","netuid","surface_id"] as const;
/** /api/v1/gaps `coverage_level`. */
export const QUERY_ENUM_GAPS__COVERAGE_LEVEL = ["native-only","manifested","probed"] as const;
/** /api/v1/gaps `curation_level`. */
export const QUERY_ENUM_GAPS__CURATION_LEVEL = ["native","candidate-discovered","community-seeded","machine-verified","maintainer-reviewed","adapter-backed"] as const;
/** /api/v1/gaps `order`. */
export const QUERY_ENUM_GAPS__ORDER = ["asc","desc"] as const;
/** /api/v1/gaps `sort`. */
export const QUERY_ENUM_GAPS__SORT = ["coverage_level","curation_level","gap_count","name","netuid"] as const;
/** /api/v1/governance/config-changes `format`. */
export const QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__FORMAT = ["json","csv"] as const;
/** /api/v1/governance/config-changes `success`. */
export const QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__SUCCESS = ["true","false"] as const;
/** /api/v1/health `order`. */
export const QUERY_ENUM_HEALTH__ORDER = ["asc","desc"] as const;
/** /api/v1/health `sort`. */
export const QUERY_ENUM_HEALTH__SORT = ["avg_latency_ms","degraded_count","failed_count","last_checked","last_ok","name","netuid","ok_count","status","surface_count","unknown_count"] as const;
/** /api/v1/health `status`. */
export const QUERY_ENUM_HEALTH__STATUS = ["ok","degraded","failed","unknown"] as const;
/** /api/v1/health/failure-reasons `window`. */
export const QUERY_ENUM_HEALTH_FAILURE_REASONS__WINDOW = ["7d","30d","90d","180d"] as const;
/** /api/v1/health/history/{date} `classification`. */
export const QUERY_ENUM_HEALTH_HISTORY_BY_DATE__CLASSIFICATION = ["auth-required","content-mismatch","dead","live","rate-limited","redirected","timeout","transient","unsupported","unsafe","wrong-chain"] as const;
/** /api/v1/health/history/{date} `kind`. */
export const QUERY_ENUM_HEALTH_HISTORY_BY_DATE__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/health/history/{date} `order`. */
export const QUERY_ENUM_HEALTH_HISTORY_BY_DATE__ORDER = ["asc","desc"] as const;
/** /api/v1/health/history/{date} `sort`. */
export const QUERY_ENUM_HEALTH_HISTORY_BY_DATE__SORT = ["classification","kind","last_checked","last_ok","latency_ms","netuid","provider","status","status_code","surface_id","verified_at"] as const;
/** /api/v1/health/history/{date} `status`. */
export const QUERY_ENUM_HEALTH_HISTORY_BY_DATE__STATUS = ["ok","degraded","failed","unknown"] as const;
/** /api/v1/health/trends `window`. */
export const QUERY_ENUM_HEALTH_TRENDS__WINDOW = ["7d","30d"] as const;
/** /api/v1/incidents `order`. */
export const QUERY_ENUM_INCIDENTS__ORDER = ["asc","desc"] as const;
/** /api/v1/incidents `sort`. */
export const QUERY_ENUM_INCIDENTS__SORT = ["downtime_ms","incident_count","netuid","surface_id"] as const;
/** /api/v1/incidents `window`. */
export const QUERY_ENUM_INCIDENTS__WINDOW = ["7d","30d"] as const;
/** /api/v1/network/tao-usd `window`. */
export const QUERY_ENUM_NETWORK_TAO_USD__WINDOW = ["1h","24h","7d","30d"] as const;
/** /api/v1/profiles `confidence`. */
export const QUERY_ENUM_PROFILES__CONFIDENCE = ["low","medium","high"] as const;
/** /api/v1/profiles `curation_level`. */
export const QUERY_ENUM_PROFILES__CURATION_LEVEL = ["native","candidate-discovered","community-seeded","machine-verified","maintainer-reviewed","adapter-backed"] as const;
/** /api/v1/profiles `format`. */
export const QUERY_ENUM_PROFILES__FORMAT = ["json","csv"] as const;
/** /api/v1/profiles `order`. */
export const QUERY_ENUM_PROFILES__ORDER = ["asc","desc"] as const;
/** /api/v1/profiles `profile_level`. */
export const QUERY_ENUM_PROFILES__PROFILE_LEVEL = ["directory-only","identity-partial","identity-complete","operational","adapter-backed"] as const;
/** /api/v1/profiles `sort`. */
export const QUERY_ENUM_PROFILES__SORT = ["candidate_count","completeness_score","curation_level","interface_count","missing_critical_count","name","netuid","operational_interface_count","profile_level","review_state"] as const;
/** /api/v1/profiles `subnet_type`. */
export const QUERY_ENUM_PROFILES__SUBNET_TYPE = ["root","application"] as const;
/** /api/v1/providers `authority`. */
export const QUERY_ENUM_PROVIDERS__AUTHORITY = ["community","official","provider-claimed","registry-observed"] as const;
/** /api/v1/providers `format`. */
export const QUERY_ENUM_PROVIDERS__FORMAT = ["json","csv"] as const;
/** /api/v1/providers `kind`. */
export const QUERY_ENUM_PROVIDERS__KIND = ["data-provider","docs-provider","infrastructure-provider","registry","subnet-team"] as const;
/** /api/v1/providers `order`. */
export const QUERY_ENUM_PROVIDERS__ORDER = ["asc","desc"] as const;
/** /api/v1/providers `sort`. */
export const QUERY_ENUM_PROVIDERS__SORT = ["authority","id","kind","name"] as const;
/** /api/v1/providers/{slug}/endpoints `format`. */
export const QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__FORMAT = ["json","csv"] as const;
/** /api/v1/providers/{slug}/endpoints `kind`. */
export const QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/providers/{slug}/endpoints `known_status`. */
export const QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KNOWN_STATUS = ["true","false"] as const;
/** /api/v1/providers/{slug}/endpoints `layer`. */
export const QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__LAYER = ["bittensor-base","data-provider","docs-provider","subnet-app"] as const;
/** /api/v1/providers/{slug}/endpoints `order`. */
export const QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__ORDER = ["asc","desc"] as const;
/** /api/v1/providers/{slug}/endpoints `pool_eligible`. */
export const QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__POOL_ELIGIBLE = ["true","false"] as const;
/** /api/v1/providers/{slug}/endpoints `publication_state`. */
export const QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__PUBLICATION_STATE = ["candidate","verified","monitored","pool-eligible","disabled","rejected"] as const;
/** /api/v1/providers/{slug}/endpoints `sort`. */
export const QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__SORT = ["kind","last_checked","latency_ms","layer","netuid","pool_eligible","provider","publication_state","score","status"] as const;
/** /api/v1/providers/{slug}/endpoints `status`. */
export const QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__STATUS = ["ok","degraded","failed","unknown"] as const;
/** /api/v1/registry/leaderboards `board`. */
export const QUERY_ENUM_REGISTRY_LEADERBOARDS__BOARD = ["healthiest","fastest-rpc","most-complete","most-enriched","fastest-growing","most-reliable","open-slots","cheapest-registration","highest-emission","validator-headroom","biggest-alpha-gain-1d","biggest-alpha-gain-7d"] as const;
/** /api/v1/review/adapter-candidates `candidate_api_kinds`. */
export const QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CANDIDATE_API_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/adapter-candidates `curation_level`. */
export const QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CURATION_LEVEL = ["native","candidate-discovered","community-seeded","machine-verified","maintainer-reviewed","adapter-backed"] as const;
/** /api/v1/review/adapter-candidates `format`. */
export const QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__FORMAT = ["json","csv"] as const;
/** /api/v1/review/adapter-candidates `operational_kinds`. */
export const QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__OPERATIONAL_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/adapter-candidates `order`. */
export const QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__ORDER = ["asc","desc"] as const;
/** /api/v1/review/adapter-candidates `recommended_adapter_kind`. */
export const QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__RECOMMENDED_ADAPTER_KIND = ["custom-adapter","data-artifact-adapter","generic-openapi-or-custom","stream-adapter"] as const;
/** /api/v1/review/adapter-candidates `sort`. */
export const QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__SORT = ["candidate_api_count","candidate_api_kinds","curation_level","name","netuid","operational_kinds","operational_surface_count","priority_score","recommended_adapter_kind"] as const;
/** /api/v1/review/enrichment-evidence `direct_submission_kinds`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__DIRECT_SUBMISSION_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/enrichment-evidence `evidence_action`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__EVIDENCE_ACTION = ["submit-new-evidence","verify-existing-evidence","replace-stale-evidence","review-existing-evidence","maintainer-review-existing-evidence","monitor"] as const;
/** /api/v1/review/enrichment-evidence `lane`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__LANE = ["direct-submission","maintainer-review","adapter-candidate","monitoring-followup","baseline-monitoring"] as const;
/** /api/v1/review/enrichment-evidence `missing_kinds`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__MISSING_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/enrichment-evidence `order`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__ORDER = ["asc","desc"] as const;
/** /api/v1/review/enrichment-evidence `sort`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__SORT = ["evidence_action","lane","name","netuid","priority_score"] as const;
/** /api/v1/review/enrichment-queue `curation_level`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__CURATION_LEVEL = ["native","candidate-discovered","community-seeded","machine-verified","maintainer-reviewed","adapter-backed"] as const;
/** /api/v1/review/enrichment-queue `direct_submission_kinds`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__DIRECT_SUBMISSION_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/enrichment-queue `evidence_action`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__EVIDENCE_ACTION = ["submit-new-evidence","verify-existing-evidence","replace-stale-evidence","review-existing-evidence","maintainer-review-existing-evidence","monitor"] as const;
/** /api/v1/review/enrichment-queue `format`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__FORMAT = ["json","csv"] as const;
/** /api/v1/review/enrichment-queue `identity_level`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__IDENTITY_LEVEL = ["none","directory","partial","complete"] as const;
/** /api/v1/review/enrichment-queue `lane`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__LANE = ["direct-submission","maintainer-review","adapter-candidate","monitoring-followup","baseline-monitoring"] as const;
/** /api/v1/review/enrichment-queue `manual_review_required`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MANUAL_REVIEW_REQUIRED = ["true","false"] as const;
/** /api/v1/review/enrichment-queue `missing_kinds`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MISSING_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/enrichment-queue `order`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__ORDER = ["asc","desc"] as const;
/** /api/v1/review/enrichment-queue `profile_level`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__PROFILE_LEVEL = ["directory-only","identity-partial","identity-complete","operational","adapter-backed"] as const;
/** /api/v1/review/enrichment-queue `sort`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__SORT = ["adapter_score","candidate_count","completeness_score","curation_level","endpoint_count","evidence_action","identity_level","identity_surface_count","lane","name","netuid","operational_interface_count","priority_score","profile_level","review_state","stale_candidate_count","surface_count","verified_candidate_count"] as const;
/** /api/v1/review/enrichment-targets `auto_review_candidate`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__AUTO_REVIEW_CANDIDATE = ["true","false"] as const;
/** /api/v1/review/enrichment-targets `evidence_action`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__EVIDENCE_ACTION = ["submit-new-evidence","verify-existing-evidence","replace-stale-evidence","review-existing-evidence","maintainer-review-existing-evidence","monitor"] as const;
/** /api/v1/review/enrichment-targets `identity_level`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__IDENTITY_LEVEL = ["none","directory","partial","complete"] as const;
/** /api/v1/review/enrichment-targets `kind`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/enrichment-targets `lane`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__LANE = ["direct-submission","maintainer-review","adapter-candidate","monitoring-followup","baseline-monitoring"] as const;
/** /api/v1/review/enrichment-targets `manual_review_required`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MANUAL_REVIEW_REQUIRED = ["true","false"] as const;
/** /api/v1/review/enrichment-targets `missing_kinds`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MISSING_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/enrichment-targets `order`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__ORDER = ["asc","desc"] as const;
/** /api/v1/review/enrichment-targets `profile_level`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__PROFILE_LEVEL = ["directory-only","identity-partial","identity-complete","operational","adapter-backed"] as const;
/** /api/v1/review/enrichment-targets `sort`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SORT = ["auto_review_candidate","evidence_action","identity_level","kind","lane","manual_review_required","name","netuid","priority_score","profile_level","submission_route","target_action","target_type"] as const;
/** /api/v1/review/enrichment-targets `submission_route`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SUBMISSION_ROUTE = ["direct-candidate-pr","adapter-request","maintainer-review","status-report"] as const;
/** /api/v1/review/enrichment-targets `target_action`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_ACTION = ["submit-new-candidate","replace-stale-candidate","verify-existing-candidate","review-existing-candidate","adapter-review","maintainer-review","monitoring-followup"] as const;
/** /api/v1/review/enrichment-targets `target_type`. */
export const QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_TYPE = ["surface-candidate","adapter-review","maintainer-review","monitoring-followup"] as const;
/** /api/v1/review/gaps `curation_level`. */
export const QUERY_ENUM_REVIEW_GAPS__CURATION_LEVEL = ["native","candidate-discovered","community-seeded","machine-verified","maintainer-reviewed","adapter-backed"] as const;
/** /api/v1/review/gaps `format`. */
export const QUERY_ENUM_REVIEW_GAPS__FORMAT = ["json","csv"] as const;
/** /api/v1/review/gaps `missing_kinds`. */
export const QUERY_ENUM_REVIEW_GAPS__MISSING_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/gaps `order`. */
export const QUERY_ENUM_REVIEW_GAPS__ORDER = ["asc","desc"] as const;
/** /api/v1/review/gaps `sort`. */
export const QUERY_ENUM_REVIEW_GAPS__SORT = ["candidate_count","curation_level","missing_kinds","name","netuid","priority_score","surface_count","verified_candidate_count"] as const;
/** /api/v1/review/profile-completeness `confidence`. */
export const QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__CONFIDENCE = ["low","medium","high"] as const;
/** /api/v1/review/profile-completeness `format`. */
export const QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__FORMAT = ["json","csv"] as const;
/** /api/v1/review/profile-completeness `identity_level`. */
export const QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_LEVEL = ["none","directory","partial","complete"] as const;
/** /api/v1/review/profile-completeness `identity_promotion_kinds`. */
export const QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_PROMOTION_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/review/profile-completeness `native_name_quality`. */
export const QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__NATIVE_NAME_QUALITY = ["chain","placeholder","empty"] as const;
/** /api/v1/review/profile-completeness `order`. */
export const QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__ORDER = ["asc","desc"] as const;
/** /api/v1/review/profile-completeness `profile_level`. */
export const QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__PROFILE_LEVEL = ["directory-only","identity-partial","identity-complete","operational","adapter-backed"] as const;
/** /api/v1/review/profile-completeness `sort`. */
export const QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__SORT = ["candidate_count","completeness_score","identity_level","identity_promotion_kind_count","identity_surface_count","live_identity_candidate_kind_count","missing_critical_count","name","native_identity_signal_count","native_name_quality","netuid","priority_score","profile_level","stale_identity_candidate_kind_count"] as const;
/** /api/v1/rpc/endpoints `kind`. */
export const QUERY_ENUM_RPC_ENDPOINTS__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/rpc/endpoints `known_status`. */
export const QUERY_ENUM_RPC_ENDPOINTS__KNOWN_STATUS = ["true","false"] as const;
/** /api/v1/rpc/endpoints `layer`. */
export const QUERY_ENUM_RPC_ENDPOINTS__LAYER = ["bittensor-base","data-provider","docs-provider","subnet-app"] as const;
/** /api/v1/rpc/endpoints `order`. */
export const QUERY_ENUM_RPC_ENDPOINTS__ORDER = ["asc","desc"] as const;
/** /api/v1/rpc/endpoints `pool_eligible`. */
export const QUERY_ENUM_RPC_ENDPOINTS__POOL_ELIGIBLE = ["true","false"] as const;
/** /api/v1/rpc/endpoints `publication_state`. */
export const QUERY_ENUM_RPC_ENDPOINTS__PUBLICATION_STATE = ["candidate","verified","monitored","pool-eligible","disabled","rejected"] as const;
/** /api/v1/rpc/endpoints `sort`. */
export const QUERY_ENUM_RPC_ENDPOINTS__SORT = ["kind","last_checked","latency_ms","layer","netuid","pool_eligible","provider","publication_state","score","status"] as const;
/** /api/v1/rpc/endpoints `status`. */
export const QUERY_ENUM_RPC_ENDPOINTS__STATUS = ["ok","degraded","failed","unknown"] as const;
/** /api/v1/rpc/pools `kind`. */
export const QUERY_ENUM_RPC_POOLS__KIND = ["subtensor-rpc","subtensor-wss","archive"] as const;
/** /api/v1/rpc/pools `order`. */
export const QUERY_ENUM_RPC_POOLS__ORDER = ["asc","desc"] as const;
/** /api/v1/rpc/pools `sort`. */
export const QUERY_ENUM_RPC_POOLS__SORT = ["eligible_count","endpoint_count","id","kind"] as const;
/** /api/v1/rpc/usage `window`. */
export const QUERY_ENUM_RPC_USAGE__WINDOW = ["7d","30d"] as const;
/** /api/v1/runtime `format`. */
export const QUERY_ENUM_RUNTIME__FORMAT = ["json","csv"] as const;
/** /api/v1/search `order`. */
export const QUERY_ENUM_SEARCH__ORDER = ["asc","desc"] as const;
/** /api/v1/search `sort`. */
export const QUERY_ENUM_SEARCH__SORT = ["netuid","slug","title","type"] as const;
/** /api/v1/search `type`. */
export const QUERY_ENUM_SEARCH__TYPE = ["subnet","surface","provider"] as const;
/** /api/v1/search-index `order`. */
export const QUERY_ENUM_SEARCH_INDEX__ORDER = ["asc","desc"] as const;
/** /api/v1/search-index `sort`. */
export const QUERY_ENUM_SEARCH_INDEX__SORT = ["netuid","slug","title","type"] as const;
/** /api/v1/search-index `type`. */
export const QUERY_ENUM_SEARCH_INDEX__TYPE = ["subnet","surface","provider"] as const;
/** /api/v1/search/semantic `type`. */
export const QUERY_ENUM_SEARCH_SEMANTIC__TYPE = ["subnet","surface","provider"] as const;
/** /api/v1/source-snapshots `order`. */
export const QUERY_ENUM_SOURCE_SNAPSHOTS__ORDER = ["asc","desc"] as const;
/** /api/v1/source-snapshots `sort`. */
export const QUERY_ENUM_SOURCE_SNAPSHOTS__SORT = ["id","kind","path","record_count"] as const;
/** /api/v1/subnets `coverage_level`. */
export const QUERY_ENUM_SUBNETS__COVERAGE_LEVEL = ["native-only","manifested","probed"] as const;
/** /api/v1/subnets `curation_level`. */
export const QUERY_ENUM_SUBNETS__CURATION_LEVEL = ["native","candidate-discovered","community-seeded","machine-verified","maintainer-reviewed","adapter-backed"] as const;
/** /api/v1/subnets `domain`. */
export const QUERY_ENUM_SUBNETS__DOMAIN = ["agents","compute","data","finance","inference","media","prediction","privacy","robotics","science","search","security","storage","training"] as const;
/** /api/v1/subnets `format`. */
export const QUERY_ENUM_SUBNETS__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets `order`. */
export const QUERY_ENUM_SUBNETS__ORDER = ["asc","desc"] as const;
/** /api/v1/subnets `sort`. */
export const QUERY_ENUM_SUBNETS__SORT = ["block","candidate_count","coverage_level","curation_level","integration_readiness","mechanism_count","name","netuid","participant_count","probed_surface_count","status","subnet_type","surface_count","tempo"] as const;
/** /api/v1/subnets `status`. */
export const QUERY_ENUM_SUBNETS__STATUS = ["active","inactive"] as const;
/** /api/v1/subnets `subnet_type`. */
export const QUERY_ENUM_SUBNETS__SUBNET_TYPE = ["root","application"] as const;
/** /api/v1/subnets/movers `format`. */
export const QUERY_ENUM_SUBNETS_MOVERS__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/movers `sort`. */
export const QUERY_ENUM_SUBNETS_MOVERS__SORT = ["stake","emission","validators","neurons"] as const;
/** /api/v1/subnets/movers `window`. */
export const QUERY_ENUM_SUBNETS_MOVERS__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/axon-removals `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_AXON_REMOVALS__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/burn/history `series`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__SERIES = ["timed","metagraph"] as const;
/** /api/v1/subnets/{netuid}/burn/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__WINDOW = ["24h","7d","30d","90d","all"] as const;
/** /api/v1/subnets/{netuid}/candidates `confidence`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__CONFIDENCE = ["low","medium","high"] as const;
/** /api/v1/subnets/{netuid}/candidates `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/candidates `kind`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/subnets/{netuid}/candidates `order`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__ORDER = ["asc","desc"] as const;
/** /api/v1/subnets/{netuid}/candidates `sort`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__SORT = ["confidence","id","kind","name","netuid","provider","state"] as const;
/** /api/v1/subnets/{netuid}/candidates `state`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__STATE = ["schema-invalid","schema-valid","maintainer-review","verified","stale","rejected"] as const;
/** /api/v1/subnets/{netuid}/concentration/history `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/concentration/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/deregistration-ranking/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATION_RANKING_HISTORY__WINDOW = ["7d","30d","90d","180d"] as const;
/** /api/v1/subnets/{netuid}/deregistrations `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATIONS__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/emission-pipeline/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_PIPELINE_HISTORY__WINDOW = ["7d","30d","90d","180d"] as const;
/** /api/v1/subnets/{netuid}/emission-recipients `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_RECIPIENTS__WINDOW = ["1d","7d","30d"] as const;
/** /api/v1/subnets/{netuid}/emission-split/history `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/emission-split/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/endpoints `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/endpoints `kind`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/subnets/{netuid}/endpoints `known_status`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KNOWN_STATUS = ["true","false"] as const;
/** /api/v1/subnets/{netuid}/endpoints `layer`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__LAYER = ["bittensor-base","data-provider","docs-provider","subnet-app"] as const;
/** /api/v1/subnets/{netuid}/endpoints `order`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__ORDER = ["asc","desc"] as const;
/** /api/v1/subnets/{netuid}/endpoints `pool_eligible`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__POOL_ELIGIBLE = ["true","false"] as const;
/** /api/v1/subnets/{netuid}/endpoints `publication_state`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__PUBLICATION_STATE = ["candidate","verified","monitored","pool-eligible","disabled","rejected"] as const;
/** /api/v1/subnets/{netuid}/endpoints `sort`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__SORT = ["kind","last_checked","latency_ms","layer","netuid","pool_eligible","provider","publication_state","score","status"] as const;
/** /api/v1/subnets/{netuid}/endpoints `status`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__STATUS = ["ok","degraded","failed","unknown"] as const;
/** /api/v1/subnets/{netuid}/event-summary `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_EVENT_SUMMARY__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/events `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_EVENTS__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/evidence `order`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__ORDER = ["asc","desc"] as const;
/** /api/v1/subnets/{netuid}/evidence `sort`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__SORT = ["claim","source_url","subject","verified_at"] as const;
/** /api/v1/subnets/{netuid}/gaps `curation_level`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__CURATION_LEVEL = ["native","candidate-discovered","community-seeded","machine-verified","maintainer-reviewed","adapter-backed"] as const;
/** /api/v1/subnets/{netuid}/gaps `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/gaps `missing_kinds`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__MISSING_KINDS = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/subnets/{netuid}/gaps `order`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__ORDER = ["asc","desc"] as const;
/** /api/v1/subnets/{netuid}/gaps `sort`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__SORT = ["candidate_count","curation_level","missing_kinds","name","netuid","priority_score","surface_count","verified_candidate_count"] as const;
/** /api/v1/subnets/{netuid}/health `classification`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__CLASSIFICATION = ["auth-required","content-mismatch","dead","live","rate-limited","redirected","timeout","transient","unsupported","unsafe","wrong-chain"] as const;
/** /api/v1/subnets/{netuid}/health `kind`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/subnets/{netuid}/health `order`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__ORDER = ["asc","desc"] as const;
/** /api/v1/subnets/{netuid}/health `sort`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__SORT = ["classification","kind","last_checked","last_ok","latency_ms","netuid","provider","status","status_code","surface_id","verified_at"] as const;
/** /api/v1/subnets/{netuid}/health `status`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__STATUS = ["ok","degraded","failed","unknown"] as const;
/** /api/v1/subnets/{netuid}/health/incidents `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_INCIDENTS__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/health/percentiles `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_PERCENTILES__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_HISTORY__WINDOW = ["7d","30d","90d","1y","all"] as const;
/** /api/v1/subnets/{netuid}/hyperparameters/history `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_HYPERPARAMETERS_HISTORY__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/identity-history `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_IDENTITY_HISTORY__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/insider-score/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_INSIDER_SCORE_HISTORY__WINDOW = ["30d","90d","180d","365d"] as const;
/** /api/v1/subnets/{netuid}/lifecycle `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_LIFECYCLE__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/metagraph `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/metagraph `validator_permit`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__VALIDATOR_PERMIT = ["true"] as const;
/** /api/v1/subnets/{netuid}/miner-fairness `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_MINER_FAIRNESS__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/neurons/{uid}/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_NEURONS_BY_UID_HISTORY__WINDOW = ["7d","30d","90d","1y","all"] as const;
/** /api/v1/subnets/{netuid}/ohlc `interval`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL = ["5m","15m","1h","4h","1d","1w"] as const;
/** /api/v1/subnets/{netuid}/owner-capture `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_OWNER_CAPTURE__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/performance/history `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/performance/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/pool `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_POOL__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/prometheus `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_PROMETHEUS__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/registrations `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_REGISTRATIONS__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/revenue `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_REVENUE__WINDOW = ["1d","7d","30d"] as const;
/** /api/v1/subnets/{netuid}/serving `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_SERVING__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/stake-flow `direction`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__DIRECTION = ["all","in","out"] as const;
/** /api/v1/subnets/{netuid}/stake-flow `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/stake-moves `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_MOVES__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/stake-quote `direction`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_QUOTE__DIRECTION = ["stake","unstake"] as const;
/** /api/v1/subnets/{netuid}/stake-transfers `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_TRANSFERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/surfaces `auth_required`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__AUTH_REQUIRED = ["true","false"] as const;
/** /api/v1/subnets/{netuid}/surfaces `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/surfaces `kind`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/subnets/{netuid}/surfaces `order`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__ORDER = ["asc","desc"] as const;
/** /api/v1/subnets/{netuid}/surfaces `public_safe`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__PUBLIC_SAFE = ["true","false"] as const;
/** /api/v1/subnets/{netuid}/surfaces `rate_limited`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__RATE_LIMITED = ["true","false"] as const;
/** /api/v1/subnets/{netuid}/surfaces `sort`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__SORT = ["id","kind","name","netuid","provider"] as const;
/** /api/v1/subnets/{netuid}/swap-quote `direction`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_SWAP_QUOTE__DIRECTION = ["tao_for_alpha","alpha_for_tao"] as const;
/** /api/v1/subnets/{netuid}/trajectory `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/trajectory `order`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__ORDER = ["asc","desc"] as const;
/** /api/v1/subnets/{netuid}/trajectory `sort`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__SORT = ["date","completeness_score","surface_count","endpoint_count"] as const;
/** /api/v1/subnets/{netuid}/turnover `changes`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__CHANGES = ["true","false"] as const;
/** /api/v1/subnets/{netuid}/turnover `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__WINDOW = ["7d","30d","90d","1y","all"] as const;
/** /api/v1/subnets/{netuid}/uptime `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/uptime `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__WINDOW = ["90d","1y"] as const;
/** /api/v1/subnets/{netuid}/validator-economics/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATOR_ECONOMICS_HISTORY__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/subnets/{netuid}/validators `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATORS__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/weights `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/weights/setters `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS_SETTERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/subnets/{netuid}/yield `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_YIELD__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/yield/history `format`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__FORMAT = ["json","csv"] as const;
/** /api/v1/subnets/{netuid}/yield/history `window`. */
export const QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/sudo `format`. */
export const QUERY_ENUM_SUDO__FORMAT = ["json","csv"] as const;
/** /api/v1/sudo `success`. */
export const QUERY_ENUM_SUDO__SUCCESS = ["true","false"] as const;
/** /api/v1/surfaces `auth_required`. */
export const QUERY_ENUM_SURFACES__AUTH_REQUIRED = ["true","false"] as const;
/** /api/v1/surfaces `format`. */
export const QUERY_ENUM_SURFACES__FORMAT = ["json","csv"] as const;
/** /api/v1/surfaces `kind`. */
export const QUERY_ENUM_SURFACES__KIND = ["archive","dashboard","data-artifact","docs","example","openapi","repo-registry","sdk","source-repo","sse","subnet-api","subtensor-rpc","subtensor-wss","website"] as const;
/** /api/v1/surfaces `order`. */
export const QUERY_ENUM_SURFACES__ORDER = ["asc","desc"] as const;
/** /api/v1/surfaces `public_safe`. */
export const QUERY_ENUM_SURFACES__PUBLIC_SAFE = ["true","false"] as const;
/** /api/v1/surfaces `rate_limited`. */
export const QUERY_ENUM_SURFACES__RATE_LIMITED = ["true","false"] as const;
/** /api/v1/surfaces `sort`. */
export const QUERY_ENUM_SURFACES__SORT = ["id","kind","name","netuid","provider"] as const;
/** /api/v1/validators `format`. */
export const QUERY_ENUM_VALIDATORS__FORMAT = ["json","csv"] as const;
/** /api/v1/validators `sort`. */
export const QUERY_ENUM_VALIDATORS__SORT = ["avg_validator_trust","max_validator_trust","stake_dominance","subnet_count","total_emission","total_stake","uid_count"] as const;
/** /api/v1/validators/economics `sort`. */
export const QUERY_ENUM_VALIDATORS_ECONOMICS__SORT = ["earning_floor_cost_tao","permit_floor_cost_tao","permit_to_earning_multiple","tao_inflow_per_day","validator_headroom"] as const;
/** /api/v1/validators/{hotkey}/history `window`. */
export const QUERY_ENUM_VALIDATORS_BY_HOTKEY_HISTORY__WINDOW = ["7d","30d","90d","1y","all"] as const;
/** /api/v1/validators/{hotkey}/nominators `basis`. */
export const QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__BASIS = ["flow","positions"] as const;
/** /api/v1/validators/{hotkey}/nominators `format`. */
export const QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__FORMAT = ["json","csv"] as const;
/** /api/v1/validators/{hotkey}/nominators `sort`. */
export const QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__SORT = ["net_staked","gross_staked","last_activity"] as const;
/** /api/v1/validators/{hotkey}/nominators `window`. */
export const QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__WINDOW = ["7d","30d","90d"] as const;
/** /api/v1/{network}/accounts/{ss58}/balance `network`. */
export const QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_BALANCE__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/accounts/{ss58}/children `network`. */
export const QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_CHILDREN__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/accounts/{ss58}/parents `network`. */
export const QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_PARENTS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/accounts/{ss58}/root-claim `network`. */
export const QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_ROOT_CLAIM__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/blocks/summary `network`. */
export const QUERY_ENUM_BY_NETWORK_BLOCKS_SUMMARY__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/activity `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/activity `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/activity `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/alpha-volume `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/alpha-volume `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/burn `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_BURN__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/calls `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/calls `group_by`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__GROUP_BY = ["module","module_function"] as const;
/** /api/v1/{network}/chain/calls `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/calls `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/deregistrations `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/deregistrations `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/deregistrations `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/fees `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_FEES__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/fees `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_FEES__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/fees `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_FEES__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/prometheus `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/prometheus `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/prometheus `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/registrations `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/registrations `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/registrations `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/serving `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/serving `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/serving `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/signers `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/signers `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/signers `sort`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__SORT = ["tx_count","total_fee_tao"] as const;
/** /api/v1/{network}/chain/signers `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/stake-flow `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/stake-flow `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/stake-flow `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/stake-moves `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/stake-moves `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/stake-moves `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/stake-transfers `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/stake-transfers `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/stake-transfers `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/transfer-pairs `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/transfer-pairs `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/transfer-pairs `sort`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__SORT = ["volume","count"] as const;
/** /api/v1/{network}/chain/transfer-pairs `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/transfers `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/transfers `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/transfers `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/weights `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/weights `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/weights `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/chain/weights/setters `format`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/chain/weights/setters `network`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/chain/weights/setters `window`. */
export const QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__WINDOW = ["7d","30d"] as const;
/** /api/v1/{network}/coverage `network`. */
export const QUERY_ENUM_BY_NETWORK_COVERAGE__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/crowdloans `network`. */
export const QUERY_ENUM_BY_NETWORK_CROWDLOANS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/crowdloans/{crowdloan_id} `network`. */
export const QUERY_ENUM_BY_NETWORK_CROWDLOANS_BY_CROWDLOAN_ID__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/economics `format`. */
export const QUERY_ENUM_BY_NETWORK_ECONOMICS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/economics `network`. */
export const QUERY_ENUM_BY_NETWORK_ECONOMICS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/economics `order`. */
export const QUERY_ENUM_BY_NETWORK_ECONOMICS__ORDER = ["asc","desc"] as const;
/** /api/v1/{network}/economics `registration_allowed`. */
export const QUERY_ENUM_BY_NETWORK_ECONOMICS__REGISTRATION_ALLOWED = ["true","false"] as const;
/** /api/v1/{network}/economics `sort`. */
export const QUERY_ENUM_BY_NETWORK_ECONOMICS__SORT = ["alpha_fdv_tao","alpha_market_cap_tao","alpha_price_change_1d","alpha_price_change_1h","alpha_price_change_1m","alpha_price_change_7d","alpha_price_tao","block","emission_share","max_stake_alpha","max_uids","max_validators","miner_count","miner_readiness","name","netuid","open_slots","registration_cost_tao","subnet_volume_tao","total_stake_alpha","validator_count"] as const;
/** /api/v1/{network}/evm/address/{h160} `network`. */
export const QUERY_ENUM_BY_NETWORK_EVM_ADDRESS_BY_H160__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/network/parameters `network`. */
export const QUERY_ENUM_BY_NETWORK_NETWORK_PARAMETERS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/network/randomness `network`. */
export const QUERY_ENUM_BY_NETWORK_NETWORK_RANDOMNESS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/networks `network`. */
export const QUERY_ENUM_BY_NETWORK_NETWORKS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/search/resolve `network`. */
export const QUERY_ENUM_BY_NETWORK_SEARCH_RESOLVE__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/subnets `coverage_level`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS__COVERAGE_LEVEL = ["native-only","manifested","probed"] as const;
/** /api/v1/{network}/subnets `curation_level`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS__CURATION_LEVEL = ["native","candidate-discovered","community-seeded","machine-verified","maintainer-reviewed","adapter-backed"] as const;
/** /api/v1/{network}/subnets `domain`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS__DOMAIN = ["agents","compute","data","finance","inference","media","prediction","privacy","robotics","science","search","security","storage","training"] as const;
/** /api/v1/{network}/subnets `format`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS__FORMAT = ["json","csv"] as const;
/** /api/v1/{network}/subnets `network`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/subnets `order`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS__ORDER = ["asc","desc"] as const;
/** /api/v1/{network}/subnets `sort`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS__SORT = ["block","candidate_count","coverage_level","curation_level","integration_readiness","mechanism_count","name","netuid","participant_count","probed_surface_count","status","subnet_type","surface_count","tempo"] as const;
/** /api/v1/{network}/subnets `status`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS__STATUS = ["active","inactive"] as const;
/** /api/v1/{network}/subnets `subnet_type`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS__SUBNET_TYPE = ["root","application"] as const;
/** /api/v1/{network}/subnets/{netuid} `network`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/subnets/{netuid}/burn `network`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_BURN__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/subnets/{netuid}/lease `network`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_LEASE__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/subnets/{netuid}/recycled `network`. */
export const QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_RECYCLED__NETWORK = ["finney","mainnet","test","testnet"] as const;
/** /api/v1/{network}/sudo/key `network`. */
export const QUERY_ENUM_BY_NETWORK_SUDO_KEY__NETWORK = ["finney","mainnet","test","testnet"] as const;

export const QUERY_PARAMETER_ENUMS = {
  "/api/v1/accounts": {
    "format": QUERY_ENUM_ACCOUNTS__FORMAT,
    "sort": QUERY_ENUM_ACCOUNTS__SORT,
  },
  "/api/v1/accounts/top-holders": {
    "format": QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__FORMAT,
    "sort": QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__SORT,
  },
  "/api/v1/accounts/{ss58}/axon-removals": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_AXON_REMOVALS__WINDOW,
  },
  "/api/v1/accounts/{ss58}/balance/history": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_BALANCE_HISTORY__WINDOW,
  },
  "/api/v1/accounts/{ss58}/counterparties": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_COUNTERPARTIES__FORMAT,
  },
  "/api/v1/accounts/{ss58}/deregistrations": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_DEREGISTRATIONS__WINDOW,
  },
  "/api/v1/accounts/{ss58}/events": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_EVENTS__FORMAT,
  },
  "/api/v1/accounts/{ss58}/extrinsics": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_EXTRINSICS__FORMAT,
  },
  "/api/v1/accounts/{ss58}/history": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_HISTORY__FORMAT,
  },
  "/api/v1/accounts/{ss58}/identity-history": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_IDENTITY_HISTORY__FORMAT,
  },
  "/api/v1/accounts/{ss58}/performance": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_PERFORMANCE__WINDOW,
  },
  "/api/v1/accounts/{ss58}/prometheus": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_PROMETHEUS__WINDOW,
  },
  "/api/v1/accounts/{ss58}/registrations": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_REGISTRATIONS__WINDOW,
  },
  "/api/v1/accounts/{ss58}/relations": {
    "family": QUERY_ENUM_ACCOUNTS_BY_SS58_RELATIONS__FAMILY,
  },
  "/api/v1/accounts/{ss58}/serving": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_SERVING__WINDOW,
  },
  "/api/v1/accounts/{ss58}/stake-flow": {
    "direction": QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__DIRECTION,
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__WINDOW,
  },
  "/api/v1/accounts/{ss58}/stake-moves": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_MOVES__WINDOW,
  },
  "/api/v1/accounts/{ss58}/subnets/{netuid}/history": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_SUBNETS_BY_NETUID_HISTORY__WINDOW,
  },
  "/api/v1/accounts/{ss58}/transfers": {
    "direction": QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__DIRECTION,
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__FORMAT,
  },
  "/api/v1/accounts/{ss58}/weight-setters": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_WEIGHT_SETTERS__WINDOW,
  },
  "/api/v1/agent-catalog": {
    "order": QUERY_ENUM_AGENT_CATALOG__ORDER,
    "sort": QUERY_ENUM_AGENT_CATALOG__SORT,
  },
  "/api/v1/blocks": {
    "format": QUERY_ENUM_BLOCKS__FORMAT,
  },
  "/api/v1/blocks/{ref}/events": {
    "format": QUERY_ENUM_BLOCKS_BY_REF_EVENTS__FORMAT,
  },
  "/api/v1/blocks/{ref}/extrinsics": {
    "format": QUERY_ENUM_BLOCKS_BY_REF_EXTRINSICS__FORMAT,
  },
  "/api/v1/candidates": {
    "confidence": QUERY_ENUM_CANDIDATES__CONFIDENCE,
    "format": QUERY_ENUM_CANDIDATES__FORMAT,
    "kind": QUERY_ENUM_CANDIDATES__KIND,
    "order": QUERY_ENUM_CANDIDATES__ORDER,
    "sort": QUERY_ENUM_CANDIDATES__SORT,
    "state": QUERY_ENUM_CANDIDATES__STATE,
  },
  "/api/v1/chain-events": {
    "format": QUERY_ENUM_CHAIN_EVENTS__FORMAT,
  },
  "/api/v1/chain/activity": {
    "format": QUERY_ENUM_CHAIN_ACTIVITY__FORMAT,
    "window": QUERY_ENUM_CHAIN_ACTIVITY__WINDOW,
  },
  "/api/v1/chain/alpha-volume": {
    "format": QUERY_ENUM_CHAIN_ALPHA_VOLUME__FORMAT,
  },
  "/api/v1/chain/axon-removals": {
    "format": QUERY_ENUM_CHAIN_AXON_REMOVALS__FORMAT,
    "window": QUERY_ENUM_CHAIN_AXON_REMOVALS__WINDOW,
  },
  "/api/v1/chain/baskets/returns": {
    "rank_by": QUERY_ENUM_CHAIN_BASKETS_RETURNS__RANK_BY,
    "window": QUERY_ENUM_CHAIN_BASKETS_RETURNS__WINDOW,
  },
  "/api/v1/chain/calls": {
    "format": QUERY_ENUM_CHAIN_CALLS__FORMAT,
    "group_by": QUERY_ENUM_CHAIN_CALLS__GROUP_BY,
    "window": QUERY_ENUM_CHAIN_CALLS__WINDOW,
  },
  "/api/v1/chain/concentration/history": {
    "window": QUERY_ENUM_CHAIN_CONCENTRATION_HISTORY__WINDOW,
  },
  "/api/v1/chain/concentration/subnets": {
    "lens": QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__LENS,
    "order": QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__ORDER,
    "sort": QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__SORT,
  },
  "/api/v1/chain/delegation-returns": {
    "window": QUERY_ENUM_CHAIN_DELEGATION_RETURNS__WINDOW,
  },
  "/api/v1/chain/deregistrations": {
    "format": QUERY_ENUM_CHAIN_DEREGISTRATIONS__FORMAT,
    "window": QUERY_ENUM_CHAIN_DEREGISTRATIONS__WINDOW,
  },
  "/api/v1/chain/economics": {
    "window": QUERY_ENUM_CHAIN_ECONOMICS__WINDOW,
  },
  "/api/v1/chain/emission-pipeline": {
    "order": QUERY_ENUM_CHAIN_EMISSION_PIPELINE__ORDER,
    "sort": QUERY_ENUM_CHAIN_EMISSION_PIPELINE__SORT,
  },
  "/api/v1/chain/fees": {
    "format": QUERY_ENUM_CHAIN_FEES__FORMAT,
    "window": QUERY_ENUM_CHAIN_FEES__WINDOW,
  },
  "/api/v1/chain/governance/emission-changes": {
    "kind": QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__KIND,
    "param": QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__PARAM,
  },
  "/api/v1/chain/holders": {
    "sort": QUERY_ENUM_CHAIN_HOLDERS__SORT,
  },
  "/api/v1/chain/prometheus": {
    "format": QUERY_ENUM_CHAIN_PROMETHEUS__FORMAT,
    "window": QUERY_ENUM_CHAIN_PROMETHEUS__WINDOW,
  },
  "/api/v1/chain/registrations": {
    "format": QUERY_ENUM_CHAIN_REGISTRATIONS__FORMAT,
    "window": QUERY_ENUM_CHAIN_REGISTRATIONS__WINDOW,
  },
  "/api/v1/chain/revenue-coverage": {
    "window": QUERY_ENUM_CHAIN_REVENUE_COVERAGE__WINDOW,
  },
  "/api/v1/chain/serving": {
    "format": QUERY_ENUM_CHAIN_SERVING__FORMAT,
    "window": QUERY_ENUM_CHAIN_SERVING__WINDOW,
  },
  "/api/v1/chain/signers": {
    "format": QUERY_ENUM_CHAIN_SIGNERS__FORMAT,
    "sort": QUERY_ENUM_CHAIN_SIGNERS__SORT,
    "window": QUERY_ENUM_CHAIN_SIGNERS__WINDOW,
  },
  "/api/v1/chain/stake-flow": {
    "format": QUERY_ENUM_CHAIN_STAKE_FLOW__FORMAT,
    "window": QUERY_ENUM_CHAIN_STAKE_FLOW__WINDOW,
  },
  "/api/v1/chain/stake-moves": {
    "format": QUERY_ENUM_CHAIN_STAKE_MOVES__FORMAT,
    "window": QUERY_ENUM_CHAIN_STAKE_MOVES__WINDOW,
  },
  "/api/v1/chain/stake-transfers": {
    "format": QUERY_ENUM_CHAIN_STAKE_TRANSFERS__FORMAT,
    "window": QUERY_ENUM_CHAIN_STAKE_TRANSFERS__WINDOW,
  },
  "/api/v1/chain/stream": {
    "topics": QUERY_ENUM_CHAIN_STREAM__TOPICS,
  },
  "/api/v1/chain/subnet-changes": {
    "kind": QUERY_ENUM_CHAIN_SUBNET_CHANGES__KIND,
  },
  "/api/v1/chain/subnet-lifecycle": {
    "format": QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__FORMAT,
    "window": QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__WINDOW,
  },
  "/api/v1/chain/subnet-screener": {
    "format": QUERY_ENUM_CHAIN_SUBNET_SCREENER__FORMAT,
    "order": QUERY_ENUM_CHAIN_SUBNET_SCREENER__ORDER,
    "sort": QUERY_ENUM_CHAIN_SUBNET_SCREENER__SORT,
    "window": QUERY_ENUM_CHAIN_SUBNET_SCREENER__WINDOW,
  },
  "/api/v1/chain/transfer-pairs": {
    "format": QUERY_ENUM_CHAIN_TRANSFER_PAIRS__FORMAT,
    "sort": QUERY_ENUM_CHAIN_TRANSFER_PAIRS__SORT,
    "window": QUERY_ENUM_CHAIN_TRANSFER_PAIRS__WINDOW,
  },
  "/api/v1/chain/transfers": {
    "format": QUERY_ENUM_CHAIN_TRANSFERS__FORMAT,
    "window": QUERY_ENUM_CHAIN_TRANSFERS__WINDOW,
  },
  "/api/v1/chain/turnover": {
    "format": QUERY_ENUM_CHAIN_TURNOVER__FORMAT,
    "window": QUERY_ENUM_CHAIN_TURNOVER__WINDOW,
  },
  "/api/v1/chain/weights": {
    "format": QUERY_ENUM_CHAIN_WEIGHTS__FORMAT,
    "window": QUERY_ENUM_CHAIN_WEIGHTS__WINDOW,
  },
  "/api/v1/chain/weights/setters": {
    "format": QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__FORMAT,
    "window": QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__WINDOW,
  },
  "/api/v1/contracts": {
    "order": QUERY_ENUM_CONTRACTS__ORDER,
    "sort": QUERY_ENUM_CONTRACTS__SORT,
  },
  "/api/v1/coverage-depth": {
    "agent_status": QUERY_ENUM_COVERAGE_DEPTH__AGENT_STATUS,
    "blocker_level": QUERY_ENUM_COVERAGE_DEPTH__BLOCKER_LEVEL,
    "format": QUERY_ENUM_COVERAGE_DEPTH__FORMAT,
    "order": QUERY_ENUM_COVERAGE_DEPTH__ORDER,
    "sort": QUERY_ENUM_COVERAGE_DEPTH__SORT,
    "tier": QUERY_ENUM_COVERAGE_DEPTH__TIER,
  },
  "/api/v1/curation": {
    "coverage_level": QUERY_ENUM_CURATION__COVERAGE_LEVEL,
    "curation_level": QUERY_ENUM_CURATION__CURATION_LEVEL,
    "order": QUERY_ENUM_CURATION__ORDER,
    "sort": QUERY_ENUM_CURATION__SORT,
  },
  "/api/v1/domains/{tag}/summary": {
    "tag": QUERY_ENUM_DOMAINS_BY_TAG_SUMMARY__TAG,
  },
  "/api/v1/economics": {
    "format": QUERY_ENUM_ECONOMICS__FORMAT,
    "order": QUERY_ENUM_ECONOMICS__ORDER,
    "registration_allowed": QUERY_ENUM_ECONOMICS__REGISTRATION_ALLOWED,
    "sort": QUERY_ENUM_ECONOMICS__SORT,
  },
  "/api/v1/economics/trends": {
    "format": QUERY_ENUM_ECONOMICS_TRENDS__FORMAT,
    "window": QUERY_ENUM_ECONOMICS_TRENDS__WINDOW,
  },
  "/api/v1/endpoint-incidents": {
    "kind": QUERY_ENUM_ENDPOINT_INCIDENTS__KIND,
    "order": QUERY_ENUM_ENDPOINT_INCIDENTS__ORDER,
    "severity": QUERY_ENUM_ENDPOINT_INCIDENTS__SEVERITY,
    "sort": QUERY_ENUM_ENDPOINT_INCIDENTS__SORT,
    "state": QUERY_ENUM_ENDPOINT_INCIDENTS__STATE,
    "status": QUERY_ENUM_ENDPOINT_INCIDENTS__STATUS,
  },
  "/api/v1/endpoint-pools": {
    "kind": QUERY_ENUM_ENDPOINT_POOLS__KIND,
    "order": QUERY_ENUM_ENDPOINT_POOLS__ORDER,
    "sort": QUERY_ENUM_ENDPOINT_POOLS__SORT,
  },
  "/api/v1/endpoints": {
    "format": QUERY_ENUM_ENDPOINTS__FORMAT,
    "kind": QUERY_ENUM_ENDPOINTS__KIND,
    "known_status": QUERY_ENUM_ENDPOINTS__KNOWN_STATUS,
    "layer": QUERY_ENUM_ENDPOINTS__LAYER,
    "order": QUERY_ENUM_ENDPOINTS__ORDER,
    "pool_eligible": QUERY_ENUM_ENDPOINTS__POOL_ELIGIBLE,
    "publication_state": QUERY_ENUM_ENDPOINTS__PUBLICATION_STATE,
    "sort": QUERY_ENUM_ENDPOINTS__SORT,
    "status": QUERY_ENUM_ENDPOINTS__STATUS,
  },
  "/api/v1/evidence": {
    "order": QUERY_ENUM_EVIDENCE__ORDER,
    "sort": QUERY_ENUM_EVIDENCE__SORT,
  },
  "/api/v1/extrinsics": {
    "format": QUERY_ENUM_EXTRINSICS__FORMAT,
    "success": QUERY_ENUM_EXTRINSICS__SUCCESS,
  },
  "/api/v1/fixtures": {
    "order": QUERY_ENUM_FIXTURES__ORDER,
    "sort": QUERY_ENUM_FIXTURES__SORT,
  },
  "/api/v1/gaps": {
    "coverage_level": QUERY_ENUM_GAPS__COVERAGE_LEVEL,
    "curation_level": QUERY_ENUM_GAPS__CURATION_LEVEL,
    "order": QUERY_ENUM_GAPS__ORDER,
    "sort": QUERY_ENUM_GAPS__SORT,
  },
  "/api/v1/governance/config-changes": {
    "format": QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__FORMAT,
    "success": QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__SUCCESS,
  },
  "/api/v1/health": {
    "order": QUERY_ENUM_HEALTH__ORDER,
    "sort": QUERY_ENUM_HEALTH__SORT,
    "status": QUERY_ENUM_HEALTH__STATUS,
  },
  "/api/v1/health/failure-reasons": {
    "window": QUERY_ENUM_HEALTH_FAILURE_REASONS__WINDOW,
  },
  "/api/v1/health/history/{date}": {
    "classification": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__CLASSIFICATION,
    "kind": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__KIND,
    "order": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__ORDER,
    "sort": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__SORT,
    "status": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__STATUS,
  },
  "/api/v1/health/trends": {
    "window": QUERY_ENUM_HEALTH_TRENDS__WINDOW,
  },
  "/api/v1/incidents": {
    "order": QUERY_ENUM_INCIDENTS__ORDER,
    "sort": QUERY_ENUM_INCIDENTS__SORT,
    "window": QUERY_ENUM_INCIDENTS__WINDOW,
  },
  "/api/v1/network/tao-usd": {
    "window": QUERY_ENUM_NETWORK_TAO_USD__WINDOW,
  },
  "/api/v1/profiles": {
    "confidence": QUERY_ENUM_PROFILES__CONFIDENCE,
    "curation_level": QUERY_ENUM_PROFILES__CURATION_LEVEL,
    "format": QUERY_ENUM_PROFILES__FORMAT,
    "order": QUERY_ENUM_PROFILES__ORDER,
    "profile_level": QUERY_ENUM_PROFILES__PROFILE_LEVEL,
    "sort": QUERY_ENUM_PROFILES__SORT,
    "subnet_type": QUERY_ENUM_PROFILES__SUBNET_TYPE,
  },
  "/api/v1/providers": {
    "authority": QUERY_ENUM_PROVIDERS__AUTHORITY,
    "format": QUERY_ENUM_PROVIDERS__FORMAT,
    "kind": QUERY_ENUM_PROVIDERS__KIND,
    "order": QUERY_ENUM_PROVIDERS__ORDER,
    "sort": QUERY_ENUM_PROVIDERS__SORT,
  },
  "/api/v1/providers/{slug}/endpoints": {
    "format": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__FORMAT,
    "kind": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KIND,
    "known_status": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KNOWN_STATUS,
    "layer": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__LAYER,
    "order": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__ORDER,
    "pool_eligible": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__POOL_ELIGIBLE,
    "publication_state": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__PUBLICATION_STATE,
    "sort": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__SORT,
    "status": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__STATUS,
  },
  "/api/v1/registry/leaderboards": {
    "board": QUERY_ENUM_REGISTRY_LEADERBOARDS__BOARD,
  },
  "/api/v1/review/adapter-candidates": {
    "candidate_api_kinds": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CANDIDATE_API_KINDS,
    "curation_level": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CURATION_LEVEL,
    "format": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__FORMAT,
    "operational_kinds": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__OPERATIONAL_KINDS,
    "order": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__ORDER,
    "recommended_adapter_kind": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__RECOMMENDED_ADAPTER_KIND,
    "sort": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__SORT,
  },
  "/api/v1/review/enrichment-evidence": {
    "direct_submission_kinds": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__DIRECT_SUBMISSION_KINDS,
    "evidence_action": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__EVIDENCE_ACTION,
    "lane": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__LANE,
    "missing_kinds": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__MISSING_KINDS,
    "order": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__ORDER,
    "sort": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__SORT,
  },
  "/api/v1/review/enrichment-queue": {
    "curation_level": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__CURATION_LEVEL,
    "direct_submission_kinds": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__DIRECT_SUBMISSION_KINDS,
    "evidence_action": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__EVIDENCE_ACTION,
    "format": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__FORMAT,
    "identity_level": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__IDENTITY_LEVEL,
    "lane": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__LANE,
    "manual_review_required": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MANUAL_REVIEW_REQUIRED,
    "missing_kinds": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MISSING_KINDS,
    "order": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__ORDER,
    "profile_level": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__PROFILE_LEVEL,
    "sort": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__SORT,
  },
  "/api/v1/review/enrichment-targets": {
    "auto_review_candidate": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__AUTO_REVIEW_CANDIDATE,
    "evidence_action": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__EVIDENCE_ACTION,
    "identity_level": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__IDENTITY_LEVEL,
    "kind": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__KIND,
    "lane": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__LANE,
    "manual_review_required": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MANUAL_REVIEW_REQUIRED,
    "missing_kinds": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MISSING_KINDS,
    "order": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__ORDER,
    "profile_level": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__PROFILE_LEVEL,
    "sort": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SORT,
    "submission_route": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SUBMISSION_ROUTE,
    "target_action": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_ACTION,
    "target_type": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_TYPE,
  },
  "/api/v1/review/gaps": {
    "curation_level": QUERY_ENUM_REVIEW_GAPS__CURATION_LEVEL,
    "format": QUERY_ENUM_REVIEW_GAPS__FORMAT,
    "missing_kinds": QUERY_ENUM_REVIEW_GAPS__MISSING_KINDS,
    "order": QUERY_ENUM_REVIEW_GAPS__ORDER,
    "sort": QUERY_ENUM_REVIEW_GAPS__SORT,
  },
  "/api/v1/review/profile-completeness": {
    "confidence": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__CONFIDENCE,
    "format": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__FORMAT,
    "identity_level": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_LEVEL,
    "identity_promotion_kinds": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_PROMOTION_KINDS,
    "native_name_quality": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__NATIVE_NAME_QUALITY,
    "order": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__ORDER,
    "profile_level": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__PROFILE_LEVEL,
    "sort": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__SORT,
  },
  "/api/v1/rpc/endpoints": {
    "kind": QUERY_ENUM_RPC_ENDPOINTS__KIND,
    "known_status": QUERY_ENUM_RPC_ENDPOINTS__KNOWN_STATUS,
    "layer": QUERY_ENUM_RPC_ENDPOINTS__LAYER,
    "order": QUERY_ENUM_RPC_ENDPOINTS__ORDER,
    "pool_eligible": QUERY_ENUM_RPC_ENDPOINTS__POOL_ELIGIBLE,
    "publication_state": QUERY_ENUM_RPC_ENDPOINTS__PUBLICATION_STATE,
    "sort": QUERY_ENUM_RPC_ENDPOINTS__SORT,
    "status": QUERY_ENUM_RPC_ENDPOINTS__STATUS,
  },
  "/api/v1/rpc/pools": {
    "kind": QUERY_ENUM_RPC_POOLS__KIND,
    "order": QUERY_ENUM_RPC_POOLS__ORDER,
    "sort": QUERY_ENUM_RPC_POOLS__SORT,
  },
  "/api/v1/rpc/usage": {
    "window": QUERY_ENUM_RPC_USAGE__WINDOW,
  },
  "/api/v1/runtime": {
    "format": QUERY_ENUM_RUNTIME__FORMAT,
  },
  "/api/v1/search": {
    "order": QUERY_ENUM_SEARCH__ORDER,
    "sort": QUERY_ENUM_SEARCH__SORT,
    "type": QUERY_ENUM_SEARCH__TYPE,
  },
  "/api/v1/search-index": {
    "order": QUERY_ENUM_SEARCH_INDEX__ORDER,
    "sort": QUERY_ENUM_SEARCH_INDEX__SORT,
    "type": QUERY_ENUM_SEARCH_INDEX__TYPE,
  },
  "/api/v1/search/semantic": {
    "type": QUERY_ENUM_SEARCH_SEMANTIC__TYPE,
  },
  "/api/v1/source-snapshots": {
    "order": QUERY_ENUM_SOURCE_SNAPSHOTS__ORDER,
    "sort": QUERY_ENUM_SOURCE_SNAPSHOTS__SORT,
  },
  "/api/v1/subnets": {
    "coverage_level": QUERY_ENUM_SUBNETS__COVERAGE_LEVEL,
    "curation_level": QUERY_ENUM_SUBNETS__CURATION_LEVEL,
    "domain": QUERY_ENUM_SUBNETS__DOMAIN,
    "format": QUERY_ENUM_SUBNETS__FORMAT,
    "order": QUERY_ENUM_SUBNETS__ORDER,
    "sort": QUERY_ENUM_SUBNETS__SORT,
    "status": QUERY_ENUM_SUBNETS__STATUS,
    "subnet_type": QUERY_ENUM_SUBNETS__SUBNET_TYPE,
  },
  "/api/v1/subnets/movers": {
    "format": QUERY_ENUM_SUBNETS_MOVERS__FORMAT,
    "sort": QUERY_ENUM_SUBNETS_MOVERS__SORT,
    "window": QUERY_ENUM_SUBNETS_MOVERS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/axon-removals": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_AXON_REMOVALS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/burn/history": {
    "series": QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__SERIES,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/candidates": {
    "confidence": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__CONFIDENCE,
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__FORMAT,
    "kind": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__KIND,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__SORT,
    "state": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__STATE,
  },
  "/api/v1/subnets/{netuid}/concentration/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/deregistration-ranking/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATION_RANKING_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/deregistrations": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATIONS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/emission-pipeline/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_PIPELINE_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/emission-recipients": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_RECIPIENTS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/emission-split/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/endpoints": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__FORMAT,
    "kind": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KIND,
    "known_status": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KNOWN_STATUS,
    "layer": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__LAYER,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__ORDER,
    "pool_eligible": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__POOL_ELIGIBLE,
    "publication_state": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__PUBLICATION_STATE,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__SORT,
    "status": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__STATUS,
  },
  "/api/v1/subnets/{netuid}/event-summary": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_EVENT_SUMMARY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/events": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_EVENTS__FORMAT,
  },
  "/api/v1/subnets/{netuid}/evidence": {
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__SORT,
  },
  "/api/v1/subnets/{netuid}/gaps": {
    "curation_level": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__CURATION_LEVEL,
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__FORMAT,
    "missing_kinds": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__MISSING_KINDS,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__SORT,
  },
  "/api/v1/subnets/{netuid}/health": {
    "classification": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__CLASSIFICATION,
    "kind": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__KIND,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__SORT,
    "status": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__STATUS,
  },
  "/api/v1/subnets/{netuid}/health/incidents": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_INCIDENTS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/health/percentiles": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_PERCENTILES__WINDOW,
  },
  "/api/v1/subnets/{netuid}/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/hyperparameters/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_HYPERPARAMETERS_HISTORY__FORMAT,
  },
  "/api/v1/subnets/{netuid}/identity-history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_IDENTITY_HISTORY__FORMAT,
  },
  "/api/v1/subnets/{netuid}/insider-score/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_INSIDER_SCORE_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/lifecycle": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_LIFECYCLE__FORMAT,
  },
  "/api/v1/subnets/{netuid}/metagraph": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__FORMAT,
    "validator_permit": QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__VALIDATOR_PERMIT,
  },
  "/api/v1/subnets/{netuid}/miner-fairness": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_MINER_FAIRNESS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/neurons/{uid}/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_NEURONS_BY_UID_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/ohlc": {
    "interval": QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL,
  },
  "/api/v1/subnets/{netuid}/owner-capture": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_OWNER_CAPTURE__WINDOW,
  },
  "/api/v1/subnets/{netuid}/performance/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/pool": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_POOL__WINDOW,
  },
  "/api/v1/subnets/{netuid}/prometheus": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_PROMETHEUS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/registrations": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_REGISTRATIONS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/revenue": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_REVENUE__WINDOW,
  },
  "/api/v1/subnets/{netuid}/serving": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_SERVING__WINDOW,
  },
  "/api/v1/subnets/{netuid}/stake-flow": {
    "direction": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__DIRECTION,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__WINDOW,
  },
  "/api/v1/subnets/{netuid}/stake-moves": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_MOVES__WINDOW,
  },
  "/api/v1/subnets/{netuid}/stake-quote": {
    "direction": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_QUOTE__DIRECTION,
  },
  "/api/v1/subnets/{netuid}/stake-transfers": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_TRANSFERS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/surfaces": {
    "auth_required": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__AUTH_REQUIRED,
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__FORMAT,
    "kind": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__KIND,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__ORDER,
    "public_safe": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__PUBLIC_SAFE,
    "rate_limited": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__RATE_LIMITED,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__SORT,
  },
  "/api/v1/subnets/{netuid}/swap-quote": {
    "direction": QUERY_ENUM_SUBNETS_BY_NETUID_SWAP_QUOTE__DIRECTION,
  },
  "/api/v1/subnets/{netuid}/trajectory": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__FORMAT,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__SORT,
  },
  "/api/v1/subnets/{netuid}/turnover": {
    "changes": QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__CHANGES,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__WINDOW,
  },
  "/api/v1/subnets/{netuid}/uptime": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__WINDOW,
  },
  "/api/v1/subnets/{netuid}/validator-economics/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATOR_ECONOMICS_HISTORY__WINDOW,
  },
  "/api/v1/subnets/{netuid}/validators": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATORS__FORMAT,
  },
  "/api/v1/subnets/{netuid}/weights": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/weights/setters": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS_SETTERS__WINDOW,
  },
  "/api/v1/subnets/{netuid}/yield": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_YIELD__FORMAT,
  },
  "/api/v1/subnets/{netuid}/yield/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__WINDOW,
  },
  "/api/v1/sudo": {
    "format": QUERY_ENUM_SUDO__FORMAT,
    "success": QUERY_ENUM_SUDO__SUCCESS,
  },
  "/api/v1/surfaces": {
    "auth_required": QUERY_ENUM_SURFACES__AUTH_REQUIRED,
    "format": QUERY_ENUM_SURFACES__FORMAT,
    "kind": QUERY_ENUM_SURFACES__KIND,
    "order": QUERY_ENUM_SURFACES__ORDER,
    "public_safe": QUERY_ENUM_SURFACES__PUBLIC_SAFE,
    "rate_limited": QUERY_ENUM_SURFACES__RATE_LIMITED,
    "sort": QUERY_ENUM_SURFACES__SORT,
  },
  "/api/v1/validators": {
    "format": QUERY_ENUM_VALIDATORS__FORMAT,
    "sort": QUERY_ENUM_VALIDATORS__SORT,
  },
  "/api/v1/validators/economics": {
    "sort": QUERY_ENUM_VALIDATORS_ECONOMICS__SORT,
  },
  "/api/v1/validators/{hotkey}/history": {
    "window": QUERY_ENUM_VALIDATORS_BY_HOTKEY_HISTORY__WINDOW,
  },
  "/api/v1/validators/{hotkey}/nominators": {
    "basis": QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__BASIS,
    "format": QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__FORMAT,
    "sort": QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__SORT,
    "window": QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__WINDOW,
  },
  "/api/v1/{network}/accounts/{ss58}/balance": {
    "network": QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_BALANCE__NETWORK,
  },
  "/api/v1/{network}/accounts/{ss58}/children": {
    "network": QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_CHILDREN__NETWORK,
  },
  "/api/v1/{network}/accounts/{ss58}/parents": {
    "network": QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_PARENTS__NETWORK,
  },
  "/api/v1/{network}/accounts/{ss58}/root-claim": {
    "network": QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_ROOT_CLAIM__NETWORK,
  },
  "/api/v1/{network}/blocks/summary": {
    "network": QUERY_ENUM_BY_NETWORK_BLOCKS_SUMMARY__NETWORK,
  },
  "/api/v1/{network}/chain/activity": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__WINDOW,
  },
  "/api/v1/{network}/chain/alpha-volume": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__NETWORK,
  },
  "/api/v1/{network}/chain/burn": {
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_BURN__NETWORK,
  },
  "/api/v1/{network}/chain/calls": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__FORMAT,
    "group_by": QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__GROUP_BY,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__WINDOW,
  },
  "/api/v1/{network}/chain/deregistrations": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__WINDOW,
  },
  "/api/v1/{network}/chain/fees": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_FEES__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_FEES__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_FEES__WINDOW,
  },
  "/api/v1/{network}/chain/prometheus": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__WINDOW,
  },
  "/api/v1/{network}/chain/registrations": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__WINDOW,
  },
  "/api/v1/{network}/chain/serving": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__WINDOW,
  },
  "/api/v1/{network}/chain/signers": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__NETWORK,
    "sort": QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__SORT,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__WINDOW,
  },
  "/api/v1/{network}/chain/stake-flow": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__WINDOW,
  },
  "/api/v1/{network}/chain/stake-moves": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__WINDOW,
  },
  "/api/v1/{network}/chain/stake-transfers": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__WINDOW,
  },
  "/api/v1/{network}/chain/transfer-pairs": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__NETWORK,
    "sort": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__SORT,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__WINDOW,
  },
  "/api/v1/{network}/chain/transfers": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__WINDOW,
  },
  "/api/v1/{network}/chain/weights": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__WINDOW,
  },
  "/api/v1/{network}/chain/weights/setters": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__WINDOW,
  },
  "/api/v1/{network}/coverage": {
    "network": QUERY_ENUM_BY_NETWORK_COVERAGE__NETWORK,
  },
  "/api/v1/{network}/crowdloans": {
    "network": QUERY_ENUM_BY_NETWORK_CROWDLOANS__NETWORK,
  },
  "/api/v1/{network}/crowdloans/{crowdloan_id}": {
    "network": QUERY_ENUM_BY_NETWORK_CROWDLOANS_BY_CROWDLOAN_ID__NETWORK,
  },
  "/api/v1/{network}/economics": {
    "format": QUERY_ENUM_BY_NETWORK_ECONOMICS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_ECONOMICS__NETWORK,
    "order": QUERY_ENUM_BY_NETWORK_ECONOMICS__ORDER,
    "registration_allowed": QUERY_ENUM_BY_NETWORK_ECONOMICS__REGISTRATION_ALLOWED,
    "sort": QUERY_ENUM_BY_NETWORK_ECONOMICS__SORT,
  },
  "/api/v1/{network}/evm/address/{h160}": {
    "network": QUERY_ENUM_BY_NETWORK_EVM_ADDRESS_BY_H160__NETWORK,
  },
  "/api/v1/{network}/network/parameters": {
    "network": QUERY_ENUM_BY_NETWORK_NETWORK_PARAMETERS__NETWORK,
  },
  "/api/v1/{network}/network/randomness": {
    "network": QUERY_ENUM_BY_NETWORK_NETWORK_RANDOMNESS__NETWORK,
  },
  "/api/v1/{network}/networks": {
    "network": QUERY_ENUM_BY_NETWORK_NETWORKS__NETWORK,
  },
  "/api/v1/{network}/search/resolve": {
    "network": QUERY_ENUM_BY_NETWORK_SEARCH_RESOLVE__NETWORK,
  },
  "/api/v1/{network}/subnets": {
    "coverage_level": QUERY_ENUM_BY_NETWORK_SUBNETS__COVERAGE_LEVEL,
    "curation_level": QUERY_ENUM_BY_NETWORK_SUBNETS__CURATION_LEVEL,
    "domain": QUERY_ENUM_BY_NETWORK_SUBNETS__DOMAIN,
    "format": QUERY_ENUM_BY_NETWORK_SUBNETS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_SUBNETS__NETWORK,
    "order": QUERY_ENUM_BY_NETWORK_SUBNETS__ORDER,
    "sort": QUERY_ENUM_BY_NETWORK_SUBNETS__SORT,
    "status": QUERY_ENUM_BY_NETWORK_SUBNETS__STATUS,
    "subnet_type": QUERY_ENUM_BY_NETWORK_SUBNETS__SUBNET_TYPE,
  },
  "/api/v1/{network}/subnets/{netuid}": {
    "network": QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID__NETWORK,
  },
  "/api/v1/{network}/subnets/{netuid}/burn": {
    "network": QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_BURN__NETWORK,
  },
  "/api/v1/{network}/subnets/{netuid}/lease": {
    "network": QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_LEASE__NETWORK,
  },
  "/api/v1/{network}/subnets/{netuid}/recycled": {
    "network": QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_RECYCLED__NETWORK,
  },
  "/api/v1/{network}/sudo/key": {
    "network": QUERY_ENUM_BY_NETWORK_SUDO_KEY__NETWORK,
  },
} as const;
