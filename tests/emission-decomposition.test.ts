// The published decomposition (#8744), held against the SAME committed finney
// fixture #8749's harness uses.
//
// That is the point of this file. The surface and the harness must agree, or
// ADR 0023 decision 3 -- "a reconstructed field ships only while the harness
// holds it" -- is words. Both sides decode the same raw storage hex here, so a
// divergence fails a test instead of shipping.
import { describe, expect, it } from "vitest";
import fixture from "./fixtures/emission-pipeline.json" with { type: "json" };
import {
  buildEmissionDecomposition,
  taoToRao,
  EMISSION_FIELD_SOURCES,
  type DecompositionChainState,
  type EconomicsPipelineRow,
} from "../src/emission-decomposition.ts";
import {
  decodeLeU64,
  decodeLeU128,
  u64f64U128ToFloat,
  u96f32U128ToFloat,
} from "../src/network-parameters.ts";
import { DEFAULT_EMISSION_GATE_EXPONENT } from "../src/emission-pipeline.ts";

type HexMap = Record<string, string>;
const maps = fixture.maps as unknown as Record<string, HexMap>;
const values = fixture.values as unknown as Record<string, string | null>;
const at = (name: string, netuid: number): string | null =>
  maps[name]?.[String(netuid)] ?? null;

const NETUIDS = Array.from({ length: 128 }, (_, i) => i);

const RAO = (tao: number): string => tao.toFixed(9);

/** The fixture's raw hex, decoded into the artifact shape the surface reads. */
const fixtureRows: EconomicsPipelineRow[] = NETUIDS.map((netuid) => {
  const price = decodeLeU128(at("moving_price", netuid));
  const burned = decodeLeU128(at("miner_burned", netuid));
  const enabled = at("emission_enabled", netuid);
  const first = decodeLeU64(at("first_emission_block", netuid));
  const taoIn = decodeLeU64(at("tao_in_emission", netuid)) ?? 0n;
  const excess = decodeLeU64(at("excess_tao", netuid)) ?? 0n;
  return {
    netuid,
    // I96F32, matching the producers (#9224). The reconstruction normalizes
    // this into a share, so the scale cancels and every assertion below holds
    // either way -- which is exactly why the wrong scale survived so long.
    moving_price_pinned: price === null ? null : u96f32U128ToFloat(price),
    miner_burned_fraction: burned === null ? null : u96f32U128ToFloat(burned),
    // ABSENT MEANS ENABLED.
    emission_enabled: enabled === null ? true : enabled !== "0x00",
    subtoken_enabled: at("subtoken_enabled", netuid) === "0x01",
    registration_allowed_pinned: at("registration_allowed", netuid) === "0x01",
    first_emission_block: first === null ? null : Number(first),
    // Exact decimal strings, the way Postgres NUMERIC and the artifact hand
    // them over -- so the test exercises the string path, not just numbers.
    tao_in_emission_tao: RAO(Number(taoIn) / 1e9),
    excess_tao: RAO(Number(excess) / 1e9),
    alpha_in_emission: 0,
    alpha_out_emission: 1,
  };
});

const chainState: DecompositionChainState = {
  block: fixture.block_number,
  block_hash: fixture.block_hash,
  total_issuance_tao: Number(decodeLeU64(values.total_issuance)!) / 1e9,
  emission_gate_bar: u64f64U128ToFloat(decodeLeU128(values.emission_gate_bar)!),
  emission_bar_quantile: u64f64U128ToFloat(
    decodeLeU128(values.emission_bar_quantile)!,
  ),
  emission_gate_exponent:
    values.emission_gate_exponent === null
      ? null
      : Number(u64f64U128ToFloat(decodeLeU128(values.emission_gate_exponent)!)),
};

const result = buildEmissionDecomposition({
  subnets: fixtureRows,
  chainState,
});

