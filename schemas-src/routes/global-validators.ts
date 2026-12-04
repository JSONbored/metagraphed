// GET /api/v1/validators (types-epic B batch 7, #8061). Live neurons tier
// data -- no static file. Modeled from src/metagraph-neurons.ts's
// buildGlobalValidators(), cross-checked against the hand-edited
// GlobalValidatorsArtifact component it replaces.
//
// ColdkeyIdentitySchema is exported (not registered) so validator-detail.ts
// and compare-validators.ts can reuse it directly -- ColdkeyIdentity's 3
// hand-edited referrers (GlobalValidatorEntry, ValidatorDetailArtifact,
// CompareValidatorEntry) are ALL converted together in this batch (verified
// via repo-wide $ref grep), so the hand-edited component key becomes fully
// orphaned. GlobalValidatorSubnet is intentionally NOT registered either --
// GlobalValidatorEntry is its only referrer -- so that hand-edited key also
// becomes fully orphaned.
import { z } from "zod";
import { GLOBAL_VALIDATOR_SORTS } from "../../src/metagraph-neurons.ts";

/** This route's own vocabulary, owned here so its MCP tool imports rather than restates it (#9799). */
export const GLOBAL_VALIDATORS_VALIDATOR_SORTS_VALUES = GLOBAL_VALIDATOR_SORTS;

export const ColdkeyIdentitySchema = z
  .object({
    has_identity: z.boolean(),
    name: z.string().nullable(),
    url: z.url().nullable(),
    github: z.url().nullable(),
    image: z.url().nullable(),
    discord: z.string().max(200).nullable(),
    description: z.string().nullable(),
    additional: z.string().nullable(),
    captured_at: z.string().nullable(),
  })
  .strict()
  .describe(
    "Self-reported on-chain identity (SubtensorModule::set_identity) for a `coldkey`.",
  );

const GlobalValidatorSubnetSchema = z
  .object({
    netuid: z.int().min(0),
    uid: z.int().min(0),
    stake_alpha: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "Legacy field name for observed subnet voting weight from metagraph stake_tao: alpha + tao_weight * root for non-root memberships. Root influence can repeat across subnets. This is not independent alpha principal, cannot be valued as holdings, and must not be summed across subnets.",
      ),
    emission_alpha: z
      .number()
      .min(0)
      .describe(
        "This row's observed emission on the subnet named by the sibling `netuid`. It remains independent of the legacy voting-weight field and does not establish investment yield. Renamed from `emission_tao` in #10514.",
      ),
    validator_trust: z.number().nullable(),
  })
  .strict();

