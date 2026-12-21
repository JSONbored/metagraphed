/**
 * Centralized PostHog web-analytics + error-tracking + session-replay +
 * feature-flags seam (metagraphed#7760, #7759, #7761, #7762).
 *
 * Single chokepoint for client-side product analytics, exception reporting,
 * session replay, AND feature flags: the app calls `initAnalytics()`/
 * `capturePageview()`/`captureEvent()`/`captureException()`/
 * `isFeatureEnabled()` and never touches `posthog-js` directly elsewhere.
 * Session replay has no separate exported function --
 * it's configured once in `loadPostHog`'s `session_recording` block below
 * and otherwise runs itself (posthog-js's own recorder). #7761's
 * exception-linked force-record call was removed in #9451: it converted
 * every exception into a billable recording, which is exactly the wrong
 * coupling during an exception storm.
 * `captureException` is called from error-reporting.ts's `reportError` --
 * metagraphed#7766: Sentry (formerly a parallel sink there) is fully removed
 * now that parity was proven; this module's `posthog-js` instance is the
 * only exception-capture sink left. The self-hosted Umami tracker that used
 * to live alongside this in src/server.ts is now fully decommissioned
 * (#7767) -- see the consolidation epic (metagraphed#7757) for the full
 * history.
 *
 * `posthog-js` is loaded via a DYNAMIC import: this keeps it out of the initial client
 * bundle the CI bundle-size-budget gate measures (that check only counts the
 * entry's STATIC-import closure -- dynamic `import()` chunks are explicitly
 * excluded, confirmed against .github/workflows/validate.yml's own "Bundle
 * size budget" step), and -- just as importantly -- means self-hosters /
 * local dev / PR CI with no token configured pay zero bytes for a library
 * they never use, the same "zero cost when unconfigured" guarantee every
 * other telemetry integration in this codebase already provides.
 *
 * Proxied first-party through this origin (POSTHOG_API_HOST below, served by
 * src/server.ts's handleAnalyticsProxy) -- the same ad-blocker-resilience +
 * no-extra-DNS-handshake rationale the existing Umami proxy already
 * documents, and PostHog's own Cloudflare-proxy guide's stated purpose
 * ("hides PostHog's domains from ad blockers").
 *
 * Autocapture/pageview capture via the `defaults` option is intentionally
 * NOT relied on for pageviews (`capture_pageview: false`): this is a
 * client-side-routed SPA, so the one pageview `defaults` would auto-fire on
 * init only covers the very first load. Every navigation (including the
 * first) is captured explicitly instead, via TanStack Router's `onResolved`
 * event (wired in routes/__root.tsx) -- one predictable code path rather
 * than mixing automatic-for-the-first-load with manual-for-the-rest.
 * Autocapture of clicks/inputs is left to `defaults`' own recommended
 * behavior.
 *
 * Umami-parity audit (#7767's decommission gate -- "capture the same types of
 * data Umami did"), checked against Umami's actual schema/behavior (its
 * `website_event`/`session` tables, `src/app/api/send/route.ts`), not
 * assumed:
 *   - URL, referrer, UTM params (all 5), browser, OS, device type, screen
 *     size, language: posthog-js attaches these automatically on every event
 *     (confirmed against PostHog's own UTM-segmentation and event docs) --
 *     nothing to configure.
 *   - Page title: NOT a posthog-js default (confirmed no `$title`-equivalent
 *     property in its source) -- added explicitly in `capturePageview` below.
 *   - Geo (country/region/city): populated server-side from the real client
 *     IP, which `src/lib/analytics-proxy.ts`'s `forwardToAnalyticsHost`
 *     already forwards via `x-forwarded-for` -- unaffected by any setting in
 *     this file. This is the one property Umami's OWN cookieless design and
 *     PostHog's `cookieless_mode` both still provide -- but only PostHog's
 *     `cookieless_mode` specifically strips it; ordinary (non-cookieless)
 *     capture, which this file uses, keeps it.
 *   - Web vitals: covered independently (capture_performance below); see its
 *     own comment.
 */

import type { PostHog } from "posthog-js";
import { analyticsUrl } from "./analytics-url";

// Same VITE_*-prefixed / build-time-injected convention as every other
// client-exposed env var this app reads. A PostHog project token IS safe to
// embed client-side ("write-only ingest token" -- see
// src/usage-telemetry.ts's own header comment on the backend's project
// token), but this module doesn't have the real value to hardcode. Set
// VITE_POSTHOG_PROJECT_TOKEN as a Cloudflare Workers Builds dashboard build
// variable to enable capture. Absent everywhere until then, which is a safe
// no-op (see every exported function below).
const POSTHOG_TOKEN =
  (import.meta.env?.VITE_POSTHOG_PROJECT_TOKEN as string | undefined) || undefined;

