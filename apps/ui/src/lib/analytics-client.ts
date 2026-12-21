import posthog from "posthog-js";
import { analyticsUrl } from "./analytics-url";

// Persisted entry and referrer properties can predate the current SDK settings.
function cleanUrls(properties: unknown) {
  if (!properties || typeof properties !== "object") return;
  for (const [key, value] of Object.entries(properties)) {
    if (typeof value === "string" && /(?:^|[_$])(?:url|referrer|href)$/i.test(key)) {
      Reflect.set(properties, key, analyticsUrl(value));
    }
  }
}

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

export function initializeClient(token: string, blockReplay: boolean) {
  posthog.init(token, {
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
    disable_session_recording: blockReplay,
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
    // events; a drop before send costs nothing).
    mask_personal_data_properties: true,
    custom_personal_data_properties: [
      "q",
      "query",
      "question",
      "search",
      "prompt",
      "token",
      "key",
      "email",
      "code",
      "api_key",
    ],
    disable_capture_url_hashes: true,
    before_send: (event) => {
      cleanUrls(event?.properties);
      cleanUrls(event?.properties?.$set);
      cleanUrls(event?.properties?.$set_once);
      cleanUrls(event?.$set);
      cleanUrls(event?.$set_once);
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
// Enforced in exactly ONE place: the `before_send` hook in initializeClient above.
// That is deliberate. before_send is the only gate BOTH exception paths pass
// through -- the application’s captureException AND posthog-js's exception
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
