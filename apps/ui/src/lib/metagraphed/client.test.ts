import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setApiBase, setNetwork } from "./config";
import { ApiError, apiFetch, applyNetworkPrefix, buildUrl } from "./client";
import { apiLatencySnapshot, recordApiLatency, resetApiLatency } from "./api-latency";

describe("applyNetworkPrefix", () => {
  beforeEach(() => {
    setNetwork("mainnet");
  });

  it("leaves mainnet paths unchanged when the prefix is empty", () => {
    expect(applyNetworkPrefix("/api/v1/subnets")).toBe("/api/v1/subnets");
    expect(applyNetworkPrefix("/metagraph/subnets.json")).toBe("/metagraph/subnets.json");
  });

  it("inserts the testnet prefix after /api/v1 and /metagraph roots", () => {
    setNetwork("testnet");
    expect(applyNetworkPrefix("/api/v1")).toBe("/api/v1/testnet");
    expect(applyNetworkPrefix("/api/v1/subnets")).toBe("/api/v1/testnet/subnets");
    expect(applyNetworkPrefix("/metagraph/validators.json")).toBe(
      "/metagraph/testnet/validators.json",
    );
  });

  it("does not rewrite paths outside the API roots", () => {
    setNetwork("testnet");
    expect(applyNetworkPrefix("/health")).toBe("/health");
  });
});

describe("buildUrl", () => {
  beforeEach(() => {
    setApiBase("https://api.metagraph.sh");
    setNetwork("mainnet");
  });

  it("joins the API base with a normalized path", () => {
    expect(buildUrl("api/v1/subnets")).toBe("https://api.metagraph.sh/api/v1/subnets");
    expect(buildUrl("/api/v1/subnets")).toBe("https://api.metagraph.sh/api/v1/subnets");
  });

  it("applies the selected network prefix before serializing query params", () => {
    setNetwork("testnet");
    expect(buildUrl("/api/v1/validators", { sort: "uid_count", limit: 5 })).toBe(
      "https://api.metagraph.sh/api/v1/testnet/validators?sort=uid_count&limit=5",
    );
  });

  it("skips nullish and empty query values and appends array params", () => {
    const url = buildUrl("/api/v1/subnets", {
      q: "",
      limit: 20,
      netuid: null,
      sort: undefined,
      board: ["healthiest", "", "fastest-rpc"],
    });
    expect(url).toBe(
      "https://api.metagraph.sh/api/v1/subnets?limit=20&board=healthiest&board=fastest-rpc",
    );
  });
});

