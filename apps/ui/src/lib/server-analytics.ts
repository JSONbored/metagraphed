import { boundedErrorDetail, boundedLabel, boundedPathname } from "./telemetry-metadata";

/**
 * Server-side PostHog exception capture for the SSR Worker
 * (metagraphed#14206).
 *
 * The browser half of the exception seam (`analytics.ts`'s
 * `captureException`, fed by `error-reporting.ts`) cannot see a request that
 * died before any JavaScript reached the browser: a catastrophic SSR throw
 * (`src/server.ts`'s outer catch), h3's swallowed `{"unhandled":true}` 500
 * response, or an analytics-proxy failure caught at the top of the fetch
 * handler. Those are the failures an operator most needs to see, and they
 * previously reached only `console.error` / `wrangler tail`.
 *
 * This reports them straight to PostHog's capture API -- the same `/i/v0/e/` endpoint,
 * project token, and payload shape `src/usage-telemetry.ts` already uses from
 * the API Worker -- with strictly bounded metadata: error type, capped
 * message, failure kind, method and query-free path. No stacks, headers,
 * cookies, request bodies or IPs are sent, and the distinct id is a fixed
 * non-person server constant (`$process_person_profile: false`), so SSR
 * failures never mint a person profile or join a visitor's identity.
 *
 * Same two-part storm budget as the browser guard (`admitClientException`):
 * one capture per signature per window and a hard cap per isolate, so a
 * PostHog or SSR outage cannot turn every failing request into another
 * failing capture request. Every failure here is swallowed: telemetry must
 * never affect request handling.
 */

export type ServerFailureKind = "ssr" | "ssr_swallowed" | "proxy";

export interface ServerFailureContext {
  kind: ServerFailureKind;
  method?: string;
  pathname?: string;
}

const POSTHOG_CAPTURE_URL = "https://us.i.posthog.com/i/v0/e/";
const SERVER_DISTINCT_ID = "metagraph.sh-ssr";
export const SERVER_EXCEPTION_WINDOW_MS = 60_000;
export const SERVER_EXCEPTION_ISOLATE_CAP = 20;
const SERVER_CAPTURE_TIMEOUT_MS = 2_000;

const serverExceptionLastSentAt = new Map<string, number>();
let serverExceptionsSent = 0;

/** Decide whether an exception with this signature may be sent now.
 * Exported for tests, mirroring `admitClientException`. */
export function admitServerException(signature: string, nowMs: number = Date.now()): boolean {
  if (serverExceptionsSent >= SERVER_EXCEPTION_ISOLATE_CAP) return false;
  const last = serverExceptionLastSentAt.get(signature);
  if (last !== undefined && nowMs - last < SERVER_EXCEPTION_WINDOW_MS) return false;
  serverExceptionLastSentAt.set(signature, nowMs);
  serverExceptionsSent += 1;
  return true;
}

function posthogCaptureConfig(): {
  token?: string;
  release?: string;
  production: boolean;
} {
  // Read at call time (not module load) so tests can stub the build-time
  // env per case; Vite still inlines these `import.meta.env` reads at build.
  const env = import.meta.env as Record<string, string | boolean | undefined> | undefined;
  const rawToken = env?.VITE_POSTHOG_PROJECT_TOKEN;
  const rawRelease = env?.VITE_POSTHOG_RELEASE;
  return {
    token: typeof rawToken === "string" && rawToken.trim().length > 0 ? rawToken.trim() : undefined,
    release:
      typeof rawRelease === "string" && rawRelease.trim().length > 0
        ? rawRelease.trim()
        : undefined,
    production: env?.PROD === true,
  };
}

export interface ServerExceptionPayload {
  api_key: string;
  event: "$exception";
  distinct_id: string;
  properties: Record<string, unknown>;
  timestamp: string;
}

/** Build the bounded capture body for a server failure. Exported for tests. */
export function buildServerExceptionPayload(
  error: unknown,
  context: ServerFailureContext,
  config: { token: string; release?: string; production: boolean; now?: Date },
): ServerExceptionPayload {
  const { type, value } = boundedErrorDetail(error);
  const method = boundedLabel(context.method?.toUpperCase());
  const pathname = boundedPathname(context.pathname);
  const properties: Record<string, unknown> = {
    $process_person_profile: false,
    $exception_level: "error",
    $exception_list: [
      {
        type,
        value,
        mechanism: { type: "generic", handled: false, synthetic: true, exception_id: 0 },
      },
    ],
    // Stable grouping by failure kind + error type: every SSR throw of the
    // same type groups into one issue, matching the Worker's route/type key.
    $exception_fingerprint: `${context.kind}:${type}`,
    environment: config.production ? "production" : "development",
    failure_kind: context.kind,
  };
  if (method) properties.http_method = method;
  if (pathname) properties.route_path = pathname;
  if (config.release) {
    properties.release = config.release;
    properties.$exception_releases = [config.release];
  }
  return {
    api_key: config.token,
    event: "$exception",
    distinct_id: SERVER_DISTINCT_ID,
    properties,
    timestamp: (config.now ?? new Date()).toISOString(),
  };
}

function extractWaitUntil(scope: unknown): ((promise: Promise<unknown>) => void) | undefined {
  if (!scope || typeof scope !== "object") return undefined;
  const candidate = (scope as { waitUntil?: unknown }).waitUntil;
  if (typeof candidate !== "function") return undefined;
  return (promise) => {
    try {
      (candidate as (promise: Promise<unknown>) => void).call(scope, promise);
    } catch {
      void promise;
    }
  };
}

/**
 * Report a catastrophic SSR/proxy failure to PostHog, fire-and-forget.
 * `scope` is the Worker execution context (when present) so `waitUntil` keeps
 * the request alive long enough for the capture POST to leave.
 */
export function reportServerFailure(
  error: unknown,
  context: ServerFailureContext,
  scope?: unknown,
): void {
  try {
    const config = posthogCaptureConfig();
    if (!config.token) return;
    const { type, value } = boundedErrorDetail(error);
    if (!admitServerException(`${context.kind}:${type}:${value}`)) return;
    const payload = buildServerExceptionPayload(error, context, {
      token: config.token,
      release: config.release,
      production: config.production,
    });
    if (typeof fetch !== "function") return;
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(SERVER_CAPTURE_TIMEOUT_MS)
        : undefined;
    let pending: Promise<unknown>;
    try {
      pending = fetch(POSTHOG_CAPTURE_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      }).then(
        () => undefined,
        () => undefined,
      );
    } catch {
      return;
    }
    const waitUntil = extractWaitUntil(scope);
    if (waitUntil) waitUntil(pending);
    else void pending;
  } catch {
    // Telemetry must never affect request handling.
  }
}

/** Test-only reset for the module-scoped storm budget. */
export function resetServerExceptionBudgetForTests(): void {
  serverExceptionLastSentAt.clear();
  serverExceptionsSent = 0;
}
