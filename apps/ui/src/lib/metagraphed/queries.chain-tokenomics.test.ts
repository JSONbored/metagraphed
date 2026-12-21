import { describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./client";
import { apiFetch } from "./client";
import { chainTokenomicsQuery, normalizeChainTokenomics } from "./queries";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const mockedApiFetch = vi.mocked(apiFetch);

const BODY = {
  schema_version: 1,
  block: 9_669_827,
  captured_at: "2026-12-07T11:16:27.218Z",
  max_supply_tao: 21_000_000,
  total_issuance_tao: 11_804_036.499813387,
  unissued_tao: 9_195_963.500186613,
  issued_fraction: 0.5621,
  halvings: 1,
  block_emission_tao: 0.5,
  daily_emission_tao: 3_600,
  next_halving: {
    halving: 2,
    starts_at_issuance_tao: 15_750_000,
    remaining_tao: 3_945_963.500186613,
    blocks_at_current_rate: 7_891_928,
    earliest_at: "2029-12-04T00:00:00.000Z",
  },
  schedule: [
    {
      halving: 0,
      starts_at_issuance_tao: 0,
      block_emission_tao: 1,
      daily_emission_tao: 7_200,
      reached: true,
    },
    { halving: 1, starts_at_issuance_tao: 10_500_000, block_emission_tao: 0.5, reached: true },
    "not a row",
    { halving: 2 },
  ],
  holdings: {
    subnet_reserves_tao: 1_500_000,
    root_reserve_tao: 5_618_000,
    outside_reserves_tao: 4_686_036.499813387,
    subnet_count: 128,
  },
  root_stake_tao: 6_619_000,
  usd_per_tao: 400,
  issued_value_usd: 4_721_614_599.9,
};

describe("normalizeChainTokenomics", () => {
  it("preserves exact removal readings and rejects lossy or invalid values", () => {
    const removal = (burned: unknown, gap: unknown) =>
      normalizeChainTokenomics({
        ...BODY,
        tao_removal: {
          mode: "burn",
          burned_last_block_rao: burned,
          recycled_last_block_rao: "0",
          issuance_accounting_gap_rao: gap,
        },
      })?.tao_removal;
    expect(removal("9007199254740993", "-9")).toMatchObject({
      burned_last_block_rao: "9007199254740993",
      recycled_last_block_rao: "0",
      issuance_accounting_gap_rao: "-9",
    });
    expect(removal("-1", 42)).toMatchObject({
      burned_last_block_rao: null,
      issuance_accounting_gap_rao: null,
    });
  });
  it("keeps a well-formed body and drops schedule rows it cannot read", () => {
    const t = normalizeChainTokenomics(BODY);
    expect(t?.block).toBe(9_669_827);
    expect(t?.halvings).toBe(1);
    expect(t?.schedule.map((row) => row.halving)).toEqual([0, 1]);
    // A row without its daily figure derives it from the block emission.
    expect(t?.schedule[1]?.daily_emission_tao).toBe(3_600);
    expect(t?.holdings?.subnet_count).toBe(128);
    expect(t?.next_halving.blocks_at_current_rate).toBe(7_891_928);
  });

  it("is null without a block, an issuance or a usable ceiling", () => {
    expect(normalizeChainTokenomics(null)).toBeNull();
    expect(normalizeChainTokenomics({ ...BODY, block: undefined })).toBeNull();
    expect(normalizeChainTokenomics({ ...BODY, total_issuance_tao: "x" })).toBeNull();
    expect(normalizeChainTokenomics({ ...BODY, max_supply_tao: 0 })).toBeNull();
  });

  it("derives what a sparse body leaves out, and holds no partial holdings", () => {
    const t = normalizeChainTokenomics({
      block: "5",
      total_issuance_tao: 10_500_000,
      max_supply_tao: 21_000_000,
      holdings: { subnet_reserves_tao: 1 },
    });
    expect(t).toEqual({
      block: 5,
      captured_at: null,
      max_supply_tao: 21_000_000,
      total_issuance_tao: 10_500_000,
      unissued_tao: 10_500_000,
      issued_fraction: 0.5,
      halvings: 0,
      block_emission_tao: 0,
      daily_emission_tao: 0,
      next_halving: {
        halving: 1,
        starts_at_issuance_tao: 21_000_000,
        remaining_tao: 0,
        blocks_at_current_rate: null,
        earliest_at: null,
      },
      schedule: [],
      holdings: null,
      root_stake_tao: null,
      usd_per_tao: null,
      issued_value_usd: null,
      tao_removal: null,
    });
    expect(
      normalizeChainTokenomics({
        block: 5,
        total_issuance_tao: 1,
        max_supply_tao: 21_000_000,
        holdings: { subnet_reserves_tao: 0, root_reserve_tao: 0, outside_reserves_tao: 1 },
      })?.holdings,
    ).toEqual({
      subnet_reserves_tao: 0,
      root_reserve_tao: 0,
      outside_reserves_tao: 1,
      subnet_count: 0,
    });
  });
});

describe("normalizeChainTokenomics removal accounting", () => {
  it("keeps the mode and totals, and nulls what it cannot read", () => {
    const read = (tao_removal: unknown) =>
      normalizeChainTokenomics({ ...BODY, tao_removal })?.tao_removal;
    const missingReadings = {
      burned_last_block_rao: null,
      recycled_last_block_rao: null,
      issuance_accounting_gap_rao: null,
    };
    expect(read({ mode: "burn", burned_tao: 3_677, recycled_tao: "1.5" })).toEqual({
      ...missingReadings,
      mode: "burn",
      burned_tao: 3_677,
      recycled_tao: 1.5,
    });
    expect(read({ mode: "recycle" })).toEqual({
      ...missingReadings,
      mode: "recycle",
      burned_tao: null,
      recycled_tao: null,
    });
    expect(read({ mode: "melt" })?.mode).toBeNull();
    expect(read("burn")).toBeNull();
    expect(read(undefined)).toBeNull();
  });
});

describe("chainTokenomicsQuery", () => {
  it("normalizes what the route answers", async () => {
    mockedApiFetch.mockResolvedValue({
      data: BODY,
      meta: {} as ApiResult<unknown>["meta"],
      url: "/api/v1/chain/tokenomics",
    });
    const opts = chainTokenomicsQuery();
    if (!opts.queryFn) throw new Error("expected a queryFn");
    const result = await opts.queryFn({
      signal: new AbortController().signal,
      queryKey: opts.queryKey,
      meta: undefined,
    } as unknown as Parameters<NonNullable<typeof opts.queryFn>>[0]);
    expect(mockedApiFetch).toHaveBeenCalledWith("/api/v1/chain/tokenomics", expect.anything());
    expect(result.data?.block).toBe(9_669_827);
  });
});
