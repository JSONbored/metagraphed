// The state schema's validity-range tables, as a producer's rows read into
// them: each one's key, the values a change is told by, and the columns that
// follow from the key. The live passes (src/db/state-sync.ts and the files
// beside it) and the walk of older blocks (src/db/state-history.ts) write the
// same rows through these, so the two never come to disagree on a column.

import { key, type RangeSource, typedArray } from "./state-sync-sql.ts";

const byNetuid = ["netuid", "r.netuid"] as const;
const byHotkey = ["hotkey", key("hotkey")] as const;
const byColdkey = ["coldkey", key("coldkey")] as const;
const byIndex = ["netuid_index", "r.netuid_index"] as const;

export const STAKE_SHARES: RangeSource = {
  table: "stake_shares",
  record: "coldkey text, hotkey text, netuid integer, shares numeric",
  keys: [byColdkey, byHotkey, byNetuid],
  values: [["shares", "r.shares"]],
};

/** `param` is the name's id in the parameter dimension (paramIds). */
export const SUBNET_HYPERPARAMS: RangeSource = {
  table: "subnet_hyperparams",
  record: "netuid integer, param smallint, value numeric",
  keys: [byNetuid, ["param", "r.param"]],
  values: [["value", "r.value"]],
};

export const CHAIN_PARAMS: RangeSource = {
  table: "chain_params",
  record: "param smallint, value numeric",
  keys: [["param", "r.param"]],
  values: [["value", "r.value"]],
};

export const NEURON_REGISTRATIONS: RangeSource = {
  table: "neuron_registrations",
  record:
    "netuid integer, uid integer, hotkey text, coldkey text, registered_at_block bigint",
  keys: [byNetuid, ["uid", "r.uid"]],
  values: [
    byHotkey,
    byColdkey,
    ["registered_at_block", "r.registered_at_block"],
  ],
};

export const AXONS: RangeSource = {
  table: "axons",
  record:
    "netuid integer, hotkey text, ip text, port integer, ip_type smallint, " +
    "protocol smallint, version bigint, served_block bigint",
  keys: [byNetuid, byHotkey],
  values: [
    ["ip", "r.ip::inet"],
    ["port", "r.port"],
    ["ip_type", "r.ip_type"],
    ["protocol", "r.protocol"],
    ["version", "r.version"],
    ["served_block", "r.served_block"],
  ],
};

const childKeys = [
  ["parent", key("parent")],
  byNetuid,
  ["child", key("child")],
] as const;
export const CHILD_KEYS: RangeSource = {
  table: "child_keys",
  record: "parent text, netuid integer, child text, proportion numeric",
  keys: childKeys,
  values: [["proportion", "r.proportion"]],
};
export const PENDING_CHILD_KEYS: RangeSource = {
  table: "pending_child_keys",
  record:
    "parent text, netuid integer, child text, proportion numeric, cool_down_block bigint",
  keys: childKeys,
  values: [
    ["proportion", "r.proportion"],
    ["cool_down_block", "r.cool_down_block"],
  ],
};

export const DELEGATE_TAKES: RangeSource = {
  table: "delegate_takes",
  record: "hotkey text, take integer",
  keys: [byHotkey],
  values: [["take", "r.take"]],
};
export const CHILDKEY_TAKES: RangeSource = {
  table: "childkey_takes",
  record: "hotkey text, netuid integer, take integer",
  keys: [byHotkey, byNetuid],
  values: [["take", "r.take"]],
};

const lockRecord = "locked_mass text, conviction text, last_update bigint";
const lockValues = [
  ["locked_mass", "r.locked_mass::bigint"],
  ["conviction", "r.conviction::numeric"],
  ["last_update", "r.last_update"],
] as const;
export const STAKE_LOCKS: RangeSource = {
  table: "stake_locks",
  record: `coldkey text, netuid integer, hotkey text, ${lockRecord}`,
  keys: [byColdkey, byNetuid, byHotkey],
  values: lockValues,
};
export const HOTKEY_LOCKS: RangeSource = {
  table: "hotkey_locks",
  record: `netuid integer, hotkey text, decaying boolean, ${lockRecord}`,
  keys: [byNetuid, byHotkey, ["decaying", "r.decaying"]],
  values: lockValues,
};
export const DECAYING_LOCKS: RangeSource = {
  table: "decaying_locks",
  record: "coldkey text, netuid integer, decaying boolean",
  keys: [byColdkey, byNetuid],
  values: [["decaying", "r.decaying"]],
};

