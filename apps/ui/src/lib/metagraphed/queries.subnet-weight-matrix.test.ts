import { describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { apiFetch } from "./client";
import { subnetWeightMatrixQuery } from "./queries";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const mockedApiFetch = vi.mocked(apiFetch);

function resolveWith(url: string, data: unknown): void {
  mockedApiFetch.mockResolvedValue({
    data,
    meta: {} as ApiResult<unknown>["meta"],
    url,
  });
}

/** Runs one query's fetcher the way react-query would, keeping its result type. */
async function run<T>(opts: {
  queryKey: readonly unknown[];
  queryFn?: (context: never) => T | Promise<T>;
}): Promise<T> {
  if (!opts.queryFn) throw new Error("expected a queryFn");
  return opts.queryFn({
    signal: new AbortController().signal,
    queryKey: opts.queryKey,
    meta: undefined,
  } as never);
}

describe("subnetWeightMatrixQuery", () => {
  it("asks the subnet's path with the setter, and drops malformed rows", async () => {
    mockedApiFetch.mockReset();
    resolveWith("/api/v1/subnets/7/weight-matrix", {
      schema_version: 1,
      netuid: 7,
      mechanism: 0,
      observed_at: "2026-12-04T06:00:00.000Z",
      setter_count: 2,
      target_count: 2,
      truncated: false,
      setters: [
        {
          uid: 1,
          hotkey: "5Fhk",
          target_count: 2,
          self_share: 0.2,
          max_share: 0.5,
          entropy: 0.954434,
          top_targets: [
            { uid: 3, share: 0.5 },
            { uid: 2, share: 1.5 },
          ],
        },
        {
          uid: 4,
          hotkey: null,
          target_count: 0,
          self_share: null,
          max_share: null,
          entropy: null,
          top_targets: [],
        },
        { uid: -1, target_count: 1 },
        "not a row",
      ],
      received: [
        { uid: 3, setter_count: 1, share_sum: 0.5, mean_share: 0.25, max_share: 0.5 },
        { uid: 2, setter_count: 1, share_sum: 0.3 },
      ],
      vector: {
        setter_uid: 1,
        hotkey: "5Fhk",
        targets: [
          { uid: 1, weight: 2, share: 0.2, self: true },
          { uid: 2, weight: 3, share: 0.3, self: false },
          { uid: 3, weight: -5, share: 0.5, self: false },
        ],
      },
    });
    const result = await run(subnetWeightMatrixQuery(7, 1));
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/subnets/7/weight-matrix");
    expect(mockedApiFetch.mock.calls[0]?.[1]).toMatchObject({ params: { setter: 1 } });
    expect(result.data.degraded).toBe(false);
    expect(result.data.setter_count).toBe(2);
    expect(result.data.setters.map((row) => row.uid)).toEqual([1, 4]);
    // A share outside [0, 1] is malformed and dropped.
    expect(result.data.setters[0]?.top_targets).toEqual([{ uid: 3, share: 0.5 }]);
    expect(result.data.setters[1]?.self_share).toBeNull();
    expect(result.data.received.map((row) => row.uid)).toEqual([3]);
    expect(result.data.vector?.targets.map((row) => [row.uid, row.self])).toEqual([
      [1, true],
      [2, false],
    ]);
  });

  it("sends no setter when none is asked for", async () => {
    mockedApiFetch.mockReset();
    resolveWith("/api/v1/subnets/7/weight-matrix", {
      netuid: 7,
      setter_count: 0,
      target_count: 0,
      truncated: false,
      setters: [],
      received: [],
      vector: null,
    });
    const result = await run(subnetWeightMatrixQuery(7));
    expect(mockedApiFetch.mock.calls[0]?.[1]).toMatchObject({ params: { setter: undefined } });
    // An observed subnet with no weight rows is a measured empty matrix.
    expect(result.data.degraded).toBe(false);
    expect(result.data.setter_count).toBe(0);
    expect(result.data.vector).toBeNull();
  });

  it("reads the decline as degraded, not as an empty matrix", async () => {
    mockedApiFetch.mockReset();
    resolveWith("/api/v1/subnets/7/weight-matrix", {
      schema_version: 1,
      netuid: 7,
      mechanism: 0,
      observed_at: null,
      setter_count: null,
      target_count: null,
      truncated: false,
      setters: [],
      received: [],
      vector: null,
    });
    const result = await run(subnetWeightMatrixQuery(7, 3));
    expect(result.data.degraded).toBe(true);
    expect(result.data.setter_count).toBeNull();
    expect(result.data.target_count).toBeNull();
    expect(result.data.setters).toEqual([]);
    expect(result.data.vector).toBeNull();
  });
});
