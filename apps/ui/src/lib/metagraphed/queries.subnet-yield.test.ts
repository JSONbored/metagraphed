import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { apiFetch } from "./client";
import { subnetYieldHistoryQuery } from "./queries";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const mockedApiFetch = vi.mocked(apiFetch);

function resolveWith(data: unknown): void {
  mockedApiFetch.mockResolvedValue({
    data,
    meta: {} as ApiResult<unknown>["meta"],
    url: "/api/v1/subnets/1/yield",
  });
}

async function runYieldHistoryQuery(netuid = 1, window: "7d" | "30d" | "90d" = "30d") {
  const opts = subnetYieldHistoryQuery(netuid, window);
  if (!opts.queryFn) throw new Error("expected a queryFn");
  return opts.queryFn({
    signal: new AbortController().signal,
    queryKey: opts.queryKey,
    meta: undefined,
  } as unknown as Parameters<NonNullable<typeof opts.queryFn>>[0]);
}

beforeEach(() => {
  mockedApiFetch.mockReset();
});

describe("subnetYieldHistoryQuery", () => {
  it("normalizes points and drops entries without a snapshot_date", async () => {
    resolveWith({
      netuid: 1,
      window: "30d",
      point_count: 2,
      points: [
        {
          snapshot_date: "2026-07-04",
          neuron_count: 256,
          validator_count: 9,
          yield_count: 23,
          subnet_yield: 0.0000323,
          mean_yield: 0.0077,
          median_yield: 0.0000159,
          p25_yield: 0,
          p75_yield: 0.0000164,
          p90_yield: 0.0164,
        },
        { neuron_count: 100 },
      ],
    });

    const res = await runYieldHistoryQuery(1, "30d");
    expect(res.data.netuid).toBe(1);
    expect(res.data.window).toBe("30d");
    expect(res.data.points).toHaveLength(1);
    expect(res.data.points[0]).toMatchObject({
      snapshot_date: "2026-07-04",
      subnet_yield: 0.0000323,
      median_yield: 0.0000159,
      yield_count: 23,
    });
  });

  it("returns an empty series for a cold subnet", async () => {
    resolveWith({ netuid: 5 });
    const res = await runYieldHistoryQuery(5, "7d");
    expect(res.data.points).toEqual([]);
    expect(res.data.point_count).toBe(0);
  });
});
