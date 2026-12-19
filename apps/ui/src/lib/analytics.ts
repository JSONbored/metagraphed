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

// First-party proxy path (src/server.ts), never PostHog's own domain
// directly -- see this module's own header comment. Overridable for local
// testing against a real PostHog host directly.
const POSTHOG_API_HOST = (import.meta.env?.VITE_POSTHOG_HOST as string | undefined) || "/ingest";

// Only used for the in-app toolbar's deep-link (an optional, admin-only
// feature) -- never a tracking endpoint, so pointing this at PostHog's real
// domain (not the proxy) is correct and matches PostHog's own proxy guide.
// US cloud, matching src/usage-telemetry.ts's own DEFAULT_POSTHOG_HOST.
const POSTHOG_UI_HOST =
  (import.meta.env?.VITE_POSTHOG_UI_HOST as string | undefined) || "https://us.posthog.com";

// The deploy this bundle came from, injected by vite.config.ts from
// WORKERS_CI_COMMIT_SHA and equal to posthogRollupPlugin's own
// `releaseVersion` -- runtime events and uploaded source maps must name the
// same release for Error Tracking to line them up. Absent locally and in PR
// CI, where there is no deploy to name; the super property below is simply
// omitted then rather than registered as a lie like "dev" or "unknown".
const POSTHOG_RELEASE = (import.meta.env?.VITE_POSTHOG_RELEASE as string | undefined) || undefined;

