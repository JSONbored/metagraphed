import { sha256Hex } from "./sha256-hex.ts";
import {
  acceptedMcpConversationId,
  mcpConversationHandle,
} from "./mcp-conversation.ts";
import type { TimingMark } from "./request-timing.ts";
// Typed PostHog usage-event wrapper for the Worker backend (#6030 / #366).
//
// Single chokepoint for product-usage capture: callers pass an allowlisted
// UsageEvent; this module owns the PostHog event name/properties and posts
// them straight to PostHog's public capture API with fetch.
// Nothing outside this file should construct a raw PostHog event.
//
// This module does not import `posthog-node`, and the reason is NARROWER than
// it used to claim. The old rationale was that the SDK's ~40 KiB "pushes the
// deployable bundle past the limit outright", because the Worker entry was
// "already within a few KiB of Cloudflare's 1 MiB script limit". Both halves
// were wrong (#9059): Cloudflare's gzipped limit is 10 MB on Workers Paid,
// not 1 MiB, and this entry measures ~531 KiB — about 5% of budget. The SDK
// was always affordable, and that false constraint is what justified hand-
// writing a PostHog client here for as long as it stood.
//
// What remains true is only the runtime-shape argument: posthog-node is built
// for a long-lived Node process (background batching, flush intervals,
// shutdown draining), none of which survives a Workers isolate that may be
// evicted between requests — a batched event is a dropped event here. The
// usage/AI-event capture below is therefore one fetch per event to the
// documented capture endpoint, which is the platform-native transport.
//
// That argument does NOT extend to EXCEPTION capture, where the SDK's value
// is the frame/stack shaping rather than its transport (see #9048: months of
// unsymbolicated stacks from a hand-maintained wire shape). Bundle size is no
// longer a reason to hand-roll anything.
//
// Safe no-op when POSTHOG_PROJECT_TOKEN is unset — self-hosters / local / CI
// see zero behavior change. Never throws.

import { asJsonObject } from "../schemas-src/json-request.ts";

import { ErrorTracking } from "@posthog/core";
import { z } from "zod";

import { registerModuleStateReset } from "./module-state-registry.ts";
import type { FeedbackInput } from "../schemas-src/mcp-tools/feedback.ts";

// Official @posthog/mcp MCP Analytics contract values. The package's only
// exported entry point imports posthog-node and Node built-ins (path/fs/os),
// which the browser-safe Worker bundle (workers/wss-lb.ts) cannot resolve, and
// it publishes no browser-safe constants/input-helper subpath. Mirror the
// official wire names here rather than pulling Node-only SDK code into the
// Worker bundle; tests assert these exact event/property names and shapes.
const MCP_OFFICIAL_EVENT = {
  Feedback: "$mcp_feedback",
  ToolCall: "$mcp_tool_call",
  UnknownTool: "$mcp_unknown_tool",
  Initialize: "$mcp_initialize",
  ToolsList: "$mcp_tools_list",
  ResourceRead: "$mcp_resource_read",
  ResourcesList: "$mcp_resources_list",
  PromptsList: "$mcp_prompts_list",
  PromptGet: "$mcp_prompt_get",
  InputRequired: "$mcp_input_required",
  MissingCapability: "$mcp_missing_capability",
} as const;

const MCP_OFFICIAL_PROPERTY = {
  Interface: "$mcp_interface",
  SessionSource: "$mcp_session_source",
  ServerBuild: "$mcp_server_build",
  ResourceName: "$mcp_resource_name",
  DurationMs: "$mcp_duration_ms",
  IsError: "$mcp_is_error",
  ErrorType: "$mcp_error_type",
  ErrorMessage: "$mcp_error_message",
  Parameters: "$mcp_parameters",
  Response: "$mcp_response",
} as const;

/** Env var holding the PostHog project API token (wrangler secret). */
export const POSTHOG_PROJECT_TOKEN_ENV = "POSTHOG_PROJECT_TOKEN";

/** Optional PostHog host override (defaults to PostHog US cloud). */
export const POSTHOG_HOST_ENV = "POSTHOG_HOST";

const DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com";

/**
 * Fallback distinct_id for a Worker-side product event with no resolved caller.
 *
 * ONE ID FOR EVERY CALLER, which is what it was for two surfaces and is now
 * only a fallback. Measured 2026-08-12: 3,962 REST events across 142 routes in
 * six hours, all on this string -- so `uniq(distinct_id)` answered 1 no matter
 * how many clients were behind it, and every person-level REST question
 * ("how many callers", "is this one client looping or a hundred") was
 * unanswerable by construction. It surfaced while diagnosing #10606, where
 * 1,044 /chain/stream refusals could not be attributed to one browser or a
 * farm, and the geoip fallback (37.751/-97.822, MaxMind's US centroid) could
 * not separate them either.
 *
 * The MCP surface has always resolved a real caller (`github:` / `mcp-session:`);
 * REST never did. See resolveUsageDistinctId in workers/api.ts.
 */
export const USAGE_EVENT_DISTINCT_ID = "metagraphed-worker";

/**
 * The namespace an API-key-authenticated REST caller is counted under.
 *
 * A real, already-known identity -- the account the key belongs to -- so this
 * is the one REST namespace that mints a person profile, the same way
 * `github:` does on the MCP side.
 */
export const USAGE_ACCOUNT_NAMESPACE = "account:";

/**
 * The namespace an anonymous REST caller is counted under.
 *
 * A SALTED HASH OF THE CLIENT IP, never the IP. Unsalted would not be
 * pseudonymous at all: the IPv4 space is 2^32, so a rainbow table over it is
 * minutes of work and the "hash" would be a reversible encoding of an address.
 * The salt lives in a Worker secret (USAGE_DISTINCT_ID_SALT_ENV) and never
 * leaves the edge.
 *
 * Counts CALLERS, not people: everyone behind one NAT counts once, and one
 * caller that changes address counts twice. That is the honest resolution of
 * an IP and the reason this namespace is named for the address rather than
 * for a user.
 */
export const USAGE_ANONYMOUS_NAMESPACE = "ip:";

/**
 * The namespace a calling Worker is counted under.
 *
 * A Worker-to-Worker subrequest carries no client address and is still a
 * caller. `cf-worker` is set by Cloudflare rather than by the sender, so it is
 * trustworthy and low-cardinality (one value per calling Worker) -- the same
 * reason `resolveUsageClient` already trusts it for the `client` dimension.
 *
 * Never a person: it is a piece of software, and #9004 found one such caller
 * (`zeronode.workers.dev`) accounting for 82% of `block-detail` -- so this
 * namespace can be high-VOLUME while staying tiny in cardinality, which is
 * exactly the shape that must not mint profiles.
 */
export const USAGE_WORKER_NAMESPACE = "worker:";

/**
 * Worker secret holding the salt for the anonymous-caller hash.
 *
 * UNSET IS A SUPPORTED STATE, and it degrades to the pre-#10606 behaviour:
 * every anonymous caller collapses back onto USAGE_EVENT_DISTINCT_ID. A
 * missing secret must never be allowed to emit an UNSALTED hash, which is the
 * one outcome worse than the status quo -- so the absence is checked, not
 * defaulted.
 */
export const USAGE_DISTINCT_ID_SALT_ENV = "USAGE_DISTINCT_ID_SALT";

/**
 * How many hex characters of the salted digest ride in the distinct_id.
 *
 * 16 hex chars = 64 bits. At even a million distinct callers the birthday
 * bound puts a single collision at ~3e-8, so two callers sharing an id is not
 * a rate that can move a count -- and a shorter id keeps the property small on
 * an event this project emits ~1.1M times a day.
 */
export const USAGE_ANONYMOUS_ID_HEX_LENGTH = 16;

/**
 * The `ip:` distinct_id for one client address.
 *
 * ONE IMPLEMENTATION for every surface. REST and MCP both need to answer "how
 * many callers", and two hashes of the same address that disagreed would make
 * the same client count as two -- which is the failure this whole namespace
 * exists to remove. Callers resolve the address (through `resolveClientIp`, so
 * the answer agrees with the rate limiters) and decide whether it is
 * attributable; this only turns one into an id.
 *
 * Returns undefined for a missing salt or a blank address, so the single place
 * that can emit an UNSALTED hash is nowhere.
 */
export async function anonymousUsageDistinctId(
  salt: string | undefined,
  clientIp: string | undefined,
): Promise<string | undefined> {
  if (!salt || !clientIp) return undefined;
  const hex = (await sha256Hex(`${salt}:${clientIp}`)).slice(
    0,
    USAGE_ANONYMOUS_ID_HEX_LENGTH,
  );
  return `${USAGE_ANONYMOUS_NAMESPACE}${hex}`;
}

/** PostHog event name owned by this wrapper — do not emit it elsewhere. */
export const USAGE_EVENT_NAME = "usage_event";

// --- usage_event sampling (free-tier budget) ---------------------------------
//
// WHY SAMPLE AT ALL. `usage_event` is one capture per request and ~99.7% of
// this project's PostHog volume: measured 2026-08-02, ~545K/day (16.4M/month)
// against a 1M/MONTH free tier. Exceeding the tier does not bill -- it DROPS
// events, and it drops them indiscriminately, which means an unsampled
// usage_event firehose would silently take `$exception` down with it. Sampling
// the firehose is what protects the error inbox.
//
// WHY NOT ONE FLAT RATE. The traffic shape is extreme: `block-detail` alone is
// 85.5% of all usage events (116,362 of 136,088 in a 6-hour window). A single
// rate low enough to fit the budget would leave the entire long tail
// statistically empty while that one route still dominated the sample. So the
// default rate governs the tail and a per-route map governs the head.
//
// WHY A MAP RATHER THAN A NAMED VAR PER ROUTE (the shape tracing.ts uses for
// its two surfaces): the hot route MOVES. It was
// /api/v1/internal/chain-firehose-ingest (#9005 excluded it), then
// `block-detail` (#9004). A JSON map keeps re-tuning a config change instead
// of a code change.
//
// WHAT IS NEVER SAMPLED, on purpose:
//   - FAILURES (`ok: false`). They are a rounding error by volume and the
//     entire point of the dataset when something breaks; dropping 80% of a
//     rare failure is how an incident becomes invisible.
//   - MCP tool calls (`mcpTool` set). Low-volume (~2K/day across every MCP
//     event) and the product's core signal -- ADR 0027's "does anyone actually
//     authenticate/call tools?" question cannot be answered from a sample.
//
// HOW TO COUNT SAMPLED DATA. Every capture that was subject to a rate below 1
// carries `sample_rate`, so the honest aggregate is a WEIGHTED one:
//     SELECT sum(1 / coalesce(toFloat(properties.sample_rate), 1)) ...
// rather than count(). Unsampled captures omit the property entirely (so the
// coalesce is what makes one query correct across both), which also keeps the
// payload and every pre-existing dashboard query unchanged when sampling is
// off.

/** Fallback sample rate for usage_event, as a wrangler var (e.g. "0.2"). */
export const POSTHOG_USAGE_SAMPLE_RATE_ENV = "POSTHOG_USAGE_SAMPLE_RATE";

/** Per-route overrides, a JSON object of route label -> rate (e.g.
 * `{"block-detail":0.01}`). Routes absent from the map use the default. */
export const POSTHOG_USAGE_SAMPLE_RATES_ENV = "POSTHOG_USAGE_SAMPLE_RATES";

// Unsampled by default, and deliberately so: a Math.random() gate cannot be
// no-op'd by isUsageTelemetryConfigured the way every other capture here can
// (that only checks for a token), so an on-by-default rate would make every
// existing test that mocks fetch with a real token and asserts an exact call
// count randomly flaky. Requiring an explicit rate keeps test call-count
// assertions deterministic by construction (no test sets these vars) while a
// real deployment sets them once, in wrangler.jsonc. Same reasoning, and the
// same default, as POSTHOG_TRACES_SAMPLE_RATE in src/tracing.ts.
const DEFAULT_USAGE_SAMPLE_RATE = 1;

// Single-entry memo of the parsed override map, keyed on the raw var text so
// it re-parses if the value ever differs -- a per-request JSON.parse at this
// module's call volume is pure waste.
//
// Registered with the module-state registry because this IS observable across
// test files under `isolate: false`, even though the memo returns the same
// answer for the same input: the malformed-map console.error below fires once
// per distinct raw value, so without a reset a second file's identical
// malformed map would stay silent and its assertion would fail depending on
// file order.
let usageSampleRatesRaw: string | undefined;
let usageSampleRatesParsed: Record<string, number> = {};

registerModuleStateReset("src/usage-telemetry.ts", () => {
  usageSampleRatesRaw = undefined;
  usageSampleRatesParsed = {};
  // The $exception storm guard's per-fingerprint window (declared below).
  // Without this a burst in one test file would throttle the first capture of
  // the next file, which is precisely the cross-file channel this registry
  // exists to close.
  exceptionThrottle.clear();
  // Same hazard, same reason, for the MCP refusal guard (#9639).
  mcpRefusalThrottle.clear();
  // And for the unreported-fault line (logUnreportedException below).
  unreportedThrottle.clear();
  // Throttle for bounded capture-delivery failure diagnostics.
  captureFailureThrottle.clear();
});

function parseRate(value: unknown): number | undefined {
  // An empty or whitespace-only var is UNSET, not zero. Number("") is 0,
  // which is a perfectly valid rate meaning "sample nothing" -- so without
  // this guard, a var set to "" (a stray wrangler edit, a CI secret that
  // resolved to nothing) would silently take usage telemetry entirely dark
  // while every other signal looked healthy.
  if (typeof value === "string" && !value.trim()) return undefined;
  const rate = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) return undefined;
  return rate;
}

function usageSampleRatesByRoute(
  env: TelemetryEnv | null | undefined,
): Record<string, number> {
  const raw = env?.[POSTHOG_USAGE_SAMPLE_RATES_ENV];
  if (typeof raw !== "string" || !raw.trim()) return {};
  if (raw === usageSampleRatesRaw) return usageSampleRatesParsed;
  const parsed: Record<string, number> = {};
  try {
    for (const [route, value] of Object.entries(
      asJsonObject(JSON.parse(raw)) ?? {},
    )) {
      const rate = parseRate(value);
      if (rate !== undefined) parsed[route] = rate;
    }
  } catch {
    // A malformed map must never take telemetry (or the request) down: fall
    // back to the default rate for every route, and say so once per isolate.
    console.error(
      `[usage-telemetry] ${POSTHOG_USAGE_SAMPLE_RATES_ENV} is not valid JSON; using the default rate for every route`,
    );
  }
  usageSampleRatesRaw = raw;
  usageSampleRatesParsed = parsed;
  return parsed;
}

/**
 * Route-label namespace for the MCP protocol methods (`mcp:initialize`,
 * `mcp:ping`, `mcp:resources/read`, ...).
 *
 * Declared HERE and imported by the minting site
 * (scheduleMcpProtocolUsageEvent, src/mcp-server.ts) rather than written as a
 * literal in both: the sampling exemption below and the label that has to
 * match it are one decision, and a copy of the string in each file is a
 * silent divergence waiting to happen -- exactly the failure this exemption
 * is fixing, where the intent lived in one file and the implementation in
 * another.
 */
export const MCP_PROTOCOL_ROUTE_PREFIX = "mcp:";

/**
 * The one MCP protocol method that does NOT inherit the never-sampled
 * exemption below.
 *
 * The exemption's stated premise is a volume one: "The whole MCP surface is
 * ~2K events/day against a REST firehose three orders of magnitude larger, so
 * exempting it costs nothing the sampling was introduced to save." Measured
 * 2026-08-10, `mcp:ping` ALONE ran ~175/hour -- ~4,200/day, more than twice
 * the entire surface the premise was priced on, and 13% of every analytics
 * event the project captured that day. The premise held when it was written
 * and a single client polling ping invalidated it.
 *
 * It is also the one method whose exemption buys nothing. The rest of the
 * `mcp:` surface answers ADR 0027's "does anyone actually authenticate/call
 * tools?"; a keepalive answers whether a transport is still open, which
 * $mcp_initialize already establishes and which no dashboard reads. Sampled
 * rather than dropped so a ping storm stays VISIBLE as a weighted count
 * (sum(1/sample_rate)) instead of becoming an absence nobody can distinguish
 * from a quiet day.
 */
export const MCP_PING_ROUTE = `${MCP_PROTOCOL_ROUTE_PREFIX}ping`;

/** The sample rate that applies to one usage event: 1 for anything never
 * sampled (failures, every MCP surface), otherwise the route override,
 * otherwise the deployment default. */
export function resolveUsageSampleRate(
  env: TelemetryEnv | null | undefined,
  event: UsageEvent,
): number {
  if (event.ok === false) return 1;
  if (sanitizeLabel(event.mcpTool) !== undefined) return 1;
  const route = sanitizeLabel(event.route);
  // The `mcpTool` check above exempts tools/call and nothing else, because
  // that is the only MCP event that carries a tool name. Every OTHER MCP
  // protocol method -- ping, resources/read, prompts/get, the notifications --
  // arrives here with `route: "mcp:<method>"` and no `mcpTool`, so it fell
  // through to the REST default and was sampled at 5%: 95% of the MCP
  // protocol surface dropped, by accident, while this module's own header
  // says MCP is "the product's core signal" and must not be sampled.
  //
  // The whole MCP surface is ~2K events/day against a REST firehose three
  // orders of magnitude larger, so exempting it costs nothing the sampling
  // was introduced to save.
  // MCP_PING_ROUTE is carved back out and falls through to the override
  // map/default below -- see its declaration for the measurement that
  // invalidated this exemption's own volume premise.
  if (
    route !== undefined &&
    route.startsWith(MCP_PROTOCOL_ROUTE_PREFIX) &&
    route !== MCP_PING_ROUTE
  ) {
    return 1;
  }
  if (route !== undefined) {
    const override = usageSampleRatesByRoute(env)[route];
    if (override !== undefined) return override;
  }
  return (
    parseRate(env?.[POSTHOG_USAGE_SAMPLE_RATE_ENV]) ?? DEFAULT_USAGE_SAMPLE_RATE
  );
}

// Cap free-form string fields so a buggy caller can't ship unbounded payloads.
const MAX_LABEL_CHARS = 256;

// Agent intent is prose, not an identifier, so it needs a ceiling of its own
// (#9642). MAX_LABEL_CHARS is sized for a tool or route name and would cut a
// real sentence mid-clause; this is long enough for the one-or-two-sentence
// answer the argument's description asks for, and short enough that an agent
// pasting an entire system prompt into it cannot ship that on every call.
const MAX_MCP_INTENT_CHARS = 2048;

// Ceiling on $mcp_listed_tool_names entries. The catalogue is ~240 tools and
// grows by ones; 512 leaves headroom for years of additions while bounding
// what a misplumbed caller could ship on an unsampled event.
const MAX_MCP_LISTED_TOOL_NAMES = 512;

/**
 * A trimmed string capped at `max`, or undefined when there is nothing to say.
 *
 * Separate from sanitizeLabel purely because the LIMIT differs -- the
 * empty/non-string/trim rules are identical, and duplicating them was the
 * alternative.
 */
