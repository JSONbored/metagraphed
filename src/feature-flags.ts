// Cloudflare-KV-cached PostHog feature-flag evaluation for the Worker
// backend (metagraphed#7762).
//
// Design decision (required by the issue before implementing): raw HTTP to
// PostHog's own /flags evaluation endpoint on every miss, cached in
// METAGRAPH_CONTROL KV with a short freshness window -- NOT a periodic
// flag-definition sync that re-evaluates rollout/targeting rules locally.
//
// Every other data source in this system syncs on a schedule into KV/R2,
// Workers read-only (ADR 0001) -- that pattern was the first instinct here
// too, and it's the wrong one. PostHog's real evaluation can depend on
// property/cohort targeting and a percentage-rollout hash that isn't a
// small, stable, publicly-documented algorithm safe to reimplement:
// "local evaluation" is a whole SDK feature (posthog.com/docs/feature-flags/
// local-evaluation), not a spec, and posthog-node itself is the thing this
// codebase already excludes on bundle-size grounds (see
// usage-telemetry.ts's own header). Reimplementing a subset of it here
// would risk a caller seeing a DIFFERENT flag state server-side than
// posthog-js resolves for the same person client-side -- a correctness bug
// worse than an extra network hop. Delegating evaluation to PostHog's own
// servers and caching the RESULT keeps this Worker correct by construction.
//
// Same raw-fetch, no-SDK posture as the rest of usage-telemetry.ts, and the
// same POSTHOG_PROJECT_TOKEN secret -- PostHog's /flags endpoint is
// documented as safe to call with the project token (it "does not return
// any sensitive data"), the same write-only-ish trust level as capture.
//
// Cache freshness is short (well under a minute) so a flag flip in
// PostHog's dashboard reaches this Worker fast enough to function as a real
// kill switch -- the whole point of this issue. A fetch or KV failure
// degrades to the last-known cached value when one exists, or the caller's
// own documented default otherwise -- flags must never block a request.
//
// Cache entries are scoped to a digest of the evaluation identity, not to
// the flag key alone (#14205): PostHog's verdict can differ per distinct_id
// the moment any targeting exists, so an identity-less entry would leak one
// identity's value to every other identity -- including through the stale
// fallback, which is why the fallback is keyed the same way.

import {
  MAX_FEATURE_FLAG_KEY_CHARS,
  MAX_FEATURE_FLAG_SNAPSHOT_FLAGS,
  POSTHOG_CAPTURE_PATH,
  POSTHOG_PROJECT_TOKEN_ENV,
  USAGE_EVENT_DISTINCT_ID,
  assignUsagePersonProcessing,
  featureFlagSnapshotProperties,
  isUsageTelemetryConfigured,
  resolveDeployment,
  resolvePostHogHost,
  type TelemetryEnv,
} from "./usage-telemetry.ts";
import { sha256Hex } from "./sha256-hex.ts";
import { PostHogFlagsResponseSchema } from "../schemas-src/foreign-wire.ts";

/** PostHog's flag-evaluation endpoint, appended to the resolved host. */
export const POSTHOG_FLAGS_PATH = "/flags/?v=2";

// KV entries are kept indefinitely (no expirationTtl) so a stale value
// always exists as the last-known-good fallback -- freshness is judged in
// code below, not by letting the entry disappear.
const CACHE_KEY_PREFIX = "feature-flag:";

// Short enough that toggling a flag in the dashboard reaches production
// within a duration a human calls "fast" while babysitting a rollback --
// long enough that a route taking real traffic doesn't refetch on every
// request. Not user-configurable (yet): revisit with real traffic data if
// this ever needs tuning per-flag.
const CACHE_FRESH_MS = 30_000;

// How many hex characters of the identity digest ride in the cache key. 64
// bits puts an accidental collision between two identities out of reach at
// any flag count this system will ever have, and keeps the key short.
const CACHE_IDENTITY_HEX_LENGTH = 16;

// The $feature/* event-property projection (featureFlagSnapshotProperties)
// and its two bounds (MAX_FEATURE_FLAG_KEY_CHARS,
// MAX_FEATURE_FLAG_SNAPSHOT_FLAGS) live in usage-telemetry.ts, which owns
// event-property assembly for every capture; this module imports them like
// any other consumer. They were born here (#14211) and moved when
// usage_event itself grew the attachment (#14205) -- hosting them here would
// cycle the import graph, since this module already depends on
// usage-telemetry.ts.

