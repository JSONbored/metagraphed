// GET /api/v1/accounts/{ss58}/portfolio (types-epic B batch 4, #8058). Live
// neurons store-tier data -- no static file. Modeled from
// src/account-portfolio.ts's buildAccountPortfolio(). Capital and yield come
// from the stake state's pools (MET-7467), never metagraph voting weight.
//
// Bucket (c) note: the hand-edited component wrapped `stake_concentration`
// as `anyOf: [$ref ConcentrationMetrics, null]`; the generated schema is a
// bare `$ref` because ConcentrationMetricsSchema (shared.ts) is already
// `.nullable()` at its own root -- same effective nullability, different
// JSON Schema encoding of it. PortfolioPosition's `positions[]` items are
// `.strict()` here (additionalProperties: false) vs the hand-edited
// `additionalProperties: true` -- buildAccountPortfolio() always emits
// exactly these 11 fields per position, never more, so tightening to strict
// matches reality without narrowing what the real builder ever returns.
//
// PortfolioPosition is intentionally NOT registered as a shared component --
// AccountPortfolioArtifact is its only referrer anywhere in schemas/
// components/*.schema.json (verified via repo-wide $ref grep), so the
// hand-edited component key becomes fully orphaned.
import { z } from "zod";
import { ConcentrationMetricsSchema } from "../shared.ts";
import {
  STAKE_CAPITAL_PROVENANCE,
  YIELD_DESCRIPTION,
  YIELD_EVIDENCE,
} from "../stake-capital.ts";

const PortfolioPositionSchema = z
  .object({
    netuid: z.int().min(0),
    uid: z.int().nullable(),
    role: z.enum(["validator", "miner"]),
    active: z.boolean(),
    stake_alpha: z
      .number()
      .nullable()
      .describe(
        "This address's own alpha in this membership's pool (TAO on root) as a staking account: its AlphaV2 shares on (this hotkey, netuid) times the pool's TotalHotkeyAlpha over its TotalHotkeySharesV2. Never the pool's total, which is every nominator's; 0 when the address holds no shares there. Null when capital_source is null.",
      ),
    emission_alpha: z
      .number()
      .describe(
        "This row's emission in the subnet named by the sibling `netuid`, alpha-denominated outside root. netuid 0 (root) is genuine TAO. The RATE PERIOD is one TEMPO -- the subnet's `tempo` hyperparameter, 360 blocks (~20 tempos/day) on effectively every subnet -- not one day: multiply by tempos/day before deriving a daily figure. Renamed from `emission_tao` in #10514 -- see that sibling for why this one payload could not keep the on-chain name.",
      ),
    rank: z.number().nullable(),
    trust: z.number().nullable(),
    incentive: z.number().nullable(),
    dividends: z.number().nullable(),
    yield: z
      .number()
      .nullable()
      .describe("This membership pool's yield. " + YIELD_DESCRIPTION),
    pool_growth_7d: YIELD_EVIDENCE.pool_growth_7d,
    yield_unavailable_reason: YIELD_EVIDENCE.yield_unavailable_reason,
  })
  .strict()
  .describe(
    "One hotkey membership with observed scores, native emission, this address's own stake in its pool and the pool's yield, in netuid/uid order.",
  );

const AccountStakeBreakdownSchema = z
  .object({
    root_stake_tao: z.number().nonnegative().describe("Root principal in TAO."),
    alpha_stake_tao: z
      .number()
      .nonnegative()
      .nullable()
      .describe(
        "Sum of the published subnet values, in TAO. Null when any held subnet has no price.",
      ),
    subnets: z.array(
      z
        .object({
          netuid: z.int().positive(),
          hotkey_count: z.int().positive(),
          stake_alpha: z.number().nonnegative(),
          stake_tao: z.number().nonnegative().nullable(),
          priced_at: z.string().nullable(),
        })
        .strict()
        .describe(
          "This account's alpha in one application subnet, summed across hotkeys. The TAO value and its price time can be unavailable.",
        ),
    ),
  })
  .strict();

export const AccountPortfolioArtifactSchema = z
  .object({
    schema_version: z.int(),
    ss58: z.string(),
    captured_at: z.string().nullable(),
    subnet_count: z.int().min(0),
    position_count: z.int().min(0),
    validator_count: z.int().min(0),
    miner_count: z.int().min(0),
    total_stake_tao: z
      .number()
      .nullable()
      .describe(
        "This address's own stake as a staking account across every pool it holds shares in, root included, in TAO: each position's alpha valued at its subnet's newest daily pool price (stamped by stake_priced_at), plus Root principal in TAO. Null when any held subnet has no price, or when capital_source is null. A confirmed empty position has a value of zero.",
      ),
    stake_breakdown: AccountStakeBreakdownSchema.nullable()
      .optional()
      .describe(
        "Root principal and application subnet positions from the same pool-backed read as total_stake_tao. Published values reconcile at rao precision. Null when the read is unavailable. Older cached responses can omit it.",
      ),
    total_emission_tao: z
      .number()
      .describe(
        "Cross-subnet total in genuine TAO (#9051): each membership converts through its own subnet's latest SPOT price -- tao_in_pool_tao / alpha_in_pool from that subnet's newest snapshot, root at 1:1 -- before summing, so this is a real TAO value rather than a sum of incomparable per-subnet alpha tokens. Prices are complete by construction (the economics tier carries a price for every subnet, and subnet_snapshots is written from it); a membership whose subnet has no price row is excluded, which under-reports rather than mis-denominates. Marked at SPOT, not at the snapshot's alpha_price_tao, which is the chain's MOVING price (#9408) -- not the live economics alpha_price_tao, the runtime's price: and a lagging average is the wrong mark for what a position is worth -- measured -1.29% against spot on netuid 64 for 2026-08-03. Prices still come from the daily subnet_snapshots rollup, so the valuation can lag up to ~24h behind the live economics tier; the lag is the rollup's, no longer the average's.",
      ),
    overall_yield: z
      .number()
      .nullable()
      .describe(
        "The TAO-weighted mean yield of this address's own positions. " +
          YIELD_DESCRIPTION.replace(
            "A pool's own",
            "Each position's pool's own",
          ),
      ),
    ...YIELD_EVIDENCE,
    // Keep the existing nullable compatibility key; source voting weight
    // cannot establish holdings-value concentration even with memberships.
    stake_concentration: ConcentrationMetricsSchema.nullable().describe(
      "Always null: holdings-value concentration is not computed.",
    ),
    ...STAKE_CAPITAL_PROVENANCE,
    positions: z.array(PortfolioPositionSchema),
  })
  .strict()
  .describe(
    "One hotkey's cross-subnet memberships, observed scores and emission, and the address's own stake and its yield from the stake state's pools. Mirrors GET /api/v1/accounts/{ss58}/portfolio.",
  );
export type AccountPortfolioArtifact = z.infer<
  typeof AccountPortfolioArtifactSchema
>;
