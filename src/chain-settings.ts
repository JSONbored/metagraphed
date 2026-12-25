// SubtensorModule settings served beside a subnet's hyperparameters and the
// network parameters: the ones the runtime's own hyperparameter call and the
// live reads leave out. Shared by REST, GraphQL and MCP.
//
// AN UNSET SETTING IS NOT A ZERO AND NOT UNKNOWN. Most of these hold no value
// on chain, and the runtime then uses the default its metadata declares. So
// each setting carries that default, `runtime_defaults` names the settings it
// answered for, and `defaults_spec_version` says which runtime declared them.

import type { z } from "zod";
import type {
  NetworkLimitsSchema,
  SubnetSettingsSchema,
} from "../schemas-src/routes/chain-settings.ts";
import {
  selectedChainSettingsStore,
  type ChainSettingsRead,
} from "./chain-settings-store.ts";
import { DEFAULT_CHAIN_NETWORK, type ChainNetworkId } from "./chain-network.ts";

export type SubnetSettings = z.infer<typeof SubnetSettingsSchema>;
export type NetworkLimits = z.infer<typeof NetworkLimitsSchema>;

/** The runtime whose metadata declared every default below. */
export const SETTINGS_DEFAULTS_SPEC_VERSION = 602;

type Decode<T> = (value: unknown) => T | null;

const integer: Decode<number> = (value) => {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};
/** A u16 or PerU16 share of 65535. */
const share: Decode<number> = (value) => {
  const raw = integer(value);
  return raw === null || raw > 65535 ? null : raw / 65535;
};
/** Rao as TAO. */
const tao: Decode<number> = (value) => {
  const raw = integer(value);
  return raw === null ? null : raw / 1e9;
};
const flag: Decode<boolean> = (value) =>
  typeof value === "boolean" ? value : null;
/** A U64F64, decoded as its `{bits}`. */
const fixed: Decode<number> = (value) => {
  const bits = (value as { bits?: unknown } | null)?.bits;
  return typeof bits === "string" && /^\d+$/.test(bits)
    ? Number(bits) / 2 ** 64
    : null;
};
/** An enum variant's name, in lower case. */
const variant =
  <T extends string>(...names: readonly T[]): Decode<T> =>
  (value) =>
    names.find((name) => name === String(value).toLowerCase()) ?? null;

/** A setting: the storage item it is read from, in the census's spelling, how
 * its value decodes, and the default the runtime declares for it. */
interface Setting<T> {
  item: string;
  decode: Decode<T>;
  unset: T;
}
type Settings<T> = {
  [
    K in Exclude<
      keyof T,
      "observed_block" | "runtime_defaults" | "defaults_spec_version"
    >
  ]: Setting<NonNullable<T[K]>>;
};

export const SUBNET_SETTINGS: Settings<SubnetSettings> = {
  recycle_or_burn: {
    item: "recycle_or_burn",
    decode: variant("burn", "recycle"),
    unset: "burn",
  },
  owner_immune_uid_limit: {
    item: "immune_owner_uids_limit",
    decode: integer,
    unset: 1,
  },
  min_allowed_uids: { item: "min_allowed_uids", decode: integer, unset: 64 },
  min_non_immune_uids: {
    item: "min_non_immune_uids",
    decode: integer,
    unset: 10,
  },
  pow_registration_allowed: {
    item: "network_pow_registration_allowed",
    decode: flag,
    unset: false,
  },
  liquid_alpha_consensus_mode: {
    item: "liquid_alpha_consensus_mode",
    decode: variant("current", "previous", "auto"),
    unset: "auto",
  },
  max_timelocked_commits_per_hotkey: {
    item: "max_timelocked_commits_per_hotkey",
    decode: integer,
    unset: 10,
  },
  price_ema_halving_blocks: {
    item: "ema_price_halving_blocks",
    decode: integer,
    unset: 201_600,
  },
  collateral_lock_share_ratio: {
    item: "collateral_lock_share",
    decode: share,
    unset: 0,
  },
  collateral_drain_ratio: {
    item: "collateral_drain_ratio",
    decode: fixed,
    unset: 1,
  },
};