/** PostHog's own event name for "this flag was evaluated for this identity"
 * -- what its feature-flag rollout reports read. */
export const FEATURE_FLAG_CALLED_EVENT = "$feature_flag_called";

interface CachedFlagState {
  value: boolean;
  fetchedAt: number;
}

export interface EvaluateFeatureFlagDeps {
  /** Injectable fetch (tests). */
  fetch?: typeof fetch;
  /** Injectable clock (tests). */
  now?: () => number;
}

// The cache key carries a digest of the identity, never the flag key alone:
// an entry written for one distinct_id must never be read back for another.
// That mattered the moment per-person targeting existed -- a key scoped to
// the flag alone would have leaked one identity's evaluated value to every
// other identity until the entry happened to refresh, and the STALE fallback
// would have leaked it indefinitely. The identity is hashed so the key stays
// bounded and uniform no matter what a caller passes.
async function cacheKey(flagKey: string, distinctId: string): Promise<string> {
  const identity = (await sha256Hex(distinctId)).slice(
    0,
    CACHE_IDENTITY_HEX_LENGTH,
  );
  return `${CACHE_KEY_PREFIX}${flagKey}:${identity}`;
}

// A cached entry that is not exactly the shape this module wrote is ambiguous
// state, not data: treat it as absent so the caller's declared default (or a
// fresh evaluation) decides, rather than returning whatever was found.
function asCachedFlagState(value: unknown): CachedFlagState | null {
  if (value === null || typeof value !== "object") return null;
  const state = value as Record<string, unknown>;
  if (typeof state.value !== "boolean") return null;
  if (typeof state.fetchedAt !== "number" || !Number.isFinite(state.fetchedAt))
    return null;
  return { value: state.value, fetchedAt: state.fetchedAt };
}

// The slice of the KV binding the flag cache needs. It mirrors the shape
// TelemetryEnv already declares for METAGRAPH_CONTROL -- plain string reads,
// no options -- so the binding is consumed without a cast: the flag cache
// parses the stored JSON itself and hands anything unparseable to
// asCachedFlagState, which already treats it as ambiguous state. Structural,
// so a test can supply the two methods without standing up a whole
// KVNamespace -- and narrower than the storm guard's view of the same
// binding only in the parse step, not the transport.
interface FlagCacheKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

function flagCacheKv(env: TelemetryEnv | null | undefined): FlagCacheKv | null {
  const kv = env?.METAGRAPH_CONTROL;
  if (!kv || typeof kv.get !== "function" || typeof kv.put !== "function") {
    return null;
  }
  return kv;
}

