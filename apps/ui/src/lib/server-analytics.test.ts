import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TELEMETRY_MESSAGE_LENGTH, MAX_TELEMETRY_PATH_LENGTH } from "./telemetry-metadata";

async function loadServerAnalytics() {
  vi.resetModules();
  return import("./server-analytics");
}

function stubFetch() {
  const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function sentPayload(fetchMock: ReturnType<typeof stubFetch>) {
  const call = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  return {
    url: call[0],
    init: call[1],
    body: JSON.parse(String(call[1].body)) as {
      api_key: string;
      event: string;
      distinct_id: string;
      properties: Record<string, unknown>;
      timestamp: string;
    },
  };
}

beforeEach(() => {
  vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
  vi.stubEnv("VITE_POSTHOG_RELEASE", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("server PostHog exception seam (#14206)", () => {
  it("reports a bounded $exception to PostHog's capture endpoint", async () => {
    const { reportServerFailure } = await loadServerAnalytics();
    const fetchMock = stubFetch();
    const waiting: Promise<unknown>[] = [];
    reportServerFailure(
      new Error("boom\nwith\twhitespace"),
      {
        kind: "ssr_swallowed",
        method: "post",
        pathname: `/subnets/64?token=secret#frag`,
      },
      { waitUntil: (promise: Promise<unknown>) => waiting.push(promise) },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, init, body } = sentPayload(fetchMock);
    expect(url).toBe("https://us.i.posthog.com/capture/");
    expect(init.method).toBe("POST");
    expect(body.api_key).toBe("phc_test_token");
    expect(body.event).toBe("$exception");
    expect(body.distinct_id).toBe("metagraph.sh-ssr");
    expect(body.properties).toMatchObject({
      $process_person_profile: false,
      $exception_level: "error",
      $exception_list: [
        {
          type: "Error",
          value: "boom with whitespace",
          mechanism: { type: "generic", handled: false, synthetic: true, exception_id: 0 },
        },
      ],
      $exception_fingerprint: "ssr_swallowed:Error",
      failure_kind: "ssr_swallowed",
      http_method: "POST",
      route_path: "/subnets/64",
      environment: "development",
    });
    expect(body.properties).not.toHaveProperty("release");
    expect(waiting).toHaveLength(1);
    await waiting[0];
  });

  it("caps message and path, strips query strings, and drops extra context fields", async () => {
    const { buildServerExceptionPayload } = await loadServerAnalytics();
    const payload = buildServerExceptionPayload(
      new Error(`m${"x".repeat(MAX_TELEMETRY_MESSAGE_LENGTH + 50)}`),
      {
        kind: "ssr",
        method: "GET",
        pathname: `/${"p".repeat(MAX_TELEMETRY_PATH_LENGTH + 50)}?secret=1`,
        headers: { cookie: "session=secret" },
        cookie: "session=secret",
      } as never,
      { token: "phc_test_token", production: true, release: "sha-123", now: new Date(0) },
    );
    const entry = (payload.properties.$exception_list as Array<{ value: string; type: string }>)[0];
    expect(entry.value).toHaveLength(MAX_TELEMETRY_MESSAGE_LENGTH);
    expect(String(payload.properties.route_path)).toHaveLength(MAX_TELEMETRY_PATH_LENGTH);
    expect(payload.properties).not.toHaveProperty("headers");
    expect(payload.properties).not.toHaveProperty("cookie");
    expect(payload.properties).not.toHaveProperty("stack");
    expect(payload.properties).toMatchObject({
      environment: "production",
      release: "sha-123",
      $exception_releases: ["sha-123"],
      failure_kind: "ssr",
    });
    expect(payload.timestamp).toBe("1970-01-01T00:00:00.000Z");
  });

  it("is a no-op when no project token is configured", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
    const { reportServerFailure } = await loadServerAnalytics();
    const fetchMock = stubFetch();
    reportServerFailure(new Error("boom"), { kind: "ssr", pathname: "/" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throttles repeated signatures and caps total captures per isolate", async () => {
    const { admitServerException, SERVER_EXCEPTION_ISOLATE_CAP } = await loadServerAnalytics();
    expect(admitServerException("ssr:Error:x", 1_000)).toBe(true);
    expect(admitServerException("ssr:Error:x", 1_000 + 59_999)).toBe(false);
    expect(admitServerException("ssr:Error:x", 1_000 + 60_000)).toBe(true);
    expect(admitServerException("ssr:Error:y", 1_000)).toBe(true);
    // Fill the isolate cap with distinct signatures.
    for (let i = 0; i < SERVER_EXCEPTION_ISOLATE_CAP; i += 1) {
      admitServerException(`ssr:Error:other-${i}`, 120_000);
    }
    expect(admitServerException("ssr:Error:late", 200_000)).toBe(false);
  });

  it("does not send a second capture for the same failure within the window", async () => {
    const { reportServerFailure } = await loadServerAnalytics();
    const fetchMock = stubFetch();
    reportServerFailure(new Error("same"), { kind: "proxy", pathname: "/ingest/e" });
    reportServerFailure(new Error("same"), { kind: "proxy", pathname: "/ingest/e" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("swallows a failing or synchronously throwing capture request", async () => {
    const { reportServerFailure } = await loadServerAnalytics();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("posthog down"))),
    );
    expect(() =>
      reportServerFailure(new Error("first"), { kind: "ssr", pathname: "/" }),
    ).not.toThrow();
    await Promise.resolve();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error("sync fetch throw");
      }),
    );
    expect(() =>
      reportServerFailure(new Error("second"), { kind: "ssr", pathname: "/x" }),
    ).not.toThrow();
  });

  it("still reports when waitUntil is missing, invalid, or throws", async () => {
    const { reportServerFailure } = await loadServerAnalytics();
    const fetchMock = stubFetch();
    reportServerFailure(new Error("no ctx"), { kind: "ssr", pathname: "/a" }, undefined);
    reportServerFailure(new Error("bad ctx"), { kind: "ssr", pathname: "/b" }, {});
    reportServerFailure(
      new Error("throwing ctx"),
      { kind: "ssr", pathname: "/c" },
      {
        waitUntil: () => {
          throw new Error("ctx broken");
        },
      },
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
