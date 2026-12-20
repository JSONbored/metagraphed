import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ssr = vi.hoisted(() => ({
  respond: (): Response => new Response("", { status: 200 }),
}));

vi.mock("@tanstack/react-start/server", () => ({
  createStartHandler: () => () => ssr.respond(),
  defaultStreamHandler: vi.fn(),
}));

import server from "./server";

interface CaptureCall {
  url: string;
  init: RequestInit;
}

function parseCaptures(fetchMock: ReturnType<typeof vi.fn>): CaptureCall[] {
  return (fetchMock.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
    url,
    init,
  }));
}

function captureBodies(fetchMock: ReturnType<typeof vi.fn>) {
  return parseCaptures(fetchMock)
    .filter((call) => call.url === "https://us.i.posthog.com/i/v0/e/")
    .map((call) => JSON.parse(String(call.init.body)) as Record<string, unknown>);
}

beforeEach(() => {
  vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "phc_test_token");
  vi.stubEnv("VITE_POSTHOG_RELEASE", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  ssr.respond = () => new Response("", { status: 200 });
});

describe("SSR and proxy failures reach the PostHog exception seam (#14206)", () => {
  it("reports an h3-swallowed catastrophic SSR 500 with bounded metadata", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ssr.respond = () =>
      new Response(JSON.stringify({ unhandled: true, message: "HTTPError" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);
    const waiting: Promise<unknown>[] = [];
    const response = await server.fetch(
      new Request("https://metagraph.sh/subnets/64?q=abc"),
      {},
      { waitUntil: (promise: Promise<unknown>) => waiting.push(promise) },
    );
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("This page didn't load");
    const bodies = captureBodies(fetchMock);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      api_key: "phc_test_token",
      event: "$exception",
      distinct_id: "metagraph.sh-ssr",
    });
    expect(bodies[0]?.properties).toMatchObject({
      failure_kind: "ssr_swallowed",
      http_method: "GET",
      route_path: "/subnets/64",
      $process_person_profile: false,
    });
    expect(waiting).toHaveLength(1);
    await waiting[0];
  });

  it("does not report a generic h3 response when the client aborted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ssr.respond = () =>
      new Response(JSON.stringify({ unhandled: true, message: "HTTPError" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);
    const response = await server.fetch(
      new Request("https://metagraph.sh/subnets/64", { signal: AbortSignal.abort() }),
      {},
      {},
    );
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('"unhandled":true');
    expect(captureBodies(fetchMock)).toHaveLength(0);
  });

  it("reports a thrown SSR handler failure as an ssr $exception", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ssr.respond = () => {
      throw new Error("ssr exploded");
    };
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);
    const response = await server.fetch(
      new Request("https://metagraph.sh/subnets/64?q=abc", { method: "POST" }),
      {},
      {},
    );
    expect(response.status).toBe(500);
    const bodies = captureBodies(fetchMock);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.properties).toMatchObject({
      failure_kind: "ssr",
      http_method: "POST",
      route_path: "/subnets/64",
    });
    const properties = bodies[0]?.properties as Record<string, unknown> | undefined;
    const list = properties?.$exception_list as Array<{ value: string }>;
    expect(list[0]?.value).toBe("ssr exploded");
  });

  it("reports an analytics-proxy failure without breaking the SSR fallthrough", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    ssr.respond = () =>
      new Response("<html><head></head><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://us.i.posthog.com/i/v0/e/") {
        return Promise.resolve(new Response(null, { status: 200 }));
      }
      return Promise.reject(new Error(`upstream down: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    const response = await server.fetch(
      new Request("https://metagraph.sh/ingest/decide?x=1"),
      {},
      {},
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("ok");
    const bodies = captureBodies(fetchMock);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.properties).toMatchObject({
      failure_kind: "proxy",
      route_path: "/ingest/decide",
    });
  });

  it("sends nothing when no PostHog token is configured", async () => {
    vi.stubEnv("VITE_POSTHOG_PROJECT_TOKEN", "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    ssr.respond = () => {
      throw new Error("ssr exploded");
    };
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);
    const response = await server.fetch(new Request("https://metagraph.sh/"), {}, {});
    expect(response.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends no exception capture on a healthy SSR response", async () => {
    ssr.respond = () =>
      new Response("<html><head></head><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    const fetchMock = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);
    const response = await server.fetch(new Request("https://metagraph.sh/"), {}, {});
    expect(response.status).toBe(200);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
