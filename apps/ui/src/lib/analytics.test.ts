import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Hoisted spies shared by the module mock below -- mirrors
// error-reporting.test.ts's exact pattern for a dynamically-imported vendor
// SDK (posthog-js's default export IS the `posthog` singleton, same as
// `import posthog from 'posthog-js'` in real code).
const init = vi.hoisted(() => vi.fn());
const capture = vi.hoisted(() => vi.fn());
const captureExceptionSpy = vi.hoisted(() => vi.fn());
const startSessionRecording = vi.hoisted(() => vi.fn());
const stopSessionRecording = vi.hoisted(() => vi.fn());
const onFeatureFlags = vi.hoisted(() => vi.fn());
const isFeatureEnabledSpy = vi.hoisted(() => vi.fn());
const register = vi.hoisted(() => vi.fn());
const identify = vi.hoisted(() => vi.fn());
const reset = vi.hoisted(() => vi.fn());
const optOutCapturing = vi.hoisted(() => vi.fn());
const optInCapturing = vi.hoisted(() => vi.fn());
const hasOptedOutCapturing = vi.hoisted(() => vi.fn(() => false));

vi.mock("posthog-js", () => ({
  default: {
    init,
    capture,
    captureException: captureExceptionSpy,
    startSessionRecording,
    stopSessionRecording,
    onFeatureFlags,
    isFeatureEnabled: isFeatureEnabledSpy,
    register,
    identify,
    reset,
    opt_out_capturing: optOutCapturing,
    opt_in_capturing: optInCapturing,
    has_opted_out_capturing: hasOptedOutCapturing,
  },
}));

