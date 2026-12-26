'use strict';

// src/extrinsics.ts
function isDecodedCall(value) {
  return !!value && typeof value === "object" && !Array.isArray(value) && typeof value.call_module === "string" && typeof value.call_function === "string";
}
function normalizeIndexerRsCall(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const outer = value;
  if (typeof outer.name !== "string") return null;
  if (!Array.isArray(outer.values) || outer.values.length !== 1) return null;
  const inner = outer.values[0];
  if (!inner || typeof inner !== "object" || Array.isArray(inner)) return null;
  const innerName = inner.name;
  if (typeof innerName !== "string") return null;
  return {
    call_module: outer.name,
    call_function: innerName,
    call_args: inner.values
  };
}
function asDecodedCall(value) {
  if (isDecodedCall(value)) return value;
  return normalizeIndexerRsCall(value);
}
function callArgValue(callArgs, name) {
  if (Array.isArray(callArgs)) {
    return callArgs.find(
      (a) => a?.name === name
    )?.value;
  }
  if (callArgs && typeof callArgs === "object") {
    return callArgs[name];
  }
  return void 0;
}

// src/ss58.ts
var BLAKE2B_IV32 = new Uint32Array([
  4089235720,
  1779033703,
  2227873595,
  3144134277,
  4271175723,
  1013904242,
  1595750129,
  2773480762,
  2917565137,
  1359893119,
  725511199,
  2600822924,
  4215389547,
  528734635,
  327033209,
  1541459225
]);
var SIGMA8 = [
  0,
  1,
  2,
  3,
  4,
  5,
  6,
  7,
  8,
  9,
  10,
  11,
  12,
  13,
  14,
  15,
  14,
  10,
  4,
  8,
  9,
  15,
  13,
  6,
  1,
  12,
  0,
  2,
  11,
  7,
  5,
  3,
  11,
  8,
  12,
  0,
  5,
  2,
  15,
  13,
  10,
  14,
  3,
  6,
  7,
  1,
  9,
  4,
  7,
  9,
  3,
  1,
  13,
  12,
  11,
  14,
  2,
  6,
  5,
  10,
  4,
  0,
  15,
  8,
  9,
  0,
  5,
  7,
  2,
  4,
  10,
  15,
  14,
  1,
  11,
  12,
  6,
  8,
  3,
  13,
  2,
  12,
  6,
  10,
  0,
  11,
  8,
  3,
  4,
  13,
  7,
  5,
  15,
  14,
  1,
  9,
  12,
  5,
  1,
  15,
  14,
  13,
  4,
  10,
  0,
  7,
  6,
  3,
  9,
  2,
  8,
  11,
  13,
  11,
  7,
  14,
  12,
  1,
  3,
  9,
  5,
  0,
  15,
  4,
  8,
  6,
  2,
  10,
  6,
  15,
  14,
  9,
  11,
  3,
  0,
  8,
  12,
  2,
  13,
  7,
  1,
  4,
  10,
  5,
  10,
  2,
  8,
  4,
  7,
  6,
  1,
  5,
  15,
  11,
  9,
  14,
  3,
  12,
  13,
  0,
  0,
  1,
  2,
  3,
  4,
  5,
  6,
  7,
  8,
  9,
  10,
  11,
  12,
  13,
  14,
  15,
  14,
  10,
  4,
  8,
  9,
  15,
  13,
  6,
  1,
  12,
  0,
  2,
  11,
  7,
  5,
  3
];
var SIGMA82 = new Uint8Array(SIGMA8.map((x) => x * 2));
var v = new Uint32Array(32);
var m = new Uint32Array(32);
function add64aa(a, b) {
  const lo = v[a] + v[b];
  let hi = v[a + 1] + v[b + 1];
  if (lo >= 4294967296) hi++;
  v[a] = lo;
  v[a + 1] = hi;
}
function add64ac(a, b0, b1) {
  let lo = v[a] + b0;
  if (b0 < 0) lo += 4294967296;
  let hi = v[a + 1] + b1;
  if (lo >= 4294967296) hi++;
  v[a] = lo >>> 0;
  v[a + 1] = hi >>> 0;
}
function get32(arr, i) {
  return (arr[i] ^ arr[i + 1] << 8 ^ arr[i + 2] << 16 ^ arr[i + 3] << 24) >>> 0;
}
function mix(a, b, c, d, ix, iy) {
  const x0 = m[ix];
  const x1 = m[ix + 1];
  const y0 = m[iy];
  const y1 = m[iy + 1];
  add64aa(a, b);
  add64ac(a, x0, x1);
  let xor0 = v[d] ^ v[a];
  let xor1 = v[d + 1] ^ v[a + 1];
  v[d] = xor1;
  v[d + 1] = xor0;
  add64aa(c, d);
  xor0 = v[b] ^ v[c];
  xor1 = v[b + 1] ^ v[c + 1];
  v[b] = xor0 >>> 24 ^ xor1 << 8;
  v[b + 1] = xor1 >>> 24 ^ xor0 << 8;
  add64aa(a, b);
  add64ac(a, y0, y1);
  xor0 = v[d] ^ v[a];
  xor1 = v[d + 1] ^ v[a + 1];
  v[d] = xor0 >>> 16 ^ xor1 << 16;
  v[d + 1] = xor1 >>> 16 ^ xor0 << 16;
  add64aa(c, d);
  xor0 = v[b] ^ v[c];
  xor1 = v[b + 1] ^ v[c + 1];
  v[b] = xor1 >>> 31 ^ xor0 << 1;
  v[b + 1] = xor0 >>> 31 ^ xor1 << 1;
}
function compress(ctx, last) {
  for (let i = 0; i < 16; i++) {
    v[i] = ctx.h[i];
    v[i + 16] = BLAKE2B_IV32[i];
  }
  v[24] = (v[24] ^ ctx.t) >>> 0;
  v[25] = (v[25] ^ ctx.t / 4294967296) >>> 0;
  if (last) {
    v[28] = ~v[28];
    v[29] = ~v[29];
  }
  for (let i = 0; i < 32; i++) m[i] = get32(ctx.b, 4 * i);
  for (let i = 0; i < 12; i++) {
    const o = i * 16;
    mix(0, 8, 16, 24, SIGMA82[o + 0], SIGMA82[o + 1]);
    mix(2, 10, 18, 26, SIGMA82[o + 2], SIGMA82[o + 3]);
    mix(4, 12, 20, 28, SIGMA82[o + 4], SIGMA82[o + 5]);
    mix(6, 14, 22, 30, SIGMA82[o + 6], SIGMA82[o + 7]);
    mix(0, 10, 20, 30, SIGMA82[o + 8], SIGMA82[o + 9]);
    mix(2, 12, 22, 24, SIGMA82[o + 10], SIGMA82[o + 11]);
    mix(4, 14, 16, 26, SIGMA82[o + 12], SIGMA82[o + 13]);
    mix(6, 8, 18, 28, SIGMA82[o + 14], SIGMA82[o + 15]);
  }
  for (let i = 0; i < 16; i++) ctx.h[i] = (ctx.h[i] ^ v[i] ^ v[i + 16]) >>> 0;
}
function blake2b(input, outlen = 64) {
  const ctx = {
    b: new Uint8Array(128),
    h: new Uint32Array(BLAKE2B_IV32),
    t: 0,
    c: 0
  };
  ctx.h[0] = (ctx.h[0] ^ 16842752 ^ outlen) >>> 0;
  for (let i = 0; i < input.length; i++) {
    if (ctx.c === 128) {
      ctx.t += ctx.c;
      compress(ctx, false);
      ctx.c = 0;
    }
    ctx.b[ctx.c++] = input[i];
  }
  ctx.t += ctx.c;
  while (ctx.c < 128) ctx.b[ctx.c++] = 0;
  compress(ctx, true);
  const out = new Uint8Array(outlen);
  for (let i = 0; i < outlen; i++) out[i] = ctx.h[i >> 2] >> 8 * (i & 3) & 255;
  return out;
}
var BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Encode(bytes) {
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += digits[i] << 8;
      digits[i] = carry % 58;
      carry = carry / 58 | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = carry / 58 | 0;
    }
  }
  let leadingZeros = 0;
  for (const byte of bytes) {
    if (byte === 0) leadingZeros++;
    else break;
  }
  let out = "1".repeat(leadingZeros);
  for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]];
  return out;
}
function base58Decode(input) {
  const bytes = [0];
  for (const char of input) {
    const value = BASE58_ALPHABET.indexOf(char);
    if (value === -1) return null;
    let carry = value;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 255;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 255);
      carry >>= 8;
    }
  }
  let leadingZeros = 0;
  for (const char of input) {
    if (char === "1") leadingZeros++;
    else break;
  }
  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[leadingZeros + bytes.length - 1 - i] = bytes[i];
  return out;
}
var SS58_PREFIX = new TextEncoder().encode("SS58PRE");
var DEFAULT_SS58_FORMAT = 42;
function encodeSs58(pubkey, format = DEFAULT_SS58_FORMAT) {
  if (pubkey.length !== 32) return null;
  const payload = new Uint8Array(1 + pubkey.length);
  payload[0] = format;
  payload.set(pubkey, 1);
  const input = new Uint8Array(SS58_PREFIX.length + payload.length);
  input.set(SS58_PREFIX);
  input.set(payload, SS58_PREFIX.length);
  const checksum = blake2b(input, 64);
  const full = new Uint8Array(payload.length + 2);
  full.set(payload);
  full.set(checksum.slice(0, 2), payload.length);
  return base58Encode(full);
}
function decodeSs58(address) {
  const bytes = base58Decode(address.trim());
  if (!bytes || bytes.length < 3) return null;
  const first = bytes[0];
  if (first >= 128) return null;
  if (first > 63) {
    return {
      valid: false,
      format: -1,
      pubkey: null,
      checksumValid: false,
      extendedFormat: true
    };
  }
  if (bytes.length !== 35) return null;
  const format = first;
  const payload = bytes.slice(0, 33);
  const checksum = bytes.slice(33, 35);
  const input = new Uint8Array(SS58_PREFIX.length + payload.length);
  input.set(SS58_PREFIX);
  input.set(payload, SS58_PREFIX.length);
  const expectedChecksum = blake2b(input, 64);
  const checksumValid = checksum[0] === expectedChecksum[0] && checksum[1] === expectedChecksum[1];
  return {
    valid: checksumValid,
    format,
    pubkey: checksumValid ? payload.slice(1) : null,
    checksumValid,
    extendedFormat: false
  };
}

