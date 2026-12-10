import { recordExceptionEvent } from "../src/usage-telemetry.ts";
import { maskRouteParams } from "../src/route-label.ts";
import { createRequestCounter } from "../src/request-counters.ts";
import { asJsonObject } from "../schemas-src/json-request.ts";
import { CAPACITY_REFUSAL_HEADER } from "../src/pg-admission.ts";
import {
  unavailableValidatorCapital,
  unavailableRealizedReturns,
} from "../src/metagraph-neurons.ts";
import { unavailableValidatorHistoryCapital } from "../src/validator-history.ts";
import { hasLegacyAccountsListCapital } from "../src/accounts-list.ts";
import { hasLegacyAccountHolderCapital } from "../src/account-holder-directory.ts";
import { unavailableAccountPortfolioCapital } from "../src/account-portfolio.ts";
import { STAKE_POOLS_CAPITAL_SOURCE } from "../src/stake-capital-store.ts";

// Store-backed requests forward through the existing DATA_API service binding.
// D1_STATE_TABLES selects the native D1 owner inside that Worker. The legacy
// "d1" and "postgres" tier-flag values select forwarding, not a database vendor.
// Each flag remains scoped to the route family DATA_API actually implements.
//
// Normalize HEAD to GET so the public handler can compute response metadata.
// Binding, HTTP and payload failures are captured before returning null to the
// caller's schema-stable degraded response. The generation counter keeps that
// degradation out of the edge cache. REST and MCP share this same gate.
const postgresTierFallbackGeneration = createRequestCounter(
  "workers/data-api-tier.ts",
);

/**
 * The data tier refused this request for capacity (#13571). Thrown,
 * not degraded: a schema-stable empty body would tell the caller the network
 * holds nothing, and a retry would add load to the pool that just refused.
 * The request entry answers it as a fast 503 with `retry-after`.
 */
export class DataApiTierCapacityError extends Error {
  constructor(path: string) {
    super(`The data tier is at capacity for ${path}; retry shortly.`);
  }
}

export function markDataApiTierFallback(): null {
  postgresTierFallbackGeneration.increment();
  return null;
}

export function currentDataApiTierFallbackGeneration(): number {
  return postgresTierFallbackGeneration.current();
}

// PostHog $exception capture for a Postgres-tier degradation -- same
// no-throw, awaited-not-waitUntil'd contract as workers/data-api.ts's
// captureDataApiError (this module has no ExecutionContext threaded down
// from either of its callers, REST or MCP, to hand a background task to).
// tryDataApiTier is a shared chokepoint across every data source (blocks,
// health, neurons, ...), so `flagName` (e.g. "METAGRAPH_HEALTH_SOURCE") is
// the tag -- the one thing that distinguishes which tier actually degraded.
//
// THE ROUTE STAYS FLAG-SCOPED AND THE PATH GOES IN THE MESSAGE (#10665).
// PostHog fingerprints on `route`, so folding the path into it would split one
// issue into one-per-endpoint and multiply a fingerprint count that the free
// tier's $exception budget actually binds. But flag-scoped alone is what made
// #10665 unanswerable: sixteen days of captures that named the tier and never
// the request, so "which route is degrading" could not be read off the events
// at all -- and the issue's own title said 502 while every recent event said
// 503, because both group under the same flag. The path in the message is
// per-event, which is exactly where that distinction is legible.
async function captureDataApiTierFallback(
  err: unknown,
  flagName: keyof Env,
  env: Env,
): Promise<void> {
  await recordExceptionEvent(env, {
    error: err,
    route: `data-api-tier:${String(flagName)}`,
    errorCode: "upstream_unavailable",
  });
}

/**
 * The masked path a failure was serving, for the message above.
 *
 * Masked with the same function the analytics labels use, so an ss58 or a
 * block height cannot turn one recurring fault into thousands of distinct
 * messages. No parse guard: the Request constructor rejects a URL it cannot
 * parse, so by the time one exists here `request.url` is absolute and valid --
 * a try/catch would be a branch no test could ever reach.
 */
function maskedPath(request: Request): string {
  return maskRouteParams(new URL(request.url).pathname);
}

/**
 * How many times a 5xx is worth asking again.
 *
 * ONE RETRY (#10665). A 5xx here is overwhelmingly the service binding failing
 * to produce a response while the DATA_API Worker is mid-deploy -- the same
 * transient #10730 fixed one layer over for the Durable Object enqueue path,
 * and the reason those captures arrive in BURSTS separated by clean days
 * rather than at a steady rate. Degrading straight to the schema-stable empty
 * response turns that blip into a confidently wrong answer served to a caller,
 * which is strictly worse than the extra round trip.
 *
 * ONLY 5xx, deliberately. A 4xx is the request being wrong and will be exactly
 * as wrong the second time; retrying it would double the load on a path that
 * cannot recover. And the retry is capped at one because a DATA_API that is
 * genuinely down should degrade quickly rather than hold every request open --
 * the empty response is still the right destination, just not the first stop.
 */