describe("analytics (PostHog web analytics)", () => {
  beforeEach(() => {
    vi.resetModules();
    init.mockClear();
    capture.mockClear();
    captureExceptionSpy.mockClear();
    startSessionRecording.mockClear();
    stopSessionRecording.mockClear();
    onFeatureFlags.mockClear();
    isFeatureEnabledSpy.mockClear();
    register.mockClear();
    identify.mockClear();
    reset.mockClear();
    optOutCapturing.mockClear();
    optInCapturing.mockClear();
    hasOptedOutCapturing.mockReset();
    hasOptedOutCapturing.mockReturnValue(false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("unconfigured (no token)", () => {
    it("initAnalytics never loads posthog-js", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await Promise.resolve();
      expect(init).not.toHaveBeenCalled();
    });

    it("capturePageview never loads posthog-js or captures", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
      const { capturePageview } = await import("./analytics");
      capturePageview("https://metagraph.sh/subnets");
      await Promise.resolve();
      expect(init).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    });

    it("captureEvent never loads posthog-js or captures", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
      const { captureEvent } = await import("./analytics");
      captureEvent("web_vitals", { metric: "LCP", value: 1200 });
      await Promise.resolve();
      expect(init).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    });

    it("captureException never loads posthog-js, captures, or force-starts replay", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
      const { captureException } = await import("./analytics");
      captureException(new Error("boom"), { boundary: "panel_shell" });
      await Promise.resolve();
      expect(init).not.toHaveBeenCalled();
      expect(captureExceptionSpy).not.toHaveBeenCalled();
      expect(startSessionRecording).not.toHaveBeenCalled();
    });

    it("isFeatureEnabled resolves false without loading posthog-js", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
      const { isFeatureEnabled } = await import("./analytics");
      await expect(isFeatureEnabled("kill-switch")).resolves.toBe(false);
      expect(init).not.toHaveBeenCalled();
      expect(onFeatureFlags).not.toHaveBeenCalled();
    });
  });

  describe("configured", () => {
    it("initAnalytics loads and initializes posthog-js exactly once, even across repeated calls", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      initAnalytics();
      await vi.waitFor(() => expect(init).toHaveBeenCalled());
      expect(init).toHaveBeenCalledTimes(1);
      expect(init.mock.calls[0][0]).toBe("phc_test_token");
    });

    it("initializes with the proxy api_host, capture_pageview disabled, and the SDK defaults date", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      vi.stubEnv("VITE_POSTHOG_HOST", "");
      vi.stubEnv("VITE_POSTHOG_UI_HOST", "");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await vi.waitFor(() => expect(init).toHaveBeenCalled());
      const options = init.mock.calls[0][1];
      expect(options.api_host).toBe("/ingest");
      expect(options.ui_host).toBe("https://us.posthog.com");
      expect(options.capture_pageview).toBe(false);
      expect(options.defaults).toBe("2026-08-30");
      expect(options.autocapture).toBe(true);
      expect(options.capture_exceptions).toBe(true);
      expect(options.person_profiles).toBe("identified_only");
    });

    // The browser half was the only surface whose events carried no
    // `environment`, so a developer's `vite dev` exception was indistinguishable
    // from a production one in Error Tracking. Registered as a SUPER property
    // on purpose: exception autocapture bypasses this module's wrappers, so a
    // per-capture-site property would miss exactly the events that need it.
    it("registers an environment super property on every event", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      vi.stubEnv("VITE_POSTHOG_RELEASE", "");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await vi.waitFor(() => expect(register).toHaveBeenCalled());
      expect(register).toHaveBeenCalledWith({
        // Vitest runs with import.meta.env.PROD false, which is the branch a
        // developer's machine takes -- and the whole point of the dimension.
        environment: "development",
      });
    });

    // vite.config.ts injects this from WORKERS_CI_COMMIT_SHA on deploys only,
    // so both branches are real: a deploy names its release, a local build has
    // none to name.
    it("registers the release when the build injected one", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      vi.stubEnv("VITE_POSTHOG_RELEASE", "abc123def456");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await vi.waitFor(() => expect(register).toHaveBeenCalled());
      expect(register).toHaveBeenCalledWith({
        environment: "development",
        release: "abc123def456",
        // The field PostHog Error Tracking's own release filter reads, set
        // alongside the generic one exactly as the Worker's assignDeployment
        // does.
        $exception_releases: ["abc123def456"],
      });
    });

    it("omits release entirely when the build had none, rather than faking one", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      vi.stubEnv("VITE_POSTHOG_RELEASE", "");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await vi.waitFor(() => expect(register).toHaveBeenCalled());
      const registered = register.mock.calls[0][0] as Record<string, unknown>;
      expect("release" in registered).toBe(false);
      expect("$exception_releases" in registered).toBe(false);
    });

    it("respects DNT and uses localStorage (no-cookie) persistence for cross-visit continuity", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await vi.waitFor(() => expect(init).toHaveBeenCalled());
      const options = init.mock.calls[0][1];
      expect(options.respect_dnt).toBe(true);
      expect(options.persistence).toBe("localStorage");
      // Never cookieless_mode -- see analytics.ts's own header comment for
      // why (it strips GeoIP unconditionally and disables session replay).
      expect(options.cookieless_mode).toBeUndefined();
    });

    it("enables pageleave and native web vitals capture despite capture_pageview being disabled", async () => {
      // Regression coverage: posthog-js's own capture_pageleave defaults to
      // 'if_capture_pageview', which piggybacks on (and is silently disabled
      // by) capture_pageview: false unless overridden explicitly.
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await vi.waitFor(() => expect(init).toHaveBeenCalled());
      const options = init.mock.calls[0][1];
      expect(options.capture_pageleave).toBe(true);
      expect(options.capture_performance).toEqual({ web_vitals: true });
    });

    it("disables unused interactive extension runtimes", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await vi.waitFor(() => expect(init).toHaveBeenCalled());
      const options = init.mock.calls[0][1];
      expect(options.disable_surveys).toBe(true);
      expect(options.disable_product_tours).toBe(true);
      expect(options.disable_conversations).toBe(true);
    });

    it("configures session replay with input/text masking and a conservative sample rate", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await vi.waitFor(() => expect(init).toHaveBeenCalled());
      const sessionRecording = init.mock.calls[0][1].session_recording;
      expect(sessionRecording.maskAllInputs).toBe(true);
      expect(sessionRecording.maskTextClass).toBe("ph-mask");
      expect(sessionRecording.blockClass).toBe("ph-no-capture");
      expect(sessionRecording.sampleRate).toBeGreaterThan(0);
      expect(sessionRecording.sampleRate).toBeLessThanOrEqual(0.2);
      // Explicit off, never left to a dashboard/remote-config default.
      expect(init.mock.calls[0][1].enable_recording_console_log).toBe(false);
    });

    it("honors VITE_POSTHOG_HOST / VITE_POSTHOG_UI_HOST overrides", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      vi.stubEnv("VITE_POSTHOG_HOST", "https://e.example.com");
      vi.stubEnv("VITE_POSTHOG_UI_HOST", "https://eu.posthog.com");
      const { initAnalytics } = await import("./analytics");
      initAnalytics();
      await vi.waitFor(() => expect(init).toHaveBeenCalled());
      expect(init.mock.calls[0][1].api_host).toBe("https://e.example.com");
      expect(init.mock.calls[0][1].ui_host).toBe("https://eu.posthog.com");
    });

    // This suite runs in vitest's plain "node" environment (vitest.config.ts's
    // own comment: enough for lib/metagraphed's business logic), where
    // `document` is undefined -- so these two tests exercise capturePageview's
    // SSR/no-DOM fallback specifically. The dedicated "adds page_title from
    // document.title" test below stubs a `document` global to cover the real
    // browser path instead.
    it("capturePageview captures $pageview with $current_url when a URL is given (no document global)", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { capturePageview } = await import("./analytics");
      capturePageview("https://metagraph.sh/subnets/7");
      await vi.waitFor(() => expect(capture).toHaveBeenCalled());
      expect(capture).toHaveBeenCalledWith("$pageview", {
        $current_url: "https://metagraph.sh/subnets/7",
      });
    });

    it("capturePageview omits $current_url (posthog-js's own current-URL read) when no URL is given (no document global)", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { capturePageview } = await import("./analytics");
      capturePageview();
      await vi.waitFor(() => expect(capture).toHaveBeenCalled());
      expect(capture).toHaveBeenCalledWith("$pageview", {});
    });

    it("capturePageview adds page_title from document.title when a document global exists (Umami parity, #7767)", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      vi.stubGlobal("document", { title: "Subnet 7 — Metagraphed" });
      const { capturePageview } = await import("./analytics");
      capturePageview("https://metagraph.sh/subnets/7");
      await vi.waitFor(() => expect(capture).toHaveBeenCalled());
      expect(capture).toHaveBeenCalledWith("$pageview", {
        $current_url: "https://metagraph.sh/subnets/7",
        page_title: "Subnet 7 — Metagraphed",
      });
    });

    it("captureEvent forwards the name and properties verbatim", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { captureEvent } = await import("./analytics");
      captureEvent("web_vitals", { metric: "CLS", value: 12 });
      await vi.waitFor(() => expect(capture).toHaveBeenCalled());
      expect(capture).toHaveBeenCalledWith("web_vitals", { metric: "CLS", value: 12 });
    });

    it("captureException calls posthog-js's dedicated captureException (never the generic .capture)", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { captureException } = await import("./analytics");
      const err = new Error("boom");
      captureException(err, { boundary: "panel_shell", componentStack: "<stack>" });
      await vi.waitFor(() => expect(captureExceptionSpy).toHaveBeenCalled());
      expect(captureExceptionSpy).toHaveBeenCalledWith(err, {
        boundary: "panel_shell",
        componentStack: "<stack>",
      });
      // Properties are merged FLAT (posthog-js's own signature), never
      // nested under an `extra` key the way the Sentry sink does it.
      expect(capture).not.toHaveBeenCalled();
    });

    it("captureException never force-starts session replay (#9451 reversed issue 7761's coupling)", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { captureException } = await import("./analytics");
      captureException(new Error("boom"));
      await vi.waitFor(() => expect(captureExceptionSpy).toHaveBeenCalled());
      // #7761 forced a recording per exception, which converted every
      // exception storm into billable replay quota. Replay stays on its
      // configured sample rate now; an exception must not override it.
      expect(startSessionRecording).not.toHaveBeenCalled();
    });

    it("before_send throttles a repeated $exception, including autocaptured ones (#9451)", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { capturePageview } = await import("./analytics");
      capturePageview("https://metagraph.sh/");
      await vi.waitFor(() => expect(init).toHaveBeenCalled());
      const beforeSend = init.mock.calls[0][1].before_send as (e: unknown) => unknown;

      // An autocaptured exception never passes through captureException, so
      // before_send is the only thing standing between it and ingestion.
      const autocaptured = {
        event: "$exception",
        properties: { $exception_values: ["Invalid regular expression"] },
      };
      expect(beforeSend(autocaptured)).toBe(autocaptured);
      expect(beforeSend({ ...autocaptured })).toBeNull();

      // A different fault is never delayed by an unrelated storm.
      const other = { event: "$exception", properties: { $exception_values: ["other"] } };
      expect(beforeSend(other)).toBe(other);

      // Non-exception events pass through untouched and spend no budget.
      const pageview = { event: "$pageview", properties: {} };
      expect(beforeSend(pageview)).toBe(pageview);
    });

    it("filters only the proven stackless synthetic native bridge rejection", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { capturePageview } = await import("./analytics");
      capturePageview("https://metagraph.sh/");
      await vi.waitFor(() => expect(init).toHaveBeenCalled());
      const beforeSend = init.mock.calls[0][1].before_send as (e: unknown) => unknown;
      const value =
        "Non-Error promise rejection captured with value: Object Not Found Matching Id:2, MethodName:update, ParamCount:4";
      const bridge = {
        type: "UnhandledRejection",
        value,
        mechanism: { synthetic: true, handled: false },
      };
      const event = (exceptions: unknown[], signature: string) => ({
        event: "$exception",
        properties: { $exception_list: exceptions, $exception_values: [signature] },
      });
      expect(beforeSend(event([bridge], "bridge"))).toBeNull();
      expect(
        beforeSend(
          event(
            [
              {
                ...bridge,
                value: "Object Not Found Matching Id:7, MethodName:update, ParamCount:4",
              },
            ],
            "raw-bridge",
          ),
        ),
      ).toBeNull();
      for (const [index, exception] of [
        { ...bridge, stacktrace: { frames: [{ filename: "https://metagraph.sh/assets/app.js" }] } },
        { ...bridge, stacktrace: {} },
        { ...bridge, type: "Error" },
        { ...bridge, mechanism: { synthetic: false, handled: false } },
        { ...bridge, mechanism: { synthetic: true, handled: true } },
        { ...bridge, value: value + " application detail" },
        { ...bridge, value: value.replace("update", "render") },
        null,
      ].entries()) {
        const candidate = event([exception], `preserve-${index}`);
        expect(beforeSend(candidate)).toBe(candidate);
      }
      const chain = event([bridge, { type: "Error", value: "real failure" }], "chain");
      expect(beforeSend(chain)).toBe(chain);
    });

    it("admitClientException re-admits a signature once its window elapses, and enforces the page cap (#9451)", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { admitClientException } = await import("./analytics");
      expect(admitClientException("Error:boom", 0)).toBe(true);
      expect(admitClientException("Error:boom", 59_999)).toBe(false);
      expect(admitClientException("Error:boom", 60_000)).toBe(true);
      // Hard per-pageload cap: a cascade minting distinct signatures cannot
      // spend unbounded quota. 2 admissions consumed above; the cap is 20.
      for (let i = 0; i < 18; i += 1) {
        expect(admitClientException(`cascade ${i}`, 0)).toBe(true);
      }
      expect(admitClientException("over the cap", 0)).toBe(false);
    });

    it("captureException shares the same lazily-loaded instance as capturePageview/captureEvent (no second init)", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const { capturePageview, captureException } = await import("./analytics");
      capturePageview("https://metagraph.sh/");
      captureException(new Error("boom"));
      await vi.waitFor(() => expect(captureExceptionSpy).toHaveBeenCalled());
      expect(init).toHaveBeenCalledTimes(1);
    });

    it("isFeatureEnabled waits for onFeatureFlags before resolving (no flash of the wrong state)", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      let fireFlagsReady: (() => void) | undefined;
      onFeatureFlags.mockImplementation((cb: () => void) => {
        fireFlagsReady = cb;
        return vi.fn(); // the unsubscribe function
      });
      isFeatureEnabledSpy.mockReturnValue(true);

      const { isFeatureEnabled } = await import("./analytics");
      const resultPromise = isFeatureEnabled("kill-switch");

      // Not yet resolved -- onFeatureFlags hasn't fired.
      await vi.waitFor(() => expect(onFeatureFlags).toHaveBeenCalled());
      expect(isFeatureEnabledSpy).not.toHaveBeenCalled();

      fireFlagsReady?.();
      await expect(resultPromise).resolves.toBe(true);
      expect(isFeatureEnabledSpy).toHaveBeenCalledWith("kill-switch");
    });

    it("isFeatureEnabled unsubscribes from onFeatureFlags after the first resolution", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      const unsubscribe = vi.fn();
      onFeatureFlags.mockImplementation((cb: () => void) => {
        cb();
        return unsubscribe;
      });
      isFeatureEnabledSpy.mockReturnValue(false);

      const { isFeatureEnabled } = await import("./analytics");
      await expect(isFeatureEnabled("kill-switch")).resolves.toBe(false);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it("a posthog-js init failure never throws, and later captures are silently dropped", async () => {
      vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
      init.mockImplementation(() => {
        throw new Error("posthog init exploded");
      });
      const { initAnalytics, captureEvent } = await import("./analytics");
      expect(() => initAnalytics()).not.toThrow();
      expect(() => captureEvent("web_vitals", {})).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(capture).not.toHaveBeenCalled();
    });
  });
});