// Tracks PostHog's own "SDK defaults" versioning (posthog.com/docs/libraries/js#sdk-defaults) --
// bump deliberately when adopting a newer default set, not on every release.
// A typo here can't silently fall back to posthog-js's own default handling:
// posthog-js's `defaults` option is typed as a closed string-literal union
// (`ConfigDefaults` in @posthog/types, not a bare `string`), and this `const`
// (no explicit type annotation) infers that literal type -- an invalid date
// fails `npm run typecheck` outright rather than degrading quietly at runtime.
const SDK_DEFAULTS_DATE = "2026-08-30";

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
  posthogInit = import("posthog-js")
    .then(({ default: posthog }) => {
      posthog.init(POSTHOG_TOKEN as string, {
        api_host: POSTHOG_API_HOST,
        ui_host: POSTHOG_UI_HOST,
        defaults: SDK_DEFAULTS_DATE,
        // These remotely activatable UI products have no application surface.
        // Leaving the SDK defaults in control still made a fresh configured
        // page download surveys.js even though every project survey is
        // archived (measured at 36,563 compressed / 102,609 decoded bytes on
        // the production 375px homepage, #11744). Tours and conversations are
        // disabled alongside it so a dashboard toggle cannot inject an
        // unreviewed interface or a new runtime into the explorer. Feature
        // flags, replay, exception capture, Web Vitals, and dead-click
        // telemetry are independent and remain enabled.
        disable_surveys: true,
        disable_product_tours: true,
        disable_conversations: true,
        // Landing directly on a blocked route must never start a recording
        // in the first place -- stopping one after init would already have
        // captured the first frames. SPA navigations are handled by
        // syncReplayPolicy() below.
        disable_session_recording: isReplayBlockedRoute(currentPathname()),
        // #9451 follow-up: the throttle in captureException() below only sees
        // exceptions this app routes through it (error boundaries via
        // error-reporting.ts). The project has exception AUTOCAPTURE enabled,
        // and posthog-js sends those straight from its own window.onerror /
        // unhandledrejection handlers -- never through our wrapper -- so an
        // unhandled fault in a render loop was still completely unthrottled.
        // That is not hypothetical: the `Invalid regular expression: /^*/
        // settings/*$/` storm (a malformed replay-blocklist rule, since
        // corrected project-side) arrived this way, `handled: false`, once
        // per pageview across every route.
        //
        // before_send is posthog-js's documented last gate before dispatch
        // and sees EVERY event including autocaptured ones, so the same
        // admitClientException() budget now governs both paths. Returning
        // null drops the event client-side, which means it is never ingested
        // and therefore never billed (PostHog bills ingested $exception
        // events; a drop before send costs nothing). Non-exception events
        // pass through untouched.
        before_send: (event) => {
          if (event?.event !== "$exception") return event;
          if (isNativeBridgeRejection(event.properties)) return null;
          const values = event.properties?.["$exception_values"];
          const signature = Array.isArray(values) ? values.join("|") : String(values ?? "");
          return admitClientException(signature) ? event : null;
        },
        capture_pageview: false,
        // Keep the current web-analytics features explicit rather than
        // depending on mutable project settings: interactions, heatmaps and
        // dead clicks through autocapture, and unhandled exception capture.
        autocapture: true,
        capture_exceptions: true,
        person_profiles: "identified_only",
        // posthog-js's own default for capture_pageleave is
        // 'if_capture_pageview' -- i.e. it piggybacks on capture_pageview's
        // value and is OFF whenever that's `false` (see @posthog/types' own
        // doc comment on the option). This app disables capture_pageview
        // deliberately (manual SPA-aware pageviews below), which would
        // silently take pageleave down with it unless overridden here --
        // pageleave has no such caveat itself (driven by the page-unload
        // event, which fires correctly regardless of client-side routing),
        // so there's no reason to lose it. PostHog's own Installation
        // Health check flagged this gap directly ("Without $pageleave
        // events, bounce rate and session duration might be inaccurate").
        capture_pageleave: true,
        // Native Core Web Vitals capture (LCP/INP/CLS/FCP as posthog-js's
        // own $web_vitals events, CLS unitless). This is now the ONE Web
        // Vitals source (#14206): server.ts's old custom 'web_vitals' beacon
        // emitted the same three metrics a second time and scaled CLS by
        // 1000, inflating it 1000x against the native unitless value. It was
        // removed rather than reconciled because it depended on the same
        // loaded posthog-js global, so it bought no coverage redundancy.
        // Explicit here rather than relying solely on
        // the dashboard's own "Web vitals autocapture" project setting: that
        // setting only reaches the client via the /array/*/config remote-
        // config fetch, so a client-side default keeps this working even if
        // that fetch is ever degraded, matching this module's established
        // "don't depend on state this code can't guarantee" posture (see
        // the persistence choice below).
        capture_performance: { web_vitals: true },
        // metagraphed#7760's own explicit requirement: "respect DNT, no
        // cookies beyond what's justified" -- parity with the self-hosted
        // Umami tracker this originally sat alongside (now decommissioned,
        // #7767), which never set cookies either.
        respect_dnt: true,
        // "localStorage", not posthog-js's own 'localStorage+cookie' default
        // and not "memory" (this module's original choice, changed
        // 2026-07-26): "memory" persists nothing at all, so every reload/new
        // tab/return visit reset identity -- each was counted as a brand-new
        // visitor, which is what actually surfaced as PostHog's unique-visitor
        // count running far hotter than Umami's for the same real traffic.
        // "localStorage" persists a random anonymous ID with NO cookie set --
        // still satisfies metagraphed#7760's "no cookies beyond what's
        // justified" requirement (that requirement was about cookies
        // specifically, not zero client storage of any kind) -- while giving
        // a returning visitor in the same browser actual continuity, matching
        // (and outlasting -- localStorage persists until the visitor clears
        // site data, vs. Umami's own forced monthly salt rotation) what Umami
        // provided.
        //
        // Deliberately NOT `cookieless_mode` (PostHog's own dedicated
        // cookieless-tracking feature, posthog.com/docs/tutorials/
        // cookieless-tracking): considered and rejected on its actual documented
        // behavior, not a guess -- it strips the request IP server-side before
        // any GeoIP enrichment runs, UNCONDITIONALLY, so country/city/region
        // data (a #7767 Umami-parity requirement) would never populate again;
        // it also disables session replay (#7761) entirely, for every visitor,
        // with no override; and its server-side hash rotates on a DAILY salt
        // (vs. Umami's own monthly), so it wouldn't even beat Umami's own
        // long-window visitor-count accuracy. None of that is a config
        // mistake to fix later -- it's how the feature is documented to work.
        persistence: "localStorage",
        // Session replay (metagraphed#7761). Privacy is the point here, not
        // an afterthought -- see this module's own privacy review in the PR
        // that added this block for the full surface audit (search inputs,
        // wallet/auth flows, one-time-secret reveals).
        session_recording: {
          // All three explicit even though they match posthog-js's own
          // defaults (node_modules/@posthog/types' own @default tags) --
          // documented intent, not an accidental default.
          maskAllInputs: true,
          // rrweb's built-in element markers, not custom selectors: any
          // element with class="ph-mask" gets its TEXT content masked;
          // class="ph-no-capture" is excluded from the DOM recording
          // entirely. The three one-time secret-reveal panels (minted API
          // key, webhook signing secret, wallet-signed alert owner token)
          // use ph-no-capture at their call sites -- see
          // api-keys-manager.tsx, webhook-subscription-manager.tsx,
          // watch-entity-sheet.tsx.
          maskTextClass: "ph-mask",
          blockClass: "ph-no-capture",
          // 15%, the midpoint of the issue's own suggested 10-20% starting
          // range. Hardcoded rather than left to PostHog's remote/dashboard
          // sampling config (which this value overrides when set, per
          // node_modules/@posthog/types' own doc comment) -- same "don't
          // depend on state this code can't guarantee" posture as the
          // persistence choice above: a safe default that doesn't depend on
          // separately getting a dashboard setting right before this ships.
          // Tune via a follow-up code change once real volume against the
          // 5k/mo free-tier recording cap is known.
          sampleRate: 0.15,
        },
        // Explicitly off, not left `undefined` (posthog-js's own default,
        // which falls back to remote/dashboard config -- see
        // node_modules/@posthog/types' own doc comment). This app has
        // dev-only `console.error` calls sprinkled through it (see
        // error-reporting.ts, analytics.ts's own load-failure handlers)
        // gated on `import.meta.env?.DEV`, so nothing reaches the console
        // in production today -- but a dashboard setting shouldn't be the
        // only thing standing between that and a future console.log this
        // module's author didn't audit. Console capture is out of scope
        // for what this replay rollout reviewed.
        enable_recording_console_log: false,
      });
      // #8963 gave every Worker-side event an `environment` dimension
      // (src/usage-telemetry.ts's assignDeployment). The browser half never
      // got one, so it is the only surface left whose events cannot be
      // separated from a developer's laptop: measured on the live project,
      // every `$lib: web` exception in the last three days carries
      // `environment: (unset)`, while the Worker's carry `production`.
      //
      // That matters most for Error Tracking, where it is the difference
      // between "this is happening to users" and "this is somebody running
      // `vite dev`". Registered as a super property rather than passed at
      // each capture site because exception AUTOCAPTURE bypasses this
      // module's wrappers entirely (the same reason before_send above exists)
      // -- a per-call-site property would miss exactly the events that need
      // it most.
      //
      // `release` rides along when the build knows one, matching the Worker's
      // pair of dimensions exactly. `$exception_releases` is the field
      // PostHog Error Tracking's own release filter reads, so it is set
      // alongside the generic `release` -- the same two-for-one
      // assignDeployment does server-side.
      posthog.register({
        environment: import.meta.env?.PROD ? "production" : "development",
        ...(POSTHOG_RELEASE
          ? {
              release: POSTHOG_RELEASE,
              $exception_releases: [POSTHOG_RELEASE],
            }
          : {}),
      });
      return posthog;
    })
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
  void loadPostHog().then((posthog) => {
    posthog?.capture("$pageview", {
      ...(url ? { $current_url: url } : undefined),
      ...(typeof document !== "undefined" ? { page_title: document.title } : undefined),
    });
  });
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