// src/chain-event-args.ts
var ACCOUNT_KEYS = /* @__PURE__ */ new Set([
  "who",
  "account",
  "account_id",
  "accountid",
  "coldkey",
  "hotkey",
  "from",
  "to",
  "dest",
  "destination",
  "source",
  "delegate",
  "nominator",
  "owner",
  "target",
  "validator",
  "address"
]);
function isByteArray(v2, len) {
  return Array.isArray(v2) && v2.length === len && v2.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255);
}
function toHex(bytes) {
  return "0x" + bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}
function decode(value, keyHint) {
  if (isByteArray(value, 32)) {
    if (keyHint && ACCOUNT_KEYS.has(keyHint.toLowerCase())) {
      return encodeSs58(Uint8Array.from(value)) ?? toHex(value);
    }
    return toHex(value);
  }
  if (Array.isArray(value)) return value.map((item) => decode(item, keyHint));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, val] of Object.entries(value))
      out[k] = decode(val, k);
    return out;
  }
  return value;
}
function decodeChainEventArgs(args) {
  return decode(args, void 0);
}
function formatChainEventArgs(args) {
  if (args == null) return "\u2014";
  try {
    return JSON.stringify(decodeChainEventArgs(args)) ?? "\u2014";
  } catch {
    return "[Unserializable value]";
  }
}

// src/chain-event-summary.ts
var RAO_PER_TAO = 1e9;
var FROM_KEYS = ["from", "source", "who", "account", "coldkey", "hotkey", "sender"];
var TO_KEYS = ["to", "dest", "destination", "target", "delegate", "validator", "recipient"];
var AMOUNT_KEYS = [
  "amount",
  "amount_tao",
  "value",
  "stake",
  "actual_fee",
  "fee",
  "tip",
  "balance"
];
var NOISE_EVENTS = /* @__PURE__ */ new Set([
  "System.ExtrinsicSuccess",
  "System.ExtrinsicFailed",
  "TransactionPayment.TransactionFeePaid"
]);
function isNoiseEvent(pallet, method) {
  if (!pallet || !method) return false;
  return NOISE_EVENTS.has(`${pallet}.${method}`);
}
function unwrap(value) {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}
function asRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function pick(args, keys) {
  const lower = new Map(Object.entries(args).map(([k, v2]) => [k.toLowerCase(), v2]));
  for (const key of keys) {
    if (lower.has(key)) {
      const value = unwrap(lower.get(key));
      if (value != null) return value;
    }
  }
  return void 0;
}
function asAddress(value) {
  return typeof value === "string" && value.length > 40 && !value.startsWith("0x") ? value : null;
}
function asNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}
function summarizeChainEvent(args) {
  const decoded = asRecord(decodeChainEventArgs(args));
  if (!decoded) return { amountTao: null, from: null, to: null, netuid: null };
  const rawAmount = asNumber(pick(decoded, AMOUNT_KEYS));
  const netuid = asNumber(pick(decoded, ["netuid", "net_uid", "subnet"]));
  const from = asAddress(pick(decoded, FROM_KEYS));
  const to = asAddress(pick(decoded, TO_KEYS));
  return {
    amountTao: rawAmount == null ? null : rawAmount / RAO_PER_TAO,
    from,
    // A single-account event (e.g. Commitments.Commitment's `who`) must not
    // render the same address as both sides of a transfer.
    to: to && to !== from ? to : null,
    netuid: netuid == null ? null : Math.trunc(netuid)
  };
}