describe("session-replay route policy (#8270)", () => {
  // The dashboard-side URL blocklist shipped four rules that were all inert
  // (invalid regex / glob-as-regex), so /settings -- which renders minted API
  // keys and webhook signing secrets -- was being recorded. This policy owns
  // the list in code so it can't depend on dashboard state again.
  beforeEach(() => {
    // Earlier suites in this file stub `window`/`document` away to exercise
    // the SSR paths; clear that first or this block's own stubs stack on top
    // of a half-removed global and posthog.init throws into loadPostHog's
    // catch, leaving the policy with a null client and no spy calls.
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
    // mockReset, not mockClear: the "init failure never throws" case above
    // installs a throwing implementation, and mockClear only wipes the call
    // log -- the implementation survives into this block and sends every
    // loadPostHog() straight to its catch, yielding a null client.
    init.mockReset();
    startSessionRecording.mockReset();
    stopSessionRecording.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("blocks the routes that render secrets, and their subpaths", async () => {
    const { isReplayBlockedRoute } = await import("./analytics");
    expect(isReplayBlockedRoute("/settings")).toBe(true);
    expect(isReplayBlockedRoute("/settings/")).toBe(true);
    expect(isReplayBlockedRoute("/settings/api-keys")).toBe(true);
    expect(isReplayBlockedRoute("/portfolio")).toBe(true);
  });

  it("does not block public routes, including the /admin-changes near-miss", async () => {
    const { isReplayBlockedRoute } = await import("./analytics");
    // A loose substring rule would wrongly suppress this PUBLIC route.
    expect(isReplayBlockedRoute("/admin-changes")).toBe(false);
    expect(isReplayBlockedRoute("/settings-guide")).toBe(false);
    expect(isReplayBlockedRoute("/subnets/74")).toBe(false);
    expect(isReplayBlockedRoute("/")).toBe(false);
    expect(isReplayBlockedRoute(null)).toBe(false);
    expect(isReplayBlockedRoute(undefined)).toBe(false);
  });

  it("never starts a recording when the first load is a blocked route", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    vi.stubGlobal("window", { location: { pathname: "/settings" } });
    const { initAnalytics } = await import("./analytics");
    initAnalytics();
    await vi.waitFor(() => expect(init).toHaveBeenCalled());
    expect(init.mock.calls[0][1].disable_session_recording).toBe(true);
  });

  it("leaves recording enabled at init on a public route", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    vi.stubGlobal("window", { location: { pathname: "/subnets" } });
    const { initAnalytics } = await import("./analytics");
    initAnalytics();
    await vi.waitFor(() => expect(init).toHaveBeenCalled());
    expect(init.mock.calls[0][1].disable_session_recording).toBe(false);
  });

  it("stops recording when navigating into a blocked route, and resumes on the way out", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    vi.stubGlobal("window", { location: { pathname: "/subnets" } });
    const { syncReplayPolicy } = await import("./analytics");

    syncReplayPolicy("/settings");
    await vi.waitFor(() => expect(stopSessionRecording).toHaveBeenCalledTimes(1));
    expect(startSessionRecording).not.toHaveBeenCalled();

    syncReplayPolicy("/subnets");
    await vi.waitFor(() => expect(startSessionRecording).toHaveBeenCalledTimes(1));
    // Never the force-override form: a visitor excluded by sampleRate must
    // stay excluded (captureException is the only caller allowed to force).
    expect(startSessionRecording).toHaveBeenCalledWith();
  });

  it("does not resume a recording it never stopped", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    vi.stubGlobal("window", { location: { pathname: "/subnets" } });
    const { syncReplayPolicy } = await import("./analytics");
    syncReplayPolicy("/subnets");
    syncReplayPolicy("/blocks");
    await vi.waitFor(() => expect(init).toHaveBeenCalled());
    expect(startSessionRecording).not.toHaveBeenCalled();
    expect(stopSessionRecording).not.toHaveBeenCalled();
  });

  it("is a no-op when unconfigured", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
    const { syncReplayPolicy } = await import("./analytics");
    syncReplayPolicy("/settings");
    await new Promise((r) => setTimeout(r, 10));
    expect(init).not.toHaveBeenCalled();
    expect(stopSessionRecording).not.toHaveBeenCalled();
  });
});

