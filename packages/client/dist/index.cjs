'use strict';

// src/metagraphed-client.ts
var MetagraphedError = class extends Error {
  status;
  code;
  envelope;
  constructor(message, status, code, envelope) {
    super(message);
    this.name = "MetagraphedError";
    this.status = status;
    this.code = code;
    this.envelope = envelope;
  }
};
function isErrorEnvelope(body) {
  return typeof body === "object" && body !== null && body.ok === false;
}
function responseErrorCode(envelope) {
  switch (envelope?.meta?.catalog_paging?.reason) {
    case "catalog_changed":
      return "catalog_restart_required";
    case "catalog_budget_exceeded":
      return "catalog_budget_exceeded";
    case "catalog_unavailable":
      return "artifact_unavailable";
    default:
      return envelope?.error?.code;
  }
}
function nextPageCursor(page, query, state) {
  const body = page;
  const p = body?.meta?.pagination;
  if (query.page_snapshot === void 0) return p?.next_cursor;
  const fail = () => {
    throw new MetagraphedError(
      "Catalog page could not be verified. Restart results from the first page.",
      409,
      "catalog_restart_required"
    );
  };
  const rows = typeof p?.collection === "string" ? body?.data?.[p.collection] : void 0;
  const cursor = query.cursor === void 0 ? 0 : Number(query.cursor);
  if (!p || !Array.isArray(rows) || typeof p.snapshot !== "string" || !/^v1[.][0-9a-f]{64}$/.test(p.snapshot) || query.page_snapshot !== "start" && p.snapshot !== query.page_snapshot || !Number.isSafeInteger(cursor) || cursor < 0 || query.page_snapshot === "start" && cursor !== 0 || p.cursor !== cursor || p.returned !== rows.length || !Number.isSafeInteger(p.total) || state.total !== void 0 && p.total !== state.total || state.collection !== void 0 && p.collection !== state.collection) return fail();
  const total = p.total;
  const end = cursor + rows.length;
  if (total < end || (p.next_cursor === null ? end !== total : rows.length === 0 || p.next_cursor !== end || end >= total)) return fail();
  query.page_snapshot = p.snapshot;
  state.total = total;
  state.collection = p.collection;
  return p.next_cursor;
}
async function readJsonBody(response) {
  const text = await response.text();
  if (!text) {
    return void 0;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new MetagraphedError(
      `Response body was not valid JSON (status ${response.status})`,
      response.status
    );
  }
}
function resolveSignal(signal, timeoutMs) {
  if (signal) {
    return signal;
  }
  return timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : void 0;
}
async function metagraphedFetch(path, options = {}) {
  const {
    baseUrl = "https://api.metagraph.sh",
    pathParams,
    query,
    timeoutMs = 3e4,
    signal,
    ...init
  } = options;
  const resolvedPath = interpolatePath(
    String(path),
    pathParams
  );
  const url = new URL(resolvedPath, baseUrl);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== void 0 && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }
  const response = await fetch(url, {
    ...init,
    ...url.searchParams.has("page_snapshot") ? { cache: "no-store" } : {},
    method: "GET",
    headers: {
      accept: "application/json",
      ...init.headers || {}
    },
    signal: resolveSignal(signal, timeoutMs)
  });
  if (url.searchParams.has("page_snapshot") && response.status === 304)
    throw new MetagraphedError("Checked catalog requires a current response body. Restart results.", 304, "catalog_restart_required");
  const body = await readJsonBody(response);
  if (!response.ok) {
    const envelope = isErrorEnvelope(body) ? body : void 0;
    throw new MetagraphedError(
      envelope?.error?.message ?? `GET ${url.pathname} failed with status ${response.status}`,
      response.status,
      responseErrorCode(envelope),
      envelope
    );
  }
  return body;
}
async function* metagraphedPaginate(path, options = {}) {
  const baseQuery = {
    ...options.query
  };
  const state = {};
  let cursor = baseQuery.cursor;
  for (; ; ) {
    if (cursor !== void 0 && cursor !== null) {
      baseQuery.cursor = cursor;
    }
    const page = await metagraphedFetch(path, {
      ...options,
      query: baseQuery
    });
    const next = nextPageCursor(page, baseQuery, state);
    yield page;
    if (next === void 0 || next === null) {
      return;
    }
    cursor = next;
  }
}
async function metagraphedRpc(network, request, options = {}) {
  const {
    baseUrl = "https://api.metagraph.sh",
    timeoutMs = 3e4,
    signal,
    id = 1
  } = options;
  const url = new URL(`/rpc/v1/${encodeURIComponent(network)}`, baseUrl);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: request.method,
      params: request.params ?? []
    }),
    signal: resolveSignal(signal, timeoutMs)
  });
  const body = await readJsonBody(response);
  if (!response.ok) {
    const envelope = isErrorEnvelope(body) ? body : void 0;
    throw new MetagraphedError(
      envelope?.error?.message ?? `RPC ${request.method} failed with status ${response.status}`,
      response.status,
      responseErrorCode(envelope),
      envelope
    );
  }
  const rpcError = body?.error;
  if (rpcError) {
    throw new MetagraphedError(
      typeof rpcError.message === "string" ? rpcError.message : "JSON-RPC error",
      response.status,
      rpcError.code === void 0 || rpcError.code === null ? void 0 : String(rpcError.code)
    );
  }
  return body?.result;
}
function interpolatePath(path, params) {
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
    if (value === void 0 || value === null) {
      throw new Error(`Missing path parameter: ${key}`);
    }
    result += encodeURIComponent(String(value));
    i = close + 1;
  }
  return result;
}
var DEFAULT_CACHE_MAX_ENTRIES = 256;
function createLruEtagCache(maxEntries = DEFAULT_CACHE_MAX_ENTRIES) {
  const entries = /* @__PURE__ */ new Map();
  return {
    get(key) {
      const entry = entries.get(key);
      if (entry !== void 0) {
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
        if (oldest === void 0) {
          break;
        }
        entries.delete(oldest);
      }
    }
  };
}
var RETRYABLE_STATUSES = [429, 500, 502, 503, 504];
function resolveRetry(retry) {
  if (!retry) {
    return null;
  }
  const opts = typeof retry === "number" ? { retries: retry } : retry === true ? {} : retry;
  const retries = opts.retries ?? 2;
  if (retries <= 0) {
    return null;
  }
  return {
    retries,
    minDelayMs: opts.minDelayMs ?? 200,
    maxDelayMs: opts.maxDelayMs ?? 1e4,
    statuses: opts.statuses ?? RETRYABLE_STATUSES
  };
}
function retryDelayMs(response, attempt, retry) {
  const header = response ? response.headers.get("retry-after") : null;
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) {
      return Math.min(Math.max(0, seconds) * 1e3, retry.maxDelayMs);
    }
    const dateMs = Date.parse(header);
    if (Number.isFinite(dateMs)) {
      return Math.min(Math.max(0, dateMs - Date.now()), retry.maxDelayMs);
    }
  }
  const expo = Math.min(retry.minDelayMs * 2 ** attempt, retry.maxDelayMs);
  return Math.round(expo * (0.5 + Math.random() / 2));
}
function sleep(ms, signal) {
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
function buildRequestUrl(path, baseUrl, pathParams, query) {
  const url = new URL(interpolatePath(path, pathParams), baseUrl);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== void 0 && value !== null) {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}
function mergeRequestHeaders(clientHeaders, requestHeaders) {
  const merged = { accept: "application/json" };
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
function hashCacheKeyPart(value) {
  let high = 3735928559;
  let low = 1103547991;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    high = Math.imul(high ^ code, 2654435761);
    low = Math.imul(low ^ code, 1597334677);
  }
  high = Math.imul(high ^ high >>> 16, 2246822507) ^ Math.imul(low ^ low >>> 13, 3266489909);
  low = Math.imul(low ^ low >>> 16, 2246822507) ^ Math.imul(high ^ high >>> 13, 3266489909);
  return (low >>> 0).toString(16).padStart(8, "0") + (high >>> 0).toString(16).padStart(8, "0");
}
function buildEtagCacheKey(url, requestHeaders) {
  const headerKey = hashCacheKeyPart(
    Object.entries(requestHeaders).filter(([key]) => key !== "if-none-match").sort(([left], [right]) => left.localeCompare(right)).map(([key, value]) => key + ":" + value).join("\n")
  );
  return url.toString() + "\n" + headerKey;
}
function createMetagraphedClient(clientOptions = {}) {
  const baseUrl = clientOptions.baseUrl ?? "https://api.metagraph.sh";
  const fetchImpl = clientOptions.fetch ?? globalThis.fetch;
  const retry = resolveRetry(clientOptions.retry);
  const store = clientOptions.cache ? clientOptions.cache === true ? createLruEtagCache() : clientOptions.cache : null;
  async function request(path, options = {}) {
    const {
      baseUrl: requestBaseUrl,
      pathParams,
      query,
      timeoutMs = clientOptions.timeoutMs ?? 3e4,
      signal,
      headers,
      ...init
    } = options;
    const url = buildRequestUrl(
      String(path),
      requestBaseUrl ?? baseUrl,
      pathParams,
      query
    );
    const checked = url.searchParams.has("page_snapshot");
    let attempt = 0;
    let retriedUncachedNotModified = false;
    for (; ; ) {
      const requestHeaders = mergeRequestHeaders(clientOptions.headers, headers);
      const key = buildEtagCacheKey(url, requestHeaders);
      const cached = !checked && !retriedUncachedNotModified && store ? store.get(key) : void 0;
      if (cached) {
        requestHeaders["if-none-match"] = cached.etag;
      } else if (checked || retriedUncachedNotModified) {
        delete requestHeaders["if-none-match"];
        delete requestHeaders["if-modified-since"];
      }
      let response;
      try {
        response = await fetchImpl(url, {
          ...init,
          ...checked ? { cache: "no-store" } : {},
          method: "GET",
          headers: requestHeaders,
          signal: resolveSignal(signal, timeoutMs)
        });
      } catch (error) {
        if (signal && signal.aborted) {
          throw error;
        }
        if (!checked && retry && attempt < retry.retries) {
          await sleep(retryDelayMs(void 0, attempt, retry), signal);
          attempt += 1;
          continue;
        }
        throw error;
      }
      if (response.status === 304) {
        if (checked) throw new MetagraphedError(
          "Checked catalog requires a current response body. Restart results.",
          304,
          "catalog_restart_required"
        );
        if (cached) {
          return cached.body;
        }
        if (retriedUncachedNotModified) {
          throw new MetagraphedError(
            "GET " + url.pathname + " returned 304 without a cached response",
            response.status
          );
        }
        retriedUncachedNotModified = true;
        continue;
      }
      if (!checked && retry && retry.statuses.includes(response.status) && attempt < retry.retries) {
        await sleep(retryDelayMs(response, attempt, retry), signal);
        attempt += 1;
        continue;
      }
      const body = await readJsonBody(response);
      if (!response.ok) {
        const envelope = isErrorEnvelope(body) ? body : void 0;
        throw new MetagraphedError(
          envelope?.error?.message ?? "GET " + url.pathname + " failed with status " + response.status,
          response.status,
          responseErrorCode(envelope),
          envelope
        );
      }
      if (!checked && store) {
        const etag = response.headers.get("etag");
        if (etag) {
          store.set(key, { etag, body });
        }
      }
      return body;
    }
  }
  async function* paginate(path, options = {}) {
    const baseQuery = {
      ...options.query
    };
    const state = {};
    let cursor = baseQuery.cursor;
    for (; ; ) {
      if (cursor !== void 0 && cursor !== null) {
        baseQuery.cursor = cursor;
      }
      const page = await request(path, {
        ...options,
        query: baseQuery
      });
      const next = nextPageCursor(page, baseQuery, state);
      yield page;
      if (next === void 0 || next === null) {
        return;
      }
      cursor = next;
    }
  }
  async function fetchAll(path, options = {}) {
    const items = [];
    for await (const page of paginate(path, options)) {
      const data = page.data;
      if (Array.isArray(data)) {
        items.push(...data);
        continue;
      }
      if (typeof data !== "object" || data === null) {
        continue;
      }
      const record = data;
      const collection = page.meta?.pagination?.collection;
      if (typeof collection === "string" && Array.isArray(record[collection])) {
        items.push(...record[collection]);
        continue;
      }
      const arrays = Object.values(record).filter(
        (value) => Array.isArray(value)
      );
      if (arrays.length === 1) {
        items.push(...arrays[0]);
      }
    }
    return items;
  }
  function rpc(network, rpcRequest, options = {}) {
    return metagraphedRpc(network, rpcRequest, { baseUrl, ...options });
  }
  return {
    request,
    paginate,
    fetchAll,
    rpc,
    subnets: (query, options) => request("/api/v1/subnets", { ...options, query }),
    getSubnet: (netuid, options) => request("/api/v1/subnets/{netuid}", {
      ...options,
      pathParams: { netuid }
    }),
    providers: (query, options) => request("/api/v1/providers", { ...options, query }),
    getProvider: (slug, options) => request("/api/v1/providers/{slug}", {
      ...options,
      pathParams: { slug }
    }),
    surfaces: (query, options) => request("/api/v1/surfaces", { ...options, query }),
    endpoints: (query, options) => request("/api/v1/endpoints", { ...options, query }),
    candidates: (query, options) => request("/api/v1/candidates", { ...options, query }),
    profiles: (query, options) => request("/api/v1/profiles", { ...options, query }),
    health: (options) => request("/api/v1/health", { ...options })
  };
}
var QUERY_ENUM_ACCOUNTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_ACCOUNTS__SORT = ["total_stake", "total_emission", "subnet_count", "uid_count", "validator_count", "stake_dominance", "last_active"];
var QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__SORT = ["total_tao", "free_tao", "delegated_tao", "net_flow_7d", "net_flow_30d", "net_flow_90d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_AXON_REMOVALS__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_BALANCE_HISTORY__WINDOW = ["30d", "90d", "180d", "365d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_COUNTERPARTIES__FORMAT = ["json", "csv"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_DEREGISTRATIONS__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_EVENTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_EXTRINSICS__FORMAT = ["json", "csv"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_HISTORY__FORMAT = ["json", "csv"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_IDENTITY_HISTORY__FORMAT = ["json", "csv"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_PERFORMANCE__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_PROMETHEUS__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_REGISTRATIONS__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_RELATIONS__FAMILY = ["identity", "proxy", "multisig", "key_swap", "evm", "liquidity", "limit_order", "lease", "crowdloan", "gamma", "hashed_account", "safe_mode", "contract", "stake"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_SERVING__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__DIRECTION = ["all", "in", "out"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_MOVES__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_SUBNETS_BY_NETUID_HISTORY__WINDOW = ["7d", "30d", "90d", "1y", "all"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__DIRECTION = ["all", "sent", "received"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_ACCOUNTS_BY_SS58_WEIGHT_SETTERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_AGENT_CATALOG__ORDER = ["asc", "desc"];
var QUERY_ENUM_AGENT_CATALOG__SORT = ["netuid", "callable_count", "completeness_score", "example_count"];
var QUERY_ENUM_BLOCKS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BLOCKS_BY_REF_EVENTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BLOCKS_BY_REF_EXTRINSICS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CANDIDATES__CONFIDENCE = ["low", "medium", "high"];
var QUERY_ENUM_CANDIDATES__FORMAT = ["json", "csv"];
var QUERY_ENUM_CANDIDATES__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_CANDIDATES__ORDER = ["asc", "desc"];
var QUERY_ENUM_CANDIDATES__SORT = ["confidence", "id", "kind", "name", "netuid", "provider", "state"];
var QUERY_ENUM_CANDIDATES__STATE = ["schema-invalid", "schema-valid", "maintainer-review", "verified", "stale", "rejected"];
var QUERY_ENUM_CHAIN_EVENTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_ACTIVITY__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_ACTIVITY__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_ALPHA_VOLUME__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_AXON_REMOVALS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_AXON_REMOVALS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_BASKETS_RETURNS__RANK_BY = ["root_staker_return", "staker_return", "display_price_return"];
var QUERY_ENUM_CHAIN_BASKETS_RETURNS__WINDOW = ["1d", "7d", "30d"];
var QUERY_ENUM_CHAIN_CALLS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_CALLS__GROUP_BY = ["module", "module_function"];
var QUERY_ENUM_CHAIN_CALLS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_CONCENTRATION_HISTORY__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__LENS = ["emission", "stake", "entity_emission", "entity_stake", "validator_stake"];
var QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__ORDER = ["asc", "desc"];
var QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__SORT = ["nakamoto_coefficient", "gini", "holders", "top_1pct_share", "total", "netuid"];
var QUERY_ENUM_CHAIN_DELEGATION_RETURNS__WINDOW = ["1d", "7d", "30d", "90d"];
var QUERY_ENUM_CHAIN_DEREGISTRATIONS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_DEREGISTRATIONS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_ECONOMICS__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_CHAIN_EMISSION_PIPELINE__ORDER = ["asc", "desc"];
var QUERY_ENUM_CHAIN_EMISSION_PIPELINE__SORT = ["final_share", "emission_share", "weighted_share", "gated_share", "gate_delta", "distance_to_bar", "tao_in_emission", "excess_tao", "tao_total", "liquidity_fraction", "miner_burned", "netuid"];
var QUERY_ENUM_CHAIN_FEES__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_FEES__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__KIND = ["param", "subnet", "flow"];
var QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__PARAM = ["emission_gate_bar", "emission_bar_quantile", "emission_gate_exponent", "emission_bar_rank", "price_gate_enabled", "flow_gate_enabled", "flow_price_maturity_lambda", "block_emission_halvings"];
var QUERY_ENUM_CHAIN_HOLDERS__SORT = ["top1_share", "top5_share", "top10_share", "top20_share", "holder_count", "total_alpha"];
var QUERY_ENUM_CHAIN_PROMETHEUS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_PROMETHEUS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_REGISTRATIONS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_REGISTRATIONS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_REVENUE_COVERAGE__WINDOW = ["1d", "7d", "30d"];
var QUERY_ENUM_CHAIN_SERVING__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_SERVING__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_SIGNERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_SIGNERS__SORT = ["tx_count", "total_fee_tao"];
var QUERY_ENUM_CHAIN_SIGNERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_STAKE_FLOW__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_STAKE_FLOW__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_STAKE_MOVES__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_STAKE_MOVES__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_STAKE_TRANSFERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_STAKE_TRANSFERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_STREAM__TOPICS = ["blocks", "extrinsics", "chain_events", "account_events"];
var QUERY_ENUM_CHAIN_SUBNET_CHANGES__KIND = ["registered", "deregistered", "owner_changed", "token_changed", "identity_changed"];
var QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__WINDOW = ["7d", "30d", "90d", "1y", "all"];
var QUERY_ENUM_CHAIN_SUBNET_SCREENER__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_SUBNET_SCREENER__ORDER = ["asc", "desc"];
var QUERY_ENUM_CHAIN_SUBNET_SCREENER__SORT = ["netuid", "alpha_price_tao", "price_return_tao", "price_return_usd", "max_drawdown", "volatility", "downside_deviation", "delegation_alpha_return", "delegation_tao_return", "delegation_usd_return", "delegation_coverage", "net_flow_tao", "flow_acceleration_tao", "volume_tao", "turnover", "pool_tao", "exit_price_impact", "exit_cost", "tao_emission_share", "tao_emission_per_day", "alpha_supply_growth", "alpha_burned", "alpha_recycled", "miner_burned_fraction", "owner_cut_alpha", "owner_emission_share", "validators", "validator_hhi", "validator_hhi_change", "top_validator_share", "registration_age_days", "owner_changes", "deregistration_rank", "immunity_days_left", "days_since_push", "commits_13w", "endpoints_probed", "endpoints_ok_share"];
var QUERY_ENUM_CHAIN_SUBNET_SCREENER__WINDOW = ["1d", "7d", "30d", "90d"];
var QUERY_ENUM_CHAIN_TRANSFER_PAIRS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_TRANSFER_PAIRS__SORT = ["volume", "count"];
var QUERY_ENUM_CHAIN_TRANSFER_PAIRS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_TRANSFERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_TRANSFERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_TURNOVER__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_TURNOVER__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_CHAIN_WEIGHTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_WEIGHTS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_CONTRACTS__ORDER = ["asc", "desc"];
var QUERY_ENUM_CONTRACTS__SORT = ["id", "path", "contract_version"];
var QUERY_ENUM_COVERAGE_DEPTH__AGENT_STATUS = ["callable", "base-layer", "candidate", "needs-evidence", "blocked"];
var QUERY_ENUM_COVERAGE_DEPTH__BLOCKER_LEVEL = ["none", "hard-blocked", "needs-review", "missing-data"];
var QUERY_ENUM_COVERAGE_DEPTH__FORMAT = ["json", "csv"];
var QUERY_ENUM_COVERAGE_DEPTH__ORDER = ["asc", "desc"];
var QUERY_ENUM_COVERAGE_DEPTH__SORT = ["agent_status", "blocker_level", "name", "netuid", "priority_score", "score", "tier"];
var QUERY_ENUM_COVERAGE_DEPTH__TIER = ["agent-ready", "machine-usable", "candidate-review", "needs-evidence", "hard-blocked", "missing-interface"];
var QUERY_ENUM_CURATION__COVERAGE_LEVEL = ["native-only", "manifested", "probed"];
var QUERY_ENUM_CURATION__CURATION_LEVEL = ["native", "candidate-discovered", "community-seeded", "machine-verified", "maintainer-reviewed", "adapter-backed"];
var QUERY_ENUM_CURATION__ORDER = ["asc", "desc"];
var QUERY_ENUM_CURATION__SORT = ["coverage_level", "curation_level", "name", "netuid"];
var QUERY_ENUM_DOMAINS_BY_TAG_SUMMARY__TAG = ["agents", "compute", "data", "finance", "inference", "media", "prediction", "privacy", "robotics", "science", "search", "security", "storage", "training"];
var QUERY_ENUM_ECONOMICS__FORMAT = ["json", "csv"];
var QUERY_ENUM_ECONOMICS__ORDER = ["asc", "desc"];
var QUERY_ENUM_ECONOMICS__REGISTRATION_ALLOWED = ["true", "false"];
var QUERY_ENUM_ECONOMICS__SORT = ["alpha_fdv_tao", "alpha_market_cap_tao", "alpha_price_change_1d", "alpha_price_change_1h", "alpha_price_change_1m", "alpha_price_change_7d", "alpha_price_tao", "block", "emission_share", "max_stake_alpha", "max_uids", "max_validators", "miner_count", "miner_readiness", "name", "netuid", "open_slots", "registration_cost_tao", "subnet_volume_tao", "total_stake_alpha", "validator_count"];
var QUERY_ENUM_ECONOMICS_TRENDS__FORMAT = ["json", "csv"];
var QUERY_ENUM_ECONOMICS_TRENDS__WINDOW = ["7d", "30d", "90d", "1y", "all"];
var QUERY_ENUM_ENDPOINT_INCIDENTS__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_ENDPOINT_INCIDENTS__ORDER = ["asc", "desc"];
var QUERY_ENUM_ENDPOINT_INCIDENTS__SEVERITY = ["critical", "warning", "info"];
var QUERY_ENUM_ENDPOINT_INCIDENTS__SORT = ["detected_at", "endpoint_id", "kind", "last_checked", "netuid", "provider", "severity", "state", "status"];
var QUERY_ENUM_ENDPOINT_INCIDENTS__STATE = ["active", "resolved"];
var QUERY_ENUM_ENDPOINT_INCIDENTS__STATUS = ["ok", "degraded", "failed", "unknown"];
var QUERY_ENUM_ENDPOINT_POOLS__KIND = ["subtensor-rpc", "subtensor-wss", "archive"];
var QUERY_ENUM_ENDPOINT_POOLS__ORDER = ["asc", "desc"];
var QUERY_ENUM_ENDPOINT_POOLS__SORT = ["eligible_count", "endpoint_count", "id", "kind"];
var QUERY_ENUM_ENDPOINTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_ENDPOINTS__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_ENDPOINTS__KNOWN_STATUS = ["true", "false"];
var QUERY_ENUM_ENDPOINTS__LAYER = ["bittensor-base", "data-provider", "docs-provider", "subnet-app"];
var QUERY_ENUM_ENDPOINTS__ORDER = ["asc", "desc"];
var QUERY_ENUM_ENDPOINTS__POOL_ELIGIBLE = ["true", "false"];
var QUERY_ENUM_ENDPOINTS__PUBLICATION_STATE = ["candidate", "verified", "monitored", "pool-eligible", "disabled", "rejected"];
var QUERY_ENUM_ENDPOINTS__SORT = ["kind", "last_checked", "latency_ms", "layer", "netuid", "pool_eligible", "provider", "publication_state", "score", "status"];
var QUERY_ENUM_ENDPOINTS__STATUS = ["ok", "degraded", "failed", "unknown"];
var QUERY_ENUM_EVIDENCE__ORDER = ["asc", "desc"];
var QUERY_ENUM_EVIDENCE__SORT = ["claim", "source_url", "subject", "verified_at"];
var QUERY_ENUM_EXTRINSICS__FORMAT = ["json", "csv"];
var QUERY_ENUM_EXTRINSICS__SUCCESS = ["true", "false"];
var QUERY_ENUM_FIXTURES__ORDER = ["asc", "desc"];
var QUERY_ENUM_FIXTURES__SORT = ["captured_at", "netuid", "surface_id"];
var QUERY_ENUM_GAPS__COVERAGE_LEVEL = ["native-only", "manifested", "probed"];
var QUERY_ENUM_GAPS__CURATION_LEVEL = ["native", "candidate-discovered", "community-seeded", "machine-verified", "maintainer-reviewed", "adapter-backed"];
var QUERY_ENUM_GAPS__ORDER = ["asc", "desc"];
var QUERY_ENUM_GAPS__SORT = ["coverage_level", "curation_level", "gap_count", "name", "netuid"];
var QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__FORMAT = ["json", "csv"];
var QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__SUCCESS = ["true", "false"];
var QUERY_ENUM_HEALTH__ORDER = ["asc", "desc"];
var QUERY_ENUM_HEALTH__SORT = ["avg_latency_ms", "degraded_count", "failed_count", "last_checked", "last_ok", "name", "netuid", "ok_count", "status", "surface_count", "unknown_count"];
var QUERY_ENUM_HEALTH__STATUS = ["ok", "degraded", "failed", "unknown"];
var QUERY_ENUM_HEALTH_FAILURE_REASONS__WINDOW = ["7d", "30d", "90d", "180d"];
var QUERY_ENUM_HEALTH_HISTORY_BY_DATE__CLASSIFICATION = ["auth-required", "content-mismatch", "dead", "live", "rate-limited", "redirected", "timeout", "transient", "unsupported", "unsafe", "wrong-chain"];
var QUERY_ENUM_HEALTH_HISTORY_BY_DATE__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_HEALTH_HISTORY_BY_DATE__ORDER = ["asc", "desc"];
var QUERY_ENUM_HEALTH_HISTORY_BY_DATE__SORT = ["classification", "kind", "last_checked", "last_ok", "latency_ms", "netuid", "provider", "status", "status_code", "surface_id", "verified_at"];
var QUERY_ENUM_HEALTH_HISTORY_BY_DATE__STATUS = ["ok", "degraded", "failed", "unknown"];
var QUERY_ENUM_HEALTH_TRENDS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_INCIDENTS__ORDER = ["asc", "desc"];
var QUERY_ENUM_INCIDENTS__SORT = ["downtime_ms", "incident_count", "netuid", "surface_id"];
var QUERY_ENUM_INCIDENTS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_NETWORK_TAO_USD__WINDOW = ["1h", "24h", "7d", "30d"];
var QUERY_ENUM_PROFILES__CONFIDENCE = ["low", "medium", "high"];
var QUERY_ENUM_PROFILES__CURATION_LEVEL = ["native", "candidate-discovered", "community-seeded", "machine-verified", "maintainer-reviewed", "adapter-backed"];
var QUERY_ENUM_PROFILES__FORMAT = ["json", "csv"];
var QUERY_ENUM_PROFILES__ORDER = ["asc", "desc"];
var QUERY_ENUM_PROFILES__PROFILE_LEVEL = ["directory-only", "identity-partial", "identity-complete", "operational", "adapter-backed"];
var QUERY_ENUM_PROFILES__SORT = ["candidate_count", "completeness_score", "curation_level", "interface_count", "missing_critical_count", "name", "netuid", "operational_interface_count", "profile_level", "review_state"];
var QUERY_ENUM_PROFILES__SUBNET_TYPE = ["root", "application"];
var QUERY_ENUM_PROVIDERS__AUTHORITY = ["community", "official", "provider-claimed", "registry-observed"];
var QUERY_ENUM_PROVIDERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_PROVIDERS__KIND = ["data-provider", "docs-provider", "infrastructure-provider", "registry", "subnet-team"];
var QUERY_ENUM_PROVIDERS__ORDER = ["asc", "desc"];
var QUERY_ENUM_PROVIDERS__SORT = ["authority", "id", "kind", "name"];
var QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KNOWN_STATUS = ["true", "false"];
var QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__LAYER = ["bittensor-base", "data-provider", "docs-provider", "subnet-app"];
var QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__ORDER = ["asc", "desc"];
var QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__POOL_ELIGIBLE = ["true", "false"];
var QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__PUBLICATION_STATE = ["candidate", "verified", "monitored", "pool-eligible", "disabled", "rejected"];
var QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__SORT = ["kind", "last_checked", "latency_ms", "layer", "netuid", "pool_eligible", "provider", "publication_state", "score", "status"];
var QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__STATUS = ["ok", "degraded", "failed", "unknown"];
var QUERY_ENUM_REGISTRY_LEADERBOARDS__BOARD = ["healthiest", "fastest-rpc", "most-complete", "most-enriched", "fastest-growing", "most-reliable", "open-slots", "cheapest-registration", "highest-emission", "validator-headroom", "biggest-alpha-gain-1d", "biggest-alpha-gain-7d"];
var QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CANDIDATE_API_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CURATION_LEVEL = ["native", "candidate-discovered", "community-seeded", "machine-verified", "maintainer-reviewed", "adapter-backed"];
var QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__FORMAT = ["json", "csv"];
var QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__OPERATIONAL_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__ORDER = ["asc", "desc"];
var QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__RECOMMENDED_ADAPTER_KIND = ["custom-adapter", "data-artifact-adapter", "generic-openapi-or-custom", "stream-adapter"];
var QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__SORT = ["candidate_api_count", "candidate_api_kinds", "curation_level", "name", "netuid", "operational_kinds", "operational_surface_count", "priority_score", "recommended_adapter_kind"];
var QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__DIRECT_SUBMISSION_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__EVIDENCE_ACTION = ["submit-new-evidence", "verify-existing-evidence", "replace-stale-evidence", "review-existing-evidence", "maintainer-review-existing-evidence", "monitor"];
var QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__LANE = ["direct-submission", "maintainer-review", "adapter-candidate", "monitoring-followup", "baseline-monitoring"];
var QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__MISSING_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__ORDER = ["asc", "desc"];
var QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__SORT = ["evidence_action", "lane", "name", "netuid", "priority_score"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__CURATION_LEVEL = ["native", "candidate-discovered", "community-seeded", "machine-verified", "maintainer-reviewed", "adapter-backed"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__DIRECT_SUBMISSION_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__EVIDENCE_ACTION = ["submit-new-evidence", "verify-existing-evidence", "replace-stale-evidence", "review-existing-evidence", "maintainer-review-existing-evidence", "monitor"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__FORMAT = ["json", "csv"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__IDENTITY_LEVEL = ["none", "directory", "partial", "complete"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__LANE = ["direct-submission", "maintainer-review", "adapter-candidate", "monitoring-followup", "baseline-monitoring"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MANUAL_REVIEW_REQUIRED = ["true", "false"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MISSING_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__ORDER = ["asc", "desc"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__PROFILE_LEVEL = ["directory-only", "identity-partial", "identity-complete", "operational", "adapter-backed"];
var QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__SORT = ["adapter_score", "candidate_count", "completeness_score", "curation_level", "endpoint_count", "evidence_action", "identity_level", "identity_surface_count", "lane", "name", "netuid", "operational_interface_count", "priority_score", "profile_level", "review_state", "stale_candidate_count", "surface_count", "verified_candidate_count"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__AUTO_REVIEW_CANDIDATE = ["true", "false"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__EVIDENCE_ACTION = ["submit-new-evidence", "verify-existing-evidence", "replace-stale-evidence", "review-existing-evidence", "maintainer-review-existing-evidence", "monitor"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__IDENTITY_LEVEL = ["none", "directory", "partial", "complete"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__LANE = ["direct-submission", "maintainer-review", "adapter-candidate", "monitoring-followup", "baseline-monitoring"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MANUAL_REVIEW_REQUIRED = ["true", "false"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MISSING_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__ORDER = ["asc", "desc"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__PROFILE_LEVEL = ["directory-only", "identity-partial", "identity-complete", "operational", "adapter-backed"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SORT = ["auto_review_candidate", "evidence_action", "identity_level", "kind", "lane", "manual_review_required", "name", "netuid", "priority_score", "profile_level", "submission_route", "target_action", "target_type"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SUBMISSION_ROUTE = ["direct-candidate-pr", "adapter-request", "maintainer-review", "status-report"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_ACTION = ["submit-new-candidate", "replace-stale-candidate", "verify-existing-candidate", "review-existing-candidate", "adapter-review", "maintainer-review", "monitoring-followup"];
var QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_TYPE = ["surface-candidate", "adapter-review", "maintainer-review", "monitoring-followup"];
var QUERY_ENUM_REVIEW_GAPS__CURATION_LEVEL = ["native", "candidate-discovered", "community-seeded", "machine-verified", "maintainer-reviewed", "adapter-backed"];
var QUERY_ENUM_REVIEW_GAPS__FORMAT = ["json", "csv"];
var QUERY_ENUM_REVIEW_GAPS__MISSING_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_GAPS__ORDER = ["asc", "desc"];
var QUERY_ENUM_REVIEW_GAPS__SORT = ["candidate_count", "curation_level", "missing_kinds", "name", "netuid", "priority_score", "surface_count", "verified_candidate_count"];
var QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__CONFIDENCE = ["low", "medium", "high"];
var QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__FORMAT = ["json", "csv"];
var QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_LEVEL = ["none", "directory", "partial", "complete"];
var QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_PROMOTION_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__NATIVE_NAME_QUALITY = ["chain", "placeholder", "empty"];
var QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__ORDER = ["asc", "desc"];
var QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__PROFILE_LEVEL = ["directory-only", "identity-partial", "identity-complete", "operational", "adapter-backed"];
var QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__SORT = ["candidate_count", "completeness_score", "identity_level", "identity_promotion_kind_count", "identity_surface_count", "live_identity_candidate_kind_count", "missing_critical_count", "name", "native_identity_signal_count", "native_name_quality", "netuid", "priority_score", "profile_level", "stale_identity_candidate_kind_count"];
var QUERY_ENUM_RPC_ENDPOINTS__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_RPC_ENDPOINTS__KNOWN_STATUS = ["true", "false"];
var QUERY_ENUM_RPC_ENDPOINTS__LAYER = ["bittensor-base", "data-provider", "docs-provider", "subnet-app"];
var QUERY_ENUM_RPC_ENDPOINTS__ORDER = ["asc", "desc"];
var QUERY_ENUM_RPC_ENDPOINTS__POOL_ELIGIBLE = ["true", "false"];
var QUERY_ENUM_RPC_ENDPOINTS__PUBLICATION_STATE = ["candidate", "verified", "monitored", "pool-eligible", "disabled", "rejected"];
var QUERY_ENUM_RPC_ENDPOINTS__SORT = ["kind", "last_checked", "latency_ms", "layer", "netuid", "pool_eligible", "provider", "publication_state", "score", "status"];
var QUERY_ENUM_RPC_ENDPOINTS__STATUS = ["ok", "degraded", "failed", "unknown"];
var QUERY_ENUM_RPC_POOLS__KIND = ["subtensor-rpc", "subtensor-wss", "archive"];
var QUERY_ENUM_RPC_POOLS__ORDER = ["asc", "desc"];
var QUERY_ENUM_RPC_POOLS__SORT = ["eligible_count", "endpoint_count", "id", "kind"];
var QUERY_ENUM_RPC_USAGE__WINDOW = ["7d", "30d"];
var QUERY_ENUM_RUNTIME__FORMAT = ["json", "csv"];
var QUERY_ENUM_SEARCH__ORDER = ["asc", "desc"];
var QUERY_ENUM_SEARCH__SORT = ["netuid", "slug", "title", "type"];
var QUERY_ENUM_SEARCH__TYPE = ["subnet", "surface", "provider"];
var QUERY_ENUM_SEARCH_INDEX__ORDER = ["asc", "desc"];
var QUERY_ENUM_SEARCH_INDEX__SORT = ["netuid", "slug", "title", "type"];
var QUERY_ENUM_SEARCH_INDEX__TYPE = ["subnet", "surface", "provider"];
var QUERY_ENUM_SEARCH_SEMANTIC__TYPE = ["subnet", "surface", "provider"];
var QUERY_ENUM_SOURCE_SNAPSHOTS__ORDER = ["asc", "desc"];
var QUERY_ENUM_SOURCE_SNAPSHOTS__SORT = ["id", "kind", "path", "record_count"];
var QUERY_ENUM_SUBNETS__COVERAGE_LEVEL = ["native-only", "manifested", "probed"];
var QUERY_ENUM_SUBNETS__CURATION_LEVEL = ["native", "candidate-discovered", "community-seeded", "machine-verified", "maintainer-reviewed", "adapter-backed"];
var QUERY_ENUM_SUBNETS__DOMAIN = ["agents", "compute", "data", "finance", "inference", "media", "prediction", "privacy", "robotics", "science", "search", "security", "storage", "training"];
var QUERY_ENUM_SUBNETS__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS__ORDER = ["asc", "desc"];
var QUERY_ENUM_SUBNETS__SORT = ["block", "candidate_count", "coverage_level", "curation_level", "integration_readiness", "mechanism_count", "name", "netuid", "participant_count", "probed_surface_count", "status", "subnet_type", "surface_count", "tempo"];
var QUERY_ENUM_SUBNETS__STATUS = ["active", "inactive"];
var QUERY_ENUM_SUBNETS__SUBNET_TYPE = ["root", "application"];
var QUERY_ENUM_SUBNETS_MOVERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_MOVERS__SORT = ["stake", "emission", "validators", "neurons"];
var QUERY_ENUM_SUBNETS_MOVERS__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_AXON_REMOVALS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__SERIES = ["timed", "metagraph"];
var QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__WINDOW = ["24h", "7d", "30d", "90d", "all"];
var QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__CONFIDENCE = ["low", "medium", "high"];
var QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__ORDER = ["asc", "desc"];
var QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__SORT = ["confidence", "id", "kind", "name", "netuid", "provider", "state"];
var QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__STATE = ["schema-invalid", "schema-valid", "maintainer-review", "verified", "stale", "rejected"];
var QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATION_RANKING_HISTORY__WINDOW = ["7d", "30d", "90d", "180d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATIONS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_PIPELINE_HISTORY__WINDOW = ["7d", "30d", "90d", "180d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_RECIPIENTS__WINDOW = ["1d", "7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KNOWN_STATUS = ["true", "false"];
var QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__LAYER = ["bittensor-base", "data-provider", "docs-provider", "subnet-app"];
var QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__ORDER = ["asc", "desc"];
var QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__POOL_ELIGIBLE = ["true", "false"];
var QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__PUBLICATION_STATE = ["candidate", "verified", "monitored", "pool-eligible", "disabled", "rejected"];
var QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__SORT = ["kind", "last_checked", "latency_ms", "layer", "netuid", "pool_eligible", "provider", "publication_state", "score", "status"];
var QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__STATUS = ["ok", "degraded", "failed", "unknown"];
var QUERY_ENUM_SUBNETS_BY_NETUID_EVENT_SUMMARY__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_EVENTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__ORDER = ["asc", "desc"];
var QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__SORT = ["claim", "source_url", "subject", "verified_at"];
var QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__CURATION_LEVEL = ["native", "candidate-discovered", "community-seeded", "machine-verified", "maintainer-reviewed", "adapter-backed"];
var QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__MISSING_KINDS = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__ORDER = ["asc", "desc"];
var QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__SORT = ["candidate_count", "curation_level", "missing_kinds", "name", "netuid", "priority_score", "surface_count", "verified_candidate_count"];
var QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__CLASSIFICATION = ["auth-required", "content-mismatch", "dead", "live", "rate-limited", "redirected", "timeout", "transient", "unsupported", "unsafe", "wrong-chain"];
var QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__ORDER = ["asc", "desc"];
var QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__SORT = ["classification", "kind", "last_checked", "last_ok", "latency_ms", "netuid", "provider", "status", "status_code", "surface_id", "verified_at"];
var QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__STATUS = ["ok", "degraded", "failed", "unknown"];
var QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_INCIDENTS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_PERCENTILES__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_HISTORY__WINDOW = ["7d", "30d", "90d", "1y", "all"];
var QUERY_ENUM_SUBNETS_BY_NETUID_HYPERPARAMETERS_HISTORY__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_IDENTITY_HISTORY__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_INSIDER_SCORE_HISTORY__WINDOW = ["30d", "90d", "180d", "365d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_LIFECYCLE__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__VALIDATOR_PERMIT = ["true"];
var QUERY_ENUM_SUBNETS_BY_NETUID_MINER_FAIRNESS__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_NEURONS_BY_UID_HISTORY__WINDOW = ["7d", "30d", "90d", "1y", "all"];
var QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL = ["5m", "15m", "1h", "4h", "1d", "1w"];
var QUERY_ENUM_SUBNETS_BY_NETUID_OWNER_CAPTURE__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_POOL__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_PROMETHEUS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_REGISTRATIONS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_REVENUE__WINDOW = ["1d", "7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_SERVING__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__DIRECTION = ["all", "in", "out"];
var QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_MOVES__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_QUOTE__DIRECTION = ["stake", "unstake"];
var QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_TRANSFERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__AUTH_REQUIRED = ["true", "false"];
var QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__ORDER = ["asc", "desc"];
var QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__PUBLIC_SAFE = ["true", "false"];
var QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__RATE_LIMITED = ["true", "false"];
var QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__SORT = ["id", "kind", "name", "netuid", "provider"];
var QUERY_ENUM_SUBNETS_BY_NETUID_SWAP_QUOTE__DIRECTION = ["tao_for_alpha", "alpha_for_tao"];
var QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__ORDER = ["asc", "desc"];
var QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__SORT = ["date", "completeness_score", "surface_count", "endpoint_count"];
var QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__CHANGES = ["true", "false"];
var QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__WINDOW = ["7d", "30d", "90d", "1y", "all"];
var QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__WINDOW = ["90d", "1y"];
var QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATOR_ECONOMICS_HISTORY__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATORS__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS_SETTERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_SUBNETS_BY_NETUID_YIELD__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_SUDO__FORMAT = ["json", "csv"];
var QUERY_ENUM_SUDO__SUCCESS = ["true", "false"];
var QUERY_ENUM_SURFACES__AUTH_REQUIRED = ["true", "false"];
var QUERY_ENUM_SURFACES__FORMAT = ["json", "csv"];
var QUERY_ENUM_SURFACES__KIND = ["archive", "dashboard", "data-artifact", "docs", "example", "openapi", "repo-registry", "sdk", "source-repo", "sse", "subnet-api", "subtensor-rpc", "subtensor-wss", "website"];
var QUERY_ENUM_SURFACES__ORDER = ["asc", "desc"];
var QUERY_ENUM_SURFACES__PUBLIC_SAFE = ["true", "false"];
var QUERY_ENUM_SURFACES__RATE_LIMITED = ["true", "false"];
var QUERY_ENUM_SURFACES__SORT = ["id", "kind", "name", "netuid", "provider"];
var QUERY_ENUM_VALIDATORS__FORMAT = ["json", "csv"];
var QUERY_ENUM_VALIDATORS__SORT = ["avg_validator_trust", "max_validator_trust", "stake_dominance", "subnet_count", "total_emission", "total_stake", "uid_count"];
var QUERY_ENUM_VALIDATORS_ECONOMICS__SORT = ["earning_floor_cost_tao", "permit_floor_cost_tao", "permit_to_earning_multiple", "tao_inflow_per_day", "validator_headroom"];
var QUERY_ENUM_VALIDATORS_BY_HOTKEY_HISTORY__WINDOW = ["7d", "30d", "90d", "1y", "all"];
var QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__BASIS = ["flow", "positions"];
var QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__FORMAT = ["json", "csv"];
var QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__SORT = ["net_staked", "gross_staked", "last_activity"];
var QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__WINDOW = ["7d", "30d", "90d"];
var QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_BALANCE__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_CHILDREN__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_PARENTS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_ROOT_CLAIM__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_BLOCKS_SUMMARY__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_BURN__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__GROUP_BY = ["module", "module_function"];
var QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_FEES__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_FEES__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_FEES__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__SORT = ["tx_count", "total_fee_tao"];
var QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__SORT = ["volume", "count"];
var QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__WINDOW = ["7d", "30d"];
var QUERY_ENUM_BY_NETWORK_COVERAGE__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CROWDLOANS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_CROWDLOANS_BY_CROWDLOAN_ID__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_ECONOMICS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_ECONOMICS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_ECONOMICS__ORDER = ["asc", "desc"];
var QUERY_ENUM_BY_NETWORK_ECONOMICS__REGISTRATION_ALLOWED = ["true", "false"];
var QUERY_ENUM_BY_NETWORK_ECONOMICS__SORT = ["alpha_fdv_tao", "alpha_market_cap_tao", "alpha_price_change_1d", "alpha_price_change_1h", "alpha_price_change_1m", "alpha_price_change_7d", "alpha_price_tao", "block", "emission_share", "max_stake_alpha", "max_uids", "max_validators", "miner_count", "miner_readiness", "name", "netuid", "open_slots", "registration_cost_tao", "subnet_volume_tao", "total_stake_alpha", "validator_count"];
var QUERY_ENUM_BY_NETWORK_EVM_ADDRESS_BY_H160__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_NETWORK_PARAMETERS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_NETWORK_RANDOMNESS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_NETWORKS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_SEARCH_RESOLVE__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_SUBNETS__COVERAGE_LEVEL = ["native-only", "manifested", "probed"];
var QUERY_ENUM_BY_NETWORK_SUBNETS__CURATION_LEVEL = ["native", "candidate-discovered", "community-seeded", "machine-verified", "maintainer-reviewed", "adapter-backed"];
var QUERY_ENUM_BY_NETWORK_SUBNETS__DOMAIN = ["agents", "compute", "data", "finance", "inference", "media", "prediction", "privacy", "robotics", "science", "search", "security", "storage", "training"];
var QUERY_ENUM_BY_NETWORK_SUBNETS__FORMAT = ["json", "csv"];
var QUERY_ENUM_BY_NETWORK_SUBNETS__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_SUBNETS__ORDER = ["asc", "desc"];
var QUERY_ENUM_BY_NETWORK_SUBNETS__SORT = ["block", "candidate_count", "coverage_level", "curation_level", "integration_readiness", "mechanism_count", "name", "netuid", "participant_count", "probed_surface_count", "status", "subnet_type", "surface_count", "tempo"];
var QUERY_ENUM_BY_NETWORK_SUBNETS__STATUS = ["active", "inactive"];
var QUERY_ENUM_BY_NETWORK_SUBNETS__SUBNET_TYPE = ["root", "application"];
var QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_BURN__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_LEASE__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_RECYCLED__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_ENUM_BY_NETWORK_SUDO_KEY__NETWORK = ["finney", "mainnet", "test", "testnet"];
var QUERY_PARAMETER_ENUMS = {
  "/api/v1/accounts": {
    "format": QUERY_ENUM_ACCOUNTS__FORMAT,
    "sort": QUERY_ENUM_ACCOUNTS__SORT
  },
  "/api/v1/accounts/top-holders": {
    "format": QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__FORMAT,
    "sort": QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__SORT
  },
  "/api/v1/accounts/{ss58}/axon-removals": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_AXON_REMOVALS__WINDOW
  },
  "/api/v1/accounts/{ss58}/balance/history": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_BALANCE_HISTORY__WINDOW
  },
  "/api/v1/accounts/{ss58}/counterparties": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_COUNTERPARTIES__FORMAT
  },
  "/api/v1/accounts/{ss58}/deregistrations": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_DEREGISTRATIONS__WINDOW
  },
  "/api/v1/accounts/{ss58}/events": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_EVENTS__FORMAT
  },
  "/api/v1/accounts/{ss58}/extrinsics": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_EXTRINSICS__FORMAT
  },
  "/api/v1/accounts/{ss58}/history": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_HISTORY__FORMAT
  },
  "/api/v1/accounts/{ss58}/identity-history": {
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_IDENTITY_HISTORY__FORMAT
  },
  "/api/v1/accounts/{ss58}/performance": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_PERFORMANCE__WINDOW
  },
  "/api/v1/accounts/{ss58}/prometheus": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_PROMETHEUS__WINDOW
  },
  "/api/v1/accounts/{ss58}/registrations": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_REGISTRATIONS__WINDOW
  },
  "/api/v1/accounts/{ss58}/relations": {
    "family": QUERY_ENUM_ACCOUNTS_BY_SS58_RELATIONS__FAMILY
  },
  "/api/v1/accounts/{ss58}/serving": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_SERVING__WINDOW
  },
  "/api/v1/accounts/{ss58}/stake-flow": {
    "direction": QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__DIRECTION,
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__WINDOW
  },
  "/api/v1/accounts/{ss58}/stake-moves": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_MOVES__WINDOW
  },
  "/api/v1/accounts/{ss58}/subnets/{netuid}/history": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_SUBNETS_BY_NETUID_HISTORY__WINDOW
  },
  "/api/v1/accounts/{ss58}/transfers": {
    "direction": QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__DIRECTION,
    "format": QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__FORMAT
  },
  "/api/v1/accounts/{ss58}/weight-setters": {
    "window": QUERY_ENUM_ACCOUNTS_BY_SS58_WEIGHT_SETTERS__WINDOW
  },
  "/api/v1/agent-catalog": {
    "order": QUERY_ENUM_AGENT_CATALOG__ORDER,
    "sort": QUERY_ENUM_AGENT_CATALOG__SORT
  },
  "/api/v1/blocks": {
    "format": QUERY_ENUM_BLOCKS__FORMAT
  },
  "/api/v1/blocks/{ref}/events": {
    "format": QUERY_ENUM_BLOCKS_BY_REF_EVENTS__FORMAT
  },
  "/api/v1/blocks/{ref}/extrinsics": {
    "format": QUERY_ENUM_BLOCKS_BY_REF_EXTRINSICS__FORMAT
  },
  "/api/v1/candidates": {
    "confidence": QUERY_ENUM_CANDIDATES__CONFIDENCE,
    "format": QUERY_ENUM_CANDIDATES__FORMAT,
    "kind": QUERY_ENUM_CANDIDATES__KIND,
    "order": QUERY_ENUM_CANDIDATES__ORDER,
    "sort": QUERY_ENUM_CANDIDATES__SORT,
    "state": QUERY_ENUM_CANDIDATES__STATE
  },
  "/api/v1/chain-events": {
    "format": QUERY_ENUM_CHAIN_EVENTS__FORMAT
  },
  "/api/v1/chain/activity": {
    "format": QUERY_ENUM_CHAIN_ACTIVITY__FORMAT,
    "window": QUERY_ENUM_CHAIN_ACTIVITY__WINDOW
  },
  "/api/v1/chain/alpha-volume": {
    "format": QUERY_ENUM_CHAIN_ALPHA_VOLUME__FORMAT
  },
  "/api/v1/chain/axon-removals": {
    "format": QUERY_ENUM_CHAIN_AXON_REMOVALS__FORMAT,
    "window": QUERY_ENUM_CHAIN_AXON_REMOVALS__WINDOW
  },
  "/api/v1/chain/baskets/returns": {
    "rank_by": QUERY_ENUM_CHAIN_BASKETS_RETURNS__RANK_BY,
    "window": QUERY_ENUM_CHAIN_BASKETS_RETURNS__WINDOW
  },
  "/api/v1/chain/calls": {
    "format": QUERY_ENUM_CHAIN_CALLS__FORMAT,
    "group_by": QUERY_ENUM_CHAIN_CALLS__GROUP_BY,
    "window": QUERY_ENUM_CHAIN_CALLS__WINDOW
  },
  "/api/v1/chain/concentration/history": {
    "window": QUERY_ENUM_CHAIN_CONCENTRATION_HISTORY__WINDOW
  },
  "/api/v1/chain/concentration/subnets": {
    "lens": QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__LENS,
    "order": QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__ORDER,
    "sort": QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__SORT
  },
  "/api/v1/chain/delegation-returns": {
    "window": QUERY_ENUM_CHAIN_DELEGATION_RETURNS__WINDOW
  },
  "/api/v1/chain/deregistrations": {
    "format": QUERY_ENUM_CHAIN_DEREGISTRATIONS__FORMAT,
    "window": QUERY_ENUM_CHAIN_DEREGISTRATIONS__WINDOW
  },
  "/api/v1/chain/economics": {
    "window": QUERY_ENUM_CHAIN_ECONOMICS__WINDOW
  },
  "/api/v1/chain/emission-pipeline": {
    "order": QUERY_ENUM_CHAIN_EMISSION_PIPELINE__ORDER,
    "sort": QUERY_ENUM_CHAIN_EMISSION_PIPELINE__SORT
  },
  "/api/v1/chain/fees": {
    "format": QUERY_ENUM_CHAIN_FEES__FORMAT,
    "window": QUERY_ENUM_CHAIN_FEES__WINDOW
  },
  "/api/v1/chain/governance/emission-changes": {
    "kind": QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__KIND,
    "param": QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__PARAM
  },
  "/api/v1/chain/holders": {
    "sort": QUERY_ENUM_CHAIN_HOLDERS__SORT
  },
  "/api/v1/chain/prometheus": {
    "format": QUERY_ENUM_CHAIN_PROMETHEUS__FORMAT,
    "window": QUERY_ENUM_CHAIN_PROMETHEUS__WINDOW
  },
  "/api/v1/chain/registrations": {
    "format": QUERY_ENUM_CHAIN_REGISTRATIONS__FORMAT,
    "window": QUERY_ENUM_CHAIN_REGISTRATIONS__WINDOW
  },
  "/api/v1/chain/revenue-coverage": {
    "window": QUERY_ENUM_CHAIN_REVENUE_COVERAGE__WINDOW
  },
  "/api/v1/chain/serving": {
    "format": QUERY_ENUM_CHAIN_SERVING__FORMAT,
    "window": QUERY_ENUM_CHAIN_SERVING__WINDOW
  },
  "/api/v1/chain/signers": {
    "format": QUERY_ENUM_CHAIN_SIGNERS__FORMAT,
    "sort": QUERY_ENUM_CHAIN_SIGNERS__SORT,
    "window": QUERY_ENUM_CHAIN_SIGNERS__WINDOW
  },
  "/api/v1/chain/stake-flow": {
    "format": QUERY_ENUM_CHAIN_STAKE_FLOW__FORMAT,
    "window": QUERY_ENUM_CHAIN_STAKE_FLOW__WINDOW
  },
  "/api/v1/chain/stake-moves": {
    "format": QUERY_ENUM_CHAIN_STAKE_MOVES__FORMAT,
    "window": QUERY_ENUM_CHAIN_STAKE_MOVES__WINDOW
  },
  "/api/v1/chain/stake-transfers": {
    "format": QUERY_ENUM_CHAIN_STAKE_TRANSFERS__FORMAT,
    "window": QUERY_ENUM_CHAIN_STAKE_TRANSFERS__WINDOW
  },
  "/api/v1/chain/stream": {
    "topics": QUERY_ENUM_CHAIN_STREAM__TOPICS
  },
  "/api/v1/chain/subnet-changes": {
    "kind": QUERY_ENUM_CHAIN_SUBNET_CHANGES__KIND
  },
  "/api/v1/chain/subnet-lifecycle": {
    "format": QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__FORMAT,
    "window": QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__WINDOW
  },
  "/api/v1/chain/subnet-screener": {
    "format": QUERY_ENUM_CHAIN_SUBNET_SCREENER__FORMAT,
    "order": QUERY_ENUM_CHAIN_SUBNET_SCREENER__ORDER,
    "sort": QUERY_ENUM_CHAIN_SUBNET_SCREENER__SORT,
    "window": QUERY_ENUM_CHAIN_SUBNET_SCREENER__WINDOW
  },
  "/api/v1/chain/transfer-pairs": {
    "format": QUERY_ENUM_CHAIN_TRANSFER_PAIRS__FORMAT,
    "sort": QUERY_ENUM_CHAIN_TRANSFER_PAIRS__SORT,
    "window": QUERY_ENUM_CHAIN_TRANSFER_PAIRS__WINDOW
  },
  "/api/v1/chain/transfers": {
    "format": QUERY_ENUM_CHAIN_TRANSFERS__FORMAT,
    "window": QUERY_ENUM_CHAIN_TRANSFERS__WINDOW
  },
  "/api/v1/chain/turnover": {
    "format": QUERY_ENUM_CHAIN_TURNOVER__FORMAT,
    "window": QUERY_ENUM_CHAIN_TURNOVER__WINDOW
  },
  "/api/v1/chain/weights": {
    "format": QUERY_ENUM_CHAIN_WEIGHTS__FORMAT,
    "window": QUERY_ENUM_CHAIN_WEIGHTS__WINDOW
  },
  "/api/v1/chain/weights/setters": {
    "format": QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__FORMAT,
    "window": QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__WINDOW
  },
  "/api/v1/contracts": {
    "order": QUERY_ENUM_CONTRACTS__ORDER,
    "sort": QUERY_ENUM_CONTRACTS__SORT
  },
  "/api/v1/coverage-depth": {
    "agent_status": QUERY_ENUM_COVERAGE_DEPTH__AGENT_STATUS,
    "blocker_level": QUERY_ENUM_COVERAGE_DEPTH__BLOCKER_LEVEL,
    "format": QUERY_ENUM_COVERAGE_DEPTH__FORMAT,
    "order": QUERY_ENUM_COVERAGE_DEPTH__ORDER,
    "sort": QUERY_ENUM_COVERAGE_DEPTH__SORT,
    "tier": QUERY_ENUM_COVERAGE_DEPTH__TIER
  },
  "/api/v1/curation": {
    "coverage_level": QUERY_ENUM_CURATION__COVERAGE_LEVEL,
    "curation_level": QUERY_ENUM_CURATION__CURATION_LEVEL,
    "order": QUERY_ENUM_CURATION__ORDER,
    "sort": QUERY_ENUM_CURATION__SORT
  },
  "/api/v1/domains/{tag}/summary": {
    "tag": QUERY_ENUM_DOMAINS_BY_TAG_SUMMARY__TAG
  },
  "/api/v1/economics": {
    "format": QUERY_ENUM_ECONOMICS__FORMAT,
    "order": QUERY_ENUM_ECONOMICS__ORDER,
    "registration_allowed": QUERY_ENUM_ECONOMICS__REGISTRATION_ALLOWED,
    "sort": QUERY_ENUM_ECONOMICS__SORT
  },
  "/api/v1/economics/trends": {
    "format": QUERY_ENUM_ECONOMICS_TRENDS__FORMAT,
    "window": QUERY_ENUM_ECONOMICS_TRENDS__WINDOW
  },
  "/api/v1/endpoint-incidents": {
    "kind": QUERY_ENUM_ENDPOINT_INCIDENTS__KIND,
    "order": QUERY_ENUM_ENDPOINT_INCIDENTS__ORDER,
    "severity": QUERY_ENUM_ENDPOINT_INCIDENTS__SEVERITY,
    "sort": QUERY_ENUM_ENDPOINT_INCIDENTS__SORT,
    "state": QUERY_ENUM_ENDPOINT_INCIDENTS__STATE,
    "status": QUERY_ENUM_ENDPOINT_INCIDENTS__STATUS
  },
  "/api/v1/endpoint-pools": {
    "kind": QUERY_ENUM_ENDPOINT_POOLS__KIND,
    "order": QUERY_ENUM_ENDPOINT_POOLS__ORDER,
    "sort": QUERY_ENUM_ENDPOINT_POOLS__SORT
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
    "status": QUERY_ENUM_ENDPOINTS__STATUS
  },
  "/api/v1/evidence": {
    "order": QUERY_ENUM_EVIDENCE__ORDER,
    "sort": QUERY_ENUM_EVIDENCE__SORT
  },
  "/api/v1/extrinsics": {
    "format": QUERY_ENUM_EXTRINSICS__FORMAT,
    "success": QUERY_ENUM_EXTRINSICS__SUCCESS
  },
  "/api/v1/fixtures": {
    "order": QUERY_ENUM_FIXTURES__ORDER,
    "sort": QUERY_ENUM_FIXTURES__SORT
  },
  "/api/v1/gaps": {
    "coverage_level": QUERY_ENUM_GAPS__COVERAGE_LEVEL,
    "curation_level": QUERY_ENUM_GAPS__CURATION_LEVEL,
    "order": QUERY_ENUM_GAPS__ORDER,
    "sort": QUERY_ENUM_GAPS__SORT
  },
  "/api/v1/governance/config-changes": {
    "format": QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__FORMAT,
    "success": QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__SUCCESS
  },
  "/api/v1/health": {
    "order": QUERY_ENUM_HEALTH__ORDER,
    "sort": QUERY_ENUM_HEALTH__SORT,
    "status": QUERY_ENUM_HEALTH__STATUS
  },
  "/api/v1/health/failure-reasons": {
    "window": QUERY_ENUM_HEALTH_FAILURE_REASONS__WINDOW
  },
  "/api/v1/health/history/{date}": {
    "classification": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__CLASSIFICATION,
    "kind": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__KIND,
    "order": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__ORDER,
    "sort": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__SORT,
    "status": QUERY_ENUM_HEALTH_HISTORY_BY_DATE__STATUS
  },
  "/api/v1/health/trends": {
    "window": QUERY_ENUM_HEALTH_TRENDS__WINDOW
  },
  "/api/v1/incidents": {
    "order": QUERY_ENUM_INCIDENTS__ORDER,
    "sort": QUERY_ENUM_INCIDENTS__SORT,
    "window": QUERY_ENUM_INCIDENTS__WINDOW
  },
  "/api/v1/network/tao-usd": {
    "window": QUERY_ENUM_NETWORK_TAO_USD__WINDOW
  },
  "/api/v1/profiles": {
    "confidence": QUERY_ENUM_PROFILES__CONFIDENCE,
    "curation_level": QUERY_ENUM_PROFILES__CURATION_LEVEL,
    "format": QUERY_ENUM_PROFILES__FORMAT,
    "order": QUERY_ENUM_PROFILES__ORDER,
    "profile_level": QUERY_ENUM_PROFILES__PROFILE_LEVEL,
    "sort": QUERY_ENUM_PROFILES__SORT,
    "subnet_type": QUERY_ENUM_PROFILES__SUBNET_TYPE
  },
  "/api/v1/providers": {
    "authority": QUERY_ENUM_PROVIDERS__AUTHORITY,
    "format": QUERY_ENUM_PROVIDERS__FORMAT,
    "kind": QUERY_ENUM_PROVIDERS__KIND,
    "order": QUERY_ENUM_PROVIDERS__ORDER,
    "sort": QUERY_ENUM_PROVIDERS__SORT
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
    "status": QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__STATUS
  },
  "/api/v1/registry/leaderboards": {
    "board": QUERY_ENUM_REGISTRY_LEADERBOARDS__BOARD
  },
  "/api/v1/review/adapter-candidates": {
    "candidate_api_kinds": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CANDIDATE_API_KINDS,
    "curation_level": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CURATION_LEVEL,
    "format": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__FORMAT,
    "operational_kinds": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__OPERATIONAL_KINDS,
    "order": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__ORDER,
    "recommended_adapter_kind": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__RECOMMENDED_ADAPTER_KIND,
    "sort": QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__SORT
  },
  "/api/v1/review/enrichment-evidence": {
    "direct_submission_kinds": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__DIRECT_SUBMISSION_KINDS,
    "evidence_action": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__EVIDENCE_ACTION,
    "lane": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__LANE,
    "missing_kinds": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__MISSING_KINDS,
    "order": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__ORDER,
    "sort": QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__SORT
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
    "sort": QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__SORT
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
    "target_type": QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_TYPE
  },
  "/api/v1/review/gaps": {
    "curation_level": QUERY_ENUM_REVIEW_GAPS__CURATION_LEVEL,
    "format": QUERY_ENUM_REVIEW_GAPS__FORMAT,
    "missing_kinds": QUERY_ENUM_REVIEW_GAPS__MISSING_KINDS,
    "order": QUERY_ENUM_REVIEW_GAPS__ORDER,
    "sort": QUERY_ENUM_REVIEW_GAPS__SORT
  },
  "/api/v1/review/profile-completeness": {
    "confidence": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__CONFIDENCE,
    "format": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__FORMAT,
    "identity_level": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_LEVEL,
    "identity_promotion_kinds": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_PROMOTION_KINDS,
    "native_name_quality": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__NATIVE_NAME_QUALITY,
    "order": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__ORDER,
    "profile_level": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__PROFILE_LEVEL,
    "sort": QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__SORT
  },
  "/api/v1/rpc/endpoints": {
    "kind": QUERY_ENUM_RPC_ENDPOINTS__KIND,
    "known_status": QUERY_ENUM_RPC_ENDPOINTS__KNOWN_STATUS,
    "layer": QUERY_ENUM_RPC_ENDPOINTS__LAYER,
    "order": QUERY_ENUM_RPC_ENDPOINTS__ORDER,
    "pool_eligible": QUERY_ENUM_RPC_ENDPOINTS__POOL_ELIGIBLE,
    "publication_state": QUERY_ENUM_RPC_ENDPOINTS__PUBLICATION_STATE,
    "sort": QUERY_ENUM_RPC_ENDPOINTS__SORT,
    "status": QUERY_ENUM_RPC_ENDPOINTS__STATUS
  },
  "/api/v1/rpc/pools": {
    "kind": QUERY_ENUM_RPC_POOLS__KIND,
    "order": QUERY_ENUM_RPC_POOLS__ORDER,
    "sort": QUERY_ENUM_RPC_POOLS__SORT
  },
  "/api/v1/rpc/usage": {
    "window": QUERY_ENUM_RPC_USAGE__WINDOW
  },
  "/api/v1/runtime": {
    "format": QUERY_ENUM_RUNTIME__FORMAT
  },
  "/api/v1/search": {
    "order": QUERY_ENUM_SEARCH__ORDER,
    "sort": QUERY_ENUM_SEARCH__SORT,
    "type": QUERY_ENUM_SEARCH__TYPE
  },
  "/api/v1/search-index": {
    "order": QUERY_ENUM_SEARCH_INDEX__ORDER,
    "sort": QUERY_ENUM_SEARCH_INDEX__SORT,
    "type": QUERY_ENUM_SEARCH_INDEX__TYPE
  },
  "/api/v1/search/semantic": {
    "type": QUERY_ENUM_SEARCH_SEMANTIC__TYPE
  },
  "/api/v1/source-snapshots": {
    "order": QUERY_ENUM_SOURCE_SNAPSHOTS__ORDER,
    "sort": QUERY_ENUM_SOURCE_SNAPSHOTS__SORT
  },
  "/api/v1/subnets": {
    "coverage_level": QUERY_ENUM_SUBNETS__COVERAGE_LEVEL,
    "curation_level": QUERY_ENUM_SUBNETS__CURATION_LEVEL,
    "domain": QUERY_ENUM_SUBNETS__DOMAIN,
    "format": QUERY_ENUM_SUBNETS__FORMAT,
    "order": QUERY_ENUM_SUBNETS__ORDER,
    "sort": QUERY_ENUM_SUBNETS__SORT,
    "status": QUERY_ENUM_SUBNETS__STATUS,
    "subnet_type": QUERY_ENUM_SUBNETS__SUBNET_TYPE
  },
  "/api/v1/subnets/movers": {
    "format": QUERY_ENUM_SUBNETS_MOVERS__FORMAT,
    "sort": QUERY_ENUM_SUBNETS_MOVERS__SORT,
    "window": QUERY_ENUM_SUBNETS_MOVERS__WINDOW
  },
  "/api/v1/subnets/{netuid}/axon-removals": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_AXON_REMOVALS__WINDOW
  },
  "/api/v1/subnets/{netuid}/burn/history": {
    "series": QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__SERIES,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__WINDOW
  },
  "/api/v1/subnets/{netuid}/candidates": {
    "confidence": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__CONFIDENCE,
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__FORMAT,
    "kind": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__KIND,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__SORT,
    "state": QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__STATE
  },
  "/api/v1/subnets/{netuid}/concentration/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__WINDOW
  },
  "/api/v1/subnets/{netuid}/deregistration-ranking/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATION_RANKING_HISTORY__WINDOW
  },
  "/api/v1/subnets/{netuid}/deregistrations": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATIONS__WINDOW
  },
  "/api/v1/subnets/{netuid}/emission-pipeline/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_PIPELINE_HISTORY__WINDOW
  },
  "/api/v1/subnets/{netuid}/emission-recipients": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_RECIPIENTS__WINDOW
  },
  "/api/v1/subnets/{netuid}/emission-split/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__WINDOW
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
    "status": QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__STATUS
  },
  "/api/v1/subnets/{netuid}/event-summary": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_EVENT_SUMMARY__WINDOW
  },
  "/api/v1/subnets/{netuid}/events": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_EVENTS__FORMAT
  },
  "/api/v1/subnets/{netuid}/evidence": {
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__SORT
  },
  "/api/v1/subnets/{netuid}/gaps": {
    "curation_level": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__CURATION_LEVEL,
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__FORMAT,
    "missing_kinds": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__MISSING_KINDS,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__SORT
  },
  "/api/v1/subnets/{netuid}/health": {
    "classification": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__CLASSIFICATION,
    "kind": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__KIND,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__SORT,
    "status": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__STATUS
  },
  "/api/v1/subnets/{netuid}/health/incidents": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_INCIDENTS__WINDOW
  },
  "/api/v1/subnets/{netuid}/health/percentiles": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_PERCENTILES__WINDOW
  },
  "/api/v1/subnets/{netuid}/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_HISTORY__WINDOW
  },
  "/api/v1/subnets/{netuid}/hyperparameters/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_HYPERPARAMETERS_HISTORY__FORMAT
  },
  "/api/v1/subnets/{netuid}/identity-history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_IDENTITY_HISTORY__FORMAT
  },
  "/api/v1/subnets/{netuid}/insider-score/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_INSIDER_SCORE_HISTORY__WINDOW
  },
  "/api/v1/subnets/{netuid}/lifecycle": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_LIFECYCLE__FORMAT
  },
  "/api/v1/subnets/{netuid}/metagraph": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__FORMAT,
    "validator_permit": QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__VALIDATOR_PERMIT
  },
  "/api/v1/subnets/{netuid}/miner-fairness": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_MINER_FAIRNESS__WINDOW
  },
  "/api/v1/subnets/{netuid}/neurons/{uid}/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_NEURONS_BY_UID_HISTORY__WINDOW
  },
  "/api/v1/subnets/{netuid}/ohlc": {
    "interval": QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL
  },
  "/api/v1/subnets/{netuid}/owner-capture": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_OWNER_CAPTURE__WINDOW
  },
  "/api/v1/subnets/{netuid}/performance/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__WINDOW
  },
  "/api/v1/subnets/{netuid}/pool": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_POOL__WINDOW
  },
  "/api/v1/subnets/{netuid}/prometheus": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_PROMETHEUS__WINDOW
  },
  "/api/v1/subnets/{netuid}/registrations": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_REGISTRATIONS__WINDOW
  },
  "/api/v1/subnets/{netuid}/revenue": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_REVENUE__WINDOW
  },
  "/api/v1/subnets/{netuid}/serving": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_SERVING__WINDOW
  },
  "/api/v1/subnets/{netuid}/stake-flow": {
    "direction": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__DIRECTION,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__WINDOW
  },
  "/api/v1/subnets/{netuid}/stake-moves": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_MOVES__WINDOW
  },
  "/api/v1/subnets/{netuid}/stake-quote": {
    "direction": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_QUOTE__DIRECTION
  },
  "/api/v1/subnets/{netuid}/stake-transfers": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_TRANSFERS__WINDOW
  },
  "/api/v1/subnets/{netuid}/surfaces": {
    "auth_required": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__AUTH_REQUIRED,
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__FORMAT,
    "kind": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__KIND,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__ORDER,
    "public_safe": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__PUBLIC_SAFE,
    "rate_limited": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__RATE_LIMITED,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__SORT
  },
  "/api/v1/subnets/{netuid}/swap-quote": {
    "direction": QUERY_ENUM_SUBNETS_BY_NETUID_SWAP_QUOTE__DIRECTION
  },
  "/api/v1/subnets/{netuid}/trajectory": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__FORMAT,
    "order": QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__ORDER,
    "sort": QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__SORT
  },
  "/api/v1/subnets/{netuid}/turnover": {
    "changes": QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__CHANGES,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__WINDOW
  },
  "/api/v1/subnets/{netuid}/uptime": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__WINDOW
  },
  "/api/v1/subnets/{netuid}/validator-economics/history": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATOR_ECONOMICS_HISTORY__WINDOW
  },
  "/api/v1/subnets/{netuid}/validators": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATORS__FORMAT
  },
  "/api/v1/subnets/{netuid}/weights": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS__WINDOW
  },
  "/api/v1/subnets/{netuid}/weights/setters": {
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS_SETTERS__WINDOW
  },
  "/api/v1/subnets/{netuid}/yield": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_YIELD__FORMAT
  },
  "/api/v1/subnets/{netuid}/yield/history": {
    "format": QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__FORMAT,
    "window": QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__WINDOW
  },
  "/api/v1/sudo": {
    "format": QUERY_ENUM_SUDO__FORMAT,
    "success": QUERY_ENUM_SUDO__SUCCESS
  },
  "/api/v1/surfaces": {
    "auth_required": QUERY_ENUM_SURFACES__AUTH_REQUIRED,
    "format": QUERY_ENUM_SURFACES__FORMAT,
    "kind": QUERY_ENUM_SURFACES__KIND,
    "order": QUERY_ENUM_SURFACES__ORDER,
    "public_safe": QUERY_ENUM_SURFACES__PUBLIC_SAFE,
    "rate_limited": QUERY_ENUM_SURFACES__RATE_LIMITED,
    "sort": QUERY_ENUM_SURFACES__SORT
  },
  "/api/v1/validators": {
    "format": QUERY_ENUM_VALIDATORS__FORMAT,
    "sort": QUERY_ENUM_VALIDATORS__SORT
  },
  "/api/v1/validators/economics": {
    "sort": QUERY_ENUM_VALIDATORS_ECONOMICS__SORT
  },
  "/api/v1/validators/{hotkey}/history": {
    "window": QUERY_ENUM_VALIDATORS_BY_HOTKEY_HISTORY__WINDOW
  },
  "/api/v1/validators/{hotkey}/nominators": {
    "basis": QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__BASIS,
    "format": QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__FORMAT,
    "sort": QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__SORT,
    "window": QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__WINDOW
  },
  "/api/v1/{network}/accounts/{ss58}/balance": {
    "network": QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_BALANCE__NETWORK
  },
  "/api/v1/{network}/accounts/{ss58}/children": {
    "network": QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_CHILDREN__NETWORK
  },
  "/api/v1/{network}/accounts/{ss58}/parents": {
    "network": QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_PARENTS__NETWORK
  },
  "/api/v1/{network}/accounts/{ss58}/root-claim": {
    "network": QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_ROOT_CLAIM__NETWORK
  },
  "/api/v1/{network}/blocks/summary": {
    "network": QUERY_ENUM_BY_NETWORK_BLOCKS_SUMMARY__NETWORK
  },
  "/api/v1/{network}/chain/activity": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__WINDOW
  },
  "/api/v1/{network}/chain/alpha-volume": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__NETWORK
  },
  "/api/v1/{network}/chain/burn": {
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_BURN__NETWORK
  },
  "/api/v1/{network}/chain/calls": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__FORMAT,
    "group_by": QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__GROUP_BY,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__WINDOW
  },
  "/api/v1/{network}/chain/deregistrations": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__WINDOW
  },
  "/api/v1/{network}/chain/fees": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_FEES__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_FEES__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_FEES__WINDOW
  },
  "/api/v1/{network}/chain/prometheus": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__WINDOW
  },
  "/api/v1/{network}/chain/registrations": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__WINDOW
  },
  "/api/v1/{network}/chain/serving": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__WINDOW
  },
  "/api/v1/{network}/chain/signers": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__NETWORK,
    "sort": QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__SORT,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__WINDOW
  },
  "/api/v1/{network}/chain/stake-flow": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__WINDOW
  },
  "/api/v1/{network}/chain/stake-moves": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__WINDOW
  },
  "/api/v1/{network}/chain/stake-transfers": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__WINDOW
  },
  "/api/v1/{network}/chain/transfer-pairs": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__NETWORK,
    "sort": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__SORT,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__WINDOW
  },
  "/api/v1/{network}/chain/transfers": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__WINDOW
  },
  "/api/v1/{network}/chain/weights": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__WINDOW
  },
  "/api/v1/{network}/chain/weights/setters": {
    "format": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__NETWORK,
    "window": QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__WINDOW
  },
  "/api/v1/{network}/coverage": {
    "network": QUERY_ENUM_BY_NETWORK_COVERAGE__NETWORK
  },
  "/api/v1/{network}/crowdloans": {
    "network": QUERY_ENUM_BY_NETWORK_CROWDLOANS__NETWORK
  },
  "/api/v1/{network}/crowdloans/{crowdloan_id}": {
    "network": QUERY_ENUM_BY_NETWORK_CROWDLOANS_BY_CROWDLOAN_ID__NETWORK
  },
  "/api/v1/{network}/economics": {
    "format": QUERY_ENUM_BY_NETWORK_ECONOMICS__FORMAT,
    "network": QUERY_ENUM_BY_NETWORK_ECONOMICS__NETWORK,
    "order": QUERY_ENUM_BY_NETWORK_ECONOMICS__ORDER,
    "registration_allowed": QUERY_ENUM_BY_NETWORK_ECONOMICS__REGISTRATION_ALLOWED,
    "sort": QUERY_ENUM_BY_NETWORK_ECONOMICS__SORT
  },
  "/api/v1/{network}/evm/address/{h160}": {
    "network": QUERY_ENUM_BY_NETWORK_EVM_ADDRESS_BY_H160__NETWORK
  },
  "/api/v1/{network}/network/parameters": {
    "network": QUERY_ENUM_BY_NETWORK_NETWORK_PARAMETERS__NETWORK
  },
  "/api/v1/{network}/network/randomness": {
    "network": QUERY_ENUM_BY_NETWORK_NETWORK_RANDOMNESS__NETWORK
  },
  "/api/v1/{network}/networks": {
    "network": QUERY_ENUM_BY_NETWORK_NETWORKS__NETWORK
  },
  "/api/v1/{network}/search/resolve": {
    "network": QUERY_ENUM_BY_NETWORK_SEARCH_RESOLVE__NETWORK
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
    "subnet_type": QUERY_ENUM_BY_NETWORK_SUBNETS__SUBNET_TYPE
  },
  "/api/v1/{network}/subnets/{netuid}": {
    "network": QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID__NETWORK
  },
  "/api/v1/{network}/subnets/{netuid}/burn": {
    "network": QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_BURN__NETWORK
  },
  "/api/v1/{network}/subnets/{netuid}/lease": {
    "network": QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_LEASE__NETWORK
  },
  "/api/v1/{network}/subnets/{netuid}/recycled": {
    "network": QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_RECYCLED__NETWORK
  },
  "/api/v1/{network}/sudo/key": {
    "network": QUERY_ENUM_BY_NETWORK_SUDO_KEY__NETWORK
  }
};

