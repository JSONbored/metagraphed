// MCP tool `run_saved_query` (types-epic E batch 12, #8075). Defined inline in
// src/mcp-server.ts's MCP_TOOLS array with its `outputSchema` on the tool
// object itself, modeled fresh rather than mirroring a REST route schema.
//
// Its output declares `additionalProperties: false` (.strict() below), unlike
// nearly every other output schema in this epic (which are passthrough) -- a
// genuine, deliberate difference, preserved as-is.
import { z } from "zod";
import { OpenObjectSchema } from "./shared.ts";

// Symbolic in the hand-written original (src/saved-queries.ts's
// SAVED_QUERY_TEMPLATES.map((t) => t.id)), cross-checked against the actual
// runtime source at the time of writing.
const SAVED_QUERY_IDS = [
  "subnet-leaderboard",
  "chain-registrations-window",
] as const;

export const RunSavedQueryInputSchema = z
  .object({
    query_id: z
      .enum(SAVED_QUERY_IDS)
      .describe(
        "Which saved query template to run. See this parameter's enum for the available ids.",
      )
      .meta({ examples: [SAVED_QUERY_IDS[0]] }),
    params: OpenObjectSchema.optional()
      .describe(
        "Positional or named parameters for the RPC method, matching what that method expects.",
      )
      .meta({ examples: [[]] }),
  })
  .strict();
export type RunSavedQueryInput = z.infer<typeof RunSavedQueryInputSchema>;

export const RunSavedQueryOutputSchema = z
  .object({
    query_id: z.string(),
    params: OpenObjectSchema,
    data: z.unknown(),
  })
  .strict();
export type RunSavedQueryOutput = z.infer<typeof RunSavedQueryOutputSchema>;
