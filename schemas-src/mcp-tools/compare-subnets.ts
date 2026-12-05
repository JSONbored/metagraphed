// MCP tool `compare_subnets`.
// Mirrors GET /api/v1/compare.
//
// DERIVED FROM THE ROUTE, NOT COPIED (#9796). Each output schema below IS the
// route's own ArtifactSchema, so a route field rename is a compile error here
// instead of silent production drift -- which is what the hand-written copies
// this replaces had already accumulated.
//
// What the copies were publishing:
//   compare_subnets: 1 bare `{"type":"object"}` site.
//
// Verified against production before the switch, because deriving is a
// TIGHTENING -- the route schema is stricter than the copy was. Every tool in
// this file was called live and its response validated against the schema it
// now publishes.
import { z } from "zod";
import { NETUID_LIST_MAX_IDS } from "../../src/route-limits.ts";
import { CompareArtifactSchema } from "../routes/compare.ts";
import { COMPARE_DIMENSIONS as LIVE_COMPARE_DIMENSIONS } from "../../src/analytics-live.ts";

// The dimensions the live comparator computes, imported from it rather than
// restated (#10987 follow-up) -- a dimension added there is publishable here
// the same moment.
const COMPARE_DIMENSIONS = LIVE_COMPARE_DIMENSIONS;

export const CompareSubnetsInputSchema = z
  .object({
    netuids: z
      .array(z.int().min(0))
      .min(1)
      .max(NETUID_LIST_MAX_IDS)
      .describe(
        "Subnet ids to include, as an array of integers. Omit for every subnet.",
      )
      .meta({ examples: [[64, 8, 1]] }),
    dimensions: z
      .array(z.enum(COMPARE_DIMENSIONS))
      .optional()
      .describe("Which breakdown dimensions to return, as an array of names.")
      .meta({ examples: [COMPARE_DIMENSIONS[0]] }),
  })
  .strict();
export type CompareSubnetsInput = z.infer<typeof CompareSubnetsInputSchema>;

export const CompareSubnetsOutputSchema = CompareArtifactSchema;
export type CompareSubnetsOutput = z.infer<typeof CompareSubnetsOutputSchema>;