/** Whether this build has a PostHog project token configured. Settings uses
 * this to hide the analytics control in local/dev builds where nothing is
 * collected either way. */
export function isAnalyticsConfigured(): boolean {
  return Boolean(POSTHOG_TOKEN);
}

/**
 * Account identity join + opt-out/reset (metagraphed#14206).
 *
 * The API/MCP Worker keys authenticated callers as `account:<accountId>`
 * (`USAGE_ACCOUNT_NAMESPACE` in src/usage-telemetry.ts), where the id is the
 * numeric account id the signed wallet session token carries. The browser
 * identifies with that SAME distinct id (use-api-session.ts reads the
 * `account_id` claim from the session token payload locally) so browser and
 * API events merge into one person profile deliberately -- and ONLY on an
 * authenticated session: a read-only wallet connect never calls this.
 *
 * What is never sent: the session token, its signature, the wallet source or
 * expiry -- only the numeric account id and, when present, the validated
 * `tier` label. The id is validated as a positive integer string so a
 * malformed or attacker-influenced value cannot mint arbitrary distinct ids;
 * anything that fails validation is dropped (never resetting an unrelated
 * identity).
 */
export const ANALYTICS_ACCOUNT_PREFIX = "account:";

export function isValidAnalyticsAccountId(accountId: unknown): accountId is string {
  return typeof accountId === "string" && /^[1-9]\d{0,19}$/.test(accountId);
}

