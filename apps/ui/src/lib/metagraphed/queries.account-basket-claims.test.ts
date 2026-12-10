import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch, ApiError, type ApiResult } from "./client";
import { accountBasketClaimsQuery, accountBasketsQuery } from "./queries";
import { runQuery } from "./run-query";

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return { ...actual, apiFetch: vi.fn() };
});

const mockedApiFetch = vi.mocked(apiFetch);
const ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY";
const HOTKEY = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty";
const COVERED_SINCE = "2026-03-18T19:13:24.000Z";

const CLAIM = {
  block_number: 9_640_100,
  event_index: 12,
  event_kind: "BasketClaimed",
  hotkey: HOTKEY,
  coldkey: ALICE,
  amount_tao: 0.797427313,
  observed_at: "2026-12-03T09:00:00.000Z",
};

// The live v498 shape: the legacy v440 read declines with root_reborn, and
// the basket-claim block beside it is what a claim now produces.
function rootClaimBody(basketClaims: unknown): Record<string, unknown> {
  return {
    schema_version: 1,
    ss58: ALICE,
    claim_type: { kind: "KeepSubnets", subnets: [0, 19] },
    hotkeys: [
      {
        hotkey: HOTKEY,
        entries: [{ netuid: 19, claimable_rate: 0.25, claimed: "1", threshold: 0 }],
      },
    ],
    queried_at: "2026-12-03T09:48:09.397Z",
    compatibility: {
      status: "unsupported",
      reason: "root_reborn",
      spec_name: "node-subtensor",
      spec_version: 498,
      block_hash: `0x${"ab".repeat(32)}`,
      claim_type_source: null,
    },
    basket_claims: basketClaims,
    field_sources: {},
  };
}

function resolveWith(data: unknown, path = "root-claim"): void {
  const result: ApiResult<unknown> = {
    data,
    meta: { network: "mainnet", source: "live-rpc" },
    url: `/api/v1/accounts/${ALICE}/${path}`,
  };
  mockedApiFetch.mockResolvedValue(result as ApiResult<never>);
}

describe("accountBasketClaimsQuery", () => {
  beforeEach(() => {
    mockedApiFetch.mockReset();
  });

  it("reads the basket claims and their coverage floor, never the legacy accounting", async () => {
    resolveWith(rootClaimBody({ claims: [CLAIM], claim_count: 1, covered_since: COVERED_SINCE }));
    const result = await runQuery(accountBasketClaimsQuery(ALICE));

    expect(result.data).toEqual({
      claims: [
        expect.objectContaining({ block_number: 9_640_100, event_index: 12, hotkey: HOTKEY }),
      ],
      covered_since: COVERED_SINCE,
    });
    expect(Object.keys(result.data ?? {})).toEqual(["claims", "covered_since"]);
  });

  it("keeps an empty measurement apart from the server's decline", async () => {
    resolveWith(rootClaimBody({ claims: [], claim_count: 0, covered_since: COVERED_SINCE }));
    expect((await runQuery(accountBasketClaimsQuery(ALICE))).data).toEqual({
      claims: [],
      covered_since: COVERED_SINCE,
    });

    resolveWith(rootClaimBody(null));
    expect((await runQuery(accountBasketClaimsQuery(ALICE))).data).toBeNull();
  });

  it("drops an event the feed cannot place, and an unknown floor stays unknown", async () => {
    resolveWith(
      rootClaimBody({ claims: [CLAIM, { event_kind: "BasketClaimed" }], covered_since: null }),
    );
    const result = await runQuery(accountBasketClaimsQuery(ALICE));

    expect(result.data?.claims).toHaveLength(1);
    expect(result.data?.covered_since).toBeNull();
  });

  it("requests the account's root-claim read under its own cache key", async () => {
    resolveWith(rootClaimBody(null));
    const options = accountBasketClaimsQuery(ALICE);
    await runQuery(options);

    expect(options.queryKey).toEqual([
      "metagraphed",
      { network: "mainnet" },
      "account-basket-claims",
      ALICE,
    ]);
    expect(accountBasketClaimsQuery(HOTKEY).queryKey).not.toEqual(options.queryKey);
    expect(mockedApiFetch).toHaveBeenCalledWith(`/api/v1/accounts/${ALICE}/root-claim`, {
      signal: expect.any(AbortSignal),
    });
  });

  it("propagates API failures instead of an empty claim list", async () => {
    const failure = new ApiError("Unavailable", {
      status: 503,
      url: `/api/v1/accounts/${ALICE}/root-claim`,
    });
    mockedApiFetch.mockRejectedValue(failure);

    await expect(runQuery(accountBasketClaimsQuery(ALICE))).rejects.toBe(failure);
  });
});