describe("taoToRao", () => {
  it("is exact where a float multiply is not", () => {
    // 0.1 + 0.2 territory: `Number("0.123456789") * 1e9` is 123456788.99999999.
    expect(taoToRao("0.123456789")).toBe(123_456_789n);
    // Nine decimals IS rao precision -- exact, and past 2^53 in rao space,
    // which is where a float round-trip starts losing whole rao (#2921).
    expect(taoToRao("1234567.891234567")).toBe(1_234_567_891_234_567n);
    expect(taoToRao("1234567.891234")).toBe(1_234_567_891_234_000n);
    // A tenth decimal is finer than rao and is REJECTED, not truncated:
    // silently dropping it would lose precision invisibly, which is the exact
    // failure this function exists to prevent.
    expect(taoToRao("0.1234567891")).toBe(null);
    expect(taoToRao("0")).toBe(0n);
    expect(taoToRao("21000000")).toBe(21_000_000_000_000_000n);
  });

  it("accepts numbers via their exact rao rendering", () => {
    expect(taoToRao(0.123456789)).toBe(123_456_789n);
    expect(taoToRao(0)).toBe(0n);
  });

  it("rejects anything that is not a non-negative decimal", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "abc",
      "-1",
      "1e9",
      "0x10",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      {},
      [],
    ]) {
      expect(taoToRao(bad)).toBe(null);
    }
  });
});