export const NETWORK_LIMITS: Settings<NetworkLimits> = {
  tx_rate_limit_blocks: {
    item: "tx_rate_limit",
    decode: integer,
    unset: 1000,
  },
  delegate_take_rate_limit_blocks: {
    item: "tx_delegate_take_rate_limit",
    decode: integer,
    unset: 216_000,
  },
  childkey_take_rate_limit_blocks: {
    item: "tx_childkey_take_rate_limit",
    decode: integer,
    unset: 216_000,
  },
  subnet_registration_rate_limit_blocks: {
    item: "network_rate_limit",
    decode: integer,
    unset: 7200,
  },
  owner_hyperparameter_rate_limit_tempos: {
    item: "owner_hyperparam_rate_limit",
    decode: integer,
    unset: 2,
  },
  weights_version_rate_limit_tempos: {
    item: "weights_version_key_rate_limit",
    decode: integer,
    unset: 5,
  },
  admin_freeze_window_blocks: {
    item: "admin_freeze_window",
    decode: integer,
    unset: 10,
  },
  root_unstake_wait_blocks: {
    item: "root_stake_unlock_interval",
    decode: integer,
    unset: 0,
  },
  coldkey_swap_delay_blocks: {
    item: "coldkey_swap_announcement_delay",
    decode: integer,
    unset: 36_000,
  },
  subnet_start_delay_blocks: {
    item: "start_call_delay",
    decode: integer,
    unset: 0,
  },
  subnet_dissolve_delay_blocks: {
    item: "dissolve_network_schedule_duration",
    decode: integer,
    unset: 36_000,
  },
  subnet_immunity_blocks: {
    item: "network_immunity_period",
    decode: integer,
    unset: 1_296_000,
  },
  subnet_limit: { item: "subnet_limit", decode: integer, unset: 128 },
  min_subnet_lock_tao: {
    item: "network_min_lock_cost",
    decode: tao,
    unset: 1000,
  },
  max_epochs_per_block: {
    item: "max_epochs_per_block",
    decode: integer,
    unset: 2,
  },
  min_activity_cutoff_blocks: {
    item: "min_activity_cutoff",
    decode: integer,
    unset: 360,
  },
  min_delegate_take_ratio: {
    item: "min_delegate_take",
    decode: share,
    unset: 0,
  },
  max_delegate_take_ratio: {
    item: "max_delegate_take",
    decode: share,
    unset: 11796 / 65535,
  },
  min_childkey_take_ratio: {
    item: "min_childkey_take",
    decode: share,
    unset: 0,
  },
  max_childkey_take_ratio: {
    item: "max_childkey_take",
    decode: share,
    unset: 11796 / 65535,
  },
};

/** Every setting of a table under one reading. A held value that does not
 * decode is null, never the default: the chain holds something else. */
export function buildSettings<T>(
  settings: Record<string, Setting<unknown>>,
  read: ChainSettingsRead,
): T {
  const out: Record<string, unknown> = { observed_block: read.block_number };
  const defaults: string[] = [];
  for (const [field, setting] of Object.entries(settings)) {
    if (Object.hasOwn(read.values, setting.item))
      out[field] = setting.decode(read.values[setting.item]);
    else {
      out[field] = setting.unset;
      defaults.push(field);
    }
  }
  out.runtime_defaults = defaults;
  out.defaults_spec_version = SETTINGS_DEFAULTS_SPEC_VERSION;
  return out as T;
}

/** One subnet's settings, or null when no store answers for it. */
export async function loadSubnetSettings(
  env: unknown,
  netuid: number,
): Promise<SubnetSettings | null> {
  const store = selectedChainSettingsStore(env);
  if (!store) return null;
  try {
    const read = await store.subnet(netuid);
    return read && buildSettings<SubnetSettings>(SUBNET_SETTINGS, read);
  } catch (error) {
    console.error("subnet settings store read failed:", error);
    return null;
  }
}

const LIMIT_ITEMS = Object.values(NETWORK_LIMITS).map(({ item }) => item);

/** The network-wide limits, or null when no store answers. The stored state
 * is mainnet's, so another network has none. */
export async function loadNetworkLimits(
  env: unknown,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<NetworkLimits | null> {
  const store = selectedChainSettingsStore(env);
  if (!store || network !== DEFAULT_CHAIN_NETWORK) return null;
  try {
    const read = await store.network(LIMIT_ITEMS);
    return read && buildSettings<NetworkLimits>(NETWORK_LIMITS, read);
  } catch (error) {
    console.error("network limits store read failed:", error);
    return null;
  }
}