// src/format.ts
function formatTao(v2) {
  return formatBalance(v2, "\u03C4");
}
function unsigned(raw, bits = 64) {
  const value = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw;
  if (typeof value !== "string" && !(typeof value === "number" && Number.isSafeInteger(value)))
    return null;
  const digits = String(value);
  if (!/^(0|[1-9][0-9]{0,38})$/.test(digits)) return null;
  const n = BigInt(digits);
  const limit = 1n << BigInt(bits);
  return n < limit ? n : null;
}
function decimal(value, places) {
  const padded = value.toString().padStart(places + 1, "0");
  const fraction = padded.slice(-places).replace(/0+$/, "");
  return padded.slice(0, -places) + (fraction ? "." + fraction : "");
}
function exactBalance(raw) {
  const amount = unsigned(raw);
  return amount === null ? null : decimal(amount, 9);
}
function fixed64(value) {
  const bits = unsigned(value?.bits, 128);
  return bits === null ? null : decimal(bits * 5n ** 64n, 64);
}
function fixed18(raw) {
  const amount = unsigned(raw, 128);
  return amount === null ? null : decimal(amount, 18);
}
function swapFeeShare(raw) {
  const rate = unsigned(raw, 32);
  if (rate === null || rate > 65535n) return null;
  return `${Number((Number(rate) / 655.35).toPrecision(3))}% (${rate} of 65,535)`;
}
function formatBalance(v2, unit) {
  if (v2 == null || !Number.isFinite(v2)) return "\u2014";
  const magnitude = Math.abs(v2);
  if (magnitude >= 1e6) return `${(v2 / 1e6).toFixed(2)}M ${unit}`;
  if (magnitude >= 1e3) return `${(v2 / 1e3).toFixed(1)}k ${unit}`;
  if (magnitude >= 1) return `${v2.toFixed(2)} ${unit}`;
  if (magnitude > 0 && magnitude < 5e-5) return `${v2 < 0 ? "-" : ""}<0.0001 ${unit}`;
  return `${v2.toFixed(4)} ${unit}`;
}
function shortHash(value, keep = 6) {
  if (!value) return void 0;
  const v2 = value.trim();
  if (!v2) return void 0;
  if (v2.length <= keep * 2 + 1) return v2;
  return `${v2.slice(0, keep)}\u2026${v2.slice(-keep)}`;
}

// src/runtime-settings.ts
function blocks(field, allowZero = false) {
  return (args) => {
    const n = unsigned(callArgValue(args, field));
    if (n === null || !allowZero && n === 0n) return null;
    return `${n.toLocaleString("en-US")} ${n === 1n ? "block" : "blocks"}`;
  };
}
function basisPoints(args) {
  const n = unsigned(callArgValue(args, "value"));
  return n === null ? null : `${n} bps`;
}
function temperature(args) {
  const n = fixed64(callArgValue(args, "value"));
  if (n === null || n === "0") return null;
  return `${n} ${n === "1" ? "rank" : "ranks"}`;
}
function priceGate(args) {
  const enabled = callArgValue(args, "enabled");
  return typeof enabled === "boolean" ? enabled ? "enabled" : "disabled" : null;
}
function removalMode(args) {
  const mode = callArgValue(args, "mode");
  return mode === "Burn" || mode === "Recycle" ? mode : null;
}
function perbillFee(per) {
  return (args) => {
    const parts = unsigned(callArgValue(args, "parts"), 32);
    if (parts === null || parts > 1000000000n) return null;
    return `${exactBalance(parts.toString())} rao per ${per}`;
  };
}
function swapCost(args) {
  const cost = exactBalance(callArgValue(args, "cost"));
  return cost === null ? null : `${cost} \u03C4`;
}
function buildSettings() {
  const settings = [
    [
      "staker_yield_half_life_blocks",
      "SubtensorModule.StakerYieldHalfLifeBlocksSet",
      "staker yield EMA half-life",
      blocks("blocks")
    ],
    ["tao_removal_mode", "SubtensorModule.TaoRemovalModeSet", "TAO removal mode", removalMode],
    ["flow_decay_rate", "AdminUtils.FlowDecayRateSet", "flow decay time", blocks("blocks")],
    [
      "flow_maturity_rate",
      "AdminUtils.FlowMaturityRateSet",
      "liquid purchase maturity",
      blocks("value")
    ],
    ["flow_cover_cap_bps", "AdminUtils.FlowCoverCapBpsSet", "flow cover cap", basisPoints],
    [
      "flow_short_min_hold",
      "AdminUtils.FlowShortMinHoldSet",
      "minimum short interest period",
      blocks("value", true)
    ],
    [
      "flow_pending_cover_bps",
      "AdminUtils.FlowPendingCoverBpsSet",
      "pending short cover weight",
      basisPoints
    ],
    ["flow_burn_bonus_bps", "AdminUtils.FlowBurnBonusBpsSet", "flow burn bonus", basisPoints],
    [
      "flow_gate_temperature",
      "AdminUtils.FlowGateTemperatureSet",
      "flow gate temperature",
      temperature
    ],
    [
      "flow_price_maturity_lambda",
      "AdminUtils.FlowPriceMaturityLambdaSet",
      "price maturity discount strength",
      (args) => fixed64(callArgValue(args, "value"))
    ],
    ["price_gate_enabled", "AdminUtils.PriceGateEnabledSet", "price gate", priceGate],
    ["flow_lock_bonus_bps", "AdminUtils.FlowLockBonusBpsSet", "flow lock bonus", basisPoints]
  ];
  const silent = [
    ["weight_fee", "transaction weight fee", perbillFee("unit of ref time")],
    ["length_fee", "transaction length fee", perbillFee("byte")],
    [
      "minimum_fee_multiplier",
      "transaction fee multiplier",
      (args) => fixed18(callArgValue(args, "multiplier"))
    ],
    [
      "default_swap_fee_rate",
      "default swap fee",
      (args) => swapFeeShare(callArgValue(args, "rate"))
    ],
    ["coldkey_swap_cost", "coldkey swap cost", swapCost],
    ["hotkey_swap_cost", "per-subnet hotkey swap cost", swapCost]
  ];
  const settingCalls = {};
  const settingEvents = {};
  const request = (label, render) => (args) => {
    const value = render(args);
    return value === null ? null : `Requested to set ${label} to ${value}.`;
  };
  for (const [call, label, render] of silent) {
    settingCalls[`AdminUtils.sudo_set_${call}`] = request(label, render);
  }
  for (const [call, event, label, render] of settings) {
    settingCalls[`AdminUtils.sudo_set_${call}`] = request(label, render);
    settingEvents[event] = (args) => {
      const value = render(args);
      return value === null ? null : `${label[0].toUpperCase()}${label.slice(1)} set to ${value}.`;
    };
  }
  return { settingCalls, settingEvents };
}
var runtimeSettings = /* @__PURE__ */ buildSettings();