export const WEIGHTS: RangeSource = {
  table: "weights",
  record: "netuid_index integer, uid integer, targets jsonb, weights jsonb",
  keys: [byIndex, ["uid", "r.uid"]],
  values: [
    ["targets", typedArray("targets", "integer")],
    ["weights", typedArray("weights", "integer")],
  ],
};

export const PROMETHEUS: RangeSource = {
  table: "prometheus",
  record:
    "netuid integer, hotkey text, ip text, ip_type smallint, port integer, version bigint, block bigint",
  keys: [byNetuid, byHotkey],
  values: [
    ["ip", "r.ip::inet"],
    ["port", "r.port"],
    ["ip_type", "r.ip_type"],
    ["version", "r.version"],
    ["served_block", "r.block"],
  ],
};
export const NEURON_CERTIFICATES: RangeSource = {
  table: "neuron_certificates",
  record: "netuid integer, hotkey text, algorithm smallint, public_key text",
  keys: [byNetuid, byHotkey],
  values: [
    ["algorithm", "r.algorithm"],
    ["public_key", key("public_key")],
  ],
};

export const WEIGHT_COMMITS: RangeSource = {
  table: "weight_commits",
  record: "netuid_index integer, hotkey text, commits jsonb",
  keys: [byIndex, byHotkey],
  values: [["commits", "r.commits"]],
};
export const EPOCH_WEIGHT_COMMITS: RangeSource = {
  table: "epoch_weight_commits",
  record: "netuid_index integer, epoch bigint, item text, commits jsonb",
  keys: [byIndex, ["epoch", "r.epoch"], ["item", "r.item"]],
  values: [["commits", "r.commits"]],
};

export const CHILDKEY_THRESHOLDS: RangeSource = {
  table: "childkey_thresholds",
  record: "parent text, pending_check boolean, suspended boolean",
  keys: [["parent", key("parent")]],
  values: [
    ["pending_check", "r.pending_check"],
    ["suspended", "r.suspended"],
  ],
};

export const HOTKEY_OWNERS: RangeSource = {
  table: "hotkey_owners",
  record: "hotkey text, coldkey text",
  keys: [byHotkey],
  values: [byColdkey],
};

/** `item` is the storage item's id in state.storage_items. */
export const STORAGE_VALUES: RangeSource = {
  table: "storage_values",
  record:
    "item smallint, key text, netuid integer, accounts jsonb, key_parts jsonb, value jsonb",
  keys: [
    ["item", "r.item"],
    ["key", key("key")],
  ],
  values: [["value", "r.value"]],
  // Derived from the key: written when a row opens, never compared.
  extra: [
    byNetuid,
    [
      "accounts",
      "ARRAY(SELECT decode(substr(e.v, 3), 'hex') FROM " +
        "jsonb_array_elements_text(r.accounts) WITH ORDINALITY AS e(v, o) ORDER BY e.o)",
    ],
    ["key_parts", "r.key_parts"],
  ],
};

export const ACCOUNT_INFO: RangeSource = {
  table: "account_info",
  record:
    "account text, nonce bigint, consumers bigint, providers bigint, " +
    "sufficients bigint, flags text",
  keys: [["account", key("account")]],
  values: [
    ["nonce", "r.nonce"],
    ["consumers", "r.consumers"],
    ["providers", "r.providers"],
    ["sufficients", "r.sufficients"],
    ["flags", "r.flags::numeric"],
  ],
};

/** The metagraph's per-UID arrays, by their element type (migration 0070). */
export const EPOCH_ARRAYS = [
  ["active", "boolean"],
  ["validator_permit", "boolean"],
  ["consensus", "integer"],
  ["incentive", "integer"],
  ["dividends", "integer"],
  ["validator_trust", "integer"],
  ["emission", "bigint"],
  ["alpha_stake", "bigint"],
  ["tao_stake", "bigint"],
  ["total_stake", "bigint"],
  ["last_update", "bigint"],
] as const;

/** A mechanism's own per-UID arrays (migration 0117). */
export const MECHANISM_ARRAYS = [
  ["incentive", "integer"],
  ["last_update", "bigint"],
] as const;
