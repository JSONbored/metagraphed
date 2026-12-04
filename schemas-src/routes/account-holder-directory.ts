import { z } from "zod";
import { STAKE_CAPITAL_PROVENANCE } from "../stake-capital.ts";
import { ACCOUNT_HOLDER_DIRECTORY_LIMIT } from "../../src/account-holder-directory.ts";

export const AccountHolderDirectoryEntrySchema = z
  .object({
    hotkey: z.string(),
    coldkey: z.string().nullable(),
    subnet_count: z.int().min(0),
    uid_count: z.int().min(0),
    total_stake_tao: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "The address's own stake as a staking account, in TAO: its AlphaV2 shares in every hotkey's pool on every subnet (root included) times that pool's TotalHotkeyAlpha over its TotalHotkeySharesV2, valued at each subnet's newest daily pool price (stamped by stake_priced_at), root's in TAO. 0 when it holds no stake; null when any held subnet has no price, or when capital_source is null. Never metagraph voting weight.",
      ),
    total_emission_tao: z.number().min(0),
    stake_dominance: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe(
        "total_stake_tao over every staking account's stake on the same basis (the newest epoch's pools on priced subnets and root). Null when total_stake_tao is null.",
      ),
  })
  .strict();

const RankingSchema = z
  .array(AccountHolderDirectoryEntrySchema)
  .max(ACCOUNT_HOLDER_DIRECTORY_LIMIT);

export const AccountHolderDirectoryArtifactSchema = z
  .object({
    schema_version: z.literal(1),
    captured_at: z.string().nullable(),
    block_number: z.int().min(0).nullable(),
    account_count: z.int().min(0),
    limit: z.literal(ACCOUNT_HOLDER_DIRECTORY_LIMIT),
    priced_registered_stake_tao: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "The listed addresses' own stake as staking accounts, in TAO, summed (each as total_stake_tao). Null when capital_source is null.",
      ),
    capital_source: STAKE_CAPITAL_PROVENANCE.capital_source.optional(),
    stake_captured_at: STAKE_CAPITAL_PROVENANCE.stake_captured_at.optional(),
    stake_priced_at: STAKE_CAPITAL_PROVENANCE.stake_priced_at.optional(),
    rankings: z
      .object({
        stake: RankingSchema.describe(
          "The addresses holding the most stake as staking accounts (total_stake_tao, ties by hotkey). Empty when capital_source is null.",
        ),
        emission: RankingSchema,
        reach: RankingSchema,
      })
      .strict(),
  })
  .strict();