/**
 * Routes session replay must never record (#8270).
 *
 * The PostHog project also carries a dashboard-side URL blocklist, but every
 * rule in it was authored as a glob while declared `matching: "regex"`. Two
 * of them start with a caret immediately followed by a star, which is not a
 * valid regex at all ("Nothing to repeat") and throws a SyntaxError inside
 * the recorder; the other two rely on a trailing slash-star, which in regex
 * means "zero or more slashes" and is matched against a full https:// URL,
 * so it can never fire. All four rules were inert, and `/settings` -- which
 * renders minted API keys and webhook signing secrets -- was being recorded.
 *
 * Element-level protection (`ph-no-capture` on the secret-reveal panels,
 * `maskAllInputs`) always held, so this is defense-in-depth restored rather
 * than a leak closed. Owning the list here follows the same posture as the
 * hardcoded `sampleRate` / `enable_recording_console_log` / `persistence`
 * choices below: don't depend on dashboard state this code can't guarantee.
 *
 * Matched as a path prefix on a segment boundary, deliberately NOT a
 * substring: `/admin-changes` is a PUBLIC route (the AdminUtils config-change
 * feed) that a loose `/admin` substring rule would wrongly suppress.
 */
// #8252: /portfolio was retired into /accounts' "Your wallet" panel. It stays
// listed (the route still exists as a redirect, and a direct nav there should
// not be recorded even for the instant before it fires), but /accounts is
// deliberately NOT added: it's a public lookup page for ANY address, and
// route-level blocking would kill replay across the whole accounts explorer
// to protect one panel. The connected-wallet panel carries element-level
// `ph-no-capture` instead -- the same scoping the secret-reveal panels use.
const REPLAY_BLOCKED_ROUTES = ["/settings", "/portfolio"] as const;

export function isReplayBlockedRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  // Normalize a trailing slash so "/settings/" matches "/settings".
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  return REPLAY_BLOCKED_ROUTES.some((base) => path === base || path.startsWith(`${base}/`));
}

function currentPathname(): string | null {
  return typeof window === "undefined" ? null : window.location.pathname;
}

// True only while replay is stopped *by this policy*, so resuming can never
// hand a recording to a visitor whose sample-rate dice roll said no -- we only
// restart what we ourselves stopped, and never with the `true` force-override
// captureException uses.
let replayStoppedByPolicy = false;

let posthogInit: Promise<PostHog | null> | null = null;

function loadPostHog(): Promise<PostHog | null> {
  if (posthogInit) return posthogInit;
  posthogInit = import("./analytics-client")
    .then(({ initializeClient }) =>
      initializeClient(POSTHOG_TOKEN as string, isReplayBlockedRoute(currentPathname())),
    )
    .catch((err) => {
      // Never let telemetry wiring crash the host app.
      if (import.meta.env?.DEV) console.error("[analytics] posthog load failed", err);
      return null;
    });
  return posthogInit;
}

/** Starts loading PostHog. Safe to call multiple times (idempotent); a no-op
 * when unconfigured. Call once, early (routes/__root.tsx's mount effect). */
export function initAnalytics(): void {
  if (!POSTHOG_TOKEN) return;
  void loadPostHog();
}

/** Captures one `$pageview`. `url` defaults to posthog-js's own current-URL
 * read when omitted -- pass it explicitly on an SPA route change so the
 * event reflects the route just navigated to, not a stale closure value.
 *
 * `page_title` is added explicitly (Umami-parity, #7767's decommission gate
 * requires PostHog capture the same data types Umami did): posthog-js has no
 * built-in `$title`-style property the way it auto-attaches UTM/referrer/
 * browser/os/device -- confirmed against posthog-js's own source, there is no
 * such default. `document.title` is read at call time, not passed down from
 * the caller, so it's always the value the route's own `head()` meta just
 * committed -- `onResolved` (this function's only SPA call site, in
 * routes/-root-views.tsx) fires after the new route's head has rendered. */
export function capturePageview(url?: string): void {
  if (!POSTHOG_TOKEN) return;
  // A second navigation can finish while the SDK chunk is still loading.
  const page = {
    ...(url ? { $current_url: analyticsUrl(url) } : undefined),
    ...(typeof document !== "undefined" ? { page_title: document.title } : undefined),
  };
  void loadPostHog().then((posthog) => posthog?.capture("$pageview", page));
}

/** Starts or stops session replay to match the route now being shown (#8270).
 *
 * Call on every SPA navigation, alongside `capturePageview`. A no-op when
 * unconfigured. Only ever resumes a recording this policy itself stopped, and
 * never with `startSessionRecording`'s force-override, so a visitor excluded
 * by `sampleRate` stays excluded. */
