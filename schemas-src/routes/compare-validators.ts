// GET /api/v1/compare/validators (types-epic B batch 7, #8061). Live
// neurons store-tier data -- no static file. Modeled from
// src/metagraph-neurons.ts's composeValidatorComparison() (the decision-
// relevant projection of buildValidatorDetail() for each requested hotkey),
// cross-checked against the hand-edited CompareValidatorsArtifact component
// it replaces. Reuses ColdkeyIdentitySchema from global-validators.ts and
// ValidatorDetailSubnetSchema from validator-detail.ts (subnet_context).
import { z } from "zod";
import {
  STAKE_CAPITAL_PROVENANCE,
  VALIDATOR_APY_COUNT_DESCRIPTION,
  VALIDATOR_APY_DESCRIPTION,
  YIELD_EVIDENCE,
  VALIDATOR_TOTAL_STAKE_DESCRIPTION,
} from "../stake-capital.ts";
import { ColdkeyIdentitySchema } from "./global-validators.ts";
import { ValidatorDetailSubnetSchema } from "./validator-detail.ts";

export const CompareValidatorEntrySchema = z
  .object({
    hotkey: z.string(),
    coldkey: z.string().nullable(),
    coldkey_identity: ColdkeyIdentitySchema.nullable().describe(
      "The `coldkey`'s self-declared on-chain identity; opaque JSON, matching the REST/MCP shape.",
    ),
    take: z.number().nullable(),
    apy_estimate: z.number().nullable().describe(VALIDATOR_APY_DESCRIPTION),
    apy_estimate_eligible_subnet_count: z
      .int()
      .min(0)
      .describe(VALIDATOR_APY_COUNT_DESCRIPTION),
    ...YIELD_EVIDENCE,
    nominator_count: z.int().min(0).nullable(),
    total_stake_tao: z
      .number()
      .min(0)
      .nullable()
      .describe(VALIDATOR_TOTAL_STAKE_DESCRIPTION),
    total_emission_tao: z.number().min(0),
    avg_validator_trust: z.number().nullable(),
    max_validator_trust: z.number().nullable(),
    subnet_count: z.int().min(0),
    subnet_context: ValidatorDetailSubnetSchema.nullable().describe(
      "This validator's membership row in the requested netuid; null when netuid was omitted or it has no permit there. Opaque JSON, matching the REST/MCP shape.",
    ),
  })
  .strict();

export const CompareValidatorsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z
      .int()
      .min(0)
      .nullable()
      .describe("The optional subnet context the comparison was scoped to."),
    validator_count: z.int().min(0),
    capital_source: STAKE_CAPITAL_PROVENANCE.capital_source.optional(),
    yield_window_days: STAKE_CAPITAL_PROVENANCE.yield_window_days.optional(),
    validators: z.array(CompareValidatorEntrySchema),
  })
  .strict()
  .describe(
    "Several validators placed side by side (#6989). Mirrors GET /api/v1/compare/validators.",
  );
export type CompareValidatorsArtifact = z.infer<
  typeof CompareValidatorsArtifactSchema
>;