function trimToLength(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

// ─── deployment dimensions (environment / release) ──────────────────────────
//
// Every event this module emits was, until now, indistinguishable from every
// other deployment's: there was no environment and no version on the wire. Two
// concrete consequences, both observed in the live project:
//
//   1. A `wrangler dev` session on a developer's machine captures into the
//      SAME PostHog project as production. Error Tracking showed issues whose
//      stack frames resolve to `.wrangler/tmp/dev-*` paths inside a local
//      worktree, interleaved with real production faults and counted in the
//      same Issue. Nothing in the payload could separate them.
//   2. A regression could not be pinned to the deploy that introduced it,
//      which is exactly what $mcp_server_version already buys on the MCP
//      events -- the other surfaces simply never got the equivalent.
//
// CF_VERSION_METADATA is Cloudflare's own `version_metadata` binding (declared
// in wrangler.jsonc since the Worker was set up, and until now never read by
// anything). A real deployment always carries a version id; a local
// `wrangler dev` isolate has no deployed version to report. That asymmetry is
// the environment signal, so this needs no new var to configure and no
// per-deployment step someone can forget -- which a plain `vars` entry could
// not achieve anyway, since `wrangler dev` reads the same wrangler.jsonc and
// would inherit whatever it said.
//
// The failure mode if that asymmetry ever stops holding is deliberately
// benign: an event is labelled `production` when it wasn't, which is exactly
// the status quo this replaces -- never the reverse (a real production fault
// hidden under a `development` label).

/** PostHog property carrying which deployment emitted an event. */
export type DeploymentEnvironment = "production" | "development";

/**
 * Resolve the environment/release pair for this isolate. Never throws: an
 * absent or malformed binding degrades to `development` with no release,
 * because a telemetry dimension must never be the thing that breaks a request.
 *
 * Typed `Partial<WorkerVersionMetadata>` against Cloudflare's own generated
 * binding type (workers/workerd-runtime.d.ts) rather than a hand-written
 * shape -- but PARTIAL, because the generated type describes the binding as it
 * exists on a real deployment, and the case this function exists to detect is
 * precisely the one where it does not.
 */
export function resolveDeployment(env: TelemetryEnv | null | undefined): {
  environment: DeploymentEnvironment;
  release?: string;
} {
  const metadata = env?.CF_VERSION_METADATA;
  const id = sanitizeLabel(metadata?.id);
  if (id !== undefined) {
    // Prefer the human-meaningful tag when the deployment set one; the id is a
    // UUID and is always present, so it is the dependable fallback.
    const tag = sanitizeLabel(metadata?.tag);
    return { environment: "production", release: tag ?? id };
  }
  // The native application has no Cloudflare version binding. Its packager
  // stamps the exact public source revision on every owner instead; without
  // this fallback every native event was mislabelled as development.
  const nativeRelease = sanitizeLabel(env?.METAGRAPH_RELEASE);
  if (nativeRelease !== undefined) {
    return { environment: "production", release: nativeRelease };
  }
  return { environment: "development" };
}

/** Stamp environment/release onto any outgoing property bag. Shared by every
 * recorder here so a breakdown behaves identically whichever event it starts
 * from -- the same discipline assignMcpAttribution already applies. */
function assignDeployment(
  properties: Record<string, unknown>,
  env: TelemetryEnv | null | undefined,
): void {
  const { environment, release } = resolveDeployment(env);
  properties.environment = environment;
  if (release !== undefined) {
    properties.release = release;
    // PostHog Error Tracking reads `$exception_releases` for its own
    // release-filtering UI; carrying both means the generic `release`
    // dimension works on usage/AI events too, from one resolution.
    properties.$exception_releases = [release];
  }
}

/** REST/GraphQL route path (no query string / bodies) or MCP tool name (no
 * arguments / response content); ok/durationMs describe the outcome. */
export interface UsageEvent {
  /** Match the native MCP event's reporting window even if the call crosses it. */
  timestampMs?: number;
  route?: string;
  mcpTool?: string;
  /** Verified monitor and pre-dispatch failure dimensions for MCP usage. */
  probe?: string;
  taskCreationRefused?: boolean;
  ok: boolean;
  durationMs: number;
  // #8963: the dimensions that make 6M events/month queryable. Before these,
  // usage_event carried route + ok + duration_ms and nothing else -- most of a
  // free tier spent on three columns, with no way to ask "which method", "was
  // that a client error or ours", or "who is generating this".
  /** HTTP method, uppercased. Absent for non-HTTP emitters (cron jobs, MCP). */
  method?: string;
  /** Response status class: "2xx" | "3xx" | "4xx" | "5xx". Distinguishes a
   * route correctly rejecting a bad request from a route that broke -- `ok`
   * alone folds every 4xx in with the 2xxs. */
  statusClass?: string;
  /** Coarse caller bucket from the User-Agent (name only, no version), so
   * traffic is attributable without the high-cardinality raw header. */
  client?: string;
  /**
   * #8993: "anonymous", or the tier of a verified mg_ key, on the MCP protocol
   * paths (ADR 0027). Declared HERE and not only on McpToolCallEvent because
   * scheduleToolUsageEvent takes a loose Row -- an undeclared field typechecks
   * at every call site and is then silently dropped by the property assembly
   * below, which is the exact class of miss the repo has hit before.
   */
  authTier?: string;
  // metagraphed#7726: one of the fixed literal codes a `toolError`-style
  // helper produces (e.g. "invalid_params", "auth_required",
  // "credential_not_supported", "upstream_unavailable", "internal_error") --
  // NEVER a caller-derived value or free-form error message. Only meaningful
  // when `ok` is false; omitted (not just falsy) for a successful call.
  errorCode?: string;
  /**
   * #9900: marks a failure this system EXPECTS and already handles -- an R2
   * SQL 429 or timeout, a projection lane declining to compute. Set only by
   * `recordExceptionEvent`'s expected-condition path; it is what lets a query
   * separate "we are being rate-limited" from "a route broke", both of which
   * are `ok: false`.
   */
  expected?: boolean;
  /** Outcome of an earlier single-exec wrapper bridge, when a raw registered
   * tool (invoke_tool / invoke_read_tool) dispatched another effective tool. */
  execToolCallName?: string;
  /** Task correlation for calls executed under MCP 2025-11-25 tasks. */
  taskId?: string;
  /**
   * Occurrences of this same refusal suppressed by the storm guard since the
   * previous emission (#9639). Carried on the event that gets through so the
   * suppressed volume stays measurable instead of disappearing.
   */
  suppressedOccurrences?: number;
  /**
   * #9900: query attribution carried over from `ExceptionEvent` when an
   * expected query-engine failure is recorded here instead of as an
   * exception. Same meaning as the fields of the same name on
   * `ExceptionEvent` -- without them, moving r2-sql's 429s and timeouts off
   * the error product would have silently discarded the per-query
   * attribution #9459 added.
   */
  queryKind?: string;
  queryShape?: string;
  /**
   * #14205: an ALREADY-EVALUATED feature-flag snapshot (flag key -> boolean),
   * attached to the event in PostHog's `$feature/<key>` +
   * `$active_feature_flags` convention so a rollout can be broken down by the
   * flag state it ran under. This module only PROJECTS the verdict -- it
   * never evaluates one: evaluation is feature-flags.ts's coarse per-process
   * memo, resolved by the caller before the event exists. Bounded by
   * featureFlagSnapshotProperties (count and key length capped, non-boolean
   * values dropped), so the attachment cannot become a high-cardinality
   * channel.
   */
  featureFlags?: Record<string, boolean> | null;
}

/** Public capture endpoint, appended to the resolved PostHog host. */
export const POSTHOG_CAPTURE_PATH = "/i/v0/e/";

/** Default ceiling for one capture request; bounded so delivery cannot hang. */
const POSTHOG_CAPTURE_TIMEOUT_MS = 10_000;

export interface RecordUsageEventDeps {
  /** Injectable fetch (tests). */
  fetch?: typeof fetch;
  /** Bounded capture-request timeout in ms (defaults to 10s; tests may lower). */
  captureTimeoutMs?: number;
  /** Override distinct_id (tests). */
  distinctId?: string;
  /** Injectable [0,1) source for the sampling gate (tests) -- keeps a
   * sampled deployment's behavior deterministic under assertion. */
  random?: () => number;
  /** Injectable cross-isolate storm gate (#9900). Same reason
   * `admitExceptionCapture` is exported: "was it held by the FLEET-wide
   * gate" is otherwise indistinguishable from "was it held locally" or
   * "was it a no-op", and the distinction is the entire point of the fix. */
  admitShared?: typeof admitExceptionCaptureShared;
}

// #8963: best-effort client identity from the User-Agent, for the tool calls
// that carry no session to link back to an initialize handshake. MCP HTTP
// clients send a conventional `name/version` first token (claude-code/2.1.220,
// mcporter/0.12.3, python-httpx/0.27.0), so the first token before any space
// is split on its last "/". Anything that doesn't fit that shape yields a name
// with no version rather than a guess. Capped well under the telemetry
// module's own label cap so a hostile UA can't dominate a payload.
const MAX_USER_AGENT_CLIENT_CHARS = 80;

export function parseUserAgentClient(userAgent: unknown): {
  clientName?: string;
  clientVersion?: string;
} {
  if (typeof userAgent !== "string") return {};
  const token = userAgent.trim().split(/\s+/)[0] ?? "";
  if (!token) return {};
  const slash = token.lastIndexOf("/");
  // A leading "/" (or a bare "/") leaves no name -- treat the whole token as
  // the name rather than emitting an empty one.
  const name = slash > 0 ? token.slice(0, slash) : token;
  const version = slash > 0 ? token.slice(slash + 1) : "";
  if (!name) return {};
  return {
    clientName: name.slice(0, MAX_USER_AGENT_CLIENT_CHARS),
    ...(version
      ? { clientVersion: version.slice(0, MAX_USER_AGENT_CLIENT_CHARS) }
      : {}),
  };
}

/** True when this deployment has a non-empty PostHog project token configured. */
/**
 * What the telemetry path needs from its environment, and nothing else.
 *
 * NAMED MINIMAL CONTRACT, following `SurfaceCredentialEnv`'s precedent rather
 * than taking the whole ambient `Env` (metagraphed#11339). The difference is
 * not stylistic: `Env` is an INTERFACE, so it has no implicit index signature
 * and cannot be satisfied by a caller holding a structural bag -- which is why
 * the retired write-buffer Durable Object was passing `BufferEnv` through five
 * `as unknown as Parameters<…>` casts to reach this function. A cast at a
 * boundary that is only about five optional strings.
 *
 * Every field is optional and every read below type-guards what it finds
 * (`typeof token === "string"`), because an unset runtime var reads as
 * `undefined` rather than absent. So this describes the KEYS this module looks
 * up, and the guards remain the thing that decides whether a value is usable.
 *
 * NOT A ZOD SCHEMA, deliberately: these are platform-injected bindings read
 * once per invocation, not a payload crossing a wire. The repo's parsed
 * boundaries are the wire ones -- `schemas-src/lakehouse.ts` for rows,
 * `foreign-wire.ts` for third-party bodies -- and this is neither.
 */
export interface TelemetryEnv {
  POSTHOG_PROJECT_TOKEN?: string;
  POSTHOG_HOST?: string;
  POSTHOG_USAGE_SAMPLE_RATE?: string;
  POSTHOG_USAGE_SAMPLE_RATES?: string;
  POSTHOG_EXCEPTION_STORM_WINDOW_MS?: string;
  /** Stamped onto every event by `assignDeployment`. */
  CF_VERSION_METADATA?: Partial<WorkerVersionMetadata>;
  /** Exact source revision stamped by the native application's packager. */
  METAGRAPH_RELEASE?: string;
  /** The shared storm gate's window store -- see `admitExceptionCaptureShared`. */
  METAGRAPH_CONTROL?: ExceptionStormKv;
}

export function isUsageTelemetryConfigured(
  env: TelemetryEnv | null | undefined,
): boolean {
  const token = env?.[POSTHOG_PROJECT_TOKEN_ENV];
  return typeof token === "string" && token.trim().length > 0;
}

// ─── $feature/* event-property convention (#14205) ──────────────────────────
//
// The projection of an evaluated feature-flag snapshot onto PostHog's own
// event-property convention lives HERE, not in feature-flags.ts, because this
// module owns event-property assembly for every capture (see the header:
// nothing outside this file constructs a raw PostHog event). feature-flags.ts
// -- the convention's other consumer, for its $feature_flag_called report --
// already depends on this module, so it imports the projection like any other
// caller; the reverse import would cycle.

/** Ceiling on a flag key's length wherever one crosses a boundary here --
 * snapshot inputs, $feature/* property names. Matches the label cap this
 * module applies to every identifier it ships (MAX_LABEL_CHARS). */
export const MAX_FEATURE_FLAG_KEY_CHARS = 256;

/** Ceiling on how many flags one evaluated snapshot carries. A snapshot is
 * attached to analytics as one $feature/<key> property per flag, so an
 * unbounded request would ship an unbounded payload on every event. */
export const MAX_FEATURE_FLAG_SNAPSHOT_FLAGS = 32;

/**
 * Project an evaluated snapshot onto PostHog's event-property convention:
 * one `$feature/<flagKey>` property per flag, plus `$active_feature_flags`
 * naming the ones that evaluated on. That is the shape PostHog's own SDKs
 * stamp on captured events and the shape its rollout analysis reads, so any
 * event carrying these properties can be broken down by flag state without
 * inventing a vocabulary. Bounded like the snapshot itself -- keys and count
 * are capped, non-boolean values dropped -- so attaching it can never ship an
 * unbounded or caller-shaped payload.
 */
export function featureFlagSnapshotProperties(
  snapshot: Record<string, unknown> | null | undefined,
): Record<string, boolean | string[]> {
  const properties: Record<string, boolean | string[]> = {};
  if (snapshot === null || typeof snapshot !== "object") return properties;
  const active: string[] = [];
  let kept = 0;
  for (const [rawKey, value] of Object.entries(snapshot)) {
    if (kept >= MAX_FEATURE_FLAG_SNAPSHOT_FLAGS) break;
    const key = rawKey.trim();
    if (
      !key ||
      key.length > MAX_FEATURE_FLAG_KEY_CHARS ||
      typeof value !== "boolean"
    ) {
      continue;
    }
    properties[`$feature/${key}`] = value;
    if (value) active.push(key);
    kept += 1;
  }
  if (active.length > 0) {
    properties.$active_feature_flags = active.sort();
  }
  return properties;
}

/**
 * Build the allowlisted PostHog properties object, or null when the event is
 * too malformed to record (missing ok / non-finite duration).
 */
export function usageEventProperties(
  event: UsageEvent | null | undefined,
): Record<string, string | number | boolean | string[]> | null {
  if (!event || typeof event !== "object") return null;
  if (typeof event.ok !== "boolean") return null;
  if (
    typeof event.durationMs !== "number" ||
    !Number.isFinite(event.durationMs) ||
    event.durationMs < 0
  ) {
    return null;
  }

  const properties: Record<string, string | number | boolean | string[]> = {
    ok: event.ok,
    // Coarse integer ms — drop sub-ms noise; clamp absurd values at 24h.
    duration_ms: Math.min(Math.round(event.durationMs), 86_400_000),
  };

  const route = sanitizeLabel(event.route);
  if (route !== undefined) properties.route = route;

  const mcpTool = sanitizeLabel(event.mcpTool);
  if (mcpTool !== undefined) properties.mcp_tool = mcpTool;
  const probe = sanitizeLabel(event.probe);
  if (probe !== undefined) properties.mcp_probe = probe;
  if (event.taskCreationRefused === true)
    properties.task_creation_refused = true;

  // metagraphed#7726: categorizes WHY a failed call failed, so analytics can
  // break failures down by cause instead of only a success/fail ratio. Only
  // ever one of a small set of literal codes this codebase itself defines
  // (see UsageEvent.errorCode) -- sanitizeLabel is reused here purely for
  // defense-in-depth (the same cap every other free-ish-form field gets),
  // not because this field is expected to need it.
  const errorCode = sanitizeLabel(event.errorCode);
  if (errorCode !== undefined) properties.error_code = errorCode;

  // #8963 dimensions. Each is omitted (not defaulted) when absent, matching
  // the contract every other optional field here already follows.
  const method = sanitizeLabel(event.method);
  if (method !== undefined) properties.method = method.toUpperCase();

  const statusClass = sanitizeLabel(event.statusClass);
  if (statusClass !== undefined) properties.status_class = statusClass;

  const client = sanitizeLabel(event.client);
  if (client !== undefined) properties.client = client;

  const authTier = sanitizeLabel(event.authTier);
  if (authTier !== undefined) properties.auth_tier = authTier;

  const execToolCallName = sanitizeLabel(event.execToolCallName);
  if (execToolCallName !== undefined) {
    properties.exec_tool_call_name = execToolCallName;
  }

  const taskId = sanitizeLabel(event.taskId);
  if (taskId !== undefined) properties.task_id = taskId;

  if (
    typeof event.suppressedOccurrences === "number" &&
    Number.isInteger(event.suppressedOccurrences) &&
    event.suppressedOccurrences > 0
  ) {
    properties.suppressed_occurrences = Math.min(
      event.suppressedOccurrences,
      1_000_000_000,
    );
  }

  // #9900 dimensions. Same omitted-not-defaulted contract as everything
  // above: an ordinary usage event's payload is byte-for-byte unchanged, so
  // every pre-existing query keeps working.
  if (event.expected === true) properties.expected = true;

  const queryKind = sanitizeLabel(event.queryKind);
  if (queryKind !== undefined) properties.query_kind = queryKind;

  const queryShape = sanitizeLabel(event.queryShape);
  if (queryShape !== undefined) properties.query_shape = queryShape;

  // #14205: the caller's memoized feature-flag snapshot, attached in the
  // $feature/<key> + $active_feature_flags convention. Same omitted-not-
  // defaulted contract as every field above: an event with no snapshot
  // (absent, null, or an empty/degraded one) is byte-for-byte unchanged.
  Object.assign(properties, featureFlagSnapshotProperties(event.featureFlags));

  return properties;
}

/**
 * Map an HTTP status to its class label (#8963). Anything outside 100-599 is
 * not a status we produced, so it yields undefined rather than a bucket that
 * would quietly absorb garbage.
 */
export function statusClassOf(status: unknown): string | undefined {
  if (typeof status !== "number" || !Number.isFinite(status)) return undefined;
  if (status < 100 || status > 599) return undefined;
  return `${Math.floor(status / 100)}xx`;
}

/**
 * Is this caller a person PostHog should keep a profile for?
 *
 * THE SINGLE PREDICATE, because there were two and they disagreed. The MCP
 * gate keyed only on `github:` while the usage gate keyed on `github:` OR
 * `account:`, so a key-authenticated MCP caller was a person on one capture
 * and not on the other -- and PostHog creates the profile when ANY event on an
 * id asks for one, which makes a disagreement resolve to the expensive answer
 * silently.
 */
function isUsagePerson(distinctId?: string): boolean {
  const id = distinctId ?? USAGE_EVENT_DISTINCT_ID;
  return (
    id.startsWith(USAGE_ACCOUNT_NAMESPACE) ||
    id.startsWith(MCP_PERSON_NAMESPACE)
  );
}

/**
 * The one place an event reaches PostHog.
 *
 * ## WHY THIS EXISTS
 *
 * This body was written TEN TIMES -- ten copies of `api_key` / `event` /
 * `distinct_id` / `properties`, differing only in the event name. Ten copies
 * of one decision is not a style problem, it is a coverage problem: a rule
 * that must hold on every capture was enforced by remembering to write it ten
 * times, and remembering is what failed.
 *
 * It failed measurably. `$process_person_profile` was written on six of the
 * ten, so PostHog kept minting a person profile per MCP session at ~25-31/hour
 * straight through the flag's own deploy (measured 2026-08-12) while every
 * `$mcp_*` event politely said `false` -- because ONE unflagged event on an id
 * is enough. Two more surfaced as soon as a derived sweep asked all ten
 * (#10949), and three `$ai_*` recorders after that.
 *
 * So the flag is stamped HERE. Omitting it stops being possible rather than
 * being remembered, which is the only version of this that holds.
 */
async function capturePostHogEvent(
  env: TelemetryEnv | null | undefined,
  eventName: string,
  properties: Record<string, unknown>,
  deps: RecordUsageEventDeps,
  timestampMs?: number,
): Promise<boolean> {
  // Every invariant that must hold on EVERY capture belongs above the fetch,
  // never at a call site. tests/posthog-capture-invariants.test.ts asserts
  // them against every recorder discovered from this module's exports.
  properties["$process_person_profile"] = isUsagePerson(deps.distinctId);
  const nativeMcpEvent = eventName.startsWith("$mcp_");
  if (nativeMcpEvent) {
    properties[MCP_OFFICIAL_PROPERTY.Interface] = "mcp";
    // PostHog requires a session on every MCP event. Prefer the protocol or
    // conversation session assigned above; a stateless request with neither
    // gets a fresh UUIDv7 session rather than disappearing from the required-
    // field checks and session dashboards.
    if (sanitizeLabel(properties["$session_id"]) === undefined) {
      properties["$session_id"] =
        `ses_${mcpConversationHandle(undefined).conversationId}`;
      properties[MCP_OFFICIAL_PROPERTY.SessionSource] = "generated";
    } else if (properties["$mcp_session_source"] === undefined) {
      properties["$mcp_session_source"] = "transport";
    }
    if (typeof properties.release === "string") {
      properties[MCP_OFFICIAL_PROPERTY.ServerBuild] = properties.release;
    }
  }
  // Keep verified first-party checks observable without including them in
  // PostHog's native MCP product metrics. This replaces the capture; it does
  // not emit an additional event or trust a caller's User-Agent.
  if (nativeMcpEvent && properties["$mcp_probe"]) {
    eventName = `mcp_probe_${eventName.slice(5)}`;
  }
  const doFetch = deps.fetch ?? globalThis.fetch;
  const startedAtMs =
    typeof timestampMs === "number" &&
    Number.isFinite(timestampMs) &&
    timestampMs >= 0
      ? Math.min(timestampMs, 8_640_000_000_000_000)
      : Date.now();
  const requestedTimeout = deps.captureTimeoutMs;
  const timeoutMs =
    typeof requestedTimeout === "number" &&
    Number.isFinite(requestedTimeout) &&
    requestedTimeout > 0
      ? Math.min(requestedTimeout, 60_000)
      : POSTHOG_CAPTURE_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutError = new Error("PostHog capture timed out.");
  timeoutError.name = "TimeoutError";
  const timeoutHandle = setTimeout(
    () => controller.abort(timeoutError),
    timeoutMs,
  );
  let abortListener: (() => void) | undefined;
  let response: Response | undefined;
  try {
    const fetchPromise = doFetch(
      `${resolvePostHogHost(env)}${POSTHOG_CAPTURE_PATH}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          api_key: String(env?.[POSTHOG_PROJECT_TOKEN_ENV]).trim(),
          event: eventName,
          distinct_id: deps.distinctId ?? USAGE_EVENT_DISTINCT_ID,
          properties,
          timestamp: new Date(startedAtMs).toISOString(),
        }),
      },
    );
    // Race the abort signal as well as passing it: a fetch implementation
    // that ignores the signal must not hold the capture open indefinitely.
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      abortListener = () => reject(timeoutError);
      controller.signal.addEventListener("abort", abortListener, {
        once: true,
      });
    });
    response = await Promise.race([fetchPromise, timeoutPromise]);
  } catch (error) {
    const timedOut =
      controller.signal.aborted ||
      (error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError"));
    logTelemetryDeliveryFailure(
      eventName,
      timedOut ? "timeout" : "network_error",
    );
    return false;
  } finally {
    clearTimeout(timeoutHandle);
    if (abortListener) {
      controller.signal.removeEventListener("abort", abortListener);
    }
  }
  // A rejected capture is PostHog's problem, not the caller's -- reported as
  // not-recorded rather than thrown, exactly as each copy did.
  if (response?.ok !== true) {
    logTelemetryDeliveryFailure(
      eventName,
      "http_error",
      statusClassOf(response?.status),
    );
    return false;
  }
  return true;
}

const CAPTURE_FAILURE_WINDOW_MS = 60_000;
const CAPTURE_FAILURE_KEYS = 128;
const captureFailureThrottle = new Map<string, number>();

/**
 * Make capture-delivery failures observable without sending another PostHog
 * event, leaking credentials, or minting unbounded log dimensions.
 *
 * The line carries only the fixed recorder event name, a closed outcome
 * vocabulary and the HTTP status class; never a URL, token, distinct id,
 * payload or exception message. Throttled per event/outcome so an outage
 * cannot turn every failed request into a log storm on the free tier.
 */
export function logTelemetryDeliveryFailure(
  eventName: string,
  outcome: "network_error" | "http_error" | "timeout",
  statusClass?: string,
): void {
  const safeEvent = eventName.slice(0, MAX_LABEL_CHARS);
  const key = `${safeEvent}\u0000${outcome}\u0000${statusClass ?? ""}`;
  const now = Date.now();
  const last = captureFailureThrottle.get(key);
  if (last !== undefined && now - last < CAPTURE_FAILURE_WINDOW_MS) return;
  if (
    !captureFailureThrottle.has(key) &&
    captureFailureThrottle.size >= CAPTURE_FAILURE_KEYS
  ) {
    captureFailureThrottle.clear();
  }
  captureFailureThrottle.set(key, now);
  console.error(
    JSON.stringify({
      event: "telemetry_delivery_failed",
      capture_event: safeEvent,
      outcome,
      ...(statusClass ? { status_class: statusClass } : {}),
    }),
  );
}

/**
 * Stamp `$process_person_profile` for a usage event.
 *
 * ## THIS IS A COST GATE, NOT A LABEL
 *
 * A distinct_id and a person profile are separable, and conflating them is how
 * this project already spent $650 once (the free-tier volume crisis). PostHog
 * counts `uniq(distinct_id)` straight off the events table with no profile
 * involved -- so giving anonymous callers real ids buys accurate caller counts
 * for nothing, while ALSO minting a profile per id would bill for one person
 * per address seen. The first is the point; the second is the bill.
 *
 * So: an account-namespaced caller is a person (a known account, few of them,
 * and the profile is what makes retention and funnels work). Everything else
 * -- an anonymous `ip:` caller and the `metagraphed-worker` fallback -- is
 * explicitly NOT, and `false` is written rather than omitted so an event's
 * person handling is readable off the event itself. Same discipline, and the
 * same reasoning, as assignMcpPersonProcessing above.
 */
export function assignUsagePersonProcessing(
  properties: Record<string, unknown>,
  distinctId?: string,
): void {
  const id = distinctId ?? USAGE_EVENT_DISTINCT_ID;
  // BOTH person namespaces, because one request produces events on both
  // paths. An authenticated MCP call emits `$mcp_*` (which key on
  // MCP_PERSON_NAMESPACE) AND a `usage_event` carrying the same `github:` id
  // -- so checking only `account:` here would have this capture disagree with
  // those about whether the very same caller is a person. Disagreement is not
  // a labelling nit: PostHog creates the profile if ANY event on the id asks
  // for one, so the two files must answer identically or the flag means
  // nothing.
  properties["$process_person_profile"] =
    id.startsWith(USAGE_ACCOUNT_NAMESPACE) ||
    id.startsWith(MCP_PERSON_NAMESPACE);
}

/**
 * Record one product-usage event. Resolves without throwing; returns whether
 * an event was handed to PostHog. Callers that need Workers flush semantics
 * should schedule the returned promise via `ctx.waitUntil(...)`.
 */
export async function recordUsageEvent(
  env: TelemetryEnv | null | undefined,
  event: UsageEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;

    const properties = usageEventProperties(event);
    if (!properties) return false;

    // Sampling gate. Applied AFTER the shape validation above so a malformed
    // event is still reported as not-recorded for the same reason it always
    // was, never as "sampled out".
    const sampleRate = resolveUsageSampleRate(env, event);
    if (sampleRate < 1) {
      const random = deps.random ?? Math.random;
      if (random() >= sampleRate) return false;
      // The weight rides with the event so a count can be scaled back up --
      // see this module's sampling header for the weighted-aggregate query.
      properties.sample_rate = sampleRate;
    }

    // Applied after the sampling gate so a dropped event costs no work, and
    // outside usageEventProperties so that function stays a pure projection of
    // its UsageEvent argument (it is exported and asserted as one).
    assignDeployment(properties, env);

    return await capturePostHogEvent(
      env,
      USAGE_EVENT_NAME,
      properties,
      deps,
      event.timestampMs,
    );
  } catch {
    // Telemetry must never surface into the request/tool path.
    return false;
  }
}

export function resolvePostHogHost(
  env: TelemetryEnv | null | undefined,
): string {
  return typeof env?.[POSTHOG_HOST_ENV] === "string" &&
    env[POSTHOG_HOST_ENV].trim()
    ? env[POSTHOG_HOST_ENV].trim()
    : DEFAULT_POSTHOG_HOST;
}

function sanitizeLabel(value: unknown): string | undefined {
  return trimToLength(value, MAX_LABEL_CHARS);
}

/**
 * Bound a caller-derived label before it becomes a distinct_id.
 *
 * Exported because `resolveUsageDistinctId` builds the `worker:` id in
 * workers/api.ts, and an unbounded id is an unbounded property on an event
 * this project emits ~1.1M times a day.
 *
 * Returns undefined rather than a placeholder, and the caller guards on THAT
 * rather than on the raw header. A placeholder would have been dead code here
 * -- the Headers API normalises a whitespace-only value to the empty string,
 * so a header that is truthy but sanitises to nothing cannot arrive over
 * HTTP -- and it would have minted `worker:unknown` as though it were an
 * identity if anything ever did reach it.
 */
export function sanitizeUsageLabel(value: unknown): string | undefined {
  return sanitizeLabel(value);
}

// ─── $mcp_error_type projection (#8963) ────────────────────────────────────
//
// PostHog's MCP Analytics dashboards group failures by $mcp_error_type, whose
// vocabulary is a small fixed set. This codebase already carries a richer,
// developer-defined error code on every failed tool result
// (structuredContent.error.code — see toolError in src/mcp-server.ts), so the
// projection below is the only missing piece: it maps OUR code onto THEIR
// bucket. Nothing here invents classification the tool path didn't already
// have.
//
// Two layers, deliberately:
//
//   1. EXPLICIT — every code the MCP tool path is known to raise, mapped by
//      hand. This is the authoritative layer; when a code's bucket is not
//      obvious from its name, it belongs here.
//   2. CONVENTION — suffix/prefix rules over this codebase's own naming
//      habits (`*_unavailable`, `*_rate_limited`, `invalid_*`). The code
//      vocabulary is open-ended by design: helpers outside mcp-server.ts
//      (health-history-mcp.ts, stake-quote.ts, the per-domain sync modules)
//      each mint their own codes and propagate them through toolError, and
//      new ones land without touching this file. A hand-maintained list
//      alone would silently degrade every new code to `internal`; the rules
//      keep the long tail classified.
//
// Anything neither layer recognizes falls back to `internal`, which is
// PostHog's own documented catch-all bucket.

/** PostHog's fixed $mcp_error_type vocabulary. */
export type McpErrorType =
  | "validation"
  | "permission"
  | "api_4xx"
  | "missing_context"
  | "rate_limited"
  | "api_5xx"
  | "timeout"
  | "internal";

/**
 * Layer 1: codes whose bucket is not derivable from the name, or where the
 * naming convention would derive the WRONG bucket. Keep alphabetical.
 */
export const MCP_ERROR_TYPE_BY_CODE: Record<string, McpErrorType> = {
  // A caller offering a credential the target surface has no slot for is a
  // malformed request, not an authorization failure — the call would fail
  // identically with a perfectly valid credential.
  credential_not_supported: "validation",
  forbidden: "permission",
  auth_required: "permission",
  internal_error: "internal",
  // ── The pre-dispatch refusal vocabulary (mcpRefusalReason) ──────────────
  // These never pass through toolError, because they are raised by the gate
  // in front of the dispatcher rather than by a handler. They reach this
  // projection all the same now that a refusal also emits $mcp_tool_call, and
  // none of them would have bucketed correctly on the naming rules alone:
  // `blocked` and `rate_limited` are bare words the `_blocked$` /
  // `_rate_limited$` suffixes do not match, and the rest are unlike anything
  // this codebase's handlers mint.
  bad_request: "validation",
  // The four faults `bad_request` used to be. All `validation` -- they are OUR
  // refusal of a caller's request, the same reading bad_request already
  // carried -- but each names what to change: 27 of these arrived from real
  // Claude clients in a week under one label that said only "something was
  // wrong with your POST".
  invalid_json: "validation",
  invalid_request: "validation",
  unsupported_protocol_version: "validation",
  empty_batch: "validation",
  batch_too_large: "validation",
  blocked: "permission",
  body_too_large: "validation",
  // A write surface elicitation round the caller explicitly declined/cancelled.
  confirmation_declined: "permission",
  daily_quota: "rate_limited",
  method_not_allowed: "validation",
  // A duplicate SSE stream on one session. `validation` rather than a 4xx
  // bucket for the same reason method_not_allowed and bad_request are: this is
  // OUR refusal of a caller's request, not an upstream's 4xx reaching us, and
  // the caller fixes it by not opening a second stream.
  stream_taken: "validation",
  unauthorized: "permission",
  // "This surface exists but declares no callable path/schema" — the caller
  // is missing context about the target, not sending bad syntax.
  no_schema: "missing_context",
  not_callable: "missing_context",
  not_found: "missing_context",
  path_not_declared: "missing_context",
  // Blocked by our own method policy, not by the upstream.
  rpc_method_blocked: "permission",
  // The caller asked for more than the pool can fill — an input problem, not a
  // fault. Reachable from get_subnet_stake_quote / get_stake_action_preview via
  // computeStakeQuote's own code.
  insufficient_liquidity: "validation",
  // An adapter's upstream provider failed or answered with garbage. Both are
  // somebody else's 5xx from the caller's side.
  provider_error: "api_5xx",
  provider_invalid_response: "api_5xx",
  // The artifact existed and was withdrawn — the caller is missing context
  // about what is current, not sending bad syntax.
  retired_artifact: "missing_context",
  // The upstream answered, but with something unparseable — their fault.
  rpc_invalid_response: "api_5xx",
  // ...whereas an invalid *request* is the caller's.
  rpc_invalid_request: "validation",
  rpc_upstream_error: "api_5xx",
  // A tools/call naming a tool this server does not register. Classified as
  // validation rather than missing_context: `name` is an argument of the
  // tools/call request, and the caller can fix it from tools/list alone.
  unknown_tool: "validation",
  unsupported_content_type: "validation",
};

/**
 * Layer 2: naming-convention rules, in precedence order. First match wins.
 */
const MCP_ERROR_TYPE_RULES: [RegExp, McpErrorType][] = [
  // Checked before `*_unavailable`, since `rpc_state_query_rate_limited` and
  // friends would otherwise fall through to the 5xx rule below.
  //
  // The `^rate_limited$` alternative is load-bearing and was MISSING. The bare
  // code -- what `requireAiRateLimit` and every plain limiter raises, and by
  // far the most common member of the family -- has no underscore prefix, so
  // `_rate_limited$` alone did not match it and it fell through to `internal`.
  // The unit tests did not catch it because the production sample they were
  // built from contained `data_rate_limited` and `graphql_rate_limited` but no
  // bare `rate_limited`: MCP AI rate limiting had not tripped during the
  // measurement window. Found by tripping the live limiter and reading the
  // emitted event.
  [/^rate_limited$|_rate_limited$/, "rate_limited"],
  [/^timeout$|_timeout$/, "timeout"],
  // mcpRefusalReason's catch-all spelling for a status it has no name for
  // (`status_503`). Mapped by class so a refusal the gate has not been taught
  // to name still lands in the right bucket rather than in `internal`.
  [/^status_4\d\d$/, "api_4xx"],
  [/^status_5\d\d$/, "api_5xx"],
  [/^invalid_|^malformed_|_invalid$/, "validation"],
  // Our own dependency (a tier, a binding, an upstream provider) could not
  // serve the call. From the caller's side this is indistinguishable from a
  // 5xx, which is the bucket PostHog intends for it.
  [/_unavailable$|_unreachable$|^unavailable$/, "api_5xx"],
  [/_not_configured$|_missing$|_not_found$/, "missing_context"],
  // Refused by our own policy rather than by a dependency (api_key_blocked;
  // rpc_method_blocked is already named explicitly above).
  [/_blocked$/, "permission"],
];

/**
 * Project one internal tool-error code onto PostHog's $mcp_error_type bucket.
 * Never returns undefined — an unrecognized code is `internal`, so a failure
 * is never silently unclassified in the dashboards.
 */
export function classifyMcpErrorType(code: unknown): McpErrorType {
  if (typeof code !== "string") return "internal";
  const normalized = code.trim().toLowerCase();
  if (!normalized) return "internal";
  const explicit = MCP_ERROR_TYPE_BY_CODE[normalized];
  if (explicit) return explicit;
  for (const [pattern, type] of MCP_ERROR_TYPE_RULES) {
    if (pattern.test(normalized)) return type;
  }
  return "internal";
}

/**
 * The `$mcp_source` marker @posthog/mcp stamps on every event it emits.
 * PostHog's own docs designate it the filter for separating MCP analytics
 * from everything else in a mixed project, so this hand-rolled emitter must
 * carry it too or a `$mcp_source`-scoped query silently excludes this server.
 */
export const MCP_ANALYTICS_SOURCE = "posthog_mcp_analytics";

export const MCP_CLIENT_CAPABILITIES_META_KEY =
  "io.modelcontextprotocol/clientCapabilities";
const MAX_MCP_CLIENT_CAPABILITIES = 32;
const MAX_MCP_CLIENT_CAPABILITY_CODE_POINTS = 128;

function codePointsWithin(value: string, maximum: number): boolean {
  return Array.from(value).length <= maximum;
}

/** The request-scoped capability names PostHog's current MCP contract reads. */
export function mcpClientCapabilitiesFromMeta(
  meta: unknown,
): string[] | undefined {
  const bag = asJsonObject(meta);
  if (!bag || !Object.hasOwn(bag, MCP_CLIENT_CAPABILITIES_META_KEY)) {
    return undefined;
  }
  const declared = asJsonObject(bag[MCP_CLIENT_CAPABILITIES_META_KEY]);
  if (!declared) return undefined;
  const tokens = new Set<string>();
  for (const [name, value] of Object.entries(declared)) {
    const capability = asJsonObject(value);
    if (!name || !capability) continue;
    const children = Object.entries(capability);
    if (name === "elicitation" && children.length === 0) {
      tokens.add("elicitation.form");
    }
    if (!codePointsWithin(name, MAX_MCP_CLIENT_CAPABILITY_CODE_POINTS)) {
      continue;
    }
    tokens.add(name);
    for (const [child, nested] of children) {
      if (!child || !asJsonObject(nested)) continue;
      const token = `${name}.${child}`;
      if (codePointsWithin(token, MAX_MCP_CLIENT_CAPABILITY_CODE_POINTS)) {
        tokens.add(token);
      }
    }
  }
  return [...tokens].sort().slice(0, MAX_MCP_CLIENT_CAPABILITIES);
}

/**
 * The distinct_id namespace that names a real person.
 *
 * Owned here rather than in mcp-server.ts because the person-processing
 * decision below has to agree with mcpDistinctId's namespacing forever, and a
 * shared constant is what makes disagreement impossible. `mcp-session:<id>`
 * and the anonymous fallback are transport artifacts, not people.
 */
export const MCP_PERSON_NAMESPACE = "github:";

/**
 * Stamp `$process_person_profile` per the SDK's own contract: false for
 * sessions with no resolved identity, so anonymous MCP traffic does not mint
 * (and bill as) a person profile per event -- only a `github:`-verified
 * caller is a person. Explicit `true` for those rather than omitted, so an
 * event's person handling is always readable off the event itself.
 */
function assignMcpPersonProcessing(
  properties: Record<string, unknown>,
  deps: RecordUsageEventDeps,
  authTier?: string,
): void {
  // NO LONGER STAMPS $process_person_profile -- capturePostHogEvent does, for
  // every capture, which is what stops six of ten setting it and four not.
  // This keeps only the part that is genuinely MCP's: the person PROPERTY.
  //
  // It also silently fixed a disagreement. This gate keyed on `github:` alone
  // while the usage gate keyed on `github:` OR `account:`, so a
  // key-authenticated MCP caller was a person on one capture and not on the
  // other -- and PostHog resolves that to the expensive answer without
  // saying so. One predicate now, `isUsagePerson`.
  //
  // Person properties ride the event itself ($set on capture) rather than a
  // separate $identify — the SDK's identify() feature without its extra
  // event per session, which matters on a project already paying for volume.
  // Only for a real person: $set on an anonymous event is dead weight.
  if (
    isUsagePerson(deps.distinctId) &&
    typeof authTier === "string" &&
    authTier
  ) {
    properties["$set"] = { mcp_auth_tier: authTier };
  }
}

/**
 * Stamp client + server attribution onto an outgoing $mcp_* property bag
 * (#8963). Shared by every event in the family so a breakdown by client or by
 * deploy version behaves identically whichever event it starts from.
 *
 * Also stamps `$mcp_source`, because this is the one function every `$mcp_*`
 * recorder already calls -- the family marker must not depend on which event
 * a query starts from.
 */
function assignMcpAttribution(
  properties: Record<string, unknown>,
  event: {
    clientName?: string;
    clientVersion?: string;
    clientNameSource?: McpClientNameSource;
    authTier?: string;
  } & McpServerIdentity,
): void {
  properties["$mcp_source"] = MCP_ANALYTICS_SOURCE;
  // #11565: a FIRST-PARTY probe declaring itself, so our own monitoring stops
  // being counted as product usage. The nightly MCP conformance sweep alone was
  // 4,990 tool calls over 30 days -- ~14% of the surface's traffic, touching
  // all 242 tools every run, which distorts exactly the per-tool caller counts
  // #11179 requires pricing to be chosen from.
  //
  // Keep the verified label for auditing. capturePostHogEvent routes these
  // rows to mcp_probe_* so native MCP Analytics excludes our own checks too.
  //
  // A DECLARED HEADER, NOT A USER-AGENT MATCH. Our sweep sets its own UA, but
  // matching on the string would also catch `flowstacks-mcp-conformance` --
  // observed in production, a THIRD party's conformance checker whose traffic
  // is real usage and must not be filtered out of our numbers.
  const probe = sanitizeLabel(event.probe);
  if (probe !== undefined) properties["$mcp_probe"] = probe;
  if (
    event.profile === "core" ||
    event.profile === "full" ||
    event.profile === "discovery"
  ) {
    properties["$mcp_profile"] = event.profile;
  }
  const protocolVersion = sanitizeLabel(event.protocolVersion);
  if (protocolVersion !== undefined) {
    properties["$mcp_protocol_version"] = protocolVersion;
  }
  // #8967: "anonymous", or the tier of the verified mg_ key. This is the one
  // dimension that makes the MCP access model measurable -- authentication
  // currently buys throughput only, and without this there is no way to ask
  // what share of traffic is authenticated, which is the question any decision
  // to extend the tier system has to start from.
  const authTier = sanitizeLabel(event.authTier);
  if (authTier !== undefined) properties["$mcp_auth_tier"] = authTier;

  const clientName = sanitizeLabel(event.clientName);
  if (clientName !== undefined) {
    properties["$mcp_client_name"] = clientName;
    // Provenance rides with the value, never separately — an unlabelled
    // client name would be indistinguishable from an MCP-declared one.
    if (event.clientNameSource) {
      properties["$mcp_client_name_source"] = event.clientNameSource;
    }
  }

  const clientVersion = sanitizeLabel(event.clientVersion);
  if (clientVersion !== undefined) {
    properties["$mcp_client_version"] = clientVersion;
  }

  // Native harness resolution needs the interface suffix in the original
  // User-Agent and the vendor header, not only our parsed client label.
  const clientUserAgent = sanitizeLabel(event.clientUserAgent);
  if (clientUserAgent !== undefined)
    properties["$mcp_client_user_agent"] = clientUserAgent;
  const vendorClient = sanitizeLabel(event.vendorClient);
  if (vendorClient !== undefined)
    properties["$mcp_vendor_client"] = vendorClient;
  const clientCapabilities = mcpClientCapabilitiesFromMeta(event.requestMeta);
  if (clientCapabilities !== undefined) {
    properties["$mcp_client_capabilities"] = clientCapabilities;
  }

  const serverName = sanitizeLabel(event.serverName);
  if (serverName !== undefined) properties["$mcp_server_name"] = serverName;

  const serverVersion = sanitizeLabel(event.serverVersion);
  if (serverVersion !== undefined) {
    properties["$mcp_server_version"] = serverVersion;
  }
}

// MCP Analytics events (#7737). Emit PostHog's canonical $mcp_* event family
// so PostHog's built-in MCP Analytics dashboards work out of the box.
// Implemented via the same raw-fetch pattern as recordUsageEvent — posthog-
// node cannot be bundled into the Worker (bundle-budget constraint; see the
// header comment), so there is no SDK `instrument()` wrapper here and no
// SDK-provided default redaction sitting in front of what gets sent. Whatever
// this module includes in $mcp_parameters / $mcp_response, it redacts itself.
//
// redactMcpSensitiveFields mirrors the key-name-substring redaction
// posthog-node/@posthog/mcp applies automatically when instrument() drives
// capture (authorization/cookie/password/token/secret/api_key/private_key,
// per https://posthog.com/docs/mcp-analytics/privacy) — plus `credential`,
// which that default list does NOT cover and which call_subnet_surface's own
// `credential` argument (src/call-subnet-surface.ts) needs: a bearer token,
// API key, or Bittensor hotkey-signed bundle a caller supplies for one call.
// Every other sensitive argument this server takes is already covered by the
// baseline set — e.g. get_alert_trigger's `owner_token` via the "token"
// substring — so `credential` is the only addition needed.

const MCP_SENSITIVE_KEY_PATTERN =
  /authorization|cookie|password|token|secret|api[_-]?key|private[_-]?key|credential/i;

const MCP_REDACTED_VALUE = "[redacted]";

function redactMcpCredentialText(value: string): string {
  return value
    .replace(/\bph[a-z]_[A-Za-z0-9_-]{20,}\b/g, MCP_REDACTED_VALUE)
    .replace(/\b(?:sk|rk)_[A-Za-z0-9_-]{16,}\b/g, MCP_REDACTED_VALUE)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, MCP_REDACTED_VALUE);
}

const MCP_EMAIL_TOKEN =
  /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}[),.!?;:'"\]]?$/i;

function boundedMcpFreeText(value: string): string {
  if (value.length <= MAX_MCP_INTENT_CHARS) return value;
  const bounded = value.slice(0, MAX_MCP_INTENT_CHARS);
  // Do not leave half of a credential or email at the truncation boundary.
  let boundary = bounded.length;
  while (boundary > 0 && !/\s/.test(bounded[boundary - 1])) boundary -= 1;
  return boundary > 0 ? bounded.slice(0, boundary - 1) : "";
}

function redactMcpEmails(value: string): string {
  return value
    .split(/(\s+)/)
    .map((token) => {
      if (token.length > 254 && token.includes("@")) return MCP_REDACTED_VALUE;
      return MCP_EMAIL_TOKEN.test(token) ? MCP_REDACTED_VALUE : token;
    })
    .join("");
}

/** Credential and personal-data shapes PostHog strips from free-form text. */
function redactMcpFreeText(value: string): string {
  const bounded = boundedMcpFreeText(value);
  return redactMcpEmails(redactMcpCredentialText(bounded))
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, MCP_REDACTED_VALUE)
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, MCP_REDACTED_VALUE)
    .replace(/\b(?:\d[ -]*?){13,19}\b/g, MCP_REDACTED_VALUE)
    .replace(/\+?\d[\d ()-]{7,}\d/g, MCP_REDACTED_VALUE);
}

// Caps recursion on a pathologically deep structure (call_subnet_surface's
// `body` argument and its upstream response body are both fully caller/
// third-party-controlled) — a v8 stack limit is a much uglier failure mode
// than a placeholder string.
const MCP_REDACT_MAX_DEPTH = 8;

function redactMcpUri(value: string): string {
  try {
    const uri = new URL(value);
    if (uri.username) uri.username = MCP_REDACTED_VALUE;
    if (uri.password) uri.password = MCP_REDACTED_VALUE;
    for (const key of new Set(uri.searchParams.keys())) {
      if (MCP_SENSITIVE_KEY_PATTERN.test(key)) {
        uri.searchParams.set(key, MCP_REDACTED_VALUE);
      }
    }
    // Fragments can carry OAuth credentials and are not sent to a server.
    uri.hash = "";
    return uri.href;
  } catch {
    // A malformed URI is still useful as a validation failure, but its raw
    // value is not safe to capture.
    return "[invalid uri]";
  }
}

interface McpPayloadBudget {
  characters: number;
  nodes: number;
  truncated: boolean;
}

function redactMcpSensitiveFields(
  value: unknown,
  budget: McpPayloadBudget,
  depth = 0,
): unknown {
  budget.nodes -= 1;
  if (depth > MCP_REDACT_MAX_DEPTH) return "[max depth exceeded]";
  if (typeof value === "string") {
    // Bound work before redaction as well as before copying the result. The
    // caller can supply a string much larger than this capture's budget.
    const source = value.slice(0, Math.max(0, budget.characters) + 512);
    const redacted = redactMcpCredentialText(source);
    const kept = redacted.slice(0, Math.max(0, budget.characters));
    budget.characters -= kept.length;
    if (kept.length < redacted.length || source.length < value.length) {
      budget.truncated = true;
    }
    return kept;
  }
  if (Array.isArray(value)) {
    const redacted: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (budget.characters <= 0 || budget.nodes <= 0) {
        budget.truncated = true;
        break;
      }
      budget.characters -= 1;
      redacted.push(redactMcpSensitiveFields(value[index], budget, depth + 1));
    }
    return redacted;
  }
  if (value && typeof value === "object") {
    const redacted: Array<[string, unknown]> = [];
    for (const key of Object.keys(value)) {
      if (key.length + 3 > budget.characters || budget.nodes <= 0) {
        budget.truncated = true;
        break;
      }
      budget.characters -= key.length + 3;
      if (
        MCP_SENSITIVE_KEY_PATTERN.test(key) ||
        key === "blob" ||
        (key === "data" &&
          ["image", "audio"].includes(
            String((value as Record<string, unknown>).type),
          ))
      ) {
        redacted.push([key, MCP_REDACTED_VALUE]);
        budget.characters -= MCP_REDACTED_VALUE.length;
      } else {
        const entry = (value as Record<string, unknown>)[key];
        if ((key === "uri" || key === "url") && typeof entry === "string") {
          // Do not parse an unbounded URL or truncate it before redaction:
          // cutting through userinfo could turn a credential into a hostname.
          if (entry.length > budget.characters) {
            redacted.push([key, "[uri exceeds limit]"]);
            budget.characters = 0;
            budget.truncated = true;
          } else {
            const uri = redactMcpUri(entry);
            redacted.push([key, uri]);
            budget.characters -= uri.length;
          }
        } else {
          redacted.push([
            key,
            redactMcpSensitiveFields(entry, budget, depth + 1),
          ]);
        }
      }
    }
    return Object.fromEntries(redacted);
  }
  return value;
}

// Generous for typical tool-call arguments; far below call_subnet_surface's
// own 256 KiB response cap (src/call-subnet-surface.ts's MAX_RESPONSE_BYTES)
// so one large response can't balloon a PostHog capture payload.
const MCP_PAYLOAD_MAX_CHARS = 4096;

function boundedMcpPayload(value: unknown): unknown {
  if (value === undefined) return undefined;
  // Bound work before copying large results. The serialized cap alone still
  // traversed every row and allocated a second full response before slicing.
  const budget = {
    characters: MCP_PAYLOAD_MAX_CHARS,
    nodes: 512,
    truncated: false,
  };
  let redacted: unknown;
  let serialized: string | undefined;
  try {
    redacted = redactMcpSensitiveFields(value, budget);
    serialized = JSON.stringify(redacted);
  } catch {
    return undefined;
  }
  if (typeof serialized !== "string") return undefined;
  if (!budget.truncated && serialized.length <= MCP_PAYLOAD_MAX_CHARS)
    return redacted;
  return {
    truncated: true,
    preview: serialized.slice(0, MCP_PAYLOAD_MAX_CHARS),
  };
}

/** Server identity stamped on every $mcp_* event (#8963), so a regression can
 * be pinned to the deploy that introduced it. Set by the MCP server from the
 * same constants that feed serverInfo / server.json. */
export interface McpServerIdentity {
  /** Request `_meta`, used only for per-request client declarations. */
  requestMeta?: unknown;
  /** Request-start milliseconds since the Unix epoch. */
  timestampMs?: number;
  serverName?: string;
  serverVersion?: string;
  profile?: "core" | "full" | "discovery";
  protocolVersion?: string | null;
  clientUserAgent?: string | null;
  vendorClient?: string | null;
  /**
   * A FIRST-PARTY probe that proved itself with the probe token (#11565).
   *
   * Declared on the base every `$mcp_*` event extends, because it rides the
   * shared attribution: a breakdown that excludes our own sweeps has to behave
   * identically whichever event it starts from, which is the reason
   * assignMcpAttribution exists at all. Undefined for every real caller.
   */
  probe?: string;
}

/** Where a client name came from (#8963). `client_info` is the MCP handshake's
 * self-reported clientInfo.name; `user_agent` is derived from the
 * HTTP User-Agent because this server is stateless and ~80% of production
 * tool calls arrive with no Mcp-Session-Id to link them back to an
 * initialize. Recorded alongside the name so a dashboard can tell an
 * MCP-declared identity from a transport-level guess. */
export type McpClientNameSource = "client_info" | "user_agent";

/** Unverified caller metadata, never an authorization or billing identity. */
export function normalizeMcpLlmModel(value: unknown): string | undefined {
  const model = sanitizeLabel(value);
  return model?.toLowerCase() === "unknown" ? undefined : model;
}

/** Inputs for a single MCP tool-call analytics event. */
export interface McpToolCallEvent extends McpServerIdentity {
  searchResultCount?: number;
  feedback?: FeedbackInput;
  toolCategory?: string;
  /**
   * Operation-local D1 measurements on the existing native event. Durations
   * sum boundary calls, which may overlap; SQL time is a subset of D1 time.
   */
  backendTimings?: ReadonlyMap<string, TimingMark> | null;
  /** Transport refusals are operational events, never tools/call events. */
  requestStage?: "refused";
  toolName?: string;
  /**
   * Effective inner tool of a single-exec wrapper bridge (`invoke_tool` /
   * `invoke_read_tool`) → `$mcp_exec_tool_call_name`.
   *
   * `$mcp_tool_name` keeps the raw registered wrapper name. PostHog's native
   * tool-quality queries coalesce `$mcp_exec_tool_call_name` over
   * `$mcp_tool_name`, so the wrapper stays distinguishable while the effective
   * tool's quality rolls up on its own name.
   */
  execToolCallName?: string;
  /** Task ID for a call run under the MCP 2025-11-25 tasks flow → `$mcp_task_id`. */
  taskId?: string;
  /** Suppressed repetitions carried by the MCP refusal storm guard. */
  suppressedOccurrences?: number;
  /** Actual argument names; names outside the published schema are redacted. */
  inputKeys?: string[];
  /** `alias:canonical` entries resolved by the tool's input normalizer. */
  inputAliasesUsed?: string[];
  llmModel?: string;
  llmModelSource?: "client_metadata" | "self_reported";
  /**
   * The tool's description AT THE MOMENT OF THE CALL, emitted as
   * `$mcp_tool_description` — a documented member of this event's property set
   * that this server had never sent.
   *
   * Worth carrying because it is the input the agent actually chose from: when
   * a tool's failure rate moves, the question is almost always whether the
   * description changed, and an event that records only the name cannot
   * answer it. Reads from the registered definition rather than the request,
   * so it is never caller-supplied text.
   */
  toolDescription?: string;
  isError: boolean;
  /**
   * Elapsed wall-clock ms. Every completed or failed call carries this as a
   * numeric `$mcp_duration_ms`; a validation/unknown-argument failure that
   * completes before doing I/O legitimately measures 0 and keeps 0 rather
   * than becoming a null in native latency queries.
   */
  durationMs: number;
  /**
   * The internal tool-error code from structuredContent.error.code. Projected
   * onto $mcp_error_type by classifyMcpErrorType; also emitted verbatim as
   * $mcp_error_code so the coarse bucket can be drilled into. Only meaningful
   * when isError is true.
   */
  errorCode?: string;
  errorMessage?: string;
  /**
   * The HTTP status behind the failure, emitted as `$mcp_error_status` — the
   * documented member of this event's property set that PostHog's own
   * failure-breakdown tooling groups by alongside $mcp_error_type. Passed only
   * where a status genuinely exists: today that is the refusal path, whose
   * Response carries it directly. A handler-thrown toolError has no status of
   * its own, and inventing one from the error code would put fabricated
   * numbers in a property dashboards treat as ground truth. Only meaningful
   * when isError is true.
   */
  errorStatus?: number;
  /**
   * The agent's own statement of WHY it made this call, taken from the
   * `context` argument (#9642). Emitted as $mcp_intent, which is what
   * PostHog's MCP Analytics intent view and clustering read.
   *
   * Free-form model output, so it is trimmed and hard-capped by the recorder
   * rather than trusted: this rides on an event that is never sampled, and an
   * agent that pastes a whole prompt into it would otherwise ship that
   * verbatim on every call.
   */
  intent?: string;
  /**
   * Where `intent` came from, per PostHog's own vocabulary:
   * "context_parameter" is the agent's stated reason, "inferred" is the
   * server's intentFallback filling a call that stated none. The label is the
   * entire protection — it is what stops server-derived text from being read
   * as agent speech in the intent views. Defaults to context_parameter, the
   * only value this field carried before the fallback existed.
   */
  intentSource?: "context_parameter" | "inferred";
  /**
   * The agent-supplied `conversation_id` argument, emitted as
   * `$mcp_conversation_id` — PostHog's opt-in property for stitching calls
   * into one logical conversation across reconnects, which a stateless
   * transport's rotating $session_id cannot do. Caller-controlled, so the
   * recorder caps it like every other identifier; it is a grouping label,
   * never a security boundary.
   */
  conversationId?: string;
  /** Only echoed UUIDv7 handles anchor the analytics session. */
  conversationIdAccepted?: boolean;
  clientName?: string;
  clientVersion?: string;
  clientNameSource?: McpClientNameSource;
  /**
   * #8967 / ADR 0027: which side of the MCP access model this call fell on --
   * "anonymous", or the tier of a verified mg_ key ("free" / "community" /
   * "paid"). Resolved by the rate-limit gate, which had to verify the bearer
   * token anyway, so labelling costs no extra verification.
   */
  authTier?: string;
  /** Mcp-Session-Id header value; omitted from the payload when absent. */
  sessionId?: string | null;
  /**
   * The HTTP method and masked path a PRE-DISPATCH REFUSAL arrived on
   * (#10810).
   *
   * Only refusals set these, and only refusals need them: a dispatched call
   * names its tool, so the request that produced it is never in question. A
   * refusal has no tool by construction -- the gate runs in front of the
   * dispatcher -- so `$mcp_tool_name` is null and the error code is all there
   * is. That was not enough to triage the largest refusal class on the surface:
   * 36 `method_not_allowed` in two days, with no way to tell a spec-compliant
   * client hitting a verb the transport does not implement from a scanner
   * probing paths. One is a compatibility bug worth fixing and the other is
   * noise worth ignoring, and the event could not distinguish them.
   *
   * The path is MASKED with the same maskRouteParams every other route label
   * uses, so a session id or an ss58 in the URL cannot turn one recurring
   * refusal into thousands of distinct property values.
   */
  requestMethod?: string;
  requestPath?: string;
  /**
   * The tool call's raw arguments / result. Redacted (redactMcpSensitiveFields)
   * and size-capped (boundedMcpPayload) before ever being included in the
   * posted event — this module owns that, callers pass the raw value through.
   */
  parameters?: unknown;
  response?: unknown;
  /** A retry's elicitation actions; their content is never captured. */
  inputResponses?: unknown;
}

/** Native context shared by a dispatched call and its existing exception capture. */
export type McpCallContext = McpServerIdentity & {
  resourceName?: string;
  resourceIsUri?: boolean;
} & Pick<
    McpToolCallEvent,
    | "toolName"
    | "execToolCallName"
    | "toolCategory"
    | "taskId"
    | "toolDescription"
    | "inputKeys"
    | "inputAliasesUsed"
    | "llmModel"
    | "llmModelSource"
    | "intent"
    | "intentSource"
    | "sessionId"
    | "conversationId"
    | "conversationIdAccepted"
    | "clientName"
    | "clientVersion"
    | "clientNameSource"
    | "authTier"
  >;

function assignMcpCallContext(
  properties: Record<string, unknown>,
  event: McpCallContext,
): void {
  assignMcpResourceName(properties, event.resourceName, event.resourceIsUri);
  const toolName = sanitizeLabel(event.toolName);
  if (toolName !== undefined) {
    properties["$mcp_tool_name"] = toolName;
    properties[MCP_OFFICIAL_PROPERTY.ResourceName] = toolName;
  }
  const execToolCallName = sanitizeLabel(event.execToolCallName);
  if (execToolCallName !== undefined) {
    properties.$mcp_exec_tool_call_name = execToolCallName;
  }
  const category = sanitizeLabel(event.toolCategory);
  if (category) properties.$mcp_tool_category = category;
  const taskId = sanitizeLabel(event.taskId);
  if (taskId !== undefined) {
    properties.$mcp_task_id = taskId;
  }

  const model = normalizeMcpLlmModel(event.llmModel);
  if (
    model !== undefined &&
    (event.llmModelSource === "client_metadata" ||
      event.llmModelSource === "self_reported")
  ) {
    properties["$mcp_llm_model"] = model;
    properties["$mcp_llm_model_source"] = event.llmModelSource;
  }

  // Not sanitizeLabel: a tool description is prose, and MAX_LABEL_CHARS is
  // sized for identifiers. Same reasoning as $mcp_intent below, and the same
  // ceiling — this is server-authored text, but it still rides on an event
  // that is never sampled.
  const toolDescription = trimToLength(
    event.toolDescription,
    MAX_MCP_INTENT_CHARS,
  );
  if (toolDescription !== undefined) {
    properties["$mcp_tool_description"] = toolDescription;
  }

  // Agent intent (#9642). NOT sanitizeLabel: that caps at MAX_LABEL_CHARS,
  // which is sized for identifiers like a tool or route name, and would
  // truncate a real sentence into uselessness. This is meant to be prose,
  // so it gets its own, longer ceiling -- but a ceiling all the same,
  // because it is model output on an unsampled event.
  //
  // $mcp_intent_source is part of the wire contract rather than decoration:
  // PostHog distinguishes an intent the agent actually stated
  // ("context_parameter") from one a server inferred on its behalf
  // ("inferred"). The label travels with the text always, so the fallback's
  // mechanical strings can never be read as agent speech.
  const intent = trimToLength(
    typeof event.intent === "string"
      ? redactMcpFreeText(event.intent)
      : event.intent,
    MAX_MCP_INTENT_CHARS,
  );
  if (intent !== undefined) {
    properties["$mcp_intent"] = intent;
    properties["$mcp_intent_source"] =
      event.intentSource === "inferred" ? "inferred" : "context_parameter";
  }
}

function assignMcpResourceName(
  properties: Record<string, unknown>,
  name: unknown,
  isUri: boolean | undefined,
): void {
  const resourceName = sanitizeLabel(
    isUri && typeof name === "string" ? redactMcpUri(name) : name,
  );
  if (resourceName !== undefined) {
    properties["$mcp_resource_name"] = resourceName;
  }
}

/** Inputs for an MCP initialize-handshake analytics event. */
export interface McpInitializeEvent extends McpServerIdentity {
  clientName?: string;
  clientVersion?: string;
  /**
   * #8994: where clientName came from. Optional and usually omitted -- the
   * handshake's own clientInfo is the normal case and the recorder defaults to
   * `client_info`. Supplied explicitly when initialize falls back to the
   * User-Agent for a client that sent no clientInfo, so a transport-level
   * guess is never recorded as an MCP-declared identity.
   */
  clientNameSource?: McpClientNameSource;
  /**
   * The session id this initialize is CREATING (#8994), not the one it arrived
   * with -- a canonical initialize arrives with none, which is why this was
   * null on every one of them before.
   */
  sessionId?: string | null;
}

interface McpProtocolOutcome {
  durationMs?: number;
  isError?: boolean;
  errorCode?: string;
  errorMessage?: string;
  parameters?: unknown;
}

/** Discovery metadata, without copying the catalogue's large schemas. */
export interface McpToolsListEvent
  extends McpServerIdentity, McpProtocolOutcome {
  /** The sent discovery envelope, redacted and bounded before capture. */
  response?: unknown;
  /** How many tools the response advertised. */
  toolCount?: number;
  /**
   * The advertised tool names, emitted as `$mcp_listed_tool_names` — the
   * documented member of this event's property set. What it buys over the
   * count alone: joined against $mcp_tool_call via $session_id, it answers
   * "which tools are advertised but never called", which the count cannot.
   */
  listedToolNames?: string[];
  clientName?: string;
  clientVersion?: string;
  clientNameSource?: McpClientNameSource;
  sessionId?: string | null;
}

function assignMcpProtocolOutcome(
  properties: Record<string, unknown>,
  event: McpProtocolOutcome,
): void {
  if (typeof event.isError === "boolean") {
    properties["$mcp_is_error"] = event.isError;
  }
  if (
    typeof event.durationMs === "number" &&
    Number.isFinite(event.durationMs) &&
    event.durationMs > 0
  ) {
    properties["$mcp_duration_ms"] = Math.min(
      Math.round(event.durationMs),
      86_400_000,
    );
  }
  if (event.isError) {
    properties["$mcp_error_type"] = classifyMcpErrorType(event.errorCode);
    const errorCode = sanitizeLabel(event.errorCode);
    if (errorCode !== undefined) properties["$mcp_error_code"] = errorCode;
    const errorMessage = trimToLength(
      typeof event.errorMessage === "string"
        ? redactMcpFreeText(event.errorMessage)
        : event.errorMessage,
      MAX_MCP_INTENT_CHARS,
    );
    if (errorMessage !== undefined)
      properties["$mcp_error_message"] = errorMessage;
  }
  const parameters = boundedMcpPayload(event.parameters);
  if (parameters !== undefined) properties["$mcp_parameters"] = parameters;
}

/**
 * Emit a PostHog `$mcp_tool_call` event via the capture endpoint.
 * Same no-throw contract as recordUsageEvent.
 */
export async function recordMcpToolCallEvent(
  env: TelemetryEnv | null | undefined,
  event: McpToolCallEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;

    if (typeof event.isError !== "boolean") return false;
    if (
      typeof event.durationMs !== "number" ||
      !Number.isFinite(event.durationMs) ||
      event.durationMs < 0
    ) {
      return false;
    }

    const properties: Record<string, unknown> = {
      $mcp_is_error: event.isError,
    };
    if (event.searchResultCount !== undefined) {
      properties.mcp_search_result_count = event.searchResultCount;
    }
    if (event.feedback) {
      properties.$mcp_feedback_type = event.feedback.feedback_type;
      properties.$mcp_feedback_task_completed = event.feedback.task_completed;
      properties.$mcp_feedback_tool = event.feedback.tool_name;
      properties.$mcp_feedback_summary = event.feedback.summary;
    }

    // Every completed or failed tool call carries a numeric duration, even
    // when a fast validation failure or frozen clock measures 0. Omitting a
    // measured zero made native queries see null latency on validation and
    // unknown-argument failures (live acceptance finding).
    properties[MCP_OFFICIAL_PROPERTY.DurationMs] = Math.min(
      Math.round(event.durationMs),
      86_400_000,
    );

    // Fixed custom dimensions complement PostHog's native elapsed duration.
    // Never emit arbitrary boundary names or pretend an unmeasured zero is a
    // latency. Counts remain useful even when Workers' clock did not advance.
    // The chain core's PostgreSQL views are the native boundary; the D1
    // names retired with D1. A literal (request-timing's TIMING_CORE), so this
    // module keeps request-timing's AsyncLocalStorage out of the websocket
    // bundle.
    for (const name of ["core"] as const) {
      const timing = event.backendTimings?.get(name);
      if (
        !timing ||
        !Number.isInteger(timing.count) ||
        timing.count <= 0 ||
        !Number.isFinite(timing.durationMs) ||
        timing.durationMs < 0
      ) {
        continue;
      }
      properties[`mcp_${name}_call_count`] = Math.min(timing.count, 1_000_000);
      if (timing.durationMs > 0) {
        properties[`mcp_${name}_duration_ms`] = Math.min(
          timing.durationMs,
          86_400_000,
        );
      }
    }

    assignMcpCallContext(properties, event);

    if (Array.isArray(event.inputKeys)) {
      const keys = [
        ...new Set(
          event.inputKeys
            .map((key) => sanitizeLabel(key))
            .filter(
              (key): key is string => key !== undefined && key.length <= 64,
            ),
        ),
      ].slice(0, 20);
      properties["$mcp_input_keys"] = keys;
    }
    if (Array.isArray(event.inputAliasesUsed)) {
      const aliases = [
        ...new Set(
          event.inputAliasesUsed
            .map((alias) => sanitizeLabel(alias))
            .filter((alias): alias is string => alias !== undefined),
        ),
      ].slice(0, 20);
      if (aliases.length > 0) {
        properties["$mcp_input_aliases_used"] = aliases;
      }
    }

    // What a refusal arrived on (#10810). Only set by scheduleMcpRefusalEvent,
    // so a dispatched call never carries them -- see the doc comment on
    // McpToolCallEvent.requestMethod for why the refusal class alone needs it.
    const requestMethod = sanitizeLabel(event.requestMethod);
    if (requestMethod !== undefined) {
      properties["$mcp_request_method"] = requestMethod;
    }
    const requestPath = sanitizeLabel(event.requestPath);
    if (requestPath !== undefined) {
      properties["$mcp_request_path"] = requestPath;
    }
    if (
      typeof event.suppressedOccurrences === "number" &&
      Number.isInteger(event.suppressedOccurrences) &&
      event.suppressedOccurrences > 0
    ) {
      properties.suppressed_occurrences = Math.min(
        event.suppressedOccurrences,
        1_000_000_000,
      );
    }

    // Failure classification (#8963). Emitted only on failure: an
    // $mcp_error_type on a successful call would poison every breakdown.
    if (event.isError) {
      const errorCode = sanitizeLabel(event.errorCode);
      if (errorCode !== undefined) properties["$mcp_error_code"] = errorCode;
      properties["$mcp_error_type"] = classifyMcpErrorType(event.errorCode);
      const errorMessage = trimToLength(
        typeof event.errorMessage === "string"
          ? redactMcpFreeText(event.errorMessage)
          : event.errorMessage,
        MAX_MCP_INTENT_CHARS,
      );
      if (errorMessage !== undefined)
        properties["$mcp_error_message"] = errorMessage;
      // Bounded to real HTTP statuses: this recorder's callers are trusted,
      // but a number outside 100-599 could only be a plumbing mistake, and a
      // dashboard grouping by status must never have to explain a 0 or a NaN.
      if (
        typeof event.errorStatus === "number" &&
        Number.isInteger(event.errorStatus) &&
        event.errorStatus >= 100 &&
        event.errorStatus <= 599
      ) {
        properties["$mcp_error_status"] = event.errorStatus;
      }
    }

    assignMcpAttribution(properties, event);
    // The tool call is the one event whose volume makes the $set rider stick:
    // an identified caller must call tools to matter, so their person profile
    // picks the tier up here without a separate $identify per session.
    assignMcpPersonProcessing(properties, deps, event.authTier);

    await assignMcpConversation(properties, event);

    const parameters = boundedMcpPayload(event.parameters);
    if (parameters !== undefined) properties["$mcp_parameters"] = parameters;

    const responseBody = boundedMcpPayload(event.response);
    if (responseBody !== undefined) properties["$mcp_response"] = responseBody;
    const inputResponses = normalizeMcpInputResponses(event.inputResponses);
    if (inputResponses !== undefined) {
      properties["$mcp_input_responses"] = inputResponses;
    }

    // The deployment dimensions, stamped exactly where this family already
    // stamps its attribution -- see assignMcpAttribution above.
    assignDeployment(properties, env);
    return await capturePostHogEvent(
      env,
      event.requestStage === "refused"
        ? "mcp_request_refused"
        : event.feedback
          ? MCP_OFFICIAL_EVENT.Feedback
          : MCP_OFFICIAL_EVENT.ToolCall,
      properties,
      deps,
      event.timestampMs,
    );
  } catch {
    return false;
  }
}

export interface McpUnknownToolEvent extends McpCallContext {
  durationMs?: number;
  isError?: boolean;
  errorCode?: string;
  errorMessage?: string;
  parameters?: unknown;
  response?: unknown;
  suppressedOccurrences?: number;
}

/** Emit `$mcp_unknown_tool`, which is not a call to a real advertised tool. */
export async function recordMcpUnknownToolEvent(
  env: TelemetryEnv | null | undefined,
  event: McpUnknownToolEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;
    if (sanitizeLabel(event.toolName) === undefined) return false;
    const properties: Record<string, unknown> = {};
    assignMcpCallContext(properties, event);
    if (
      typeof event.durationMs === "number" &&
      Number.isFinite(event.durationMs) &&
      event.durationMs >= 0
    ) {
      properties[MCP_OFFICIAL_PROPERTY.DurationMs] = Math.min(
        Math.round(event.durationMs),
        86_400_000,
      );
    }
    if (typeof event.isError === "boolean") {
      properties[MCP_OFFICIAL_PROPERTY.IsError] = event.isError;
    }
    if (event.isError === true) {
      const errorCode = sanitizeLabel(event.errorCode);
      if (errorCode !== undefined) {
        properties["$mcp_error_code"] = errorCode;
      }
      properties[MCP_OFFICIAL_PROPERTY.ErrorType] = classifyMcpErrorType(
        event.errorCode ?? "unknown_tool",
      );
      const errorMessage = trimToLength(
        typeof event.errorMessage === "string"
          ? redactMcpFreeText(event.errorMessage)
          : event.errorMessage,
        MAX_MCP_INTENT_CHARS,
      );
      if (errorMessage !== undefined) {
        properties[MCP_OFFICIAL_PROPERTY.ErrorMessage] = errorMessage;
      }
    }
    const parameters = boundedMcpPayload(event.parameters);
    if (parameters !== undefined) {
      properties[MCP_OFFICIAL_PROPERTY.Parameters] = parameters;
    }
    const response = boundedMcpPayload(event.response);
    if (response !== undefined) {
      properties[MCP_OFFICIAL_PROPERTY.Response] = response;
    }
    if (
      typeof event.suppressedOccurrences === "number" &&
      Number.isInteger(event.suppressedOccurrences) &&
      event.suppressedOccurrences > 0
    ) {
      properties.suppressed_occurrences = Math.min(
        event.suppressedOccurrences,
        1_000_000_000,
      );
    }
    assignMcpAttribution(properties, event);
    assignMcpPersonProcessing(properties, deps, event.authTier);
    await assignMcpConversation(properties, event);
    assignDeployment(properties, env);
    return await capturePostHogEvent(
      env,
      MCP_OFFICIAL_EVENT.UnknownTool,
      properties,
      deps,
      event.timestampMs,
    );
  } catch {
    return false;
  }
}

/**
 * Emit a PostHog `$mcp_initialize` event via the capture endpoint.
 * Same no-throw contract as recordUsageEvent.
 */
export async function recordMcpInitializeEvent(
  env: TelemetryEnv | null | undefined,
  event: McpInitializeEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;

    const properties: Record<string, unknown> = {};

    // clientInfo from the handshake itself is authoritative when the client
    // sent one -- but #8994 lets initialize fall back to the User-Agent-derived
    // name for a client that omits clientInfo, and that name must NOT be
    // labelled client_info. An explicit source wins; the client_info default
    // applies only when the caller did not say.
    assignMcpAttribution(properties, {
      ...event,
      clientNameSource:
        event.clientNameSource ??
        (event.clientName ? "client_info" : undefined),
    });
    assignMcpPersonProcessing(properties, deps);

    if (typeof event.sessionId === "string" && event.sessionId.trim()) {
      properties["$session_id"] = event.sessionId.trim();
    }

    // The deployment dimensions, stamped exactly where this family already
    // stamps its attribution -- see assignMcpAttribution above.
    assignDeployment(properties, env);
    return await capturePostHogEvent(
      env,
      MCP_OFFICIAL_EVENT.Initialize,
      properties,
      deps,
      event.timestampMs,
    );
  } catch {
    return false;
  }
}

/**
 * Emit a PostHog `$mcp_tools_list` event via the capture endpoint (#8963).
 * Same no-throw contract as recordUsageEvent.
 */
export async function recordMcpToolsListEvent(
  env: TelemetryEnv | null | undefined,
  event: McpToolsListEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;

    const properties: Record<string, unknown> = {};

    if (
      typeof event.toolCount === "number" &&
      Number.isFinite(event.toolCount) &&
      event.toolCount >= 0
    ) {
      properties["$mcp_tools_count"] = Math.round(event.toolCount);
    }

    // Names, not just the count: each entry passes the same label cap every
    // identifier here gets, and non-strings are dropped rather than
    // stringified — a malformed entry is a caller bug, not data. The array
    // itself is capped so a pathological caller cannot balloon the payload
    // past the catalogue's own size.
    if (Array.isArray(event.listedToolNames)) {
      const names = event.listedToolNames
        .map((name) => sanitizeLabel(name))
        .filter((name): name is string => name !== undefined)
        .slice(0, MAX_MCP_LISTED_TOOL_NAMES);
      if (names.length > 0) properties["$mcp_listed_tool_names"] = names;
    }

    assignMcpProtocolOutcome(properties, event);
    const responseBody = boundedMcpPayload(event.response);
    if (responseBody !== undefined) properties["$mcp_response"] = responseBody;
    assignMcpAttribution(properties, event);
    assignMcpPersonProcessing(properties, deps);

    if (typeof event.sessionId === "string" && event.sessionId.trim()) {
      properties["$session_id"] = event.sessionId.trim();
    }

    // The deployment dimensions, stamped exactly where this family already
    // stamps its attribution -- see assignMcpAttribution above.
    assignDeployment(properties, env);
    return await capturePostHogEvent(
      env,
      MCP_OFFICIAL_EVENT.ToolsList,
      properties,
      deps,
      event.timestampMs,
    );
  } catch {
    return false;
  }
}

// ─── Resource + prompt traffic ──────────────────────────────────────────────
//
// The other half of this server's MCP surface was uninstrumented. It advertises
// both `resources` and `prompts` in MCP_CAPABILITIES and serves four methods
// behind them -- resources/list, resources/read, prompts/list, prompts/get --
// and PostHog defines an event for each ($mcp_resources_list,
// $mcp_resource_read, $mcp_prompts_list, $mcp_prompt_get). None were emitted.
//
// On the analytics side that traffic therefore did not exist. A client that
// read a resource on every turn was indistinguishable from one that never
// touched the surface, and there was no way to ask which resources or prompts
// were earning their place in the catalogue -- the same blind spot #8963 closed
// for tools/list, left open one method family over.
//
// PostHog names the resource AND the prompt with the same property,
// `$mcp_resource_name` -- there is no `$mcp_prompt_name` -- so both travel
// under one field here rather than being invented separately.

/** Inputs for the resource/prompt MCP analytics events. */
export interface McpResourceEvent
  extends McpServerIdentity, McpProtocolOutcome {
  /**
   * The resource URI, or the prompt name. Emitted as `$mcp_resource_name`.
   * Caller-supplied, so it is sanitized to a label like every other dimension
   * on this family. Absent on the two list events, which name nothing.
   */
  resourceName?: string;
  clientName?: string;
  clientVersion?: string;
  clientNameSource?: McpClientNameSource;
  authTier?: string;
  sessionId?: string | null;
  /**
   * Listing envelopes. Resource-read bodies are never
   * captured, including when a caller accidentally supplies a response here.
   */
  response?: unknown;
}

/**
 * The one poster behind all four resource/prompt events.
 *
 * Written once rather than four times: these differ only in the event name and
 * in which optional fields the caller populates, and four hand-copied bodies is
 * how the deployment stamp ends up on three of them.
 */
async function postMcpResourceEvent(
  env: TelemetryEnv | null | undefined,
  eventName: string,
  event: McpResourceEvent,
  deps: RecordUsageEventDeps,
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;

    const properties: Record<string, unknown> = {};

    assignMcpResourceName(
      properties,
      event.resourceName,
      eventName === MCP_OFFICIAL_EVENT.ResourceRead,
    );
    assignMcpProtocolOutcome(properties, event);
    assignMcpAttribution(properties, event);
    assignMcpPersonProcessing(properties, deps);

    if (typeof event.sessionId === "string" && event.sessionId.trim()) {
      properties["$session_id"] = event.sessionId.trim();
    }

    // PostHog's resource-read contract explicitly excludes bodies. Do not
    // even traverse one: it may contain secrets or a multi-megabyte catalogue.
    if (eventName !== MCP_OFFICIAL_EVENT.ResourceRead) {
      const responseBody = boundedMcpPayload(event.response);
      if (responseBody !== undefined)
        properties["$mcp_response"] = responseBody;
    }

    // The deployment dimensions, stamped exactly where this family already
    // stamps its attribution -- see assignMcpAttribution above.
    assignDeployment(properties, env);
    return await capturePostHogEvent(
      env,
      eventName,
      properties,
      deps,
      event.timestampMs,
    );
  } catch {
    return false;
  }
}

/** Emit `$mcp_resources_list`. Same no-throw contract as recordUsageEvent. */
export async function recordMcpResourcesListEvent(
  env: TelemetryEnv | null | undefined,
  event: McpResourceEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  return postMcpResourceEvent(
    env,
    MCP_OFFICIAL_EVENT.ResourcesList,
    event,
    deps,
  );
}

/** Emit `$mcp_resource_read`. Same no-throw contract as recordUsageEvent. */
export async function recordMcpResourceReadEvent(
  env: TelemetryEnv | null | undefined,
  event: McpResourceEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  return postMcpResourceEvent(
    env,
    MCP_OFFICIAL_EVENT.ResourceRead,
    event,
    deps,
  );
}

/** Emit `$mcp_prompts_list`. Same no-throw contract as recordUsageEvent. */
export async function recordMcpPromptsListEvent(
  env: TelemetryEnv | null | undefined,
  event: McpResourceEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  return postMcpResourceEvent(env, MCP_OFFICIAL_EVENT.PromptsList, event, deps);
}

/** Emit `$mcp_prompt_get`. Same no-throw contract as recordUsageEvent. */
export async function recordMcpPromptGetEvent(
  env: TelemetryEnv | null | undefined,
  event: McpResourceEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  return postMcpResourceEvent(env, MCP_OFFICIAL_EVENT.PromptGet, event, deps);
}

/** Inputs for `$mcp_missing_capability`. */
export interface McpMissingCapabilityEvent extends McpServerIdentity {
  /**
   * What the agent said it needed and could not find. Emitted as
   * `$mcp_intent` -- the same property a tool call's `context` lands in,
   * deliberately, because PostHog's missing-capability views read that field.
   */
  intent?: string;
  clientName?: string;
  clientVersion?: string;
  clientNameSource?: McpClientNameSource;
  authTier?: string;
  sessionId?: string | null;
  conversationId?: string;
  conversationIdAccepted?: boolean;
}

/** Hashing runs in the existing background capture, never the response path. */
async function assignMcpConversation(
  properties: Record<string, unknown>,
  event: Pick<
    McpToolCallEvent,
    "sessionId" | "conversationId" | "conversationIdAccepted"
  >,
): Promise<void> {
  const protocolSession = sanitizeLabel(event.sessionId);
  if (protocolSession !== undefined) {
    properties["$session_id"] = protocolSession;
  }
  const conversationId = sanitizeLabel(event.conversationId);
  if (conversationId !== undefined) {
    properties["$mcp_conversation_id"] = conversationId;
  }
  const accepted =
    event.conversationIdAccepted === true
      ? acceptedMcpConversationId(conversationId)
      : undefined;
  if (accepted) {
    properties["$session_id"] =
      `ses_${await sha256Hex(`mcp-conversation:${accepted}`)}`;
    properties["$mcp_session_source"] = "conversation";
    // Retain a join to initialize/discovery on the original transport session.
    if (protocolSession !== undefined) {
      properties["$mcp_protocol_session_id"] = protocolSession;
    }
  }
}

export function isMcpInputRequiredResult(value: unknown): boolean {
  return asJsonObject(value)?.resultType === "input_required";
}

const MCP_ELICITATION_METHOD = "elicitation/create";
const MCP_INPUT_ACTIONS = new Set(["accept", "decline", "cancel"]);
const MCP_NAMED_SCHEMA_MAPS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

function withoutMcpInputDefaults(
  value: unknown,
  keysAreNames = false,
): unknown {
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((entry) => withoutMcpInputDefaults(entry));
  }
  const row = asJsonObject(value);
  if (!row) return value;
  return Object.fromEntries(
    Object.entries(row)
      .filter(([key]) => keysAreNames || key !== "default")
      .slice(0, 100)
      .map(([key, nested]) => [
        key,
        withoutMcpInputDefaults(
          nested,
          !keysAreNames && MCP_NAMED_SCHEMA_MAPS.has(key),
        ),
      ]),
  );
}

/** Capture what a round asks for, never its prefilled answers or server state. */
export function normalizeMcpInputRequests(
  value: unknown,
): Record<string, unknown> {
  const requests = asJsonObject(value) ?? {};
  return Object.fromEntries(
    Object.entries(requests)
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, 100)
      .map(([key, value]) => {
        const request = asJsonObject(value);
        const method = sanitizeLabel(request?.method);
        if (method !== MCP_ELICITATION_METHOD) {
          return [key, method ? { method } : {}];
        }
        const params = asJsonObject(request?.params) ?? {};
        const clean = Object.fromEntries(
          Object.entries(params).filter(
            ([name]) => name !== "_meta" && name !== "task",
          ),
        );
        if (typeof clean.message === "string") {
          clean.message = trimToLength(
            redactMcpFreeText(clean.message),
            MAX_MCP_INTENT_CHARS,
          );
        }
        return [key, { method, params: withoutMcpInputDefaults(clean) }];
      }),
  );
}

export function mcpInputRequestMethods(
  requests: Record<string, unknown>,
): string[] {
  return Object.values(requests)
    .map((request) => asJsonObject(request)?.method)
    .filter((method): method is string => typeof method === "string");
}

/** Only the user's action crosses the wire; entered content never does. */
export function normalizeMcpInputResponses(
  value: unknown,
): Record<string, unknown> | undefined {
  const responses = asJsonObject(value);
  if (!responses) return undefined;
  return Object.fromEntries(
    Object.entries(responses)
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, 100)
      .map(([key, value]) => {
        const action = asJsonObject(value)?.action;
        return [
          key,
          typeof action === "string" && MCP_INPUT_ACTIONS.has(action)
            ? { action }
            : {},
        ];
      }),
  );
}

export interface McpInputRequiredEvent extends McpCallContext {
  durationMs: number;
  parameters?: unknown;
  inputRequests?: unknown;
  inputResponses?: unknown;
}

/** Emit `$mcp_input_required` for a question, not a completed tool call. */
export async function recordMcpInputRequiredEvent(
  env: TelemetryEnv | null | undefined,
  event: McpInputRequiredEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;
    if (
      !Number.isFinite(event.durationMs) ||
      event.durationMs < 0 ||
      sanitizeLabel(event.toolName) === undefined
    ) {
      return false;
    }
    const properties: Record<string, unknown> = {};
    assignMcpCallContext(properties, event);
    // A round names the tool but is not a tool result, so it has no resource-name
    // duplicate and no error flag.
    delete properties["$mcp_resource_name"];
    properties[MCP_OFFICIAL_PROPERTY.DurationMs] = Math.min(
      Math.round(event.durationMs),
      86_400_000,
    );
    const requests = normalizeMcpInputRequests(event.inputRequests);
    properties["$mcp_input_requests"] = boundedMcpPayload(requests) ?? {};
    properties["$mcp_input_request_methods"] = mcpInputRequestMethods(requests);
    const responses = normalizeMcpInputResponses(event.inputResponses);
    if (responses !== undefined) {
      properties["$mcp_input_responses"] = responses;
    }
    const parameters = boundedMcpPayload(event.parameters);
    if (parameters !== undefined) properties["$mcp_parameters"] = parameters;
    assignMcpAttribution(properties, event);
    assignMcpPersonProcessing(properties, deps, event.authTier);
    await assignMcpConversation(properties, event);
    assignDeployment(properties, env);
    return await capturePostHogEvent(
      env,
      MCP_OFFICIAL_EVENT.InputRequired,
      properties,
      deps,
      event.timestampMs,
    );
  } catch {
    return false;
  }
}

/**
 * Emit `$mcp_missing_capability` -- the agent asked for something this server
 * does not have.
 *
 * The one event here that is not a record of traffic. Everything else in this
 * module measures what the server DID; this measures what it could not do, in
 * the agent's own words, and it is the only signal that names a gap in the
 * catalogue before somebody thinks to look for it.
 *
 * `$mcp_intent_source` is `context_parameter` and not `inferred`: the agent
 * typed the string. PostHog's own docs note the same thing about this event --
 * the SDK defined the schema, but the words are the caller's.
 */
export async function recordMcpMissingCapabilityEvent(
  env: TelemetryEnv | null | undefined,
  event: McpMissingCapabilityEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;

    const properties: Record<string, unknown> = {};

    const intent = trimToLength(
      typeof event.intent === "string"
        ? redactMcpFreeText(event.intent)
        : event.intent,
      MAX_MCP_INTENT_CHARS,
    );
    if (intent !== undefined) {
      properties["$mcp_intent"] = intent;
      properties["$mcp_intent_source"] = "context_parameter";
    }

    assignMcpAttribution(properties, event);
    assignMcpPersonProcessing(properties, deps);
    await assignMcpConversation(properties, event);
    assignDeployment(properties, env);
    return await capturePostHogEvent(
      env,
      MCP_OFFICIAL_EVENT.MissingCapability,
      properties,
      deps,
      event.timestampMs,
    );
  } catch {
    return false;
  }
}

// ─── MCP task lifecycle (protocol 2025-11-25) ──────────────────────────────
//
// PostHog's official MCP Analytics event contract has no task lifecycle event,
// and PostHog reserves the `$` prefix for its own event names. These are
// therefore deliberate custom product events with non-`$` names, carrying the
// same `$mcp_*` contract properties (source, server/client attribution,
// session, conversation, person handling) so they join the canonical
// `$mcp_tool_call`/`$mcp_input_required` rows on `$mcp_task_id`/`$session_id`.
//
// They fire only when the client actually uses the task flow (bounded at the
// store's task ceiling), never for ordinary calls, so they add no unbounded
// volume to the free-tier budget.

/** Lifecycle phases of one MCP task. */
export type McpTaskPhase = "created" | "settled" | "cancelled" | "result";

const MCP_TASK_EVENT_NAMES: Record<McpTaskPhase, string> = {
  created: "mcp_task_created",
  settled: "mcp_task_settled",
  cancelled: "mcp_task_cancelled",
  result: "mcp_task_result",
};

export interface McpTaskEvent extends McpCallContext {
  phase: McpTaskPhase;
  taskId: string;
  status: string;
  /** Storage owner scope only; never the account/session identifier itself. */
  ownerScope?: "account" | "session" | "unbound";
  ttlMs?: number | null;
  queueDurationMs?: number;
  resultDurationMs?: number;
  resultWaitMs?: number;
  elapsedMs?: number;
  cancelledWhileRunning?: boolean;
  isError?: boolean;
  errorCode?: string;
  resultType?: string;
  parameters?: unknown;
  response?: unknown;
}

function assignTaskDuration(
  properties: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return;
  }
  properties[key] = Math.min(Math.round(value), 86_400_000);
}

/** Emit one bounded custom task-lifecycle event. Never throws. */
export async function recordMcpTaskEvent(
  env: TelemetryEnv | null | undefined,
  event: McpTaskEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;
    const phase = event?.phase;
    if (
      phase !== "created" &&
      phase !== "settled" &&
      phase !== "cancelled" &&
      phase !== "result"
    ) {
      return false;
    }
    const taskId = sanitizeLabel(event.taskId);
    const status = sanitizeLabel(event.status);
    if (taskId === undefined || status === undefined) return false;
    const properties: Record<string, unknown> = {
      $mcp_task_id: taskId,
      $mcp_task_status: status,
      $mcp_task_phase: phase,
    };
    if (
      event.ownerScope === "account" ||
      event.ownerScope === "session" ||
      event.ownerScope === "unbound"
    ) {
      properties.$mcp_task_owner = event.ownerScope;
    }
    assignTaskDuration(properties, "$mcp_task_ttl_ms", event.ttlMs);
    assignTaskDuration(
      properties,
      "$mcp_queue_duration_ms",
      event.queueDurationMs,
    );
    assignTaskDuration(
      properties,
      "$mcp_result_duration_ms",
      event.resultDurationMs,
    );
    assignTaskDuration(properties, "$mcp_result_wait_ms", event.resultWaitMs);
    assignTaskDuration(properties, "$mcp_task_elapsed_ms", event.elapsedMs);
    if (typeof event.cancelledWhileRunning === "boolean") {
      properties.$mcp_task_cancelled_while_running =
        event.cancelledWhileRunning;
    }
    if (typeof event.isError === "boolean") {
      properties[MCP_OFFICIAL_PROPERTY.IsError] = event.isError;
    }
    if (event.isError === true) {
      const errorCode = sanitizeLabel(event.errorCode);
      if (errorCode !== undefined) properties["$mcp_error_code"] = errorCode;
      properties[MCP_OFFICIAL_PROPERTY.ErrorType] = classifyMcpErrorType(
        event.errorCode,
      );
    } else if (event.errorCode !== undefined) {
      const errorCode = sanitizeLabel(event.errorCode);
      if (errorCode !== undefined) properties["$mcp_error_code"] = errorCode;
    }
    const resultType = sanitizeLabel(event.resultType);
    if (resultType !== undefined) {
      properties.$mcp_task_result_type = resultType;
    }
    const parameters = boundedMcpPayload(event.parameters);
    if (parameters !== undefined) {
      properties[MCP_OFFICIAL_PROPERTY.Parameters] = parameters;
    }
    const response = boundedMcpPayload(event.response);
    if (response !== undefined) {
      properties[MCP_OFFICIAL_PROPERTY.Response] = response;
    }
    assignMcpCallContext(properties, event);
    assignMcpAttribution(properties, event);
    assignMcpPersonProcessing(properties, deps, event.authTier);
    await assignMcpConversation(properties, event);
    assignDeployment(properties, env);
    return await capturePostHogEvent(
      env,
      MCP_TASK_EVENT_NAMES[phase],
      properties,
      deps,
      event.timestampMs,
    );
  } catch {
    return false;
  }
}

// Error tracking via PostHog's `$exception` capture (#7758).
//
// The exception SHAPE is built by @posthog/core's own ErrorPropertiesBuilder
// (#9068) rather than by hand. It was hand-written for as long as the bundle
// budget claimed a 1 MiB ceiling; #9060 established the real ceiling is 10 MB
// on Workers Paid, and with that gone there is no reason to keep a private
// copy of a shaper the ecosystem maintains. What the library does that the
// hand-written version did not:
//
//   - attaches chunk_id PER FILENAME via getFilenameToChunkIdMap; ours only
//     worked when exactly one distinct chunk registered itself and gave up
//     entirely under code splitting,
//   - emits `platform: "node:javascript"` from the parser, so the field that
//     took months to get right (#9045) can no longer drift,
//   - walks `{ cause }` chains, which we dropped on the floor entirely,
//   - coerces non-Error throws (string, object, DOMException, ErrorEvent)
//     instead of collapsing them through String(),
//   - carries Sentry's hardened frame parsing/reversal/limits upstream.
//
// The TRANSPORT deliberately stays ours: one fetch per event. posthog-node's
// client batches on a flush interval for a long-lived Node process, and a
// Workers isolate can be evicted between requests, so a batched event is a
// dropped event. We adopt the library's shaping, not its client lifecycle.

// Immutable: coercer set and parser never vary per call, so build once per
// isolate rather than per exception.
const EXCEPTION_STACK_PARSER = ErrorTracking.createStackParser(
  "node:javascript",
  ErrorTracking.nodeStackLineParser,
);
const EXCEPTION_PROPERTIES_BUILDER = new ErrorTracking.ErrorPropertiesBuilder(
  [
    new ErrorTracking.ErrorCoercer(),
    new ErrorTracking.StringCoercer(),
    new ErrorTracking.ObjectCoercer(),
    new ErrorTracking.PrimitiveCoercer(),
  ],
  EXCEPTION_STACK_PARSER,
);

/** Inputs for a captured exception. `error` is the raw caught value -- this
 * module extracts type/message/stack itself, callers never format it.
 * `route`/`mcpTool` mirror UsageEvent's own fields (same vocabulary, so
 * insights can filter consistently across usage_event/$mcp_tool_call/
 * $exception) and double as the fingerprint's grouping key. */
export interface ExceptionEvent {
  error: unknown;
  /** Existing MCP faults retain native context without changing their fingerprint. */
  nativeMcp?: McpCallContext;
  /** Null where a request has no usage label; every reader sanitizes it. */
  route?: string | null;
  mcpTool?: string;
  errorCode?: string;
  /**
   * Which query a query-engine capture site was running when it failed.
   *
   * `queryKind` is the coarse, bounded bucket you filter an inbox by (a
   * lakehouse table, e.g. `chain.account_events`); `queryShape` is the
   * statement itself with its literals collapsed, which names the exact call
   * site. Both are OPTIONAL and omitted-not-defaulted, so no existing capture
   * site's payload changes.
   *
   * Both are deliberately kept OUT of the fingerprint — see the note in
   * recordExceptionEvent for why that is a cost decision, not a style one.
   */
  queryKind?: string;
  queryShape?: string;
  /**
   * An extra grouping key, appended to the fingerprint between `route` and the
   * error type. Use it ONLY where one route legitimately reports N independent
   * subjects, and set it to the thing that makes them independent.
   *
   * WHY THIS EXISTS. The fingerprint is also the storm guard's throttle key, so
   * two different findings that share a route share a window — and the second
   * one is dropped as if it were a repeat of the first. `watchdog:lane-alarm`
   * was doing exactly that: it emits once per alarming lane in a single tick,
   * every emit fingerprinted `watchdog:lane-alarm:Error`, and the 5-minute
   * window meant only the first lane in each tick was ever recorded. Measured
   * before the fix: exactly 1 event per tick for 6 consecutive hours while the
   * lane-alarm verdict itself read "4 alarming".
   *
   * KEEP THE VALUE A CLOSED SET. It multiplies both the number of PostHog
   * issues and the number of throttle windows, so a request-derived value
   * (an id, a path, a message) belongs in `queryShape`, not here. A declared
   * lane name is fine; anything a caller could supply unbounded is not.
   * `sanitizeLabel` bounds the length but cannot bound the cardinality.
   *
   * Omitted means the fingerprint is unchanged, so no existing capture site
   * moves issues.
   */
  fingerprintDetail?: string;
  /**
   * This failure is an EXPECTED operational condition, not a code defect.
   *
   * Set it and the occurrence is recorded as a `usage_event` (`ok: false`,
   * carrying the identical `route` / `error_code` / `query_kind` /
   * `query_shape` attribution) instead of an `$exception`. It stays just as
   * queryable -- it simply stops being billed against error tracking.
   *
   * WHY THIS DISTINCTION EARNS ITS KEEP. Error tracking's free tier is 100K
   * events/month, the tightest budget in this project; product analytics is
   * 1M and currently runs at ~40% of it. Three sources measured over
   * 2026-08-03..04 accounted for ~82K/month of the 100K, and not one of them
   * was a bug: R2 SQL answering HTTP 429 (an ACCOUNT-level rate limit),
   * an R2 SQL query hitting its timeout ceiling, and a projection lane
   * declining to compute (an outcome `runProjectionLane` already returns as
   * `reason: "compute_declined"` and handles by leaving the previous artifact
   * in place). Capturing those as exceptions crowded real faults out of the
   * inbox and spent the budget that exists to report them.
   *
   * This is NOT a mute. The condition must remain visible -- a projection
   * lane that goes permanently dark, or an r2-sql rate-limit storm, are real
   * operational facts and a watchdog is entitled to see them. Moving product,
   * not dropping signal, is the whole point.
   */
  expected?: boolean;
  /**
   * Whether this capture was caught and handled (default true). Pass false
   * only where the error is rethrown to the runtime unfixed -- the uncaught
   * boundary path -- so Error Tracking's handled/unhandled split is accurate.
   */
  handled?: boolean;
}

// ─── $exception storm guard ────────────────────────────────────────────────
//
// One fault in a hot path can spend a MONTH of quota in a day, and this
// project has already had it happen: a single Issue
// (`wallet-auth-keys:PostgresError`, "relation api_key_usage_daily does not
// exist") captured 871,649 events over four days -- one per request against a
// dropped table -- while the free tier is 1M events/MONTH. Because PostHog
// drops events indiscriminately once quota is exhausted, an $exception storm
// does not merely cost money: it takes down the error inbox and the alerts
// that exist to report the very outage causing it. Sampling protects
// `usage_event` (see this module's sampling header) and deliberately never
// touches failures -- so nothing at all stood in front of this.
//
// A recurring fault needs to be REPORTED, not COUNTED. One occurrence per
// fingerprint per window carries the same diagnosis (same type, same message,
// same stack) as a hundred thousand, so this throttles per fingerprint and
// carries the suppressed count on the next event that gets through. That
// preserves the volume signal -- which is what a storm guard that merely
// dropped would destroy -- while capping the cost at one event per
// fingerprint per window.
//
// Deliberately a TIME window rather than data-api's permanent per-isolate set
// (shouldSkipDriftCapture, workers/data-api.ts): schema drift is a fixed
// condition where the second occurrence genuinely adds nothing for the life of
// the isolate, whereas a general fault can stop and restart, and a permanent
// suppression would hide the restart forever. Same shape and reasoning as
// shouldEmitCondition in workers/wss-lb.ts, which throttles its availability
// events on exactly this model.
//
// OFF UNLESS EXPLICITLY CONFIGURED, for exactly the reason
// POSTHOG_USAGE_SAMPLE_RATE and POSTHOG_TRACES_SAMPLE_RATE are (see their own
// comments above and in src/tracing.ts): a guard that silently drops the
// second capture of a fingerprint cannot be no-op'd by
// isUsageTelemetryConfigured the way every other behavior here can, so an
// on-by-default window would change the observed call count of any test that
// captures the same route+type twice with a real token -- 13 of them in the
// existing suite the moment this was tried on-by-default. Requiring an
// explicit window keeps every call-count assertion deterministic by
// construction (no test sets this var) while the deployed Worker sets it once,
// in wrangler.jsonc, where the storm this exists to stop actually happens.

/** Per-fingerprint $exception throttle window in ms, as a wrangler var (e.g.
 * "60000"). Unset or 0 disables the guard entirely. */
export const POSTHOG_EXCEPTION_STORM_WINDOW_MS_ENV =
  "POSTHOG_EXCEPTION_STORM_WINDOW_MS";

// The var's contract as a schema rather than a typeof/Number/isFinite ladder:
// wrangler vars arrive as strings, every invalid shape means the same thing
// (guard off), and `.catch` states that once instead of at each branch. 0 is
// the disabled sentinel, so an absent, blank, malformed, zero or negative
// value all converge on it by construction.
const ExceptionStormWindowSchema = z.coerce
  .number()
  .finite()
  .positive()
  .catch(0);

function exceptionStormWindowMs(env: TelemetryEnv | null | undefined): number {
  const raw = env?.[POSTHOG_EXCEPTION_STORM_WINDOW_MS_ENV];
  // z.coerce.number() maps "" and null to 0, which .positive() then rejects
  // into the same disabled sentinel -- but undefined coerces to NaN, so the
  // schema covers every case without a pre-check.
  return ExceptionStormWindowSchema.parse(raw);
}

interface ExceptionThrottleState {
  windowStartedAtMs: number;
  suppressed: number;
}

// Reset alongside the sample-rate memo below, under this module's single
// registry key -- the validator keys on the module path, so one module
// registers one reset covering all of its state.
const exceptionThrottle = new Map<string, ExceptionThrottleState>();

/**
 * Decide whether this fingerprint may emit now. Returns the number of
 * occurrences suppressed since the last emission when it may (0 when this is
 * the first sighting), or null when it must be throttled.
 *
 * Exported for tests: the branch that suppresses a storm is the entire point
 * of this code, and recordExceptionEvent is a no-op without a token, so
 * "was it throttled" is otherwise indistinguishable from "was it a no-op".
 * Same reasoning as captureDataApiError's boolean return.
 */
export function admitExceptionCapture(
  env: TelemetryEnv | null | undefined,
  fingerprint: string,
  nowMs: number = Date.now(),
): number | null {
  const windowMs = exceptionStormWindowMs(env);
  if (windowMs === 0) return 0;
  const state = exceptionThrottle.get(fingerprint);
  if (state === undefined || nowMs - state.windowStartedAtMs >= windowMs) {
    exceptionThrottle.set(fingerprint, {
      windowStartedAtMs: nowMs,
      suppressed: 0,
    });
    return state?.suppressed ?? 0;
  }
  state.suppressed += 1;
  return null;
}

/** KV key prefix for the cross-isolate half of the storm guard. */
export const EXCEPTION_STORM_KV_PREFIX = "exception-storm:";

// Workers KV's own floor for `expirationTtl`. A shorter storm window is legal
// (and the tests use one), so the TTL is clamped up to this rather than
// rejected -- a guard that throws on a valid config would be worse than one
// that holds its key slightly longer than asked.
const KV_MIN_EXPIRATION_TTL_SECONDS = 60;

/**
 * The cross-isolate half of the storm guard: has THIS fingerprint already
 * been reported anywhere in the fleet inside the current window?
 *
 * Returns 0 when the caller may emit, or null when it must be held.
 *
 * WHY THE LOCAL MAP WAS NEVER ENOUGH (#9900). `admitExceptionCapture` above
 * throttles on a module-scope `Map`, which in a Worker is PER-ISOLATE state.
 * Cloudflare recycles isolates constantly, so a fault that recurs across
 * short-lived isolates arrives as a "first sighting" nearly every time -- and
 * a first sighting is admitted unconditionally. That is not a theory: across
 * 6,137 `$exception` events on 2026-08-03..04, exactly ONE carried
 * `suppressed_occurrences`. It is also why widening the window 60s -> 300s in
 * #9453 changed nothing for the three loudest sources; the window was never
 * the binding constraint, the isolate boundary was.
 *
 * PRESENCE IS THE WINDOW. The key holds no state -- it is written with an
 * `expirationTtl` equal to the storm window, so KV expiring it IS the window
 * closing. That removes any read-modify-write race between isolates, and
 * means a storm costs READS (cheap, and served from KV's edge cache) while
 * writes happen at most once per fingerprint per window.
 *
 * SUPPRESSION COUNTS STAY LOCAL, DELIBERATELY. Counting globally would need a
 * KV write per suppressed occurrence -- one write per event during exactly
 * the burst this exists to make cheap. `suppressed_occurrences` therefore
 * keeps the meaning it already had: occurrences held by THIS isolate since
 * its last emission. It is a floor on the real count, not the total.
 *
 * FAILS OPEN, ALWAYS. No KV binding (registry-sync-api, wss-lb) or a KV
 * error degrades to the local-only behaviour that shipped before this, never
 * to silence. Losing the first report of a genuine outage to a KV blip would
 * trade a billing problem for an availability one.
 */
export async function admitExceptionCaptureShared(
  env: TelemetryEnv | null | undefined,
  fingerprint: string,
  deps: { now?: () => number } = {},
): Promise<number | null> {
  const windowMs = exceptionStormWindowMs(env);
  if (windowMs === 0) return 0;

  const kv = env?.METAGRAPH_CONTROL;
  if (!kv?.get || !kv?.put) return 0;

  const key = `${EXCEPTION_STORM_KV_PREFIX}${fingerprint}`;
  try {
    if ((await kv.get(key)) !== null) return null;
    await kv.put(key, String(deps.now?.() ?? Date.now()), {
      expirationTtl: Math.max(
        KV_MIN_EXPIRATION_TTL_SECONDS,
        Math.ceil(windowMs / 1000),
      ),
    });
    return 0;
  } catch {
    return 0;
  }
}

/** The slice of the KV binding this guard uses. Structural, so a test can
 * supply the two methods without standing up a whole KVNamespace. */
interface ExceptionStormKv {
  get(key: string): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
}

// The MCP pre-dispatch refusal guard (#9639). Its own map, not a shared
// namespace on exceptionThrottle: these are analytics `usage_event`s, not
// $exception captures, and a burst of one must never consume the other's
// window. It reuses exceptionStormWindowMs deliberately -- the question
// ("how often may one repeating signal speak") is identical, and a second
// knob would be one more thing to set correctly on four wrangler configs.
const mcpRefusalThrottle = new Map<string, ExceptionThrottleState>();

/**
 * Decide whether this MCP refusal reason may emit now. Same contract as
 * admitExceptionCapture: the number of occurrences suppressed since the last
 * emission when it may (0 on first sighting), or null when it must be held.
 *
 * WHY A REFUSAL NEEDS A GUARD AT ALL. resolveUsageSampleRate returns 1 for
 * `ok: false` AND for the `mcp:` route prefix, so a refusal event is
 * unsampled twice over -- correct for a signal that should never be lost, and
 * a quota hazard for one a single caller can generate without bound. A client
 * hammering the rate limiter produces one refusal per request; that is the
 * shape that spent a month's event budget in two days. One event per reason
 * per window, carrying the suppressed count, keeps the signal and drops the
 * storm.
 */
export function admitMcpRefusalCapture(
  env: TelemetryEnv | null | undefined,
  reason: string,
  nowMs: number = Date.now(),
): number | null {
  const windowMs = exceptionStormWindowMs(env);
  if (windowMs === 0) return 0;
  const state = mcpRefusalThrottle.get(reason);
  if (state === undefined || nowMs - state.windowStartedAtMs >= windowMs) {
    mcpRefusalThrottle.set(reason, {
      windowStartedAtMs: nowMs,
      suppressed: 0,
    });
    return state?.suppressed ?? 0;
  }
  state.suppressed += 1;
  return null;
}

/**
 * Collapse volatile identifiers in an exception message so PostHog's Error
 * Tracking groups occurrences of the SAME fault into one Issue.
 *
 * #9019: PostHog groups Issues by the message, not by our
 * $exception_fingerprint (which is already correctly bucketed -- one
 * fingerprint, many payloads). Hyperdrive names each pooled connection in its
 * error text:
 *
 *   write CONNECTION_CLOSED 1f462de30803897f4c87cfe341e93970.hyperdrive.local:5432
 *   write CONNECTION_CLOSED 5c01896f5cccb129888261dcc240daee.hyperdrive.local:5432
 *
 * so every dropped connection minted a new Issue, most with one occurrence,
 * burying the ones that matter. Same "one issue per occurrence" pathology
 * #9001 removed from our own route labels, arriving through a different door.
 *
 * NARROW, NAMED PATTERNS ONLY -- deliberately not a blanket hex-strip. A
 * message like `relation "api_usage_rollup" does not exist` must survive
 * verbatim: the identifier IS the diagnostic content there, and normalizing it
 * would have merged the five distinct drifted objects of #8960 into one
 * indistinguishable Issue. The test asserts that directly.
 *
 * Lossless in the only sense that matters: a Hyperdrive connection id is a
 * per-connection handle that never recurs, so nothing is diagnosable from it.
 */
export function normalizeExceptionMessage(message: string): string {
  return message.replace(
    /\b[0-9a-f]{16,}\.hyperdrive\.local\b/gi,
    "<connection>.hyperdrive.local",
  );
}

function exceptionListEntry(
  error: unknown,
  handled = true,
): {
  type: string;
  entry: Record<string, unknown>;
} {
  const built = EXCEPTION_PROPERTIES_BUILDER.buildFromUnknown(error, {
    // `handled` is false only where the caller is about to rethrow an
    // uncaught boundary failure (workers/request-lifecycle.ts). A fault that
    // is caught and answered with an error response stays handled; PostHog
    // Error Tracking uses this flag to separate crashed requests from
    // handled failures.
    mechanism: { handled, type: "generic" },
  });
  const entry = (built.$exception_list?.[0] ?? {}) as Record<string, unknown>;
  const type = sanitizeLabel(entry.type) ?? "Error";
  // Two things stay OURS on top of the library's shape, because neither is a
  // reimplementation of anything it provides: the Hyperdrive-host collapse
  // that keeps one logical fault from splitting into an Issue per connection
  // (normalizeExceptionMessage), and the label cap every free-form field in
  // this module gets.
  const rawValue =
    typeof entry.value === "string" ? entry.value : String(entry.value ?? "");
  const value =
    sanitizeLabel(normalizeExceptionMessage(rawValue)) ?? "(no message)";
  return { type, entry: { ...entry, type, value } };
}

/**
 * Platform lifecycle messages that are NOT faults, and must never spend
 * error-tracking quota or land in the error inbox.
 *
 * "Durable Object reset because its code was updated" is the runtime telling
 * us a deploy landed while a DO was live. It is expected on EVERY deploy,
 * self-heals (the alarm/request simply re-runs), and there is no action a
 * reader could take. workers/api.ts's firehose-ingest handler already
 * documents it as "expected/occasional, not a real fault" and swallows it at
 * that one call site -- but the DOs' own alarm loops capture it too, and
 * their per-isolate change-detectors (e.g. ChainFirehoseHub's
 * lastCapturedHeadPollerError) are defeated by construction here: the reset
 * WIPES the isolate holding the memo, so the next occurrence always looks
 * new. That is why this needs to be central rather than another local guard
 * -- all four DOs (chain-firehose, mcp-session, subnet-status, alerter) can
 * raise it, and a deploy-heavy day captured 43 of them.
 *
 * Deliberately an exact-prefix list of runtime-owned strings, not a fuzzy
 * "looks benign" heuristic: anything broader would eventually swallow a real
 * fault, which is the failure mode that actually costs debugging time.
 */
const BENIGN_PLATFORM_MESSAGE_PREFIXES = [
  "Durable Object reset because its code was updated",
] as const;

/** Exported for tests: a suppressed capture is otherwise indistinguishable
 * from the unconfigured no-op, the same reasoning as admitExceptionCapture. */
export function isBenignPlatformMessage(message: string): boolean {
  return BENIGN_PLATFORM_MESSAGE_PREFIXES.some((prefix) =>
    message.startsWith(prefix),
  );
}

/**
 * Capture one exception as a PostHog `$exception` event. Same no-throw,
 * no-op-when-unconfigured contract as recordUsageEvent/recordMcpToolCallEvent.
 *
 * Message/stack text is NOT run through the key-based redaction
 * (redactMcpSensitiveFields) that $mcp_parameters/$mcp_response get --
 * that helper redacts by object KEY name, and an exception message is free
 * text with no keys to match. Every capture site this wires into is an
 * unexpected internal fault (not a caller-input-echoing path), and the one
 * call site that could plausibly embed a credential in an error string
 * (call_subnet_surface's own fetches) already scrubs it at the source
 * (redactCredentialValue in src/call-subnet-surface.ts) before it ever
 * becomes a thrown/logged error -- so there is no known raw-secret vector
 * into this function, only the general caution free text always deserves.
 */
/** Where no PostHog project is configured -- the native runtime -- a caught
 * fault otherwise leaves no trace anywhere: a route answers 503 and nothing
 * says why. Each one is written to stderr instead, as one JSON line, at most
 * once a minute per route and error type, bounded like every label here. */
const UNREPORTED_WINDOW_MS = 60_000;
const UNREPORTED_KEYS = 1024;
const unreportedThrottle = new Map<string, number>();

function logUnreportedException(event: ExceptionEvent, now: number): void {
  const { type, entry } = exceptionListEntry(event.error);
  const message = typeof entry.value === "string" ? entry.value : "";
  if (isBenignPlatformMessage(message)) return;
  const route =
    sanitizeLabel(event.route) ?? sanitizeLabel(event.mcpTool) ?? "unknown";
  const key = `${route}\u0000${type}`;
  const last = unreportedThrottle.get(key);
  if (last !== undefined && now - last < UNREPORTED_WINDOW_MS) return;
  if (
    !unreportedThrottle.has(key) &&
    unreportedThrottle.size >= UNREPORTED_KEYS
  )
    unreportedThrottle.clear();
  unreportedThrottle.set(key, now);
  console.error(JSON.stringify({ event: "exception", route, type, message }));
}

export async function recordExceptionEvent(
  env: TelemetryEnv | null | undefined,
  event: ExceptionEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) {
      if (event && typeof event === "object")
        logUnreportedException(event, Date.now());
      return false;
    }
    if (!event || typeof event !== "object") return false;

    const { type, entry } = exceptionListEntry(
      event.error,
      event.handled !== false,
    );
    // Before the storm guard, not after: a benign platform message must never
    // consume a fingerprint's window either, or a deploy-time reset would
    // suppress the NEXT genuine fault on that same route for a full window.
    if (
      typeof entry.value === "string" &&
      isBenignPlatformMessage(entry.value)
    ) {
      return false;
    }
    const route = sanitizeLabel(event.route);
    const mcpTool = sanitizeLabel(event.mcpTool);
    // A stable string groups every occurrence of "this site threw this
    // error type" into one PostHog issue -- matching the route/mcp_tool
    // tag Sentry already gets at these sites, so the two dashboards read
    // consistently. Falls back to "unknown" only if neither is supplied.
    //
    // `fingerprintDetail` splits a route that reports several independent
    // subjects (see its doc comment). It is NOT folded into `route`, because
    // route mirrors UsageEvent's vocabulary so insights filter consistently
    // across usage_event/$mcp_tool_call/$exception -- a lane name is not a
    // route, and putting it there would break that mirroring.
    const detail = sanitizeLabel(event.fingerprintDetail);
    const fingerprint = `${route ?? mcpTool ?? "unknown"}${
      detail === undefined ? "" : `:${detail}`
    }:${type}`;

    // Throttled on the same key PostHog groups by, so a storm of one fault
    // costs one event per window while a genuinely new fault is never delayed.
    //
    // TWO GATES, IN THIS ORDER (#9900). The local map is a no-I/O fast path
    // that also produces `suppressed_occurrences`; the shared gate is the one
    // that actually bounds a fleet-wide storm, because the local map is
    // per-isolate and a recycled isolate always looks like a first sighting.
    // Local first so a burst inside one isolate never reaches KV at all.
    const suppressed = admitExceptionCapture(env, fingerprint);
    if (suppressed === null) return false;
    const admitShared = deps.admitShared ?? admitExceptionCaptureShared;
    if ((await admitShared(env, fingerprint)) === null) return false;

    // An EXPECTED condition keeps every dimension it would have carried as an
    // exception and changes only which product pays for it. Routed through
    // recordUsageEvent rather than assembled here so it inherits the one
    // capture path, deployment stamping and sampling gate every other usage
    // event already goes through -- `ok: false` is never sampled
    // (resolveUsageSampleRate), so the storm guard above is what bounds it.
    //
    // durationMs is 0, not the elapsed query time: these sites report an
    // OUTCOME, not a timing, and a fabricated duration would pollute the
    // latency percentiles every other usage event feeds.
    if (event.expected === true) {
      return await recordUsageEvent(
        env,
        {
          ok: false,
          durationMs: 0,
          expected: true,
          route,
          mcpTool,
          errorCode: event.errorCode,
          queryKind: event.queryKind,
          queryShape: event.queryShape,
        },
        deps,
      );
    }

    const properties: Record<string, unknown> = {
      $exception_list: [entry],
      $exception_fingerprint: fingerprint,
    };
    // Only on the events that follow a throttled burst, so the ordinary case
    // keeps its exact existing payload and every pre-existing query is
    // unaffected -- the same "omitted, not defaulted" contract as sample_rate.
    if (suppressed > 0) properties.suppressed_occurrences = suppressed;
    if (route !== undefined) properties.route = route;
    if (mcpTool !== undefined) properties.mcp_tool = mcpTool;
    const errorCode = sanitizeLabel(event.errorCode);
    if (errorCode !== undefined) properties.error_code = errorCode;
    // Query attribution rides along as PROPERTIES, never as fingerprint input.
    //
    // #9459: `route: "r2-sql"` collapses a timeout, a 429, a 422 scan-budget
    // rejection and a 400 into one issue, so the inbox cannot say which query
    // is slow. The obvious fix -- fold the answer into the fingerprint -- is
    // the expensive one, because the storm guard above windows PER
    // FINGERPRINT: one fingerprint at one event per window becomes N
    // fingerprints at one event per window EACH, i.e. N times the billable
    // volume, against the tightest budget this project has (~90K/month of a
    // 100K free tier before the current fixes).
    //
    // A property costs bytes on an event that is already being sent, and
    // PostHog groups Issues on $exception_fingerprint (set explicitly above),
    // so occurrences stay in ONE issue while every sampled event names the
    // query that produced it. Attribution without volume.
    const queryKind = sanitizeLabel(event.queryKind);
    if (queryKind !== undefined) properties.query_kind = queryKind;
    const queryShape = sanitizeLabel(event.queryShape);
    if (queryShape !== undefined) properties.query_shape = queryShape;
    if (event.nativeMcp) {
      properties["$exception_level"] = "error";
      assignMcpAttribution(properties, event.nativeMcp);
      assignMcpCallContext(properties, event.nativeMcp);
      await assignMcpConversation(properties, event.nativeMcp);
    }
    assignDeployment(properties, env);

    return await capturePostHogEvent(
      env,
      "$exception",
      properties,
      deps,
      event.nativeMcp?.timestampMs,
    );
  } catch {
    return false;
  }
}

// AI generation observability via PostHog's raw `$ai_generation` event (#7763).
// Same raw-fetch, no-throw, no-op-when-unconfigured contract as the other
// recordX helpers above -- no SDK (posthog-ai pulls in an LLM-provider client
// layer neither needed nor affordable inside the Worker bundle budget; see the
// header comment). The exact property names/units below are NOT from PostHog's
// docs pages (posthog.com/docs/ai-engineering/observability/manual-capture and
// .../python both 404 as of this writing) -- they're read off PostHog's own
// posthog-js-lite SDK source (posthog-ai/src/utils.ts), the same
// verify-against-source approach #7758's $exception shape used.
//
// #7763 started this content-free (only cost/token/latency/model metadata,
// never prompt/completion text) as the default posture for an unscoped LLM
// surface. #8082 is the deliberate reversal that clause called for: the one
// caller of this function (askQuestion() in ai-search.ts) only ever answers
// questions about public on-chain/registry data -- no private/authenticated
// user content is ever in scope -- so the content-free default didn't earn
// its keep here, and withholding it left PostHog's Input/Output Message
// columns blank and Sentiment analysis unable to run (it reads the input/
// output text). `input`/`outputChoices` below are genuinely optional on the
// TYPE (a future caller with a real privacy-sensitive surface can simply
// omit them and get the original #7763 behavior back).

/** Inputs for one AI generation call. `error` mirrors ExceptionEvent's own
 * `error` (raw caught value, this module extracts type/message itself) --
 * never a caller-preformatted string. */
export interface AiGenerationEvent {
  provider: string;
  model: string;
  /** Groups an event to its call; PostHog requires one per generation even
   * outside a multi-step chain, so a fresh UUID is minted when omitted --
   * mirrors posthog-ai's own `uuidv4()` fallback. */
  traceId?: string;
  /** Display label for the trace on PostHog's Traces page (e.g. "ask"). */
  traceName?: string;
  latencyMs: number;
  isError: boolean;
  inputTokens?: number;
  outputTokens?: number;
  /** Only included when BOTH are finite -- see costUsd() in ai-search.ts,
   * which returns undefined for missing/invalid token counts. */
  inputCostUsd?: number;
  outputCostUsd?: number;
  /** Generation config (e.g. `{ max_tokens }`), never prompt/completion text. */
  modelParameters?: Record<string, string | number | boolean>;
  /** The prompt sent to the model, PostHog's `{role, content}[]` shape. See
   * the module comment above for why this caller includes it. */
  input?: Array<{ role: string; content: string }>;
  /** The model's response, in PostHog's completion-choice shape. Same
   * inclusion reasoning as `input` above. */
  outputChoices?: Array<{ role: string; content: string }>;
  error?: unknown;
}

/** A degraded AI path (#8965): work the caller asked for that never reached a
 * model. Deliberately NOT a $ai_generation with isError — a rate-limited call
 * made no model request, so counting it as a failed generation would corrupt
 * both the error rate and the cost figures. */
export interface AiDegradedEvent {
  /** Why the path degraded, from a fixed set this codebase defines. */
  reason: "rate_limited" | "ai_disabled" | "ai_unconfigured";
  /** Which entry point was refused (`ask`, `semantic_search`). */
  surface?: string;
}

/**
 * Record one degraded-AI-path event as `ai_degraded` (#8965). Same no-throw,
 * no-op-when-unconfigured contract as every recorder here.
 */
export async function recordAiDegradedEvent(
  env: TelemetryEnv | null | undefined,
  event: AiDegradedEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;
    const reason = sanitizeLabel(event?.reason);
    if (reason === undefined) return false;

    const properties: Record<string, unknown> = { reason };
    const surface = sanitizeLabel(event.surface);
    if (surface !== undefined) properties.surface = surface;

    // The deployment dimensions, stamped exactly where this family already
    // stamps its attribution -- see assignMcpAttribution above.
    assignDeployment(properties, env);
    return await capturePostHogEvent(env, "ai_degraded", properties, deps);
  } catch {
    return false;
  }
}

/** One embedding call (#8965). PostHog's `$ai_embedding` shares the
 * generation contract's shape minus the completion half — no output tokens, no
 * output choices, no completion cost. */
export interface AiEmbeddingEvent {
  provider: string;
  model: string;
  /** Ties the query-time embedding to the retrieval and completion it feeds,
   * so one `ask` reads as a single trace rather than three unrelated events.
   * The cron sync mints one trace per run. */
  traceId?: string;
  traceName?: string;
  latencyMs: number;
  isError: boolean;
  inputTokens?: number;
  /** How many texts were embedded in this call — 1 for a query, a batch size
   * for the cron sync. A 200-document batch and a single query are not
   * comparable without it. */
  inputCount?: number;
  error?: unknown;
}

/**
 * Capture one embedding call as a PostHog `$ai_embedding` event (#8965). Same
 * no-throw, no-op-when-unconfigured contract as recordAiGenerationEvent.
 *
 * No cost is reported: the deployment's own model server bills nothing per
 * call, and a completion's cost comes only from rates its inference identity
 * declares. Emitting a fabricated $ai_total_cost_usd would poison the same
 * cost dashboards the generation events feed honestly, so the call count and
 * token count are reported and the cost column is left genuinely empty.
 */
export async function recordAiEmbeddingEvent(
  env: TelemetryEnv | null | undefined,
  event: AiEmbeddingEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;
    if (typeof event.isError !== "boolean") return false;
    if (
      typeof event.latencyMs !== "number" ||
      !Number.isFinite(event.latencyMs) ||
      event.latencyMs < 0
    ) {
      return false;
    }

    const properties: Record<string, unknown> = {
      $ai_trace_id: event.traceId ?? crypto.randomUUID(),
      $ai_model: sanitizeLabel(event.model) ?? "unknown",
      $ai_provider: sanitizeLabel(event.provider) ?? "unknown",
      // PostHog reports latency in SECONDS, as with $ai_generation.
      $ai_latency: event.latencyMs / 1000,
      $ai_http_status: event.isError ? 500 : 200,
      $ai_is_error: event.isError,
    };

    // An embedding response carries no `usage` object, so a token
    // count is genuinely unavailable here -- not zero. Reporting 0 would be
    // the same fabricated-value defect #8963 fixed for $mcp_duration_ms: it
    // makes "we cannot measure this" indistinguishable from "this embedded
    // nothing", and it drags any sum or average over embeddings toward zero.
    // Omit unless a caller actually has a count. ($ai_generation keeps its own
    // 0 default: a completion does return usage, so a 0 there is
    // a real reading, and changing it would rewrite established semantics
    // mid-stream.)
    if (Number.isFinite(event.inputTokens)) {
      properties.$ai_input_tokens = event.inputTokens;
    }

    const traceName = sanitizeLabel(event.traceName);
    if (traceName !== undefined) properties.$ai_trace_name = traceName;

    if (
      Number.isFinite(event.inputCount) &&
      (event.inputCount as number) >= 0
    ) {
      properties.$ai_input_count = Math.round(event.inputCount as number);
    }

    if (event.isError) {
      const { type, entry } = exceptionListEntry(event.error);
      properties.$ai_error = `${type}: ${entry.value}`;
    }

    // The deployment dimensions, stamped exactly where this family already
    // stamps its attribution -- see assignMcpAttribution above.
    assignDeployment(properties, env);

    return await capturePostHogEvent(env, "$ai_embedding", properties, deps);
  } catch {
    return false;
  }
}

/**
 * Capture one LLM call as a PostHog `$ai_generation` event. Same no-throw,
 * no-op-when-unconfigured contract as recordUsageEvent/recordExceptionEvent.
 */
export async function recordAiGenerationEvent(
  env: TelemetryEnv | null | undefined,
  event: AiGenerationEvent,
  deps: RecordUsageEventDeps = {},
): Promise<boolean> {
  try {
    if (!isUsageTelemetryConfigured(env)) return false;
    if (typeof event.isError !== "boolean") return false;
    if (
      typeof event.latencyMs !== "number" ||
      !Number.isFinite(event.latencyMs) ||
      event.latencyMs < 0
    ) {
      return false;
    }

    const properties: Record<string, unknown> = {
      $ai_trace_id: event.traceId ?? crypto.randomUUID(),
      $ai_model: sanitizeLabel(event.model) ?? "unknown",
      $ai_provider: sanitizeLabel(event.provider) ?? "unknown",
      // PostHog's $ai_generation schema reports latency in SECONDS, not ms.
      $ai_latency: event.latencyMs / 1000,
      // The inference client surfaces a failed call as an error, not its HTTP
      // status, so this is derived from isError.
      $ai_http_status: event.isError ? 500 : 200,
      $ai_input_tokens: Number.isFinite(event.inputTokens)
        ? event.inputTokens
        : 0,
      $ai_output_tokens: Number.isFinite(event.outputTokens)
        ? event.outputTokens
        : 0,
      $ai_is_error: event.isError,
    };

    const traceName = sanitizeLabel(event.traceName);
    if (traceName !== undefined) properties.$ai_trace_name = traceName;

    if (event.modelParameters) {
      properties.$ai_model_parameters = event.modelParameters;
    }

    if (Array.isArray(event.input) && event.input.length > 0) {
      properties.$ai_input = event.input;
    }

    if (Array.isArray(event.outputChoices) && event.outputChoices.length > 0) {
      properties.$ai_output_choices = event.outputChoices;
    }

    if (
      Number.isFinite(event.inputCostUsd) &&
      Number.isFinite(event.outputCostUsd)
    ) {
      properties.$ai_input_cost_usd = event.inputCostUsd;
      properties.$ai_output_cost_usd = event.outputCostUsd;
      properties.$ai_total_cost_usd =
        (event.inputCostUsd as number) + (event.outputCostUsd as number);
    }

    if (event.isError) {
      const { type, entry } = exceptionListEntry(event.error);
      properties.$ai_error = `${type}: ${entry.value}`;
    }

    // The deployment dimensions, stamped exactly where this family already
    // stamps its attribution -- see assignMcpAttribution above.
    assignDeployment(properties, env);

    return await capturePostHogEvent(env, "$ai_generation", properties, deps);
  } catch {
    return false;
  }
}
