import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { apiFetch } from "./client";
import { ACCOUNT_BALANCES_LIMIT, accountBalancesQuery } from "./queries";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const mockedApiFetch = vi.mocked(apiFetch);

const ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const BOB = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";

function resolveWith(data: unknown): void {
  mockedApiFetch.mockResolvedValue({
    data,
    meta: {} as ApiResult<unknown>["meta"],
    url: "/api/v1/accounts/balances",
  });
}

async function runQuery(accounts: readonly string[]) {
  const opts = accountBalancesQuery(accounts);
  if (!opts.queryFn) throw new Error("expected a queryFn");
  return opts.queryFn({
    signal: new AbortController().signal,
    queryKey: opts.queryKey,
    meta: undefined,
  } as unknown as Parameters<NonNullable<typeof opts.queryFn>>[0]);
}

describe("accountBalancesQuery", () => {
  beforeEach(() => {
    mockedApiFetch.mockReset();
  });

  it("takes as many accounts as the API does", () => {
    expect(ACCOUNT_BALANCES_LIMIT).toBe(25);
  });

  it("asks for every account in one request and keeps the rows in order", async () => {
    resolveWith({
      schema_version: 1,
      account_count: 2,
      queried_at: "2026-12-25T07:40:12.000Z",
      queried_at_block: 9798330,
      balances: [
        { ss58: BOB, balance_tao: 2.5, free_tao: 2, reserved_tao: 0.5, frozen_tao: 0 },
        { ss58: ALICE, balance_tao: null, free_tao: null, reserved_tao: null, frozen_tao: null },
      ],
    });
    const result = await runQuery([BOB, ALICE]);
    expect(mockedApiFetch).toHaveBeenCalledTimes(1);
    expect(mockedApiFetch.mock.calls[0][0]).toBe("/api/v1/accounts/balances");
    expect(mockedApiFetch.mock.calls[0][1]?.params).toEqual({ accounts: `${BOB},${ALICE}` });
    expect(result.url).toBe("/api/v1/accounts/balances");
    expect(result.data).toEqual({
      queried_at_block: 9798330,
      queried_at: "2026-12-25T07:40:12.000Z",
      balances: [
        { ss58: BOB, balance_tao: 2.5 },
        { ss58: ALICE, balance_tao: null },
      ],
    });
  });

  it("keys the cache by the accounts asked for, in their order", () => {
    expect(accountBalancesQuery([ALICE, BOB]).queryKey).not.toEqual(
      accountBalancesQuery([BOB, ALICE]).queryKey,
    );
  });

  it("reads an answer without a pass as no block and no amounts", async () => {
    resolveWith({
      queried_at: null,
      queried_at_block: null,
      balances: [{ ss58: ALICE, balance_tao: null }],
    });
    expect((await runQuery([ALICE])).data).toEqual({
      queried_at_block: null,
      queried_at: null,
      balances: [{ ss58: ALICE, balance_tao: null }],
    });
  });

  it.each([
    ["no object", null],
    ["no rows", { queried_at_block: -1, balances: "none" }],
    ["rows without an address", { balances: [null, 7, { balance_tao: 1 }, { ss58: "" }] }],
  ])("drops what it cannot read: %s", async (_name, data) => {
    resolveWith(data);
    expect((await runQuery([ALICE])).data).toEqual({
      queried_at_block: null,
      queried_at: null,
      balances: [],
    });
  });
});
