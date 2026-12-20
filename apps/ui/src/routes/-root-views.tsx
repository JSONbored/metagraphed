import {
  Outlet,
  Link,
  useRouter,
  useRouterState,
  useRouteContext,
  HeadContent,
  Scripts,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, type CSSProperties, type ReactNode } from "react";
import { EntityHero, Fact, FactSentence, Raw, Toaster } from "@jsonbored/ui-kit";
import { reportError } from "../lib/error-reporting";
import { boundedPathname } from "../lib/telemetry-metadata";
import {
  initAnalytics,
  capturePageview,
  hasAnalyticsToken,
  syncReplayPolicy,
} from "../lib/analytics";
import { THEME_BOOTSTRAP_SCRIPT } from "@/lib/theme";
import { HEALTH_PALETTE_BOOTSTRAP_SCRIPT } from "@/lib/health-palette";
import { GlobalErrorBoundary } from "@/components/metagraphed/global-error-boundary";
import { OfflineBanner } from "@/components/metagraphed/offline-banner";
import { useServiceWorker } from "@/hooks/use-service-worker";
import {
  mountBlankScreenWatchdog,
  PRE_HYDRATION_RECOVERY_SCRIPT,
} from "@/lib/blank-screen-watchdog";

/**
 * The route error boundary (#11627).
 *
 * Deliberately NOT inside `AppShell`: an error thrown by the shell itself
 * would make that a loop. It carries its own minimal frame, but the type,
 * the rule and the diagnostic all come from the same tokens and the same
 * `Raw` block every other page uses, so it reads as this site rather than as
 * a browser error page.
 */
export function ErrorComponent({ error, reset }: ErrorComponentProps) {
  console.error(error);
  const router = useRouter();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => {
    // Route root-level boundary failures through the shared reporting seam
    // (#14206) so they reach PostHog Error Tracking alongside the Global and
    // Query error boundaries, with bounded route metadata.
    const route = boundedPathname(pathname);
    reportError(error, {
      boundary: "tanstack_root_error_component",
      ...(route ? { pathname: route } : {}),
    });
  }, [error, pathname]);

  return (
    <div className="min-h-dvh bg-canvas px-4 py-10 text-ink">
      <main className="mx-auto flex max-w-5xl flex-col gap-4">
        <EntityHero
          name="This route hit an error"
          sentence={
            <FactSentence>
              Retry reloads only the current route&rsquo;s data; the report has already been
              captured. <Fact>{pathname}</Fact>
            </FactSentence>
          }
          action={
            <button
              type="button"
              onClick={() => {
                router.invalidate();
                reset();
              }}
              className="rounded border border-border bg-card px-3 py-1.5 text-13 text-ink-strong hover:border-ink/30"
            >
              Retry route
            </button>
          }
        />
        <Raw
          rows={[
            { label: "path", value: pathname },
            {
              label: "error",
              value:
                error instanceof Error
                  ? error.message
                  : typeof error === "string"
                    ? error
                    : "Unknown error",
            },
          ]}
        />
        <nav aria-label="Elsewhere" className="flex flex-wrap gap-3">
          <Link to="/" className="text-13 text-ink-muted hover:text-ink-strong">
            Overview
          </Link>
          <Link to="/subnets" className="text-13 text-ink-muted hover:text-ink-strong">
            Subnets
          </Link>
          <Link to="/health" className="text-13 text-ink-muted hover:text-ink-strong">
            Health
          </Link>
        </nav>
      </main>
    </div>
  );
}

export function RootShell({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Pre-hydration: theme, density, and health palette set before
            first paint to avoid flash / layout shift. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: HEALTH_PALETTE_BOOTSTRAP_SCRIPT }} />
        <script dangerouslySetInnerHTML={{ __html: PRE_HYDRATION_RECOVERY_SCRIPT }} />
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