// src/chain-summaries.ts
function subnetLabel(netuid) {
  const n = parseNetuidLike(netuid);
  return n == null ? null : `SN${n}`;
}
function parseNetuidLike(value) {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === "string") {
    const n = value.startsWith("0x") ? Number.parseInt(value, 16) : Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
function addressLabel(ss58) {
  if (typeof ss58 !== "string" || !ss58) return "an account";
  return shortHash(ss58) ?? ss58;
}
function amountLabel(rao, unit = "\u03C4") {
  const n = typeof rao === "number" ? rao : typeof rao === "string" ? Number(rao) : null;
  if (n == null || !Number.isFinite(n)) return null;
  return formatBalance(n / 1e9, unit);
}
function fmtNumber(value) {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : null;
  return n == null || !Number.isFinite(n) ? null : n.toLocaleString("en-US");
}
// @__NO_SIDE_EFFECTS__
function stakeMoveTemplate(verb, prep, amountKey) {
  return (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    const type = Array.isArray(callArgs) ? callArgs.find((arg) => arg?.name === amountKey)?.type : void 0;
    const unit = type === "AlphaBalance" || type === "Compact<AlphaBalance>" ? "\u03B1" : "\u03C4";
    const amount = amountLabel(callArgValue(callArgs, amountKey), unit);
    const hotkey = callArgValue(callArgs, "hotkey");
    if (!netuid || !amount) return null;
    return `${addressLabel(ctx.signer)} ${verb} ${amount} ${prep} ${addressLabel(hotkey)} on ${netuid}.`;
  };
}
// @__NO_SIDE_EFFECTS__
function transferTemplate(verb) {
  return (callArgs, ctx) => {
    const amount = amountLabel(callArgValue(callArgs, "value"));
    const dest = callArgValue(callArgs, "dest");
    if (!amount) return null;
    return `${addressLabel(ctx.signer)} ${verb} ${amount} to ${addressLabel(dest)}.`;
  };
}
// @__NO_SIDE_EFFECTS__
function timelockedWeightsTemplate() {
  return (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    const round = fmtNumber(callArgValue(callArgs, "reveal_round"));
    if (!netuid || !round) return null;
    return `${addressLabel(ctx.signer)} committed time-locked weights for ${netuid}, revealing at round ${round}.`;
  };
}
function callArgEntries(callArgs) {
  if (Array.isArray(callArgs)) {
    return callArgs.filter((a) => typeof a?.name === "string").map((a) => [a.name, a.value]);
  }
  if (callArgs && typeof callArgs === "object") {
    return Object.entries(callArgs);
  }
  return null;
}
function valueLabel(value) {
  if (value === null || value === void 0) return "none";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return fmtNumber(value);
  if (typeof value === "string") {
    if (value === "") return null;
    const asNumber2 = parseNetuidLike(value);
    if (asNumber2 !== null && /^(0x[0-9a-f]+|-?\d+)$/i.test(value.trim())) {
      return fmtNumber(asNumber2);
    }
    return shortHash(value) ?? value;
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) => valueLabel(item));
    if (parts.some((part) => part === null)) return null;
    return `[${parts.join(", ")}]`;
  }
  return null;
}
function humanizeParam(name) {
  return name.replace(/_/g, " ").trim();
}
function adminUtilsTemplate(callFunction) {
  const SET_PREFIX = "sudo_set_";
  if (!callFunction.startsWith(SET_PREFIX)) return null;
  const param = humanizeParam(callFunction.slice(SET_PREFIX.length));
  if (!param) return null;
  return (callArgs) => {
    const entries = callArgEntries(callArgs);
    if (!entries) return null;
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    const rest = entries.filter(([name]) => name !== "netuid");
    if (rest.length === 0) return null;
    const rendered = rest.map(([name, value]) => {
      const label = valueLabel(value);
      return label === null ? null : rest.length === 1 ? label : `${humanizeParam(name)} ${label}`;
    });
    if (rendered.some((part) => part === null)) return null;
    const target = netuid ? ` for ${netuid}` : "";
    return `Set ${param}${target} to ${rendered.join(", ")}.`;
  };
}
function patternTemplate(callModule, callFunction) {
  if (callModule === "AdminUtils") return adminUtilsTemplate(callFunction);
  return null;
}
function describeInner(call, ctx) {
  if (!call) return "an unrecognized call";
  const summary = summarizeCall(call.call_module, call.call_function, call.call_args, ctx);
  return summary ?? `${call.call_module}.${call.call_function}`;
}
// @__NO_SIDE_EFFECTS__
function lendingRequest(action) {
  return (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    return subnet ? `${addressLabel(ctx.signer)} requested to ${action} on ${subnet}.` : null;
  };
}
function nonRootSubnet(value) {
  const id = unwrapScalar(value);
  return typeof id === "number" && Number.isInteger(id) && id > 0 && id <= 65535 ? `SN${id}` : null;
}
function childkeyCount(children) {
  if (!Array.isArray(children)) return null;
  if (!children.every((entry) => Array.isArray(entry) && entry.length === 2)) return null;
  return children.length;
}
function poolTaxRate(args) {
  const bps = unwrapScalar(callArgValue(args, "bps"));
  if (typeof bps !== "number" || !Number.isInteger(bps) || bps < 0 || bps > 5e3) return null;
  return bps === 0 ? "off" : `${bps / 100}% (${bps} bps)`;
}
function shareCount(value) {
  return unsigned(value)?.toLocaleString("en-US") ?? null;
}
function positionLimit(args) {
  const limit = unsigned(callArgValue(args, "limit"), 32);
  if (!limit) return null;
  return `${limit} open Lending ${limit === 1n ? "position" : "positions"} per account`;
}
var CALL_TEMPLATES = {
  "AdminUtils.sudo_enable_flow_gate": (args) => args && typeof args === "object" && Object.keys(args).length === 0 ? "Requested activation of the credited flow gate." : null,
  "AdminUtils.sudo_set_pool_liquidity_tax_bps": (args) => {
    const rate = poolTaxRate(args);
    return rate ? `Requested annual pool liquidity tax setting of ${rate}.` : null;
  },
  "SubtensorModule.set_children": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const count = childkeyCount(callArgValue(args, "children"));
    if (!subnet || count === null) return null;
    return count === 0 ? `Requested a childkey clear on ${subnet}.` : `Requested a childkey update on ${subnet}.`;
  },
  "Lending.open_short": /* @__PURE__ */ lendingRequest("open a short"),
  "Lending.open_short_with_root_stake": (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const quantity = exactBalance(callArgValue(args, "q"));
    const collateral = exactBalance(callArgValue(args, "collateral"));
    const minimum = exactBalance(callArgValue(args, "min_tao_out"));
    const hotkey = callArgValue(args, "hotkey");
    if (!subnet || !quantity || !collateral || !minimum || typeof hotkey !== "string" || !hotkey)
      return null;
    return `${addressLabel(ctx.signer)} requested a ${quantity} \u03B1 short on ${subnet} with ${collateral} \u03C4 of root stake on ${addressLabel(hotkey)} as collateral and minimum proceeds of ${minimum} \u03C4.`;
  },
  "Lending.close_short": /* @__PURE__ */ lendingRequest("close a short"),
  "Lending.open_long": /* @__PURE__ */ lendingRequest("open a long"),
  "Lending.close_long": /* @__PURE__ */ lendingRequest("close a long"),
  "Lending.open_buy_long": /* @__PURE__ */ lendingRequest("open a buy long"),
  "Lending.close_buy_long": /* @__PURE__ */ lendingRequest("close a buy long"),
  "Lending.close_buy_long_v2": (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const most = exactBalance(callArgValue(args, "max_tao_in"));
    if (!subnet || !most) return null;
    return `${addressLabel(ctx.signer)} requested to close a buy long on ${subnet}, adding at most ${most} \u03C4 of free balance.`;
  },
  "Lending.set_max_positions_per_holder": (args) => {
    const limit = positionLimit(args);
    return limit ? `Requested a limit of ${limit}.` : null;
  },
  "Swap.set_default_fee_rate": (args) => {
    const fee = swapFeeShare(callArgValue(args, "rate"));
    return fee ? `Requested to set default swap fee to ${fee}.` : null;
  },
  "Swap.set_fee_rate": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const fee = swapFeeShare(callArgValue(args, "rate"));
    return subnet && fee ? `Requested to set ${subnet} swap fee to ${fee}.` : null;
  },
  "Swap.clear_fee_rate": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    return subnet ? `Requested to return ${subnet} to the default swap fee.` : null;
  },
  "SubtensorModule.redeem_basket": (args, ctx) => {
    const hotkey = callArgValue(args, "hotkey");
    const minimum = exactBalance(callArgValue(args, "min_tao_out"));
    const requested = callArgValue(args, "shares");
    const shares = requested === null ? "all owed" : shareCount(requested);
    if (typeof hotkey !== "string" || !hotkey || !minimum || !shares) return null;
    return `${addressLabel(ctx.signer)} requested to redeem ${shares} shares of ${addressLabel(hotkey)}'s basket for at least ${minimum} \u03C4 of free balance.`;
  },
  // The remark is text its owner wrote. The sentence reports that it exists
  // and leaves the text to the argument, so no reader of summaries repeats it.
  "SubtensorModule.subnet_owner_remark": (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    return subnet ? `${addressLabel(ctx.signer)} requested to publish an owner remark on ${subnet}.` : null;
  },
  "Lending.set_is_shorting_enabled": () => "Requested a change to short availability.",
  "Lending.set_is_longing_enabled": () => "Requested a change to long availability.",
  "Lending.set_is_buy_longing_enabled": () => "Requested a change to buy long availability.",
  "Lending.set_short_params": () => "Requested new short parameters.",
  "Lending.set_long_params": () => "Requested new long parameters.",
  "Lending.set_lending_params": () => "Requested new lending parameters.",
  "Lending.set_short_funding": () => "Requested a change to short funding.",
  "Lending.set_short_yield_per_root_proportion": () => "Requested a new short yield multiplier.",
  "Lending.set_long_yield_per_root_proportion": () => "Requested a new long yield multiplier.",
  "SubtensorModule.commit_timelocked_mechanism_weights": /* @__PURE__ */ timelockedWeightsTemplate(),
  "SubtensorModule.commit_timelocked_weights": /* @__PURE__ */ timelockedWeightsTemplate(),
  "SubtensorModule.commit_mechanism_weights": (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    return netuid ? `${addressLabel(ctx.signer)} committed weights for ${netuid}.` : null;
  },
  "SubtensorModule.reveal_mechanism_weights": (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    return netuid ? `${addressLabel(ctx.signer)} revealed weights for ${netuid}.` : null;
  },
  "SubtensorModule.set_weights": (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    const dests = callArgValue(callArgs, "dests");
    const count = Array.isArray(dests) ? dests.length : null;
    if (!netuid) return null;
    return count != null ? `${addressLabel(ctx.signer)} set weights for ${netuid} across ${count} neurons.` : `${addressLabel(ctx.signer)} set weights for ${netuid}.`;
  },
  "SubtensorModule.set_mechanism_weights": (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    const dests = callArgValue(callArgs, "dests");
    const count = Array.isArray(dests) ? dests.length : null;
    if (!netuid) return null;
    return count != null ? `${addressLabel(ctx.signer)} set weights for ${netuid} across ${count} neurons.` : `${addressLabel(ctx.signer)} set weights for ${netuid}.`;
  },
  "Drand.write_pulse": (callArgs) => {
    const payload = callArgValue(callArgs, "pulses_payload");
    const pulses = payload && typeof payload === "object" ? payload.pulses : null;
    const first = Array.isArray(pulses) ? pulses[0] : null;
    const round = first && typeof first === "object" ? fmtNumber(first.round) : null;
    return round ? `Recorded a randomness beacon pulse (round ${round}).` : "Recorded a randomness beacon pulse.";
  },
  "Ethereum.transact": () => "Submitted an EVM transaction.",
  "Commitments.set_commitment": (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    return netuid ? `${addressLabel(ctx.signer)} published a commitment for ${netuid}.` : `${addressLabel(ctx.signer)} published a commitment.`;
  },
  "MevShield.submit_encrypted": (_args, ctx) => `${addressLabel(ctx.signer)} submitted an encrypted MEV-shield bid.`,
  "MevShield.announce_next_key": (_args, ctx) => `${addressLabel(ctx.signer)} announced the next MEV-shield key.`,
  "Timestamp.set": () => "Set the chain timestamp.",
  "SubtensorModule.add_stake": /* @__PURE__ */ stakeMoveTemplate("staked", "to", "amount_staked"),
  "SubtensorModule.add_stake_and_lock": (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const amount = exactBalance(callArgValue(args, "amount_staked"));
    const hotkey = callArgValue(args, "hotkey");
    const partial = callArgValue(args, "allow_partial");
    if (!subnet || !amount || typeof hotkey !== "string" || !hotkey || typeof partial !== "boolean")
      return null;
    const limit = callArgValue(args, "limit_price");
    let terms = "";
    if (limit !== null) {
      const price = exactBalance(limit);
      if (!price) return null;
      terms = ` (limit ${price} \u03C4/\u03B1, ${partial ? "partial fill allowed" : "full fill required"})`;
    }
    return `${addressLabel(ctx.signer)} requested to stake ${amount} \u03C4 on ${addressLabel(hotkey)} in ${subnet} and lock all purchased \u03B1${terms}.`;
  },
  "SubtensorModule.add_stake_limit": /* @__PURE__ */ stakeMoveTemplate("staked", "to", "amount_staked"),
  "SubtensorModule.remove_stake": /* @__PURE__ */ stakeMoveTemplate("unstaked", "from", "amount_unstaked"),
  "SubtensorModule.remove_stake_limit": /* @__PURE__ */ stakeMoveTemplate("unstaked", "from", "amount_unstaked"),
  "SubtensorModule.remove_stake_full_limit": /* @__PURE__ */ stakeMoveTemplate(
    "unstaked",
    "from",
    "amount_unstaked"
  ),
  "Balances.transfer_keep_alive": /* @__PURE__ */ transferTemplate("transferred"),
  "Balances.transfer_allow_death": /* @__PURE__ */ transferTemplate("transferred"),
  "Balances.transfer_all": (_args, ctx) => {
    const dest = callArgValue(_args, "dest");
    return `${addressLabel(ctx.signer)} transferred their full balance to ${addressLabel(dest)}.`;
  },
  "Utility.batch_all": (callArgs, ctx) => batchSentence(callArgs, ctx),
  "Utility.batch": (callArgs, ctx) => batchSentence(callArgs, ctx),
  "Utility.force_batch": (callArgs, ctx) => batchSentence(callArgs, ctx),
  "Proxy.proxy": (callArgs, ctx) => {
    const real = callArgValue(callArgs, "real");
    const inner = asDecodedCall(callArgValue(callArgs, "call"));
    return `${addressLabel(ctx.signer)} acted as proxy for ${addressLabel(real)}: ${describeInner(inner, { signer: typeof real === "string" ? real : ctx.signer })}`;
  },
  "System.set_heap_pages": (callArgs) => {
    const pages = fmtNumber(callArgValue(callArgs, "pages"));
    return pages ? `Set the node heap page allocation to ${pages}.` : "Set the node heap page allocation.";
  },
  "System.remark": (_args, ctx) => `${addressLabel(ctx.signer)} submitted an on-chain remark.`,
  // Sudo is subtensor's only root-origin pathway (it has no Council/Senate).
  // Every observed get_sudo row is a WRAPPER whose payload is the interesting
  // part -- a flat sentence here would say "someone used sudo" and omit what
  // they did -- so these recurse like Utility.batch*/Proxy.proxy. The inner
  // call is usually AdminUtils, which is why this and adminUtilsTemplate ship
  // together: without the latter, a sudo-wrapped config change would still
  // bottom out in describeInner's raw `module.function` fallback.
  "Sudo.sudo": (callArgs, ctx) => `${addressLabel(ctx.signer)} executed a root call: ${describeInner(asDecodedCall(callArgValue(callArgs, "call")), ctx)}`,
  "Sudo.sudo_unchecked_weight": (callArgs, ctx) => `${addressLabel(ctx.signer)} executed a root call: ${describeInner(asDecodedCall(callArgValue(callArgs, "call")), ctx)}`,
  "Sudo.sudo_as": (callArgs, ctx) => {
    const who = callArgValue(callArgs, "who");
    return `${addressLabel(ctx.signer)} executed a root call as ${addressLabel(who)}: ${describeInner(asDecodedCall(callArgValue(callArgs, "call")), { signer: typeof who === "string" ? who : ctx.signer })}`;
  },
  "Sudo.set_key": (callArgs, ctx) => `${addressLabel(ctx.signer)} transferred the sudo key to ${addressLabel(callArgValue(callArgs, "new"))}.`,
  "Sudo.remove_key": (_args, ctx) => `${addressLabel(ctx.signer)} removed the sudo key, permanently disabling root calls.`
};
function batchSentence(callArgs, ctx) {
  const calls = callArgValue(callArgs, "calls");
  if (!Array.isArray(calls) || calls.length === 0) return null;
  const first = asDecodedCall(calls[0]);
  const firstSentence = describeInner(first, ctx);
  const more = calls.length - 1;
  return more > 0 ? `${addressLabel(ctx.signer)} submitted a batch of ${calls.length} calls: ${firstSentence} (+${more} more).` : `${addressLabel(ctx.signer)} submitted a batch of 1 call: ${firstSentence}`;
}
function summarizeCall(callModule, callFunction, callArgs, ctx = {}) {
  if (!callModule || !callFunction) return null;
  const key = `${callModule}.${callFunction}`;
  const template = CALL_TEMPLATES[key] ?? runtimeSettings.settingCalls[key] ?? patternTemplate(callModule, callFunction);
  if (!template) return null;
  try {
    return template(callArgs, ctx);
  } catch {
    return null;
  }
}
function asPositionalArgs(args) {
  return Array.isArray(args) ? args : null;
}
function unwrapScalar(value) {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}
function positionalNetuid(value) {
  return subnetLabel(unwrapScalar(value));
}
// @__NO_SIDE_EFFECTS__
function amountOnlyEvent(verb) {
  return (args) => {
    const s = summarizeChainEvent(args);
    const amount = s.amountTao == null ? null : formatTao(s.amountTao);
    if (!amount) return null;
    return s.from ? `${addressLabel(s.from)} ${verb} ${amount}.` : `${verb[0]?.toUpperCase()}${verb.slice(1)} ${amount}.`;
  };
}
// @__NO_SIDE_EFFECTS__
function netuidOnlyEvent(sentence) {
  return (args) => {
    const s = summarizeChainEvent(args);
    return s.netuid == null ? null : `${sentence} SN${s.netuid}.`;
  };
}
// @__NO_SIDE_EFFECTS__
function positionalStakeEvent(verb) {
  return (args) => {
    const a = asPositionalArgs(args);
    if (!a) return null;
    const hotkey = typeof a[1] === "string" ? a[1] : null;
    const amount = amountLabel(unwrapScalar(a[2]));
    const netuid = positionalNetuid(a[4]);
    if (!hotkey || !amount || !netuid) return null;
    return `${addressLabel(hotkey)} ${verb} ${amount} on ${netuid}.`;
  };
}
// @__NO_SIDE_EFFECTS__
function lendingEvent(action) {
  return (args) => {
    const subnet = nonRootSubnet(args?.netuid);
    return subnet ? `${action} on ${subnet}.` : null;
  };
}
// @__NO_SIDE_EFFECTS__
function lendingSwitch(mode) {
  return (args) => {
    const value = args?.enabled;
    if (typeof value !== "boolean") return null;
    return `${mode} ${value ? "enabled" : "disabled"}.`;
  };
}
// @__NO_SIDE_EFFECTS__
function rootCollateral(action) {
  return (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const amount = exactBalance(callArgValue(args, action));
    if (!subnet || !amount) return null;
    return `${subnet} short collateral ${action} (${amount} \u03C4 of root stake).`;
  };
}
function basketEvent(args, amount) {
  const holder = callArgValue(args, "coldkey");
  const hotkey = callArgValue(args, "hotkey");
  const tao = exactBalance(callArgValue(args, amount));
  if (typeof holder !== "string" || !holder || typeof hotkey !== "string" || !hotkey || !tao)
    return null;
  return { holder: addressLabel(holder), basket: `${addressLabel(hotkey)}'s basket`, tao };
}
var EVENT_TEMPLATES = {
  // A claim stakes its TAO on root; a redemption pays it to free balance.
  "SubtensorModule.BasketClaimed": (args) => {
    const e = basketEvent(args, "tao");
    return e ? `${e.holder} claimed ${e.tao} \u03C4 from ${e.basket} into root stake.` : null;
  },
  "SubtensorModule.BasketRedeemed": (args) => {
    const e = basketEvent(args, "tao");
    const shares = shareCount(callArgValue(args, "shares"));
    const left = shareCount(callArgValue(args, "remaining_shares"));
    if (!e || !shares || !left) return null;
    return `${e.holder} redeemed ${shares} shares of ${e.basket} for ${e.tao} \u03C4 of free balance, with ${left} shares left.`;
  },
  "SubtensorModule.BasketClaimDustSkipped": (args) => {
    const e = basketEvent(args, "forfeited_tao_est");
    const rows = unsigned(callArgValue(args, "rows"), 32);
    if (!e || rows === null) return null;
    return `${e.holder} left ${rows} dust ${rows === 1n ? "holding" : "holdings"} in ${e.basket}, an estimated ${e.tao} \u03C4.`;
  },
  "SubtensorModule.SubnetOwnerRemark": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const owner = callArgValue(args, "owner");
    if (!subnet || typeof owner !== "string" || !owner) return null;
    return `${addressLabel(owner)} published an owner remark on ${subnet}.`;
  },
  "SubtensorModule.LendingBuyLongLockReduced": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const amount = exactBalance(callArgValue(args, "amount"));
    const holder = callArgValue(args, "coldkey");
    const hotkey = callArgValue(args, "hotkey");
    if (!subnet || !amount || typeof holder !== "string" || typeof hotkey !== "string") return null;
    return `A buy long collateral sale on ${subnet} reduced ${addressLabel(holder)}'s lock on ${addressLabel(hotkey)} by ${amount} \u03B1.`;
  },
  "Swap.DefaultFeeRateSet": (args) => {
    const fee = swapFeeShare(callArgValue(args, "rate"));
    return fee ? `Default swap fee set to ${fee}.` : null;
  },
  "Swap.FeeRateSet": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const fee = swapFeeShare(callArgValue(args, "rate"));
    return subnet && fee ? `${subnet} swap fee set to ${fee}.` : null;
  },
  "Lending.MaxPositionsPerHolderSet": (args) => {
    const limit = positionLimit(args);
    return limit ? `Limit set to ${limit}.` : null;
  },
  "SubtensorModule.StakerYieldSample": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const paid = exactBalance(callArgValue(args, "paid"));
    const stake = exactBalance(callArgValue(args, "stake"));
    const instant = unsigned(callArgValue(args, "instant_bps"), 32);
    const ema = unsigned(callArgValue(args, "ema_bps"), 32);
    if (!subnet || !paid || !stake || instant === null || ema === null) return null;
    return `${subnet} annualized staker yield ${Number(instant) / 100}% this epoch, ${Number(ema) / 100}% EMA (${paid} \u03B1 paid on ${stake} \u03B1 peak stake).`;
  },
  "SubtensorModule.PoolLiquidityTaxBpsSet": (args) => {
    const rate = poolTaxRate(args);
    return rate ? `Annual pool liquidity tax set to ${rate}.` : null;
  },
  "SubtensorModule.PoolLiquidityTaxed": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const tao = exactBalance(callArgValue(args, "tao_burned"));
    const alpha = exactBalance(callArgValue(args, "alpha_burned"));
    if (!subnet || tao === null || alpha === null) return null;
    const start = unwrapScalar(callArgValue(args, "start_block"));
    const end = unwrapScalar(callArgValue(args, "end_block"));
    let period = "this block";
    if (start !== void 0 || end !== void 0) {
      if (typeof start !== "number" || typeof end !== "number" || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start)
        return null;
      period = start === end ? `block ${fmtNumber(start)}` : `blocks ${fmtNumber(start)}\u2013${fmtNumber(end)}`;
    }
    return `${subnet} pool tax for ${period} removed ${tao} \u03C4 and recycled ${alpha} \u03B1.`;
  },
  "SubtensorModule.SetChildrenScheduled": (args) => {
    const values = asPositionalArgs(args);
    if (values?.length !== 4) return null;
    const subnet = nonRootSubnet(values[1]);
    const height = unwrapScalar(values[2]);
    const count = childkeyCount(values[3]);
    if (!subnet || count === null || typeof height !== "number") return null;
    if (!Number.isSafeInteger(height) || height < 0) return null;
    const action = count === 0 ? "clear" : "update";
    const end = fmtNumber(height);
    return `Childkey ${action} scheduled on ${subnet}. Cooldown ends at block ${end}.`;
  },
  "SubtensorModule.SetChildren": (args) => {
    const values = asPositionalArgs(args);
    if (values?.length !== 3) return null;
    const subnet = nonRootSubnet(values[1]);
    const count = childkeyCount(values[2]);
    if (!subnet || count === null) return null;
    return count === 0 ? `Childkeys cleared on ${subnet}.` : `Childkeys updated on ${subnet}.`;
  },
  "Lending.IsShortingEnabledSet": /* @__PURE__ */ lendingSwitch("Shorts"),
  "Lending.IsLongingEnabledSet": /* @__PURE__ */ lendingSwitch("Longs"),
  "Lending.IsBuyLongingEnabledSet": /* @__PURE__ */ lendingSwitch("Buy longs"),
  "Lending.ShortParamsSet": () => "Short parameters updated.",
  "Lending.LongParamsSet": () => "Long parameters updated.",
  "Lending.LendingParamsSet": () => "Lending parameters updated.",
  "Lending.ShortFundingSet": () => "Short funding mode updated.",
  "Lending.ShortYieldPerRootProportionSet": () => "Short yield multiplier updated.",
  "Lending.LongYieldPerRootProportionSet": () => "Long yield multiplier updated.",
  "Lending.PositionOpened": /* @__PURE__ */ lendingEvent("Short opened"),
  "Lending.PositionClosed": /* @__PURE__ */ lendingEvent("Short closed"),
  "Lending.InterestCharged": /* @__PURE__ */ lendingEvent("Short interest charged"),
  "Lending.ShortDefaulted": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const bought = exactBalance(callArgValue(args, "alpha_bought"));
    const spent = exactBalance(callArgValue(args, "tao_spent"));
    const pool = exactBalance(callArgValue(args, "tao_to_pool"));
    const residual = exactBalance(callArgValue(args, "residual_alpha"));
    if (!subnet || !bought || !spent || !pool || !residual) return null;
    const raw = callArgValue(args, "residual_burned");
    const burned = exactBalance(raw);
    if (raw !== void 0 && burned === null) return null;
    const burn = burned === null ? "" : `, ${burned} \u03B1 burned from reserves`;
    return `Short defaulted on ${subnet}. Bought back ${bought} \u03B1 for ${spent} \u03C4, ${pool} \u03C4 to the pool${burn}, ${residual} \u03B1 residual.`;
  },
  "Lending.ShortRootCollateralLocked": /* @__PURE__ */ rootCollateral("locked"),
  "Lending.ShortRootCollateralDrawn": /* @__PURE__ */ rootCollateral("drawn"),
  "Lending.ShortRootCollateralReleased": /* @__PURE__ */ rootCollateral("released"),
  "Lending.ShortExpired": /* @__PURE__ */ lendingEvent("Short expired"),
  "Lending.ShortOverdue": /* @__PURE__ */ lendingEvent("Short overdue"),
  "Lending.ShortSettledOnDissolution": /* @__PURE__ */ lendingEvent("Short settled at dissolution"),
  "Lending.PositionRekeyed": /* @__PURE__ */ lendingEvent("Position moved to a new coldkey"),
  "Lending.BuyLongOpened": /* @__PURE__ */ lendingEvent("Buy long opened"),
  "Lending.BuyLongClosed": /* @__PURE__ */ lendingEvent("Buy long closed"),
  "Lending.BuyLongDefaulted": /* @__PURE__ */ lendingEvent("Buy long defaulted"),
  "Lending.BuyLongExpired": /* @__PURE__ */ lendingEvent("Buy long expired"),
  "Lending.ShortLifted": /* @__PURE__ */ lendingEvent("Pool liquidity lifted for a short"),
  "Lending.ShortLiftReturned": /* @__PURE__ */ lendingEvent("Short liquidity returned to the pool"),
  "Lending.CollateralReturnedToOwnerHotkey": /* @__PURE__ */ lendingEvent("Collateral returned via owner hotkey"),
  "Lending.CollateralReturnRefused": /* @__PURE__ */ lendingEvent("Collateral return refused"),
  "Lending.LongOpened": /* @__PURE__ */ lendingEvent("Long opened"),
  "Lending.LongClosed": /* @__PURE__ */ lendingEvent("Long closed"),
  "Lending.LongInterestCharged": /* @__PURE__ */ lendingEvent("Long interest charged"),
  "Lending.LongDefaulted": /* @__PURE__ */ lendingEvent("Long defaulted"),
  "Lending.LongExpired": /* @__PURE__ */ lendingEvent("Long expired"),
  "Lending.LongSettledOnDissolution": /* @__PURE__ */ lendingEvent("Long settled at dissolution"),
  "Lending.ShortSqueezeBurned": /* @__PURE__ */ lendingEvent("TAO burned during a short squeeze"),
  "Balances.Transfer": (args) => {
    const s = summarizeChainEvent(args);
    const amount = s.amountTao == null ? null : formatTao(s.amountTao);
    if (!amount || !s.from) return null;
    return s.to ? `Transferred ${amount} from ${addressLabel(s.from)} to ${addressLabel(s.to)}.` : `Transferred ${amount} from ${addressLabel(s.from)}.`;
  },
  "Balances.Deposit": /* @__PURE__ */ amountOnlyEvent("received a deposit of"),
  "Balances.Withdraw": /* @__PURE__ */ amountOnlyEvent("withdrew"),
  "Balances.Issued": /* @__PURE__ */ amountOnlyEvent("triggered the issuance of"),
  "Balances.Endowed": (args) => {
    const s = summarizeChainEvent(args);
    const record = args && typeof args === "object" && !Array.isArray(args) ? args : null;
    const amount = amountLabel(
      unwrapScalar(record?.free_balance)
    );
    return s.from && amount ? `${addressLabel(s.from)} was endowed with ${amount}.` : null;
  },
  "TransactionPayment.TransactionFeePaid": /* @__PURE__ */ amountOnlyEvent("paid a transaction fee of"),
  "System.ExtrinsicSuccess": () => "Extrinsic executed successfully.",
  "System.ExtrinsicFailed": () => "Extrinsic failed.",
  "System.NewAccount": () => "A new account was created.",
  "System.KilledAccount": () => "An account was removed.",
  // Real args: [[netuid], version_key] -- positional, no field names.
  "SubtensorModule.WeightsSet": (args) => {
    const a = asPositionalArgs(args);
    if (!a) return null;
    const netuid = positionalNetuid(a[0]);
    return netuid ? `Weights were set for ${netuid}.` : null;
  },
  // Real args: [who, [mecid], commit_hash, reveal_round] -- mecid isn't a
  // netuid (confirmed too large for the netuid domain in live samples), so
  // this doesn't claim a subnet it can't actually name.
  "SubtensorModule.TimelockedWeightsCommitted": (args) => {
    const a = asPositionalArgs(args);
    if (!a) return null;
    const who = typeof a[0] === "string" ? a[0] : null;
    const round = fmtNumber(a[3]);
    if (!who || !round) return null;
    return `${addressLabel(who)} committed time-locked weights, revealing at round ${round}.`;
  },
  // Real args: [[netuid], who].
  "SubtensorModule.TimelockedWeightsRevealed": (args) => {
    const a = asPositionalArgs(args);
    if (!a) return null;
    const netuid = positionalNetuid(a[0]);
    const who = typeof a[1] === "string" ? a[1] : null;
    if (!netuid || !who) return null;
    return `${addressLabel(who)} revealed time-locked weights for ${netuid}.`;
  },
  // Real args: [[netuid], uid, hotkey].
  "SubtensorModule.NeuronRegistered": (args) => {
    const a = asPositionalArgs(args);
    if (!a) return null;
    const netuid = positionalNetuid(a[0]);
    const hotkey = typeof a[2] === "string" ? a[2] : null;
    if (!netuid) return null;
    return hotkey ? `${addressLabel(hotkey)} registered a neuron on ${netuid}.` : `A neuron registered on ${netuid}.`;
  },
  // Real args: {coldkey} -- no netuid field on this event at all.
  "SubtensorModule.RootClaimed": (args) => {
    const s = summarizeChainEvent(args);
    return s.from ? `${addressLabel(s.from)} claimed root.` : null;
  },
  // Real args: [coldkey, hotkey, [amount], [amount2], [netuid], version] --
  // positional, both add/remove share this exact shape.
  "SubtensorModule.StakeRemoved": /* @__PURE__ */ positionalStakeEvent("unstaked"),
  "SubtensorModule.StakeAdded": /* @__PURE__ */ positionalStakeEvent("staked"),
  // Real args: {owner, hotkey, netuid, incentive, destination} -- "incentive"
  // isn't in summarizeChainEvent's shared AMOUNT_KEYS (see Balances.Endowed's
  // own note), so this reads it directly rather than widening that list.
  "SubtensorModule.AutoStakeAdded": (args) => {
    const record = args && typeof args === "object" && !Array.isArray(args) ? args : null;
    if (!record) return null;
    const r = record;
    const hotkey = typeof r.hotkey === "string" ? r.hotkey : null;
    const netuid = subnetLabel(unwrapScalar(r.netuid));
    const amount = amountLabel(unwrapScalar(r.incentive));
    if (!hotkey || !netuid || !amount) return null;
    return `${addressLabel(hotkey)} auto-staked ${amount} on ${netuid}.`;
  },
  // StakeMoved/StakeSwapped carry origin AND destination netuids in a
  // positional shape distinct from StakeRemoved/Added's -- no template
  // registered rather than guessing which position means what; raw
  // rendering stays correct for these two.
  // Real args: [from_coldkey, to_coldkey, hotkey, [netuid], [dest_netuid], [amount]].
  "SubtensorModule.StakeTransferred": (args) => {
    const a = asPositionalArgs(args);
    if (!a) return null;
    const from = typeof a[0] === "string" ? a[0] : null;
    const to = typeof a[1] === "string" ? a[1] : null;
    const netuid = positionalNetuid(a[3]);
    const amount = amountLabel(unwrapScalar(a[5]));
    if (!from || !netuid || !amount) return null;
    return to ? `${addressLabel(from)} transferred ${amount} of stake to ${addressLabel(to)} on ${netuid}.` : `${addressLabel(from)} transferred ${amount} of stake on ${netuid}.`;
  },
  "SubtensorModule.IncentiveAlphaEmittedToMiners": /* @__PURE__ */ netuidOnlyEvent(
    "Incentive alpha was emitted to miners on"
  ),
  "Drand.NewPulse": () => "A new randomness beacon pulse was recorded.",
  "Ethereum.Executed": () => "An EVM transaction was executed.",
  "Utility.ItemCompleted": () => "A batched call completed.",
  "Utility.BatchCompleted": () => "A batch of calls completed.",
  "MevShield.EncryptedSubmitted": () => "An encrypted MEV-shield bid was submitted.",
  "Commitments.Commitment": /* @__PURE__ */ netuidOnlyEvent("A commitment was published for"),
  "Proxy.ProxyExecuted": () => "A proxied call was executed."
};
function summarizeEvent(pallet, method, args) {
  if (!pallet || !method) return null;
  const key = `${pallet}.${method}`;
  const template = EVENT_TEMPLATES[key] ?? runtimeSettings.settingEvents[key];
  if (!template) return null;
  try {
    return template(args);
  } catch {
    return null;
  }
}
function summarizableCallKeys() {
  return [...Object.keys(runtimeSettings.settingCalls), ...Object.keys(CALL_TEMPLATES)];
}
function summarizableEventKeys() {
  return [...Object.keys(runtimeSettings.settingEvents), ...Object.keys(EVENT_TEMPLATES)];
}

