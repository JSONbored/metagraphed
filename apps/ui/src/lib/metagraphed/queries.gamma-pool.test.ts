import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { apiFetch } from "./client";
import {
  accountGammaQuery,
  chainGammaQuery,
  gammaDepositsQuery,
  gammaSpendsQuery,
  subnetAlphaAssetsQuery,
  subnetGammaHistoryQuery,
  subnetGammaQuery,
  subnetSwapQuery,
} from "./queries";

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

/** SN19 at 2026-12-01T12:01:16Z, as finney served it. */
const SN19_GAMMA = {
  enabled: true,
  price: "140777253876209913",
  emission: null,
  pending_emission: "0",
  unconverted_emission: "0",
  whitelisted: true,
  captured_at: "2026-12-01T12:01:16.953Z",
};

beforeEach(() => mockedApiFetch.mockReset());

describe("subnetGammaQuery", () => {
  it("keeps the raw price bits and every u64 as the string served", async () => {
    resolveWith("/api/v1/subnets/19/gamma", {
      schema_version: 1,
      netuid: 19,
      gamma: SN19_GAMMA,
      captured_at: "2026-12-01T12:01:16.953Z",
    });
    const result = await run(subnetGammaQuery(19));
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/subnets/19/gamma");
    expect(result.data).toEqual({
      netuid: 19,
      gamma: SN19_GAMMA,
      captured_at: "2026-12-01T12:01:16.953Z",
    });
  });

  it("keeps the decline a decline", async () => {
    resolveWith("/api/v1/subnets/3/gamma", {
      schema_version: 1,
      netuid: 3,
      gamma: null,
      captured_at: null,
    });
    expect((await run(subnetGammaQuery(3))).data).toEqual({
      netuid: 3,
      gamma: null,
      captured_at: null,
    });
  });

  it("nulls a field that does not read, and never coalesces a flag to false", async () => {
    resolveWith("/api/v1/subnets/4/gamma", {
      netuid: 4,
      gamma: {
        enabled: "true",
        price: 0.0076,
        pending_emission: "-1",
        unconverted_emission: "18446744073709551616",
        whitelisted: null,
      },
    });
    expect((await run(subnetGammaQuery(4))).data.gamma).toEqual({
      enabled: null,
      price: null,
      emission: null,
      pending_emission: null,
      unconverted_emission: null,
      whitelisted: null,
      captured_at: null,
    });
  });
});

describe("subnetGammaHistoryQuery", () => {
  it("reads the series newest first, as served", async () => {
    const older = {
      ...SN19_GAMMA,
      price: "140776319441402411",
      captured_at: "2026-12-01T11:46:31.780Z",
    };
    resolveWith("/api/v1/subnets/19/gamma/history", {
      schema_version: 1,
      netuid: 19,
      point_count: 2,
      captured_at: SN19_GAMMA.captured_at,
      points: [SN19_GAMMA, older, "not a capture"],
    });
    const result = await run(subnetGammaHistoryQuery(19));
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/subnets/19/gamma/history");
    expect(result.data.point_count).toBe(2);
    expect(result.data.points).toEqual([SN19_GAMMA, older]);
  });

  it("never reads a zero count as a measurement", async () => {
    resolveWith("/api/v1/subnets/19/gamma/history", {
      netuid: 19,
      point_count: 0,
      captured_at: null,
      points: [],
    });
    expect((await run(subnetGammaHistoryQuery(19))).data).toEqual({
      netuid: 19,
      point_count: null,
      captured_at: null,
      points: [],
    });
  });
});

describe("chainGammaQuery", () => {
  it("orders subnets by netuid and drops one it cannot address", async () => {
    resolveWith("/api/v1/chain/gamma", {
      schema_version: 1,
      enabled: true,
      enabled_captured_at: "2026-12-01T12:01:16.953Z",
      subnet_count: 2,
      captured_at: "2026-12-01T12:01:16.953Z",
      subnets: [
        { ...SN19_GAMMA, netuid: 19 },
        { ...SN19_GAMMA, netuid: 3, enabled: false },
        { ...SN19_GAMMA, netuid: 70_000 },
        { ...SN19_GAMMA },
      ],
    });
    const result = await run(chainGammaQuery());
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/chain/gamma");
    expect(result.data.enabled).toBe(true);
    expect(result.data.subnet_count).toBe(2);
    expect(result.data.subnets.map((row) => [row.netuid, row.enabled])).toEqual([
      [3, false],
      [19, true],
    ]);
  });

  it("keeps the decline a decline: no global switch is reported as off", async () => {
    resolveWith("/api/v1/chain/gamma", {
      schema_version: 1,
      enabled: null,
      enabled_captured_at: null,
      subnet_count: null,
      captured_at: null,
      subnets: [],
    });
    expect((await run(chainGammaQuery())).data).toEqual({
      enabled: null,
      enabled_captured_at: null,
      subnet_count: null,
      captured_at: null,
      subnets: [],
    });
  });
});