export function RootComponent() {
  const { queryClient } = useRouteContext({ from: "__root__" });
  const router = useRouter();

  // #8384: registers public/sw.js and drives the consent-based update toast.
  // A no-op (and safe to call) in any environment without service-worker
  // support -- see the hook's own early return.
  useServiceWorker();

  // metagraphed#7760: PostHog web analytics. Separate effect from the
  // hydration-watchdog one below -- unrelated concerns, and this one only
  // needs `router` (stable for the app's lifetime), not `queryClient`.
  // capture_pageview is disabled in analytics.ts's own posthog.init() call
  // (an SPA's `defaults` auto-pageview only covers the very first load), so
  // every pageview -- including this initial one -- is captured explicitly
  // here: once on mount, then once per navigation whose URL actually changed
  // (onResolved also fires for e.g. a route re-resolving after
  // `router.invalidate()`, which isn't a real new pageview).
  useEffect(() => {
    initAnalytics();
    capturePageview(window.location.href);
    // Session replay must follow the route, not just the initial load
    // (#8270) -- a client-side navigation into /settings would otherwise keep
    // recording a page that renders API keys and signing secrets.
    syncReplayPolicy(window.location.pathname);
    return router.subscribe("onResolved", (event) => {
      if (!event.hrefChanged) return;
      capturePageview(window.location.href);
      syncReplayPolicy(window.location.pathname);
    });
  }, [router]);

  useEffect(() => {
    if (!hasAnalyticsToken()) return;
    // Keep click tracking off the initial load. A late chunk must not
    // install a listener after this root has unmounted.
    let active = true;
    let stop: (() => void) | undefined;
    void import("../lib/analytics-outbound")
      .then(({ watchOutboundLinks }) => {
        if (active) stop = watchOutboundLinks();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      stop?.();
    };
  }, []);

  useEffect(() => {
    // Handshake with the dependency-free <head> recovery script. This must be
    // the first effect work so a successful mount cancels its startup timeout.
    window.__MG_HYDRATED__ = true;
    const onError = (e: ErrorEvent) => {
      const err = e.error instanceof Error ? e.error : new Error(String(e.message ?? e));
      console.error("[hydration-capture] window error:", err, err.stack);
      reportError(err, { boundary: "hydration_window_error" });
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      const err = e.reason instanceof Error ? e.reason : new Error(String(e.reason));
      console.error("[hydration-capture] unhandled rejection:", err, err.stack);
      reportError(err, { boundary: "hydration_unhandled_rejection" });
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    const cleanupWatchdog = mountBlankScreenWatchdog({
      onReport: (m) =>
        reportError(new Error("blank_screen_detected"), {
          boundary: "blank_screen_watchdog",
          metrics: m,
        }),
    });
    return () => {
      window.__MG_HYDRATED__ = false;
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
      cleanupWatchdog();
    };
  }, [queryClient]);

  return (
    <QueryClientProvider client={queryClient}>
      <GlobalErrorBoundary>
        <OfflineBanner />
        <RouteTransitionBar />
        {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
        <Outlet />
        <Toaster />
      </GlobalErrorBoundary>
    </QueryClientProvider>
  );
}

/**
 * Thin top-edge progress strip that animates while the router is loading the
 * next route (data fetches, async components). Auto-hides between transitions.
 * Pure CSS animation — does not re-render the rest of the tree.
 */
function RouteTransitionBar() {
  // RouterState carried `isTransitioning` in router-core 1.171.15 and no longer
  // does in 1.171.21: the router-level transition store is gone (what survives
  // is Link's own local one), and `isLoading` is now derived as
  // `status === "pending"` -- the whole router-busy signal the two flags
  // together used to approximate.
  const isLoading = useRouterState({ select: (s) => s.isLoading });
  return (
    <div
      aria-hidden
      className="mg-progress-bar fixed inset-x-0 top-0 z-[var(--mg-z-progress)] h-0.5 pointer-events-none overflow-hidden"
      // A CSS custom property carrying data, not a style: the bar's opacity
      // is state, and `--mg-motion` owns the duration.
      style={{ "--mg-progress-opacity": isLoading ? 1 : 0 } as CSSProperties}
    >
      {isLoading ? <div className="mg-progress-track" /> : null}
    </div>
  );
}
