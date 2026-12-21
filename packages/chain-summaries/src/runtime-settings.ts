import { callArgValue } from "./extrinsics";
import { fixed64, unsigned } from "./format";

type Summary = (args: unknown) => string | null;
type Setting = [call: string, event: string, label: string, render: Summary];

function blocks(field: string, allowZero = false): Summary {
  return (args) => {
    const n = unsigned(callArgValue(args, field));
    if (n === null || (!allowZero && n === 0n)) return null;
    return `${n.toLocaleString("en-US")} ${n === 1n ? "block" : "blocks"}`;
  };
}

function basisPoints(args: unknown): string | null {
  const n = unsigned(callArgValue(args, "value"));
  return n === null ? null : `${n} bps`;
}

function temperature(args: unknown): string | null {
  const n = fixed64(callArgValue(args, "value"));
  if (n === null || n === "0") return null;
  return `${n} ${n === "1" ? "rank" : "ranks"}`;
}

function priceGate(args: unknown): string | null {
  const enabled = callArgValue(args, "enabled");
  return typeof enabled === "boolean" ? (enabled ? "enabled" : "disabled") : null;
}

function removalMode(args: unknown): string | null {
  const mode = callArgValue(args, "mode");
  return mode === "Burn" || mode === "Recycle" ? mode : null;
}

// Register both sides together. The call records intent, and only the
// corresponding event confirms the applied setting. Two setters emit
// through SubtensorModule even though the calls belong to AdminUtils.
function buildSettings() {
  const settings: Setting[] = [
    [
      "staker_yield_half_life_blocks",
      "SubtensorModule.StakerYieldHalfLifeBlocksSet",
      "staker yield EMA half-life",
      blocks("blocks"),
    ],
    ["tao_removal_mode", "SubtensorModule.TaoRemovalModeSet", "TAO removal mode", removalMode],
    ["flow_decay_rate", "AdminUtils.FlowDecayRateSet", "flow decay time", blocks("blocks")],
    [
      "flow_maturity_rate",
      "AdminUtils.FlowMaturityRateSet",
      "liquid purchase maturity",
      blocks("value"),
    ],
    ["flow_cover_cap_bps", "AdminUtils.FlowCoverCapBpsSet", "flow cover cap", basisPoints],
    [
      "flow_short_min_hold",
      "AdminUtils.FlowShortMinHoldSet",
      "minimum short interest period",
      blocks("value", true),
    ],
    [
      "flow_pending_cover_bps",
      "AdminUtils.FlowPendingCoverBpsSet",
      "pending short cover weight",
      basisPoints,
    ],
    ["flow_burn_bonus_bps", "AdminUtils.FlowBurnBonusBpsSet", "flow burn bonus", basisPoints],
    [
      "flow_gate_temperature",
      "AdminUtils.FlowGateTemperatureSet",
      "flow gate temperature",
      temperature,
    ],
    [
      "flow_price_maturity_lambda",
      "AdminUtils.FlowPriceMaturityLambdaSet",
      "price maturity discount strength",
      (args) => fixed64(callArgValue(args, "value")),
    ],
    ["price_gate_enabled", "AdminUtils.PriceGateEnabledSet", "price gate", priceGate],
    ["flow_lock_bonus_bps", "AdminUtils.FlowLockBonusBpsSet", "flow lock bonus", basisPoints],
  ];

  const settingCalls: Record<string, Summary> = {};
  const settingEvents: Record<string, Summary> = {};
  for (const [call, event, label, render] of settings) {
    settingCalls[`AdminUtils.sudo_set_${call}`] = (args) => {
      const value = render(args);
      return value === null ? null : `Requested to set ${label} to ${value}.`;
    };
    settingEvents[event] = (args) => {
      const value = render(args);
      return value === null ? null : `${label[0].toUpperCase()}${label.slice(1)} set to ${value}.`;
    };
  }
  return { settingCalls, settingEvents };
}

// Keep the table and renderers out of clients that only import address
// or byte helpers from the shared package.
export const runtimeSettings = /* @__PURE__ */ buildSettings();