export const DATA_API_TIER_RETRY_ATTEMPTS = 2;

/** The floor for "the upstream failed", as opposed to "we asked wrongly". */
const SERVER_ERROR_FLOOR = 500;

// Flags whose "d1" value FORWARDS to DATA_API. "d1" is a legacy token here,
// not a store: DATA_API's dispatcher for these three routes sits ahead of its
// Hyperdrive gate, so the rows come from Neon. Every other flag/value
// combination keeps the strict gate.
//
// A BLANKET "FORWARD ON d1" WOULD BE WRONG. METAGRAPH_HEALTH_SOURCE and
// METAGRAPH_SUBNET_SNAPSHOTS_SOURCE also hold "d1", and DATA_API does not
// serve the routes they gate -- widening this set would make those call sites
// forward, take a non-2xx, and fire captureDataApiTierFallback on every
// request. src/health-status-live.ts works through that for the health flag in
// full, including why it calls the service binding directly instead: DATA_API
// implements exactly one of that flag's routes, and a per-flag switch cannot
// do a per-route job.
/**
 * The flags whose "d1" value forwards to DATA_API -- as a TYPE as well as a
 * set (#10190). `flagName: keyof Env` let 222 call sites name flags that can
 * never forward, invisibly: the comparison happened inside this helper, so
 * `tsc` had no opinion. Narrowing the parameter to this union is what turns
 * the dead-site sweep from a grep into a compiler-enumerated list.
 */
export const FORWARDABLE_TIER_FLAGS = [
  "METAGRAPH_NEURONS_SOURCE",
  "METAGRAPH_SUBNET_HYPERPARAMS_SOURCE",
  "METAGRAPH_ACCOUNT_IDENTITY_SOURCE",
] as const;
export type ForwardableTierFlag = (typeof FORWARDABLE_TIER_FLAGS)[number];

/**
 * A bounded cache epoch for the precomputed explorer directories.
 *
 * The route responses are already bounded by a 60-second public
 * cache profile, while their source snapshot advances roughly every 15
 * minutes. A wall-clock epoch keeps the edge key fresh within that same
 * contract without adding a KV read before every cache lookup. The handler's
 * first miss can therefore spend its one storage read on the route-specific
 * materialization rather than reading a pointer first.
 *
 * METAGRAPH_NEURONS_SOURCE is fixed at "data-api" in every native
 * environment, so there is no lane to decline without.
 */
export async function readExplorerDirectoryCacheStamp(
  _env: Env,
): Promise<string | null> {
  return `minute:${Math.floor(Date.now() / 60_000)}`;
}

const VALIDATOR_CAPITAL_FIELDS = [
  "total_stake_tao",
  "root_stake_tao",
  "alpha_stake_tao",
  "apy_estimate",
  "stake_dominance",
] as const;
/** The policies whose live bodies the stake capital seam fills. */
const STAKE_POOLS_POLICIES = new Set([
  "account-directory",
  "account-list",
  "operator-directory",
  "portfolio",
  "validator-list",
  "validator-detail",
  "validator-comparison",
]);
const NEURON_CAPITAL_POLICIES = new Map<string, string>([
  ["/api/v1/accounts", "account-list"],
  ["/api/v1/accounts/directory", "account-directory"],
  ["/api/v1/accounts/{ss58}/portfolio", "portfolio"],
  ["/api/v1/validators", "validator-list"],
  ["/api/v1/validators/operators", "operator-directory"],
  ["/api/v1/validators/{hotkey}", "validator-detail"],
  ["/api/v1/validators/{hotkey}/history", "validator-history"],
  ["/api/v1/compare/validators", "validator-comparison"],
]);

/** Exact canonical route templates with an unavailable-principal policy. */
export function hasNeuronCapitalPolicy(canonicalRoutePath: string): boolean {
  return NEURON_CAPITAL_POLICIES.has(canonicalRoutePath);
}

function hasLegacyValidatorCapital(value: unknown): boolean {
  const row = asJsonObject(value);
  return (
    row === null ||
    VALIDATOR_CAPITAL_FIELDS.some((field) => row[field] !== null)
  );
}

function isRecordCollection(
  value: unknown,
): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) && value.every((row) => asJsonObject(row) !== null)
  );
}

