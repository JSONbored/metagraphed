import { describe, expect, it } from "vitest";
import { RESIDUAL_KEY } from "@jsonbored/ui-kit";
import { normalizeEmissionPipeline } from "@/lib/metagraphed/queries";
import type {
  ChainCallEntry,
  ChainFeeDay,
  ChainGammaSubnet,
  ChainStakeFlowSubnet,
  ChainTransferDay,
  Extrinsic,
  GammaDeposit,
  RuntimeTransition,
} from "@/lib/metagraphed/types";
import {
  callSegments,
  chainGammaNote,
  chainGammaRows,
  depositCapLabel,
  depositClosedLabel,
  gammaDepositsNote,
  gammaSpendsNote,
  gammaSumUsd,
  gammaDepositsTotalUsd,
  gammaFlag,
  gammaTouches,
  feePoints,
  inProgressFeeDay,
  summarizeFeeWindow,
  summarizeTransferWindow,
  transferPoints,
  pipelineRails,
  pipelineTally,
  gateLabel,
  verifiedPipeline,
  flowRails,
  fmtCount,
  fmtShare,
  fmtTao,
  governanceKinds,
  governanceRows,
  indexedHead,
  lastCompleteDay,
  chainEconomicsFacts,
  chainEconomicsNote,
} from "./chain-hub-logic";

const nameOf = (netuid: number) => `SN${netuid}`;

describe("indexedHead", () => {
  const summary = { last_block: 70, last_observed_at: "2026-12-19T10:00:00Z" };
  const block = { block_number: 71, observed_at: "2026-12-19T10:00:12Z" };

  it("uses the latest block with its own time, independent of the summary", () => {
    const expected = { height: 71, observedAt: block.observed_at };
    expect(indexedHead(block, summary)).toEqual(expected);
    expect(indexedHead(block)).toEqual(expected);
    expect(indexedHead({ block_number: 71 }, summary)).toEqual({ height: 71, observedAt: null });
  });

  it("falls back to the summary when the feed is missing or behind", () => {
    const expected = { height: 70, observedAt: summary.last_observed_at };
    expect(indexedHead(undefined, summary)).toEqual(expected);
    expect(indexedHead({ block_number: 69 }, summary)).toEqual(expected);
    expect(indexedHead()).toBeNull();
  });
});

describe("formatters", () => {
  it("compacts counts, formats TAO and shares, and refuses a non-number", () => {
    expect(fmtCount(1_020_430)).toBe("1.02M");
    expect(fmtCount(7_200)).toBe("7.2k");
    expect(fmtTao(7.231114583, 4)).toBe("7.2311τ");
    expect(fmtShare(0.3464)).toBe("34.6%");
    expect(fmtCount(null)).toBe("—");
    expect(fmtTao(undefined)).toBe("—");
    expect(fmtShare(Number.NaN)).toBe("—");
  });
});

describe("callSegments", () => {
  const calls = [1, 2, 3, 4].map(
    (n) =>
      ({ call_module: `M${n}`, call_function: null, count: n * 10, share: null }) as ChainCallEntry,
  );

  it("ranks by count and rolls the tail into one residual", () => {
    const segments = callSegments(calls, 2);
    expect(segments.map((s) => s.key)).toEqual(["M4", "M3", RESIDUAL_KEY]);
    expect(segments[2]).toMatchObject({ label: "2 more modules", value: 30 });
  });

  it("emits no residual when the head is everything", () => {
    expect(callSegments(calls, 10).some((s) => s.key === RESIDUAL_KEY)).toBe(false);
  });

  it("drops a module with no calls, and survives an empty read", () => {
    expect(
      callSegments([
        { call_module: "Idle", call_function: null, count: 0, share: null },
      ] as ChainCallEntry[]),
    ).toEqual([]);
    expect(callSegments([])).toEqual([]);
  });
});