export function syncReplayPolicy(pathname?: string): void {
  if (!POSTHOG_TOKEN) return;
  const blocked = isReplayBlockedRoute(pathname ?? currentPathname());
  void loadPostHog().then((posthog) => {
    if (!posthog) return;
    if (blocked) {
      posthog.stopSessionRecording();
      replayStoppedByPolicy = true;
      return;
    }
    if (replayStoppedByPolicy) {
      replayStoppedByPolicy = false;
      posthog.startSessionRecording();
    }
  });
}

/** Captures a custom event. Best-effort, no-op when unconfigured or before
 * PostHog has finished loading (the call is dropped, never queued/retried --
 * matching this module's overall "telemetry must never affect the app"
 * posture). */
export function captureEvent(name: string, properties?: Record<string, unknown>): void {
  if (!POSTHOG_TOKEN) return;
  void loadPostHog().then((posthog) => posthog?.capture(name, properties));
}

/** Whether this build has a PostHog project token configured. */
export function hasAnalyticsToken(): boolean {
  return Boolean(POSTHOG_TOKEN);
}

/** The shared lazily-loaded posthog-js client, or null when unconfigured or
 * its load failed. Internal seam for the lazy analytics-identity module so
 * identity/consent code is not pulled into the global entry chunk. */
export function loadAnalyticsClient(): Promise<PostHog | null> {
  if (!POSTHOG_TOKEN) return Promise.resolve(null);
  return loadPostHog();
}

/** Captures a caught exception via posthog-js's dedicated `captureException`
 * (never the generic `.capture("$exception", ...)`, which PostHog's own docs
 * warn is "unreliable because it does not attach required metadata" --
 * `captureException` builds the stack trace / mechanism / fingerprint
 * PostHog's error tracking needs automatically). `properties` is merged
 * flat into the event (PostHog's own signature), not nested the way
 * Sentry's `{ extra: context }` shape is -- see error-reporting.ts's own
 * call site. Same best-effort, no-op-when-unconfigured contract as every
 * other export here.
 *
 * #9451: no throttle call here -- the budget is enforced once, in the
 * `before_send` hook (see admitClientException in analytics-client for why one gate rather
 * than two). #7761's `startSessionRecording(true)` force-record is REMOVED:
 * forcing a recording per exception coupled error volume to session-replay
 * billing, so one storm spent two quotas at once. Replay stays on its
 * configured sample rate; exceptions no longer override it. */
export function captureException(error: unknown, properties?: Record<string, unknown>): void {
  if (!POSTHOG_TOKEN) return;
  void loadPostHog().then((posthog) => {
    posthog?.captureException(error, properties);
  });
}

/** Resolves whether a feature flag is on for the current visitor
 * (metagraphed#7762). Always `false` when unconfigured.
 *
 * A Promise, not a synchronous read: posthog-js resolves flags
 * asynchronously after init (a network round-trip against the /ingest
 * proxy), so a naive synchronous `posthog.isFeatureEnabled()` call made
 * before that finishes returns `undefined` -- a caller checking it
 * immediately on mount would render the OFF state first and only correct
 * itself once flags arrive, a visible flash of the wrong UI. Waiting on
 * `onFeatureFlags` (fires once flags are loaded, and immediately if
 * they're already loaded by the time this is called) means callers only
 * ever see the real, settled value. */
export function isFeatureEnabled(key: string): Promise<boolean> {
  if (!POSTHOG_TOKEN) return Promise.resolve(false);
  return loadPostHog().then((posthog) => {
    if (!posthog) return false;
    return new Promise<boolean>((resolve) => {
      // onFeatureFlags calls back SYNCHRONOUSLY when flags are already
      // loaded (the common case for a second call in the same page life,
      // and possibly even the first if init() itself resolved flags before
      // this runs) -- so `unsubscribe` can still be mid-assignment (not yet
      // in scope) the first time this fires. `resolved`/the post-call check
      // below cover that: an early synchronous fire is caught right after
      // onFeatureFlags() returns, a later async one calls the by-then-
      // assigned `unsubscribe` directly. Either way this settles exactly
      // once and never leaks a live subscription past that.
      let resolved = false;
      // handleFlagsReady's closure must see this binding change from
      // `undefined` to the real unsubscribe function once it's assigned a
      // few lines down (after the closure is defined but before it can
      // possibly run) -- that requires `let`, a `const` would only be
      // legal if the callback never referenced this variable at all.
      // eslint-disable-next-line prefer-const -- false positive, see above.
      let unsubscribe: (() => void) | undefined;
      const handleFlagsReady = () => {
        if (resolved) return;
        resolved = true;
        unsubscribe?.();
        resolve(posthog.isFeatureEnabled(key) === true);
      };
      unsubscribe = posthog.onFeatureFlags(handleFlagsReady);
      if (resolved) unsubscribe();
    });
  });
}