describe("the decomposition against the committed finney fixture", () => {
  it("verifies -- every identity holds on the rows being served", () => {
    // ADR 0023 decision 3. If this ever goes false on the fixture, the surface
    // is serving something it cannot defend and the test says so first.
    expect(result.verification.verified).toBe(true);
    expect(result.verification.checks.length).toBeGreaterThanOrEqual(4);
    for (const check of result.verification.checks) {
      expect(check.ok, `${check.name}: ${check.detail}`).toBe(true);
    }
  });

  it("sums final_share to 1", () => {
    expect(result.aggregate.total_final_share).toBeCloseTo(1, 9);
  });

  it("reproduces the network split", () => {
    // The number #8744 exists to publish. Roughly a third pool injection.
    expect(result.aggregate.liquidity_fraction).toBeGreaterThan(0.2);
    expect(result.aggregate.liquidity_fraction).toBeLessThan(0.5);
    expect(result.aggregate.tao_total).toBeCloseTo(
      result.aggregate.tao_in_emission + result.aggregate.excess_tao,
      9,
    );
  });

  it("derives block emission past the first halving", () => {
    expect(result.block_emission_halvings).toBe(1);
    expect(result.block_emission_tao).toBeCloseTo(0.5, 9);
  });

  it("excludes root and counts the disabled", () => {
    const root = result.subnets.find((s) => s.netuid === 0)!;
    expect(root.ineligible_reason).toBe("root");
    expect(root.emission_share).toBe(null);
    expect(result.aggregate.disabled_count).toBeGreaterThan(0);
    expect(result.aggregate.eligible_count).toBeGreaterThan(0);
  });

  // The finding #8744 needs and cannot infer: a deeply gated but ENABLED
  // subnet and a disabled one both read final_share = 0.
  it("keeps emission_enabled distinguishable from a zero final share", () => {
    const zeroed = result.subnets.filter(
      (s) => s.ineligible_reason === null && s.final_share === 0,
    );
    expect(zeroed.length).toBeGreaterThan(0);
    // The flag is published because it cannot be derived from the share.
    for (const subnet of zeroed) {
      expect(typeof subnet.emission_enabled).toBe("boolean");
    }
  });

  it("labels every reconstructed field as ours, not the chain's", () => {
    expect(EMISSION_FIELD_SOURCES.emission_share).toEqual({
      kind: "reconstructed",
      storage: null,
    });
    expect(EMISSION_FIELD_SOURCES.moving_price).toEqual({
      kind: "measured",
      storage: "SubtensorModule.SubnetMovingPrice",
    });
    expect(EMISSION_FIELD_SOURCES.final_share.kind).toBe("reconstructed");
    expect(EMISSION_FIELD_SOURCES.liquidity_fraction.kind).toBe(
      "reconstructed",
    );
    // And every measurement names the storage item behind it.
    expect(EMISSION_FIELD_SOURCES.tao_in_emission.storage).toBe(
      "SubtensorModule.SubnetTaoInEmission",
    );
    expect(EMISSION_FIELD_SOURCES.excess_tao.storage).toBe(
      "SubtensorModule.SubnetExcessTao",
    );
  });

  it("switches after activation and rejects a balanced misallocation", () => {
    function replay(block: number, payout: number) {
      return buildEmissionDecomposition({
        chainState: {
          ...chainState,
          block,
          emission_bar_rank: 48,
          emission_bar_quantile: null,
          emission_gate_bar: 0.5,
        },
        subnets: [95, 139].map((netuid, i) => ({
          netuid,
          moving_price_pinned: 1,
          first_emission_block: 1,
          subtoken_enabled: true,
          registration_allowed_pinned: true,
          miner_burned_fraction: i === 0 ? 1 : 0,
          tao_in_emission_tao: i === 0 ? payout : 0.5 - payout,
          excess_tao: 0,
        })),
      });
    }
    const before = replay(9_729_425, 0);
    expect(before.subnets[0].weighted_share).toBe(0);
    expect(before.verification.verified).toBe(true);
    const after = replay(9_729_426, 0.25);
    expect(after.subnets[0].miner_burned).toBe(1);
    expect(after.subnets[0].weighted_share).toBe(0.5);
    expect(after.subnets[0].final_share).toBe(0.5);
    expect(after.verification.verified).toBe(true);
    const drift = replay(9_729_612, 0.24);
    expect(drift.verification.verified).toBe(false);
    const failed = drift.verification.checks.filter((c) => !c.ok);
    expect(failed.map((c) => c.name)).toEqual([
      "individual_shares_match_tao_channels",
    ]);
  });

  it("normalizes a measured price using the other eligible prices", () => {
    const row = (
      netuid: number,
      movingPrice: number,
    ): EconomicsPipelineRow => ({
      netuid,
      moving_price_pinned: movingPrice,
      first_emission_block: 1,
      subtoken_enabled: true,
      registration_allowed_pinned: true,
    });
    const measured = row(1, 1);
    const balanced = buildEmissionDecomposition({
      subnets: [measured, row(2, 1)],
      chainState,
    });
    const changed = buildEmissionDecomposition({
      subnets: [measured, row(2, 3)],
      chainState,
    });
    expect(measured.moving_price_pinned).toBe(1);
    expect(balanced.subnets[0].emission_share).toBe(0.5);
    expect(changed.subnets[0].emission_share).toBe(0.25);
    expect(EMISSION_FIELD_SOURCES.emission_share).toEqual({
      kind: "reconstructed",
      storage: null,
    });
  });

  it("carries the pinned block through to the response", () => {
    expect(result.chain_state.block).toBe(fixture.block_number);
    expect(result.chain_state.block_hash).toBe(fixture.block_hash);
  });
});