describe("feePoints", () => {
  const days = [
    { day: "2026-08-23", total_fee_tao: 7 },
    { day: "2026-08-21", total_fee_tao: 5 },
    { day: "2026-08-22", total_fee_tao: null },
  ] as unknown as ChainFeeDay[];

  it("sorts into time order and drops a day with no reading", () => {
    expect(feePoints(days).map((p) => p.v)).toEqual([5, 7]);
  });

  it("leaves out the day still accumulating, so a partial day is never charted as a drop", () => {
    const withToday = [
      { day: "2026-09-04", total_fee_tao: 9 },
      { day: "2026-09-05", total_fee_tao: 2 },
      { day: "2026-09-03", total_fee_tao: 8 },
    ] as unknown as ChainFeeDay[];
    expect(feePoints(withToday, "2026-09-05").map((p) => p.v)).toEqual([8, 9]);
    expect(inProgressFeeDay(withToday, "2026-09-05")?.total_fee_tao).toBe(2);
    expect(inProgressFeeDay(withToday, "2026-09-06")).toBeNull();
    expect(inProgressFeeDay(withToday, undefined)).toBeNull();
  });
});

describe("daily transfers", () => {
  const day = (date: string, count: number, volume: number, senders: number): ChainTransferDay => ({
    date,
    transfer_count: count,
    volume_tao: volume,
    unique_senders: senders,
    unique_receivers: senders + 1,
  });
  const rows = [
    day("2026-12-03", 40, 1200.5, 12),
    day("2026-12-02", 0, 0, 0),
    day("2026-12-04", 10, 9.5, 30),
  ];

  it("charts one series oldest first, a measured zero kept as a point", () => {
    expect(transferPoints(rows, "transfer_count")).toEqual([
      { t: Date.parse("2026-12-02T00:00:00Z"), v: 0 },
      { t: Date.parse("2026-12-03T00:00:00Z"), v: 40 },
      { t: Date.parse("2026-12-04T00:00:00Z"), v: 10 },
    ]);
    expect(transferPoints(rows, "volume_tao").map((point) => point.v)).toEqual([0, 1200.5, 9.5]);
  });

  it("drops a row whose date does not parse", () => {
    expect(transferPoints([day("not-a-day", 1, 1, 1)], "transfer_count")).toEqual([]);
  });

  it("sums counts and volume but reports the busiest day's senders, never a sum", () => {
    expect(summarizeTransferWindow(rows)).toEqual({
      transfers: 50,
      volumeTao: 1210,
      peakSenders: 30,
      dayCount: 3,
    });
    expect(summarizeTransferWindow([])).toBeNull();
  });
});

describe("summarizeFeeWindow", () => {
  it("weights the window average by signed extrinsics", () => {
    const days = [
      {
        total_fee_tao: 100,
        total_tip_tao: 2,
        signed_extrinsic_count: 100,
        avg_fee_tao: 1,
      },
      {
        total_fee_tao: 9,
        total_tip_tao: 1,
        signed_extrinsic_count: 1,
        avg_fee_tao: 9,
      },
    ] as unknown as ChainFeeDay[];

    expect(summarizeFeeWindow(days)).toEqual({
      totalFeeTao: 109,
      totalTipTao: 3,
      averageFeeTao: 109 / 101,
      dayCount: 2,
    });
  });

  it("does not turn an unavailable window or absent denominator into a zero average", () => {
    expect(summarizeFeeWindow([])).toBeNull();
    expect(
      summarizeFeeWindow([
        {
          total_fee_tao: 0,
          total_tip_tao: 0,
          signed_extrinsic_count: 0,
        } as unknown as ChainFeeDay,
      ])?.averageFeeTao,
    ).toBeNull();
  });
});