exports.MetagraphedError = MetagraphedError;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_AXON_REMOVALS__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_AXON_REMOVALS__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_BALANCE_HISTORY__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_BALANCE_HISTORY__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_COUNTERPARTIES__FORMAT = QUERY_ENUM_ACCOUNTS_BY_SS58_COUNTERPARTIES__FORMAT;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_DEREGISTRATIONS__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_DEREGISTRATIONS__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_EVENTS__FORMAT = QUERY_ENUM_ACCOUNTS_BY_SS58_EVENTS__FORMAT;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_EXTRINSICS__FORMAT = QUERY_ENUM_ACCOUNTS_BY_SS58_EXTRINSICS__FORMAT;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_HISTORY__FORMAT = QUERY_ENUM_ACCOUNTS_BY_SS58_HISTORY__FORMAT;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_IDENTITY_HISTORY__FORMAT = QUERY_ENUM_ACCOUNTS_BY_SS58_IDENTITY_HISTORY__FORMAT;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_PERFORMANCE__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_PERFORMANCE__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_PROMETHEUS__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_PROMETHEUS__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_REGISTRATIONS__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_REGISTRATIONS__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_RELATIONS__FAMILY = QUERY_ENUM_ACCOUNTS_BY_SS58_RELATIONS__FAMILY;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_SERVING__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_SERVING__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__DIRECTION = QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__DIRECTION;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_FLOW__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_MOVES__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_STAKE_MOVES__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_SUBNETS_BY_NETUID_HISTORY__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_SUBNETS_BY_NETUID_HISTORY__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__DIRECTION = QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__DIRECTION;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__FORMAT = QUERY_ENUM_ACCOUNTS_BY_SS58_TRANSFERS__FORMAT;
exports.QUERY_ENUM_ACCOUNTS_BY_SS58_WEIGHT_SETTERS__WINDOW = QUERY_ENUM_ACCOUNTS_BY_SS58_WEIGHT_SETTERS__WINDOW;
exports.QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__FORMAT = QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__FORMAT;
exports.QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__SORT = QUERY_ENUM_ACCOUNTS_TOP_HOLDERS__SORT;
exports.QUERY_ENUM_ACCOUNTS__FORMAT = QUERY_ENUM_ACCOUNTS__FORMAT;
exports.QUERY_ENUM_ACCOUNTS__SORT = QUERY_ENUM_ACCOUNTS__SORT;
exports.QUERY_ENUM_AGENT_CATALOG__ORDER = QUERY_ENUM_AGENT_CATALOG__ORDER;
exports.QUERY_ENUM_AGENT_CATALOG__SORT = QUERY_ENUM_AGENT_CATALOG__SORT;
exports.QUERY_ENUM_BLOCKS_BY_REF_EVENTS__FORMAT = QUERY_ENUM_BLOCKS_BY_REF_EVENTS__FORMAT;
exports.QUERY_ENUM_BLOCKS_BY_REF_EXTRINSICS__FORMAT = QUERY_ENUM_BLOCKS_BY_REF_EXTRINSICS__FORMAT;
exports.QUERY_ENUM_BLOCKS__FORMAT = QUERY_ENUM_BLOCKS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_BALANCE__NETWORK = QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_BALANCE__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_CHILDREN__NETWORK = QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_CHILDREN__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_PARENTS__NETWORK = QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_PARENTS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_ROOT_CLAIM__NETWORK = QUERY_ENUM_BY_NETWORK_ACCOUNTS_BY_SS58_ROOT_CLAIM__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_BLOCKS_SUMMARY__NETWORK = QUERY_ENUM_BY_NETWORK_BLOCKS_SUMMARY__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_ACTIVITY__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_ALPHA_VOLUME__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_BURN__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_BURN__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__GROUP_BY = QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__GROUP_BY;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_CALLS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_DEREGISTRATIONS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_FEES__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_FEES__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_FEES__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_FEES__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_FEES__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_FEES__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_PROMETHEUS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_REGISTRATIONS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_SERVING__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__SORT = QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__SORT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_SIGNERS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_FLOW__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_MOVES__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_STAKE_TRANSFERS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFERS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__SORT = QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__SORT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_TRANSFER_PAIRS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS_SETTERS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__FORMAT = QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__NETWORK = QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__WINDOW = QUERY_ENUM_BY_NETWORK_CHAIN_WEIGHTS__WINDOW;
exports.QUERY_ENUM_BY_NETWORK_COVERAGE__NETWORK = QUERY_ENUM_BY_NETWORK_COVERAGE__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CROWDLOANS_BY_CROWDLOAN_ID__NETWORK = QUERY_ENUM_BY_NETWORK_CROWDLOANS_BY_CROWDLOAN_ID__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_CROWDLOANS__NETWORK = QUERY_ENUM_BY_NETWORK_CROWDLOANS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_ECONOMICS__FORMAT = QUERY_ENUM_BY_NETWORK_ECONOMICS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_ECONOMICS__NETWORK = QUERY_ENUM_BY_NETWORK_ECONOMICS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_ECONOMICS__ORDER = QUERY_ENUM_BY_NETWORK_ECONOMICS__ORDER;
exports.QUERY_ENUM_BY_NETWORK_ECONOMICS__REGISTRATION_ALLOWED = QUERY_ENUM_BY_NETWORK_ECONOMICS__REGISTRATION_ALLOWED;
exports.QUERY_ENUM_BY_NETWORK_ECONOMICS__SORT = QUERY_ENUM_BY_NETWORK_ECONOMICS__SORT;
exports.QUERY_ENUM_BY_NETWORK_EVM_ADDRESS_BY_H160__NETWORK = QUERY_ENUM_BY_NETWORK_EVM_ADDRESS_BY_H160__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_NETWORKS__NETWORK = QUERY_ENUM_BY_NETWORK_NETWORKS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_NETWORK_PARAMETERS__NETWORK = QUERY_ENUM_BY_NETWORK_NETWORK_PARAMETERS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_NETWORK_RANDOMNESS__NETWORK = QUERY_ENUM_BY_NETWORK_NETWORK_RANDOMNESS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_SEARCH_RESOLVE__NETWORK = QUERY_ENUM_BY_NETWORK_SEARCH_RESOLVE__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_BURN__NETWORK = QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_BURN__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_LEASE__NETWORK = QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_LEASE__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_RECYCLED__NETWORK = QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID_RECYCLED__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID__NETWORK = QUERY_ENUM_BY_NETWORK_SUBNETS_BY_NETUID__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS__COVERAGE_LEVEL = QUERY_ENUM_BY_NETWORK_SUBNETS__COVERAGE_LEVEL;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS__CURATION_LEVEL = QUERY_ENUM_BY_NETWORK_SUBNETS__CURATION_LEVEL;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS__DOMAIN = QUERY_ENUM_BY_NETWORK_SUBNETS__DOMAIN;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS__FORMAT = QUERY_ENUM_BY_NETWORK_SUBNETS__FORMAT;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS__NETWORK = QUERY_ENUM_BY_NETWORK_SUBNETS__NETWORK;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS__ORDER = QUERY_ENUM_BY_NETWORK_SUBNETS__ORDER;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS__SORT = QUERY_ENUM_BY_NETWORK_SUBNETS__SORT;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS__STATUS = QUERY_ENUM_BY_NETWORK_SUBNETS__STATUS;
exports.QUERY_ENUM_BY_NETWORK_SUBNETS__SUBNET_TYPE = QUERY_ENUM_BY_NETWORK_SUBNETS__SUBNET_TYPE;
exports.QUERY_ENUM_BY_NETWORK_SUDO_KEY__NETWORK = QUERY_ENUM_BY_NETWORK_SUDO_KEY__NETWORK;
exports.QUERY_ENUM_CANDIDATES__CONFIDENCE = QUERY_ENUM_CANDIDATES__CONFIDENCE;
exports.QUERY_ENUM_CANDIDATES__FORMAT = QUERY_ENUM_CANDIDATES__FORMAT;
exports.QUERY_ENUM_CANDIDATES__KIND = QUERY_ENUM_CANDIDATES__KIND;
exports.QUERY_ENUM_CANDIDATES__ORDER = QUERY_ENUM_CANDIDATES__ORDER;
exports.QUERY_ENUM_CANDIDATES__SORT = QUERY_ENUM_CANDIDATES__SORT;
exports.QUERY_ENUM_CANDIDATES__STATE = QUERY_ENUM_CANDIDATES__STATE;
exports.QUERY_ENUM_CHAIN_ACTIVITY__FORMAT = QUERY_ENUM_CHAIN_ACTIVITY__FORMAT;
exports.QUERY_ENUM_CHAIN_ACTIVITY__WINDOW = QUERY_ENUM_CHAIN_ACTIVITY__WINDOW;
exports.QUERY_ENUM_CHAIN_ALPHA_VOLUME__FORMAT = QUERY_ENUM_CHAIN_ALPHA_VOLUME__FORMAT;
exports.QUERY_ENUM_CHAIN_AXON_REMOVALS__FORMAT = QUERY_ENUM_CHAIN_AXON_REMOVALS__FORMAT;
exports.QUERY_ENUM_CHAIN_AXON_REMOVALS__WINDOW = QUERY_ENUM_CHAIN_AXON_REMOVALS__WINDOW;
exports.QUERY_ENUM_CHAIN_BASKETS_RETURNS__RANK_BY = QUERY_ENUM_CHAIN_BASKETS_RETURNS__RANK_BY;
exports.QUERY_ENUM_CHAIN_BASKETS_RETURNS__WINDOW = QUERY_ENUM_CHAIN_BASKETS_RETURNS__WINDOW;
exports.QUERY_ENUM_CHAIN_CALLS__FORMAT = QUERY_ENUM_CHAIN_CALLS__FORMAT;
exports.QUERY_ENUM_CHAIN_CALLS__GROUP_BY = QUERY_ENUM_CHAIN_CALLS__GROUP_BY;
exports.QUERY_ENUM_CHAIN_CALLS__WINDOW = QUERY_ENUM_CHAIN_CALLS__WINDOW;
exports.QUERY_ENUM_CHAIN_CONCENTRATION_HISTORY__WINDOW = QUERY_ENUM_CHAIN_CONCENTRATION_HISTORY__WINDOW;
exports.QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__LENS = QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__LENS;
exports.QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__ORDER = QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__ORDER;
exports.QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__SORT = QUERY_ENUM_CHAIN_CONCENTRATION_SUBNETS__SORT;
exports.QUERY_ENUM_CHAIN_DELEGATION_RETURNS__WINDOW = QUERY_ENUM_CHAIN_DELEGATION_RETURNS__WINDOW;
exports.QUERY_ENUM_CHAIN_DEREGISTRATIONS__FORMAT = QUERY_ENUM_CHAIN_DEREGISTRATIONS__FORMAT;
exports.QUERY_ENUM_CHAIN_DEREGISTRATIONS__WINDOW = QUERY_ENUM_CHAIN_DEREGISTRATIONS__WINDOW;
exports.QUERY_ENUM_CHAIN_ECONOMICS__WINDOW = QUERY_ENUM_CHAIN_ECONOMICS__WINDOW;
exports.QUERY_ENUM_CHAIN_EMISSION_PIPELINE__ORDER = QUERY_ENUM_CHAIN_EMISSION_PIPELINE__ORDER;
exports.QUERY_ENUM_CHAIN_EMISSION_PIPELINE__SORT = QUERY_ENUM_CHAIN_EMISSION_PIPELINE__SORT;
exports.QUERY_ENUM_CHAIN_EVENTS__FORMAT = QUERY_ENUM_CHAIN_EVENTS__FORMAT;
exports.QUERY_ENUM_CHAIN_FEES__FORMAT = QUERY_ENUM_CHAIN_FEES__FORMAT;
exports.QUERY_ENUM_CHAIN_FEES__WINDOW = QUERY_ENUM_CHAIN_FEES__WINDOW;
exports.QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__KIND = QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__KIND;
exports.QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__PARAM = QUERY_ENUM_CHAIN_GOVERNANCE_EMISSION_CHANGES__PARAM;
exports.QUERY_ENUM_CHAIN_HOLDERS__SORT = QUERY_ENUM_CHAIN_HOLDERS__SORT;
exports.QUERY_ENUM_CHAIN_PROMETHEUS__FORMAT = QUERY_ENUM_CHAIN_PROMETHEUS__FORMAT;
exports.QUERY_ENUM_CHAIN_PROMETHEUS__WINDOW = QUERY_ENUM_CHAIN_PROMETHEUS__WINDOW;
exports.QUERY_ENUM_CHAIN_REGISTRATIONS__FORMAT = QUERY_ENUM_CHAIN_REGISTRATIONS__FORMAT;
exports.QUERY_ENUM_CHAIN_REGISTRATIONS__WINDOW = QUERY_ENUM_CHAIN_REGISTRATIONS__WINDOW;
exports.QUERY_ENUM_CHAIN_REVENUE_COVERAGE__WINDOW = QUERY_ENUM_CHAIN_REVENUE_COVERAGE__WINDOW;
exports.QUERY_ENUM_CHAIN_SERVING__FORMAT = QUERY_ENUM_CHAIN_SERVING__FORMAT;
exports.QUERY_ENUM_CHAIN_SERVING__WINDOW = QUERY_ENUM_CHAIN_SERVING__WINDOW;
exports.QUERY_ENUM_CHAIN_SIGNERS__FORMAT = QUERY_ENUM_CHAIN_SIGNERS__FORMAT;
exports.QUERY_ENUM_CHAIN_SIGNERS__SORT = QUERY_ENUM_CHAIN_SIGNERS__SORT;
exports.QUERY_ENUM_CHAIN_SIGNERS__WINDOW = QUERY_ENUM_CHAIN_SIGNERS__WINDOW;
exports.QUERY_ENUM_CHAIN_STAKE_FLOW__FORMAT = QUERY_ENUM_CHAIN_STAKE_FLOW__FORMAT;
exports.QUERY_ENUM_CHAIN_STAKE_FLOW__WINDOW = QUERY_ENUM_CHAIN_STAKE_FLOW__WINDOW;
exports.QUERY_ENUM_CHAIN_STAKE_MOVES__FORMAT = QUERY_ENUM_CHAIN_STAKE_MOVES__FORMAT;
exports.QUERY_ENUM_CHAIN_STAKE_MOVES__WINDOW = QUERY_ENUM_CHAIN_STAKE_MOVES__WINDOW;
exports.QUERY_ENUM_CHAIN_STAKE_TRANSFERS__FORMAT = QUERY_ENUM_CHAIN_STAKE_TRANSFERS__FORMAT;
exports.QUERY_ENUM_CHAIN_STAKE_TRANSFERS__WINDOW = QUERY_ENUM_CHAIN_STAKE_TRANSFERS__WINDOW;
exports.QUERY_ENUM_CHAIN_STREAM__TOPICS = QUERY_ENUM_CHAIN_STREAM__TOPICS;
exports.QUERY_ENUM_CHAIN_SUBNET_CHANGES__KIND = QUERY_ENUM_CHAIN_SUBNET_CHANGES__KIND;
exports.QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__FORMAT = QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__FORMAT;
exports.QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__WINDOW = QUERY_ENUM_CHAIN_SUBNET_LIFECYCLE__WINDOW;
exports.QUERY_ENUM_CHAIN_SUBNET_SCREENER__FORMAT = QUERY_ENUM_CHAIN_SUBNET_SCREENER__FORMAT;
exports.QUERY_ENUM_CHAIN_SUBNET_SCREENER__ORDER = QUERY_ENUM_CHAIN_SUBNET_SCREENER__ORDER;
exports.QUERY_ENUM_CHAIN_SUBNET_SCREENER__SORT = QUERY_ENUM_CHAIN_SUBNET_SCREENER__SORT;
exports.QUERY_ENUM_CHAIN_SUBNET_SCREENER__WINDOW = QUERY_ENUM_CHAIN_SUBNET_SCREENER__WINDOW;
exports.QUERY_ENUM_CHAIN_TRANSFERS__FORMAT = QUERY_ENUM_CHAIN_TRANSFERS__FORMAT;
exports.QUERY_ENUM_CHAIN_TRANSFERS__WINDOW = QUERY_ENUM_CHAIN_TRANSFERS__WINDOW;
exports.QUERY_ENUM_CHAIN_TRANSFER_PAIRS__FORMAT = QUERY_ENUM_CHAIN_TRANSFER_PAIRS__FORMAT;
exports.QUERY_ENUM_CHAIN_TRANSFER_PAIRS__SORT = QUERY_ENUM_CHAIN_TRANSFER_PAIRS__SORT;
exports.QUERY_ENUM_CHAIN_TRANSFER_PAIRS__WINDOW = QUERY_ENUM_CHAIN_TRANSFER_PAIRS__WINDOW;
exports.QUERY_ENUM_CHAIN_TURNOVER__FORMAT = QUERY_ENUM_CHAIN_TURNOVER__FORMAT;
exports.QUERY_ENUM_CHAIN_TURNOVER__WINDOW = QUERY_ENUM_CHAIN_TURNOVER__WINDOW;
exports.QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__FORMAT = QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__FORMAT;
exports.QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__WINDOW = QUERY_ENUM_CHAIN_WEIGHTS_SETTERS__WINDOW;
exports.QUERY_ENUM_CHAIN_WEIGHTS__FORMAT = QUERY_ENUM_CHAIN_WEIGHTS__FORMAT;
exports.QUERY_ENUM_CHAIN_WEIGHTS__WINDOW = QUERY_ENUM_CHAIN_WEIGHTS__WINDOW;
exports.QUERY_ENUM_CONTRACTS__ORDER = QUERY_ENUM_CONTRACTS__ORDER;
exports.QUERY_ENUM_CONTRACTS__SORT = QUERY_ENUM_CONTRACTS__SORT;
exports.QUERY_ENUM_COVERAGE_DEPTH__AGENT_STATUS = QUERY_ENUM_COVERAGE_DEPTH__AGENT_STATUS;
exports.QUERY_ENUM_COVERAGE_DEPTH__BLOCKER_LEVEL = QUERY_ENUM_COVERAGE_DEPTH__BLOCKER_LEVEL;
exports.QUERY_ENUM_COVERAGE_DEPTH__FORMAT = QUERY_ENUM_COVERAGE_DEPTH__FORMAT;
exports.QUERY_ENUM_COVERAGE_DEPTH__ORDER = QUERY_ENUM_COVERAGE_DEPTH__ORDER;
exports.QUERY_ENUM_COVERAGE_DEPTH__SORT = QUERY_ENUM_COVERAGE_DEPTH__SORT;
exports.QUERY_ENUM_COVERAGE_DEPTH__TIER = QUERY_ENUM_COVERAGE_DEPTH__TIER;
exports.QUERY_ENUM_CURATION__COVERAGE_LEVEL = QUERY_ENUM_CURATION__COVERAGE_LEVEL;
exports.QUERY_ENUM_CURATION__CURATION_LEVEL = QUERY_ENUM_CURATION__CURATION_LEVEL;
exports.QUERY_ENUM_CURATION__ORDER = QUERY_ENUM_CURATION__ORDER;
exports.QUERY_ENUM_CURATION__SORT = QUERY_ENUM_CURATION__SORT;
exports.QUERY_ENUM_DOMAINS_BY_TAG_SUMMARY__TAG = QUERY_ENUM_DOMAINS_BY_TAG_SUMMARY__TAG;
exports.QUERY_ENUM_ECONOMICS_TRENDS__FORMAT = QUERY_ENUM_ECONOMICS_TRENDS__FORMAT;
exports.QUERY_ENUM_ECONOMICS_TRENDS__WINDOW = QUERY_ENUM_ECONOMICS_TRENDS__WINDOW;
exports.QUERY_ENUM_ECONOMICS__FORMAT = QUERY_ENUM_ECONOMICS__FORMAT;
exports.QUERY_ENUM_ECONOMICS__ORDER = QUERY_ENUM_ECONOMICS__ORDER;
exports.QUERY_ENUM_ECONOMICS__REGISTRATION_ALLOWED = QUERY_ENUM_ECONOMICS__REGISTRATION_ALLOWED;
exports.QUERY_ENUM_ECONOMICS__SORT = QUERY_ENUM_ECONOMICS__SORT;
exports.QUERY_ENUM_ENDPOINTS__FORMAT = QUERY_ENUM_ENDPOINTS__FORMAT;
exports.QUERY_ENUM_ENDPOINTS__KIND = QUERY_ENUM_ENDPOINTS__KIND;
exports.QUERY_ENUM_ENDPOINTS__KNOWN_STATUS = QUERY_ENUM_ENDPOINTS__KNOWN_STATUS;
exports.QUERY_ENUM_ENDPOINTS__LAYER = QUERY_ENUM_ENDPOINTS__LAYER;
exports.QUERY_ENUM_ENDPOINTS__ORDER = QUERY_ENUM_ENDPOINTS__ORDER;
exports.QUERY_ENUM_ENDPOINTS__POOL_ELIGIBLE = QUERY_ENUM_ENDPOINTS__POOL_ELIGIBLE;
exports.QUERY_ENUM_ENDPOINTS__PUBLICATION_STATE = QUERY_ENUM_ENDPOINTS__PUBLICATION_STATE;
exports.QUERY_ENUM_ENDPOINTS__SORT = QUERY_ENUM_ENDPOINTS__SORT;
exports.QUERY_ENUM_ENDPOINTS__STATUS = QUERY_ENUM_ENDPOINTS__STATUS;
exports.QUERY_ENUM_ENDPOINT_INCIDENTS__KIND = QUERY_ENUM_ENDPOINT_INCIDENTS__KIND;
exports.QUERY_ENUM_ENDPOINT_INCIDENTS__ORDER = QUERY_ENUM_ENDPOINT_INCIDENTS__ORDER;
exports.QUERY_ENUM_ENDPOINT_INCIDENTS__SEVERITY = QUERY_ENUM_ENDPOINT_INCIDENTS__SEVERITY;
exports.QUERY_ENUM_ENDPOINT_INCIDENTS__SORT = QUERY_ENUM_ENDPOINT_INCIDENTS__SORT;
exports.QUERY_ENUM_ENDPOINT_INCIDENTS__STATE = QUERY_ENUM_ENDPOINT_INCIDENTS__STATE;
exports.QUERY_ENUM_ENDPOINT_INCIDENTS__STATUS = QUERY_ENUM_ENDPOINT_INCIDENTS__STATUS;
exports.QUERY_ENUM_ENDPOINT_POOLS__KIND = QUERY_ENUM_ENDPOINT_POOLS__KIND;
exports.QUERY_ENUM_ENDPOINT_POOLS__ORDER = QUERY_ENUM_ENDPOINT_POOLS__ORDER;
exports.QUERY_ENUM_ENDPOINT_POOLS__SORT = QUERY_ENUM_ENDPOINT_POOLS__SORT;
exports.QUERY_ENUM_EVIDENCE__ORDER = QUERY_ENUM_EVIDENCE__ORDER;
exports.QUERY_ENUM_EVIDENCE__SORT = QUERY_ENUM_EVIDENCE__SORT;
exports.QUERY_ENUM_EXTRINSICS__FORMAT = QUERY_ENUM_EXTRINSICS__FORMAT;
exports.QUERY_ENUM_EXTRINSICS__SUCCESS = QUERY_ENUM_EXTRINSICS__SUCCESS;
exports.QUERY_ENUM_FIXTURES__ORDER = QUERY_ENUM_FIXTURES__ORDER;
exports.QUERY_ENUM_FIXTURES__SORT = QUERY_ENUM_FIXTURES__SORT;
exports.QUERY_ENUM_GAPS__COVERAGE_LEVEL = QUERY_ENUM_GAPS__COVERAGE_LEVEL;
exports.QUERY_ENUM_GAPS__CURATION_LEVEL = QUERY_ENUM_GAPS__CURATION_LEVEL;
exports.QUERY_ENUM_GAPS__ORDER = QUERY_ENUM_GAPS__ORDER;
exports.QUERY_ENUM_GAPS__SORT = QUERY_ENUM_GAPS__SORT;
exports.QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__FORMAT = QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__FORMAT;
exports.QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__SUCCESS = QUERY_ENUM_GOVERNANCE_CONFIG_CHANGES__SUCCESS;
exports.QUERY_ENUM_HEALTH_FAILURE_REASONS__WINDOW = QUERY_ENUM_HEALTH_FAILURE_REASONS__WINDOW;
exports.QUERY_ENUM_HEALTH_HISTORY_BY_DATE__CLASSIFICATION = QUERY_ENUM_HEALTH_HISTORY_BY_DATE__CLASSIFICATION;
exports.QUERY_ENUM_HEALTH_HISTORY_BY_DATE__KIND = QUERY_ENUM_HEALTH_HISTORY_BY_DATE__KIND;
exports.QUERY_ENUM_HEALTH_HISTORY_BY_DATE__ORDER = QUERY_ENUM_HEALTH_HISTORY_BY_DATE__ORDER;
exports.QUERY_ENUM_HEALTH_HISTORY_BY_DATE__SORT = QUERY_ENUM_HEALTH_HISTORY_BY_DATE__SORT;
exports.QUERY_ENUM_HEALTH_HISTORY_BY_DATE__STATUS = QUERY_ENUM_HEALTH_HISTORY_BY_DATE__STATUS;
exports.QUERY_ENUM_HEALTH_TRENDS__WINDOW = QUERY_ENUM_HEALTH_TRENDS__WINDOW;
exports.QUERY_ENUM_HEALTH__ORDER = QUERY_ENUM_HEALTH__ORDER;
exports.QUERY_ENUM_HEALTH__SORT = QUERY_ENUM_HEALTH__SORT;
exports.QUERY_ENUM_HEALTH__STATUS = QUERY_ENUM_HEALTH__STATUS;
exports.QUERY_ENUM_INCIDENTS__ORDER = QUERY_ENUM_INCIDENTS__ORDER;
exports.QUERY_ENUM_INCIDENTS__SORT = QUERY_ENUM_INCIDENTS__SORT;
exports.QUERY_ENUM_INCIDENTS__WINDOW = QUERY_ENUM_INCIDENTS__WINDOW;
exports.QUERY_ENUM_NETWORK_TAO_USD__WINDOW = QUERY_ENUM_NETWORK_TAO_USD__WINDOW;
exports.QUERY_ENUM_PROFILES__CONFIDENCE = QUERY_ENUM_PROFILES__CONFIDENCE;
exports.QUERY_ENUM_PROFILES__CURATION_LEVEL = QUERY_ENUM_PROFILES__CURATION_LEVEL;
exports.QUERY_ENUM_PROFILES__FORMAT = QUERY_ENUM_PROFILES__FORMAT;
exports.QUERY_ENUM_PROFILES__ORDER = QUERY_ENUM_PROFILES__ORDER;
exports.QUERY_ENUM_PROFILES__PROFILE_LEVEL = QUERY_ENUM_PROFILES__PROFILE_LEVEL;
exports.QUERY_ENUM_PROFILES__SORT = QUERY_ENUM_PROFILES__SORT;
exports.QUERY_ENUM_PROFILES__SUBNET_TYPE = QUERY_ENUM_PROFILES__SUBNET_TYPE;
exports.QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__FORMAT = QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__FORMAT;
exports.QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KIND = QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KIND;
exports.QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KNOWN_STATUS = QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__KNOWN_STATUS;
exports.QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__LAYER = QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__LAYER;
exports.QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__ORDER = QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__ORDER;
exports.QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__POOL_ELIGIBLE = QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__POOL_ELIGIBLE;
exports.QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__PUBLICATION_STATE = QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__PUBLICATION_STATE;
exports.QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__SORT = QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__SORT;
exports.QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__STATUS = QUERY_ENUM_PROVIDERS_BY_SLUG_ENDPOINTS__STATUS;
exports.QUERY_ENUM_PROVIDERS__AUTHORITY = QUERY_ENUM_PROVIDERS__AUTHORITY;
exports.QUERY_ENUM_PROVIDERS__FORMAT = QUERY_ENUM_PROVIDERS__FORMAT;
exports.QUERY_ENUM_PROVIDERS__KIND = QUERY_ENUM_PROVIDERS__KIND;
exports.QUERY_ENUM_PROVIDERS__ORDER = QUERY_ENUM_PROVIDERS__ORDER;
exports.QUERY_ENUM_PROVIDERS__SORT = QUERY_ENUM_PROVIDERS__SORT;
exports.QUERY_ENUM_REGISTRY_LEADERBOARDS__BOARD = QUERY_ENUM_REGISTRY_LEADERBOARDS__BOARD;
exports.QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CANDIDATE_API_KINDS = QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CANDIDATE_API_KINDS;
exports.QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CURATION_LEVEL = QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__CURATION_LEVEL;
exports.QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__FORMAT = QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__FORMAT;
exports.QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__OPERATIONAL_KINDS = QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__OPERATIONAL_KINDS;
exports.QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__ORDER = QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__ORDER;
exports.QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__RECOMMENDED_ADAPTER_KIND = QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__RECOMMENDED_ADAPTER_KIND;
exports.QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__SORT = QUERY_ENUM_REVIEW_ADAPTER_CANDIDATES__SORT;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__DIRECT_SUBMISSION_KINDS = QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__DIRECT_SUBMISSION_KINDS;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__EVIDENCE_ACTION = QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__EVIDENCE_ACTION;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__LANE = QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__LANE;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__MISSING_KINDS = QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__MISSING_KINDS;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__ORDER = QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__ORDER;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__SORT = QUERY_ENUM_REVIEW_ENRICHMENT_EVIDENCE__SORT;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__CURATION_LEVEL = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__CURATION_LEVEL;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__DIRECT_SUBMISSION_KINDS = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__DIRECT_SUBMISSION_KINDS;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__EVIDENCE_ACTION = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__EVIDENCE_ACTION;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__FORMAT = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__FORMAT;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__IDENTITY_LEVEL = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__IDENTITY_LEVEL;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__LANE = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__LANE;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MANUAL_REVIEW_REQUIRED = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MANUAL_REVIEW_REQUIRED;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MISSING_KINDS = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__MISSING_KINDS;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__ORDER = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__ORDER;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__PROFILE_LEVEL = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__PROFILE_LEVEL;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__SORT = QUERY_ENUM_REVIEW_ENRICHMENT_QUEUE__SORT;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__AUTO_REVIEW_CANDIDATE = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__AUTO_REVIEW_CANDIDATE;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__EVIDENCE_ACTION = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__EVIDENCE_ACTION;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__IDENTITY_LEVEL = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__IDENTITY_LEVEL;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__KIND = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__KIND;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__LANE = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__LANE;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MANUAL_REVIEW_REQUIRED = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MANUAL_REVIEW_REQUIRED;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MISSING_KINDS = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__MISSING_KINDS;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__ORDER = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__ORDER;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__PROFILE_LEVEL = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__PROFILE_LEVEL;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SORT = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SORT;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SUBMISSION_ROUTE = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__SUBMISSION_ROUTE;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_ACTION = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_ACTION;
exports.QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_TYPE = QUERY_ENUM_REVIEW_ENRICHMENT_TARGETS__TARGET_TYPE;
exports.QUERY_ENUM_REVIEW_GAPS__CURATION_LEVEL = QUERY_ENUM_REVIEW_GAPS__CURATION_LEVEL;
exports.QUERY_ENUM_REVIEW_GAPS__FORMAT = QUERY_ENUM_REVIEW_GAPS__FORMAT;
exports.QUERY_ENUM_REVIEW_GAPS__MISSING_KINDS = QUERY_ENUM_REVIEW_GAPS__MISSING_KINDS;
exports.QUERY_ENUM_REVIEW_GAPS__ORDER = QUERY_ENUM_REVIEW_GAPS__ORDER;
exports.QUERY_ENUM_REVIEW_GAPS__SORT = QUERY_ENUM_REVIEW_GAPS__SORT;
exports.QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__CONFIDENCE = QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__CONFIDENCE;
exports.QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__FORMAT = QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__FORMAT;
exports.QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_LEVEL = QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_LEVEL;
exports.QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_PROMOTION_KINDS = QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__IDENTITY_PROMOTION_KINDS;
exports.QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__NATIVE_NAME_QUALITY = QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__NATIVE_NAME_QUALITY;
exports.QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__ORDER = QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__ORDER;
exports.QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__PROFILE_LEVEL = QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__PROFILE_LEVEL;
exports.QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__SORT = QUERY_ENUM_REVIEW_PROFILE_COMPLETENESS__SORT;
exports.QUERY_ENUM_RPC_ENDPOINTS__KIND = QUERY_ENUM_RPC_ENDPOINTS__KIND;
exports.QUERY_ENUM_RPC_ENDPOINTS__KNOWN_STATUS = QUERY_ENUM_RPC_ENDPOINTS__KNOWN_STATUS;
exports.QUERY_ENUM_RPC_ENDPOINTS__LAYER = QUERY_ENUM_RPC_ENDPOINTS__LAYER;
exports.QUERY_ENUM_RPC_ENDPOINTS__ORDER = QUERY_ENUM_RPC_ENDPOINTS__ORDER;
exports.QUERY_ENUM_RPC_ENDPOINTS__POOL_ELIGIBLE = QUERY_ENUM_RPC_ENDPOINTS__POOL_ELIGIBLE;
exports.QUERY_ENUM_RPC_ENDPOINTS__PUBLICATION_STATE = QUERY_ENUM_RPC_ENDPOINTS__PUBLICATION_STATE;
exports.QUERY_ENUM_RPC_ENDPOINTS__SORT = QUERY_ENUM_RPC_ENDPOINTS__SORT;
exports.QUERY_ENUM_RPC_ENDPOINTS__STATUS = QUERY_ENUM_RPC_ENDPOINTS__STATUS;
exports.QUERY_ENUM_RPC_POOLS__KIND = QUERY_ENUM_RPC_POOLS__KIND;
exports.QUERY_ENUM_RPC_POOLS__ORDER = QUERY_ENUM_RPC_POOLS__ORDER;
exports.QUERY_ENUM_RPC_POOLS__SORT = QUERY_ENUM_RPC_POOLS__SORT;
exports.QUERY_ENUM_RPC_USAGE__WINDOW = QUERY_ENUM_RPC_USAGE__WINDOW;
exports.QUERY_ENUM_RUNTIME__FORMAT = QUERY_ENUM_RUNTIME__FORMAT;
exports.QUERY_ENUM_SEARCH_INDEX__ORDER = QUERY_ENUM_SEARCH_INDEX__ORDER;
exports.QUERY_ENUM_SEARCH_INDEX__SORT = QUERY_ENUM_SEARCH_INDEX__SORT;
exports.QUERY_ENUM_SEARCH_INDEX__TYPE = QUERY_ENUM_SEARCH_INDEX__TYPE;
exports.QUERY_ENUM_SEARCH_SEMANTIC__TYPE = QUERY_ENUM_SEARCH_SEMANTIC__TYPE;
exports.QUERY_ENUM_SEARCH__ORDER = QUERY_ENUM_SEARCH__ORDER;
exports.QUERY_ENUM_SEARCH__SORT = QUERY_ENUM_SEARCH__SORT;
exports.QUERY_ENUM_SEARCH__TYPE = QUERY_ENUM_SEARCH__TYPE;
exports.QUERY_ENUM_SOURCE_SNAPSHOTS__ORDER = QUERY_ENUM_SOURCE_SNAPSHOTS__ORDER;
exports.QUERY_ENUM_SOURCE_SNAPSHOTS__SORT = QUERY_ENUM_SOURCE_SNAPSHOTS__SORT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_AXON_REMOVALS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_AXON_REMOVALS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__SERIES = QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__SERIES;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_BURN_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__CONFIDENCE = QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__CONFIDENCE;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__KIND = QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__KIND;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__ORDER = QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__ORDER;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__SORT = QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__SORT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__STATE = QUERY_ENUM_SUBNETS_BY_NETUID_CANDIDATES__STATE;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_CONCENTRATION_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATIONS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATIONS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATION_RANKING_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_DEREGISTRATION_RANKING_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_PIPELINE_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_PIPELINE_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_RECIPIENTS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_RECIPIENTS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_EMISSION_SPLIT_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KIND = QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KIND;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KNOWN_STATUS = QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__KNOWN_STATUS;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__LAYER = QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__LAYER;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__ORDER = QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__ORDER;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__POOL_ELIGIBLE = QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__POOL_ELIGIBLE;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__PUBLICATION_STATE = QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__PUBLICATION_STATE;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__SORT = QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__SORT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__STATUS = QUERY_ENUM_SUBNETS_BY_NETUID_ENDPOINTS__STATUS;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_EVENTS__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_EVENTS__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_EVENT_SUMMARY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_EVENT_SUMMARY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__ORDER = QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__ORDER;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__SORT = QUERY_ENUM_SUBNETS_BY_NETUID_EVIDENCE__SORT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__CURATION_LEVEL = QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__CURATION_LEVEL;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__MISSING_KINDS = QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__MISSING_KINDS;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__ORDER = QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__ORDER;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__SORT = QUERY_ENUM_SUBNETS_BY_NETUID_GAPS__SORT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_INCIDENTS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_INCIDENTS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_PERCENTILES__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH_PERCENTILES__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__CLASSIFICATION = QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__CLASSIFICATION;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__KIND = QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__KIND;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__ORDER = QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__ORDER;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__SORT = QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__SORT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__STATUS = QUERY_ENUM_SUBNETS_BY_NETUID_HEALTH__STATUS;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_HYPERPARAMETERS_HISTORY__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_HYPERPARAMETERS_HISTORY__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_IDENTITY_HISTORY__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_IDENTITY_HISTORY__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_INSIDER_SCORE_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_INSIDER_SCORE_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_LIFECYCLE__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_LIFECYCLE__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__VALIDATOR_PERMIT = QUERY_ENUM_SUBNETS_BY_NETUID_METAGRAPH__VALIDATOR_PERMIT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_MINER_FAIRNESS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_MINER_FAIRNESS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_NEURONS_BY_UID_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_NEURONS_BY_UID_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL = QUERY_ENUM_SUBNETS_BY_NETUID_OHLC__INTERVAL;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_OWNER_CAPTURE__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_OWNER_CAPTURE__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_PERFORMANCE_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_POOL__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_POOL__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_PROMETHEUS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_PROMETHEUS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_REGISTRATIONS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_REGISTRATIONS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_REVENUE__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_REVENUE__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_SERVING__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_SERVING__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__DIRECTION = QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__DIRECTION;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_FLOW__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_MOVES__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_MOVES__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_QUOTE__DIRECTION = QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_QUOTE__DIRECTION;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_TRANSFERS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_STAKE_TRANSFERS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__AUTH_REQUIRED = QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__AUTH_REQUIRED;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__KIND = QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__KIND;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__ORDER = QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__ORDER;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__PUBLIC_SAFE = QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__PUBLIC_SAFE;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__RATE_LIMITED = QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__RATE_LIMITED;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__SORT = QUERY_ENUM_SUBNETS_BY_NETUID_SURFACES__SORT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_SWAP_QUOTE__DIRECTION = QUERY_ENUM_SUBNETS_BY_NETUID_SWAP_QUOTE__DIRECTION;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__ORDER = QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__ORDER;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__SORT = QUERY_ENUM_SUBNETS_BY_NETUID_TRAJECTORY__SORT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__CHANGES = QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__CHANGES;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_TURNOVER__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_UPTIME__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATORS__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATORS__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATOR_ECONOMICS_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_VALIDATOR_ECONOMICS_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS_SETTERS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS_SETTERS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_WEIGHTS__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__FORMAT;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__WINDOW = QUERY_ENUM_SUBNETS_BY_NETUID_YIELD_HISTORY__WINDOW;
exports.QUERY_ENUM_SUBNETS_BY_NETUID_YIELD__FORMAT = QUERY_ENUM_SUBNETS_BY_NETUID_YIELD__FORMAT;
exports.QUERY_ENUM_SUBNETS_MOVERS__FORMAT = QUERY_ENUM_SUBNETS_MOVERS__FORMAT;
exports.QUERY_ENUM_SUBNETS_MOVERS__SORT = QUERY_ENUM_SUBNETS_MOVERS__SORT;
exports.QUERY_ENUM_SUBNETS_MOVERS__WINDOW = QUERY_ENUM_SUBNETS_MOVERS__WINDOW;
exports.QUERY_ENUM_SUBNETS__COVERAGE_LEVEL = QUERY_ENUM_SUBNETS__COVERAGE_LEVEL;
exports.QUERY_ENUM_SUBNETS__CURATION_LEVEL = QUERY_ENUM_SUBNETS__CURATION_LEVEL;
exports.QUERY_ENUM_SUBNETS__DOMAIN = QUERY_ENUM_SUBNETS__DOMAIN;
exports.QUERY_ENUM_SUBNETS__FORMAT = QUERY_ENUM_SUBNETS__FORMAT;
exports.QUERY_ENUM_SUBNETS__ORDER = QUERY_ENUM_SUBNETS__ORDER;
exports.QUERY_ENUM_SUBNETS__SORT = QUERY_ENUM_SUBNETS__SORT;
exports.QUERY_ENUM_SUBNETS__STATUS = QUERY_ENUM_SUBNETS__STATUS;
exports.QUERY_ENUM_SUBNETS__SUBNET_TYPE = QUERY_ENUM_SUBNETS__SUBNET_TYPE;
exports.QUERY_ENUM_SUDO__FORMAT = QUERY_ENUM_SUDO__FORMAT;
exports.QUERY_ENUM_SUDO__SUCCESS = QUERY_ENUM_SUDO__SUCCESS;
exports.QUERY_ENUM_SURFACES__AUTH_REQUIRED = QUERY_ENUM_SURFACES__AUTH_REQUIRED;
exports.QUERY_ENUM_SURFACES__FORMAT = QUERY_ENUM_SURFACES__FORMAT;
exports.QUERY_ENUM_SURFACES__KIND = QUERY_ENUM_SURFACES__KIND;
exports.QUERY_ENUM_SURFACES__ORDER = QUERY_ENUM_SURFACES__ORDER;
exports.QUERY_ENUM_SURFACES__PUBLIC_SAFE = QUERY_ENUM_SURFACES__PUBLIC_SAFE;
exports.QUERY_ENUM_SURFACES__RATE_LIMITED = QUERY_ENUM_SURFACES__RATE_LIMITED;
exports.QUERY_ENUM_SURFACES__SORT = QUERY_ENUM_SURFACES__SORT;
exports.QUERY_ENUM_VALIDATORS_BY_HOTKEY_HISTORY__WINDOW = QUERY_ENUM_VALIDATORS_BY_HOTKEY_HISTORY__WINDOW;
exports.QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__BASIS = QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__BASIS;
exports.QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__FORMAT = QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__FORMAT;
exports.QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__SORT = QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__SORT;
exports.QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__WINDOW = QUERY_ENUM_VALIDATORS_BY_HOTKEY_NOMINATORS__WINDOW;
exports.QUERY_ENUM_VALIDATORS_ECONOMICS__SORT = QUERY_ENUM_VALIDATORS_ECONOMICS__SORT;
exports.QUERY_ENUM_VALIDATORS__FORMAT = QUERY_ENUM_VALIDATORS__FORMAT;
exports.QUERY_ENUM_VALIDATORS__SORT = QUERY_ENUM_VALIDATORS__SORT;
exports.QUERY_PARAMETER_ENUMS = QUERY_PARAMETER_ENUMS;
exports.createLruEtagCache = createLruEtagCache;
exports.createMetagraphedClient = createMetagraphedClient;
exports.metagraphedFetch = metagraphedFetch;
exports.metagraphedPaginate = metagraphedPaginate;
exports.metagraphedRpc = metagraphedRpc;