function analyticsTier(tier: unknown): string | undefined {
  return typeof tier === "string" && /^[A-Za-z0-9_.-]{1,32}$/.test(tier) ? tier : undefined;
}

let identifiedAccount: string | null = null;

/** Identify the browser as `account:<accountId>` (the API's own namespace). */
export function identifyAccount(
  accountId: string | number,
  properties: { tier?: string | null } = {},
): void {
  if (!POSTHOG_TOKEN) return;
  const id = typeof accountId === "number" ? String(accountId) : accountId;
  if (!isValidAnalyticsAccountId(id)) return;
  identifiedAccount = id;
  const tier = analyticsTier(properties.tier);
  void loadPostHog().then((posthog) => {
    posthog?.identify(`${ANALYTICS_ACCOUNT_PREFIX}${id}`, tier ? { tier } : undefined);
  });
}

/** Sync analytics identity to the current wallet session.
 *
 * A session identifies as `account:<accountId>`; losing a session resets only
 * when this module actually identified someone before, so an anonymous visit
 * never rotates its anonymous id on mount/logout. Explicit user reset/opt-out
 * uses `resetAnalyticsIdentity` / `optOutAnalytics` instead. */
export function syncAccountAnalytics(accountId: string | null, tier?: string | null): void {
  if (!POSTHOG_TOKEN) return;
  if (accountId) {
    identifyAccount(accountId, { tier });
    return;
  }
  if (identifiedAccount !== null) {
    identifiedAccount = null;
    void loadPostHog().then((posthog) => posthog?.reset());
  }
}

/** Forget the PostHog identity/person and rotate to a fresh anonymous id. */
export function resetAnalyticsIdentity(): void {
  identifiedAccount = null;
  if (!POSTHOG_TOKEN) return;
  void loadPostHog().then((posthog) => posthog?.reset());
}

/** Turn browser analytics off and clear the stored identity.
 *
 * Order matters: posthog-js's `reset()` clears stored consent (it warns that
 * reset after opt-in turns capturing back off), so `reset()` runs FIRST and
 * `opt_out_capturing()` after it is what persists the opt-out. Session replay
 * is stopped as well, and posthog-js keeps honoring DNT/GPC regardless. */
export function optOutAnalytics(): void {
  identifiedAccount = null;
  if (!POSTHOG_TOKEN) return;
  void loadPostHog().then((posthog) => {
    if (!posthog) return;
    posthog.reset();
    posthog.opt_out_capturing();
    posthog.stopSessionRecording();
  });
}

/** Re-enable browser analytics after an explicit opt-in. DNT/GPC still wins:
 * posthog-js evaluates respect_dnt at the consent getter, so this cannot
 * override a browser-level do-not-track signal. */