describe("accountBasketsQuery", () => {
  beforeEach(() => {
    mockedApiFetch.mockReset();
  });

  const position = {
    hotkey: HOTKEY,
    beta: "2336471971",
    beta_total: "31395815619949",
    nav_tao: "10715249830289",
    value_tao: "797427313",
    spot_value_tao: "852036908",
  };

  it("carries each basket's claim preview: accrued, claimable and forfeited", async () => {
    resolveWith(
      {
        block_number: 9_640_595,
        owed_tao: "797427313",
        positions: [position],
        claim_previews: [
          {
            hotkey: HOTKEY,
            owed_shares: "2336471971",
            accrued_tao: "800000000",
            redeemable_tao: "797427313",
            forfeited_tao_est: "2572687",
          },
        ],
        beta_positions_complete: false,
      },
      "baskets",
    );
    const result = await runQuery(accountBasketsQuery(ALICE));

    expect(result.data.positions).toEqual([
      {
        hotkey: HOTKEY,
        shares: "2336471971",
        total_shares: "31395815619949",
        value_tao: "797427313",
        spot_value_tao: "852036908",
        redeemable_tao: "797427313",
        accrued_tao: "800000000",
        forfeited_tao_est: "2572687",
      },
    ]);
    expect(result.data.positions_complete).toBe(false);
  });

  it("leaves a basket with no preview, and an unstated completeness, unknown", async () => {
    resolveWith({ block_number: 9_640_595, owed_tao: "0", positions: [position] }, "baskets");
    const result = await runQuery(accountBasketsQuery(ALICE));

    expect(result.data.positions[0]).toMatchObject({
      redeemable_tao: null,
      accrued_tao: null,
      forfeited_tao_est: null,
    });
    expect(result.data.positions_complete).toBeNull();
  });

  // #12024's fixture matrix: basket shares are the account's own position in
  // a fund, read from the runtime by coldkey, so they outlive the account's
  // root stake. An account that has unstaked everything from root still holds
  // its beta, and every fund it holds is listed, a zero-valued one included.
  it("keeps basket shares after the account left root, one row per fund", async () => {
    const SECOND = "5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y";
    resolveWith(
      {
        block_number: 9_640_595,
        owed_tao: "0",
        positions: [
          position,
          { ...position, hotkey: SECOND, beta: "1", value_tao: "0", spot_value_tao: "0" },
        ],
        beta_positions_complete: true,
      },
      "baskets",
    );
    const result = await runQuery(accountBasketsQuery(ALICE));

    expect(result.data.positions.map((row) => [row.hotkey, row.shares, row.value_tao])).toEqual([
      [HOTKEY, "2336471971", "797427313"],
      [SECOND, "1", "0"],
    ]);
    expect(result.data.owed_tao).toBe("0");
    expect(result.data.positions_complete).toBe(true);
  });

  it("reads a new account with no basket as an empty, complete list", async () => {
    resolveWith(
      { block_number: 9_640_595, owed_tao: "0", positions: [], beta_positions_complete: true },
      "baskets",
    );
    const result = await runQuery(accountBasketsQuery(ALICE));

    expect(result.data.positions).toEqual([]);
    expect(result.data.positions_complete).toBe(true);
  });

  it("leaves an unread block and owed amount unknown, never zero", async () => {
    resolveWith({ positions: [] }, "baskets");
    const result = await runQuery(accountBasketsQuery(ALICE));

    expect(result.data.block_number).toBeNull();
    expect(result.data.owed_tao).toBeNull();
    expect(result.data.positions_complete).toBeNull();
  });
});