describe("account identity join (#14206)", () => {
  const ACCOUNT_ID = "42";

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    identify.mockReset();
    reset.mockReset();
    optOutCapturing.mockReset();
    optInCapturing.mockReset();
    hasOptedOutCapturing.mockReset();
    hasOptedOutCapturing.mockReturnValue(false);
    stopSessionRecording.mockReset();
    startSessionRecording.mockReset();
    init.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("identifies as the API's account: namespace with the account id and validated tier", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { identifyAccount } = await import("./analytics");
    identifyAccount(ACCOUNT_ID, { tier: "pro" });
    await vi.waitFor(() =>
      expect(identify).toHaveBeenCalledWith(`account:${ACCOUNT_ID}`, { tier: "pro" }),
    );
  });

  it("accepts a numeric account id and stringifies it", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { identifyAccount } = await import("./analytics");
    identifyAccount(42, { tier: "free" });
    await vi.waitFor(() => expect(identify).toHaveBeenCalledWith("account:42", { tier: "free" }));
  });

  it("drops invalid account ids and invalid tiers", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { identifyAccount } = await import("./analytics");
    for (const bad of [
      "",
      "0",
      "-1",
      "1.5",
      "42;drop",
      "account:evil",
      `${ACCOUNT_ID} `.trim() + "x",
      "1".repeat(21),
    ]) {
      identifyAccount(bad, { tier: "pro" });
    }
    identifyAccount(0);
    identifyAccount(-7);
    identifyAccount(Number.NaN);
    await Promise.resolve();
    expect(identify).not.toHaveBeenCalled();

    identifyAccount(ACCOUNT_ID, { tier: "pro; drop table" });
    await vi.waitFor(() =>
      expect(identify).toHaveBeenCalledWith(`account:${ACCOUNT_ID}`, undefined),
    );
  });

  it("never forwards extra fields such as a session token or signature", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { identifyAccount } = await import("./analytics");
    identifyAccount(ACCOUNT_ID, {
      tier: "free",
      token: "session-secret",
      signature: "0xdeadbeef",
    } as never);
    await vi.waitFor(() =>
      expect(identify).toHaveBeenCalledWith(`account:${ACCOUNT_ID}`, { tier: "free" }),
    );
    const sent = JSON.stringify(identify.mock.calls[0]);
    expect(sent).not.toContain("session-secret");
    expect(sent).not.toContain("0xdeadbeef");
  });

  it("identifies on session gain and resets only when a session is lost", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { syncAccountAnalytics } = await import("./analytics");
    // Anonymous visit: no prior identity, syncing null must not rotate ids.
    syncAccountAnalytics(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(init).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();

    syncAccountAnalytics(ACCOUNT_ID, "free");
    await vi.waitFor(() =>
      expect(identify).toHaveBeenCalledWith(`account:${ACCOUNT_ID}`, { tier: "free" }),
    );

    syncAccountAnalytics(null);
    await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(1));

    // A second null sync stays quiet.
    syncAccountAnalytics(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("does not reset an existing identity when handed a malformed account id", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { syncAccountAnalytics } = await import("./analytics");
    syncAccountAnalytics(ACCOUNT_ID, "free");
    await vi.waitFor(() => expect(identify).toHaveBeenCalledTimes(1));
    syncAccountAnalytics("not-an-account-id", "free");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(identify).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });

  it("resetAnalyticsIdentity always resets the stored identity", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { resetAnalyticsIdentity } = await import("./analytics");
    resetAnalyticsIdentity();
    await vi.waitFor(() => expect(reset).toHaveBeenCalledTimes(1));
  });

  it("is a no-op for any identity/opt-out call when unconfigured", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
    const analytics = await import("./analytics");
    analytics.identifyAccount(ACCOUNT_ID, { tier: "pro" });
    analytics.syncAccountAnalytics(ACCOUNT_ID, "pro");
    analytics.syncAccountAnalytics(null);
    analytics.resetAnalyticsIdentity();
    analytics.optOutAnalytics();
    analytics.optInAnalytics();
    expect(analytics.isAnalyticsConfigured()).toBe(false);
    expect(await analytics.isAnalyticsOptedOut()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(init).not.toHaveBeenCalled();
    expect(identify).not.toHaveBeenCalled();
    expect(reset).not.toHaveBeenCalled();
    expect(optOutCapturing).not.toHaveBeenCalled();
    expect(optInCapturing).not.toHaveBeenCalled();
  });

  it("reports configuration state", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { isAnalyticsConfigured } = await import("./analytics");
    expect(isAnalyticsConfigured()).toBe(true);
  });
});

