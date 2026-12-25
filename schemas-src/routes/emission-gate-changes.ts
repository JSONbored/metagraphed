// GET /api/v1/chain/governance/emission-changes (#9615): the emission-gate
// change log. Modeled from src/emission-gate-changes.ts's buildEmissionChanges().
//
// One feed, three shapes. A `param` entry has no netuid and a `subnet` entry has
// no numeric value, so each kind carries only its own fields and the rest are
// ABSENT rather than null -- an absent field says "this kind has no such thing",
// where a null would say "it has one and we do not know it".
import { z } from "zod";
import { QUERY_ENUMS } from "../query-enums.ts";

import {
  EMISSION_CHANGES_LIMIT_DEFAULT,
  EMISSION_CHANGES_LIMIT_MAX,
} from "../../src/route-limits.ts";

export const EMISSION_CHANGES_DESCRIPTION =
  "Fetch the emission-gate change log. Finney observations appear newest first. Filter by kind (param, subnet or flow). Supply param to select one setting before the limit applies. This implies kind=param and cannot be combined with subnet or flow. " +
  `The limit applies across all kinds (default ${EMISSION_CHANGES_LIMIT_DEFAULT}, maximum ${EMISSION_CHANGES_LIMIT_MAX}). ` +
  "A param row records a stored setting or a runtime calculation, distinguished by source. For price_gate_enabled and flow_gate_enabled, 1 means enabled, 0 means disabled and null means unset. The runtime 509 defaults are price on and flow off. " +
  "emission_bar_rank records the stored rank (0 selects mass mode). flow_price_maturity_lambda is a U64F64 coefficient shown as a decimal. " +
  "Subnet rows track emission switches. Flow rows track legacy storage presence or EMA activity. " +
  "Each block identifies a sample. A first observation has predates_capture=true and does not establish a change date. Subtract predates_capture_count when counting changes and filter by source before attributing them to governance.";

/** Shared by every kind. `predates_capture` is the honesty flag: true means the
 * row is the FIRST OBSERVATION of a value, not a change to it. */
const base = {
  kind: z.enum(QUERY_ENUMS.emissionChangeKind),
  observed_at: z.iso.datetime(),
  block_number: z.int().nullable(),
  predates_capture: z.boolean(),
};

export const EmissionParamChangeSchema = z
  .object({
    ...base,
    param: z.string().nullable(),
    value: z.number().nullable(),
    /** Null when predates_capture is true -- there was no prior reading. */
    previous_value: z.number().nullable(),
    /** `governance` set it; `runtime_recomputed` derived it. Two different
     * events the value alone cannot distinguish. */
    source: z.enum(["governance", "runtime_recomputed"]).nullable(),
  })
  .strict();

export const EmissionSubnetChangeSchema = z
  .object({
    ...base,
    netuid: z.int().nullable(),
    enabled: z.boolean().nullable(),
    previous_enabled: z.boolean().nullable(),
  })
  .strict();

export const EmissionFlowChangeSchema = z
  .object({
    ...base,
    item: z.string().nullable(),
    /** Nullable by design: some flow items are subnet-scoped, others are
     * network-wide, and the table's CHECK enforces that shape. */
    netuid: z.int().nullable(),
    is_set: z.boolean().nullable(),
  })
  .strict();

export const EmissionGateChangesArtifactSchema = z
  .object({
    schema_version: z.int(),
    kind: z.string().nullable(),
    limit: z.int().min(1).nullable(),
    params_observed_block: z
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe(
        "Block of the last whole pass over the chain's parameters, which the param entries are read from. A change after it is not in the feed yet. Null when the changes come from the sampled history or could not be read.",
      ),
    params_observed_at: z.iso
      .datetime()
      .nullable()
      .optional()
      .describe("Time of params_observed_block."),
    subnets_observed_block: z
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe(
        "Block of the last whole pass over the subnets' values, which the subnet entries are read from. Null as params_observed_block is. Flow entries are sampled and carry only their own observed_at.",
      ),
    subnets_observed_at: z.iso
      .datetime()
      .nullable()
      .optional()
      .describe("Time of subnets_observed_block."),
    change_count: z.int().min(0),
    /** Entries that are a first observation rather than a change. A reader
     * counting governance events must subtract these. */
    predates_capture_count: z
      .int()
      .min(0)
      .describe(
        "How many returned entries are first observations rather than changes.",
      ),
    latest_change_at: z.iso.datetime().nullable(),
    changes: z.array(
      z.union([
        EmissionParamChangeSchema,
        EmissionSubnetChangeSchema,
        EmissionFlowChangeSchema,
      ]),
    ),
  })
  .strict();
export type EmissionGateChangesArtifact = z.infer<
  typeof EmissionGateChangesArtifactSchema
>;
