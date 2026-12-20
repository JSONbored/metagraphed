import { describe, expect, it } from "vitest";
import type {
  ValidatorBasketLive,
  ValidatorDetailSubnet,
  ValidatorNominatorEntry,
} from "@/lib/metagraphed/types";
import {
  fmtAlpha,
  fmtScore,
  fmtStake,
  membershipsBySubnet,
  nominatorRail,
  shortKey,
  validatorBasketAdditionalTargets,
  validatorBasketFacts,
  validatorBasketReturnRows,
  validatorBasketRows,
  basketAbsenceNote,
  basketHasLiveEvidence,
  basketHasTargets,
  basketHoldingsCaption,
} from "./validator-detail-logic";

describe("membershipsBySubnet", () => {
  it("retains null and zero weights in subnet order without ranking or mutating the input", () => {
    const rows = [
      { netuid: 2, uid: 9, validator_permit: true, stake_alpha: 999 },
      { netuid: 1, uid: 2, validator_permit: true, stake_alpha: null },
      { netuid: 0, uid: 1, validator_permit: true, stake_alpha: 0 },
      { netuid: 1, uid: 1, validator_permit: false, stake_alpha: 1000 },
    ] satisfies ValidatorDetailSubnet[];
    const ordered = membershipsBySubnet(rows);
    expect(ordered.map((row) => [row.netuid, row.uid, row.stake_alpha])).toEqual([
      [0, 1, 0],
      [1, 1, 1000],
      [1, 2, null],
      [2, 9, 999],
    ]);
    expect(rows[0]!.netuid).toBe(2);
  });
});

describe("formatters", () => {
  it("formats denomination only where the source establishes it", () => {
    expect(fmtStake(1_914_956)).toBe("1.91Mτ");
    expect(fmtAlpha(2_500)).toBe("2.5k α");
    expect(fmtAlpha(2.5)).toBe("2.50 α");
    expect(fmtStake(null)).toBe("—");
  });

  it("scores to three places and truncates only long keys", () => {
    expect(fmtScore(0.9773456)).toBe("0.977");
    expect(fmtScore(null)).toBe("—");
    expect(shortKey("5E2LP6EnZ54m3wS8s1yPvD5c3xo71kQroBw7aUVK32TKeZ5u")).toBe("5E2LP6…TKeZ5u");
    expect(shortKey("5E2L")).toBe("5E2L");
  });
});

describe("nominatorRail", () => {
  const nominators: ValidatorNominatorEntry[] = [
    {
      coldkey: "5AAAAAAAAAAAAAAA",
      staked_tao: 10,
      unstaked_tao: 990,
      net_staked_tao: -980,
      gross_staked_tao: 1000,
      event_count: 9,
    },
    {
      coldkey: "5BBBBBBBBBBBBBBB",
      staked_tao: 300,
      unstaked_tao: 0,
      net_staked_tao: 300,
      gross_staked_tao: 300,
      event_count: 1,
    },
    {
      coldkey: "5CCCCCCCCCCCCCCC",
      staked_tao: 0,
      unstaked_tao: 0,
      net_staked_tao: 0,
      gross_staked_tao: 0,
      event_count: 0,
    },
  ];

  it("ranks by observed gross movement, retaining the largest departing delegator", () => {
    expect(nominatorRail(nominators).map((row) => row.key)).toEqual([
      "5AAAAAAAAAAAAAAA",
      "5BBBBBBBBBBBBBBB",
    ]);
  });

  it("drops zero movement and preserves the movement direction", () => {
    const rows = nominatorRail(nominators);
    expect(rows.some((row) => row.key === "5CCCCCCCCCCCCCCC")).toBe(false);
    expect(rows[0]?.detail.map((detail) => detail.value)).toEqual([
      "10.00τ",
      "990.00τ",
      "-980.00τ",
      "9",
    ]);
  });

  it("honours the limit", () => {
    expect(nominatorRail(nominators, 1)).toHaveLength(1);
  });
});