/**
 * Normalize a flat artifact or response envelope without source reads or side
 * effects. The caller supplies its matched canonical API route template.
 * A capped financial selection declines; complete evidence keeps its scope
 * and clocks while unsupported principal-derived values are cleared.
 */
export function normalizeNeuronCapitalForRoute(
  canonicalRoutePath: string,
  body: Record<string, unknown>,
): Record<string, unknown> | null {
  const policy = NEURON_CAPITAL_POLICIES.get(canonicalRoutePath);
  if (policy === undefined) return body;
  if (asJsonObject(body) === null) return null;
  const wrapped = asJsonObject(body.data);
  if (Object.hasOwn(body, "data") && wrapped === null) return null;
  const payload = wrapped ?? body;
  // A body the stake capital seam built (MET-7467) carries its capital from
  // the account's and the validators' own pools, never voting weight: its
  // provenance is what the guards below exist to demand.
  if (
    STAKE_POOLS_POLICIES.has(policy) &&
    payload.capital_source === STAKE_POOLS_CAPITAL_SOURCE
  )
    return body;
  if (policy === "account-list") {
    // Both the page and its nested membership slices may already be capped by
    // voting weight. Clearing fields cannot recover the omitted identities.
    return hasLegacyAccountsListCapital(payload) ? null : body;
  }
  if (policy === "account-directory") {
    return hasLegacyAccountHolderCapital(payload) ? null : body;
  }
  if (policy === "portfolio") {
    // The portfolio carries the full hotkey membership, so it can preserve
    // observations while removing unsupported capital and principal ratios.
    if (!isRecordCollection(payload.positions)) return null;
    const guarded = unavailableAccountPortfolioCapital(payload);
    return wrapped ? { ...body, data: guarded } : guarded;
  }
  if (policy === "validator-list") {
    // A legacy service already ranked and capped this subset by false capital.
    // Nulling or re-sorting its limited rows cannot reconstruct the selection.
    if (
      !Array.isArray(payload.validators) ||
      payload.validators.some(hasLegacyValidatorCapital)
    ) {
      return null;
    }
    // Return estimates do not select the membership subset. Keep its evidence,
    // but never republish balance changes as measured investment performance.
    const guarded = {
      ...payload,
      validators: payload.validators.map((value) => {
        // The complete collection passed the strict record/capital check above.
        return {
          ...asJsonObject(value),
          ...unavailableValidatorCapital(),
          ...unavailableRealizedReturns(),
        };
      }),
    };
    return wrapped ? { ...body, data: guarded } : guarded;
  }
  if (policy === "operator-directory") {
    const legacy =
      !Array.isArray(payload.operators) ||
      payload.operators.some((value) => {
        const operator = asJsonObject(value);
        return (
          operator === null ||
          operator.total_stake_tao !== null ||
          operator.apy_estimate !== null ||
          operator.stake_dominance !== null ||
          !Array.isArray(operator.hotkeys) ||
          operator.hotkeys.some((value) => {
            const hotkey = asJsonObject(value);
            return hotkey === null || hotkey.total_stake_tao !== null;
          })
        );
      });
    return legacy ? null : body;
  }
  if (policy === "validator-detail") {
    if (
      Object.hasOwn(payload, "subnets") &&
      !isRecordCollection(payload.subnets)
    ) {
      return null;
    }
    const guarded = {
      ...payload,
      ...unavailableValidatorCapital(),
      ...unavailableRealizedReturns(),
      ...(Object.hasOwn(payload, "stake_dominance")
        ? { stake_dominance: null }
        : {}),
    };
    return wrapped ? { ...body, data: guarded } : guarded;
  }
  if (policy === "validator-history") {
    if (!isRecordCollection(payload.points)) return null;
    const guarded = {
      ...payload,
      points: payload.points.map(unavailableValidatorHistoryCapital),
    };
    return wrapped ? { ...body, data: guarded } : guarded;
  }
  // Comparison is the remaining policy after the seven handlers above.
  if (!isRecordCollection(payload.validators)) return null;
  const unavailable = unavailableValidatorCapital();
  const guarded = {
    ...payload,
    validators: payload.validators.map((validator) => {
      const comparison = { ...validator };
      for (const field of [
        "total_stake_tao",
        "apy_estimate",
        "apy_estimate_eligible_subnet_count",
      ]) {
        if (Object.hasOwn(comparison, field)) {
          comparison[field] = unavailable[field];
        }
      }
      return comparison;
    }),
  };
  return wrapped ? { ...body, data: guarded } : guarded;
}