// A stored entry is JSON text; anything that will not parse is ambiguous
// state (see asCachedFlagState), never a reason to fail the read.
function parseFlagCacheValue(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

async function readCache(
  env: TelemetryEnv | null | undefined,
  flagKey: string,
  distinctId: string,
): Promise<CachedFlagState | null> {
  const kv = flagCacheKv(env);
  if (!kv) return null;
  try {
    const cached = await kv.get(await cacheKey(flagKey, distinctId));
    return asCachedFlagState(parseFlagCacheValue(cached));
  } catch {
    // A KV read failure is not a cache miss's fault -- treat it the same
    // way (fall through to a live fetch) rather than letting it propagate.
    return null;
  }
}

async function writeCache(
  env: TelemetryEnv | null | undefined,
  flagKey: string,
  distinctId: string,
  state: CachedFlagState,
): Promise<void> {
  const kv = flagCacheKv(env);
  if (!kv) return;
  try {
    await kv.put(await cacheKey(flagKey, distinctId), JSON.stringify(state));
  } catch {
    // A cache-write failure only costs the next request an extra fetch --
    // never let it fail the evaluation that's already in hand.
  }
}

/**
 * Report one live evaluation as PostHog's `$feature_flag_called` event --
 * the signal its rollout analysis groups by. Fired only when an evaluation
 * actually reached PostHog and resolved, never on a cache hit or a degraded
 * path, so volume stays bounded by the cache window rather than by request
 * rate. The evaluated snapshot rides along in PostHog's own event-property
 * convention (`$feature/<key>`), which is what lets this evaluation be
 * joined against any other analytics that carry the same properties.
 * Best-effort: a capture failure must never change an evaluation.
 */
async function captureFeatureFlagCalled(
  flagKey: string,
  value: boolean,
  distinctId: string,
  env: TelemetryEnv | null | undefined,
  deps: EvaluateFeatureFlagDeps,
): Promise<void> {
  try {
    const properties: Record<string, unknown> = {
      ...featureFlagSnapshotProperties({ [flagKey]: value }),
      $feature_flag: flagKey.slice(0, MAX_FEATURE_FLAG_KEY_CHARS),
      $feature_flag_response: value,
    };
    assignUsagePersonProcessing(properties, distinctId);
    // The deployment dimensions, resolved from the one resolver every
    // recorder here shares so a rollout can be pinned to the deploy that
    // flipped it.
    const deployment = resolveDeployment(env);
    properties.environment = deployment.environment;
    if (deployment.release !== undefined) {
      properties.release = deployment.release;
    }
    const doFetch = deps.fetch ?? globalThis.fetch;
    await doFetch(`${resolvePostHogHost(env)}${POSTHOG_CAPTURE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: String(env?.[POSTHOG_PROJECT_TOKEN_ENV]).trim(),
        event: FEATURE_FLAG_CALLED_EVENT,
        distinct_id: distinctId,
        properties,
      }),
    });
  } catch {
    // Analytics never gate a flag evaluation.
  }
}

/** One flag's evaluated verdict, plus whether that value came from a real
 * answer (a fresh cache entry or a live PostHog response) rather than a
 * degraded fallback to the caller's default or a stale cached value. */
interface FeatureFlagVerdict {
  value: boolean;
  resolved: boolean;
}

/** The degraded answer: the last-known-good cached value when one exists,
 * otherwise the caller's declared default. Never marked resolved, so
 * analytics attaching a snapshot can omit it instead of stamping a flag
 * state the evaluation never confirmed. */
function degradedVerdict(
  cached: CachedFlagState | null,
  defaultValue: boolean,
): FeatureFlagVerdict {
  return {
    value: cached ? cached.value : defaultValue,
    resolved: false,
  };
}

async function evaluateFeatureFlagVerdict(
  flagKey: string,
  distinctId: string,
  defaultValue: boolean,
  env: TelemetryEnv | null | undefined,
  deps: EvaluateFeatureFlagDeps = {},
): Promise<FeatureFlagVerdict> {
  const now = deps.now ?? Date.now;
  const cached = await readCache(env, flagKey, distinctId);

  if (cached && now() - cached.fetchedAt < CACHE_FRESH_MS) {
    return { value: cached.value, resolved: true };
  }

  if (!isUsageTelemetryConfigured(env)) {
    return degradedVerdict(cached, defaultValue);
  }

  try {
    const doFetch = deps.fetch ?? globalThis.fetch;
    const response = await doFetch(
      `${resolvePostHogHost(env)}${POSTHOG_FLAGS_PATH}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          api_key: String(env?.[POSTHOG_PROJECT_TOKEN_ENV]).trim(),
          distinct_id: distinctId,
        }),
      },
    );
    // No `response?.` guard: fetch()'s real contract never resolves to a
    // falsy value -- it either resolves to a real Response or the promise
    // rejects, which the surrounding try/catch already handles.
    if (!response.ok) {
      throw new Error(`flags endpoint returned ${response.status}`);
    }

    // PARSED, NOT CAST (#11194). PostHog owns this shape and has changed it
    // before; a parse failure lands in the catch below, which is the same
    // "fall back to the cached or default value" path a network failure takes
    // -- so a flags payload we cannot read degrades exactly like a flags
    // endpoint we cannot reach, instead of silently evaluating every flag as
    // false.
    const payload = PostHogFlagsResponseSchema.parse(await response.json());
    const entry = payload.flags?.[flagKey];
    if (entry == null || typeof entry.enabled !== "boolean") {
      // AMBIGUOUS STATE, FAIL CLOSED TO THE DECLARED DEFAULT (#14205). The
      // endpoint answered, but not for THIS flag: the entry is absent
      // (PostHog does not know the flag -- a rollout that has not been
      // created yet, or one that was deleted) or its verdict is not a
      // boolean. The declared default is the one answer the caller has
      // already attested to, so that is what resolves; a last-known-good
      // value for this same identity wins when one exists, exactly as a
      // network failure degrades. Nothing is cached, so the next evaluation
      // asks again rather than freezing a guess.
      return degradedVerdict(cached, defaultValue);
    }
    const value = entry.enabled === true;

    await writeCache(env, flagKey, distinctId, { value, fetchedAt: now() });
    await captureFeatureFlagCalled(flagKey, value, distinctId, env, deps);
    return { value, resolved: true };
  } catch (err) {
    console.error(`[feature-flags] evaluate("${flagKey}") failed:`, err);
    return degradedVerdict(cached, defaultValue);
  }
}