describe("apiFetch", () => {
  beforeEach(() => {
    resetApiLatency();
    setApiBase("https://api.metagraph.sh");
    setNetwork("mainnet");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetApiLatency();
  });

  it("unwraps a successful JSON envelope", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          ok: true,
          data: { subnets: [] },
          meta: { captured_at: "2026-01-01T00:00:00Z" },
        }),
      ),
    );

    const result = await apiFetch<{ subnets: unknown[] }>("/api/v1/subnets");
    expect(result.data).toEqual({ subnets: [] });
    expect(result.meta).toEqual({ captured_at: "2026-01-01T00:00:00Z" });
    expect(result.url).toBe("https://api.metagraph.sh/api/v1/subnets");
  });

  it("treats plain JSON bodies as data when no envelope is present", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ subnets: [{ netuid: 1 }] })),
    );

    const result = await apiFetch<{ subnets: Array<{ netuid: number }> }>("/api/v1/subnets");
    expect(result.data).toEqual({ subnets: [{ netuid: 1 }] });
    expect(result.meta).toEqual({});
  });

  it("throws ApiError for HTTP failures with envelope messages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { ok: false, error: { message: "sort not supported", code: "bad_sort" } },
          { status: 400 },
        ),
      ),
    );

    await expect(apiFetch("/api/v1/validators")).rejects.toMatchObject({
      name: "ApiError",
      message: "sort not supported",
      status: 400,
      code: "bad_sort",
      url: "https://api.metagraph.sh/api/v1/validators",
    } satisfies Partial<ApiError>);
  });

  it("carries meta.network on ApiError for a network-partition 404", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            ok: false,
            error: {
              message: "/api/v1/validators is only available on mainnet, not the testnet network.",
              code: "not_found",
            },
            meta: { network: "testnet" },
          },
          { status: 404 },
        ),
      ),
    );

    await expect(apiFetch("/api/v1/testnet/validators")).rejects.toMatchObject({
      code: "not_found",
      network: "testnet",
    } satisfies Partial<ApiError>);
  });

  it("throws ApiError when the envelope reports ok:false on a 200 response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ ok: false, error: { message: "partition unavailable", code: "cold" } }),
      ),
    );

    await expect(apiFetch("/api/v1/subnets")).rejects.toMatchObject({
      message: "partition unavailable",
      code: "cold",
      status: 200,
    });
  });

  it("rejects a header-marked empty fallback instead of treating it as measured data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { ok: true, data: { day_count: 0, days: [] }, meta: {} },
          { headers: { "x-metagraph-degraded": "tier_unavailable" } },
        ),
      ),
    );

    await expect(apiFetch("/api/v1/chain/activity")).rejects.toMatchObject({
      name: "ApiError",
      status: 200,
      code: "data_tier_unavailable",
      url: "https://api.metagraph.sh/api/v1/chain/activity",
    } satisfies Partial<ApiError>);
  });

  it.each([
    ["/api/v1/chain-events", { count: 0, events: [] }],
    ["/api/v1/export/chain-events", { count: 0, events: [] }],
    ["/api/v1/chain-events/stats", { groups: 0, activity: [] }],
  ] as const)("rejects an unavailable %s even without the header", async (path, empty) => {
    const data = { ...empty, degraded: { reason: "tier_unavailable" } };
    for (const payload of [data, { ok: true, data }]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json(payload)),
      );
      await expect(apiFetch(path, { params: { cursor: "123" } })).rejects.toMatchObject({
        name: "ApiError",
        code: "data_tier_unavailable",
        status: 200,
        url: `https://api.metagraph.sh${path}`,
      });
    }
  });

  it("recognizes an in-band rate limit and keeps a measured quiet page usable", async () => {
    const data = { count: 0, events: [], next_before: 123 };
    const path = "/api/v1/chain-events";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ ...data, degraded: { reason: "data_rate_limited" } })),
    );
    await expect(apiFetch(path)).rejects.toMatchObject({ status: 429, code: "data_rate_limited" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ ok: true, data })),
    );
    await expect(apiFetch(path)).resolves.toMatchObject({ data });
  });

  it("leaves other resources' in-band degradation to their normalizers", async () => {
    const data = { degraded: { reason: "tier_unavailable" } };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ ok: true, data })),
    );
    await expect(apiFetch("/api/v1/chain/activity")).resolves.toMatchObject({ data });
  });

  it("keeps an explicit error envelope more specific than the degraded header", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { ok: false, error: { message: "bad window", code: "bad_window" } },
          { headers: { "x-metagraph-degraded": "tier_unavailable" } },
        ),
      ),
    );

    await expect(apiFetch("/api/v1/chain/activity")).rejects.toMatchObject({
      message: "bad window",
      status: 200,
      code: "bad_window",
    } satisfies Partial<ApiError>);
  });

  it("rejects an unverified plain JSON fallback too", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { day_count: 0, days: [] },
          { headers: { "x-metagraph-degraded": "tier_unavailable" } },
        ),
      ),
    );

    await expect(apiFetch("/api/v1/chain/activity")).rejects.toMatchObject({
      code: "data_tier_unavailable",
      status: 200,
    } satisfies Partial<ApiError>);
  });

  it("keeps an ordinary measured empty response usable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ ok: true, data: { day_count: 0, days: [] }, meta: {} })),
    );

    await expect(apiFetch("/api/v1/chain/activity")).resolves.toMatchObject({
      data: { day_count: 0, days: [] },
    });
  });

  it("wraps network failures as ApiError with status 0", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("Failed to fetch");
      }),
    );

    await expect(apiFetch("/api/v1/subnets")).rejects.toMatchObject({
      message: "Failed to fetch",
      status: 0,
    });
    expect(apiLatencySnapshot()?.ms).toBeNull();
  });

  it("classifies interrupted response bodies as network failures and redacts query parameters", async () => {
    recordApiLatency(42);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError("Network connection lost."));
              },
            }),
          ),
      ),
    );
    await expect(
      apiFetch("/api/v1/subnets", { params: { q: "private search" } }),
    ).rejects.toMatchObject({
      name: "ApiError",
      status: 0,
      message: "Network connection lost.",
      url: "https://api.metagraph.sh/api/v1/subnets",
    });
    expect(apiLatencySnapshot()?.ms).toBeNull();
  });

  it.each(["signal", "init"] as const)(
    "preserves cancellation from %s without publishing a failed latency sample",
    async (source) => {
      const controller = new AbortController();
      const reason = new DOMException("navigation changed", "AbortError");
      recordApiLatency(42);
      const sample = apiLatencySnapshot();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url, init: RequestInit) => {
          expect(init.signal).toBe(controller.signal);
          controller.abort(reason);
          throw reason;
        }),
      );
      const opts =
        source === "signal"
          ? { signal: controller.signal }
          : { init: { signal: controller.signal } };
      await expect(apiFetch("/api/v1/subnets", opts)).rejects.toBe(reason);
      expect(apiLatencySnapshot()).toBe(sample);
    },
  );

  it("preserves cancellation while reading the response body", async () => {
    const controller = new AbortController();
    const reason = new DOMException("navigation changed", "AbortError");
    recordApiLatency(42);
    const sample = apiLatencySnapshot();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              pull(stream) {
                controller.abort(reason);
                stream.error(reason);
              },
            }),
          ),
      ),
    );
    await expect(apiFetch("/api/v1/subnets", { signal: controller.signal })).rejects.toBe(reason);
    expect(apiLatencySnapshot()).toBe(sample);
  });

  it("does not mark a response complete until its body arrives", async () => {
    let body!: ReadableStreamDefaultController;
    recordApiLatency(42);
    const sample = apiLatencySnapshot();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                body = controller;
              },
            }),
          ),
      ),
    );
    const request = apiFetch("/api/v1/subnets");
    await Promise.resolve();
    expect(apiLatencySnapshot()).toBe(sample);
    body.enqueue(new TextEncoder().encode('{"ok":true,"data":[],"meta":{}}'));
    body.close();
    await expect(request).resolves.toMatchObject({ data: [] });
    expect(apiLatencySnapshot()).not.toBe(sample);
    expect(apiLatencySnapshot()?.ms).toEqual(expect.any(Number));
  });
});

it.each([400, 200])(
  "checked requests bypass browser cache and preserve budget reasons (HTTP %s)",
  async (status) => {
    const fetch = vi.fn(async (_url: unknown, _init: RequestInit) =>
      Response.json(
        {
          ok: false,
          error: { code: "invalid_query", message: "Narrow filters" },
          meta: {
            parameter: "page_snapshot",
            catalog_paging: { reason: "catalog_budget_exceeded" },
          },
        },
        { status },
      ),
    );
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(
        apiFetch("/api/v1/endpoints", {
          params: { page_snapshot: "start" },
          init: { cache: "force-cache" },
        }),
      ).rejects.toMatchObject({
        parameter: "page_snapshot",
        catalogReason: "catalog_budget_exceeded",
        message: "Narrow filters",
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls[0]?.[1]).toMatchObject({ cache: "no-store" });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