describe("validator basket, live", () => {
  const live: ValidatorBasketLive = {
    block_number: 7_000_000,
    nav_tao: "369000000000",
    spot_nav_tao: "400000000000",
    shares: "386",
    holdings: [
      { netuid: 3, alpha: "5", spot_tao: "1000000000", realizable_tao: "900000000" },
      { netuid: 104, alpha: "80867", spot_tao: "4000000000", realizable_tao: "3900000000" },
      { netuid: 9, alpha: "1", spot_tao: "2000000000", realizable_tao: "1900000000" },
    ],
    trading_enabled: true,
    trading_frozen: true,
    tao_available: "0",
    budget_tao: "1000000000",
    stake_price: null,
    provisional: null,
  };

  it("is nothing until the runtime answers, and a decline is not an answer", () => {
    expect(validatorBasketFacts(undefined)).toBeNull();
    expect(validatorBasketFacts({ ...live, block_number: null })).toBeNull();
  });

  it("requires a fund observation before treating a finalized summary as current", () => {
    const empty = { ...live, nav_tao: "0", spot_nav_tao: "0", shares: "0", holdings: [] };
    expect(basketHasLiveEvidence(empty)).toBe(false);
    expect(basketHasLiveEvidence({ ...empty, stake_price: "1.000" })).toBe(true);
    expect(basketHasLiveEvidence({ ...empty, shares: "1" })).toBe(true);
    expect(basketHasLiveEvidence({ ...empty, holdings: live.holdings })).toBe(true);
    expect(basketHasLiveEvidence(undefined)).toBe(false);
    expect(basketHasLiveEvidence({ ...live, block_number: null })).toBe(false);
  });

  it("reads frozen over enabled and dashes a missing stake price", () => {
    const facts = validatorBasketFacts(live)!;
    expect(facts.map((fact) => fact.label)).toEqual([
      "Spot NAV",
      "Realizable NAV",
      "Trading",
      "Tradable now",
      "Stake price",
    ]);
    expect(facts[2].value).toBe("Frozen");
    expect(facts[4].value).toBe("—");
    expect(validatorBasketFacts({ ...live, trading_frozen: false })![2].value).toBe("Enabled");
    expect(validatorBasketFacts({ ...live, trading_enabled: null })![2].value).toBe("—");
  });

  it("reports spot and realizable NAV independently, including zero and missing marks", () => {
    expect(validatorBasketFacts(live)!.slice(0, 2)).toEqual([
      { label: "Spot NAV", value: "400.00τ" },
      { label: "Realizable NAV", value: "369.00τ" },
    ]);
    expect(
      validatorBasketFacts({ ...live, nav_tao: "0", spot_nav_tao: null })!.slice(0, 2),
    ).toEqual([
      { label: "Spot NAV", value: "—" },
      { label: "Realizable NAV", value: "0τ" },
    ]);
  });

  it("orders holdings by spot value and sets each beside its target share", () => {
    const rows = validatorBasketRows(live, {
      accepted_at: null,
      stale: null,
      capture_block: null,
      fund_present: null,
      targets_count: null,
      targets: [{ netuid: 104, weight: 65_535 }],
    });
    expect(rows.map((row) => row.netuid)).toEqual([104, 9, 3]);
    expect(rows[0].target).toBe(1);
    expect(rows[1].target).toBeNull();
    expect(validatorBasketRows(null, null)).toEqual([]);
  });

  it("keeps every captured target outside the holdings, including a reported zero", () => {
    const capture = {
      accepted_at: "2026-12-11T13:01:38Z",
      stale: true,
      capture_block: "9692040",
      fund_present: true,
      targets_count: 3,
      targets: [
        { netuid: 3, weight: 0 },
        { netuid: 19, weight: 65_535 },
        { netuid: 20, weight: 0 },
      ],
    };
    expect(validatorBasketAdditionalTargets(live.holdings, capture)).toEqual([
      { netuid: 19, target: 1 },
      { netuid: 20, target: 0 },
    ]);
    expect(validatorBasketAdditionalTargets([], capture)).toHaveLength(3);
    expect(validatorBasketAdditionalTargets(live.holdings, undefined)).toEqual([]);
  });
});

describe("basket absence", () => {
  const capture = {
    accepted_at: "2026-12-11T13:01:38Z",
    stale: false,
    capture_block: "9692100",
    fund_present: false,
    targets_count: null,
    targets: [],
  };
  const history = {
    methodology_version: 2,
    capture_block: "9692100",
    first_sample_block: "8766000",
    windows: [],
  };

  it("only identifies retirement when a current absence and earlier sample agree", () => {
    expect(basketAbsenceNote(capture, history)).toBe(
      "Retired basket. Previously observed and absent at finalized block 9,692,100.",
    );
    for (const prior of [
      undefined,
      { ...history, first_sample_block: null },
      { ...history, capture_block: "9691800" },
      { ...history, first_sample_block: "9692100" },
    ]) {
      expect(basketAbsenceNote(capture, prior)).toBe(
        "No current basket was recorded at finalized block 9,692,100.",
      );
    }
  });

  it("does not infer an absence from a stale or declined capture", () => {
    for (const current of [
      undefined,
      { ...capture, stale: true },
      { ...capture, stale: null },
      { ...capture, fund_present: true },
      { ...capture, fund_present: null },
      { ...capture, capture_block: null },
    ]) {
      expect(basketAbsenceNote(current, history)).toBeNull();
    }
  });

  it("keeps equally recent and newer live fund observations ahead of captured absence", () => {
    expect(basketAbsenceNote(capture, history, 9_692_100)).toBeNull();
    expect(basketAbsenceNote(capture, history, 9_692_110)).toBeNull();
    expect(basketAbsenceNote(capture, history, 9_692_099)).toMatch(/^Retired basket/);
  });
});

