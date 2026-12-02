import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { apiFetch } from "./client";
import { chainEconomicsQuery, subnetPoolQuery, subnetWeightDelegatesQuery } from "./queries";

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

describe("subnetPoolQuery", () => {
  it("keeps each sample's decimals as served, and drops a sample without a block or time", async () => {
    resolveWith("/api/v1/subnets/19/pool", {
      netuid: 19,
      latest: null,
      history: [
        {
          block_number: 9_000_300,
          observed_at: "2026-12-01T00:00:00.000Z",
          tao_flow: "-7",
          moving_price: "0.5",
          volume: "x",
          fee_rate: 33,
          gamma_enabled: true,
        },
        { block_number: 9_000_000, observed_at: "", tao_flow: "1" },
        { block_number: 9_000_000, observed_at: "2026-12-01T00:00:00.000Z", fee_rate: 70_000 },
        "not a sample",
      ],
    });
    const result = await run(subnetPoolQuery(19));
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/subnets/19/pool");
    expect(result.data.history).toHaveLength(2);
    expect(result.data.latest).toEqual({
      block_number: 9_000_300,
      observed_at: "2026-12-01T00:00:00.000Z",
      values: { tao_flow: "-7", moving_price: "0.5", volume: null },
      fee_rate: 33,
    });
    expect(result.data.history[1]?.fee_rate).toBeNull();
  });

  it("keeps the decline a decline", async () => {
    resolveWith("/api/v1/subnets/19/pool", null);
    expect((await run(subnetPoolQuery(19))).data).toEqual({ latest: null, history: [] });
  });
});

describe("chainEconomicsQuery", () => {
  it("keeps the values and the trading switch, or null where it is not a boolean", async () => {
    resolveWith("/api/v1/chain/economics", {
      history: [
        {
          block_number: 9_000_300,
          observed_at: "2026-12-01T00:00:00.000Z",
          total_issuance: "11701121716981694",
          basket_trading_enabled: false,
        },
        {
          block_number: 9_000_000,
          observed_at: "2026-11-30T23:00:00.000Z",
          basket_trading_enabled: "no",
        },
        null,
      ],
    });
    const result = await run(chainEconomicsQuery());
    expect(result.data.latest?.values.total_issuance).toBe("11701121716981694");
    expect(result.data.latest?.basket_trading_enabled).toBe(false);
    expect(result.data.history[1]?.basket_trading_enabled).toBeNull();
  });

  it("keeps the decline a decline", async () => {
    resolveWith("/api/v1/chain/economics", undefined);
    expect((await run(chainEconomicsQuery())).data).toEqual({ latest: null, history: [] });
  });
});

describe("subnetWeightDelegatesQuery", () => {
  const ROW = {
    mechanism: 1,
    hotkey: "5HmYnmUYT6qe3yFMg1Ad8WLLqDvnwtjYakXBpDvoRW1Qqzb8",
    delegate: "5EfNFhH2s9hJoVuK8qkQRx8bkpNncRifhbCHBFKs6qKqknak",
    since_block: 10,
  };

  it("keeps the delegations and drops one that names nothing", async () => {
    resolveWith("/api/v1/subnets/3/weight-delegates", {
      observed_block: 12,
      delegate_count: 1,
      delegates: [ROW, { ...ROW, delegate: "" }, { ...ROW, mechanism: -1 }, 4],
    });
    const result = await run(subnetWeightDelegatesQuery(3));
    expect(mockedApiFetch.mock.calls.at(-1)?.[0]).toBe("/api/v1/subnets/3/weight-delegates");
    expect(result.data).toEqual({ observed_block: 12, delegate_count: 1, delegates: [ROW] });
  });

  it("keeps the decline a decline", async () => {
    resolveWith("/api/v1/subnets/3/weight-delegates", "nope");
    expect((await run(subnetWeightDelegatesQuery(3))).data).toEqual({
      observed_block: null,
      delegate_count: null,
      delegates: [],
    });
  });
});
