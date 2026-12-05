import { describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { apiFetch } from "./client";
import { chainTransfersDailyQuery } from "./queries";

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

describe("chainTransfersDailyQuery", () => {
  it("asks for the days, keeps measured zero rows and drops a malformed one", async () => {
    mockedApiFetch.mockReset();
    resolveWith("/api/v1/chain/transfers/daily", {
      schema_version: 1,
      days: 3,
      first_day: "2026-12-01",
      last_day: "2026-12-03",
      observed_at: "2026-12-04T06:00:00.000Z",
      coverage_from_block: 7_100_000,
      coverage_complete: false,
      day_count: 2,
      rows: [
        {
          date: "2026-12-02",
          transfer_count: 12,
          volume_tao: 40.5,
          unique_senders: 4,
          unique_receivers: 5,
        },
        {
          date: "2026-12-03",
          transfer_count: 0,
          volume_tao: 0,
          unique_senders: 0,
          unique_receivers: 0,
        },
        { date: "2026-12-04", transfer_count: -1 },
        "not a row",
      ],
    });
    const result = await run(chainTransfersDailyQuery(3));
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/chain/transfers/daily");
    expect(mockedApiFetch.mock.calls[0]?.[1]).toMatchObject({ params: { days: 3 } });
    expect(result.data.rows.map((row) => row.date)).toEqual(["2026-12-02", "2026-12-03"]);
    expect(result.data.rows[1]?.transfer_count).toBe(0);
    expect(result.data.coverage_complete).toBe(false);
    expect(result.data.coverage_from_block).toBe(7_100_000);
    expect(result.data.degraded).toBe(false);
  });

  it("reads the decline as degraded with no coverage, not as an empty series", async () => {
    mockedApiFetch.mockReset();
    resolveWith("/api/v1/chain/transfers/daily", {
      days: 30,
      observed_at: null,
      coverage_from_block: null,
      coverage_complete: null,
      day_count: null,
      rows: [],
      degraded: { reason: "unavailable" },
    });
    const result = await run(chainTransfersDailyQuery());
    expect(mockedApiFetch.mock.calls[0]?.[1]).toMatchObject({ params: { days: 30 } });
    expect(result.data.degraded).toBe(true);
    expect(result.data.coverage_complete).toBeNull();
    expect(result.data.rows).toEqual([]);
  });
});