async function canonicalNeuronRoute(request: Request): Promise<string> {
  // The directory fast entry must not initialize the full contract registry.
  const { contractPathForPathname, NETWORK_ALIASES } =
    await import("../src/contracts.ts");
  const networkPrefix = new RegExp(
    `^/api/v1/(?:${NETWORK_ALIASES.join("|")})(?=/|$)`,
  );
  // Classification only: preserve the forwarded request's network and URL.
  // Repeated aliases are bounded by path length and use the router vocabulary.
  let pathname = new URL(request.url).pathname;
  while (networkPrefix.test(pathname)) {
    pathname = pathname.replace(networkPrefix, "/api/v1");
  }
  return contractPathForPathname(pathname) ?? pathname;
}

export async function tryDataApiTier(
  env: Env,
  request: Request,
  flagName: ForwardableTierFlag,
): Promise<Record<string, unknown> | null> {
  const value = env[flagName];
  // The membership half of this predicate is the TYPE now (#10190/#10223):
  // an unforwardable flag cannot be passed, so `FORWARDABLE_TIER_FLAGS.has`
  // was constant-true here. And `"postgres"` was never set by any config --
  // the compiler proved the comparison unreachable the moment the parameter
  // narrowed (Env types these flags' value "d1"). What remains runtime-
  // decidable is the VALUE: "data-api" forwards, anything else stays -- the
  // value stopped saying "d1" about a deleted database in the same change.
  if (value !== "data-api") return null;
  if (!env.DATA_API) return markDataApiTierFallback();
  const upstreamRequest =
    request.method === "HEAD"
      ? new Request(request, { method: "GET" })
      : request;
  const path = maskedPath(request);
  // Safe to re-issue: DATA_API is GET-only and this request has been
  // normalized to GET above, so there is no consumed body to replay.
  let upstream: Response | undefined;
  let transportError: unknown = null;
  for (let attempt = 0; attempt < DATA_API_TIER_RETRY_ATTEMPTS; attempt += 1) {
    try {
      upstream = await env.DATA_API.fetch(upstreamRequest);
      transportError = null;
    } catch (err) {
      upstream = undefined;
      transportError = err;
    }
    // A capacity refusal is answered at once and never asked again: the
    // second ask lands on the same saturated pool (#13571).
    if (upstream?.headers.get(CAPACITY_REFUSAL_HEADER)) {
      await upstream.body?.cancel();
      throw new DataApiTierCapacityError(path);
    }
    // A transport failure and a 5xx are the same fault seen from two sides --
    // the binding could not reach a Worker that could answer -- so both get
    // the second ask, and anything else (2xx, or a 4xx we will not fix by
    // asking twice) leaves the loop on the first pass.
    const retryable =
      transportError !== null ||
      (upstream !== undefined && upstream.status >= SERVER_ERROR_FLOOR);
    if (!retryable) break;
  }
  if (upstream === undefined) {
    console.error(
      `tryDataApiTier(${flagName}): DATA_API fetch failed for ${path}, degrading to the schema-stable empty response:`,
      transportError,
    );
    await captureDataApiTierFallback(transportError, flagName, env);
    return markDataApiTierFallback();
  }
  if (!upstream.ok) {
    const err = new Error(
      `tryDataApiTier(${flagName}): DATA_API returned ${upstream.status} for ${path}`,
    );
    console.error(
      `tryDataApiTier(${flagName}): DATA_API returned ${upstream.status} for ${path}, degrading to the schema-stable empty response`,
    );
    await captureDataApiTierFallback(err, flagName, env);
    return markDataApiTierFallback();
  }
  let body;
  try {
    body = await upstream.json();
  } catch (err) {
    console.error(
      `tryDataApiTier(${flagName}): DATA_API response body unparseable, degrading to the schema-stable empty response:`,
      err,
    );
    await captureDataApiTierFallback(err, flagName, env);
    return markDataApiTierFallback();
  }
  if (!body || typeof body !== "object") {
    const err = new Error(
      `tryDataApiTier(${flagName}): DATA_API response was not a JSON object`,
    );
    console.error(
      `tryDataApiTier(${flagName}): DATA_API response was not a JSON object, degrading to the schema-stable empty response`,
    );
    await captureDataApiTierFallback(err, flagName, env);
    return markDataApiTierFallback();
  }
  if (flagName !== "METAGRAPH_NEURONS_SOURCE") {
    return body as Record<string, unknown>;
  }
  const normalized = normalizeNeuronCapitalForRoute(
    await canonicalNeuronRoute(request),
    body as Record<string, unknown>,
  );
  return normalized ?? markDataApiTierFallback();
}