describe("degraded and edge inputs", () => {
  const base = chainState;

  it("reports drift instead of serving when issuance is unusable", () => {
    const broken = buildEmissionDecomposition({
      subnets: fixtureRows,
      chainState: { ...base, total_issuance_tao: Number.NaN },
    });
    expect(broken.verification.verified).toBe(false);
    expect(broken.block_emission_tao).toBe(null);
    expect(broken.verification.checks[0].name).toBe("block_emission_derivable");
  });

  it("treats an unset exponent as the runtime default, never zero", () => {
    // h = 0 would make the Hill gate exactly 0.5 for every subnet, which is a
    // different pipeline, not a missing value.
    const unset = buildEmissionDecomposition({
      subnets: fixtureRows,
      chainState: { ...base, emission_gate_exponent: null },
    });
    const explicit = buildEmissionDecomposition({
      subnets: fixtureRows,
      chainState: {
        ...base,
        emission_gate_exponent: DEFAULT_EMISSION_GATE_EXPONENT,
      },
    });
    expect(unset.aggregate.total_final_share).toBeCloseTo(
      explicit.aggregate.total_final_share,
      12,
    );
    const zeroed = buildEmissionDecomposition({
      subnets: fixtureRows,
      chainState: { ...base, emission_gate_exponent: 0 },
    });
    const netuid = fixtureRows[1].netuid;
    expect(
      zeroed.subnets.find((s) => s.netuid === netuid)!.gated_share,
    ).not.toBe(unset.subnets.find((s) => s.netuid === netuid)!.gated_share);
  });

  it("uses the measured exponent before the legacy integer, including zero", () => {
    function shares(legacy: number | null, measured?: number | null) {
      return buildEmissionDecomposition({
        subnets: fixtureRows,
        chainState: {
          ...base,
          emission_gate_exponent: legacy,
          emission_gate_exponent_value: measured,
        },
      }).subnets.map((row) => row.gated_share);
    }
    expect(shares(null, 2.5)).toEqual(shares(2.5));
    expect(shares(null, 2.5)).not.toEqual(shares(null));
    expect(shares(3, 0)).toEqual(shares(0));
    expect(shares(null, null)).toEqual(shares(DEFAULT_EMISSION_GATE_EXPONENT));
  });

  it("nulls a subnet's totals when a channel was not captured", () => {
    const partial = buildEmissionDecomposition({
      subnets: [
        { ...fixtureRows[1], tao_in_emission_tao: null },
        { ...fixtureRows[2], excess_tao: null },
      ],
      chainState: base,
    });
    for (const subnet of partial.subnets) {
      expect(subnet.tao_total).toBe(null);
      expect(subnet.liquidity_fraction).toBe(null);
    }
  });

  it("returns null rather than NaN for a zero-intake subnet", () => {
    const zero = buildEmissionDecomposition({
      subnets: [
        {
          ...fixtureRows[1],
          tao_in_emission_tao: "0.000000000",
          excess_tao: "0.000000000",
        },
      ],
      chainState: base,
    });
    expect(zero.subnets[0].tao_total).toBe(0);
    expect(zero.subnets[0].liquidity_fraction).toBe(null);
    expect(zero.aggregate.liquidity_fraction).toBe(null);
  });

  it("treats an absent emission_enabled as enabled", () => {
    const absent = buildEmissionDecomposition({
      subnets: [{ ...fixtureRows[1], emission_enabled: null }],
      chainState: base,
    });
    expect(absent.subnets[0].emission_enabled).toBe(true);
  });

  it("handles an empty subnet set without dividing by zero", () => {
    const empty = buildEmissionDecomposition({ subnets: [], chainState: base });
    expect(empty.subnets).toEqual([]);
    expect(empty.aggregate.eligible_count).toBe(0);
    expect(empty.aggregate.liquidity_fraction).toBe(null);
    expect(empty.aggregate.total_final_share).toBe(0);
  });

  // Every one of these is "the storage read did not come back", which is a
  // different state from the value being false or zero -- and each defaults
  // the safe way: not eligible, and no quantile claimed.
  it("treats absent stage-0 flags and an absent quantile as not-captured", () => {
    const decomposed = buildEmissionDecomposition({
      subnets: [
        {
          ...fixtureRows[1],
          subtoken_enabled: null,
          registration_allowed_pinned: null,
        },
      ],
      chainState: { ...base, emission_bar_quantile: null },
    });
    // Absent subtoken_enabled fails stage 0 first -- it is checked before
    // registration_allowed, so that is the reason reported.
    expect(decomposed.subnets[0].ineligible_reason).toBe("subtoken_disabled");
    expect(decomposed.subnets[0].emission_share).toBe(null);
    expect(decomposed.aggregate.eligible_count).toBe(0);

    const closed = buildEmissionDecomposition({
      subnets: [
        {
          ...fixtureRows[1],
          subtoken_enabled: true,
          registration_allowed_pinned: null,
        },
      ],
      chainState: { ...base, emission_bar_quantile: null },
    });
    expect(closed.subnets[0].ineligible_reason).toBe("registration_closed");
  });

  it("disables the gate outright when the bar is unset", () => {
    // apply_emission_gate's own `if theta <= zero { return; }`.
    const ungated = buildEmissionDecomposition({
      subnets: fixtureRows,
      chainState: { ...base, emission_gate_bar: null },
    });
    for (const subnet of ungated.subnets) {
      if (subnet.ineligible_reason !== null) continue;
      expect(subnet.distance_to_bar).toBe(null);
      expect(subnet.gated_share).toBeCloseTo(subnet.weighted_share!, 12);
    }
  });
});