describe("flowRails", () => {
  const subnets = [
    { netuid: 1, total_staked_tao: 10, total_unstaked_tao: 1 },
    { netuid: 2, total_staked_tao: 0, total_unstaked_tao: 50 },
    { netuid: 3, total_staked_tao: 0, total_unstaked_tao: 0 },
  ] as ChainStakeFlowSubnet[];
  const fmt = (value: number) => `${value} t`;

  it("keeps both directions on every row", () => {
    // A subnet that only saw exits still shows the track that says so; a
    // net-only view renders it as a small negative indistinguishable from a
    // quiet subnet.
    expect(flowRails(subnets, nameOf, fmt).find((rail) => rail.key === "sn-2")).toMatchObject({
      value: 0,
      secondary: 50,
    });
  });

  it("cuts by gross movement but orders by the leading value", () => {
    // Gross decides who makes the cut -- an exits-only subnet belongs in
    // "where stake moved" -- and the inflow column decides the order, because
    // a ranked rail whose first column is not monotonic reads as broken.
    expect(flowRails(subnets, nameOf, fmt).map((rail) => rail.key)).toEqual(["sn-1", "sn-2"]);
    expect(flowRails(subnets, nameOf, fmt, 1).map((rail) => rail.key)).toEqual(["sn-2"]);
  });

  it("names the row rather than leaving it to an axis label", () => {
    // The whole point of the rail: the stacked columns this replaced put a
    // rotated "SN2" over one bar in fourteen and named none of the rest.
    expect(flowRails(subnets, nameOf, fmt)[0]?.label).toBe(nameOf(1));
    expect(flowRails(subnets, nameOf, fmt)[0]?.href).toBe("/subnets/1");
  });

  it("carries in, out and net for the tooltip", () => {
    expect(flowRails(subnets, nameOf, fmt)[0]?.detail).toEqual([
      { key: "in", label: "Staked in", value: "10 t" },
      { key: "out", label: "Unstaked out", value: "1 t" },
      { key: "net", label: "Net", value: "9 t" },
    ]);
  });

  it("drops a subnet nothing moved on and honours the ceiling", () => {
    expect(flowRails(subnets, nameOf, fmt).some((rail) => rail.key === "sn-3")).toBe(false);
    expect(flowRails(subnets, nameOf, fmt, 1)).toHaveLength(1);
  });

  it("does not leak the sort key into the rail", () => {
    expect(flowRails(subnets, nameOf, fmt)[0]).not.toHaveProperty("total");
  });
});

describe("lastCompleteDay", () => {
  it("skips the day in progress", () => {
    const days = [{ day: "2026-08-21" }, { day: "2026-08-23" }, { day: "2026-08-22" }];
    expect(lastCompleteDay(days)?.day).toBe("2026-08-22");
  });

  it("falls back to the only day it has, and survives none", () => {
    expect(lastCompleteDay([{ day: "2026-08-23" }])?.day).toBe("2026-08-23");
    expect(lastCompleteDay([])).toBeNull();
  });
});

describe("governanceRows", () => {
  const runtime = [
    { spec_version: 448, block_number: 900, observed_at: "2026-08-01T00:00:00Z" },
  ] as RuntimeTransition[];
  const sudo = [
    {
      block_number: 950,
      extrinsic_index: 1,
      extrinsic_hash: "0x1",
      signer: "5A",
      call_module: "Sudo",
      call_function: "sudo",
      observed_at: "2026-08-02T00:00:00Z",
    },
  ] as Extrinsic[];
  const config = [
    {
      block_number: 800,
      extrinsic_index: 2,
      extrinsic_hash: "0x2",
      signer: "5B",
      call_module: "AdminUtils",
      call_function: "sudo_set_weights_set_rate_limit",
      observed_at: "2026-07-30T00:00:00Z",
    },
  ] as Extrinsic[];

  it("merges three streams into one, newest block first", () => {
    // Three routes and three tables answered one question, and a reader had
    // to know which of the three a change would have landed in.
    const rows = governanceRows(runtime, sudo, config);
    expect(rows.map((r) => r.block)).toEqual([950, 900, 800]);
    expect(rows.map((r) => r.kind)).toEqual(["sudo", "runtime upgrade", "config change"]);
  });

  it("names the change rather than repeating its kind", () => {
    const rows = governanceRows(runtime, sudo, config);
    expect(rows.find((r) => r.block === 900)?.summary).toBe("spec 448");
    expect(rows.find((r) => r.block === 900)?.href).toBe("/chain/runtime/448");
    expect(rows.find((r) => r.block === 800)?.href).toBeUndefined();
    expect(rows.find((r) => r.block === 800)?.summary).toBe(
      "AdminUtils.sudo_set_weights_set_rate_limit",
    );
  });

  it("offers exactly the kinds present, sorted", () => {
    expect(governanceKinds(governanceRows(runtime, sudo, config))).toEqual([
      "config change",
      "runtime upgrade",
      "sudo",
    ]);
    expect(governanceKinds([])).toEqual([]);
  });

  it("survives every stream being empty", () => {
    expect(governanceRows([], [], [])).toEqual([]);
  });
});