describe("gammaDepositsQuery", () => {
  const SN51 = {
    coldkey: "5EfNFhH2s9hJoVuK8qkQRx8bkpNncRifhbCHBFKs6qKqknak",
    hotkey: "5HmYnmUYT6qe3yFMg1Ad8WLLqDvnwtjYakXBpDvoRW1Qqzb8",
    netuid: 51,
    balance: "26033159877512",
    spender: null,
    daily_cap: null,
    closed_at: null,
    captured_at: "2026-12-01T12:16:24.985Z",
  };

  it("keeps a missing cap apart from a measured zero cap", async () => {
    resolveWith("/api/v1/gamma/deposits", {
      schema_version: 1,
      deposit_count: 2,
      captured_at: SN51.captured_at,
      deposits: [SN51, { ...SN51, netuid: 80, daily_cap: "0", closed_at: 9_602_145 }],
    });
    const result = await run(gammaDepositsQuery());
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/gamma/deposits");
    expect(result.data.deposit_count).toBe(2);
    expect(result.data.deposits).toEqual([
      SN51,
      { ...SN51, netuid: 80, daily_cap: "0", closed_at: 9_602_145 },
    ]);
  });

  it("drops a deposit missing a key part or its balance", async () => {
    resolveWith("/api/v1/gamma/deposits", {
      deposit_count: 4,
      deposits: [
        { ...SN51, coldkey: "" },
        { ...SN51, hotkey: undefined },
        { ...SN51, netuid: 70_000 },
        { ...SN51, balance: "1.5" },
        { ...SN51, daily_cap: "nope" },
      ],
    });
    const result = await run(gammaDepositsQuery());
    expect(result.data.deposits).toEqual([{ ...SN51, daily_cap: null }]);
  });

  it("keeps the decline a decline", async () => {
    resolveWith("/api/v1/gamma/deposits", {
      schema_version: 1,
      deposit_count: null,
      captured_at: null,
      deposits: [],
    });
    expect((await run(gammaDepositsQuery())).data).toEqual({
      deposit_count: null,
      captured_at: null,
      deposits: [],
    });
  });
});

describe("subnetSwapQuery", () => {
  it("reads the reservoirs and the raw fee rate", async () => {
    const swap = {
      tao_reservoir: "1234000000000",
      alpha_reservoir: "161700000000000",
      fee_rate: 33,
      captured_at: "2026-12-01T11:50:48.111Z",
    };
    resolveWith("/api/v1/subnets/19/swap", {
      schema_version: 1,
      netuid: 19,
      swap,
      captured_at: swap.captured_at,
    });
    const result = await run(subnetSwapQuery(19));
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/subnets/19/swap");
    expect(result.data).toEqual({ netuid: 19, swap, captured_at: swap.captured_at });
  });

  it("keeps the decline a decline, and nulls a fee rate outside a u16", async () => {
    resolveWith("/api/v1/subnets/19/swap", {
      schema_version: 1,
      netuid: 19,
      swap: null,
      captured_at: null,
    });
    expect((await run(subnetSwapQuery(19))).data).toEqual({
      netuid: 19,
      swap: null,
      captured_at: null,
    });

    resolveWith("/api/v1/subnets/19/swap", {
      netuid: 19,
      swap: { tao_reservoir: "1", alpha_reservoir: null, fee_rate: 65_536 },
    });
    expect((await run(subnetSwapQuery(19))).data.swap).toEqual({
      tao_reservoir: "1",
      alpha_reservoir: null,
      fee_rate: null,
      captured_at: null,
    });
  });
});

describe("subnetAlphaAssetsQuery", () => {
  it("reads issuance and its sinks as the strings served", async () => {
    const alpha_assets = {
      total_issuance: "1461002018928818",
      burned: "1021892529866405",
      recycled: "34430037",
      captured_at: "2026-12-01T11:50:48.111Z",
    };
    resolveWith("/api/v1/subnets/19/alpha-assets", {
      schema_version: 1,
      netuid: 19,
      alpha_assets,
      captured_at: alpha_assets.captured_at,
    });
    const result = await run(subnetAlphaAssetsQuery(19));
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/subnets/19/alpha-assets");
    expect(result.data).toEqual({
      netuid: 19,
      alpha_assets,
      captured_at: alpha_assets.captured_at,
    });
  });

  it("keeps the decline a decline", async () => {
    resolveWith("/api/v1/subnets/1/alpha-assets", {
      netuid: 1,
      alpha_assets: null,
      captured_at: null,
    });
    expect((await run(subnetAlphaAssetsQuery(1))).data).toEqual({
      netuid: 1,
      alpha_assets: null,
      captured_at: null,
    });
  });
});