export function optInAnalytics(): void {
  if (!POSTHOG_TOKEN) return;
  void loadPostHog().then((posthog) => posthog?.opt_in_capturing());
}

/** Whether this browser is currently opted out (including DNT/GPC via
 * posthog-js's own consent check). `false` when unconfigured. */
export function isAnalyticsOptedOut(): Promise<boolean> {
  if (!POSTHOG_TOKEN) return Promise.resolve(false);
  return loadPostHog().then((posthog) =>
    posthog ? posthog.has_opted_out_capturing() === true : false,
  );
}

// #9451: client-side $exception cost guard, the browser twin of
// src/usage-telemetry.ts's admitExceptionCapture. The server side throttles
// per fingerprint per isolate; here the unit of blast radius is one page
// load (a render loop can throw on every frame), so the guard is two-layered:
// at most one capture per error signature per window, and a hard cap per page
// load no matter how many distinct signatures a cascade mints. Unlike the
// server guard this is NOT env-gated -- there is no test-determinism concern
// (the state is module-scoped, and vi.resetModules() clears it).
//
// Enforced in exactly ONE place: the `before_send` hook in loadPostHog above.
// That is deliberate. before_send is the only gate BOTH exception paths pass
// through -- this module's own captureException AND posthog-js's exception
// autocapture, which sends from its internal window.onerror handler and never
// touches our wrapper. An earlier revision also called this from
// captureException, which double-spent the budget: one explicit capture
// consumed a slot on the way in and then met its own throttle again in
// before_send, where a second signature miss could drop an event that had
// already been admitted.
// CefSharp's native object repository emits this exact host-bridge failure:
// https://github.com/cefsharp/CefSharp/blob/master/CefSharp/Internals/JavascriptObjectRepository.cs
// The observed event is a synthetic, stackless string rejection. Any stack,
// additional exception, other method, or application Error remains actionable.
function isNativeBridgeRejection(properties: Record<string, unknown> | undefined): boolean {
  const exceptions = properties?.["$exception_list"];
  if (!Array.isArray(exceptions) || exceptions.length !== 1) return false;
  const exception = exceptions[0] as {
    type?: unknown;
    value?: unknown;
    stacktrace?: unknown;
    mechanism?: { synthetic?: unknown; handled?: unknown };
  } | null;
  return (
    exception?.type === "UnhandledRejection" &&
    exception.mechanism?.synthetic === true &&
    exception.mechanism.handled === false &&
    exception.stacktrace == null &&
    typeof exception.value === "string" &&
    /^(?:Non-Error promise rejection captured with value: )?Object Not Found Matching Id:\d+, MethodName:update, ParamCount:4$/.test(
      exception.value,
    )
  );
}

const EXCEPTION_WINDOW_MS = 60_000;
const EXCEPTION_PAGE_CAP = 20;
const exceptionLastSentAt = new Map<string, number>();
let exceptionsSentThisPage = 0;

/** Decide whether an exception with this signature may be sent now.
 *
 * Takes the already-normalized signature STRING rather than the error object:
 * before_send sees a serialized PostHog event (`$exception_values`), not the
 * original `Error`, so a string keeps the one budget keyed consistently no
 * matter which path produced the event. Exported for tests -- a dropped event
 * is otherwise indistinguishable from an unconfigured no-op. */
export function admitClientException(signature: string, nowMs: number = Date.now()): boolean {
  if (exceptionsSentThisPage >= EXCEPTION_PAGE_CAP) return false;
  // Message text, not a stack hash: two occurrences of the same fault can
  // carry different chunk URLs in their stacks (lazy-loaded routes), and
  // PostHog's own issue grouping is message-led anyway (#9019 server-side).
  const lastSentAt = exceptionLastSentAt.get(signature);
  if (lastSentAt !== undefined && nowMs - lastSentAt < EXCEPTION_WINDOW_MS) return false;
  exceptionLastSentAt.set(signature, nowMs);
  exceptionsSentThisPage += 1;
  return true;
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
 * `before_send` hook (see admitClientException below for why one gate rather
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