// A five-row stand-in covering every route through the pipeline: two paid,
// one never eligible, one eligible with emission switched off, one eligible
// and enabled whose weighting zeroed it before the gate ran.
const pipeline = [
  {
    netuid: 4,
    emission_share: 0.2,
    weighted_share: 0.22,
    gated_share: 0.24,
    final_share: 0.25,
    gate_delta: 0.05,
    emission_enabled: true,
    ineligible_reason: null,
  },
  {
    netuid: 9,
    emission_share: 0.1,
    weighted_share: 0.09,
    gated_share: 0.08,
    final_share: 0.075,
    gate_delta: -0.025,
    emission_enabled: true,
    ineligible_reason: null,
  },
  {
    netuid: 0,
    emission_share: null,
    weighted_share: null,
    gated_share: null,
    final_share: null,
    gate_delta: null,
    emission_enabled: false,
    ineligible_reason: "root",
  },
  {
    netuid: 11,
    emission_share: 0.05,
    weighted_share: 0.05,
    gated_share: 0.05,
    final_share: 0,
    gate_delta: 0,
    emission_enabled: false,
    ineligible_reason: null,
  },
  {
    netuid: 14,
    emission_share: 0.007,
    weighted_share: 0,
    gated_share: 0,
    final_share: 0,
    gate_delta: 0,
    emission_enabled: true,
    ineligible_reason: null,
  },
];

const pipelineName = (netuid: number) => `SN${netuid}`;

describe("verified emission samples", () => {
  const match = { name: "individual_shares_match_tao_channels", ok: true };
  const sample = (block: number, rank: number | null, checks = [match]) =>
    normalizeEmissionPipeline({
      chain_state: { block, emission_bar_rank: rank, emission_bar_quantile: 0.75 },
      verification: { verified: true, checks },
    });

  it("normalizes fractional exponents while keeping legacy and unset readings", () => {
    const exponent = (legacy: number | null, measured?: number | null) =>
      normalizeEmissionPipeline({
        chain_state: {
          emission_gate_exponent: legacy,
          emission_gate_exponent_value: measured,
        },
      }).chain_state.emission_gate_exponent;
    expect(exponent(null, 2.5)).toBe(2.5);
    expect(exponent(3, 0)).toBe(0);
    expect(exponent(3)).toBe(3);
    expect(exponent(null, null)).toBeNull();
  });

  it("withholds missing, failed and aggregate-only post-upgrade samples", () => {
    expect(verifiedPipeline(undefined)).toBeNull();
    expect(verifiedPipeline(normalizeEmissionPipeline({}))).toBeNull();
    expect(verifiedPipeline(sample(9_729_426, 48, []))).toBeNull();
    const failed = sample(9_729_426, 48, [{ ...match, ok: false }]);
    expect(verifiedPipeline(failed)).toBeNull();
    const legacy = sample(9_729_425, null, []);
    expect(verifiedPipeline(legacy)).toBe(legacy);
    const current = sample(9_729_426, 48);
    expect(verifiedPipeline(current)).toBe(current);
  });

  it("distinguishes an active rank, a measured zero and a missing rank", () => {
    expect(gateLabel(sample(9_729_426, 48))).toBe("Gate rank 48");
    expect(gateLabel(sample(9_729_426, 0))).toContain("Cumulative share 75");
    expect(gateLabel(sample(9_729_426, null))).toBe("Gate rule unavailable");
  });

  it("uses the pinned spec when the capture includes one", () => {
    const label = (spec_version: unknown) =>
      gateLabel(
        normalizeEmissionPipeline({
          chain_state: { spec_version, emission_bar_rank: 48, emission_flow_gate_enabled: true },
        }),
      );
    expect(label(508)).toBe("Gate rank 48");
    expect(label(509)).toContain("Flow gate on");
    expect(label(600)).toContain("Flow gate on");
  });

  it("uses the measured gate switches from Finney 509, preserving false and zero", () => {
    const label = (price: unknown, flow: unknown, maturity: unknown) =>
      gateLabel(
        normalizeEmissionPipeline({
          chain_state: {
            block: 9_750_433,
            emission_bar_rank: 48,
            emission_price_gate_enabled: price,
            emission_flow_gate_enabled: flow,
            emission_price_maturity_lambda: maturity,
          },
        }),
      );
    expect(label(false, true, 0)).toBe("Price gate off · Flow gate on · Maturity λ 0");
    expect(label(true, false, 1)).toBe("Price gate rank 48 · Flow gate off · Maturity λ 1");
    expect(label("false", 1, -1)).toBe("Price gate unavailable · Flow gate unavailable");
    expect(gateLabel(sample(9_751_811, 48))).toBe("Price gate unavailable · Flow gate unavailable");
  });
});