export const GlobalValidatorEntrySchema = z
  .object({
    hotkey: z.string(),
    featured: z.boolean(),
    coldkey: z.string().nullable(),
    coldkey_identity: ColdkeyIdentitySchema.nullable(),
    coldkey_count: z.int().min(0),
    subnet_count: z.int().min(0),
    uid_count: z.int().min(0),
    take: z.number().nullable(),
    total_stake_tao: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "Deprecated compatibility field; always null. The metagraph records subnet voting weight (alpha + tao_weight * root), not independent delegated principal. Pricing or summing that weight cannot measure holdings value; null is unavailable, never zero.",
      )
      .meta({ deprecated: true }),
    root_stake_tao: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "Deprecated compatibility field; always null. The metagraph records subnet voting weight (alpha + tao_weight * root), not independent delegated principal. Pricing or summing that weight cannot measure holdings value; null is unavailable, never zero.",
      )
      .meta({ deprecated: true }),
    alpha_stake_tao: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "Deprecated compatibility field; always null. The metagraph records subnet voting weight (alpha + tao_weight * root), not independent delegated principal. Pricing or summing that weight cannot measure holdings value; null is unavailable, never zero.",
      )
      .meta({ deprecated: true }),
    total_emission_tao: z
      .number()
      .min(0)
      .describe(
        "Cross-subnet total in genuine TAO (#9051): each membership converts through its own subnet's latest SPOT price -- tao_in_pool_tao / alpha_in_pool from that subnet's newest snapshot, root at 1:1 -- before summing, so this is a real TAO value rather than a sum of incomparable per-subnet alpha tokens. Prices are complete by construction (the economics tier carries a price for every subnet, and subnet_snapshots is written from it); a membership whose subnet has no price row is excluded, which under-reports rather than mis-denominates. Marked at SPOT, not at the snapshot's alpha_price_tao, which is the chain's MOVING price (#9408) -- not the live economics alpha_price_tao, the runtime's price: and a lagging average is the wrong mark for what a position is worth -- measured -1.29% against spot on netuid 64 for 2026-08-03. Prices still come from the daily subnet_snapshots rollup, so the valuation can lag up to ~24h behind the live economics tier; the lag is the rollup's, no longer the average's.",
      ),
    nominator_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Distinct coldkeys with stake delegated to this validator's hotkey, from the poller's exhaustive SubtensorModule::Alpha scan (24h cadence). A validator absent from a FRESH scan reads as 0 rather than null: the pass covers the whole keyspace, so absence is a confirmed zero rather than a gap (#9314). null means the scan itself is stale or unavailable -- the count is unknown, not zero.",
      ),
    apy_estimate: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "Deprecated compatibility field; always null because independently measured investment principal is unavailable. Voting weight is not an APY denominator; null is unknown, never zero yield.",
      )
      .meta({ deprecated: true }),
    apy_estimate_eligible_subnet_count: z
      .int()
      .min(0)
      .describe("Always 0 while investment principal is unavailable."),
    realized_return_1d: z
      .number()
      .nullable()
      .describe(
        "Deprecated compatibility field; always null since #12015. Changes in delegated stake include deposits, withdrawals and price moves, so the former balance-change calculation did not measure investment return. Flow-neutral performance is unavailable; do not treat null as zero.",
      )
      .meta({ deprecated: true }),
    realized_return_1d_as_of: z
      .string()
      .nullable()
      .describe(
        "Deprecated compatibility field; always null with realized_return_1d. No investment-return measurement window is available.",
      )
      .meta({ deprecated: true }),
    realized_return_1w: z
      .number()
      .nullable()
      .describe(
        "Deprecated compatibility field; always null since #12015. Changes in delegated stake include deposits, withdrawals and price moves, so the former balance-change calculation did not measure investment return. Flow-neutral performance is unavailable; do not treat null as zero.",
      )
      .meta({ deprecated: true }),
    realized_return_1w_as_of: z
      .string()
      .nullable()
      .describe(
        "Deprecated compatibility field; always null with realized_return_1w. No investment-return measurement window is available.",
      )
      .meta({ deprecated: true }),
    realized_return_1m: z
      .number()
      .nullable()
      .describe(
        "Deprecated compatibility field; always null since #12015. Changes in delegated stake include deposits, withdrawals and price moves, so the former balance-change calculation did not measure investment return. Flow-neutral performance is unavailable; do not treat null as zero.",
      )
      .meta({ deprecated: true }),
    realized_return_1m_as_of: z
      .string()
      .nullable()
      .describe(
        "Deprecated compatibility field; always null with realized_return_1m. No investment-return measurement window is available.",
      )
      .meta({ deprecated: true }),
    stake_dominance: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe(
        "Always null: voting weight does not establish a common holdings-value denominator across validators.",
      ),
    avg_validator_trust: z.number().nullable(),
    max_validator_trust: z.number().nullable(),
    latest_captured_at: z.string().nullable(),
    latest_block_number: z.int().min(0).nullable(),
    subnets: z.array(GlobalValidatorSubnetSchema).max(10),
  })
  .strict();

export const GlobalValidatorsArtifactSchema = z
  .object({
    schema_version: z.int(),
    sort: z.enum(GLOBAL_VALIDATORS_VALIDATOR_SORTS_VALUES),
    // #8251: 2000 cap (was 100) permits a full public validator scan in one
    // request -- mirrors GLOBAL_VALIDATOR_LIMIT_MAX in src/metagraph-neurons.ts.
    // The website directory now uses its own server-side projection instead.
    limit: z.int().min(1).max(2000),
    block_number: z.int().min(0).nullable(),
    captured_at: z.string().nullable(),
    validator_count: z.int().min(0),
    validators: z.array(GlobalValidatorEntrySchema),
  })
  .strict();
export type GlobalValidatorsArtifact = z.infer<
  typeof GlobalValidatorsArtifactSchema
>;