// src/bytes.ts
function isIntArray(value) {
  return Array.isArray(value) && value.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255);
}
function unwrapByteArray(value) {
  let current = value;
  while (Array.isArray(current) && current.length === 1 && Array.isArray(current[0])) {
    current = current[0];
  }
  return isIntArray(current) ? current : null;
}
function bytesToHex(bytes) {
  return "0x" + bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}
var TEXTUAL_FIELDS = /* @__PURE__ */ new Set(["System.remark.remark", "System.remark_with_event.remark"]);
function decodeBytesField(callModule, callFunction, fieldName, bytes) {
  const key = `${callModule ?? ""}.${callFunction ?? ""}.${fieldName}`;
  if (TEXTUAL_FIELDS.has(key)) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
    } catch {
      return bytesToHex(bytes);
    }
  }
  return bytesToHex(bytes);
}

exports.DEFAULT_SS58_FORMAT = DEFAULT_SS58_FORMAT;
exports.NOISE_EVENTS = NOISE_EVENTS;
exports.asDecodedCall = asDecodedCall;
exports.bytesToHex = bytesToHex;
exports.callArgValue = callArgValue;
exports.decodeBytesField = decodeBytesField;
exports.decodeChainEventArgs = decodeChainEventArgs;
exports.decodeSs58 = decodeSs58;
exports.encodeSs58 = encodeSs58;
exports.formatChainEventArgs = formatChainEventArgs;
exports.formatTao = formatTao;
exports.isDecodedCall = isDecodedCall;
exports.isNoiseEvent = isNoiseEvent;
exports.normalizeIndexerRsCall = normalizeIndexerRsCall;
exports.shortHash = shortHash;
exports.summarizableCallKeys = summarizableCallKeys;
exports.summarizableEventKeys = summarizableEventKeys;
exports.summarizeCall = summarizeCall;
exports.summarizeChainEvent = summarizeChainEvent;
exports.summarizeEvent = summarizeEvent;
exports.unwrapByteArray = unwrapByteArray;