describe("pipelineRails", () => {
  it("ranks by the share a subnet is PAID, not the one it publishes", () => {
    // netuid 11 publishes 0.05 and is paid nothing; a rank on emission_share
    // would seat it third. Ranking on final_share drops it out entirely.
    const rails = pipelineRails(pipeline, pipelineName);
    expect(rails.map((r) => r.key)).toEqual(["sn-4", "sn-9"]);
    expect(rails[0]!.label).toBe("SN4");
    expect(rails[0]!.href).toBe("/subnets/4");
  });

  it("drops every subnet paid nothing rather than drawing a zero rail", () => {
    expect(pipelineRails(pipeline, pipelineName).some((r) => r.value === 0)).toBe(false);
  });

  it("carries all four stages, and signs the gate delta", () => {
    const [first, second] = pipelineRails(pipeline, pipelineName);
    expect(first!.detail.map((d) => d.key)).toEqual(["raw", "weighted", "gated", "delta"]);
    expect(first!.detail.find((d) => d.key === "delta")?.label).toBe("Price gate change");
    expect(first!.detail.find((d) => d.key === "delta")?.value).toBe("+5.000%");
    expect(second!.detail.find((d) => d.key === "delta")?.value).toBe("-2.500%");
  });

  it("renders an absent stage rather than printing NaN", () => {
    const rails = pipelineRails(
      [{ ...pipeline[0]!, weighted_share: null, gate_delta: null }],
      pipelineName,
    );
    expect(rails[0]!.detail.find((d) => d.key === "weighted")?.value).toBe("—");
    expect(rails[0]!.detail.find((d) => d.key === "delta")?.value).toBe("—");
  });

  it("honours the limit and survives an empty pipeline", () => {
    expect(pipelineRails(pipeline, pipelineName, 1)).toHaveLength(1);
    expect(pipelineRails([], pipelineName)).toEqual([]);
  });
});

describe("pipelineTally", () => {
  it("splits the unpaid into the three ways a subnet gets there", () => {
    expect(pipelineTally(pipeline)).toEqual({
      total: 5,
      paid: 2,
      unpaid: 3,
      ineligible: 1,
      disabled: 1,
      zeroWeighted: 1,
    });
  });

  it("counts disabled within the eligible set, never against the whole", () => {
    // The response's own aggregate nests these: an ineligible subnet with
    // emission_enabled false must not be counted twice, or the three routes
    // stop summing to `unpaid`.
    const t = pipelineTally([
      { ineligible_reason: "root", emission_enabled: false, final_share: null },
      { ineligible_reason: "never_emitted", emission_enabled: false, final_share: null },
    ]);
    expect(t.ineligible).toBe(2);
    expect(t.disabled).toBe(0);
    expect(t.ineligible + t.disabled + t.zeroWeighted).toBe(t.unpaid);
  });

  it("is all zeroes on an empty pipeline", () => {
    expect(pipelineTally([])).toEqual({
      total: 0,
      paid: 0,
      unpaid: 0,
      ineligible: 0,
      disabled: 0,
      zeroWeighted: 0,
    });
  });
});

