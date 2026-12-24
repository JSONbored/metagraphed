// MCP tool `get_subnet` (types-epic E pilot batch, #7863). No REST mirror --
// the handler reads /metagraph/overview/{netuid}.json (a composed dashboard
// view: identity + health + profile + curation + gaps + counts), a DIFFERENT
// artifact from the `subnet-detail` REST route's raw
// /metagraph/subnets/{netuid}.json record (that one is what the separate
// get_subnet_detail tool mirrors, per ITS OWN description -- "Mirrors GET
// /api/v1/subnets/{netuid}").
//
// NOT a narrowing of SubnetDetailArtifactSchema, which is why this file cannot
// simply derive from it the way its siblings in #9796 do: the two share only 4
// of 15 keys. This is a different PROJECTION -- it flattens the route
// artifact's
// nested `subnet` object up to the top level and adds a composed health card.
//
// The six nested fields used to be bare `{type:"object"}` / `{type:"array"}`,
// left that way deliberately under #7863's wire-compatibility constraint:
// deep-typing them would have accepted LESS than the hand-written schema they
// replaced, which is a regression rather than an improvement.
//
// That constraint is satisfied here without keeping them opaque (#9797). Every
// nested shape below is `.passthrough()` and every field optional, so this
// accepts exactly what it accepted before -- nothing that validated stops
// validating. What changes is that an agent is now told what is in them, which
// on the tool most likely to be an agent's first call is the difference between
// a usable contract and none at all.
//
// `profile` and `gaps` reuse the route's own shapes rather than restating them,
// so those two cannot drift from the profile surface they come from. The rest
// are modelled from what production actually serves, verified field by field
// against a live get_subnet response.
import { z } from "zod";
import { sectionsSchema } from "../query-params.ts";
import { SubnetOverviewArtifactSchema } from "../routes/subnet-overview.ts";
import { SUBNET_OVERVIEW_SECTIONS } from "../routes/subnet-overview.ts";
import { SubnetProfileArtifactSchema } from "../routes/subnet-profiles.ts";
import { OverlaidSubnetHealthSchema } from "../routes/health.ts";
import { netuidSchema } from "./shared.ts";
import { ReviewGapPrioritySchema } from "../routes/review-gaps-profile.ts";
// The route's OWN curation block (#10790). The copy typed `level` and
// `review_state` as bare strings where the route publishes the two enums that
// say what the values MEAN -- so an agent reading this tool's contract could
// not learn that `review_state` is one of four states.
import { CurationMetadataSchema } from "../routes/subnet-detail.ts";

export const GetSubnetInputSchema = z
  .object({
    netuid: netuidSchema(),
    // #11100, the same argument get_subnet_detail carries for the same
    // reason: the composed overview is the payload a research session
    // measured as very large with heavy duplication, this tool is the one
    // most likely to be an agent's first call, and an agent pays the
    // unprojected bytes in context window. The bound comes FROM the route's
    // vocabulary; validate:mcp-input-parity holds the two together.
    sections: sectionsSchema(SUBNET_OVERVIEW_SECTIONS, [
      "profile",
      "health",
    ]).optional(),
  })
  .strict();
export type GetSubnetInput = z.infer<typeof GetSubnetInputSchema>;

/**
 * The composed health card. Probe-derived (#health): counts of surfaces by
 * verdict, the newest check, and the observed latency sample behind it.
 *
 * The SAME block /api/v1/subnets/{netuid}/overview serves, from the same
 * `overlayOverviewHealth()` call, so it is imported rather than re-listed. The
 * copy that used to sit here declared `name`, `status`, `latency_sample_count`,
 * and `observed_by` nullable; the overlay spreads a `HealthSubnetSummary` and
 * stamps `observed_by` from a constant, so nothing in the producer can write a
 * null into any of them -- the tolerance described no writer. Confirmed against
 * the live tool before removing it.
 */
const SubnetOverviewHealthSchema = OverlaidSubnetHealthSchema;

/** How many of each thing this subnet has registered. */
const SubnetOverviewCountsSchema = z
  .object({
    surfaces: z.int().optional(),
    endpoints: z.int().optional(),
    candidates: z.int().optional(),
  })
  .strict();

/** One ranked enrichment opportunity. Was `z.array(z.unknown())`, which says
 * strictly less than an open object: not merely "shape unknown" but "nothing is
 * known about this value at all". */
export const GetSubnetOutputSchema = z
  .object({
    netuid: netuidSchema(),
    name: z.string().nullable().optional(),
    slug: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
    health: SubnetOverviewHealthSchema.nullable().optional(),
    // The profile surface's own shape, not a restatement of it.
    profile: SubnetProfileArtifactSchema.shape.profile.nullable().optional(),
    counts: SubnetOverviewCountsSchema.optional(),
    curation: CurationMetadataSchema.nullable().optional(),
    gaps: SubnetProfileArtifactSchema.shape.gaps.nullable().optional(),
    // The REVIEW ROUTE'S OWN ROW, not a copy of it (#10790). This was a
    // hand-written six-field restatement of an eleven-field producer, so
    // `priority_score`, `review_state`, `suggested_next_action`,
    // `surface_count` and `verified_candidate_count` -- the five fields that
    // say WHY a subnet is on the list and what to do about it -- were served
    // undeclared on every call. One declaration, in the file that owns it.
    gap_priorities: z.array(ReviewGapPrioritySchema).optional(),
    // #11097: the declared hardware floor, the section a screening agent asks
    // for by name. The ROUTE'S OWN declaration, imported rather than restated.
    compute_requirements:
      SubnetOverviewArtifactSchema.shape.compute_requirements,
    // How the published record stands against the chain, on every overview.
    registry_state: SubnetOverviewArtifactSchema.shape.registry_state,
    // The artifact stamps the overview carries. `get_subnet` reads
    // /metagraph/overview/{netuid}.json whole, so it carries them too.
    schema_version: z.literal(1).optional(),
    generated_at: z.string().nullable().optional(),
    contract_version: z.string().nullable().optional(),
    operational_observed_at: z.string().nullable().optional(),
    health_source: z.string().nullable().optional(),
  })
  .strict();
export type GetSubnetOutput = z.infer<typeof GetSubnetOutputSchema>;