describe("validatorBasketReturnRows", () => {
  const history = { methodology_version: 1, capture_block: null, first_sample_block: null };
  const window = (overrides: Record<string, unknown>) => ({
    window: "1d",
    status: "served",
    start_block: "9992800",
    end_block: "10000000",
    // The runtime's TWR is flat, as it is for a fund paid in deferred
    // batches; the staker's return is read off the entitlement instead.
    staker_return: "0.000000000000000000",
    root_staker_return: "0.012345678901234568",
    root_staker_apy: "0.500000000000",
    display_price_return: "-0.250000000000000000",
    provisional: false,
    ...overrides,
  });

  it("is nothing before the route answers or on its decline", () => {
    expect(validatorBasketReturnRows(undefined)).toEqual([]);
    expect(validatorBasketReturnRows({ ...history, windows: [] })).toEqual([]);
  });

  it("serves a window's returns as percentages, flagging a provisional baseline", () => {
    const [row] = validatorBasketReturnRows({
      ...history,
      windows: [window({ provisional: true })],
    });
    expect(row).toEqual({
      window: "1d",
      staker: "1.23% (provisional)",
      apy: "50.00% (provisional)",
      holder: "-25.00% (provisional)",
      staker_value: 0.012345678901234568,
      apy_value: 0.5,
      holder_value: -0.25,
      baseline: "block 9992800",
    });
  });

  it("names why a window is not served instead of showing a zero", () => {
    const rows = validatorBasketReturnRows({
      ...history,
      windows: [
        window({
          window: "7d",
          status: "insufficient_history",
          start_block: null,
          root_staker_return: null,
        }),
        window({ window: "30d", status: "fund_life_changed", root_staker_return: null }),
        window({ window: "1d", status: "unstamped_fund_life" }),
        window({ window: "1d", status: "no_samples", start_block: null }),
        window({ window: "1d", status: "something_new" }),
        window({ window: "1d", root_staker_return: null }),
      ],
    });
    expect(rows.map((row) => [row.window, row.staker, row.holder, row.baseline])).toEqual([
      ["7d", "Not enough history", "Not enough history", "—"],
      ["30d", "Fund restarted", "Fund restarted", "block 9992800"],
      ["1d", "Baseline not stamped", "Baseline not stamped", "block 9992800"],
      ["1d", "No samples", "No samples", "—"],
      ["1d", "Unavailable", "Unavailable", "block 9992800"],
      ["1d", "—", "-25.00%", "block 9992800"],
    ]);
    expect(rows[0]!.staker_value).toBeNull();
  });
});

describe("basketHasTargets (#12022)", () => {
  it("is false when no holding carries a target, so the column is left out", () => {
    expect(basketHasTargets([])).toBe(false);
    expect(basketHasTargets([{ target: null }, { target: null }])).toBe(false);
  });

  it("is true once any holding carries one, a zero weight included", () => {
    expect(basketHasTargets([{ target: null }, { target: 0 }])).toBe(true);
    expect(basketHasTargets([{ target: 0.25 }])).toBe(true);
  });
});

describe("basketHoldingsCaption (#12022)", () => {
  const capture = {
    accepted_at: "2026-12-11T13:01:38Z",
    stale: false,
    capture_block: "9692040",
    fund_present: true,
    targets_count: 0,
    targets: [],
  };

  it("labels a target as future reward direction, never a rebalance", () => {
    const caption = basketHoldingsCaption({
      ...capture,
      targets_count: 1,
      targets: [{ netuid: 7, weight: 65_535 }],
    });
    expect(caption).toContain("direct future rewards only");
  });

  it("states zero target weights only when a current capture reports zero", () => {
    expect(basketHoldingsCaption(capture)).toContain("reported zero target weights");
    for (const unavailable of [
      undefined,
      { ...capture, targets_count: null },
      { ...capture, targets_count: 2 },
      { ...capture, stale: true },
      { ...capture, accepted_at: null },
    ]) {
      expect(basketHoldingsCaption(unavailable)).toContain("allocation details are unavailable");
    }
  });
});
