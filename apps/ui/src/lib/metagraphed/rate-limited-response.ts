import { ApiError } from "./client";

/**
 * `Retry-After` for a throttled document (#11000).
 *
 * The public API meters anonymous callers with a fixed 60-request / 60-second
 * window (`DATA_TIERED_RATE_LIMIT.anonymous` in workers/api.ts), so the caller's
 * budget always clears inside a minute. Stated as a concrete number rather than
 * an HTTP-date because the window is a duration, not an instant, and a duration
 * cannot skew against a client's clock.
 */
export const RATE_LIMITED_RETRY_AFTER_SECONDS = 60;

const RATE_LIMITED_ROUTE_DATA = { rateLimited: true } as const;

/** Route data crosses the hydration boundary as plain data. */
export function rateLimitedRouteData(error: unknown): typeof RATE_LIMITED_ROUTE_DATA | null {
  if (!(error instanceof ApiError) || error.status !== 429) return null;
  return RATE_LIMITED_ROUTE_DATA;
}

export function isRateLimitedRouteData(value: unknown): value is typeof RATE_LIMITED_ROUTE_DATA {
  return (
    typeof value === "object" &&
    value !== null &&
    "rateLimited" in value &&
    value.rateLimited === true
  );
}

/** Render the HTTP response at the server boundary, after the route has loaded. */
export function rateLimitedPageResponse(responseHeaders?: HeadersInit): Response {
  const headers = new Headers(responseHeaders);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("retry-after", String(RATE_LIMITED_RETRY_AFTER_SECONDS));
  headers.set("cache-control", "no-store");
  return new Response(renderRateLimitedPage(), {
    status: 429,
    headers,
  });
}

/** Standalone HTML for a direct, rate-limited document request. */
function renderRateLimitedPage(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Rate-limited — Metagraphed</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      body { font: 15px/1.5 system-ui, -apple-system, sans-serif; background: #fafafa; color: #111; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1.5rem; }
      .card { max-width: 28rem; width: 100%; text-align: center; padding: 2rem; }
      h1 { font-size: 1.25rem; margin: 0 0 0.5rem; }
      p { color: #4b5563; margin: 0 0 1.5rem; }
      .actions { display: flex; gap: 0.5rem; justify-content: center; flex-wrap: wrap; }
      a { padding: 0.5rem 1rem; border-radius: 0.375rem; font: inherit; cursor: pointer; text-decoration: none; border: 1px solid transparent; }
      .primary { background: #111; color: #fff; }
      .secondary { background: #fff; color: #111; border-color: #d1d5db; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>Rate-limited</h1>
      <p>You've hit the public API's per-minute limit. Wait up to a minute and try again.</p>
      <div class="actions">
        <a class="primary" href="">Try again</a>
        <a class="secondary" href="/">Go home</a>
      </div>
    </div>
  </body>
</html>`;
}