/**
 * Resolve one boolean feature flag for `distinctId`. Never throws --
 * degrades to `defaultValue` (or the last-known-good cached value, if one
 * exists and is more recently known-good than "never fetched") on any
 * failure or ambiguous state: unconfigured token, network error, non-2xx
 * response, malformed payload, a flag PostHog does not know, or a
 * non-boolean verdict. A flag must never be the reason a request fails.
 *
 * `distinctId` matters even for an operational kill-switch flag with no
 * real per-person targeting configured today: PostHog's own evaluation
 * always takes one, and passing a stable, purpose-specific id (e.g.
 * `"metagraphed-worker"`, mirroring usage-telemetry.ts's own
 * USAGE_EVENT_DISTINCT_ID) keeps this call forward-compatible with adding
 * real targeting later without a call-site change.
 */
export async function evaluateFeatureFlag(
  flagKey: string,
  distinctId: string,
  defaultValue: boolean,
  env: TelemetryEnv | null | undefined,
  deps: EvaluateFeatureFlagDeps = {},
): Promise<boolean> {
  const verdict = await evaluateFeatureFlagVerdict(
    flagKey,
    distinctId,
    defaultValue,
    env,
    deps,
  );
  return verdict.value;
}

/** One flag to evaluate as part of a snapshot: its key and the declared
 * default the evaluation fails closed to. */
export interface FeatureFlagSnapshotRequest {
  key: string;
  defaultValue: boolean;
}

function boundedSnapshotRequests(
  flags: readonly FeatureFlagSnapshotRequest[],
): FeatureFlagSnapshotRequest[] {
  const requests: FeatureFlagSnapshotRequest[] = [];
  const seen = new Set<string>();
  for (const flag of Array.isArray(flags) ? flags : []) {
    if (requests.length >= MAX_FEATURE_FLAG_SNAPSHOT_FLAGS) break;
    const key = typeof flag?.key === "string" ? flag.key.trim() : "";
    if (!key || key.length > MAX_FEATURE_FLAG_KEY_CHARS || seen.has(key)) {
      continue;
    }
    seen.add(key);
    requests.push({ key, defaultValue: flag.defaultValue === true });
  }
  return requests;
}

async function evaluateFeatureFlagVerdicts(
  flags: readonly FeatureFlagSnapshotRequest[],
  distinctId: string,
  env: TelemetryEnv | null | undefined,
  deps: EvaluateFeatureFlagDeps = {},
): Promise<{
  requests: FeatureFlagSnapshotRequest[];
  verdicts: FeatureFlagVerdict[];
}> {
  const requests = boundedSnapshotRequests(flags);
  const verdicts = await Promise.all(
    requests.map((flag) =>
      evaluateFeatureFlagVerdict(
        flag.key,
        distinctId,
        flag.defaultValue,
        env,
        deps,
      ),
    ),
  );
  return { requests, verdicts };
}

/**
 * Evaluate a bounded set of flags for one identity, returning a
 * `{ <flagKey>: <value> }` snapshot suitable for attaching to analytics via
 * featureFlagSnapshotProperties. Bounded by construction: at most
 * MAX_FEATURE_FLAG_SNAPSHOT_FLAGS distinct, non-empty, length-capped keys are
 * evaluated -- a snapshot rides on events as one property per flag, so an
 * unbounded request would be an unbounded payload.
 */
export async function evaluateFeatureFlagSnapshot(
  flags: readonly FeatureFlagSnapshotRequest[],
  distinctId: string,
  env: TelemetryEnv | null | undefined,
  deps: EvaluateFeatureFlagDeps = {},
): Promise<Record<string, boolean>> {
  const { requests, verdicts } = await evaluateFeatureFlagVerdicts(
    flags,
    distinctId,
    env,
    deps,
  );
  return Object.fromEntries(
    requests.map((flag, index) => [flag.key, verdicts[index]!.value === true]),
  );
}

