// #8371: a deterministic one-line "action sentence" over the decode
// infrastructure #4319/#8322 already shipped -- "SubtensorModule.
// commit_timelocked_mechanism_weights" + a raw arg table becomes "Validator
// 5GQi…sQQ committed time-locked weights for SN89, revealing at round
// 30,777,610." A pallet.method with no template returns null; callers keep
// today's raw rendering rather than ever guessing at meaning.
//
// Template selection is grounded in real observed volume (GET /api/v1/
// chain/calls?group_by=module_function and GET /api/v1/chain-events/stats),
// not assumption -- see chain-summaries.coverage.ts for the measured
// coverage script. Every call template below was checked against a real
// decoded call_args example before being written.

import { asDecodedCall, callArgValue, type DecodedCall } from "./extrinsics";
import { summarizeChainEvent } from "./chain-event-summary";
import {
  exactBalance,
  formatBalance,
  formatTao,
  shortHash,
  swapFeeShare,
  unsigned,
} from "./format";
import { runtimeSettings } from "./runtime-settings";

export interface SummaryContext {
  /** The extrinsic's signer, or the account that authored a chain event. */
  signer?: string | null;
}

/** "SN64", or null when netuid can't be read. */
function subnetLabel(netuid: unknown): string | null {
  const n = parseNetuidLike(netuid);
  return n == null ? null : `SN${n}`;
}

/**
 * `netuid` arrives as a plain number at an extrinsic's top level but as a
 * hex string (`"0x04"`) inside a nested call's `call_args` (the Utility
 * batch and Proxy.proxy wrappers carry their inner call's args in the flat
 * indexer-rs shape, which doesn't re-decode hex-encoded small integers) --
 * checked live against a real Proxy -> Utility.force_batch -> Proxy.proxy ->
 * SubtensorModule.swap_stake_limit payload.
 */
function parseNetuidLike(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === "string") {
    const n = value.startsWith("0x") ? Number.parseInt(value, 16) : Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Truncated address for inline sentence use, or a neutral placeholder. */
function addressLabel(ss58: unknown): string {
  if (typeof ss58 !== "string" || !ss58) return "an account";
  return shortHash(ss58) ?? ss58;
}

/** Both TAO and subnet alpha balances use nine decimal places. */
function amountLabel(rao: unknown, unit: "τ" | "α" = "τ"): string | null {
  const n = typeof rao === "number" ? rao : typeof rao === "string" ? Number(rao) : null;
  if (n == null || !Number.isFinite(n)) return null;
  return formatBalance(n / 1e9, unit);
}

function fmtNumber(value: unknown): string | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : null;
  return n == null || !Number.isFinite(n) ? null : n.toLocaleString("en-US");
}

type CallTemplate = (args: unknown, ctx: SummaryContext) => string | null;

/** `{signer} <verb> {amount} <prep> {hotkey} on SN{netuid}` -- shared by every stake add/remove call, which all carry the same (hotkey, netuid, amount) core regardless of their `_limit`/`_full_limit` suffix. */
/* @__NO_SIDE_EFFECTS__ */
function stakeMoveTemplate(verb: string, prep: string, amountKey: string): CallTemplate {
  return (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    // Modern removals take alpha. Older calls can carry a TAO amount
    // under the same name, so read the descriptor of this argument.
    const type = Array.isArray(callArgs)
      ? callArgs.find((arg) => arg?.name === amountKey)?.type
      : undefined;
    const unit = type === "AlphaBalance" || type === "Compact<AlphaBalance>" ? "α" : "τ";
    const amount = amountLabel(callArgValue(callArgs, amountKey), unit);
    const hotkey = callArgValue(callArgs, "hotkey");
    if (!netuid || !amount) return null;
    return `${addressLabel(ctx.signer)} ${verb} ${amount} ${prep} ${addressLabel(hotkey)} on ${netuid}.`;
  };
}

/* @__NO_SIDE_EFFECTS__ */
function transferTemplate(verb: string): CallTemplate {
  return (callArgs, ctx) => {
    const amount = amountLabel(callArgValue(callArgs, "value"));
    const dest = callArgValue(callArgs, "dest");
    if (!amount) return null;
    return `${addressLabel(ctx.signer)} ${verb} ${amount} to ${addressLabel(dest)}.`;
  };
}