describe("Finney 600 maturity price and gate switches in the decomposition", () => {
  const rows: EconomicsPipelineRow[] = [
    {
      netuid: 1,
      moving_price_pinned: 10,
      emission_effective_price: 20,
      miner_burned_fraction: 0,
      emission_enabled: true,
      subtoken_enabled: true,
      registration_allowed_pinned: true,
      first_emission_block: 1,
      tao_in_emission_tao: "0.100000000",
      excess_tao: "0",
    },
    {
      netuid: 2,
      moving_price_pinned: 10,
      emission_effective_price: 80,
      emission_flow_gate_multiplier: 1,
      miner_burned_fraction: 0,
      emission_enabled: true,
      subtoken_enabled: true,
      registration_allowed_pinned: true,
      first_emission_block: 1,
      tao_in_emission_tao: "0.400000000",
      excess_tao: "0",
    },
  ];
  const base: DecompositionChainState = {
    block: 9_760_000,
    block_hash: "0x" + "12".repeat(32),
    total_issuance_tao: 11_189_382.031409947,
    emission_gate_bar: 0,
    emission_bar_quantile: 0.75,
    emission_bar_rank: 0,
    emission_gate_exponent: 3,
    emission_price_gate_enabled: true,
    emission_flow_gate_enabled: false,
    emission_price_maturity_lambda: 1,
  };

  it("uses effective prices for stage 1 and verifies the observed shares", () => {
    const data = buildEmissionDecomposition({
      subnets: rows,
      chainState: base,
    });
    expect(data.subnets.map((row) => row.moving_price)).toEqual([10, 10]);
    expect(data.subnets[0]!.emission_share).toBeCloseTo(0.2, 12);
    expect(data.subnets[1]!.emission_share).toBeCloseTo(0.8, 12);
    expect(data.subnets[0]!.final_share).toBeCloseTo(0.2, 12);
    expect(data.verification.verified).toBe(true);
  });

  it("keeps a missing or zero moving price null even with an effective price", () => {
    const data = buildEmissionDecomposition({
      subnets: [
        { ...rows[0]!, moving_price_pinned: null },
        { ...rows[1]!, moving_price_pinned: 0 },
      ],
      chainState: base,
    });
    expect(data.subnets.map((row) => row.moving_price)).toEqual([null, null]);
  });

  it("applies stream flow multipliers when the flow gate is enabled and price gate off", () => {
    const data = buildEmissionDecomposition({
      subnets: [
        rows[0]!,
        {
          ...rows[1]!,
          emission_flow_gate_multiplier: 1,
        },
      ].map((row, i) => ({
        ...row,
        ...(i === 0 ? { emission_flow_gate_multiplier: 2 } : {}),
      })),
      chainState: {
        ...base,
        emission_price_gate_enabled: false,
        emission_flow_gate_enabled: true,
      },
    });
    expect(data.subnets[0]!.final_share).toBeCloseTo(1 / 3, 12);
    expect(data.subnets[1]!.final_share).toBeCloseTo(2 / 3, 12);
  });
});