// ─── The telemetry rollout flag (#14205) ────────────────────────────────────
//
// Feature flags were dormant in this backend: evaluateFeatureFlag had no
// production caller. The first real use is the rollout/kill switch for the
// native cron/background telemetry itself -- the newest, least-proven event
// surface, and exactly the kind of thing a switch should stand in front of:
// default-enabled so it ships silently, flippable to false in PostHog to
// stop the new events without a deploy.
//
// VOLUME CONTRACT (deliberate, because /flags calls are billable): the flag
// is NEVER evaluated per event, per request, or per cron run. Callers hold a
// coarse per-process memo (see native-background-loops.ts's
// TELEMETRY_FLAG_MEMO_MS) and re-read it at most once per window; beneath
// that, the KV cache's own freshness window applies. Worst case is one
// evaluation per process per memo window -- and none at all when no token
// is configured, where isUsageTelemetryConfigured makes the whole path a
// no-op.

/** The kill switch for the native cron/background telemetry events. */
export const NATIVE_BACKGROUND_TELEMETRY_FLAG = "native-background-telemetry";

/** Declared default: ON. A flag PostHog does not know yet (the rollout has
 * not been created) must leave the new analytics running -- the switch's
 * only job is to turn them OFF, and failing to read it must never turn off
 * something that was on. */
export const NATIVE_BACKGROUND_TELEMETRY_FLAG_DEFAULT = true;

/** The stable operational identity the telemetry switch is evaluated for.
 * Mirrors USAGE_EVENT_DISTINCT_ID: one identity per logical source, so every
 * process of this deployment reads the same verdict. */
export const NATIVE_BACKGROUND_TELEMETRY_DISTINCT_ID = USAGE_EVENT_DISTINCT_ID;

/** One telemetry-flag evaluation: the gate's snapshot and the subset of it
 * that actually resolved. */
export interface NativeBackgroundTelemetryEvaluation {
  /** Every declared flag, fail-closed to its default -- what
   * nativeBackgroundTelemetryEnabled gates on. */
  snapshot: Record<string, boolean>;
  /** Only the flags whose verdict came from a confirmed answer (a fresh
   * cache entry or a live PostHog response). A degraded flag -- unreachable
   * endpoint, unknown or non-boolean entry, stale cached fallback,
   * unconfigured token -- is omitted, so analytics attach nothing rather
   * than stamp a default the evaluation never confirmed. */
  resolved: Record<string, boolean>;
}

/**
 * Evaluate the telemetry flags for this deployment, reporting both the gate
 * snapshot and which flags actually resolved -- one evaluation pass, not one
 * per flag and never per event (the caller memoizes the result).
 */
export async function evaluateNativeBackgroundTelemetry(
  env: TelemetryEnv | null | undefined,
  deps: EvaluateFeatureFlagDeps = {},
): Promise<NativeBackgroundTelemetryEvaluation> {
  const { requests, verdicts } = await evaluateFeatureFlagVerdicts(
    [
      {
        key: NATIVE_BACKGROUND_TELEMETRY_FLAG,
        defaultValue: NATIVE_BACKGROUND_TELEMETRY_FLAG_DEFAULT,
      },
    ],
    NATIVE_BACKGROUND_TELEMETRY_DISTINCT_ID,
    env,
    deps,
  );
  const snapshot: Record<string, boolean> = {};
  const resolved: Record<string, boolean> = {};
  for (const [index, flag] of requests.entries()) {
    const verdict = verdicts[index]!;
    snapshot[flag.key] = verdict.value === true;
    if (verdict.resolved) resolved[flag.key] = verdict.value === true;
  }
  return { snapshot, resolved };
}

/**
 * Evaluate the telemetry flags' snapshot for this deployment. Returns the
 * bounded `{ <flagKey>: <value> }` map the gate reads and the flag-called
 * capture carries -- one evaluateFeatureFlagSnapshot call, not one per flag.
 */
export async function evaluateNativeBackgroundTelemetrySnapshot(
  env: TelemetryEnv | null | undefined,
  deps: EvaluateFeatureFlagDeps = {},
): Promise<Record<string, boolean>> {
  return (await evaluateNativeBackgroundTelemetry(env, deps)).snapshot;
}

/**
 * The gate's verdict for a snapshot: true unless the switch evaluated
 * explicitly OFF. An absent key (a caller reusing an older snapshot, or a
 * narrowed one) therefore stays admitted -- the fail-closed direction for a
 * telemetry switch is the status quo, never silence.
 */
export function nativeBackgroundTelemetryEnabled(
  snapshot: Record<string, unknown> | null | undefined,
): boolean {
  return snapshot?.[NATIVE_BACKGROUND_TELEMETRY_FLAG] !== false;
}