describe("chain gamma", () => {
  const subnet = (netuid: number, overrides: Partial<ChainGammaSubnet> = {}): ChainGammaSubnet => ({
    netuid,
    enabled: false,
    price: "97823646570744514",
    emission: null,
    pending_emission: "0",
    unconverted_emission: "0",
    whitelisted: false,
    captured_at: "2026-12-01T12:01:16.953Z",
    ...overrides,
  });
  // Shapes measured on finney: SN19 on and whitelisted, SN22 on only, SN3
  // off but holding 7.6 alpha of pending gamma, SN1 untouched.
  const rows = [
    subnet(1),
    subnet(3, { pending_emission: "7599999924" }),
    subnet(19, { enabled: true, whitelisted: true }),
    subnet(22, { enabled: true }),
    subnet(40, { unconverted_emission: "5" }),
  ];

  it("lists the subnets gamma touches, including one holding pending gamma with its switch off", () => {
    expect(chainGammaRows(rows, "gamma").map((row) => row.netuid)).toEqual([3, 19, 22, 40]);
    expect(chainGammaRows(rows, "all").map((row) => row.netuid)).toEqual([1, 3, 19, 22, 40]);
    expect(gammaTouches(subnet(5, { pending_emission: null }))).toBe(false);
  });

  it("reads a flag the capture did not carry as unknown, never off", () => {
    expect(gammaFlag(true, "on", "off")).toBe("on");
    expect(gammaFlag(false, "on", "off")).toBe("off");
    expect(gammaFlag(null, "on", "off")).toBe("unknown");
  });

  it("declines before a capture is observed", () => {
    expect(chainGammaNote(undefined)).toBe("No gamma capture observed yet · chain-direct");
    expect(
      chainGammaNote({
        enabled: null,
        enabled_captured_at: null,
        subnet_count: null,
        captured_at: null,
        subnets: [],
      }),
    ).toBe("No gamma capture observed yet · chain-direct");
  });

  it("counts what the capture holds", () => {
    expect(
      chainGammaNote({
        enabled: true,
        enabled_captured_at: "2026-12-01T12:01:16.953Z",
        subnet_count: rows.length,
        captured_at: "2026-12-01T12:01:16.953Z",
        subnets: rows,
      }),
    ).toBe(
      "Gamma on chain-wide · 2 of 5 subnets enabled · 1 whitelisted for gamma emission · 1 holding pending gamma · chain-direct",
    );
    expect(
      chainGammaNote({
        enabled: null,
        enabled_captured_at: null,
        subnet_count: 1,
        captured_at: null,
        subnets: [subnet(1)],
      }),
    ).toMatch(/^Global gamma switch not captured · /);
  });
});

describe("gamma deposits", () => {
  const deposit = (balance: string, overrides: Partial<GammaDeposit> = {}): GammaDeposit => ({
    coldkey: "5EfNFhH2s9hJoVuK8qkQRx8bkpNncRifhbCHBFKs6qKqknak",
    hotkey: "5HmYnmUYT6qe3yFMg1Ad8WLLqDvnwtjYakXBpDvoRW1Qqzb8",
    netuid: 51,
    balance,
    spender: null,
    daily_cap: null,
    closed_at: null,
    captured_at: "2026-12-01T12:16:24.985Z",
    ...overrides,
  });

  it("sums balances exactly before reading them as dollars", () => {
    expect(gammaDepositsTotalUsd([])).toBeNull();
    expect(gammaDepositsTotalUsd([deposit("26033159877512"), deposit("1")])).toBeCloseTo(
      26_033.159_877_513,
      9,
    );
    // Two u64::MAX balances sum past u64::MAX, which no single reading holds.
    expect(
      gammaDepositsTotalUsd([deposit("18446744073709551615"), deposit("18446744073709551615")]),
    ).toBeCloseTo(36_893_488_147.419_1, 3);
  });

  it("keeps no cap apart from a measured zero cap", () => {
    expect(depositCapLabel(null)).toBe("No cap");
    expect(depositCapLabel("0")).toBe("$0");
    expect(depositCapLabel("5000000000")).toBe("$5");
  });

  it("calls a deposit open until a block closes it", () => {
    expect(depositClosedLabel(null)).toBe("Open");
    expect(depositClosedLabel(9_602_145)).toBe("Closed at #9,602,145");
  });

  it("declines before a capture is observed, and otherwise totals the deposits", () => {
    expect(gammaDepositsNote(undefined)).toBe(
      "No gamma deposit capture observed yet · chain-direct",
    );
    expect(gammaDepositsNote({ deposit_count: null, captured_at: null, deposits: [] })).toBe(
      "No gamma deposit capture observed yet · chain-direct",
    );
    expect(
      gammaDepositsNote({
        deposit_count: 2,
        captured_at: "2026-12-01T12:16:24.985Z",
        deposits: [deposit("26033159877512"), deposit("5000000000", { closed_at: 9_602_145 })],
      }),
    ).toBe(
      "2 deposits · $26,038.16 of gamma on deposit · 1 open · 10^9 gamma units are one US dollar · chain-direct",
    );
  });
});

