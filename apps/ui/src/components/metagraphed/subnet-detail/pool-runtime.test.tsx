import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { normalizeEmissionPipeline } from "@/lib/metagraphed/queries";
import { verifiedPipeline } from "../chain-hub/chain-hub-logic";
import { PoolRuntime } from "./pool-runtime";

const flow = {
  flow_rank: 18,
  net_rao: "-1500000000",
  unmatured_rao: "0.125",
  credited_rao: "-1500000000.125",
};
const gate = {
  flow_rank: 18,
  raw_price_tao: "0.05",
  unmatured_rao: "0.0625",
  initial_funding_rao: "9007199254740993.5",
  effective_price_tao: "0.04",
  price_gate_multiplier: "0.25",
  flow_gate_multiplier: "1",
  final_weight: "0.0125",
};

function render(
  state: Record<string, unknown> = {},
  row: Record<string, unknown> = {},
  verified = true,
  pending = false,
) {
  const pipeline = verifiedPipeline(
    normalizeEmissionPipeline({
      verification: {
        verified,
        checks: [{ name: "individual_shares_match_tao_channels", ok: true }],
      },
      chain_state: {
        block: 9769348,
        block_hash: "0x" + "a".repeat(64),
        spec_version: 600,
        staker_yield_half_life_blocks: "50400",
        staker_yield_half_life_defaulted: true,
        emission_price_gate_enabled: true,
        emission_flow_gate_enabled: false,
        ...state,
      },
      subnets: [{ netuid: 19, credited_flow: flow, emission_gate: gate, ...row }],
    }),
  );
  return renderToStaticMarkup(
    <PoolRuntime pipeline={pipeline} subnet={pipeline?.subnets[0]} pending={pending} />,
  );
}

describe("subnet pool runtime readings", () => {
  it("keeps the measured rank even with the flow gate disabled and exposes exact values", () => {
    const html = render();
    for (const label of [
      "9,769,348",
      "50,400 blocks (runtime default)",
      "−1.50τ",
      ">18<",
      "1.25%",
      "Flow gate off",
      "square root",
      "-1500000000.125",
      "9007199254740993.5",
      ">0.0625<",
      ">0.125<",
    ]) {
      expect(html).toContain(label);
    }
  });

  it("distinguishes unranked, disabled, zero and unknown", () => {
    const html = render(
      {
        spec_version: 509,
        emission_flow_gate_enabled: null,
        staker_yield_half_life_defaulted: false,
      },
      {
        credited_flow: {
          ...flow,
          flow_rank: 0,
          net_rao: "0",
          credited_rao: "0",
          unmatured_rao: "0",
        },
        emission_gate: { ...gate, flow_rank: 0, final_weight: "0" },
      },
    );
    expect(html).toContain("Unranked");
    expect(html).toContain("Flow gate unavailable");
    expect(html).toContain("50,400 blocks (explicit setting)");
    expect(html).toContain("ranks credited flow directly");
    expect(html).toContain(">0%<");
    expect(html).not.toContain("square root");
  });

  it("withholds unverified, unpinned and unsupported readings", () => {
    expect(render({ spec_version: 507 })).toBe("");
    const earlier = render({ spec_version: 508, staker_yield_half_life_blocks: "0" });
    expect(earlier).toContain("half-life was unavailable");
    expect(earlier).not.toContain("Flow rank");
    expect(render({}, {}, true, true)).toContain("Loading yield");
    for (const html of [render({ block_hash: "0x00" }), render({}, {}, false)]) {
      expect(html).toContain("readings unavailable");
      expect(html).not.toContain("50,400");
      expect(html).not.toContain("Flow rank");
    }
  });

  it("isolates incomplete readings and never chooses between contradictory ranks", () => {
    const withoutFlow = render({}, { credited_flow: { ...flow, net_rao: "n/a" } });
    expect(withoutFlow).toContain("Credited flow unavailable");
    expect(withoutFlow).toContain("1.25%");
    const withoutGate = render({}, { emission_gate: { ...gate, final_weight: 0 } });
    expect(withoutGate).toContain("Gate readings unavailable");
    expect(withoutGate).toContain("−1.50τ");
    const conflict = render({}, { emission_gate: { ...gate, flow_rank: 9 } });
    expect(conflict).toContain("disagree on rank");
    expect(conflict).not.toContain(">18<");
    expect(conflict).not.toContain(">9<");
  });
});
