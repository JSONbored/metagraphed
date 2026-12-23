import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { ApiError, apiFetch } from "./client";
import { economicsQuery, subnetProfileQuery } from "./queries";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const mockedApiFetch = vi.mocked(apiFetch);

async function runQuery<T>(opts: {
  queryFn?: (context: never) => T | Promise<T>;
  queryKey: readonly unknown[];
}): Promise<T> {
  if (!opts.queryFn) throw new Error("expected a queryFn");
  return opts.queryFn({
    signal: new AbortController().signal,
    queryKey: opts.queryKey,
    meta: undefined,
  } as never);
}

describe("route performance projections", () => {
  beforeEach(() => mockedApiFetch.mockReset());

  it("sends the compact economics field list to the API", async () => {
    mockedApiFetch.mockResolvedValue({
      data: {
        chain_state: { total_issuance_tao: 123 },
        summary: { total_root_value_tao: "0" },
        tao_usd: { usd_per_tao: 12.5, observed_at: "2026-12-19T10:00:00Z" },
        subnets: [{ netuid: 1, name: "Apex", emission_share: 0.1, ignored: "large" }],
      },
      meta: {} as ApiResult<unknown>["meta"],
      url: "/api/v1/economics",
    });

    const result = await runQuery(economicsQuery({ fields: "identity" }));

    expect(mockedApiFetch).toHaveBeenCalledWith(
      "/api/v1/economics",
      expect.objectContaining({
        params: { fields: "netuid,name,emission_share" },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(result.data).toEqual([{ netuid: 1, name: "Apex", emission_share: 0.1 }]);
    expect(result.figures).toEqual({
      issued: 123,
      rootStake: 0,
      price: 12.5,
      priceAt: "2026-12-19T10:00:00Z",
    });
  });

  it("keeps unavailable market and supply figures distinct from a measured zero", async () => {
    mockedApiFetch.mockResolvedValue({
      data: { summary: { total_root_value_tao: -1 }, tao_usd: { usd_per_tao: 0 } },
      meta: {} as ApiResult<unknown>["meta"],
      url: "/api/v1/economics",
    });
    const result = await runQuery(economicsQuery({ fields: "identity" }));
    expect(result.figures).toEqual({ issued: null, rootStake: null, price: null, priceAt: null });
  });

  it("preserves every field requested by the directory projection", async () => {
    mockedApiFetch.mockResolvedValue({
      data: {
        captured_at: "2026-12-19T09:00:00Z",
        subnets: [
          {
            netuid: 19,
            name: "Compute Lab",
            emission_share: 0.0082,
            total_stake_alpha: 1_234,
            alpha_price_tao: 0.042,
            alpha_price_change_7d: 2.5,
            alpha_price_change_1m: 9.1,
            validator_count: 64,
            subnet_volume_tao: 88,
            ignored: "large",
          },
        ],
      },
      meta: {} as ApiResult<unknown>["meta"],
      url: "/api/v1/economics",
    });

    const result = await runQuery(economicsQuery({ fields: "directory" }));

    expect(result.capturedAt).toBe("2026-12-19T09:00:00Z");
    expect(result.data).toEqual([
      {
        netuid: 19,
        name: "Compute Lab",
        emission_share: 0.0082,
        total_stake_alpha: 1_234,
        alpha_price_tao: 0.042,
        alpha_price_change_7d: 2.5,
        alpha_price_change_1m: 9.1,
        validator_count: 64,
        subnet_volume_tao: 88,
      },
    ]);
  });

  it.each([undefined, "invalid", "1970-01-01T00:00:00Z"])(
    "does not substitute publication time for an unusable market capture (%s)",
    async (captured_at) => {
      mockedApiFetch.mockResolvedValue({
        data: { subnets: [], captured_at },
        meta: { published_at: "2026-12-19T09:05:00Z" } as ApiResult<unknown>["meta"],
        url: "/api/v1/economics",
      });

      const result = await runQuery(economicsQuery({ fields: "directory" }));
      expect(result.capturedAt).toBeNull();
    },
  );

  it("requests only profile metadata and cannot dehydrate duplicate collections", async () => {
    mockedApiFetch.mockResolvedValue({
      data: {
        profile: { netuid: 19, name: "Compute Lab", surface_count: 37 },
        surfaces: [{ id: "duplicate-surface" }],
        endpoints: [{ id: "duplicate-endpoint" }],
        candidate_surfaces: [{ id: "duplicate-candidate" }],
      },
      meta: {} as ApiResult<unknown>["meta"],
      url: "/api/v1/subnets/19/profile",
    });

    const result = await runQuery(subnetProfileQuery(19));

    expect(mockedApiFetch).toHaveBeenCalledWith(
      "/api/v1/subnets/19/profile",
      expect.objectContaining({
        params: { sections: "profile,subnet" },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(result.data).toMatchObject({ netuid: 19, name: "Compute Lab", surface_count: 37 });
    expect(result.data.surfaces).toBeUndefined();
    expect(result.data.endpoints).toBeUndefined();
    expect(result.data.candidate_surfaces).toBeUndefined();
  });

  it("reads the detail record for a subnet with no profile yet, and only then", async () => {
    mockedApiFetch
      .mockRejectedValueOnce(new ApiError("missing", { status: 404, url: "/x" }))
      .mockResolvedValueOnce({
        data: { subnet: { netuid: 142, name: "Newborn", surface_count: 0 } },
        meta: {} as ApiResult<unknown>["meta"],
        url: "/api/v1/subnets/142",
      });
    const result = await runQuery(subnetProfileQuery(142));
    expect(mockedApiFetch).toHaveBeenLastCalledWith(
      "/api/v1/subnets/142",
      expect.objectContaining({ params: { sections: "subnet" } }),
    );
    expect(result.data).toMatchObject({ netuid: 142, name: "Newborn" });

    mockedApiFetch.mockRejectedValueOnce(new ApiError("down", { status: 503, url: "/x" }));
    await expect(runQuery(subnetProfileQuery(142))).rejects.toMatchObject({ status: 503 });
  });
});