describe("analytics opt-out / opt-in (#14206)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    init.mockReset();
    identify.mockReset();
    reset.mockReset();
    optOutCapturing.mockReset();
    optInCapturing.mockReset();
    hasOptedOutCapturing.mockReset();
    hasOptedOutCapturing.mockReturnValue(false);
    stopSessionRecording.mockReset();
    startSessionRecording.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("opting out clears identity first, then persists opt-out and stops replay", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { optOutAnalytics } = await import("./analytics");
    optOutAnalytics();
    await vi.waitFor(() => expect(optOutCapturing).toHaveBeenCalledTimes(1));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(stopSessionRecording).toHaveBeenCalledTimes(1);
    // posthog-js's reset() clears stored consent, so opt_out must come after.
    expect(reset.mock.invocationCallOrder[0]).toBeLessThan(
      optOutCapturing.mock.invocationCallOrder[0],
    );
  });

  it("opting in re-enables capture without touching DNT config", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { optInAnalytics } = await import("./analytics");
    optInAnalytics();
    await vi.waitFor(() => expect(optInCapturing).toHaveBeenCalledTimes(1));
    expect(init.mock.calls[0][1].respect_dnt).toBe(true);
  });

  it("reads the persisted opt-out state, including a DNT-forced opt-out", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
    const { isAnalyticsOptedOut } = await import("./analytics");
    expect(await isAnalyticsOptedOut()).toBe(false);
    hasOptedOutCapturing.mockReturnValue(true);
    expect(await isAnalyticsOptedOut()).toBe(true);
  });
});
