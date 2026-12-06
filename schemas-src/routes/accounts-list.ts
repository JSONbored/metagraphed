// GET /api/v1/accounts (types-epic B batch 4, #8058). Live neurons tier
// data -- no static file. Modeled from src/accounts-list.ts's
// buildAccountsList(), cross-checked against the hand-edited
// AccountsListArtifact component it replaces.
//
// No fix needed on `sort`: the hand-edited component's enum
// ["total_stake","total_emission","subnet_count","uid_count",
// "validator_count","stake_dominance","last_active"] matches
// ACCOUNTS_LIST_SORTS exactly.
//
// Capital comes from the stake capital seam (MET-7467): each address's own
// stake as a staking account, never metagraph voting weight, and null without it.
//
// Real finding (bucket a): `subnets[]` was initially modeled without a
// length bound; buildAccountEntry() always slices to
// ACCOUNTS_LIST_SUBNET_LIMIT (10) before returning. Fixed to `.max(10)`,
// matching the hand-edited component's maxItems:10 and the real cap.
//
// AccountsListEntry/AccountsListSubnet are intentionally NOT registered as
// shared components -- AccountsListArtifact is each one's only referrer
// anywhere in schemas/components/*.schema.json (verified via repo-wide $ref
// grep), so both hand-edited component keys become fully orphaned.
import { z } from "zod";
import { ACCOUNTS_LIST_SORTS } from "../../src/accounts-list.ts";
import { STAKE_CAPITAL_PROVENANCE } from "../stake-capital.ts";

/** This route's own vocabulary, owned here so its MCP tool imports rather than restates it (#9799). */
export const ACCOUNTS_LIST_LIST_SORTS_VALUES = ACCOUNTS_LIST_SORTS;

const AccountsListSubnetSchema = z
  .object({
    netuid: z.int().min(0),
    uid: z.int().min(0),
    stake_alpha: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "The address's own stake in this membership's pool (its AlphaV2 shares on this hotkey and subnet times TotalHotkeyAlpha over TotalHotkeySharesV2), in the subnet's alpha (TAO on root). 0 when it holds none; null when capital_source is null.",
      ),
    emission_alpha: z
      .number()
      .min(0)
      .describe(
        "This row's emission in the subnet named by the sibling `netuid`, alpha-denominated on non-root subnets (#2550). netuid 0 (root) is genuine TAO. The RATE PERIOD is one TEMPO -- the subnet's `tempo` hyperparameter, 360 blocks (~20 tempos/day) on effectively every subnet -- not one day: multiply by tempos/day before deriving a daily figure. Renamed from `emission_tao` in #10514.",
      ),
  })
  .strict();

const AccountsListEntrySchema = z
  .object({
    hotkey: z.string(),
    coldkey: z.string().nullable(),
    coldkey_count: z.int().min(0),
    subnet_count: z.int().min(0),
    uid_count: z.int().min(0),
    validator_count: z.int().min(0),
    miner_count: z.int().min(0),
    total_stake_tao: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "The address's own stake as a staking account, in TAO: its AlphaV2 shares in every hotkey's pool on every subnet (root included) times that pool's TotalHotkeyAlpha over its TotalHotkeySharesV2, valued at each subnet's newest daily pool price (stamped by stake_priced_at), root's in TAO. 0 when it holds no stake; null when any held subnet has no price, or when capital_source is null. Never metagraph voting weight.",
      ),
    total_emission_tao: z
      .number()
      .min(0)
      .describe(
        "Cross-subnet total in genuine TAO (#9051): each membership converts through its own subnet's latest SPOT price -- tao_in_pool_tao / alpha_in_pool from that subnet's newest snapshot, root at 1:1 -- before summing, so this is a real TAO value rather than a sum of incomparable per-subnet alpha tokens. Prices are complete by construction (the economics tier carries a price for every subnet, and subnet_snapshots is written from it); a membership whose subnet has no price row is excluded, which under-reports rather than mis-denominates. Marked at SPOT, not at the snapshot's alpha_price_tao, which is the chain's MOVING price (#9408) -- not the live economics alpha_price_tao, the runtime's price: and a lagging average is the wrong mark for what a position is worth -- measured -1.29% against spot on netuid 64 for 2026-08-03. Prices still come from the daily subnet_snapshots rollup, so the valuation can lag up to ~24h behind the live economics tier; the lag is the rollup's, no longer the average's.",
      ),
    stake_dominance: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe(
        "total_stake_tao over every staking account's stake on the same basis (the newest epoch's pools on priced subnets and root). Null when total_stake_tao is null.",
      ),
    latest_captured_at: z.string().nullable(),
    latest_block_number: z.int().nullable(),
    subnets: z
      .array(AccountsListSubnetSchema)
      .max(10)
      .describe(
        "First ten recorded memberships in ascending netuid/uid order.",
      ),
  })
  .strict();

export const AccountsListArtifactSchema = z
  .object({
    schema_version: z.int(),
    sort: z
      .enum(ACCOUNTS_LIST_LIST_SORTS_VALUES)
      .describe(
        "The sort the page is ranked by. total_stake and stake_dominance rank by the address's own stake; a null value ranks last, and ties order by hotkey. When the stake could not be read, a stake sort ranks by total_emission instead, this names total_emission, and sort_unavailable_reason says so.",
      ),
    sort_unavailable_reason: z
      .string()
      .optional()
      .describe(
        "Present only when sort is not the sort asked for: a stake sort whose stake could not be read, ranked by total_emission instead.",
      ),
    limit: z.int().min(1).max(100),
    captured_at: z.string().nullable().optional(),
    block_number: z.int().nullable().optional(),
    account_count: z.int().min(0),
    capital_source: STAKE_CAPITAL_PROVENANCE.capital_source.optional(),
    stake_captured_at: STAKE_CAPITAL_PROVENANCE.stake_captured_at.optional(),
    stake_priced_at: STAKE_CAPITAL_PROVENANCE.stake_priced_at.optional(),
    accounts: z.array(AccountsListEntrySchema),
  })
  .strict();
export type AccountsListArtifact = z.infer<typeof AccountsListArtifactSchema>;