/* @__NO_SIDE_EFFECTS__ */
function timelockedWeightsTemplate(): CallTemplate {
  return (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    const round = fmtNumber(callArgValue(callArgs, "reveal_round"));
    if (!netuid || !round) return null;
    return `${addressLabel(ctx.signer)} committed time-locked weights for ${netuid}, revealing at round ${round}.`;
  };
}

/** Every `{name, value}` pair on a call, in declaration order, regardless of
 * which of the two valid call_args shapes decoded (see callArgValue). Null
 * when callArgs is neither shape. */
function callArgEntries(callArgs: unknown): Array<[string, unknown]> | null {
  if (Array.isArray(callArgs)) {
    return (callArgs as Array<{ name?: string | null; value?: unknown }>)
      .filter((a) => typeof a?.name === "string")
      .map((a) => [a.name as string, a.value]);
  }
  if (callArgs && typeof callArgs === "object") {
    return Object.entries(callArgs as Record<string, unknown>);
  }
  return null;
}

/** A hyperparameter's new value, rendered literally. Null for anything this
 * cannot state exactly -- a nested object has no faithful one-line form, and a
 * half-rendered value would be exactly the guess this module refuses to make. */
function valueLabel(value: unknown): string | null {
  if (value === null || value === undefined) return "none";
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return fmtNumber(value);
  if (typeof value === "string") {
    if (value === "") return null;
    // Numeric strings (including the hex small-ints nested calls carry) read as
    // numbers to a human, so format them as such.
    const asNumber = parseNetuidLike(value);
    if (asNumber !== null && /^(0x[0-9a-f]+|-?\d+)$/i.test(value.trim())) {
      return fmtNumber(asNumber);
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

/** `sudo_set_weights_version_key` -> `weights version key`. */
function humanizeParam(name: string): string {
  return name.replace(/_/g, " ").trim();
}

/**
 * Many AdminUtils setters are `sudo_set_<param>` taking a `netuid` plus
 * that parameter's new value. That regularity is why this is derived from
 * the decoded call rather than written out as ~80 near-identical templates --
 * a hand-maintained list would go stale the next time the pallet gains a
 * setter, and silently return to publishing null for it.
 *
 * Nothing here is inferred: the parameter name comes from the call's own
 * decoded name and the value from its own decoded args. A value that cannot be
 * stated exactly (valueLabel -> null) declines the whole sentence.
 */
function adminUtilsTemplate(callFunction: string): CallTemplate | null {
  const SET_PREFIX = "sudo_set_";
  if (!callFunction.startsWith(SET_PREFIX)) return null;
  const param = humanizeParam(callFunction.slice(SET_PREFIX.length));
  if (!param) return null;
  return (callArgs) => {
    const entries = callArgEntries(callArgs);
    if (!entries) return null;
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    // Every arg except the subnet selector is part of the new value. Rendering
    // all of them matters for the multi-value setters (e.g.
    // sudo_set_mechanism_emission_split), where naming only the first would
    // understate what the call actually changed.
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

/** Templates resolved by SHAPE rather than by exact pallet.method, for a
 * pallet whose call set is uniform and open-ended. Consulted only after the
 * exact-match table misses, so a hand-written template always wins. */
function patternTemplate(callModule: string, callFunction: string): CallTemplate | null {
  if (callModule === "AdminUtils") return adminUtilsTemplate(callFunction);
  return null;
}

/** A wrapper call (Utility.batch*, Proxy.proxy) that recurses into its inner call(s). */
function describeInner(call: DecodedCall | null, ctx: SummaryContext): string {
  if (!call) return "an unrecognized call";
  const summary = summarizeCall(call.call_module, call.call_function, call.call_args, ctx);
  return summary ?? `${call.call_module}.${call.call_function}`;
}

// Describe the request separately from its outcome. A signed call may fail.
/* @__NO_SIDE_EFFECTS__ */
function lendingRequest(action: string): CallTemplate {
  return (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    return subnet ? `${addressLabel(ctx.signer)} requested to ${action} on ${subnet}.` : null;
  };
}

function nonRootSubnet(value: unknown): string | null {
  const id = unwrapScalar(value);
  return typeof id === "number" && Number.isInteger(id) && id > 0 && id <= 65535 ? `SN${id}` : null;
}

// An empty vector requests a clear. Only SetChildren confirms application.
// Keep the request neutral even when the call is wrapped or fails.
function childkeyCount(children: unknown): number | null {
  if (!Array.isArray(children)) return null;
  if (!children.every((entry) => Array.isArray(entry) && entry.length === 2)) return null;
  return children.length;
}

function poolTaxRate(args: unknown): string | null {
  const bps = unwrapScalar(callArgValue(args, "bps"));
  if (typeof bps !== "number" || !Number.isInteger(bps) || bps < 0 || bps > 5000) return null;
  return bps === 0 ? "off" : `${bps / 100}% (${bps} bps)`;
}

/** Raw fund shares, a u64 with no unit of its own. */
function shareCount(value: unknown): string | null {
  return unsigned(value)?.toLocaleString("en-US") ?? null;
}

function positionLimit(args: unknown): string | null {
  const limit = unsigned(callArgValue(args, "limit"), 32);
  if (!limit) return null;
  return `${limit} open Lending ${limit === 1n ? "position" : "positions"} per account`;
}

// The two tables below call these factories while the module loads. Each factory
// is marked free of side effects, so a bundler can drop both tables from a page
// that imports only another helper of this package.
const CALL_TEMPLATES: Record<string, CallTemplate> = {
  "AdminUtils.sudo_enable_flow_gate": (args) =>
    args && typeof args === "object" && Object.keys(args).length === 0
      ? "Requested activation of the credited flow gate."
      : null,
  "AdminUtils.sudo_set_pool_liquidity_tax_bps": (args) => {
    const rate = poolTaxRate(args);
    return rate ? `Requested annual pool liquidity tax setting of ${rate}.` : null;
  },
  "SubtensorModule.set_children": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const count = childkeyCount(callArgValue(args, "children"));
    if (!subnet || count === null) return null;
    return count === 0
      ? `Requested a childkey clear on ${subnet}.`
      : `Requested a childkey update on ${subnet}.`;
  },
  "Lending.open_short": lendingRequest("open a short"),
  "Lending.open_short_with_root_stake": (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const quantity = exactBalance(callArgValue(args, "q"));
    const collateral = exactBalance(callArgValue(args, "collateral"));
    const minimum = exactBalance(callArgValue(args, "min_tao_out"));
    const hotkey = callArgValue(args, "hotkey");
    if (!subnet || !quantity || !collateral || !minimum || typeof hotkey !== "string" || !hotkey)
      return null;
    return `${addressLabel(ctx.signer)} requested a ${quantity} α short on ${subnet} with ${collateral} τ of root stake on ${addressLabel(hotkey)} as collateral and minimum proceeds of ${minimum} τ.`;
  },
  "Lending.close_short": lendingRequest("close a short"),
  "Lending.open_long": lendingRequest("open a long"),
  "Lending.close_long": lendingRequest("close a long"),
  "Lending.open_buy_long": lendingRequest("open a buy long"),
  "Lending.close_buy_long": lendingRequest("close a buy long"),
  "Lending.close_buy_long_v2": (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const most = exactBalance(callArgValue(args, "max_tao_in"));
    if (!subnet || !most) return null;
    return `${addressLabel(ctx.signer)} requested to close a buy long on ${subnet}, adding at most ${most} τ of free balance.`;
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
    // None redeems every share the caller is owed.
    const requested = callArgValue(args, "shares");
    const shares = requested === null ? "all owed" : shareCount(requested);
    if (typeof hotkey !== "string" || !hotkey || !minimum || !shares) return null;
    return `${addressLabel(ctx.signer)} requested to redeem ${shares} shares of ${addressLabel(hotkey)}'s basket for at least ${minimum} τ of free balance.`;
  },
  // The remark is text its owner wrote. The sentence reports that it exists
  // and leaves the text to the argument, so no reader of summaries repeats it.
  "SubtensorModule.subnet_owner_remark": (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    return subnet
      ? `${addressLabel(ctx.signer)} requested to publish an owner remark on ${subnet}.`
      : null;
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
  "SubtensorModule.commit_timelocked_mechanism_weights": timelockedWeightsTemplate(),
  "SubtensorModule.commit_timelocked_weights": timelockedWeightsTemplate(),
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
    return count != null
      ? `${addressLabel(ctx.signer)} set weights for ${netuid} across ${count} neurons.`
      : `${addressLabel(ctx.signer)} set weights for ${netuid}.`;
  },
  "SubtensorModule.set_mechanism_weights": (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    const dests = callArgValue(callArgs, "dests");
    const count = Array.isArray(dests) ? dests.length : null;
    if (!netuid) return null;
    return count != null
      ? `${addressLabel(ctx.signer)} set weights for ${netuid} across ${count} neurons.`
      : `${addressLabel(ctx.signer)} set weights for ${netuid}.`;
  },
  "Drand.write_pulse": (callArgs) => {
    const payload = callArgValue(callArgs, "pulses_payload");
    const pulses =
      payload && typeof payload === "object" ? (payload as Record<string, unknown>).pulses : null;
    const first = Array.isArray(pulses) ? pulses[0] : null;
    const round =
      first && typeof first === "object"
        ? fmtNumber((first as Record<string, unknown>).round)
        : null;
    return round
      ? `Recorded a randomness beacon pulse (round ${round}).`
      : "Recorded a randomness beacon pulse.";
  },
  "Ethereum.transact": () => "Submitted an EVM transaction.",
  "Commitments.set_commitment": (callArgs, ctx) => {
    const netuid = subnetLabel(callArgValue(callArgs, "netuid"));
    return netuid
      ? `${addressLabel(ctx.signer)} published a commitment for ${netuid}.`
      : `${addressLabel(ctx.signer)} published a commitment.`;
  },
  "MevShield.submit_encrypted": (_args, ctx) =>
    `${addressLabel(ctx.signer)} submitted an encrypted MEV-shield bid.`,
  "MevShield.announce_next_key": (_args, ctx) =>
    `${addressLabel(ctx.signer)} announced the next MEV-shield key.`,
  "Timestamp.set": () => "Set the chain timestamp.",
  "SubtensorModule.add_stake": stakeMoveTemplate("staked", "to", "amount_staked"),
  "SubtensorModule.add_stake_and_lock": (args, ctx) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const amount = exactBalance(callArgValue(args, "amount_staked"));
    const hotkey = callArgValue(args, "hotkey");
    const partial = callArgValue(args, "allow_partial");
    if (!subnet || !amount || typeof hotkey !== "string" || !hotkey || typeof partial !== "boolean")
      return null;
    const limit = callArgValue(args, "limit_price");
    let terms = "";
    // Without a limit the runtime ignores allow_partial and requests the full amount.
    if (limit !== null) {
      const price = exactBalance(limit);
      if (!price) return null;
      terms = ` (limit ${price} τ/α, ${partial ? "partial fill allowed" : "full fill required"})`;
    }
    return `${addressLabel(ctx.signer)} requested to stake ${amount} τ on ${addressLabel(hotkey)} in ${subnet} and lock all purchased α${terms}.`;
  },
  "SubtensorModule.add_stake_limit": stakeMoveTemplate("staked", "to", "amount_staked"),
  "SubtensorModule.remove_stake": stakeMoveTemplate("unstaked", "from", "amount_unstaked"),
  "SubtensorModule.remove_stake_limit": stakeMoveTemplate("unstaked", "from", "amount_unstaked"),
  "SubtensorModule.remove_stake_full_limit": stakeMoveTemplate(
    "unstaked",
    "from",
    "amount_unstaked",
  ),
  "Balances.transfer_keep_alive": transferTemplate("transferred"),
  "Balances.transfer_allow_death": transferTemplate("transferred"),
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
    return pages
      ? `Set the node heap page allocation to ${pages}.`
      : "Set the node heap page allocation.";
  },
  "System.remark": (_args, ctx) => `${addressLabel(ctx.signer)} submitted an on-chain remark.`,
  // Sudo is subtensor's only root-origin pathway (it has no Council/Senate).
  // Every observed get_sudo row is a WRAPPER whose payload is the interesting
  // part -- a flat sentence here would say "someone used sudo" and omit what
  // they did -- so these recurse like Utility.batch*/Proxy.proxy. The inner
  // call is usually AdminUtils, which is why this and adminUtilsTemplate ship
  // together: without the latter, a sudo-wrapped config change would still
  // bottom out in describeInner's raw `module.function` fallback.
  "Sudo.sudo": (callArgs, ctx) =>
    `${addressLabel(ctx.signer)} executed a root call: ${describeInner(asDecodedCall(callArgValue(callArgs, "call")), ctx)}`,
  "Sudo.sudo_unchecked_weight": (callArgs, ctx) =>
    `${addressLabel(ctx.signer)} executed a root call: ${describeInner(asDecodedCall(callArgValue(callArgs, "call")), ctx)}`,
  "Sudo.sudo_as": (callArgs, ctx) => {
    const who = callArgValue(callArgs, "who");
    // The inner call's effective origin is `who`, not the sudo key -- same
    // signer substitution Proxy.proxy makes for `real`.
    return `${addressLabel(ctx.signer)} executed a root call as ${addressLabel(who)}: ${describeInner(asDecodedCall(callArgValue(callArgs, "call")), { signer: typeof who === "string" ? who : ctx.signer })}`;
  },
  "Sudo.set_key": (callArgs, ctx) =>
    `${addressLabel(ctx.signer)} transferred the sudo key to ${addressLabel(callArgValue(callArgs, "new"))}.`,
  "Sudo.remove_key": (_args, ctx) =>
    `${addressLabel(ctx.signer)} removed the sudo key, permanently disabling root calls.`,
};

function batchSentence(callArgs: unknown, ctx: SummaryContext): string | null {
  const calls = callArgValue(callArgs, "calls");
  if (!Array.isArray(calls) || calls.length === 0) return null;
  const first = asDecodedCall(calls[0]);
  const firstSentence = describeInner(first, ctx);
  const more = calls.length - 1;
  return more > 0
    ? `${addressLabel(ctx.signer)} submitted a batch of ${calls.length} calls: ${firstSentence} (+${more} more).`
    : `${addressLabel(ctx.signer)} submitted a batch of 1 call: ${firstSentence}`;
}

/**
 * A one-line action sentence for a decoded extrinsic call, or null when no
 * template covers this pallet.method -- callers keep today's raw
 * `module.function` rendering in that case, never a guessed sentence.
 */
export function summarizeCall(
  callModule: string | null | undefined,
  callFunction: string | null | undefined,
  callArgs: unknown,
  ctx: SummaryContext = {},
): string | null {
  if (!callModule || !callFunction) return null;
  const key = `${callModule}.${callFunction}`;
  const template =
    CALL_TEMPLATES[key] ??
    runtimeSettings.settingCalls[key] ??
    patternTemplate(callModule, callFunction);
  if (!template) return null;
  try {
    return template(callArgs, ctx);
  } catch {
    return null;
  }
}

type EventTemplate = (args: unknown) => string | null;

/**
 * Some `chain_events` (a raw, unnamed-field wire tier -- distinct from
 * `account_events`, which is fully keyed) arrive as a plain positional
 * array rather than a `{field: value}` object -- confirmed live for
 * WeightsSet, StakeAdded/Removed, NeuronRegistered, and both Timelocked*
 * events, each with its own field order. `summarizeChainEvent` only reads
 * keyed objects, so these need direct index access instead.
 */
function asPositionalArgs(args: unknown): unknown[] | null {
  return Array.isArray(args) ? args : null;
}

/** SCALE scalars arrive wrapped in a single-element array (`netuid: [102]`); same unwrap chain-event-summary.ts's own `unwrap()` does. */
function unwrapScalar(value: unknown): unknown {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

function positionalNetuid(value: unknown): string | null {
  return subnetLabel(unwrapScalar(value));
}

/** `{who} <verb> {amount}` for the many single-account balance-delta events. */
/* @__NO_SIDE_EFFECTS__ */
function amountOnlyEvent(verb: string): EventTemplate {
  return (args) => {
    const s = summarizeChainEvent(args);
    const amount = s.amountTao == null ? null : formatTao(s.amountTao);
    if (!amount) return null;
    return s.from
      ? `${addressLabel(s.from)} ${verb} ${amount}.`
      : `${verb[0]?.toUpperCase()}${verb.slice(1)} ${amount}.`;
  };
}

/** A plain "<something happened> for SN{netuid}" event with no amount. */
/* @__NO_SIDE_EFFECTS__ */
function netuidOnlyEvent(sentence: string): EventTemplate {
  return (args) => {
    const s = summarizeChainEvent(args);
    return s.netuid == null ? null : `${sentence} SN${s.netuid}.`;
  };
}

/**
 * `[coldkey, hotkey, [amount], [amount2], [netuid], version]` -- the real
 * positional shape shared by StakeAdded/StakeRemoved (confirmed live), read
 * by index since neither has field names on the wire.
 */
/* @__NO_SIDE_EFFECTS__ */
function positionalStakeEvent(verb: string): EventTemplate {
  return (args) => {
    const a = asPositionalArgs(args);
    if (!a) return null;
    const hotkey = typeof a[1] === "string" ? (a[1] as string) : null;
    const amount = amountLabel(unwrapScalar(a[2]));
    const netuid = positionalNetuid(a[4]);
    if (!hotkey || !amount || !netuid) return null;
    return `${addressLabel(hotkey)} ${verb} ${amount} on ${netuid}.`;
  };
}

// No single transfer amount represents a loan. The raw payload retains
// principal, collateral, refund, interest and their respective units.
/* @__NO_SIDE_EFFECTS__ */
function lendingEvent(action: string): EventTemplate {
  return (args) => {
    const subnet = nonRootSubnet((args as { netuid?: unknown } | null)?.netuid);
    return subnet ? `${action} on ${subnet}.` : null;
  };
}

/* @__NO_SIDE_EFFECTS__ */
function lendingSwitch(mode: string): EventTemplate {
  return (args) => {
    const value = (args as { enabled?: unknown } | null)?.enabled;
    if (typeof value !== "boolean") return null;
    return `${mode} ${value ? "enabled" : "disabled"}.`;
  };
}

/* @__NO_SIDE_EFFECTS__ */
function rootCollateral(action: "locked" | "drawn" | "released"): EventTemplate {
  return (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const amount = exactBalance(callArgValue(args, action));
    if (!subnet || !amount) return null;
    return `${subnet} short collateral ${action} (${amount} τ of root stake).`;
  };
}

/** The holder and validator of a basket event, with one TAO amount. */
function basketEvent(
  args: unknown,
  amount: string,
): { holder: string; basket: string; tao: string } | null {
  const holder = callArgValue(args, "coldkey");
  const hotkey = callArgValue(args, "hotkey");
  const tao = exactBalance(callArgValue(args, amount));
  if (typeof holder !== "string" || !holder || typeof hotkey !== "string" || !hotkey || !tao)
    return null;
  return { holder: addressLabel(holder), basket: `${addressLabel(hotkey)}'s basket`, tao };
}

const EVENT_TEMPLATES: Record<string, EventTemplate> = {
  // A claim stakes its TAO on root; a redemption pays it to free balance.
  "SubtensorModule.BasketClaimed": (args) => {
    const e = basketEvent(args, "tao");
    return e ? `${e.holder} claimed ${e.tao} τ from ${e.basket} into root stake.` : null;
  },
  "SubtensorModule.BasketRedeemed": (args) => {
    const e = basketEvent(args, "tao");
    const shares = shareCount(callArgValue(args, "shares"));
    const left = shareCount(callArgValue(args, "remaining_shares"));
    if (!e || !shares || !left) return null;
    return `${e.holder} redeemed ${shares} shares of ${e.basket} for ${e.tao} τ of free balance, with ${left} shares left.`;
  },
  "SubtensorModule.BasketClaimDustSkipped": (args) => {
    const e = basketEvent(args, "forfeited_tao_est");
    const rows = unsigned(callArgValue(args, "rows"), 32);
    if (!e || rows === null) return null;
    return `${e.holder} left ${rows} dust ${rows === 1n ? "holding" : "holdings"} in ${e.basket}, an estimated ${e.tao} τ.`;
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
    return `A buy long collateral sale on ${subnet} reduced ${addressLabel(holder)}'s lock on ${addressLabel(hotkey)} by ${amount} α.`;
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
    return `${subnet} annualized staker yield ${Number(instant) / 100}% this epoch, ${Number(ema) / 100}% EMA (${paid} α paid on ${stake} α peak stake).`;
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
    if (start !== undefined || end !== undefined) {
      if (
        typeof start !== "number" ||
        typeof end !== "number" ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start
      )
        return null;
      period =
        start === end
          ? `block ${fmtNumber(start)}`
          : `blocks ${fmtNumber(start)}–${fmtNumber(end)}`;
    }
    // The historical field name tao_burned spans both TAO removal modes.
    return `${subnet} pool tax for ${period} removed ${tao} τ and recycled ${alpha} α.`;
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
  "Lending.IsShortingEnabledSet": lendingSwitch("Shorts"),
  "Lending.IsLongingEnabledSet": lendingSwitch("Longs"),
  "Lending.IsBuyLongingEnabledSet": lendingSwitch("Buy longs"),
  "Lending.ShortParamsSet": () => "Short parameters updated.",
  "Lending.LongParamsSet": () => "Long parameters updated.",
  "Lending.LendingParamsSet": () => "Lending parameters updated.",
  "Lending.ShortFundingSet": () => "Short funding mode updated.",
  "Lending.ShortYieldPerRootProportionSet": () => "Short yield multiplier updated.",
  "Lending.LongYieldPerRootProportionSet": () => "Long yield multiplier updated.",
  "Lending.PositionOpened": lendingEvent("Short opened"),
  "Lending.PositionClosed": lendingEvent("Short closed"),
  "Lending.InterestCharged": lendingEvent("Short interest charged"),
  "Lending.ShortDefaulted": (args) => {
    const subnet = nonRootSubnet(callArgValue(args, "netuid"));
    const bought = exactBalance(callArgValue(args, "alpha_bought"));
    const spent = exactBalance(callArgValue(args, "tao_spent"));
    const pool = exactBalance(callArgValue(args, "tao_to_pool"));
    const residual = exactBalance(callArgValue(args, "residual_alpha"));
    if (!subnet || !bought || !spent || !pool || !residual) return null;
    // Before runtime 508 there was no separate reserve burn field.
    const raw = callArgValue(args, "residual_burned");
    const burned = exactBalance(raw);
    if (raw !== undefined && burned === null) return null;
    const burn = burned === null ? "" : `, ${burned} α burned from reserves`;
    return `Short defaulted on ${subnet}. Bought back ${bought} α for ${spent} τ, ${pool} τ to the pool${burn}, ${residual} α residual.`;
  },
  "Lending.ShortRootCollateralLocked": rootCollateral("locked"),
  "Lending.ShortRootCollateralDrawn": rootCollateral("drawn"),
  "Lending.ShortRootCollateralReleased": rootCollateral("released"),
  "Lending.ShortExpired": lendingEvent("Short expired"),
  "Lending.ShortOverdue": lendingEvent("Short overdue"),
  "Lending.ShortSettledOnDissolution": lendingEvent("Short settled at dissolution"),
  "Lending.PositionRekeyed": lendingEvent("Position moved to a new coldkey"),
  "Lending.BuyLongOpened": lendingEvent("Buy long opened"),
  "Lending.BuyLongClosed": lendingEvent("Buy long closed"),
  "Lending.BuyLongDefaulted": lendingEvent("Buy long defaulted"),
  "Lending.BuyLongExpired": lendingEvent("Buy long expired"),
  "Lending.ShortLifted": lendingEvent("Pool liquidity lifted for a short"),
  "Lending.ShortLiftReturned": lendingEvent("Short liquidity returned to the pool"),
  "Lending.CollateralReturnedToOwnerHotkey": lendingEvent("Collateral returned via owner hotkey"),
  "Lending.CollateralReturnRefused": lendingEvent("Collateral return refused"),
  "Lending.LongOpened": lendingEvent("Long opened"),
  "Lending.LongClosed": lendingEvent("Long closed"),
  "Lending.LongInterestCharged": lendingEvent("Long interest charged"),
  "Lending.LongDefaulted": lendingEvent("Long defaulted"),
  "Lending.LongExpired": lendingEvent("Long expired"),
  "Lending.LongSettledOnDissolution": lendingEvent("Long settled at dissolution"),
  "Lending.ShortSqueezeBurned": lendingEvent("TAO burned during a short squeeze"),
  "Balances.Transfer": (args) => {
    const s = summarizeChainEvent(args);
    const amount = s.amountTao == null ? null : formatTao(s.amountTao);
    if (!amount || !s.from) return null;
    return s.to
      ? `Transferred ${amount} from ${addressLabel(s.from)} to ${addressLabel(s.to)}.`
      : `Transferred ${amount} from ${addressLabel(s.from)}.`;
  },
  "Balances.Deposit": amountOnlyEvent("received a deposit of"),
  "Balances.Withdraw": amountOnlyEvent("withdrew"),
  "Balances.Issued": amountOnlyEvent("triggered the issuance of"),
  "Balances.Endowed": (args) => {
    // Real shape: {account, free_balance} -- "free_balance" isn't in
    // summarizeChainEvent's shared AMOUNT_KEYS (that list is reused by
    // every other event template + the raw events table's own Amount
    // column, so it's read directly here instead of widening it).
    const s = summarizeChainEvent(args);
    const record = args && typeof args === "object" && !Array.isArray(args) ? args : null;
    const amount = amountLabel(
      unwrapScalar((record as Record<string, unknown> | null)?.free_balance),
    );
    return s.from && amount ? `${addressLabel(s.from)} was endowed with ${amount}.` : null;
  },
  "TransactionPayment.TransactionFeePaid": amountOnlyEvent("paid a transaction fee of"),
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
    const who = typeof a[0] === "string" ? (a[0] as string) : null;
    const round = fmtNumber(a[3]);
    if (!who || !round) return null;
    return `${addressLabel(who)} committed time-locked weights, revealing at round ${round}.`;
  },
  // Real args: [[netuid], who].
  "SubtensorModule.TimelockedWeightsRevealed": (args) => {
    const a = asPositionalArgs(args);
    if (!a) return null;
    const netuid = positionalNetuid(a[0]);
    const who = typeof a[1] === "string" ? (a[1] as string) : null;
    if (!netuid || !who) return null;
    return `${addressLabel(who)} revealed time-locked weights for ${netuid}.`;
  },
  // Real args: [[netuid], uid, hotkey].
  "SubtensorModule.NeuronRegistered": (args) => {
    const a = asPositionalArgs(args);
    if (!a) return null;
    const netuid = positionalNetuid(a[0]);
    const hotkey = typeof a[2] === "string" ? (a[2] as string) : null;
    if (!netuid) return null;
    return hotkey
      ? `${addressLabel(hotkey)} registered a neuron on ${netuid}.`
      : `A neuron registered on ${netuid}.`;
  },
  // Real args: {coldkey} -- no netuid field on this event at all.
  "SubtensorModule.RootClaimed": (args) => {
    const s = summarizeChainEvent(args);
    return s.from ? `${addressLabel(s.from)} claimed root.` : null;
  },
  // Real args: [coldkey, hotkey, [amount], [amount2], [netuid], version] --
  // positional, both add/remove share this exact shape.
  "SubtensorModule.StakeRemoved": positionalStakeEvent("unstaked"),
  "SubtensorModule.StakeAdded": positionalStakeEvent("staked"),
  // Real args: {owner, hotkey, netuid, incentive, destination} -- "incentive"
  // isn't in summarizeChainEvent's shared AMOUNT_KEYS (see Balances.Endowed's
  // own note), so this reads it directly rather than widening that list.
  "SubtensorModule.AutoStakeAdded": (args) => {
    const record = args && typeof args === "object" && !Array.isArray(args) ? args : null;
    if (!record) return null;
    const r = record as Record<string, unknown>;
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
    const from = typeof a[0] === "string" ? (a[0] as string) : null;
    const to = typeof a[1] === "string" ? (a[1] as string) : null;
    const netuid = positionalNetuid(a[3]);
    const amount = amountLabel(unwrapScalar(a[5]));
    if (!from || !netuid || !amount) return null;
    return to
      ? `${addressLabel(from)} transferred ${amount} of stake to ${addressLabel(to)} on ${netuid}.`
      : `${addressLabel(from)} transferred ${amount} of stake on ${netuid}.`;
  },
  "SubtensorModule.IncentiveAlphaEmittedToMiners": netuidOnlyEvent(
    "Incentive alpha was emitted to miners on",
  ),
  "Drand.NewPulse": () => "A new randomness beacon pulse was recorded.",
  "Ethereum.Executed": () => "An EVM transaction was executed.",
  "Utility.ItemCompleted": () => "A batched call completed.",
  "Utility.BatchCompleted": () => "A batch of calls completed.",
  "MevShield.EncryptedSubmitted": () => "An encrypted MEV-shield bid was submitted.",
  "Commitments.Commitment": netuidOnlyEvent("A commitment was published for"),
  "Proxy.ProxyExecuted": () => "A proxied call was executed.",
};

/**
 * A one-line action sentence for a decoded chain event, or null when no
 * template covers this pallet.method.
 */
export function summarizeEvent(
  pallet: string | null | undefined,
  method: string | null | undefined,
  args: unknown,
): string | null {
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

/** Every `pallet.method` key this module can produce a sentence for -- used by the coverage script. */
export function summarizableCallKeys(): string[] {
  // EXACT-match keys only. AdminUtils is covered by shape instead
  // (patternTemplate -> adminUtilsTemplate), because its call set is uniform
  // and open-ended, so it has no finite key list to enumerate here. A coverage
  // script reading this will understate AdminUtils rather than overstate it,
  // which is the safe direction for a bar that fails on regressions.
  return [...Object.keys(runtimeSettings.settingCalls), ...Object.keys(CALL_TEMPLATES)];
}

/** Every `pallet.method` key this module can produce a sentence for -- used by the coverage script. */
export function summarizableEventKeys(): string[] {
  return [...Object.keys(runtimeSettings.settingEvents), ...Object.keys(EVENT_TEMPLATES)];
}