describe("gammaSpendsQuery", () => {
  const SPEND = {
    netuid: 51,
    service: "5EfNFhH2s9hJoVuK8qkQRx8bkpNncRifhbCHBFKs6qKqknak",
    hotkey: "5HmYnmUYT6qe3yFMg1Ad8WLLqDvnwtjYakXBpDvoRW1Qqzb8",
    amount: "470528919670",
    since_block: 9_602_145,
  };

  it("keeps the totals, a sum past u64, and drops a total that names nothing", async () => {
    resolveWith("/api/v1/gamma/spends", {
      observed_block: 9_602_200,
      captured_at: "2026-12-01T12:16:24.985Z",
      spend_count: 2,
      total_amount: "18446744073709551616",
      spends: [
        SPEND,
        { ...SPEND, service: "" },
        { ...SPEND, netuid: 70_000 },
        { ...SPEND, amount: "1.5" },
        { ...SPEND, since_block: null },
        "not a row",
      ],
    });
    const result = await run(gammaSpendsQuery());
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe("/api/v1/gamma/spends");
    expect(result.data).toEqual({
      observed_block: 9_602_200,
      captured_at: "2026-12-01T12:16:24.985Z",
      spend_count: 2,
      total_amount: "18446744073709551616",
      spends: [SPEND],
    });
  });

  it("keeps the decline a decline", async () => {
    resolveWith("/api/v1/gamma/spends", null);
    expect((await run(gammaSpendsQuery())).data).toEqual({
      observed_block: null,
      captured_at: null,
      spend_count: null,
      total_amount: null,
      spends: [],
    });
  });
});

describe("accountGammaQuery", () => {
  const ACCOUNT = "5HmYnmUYT6qe3yFMg1Ad8WLLqDvnwtjYakXBpDvoRW1Qqzb8";
  const DEPOSIT = {
    netuid: 51,
    hotkey: ACCOUNT,
    coldkey: "5EfNFhH2s9hJoVuK8qkQRx8bkpNncRifhbCHBFKs6qKqknak",
    balance: "26033159877512",
    daily_cap: null,
    since_block: 9_602_145,
    is_owner: false,
    is_hotkey: true,
  };
  const SPEND = {
    netuid: 51,
    service: "5EfNFhH2s9hJoVuK8qkQRx8bkpNncRifhbCHBFKs6qKqknak",
    hotkey: ACCOUNT,
    amount: "470528919670",
    since_block: 9_602_145,
    is_spender: true,
    is_service: false,
  };

  it("keeps the account's deposits, spends and sums, and drops what names nothing", async () => {
    resolveWith(`/api/v1/accounts/${ACCOUNT}/gamma`, {
      deposits_observed_block: 9_602_200,
      spends_observed_block: 9_602_200,
      captured_at: "2026-12-01T12:16:24.985Z",
      deposited: "0",
      spent: "470528919670",
      received: "0",
      deposits: [
        DEPOSIT,
        { ...DEPOSIT, coldkey: "" },
        { ...DEPOSIT, balance: "x" },
        { ...DEPOSIT, since_block: -1 },
        7,
      ],
      spends: [SPEND, { ...SPEND, hotkey: "" }],
    });
    const result = await run(accountGammaQuery(ACCOUNT));
    expect(mockedApiFetch.mock.calls[0]?.[0]).toBe(`/api/v1/accounts/${ACCOUNT}/gamma`);
    expect(result.data.deposits).toEqual([DEPOSIT]);
    expect(result.data.spends).toEqual([SPEND]);
    expect(result.data.spent).toBe("470528919670");
    expect(result.data.deposits_observed_block).toBe(9_602_200);
  });

  it("keeps the decline a decline", async () => {
    resolveWith(`/api/v1/accounts/${ACCOUNT}/gamma`, undefined);
    expect((await run(accountGammaQuery(ACCOUNT))).data).toEqual({
      deposits_observed_block: null,
      spends_observed_block: null,
      captured_at: null,
      deposited: null,
      spent: null,
      received: null,
      deposits: [],
      spends: [],
    });
  });
});
