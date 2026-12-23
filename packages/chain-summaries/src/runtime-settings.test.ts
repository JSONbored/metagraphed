import { describe, expect, it } from "vitest";
import { summarizeCall, summarizeEvent } from "./chain-summaries";

describe("runtime settings", () => {
  const cases: [string, string, string, unknown, string, unknown][] = [
    [
      "staker_yield_half_life_blocks",
      "SubtensorModule.StakerYieldHalfLifeBlocksSet",
      "blocks",
      50400,
      "staker yield EMA half-life to 50,400 blocks",
      0,
    ],
    [
      "tao_removal_mode",
      "SubtensorModule.TaoRemovalModeSet",
      "mode",
      "Recycle",
      "TAO removal mode to Recycle",
      "Other",
    ],
    [
      "flow_decay_rate",
      "AdminUtils.FlowDecayRateSet",
      "blocks",
      1,
      "flow decay time to 1 block",
      0,
    ],
    [
      "flow_maturity_rate",
      "AdminUtils.FlowMaturityRateSet",
      "value",
      240,
      "liquid purchase maturity to 240 blocks",
      null,
    ],
    [
      "flow_cover_cap_bps",
      "AdminUtils.FlowCoverCapBpsSet",
      "value",
      500,
      "flow cover cap to 500 bps",
      "1.5",
    ],
    [
      "flow_short_min_hold",
      "AdminUtils.FlowShortMinHoldSet",
      "value",
      0,
      "minimum short interest period to 0 blocks",
      -1,
    ],
    [
      "flow_pending_cover_bps",
      "AdminUtils.FlowPendingCoverBpsSet",
      "value",
      7,
      "pending short cover weight to 7 bps",
      Infinity,
    ],
    [
      "flow_burn_bonus_bps",
      "AdminUtils.FlowBurnBonusBpsSet",
      "value",
      0,
      "flow burn bonus to 0 bps",
      false,
    ],
    [
      "flow_gate_temperature",
      "AdminUtils.FlowGateTemperatureSet",
      "value",
      { bits: "27670116110564327424" },
      "flow gate temperature to 1.5 ranks",
      { bits: 0 },
    ],
    [
      "flow_price_maturity_lambda",
      "AdminUtils.FlowPriceMaturityLambdaSet",
      "value",
      { bits: "9223372036854775808" },
      "price maturity discount strength to 0.5",
      { bits: "340282366920938463463374607431768211456" },
    ],
    [
      "price_gate_enabled",
      "AdminUtils.PriceGateEnabledSet",
      "enabled",
      false,
      "price gate to disabled",
      "false",
    ],
    [
      "flow_lock_bonus_bps",
      "AdminUtils.FlowLockBonusBpsSet",
      "value",
      "18446744073709551615",
      "flow lock bonus to 18446744073709551615 bps",
      "18446744073709551616",
    ],
  ];

  it.each(cases)("pairs sudo_set_%s with %s", (key, event, field, value, setting, bad) => {
    const [pallet, method] = event.split(".");
    const call = (arg: unknown) =>
      summarizeCall("AdminUtils", `sudo_set_${key}`, [{ name: field, value: arg }]);
    expect(call(value)).toBe(`Requested to set ${setting}.`);
    const applied = setting[0].toUpperCase() + setting.slice(1).replace(" to ", " set to ");
    expect(summarizeEvent(pallet, method, { [field]: value })).toBe(`${applied}.`);
    expect(call(bad)).toBeNull();
    expect(summarizeEvent(pallet, method, { [field]: bad })).toBeNull();
    expect(summarizeEvent(pallet, method, {})).toBeNull();
  });

  // Runtime 601's fee setters, which emit no event.
  it.each<[string, string, unknown, string, unknown]>([
    [
      "weight_fee",
      "parts",
      50000,
      "transaction weight fee to 0.00005 rao per unit of ref time",
      -1,
    ],
    ["length_fee", "parts", 0, "transaction length fee to 0 rao per byte", 1000000001],
    [
      "minimum_fee_multiplier",
      "multiplier",
      "250000000000000000",
      "transaction fee multiplier to 0.25",
      null,
    ],
    ["default_swap_fee_rate", "rate", 33, "default swap fee to 0.0504% (33 of 65,535)", 65536],
    ["coldkey_swap_cost", "cost", 100000000, "coldkey swap cost to 0.1 τ", "1.5"],
    ["hotkey_swap_cost", "cost", 0, "per-subnet hotkey swap cost to 0 τ", undefined],
  ])("reports sudo_set_%s as a request", (key, field, value, setting, bad) => {
    const call = (arg: unknown) =>
      summarizeCall("AdminUtils", `sudo_set_${key}`, [{ name: field, value: arg }]);
    expect(call(value)).toBe(`Requested to set ${setting}.`);
    expect(call(bad)).toBeNull();
  });

  it("uses the runtime's fixed-point scale and distinguishes zero from missing data", () => {
    const gate = (value: unknown) =>
      summarizeEvent("AdminUtils", "FlowGateTemperatureSet", { value });
    expect(gate({ bits: "18446744073709551616" })).toBe("Flow gate temperature set to 1 rank.");
    expect(gate({ bits: 1 })).toBe(
      "Flow gate temperature set to 0.0000000000000000000542101086242752217003726400434970855712890625 ranks.",
    );
    expect(gate(1)).toBeNull();
    expect(gate({ bits: 2 ** 64 })).toBeNull();
    expect(summarizeEvent("AdminUtils", "FlowPriceMaturityLambdaSet", { value: { bits: 0 } })).toBe(
      "Price maturity discount strength set to 0.",
    );
    expect(summarizeEvent("AdminUtils", "PriceGateEnabledSet", { enabled: true })).toBe(
      "Price gate set to enabled.",
    );
    expect(summarizeEvent("SubtensorModule", "TaoRemovalModeSet", { mode: "Burn" })).toBe(
      "TAO removal mode set to Burn.",
    );
  });

  it("reports a wrapped flow gate request without inventing a confirmation", () => {
    const call = {
      call_module: "AdminUtils",
      call_function: "sudo_enable_flow_gate",
      call_args: {},
    };
    const request = "Requested activation of the credited flow gate.";
    expect(summarizeCall("Sudo", "sudo", { call })).toContain(request);
    expect(summarizeCall("AdminUtils", call.call_function, [])).toBe(request);
    for (const bad of [null, 1, { enabled: false }])
      expect(summarizeCall("AdminUtils", call.call_function, bad)).toBeNull();
    expect(summarizeEvent("AdminUtils", "FlowGateEnabledSet", {})).toBeNull();
  });
});
