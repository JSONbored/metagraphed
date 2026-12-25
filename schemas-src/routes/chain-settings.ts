// SubtensorModule settings served inside two answers: a subnet's
// (/subnets/{netuid}/hyperparameters `settings`) and the network's
// (/network/parameters `limits`). Built by src/chain-settings.ts.
import { z } from "zod";

const integer = (text: string) => z.int().min(0).nullable().describe(text);
const ratio = (text: string) =>
  z.number().min(0).max(1).nullable().describe(text);

/** What says which values the chain holds and which its runtime supplies. */
const READING = {
  observed_block: z.int().min(0).describe("The block the values were read at."),
  runtime_defaults: z
    .array(z.string())
    .describe(
      "The settings above that the chain holds no value for: each shows the default its runtime declares.",
    ),
  defaults_spec_version: z
    .int()
    .min(0)
    .describe("The runtime version those defaults were declared by."),
};

export const SubnetSettingsSchema = z
  .object({
    recycle_or_burn: z
      .enum(["burn", "recycle"])
      .nullable()
      .describe(
        "What the chain does with the miner incentive the owner's own UIDs earn: burn it, or recycle it so it can be emitted again.",
      ),
    owner_immune_uid_limit: integer(
      "How many of the owner's UIDs are protected from being pruned.",
    ),
    min_allowed_uids: integer(
      "The fewest UID slots the subnet can be trimmed to.",
    ),
    min_non_immune_uids: integer(
      "UIDs that must stay prunable, whatever immunity the others hold.",
    ),
    pow_registration_allowed: z
      .boolean()
      .nullable()
      .describe("Whether the subnet's proof-of-work registration is on."),
    liquid_alpha_consensus_mode: z
      .enum(["current", "previous", "auto"])
      .nullable()
      .describe("Which consensus liquid alpha compares weights with."),
    max_timelocked_commits_per_hotkey: integer(
      "Encrypted weight commits one hotkey can have waiting in an epoch.",
    ),
    price_ema_halving_blocks: integer(
      "Blocks over which the subnet's moving price average halves its distance to the price.",
    ),
    collateral_lock_share_ratio: ratio(
      "The share of a registration's price locked as the miner's collateral rather than burned; 0 is no collateral.",
    ),
    collateral_drain_ratio: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "Alpha of locked collateral released for each alpha of emission the hotkey earns.",
      ),
    ...READING,
  })
  .strict()
  .describe(
    "Settings the subnet holds beyond its hyperparameter block, read from its stored record.",
  );

export const NetworkLimitsSchema = z
  .object({
    tx_rate_limit_blocks: integer(
      "Blocks a key waits between rate-limited key changes, such as a hotkey swap.",
    ),
    delegate_take_rate_limit_blocks: integer(
      "Blocks between increases of a validator's take.",
    ),
    childkey_take_rate_limit_blocks: integer(
      "Blocks between changes of a child key's take.",
    ),
    subnet_registration_rate_limit_blocks: integer(
      "Blocks between subnet registrations, network-wide.",
    ),
    owner_hyperparameter_rate_limit_tempos: integer(
      "Tempos a subnet's owner waits between changes of one hyperparameter.",
    ),
    weights_version_rate_limit_tempos: integer(
      "Tempos between changes of a subnet's weights version.",
    ),
    admin_freeze_window_blocks: integer(
      "Blocks at the end of each tempo in which a subnet's settings cannot be changed.",
    ),
    root_unstake_wait_blocks: integer(
      "Blocks root stake must be held before it can leave root; 0 is no wait.",
    ),
    coldkey_swap_delay_blocks: integer(
      "Blocks between announcing a coldkey swap and being able to perform it.",
    ),
    subnet_start_delay_blocks: integer(
      "Blocks after registration before a subnet can be started.",
    ),
    subnet_dissolve_delay_blocks: integer(
      "Blocks between scheduling a subnet's dissolution and its execution.",
    ),
    subnet_immunity_blocks: integer(
      "Blocks after registration in which a subnet cannot be pruned.",
    ),
    subnet_limit: integer("The most subnets the network holds."),
    min_subnet_lock_tao: z
      .number()
      .min(0)
      .nullable()
      .describe("The least TAO registering a subnet costs."),
    max_epochs_per_block: integer("The most subnet epochs one block runs."),
    min_activity_cutoff_blocks: integer(
      "The lowest activity cutoff a subnet can set.",
    ),
    min_delegate_take_ratio: ratio("The lowest take a validator can set."),
    max_delegate_take_ratio: ratio("The highest take a validator can set."),
    min_childkey_take_ratio: ratio("The lowest child-key take allowed."),
    max_childkey_take_ratio: ratio("The highest child-key take allowed."),
    ...READING,
  })
  .strict()
  .describe(
    "Network-wide waits and bounds, read from stored state. Mainnet only.",
  );
