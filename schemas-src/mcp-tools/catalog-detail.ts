// MCP tool `get_provider_detail`.
// Mirrors GET /api/v1/providers/{slug}.
//
// DERIVED FROM THE ROUTE, NOT COPIED (#9796). Each output schema below IS the
// route's own ArtifactSchema, so a route field rename is a compile error here
// instead of silent production drift -- which is what the hand-written copies
// this replaces had already accumulated.
//
// What the copies were publishing:
//   get_provider_detail: 2 bare `{"type":"object"}` sites.
//
// Verified against production before the switch, because deriving is a
// TIGHTENING -- the route schema is stricter than the copy was. Every tool in
// this file was called live and its response validated against the schema it
// now publishes.
import { z } from "zod";
import { SchemaSnapshotSchema } from "../routes/subnet-profiles.ts";
import {
  OpenArraySchema,
  OpenObjectSchema,
  netuidSchema,
  surfaceIdSchema,
} from "./shared.ts";
import { ProviderArtifactSchema } from "../routes/providers-rpc.ts";
import { AgentCatalogServiceSchema } from "../routes/agent-catalog.ts";

export const ListSubnetApisInputSchema = z
  .object({
    netuid: netuidSchema(),
  })
  .strict();
export type ListSubnetApisInput = z.infer<typeof ListSubnetApisInputSchema>;

export const ListSubnetApisOutputSchema = z
  .object({
    netuid: netuidSchema(),
    service_count: z.int(),
    // Typed from the route's own AgentCatalogServiceSchema (#9797) -- the
    // 18-field callable-service record, including the eligibility/health/
    // fixture/snippets blocks an agent needs to decide whether it can call
    // this surface. This tool advertises no `fields`, so it is not partial.
    // Verified against production 2026-08-07.
    services: z.array(AgentCatalogServiceSchema),
    operational_observed_at: z.string().nullable().optional(),
    health_source: z.string().nullable().optional(),
  })
  .strict();
export type ListSubnetApisOutput = z.infer<typeof ListSubnetApisOutputSchema>;

export const GetApiSchemaInputSchema = z
  .object({
    // Its own example (the conformance check builds calls from examples):
    // the shared one names a surface with no captured schema, so a call
    // built from it was `not_found`. Apex's is captured, needs no auth, and
    // is small enough to read whole.
    surface_id: surfaceIdSchema().meta({
      examples: ["sn-1-apex-orchestrator-openapi"],
    }),
  })
  .strict();
export type GetApiSchemaInput = z.infer<typeof GetApiSchemaInputSchema>;

/**
 * The captured snapshot, THEN this tool's three additions (#10790).
 *
 * `get_api_schema` returns the schema index's own snapshot object at the top
 * level, and this declared eight of its twenty-three fields: the hashes and
 * the drift verdict that say whether the schema has CHANGED, the four counts
 * that say how big it is, the subnet it belongs to, and `auth_detail` -- the
 * object that tells an agent how to authenticate -- all went out undescribed.
 *
 * Derived from `SchemaSnapshotSchema` rather than re-listed, so the tool and
 * the index it reads cannot drift apart.
 */
export const GetApiSchemaOutputSchema = SchemaSnapshotSchema.extend({
  // Required here, unlike on the index row: this tool is ADDRESSED by
  // surface_id, so the answer always names the surface it is about.
  surface_id: z.string(),
  kind: z.string().nullable().optional(),
  base_url: z.string().nullable().optional(),
  auth_schemes: OpenArraySchema.optional(),
  // The fetched OpenAPI document itself -- genuinely open, it is whatever the
  // surface published.
  document: OpenObjectSchema.nullable().optional(),
}).strict();
export type GetApiSchemaOutput = z.infer<typeof GetApiSchemaOutputSchema>;

export const GetFixtureInputSchema = z
  .object({
    surface_id: surfaceIdSchema(),
  })
  .strict();
export type GetFixtureInput = z.infer<typeof GetFixtureInputSchema>;

// The hand-written original declares only surface_id -- the actual fixture
// payload has many more fields, deliberately left undeclared (loose
// additionalProperties:true), not "improved" with a guessed shape here.
/**
 * The captured fixture artifact, as `loadFixture` returns it (#11008).
 *
 * It declared ONE key -- `surface_id` -- against a payload of ten, so the
 * outbound tripwire refused every call the moment it could see this tool. The
 * handler returns the artifact whole (src/fixtures-mcp.ts: `return data`), so
 * the schema has to describe the artifact rather than a projection of it.
 *
 * Measured across twelve live fixtures on 2026-08-13: all ten top-level keys
 * present on all twelve, types stable. `response.body` is the SURFACE's own
 * payload -- an object for most, an array for some -- so it is `unknown`
 * rather than a shape this repo does not own and cannot promise.
 */
export const GetFixtureOutputSchema = z
  .object({
    schema_version: z.int(),
    surface_id: z.string(),
    subnet_slug: z.string(),
    subnet_name: z.string(),
    netuid: z.int().min(0),
    kind: z.string(),
    captured_at: z.string(),
    generated_at: z.string(),
    request: z.object({ method: z.string(), url: z.string() }).strict(),
    response: z
      .object({
        status: z.int(),
        content_type: z.string(),
        body: z.unknown(),
      })
      .strict(),
  })
  .strict();
export type GetFixtureOutput = z.infer<typeof GetFixtureOutputSchema>;

export const GetProviderDetailInputSchema = z
  .object({
    slug: z
      .string()
      .describe(
        "The registry slug — lowercase, hyphenated (`chutes`), not the display name. Slugs are stable across renames.",
      )
      .meta({ examples: ["chutes"] }),
    include_endpoints: z
      .boolean()
      .optional()
      .describe(
        "When true, embed each provider's endpoints instead of counts alone.",
      )
      .meta({ examples: [true] }),
  })
  .strict();
export type GetProviderDetailInput = z.infer<
  typeof GetProviderDetailInputSchema
>;

// Two shapes: the bare provider detail (default) or {provider, endpoints}
// when include_endpoints is set. Both are operator-controlled artifact
// payloads, so nothing is required in the hand-written original; the keys
// below describe each shape when present.
export const GetProviderDetailOutputSchema = ProviderArtifactSchema;
export type GetProviderDetailOutput = z.infer<
  typeof GetProviderDetailOutputSchema
>;