describe("gamma spends", () => {
  it("reads an exact sum past u64 as dollars, and refuses what does not parse", () => {
    expect(gammaSumUsd("18446744073709551616")).toBeCloseTo(18_446_744_073.709_55, 3);
    expect(gammaSumUsd(null)).toBeNull();
    expect(gammaSumUsd("1.5")).toBeNull();
  });

  it("says the capture has not run, or what it observed", () => {
    expect(gammaSpendsNote(undefined)).toBe("No gamma spend capture observed yet · chain-direct");
    expect(
      gammaSpendsNote({
        observed_block: 9_602_200,
        captured_at: null,
        spend_count: 1,
        total_amount: "470528919670",
        spends: [],
      }),
    ).toBe("1 spend total · $470.53 of gamma spent · block 9,602,200 · chain-direct");
    expect(
      gammaSpendsNote({
        observed_block: 9_602_200,
        captured_at: null,
        spend_count: null,
        total_amount: "0",
        spends: [],
      }),
    ).toBe("0 spend totals · $0 of gamma spent · block 9,602,200 · chain-direct");
  });
});

describe("chain economics", () => {
  const sample = {
    block_number: 9_000_300,
    observed_at: "2026-12-01T00:00:00.000Z",
    values: {
      total_issuance: "11701121716981694",
      tao_weight: "18446744073709551615",
      moving_alpha: "0.5",
      total_stake: "-1",
      network_registration_cost: "157023008329",
    },
    basket_trading_enabled: true,
  };

  it("reads amounts as TAO and the weights as shares", () => {
    expect(chainEconomicsFacts(undefined)).toEqual([]);
    const facts = Object.fromEntries(
      chainEconomicsFacts(sample)
        .flat()
        .map((f) => [f.label, f.value]),
    );
    // The supply section on the same page states issuance and block emission.
    expect(facts).not.toHaveProperty("Issued");
    expect(facts).not.toHaveProperty("Block emission");
    expect(facts["Staked"]).toBe("—");
    expect(facts["TAO weight"]).toBe("100.00%");
    expect(facts["Moving alpha"]).toBe("50.00%");
    expect(facts["Root basket NAV"]).toBe("—");
    expect(facts["Registration cost"]).toBe("157.02τ");
    expect(facts["Basket trading"]).toBe("Enabled");
    const off = Object.fromEntries(
      chainEconomicsFacts({ ...sample, basket_trading_enabled: false })
        .flat()
        .map((f) => [f.label, f.value]),
    );
    expect(off["Basket trading"]).toBe("Disabled");
    const unknown = Object.fromEntries(
      chainEconomicsFacts({ ...sample, basket_trading_enabled: null })
        .flat()
        .map((f) => [f.label, f.value]),
    );
    expect(unknown["Basket trading"]).toBe("—");
  });

  it("says where the sample stands", () => {
    expect(chainEconomicsNote(null)).toBe("No economics sample held yet · chain-direct");
    expect(chainEconomicsNote(sample)).toBe("Sampled at block 9,000,300 · chain-direct");
  });
});
